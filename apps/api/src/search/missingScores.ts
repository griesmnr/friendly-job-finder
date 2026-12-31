import type { FastifyInstance } from "fastify";
import {
  type UnscoredScorePair,
  findRecentFeatureUsage,
  findUnscoredScorePairsForUser,
  saveJobScore,
} from "../db/queries.js";
import { usdForTokensOrNull } from "../integrations/anthropic/pricing.js";
import type { ScorableJob } from "../matching/scoring.js";
import type { ScoringClaims } from "../matching/scoringClaims.js";
import type { ScoringTarget } from "./run.js";

/**
 * THE RE-SCORE PASS (ticket 50c8135): finds (application, checked resume)
 * pairs that have no row in `application_resume_scores` and scores them.
 *
 * -----------------------------------------------------------------------
 * WHY PAIRS GO MISSING -- THREE CAUSES, ONE SHAPE
 * -----------------------------------------------------------------------
 *
 * Nothing on main before this file re-scored an EXISTING application: only
 * a newly created one dispatched scoring (src/search/run.ts). So a pair
 * that never got its row stayed missing, and the dashboard drew it as a
 * bar that is permanently "pending" -- listResumeScoresForApplications
 * drives its LEFT JOIN from the user's CHECKED RESUMES, so the absence of
 * a row is rendered, not hidden (src/db/queries.ts).
 *
 * Three real ways a pair ends up in that state, from the ticket:
 *
 *  1. THE SHUTDOWN DRAIN TIMEOUT. SCORING_DRAIN_TIMEOUT_MS is 8s
 *     (./scheduler.ts). At roughly 4.5s per call and
 *     DEFAULT_SCORING_CONCURRENCY = 10 slots, that drains on the order of
 *     20 calls; anything still queued when a deploy or restart begins is
 *     dropped, with nothing recording that it was dropped.
 *  2. THE f4cfe8d RACE. A user briefly has FOUR checked resumes, and
 *     findSelectedResumeFilesForUser's LIMIT keeps the newest three -- so
 *     their OLDEST deliberately checked resume is scored for nothing
 *     created during that window. That query's own doc comment describes
 *     the same gap and says "a re-score pass for (application, checked
 *     resume) pairs with no row would close that; see the follow-up ticket
 *     filed alongside this one" -- the unnamed follow-up is 50c8135, and
 *     this file is that pass. The race ITSELF was never addressed here; it
 *     was closed by ticket f4cfe8d, which made both write paths take the
 *     users row (src/db/queries.ts). So this cause produces no NEW pairs,
 *     but the pairs it already produced still need healing, which is what
 *     this file does.
 *  3. A USER CHECKING A RESUME AFTER A SEARCH RUN. The applications
 *     already exist, so the newly checked resume has no row for ANY of
 *     them. This is not a failure mode at all, it is ordinary use, and it
 *     is the case that makes this pass inevitable rather than optional.
 *
 * THIS FILE HEALS THE SYMPTOM, WHICH IS ALL THREE AT ONCE -- deliberately,
 * and not by accident of scope. All three produce the identical state (no
 * row for a pair the dashboard will draw), none of them is detectable
 * after the fact (nothing records that a drain dropped a queued call), and
 * so a pass driven by "which pairs have no row" is the only mechanism that
 * covers a cause nobody has thought of yet. It does NOT fix any of the
 * three causes: the drain timeout stays 8s (the ticket rules out raising
 * it -- a longer drain pushes against the real SIGKILL grace window), and
 * the f4cfe8d race was open when this file was written (it has since been
 * fixed in src/db/queries.ts, but not by anything here).
 *
 * -----------------------------------------------------------------------
 * WHEN IT RUNS, AND WHY THERE -- THE TRIGGER DECISION
 * -----------------------------------------------------------------------
 *
 * TWO TRIGGERS NOW, NOT ONE (ticket 8c8a3f8 added the second):
 *
 *  1. AT THE END OF A SEARCH RUN, for the user whose run just finished
 *     (./scheduler.ts's run() -> sweep()). Scope: that user's whole
 *     backlog, capped at MISSING_SCORE_SWEEP_CAP. This was 50c8135's
 *     trigger and the argument for it is below.
 *  2. ON A SUCCESSFUL PUT /applications/:id/job-description, for the one
 *     application that was just given a description (./scheduler.ts's
 *     scoreApplicationOnSave()). Scope: that application only -- see
 *     MissingScoreSweepScope.applicationId.
 *
 * WHY (2) HAD TO EXIST, which is the part worth not relearning. Trigger
 * (1) was the ONLY caller of this function for its whole life, and a
 * search run is the only thing that fires it. So saving a description made
 * a row ELIGIBLE and scheduled nothing: Nicole pasted a recruiter-sent
 * description onto a real row whose user's last search run was a week
 * earlier, watched for scores, and reported "I think it might have hung".
 * Nothing hung; nothing had started. Correct, tested, and unreachable.
 * Note that the "A PREFERENCES SAVE THAT ADDS A RESUME" bullet below
 * rejected a save-shaped trigger on SPEND-VISIBILITY grounds -- that
 * argument still stands for the preferences save (which fans out across
 * every application at once) and does not reach this one, which spends at
 * most one call per checked resume on the single row the user just acted
 * on, immediately after acting on it.
 *
 * The ticket asked for three candidates to be argued rather than one to be
 * picked, so:
 *
 *  - A SEARCH RUN, AT ITS END (chosen). The user has just pressed the one
 *    button in this app that already spends Anthropic money, and the UI
 *    already shows a run in progress and already draws pending bars that
 *    fill in afterwards -- so a sweep's spend is user-initiated, and looks
 *    to the user exactly like the scoring they asked for. Note what that
 *    sentence does NOT claim: the sweep's own size and price are not shown
 *    to the user anywhere, which is a requirement of the ticket this
 *    branch does not meet -- see estimateUsdPerScoringCall below, which
 *    quotes it and says so. It needs no
 *    new endpoint, no new UI, and nothing new in apps/web. The shared
 *    concurrency limiter, the shutdown drain and the per-user in-flight
 *    tracker it must cooperate with are all already right here.
 *    Its real cost: a user who never runs a search never heals. That is
 *    acceptable because a user who never runs a search also never gains
 *    new applications -- their backlog is static, their bars are stale
 *    rather than growing, and the first search they do run clears them.
 *  - A PREFERENCES SAVE THAT ADDS A RESUME (rejected for now). Closest to
 *    the user's intent -- checking a third resume IS the request to score
 *    against it -- but it turns a settings save into a dollar-spending
 *    action with no progress UI anywhere near it, which the ticket itself
 *    flags as needing "a visible 'scoring N jobs' state" first. That is
 *    apps/web work and a separate decision about surprise spend; this
 *    file's sweepMissingScores is a plain function taking a user id, so
 *    wiring it there later is a call site, not a redesign.
 *  - AN EXPLICIT USER ACTION (rejected for now, same reason). Strictly
 *    better on consent, strictly worse on reach -- it only helps a user
 *    who finds and presses it. estimateUsdPerScoringCall below exists so
 *    that button, when it is built, can show the price BEFORE it is
 *    pressed; that was a requirement on this ticket precisely so the
 *    mechanism would be ready for it.
 *
 * AFTER the run rather than before it, which matters for one concrete
 * reason: the limiter's slots are shared, and a sweep dispatched first
 * would make a user who just pressed "search" wait for up to a cap's worth
 * of OLD applications to score before the NEW postings they are staring at
 * get a slot.
 *
 * -----------------------------------------------------------------------
 * WHAT IT COSTS, AND EVERY BOUND ON THAT
 * -----------------------------------------------------------------------
 *
 * One Anthropic call per pair, at the same price as a normal scoring call:
 * same model, same prompt shape, and the same cached resume prefix (the
 * preamble plus that resume's PDF, so a sweep's calls share a cache entry
 * with each other and with any run's calls for the same resume inside the
 * 5-minute window). The per-job half of the prompt is the one the original
 * run would have sent, with two knowable exceptions rather than "byte for
 * byte": NUL bytes and lone surrogates were removed on the way into the
 * snapshot (Postgres text cannot hold the first), and title/company are
 * read from the application row, so a user who has since edited either
 * gets their edited value. Four bounds, all of them load-bearing:
 *
 *  1. MISSING_SCORE_SWEEP_CAP pairs per sweep -- see that constant for the
 *     number and its arithmetic.
 *  2. The pairs are only ever pairs with NO row. Re-scoring something that
 *     already has a score is explicitly out of this ticket's scope, and
 *     the query enforces it (NOT EXISTS), so a sweep cannot double a bill
 *     by refreshing what exists.
 *  3. Every call goes through the SAME process-wide concurrency limiter as
 *     a search run's own calls, because the scorers handed to this
 *     function are the run's own already-bounded ones (buildScoringTargets
 *     in ./scheduler.ts). A sweep therefore cannot raise the number of
 *     Anthropic calls in flight at once, only occupy slots.
 *  4. A pair another dispatcher is already scoring is SKIPPED, not
 *     scored -- see src/matching/scoringClaims.ts, which exists for
 *     exactly the window where a search run's dispatched call has not yet
 *     written its row.
 *
 * AN APPLICATION WITH NO POSTING SNAPSHOT CANNOT BE HEALED AT ALL, and
 * this is the single most important thing to know about this file's effect
 * on live data. Scoring needs the posting's description; nothing stored it
 * until 1797700000000_create-application-postings.ts, and no source
 * adapter can fetch one posting back by URL. So the query returns nothing
 * for those pairs, this pass spends nothing on them, and their pending
 * bars stay. Two groups are in that state:
 *
 *  - EVERYTHING CREATED BEFORE THAT MIGRATION, live search included.
 *  - EVERY APPLICATION THAT DID NOT COME FROM LIVE SEARCH, ever: the
 *    tracker import (scripts/import-tracker.ts) and a hand-added
 *    application go through createApplication, which has no posting to
 *    snapshot. Those have never been scored by anything -- only live
 *    search dispatches scoring -- so they show a pending bar for every
 *    checked resume, and this pass does not change that either way. A
 *    mechanism for them would need the posting text to come from
 *    somewhere, which is a different ticket with a different question in
 *    it (fetch it? ask the user to paste it? score from the title alone?).
 *
 * See that migration's header.
 */

