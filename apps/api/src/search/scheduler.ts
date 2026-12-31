import type { DataSourceId } from "@friendly-job-finder/shared";
import type { FastifyInstance } from "fastify";
import { findSelectedResumeFilesForUser } from "../db/queries.js";
import type { SearchRunTrigger } from "../db/types.js";
import type { AnthropicMessagesClient } from "../integrations/anthropic/client.js";
import {
  type ScoringConcurrencyLimiter,
  createBoundedScoreJob,
  createScoringConcurrencyLimiter,
} from "../matching/scoreBatch.js";
import { createScoreJob } from "../matching/scoring.js";
import { type ScoringClaims, createScoringClaims } from "../matching/scoringClaims.js";
import { MAX_SELECTED_RESUMES_FOR_SCORING } from "../resumes/config.js";
import { drainWithTimeout } from "../shutdown-drain.js";
import type { JobSource } from "../sources/types.js";
import { sweepMissingScores } from "./missingScores.js";
import {
  type JobSearchDeps,
  type ScoringTarget,
  SearchRunUserGoneError,
  runJobSearch,
} from "./run.js";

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
  /**
   * SCORES ONE APPLICATION'S MISSING (application, checked resume) PAIRS
   * AND RETURNS IMMEDIATELY -- ticket 8c8a3f8, called by PUT
   * /applications/:id/job-description after a successful save.
   *
   * THE DEFECT IT EXISTS FOR. ./missingScores.ts's sweep had exactly one
   * caller -- run() below, after a search run -- so saving a description
   * made a row eligible for scoring and scheduled nothing. A user whose
   * last search was a week ago waited for scores that no code path was
   * ever going to start.
   *
   * VOID, NOT A PROMISE, AND NOT A BOOLEAN. Fire-and-forget for the same
   * reasons sweep() below documents at length (read that comment, not this
   * one, for why the promise must not be held): the 200 carrying the saved
   * description must not wait on an Anthropic round trip, and nothing the
   * caller could do with a result would be worth coupling the save's
   * status code to scoring's. Unlike trigger() above it returns nothing
   * even about whether it started, because -- again unlike POST
   * /search/run -- the route has no 409 to answer: a save is always
   * accepted, whatever scoring does or does not do behind it.
   *
   * NEVER THROWS AND NEVER REJECTS. There is deliberately no promise for a
   * caller to catch, so every failure inside is logged and swallowed.
   *
   * SPENDS AT MOST ONE ANTHROPIC CALL PER CHECKED RESUME ON THIS ONE
   * APPLICATION, and zero when scoring is not configured, when the user has
   * no checked resumes, when the application has no posting snapshot, or
   * when every pair already has a score row. It cannot reach the user's
   * other applications at all -- see MissingScoreSweepScope.applicationId.
   */
  scoreApplicationOnSave(userId: string, applicationId: string): void;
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
   * never fetches a resume and hands runJobSearch's JobSearchDeps.scoring
   * an empty list, so nothing is scored at all -- the same "feature present but
   * nothing configured yet" contract searchSources={} and resumeAnalyzer's
   * disabledResumeAnalyzer default already use. src/server.ts is the one
   * place that passes the real, ANTHROPIC_API_KEY-backed client -- the
   * same UNDERLYING client createClaudeResumeAnalyzer is built from there,
   * wrapped with the `match_scoring` feature label so every call through it
   * records its own token usage (ticket 838fca8;
   * src/integrations/anthropic/wiring.ts). Nothing in this file changed for
   * that -- what arrives here is still structurally a plain
   * AnthropicMessagesClient, because the recording is a decorator around
   * it, not a new type. It otherwise
   * mirrors that file's disabledResumeAnalyzer-vs-
   * createClaudeResumeAnalyzer decision pattern exactly, just one level
   * further out (a client, not an already-built analyzer/scorer),
   * because a scorer additionally needs THIS user's resume bytes -- one
   * scorer per CHECKED resume, fetched fresh per search -- see
   * buildScoringTargets below.
   */
  anthropicClient: AnthropicMessagesClient | null;
  /**
   * Overrides SCORING_DRAIN_TIMEOUT_MS. Exists for tests that need to
   * exercise the "a stuck scoring call still lets shutdown proceed"
   * timeout path (ticket ecb327a's second acceptance criterion) without
   * actually waiting the real, production-sized bound -- same reason
   * src/search/run.ts's JobSearchDeps.sourceTimeoutMs is injectable rather
   * than a hardcoded DEFAULT_SOURCE_TIMEOUT_MS. Not meant to be set in
   * production; src/app.ts never passes it.
   */
  scoringDrainTimeoutMs?: number;
  /**
   * Overrides SEARCH_RUN_DRAIN_TIMEOUT_MS (ticket ff08ead), for the exact
   * same reason and with the exact same "never set in production"
   * contract as scoringDrainTimeoutMs above -- a test proving "a hung
   * search run still lets shutdown proceed" needs this bounded well under
   * a second, not at the real, production-sized value.
   */
  searchRunDrainTimeoutMs?: number;
  /**
   * Overrides MISSING_SCORE_SWEEP_CAP for the post-run re-score sweep
   * (ticket 50c8135). Same "tests only, never set in production" contract
   * as the two drain timeouts above: a test proving the cap holds needs it
   * at 1 or 2, not at 60. src/app.ts never passes it.
   */
  missingScoreSweepCap?: number;
}

