import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * `applybot_job_questions.kind` -- an explicit discriminant between a FIELD
 * question and a STRUCTURAL notice (ticket fa0a422, following up on
 * b1f1a40 / child #6).
 *
 * -----------------------------------------------------------------------
 * THE CONVENTION THIS REPLACES
 * -----------------------------------------------------------------------
 *
 * `applybot_job_questions` has stored two genuinely different things since
 * it was created (1798700000000_applybot-pause-resume.ts):
 *
 *   - a FIELD question -- "Years of experience with Python?" -- which the
 *     user answers and ApplyBot resumes with;
 *   - a STRUCTURAL notice -- the multi-page-form and submit-refusal pauses
 *     -- which has no answer at all and exists only to tell the user
 *     ApplyBot stopped.
 *
 * `isStructuralPauseQuestion` (src/applybot/jobs.ts) told them apart by a
 * CONVENTION: `control_kind = 'choice'` with a PRESENT, EMPTY `options`
 * array. That convention was never expressible in the schema -- nothing
 * stopped a writer passing `options: []` for an ordinary field question and
 * silently making it unanswerable, which is exactly the mutation
 * (deleting questionDraftFor's `&& question.options.length > 0`) that
 * `b1f1a40`'s review found survives every apps/api test.
 *
 * -----------------------------------------------------------------------
 * WHY NOW, AND WHY THE BACKFILL BELOW STILL MATTERS WITH ZERO ROWS TODAY
 * -----------------------------------------------------------------------
 *
 * `applybot_job_questions` has zero rows in every environment as of this
 * migration: the flag ships `false` and the only caller of the pausing
 * worker is its own tests. ApplyBot child #7 is what first lets a real
 * pause exist, so this is the last moment the column is free -- after #7 it
 * would need a real backfill, and that backfill would have to re-derive
 * `kind` from exactly the `options.length` convention this ticket exists to
 * remove.
 *
 * So the backfill below is WRITTEN UNCONDITIONALLY and affects zero rows
 * today, the same posture 1798700000000 takes with
 * `submit_attempted_at`: this is migration correctness, not data recovery.
 * It re-derives `kind` from the OLD convention exactly
 * (`control_kind = 'choice' AND options = '[]'::jsonb`), so a row written
 * by an older worker -- on a machine that happened to have one -- is
 * classified the same way `isStructuralPauseQuestion` used to classify it,
 * and nothing is silently reclassified.
 *
 * -----------------------------------------------------------------------
 * ADD WITH A DEFAULT, THEN DROP IT -- AND WHY IT IS `SET NOT NULL`, NOT
 * ADD CONSTRAINT, THAT NEEDS IT
 * -----------------------------------------------------------------------
 *
 * CORRECTED (review, ticket fa0a422): an earlier version of this comment
 * said the default exists so "ADD CONSTRAINT's validation pass ... has
 * something to check rather than NULLs it would reject outright". That is
 * false, and the reviewer measured it false: a CHECK is three-valued SQL,
 * so `kind IN ('field', 'structural')` on a NULL `kind` evaluates to NULL,
 * and a CHECK only fails on an explicit FALSE -- NULL passes. Confirmed
 * against Postgres directly: a temp table with a NULL row accepted
 * `ADD CONSTRAINT ... CHECK (k IN ('field','structural'))` with no
 * complaint at all.
 *
 * The step that actually cannot tolerate a NULL is `pgm.alterColumn(...,
 * { notNull: true })` below, a few lines above the CHECK: `SET NOT NULL`
 * validates every existing row and fails outright (`column "kind" of
 * relation "applybot_job_questions" contains null values`) if any of them
 * are NULL. So the column is added nullable with `DEFAULT 'field'` so that
 * step has a value on every row BEFORE it runs; the backfill then corrects
 * the structural subset (also before `SET NOT NULL`, so the row it
 * reclassifies is never briefly non-NULL-but-wrong at the point the
 * constraint checks it); and once both NOT NULL and the CHECK are on, the
 * default comes back off: every future writer must say which kind a
 * question is, explicitly -- a default here would silently resurrect a
 * version of the old "nobody said so, so assume field" convention this
 * ticket is replacing with a real discriminant.
 */
const QUESTIONS = "applybot_job_questions";
const QUESTION_KIND_CHECK = "applybot_job_questions_kind_is_field_or_structural";

const QUESTION_KINDS = ["field", "structural"] as const;
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(QUESTIONS, {
    kind: { type: "text", default: "field" },
  });

  // Re-derive `kind` for any PRE-EXISTING row using the exact convention
  // `isStructuralPauseQuestion` used before this migration -- see the
  // header. Every row the default above just set to 'field' that actually
  // matches the old structural signal is corrected here; everything else
  // (including every ordinary field question, options or not) is
  // genuinely 'field' and is left alone.
  pgm.sql(`
    UPDATE ${QUESTIONS}
       SET kind = 'structural'
     WHERE control_kind = 'choice'
       AND options = '[]'::jsonb
  `);

  pgm.alterColumn(QUESTIONS, "kind", { notNull: true });

  pgm.addConstraint(QUESTIONS, QUESTION_KIND_CHECK, {
    check: `kind IN (${list(QUESTION_KINDS)})`,
  });

  // DROP DEFAULT -- see header. Every writer from here on must say which
  // kind a question is.
  pgm.alterColumn(QUESTIONS, "kind", { default: null });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropConstraint(QUESTIONS, QUESTION_KIND_CHECK);
  pgm.dropColumns(QUESTIONS, ["kind"]);
}