/**
 * HOW MANY PAIRS ONE SWEEP WILL SCORE, AT MOST. The cost control, and the
 * number to change if a sweep ever feels too expensive or too slow to
 * catch up.
 *
 * 60 = MAX_SELECTED_RESUMES_FOR_SCORING (3) x 20 applications: one sweep
 * fully heals twenty applications' worth of fan-out. The arithmetic that
 * picked it, at the rates ticket de908d2 measured (~$0.0117 per
 * cache-miss call, ~$0.0047 per cache hit):
 *
 *   worst case, every call a cache miss:  60 x $0.0117 = $0.70
 *   realistic, one write + 59 reads:      $0.0117 + 59 x $0.0047 = $0.29
 *
 * Per search run, on top of that run's own scoring. For comparison, the
 * run itself can legitimately spend several times that: Nicole's own
 * worst-case search (119 new postings, epic 9e55f38) at three checked
 * resumes is 357 calls, around $1.75. A cap that let a sweep exceed what
 * the user's own action already costs would be the wrong shape; this one
 * is deliberately a fraction of it.
 *
 * A BACKLOG LARGER THAN THE CAP HEALS ACROSS SUCCESSIVE RUNS, newest
 * applications first (see findUnscoredScorePairsForUser's ORDER BY), and
 * loses nothing by being truncated -- the pass is driven by a query over
 * current state, not by a work queue that could drop entries. A user who
 * has accumulated 100 search-found applications under one checked resume
 * and then checks a second has 100 missing pairs, so two runs clear it.
 *
 * (An earlier version of this comment worked that example with Nicole's
 * own 68 applications, which was wrong in a way worth recording: those
 * predate the snapshot table, so they are exactly the backlog this cap can
 * NEVER be applied to -- see the "AN APPLICATION WITH NO POSTING SNAPSHOT"
 * section of this module's header. The number in a cost example has to be
 * a backlog the code can actually reach.)
 */
