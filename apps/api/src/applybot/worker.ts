import type { Browser, Page } from "playwright";
import { POSTGRES_QUERY_TIMEOUT_MS } from "../db/client.js";
import {
  type BrowserJobOptions,
  type ChromiumSandboxMode,
  launchFilteredChromium,
  runBrowserJob,
} from "./browser-job.js";
import {
  type ClaimedApplyJob,
  beginApplyJobSubmit,
  claimNextApplyJob,
  heartbeatApplyJobs,
  markApplyJobFilling,
  markApplyJobSubmitted,
  markApplyJobSucceeded,
  recordApplyJobError,
  recoverAbandonedApplyJobs,
} from "./jobs.js";

// --------------------------------------------------------------------------
// The ApplyBot worker (ticket fb67794): polls applybot_jobs, runs each
// claimed job in its own browser context (src/applybot/browser-job.ts),
// and records the outcome on the row.
//
// Runs as its OWN process (scripts/applybot-worker.ts), not inside the API
// server: a Chromium crash or OOM must not take the API down with it,
// `tsx watch` restarting the API on every save must not kill in-flight
// browser jobs, and the API keeps zero new startup dependencies. Nothing
// here is imported by src/server.ts or src/app.ts.
//
// Because it is its own process it can also be SIGKILLed, which is what
// ticket c71be74 is about: nothing in this file runs on the way out, so the
// crash story lives entirely in the ROW (see src/applybot/jobs.ts's
// header). What this file owns is the ORDERING -- the submit boundary is
// committed before anything irreversible happens -- and the two periodic
// duties that make the row's story readable afterwards: a heartbeat while a
// job is in flight, and a recovery sweep for jobs whose owner went silent
// -- both on a timer, so neither is starved by a worker that is busy.
// --------------------------------------------------------------------------

export interface WorkerLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/**
 * Real form-filling, split at the one place it matters.
 *
 * `prepare` is everything the employer never sees: reading the posting,
 * filling fields, attaching a resume. It may run any number of times for
 * one job, because a crash in it is retried from a blank browser context.
 *
 * `submit` is the irreversible act. It runs ONCE per job for the lifetime
 * of that job, ever: the worker commits phase 'submitting' to the database
 * and waits for that commit before calling it, and no recovery path ever
 * returns a job at or past that phase to the claimable set. If `submit`
 * throws, or the process dies inside it, the job becomes 'needs_human' --
 * never a retry (Nicole's decision, design record b3d1f62: a
 * double-submitted application is unrecoverable and embarrassing with a
 * real employer).
 *
 * The split is the enforcement. A single "fill and submit this form" step
 * would leave the boundary to a comment inside somebody's implementation;
 * here the only way to reach the irreversible half is through the worker
 * code below, which cannot be entered without a committed boundary.
 *
 * Nothing passes this in production yet -- no form-filling exists (see the
 * epic, 7dfa30b), so ApplyBot physically cannot submit to an employer.
 * Building the boundary first is the cheapest and safest order.
 */
export interface ApplyBotSubmission {
  prepare(page: Page, job: ClaimedApplyJob): Promise<void>;
  submit(page: Page, job: ClaimedApplyJob): Promise<void>;
}

/**
 * This worker no longer owns the job -- its lease was cleared, which only
 * the recovery sweep does, and only after deciding this worker was dead.
 * Thrown rather than ignored so the job's remaining steps (above all a
 * submit) do not run: whoever holds the lease now is responsible for it.
 */
export class ApplyJobLeaseLostError extends Error {
  constructor(jobId: string, at: string) {
    super(
      `applybot job ${jobId} was recovered by another worker while this one was ${at}; abandoning it without submitting`,
    );
    this.name = "ApplyJobLeaseLostError";
  }
}

