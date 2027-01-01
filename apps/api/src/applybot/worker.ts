import type { Browser, Page } from "playwright";
import { POSTGRES_QUERY_TIMEOUT_MS } from "../db/client.js";
import { DomainRateLimiter, type RateLimiter, hostnameOf } from "./ats/rate-limit.js";
import {
  type BrowserJobOptions,
  type ChromiumSandboxMode,
  launchFilteredChromium,
  runBrowserJob,
} from "./browser-job.js";
import {
  DEFAULT_HELD_SESSION_TTL_MS,
  type HeldPageSubmitOutcome,
  type HeldSessionEndCause,
  type HeldSessionRegistry,
  createHeldSessionRegistry,
  heldSessionEndReason,
} from "./held-sessions.js";
import {
  type ApplyJobQuestionDraft,
  ApplySubmitBoundaryError,
  type ClaimedApplyJob,
  UNKNOWN_SUBMIT_REASON,
  beginApplyJobSubmit,
  claimNextApplyJob,
  heartbeatApplyJobs,
  markApplyJobFilling,
  markApplyJobSubmitted,
  markApplyJobSucceeded,
  pauseApplyJobForQuestions,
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
 * THE §5.5 UNION, AND THE ORDER THE WORKER ENFORCES OVER IT (ticket
 * af70329, child #5; design docs/applybot-form-filling.md §5.0-§5.5).
 *
 * The retriable half used to be one `prepare` step. It is now two, and the
 * seam between them is a privacy boundary rather than a tidiness one
 * (design §5.0):
 *
 *   `plan`    resolve the apply form, read every control, decide what to
 *             answer, locate the submit control. NO USER DATA REACHES THE
 *             PAGE. Phase stays `navigating`. Freely retriable.
 *   `fill`    type the user's data in, attach the resume, read every value
 *             back. Phase `filling`. Freely retriable.
 *   `submit`  the irreversible act. Once per job, ever. Phase `submitting`.
 *
 * AND THE CAPABILITY IS A UNION, which is the whole point:
 *
 *   prep_only         { plan }
 *   submit_on_behalf  { plan, fill, submit }
 *
 * Design §5.5, quoted, because it is the property this shape exists to
 * hold:
 *
 *   "The cleanest expression of `submission_mode = 'prep_only'` is not
 *   'call the later steps but make them no-ops'. It is: the worker is
 *   never handed the functions at all. ... A bug in the fill code cannot
 *   leak a prep-only user's PII into an employer's page, and a bug in the
 *   submit code cannot submit a prep-only user's application. Neither
 *   function is present to be called."
 *
 * So `markApplyJobFilling` is called only on the second shape, and
 * `beginApplyJobSubmit` only after `fill` returns. A reviewer checks that
 * by looking for the PROPERTY -- `"fill" in submission` -- not by watching
 * a call fail to happen. Same spirit as `stepPhase` being private so
 * `'submitting'` is reachable only through `beginApplyJobSubmit`, which
 * ticket a7c7578 then made structural in the database too.
 *
 * `P` IS OPAQUE. Whatever `plan` produced travels to `fill` and `submit`
 * through this file without it being readable here: the worker owns the
 * ORDERING and holds no user data. src/applybot/submission/ supplies the
 * real implementations and the only `P` production ever uses.
 *
 * Production DOES pass a `submit` as of ticket 98c9697 (child #8), so the
 * third function exists and this file's ordering is live rather than
 * hypothetical. **And as of ticket `fbf4c11` (2026-12-30) the destination
 * policy no longer withholds the fill phase either** -- Nicole reversed the
 * prepare-only posture, so every destination that is not `never` answers
 * `automate` (src/applybot/ats/policy.ts). **AND THE LAST GATE OPENED ON
 * 2026-12-31 (ticket `ca53c77`): `userPresence` was the hard-coded constant
 * `"absent"` in `buildSubmissionDependencies` and is now read per job from
 * the row's own `origin` (ticket `a492791` -- `"present"` for a row the
 * authenticated route inserted, `"absent"` for one `scripts/applybot-
 * enqueue.ts` did, which is the clause this sentence was missing when it
 * said every row this worker claims was queued by "Apply with ApplyBot" or
 * by Resume).** So the
 * ordering below is not hypothetical in any part: for a `submit_on_behalf`
 * user it runs plan -> fill -> submit end to end on a real employer's form.
 * The branch that stops short is `"fill" in step`, which is §5.5's
 * structural union and the user's own setting.
 */
export interface ApplyBotPlanOnly<P> {
  plan(page: Page, job: ClaimedApplyJob): Promise<ApplyBotPlanOutcome<P>>;
}

export interface ApplyBotPlanFillSubmit<P> extends ApplyBotPlanOnly<P> {
  fill(page: Page, job: ClaimedApplyJob, prepared: P): Promise<ApplyBotFillOutcome>;
  submit(page: Page, job: ClaimedApplyJob, prepared: P): Promise<void>;
}

export type ApplyBotSubmission<P> = ApplyBotPlanOnly<P> | ApplyBotPlanFillSubmit<P>;

/**
 * What `plan` returns. The OUTCOME'S KIND is the fill decision -- design
 * §6.3 asked for exactly that: "the decision is a property of the returned
 * plan, not a flag read later, so the worker's one check is 'does this plan
 * permit filling?', at the single point where `fill` would be called".
 */
export type ApplyBotPlanOutcome<P> =
  | { kind: "fill"; prepared: P }
  | { kind: "prepared-only"; reason: string }
  | { kind: "pause"; summary: string; questions: readonly ApplyJobQuestionDraft[] };

export type ApplyBotFillOutcome =
  | { kind: "filled" }
  | { kind: "pause"; summary: string; questions: readonly ApplyJobQuestionDraft[] }
  /**
   * THE FILLED FORM IS ON THE PAGE AND THE PAGE SHOULD STAY OPEN (ticket
   * 26e06fe, step 1 of the four Nicole approved on 2027-01-01). The worker
   * holds this job's browser session -- see ./held-sessions.ts -- instead of
   * letting the context close, so there is still something for her to look
   * at and press submit in.
   *
   * IT IS A FOURTH BRANCH, NOT A FLAG, for the reason design §6.3 gives for
   * `ApplyBotPlanOutcome`'s kinds: the decision is a property of what the
   * step returned, at the one point where the next step would be called, so
   * there is no boolean for a later reader to forget. `submit` is reachable
   * only from `{ kind: "filled" }`; this branch returns before the submit
   * boundary is ever approached, and a held session therefore cannot submit
   * anything however it is released.
   *
   * **IT WAS DELIBERATELY ABSENT FROM src/applybot/submission/types.ts'S
   * COPY OF THIS UNION, AND AS OF STEP 3 (ticket 35b79cd) IT IS THERE.**
   * What stood here said: "The worker can hold; the submission module cannot
   * yet ASK it to, because its own `ApplyBotFillOutcome` has no such member
   * and its `fill` is typed against that. So production fills and submits
   * today exactly as it did before this ticket -- byte for byte -- and
   * turning the hold on is step 3 (the click) widening that union on
   * purpose, next to the UI that can actually show the page." That is
   * exactly what step 3 did, so the hold is live: production's own `fill`
   * ends here (submission/fill.ts's last line), her dashboard shows the
   * page, and `read.submitOnUserRequest()` is how her press reaches it.
   *
   * **`{ kind: "filled" }` IS NOW THE BRANCH NOTHING IN PRODUCTION
   * RETURNS**, and that is the product change step 3 carries rather than an
   * accident -- see submission/fill.ts for her decision and the evidence
   * behind it. The branch stays because it is this file's ordering contract
   * and the thing its crash-safety tests drive, and because `submit` is
   * reached through the identical sequence either way (see
   * `crossBoundaryAndSubmit`): what changed is WHO asks for it.
   */
  | { kind: "hold" };

/** Builds the capability for ONE job -- `submission_mode` is per user. */
export type ApplyBotSubmissionFor<P> = (job: ClaimedApplyJob) => Promise<ApplyBotSubmission<P>>;

/**
 * How the plan -> fill -> submit sequence ended, as `execute` needs to see
 * it. Three endings, and only the first of them is `markApplyJobSucceeded`'s
 * business:
 *
 *   `ran`           the sequence ran to its end -- submitted, or prepared
 *                   without filling. `execute` records the success.
 *   `paused`        `pauseApplyJobForQuestions` has ALREADY written the row
 *                   (`needs_human`, pre-submit, resumable). `execute` writes
 *                   nothing.
 *   `held-released` a held session ended without anything submitting it
 *                   (ticket 26e06fe). Nothing is written yet; `execute`
 *                   records the release's own sentence, which the database
 *                   turns into `failed` because the phase is pre-submit.
 *
 * An object rather than a bare string union because the third carries the
 * sentence the user reads, and passing that out of `runSubmission` is
 * cheaper than making `execute` re-derive it from a cause.
 */
type SubmissionEnd =
  | { kind: "ran" }
  | { kind: "paused" }
  | { kind: "held-released"; cause: HeldSessionEndCause; reason: string; heldForMs: number };

const RAN: SubmissionEnd = { kind: "ran" };

/**
 * How one crossing of the submit boundary ended (ticket 35b79cd).
 *
 *   `submitted`   design §5.4's positive verdict; the row is already
 *                 'submitted'/'succeeded'.
 *   `not-mine`    the lease was gone BEFORE the click, so nothing was sent.
 *                 The ONLY member this system may ever describe that way.
 *   `unresolved`  the control was pressed and the outcome is an exception:
 *                 §5.4's "I do not know", which is `needs_human` and never
 *                 `failed`. Carries the error so the caller can rethrow it
 *                 unchanged -- `ApplySubmitBoundaryError` names which
 *                 question the row asks, and re-wrapping it would lose that.
 */
type SubmitAttempt =
  | { kind: "submitted" }
  | { kind: "not-mine"; at: string }
  | { kind: "unresolved"; error: unknown };
const PAUSED: SubmissionEnd = { kind: "paused" };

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

export interface ApplyBotWorkerOptions<P = unknown> {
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
   * Builds the form-filling capability for one claimed job.
   *
   * A FUNCTION OF THE JOB, not a single object: `submission_mode` is a
   * per-user preference (design §7.2) and one worker serves every user, so
   * a worker-wide capability would have to answer "may this fill?" once,
   * for everybody, at startup. Omit it entirely for a worker that only
   * navigates and records -- which is what production ran before this
   * ticket.
   */
  submissionFor?: ApplyBotSubmissionFor<P>;
  /** Passed through to runBrowserJob; test-only. */
  beforeClose?: BrowserJobOptions["beforeClose"];
  /** Passed through to runBrowserJob; test-only (see ./egress.ts). */
  egress?: BrowserJobOptions["egress"];
  /** Chromium's OS sandbox. Default "required" -- see launchFilteredChromium. */
  chromiumSandbox?: ChromiumSandboxMode;
  /**
   * How long a filled page is held open for the user (ticket 26e06fe).
   * Default `DEFAULT_HELD_SESSION_TTL_MS` -- five minutes, argued at length
   * in ./held-sessions.ts, which is also where the number's cost is
   * explained (a held session stalls that user's whole queue, not one slot).
   */
  heldSessionTtlMs?: number;
  /**
   * How many sessions this worker may hold at once. Default
   * `max(1, concurrency - 1)`, i.e. ONE at the production default of 2.
   *
   * THE POINT IS TO KEEP A HOLD FROM CONSUMING EVERY SLOT. A held session is
   * waiting on a human, so a worker whose every slot is held is a worker
   * doing nothing while its queue backs up behind it; at the production
   * default of 2, leaving one slot free means another user's queued job still
   * runs.
   *
   * **AT `concurrency: 1` THE HOLD DOES TAKE THE ONLY SLOT, and that is
   * deliberate** -- corrected after this ticket's review caught the sentence
   * above claiming otherwise. `max(1, c - 1)` floors at 1 rather than 0
   * because a worker that may hold ZERO sessions cannot do the one thing this
   * ticket exists for, so a single-slot worker holds its slot and claims
   * nothing else until the session is released. The test file below runs in
   * exactly that configuration on purpose.
   *
   * For Nicole specifically the default of 1 is also the honest product
   * answer rather than a mere safety margin: she can only look at one filled
   * form at a time, and `claimNextApplyJob` already serialises her jobs (at
   * most one `running` per user), so a second concurrent hold of hers is not
   * reachable anyway. A job that wants to hold while the limit is reached is
   * not held at all -- it ends `failed` with `heldSessionEndReason
   * ("declined", ...)`, which tells the user that ApplyBot is holding another
   * application open and to try again shortly. Deliberately NOT "finish that
   * one first": the cap is reachable only across two users, so the session in
   * the way belongs to somebody else and the reader cannot finish it. See
   * that function for the full argument.
   *
   * Must be a whole number of at least 1. `0` is refused rather than honoured:
   * `size() >= 0` is true before anything is held, so a worker configured that
   * way would tell every user it was "already holding another application
   * open" while holding none -- the same false-copy defect, arrived at through
   * a setting instead of a sentence.
   */
  maxHeldSessions?: number;
  /**
   * CAN ANYTHING ACTUALLY SHOW A HELD PAGE RIGHT NOW? Asked afresh at every
   * hold, never cached (ticket 35b79cd, found at its merge gate).
   *
   * **DEFAULTS TO `false`, AND THE DIRECTION OF THAT DEFAULT IS THE WHOLE
   * POINT.** Holding a filled page is worth something only if somebody can
   * look at it and press Submit in it. The dashboard can do that only while
   * the worker's control surface is listening, and that surface opens no
   * port at all unless `APPLYBOT_WORKER_CONTROL_TOKEN` is configured
   * (./worker-control.ts -- "fail closed, by absence", because the frames
   * carry the user's name, address and answers). This worker cannot see that
   * from here: the surface is created by scripts/applybot-worker.ts, around
   * the registry this worker hands out.
   *
   * With no answer at all, the honest assumption is that NOBODY can see it.
   * A hold nobody can see parks the user's entire queue for the whole TTL
   * (`claimNextApplyJob` allows one running job per user), shows them
   * nothing, and ends `failed` anyway -- strictly worse than every option it
   * replaced. Defaulting the other way would have meant a forgotten option
   * quietly reproducing exactly that, which is how this was nearly shipped.
   *
   * **IT MUST REPORT ON REALITY, NOT ON CONFIGURATION.** Production passes
   * `() => control?.listening === true`, read off the listening socket, so
   * a surface that failed to bind or has been closed is treated the same as
   * one that was never configured. A predicate that tested for a token
   * string would be the instrument trap this project keeps finding: an
   * answer about what was asked for rather than about what is.
   *
   * A test that holds a session and reads it off `worker.heldSessions` IS a
   * viewer -- an in-process one -- so such tests pass `() => true` and say
   * so. That is a true claim about those tests, not a bypass.
   */
  heldSessionsViewable?: () => boolean;
  /**
   * Spaces this worker's own navigations to the same host apart (design
   * §7.3, ./ats/rate-limit.ts). Default a real `DomainRateLimiter` with
   * its own default interval. Typed as the narrower `RateLimiter`
   * interface (just `reserveDelayMs`) rather than the class, so a test can
   * inject a plain stub/spy instead of a real `DomainRateLimiter` with an
   * injected clock.
   */
  rateLimiter?: RateLimiter;
}

export interface ApplyBotWorker {
  start(): void;
  /**
   * Stops claiming, releases every held session, waits for in-flight jobs to
   * finish, closes the browser. The release comes FIRST and it has to: a held
   * session is an in-flight job parked on a promise, so waiting for in-flight
   * jobs before releasing them would wait forever.
   */
  stop(): Promise<void>;
  /**
   * The browser sessions this worker is holding open past the fill step
   * (ticket 26e06fe). Addressable by job id, readable, releasable -- and
   * nothing more than that: see ./held-sessions.ts for why the `Page` itself
   * is not on offer.
   *
   * IN THIS PROCESS ONLY, which is the open question step 2 inherits. The
   * worker is its own process (see this file's header), so the API server
   * cannot reach this registry at all; streaming a held page to the dashboard
   * needs a transport between the two (a CDP endpoint the API connects to, or
   * an HTTP surface on the worker). That decision is step 2's, and nothing
   * here prejudges it -- but nothing here provides it either.
   */
  readonly heldSessions: HeldSessionRegistry;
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

export function createApplyBotWorker<P>(options: ApplyBotWorkerOptions<P>): ApplyBotWorker {
  const concurrency = options.concurrency ?? 2;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const abandonedAfterMs = options.abandonedAfterMs ?? DEFAULT_ABANDONED_AFTER_MS;
  const recoverySweepIntervalMs =
    options.recoverySweepIntervalMs ?? DEFAULT_RECOVERY_SWEEP_INTERVAL_MS;
  const sweepGuardStaleAfterMs =
    options.sweepGuardStaleAfterMs ??
    Math.max(2 * POSTGRES_QUERY_TIMEOUT_MS, 2 * recoverySweepIntervalMs);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const { logger, submissionFor } = options;
  const rateLimiter = options.rateLimiter ?? new DomainRateLimiter();
  const heldSessions = createHeldSessionRegistry({
    ttlMs: options.heldSessionTtlMs ?? DEFAULT_HELD_SESSION_TTL_MS,
  });
  const maxHeldSessions = options.maxHeldSessions ?? Math.max(1, concurrency - 1);
  // Fail closed: no answer means nobody can see a held page. See the option.
  const heldSessionsViewable = options.heldSessionsViewable ?? (() => false);
  // Mirrors the TTL's guard in ./held-sessions.ts, and for a sharper reason
  // than symmetry: `0` makes `size() >= maxHeldSessions` true before anything
  // is held, so every filled job would be declined with a sentence claiming
  // another application is already open; `NaN` (or anything non-numeric from
  // an env var) makes the same comparison permanently FALSE, silently removing
  // the cap altogether. Both are worse than a startup error, and neither is
  // visible in any log.
  if (!Number.isInteger(maxHeldSessions) || maxHeldSessions < 1) {
    throw new Error(
      `applybot worker misconfigured: maxHeldSessions must be a whole number of at least 1; got ${String(maxHeldSessions)}. 0 would decline every filled job with a sentence saying another application is already held, and a non-number would remove the cap entirely.`,
    );
  }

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
   * PLAN -> FILL -> SUBMIT, in the one order that survives SIGKILL, over
   * whichever half of the §5.5 union this job was handed.
   *
   * Three things are load-bearing and each one is a separate property:
   *
   *  1. `markApplyJobFilling` is reached ONLY through the `"fill" in step`
   *     branch. Under `prep_only` the job never advances past
   *     `navigating`, because nothing is ever filled -- design §5.0's
   *     "happy side effect: phase='filling' now means what its name says".
   *  2. `beginApplyJobSubmit` is AWAITED -- committed -- before
   *     `step.submit` runs, so there is no instant where the form is on
   *     its way to an employer while the row still reads pre-submit.
   *     Reverse those two and ticket c71be74 is undone.
   *  3. Every step checks the lease, so a worker the recovery sweep has
   *     already given up on stops here instead of submitting an
   *     application the new owner is also about to submit.
   *
   * Returns how the job ended, because two of the three endings are not
   * successes and `execute` must not record them as one: a PAUSE is a
   * terminal state this function has already written (`needs_human`,
   * pre-submit, resumable -- design §6.8), and a RELEASED HOLD is a job that
   * filled a form nobody submitted, which `execute` records with
   * `recordApplyJobError` and the sentence the release carries (ticket
   * 26e06fe).
   */
  async function runSubmission(
    page: Page,
    job: ClaimedApplyJob,
    step: ApplyBotSubmission<P>,
  ): Promise<SubmissionEnd> {
    const planned = await step.plan(page, job);
    if (planned.kind === "pause") {
      return await pause(job, planned.summary, planned.questions, "planning the application");
    }

    // ---- THE ONE PLACE THE FILL DECISION IS MADE, and it is two
    // independent checks that must BOTH pass.
    //
    // `"fill" in step` is the STRUCTURAL one (design §5.5): a `prep_only`
    // user's capability has no such property, so there is nothing to call
    // however this code is rewritten. `planned.kind` is the DECLINED one
    // (design §6.3): the destination policy is only knowable after the
    // browser has opened the posting, by which time a `submit_on_behalf`
    // user's worker already holds all three functions -- so `plan` refuses
    // by returning an outcome that carries no prepared application, rather
    // than by setting a flag someone has to remember to read.
    if (!("fill" in step) || planned.kind !== "fill") {
      logger.info(
        {
          jobId: job.id,
          filled: false,
          reason: planned.kind === "prepared-only" ? planned.reason : "no fill capability",
        },
        "applybot prepared an application without filling it",
      );
      return RAN;
    }

    if (!(await markApplyJobFilling(job.id, job.leaseId))) {
      throw new ApplyJobLeaseLostError(job.id, "filling the form");
    }
    const filled = await step.fill(page, job, planned.prepared);
    if (filled.kind === "pause") {
      return await pause(job, filled.summary, filled.questions, "filling the form");
    }
    if (filled.kind === "hold") {
      // ---- THE FILL STEP ENDED AND THE PAGE STAYS OPEN (ticket 26e06fe).
      // Returns only once the session has been released, so the context,
      // the page and this job's egress proxy all stay up meanwhile. Note
      // where this sits: BEFORE `beginApplyJobSubmit`, so a held session
      // that nobody presses has not approached the submit boundary,
      // `submit_attempted_at` is still NULL, and `step.submit` is reachable
      // from here by exactly one path -- a human pressing Submit on the
      // dashboard (ticket 35b79cd). See `holdFilledSession`.
      return await holdFilledSession(page, job, step, planned.prepared);
    }

    const attempt = await crossBoundaryAndSubmit(page, job, step, planned.prepared);
    if (attempt.kind === "not-mine") {
      throw new ApplyJobLeaseLostError(job.id, attempt.at);
    }
    if (attempt.kind === "unresolved") {
      throw attempt.error;
    }
    return RAN;
  }

  /**
   * THE SUBMIT BOUNDARY, CROSSED IN ONE PLACE AND ONLY ONE (ticket 35b79cd
   * extracted this out of `runSubmission` unchanged).
   *
   * There are now TWO callers -- the `filled` branch above, which is
   * ApplyBot asking, and a user's press on a held page, which is Nicole
   * asking -- and the ordering they share is the whole crash-safety story:
   *
   *   1. `beginApplyJobSubmit` is AWAITED -- committed -- before
   *      `step.submit` runs, so there is no instant where the form is on
   *      its way to an employer while the row still reads pre-submit.
   *      Reverse those two and ticket c71be74 is undone.
   *   2. False from it means the lease is gone, which means NOTHING WAS
   *      SENT: it is the one outcome here that is safe to describe that
   *      way, because it happens strictly before the click.
   *   3. `markApplyJobSubmitted` only afterwards, and its own failure is
   *      not a reason to claim nothing happened.
   *
   * **WRITING IT TWICE WAS THE ALTERNATIVE AND WOULD HAVE BEEN THE DEFECT.**
   * Two copies of a three-step ordering, one of them in a callback reached
   * from an HTTP handler, is how a later edit fixes one and not the other.
   *
   * RETURNS RATHER THAN THROWS, which is what lets the press path answer
   * "nothing was sent" honestly without having to classify an exception:
   * `not-mine` is pre-click, `unresolved` is post-click, and the caller in
   * the `filled` branch converts them straight back into the two throws it
   * used to make itself, byte for byte.
   */
  async function crossBoundaryAndSubmit(
    page: Page,
    job: ClaimedApplyJob,
    step: ApplyBotPlanFillSubmit<P>,
    prepared: P,
  ): Promise<SubmitAttempt> {
    if (!(await beginApplyJobSubmit(job.id, job.leaseId))) {
      return { kind: "not-mine", at: "about to submit" };
    }
    // ---- THE SUBMIT BOUNDARY. The row now says 'submitting' on disk. ----
    try {
      await step.submit(page, job, prepared);
    } catch (err) {
      return { kind: "unresolved", error: err };
    }
    if (!(await markApplyJobSubmitted(job.id, job.leaseId))) {
      // The submit DID happen. Nothing to do but let the sweep's
      // 'submitting' branch surface it to the user; this worker has no
      // right to write to the row any more.
      return {
        kind: "unresolved",
        error: new ApplyJobLeaseLostError(job.id, "recording a completed submission"),
      };
    }
    return { kind: "submitted" };
  }

  /**
   * Design §6.8's pause: `needs_human`, phase UNCHANGED so it stays
   * pre-submit, and the questions in their own table.
   *
   * `pauseApplyJobForQuestions` refuses a job at or past the submit
   * boundary (jobs.ts), which is why this is safe to call from anywhere in
   * the step sequence: a stop past the boundary is not a pause, it is an
   * unknown submit, and it has to go through recordApplyJobError instead.
   */
  async function pause(
    job: ClaimedApplyJob,
    summary: string,
    questions: readonly ApplyJobQuestionDraft[],
    at: string,
  ): Promise<SubmissionEnd> {
    const outcome = await pauseApplyJobForQuestions(job.id, job.leaseId, summary, questions);
    if (outcome !== "paused") {
      throw new ApplyJobLeaseLostError(job.id, at);
    }
    logger.info(
      { jobId: job.id, userId: job.userId, questions: questions.length },
      "applybot paused to ask the user",
    );
    return PAUSED;
  }

  /**
   * HOLDS THIS JOB'S FILLED PAGE OPEN (ticket 26e06fe) and does not return
   * until it is released -- by the TTL, by an explicit `release`, or by
   * `stop()` closing the registry. See ./held-sessions.ts for the mechanism
   * and for the argument about the TTL's length.
   *
   * THE ROW IS NOT WRITTEN HERE, and that is deliberate. While the session
   * is held the row says exactly what is true: `running`, phase `filling`,
   * lease held, heartbeat beating, `finished_at` NULL, `error` NULL,
   * `submit_attempted_at` NULL. No new status, no new phase, no migration --
   * because "this job has not finished" is not a new state, and writing a
   * durable `held` onto a row whose liveness dies with this process would be
   * claiming a persistence the session does not have. That is the failure
   * that started this epic, in a new costume.
   *
   * CAPACITY. `maxHeldSessions` keeps holds from consuming every slot (at
   * `concurrency: 1` it is the only slot, by design -- see the option's own
   * doc comment). A job that cannot be held is not held, and ends with the
   * `"declined"` sentence, which says another application is being held and
   * to try again shortly -- not that the reader should go and finish it,
   * because the session in the way is another user's. Checked before the
   * hold, never after: a job that has already parked cannot be un-parked to
   * make room.
   *
   * AND SINCE STEP 3 (ticket 35b79cd) A HOLD HAS TWO ENDINGS, NOT ONE. It
   * can end the way it always did -- nobody pressed anything, and the row
   * gets `heldSessionEndReason`'s sentence saying so -- or it can end
   * because SHE PRESSED SUBMIT, in which case the job's ending is the
   * submit's: `succeeded` at phase `submitted`, or §5.4's question at phase
   * `submitting`. The `submitOnUserRequest` callback below is the entire
   * difference, and everything it does goes through
   * `crossBoundaryAndSubmit`, the same ordering ApplyBot's own click uses.
   *
   * **NOTHING HERE DECIDES TO PRESS.** There is no timer, no fallback and
   * no "submit it if she has not by the time the TTL runs out" -- a hold
   * nobody presses expires and the employer never hears about it, which is
   * the whole point after three applications were burned by a submit-time
   * bot check only a human can satisfy (ticket af267d5).
   */
  async function holdFilledSession(
    page: Page,
    job: ClaimedApplyJob,
    step: ApplyBotPlanFillSubmit<P>,
    prepared: P,
  ): Promise<SubmissionEnd> {
    // ---- CAN ANYBODY SEE IT? Asked FIRST, before capacity, because
    // "nothing can show this page" is true regardless of how many pages are
    // held -- and because it is the cheaper and more fundamental refusal.
    //
    // FOUND AT THIS TICKET'S MERGE GATE, against her actual environment:
    // `APPLYBOT_WORKER_CONTROL_TOKEN` is not set on Nicole's worker (by
    // deliberate choice -- see ./worker-control.ts), and her worker logs
    // that on boot. Without this check the next job she queued would have
    // filled the form, held the page for five minutes, stalled her entire
    // queue, shown her nothing, and ended `failed`. Declining immediately
    // with a sentence that says why is the honest version of the same
    // outcome, and it costs her a few seconds instead of five minutes.
    //
    // NOTE WHAT THIS BRANCH DELIBERATELY DOES NOT DO: fall through to
    // `crossBoundaryAndSubmit`. ApplyBot pressing Submit itself is the
    // behaviour three burned applications argue against (ticket af267d5),
    // and restoring it is Nicole's decision, not a fallback.
    if (!heldSessionsViewable()) {
      logger.info(
        { jobId: job.id, userId: job.userId },
        "applybot filled an application but no held-session control surface is listening, so there is nothing that could show the page; not holding it (set APPLYBOT_WORKER_CONTROL_TOKEN to turn the live view on)",
      );
      return {
        kind: "held-released",
        cause: "unviewable",
        reason: heldSessionEndReason("unviewable", heldSessions.ttlMs),
        heldForMs: 0,
      };
    }
    if (heldSessions.size() >= maxHeldSessions) {
      logger.info(
        { jobId: job.id, userId: job.userId, held: heldSessions.size(), maxHeldSessions },
        "applybot filled an application but is already holding its limit; not holding this one",
      );
      return {
        kind: "held-released",
        cause: "declined",
        reason: heldSessionEndReason("declined", heldSessions.ttlMs),
        heldForMs: 0,
      };
    }
    logger.info(
      { jobId: job.id, userId: job.userId, ttlMs: heldSessions.ttlMs },
      "applybot is holding a filled application open for the user",
    );
    /**
     * What her press decided, if she pressed. Read after the hold resolves,
     * because the press happens on an HTTP handler's stack (the worker's
     * control surface) and this function is parked on `hold()` throughout.
     *
     * A one-field object and not a bare `let`, for the same TypeScript
     * reason `execute`'s `step` below is: a local assigned only inside a
     * callback keeps its initializer's narrowing, and `pressed === null`
     * afterwards would be flagged as a comparison that cannot be false.
     */
    const press: { outcome: SubmitAttempt | null } = { outcome: null };

    const released = await heldSessions.hold({
      jobId: job.id,
      userId: job.userId,
      applicationId: job.applicationId,
      page,
      /**
       * SHE PRESSED SUBMIT (ticket 35b79cd). The only thing in this system
       * that reaches `step.submit` for a held page, and it is called by
       * nothing but `HeldPageReader.submitOnUserRequest`, which is called
       * by nothing but one HTTP route that requires her own session cookie.
       *
       * IT CROSSES THE BOUNDARY THROUGH THE SAME FUNCTION AS APPLYBOT'S OWN
       * CLICK, so there is one ordering in this file and not two -- see
       * `crossBoundaryAndSubmit`. What it adds is the translation from that
       * ordering's three endings into the three things worth telling the
       * person who just pressed a button and is watching the page.
       */
      async submitOnUserRequest(): Promise<HeldPageSubmitOutcome> {
        let attempt: SubmitAttempt;
        try {
          attempt = await crossBoundaryAndSubmit(page, job, step, prepared);
        } catch (err) {
          // A THROW FROM THE BOUNDARY ITSELF -- a database exception out of
          // `beginApplyJobSubmit` or `markApplyJobSubmitted`, not out of
          // `step.submit`, which `crossBoundaryAndSubmit` already catches.
          //
          // **THIS CATCH IS A REVIEW FIX AND IT WAS NOT DECORATION.**
          // Without it `press.outcome` stayed null, so `holdFilledSession`
          // below could not tell a press from no press at all: it returned
          // `held-released` with cause `"submitted"`, and `execute` then
          // wrote that cause's sentence -- "You pressed Submit ... the
          // application's own row says what happened next" -- ONTO THE ROW
          // THAT SENTENCE POINTS AT, and logged "applybot filled an
          // application that was never submitted" for one that HAD been
          // sent. Demonstrated by fault injection with the employer's POST
          // on the wire, so the row was lying about a real application.
          //
          // UNRESOLVED AND NEVER "nothing was sent": the throw may have
          // landed on either side of the click, which is §5.4's whole
          // point. The error travels out unchanged so
          // `recordApplyJobError` gets the real message and the phase
          // decides the status in SQL, exactly as for any other
          // post-boundary stop.
          attempt = { kind: "unresolved", error: err };
        }
        press.outcome = attempt;
        if (attempt.kind === "submitted") {
          return { kind: "submitted" };
        }
        if (attempt.kind === "not-mine") {
          // STRICTLY PRE-CLICK, which is why this sentence is allowed to
          // say that nothing was sent. `beginApplyJobSubmit` refused, so
          // the row never reached 'submitting' and no control was pressed.
          return {
            kind: "refused",
            reason:
              "ApplyBot no longer had hold of this application when you pressed Submit, so it did not press anything. Nothing was sent to the employer. Run it again when you are ready.",
          };
        }
        // POST-CLICK. §5.4's two-verdict rule: there is no "definitely not
        // submitted" from here, so this must not imply one. The row carries
        // the full question (`recordApplyJobError`, from the phase, in SQL);
        // this is the line she reads in the panel she pressed it from.
        return {
          kind: "unresolved",
          reason:
            "Submit was pressed, and ApplyBot could not establish that the application went through. It will not try again. This application's own row says what it saw.",
        };
      },
    });
    logger.info(
      { jobId: job.id, userId: job.userId, ...released },
      "applybot released a held application",
    );
    if (released.cause === "submitted" && press.outcome === null) {
      // UNREACHABLE BY CONSTRUCTION, AND GUARDED ANYWAY (review fix).
      //
      // MEASURED, NOT ASSUMED, and the measurement says this branch is
      // belt-and-braces: deleting JUST this `if` leaves
      // test/applybot-held-session-submit.test.ts green (7/7), while
      // deleting the `catch` above it kills the boundary-threw test. So the
      // `catch` is what does the work and this is the second lock. Same
      // posture -- and the same honesty about it -- as the deliberately
      // redundant `abort.abort()` in ./routes.ts's stream `finally`.
      // It stays because a `held-released` sentence written after a press
      // is the worst lie this feature can tell, and because the next person
      // to add an `await` inside the callback above has no other tripwire.
      // `"submitted"` is released by exactly one thing -- a press settling
      // -- and the callback above now records an outcome on every path
      // including a throw. So reaching here would mean the registry
      // released with that cause without the press having run, and the one
      // thing that must NOT then happen is falling through to the
      // `held-released` sentence below, which says the page was let go
      // unsubmitted. A press happened; what it did is unknown; that is
      // §5.4's default and the sentence for it already exists.
      throw new ApplySubmitBoundaryError(
        `applybot job ${job.id}: Submit was pressed on its held page and this worker did not record what the press did`,
        UNKNOWN_SUBMIT_REASON,
      );
    }
    if (press.outcome !== null) {
      // SHE PRESSED IT, so this job's ending is the submit's and not the
      // hold's: `held-released` means "filled and never submitted", and
      // recording that sentence over a real submission would be the worst
      // lie this feature could tell.
      const attempt = press.outcome;
      if (attempt.kind === "not-mine") {
        throw new ApplyJobLeaseLostError(job.id, attempt.at);
      }
      if (attempt.kind === "unresolved") {
        throw attempt.error;
      }
      return RAN;
    }
    return { kind: "held-released", ...released };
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
      // Per-destination-domain rate limiting (design §7.3, ./ats/rate-limit.ts):
      // spread this worker's own navigations to the same host apart rather
      // than letting several queued applications to one employer's board
      // look like a burst. Keyed on the job's STORED url, before any
      // navigation -- see rate-limit.ts's header for why that is an honest
      // bound rather than a complete one.
      //
      // THIS SLEEP CANNOT CAUSE A JOB TO BE DECLARED ABANDONED, at any
      // `concurrency` or any interval -- not because the wait is bounded
      // (it is bounded by `concurrency * interval` in the worst case where
      // every in-flight slot shares a host, which at the defaults of both
      // is 40s, not the single interval a tighter-sounding bound might
      // suggest, and `parseConcurrency` has no upper bound at all), but
      // because `heldLeases.set(job.id, job.leaseId)` above already ran
      // before this sleep starts, and `beat()`'s heartbeat on a timer keeps
      // every held lease's `heartbeat_at` current regardless of what the
      // job is doing. `recoverAbandonedApplyJobs` measures staleness from
      // that heartbeat, not from when the job was claimed or how long any
      // one step takes -- so a job sleeping here looks exactly as alive to
      // the sweep as one that is mid-navigation. A length on this sleep
      // only matters for how long a user waits, never for whether the job
      // survives to run.
      const host = hostnameOf(job.jobUrl);
      if (host !== null) {
        const rateLimitDelayMs = rateLimiter.reserveDelayMs(host);
        if (rateLimitDelayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, rateLimitDelayMs));
        }
      }
      const browser = await getBrowser();
      const submission = submissionFor === undefined ? undefined : await submissionFor(job);
      // A pause is terminal and already written. Tracked here rather than
      // thrown, because it is not an error: the row is needs_human,
      // pre-submit and resumable, and markApplyJobSucceeded below must not
      // run over it.
      //
      // A one-field object and not a `let`: TypeScript narrows a local to
      // its initializer and does not follow an assignment made inside a
      // callback, so `ended === "paused"` below would be flagged as a
      // comparison that cannot be true. A property's narrowing is dropped
      // at the next function call, which is what makes this spelling work.
      const step = { ended: RAN };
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
            submission === undefined
              ? undefined
              : async (page) => {
                  step.ended = await runSubmission(page, job, submission);
                },
        },
      );
      if (step.ended.kind === "paused") {
        logger.info(
          { ...logContext, ...result, durationMs: Date.now() - started },
          "applybot job stopped to ask the user",
        );
        return;
      }
      if (step.ended.kind === "held-released") {
        // A FILLED FORM NOBODY SUBMITTED (ticket 26e06fe). Recorded through
        // recordApplyJobError, which reads the phase in SQL: the phase is
        // still `filling`, so the row becomes `failed` with this sentence as
        // its `error`. `failed` rather than `succeeded` because the job did
        // not do what it was queued to do, and rather than a new status
        // because `failed` already means the right things -- terminal, not
        // auto-retried, and absent from ACTIVE_STATUSES, so she can simply
        // press "Apply with ApplyBot" again. The sentence itself says that
        // nothing reached the employer; see heldSessionEndReason.
        const outcome = await recordApplyJobError(job.id, job.leaseId, step.ended.reason);
        logger.info(
          {
            ...logContext,
            ...result,
            cause: step.ended.cause,
            heldForMs: step.ended.heldForMs,
            outcome,
            durationMs: Date.now() - started,
          },
          "applybot filled an application that was never submitted",
        );
        return;
      }
      const recorded = await markApplyJobSucceeded(job.id, job.leaseId, result);
      logger.info(
        { ...logContext, ...result, durationMs: Date.now() - started, recorded },
        "applybot job succeeded",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // WHICH QUESTION A POST-BOUNDARY STOP ASKS (design §5.4's "Reasons,
      // so the three needs_human cases ask different questions"; ticket
      // 98c9697). `recordApplyJobError` has always taken this sentence and
      // always decided the STATUS itself, in SQL, from the phase -- so
      // this line changes what the user is TOLD and can never change
      // whether the job is `failed` or `needs_human`. Anything that is not
      // an ApplySubmitBoundaryError keeps the default "I do not know",
      // which is the only honest thing to say about an exception that may
      // or may not have been thrown after the employer received the form.
      const boundaryReason =
        err instanceof ApplySubmitBoundaryError ? err.boundaryReason : UNKNOWN_SUBMIT_REASON;
      let outcome: string;
      try {
        outcome = await recordApplyJobError(job.id, job.leaseId, message, boundaryReason);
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
    heldSessions,
    start() {
      if (loopPromise !== null) {
        return;
      }
      stopping = false;
      // A worker that was stopped and started again may hold sessions again.
      heldSessions.open();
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
      // ---- BEFORE ANY WAIT, AND THAT ORDER IS LOAD-BEARING (ticket
      // 26e06fe). A held session is an in-flight job parked on a promise that
      // only a release resolves, so `await Promise.all(inFlight)` below would
      // wait for the TTL -- minutes -- or forever. `close` also REFUSES later
      // holds, which closes the race where a job finishes filling after this
      // line and parks on a hold nobody is left to release.
      //
      // Each released job then records its own row on the way out, with the
      // "ApplyBot was restarted" sentence, so a restart -- which the PM does
      // routinely -- tells the user what happened instead of leaving a row
      // that says `running` until the sweep notices. A SIGKILL still cannot
      // run this, and the honest answer there is the one that was already
      // true for every pre-submit crash: the heartbeat stops, and up to
      // `abandonedAfterMs` later the recovery sweep requeues the job and it
      // fills again from scratch.
      heldSessions.close("shutdown");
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