export const MISSING_SCORE_SWEEP_CAP = 60;

/**
 * The feature label scoring calls are recorded under (ticket 838fca8's
 * AI_FEATURES, src/integrations/anthropic/usage.ts). Not imported from
 * there to avoid a value import of the usage module into this one; it is
 * asserted against the real label by test/missing-scores.test.ts.
 */
const MATCH_SCORING_FEATURE = "match_scoring";

/**
 * How many recent recorded calls the per-call price estimate averages
 * over. 200 is a few search runs' worth at Nicole's scale, which is
 * enough to average over the cache-write/cache-read mix (one write per
 * resume per 5-minute window, reads for the rest -- a 25x price
 * difference, so a sample that happened to contain only one kind would
 * quote a badly wrong number) without reaching back into prompt shapes
 * this app no longer sends.
 */
const USAGE_SAMPLE_SIZE = 200;

/**
 * WHAT ONE SCORING CALL COSTS RIGHT NOW, IN DOLLARS, or `null` when that
 * cannot be answered honestly.
 *
 * WHAT THE TICKET ACTUALLY ASKED FOR, QUOTED, AND WHAT THIS DOES NOT DO.
 * Ticket 50c8135's COST section reads, verbatim: "So: it must be bounded,
 * it must be visible to the user before it happens, and Nicole must
 * approve the trigger." This function, and the log line
 * sweepMissingScores writes from it, deliver the server-side half: before
 * a single call is made there is a record of how many pairs are about to
 * be scored and what that is expected to cost.
 *
 * THE USER-VISIBLE HALF IS NOT BUILT. Nothing in apps/web shows a sweep's
 * size or price, before or after; a pino line in the API's log is not
 * visible to the user by any reading. So one of that sentence's three
 * requirements is unmet on this branch, and it is named here rather than
 * papered over -- an earlier version of this comment paraphrased the
 * ticket as asking that a sweep "be able to say what it will cost before
 * it starts", which this does satisfy and which is not what the ticket
 * said. Building it belongs with the trigger decision (see this module's
 * header: automatic at the end of a run, versus a button that shows this
 * number and asks first), which is Nicole's to make, not this file's.
 * When that button exists, this function is what fills it in.
 *
 * Derived from ticket 838fca8's recorded usage -- the real token counts of
 * real past calls -- priced through the hand-maintained table in
 * src/integrations/anthropic/pricing.ts. NOT a second accounting system,
 * and deliberately not a hardcoded guess at a per-call price: the two
 * numbers that move (what a call consumes, and what a token costs) each
 * already have exactly one home, and this multiplies them.
 *
 * `null`, NEVER 0, FOR EVERY "DON'T KNOW" CASE: nothing recorded yet (a
 * fresh database, or a server that has never scored), or a model in the
 * sample that pricing.ts has no published price for. A zero would read as
 * "this sweep is free", which is the one wrong answer that could matter.
 * Same posture, and same reason, as usdForTokensOrNull's own.
 *
 * NEVER THROWS. This is a logging/reporting input on a background path; a
 * failed query here must not stop a sweep that is otherwise ready to run,
 * so the failure becomes `null` ("no estimate") and is logged by the
 * caller.
 *
 * NOTHING BRANCHES ON THIS VALUE. The cap, the pairs chosen, and whether
 * a sweep runs at all are all independent of it -- see pricing.ts's own
 * header, which states that a wrong number there can make a report wrong
 * but can never change what the app does. This function is the first
 * caller of that file outside the hand-run scripts, and it keeps that
 * property.
 */
