import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const TABLE = "application_resume_scores";
const COLUMN = "component_scores";

/**
 * THE MATCH SCORE GETS SUB-SCORES (ticket 5d0c45f).
 *
 * -----------------------------------------------------------------------
 * WHY A MIGRATION WAS GENUINELY NECESSARY HERE
 * -----------------------------------------------------------------------
 *
 * The ticket's visible ask is a diagnostic UI, and most of it is read-side
 * work that needs no schema change at all. This column is the one part
 * that does, for a reason specific to the tailoring measurement: the
 * dialog's before/after compares the components of the STORED score
 * against the components of a freshly-projected one. The "before" half
 * therefore has to have been persisted when the original scoring ran --
 * there is nowhere else to get it, and re-deriving it would mean a second
 * paid scoring call for a number the app already bought once.
 *
 * jsonb, not four integer columns: the four dimensions are a single
 * decision that travels together (MatchScoreComponents in
 * packages/shared), they are written and read as one object, and nothing
 * queries, sorts or constrains an individual dimension. Four columns would
 * buy a CHECK per dimension and cost a migration every time the
 * decomposition changes -- and the decomposition changing is an explicitly
 * expected outcome of this ticket, since the whole point is to find out
 * whether it registers what tailoring does. `strengths`/`gaps` on this
 * same table are jsonb for the same "one value, read whole" reason.
 *
 * NOT NULL, matching every other value column here. The table's null
 * contract is the one this schema has had since
 * 1797200000000: a row IS a score, "not scored" is the ABSENCE of a row,
 * and no row is ever partially null (see that migration's header, and
 * ApplicationResumeScore's doc comment in src/db/types.ts). A nullable
 * component column would introduce exactly the second, redundant spelling
 * of "pending" that header argues against -- a row with a match_score and
 * no components, which every reader would then have to handle.
 *
 * -----------------------------------------------------------------------
 * THIS MIGRATION DELETES EVERY EXISTING SCORE. ON PURPOSE.
 * -----------------------------------------------------------------------
 *
 * A NOT NULL column cannot be added to a table with rows without either a
 * default or a backfill, and there is no honest value for either. The
 * components of a score produced by the OLD schema do not exist: that call
 * returned one holistic integer and was never asked to decompose it.
 * Inventing a backfill (say, four copies of the old total) would produce
 * rows that are indistinguishable from real measurements and would then be
 * compared, as a "before", against real ones in the tailoring dialog. That
 * is the fabricated-value hazard this repo has ruled out before
 * (application_postings' own migration header makes the same argument
 * about a made-up externalId): a fabricated number cannot be told apart
 * from a measured one later.
 *
 * So the rows go, and the existing re-score pass refills them. That is not
 * a workaround, it is the ticket's own stated mechanism:
 * findUnscoredScorePairsForUser (src/db/queries.ts) selects pairs by `NOT
 * EXISTS (SELECT 1 FROM application_resume_scores ...)`, so an empty table
 * makes every (application, checked resume) pair unscored, and
 * sweepMissingScores (src/search/missingScores.ts, scheduled from
 * src/search/scheduler.ts) scores them in bounded batches exactly as it
 * does for a pair that never got scored in the first place. Nicole has
 * explicitly accepted that her dashboard numbers will shift; she is not to
 * be asked again, and this needs no manual step on deploy.
 *
 * MID-RESCORE IS AN ALREADY-SUPPORTED STATE, not a new one. The dashboard
 * drives its per-resume bars from the user's CHECKED RESUMES via a LEFT
 * JOIN (listResumeScoresForApplications), so a pair with no row renders as
 * "Scoring..." -- the same thing it rendered the day the re-score pass was
 * built for.
 *
 * BUT THE REFILL IS NOT AUTOMATIC, AND AN EARLIER VERSION OF THIS COMMENT
 * IMPLIED IT WAS. Corrected after the fable review of 5d0c45f. There is no
 * timer and no background job: sweepMissingScores is dispatched only from
 * the scheduler's post-run hook, and the only caller of trigger() is
 * POST /search/run (apps/api/src/search/routes.ts:52). So after this
 * migration EVERY bar on EVERY user's dashboard reads "Scoring..." until
 * that user runs a search themselves -- not "some real bars and some
 * pending ones", all of them. And the sweep takes at most
 * MISSING_SCORE_SWEEP_CAP = 60 pairs per run, so a user with more pairs
 * than that needs more than one search.
 *
 * THE OPERATIONAL STEP, stated because it is a step and not a consequence:
 * after deploying this, each user must run a search to get their scores
 * back. Nobody can do it on their behalf.
 *
 * THE DOWN MIGRATION CANNOT RESTORE THEM. It drops the column; the deleted
 * rows are gone either way, and after a down the sweep refills them with
 * old-shape scores. Said plainly here rather than discovered later: there
 * is no reversible version of "these measurements were taken with a
 * different instrument".
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  // Before the column, not after: the DELETE is what makes a NOT NULL
  // column addable at all.
  pgm.sql(`DELETE FROM ${TABLE}`);
  pgm.addColumns(TABLE, {
    [COLUMN]: {
      type: "jsonb",
      notNull: true,
      comment:
        "The four sub-scores match_score was derived from (MatchScoreComponents in packages/shared). No CHECK: jsonb shape is enforced by isMatchScoreComponents on both boundaries.",
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // The rows this migration's up() deleted are not coming back -- see the
  // header. All a down can do is take the column off, which leaves the
  // table in exactly the shape 1797200000000 created and the sweep free to
  // refill it with whatever the scorer returns at that point.
  pgm.dropColumns(TABLE, [COLUMN]);
}