/** Loggable facts about a failure fetching a user's resume bytes for
 * scoring -- same shape and reasoning as describeError below (never the
 * error's own message, which could echo query/connection details). */
function describeResumeFetchError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) return { errorName: err.name };
  return { errorName: typeof err };
}

/**
 * Builds this search run's JobSearchDeps.scoring (ticket ef3d963, reshaped
 * by 2b94cb8, FANNED OUT by epic 2876bb5 child D / ticket de908d2): one
 * entry per resume this user has CHECKED for scoring, each a REAL
 * Claude-backed scorer (dc340aa's createScoreJob, bound to THAT resume's
 * bytes) already wrapped in ef3d963's bounded-concurrency batch runner
 * (createBoundedScoreJob) before it is ever handed to runJobSearch.
 *
 * AN EMPTY LIST IS A FIRST-CLASS, EXPECTED OUTCOME, returned whenever
 * there is nothing legitimate to score: scoring isn't configured on this
 * server at all (`anthropicClient === null`), the resume fetch failed, or
 * -- the case that is NORMAL rather than exceptional -- this user has ZERO
 * checked resumes. Every brand-new user is in that state until the OAuth
 * callback links their first upload and auto-checks it (ticket 2d37e3f,
 * epic decision 9), and any user who unchecks everything in preferences is
 * back in it. runJobSearch dispatches nothing for an empty list, so this
 * costs zero Anthropic calls and raises nothing -- see
 * JobSearchDeps.scoring.
 *
 * THE RESUMES ARE THE CHECKED SET, WHICH IS THIS TICKET'S WHOLE POINT.
 * Before this, the scorer was bound to findLatestResumeFileForUser --
 * whichever resume was uploaded most recently, REGARDLESS of selection --
 * while the dashboard only ever displays scores for CHECKED resumes (epic
 * decision 3). Once a user has more than one resume those are routinely
 * different rows, so a score could be computed, paid for, and never shown.
 * findSelectedResumeFilesForUser (src/db/queries.ts) reads exactly the set
 * the dashboard reads, and also applies epic decision 1's cap of 3 -- see
 * its own doc comment for why the cap belongs on the read that spends the
 * money, not only on the writes that set the flag.
 *
 * FETCHED FRESH PER RUN, never cached across runs: a user can upload,
 * delete, check and uncheck resumes between two searches, and the next
 * search must score what they have checked NOW.
 *
 * `limiter` is passed in, NOT constructed here, and that is load-bearing
 * -- MORE so under fan-out, not less. createSearchScheduler below builds
 * exactly ONE ScoringConcurrencyLimiter for the lifetime of the process
 * and passes the SAME instance into every call to this function, across
 * every user and every run; every scorer in the list this function returns
 * is wrapped in that same one, so all of a run's (job x resume) calls --
 * up to 3x as many as before this ticket -- queue against a single
 * process-wide pool of slots. See createScoringConcurrencyLimiter's own
 * doc comment in src/matching/scoreBatch.ts for why a fresh limiter per
 * run (this function's first version) silently multiplied the real
 * in-flight cap by however many runs happened to overlap, and note that
 * building one per RESUME here would reintroduce exactly that bug a second
 * way.
 *
 * THAT ORDERING IS STILL THE WHOLE POINT, NOT AN IMPLEMENTATION DETAIL:
 * there is no code path here, or anywhere else JobSearchDeps.scoring is
 * set, that plugs createScoreJob's REAL network-calling function straight
 * into a search run without first passing it through createBoundedScoreJob
 * -- see src/matching/scoreBatch.ts's own header comment and
 * src/matching/scoring.ts's module doc comment (point 2) for the
 * unbounded-concurrency hazard that ordering exists to close off.
 *
 * NEVER THROWS: a failure fetching this user's resume bytes (a dropped
 * connection, not this function's problem to solve) is logged and treated
 * exactly like "no resumes checked" -- this search run's postings must not
 * fail, or even be delayed, because scoring's own setup step had a bad day.
 * Mirrors fetchFromSource/dispatchScoring's own "isolate, never propagate"
 * posture in src/search/run.ts for the identical reason. It is all-or-
 * nothing per RUN, not per resume, because the fetch is one query for the
 * whole checked set: there is no partial result to salvage.
 */
