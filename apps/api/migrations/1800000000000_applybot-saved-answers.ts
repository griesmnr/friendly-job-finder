import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * ANSWERS THE USER ASKED TO KEEP FOR FUTURE APPLICATIONS (ticket 6aff263,
 * Nicole's decision `d27018f`).
 *
 * Her words, 2026-12-31: "save this answer for future applications. And
 * then every future application should answer with that."
 *
 * -----------------------------------------------------------------------
 * THE CONSENT RECORD IS THE ROW'S EXISTENCE, NOT A COLUMN
 * -----------------------------------------------------------------------
 *
 * There is deliberately NO `save_for_future_applications` boolean here or
 * on `applybot_job_questions`. A row in `applybot_saved_answers` exists if
 * and only if the user ticked the box beside that answer. An answer given
 * with the box UNTICKED is not stored here at all -- not
 * stored-and-flagged-false -- and stays on its own job's question row,
 * exactly where `551ddf0` leaves it.
 *
 * Two reasons, and the second is this project's own history:
 *
 *   1. THE READ CANNOT FORGET THE CONSENT CHECK, because there is no check
 *      to forget. A boolean column makes `WHERE save_for_future_applications`
 *      a clause a future query can omit, and omitting it sends one
 *      employer's answer to another -- the one mistake in this feature that
 *      a click cannot undo.
 *   2. NOTHING THE USER DECLINED TO SHARE IS KEPT IN A CROSS-APPLICATION
 *      TABLE. Nicole's constraint on this whole feature is that there are
 *      no surprises; an essay sitting in a user-scoped table next to a flag
 *      saying "do not use this" is a surprise waiting for a careless query.
 *
 * -----------------------------------------------------------------------
 * `question_text` IS THE KEY, AND THE BOUND ON IT IS A BTREE BOUND
 * -----------------------------------------------------------------------
 *
 * A saved answer is matched to a future question by its LABEL -- exact
 * equality on the trimmed visible label, which is the only handle an
 * employer-authored field has (`applybot_job_questions` stores no
 * `control_id`). So the label is the key, and `UNIQUE (user_id,
 * question_text)` is what makes "one saved answer per question" a fact and
 * gives the upsert a conflict target.
 *
 * THAT UNIQUE INDEX IS WHY THE CHECK EXISTS. A btree index entry cannot
 * exceed about 2,704 bytes (one third of an 8 KiB page), and
 * `applybot_job_questions.question_text` is UNBOUNDED `text` fed straight
 * from the employer's own DOM -- measured: the capture path
 * (fields/inventory.ts) applies no cap at any step, and `1799800000000`
 * has since made those labels multiline, which makes a long one more
 * plausible rather than less. Without a bound, a long enough label would
 * fail the INSERT with `index row size ... exceeds maximum`.
 *
 * AND THE FAILURE IT PREVENTS IS A USER-FACING ONE, which is why the bound
 * is enforced in code FIRST and by this CHECK only as a backstop. The
 * upsert runs in the SAME TRANSACTION as the answer write
 * (`answerApplyJobQuestions`), so a constraint failure here would roll back
 * the user's ANSWER -- a 500 on a submit that would otherwise have worked,
 * losing what they typed, which is strictly worse than not saving it.
 * `isStorableSavedAnswerLabel` (src/applybot/saved-answers.ts) therefore
 * drops an over-long label before the statement is built: the answer still
 * commits, the save is silently declined, and the question asks again next
 * time -- one extra click, this feature's cheap direction. This CHECK
 * carries the identical bound so the two cannot drift, and so that a future
 * writer that skips the code path meets a named constraint rather than an
 * index-size error.
 *
 * 2,000 RATHER THAN 2,704: a visible form label is a question, not a
 * document, and the headroom means the bound can stay a plain byte count
 * instead of an index-layout calculation that changes with the tuple
 * header. `octet_length` rather than `length` for the same reason -- the
 * index stores bytes, and a 1,400-character question in a multi-byte
 * script is 4,200 of them.
 *
 * THE OTHER TWO CONJUNCTS ARE ABOUT BEING A KEY AT ALL. `question_text =
 * btrim(question_text)` keeps the stored key in the one spelling the
 * matcher compares against (`savedAnswersByLabel` trims both sides, so an
 * untrimmed row would be a duplicate the unique index cannot see), and
 * `<> ''` rejects a label that identifies nothing -- the same rule the read
 * path applies, which would otherwise store a row no form can ever match.
 *
 * -----------------------------------------------------------------------
 * `applybot_saved_answer_uses`: ONCE PER APPLICATION, STRUCTURALLY
 * -----------------------------------------------------------------------
 *
 * `d27018f` asks the preferences section to show "how many applications
 * have used it", and `6aff263`'s acceptance criterion is that a job which
 * re-plans three times has used an answer ONCE.
 *
 * SO THERE IS NO COUNTER COLUMN. The count is `count(*)` over this table,
 * and the primary key `(saved_answer_id, application_id)` plus
 * `ON CONFLICT DO NOTHING` is what makes a second use of the same answer on
 * the same application a no-op. A denormalised integer would be a number
 * two code paths could increment twice; a row that cannot exist twice
 * cannot be counted twice.
 *
 * `first_used_at` rather than `used_at`: the row is written once and never
 * updated, so the timestamp is the FIRST time this application filled from
 * this answer, and the name says so rather than implying a latest.
 *
 * The extra index on `application_id` serves the reverse question ("what
 * did this application fill from?") and the FK's own cascade; the forward
 * question is served by the primary key's leading column.
 *
 * -----------------------------------------------------------------------
 * NO BACKFILL, AND NOTHING IS ALTERED
 * -----------------------------------------------------------------------
 *
 * Both tables are new and both start empty. The save flag reached the
 * server before this ticket (`0974a0b` put it on the wire) and was
 * DISCARDED, so there is no historical consent to recover and nowhere it
 * could have been recorded -- unlike `1798900000000`, which had to
 * re-derive a column from an old convention. No existing table gains a
 * column, so the only lock this takes on live data is the brief
 * `SHARE ROW EXCLUSIVE` each foreign key needs on `users` and
 * `applications` at creation, with no validation pass to run because the
 * referencing tables have no rows.
 */
const SAVED = "applybot_saved_answers";
const USES = "applybot_saved_answer_uses";

const SAVED_ONE_PER_QUESTION = "applybot_saved_answers_one_per_question";
const SAVED_QUESTION_TEXT_IS_A_KEY = "applybot_saved_answers_question_text_is_a_key";

/**
 * Kept in step with `MAX_SAVED_ANSWER_LABEL_BYTES` in
 * src/applybot/saved-answers.ts -- see the header for why the same bound is
 * expressed in both places and which one is meant to fire.
 */
const MAX_QUESTION_TEXT_BYTES = 2000;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(SAVED, {
    id: { type: "uuid", primaryKey: true, default: pgm.func("gen_random_uuid()") },
    user_id: { type: "uuid", notNull: true, references: "users", onDelete: "CASCADE" },
    /**
     * The question this answer was saved AGAINST, verbatim as the user read
     * it on the form that asked it -- the match key for every future
     * application, and (per `d27018f`) part of the record rather than a
     * display detail: "A saved answer is matched to a future question by
     * its label, so the label is part of the record."
     */
    question_text: { type: "text", notNull: true },
    /** Exactly what the user gave, never normalised (design §4.3). */
    answer: { type: "jsonb", notNull: true },
    /**
     * When the answer that is stored NOW was saved -- restamped by the
     * upsert when the user re-answers the same question with the box
     * ticked, because the preferences section shows this so she can ask
     * "is this still true?" of the answer she actually has.
     */
    saved_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });

  pgm.addConstraint(SAVED, SAVED_ONE_PER_QUESTION, {
    unique: ["user_id", "question_text"],
  });

  pgm.addConstraint(SAVED, SAVED_QUESTION_TEXT_IS_A_KEY, {
    check: `question_text = btrim(question_text)
            AND question_text <> ''
            AND octet_length(question_text) <= ${MAX_QUESTION_TEXT_BYTES}`,
  });

  pgm.createTable(USES, {
    saved_answer_id: {
      type: "uuid",
      notNull: true,
      references: SAVED,
      onDelete: "CASCADE",
    },
    application_id: {
      type: "uuid",
      notNull: true,
      references: "applications",
      onDelete: "CASCADE",
    },
    first_used_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });

  pgm.addConstraint(USES, `${USES}_pkey`, {
    primaryKey: ["saved_answer_id", "application_id"],
  });

  pgm.createIndex(USES, ["application_id"]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // The uses go with the answers they count, which is what rolling back a
  // migration that CREATED both means. Nothing else holds a reference:
  // `applybot_job_questions` is untouched by this migration, so the
  // answers themselves -- the ones the user typed, on their own jobs --
  // survive a rollback unharmed. What is lost is the consent to reuse
  // them on a future application, which is the thing this migration added.
  pgm.dropTable(USES);
  pgm.dropTable(SAVED);
}
