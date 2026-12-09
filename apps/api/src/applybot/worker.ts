import { type Browser, chromium } from "playwright";
import { type BrowserJobOptions, runBrowserJob } from "./browser-job.js";
import {
  type ClaimedApplyJob,
  claimNextApplyJob,
  failStaleRunningApplyJobs,
  markApplyJobFailed,
  markApplyJobSucceeded,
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
// --------------------------------------------------------------------------

/**
 * Headless Chromium for ApplyBot. Every request a job's context makes goes
 * through that job's egress proxy (./egress.ts), except WebRTC's UDP, which
 * a proxy setting does not cover. Restricting WebRTC to proxied transport
 * closes that: STUN/TURN/ICE to an internal address is never sent directly.
 */
export function launchFilteredChromium(): Promise<Browser> {
  return chromium.launch({
    headless: true,
    args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
  });
}

export interface WorkerLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface ApplyBotWorkerOptions {
  screenshotDir: string;
  /** Max browser contexts (jobs) open at once. Default 2 -- see the ticket's learnings note. */
  concurrency?: number;
  /** How long to wait after finding nothing to claim. Default 1000ms. */
  pollIntervalMs?: number;
  navigationTimeoutMs?: number;
  /** A 'running' row older than this is treated as abandoned. Default 10 minutes. */
  staleAfterMs?: number;
  logger: WorkerLogger;
  /** Defaults to launching headless Chromium. */
  launchBrowser?: () => Promise<Browser>;
  /** Passed through to runBrowserJob; test-only. */
  beforeClose?: BrowserJobOptions["beforeClose"];
  /** Passed through to runBrowserJob; test-only (see ./egress.ts). */
  egress?: BrowserJobOptions["egress"];
}

export interface ApplyBotWorker {
  start(): void;
  /** Stops claiming, waits for in-flight jobs to finish, closes the browser. */
  stop(): Promise<void>;
}

const STALE_SWEEP_INTERVAL_MS = 60_000;

export function createApplyBotWorker(options: ApplyBotWorkerOptions): ApplyBotWorker {
  const concurrency = options.concurrency ?? 2;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const staleAfterMs = options.staleAfterMs ?? 10 * 60_000;
  const launchBrowser = options.launchBrowser ?? launchFilteredChromium;
  const { logger } = options;

  const inFlight = new Set<Promise<void>>();
  let stopping = false;
  let loopPromise: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  let browserPromise: Promise<Browser> | null = null;
  let lastStaleSweep = 0;

  // One Chromium process shared by all jobs; each job gets its own context.
  // Relaunched if it crashed (disconnected) since the last job.
  function getBrowser(): Promise<Browser> {
    if (browserPromise === null) {
      const launching = launchBrowser().then((browser) => {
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

  async function execute(job: ClaimedApplyJob): Promise<void> {
    const started = Date.now();
    const logContext = { jobId: job.id, userId: job.userId, applicationId: job.applicationId };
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
          screenshotDir: options.screenshotDir,
          navigationTimeoutMs: options.navigationTimeoutMs,
          beforeClose: options.beforeClose,
          egress: options.egress,
        },
      );
      const recorded = await markApplyJobSucceeded(job.id, result);
      logger.info(
        { ...logContext, ...result, durationMs: Date.now() - started, recorded },
        "applybot job succeeded",
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        await markApplyJobFailed(job.id, message);
      } catch (markErr) {
        logger.error({ ...logContext, err: markErr }, "applybot could not record job failure");
      }
      logger.error(
        { ...logContext, error: message, durationMs: Date.now() - started },
        "applybot job failed",
      );
    }
  }

  async function sweepStaleIfDue(): Promise<void> {
    if (Date.now() - lastStaleSweep < STALE_SWEEP_INTERVAL_MS) {
      return;
    }
    lastStaleSweep = Date.now();
    const reaped = await failStaleRunningApplyJobs(staleAfterMs);
    if (reaped > 0) {
      logger.info({ reaped, staleAfterMs }, "applybot failed stale running jobs");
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
        await sweepStaleIfDue();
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
    },
    async stop() {
      stopping = true;
      wake?.();
      await loopPromise;
      loopPromise = null;
      await Promise.all(inFlight);
      if (browserPromise !== null) {
        const browser = await browserPromise.catch(() => null);
        browserPromise = null;
        await browser?.close();
      }
    },
  };
}