export interface ApplyBotWorkerOptions {
  /** Max browser contexts (jobs) open at once. Default 2 -- see the ticket's learnings note. */
  concurrency?: number;
  /** How long to wait after finding nothing to claim. Default 1000ms. */
  pollIntervalMs?: number;
  navigationTimeoutMs?: number;
  /**
   * A 'running' row whose heartbeat is older than this is treated as
   * abandoned by the recovery sweep. Default 90s.
   *
   * Measured from the heartbeat, so this is "how long a worker may be
   * silent", not "how long a job may take" -- a job that legitimately
   * spends ten minutes on a form keeps its claim as long as its process is
   * alive. Must be comfortably more than heartbeatIntervalMs (checked
   * below), or a worker would reap its own live jobs.
   *
   * DEPLOYMENT NOTE (surfaced by c71be74's review): the sweep applies the
   * SWEEPING worker's value, not the owner's. Workers in one deployment
   * must therefore share these settings -- a worker configured with a
   * short window will declare a slower-beating worker's LIVE jobs
   * abandoned and requeue them, and the guard below only protects a worker
   * from itself. The owner's lease still stops it from crossing the submit
   * boundary afterwards, so the worst case is two browsers filling one
   * form, not two submissions; it is still not something to configure by
   * accident.
   */
  abandonedAfterMs?: number;
  /** How often to look for abandoned jobs. Default 30s. */
  recoverySweepIntervalMs?: number;
  /**
   * How long one sweep may hold the re-entrancy guard before a later tick
   * stops respecting it and sweeps anyway (ticket e48ef3d).
   *
   * Default `max(2x POSTGRES_QUERY_TIMEOUT_MS, 2x recoverySweepIntervalMs)`
   * -- 60s on production defaults, comfortably inside the 90s
   * abandonedAfterMs window, so the worst a wedged sweep costs is a delay
   * rather than a duty that never runs again. Must stay ABOVE the pool's
   * query timeout: the ordinary bound on a stuck query is that timeout, and
   * this is the backstop for the case where the sweep never returns for a
   * reason the pool cannot see.
   */
  sweepGuardStaleAfterMs?: number;
  /** How often to refresh in-flight jobs' heartbeats. Default 5s. */
  heartbeatIntervalMs?: number;
  logger: WorkerLogger;
  /**
   * The form-filling and submission step. Production passes nothing today;
   * see ApplyBotSubmission.
   */
  submission?: ApplyBotSubmission;
  /** Passed through to runBrowserJob; test-only. */
  beforeClose?: BrowserJobOptions["beforeClose"];
  /** Passed through to runBrowserJob; test-only (see ./egress.ts). */
  egress?: BrowserJobOptions["egress"];
  /** Chromium's OS sandbox. Default "required" -- see launchFilteredChromium. */
  chromiumSandbox?: ChromiumSandboxMode;
}

export interface ApplyBotWorker {
  start(): void;
  /** Stops claiming, waits for in-flight jobs to finish, closes the browser. */
  stop(): Promise<void>;
}

const DEFAULT_ABANDONED_AFTER_MS = 90_000;
const DEFAULT_RECOVERY_SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;

/**
 * The heartbeat has to get at least this many chances to land inside one
 * abandoned-after window. Two would mean a single missed update (a slow
 * query, a GC pause) is enough to have a live worker's job taken away from
 * it, and the recovery that follows would requeue a job whose browser is
 * still open on the posting.
 */
const MIN_HEARTBEATS_PER_WINDOW = 3;