export async function estimateUsdPerScoringCall(
  app: FastifyInstance,
  sampleSize: number = USAGE_SAMPLE_SIZE,
): Promise<number | null> {
  let sample: Awaited<ReturnType<typeof findRecentFeatureUsage>>;
  try {
    sample = await findRecentFeatureUsage(MATCH_SCORING_FEATURE, sampleSize);
  } catch (err) {
    app.log.warn(
      describeError(err),
      "could not read recorded AI usage; a re-score sweep will report no cost estimate",
    );
    return null;
  }

  let usd = 0;
  let calls = 0;
  for (const group of sample) {
    const groupUsd = usdForTokensOrNull(group.model, group);
    // One unpriced model makes the WHOLE average unanswerable rather than
    // merely low: pricing what we can and dividing by every call would
    // quote a number that is confidently too small.
    if (groupUsd === null) return null;
    usd += groupUsd;
    calls += group.calls;
  }
  if (calls === 0) return null;
  return usd / calls;
}

/**
 * WHICH PAIRS ONE CALL OF sweepMissingScores CONSIDERS. Mirrors
 * FindUnscoredScorePairsOptions's own union one-for-one (src/db/
 * queries.ts) rather than flattening it, so the "both" and "neither"
 * states stay un-constructible at this layer too.
 */
