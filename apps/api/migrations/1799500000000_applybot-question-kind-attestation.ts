import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * `applybot_job_questions.kind` gains a third value, `'attestation'`
 * (ticket 439cdbb, extending fa0a422's
 * 1798900000000_applybot-question-kind.ts).
 *
 * -----------------------------------------------------------------------
 * WHY A THIRD KIND RATHER THAN REUSING `'structural'`
 * -----------------------------------------------------------------------
 *
 * `kind` already distinguishes a FIELD question (the user answers it and
 * ApplyBot resumes with the answer) from a STRUCTURAL notice (the form's
 * shape, with no answer anywhere). An accuracy attestation -- "I certify
 * that the information provided is accurate and complete" -- is neither:
 *
 *   - it IS one of the form's own controls, with the control's verbatim
 *     visible label, so it is not structural ("there is no form field this
 *     came from at all" is the sentence `structural` licenses the dashboard
 *     to print, and it would be false here);
 *   - but `fields/plan.ts` refuses it UNCONDITIONALLY, on the label alone,
 *     on every plan (design §1 item 2), and nothing downstream ever reads
 *     an answer to it -- so a `field` question's answer box invites an
 *     answer the server will never consume. The dashboard offered exactly
 *     that, with Resume as its primary action, and every press re-planned,
 *     re-refused, appended a duplicate question and spent another
 *     $0.22-$0.24 of field mapping. Forever, until abandon.
 *
 * So this is the same kind of fix fa0a422 was: the thing the UI needs to
 * know belongs in the column that already IS the discriminant, not in a
 * convention layered on top of it (a label re-match in the route, or a
 * text-join against the nullable `applybot_job_plans.plan` jsonb).
 *
 * -----------------------------------------------------------------------
 * NO BACKFILL, AND THAT IS A PROPERTY OF THE CHANGE, NOT AN OVERSIGHT
 * -----------------------------------------------------------------------
 *
 * fa0a422's migration had to re-derive `kind` for rows written under the
 * old convention. This one cannot have anything to re-derive: `'attestation'`
 * is a value no writer could ever have stored, because the CHECK being
 * widened below is what first permits it. Every existing row is `'field'` or
 * `'structural'` and stays exactly as it is.
 *
 * An attestation row written BEFORE this migration is therefore sitting in
 * the table as `'field'` -- the defect this ticket fixes -- and is NOT
 * corrected here, deliberately: `question_text` is the only thing such a row
 * carries, re-matching it against `ATTESTATION_PHRASES` in SQL would be a
 * second reading of the rule this ticket exists to keep in one place, and
 * the next plan of that job writes the row again with the right kind.
 *
 * AND THE TABLE IS NOT EMPTY ANY MORE, which is worth stating because an
 * earlier draft of this header said it was, inheriting fa0a422's "zero rows
 * in every environment" without re-checking it. MEASURED against the dev
 * database on 2026-12-30, the day this migration was written: 6 rows in
 * `applybot_job_questions` across 4 jobs, 7 `applybot_jobs` rows of which 4
 * are `needs_human`. Every one of the 6 is `kind = 'field'`, every one is
 * `control_kind = 'choice'`, and 0 of them match a coarse
 * attestation-looking pattern (certif/attest/acknowledg/i agree/privacy/
 * terms/consent/"accurate and complete") on `question_text`. So there is no
 * row this migration would have wanted to reclassify, and no backfill
 * question arises -- but that is a measurement, not the inherited
 * assumption it replaces.
 *
 * -----------------------------------------------------------------------
 * DOWN
 * -----------------------------------------------------------------------
 *
 * The rollback narrows the CHECK again, which fails outright if any row is
 * `'attestation'` by then. That is the correct failure: silently rewriting
 * those rows to `'field'` on the way down would restore the exact defect
 * (an attestation rendered as an answerable control) with no trace, and a
 * rollback that destroys a distinction is worse than one that refuses. The
 * operator who means it can UPDATE those rows themselves first.
 */
const QUESTIONS = "applybot_job_questions";
const QUESTION_KIND_CHECK = "applybot_job_questions_kind_is_field_or_structural";

const KINDS_BEFORE = ["field", "structural"] as const;
const KINDS_AFTER = ["field", "structural", "attestation"] as const;
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

export async function up(pgm: MigrationBuilder): Promise<void> {
  // The constraint keeps fa0a422's NAME even though its contents widen: it
  // is referenced by test/applybot-questions-ui.test.ts and by that
  // migration's own round-trip test, and renaming it would make the
  // rollback path cross two names for one constraint.
  pgm.dropConstraint(QUESTIONS, QUESTION_KIND_CHECK);
  pgm.addConstraint(QUESTIONS, QUESTION_KIND_CHECK, {
    check: `kind IN (${list(KINDS_AFTER)})`,
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropConstraint(QUESTIONS, QUESTION_KIND_CHECK);
  pgm.addConstraint(QUESTIONS, QUESTION_KIND_CHECK, {
    check: `kind IN (${list(KINDS_BEFORE)})`,
  });
}