export function createApplyBotWorker(options: ApplyBotWorkerOptions): ApplyBotWorker {
  const concurrency = options.concurrency ?? 2;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const abandonedAfterMs = options.abandonedAfterMs ?? DEFAULT_ABANDONED_AFTER_MS;
  const recoverySweepIntervalMs =
    options.recoverySweepIntervalMs ?? DEFAULT_RECOVERY_SWEEP_INTERVAL_MS;
  const sweepGuardStaleAfterMs =
    options.sweepGuardStaleAfterMs ??
    Math.max(2 * POSTGRES_QUERY_TIMEOUT_MS, 2 * recoverySweepIntervalMs);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const { logger, submission } = options;

  if (abandonedAfterMs < heartbeatIntervalMs * MIN_HEARTBEATS_PER_WINDOW) {
    throw new Error(
      `applybot worker misconfigured: abandonedAfterMs (${abandonedAfterMs}) must be at least ${MIN_HEARTBEATS_PER_WINDOW}x heartbeatIntervalMs (${heartbeatIntervalMs}), or this worker would declare its own live jobs abandoned and requeue them while it is still running them`,
    );
  }

  const inFlight = new Set<Promise<void>>();
  /** Leases of the jobs this worker currently owns, by job id. */
  const heldLeases = new Map<string, string>();
  let stopping = false;
  let loopPromise: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  let browserPromise: Promise<Browser> | null = null;
  let lastRecoverySweep = 0;
  /**
   * The sweep currently in flight, or null. A TIMESTAMPED HANDLE rather than
   * a boolean, because of ticket e48ef3d: a boolean that is only ever
   * cleared by the sweep's own `finally` cannot be cleared at all in the one
   * scenario that matters -- a query that never returns runs no `finally`,
   * ever -- and the guard that then skips every later tick is the same guard
   * that correctly prevents re-entrancy, so the sweep stops SILENTLY. See
   * sweepAbandonedIfDue.
   *
   * `seq` and not just `startedAt`: when a wedged sweep is eventually
   * superseded, its own `finally` must not clear the guard the REPLACEMENT
   * now holds.
   */
  let activeSweep: { seq: number; startedAt: number } | null = null;
  let sweepSeq = 0;
  /**
   * Drives BOTH periodic duties -- the heartbeat every tick, the recovery
   * sweep when it is due. One timer rather than two because they are the
   * same kind of thing (work that must happen whether or not this worker
   * is busy) and because the heartbeat interval is necessarily the shorter
   * of the two.
   */
  let upkeepTimer: NodeJS.Timeout | null = null;

  // One Chromium process shared by all jobs; each job gets its own context.
  // Relaunched if it crashed (disconnected) since the last job.
  function getBrowser(): Promise<Browser> {
    if (browserPromise === null) {
      // Always launchFilteredChromium (see ./browser-job.ts): runBrowserJob
      // refuses any other browser, so there is no launcher override here.
      const launching = launchFilteredChromium({
        sandbox: options.chromiumSandbox ?? "required",
      }).then((browser) => {
        browser.on("disconnected", () => {
          if (browserPromise === launching) {
            browserPromise = null;
          }
        });
        return browser;
      });
      launching.catch(() => {
        if (browserPromise === launching) {
          browserPromise = null;
        }
      });
      browserPromise = launching;
    }
    return browserPromise;
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wake = null;
        resolve();
      }
      wake = done;
    });
  }

  /**
   * Keeps every job this worker owns marked alive, in one statement. The
   * recovery sweep reads nothing else to decide a worker died, so this is
   * the only thing standing between a slow job and being requeued under
   * its own feet -- and the only thing that makes a SIGKILL detectable in
   * seconds rather than minutes, since a killed process simply stops
   * sending these.
   */
  async function beat(): Promise<void> {
    const leases = [...heldLeases.values()];
    if (leases.length === 0) {
      return;
    }
    try {
      const alive = await heartbeatApplyJobs(leases);
      if (alive < leases.length) {
        // Not fatal here: each job's own next write presents its lease and
        // fails, which is where it is handled. Worth saying loudly though,
        // because it means this worker looked dead.
        logger.error(
          { held: leases.length, stillOwned: alive },
          "applybot heartbeat: a job this worker was running is no longer its own",
        );
      }
    } catch (err) {
      logger.error({ err }, "applybot heartbeat failed");
    }
  }

  /**
   * The pre-submit / at-submit split, in the one order that survives
   * SIGKILL.
   *
   * Every step checks the lease, so a worker the sweep already gave up on
   * stops here instead of submitting an application the new owner is also
   * about to submit. And beginApplyJobSubmit is AWAITED -- committed --
   * before submission.submit runs, so there is no instant where the form is
   * on its way to an employer while the row still reads pre-submit. Reverse
   * those two and this whole ticket is undone.
   */
  async function fillAndSubmit(
    page: Page,
    job: ClaimedApplyJob,
    step: ApplyBotSubmission,
  ): Promise<void> {
    if (!(await markApplyJobFilling(job.id, job.leaseId))) {
      throw new ApplyJobLeaseLostError(job.id, "filling the form");
    }
    await step.prepare(page, job);

    if (!(await beginApplyJobSubmit(job.id, job.leaseId))) {
      throw new ApplyJobLeaseLostError(job.id, "about to submit");
    }
    // ---- THE SUBMIT BOUNDARY. The row now says 'submitting' on disk. ----
    await step.submit(page, job);
    if (!(await markApplyJobSubmitted(job.id, job.leaseId))) {
      // The submit DID happen. Nothing to do but let the sweep's
      // 'submitting' branch surface it to the user; this worker has no
      // right to write to the row any more.
      throw new ApplyJobLeaseLostError(job.id, "recording a completed submission");
    }
  }

  async function execute(job: ClaimedApplyJob): Promise<void> {
    const started = Date.now();
    const logContext = {
      jobId: job.id,
      userId: job.userId,
      applicationId: job.applicationId,
      attempt: job.attempt,
    };
    heldLeases.set(job.id, job.leaseId);
    try {
      if (job.jobUrl === null) {
        throw new Error("application has no job URL");
      }
      const browser = await getBrowser();
      const result = await runBrowserJob(
        browser,
        {
          jobId: job.id,
          userId: job.userId,
          applicationId: job.applicationId,
          jobUrl: job.jobUrl,
        },
        {
          navigationTimeoutMs: options.navigationTimeoutMs,
          beforeClose: options.beforeClose,
          egress: options.egress,
          onPageReady:
            submission === undefined ? undefined : (page) => fillAndSubmit(page, job, submission),
        },
      );
      const recorded = await markApplyJobSucceeded(job.id, job.leaseId, result);
      logger.info(
        { ...logContext, ...result, durationMs: Date.now() - started, recorded },
        "applybot job succeeded",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      let outcome: string;
      try {
        outcome = await recordApplyJobError(job.id, job.leaseId, message);
      } catch (markErr) {
        outcome = "unrecorded";
        logger.error({ ...logContext, err: markErr }, "applybot could not record job failure");
      }
      logger.error(
        { ...logContext, error: message, outcome, durationMs: Date.now() - started },
        outcome === "needs_human"
          ? "applybot job stopped at or after the submit boundary; needs the user"
          : "applybot job failed",
      );
    } finally {
      heldLeases.delete(job.id);
    }
  }

  /**
   * Recovers jobs whose owner went silent. Driven by the timer below, NOT
   * by the claim loop, and that is the whole point: the loop parks on
   * `Promise.race(inFlight)` while this worker is at capacity, so a worker
   * holding `concurrency` wedged jobs would never sweep at all. It is
   * exactly then that a sweep is needed -- a one-worker deployment (which
   * is what friends-scale on Railway is) with both slots hung would
   * otherwise never surface them, and surfacing them is user-visible: a
   * crash at the boundary only becomes "it crashed while submitting and I
   * do not know if it went through" when a sweep runs.
   *
   * Found by c71be74's review, which mutated the heartbeat away and
   * watched the test pass anyway -- because the sweep that should have
   * caught it was starved by the very job it was meant to recover.
   *
   * Never throws: it runs on a timer, so an escaping rejection would be
   * unhandled rather than caught by the loop's own handler.
   *
   * BOUNDED IN TWO INDEPENDENT PLACES (ticket e48ef3d), because "never
   * throws" used to mean "never finishes, either". c71be74's fable reviewer
   * found that `recoverAbandonedApplyJobs` ran with no timeout at all, so a
   * half-open socket to Postgres (silently dead peer: no FIN, no RST) left
   * the query pending forever, the guard set forever, and every later tick
   * returning early -- no abandoned job recovered again for the life of the
   * worker, with nothing logged, because the guard doing the skipping is the
   * same guard that correctly prevents re-entrancy. Note that `sweeping =
   * false` was ALREADY in a `finally`; a `finally` is not a fix for a
   * promise that never settles, which is why there are two layers:
   *
   *   1. POSTGRES_QUERY_TIMEOUT_MS on the pool (src/db/client.ts) bounds the
   *      query itself, client-side, so it fails instead of hanging. That is
   *      the fix for the reported cause.
   *   2. sweepGuardStaleAfterMs below bounds the GUARD, whatever the cause.
   *      A boolean that can be stuck true forever is a liability independent
   *      of why -- any `await` a later ticket adds inside this try is one
   *      more way to reach the same silent stop -- and re-entering is cheap
   *      because the sweep's statement is concurrency-safe by design.
   */
  async function sweepAbandonedIfDue(): Promise<void> {
    if (Date.now() - lastRecoverySweep < recoverySweepIntervalMs) {
      return;
    }
    if (activeSweep !== null) {
      const heldForMs = Date.now() - activeSweep.startedAt;
      if (heldForMs < sweepGuardStaleAfterMs) {
        // The ordinary case this guard exists for: the previous sweep is
        // still running and a second concurrent one would be pointless.
        return;
      }
      // ---- THE WHOLE POINT OF e48ef3d ----
      //
      // The previous sweep has not returned and is now past the staleness
      // bound. Sweeping anyway is SAFE: recoverAbandonedApplyJobs is one
      // statement using FOR UPDATE SKIP LOCKED and is documented (see
      // ./jobs.ts) as safe to run from any number of workers concurrently,
      // so the guard is a pile-up preventer, not a correctness invariant.
      // Refusing to re-enter costs the user the only thing a sweep
      // produces: a crashed-at-submit job becoming 'needs_human' and
      // actually asking her whether the application went through.
      //
      // ERROR, not debug: a sweep that stops is invisible by construction
      // -- nothing throws, nothing logs, the timer keeps ticking and every
      // tick returns early. This line is the only evidence it ever happened.
      logger.error(
        { heldForMs, sweepGuardStaleAfterMs, abandonedAfterMs },
        "applybot abandoned-job sweep has not returned; starting another one rather than leaving recovery stopped",
      );
    }
    const seq = ++sweepSeq;
    activeSweep = { seq, startedAt: Date.now() };
    lastRecoverySweep = Date.now();
    try {
      const recovered = await recoverAbandonedApplyJobs(abandonedAfterMs);
      if (recovered.requeued + recovered.needsHuman + recovered.failed > 0) {
        logger.info({ ...recovered, abandonedAfterMs }, "applybot recovered abandoned jobs");
      }
    } catch (err) {
      logger.error({ err }, "applybot could not sweep for abandoned jobs");
    } finally {
      // Only if this sweep is still the one holding the guard. A wedged
      // sweep that finally resolves long after it was superseded must not
      // release its successor's claim.
      if (activeSweep?.seq === seq) {
        activeSweep = null;
      }
    }
  }

  async function loop(): Promise<void> {
    while (!stopping) {
      if (inFlight.size >= concurrency) {
        await Promise.race(inFlight);
        continue;
      }
      let job: ClaimedApplyJob | null;
      try {
        job = await claimNextApplyJob();
      } catch (err) {
        logger.error({ err }, "applybot could not poll the job queue");
        await sleep(pollIntervalMs);
        continue;
      }
      if (job === null) {
        await sleep(pollIntervalMs);
        continue;
      }
      const running: Promise<void> = execute(job).finally(() => {
        inFlight.delete(running);
      });
      inFlight.add(running);
    }
  }

  return {
    start() {
      if (loopPromise !== null) {
        return;
      }
      stopping = false;
      loopPromise = loop();
      upkeepTimer = setInterval(() => {
        void beat();
        void sweepAbandonedIfDue();
      }, heartbeatIntervalMs);
      // Never the reason the process stays alive.
      upkeepTimer.unref?.();
    },
    async stop() {
      stopping = true;
      wake?.();
      await loopPromise;
      loopPromise = null;
      // In-flight jobs finish first and keep heartbeating while they do --
      // stopping the heartbeat here would let ANOTHER worker's recovery
      // sweep declare a job abandoned that this one is still running, and
      // requeue it under a live browser.
      await Promise.all(inFlight);
      if (upkeepTimer !== null) {
        clearInterval(upkeepTimer);
        upkeepTimer = null;
      }
      if (browserPromise !== null) {
        const browser = await browserPromise.catch(() => null);
        browserPromise = null;
        await browser?.close();
      }
    },
  };
}