type MissingScoreSweepScope =
  | {
      /** Passed straight to findUnscoredScorePairsForUser; see that option's
       * own doc comment for why a sweep must not consider applications created
       * by the run it follows. */
      createdBefore: Date;
      applicationId?: undefined;
    }
  | {
      /**
       * SCORE ONE APPLICATION'S MISSING PAIRS AND NOTHING ELSE -- ticket
       * 8c8a3f8's score-on-save path. Passed straight to
       * findUnscoredScorePairsForUser; see that option's own doc comment
       * for why this branch carries no `createdBefore`.
       *
       * This is the bound that keeps a save from becoming a back door to a
       * full sweep: the user may have a hundred other unscored pairs and
       * this call cannot reach any of them, whatever `cap` says.
       */
      applicationId: string;
      createdBefore?: undefined;
    };

export type MissingScoreSweepDeps = MissingScoreSweepScope & {
  /**
   * One entry per resume the user has CHECKED, each scorer ALREADY wrapped
   * in the process-wide concurrency limiter -- i.e. exactly the list the
   * search run that just finished used (buildScoringTargets in
   * ./scheduler.ts). Reused rather than rebuilt so that a sweep (a) does
   * not re-fetch resume bytes, and (b) cannot possibly introduce a second
   * limiter, which is the hazard createScoringConcurrencyLimiter's doc
   * comment exists to warn about.
   *
   * An empty list means there is nothing legitimate to score (scoring not
   * configured on this server, the resume fetch failed, or the user has no
   * checked resumes) and makes a sweep a no-op that runs no query at all.
   */
  scoring: readonly ScoringTarget[];
  /** The ONE shared claim set -- see src/matching/scoringClaims.ts. */
  claims: ScoringClaims;
  /** Overrides MISSING_SCORE_SWEEP_CAP. For tests, which need a cap of 1
   * or 2 to prove the cap holds without dispatching sixty fakes, and for
   * the score-on-save path, whose honest bound is "this user's checked
   * resumes" rather than a run-sized sixty (ticket 8c8a3f8; see
   * ./scheduler.ts's scoreApplicationOnSave). The post-run sweep does not
   * pass it. */
  cap?: number;
  /**
   * Called synchronously with each dispatched pair's promise, exactly like
   * JobSearchDeps.onScoringDispatched in ./run.ts and for the same reason:
   * it is how ./scheduler.ts's onClose hook gets to drain a sweep's calls
   * on shutdown.
   *
   * A sweep at the cap (60 calls, 10 slots, ~4.5s each) takes well over
   * SCORING_DRAIN_TIMEOUT_MS, so a shutdown mid-sweep WILL abandon pairs
   * -- and that is fine in a way it was not before this ticket: the next
   * sweep finds them again. This mechanism heals its own drain losses,
   * which is cause (1) in this file's header.
   */
  onScoringDispatched?: (task: Promise<void>) => void;
};

/** What one sweep did. Every count is exact; the two dollar figures are
 * estimates and are named so. */
