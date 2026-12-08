import type { DataSourceId } from "@friendly-job-finder/shared";
import type { FastifyInstance } from "fastify";
import type { SearchRunTrigger } from "../db/types.js";
import type { JobSource } from "../sources/types.js";
import { SearchRunUserGoneError, runJobSearch } from "./run.js";

/**
 * Live search scheduling (ticket 395fabc, epic c8d2314): the per-user "is
 * a search already running" tracker and fire-and-forget trigger POST
 * /search/run and GET /search/status share (wired in src/app.ts).
 *
 * THIS MIRRORS src/resumes/analysis.ts's ResumeAnalysisScheduler /
 * createResumeAnalysisScheduler ON PURPOSE -- read that file's doc
 * comment first if you haven't. Same race-proof "claim before any await"
 * in-process Map, same per-key isolation (there: per resume id; here: per
 * user id), same onClose drain so a graceful shutdown lets an in-flight
 * run finish and close its row, and the same reason the tracker lives in
 * process memory rather than the database: it is exact for a single API
 * process, and after a restart nothing is actually in flight, so
 * reporting "not running" is correct rather than a guess.
 *
 * ONE DELIBERATE DIFFERENCE. ResumeAnalysisScheduler.schedule() is void
 * and silently no-ops on a duplicate call: its only caller (the OAuth
 * callback) never needs to know whether it actually started anything, and
 * "is it still running" is answered separately by isAnalyzing(). POST
 * /search/run's whole job is to tell the CALLER whether this request
 * started a run or must be rejected (409) -- so trigger() below returns a
 * boolean instead of being void.
 */
export interface SearchScheduler {
  /**
   * Starts a search run for `userId` in the background and returns `true`
   * -- UNLESS one is already running for this user in this process, in
   * which case it starts nothing and returns `false`.
   *
   * Fire-and-forget: on `true`, this returns immediately, before the run
   * has fetched anything; the run itself never throws or rejects back to
   * the caller (see the module-level run() below) and is drained by
   * `app`'s onClose hook.
   *
   * RACE-PROOF, THE SAME WAY AS schedule() ABOVE: the already-running
   * check and the claim that follows it are synchronous, with no `await`
   * between them, so two trigger() calls for the SAME user in this
   * process can never both start a run, however their callers' requests
   * interleave. Per-user, not global: a call for a DIFFERENT user is
   * never affected by one already running, because the claim is keyed by
   * userId.
   */
  trigger(userId: string, triggeredBy?: SearchRunTrigger): boolean;
  /** Whether a search for this user is running in this process right now. */
  isRunning(userId: string): boolean;
}

export interface SearchSchedulerDeps {
  /**
   * The adapters to search, keyed by data source id -- passed straight
   * through to runJobSearch's JobSearchDeps.sources. `{}` (the default
   * everywhere except production; see src/app.ts's BuildAppOptions and
   * src/search/sources.ts) means every data source a user selected
   * reports "no adapter configured", a safe, non-fatal outcome (see
   * runJobSearch) -- the same "feature present but nothing configured
   * yet" contract src/resumes/analysis.ts's disabledResumeAnalyzer uses.
   */
  sources: Partial<Record<DataSourceId, JobSource>>;
}

/** Loggable facts about a failure -- class name and HTTP status only, same
 * shape and reasoning as src/resumes/analysis.ts's describeError (never
 * the error's own message: it can echo request/response content). */
function describeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    return { errorName: err.name, ...(typeof status === "number" ? { status } : {}) };
  }
  return { errorName: typeof err };
}

/**
 * Builds the scheduler POST /search/run and GET /search/status share.
 * See SearchScheduler's doc comment for the concurrency contract.
 */
export function createSearchScheduler(
  app: FastifyInstance,
  deps: SearchSchedulerDeps,
): SearchScheduler {
  const inFlight = new Map<string, Promise<void>>();
  app.addHook("onClose", async () => {
    await Promise.all(inFlight.values());
  });

  /**
   * Runs one search to completion and logs the outcome. NEVER throws and
   * never rejects -- trigger() below is fire-and-forget, so nothing is
   * ever there to catch a rejection from this.
   */
  async function run(userId: string, triggeredBy: SearchRunTrigger): Promise<void> {
    const startedAt = Date.now();
    try {
      const outcome = await runJobSearch(userId, { sources: deps.sources, triggeredBy });
      app.log.info(
        {
          userId,
          runId: outcome.runId,
          durationMs: Date.now() - startedAt,
          newApplicationCount: outcome.newApplicationCount,
        },
        "search run completed",
      );
    } catch (err) {
      if (err instanceof SearchRunUserGoneError) {
        // Expected and informational, not a crash: the user was deleted,
        // either while this run was in flight, or (ticket 2a1b1d2)
        // before the run was even created (e.g. scripts/reset-user.ts).
        // See 615f83c's merge comment (follow-up #2), which flagged this
        // exact case for whoever built this scheduler.
        app.log.info({ userId, runId: err.runId }, "search run stopped: user no longer exists");
        return;
      }
      app.log.warn(
        { userId, durationMs: Date.now() - startedAt, ...describeError(err) },
        "search run failed",
      );
    }
  }

  return {
    trigger(userId, triggeredBy = "manual") {
      // Synchronous check-and-claim, no `await` between them -- see the
      // interface doc comment above and
      // src/resumes/analysis.ts's createResumeAnalysisScheduler for the
      // interleaving this closes off (a review finding there: an earlier
      // read-then-act DB check let two concurrent calls both pass).
      if (inFlight.has(userId)) return false;
      const task = run(userId, triggeredBy).finally(() => inFlight.delete(userId));
      inFlight.set(userId, task);
      return true;
    },
    isRunning(userId) {
      return inFlight.has(userId);
    },
  };
}
