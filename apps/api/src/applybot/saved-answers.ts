import type { PoolClient } from "pg";
import { getPool } from "../db/client.js";
import type { SavedQuestionAnswer } from "./fields/types.js";

// --------------------------------------------------------------------------
// ANSWERS THE USER ASKED TO KEEP (ticket 6aff263) -- the two tables behind
// Nicole's decision `d27018f`, and every query that touches them.
//
//   applybot_saved_answers       one answer the user ticked "save this
//                                answer for future applications" beside,
//                                keyed by (user, question text)
//   applybot_saved_answer_uses   which APPLICATIONS have actually filled a
//                                form from one, one row per application
//
// THE CONSENT RECORD IS THE ROW'S EXISTENCE, AND THAT IS THE WHOLE DESIGN.
// A row in `applybot_saved_answers` exists if and only if the user ticked
// the box beside that answer; there is no `save_for_future_applications`
// column anywhere, on this table or on `applybot_job_questions`. Two
// consequences, both deliberate:
//
//   - THE READ CANNOT FORGET THE CONSENT CHECK, because there is no check
//     to forget. `findSavedAnswersForUser` returns what the user consented
//     to and there is no query that can return anything else. A boolean
//     column would have made "WHERE save_for_future_applications" a clause
//     someone can drop, and dropping it is the one mistake in this feature
//     that cannot be undone by a click.
//   - AN ANSWER GIVEN WITH THE BOX UNTICKED IS NOT STORED HERE AT ALL --
//     not stored-and-flagged-false. Nicole's constraint on this whole
//     feature is that there are no surprises, and keeping a user's essay
//     in a cross-application table next to a boolean saying "don't use
//     this" is a surprise waiting for the first careless query. It stays
//     where it was typed, on its own job's question row, which is exactly
//     where `551ddf0` leaves it.
//
// WHAT IS *NOT* STORED, and each absence is an argument:
//
//   - the control's KIND or OPTION LIST as they were when the answer was
//     saved. A saved answer is re-resolved against the control in front of
//     it now (`answeredFillValue`), never against the shape it once had --
//     see `PriorQuestionAnswer`'s own comment, which makes the same call
//     for the same reason. Carrying the old shape would invite exactly the
//     comparison that must never happen.
//   - the employer it was saved FROM. The reuse decision needs the
//     employer whose form is being filled NOW, which the planner is given
//     directly (`FillPlanInput.employerName`); the old one would answer a
//     question nobody asks.
//   - whether the user ever UNTICKED the box on a later application. An
//     untick stores nothing and removes nothing: the user's saved answer
//     is a different answer to the same question, and deleting it on the
//     strength of an unticked box on some other employer's form would be
//     an edit they did not ask for. Deleting a saved answer is the
//     preferences section's job (`d27018f`), which owns a control that
//     says so.
//
// PRIVACY: every column here is personal data by definition -- `answer` is
// the user's own words (education, employment, authorisation status) and
// `question_text` is an employer's verbatim wording. NOTHING IN THIS FILE
// MAY BE LOGGED, and nothing in it is.
// --------------------------------------------------------------------------

/**
 * The longest question text that can be a saved answer's key, in UTF-8
 * bytes.
 *
 * NOT A PRODUCT RULE -- A BTREE RULE, AND IT IS HERE SO THAT THE FAILURE
 * IT PREVENTS IS NOT A 500 ON A USER'S ANSWER. `applybot_saved_answers`'s
 * uniqueness is `(user_id, question_text)`, and a btree index entry cannot
 * exceed about 2,704 bytes: a longer label would make the INSERT fail with
 * `index row size ... exceeds maximum`, and because the upsert runs in the
 * same transaction as the answer write, that failure would lose the user's
 * ANSWER, not just their save. So a label this long is silently not saved
 * and the question asks again next time -- one extra click, which is this
 * feature's cheap direction.
 *
 * The migration carries the same bound as a CHECK, so the two cannot drift
 * into a state where this function passes something the table rejects.
 *
 * 2,000 rather than 2,704: a visible form label is a question, not a
 * document, and leaving headroom under the hard limit means the bound can
 * stay a simple byte count instead of an index-layout calculation.
 */
export const MAX_SAVED_ANSWER_LABEL_BYTES = 2000;

/** One answer to store, as `answerApplyJobQuestions` has already filtered it. */
export interface SavedAnswerWrite {
  /** Trimmed, non-empty, and within `MAX_SAVED_ANSWER_LABEL_BYTES`. */
  questionText: string;
  answer: unknown;
}

/**
 * Is this question text usable as a saved answer's key at all?
 *
 * Both halves matter and neither is cosmetic. The EMPTY check is the same
 * rule `savedAnswersByLabel` applies on the read: a label that identifies
 * nothing is not a handle, so storing one would store a row that can never
 * match. The LENGTH check is the btree bound above.
 */
export function isStorableSavedAnswerLabel(questionText: string): boolean {
  const trimmed = questionText.trim();
  if (trimmed === "") return false;
  return Buffer.byteLength(trimmed, "utf8") <= MAX_SAVED_ANSWER_LABEL_BYTES;
}

