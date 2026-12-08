import { LEVEL_FITS } from "@friendly-job-finder/shared";
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Match-scoring plumbing (ticket bde55f3, epic 9e55f38, child 1 of 5): six
 * nullable columns on `applications` to hold the result of a future
 * per-(user, job) Claude scoring call -- schema/prompt design ported from
 * the reference app (.reference/llm-job-search-orchestrator's
 * apps/api/src/matching/scoring.ts):
 *
 *  - match_score: 0-100 capability-fit score.
 *  - rationale: one or two sentences, what lines up and what is missing.
 *  - level_fit: whether the candidate sits below, at, or above the level
 *    the posting is written for -- judged SEPARATELY from match_score (see
 *    the reference's ticket b182bde). CHECK-constrained the same way
 *    status_events.source/status already are (see
 *    add-search-to-status-events-source.ts): a literal list frozen into
 *    THIS file, generated from packages/shared's LEVEL_FITS at the moment
 *    this migration was written, not re-derived if that constant ever
 *    changes later -- node-pg-migrate never re-runs an applied migration,
 *    so a later change needs its own new migration, same as every other
 *    CHECK constraint here.
 *  - level_fit_note: one short plain-language sentence on how level fit
 *    affects the candidate's real chance of being hired, empty only
 *    conceptually (not enforced) when level_fit is well_matched.
 *  - strengths, gaps: jsonb string arrays -- the discrete, specific points
 *    a screener would raise, the highest-signal part of what the scoring
 *    call returns.
 *
 * ALL SIX NULLABLE, NO BACKFILL, NO DEFAULT -- the same "not yet scored"
 * posture resumes.suggested_titles/parsed_summary already use (see
 * add-resume-analysis-columns.ts): an application created before this
 * migration, one search created before dc340aa's real scoring call exists,
 * one whose scoring failed or timed out, or one scored by today's
 * deliberate no-op stub (src/matching/scoring.ts's disabledScoreJob) all
 * simply have nulls here. Nothing reads these columns yet -- this ticket
 * is schema + the async trigger point only (src/search/run.ts); dc340aa
 * (the real Claude call) and ef3d963 (bounded-concurrency batching) are
 * separate tickets that fill them in without needing another migration.
 *
 * match_score ALSO gets a range CHECK (review finding on this ticket,
 * before it ever merged -- added here, in this same not-yet-applied-
 * anywhere migration, rather than as a second one; every OTHER CHECK in
 * this schema is only ever widened/narrowed via a brand-new migration
 * because node-pg-migrate never re-runs one already applied somewhere
 * real, which does not yet apply to this file): matchScore's own schema
 * comment above says "0-100", so a value outside that range is bad data,
 * not a legitimate "not yet scored" state (NULL already covers that).
 */
const LEVEL_FIT_CONSTRAINT_NAME = "applications_level_fit_check";
const MATCH_SCORE_CONSTRAINT_NAME = "applications_match_score_check";

function levelFitCheck(values: readonly string[]): string {
  return `level_fit IN (${values.map((value) => `'${value}'`).join(", ")})`;
}

const MATCH_SCORE_CHECK = "match_score IS NULL OR (match_score >= 0 AND match_score <= 100)";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns("applications", {
    match_score: {
      type: "integer",
      notNull: false,
    },
    rationale: {
      type: "text",
      notNull: false,
    },
    level_fit: {
      type: "text",
      notNull: false,
    },
    level_fit_note: {
      type: "text",
      notNull: false,
    },
    strengths: {
      type: "jsonb",
      notNull: false,
    },
    gaps: {
      type: "jsonb",
      notNull: false,
    },
  });

  // Separate addConstraint calls, not an inline `check` on the columns
  // above, to give each a predictable, greppable name -- same reasoning as
  // every other CHECK in this schema (see
  // add-search-to-status-events-source.ts).
  pgm.addConstraint("applications", LEVEL_FIT_CONSTRAINT_NAME, {
    check: levelFitCheck(LEVEL_FITS),
  });
  pgm.addConstraint("applications", MATCH_SCORE_CONSTRAINT_NAME, {
    check: MATCH_SCORE_CHECK,
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // dropColumns drops both CHECK constraints along with their columns
  // automatically (Postgres drops a column's own CHECK when the column
  // goes), but dropping them explicitly first keeps this migration's
  // down() symmetrical with its up() and matches the
  // drop-the-constraint-by-name style every other CHECK migration here
  // uses.
  pgm.dropConstraint("applications", MATCH_SCORE_CONSTRAINT_NAME);
  pgm.dropConstraint("applications", LEVEL_FIT_CONSTRAINT_NAME);
  pgm.dropColumns("applications", [
    "match_score",
    "rationale",
    "level_fit",
    "level_fit_note",
    "strengths",
    "gaps",
  ]);
}