export interface MissingScoreSweepOutcome {
  /** Pairs with no score row that COULD be scored, before the cap -- the
   * size of the whole backlog, which is what a cost estimate for "finish
   * healing this user" should be based on. */
  totalMissingPairs: number;
  /** How many this sweep dispatched (at most the cap). */
  attempted: number;
  /** Rows actually written. */
  scored: number;
  /** The scorer resolved with every field null (UNSCORED -- e.g. the
   * resume's stored bytes are not a readable PDF), so nothing was stored.
   * Not an error, and not a row: the bar stays pending. */
  unscored: number;
  /** The scorer rejected, or the write failed. The pair stays missing and
   * is picked up by a later sweep. */
  failed: number;
  /** Another dispatcher held the claim, so this sweep spent nothing on
   * them. Expect this to be non-zero when a sweep follows a run that
   * created applications whose scoring is still draining. */
  skippedClaimed: number;
  /** The query returned a pair for a resume the scorer list has no entry
   * for -- only possible if the user's checked set changed between the
   * run's resume fetch and this query. Spends nothing; the next run's
   * sweep has the right list. */
  skippedUnknownResume: number;
  /**
   * Estimated dollars for this sweep, or null when no estimate is
   * available (see estimateUsdPerScoringCall). An UPPER BOUND, not a
   * measurement: it prices every pair that was handed to a scorer, and
   * two of those categories may have cost nothing -- a `failed` pair whose
   * request was rejected before inference bills nothing, and an `unscored`
   * pair whose scorer gave up without calling the API at all (an
   * unreadable resume; see createClaudeScoreJob). Pairs skipped by a claim
   * are not counted, because no scorer was called for them. The MEASURED
   * figure comes from the recorded usage rows themselves: `pnpm ai:spend`.
   */
  estimatedUsd: number | null;
  /** Estimated dollars to heal the user's WHOLE backlog
   * (totalMissingPairs), i.e. what the remaining sweeps will cost. */
  estimatedBacklogUsd: number | null;
}

const EMPTY_OUTCOME: MissingScoreSweepOutcome = {
  totalMissingPairs: 0,
  attempted: 0,
  scored: 0,
  unscored: 0,
  failed: 0,
  skippedClaimed: 0,
  skippedUnknownResume: 0,
  estimatedUsd: null,
  estimatedBacklogUsd: null,
};

/** Loggable facts about a failure -- class name and HTTP status only,
 * never the message, which can echo request/response content. Same shape
 * and same reasoning as describeError in ./scheduler.ts. */
function describeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    return { errorName: err.name, ...(typeof status === "number" ? { status } : {}) };
  }
  return { errorName: typeof err };
}

// --------------------------------------------------------------------------
// RE-VALIDATING THE SNAPSHOT'S THREE ENUM COLUMNS ON READ.
//
// application_postings stores location_type/pay_type/commitment as plain
// text with no CHECK constraint, on purpose -- see that migration's "NO
// CHECK CONSTRAINTS ON THE THREE ENUM COLUMNS" section, which explains why
// a CHECK there could make a new source adapter's posting fail to be
// tracked at all. The cost of that choice is paid here: the database can
// hand back a string that is not one of NormalizedJob's values, and
// ScorableJob's types say it cannot.
//
// Each unrecognized value becomes `undefined`, which buildJobSuffix prints
// as "not stated" -- the same thing it prints for a posting whose source
// stated nothing, and the honest rendering of a value we cannot interpret.
// It never rejects the pair: the description, which is the substance of the
// prompt, is unaffected.
//
// `Record<<union>, true>` rather than an array, so ADDING a value to one of
// NormalizedJob's unions fails to compile HERE until it is listed -- an
// array would silently keep passing and quietly downgrade the new value to
// "not stated".
// --------------------------------------------------------------------------

const LOCATION_TYPES: Record<NonNullable<ScorableJob["locationType"]>, true> = {
  remote: true,
  onsite: true,
  hybrid: true,
};
const PAY_TYPES: Record<NonNullable<ScorableJob["payType"]>, true> = {
  hourly: true,
  salary: true,
};
const COMMITMENTS: Record<NonNullable<ScorableJob["commitment"]>, true> = {
  "full-time": true,
  "part-time": true,
  contract: true,
};

/** `value` if it is one of `allowed`'s OWN keys, else undefined.
 * Object.hasOwn, not `in`: `in` also answers true for inherited keys, so
 * `"toString"` would pass and be cast to a value of the union. */
function asEnum<T extends string>(
  allowed: Record<T, true>,
  value: string | undefined,
): T | undefined {
  return value !== undefined && Object.hasOwn(allowed, value) ? (value as T) : undefined;
}

