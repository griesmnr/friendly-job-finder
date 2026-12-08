import type { DataSourceId } from "@friendly-job-finder/shared";
import type { FastifyInstance } from "fastify";
import { findLatestResumeFileForUser } from "../db/queries.js";
import type { SearchRunTrigger } from "../db/types.js";
import type { AnthropicMessagesClient } from "../integrations/anthropic/client.js";
import {
  type ScoringConcurrencyLimiter,
  createBoundedScoreJob,
  createScoringConcurrencyLimiter,
} from "../matching/scoreBatch.js";
import { type ScoreJobFn, createScoreJob, disabledScoreJob } from "../matching/scoring.js";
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
  /**
   * Match-scoring wiring (ticket ef3d963, epic 9e55f38's scope-gap
   * comment). `null` (the default everywhere except production -- see
   * src/app.ts's BuildAppOptions) means scoring stays off: run() below
   * never fetches a resume and passes runJobSearch the untouched
   * disabledScoreJob default, the same "feature present but nothing
   * configured yet" contract searchSources={} and resumeAnalyzer's
   * disabledResumeAnalyzer default already use. src/server.ts is the one
   * place that passes the real, ANTHROPIC_API_KEY-backed client -- the
   * SAME client instance createClaudeResumeAnalyzer is built from there,
   * mirroring that file's disabledResumeAnalyzer-vs-
   * createClaudeResumeAnalyzer decision pattern exactly, just one level
   * further out (a client, not an already-built analyzer/scorer),
   * because a scorer additionally needs THIS user's resume bytes, fetched
   * fresh per search -- see buildScoreJob below.
   */
  anthropicClient: AnthropicMessagesClient | null;
}

/** Loggable facts about a failure fetching a user's resume bytes for
 * scoring -- same shape and reasoning as describeError below (never the
 * error's own message, which could echo query/connection details). */
function describeResumeFetchError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) return { errorName: err.name };
  return { errorName: typeof err };
}

/**
 * Builds this search run's ScoreJobFn (ticket ef3d963): `disabledScoreJob`
 * when scoring isn't configured or this user has no linked resume to score
 * against, otherwise the REAL Claude-backed scorer (dc340aa's
 * createScoreJob, bound to THIS user's current resume bytes -- fetched
 * fresh here, never cached across runs, since a user can replace their
 * resume between searches) wrapped in ef3d963's bounded-concurrency batch
 * runner (createBoundedScoreJob) before it is ever handed to runJobSearch.
 *
 * `limiter` is passed in, NOT constructed here, and that is load-bearing
 * (review fix, round 2): createSearchScheduler below builds exactly ONE
 * ScoringConcurrencyLimiter for the lifetime of the process and passes the
 * SAME instance into every call to this function, across every user and
 * every run -- see createScoringConcurrencyLimiter's own doc comment in
 * src/matching/scoreBatch.ts for why a fresh limiter per run (this
 * function's first version) silently multiplied the real in-flight cap by
 * however many runs happened to overlap.
 *
 * THAT ORDERING IS THE WHOLE POINT OF THIS TICKET, NOT AN IMPLEMENTATION
 * DETAIL: there is no code path here, or anywhere else JobSearchDeps.scoreJob
 * is set, that plugs createScoreJob's REAL network-calling function straight
 * into a search run without first passing it through createBoundedScoreJob
 * -- see src/matching/scoreBatch.ts's own header comment and
 * src/matching/scoring.ts's module doc comment (point 2) for the unbounded-
 * concurrency hazard that ordering exists to close off.
 *
 * NEVER THROWS: a failure fetching this user's resume bytes (a dropped
 * connection, not this function's problem to solve) is logged and treated
 * exactly like "no resume on file" -- this search run's postings must not
 * fail, or even be delayed, because scoring's own setup step had a bad day.
 * Mirrors fetchFromSource/dispatchScoring's own "isolate, never propagate"
 * posture in src/search/run.ts for the identical reason.
 */
async function buildScoreJob(
  app: FastifyInstance,
  userId: string,
  anthropicClient: AnthropicMessagesClient | null,
  limiter: ScoringConcurrencyLimiter,
): Promise<ScoreJobFn> {
  if (anthropicClient === null) return disabledScoreJob;

  let resume: { resumeId: string; fileBytes: Buffer } | null;
  try {
    resume = await findLatestResumeFileForUser(userId);
  } catch (err) {
    app.log.warn(
      { userId, ...describeResumeFetchError(err) },
      "failed to fetch resume bytes for match-scoring; scoring is disabled for this search run only",
    );
    return disabledScoreJob;
  }
  if (resume === null) return disabledScoreJob;

  return createBoundedScoreJob(createScoreJob(anthropicClient, resume.fileBytes), limiter);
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

  // ONE limiter for the lifetime of this scheduler (hence this process),
  // constructed OUTSIDE run() below and shared by every call to
  // buildScoreJob -- across every user and every run, including two runs
  // that overlap because scoring (fire-and-forget, outliving the run that
  // started it) is still draining from an earlier run when a later one
  // starts. See createScoringConcurrencyLimiter's own doc comment in
  // src/matching/scoreBatch.ts: a limiter built fresh per run, inside
  // run(), would let the real in-flight cap multiply by however many runs
  // happen to overlap -- exactly the hazard this ticket exists to close.
  const scoringLimiter = createScoringConcurrencyLimiter();

  /**
   * Runs one search to completion and logs the outcome. NEVER throws and
   * never rejects -- trigger() below is fire-and-forget, so nothing is
   * ever there to catch a rejection from this.
   */
  async function run(userId: string, triggeredBy: SearchRunTrigger): Promise<void> {
    const startedAt = Date.now();
    try {
      const scoreJob = await buildScoreJob(app, userId, deps.anthropicClient, scoringLimiter);
      const outcome = await runJobSearch(userId, { sources: deps.sources, triggeredBy, scoreJob });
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
