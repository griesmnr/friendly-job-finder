import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * `application_preferences` gains `resume_choice_consent` (ticket 17cb833,
 * Nicole's own design).
 *
 * -----------------------------------------------------------------------
 * WHAT IT MEANS, AND WHY IT IS NOT THE COLUMN NEXT TO IT
 * -----------------------------------------------------------------------
 *
 * "ApplyBot may pick WHICH resume to send, instead of asking me every
 * time." Her words, 2026-12-31: "we should explain ApplyBot's default
 * behavior is to upload the highest scoring resume, including tailored ones
 * that are often the highest score. If you don't like that default
 * behavior, don't consent to us uploading a resume for you and choose which
 * one you want each time."
 *
 * `resume_upload_consent` -- added by 1796800000004, two columns over --
 * answers a DIFFERENT question: whether a resume is attached at all. That
 * one is a gate on the attachment (src/applybot/fields/plan.ts, design
 * §4.1's row); this one is a gate on who decides which file. Neither
 * implies the other, and a user may hold either without the other:
 *
 *   upload=false, choice=true   -> nothing is attached, and ApplyBot no
 *                                  longer asks WHICH file -- though a form
 *                                  that REQUIRES one still pauses, on
 *                                  `resume_consent_withheld`, with nothing
 *                                  attached. One question removed, not
 *                                  every pause
 *   upload=true,  choice=false   -> today's behaviour for everybody: it
 *                                  attaches, and it asks first
 *
 * They are separate columns rather than one three-valued setting precisely
 * because her sentence runs them together: a user who only wants to be
 * asked each time must not have to withdraw the upload consent to get it.
 *
 * -----------------------------------------------------------------------
 * `NOT NULL DEFAULT false`, AND THE DEFAULT IS THE DECISION
 * -----------------------------------------------------------------------
 *
 * Same shape as every other consent in this table (1796800000004's
 * `falseUnlessGiven`): a consent is false until somebody gives it, never
 * null-as-unknown. Here that default carries a product decision as well as
 * a convention -- `false` means ASK, which is exactly what ApplyBot does
 * today, so EVERY EXISTING ROW KEEPS THE BEHAVIOUR IT HAD. Ticket 17cb833
 * pins that direction as an acceptance criterion: not consenting is both
 * the safe answer and the status quo, and a migration that flipped it would
 * be granting a permission nobody gave.
 *
 * -----------------------------------------------------------------------
 * NO BACKFILL, AND NOTHING TO BACKFILL FROM
 * -----------------------------------------------------------------------
 *
 * There is no prior signal for this anywhere: the only record of a user
 * ever choosing a resume is a per-job answer in
 * `applybot_job_questions.answer`, which is an answer about ONE posting and
 * is not evidence of a standing permission. Reading a past answer as
 * consent is exactly the silent upgrade Nicole ruled out on `a98738f` ("If
 * they want to use resume A ... we should send resume A as they've
 * asked"). So every existing row reads `false` and is asked, as before.
 *
 * No CHECK constraint: a boolean NOT NULL has nothing left to constrain,
 * and it is legal in all four combinations with `resume_upload_consent`
 * (see the table above).
 *
 * -----------------------------------------------------------------------
 * PURELY ADDITIVE: `up` REWRITES NO EXISTING ROW
 * -----------------------------------------------------------------------
 *
 * Stated explicitly because it decides whether this can be applied to a
 * live database while somebody is using it. `up` is a single
 * `ALTER TABLE ... ADD COLUMN ... NOT NULL DEFAULT false` and nothing else
 * -- no UPDATE, no backfill statement, no constraint validation pass, and
 * no touch of any other table. Since PostgreSQL 11 a non-volatile column
 * default is recorded in the catalog (`pg_attribute.atthasmissing` /
 * `attmissingval`) rather than written into every row, so ADD COLUMN with a
 * constant default does not rewrite the heap at all; it takes a brief
 * ACCESS EXCLUSIVE lock on this one table and returns. This project runs
 * PostgreSQL 16.16 (checked against the test database on 2026-12-31), well
 * past that boundary.
 *
 * `down` is equally narrow -- one DROP COLUMN, which is also catalog-only
 * -- but it is not harmless, which is the next paragraph.
 *
 * -----------------------------------------------------------------------
 * MIGRATION TIMESTAMP
 * -----------------------------------------------------------------------
 *
 * `1799900000000`, one past `1799800000000_applybot-question-multiline.ts`
 * -- the newest migration on `main` at the time this ticket's worktree
 * branched, and the newest in every other worktree's `migrations/`
 * directory and on every branch in the repository
 * (`git ls-tree --name-only <branch> apps/api/migrations/ | tail -1`,
 * checked across all 94 refs before picking this one). Allocated by the PM,
 * not by the implementing agent.
 */
const TABLE = "application_preferences";
const COLUMN = "resume_choice_consent";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(TABLE, {
    [COLUMN]: { type: "boolean", notNull: true, default: false },
  });
}

// DESTRUCTIVE, and worth naming because a consent is not a derived value:
// `dropColumns` below discards every user's answer to this question, not
// just the column definition. Rolling back and forward again leaves every
// row at `false` -- i.e. every user who had granted this consent is
// silently back to being asked. That is the safe direction of the two, but
// it is still a lost answer rather than a recomputable one.
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumns(TABLE, [COLUMN]);
}