/**
 * The stored snapshot, as the prompt builder's own type. This function is
 * the one place UnscoredScorePair.posting (loosely typed, straight off the
 * database) meets ScorableJob (the fixed set of fields
 * src/matching/scoring.ts's buildJobSuffix reads) -- so if that set ever
 * changes, this is where it fails to compile.
 *
 * EXPORTED (ticket 218d9d9) for the tailored-resume score projection,
 * which scores a hypothetical document against the SAME stored snapshot
 * the pair's existing score was computed from and so has to narrow it the
 * same way. Exported rather than copied precisely so "the one place" above
 * stays true: a second narrowing would be a second answer to "what does an
 * unrecognized pay_type mean", and the two numbers the projection shows
 * side by side must come from identically-built prompts.
 */
export function toScorableJob(posting: UnscoredScorePair["posting"]): ScorableJob {
  return {
    title: posting.title,
    company: posting.company,
    description: posting.description,
    location: posting.location,
    locationType: asEnum(LOCATION_TYPES, posting.locationType),
    payType: asEnum(PAY_TYPES, posting.payType),
    commitment: asEnum(COMMITMENTS, posting.commitment),
  };
}

/** What one pair's attempt did -- the counters in
 * MissingScoreSweepOutcome, one per pair. */
type PairOutcome = "scored" | "unscored" | "failed" | "skippedClaimed";

/**
 * Scores ONE missing pair and writes the row. NEVER REJECTS, for the same
 * reason dispatchScoring in ./run.ts never does: these promises are
 * dispatched, handed to a drain hook, and only ever awaited in aggregate,
 * so an unhandled rejection would be a process-level event rather than a
 * caught error. A failure is counted and the pair stays missing, which is
 * precisely the state a later sweep looks for -- nothing is lost, and one
 * failing pair cannot stop its siblings or the sweep itself.
 *
 * CLAIM FIRST, BEFORE THE SCORER IS EVEN CALLED, and release only after
 * the write: the claim's whole job is to cover the window in which the row
 * does not exist yet. See src/matching/scoringClaims.ts.
 */
async function scoreOnePair(
  pair: UnscoredScorePair,
  scoreJob: ScoringTarget["scoreJob"],
  claims: ScoringClaims,
  onFailure: (err: unknown) => void,
): Promise<PairOutcome> {
  const release = claims.claim(pair.applicationId, pair.resumeId);
  if (release === null) return "skippedClaimed";
  try {
    const score = await scoreJob(toScorableJob(pair.posting));
    await saveJobScore(pair.applicationId, pair.resumeId, score);
    // saveJobScore stores nothing for an all-null score (its own
    // isEmptyScore check): "not scored" is the absence of a row, so a
    // scorer that gave up has not produced one.
    return score.matchScore === null ? "unscored" : "scored";
  } catch (err) {
    onFailure(err);
    return "failed";
  } finally {
    release();
  }
}

/**
 * Finds and scores up to a capped number of this user's (application,
 * checked resume) pairs that have no score row. See this module's header
 * for why, when, and what it costs.
 *
 * NEVER THROWS. Both its callers (./scheduler.ts's run() and
 * scoreApplicationOnSave()) are fire-and-forget, and a sweep is strictly
 * best-effort: a failure here must not surface as an unhandled rejection,
 * be mistaken for the search run itself failing, or -- since ticket
 * 8c8a3f8 -- fail the save that triggered it. Every failure path is logged
 * and reflected in the returned counts.
 *
 * Resolves when every pair it dispatched has settled -- so the caller can
 * log one line with what actually happened, and so a test can assert on
 * the result rather than poll. The individual calls were already handed to
 * `onScoringDispatched` as they were dispatched, which is what makes them
 * drainable on shutdown independently of this promise.
 */
