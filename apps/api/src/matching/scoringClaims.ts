/**
 * ONE SCORING CALL PER (APPLICATION, RESUME) PAIR IN FLIGHT AT A TIME
 * (ticket 50c8135).
 *
 * -----------------------------------------------------------------------
 * THE PROBLEM THIS EXISTS FOR, CONCRETELY
 * -----------------------------------------------------------------------
 *
 * Before 50c8135, only a NEWLY created application dispatched scoring, and
 * an application is created exactly once -- so "has this pair already been
 * scored?" never needed asking (see dispatchScoring's own
 * "IDEMPOTENT BY KEY, NOT BY GUARD" note in src/search/run.ts).
 *
 * 50c8135 adds a second dispatcher: a sweep that finds pairs with no row
 * in application_resume_scores and scores them (src/search/missingScores.ts).
 * "No row yet" is a READ, and the write that would create the row happens
 * one Anthropic round trip (seconds, often tens of seconds behind a
 * concurrency limiter) later. That gap is a read-then-act race with real
 * money in it:
 *
 *   t0  run A creates application X, dispatches X x resume R, which queues
 *       behind the shared limiter. No score row exists yet.
 *   t1  run A finishes and drops out of the scheduler's in-flight map,
 *       while its scoring is still draining (scoring deliberately outlives
 *       its run -- see src/search/run.ts).
 *   t2  the user triggers another run. Its post-run sweep queries missing
 *       pairs; X x R still has no row, so it looks missing.
 *   t3  both calls run. Two Anthropic calls, billed twice, for one row --
 *       the second answer silently overwriting the first.
 *
 * The sweep's own `created_at < run.startedAt` bound closes the narrower
 * case (a run cannot re-score what it just created), but NOT this one: X
 * was created before the LATER run started, so it is inside the bound.
 *
 * -----------------------------------------------------------------------
 * THE MECHANISM, AND WHY IT IS IN PROCESS MEMORY
 * -----------------------------------------------------------------------
 *
 * A set of claimed pair keys. `claim()` is a SYNCHRONOUS check-and-insert
 * with no `await` anywhere between the check and the insert, so two
 * callers can never both be granted the same pair however their promises
 * interleave -- the same race-proofing technique, for the same reason, as
 * createSearchScheduler's per-user `inFlight` map and
 * createResumeAnalysisScheduler's per-resume one.
 *
 * In process memory, not a database claim table, and the reasoning is the
 * one src/search/scheduler.ts's own header already states for its
 * tracker: it is EXACT for a single API process, and after a restart
 * nothing is actually in flight, so a claim that did not survive is
 * correct to have vanished -- the call it was protecting died with the
 * process, and the pair genuinely does need scoring again.
 *
 * ITS LIMIT, STATED PLAINLY: with two API processes, each has its own set,
 * and the t0-t3 sequence above could still double-score across them. That
 * is accepted for now because this app runs one API process (CLAUDE.md:
 * Railway, friends-scale) and because the fallback is not corruption but
 * one duplicated call -- saveJobScore upserts on the pair, so the row
 * stays single either way. A second process is the trigger to replace this
 * with a claim row keyed by (application_id, resume_id), not a reason to
 * build one now.
 *
 * NOT A CACHE, AND NOT A RECORD OF WHAT HAS BEEN SCORED. A claim is
 * released the moment its call settles, whether it succeeded or failed.
 * "Already scored" is answered by the score row itself; this answers only
 * "someone is scoring it right now".
 */

/** Releases one claim. Idempotent: calling it twice releases nothing the
 * second time (see createScoringClaims for why that matters). */
export type ReleaseScoringClaim = () => void;

export interface ScoringClaims {
  /**
   * Claims (applicationId, resumeId) for the caller and returns the
   * release function, or `null` when another caller already holds it --
   * in which case the caller MUST NOT score the pair: doing so is the
   * duplicate Anthropic call this whole module exists to prevent.
   *
   * The caller is responsible for releasing, in a `finally`, once its own
   * scoring call AND the write that follows it have settled. Releasing
   * before the write would reopen the race against a sweep that queries a
   * moment later.
   */
  claim(applicationId: string, resumeId: string): ReleaseScoringClaim | null;
}

/**
 * Builds one claim set. ONE PER PROCESS, constructed and shared exactly
 * the way createScoringConcurrencyLimiter's instance is -- in
 * createSearchScheduler, outside its per-run closure, and handed to both
 * dispatchers. A claim set per run, or per sweep, would grant every pair
 * to everyone and prevent nothing; see createScoringConcurrencyLimiter's
 * doc comment in ./scoreBatch.ts for the same mistake made with the
 * limiter.
 */
export function createScoringClaims(): ScoringClaims {
  // A colon is an unambiguous separator here: both halves are Postgres
  // uuids (gen_random_uuid()), which contain only hex digits and hyphens,
  // so no pair of distinct ids can produce the same key.
  const claimed = new Set<string>();

  return {
    claim(applicationId, resumeId) {
      const key = `${applicationId}:${resumeId}`;
      if (claimed.has(key)) return null;
      claimed.add(key);
      // `released` makes the returned function idempotent, which is not
      // paranoia: without it, a caller that released twice (a `finally`
      // plus an explicit release on an error path, say) would delete the
      // key a LATER, legitimate claim on the same pair had added, and
      // that claim's holder would then be racing a third caller it
      // believes it has excluded. The bug would show up as a rare
      // double-charged pair, which is exactly the thing hardest to
      // notice.
      let released = false;
      return () => {
        if (released) return;
        released = true;
        claimed.delete(key);
      };
    },
  };
}

/**
 * Grants every claim and tracks nothing -- the default for callers that
 * have no second dispatcher to race with, which is every existing test of
 * runJobSearch and every caller that does not pass
 * JobSearchDeps.scoringClaims. Same "feature present but nothing
 * configured" posture as disabledScoreJob and src/app.ts's
 * `searchSources: {}` default.
 *
 * Safe as a default specifically because a search run only ever dispatches
 * for an application it JUST created, which no other caller can have a
 * claim on. Production still passes the real one, because the sweep is
 * the other half of the pair.
 */
export const ungatedScoringClaims: ScoringClaims = {
  claim: () => () => {},
};
