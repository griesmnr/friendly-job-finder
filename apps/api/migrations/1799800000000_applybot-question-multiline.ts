import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * `applybot_job_questions` gains `max_length` and `multiline` (ticket
 * 5911aec, found by `0550509`'s `fable` review).
 *
 * -----------------------------------------------------------------------
 * WHY THESE TWO COLUMNS, AND WHY NOW
 * -----------------------------------------------------------------------
 *
 * 1798700000000's own header is explicit that `control_kind` is
 * DELIBERATELY coarser than the DOM-level vocabulary: "collapsing one into
 * the other is the job of the ticket that surfaces these (#6)." That
 * collapse dropped two things every free-text control actually has -- its
 * `maxlength`, and whether it is a `<textarea>` rather than a one-line
 * `<input>` -- because, before 0550509, an essay-shaped question was
 * refused outright (`never_own_words`) and the card's text box was
 * decorative: typing into it never reached the employer's page, so how it
 * was sized did not matter.
 *
 * 0550509 changed that: an own-words question can now be answered, and the
 * card's single-line `<input type="text">` is the ONLY way the user can
 * type that answer. A paragraph break cannot be typed into it at all, and
 * an answer longer than the control's own `maxlength` is silently refused
 * at fill time (`fields/plan.ts`'s `answeredFillValue`) with no way for the
 * user to know why -- she cannot see a limit the wire contract never
 * carried.
 *
 * So this is #6's own ticket revisiting its own collapse, now that the
 * reason for it (an essay box nothing could ever fill) no longer holds.
 * `control_kind` itself is UNCHANGED -- still exactly `text` / `choice` /
 * `multi_choice` / `file` / `date` -- because nothing downstream branches
 * on "textarea" as a kind; these two columns are additive data describing
 * a `text` question's own control, not a new value of an existing one.
 *
 * -----------------------------------------------------------------------
 * WHAT EACH COLUMN MEANS, AND THE TWO CHECKS
 * -----------------------------------------------------------------------
 *
 * `max_length` -- the employer's own `maxlength` attribute, copied off the
 * control at the moment the question was asked (same "store what was true
 * when asked, never re-derive" posture the PriorQuestionAnswer comment in
 * fields/types.ts already documents for `control_kind` and `options`).
 * `NULL` means either the control carries no attribute, or this is not a
 * `text` question at all.
 *
 * `multiline` -- whether the pause card should render a `<textarea>`:
 * `fields/vocabulary.ts`'s `isMultilineTextControl`, true for a real
 * `<textarea>` control or for a `maxLength` past the essay threshold, and
 * -- by ticket 5911aec's own acceptance criteria -- NEVER derived from the
 * label. `NOT NULL DEFAULT false`, so an old row (there are none in any
 * environment that was not already re-asked by 0550509's own merge, since
 * nothing before it could answer an own-words question at all) reads as
 * "render a single line", the same thing it already rendered as.
 *
 * Both CHECKs mirror QUESTION_OPTIONS_CHECK's own shape one migration up:
 * a column that only means something for `text` must not be set for
 * anything else, so a mistake is rejected rather than merely unread.
 *
 * -----------------------------------------------------------------------
 * NO BACKFILL
 * -----------------------------------------------------------------------
 *
 * Same reasoning as 1799500000000's migration: `multiline` defaults to
 * `false` and `max_length` to `NULL` for every existing row, which is
 * already what every existing row's card rendering assumed (a single-line
 * input, no limit shown). There is nothing to re-derive a past row's
 * `multiline`/`max_length` FROM -- the control that produced it is not
 * captured anywhere past `question_text` and `control_kind` -- so a
 * backfill here could only guess from the label, which is the one thing
 * this ticket's acceptance criteria forbid doing anywhere in this feature.
 *
 * -----------------------------------------------------------------------
 * MIGRATION TIMESTAMP
 * -----------------------------------------------------------------------
 *
 * `1799800000000`, one past `1799700000000_applybot-job-origin.ts`, the
 * newest migration on `main` at the time this ticket's worktree branched
 * (checked against every other worktree's `migrations/` directory, all
 * reporting the same newest file, before picking this one).
 */
const QUESTIONS = "applybot_job_questions";
const MAX_LENGTH_CHECK = "applybot_job_questions_max_length_needs_text";
const MULTILINE_CHECK = "applybot_job_questions_multiline_needs_text";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(QUESTIONS, {
    max_length: { type: "integer" },
    multiline: { type: "boolean", notNull: true, default: false },
  });

  // Only a `text` question has a box this column describes. Matches
  // QUESTION_OPTIONS_CHECK's shape immediately above this migration's own
  // column additions in 1798700000000.
  pgm.addConstraint(QUESTIONS, MAX_LENGTH_CHECK, {
    check: `max_length IS NULL OR (max_length > 0 AND control_kind = 'text')`,
  });
  pgm.addConstraint(QUESTIONS, MULTILINE_CHECK, {
    check: `NOT multiline OR control_kind = 'text'`,
  });
}

// DESTRUCTIVE, noted here because it is easy to miss reading the `up` side
// alone: `dropColumns` below discards every row's stored `max_length` and
// `multiline` value, not just the columns' definitions. There is no
// corresponding re-derivation on the way back up -- the same "no backfill"
// reasoning above applies in reverse -- so rolling back and forward again
// loses any `max_length`/`multiline` a row picked up while down.
export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropConstraint(QUESTIONS, MULTILINE_CHECK);
  pgm.dropConstraint(QUESTIONS, MAX_LENGTH_CHECK);
  pgm.dropColumns(QUESTIONS, ["max_length", "multiline"]);
}
