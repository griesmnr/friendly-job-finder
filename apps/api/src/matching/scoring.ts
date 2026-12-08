import type { LevelFit } from "@friendly-job-finder/shared";
import type { NormalizedJob } from "../sources/types.js";

/**
 * Match-scoring plumbing (ticket bde55f3, epic 9e55f38, child 1 of 5).
 *
 * THIS FILE DOES NOT SCORE ANYTHING YET. It defines the seam a real
 * per-(user, job) Claude call plugs into later -- same role this app's
 * src/resumes/analysis.ts's `ResumeAnalyzer` interface plays for resume
 * analysis -- and a no-op stub (disabledScoreJob) that satisfies it today.
 *
 *  - dc340aa (child 2 of 5) adds the real scorer: one Claude call per
 *    (resume, job) pair, ported from the reference app's
 *    apps/api/src/matching/scoring.ts -- same SCHEMA/field names as
 *    ScoredJobFields below (matchScore, rationale, levelFit, levelFitNote,
 *    strengths, gaps), adapted to send this app's resume as a cached PDF
 *    `document` block (see src/resumes/analysis.ts) rather than the
 *    reference's plain resumeText string.
 *  - ef3d963 (child 3 of 5) wraps dc340aa's per-job scorer in a
 *    bounded-concurrency batch runner, so a search that creates many new
 *    applications scores them a handful at a time instead of one at a
 *    time (the reference app's "slow" lesson) or all at once.
 *
 * Either of those plugs into src/search/run.ts's JobSearchDeps.scoreJob
 * WITHOUT any change to run.ts's trigger wiring: that file only ever calls
 * `ScoreJobFn`, by type, and persists whatever it resolves with (see
 * saveJobScore in src/db/queries.ts). Swapping disabledScoreJob below for
 * a real implementation is the entire integration point.
 */

/**
 * What one scoring call resolves with. All six fields nullable, mirroring
 * the applications columns this ticket's migration adds
 * (add-match-scoring-columns-to-applications.ts) -- a scorer that cannot
 * produce a real answer (disabled, no API key, a failed/unreadable call)
 * returns every field null rather than throwing, the same "leave it null
 * and let the row stay in its pending state" contract
 * src/resumes/analysis.ts's ResumeAnalyzer uses for resume analysis. A real
 * scorer that DOES produce an answer is expected to set every field
 * together -- there is no partial-credit shape where, say, matchScore is
 * set but levelFit is null.
 */
export interface ScoredJobFields {
  /** 0-100. How well the candidate's skills/experience cover the posting. */
  matchScore: number | null;
  /** One or two sentences: what lines up, what is missing. */
  rationale: string | null;
  /** Judged separately from matchScore -- see LevelFit's own doc comment. */
  levelFit: LevelFit | null;
  /** One short plain-language sentence on how level fit affects the candidate's odds. */
  levelFitNote: string | null;
  /** Discrete strengths a screener would notice. */
  strengths: string[] | null;
  /** Discrete gaps a screener would raise. */
  gaps: string[] | null;
}

/** Every ScoredJobFields field null -- the "not yet scored" state, and
 * exactly what disabledScoreJob resolves with. Exported so callers (and
 * their tests) have one shared value to assert against instead of each
 * writing out the same six-null object literal. */
export const UNSCORED: ScoredJobFields = {
  matchScore: null,
  rationale: null,
  levelFit: null,
  levelFitNote: null,
  strengths: null,
  gaps: null,
};

/**
 * The seam src/search/run.ts's trigger calls. Takes the NormalizedJob
 * already in memory at the moment a search creates an application --
 * never re-fetched -- and resolves with the columns to store.
 *
 * MUST NEVER REJECT in a real implementation's intended use: run.ts's
 * caller (dispatchScoring) already treats a rejection as "leave the
 * columns null" and swallows it, so a throwing ScoreJobFn merely loses its
 * own result rather than crashing anything -- but a well-behaved
 * implementation should resolve with UNSCORED (or a partially-null
 * variant) on its own recoverable failures, the same discipline
 * src/resumes/analysis.ts's ResumeAnalyzer.analyze documents, rather than
 * relying on the caller's safety net.
 */
export type ScoreJobFn = (job: NormalizedJob) => Promise<ScoredJobFields>;

/**
 * Default for every caller that does not inject a real scorer (every test,
 * and production until dc340aa lands) -- never calls anything, resolves
 * immediately with UNSCORED. Same "feature present but nothing configured
 * yet" contract as src/resumes/analysis.ts's disabledResumeAnalyzer and
 * src/app.ts's BuildAppOptions.searchSources default of `{}`.
 */
export const disabledScoreJob: ScoreJobFn = async () => UNSCORED;