/**
 * Stores (or replaces) the user's saved answers, IN THE CALLER'S
 * TRANSACTION.
 *
 * TAKES A CLIENT RATHER THAN USING THE POOL, AND THAT IS THE POINT. Its one
 * caller is `answerApplyJobQuestions` (./jobs.ts), which writes the answer
 * itself in the same transaction: an answer stored without its consent
 * record, or a consent record for an answer that was never stored, are both
 * states this feature has no way to describe. One transaction makes both
 * impossible rather than unlikely.
 *
 * LAST SAVE WINS, AND `saved_at` MOVES WITH IT. Re-answering the same
 * question with the box ticked replaces the stored answer and restamps it:
 * `saved_at` is "when the answer you have now was saved", which is what the
 * preferences section shows and what makes "is this still true?" a question
 * the user can actually answer. The row's IDENTITY survives, so its usage
 * history survives with it -- see `recordSavedAnswerUses`.
 *
 * A NO-OP FOR AN EMPTY LIST, which is the common case: most answers are
 * given on questions where the checkbox was never offered.
 */
export async function upsertSavedAnswers(
  client: Pick<PoolClient, "query">,
  userId: string,
  answers: readonly SavedAnswerWrite[],
): Promise<void> {
  if (answers.length === 0) return;
  await client.query(
    `INSERT INTO applybot_saved_answers (user_id, question_text, answer)
     SELECT $1, a.question_text, a.answer
       FROM jsonb_to_recordset($2::jsonb) AS a(question_text text, answer jsonb)
     ON CONFLICT (user_id, question_text)
       DO UPDATE SET answer = EXCLUDED.answer, saved_at = now()`,
    [
      userId,
      JSON.stringify(
        answers.map((a) => ({ question_text: a.questionText.trim(), answer: a.answer })),
      ),
    ],
  );
}

/**
 * EVERY ANSWER THIS USER HAS CONSENTED TO REUSE (ticket 6aff263) -- the IO
 * half of the cross-application read, and the production value behind
 * `SubmissionDependencies.loadSavedAnswers`.
 *
 * KEYED BY USER AND NOTHING ELSE, which is what "for future applications"
 * means: the whole point is that these are not scoped to the application
 * that produced them. That is also exactly why it is a DIFFERENT dependency
 * from `loadPriorAnswers`, which is scoped to one job and needs no consent
 * at all -- ticket 6aff263 is explicit that the two queries must not be
 * conflated, because only one of them is answering a question about consent.
 *
 * NO `application_id <> $current` CLAUSE, deliberately. A saved answer is
 * matched by label against whatever form is in front of it, including the
 * form it was saved on: on that application `loadPriorAnswers` will have
 * found the user's own answer first anyway (see `buildFillPlan`'s ordering),
 * and a clause excluding it would be a filter with nothing to filter.
 *
 * NOTHING IS LOGGED HERE, and nothing may be.
 */
export async function findSavedAnswersForUser(
  userId: string,
): Promise<readonly SavedQuestionAnswer[]> {
  const result = await getPool().query<{ question_text: string; answer: unknown }>(
    `SELECT question_text, answer FROM applybot_saved_answers
      WHERE user_id = $1
      ORDER BY saved_at, question_text`,
    [userId],
  );
  return result.rows.map((row) => ({ questionText: row.question_text, answer: row.answer }));
}

/** Whose saved answers, and which application used them. */
export interface SavedAnswerUseContext {
  userId: string;
  applicationId: string;
}

/**
 * RECORDS THAT THIS APPLICATION FILLED A FORM FROM THESE SAVED ANSWERS
 * (ticket 6aff263) -- the fact `d27018f` asks the preferences section to
 * show: "how many applications have used it".
 *
 * ONCE PER APPLICATION, NOT ONCE PER PLANNING PASS, AND THE TABLE IS WHAT
 * GUARANTEES IT. The primary key is `(saved_answer_id, application_id)` and
 * this insert is `ON CONFLICT DO NOTHING`, so a job that plans three times
 * -- or is retried, or re-fills after a pause -- contributes exactly one
 * row. That is the acceptance criterion made structural: there is no
 * counter to increment twice, and no caller that can increment one.
 *
 * SCOPED BY USER AS WELL AS BY APPLICATION, in the one statement. The
 * `applications` join is not belt-and-braces: without it, an
 * `applicationId` belonging to somebody else would write a usage row
 * against THIS user's saved answer, and the count the user reads would
 * include an application that is not theirs. A mismatch is a silent no-op,
 * the same posture every other predicate-is-the-whole-function write in
 * this directory takes.
 *
 * MATCHED BY LABEL, because that is the handle the plan carries:
 * `ApplyBotFillEntry.label` is the control's visible label and a saved
 * answer's key is the question text it was saved against, which are the
 * same string by construction -- that equality is the match rule
 * (`savedAnswersByLabel`). A label with no saved answer behind it simply
 * selects nothing.
 *
 * A NO-OP FOR AN EMPTY LIST, which is every form that filled nothing from a
 * saved answer.
 */
export async function recordSavedAnswerUses(
  context: SavedAnswerUseContext,
  questionTexts: readonly string[],
): Promise<void> {
  if (questionTexts.length === 0) return;
  await getPool().query(
    `INSERT INTO applybot_saved_answer_uses (saved_answer_id, application_id)
     SELECT s.id, $2
       FROM applybot_saved_answers s
      WHERE s.user_id = $1
        AND s.question_text = ANY ($3::text[])
        AND EXISTS (
              SELECT 1 FROM applications app
               WHERE app.id = $2 AND app.user_id = $1
            )
     ON CONFLICT DO NOTHING`,
    [context.userId, context.applicationId, [...questionTexts]],
  );
}