export async function sweepMissingScores(
  app: FastifyInstance,
  userId: string,
  deps: MissingScoreSweepDeps,
): Promise<MissingScoreSweepOutcome> {
  // No checked resumes (or scoring switched off): there is nothing that
  // could be scored, so this does not even query. The common case for a
  // brand-new user, and for every test and dev server with no Anthropic
  // key -- see MissingScoreSweepDeps.scoring.
  if (deps.scoring.length === 0) return EMPTY_OUTCOME;

  const cap = deps.cap ?? MISSING_SCORE_SWEEP_CAP;
  if (!Number.isInteger(cap) || cap < 1) {
    // A bad cap must not quietly become "unbounded". Logged and skipped
    // rather than thrown, because this function never throws.
    app.log.warn(
      { userId, cap },
      "re-score sweep skipped: cap must be a positive integer (see MISSING_SCORE_SWEEP_CAP)",
    );
    return EMPTY_OUTCOME;
  }

  let found: Awaited<ReturnType<typeof findUnscoredScorePairsForUser>>;
  try {
    found = await findUnscoredScorePairsForUser(userId, {
      // Re-selected rather than spread, so that adding a third scope to
      // FindUnscoredScorePairsOptions fails to compile HERE instead of
      // silently widening what a sweep can reach.
      ...(deps.applicationId === undefined
        ? { createdBefore: deps.createdBefore }
        : { applicationId: deps.applicationId }),
      limit: cap,
    });
  } catch (err) {
    app.log.warn(
      { userId, ...describeError(err) },
      "re-score sweep skipped: could not read this user's unscored pairs",
    );
    return EMPTY_OUTCOME;
  }
  if (found.pairs.length === 0) return EMPTY_OUTCOME;

  const usdPerCall = await estimateUsdPerScoringCall(app);
  const scorers = new Map(deps.scoring.map((target) => [target.resumeId, target.scoreJob]));

  // LOGGED BEFORE THE FIRST CALL IS MADE, not only afterwards: this is the
  // "what is this about to cost" record, and it has to exist even if the
  // process dies halfway through the sweep.
  app.log.info(
    {
      userId,
      // Which scope this sweep ran under, so a log line can be told apart
      // from a post-run one. The id, never the description -- this
      // ticket's PRIVACY note, and the route's own.
      ...(deps.applicationId === undefined ? {} : { applicationId: deps.applicationId }),
      missingPairs: found.totalPairs,
      scoring: found.pairs.length,
      cap,
      usdPerCall,
      estimatedUsd: usdPerCall === null ? null : usdPerCall * found.pairs.length,
      estimatedBacklogUsd: usdPerCall === null ? null : usdPerCall * found.totalPairs,
    },
    "re-scoring (application, resume) pairs with no score row",
  );

  const failures: Record<string, number> = {};
  const onFailure = (err: unknown): void => {
    const name = String(describeError(err).errorName);
    failures[name] = (failures[name] ?? 0) + 1;
  };

  let skippedUnknownResume = 0;
  const tasks: Array<Promise<PairOutcome>> = [];
  for (const pair of found.pairs) {
    const scoreJob = scorers.get(pair.resumeId);
    if (scoreJob === undefined) {
      skippedUnknownResume += 1;
      continue;
    }
    const task = scoreOnePair(pair, scoreJob, deps.claims, onFailure);
    // Registered one pair at a time, exactly like run.ts's own dispatch
    // loop, so the shutdown drain waits per pair rather than for the whole
    // sweep -- a sweep is far longer than the drain budget, and one
    // promise covering all of it would make the drain's bound meaningless.
    deps.onScoringDispatched?.(task.then(() => undefined));
    tasks.push(task);
  }

  const outcomes = await Promise.all(tasks);
  const count = (which: PairOutcome): number => outcomes.filter((o) => o === which).length;
  // Every pair a scorer was actually called for -- i.e. everything but the
  // ones a claim turned away. See MissingScoreSweepOutcome.estimatedUsd
  // for why this is an upper bound on the spend rather than a measurement.
  const callsMade = tasks.length - count("skippedClaimed");
  const outcome: MissingScoreSweepOutcome = {
    totalMissingPairs: found.totalPairs,
    attempted: tasks.length,
    scored: count("scored"),
    unscored: count("unscored"),
    failed: count("failed"),
    skippedClaimed: count("skippedClaimed"),
    skippedUnknownResume,
    estimatedUsd: usdPerCall === null ? null : usdPerCall * callsMade,
    estimatedBacklogUsd: usdPerCall === null ? null : usdPerCall * found.totalPairs,
  };

  app.log.info(
    {
      userId,
      ...outcome,
      ...(Object.keys(failures).length > 0 ? { failures } : {}),
    },
    "re-score sweep finished",
  );
  return outcome;
}