async function buildScoringTargets(
  app: FastifyInstance,
  userId: string,
  anthropicClient: AnthropicMessagesClient | null,
  limiter: ScoringConcurrencyLimiter,
): Promise<readonly ScoringTarget[]> {
  if (anthropicClient === null) return [];

  let resumes: Array<{ resumeId: string; fileBytes: Buffer }>;
  try {
    resumes = await findSelectedResumeFilesForUser(userId);
  } catch (err) {
    app.log.warn(
      { userId, ...describeResumeFetchError(err) },
      "failed to fetch resume bytes for match-scoring; scoring is disabled for this dispatch only (a search run or a save, not every future one)",
    );
    return [];
  }

  // Ticket 2b94cb8: the resume id travels WITH its own scorer, because
  // that is what the resulting score is keyed by -- and under the fan-out
  // (child D) it is also what keeps three scorers built from three
  // different resumes' bytes from being attributed to each other. See
  // JobSearchDeps.scoring in ./run.ts for why this is one object per pair
  // rather than two parallel lists.
  return resumes.map((resume) => ({
    scoreJob: createBoundedScoreJob(createScoreJob(anthropicClient, resume.fileBytes), limiter),
    resumeId: resume.resumeId,
  }));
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
 * How long app.close()'s onClose hook waits for in-flight SEARCH RUNS
 * (ticket ff08ead) -- `runJobSearch`, see `run()` below -- to finish
 * before giving up on them and letting shutdown proceed anyway.
 *
 * Before this ticket, this drain had NO timeout of its own: a plain
 * `await Promise.all(inFlight.values())`, bounded only by each search
 * source adapter's own DEFAULT_SOURCE_TIMEOUT_MS (180s, src/search/run.ts)
 * -- so a single slow/stuck source could hold up shutdown for minutes.
 * Found during an opus review of ticket 30b99c9, which made this drain
 * actually reachable in production for the first time (see src/
 * shutdown.ts's SIGKILL BUDGET comment for the full picture).
 *
 * 8s, not a larger number, because this drain is the FIRST of three that
 * run SEQUENTIALLY on a real shutdown (see src/shutdown.ts) -- it has to
 * leave room for SCORING_DRAIN_TIMEOUT_MS and RESUME_ANALYSIS_DRAIN_TIMEOUT_MS
 * after it, inside the same stated 30s SIGKILL budget. 8s is NOT sized to
 * comfortably cover a normal in-flight search run the way
 * SCORING_DRAIN_TIMEOUT_MS's original 15s was sized for scoring -- a
 * search run genuinely in flight when shutdown begins (mid-fetch against
 * a live source, or mid-scoring-dispatch) can easily take longer than 8s
 * to reach its own natural end. That gap is accepted the same way
 * SCORING_DRAIN_TIMEOUT_MS already accepts one for a scoreJob call still
 * waiting on its own HTTP request: this ticket's job is to BOUND the
 * wait inside a real shutdown budget, not to guarantee every in-flight
 * run survives a restart. A run cut off by this timeout is not corrupted
 * -- see SearchRunUserGoneError and this module's "NEVER THROWS" run()
 * comment -- it simply doesn't finish writing before the process exits,
 * the same residual risk every bounded drain in this file accepts.
 */
export const SEARCH_RUN_DRAIN_TIMEOUT_MS = 8_000;

/**
 * How long app.close()'s onClose hook waits for in-flight SCORING calls
 * (ticket ecb327a) -- `scoreJob(job)` plus the `saveJobScore` write that
 * follows it, see JobSearchDeps.onScoringDispatched in src/search/run.ts
 * -- to finish before giving up on them and letting shutdown proceed
 * anyway.
 *
 * NOT rate-limit- or retry-derived in the way DEFAULT_SCORING_CONCURRENCY
 * is (see that constant's own comment in src/matching/scoreBatch.ts) --
 * this is a pure shutdown-budget number.
 *
 * RESIZED FROM 15s TO 8s (ticket ff08ead). The original 15s was sized as
 * if this drain got the WHOLE shutdown window to itself -- an opus
 * review flagged that as wrong: this drain runs AFTER the search-run
 * drain and BEFORE the resume-analysis drain (see src/shutdown.ts's
 * SIGKILL BUDGET comment for the registration-order reasoning), all
 * three sequential, so their bounds ADD. Against a stated 30s SIGKILL
 * budget, three drains at 8s each sum to 24s, leaving ~6s for
 * closePool() and the process actually exiting -- see src/shutdown.ts.
 * 8s is still generous for the NORMAL case this ticket exists to cover:
 * by the time app.close() runs, every in-flight scoring call has already
 * been through `dispatchScoring`, so the remaining work is (at most)
 * whatever's left of ONE Anthropic round trip per call gated behind
 * DEFAULT_SCORING_CONCURRENCY slots, plus one fast local `saveJobScore`
 * UPDATE each.
 *
 * SIZED FOR 1x, AND THE FAN-OUT TRIPLED THE QUEUE. This budget was chosen
 * when one application meant one scoring call. At roughly 4.5s per call
 * and 10 concurrency slots, 8s drains on the order of 20 calls -- which
 * was ~20 new jobs at one resume and is ~7 at three. The accepted gap
 * (pairs still queued when the budget expires stay unscored, with no
 * automatic recovery) is correspondingly wider now. Deliberately not
 * raised here: a longer drain pushes against the real SIGKILL grace
 * window, which is what ff08ead and 6b2d058 bounded. The fix for the
 * lost pairs is a re-score pass, not a bigger budget.
 *
 * Deliberately much shorter than ANTHROPIC_REQUEST_TIMEOUT_MS (90s, see
 * src/integrations/anthropic/client.ts) -- a scoreJob call that is still
 * waiting on the Anthropic HTTP request ITSELF when shutdown begins is
 * already an unusually slow case; this ticket's job is to BOUND the wait,
 * not to guarantee every such call survives a restart. That residual gap
 * -- same severity as the one this ticket closes (a restart drops one
 * application's score, logged nowhere) -- is accepted rather than traded
 * for a drain timeout long enough to risk the process being SIGKILLed
 * mid-shutdown instead.
 */
export const SCORING_DRAIN_TIMEOUT_MS = 8_000;

/**
 * Builds the scheduler POST /search/run and GET /search/status share.
 * See SearchScheduler's doc comment for the concurrency contract.
 */
export function createSearchScheduler(
  app: FastifyInstance,
  deps: SearchSchedulerDeps,
): SearchScheduler {
  const inFlight = new Map<string, Promise<void>>();

  // Ticket ecb327a: every dispatchScoring() promise reported through
  // JobSearchDeps.onScoringDispatched below, tracked from the moment it is
  // dispatched until it settles -- same "Set of pending promises" shape as
  // `inFlight` above, just keyed by nothing (scoring calls, unlike search
  // runs, are not one-per-user; several can be in flight for the same user
  // at once). Lives at THIS scope, not inside run() below, because scoring
  // deliberately outlives the search run that dispatched it (ticket
  // bde55f3) -- a run can finish, drop out of `inFlight`, and still have
  // scoring calls draining into `scoringInFlight` for a while after.
  const scoringInFlight = new Set<Promise<void>>();

  app.addHook("onClose", async () => {
    // STEP 1: drain every in-flight SEARCH run first. There are now TWO
    // dispatchers of scoring calls, not one: a run's own dispatchScoring
    // (runOneSource, src/search/run.ts), and the post-run re-score sweep
    // it kicks off via sweep() below (ticket 50c8135). The promise tracked
    // here per user is run()'s own promise, which resolves as soon as it
    // CALLS sweep() -- not once the sweep it starts has finished
    // dispatching (sweep() is fire-and-forget by design; see its own doc
    // comment). So even in the NORMAL case where every run tracked here
    // finishes inside SEARCH_RUN_DRAIN_TIMEOUT_MS, `scoringInFlight` can
    // still be growing from an in-progress sweep by the time this await
    // returns -- step 2's snapshot-and-wait below is NOT exact, and does
    // race against those arrivals. See step 2's own comment for how that
    // gap is handled.
    //
    // Bounded by SEARCH_RUN_DRAIN_TIMEOUT_MS (ticket ff08ead) so a
    // genuinely stuck search run can't block shutdown past this drain's
    // own share of the overall SIGKILL budget (see that constant's own
    // comment, and src/shutdown.ts's). ACCEPTED RESIDUAL GAP: if this
    // timeout fires while a run is still genuinely in flight (not yet at
    // dispatchScoring), that run keeps executing in the background and
    // CAN still call onScoringDispatched after step 2 below has already
    // taken its snapshot -- a scoring call started that late is not
    // tracked by this drain at all and can have its DB write torn down by
    // closePool() mid-write. Same category of accepted risk this file
    // already takes for a scoreJob call that outlives
    // SCORING_DRAIN_TIMEOUT_MS itself (see that constant's comment): this
    // ticket's job is to bound shutdown inside a real SIGKILL budget, not
    // to guarantee every possible in-flight write survives a restart.
    await drainWithTimeout(
      inFlight.values(),
      deps.searchRunDrainTimeoutMs ?? SEARCH_RUN_DRAIN_TIMEOUT_MS,
    );
    // STEP 2 (ticket ecb327a): scoring is fire-and-forget and deliberately
    // outlives the search run that dispatched it -- so a run finishing
    // (step 1 above) does NOT mean its own dispatched scoring calls have
    // finished scoring AND writing their results yet.
    //
    // ONE TRACKED PROMISE PER (APPLICATION, RESUME) PAIR since the fan-out
    // (epic 2876bb5 child D), not one per application: run.ts dispatches
    // each pair separately and reports each separately through
    // onScoringDispatched, so this drain waits for ALL THREE of an
    // application's resumes, not for whichever one happened to be dispatched
    // first. A shutdown therefore cannot leave two of an application's
    // three scores silently abandoned while believing it drained "that
    // application" -- and if the bounded wait below DOES expire mid-fan-out,
    // the pairs that never landed are represented by the ABSENCE of their
    // rows, which the dashboard renders as pending (see dispatchScoring's
    // own doc comment in ./run.ts). Without this, a
    // deploy/restart landing in exactly that window tears down the DB
    // connection mid-write, and the application just silently never gets a
    // score. Bounded by SCORING_DRAIN_TIMEOUT_MS so a genuinely stuck
    // scoreJob call can't block shutdown forever (see that constant's own
    // comment).
    //
    // A RE-SCORE SWEEP'S CALLS ARE DRAINED THE SAME WAY (ticket 50c8135):
    // sweep() below registers each of its pairs through the same
    // trackScoringCall, so they land in this same Set. Two honest caveats,
    // both the same category of accepted gap as the one above:
    //  - A sweep is not itself tracked by step 1. It is started after its
    //    run resolves, so a sweep that is still QUERYING when this hook
    //    runs can register pairs after the wait below has taken its
    //    snapshot; those are not drained.
    //  - A full sweep (MISSING_SCORE_SWEEP_CAP calls through
    //    DEFAULT_SCORING_CONCURRENCY slots) is longer than this drain's
    //    budget by design, so a shutdown mid-sweep WILL abandon queued
    //    pairs.
    // Neither is a new class of loss, and both now self-heal, which is the
    // point of 50c8135: an abandoned pair has no score row, so the next
    // sweep finds it again.
    await drainWithTimeout(scoringInFlight, deps.scoringDrainTimeoutMs ?? SCORING_DRAIN_TIMEOUT_MS);
  });

  // ONE limiter for the lifetime of this scheduler (hence this process),
  // constructed OUTSIDE run() below and shared by every call to
  // buildScoringTargets -- and therefore by every scorer in every list it
  // returns: across every user, every run, and (since epic 2876bb5 child
  // D) every CHECKED RESUME within a run, including two runs that overlap
  // because scoring (fire-and-forget, outliving the run that started it)
  // is still draining from an earlier run when a later one starts. See
  // createScoringConcurrencyLimiter's own doc comment in
  // src/matching/scoreBatch.ts: a limiter built fresh per run, inside
  // run(), would let the real in-flight cap multiply by however many runs
  // happen to overlap -- exactly the hazard ticket ef3d963 closed, which
  // the fan-out makes up to 3x easier to hit and so worth restating here
  // rather than relaxing.
  const scoringLimiter = createScoringConcurrencyLimiter();

  // ONE claim set for the lifetime of this scheduler, for exactly the same
  // reasons and with exactly the same failure mode if it were built per
  // run: see src/matching/scoringClaims.ts's header. Both dispatchers get
  // THIS instance -- runJobSearch below (JobSearchDeps.scoringClaims) and
  // every post-run sweep -- which is the only way either can see the
  // other's in-flight pairs.
  const scoringClaims: ScoringClaims = createScoringClaims();

  // Per-user, synchronous check-and-claim, no `await` between the check
  // and the insert -- the same race-proofing as `inFlight` above, and a
  // SEPARATE map from it on purpose. A sweep deliberately outlives the run
  // that started it (it is fire-and-forget, like the scoring calls it
  // dispatches), so holding the run's own `inFlight` entry for the
  // sweep's duration would make GET /search/status report "a search is
  // running" for the ~30s a full sweep takes, and make POST /search/run
  // answer 409 the whole time. This map is what stops two sweeps for one
  // user overlapping without telling the user a search is in progress.
  //
  // Not a replacement for the per-pair claims: two sweeps for DIFFERENT
  // users, or a sweep and a search run, are both allowed to be in flight
  // at once and can still collide on a pair. This map is the cheap outer
  // guard; scoringClaims is the exact one.
  const sweepInFlight = new Set<string>();

  /**
   * Registers one dispatched scoring call in `scoringInFlight` so the
   * onClose hook drains it (ticket ecb327a). Synchronous, not an `await`:
   * see JobSearchDeps.onScoringDispatched's own doc comment in
   * src/search/run.ts for why this changes nothing about dispatchScoring
   * staying fire-and-forget.
   *
   * Shared by BOTH dispatchers since ticket 50c8135 -- a search run's own
   * calls and a re-score sweep's -- because the drain must not care which
   * of them produced a call: both are an Anthropic round trip followed by
   * a saveJobScore write, and both tear a write in half if the pool closes
   * underneath them.
   */
  function trackScoringCall(task: Promise<void>): void {
    scoringInFlight.add(task);
    task.finally(() => scoringInFlight.delete(task)).catch(() => {});
  }

  /**
   * Starts the post-run re-score sweep for `userId` and returns
   * immediately (ticket 50c8135).
   *
   * NOT AWAITED BY run(), deliberately. A sweep at the cap is ~60 calls
   * through 10 shared slots -- tens of seconds, far longer than the search
   * run itself -- and run()'s promise is what `inFlight` holds, i.e. what
   * makes GET /search/status say a search is in progress and POST
   * /search/run answer 409. Awaiting it here would report a finished
   * search as still running for the whole sweep.
   *
   * NEVER THROWS, like everything else fire-and-forget in this file:
   * sweepMissingScores already swallows and logs its own failures, and the
   * `.catch` below is the belt to that braces -- nothing is left holding
   * this promise, so a rejection would be a process-level unhandled
   * rejection rather than a caught error.
   *
   * ONE SWEEP PER USER AT A TIME -- see `sweepInFlight`'s own comment.
   * A second run finishing while this user's sweep is still going skips
   * its own sweep entirely rather than queueing one.
   *
   * CORRECTED 2026-12-30 (fable review of ticket 8c8a3f8; the defect itself
   * is filed separately as ticket 67a845d, deliberately not fixed here).
   * This comment used to justify the skip with: "the sweep is driven by a
   * query over current state, so the in-flight one will already pick up
   * anything the skipped one would have." THAT CLAUSE IS FALSE, and is
   * retired here rather than deleted -- a reader who only sees the correct
   * half would otherwise re-derive the same wrong conclusion from the code.
   * A sweep queries ONCE, at its start, and then awaits the pairs that
   * single query returned; "current state" meant current as of that query,
   * not continuously. Measured against the real scheduler: two real search
   * runs, the second's sweep skipped by this very guard while the first's
   * was still in flight, and a row that became eligible in the gap between
   * them got zero score rows out of either run -- it had to wait for a
   * third. See scoreApplicationOnSave's own doc comment below for why the
   * save path does NOT share this guard, for exactly this reason: a save
   * has no next run to fall back on.
   *
   * The clause that DOES survive: anything a sweep misses is found by the
   * NEXT run's sweep, because that one re-queries from scratch rather than
   * resuming this one. The loss this guard accepts is bounded to one run's
   * worth of delay, not permanent.
   */
  function sweep(userId: string, scoring: readonly ScoringTarget[], runStartedAt: Date): void {
    if (sweepInFlight.has(userId)) return;
    sweepInFlight.add(userId);
    sweepMissingScores(app, userId, {
      scoring,
      claims: scoringClaims,
      // The run's OWN start, from the database clock (createSearchRun's
      // started_at default), so the sweep cannot re-score what this run
      // just created and is still scoring. See
      // FindUnscoredScorePairsOptions.createdBefore.
      createdBefore: runStartedAt,
      ...(deps.missingScoreSweepCap === undefined ? {} : { cap: deps.missingScoreSweepCap }),
      onScoringDispatched: trackScoringCall,
    })
      // PURE BELT, UNTESTED (fable review of ticket 8c8a3f8, 2026-12-30):
      // sweepMissingScores already swallows and logs its own failures, so
      // removing only this .catch survives the suite -- same as
      // scoreApplicationOnSave's own .catch above. Acceptable; recorded so
      // it reads as a deliberate redundancy rather than an unverified one.
      .catch((err) => {
        app.log.warn({ userId, ...describeError(err) }, "re-score sweep failed unexpectedly");
      })
      .finally(() => {
        sweepInFlight.delete(userId);
      });
  }

  /**
   * Ticket 8c8a3f8's score-on-save path -- see SearchScheduler's own
   * comment on this method for what it is and why it is void. This is the
   * mechanics: what it reuses from the post-run sweep, and the three
   * options of that sweep's that it had to resolve differently.
   *
   * REUSES sweepMissingScores RATHER THAN CALLING THE PER-PAIR SCORER
   * DIRECTLY, because all four of that function's bounds are the bounds
   * this path needs and every one of them is already wired into THIS
   * closure: the process-wide concurrency limiter (`scoringLimiter`), the
   * shared claim set (`scoringClaims`), the shutdown drain
   * (`trackScoringCall`), and the `NOT EXISTS` that makes re-scoring an
   * already-scored pair impossible. A direct per-pair call would have had
   * to re-acquire all four, i.e. rebuild the sweep.
   *
   * THE THREE SWEEP OPTIONS, RESOLVED:
   *
   *  - `createdBefore`: DOES NOT APPLY, and is absent from this scope
   *    rather than filled in with a clock value. Its job is to stop a
   *    finishing run re-scoring what it just created; nothing is created
   *    here. See MissingScoreSweepScope.applicationId for why supplying
   *    one anyway would be a silent fail-closed hazard (API clock versus
   *    database clock) rather than a harmless no-op.
   *  - `cap`: MAX_SELECTED_RESUMES_FOR_SCORING, not MISSING_SCORE_SWEEP_CAP.
   *    Sixty is sized for a run's worth of backlog; a save concerns one
   *    application, whose maximum fan-out is the user's checked-resume
   *    limit. This is belt to the query's braces -- scoped to one
   *    application it already cannot return more rows than that, because
   *    its CROSS JOIN subquery carries the same LIMIT -- and it is the
   *    bound stated where a reader of this call site can see it.
   *  - `sweepInFlight`: DELIBERATELY NOT CONSULTED. That Set makes a second
   *    post-run sweep skip entirely rather than queue, on the argument that
   *    "the sweep is driven by a query over current state, so the
   *    in-flight one will already pick up anything the skipped one would
   *    have". THAT ARGUMENT DOES NOT HOLD FOR A ROW THAT BECOMES ELIGIBLE
   *    MID-SWEEP, and this is the single most dangerous thing in this
   *    ticket. A sweep queries ONCE, at its start, and then awaits its
   *    dispatched pairs; "current state" means current as of that one
   *    query, not continuously. A description saved after that query has
   *    run is invisible to the in-flight sweep forever. For the post-run
   *    sweep the consequence is bounded -- the next run's sweep finds the
   *    row -- but a save has no next run, which is this entire ticket. So
   *    sharing that guard would have reproduced the defect inside its own
   *    fix, in the one window hardest to notice. Concurrency is instead
   *    excluded exactly, per pair, by `scoringClaims`: two saves in quick
   *    succession, or a save racing a post-run sweep, means the second
   *    arrival finds every pair claimed and spends nothing (counted as
   *    `skippedClaimed`), and once a row exists the `NOT EXISTS` keeps it
   *    out of the query altogether.
   *
   * NOT TRACKED BY THE SEARCH-RUN DRAIN. The scoring CALLS it dispatches
   * are drained, through trackScoringCall like everything else; the query
   * and resume fetch ahead of them are not, so a shutdown landing in that
   * window abandons the attempt. Same accepted gap, and the same
   * self-healing, as the post-run sweep's (see the onClose hook's step 2):
   * an abandoned pair has no score row, so it is still missing and still
   * eligible.
   */
  function scoreApplicationOnSave(userId: string, applicationId: string): void {
    // The scorers are built HERE, per save, rather than borrowed from a
    // run: there is no run to borrow from. One extra query for this user's
    // checked resume bytes (findSelectedResumeFilesForUser), which is what
    // buildScoringTargets costs and what a search run already pays once per
    // run. It returns an empty list -- and so makes the sweep below a no-op
    // that runs no query and spends nothing -- when scoring is not
    // configured or the resume fetch fails, and it never throws.
    void buildScoringTargets(app, userId, deps.anthropicClient, scoringLimiter)
      .then((scoring) =>
        sweepMissingScores(app, userId, {
          scoring,
          claims: scoringClaims,
          applicationId,
          cap: MAX_SELECTED_RESUMES_FOR_SCORING,
          onScoringDispatched: trackScoringCall,
        }),
      )
      // The belt to sweepMissingScores's own braces, exactly as in sweep()
      // below: nothing holds this promise, so a rejection that escaped
      // would be a process-level unhandled rejection rather than a caught
      // error -- and it must never reach the save, which has already
      // answered 200 by the time this runs.
      //
      // PURE BELT, UNTESTED (fable review of ticket 8c8a3f8, 2026-12-30).
      // Neither buildScoringTargets nor sweepMissingScores actually throws
      // -- both already swallow and log their own failures -- so removing
      // only this .catch survives the suite. Acceptable, and the same is
      // true of sweep()'s own .catch below: recorded here so a reader does
      // not have to wonder whether either is load-bearing or just assume
      // it is because it's there.
      .catch((err) => {
        app.log.warn(
          { userId, applicationId, ...describeError(err) },
          "score-on-save failed unexpectedly",
        );
      });
  }

  /**
   * Runs one search to completion and logs the outcome. NEVER throws and
   * never rejects -- trigger() below is fire-and-forget, so nothing is
   * ever there to catch a rejection from this.
   */
  async function run(userId: string, triggeredBy: SearchRunTrigger): Promise<void> {
    const startedAt = Date.now();
    try {
      const scoring = await buildScoringTargets(app, userId, deps.anthropicClient, scoringLimiter);
      const outcome = await runJobSearch(userId, {
        sources: deps.sources,
        triggeredBy,
        scoring,
        // Ticket ecb327a: registers each dispatched scoring call's promise
        // in scoringInFlight (this scheduler's own scope, not run()'s --
        // see that Set's own comment) so the onClose hook above can drain
        // it on shutdown. Synchronous, not an `await`: see
        // JobSearchDeps.onScoringDispatched's own doc comment in
        // src/search/run.ts for why this changes nothing about
        // dispatchScoring staying fire-and-forget.
        onScoringDispatched: trackScoringCall,
        // Ticket 50c8135: the shared claim set, so a pair this run
        // dispatches cannot also be picked up by a sweep (this user's own,
        // or one still draining from an earlier run) while its score row
        // does not exist yet. See JobSearchDeps.scoringClaims.
        scoringClaims,
      });
      app.log.info(
        {
          userId,
          runId: outcome.runId,
          durationMs: Date.now() - startedAt,
          newApplicationCount: outcome.newApplicationCount,
        },
        "search run completed",
      );
      // THEN heal the pairs this run did NOT create (ticket 50c8135):
      // applications that already existed and have no score row for one of
      // the user's checked resumes. Fire-and-forget, AFTER the run, with
      // the run's own already-limiter-bounded scorers -- see
      // src/search/missingScores.ts for the trigger argument, the cap and
      // the cost, and sweep()'s own doc comment above for why this is not
      // awaited here.
      sweep(userId, scoring, outcome.startedAt);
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
    scoreApplicationOnSave,
  };
}
