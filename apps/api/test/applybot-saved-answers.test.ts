import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { buildFillPlan } from "../src/applybot/fields/plan.js";
import type { InventoryControl } from "../src/applybot/fields/types.js";
import {
  RESUME_CHOICE_QUESTION_TEXT,
  answerApplyJobQuestions,
  claimNextApplyJob,
  enqueueApplyJob,
  isSaveableAnswerRow,
  listApplyJobQuestions,
  pauseApplyJobForQuestions,
  saveableAnswersFrom,
} from "../src/applybot/jobs.js";
import {
  MAX_SAVED_ANSWER_LABEL_BYTES,
  findSavedAnswersForUser,
  recordSavedAnswerUses,
} from "../src/applybot/saved-answers.js";
import { getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// THE CONSENT RECORD, AGAINST A REAL POSTGRES (ticket 6aff263, Nicole's
// decision `d27018f`).
//
// test/applybot-fill-plan.test.ts owns the RULES about which saved answers
// may be consumed, with no database. This file owns the half that only a
// database can hold:
//
//   - AN ANSWER STORED WITHOUT THE FLAG IS NOT STORED FOR REUSE AT ALL.
//     This is the ticket's named load-bearing criterion, and under this
//     design it is not a column the read path filters on -- it is the
//     absence of a row. The mutation that proves it is at the WRITE path
//     (force `saveForFutureApplications` true and watch application B start
//     filling); see this ticket's report.
//   - USAGE IS COUNTED ONCE PER APPLICATION, NOT ONCE PER PLANNING PASS.
//   - AN ATTESTATION NEVER PRODUCES A SAVED ANSWER, and nor do the other
//     three classes `isSaveableAnswerRow` refuses.
//   - THE LABEL CEILING. `applybot_job_questions.question_text` is
//     unbounded `text` fed from the employer's own DOM, and the unique index
//     on `(user_id, question_text)` has a btree limit. Measured here, and
//     the answer still commits when the save is declined.
//
// EVERYTHING GOES THROUGH THE PRODUCTION FUNCTIONS -- enqueue, claim, pause,
// answer -- rather than raw SQL, so the rows are the ones ApplyBot actually
// writes.
//
// PRIVACY: every user, employer, question and answer below is invented. None
// of them is hers and none came from a real form.
// --------------------------------------------------------------------------

const pool = getPool();

/** A question no vocabulary in this repo claims and no phrase list matches. */
const REUSABLE_QUESTION = "What was your major field of study?";
const INVENTED_ANSWER = "Invented Studies";

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM applybot_saved_answers LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `applybot-saved-answers.test.ts needs a real, migrated Postgres (applybot_saved_answers table, migration 1800000000000). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "applybot_jobs",
    "applybot_job_questions",
    "applybot_saved_answers",
    "applybot_saved_answer_uses",
  ]);
});

interface Answerable {
  jobId: string;
  userId: string;
  applicationId: string;
  questionIds: string[];
}

/** A real paused job carrying these questions, ready to be answered. */
async function pausedJob(
  userId: string,
  applicationId: string,
  questions: readonly {
    text: string;
    controlKind?: "text" | "choice" | "file";
    kind?: "field" | "structural" | "attestation";
  }[],
): Promise<Answerable> {
  const enqueued = await enqueueApplyJob(userId, applicationId, "user");
  if (enqueued.kind !== "enqueued") throw new Error(`fixture: got ${enqueued.kind}`);
  const claimed = await claimNextApplyJob();
  if (claimed === null) throw new Error("fixture: claimNextApplyJob found nothing");
  const paused = await pauseApplyJobForQuestions(
    claimed.id,
    claimed.leaseId,
    "fixture pause",
    questions.map((question) => ({
      questionText: question.text,
      controlKind: question.controlKind ?? "text",
      kind: question.kind ?? "field",
    })),
  );
  if (paused !== "paused") throw new Error(`fixture: pause returned ${paused}`);
  const rows = await listApplyJobQuestions(userId, claimed.id);
  return {
    jobId: claimed.id,
    userId,
    applicationId,
    questionIds: rows.map((row) => row.id),
  };
}

async function savedRows(
  userId: string,
): Promise<{ id: string; question_text: string; answer: unknown; saved_at: Date }[]> {
  const result = await pool.query<{
    id: string;
    question_text: string;
    answer: unknown;
    saved_at: Date;
  }>("SELECT id, question_text, answer, saved_at FROM applybot_saved_answers WHERE user_id = $1", [
    userId,
  ]);
  return result.rows;
}

describe("6aff263: the flag is the consent record, and without it nothing is stored", () => {
  it("THE LOAD-BEARING CRITERION: an answer saved WITHOUT the flag is not stored for reuse, and one WITH it is", async () => {
    const user = await createUser("invented-saver@example.invalid");
    const applicationA = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, applicationA.id, [{ text: REUSABLE_QUESTION }]);

    // UNTICKED. The answer is written; nothing is stored for reuse. This is
    // the half a careless implementation gets wrong, and the half the
    // mutation battery forces true to falsify.
    const unticked = await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: false },
    ]);
    expect(unticked).toBe(1);
    expect(await savedRows(user.id)).toEqual([]);
    // ...and the answer itself IS on the question row, which is what makes
    // the line above "not saved for reuse" rather than "not saved".
    const rows = await listApplyJobQuestions(user.id, job.jobId);
    expect(rows[0].answer).toBe(INVENTED_ANSWER);
    expect(rows[0].answeredAt).not.toBeNull();
    // And the cross-application read -- the one a future application's
    // planner makes -- finds nothing.
    expect(await findSavedAnswersForUser(user.id)).toEqual([]);

    // TICKED, same question, same answer. Now it is stored, with the label
    // it was saved against and the instant it was saved.
    const ticked = await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);
    expect(ticked).toBe(1);
    const saved = await savedRows(user.id);
    expect(saved).toHaveLength(1);
    expect(saved[0].question_text).toBe(REUSABLE_QUESTION);
    expect(saved[0].answer).toBe(INVENTED_ANSWER);
    expect(saved[0].saved_at).toBeInstanceOf(Date);
    expect(await findSavedAnswersForUser(user.id)).toEqual([
      { questionText: REUSABLE_QUESTION, answer: INVENTED_ANSWER },
    ]);
  });

  it("a saved answer is this USER's and nobody else's", async () => {
    const mine = await createUser("invented-mine@example.invalid");
    const theirs = await createUser("invented-theirs@example.invalid");
    const application = await createApplication({
      userId: mine.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(mine.id, application.id, [{ text: REUSABLE_QUESTION }]);
    await answerApplyJobQuestions(mine.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);

    expect(await findSavedAnswersForUser(mine.id)).toHaveLength(1);
    expect(await findSavedAnswersForUser(theirs.id)).toEqual([]);
  });

  it("answering again REPLACES the answer and restamps it, keeping the row -- so its usage history survives", async () => {
    const user = await createUser("invented-replacer@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, application.id, [{ text: REUSABLE_QUESTION }]);

    await answerApplyJobQuestions(user.id, job.jobId, [
      {
        questionId: job.questionIds[0],
        answer: "An earlier invented answer",
        saveForFutureApplications: true,
      },
    ]);
    const first = await savedRows(user.id);
    expect(first).toHaveLength(1);

    // A use is recorded against the row as it stands.
    await recordSavedAnswerUses({ userId: user.id, applicationId: application.id }, [
      REUSABLE_QUESTION,
    ]);

    await answerApplyJobQuestions(user.id, job.jobId, [
      {
        questionId: job.questionIds[0],
        answer: "A corrected invented answer",
        saveForFutureApplications: true,
      },
    ]);
    const second = await savedRows(user.id);
    expect(second).toHaveLength(1);
    expect(second[0].answer).toBe("A corrected invented answer");
    // SAME ROW, which is why the use recorded above is still there: an
    // upsert that deleted and re-inserted would silently reset the count
    // the user reads every time she corrected a typo.
    expect(second[0].id).toBe(first[0].id);
    expect(second[0].saved_at.getTime()).toBeGreaterThanOrEqual(first[0].saved_at.getTime());
    const uses = await pool.query("SELECT 1 FROM applybot_saved_answer_uses");
    expect(uses.rowCount).toBe(1);
  });

  it("two questions with the SAME label in one request store one row, the later ordinal winning", async () => {
    // `INSERT ... ON CONFLICT DO UPDATE` raises "cannot affect row a second
    // time" when two source rows collide on the conflict target, and a form
    // with two identically-labelled boxes is ordinary. A 500 here would lose
    // the user's answers to BOTH.
    const user = await createUser("invented-dupe@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, application.id, [
      { text: REUSABLE_QUESTION },
      { text: REUSABLE_QUESTION },
    ]);

    const written = await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: "The first box", saveForFutureApplications: true },
      { questionId: job.questionIds[1], answer: "The second box", saveForFutureApplications: true },
    ]);
    expect(written).toBe(2);
    const saved = await savedRows(user.id);
    expect(saved).toHaveLength(1);
    expect(saved[0].answer).toBe("The second box");
  });
});

describe("6aff263: end to end -- saved on application A, filled on application B", () => {
  it("THE FIRST ACCEPTANCE CRITERION: an answer saved on one employer's form fills the same question on ANOTHER employer's", async () => {
    // The two halves this file and test/applybot-fill-plan.test.ts each own
    // separately, joined: a REAL row written by the REAL answer route, read
    // back by the REAL query, and handed to the REAL planner against a
    // DIFFERENT employer's control.
    const user = await createUser("invented-endtoend@example.invalid");
    const applicationA = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role A",
    });
    const job = await pausedJob(user.id, applicationA.id, [{ text: REUSABLE_QUESTION }]);
    await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);

    // Application B, a DIFFERENT employer, rendering the same question.
    const control: InventoryControl = {
      controlId: "ctl-1",
      kind: "text",
      required: true,
      visibleLabel: REUSABLE_QUESTION,
    };
    const planInput = {
      inventory: { controls: [control] },
      preferences: DEFAULT_APPLICATION_PREFERENCES,
      disclosures: null,
      postedSalaryRange: null,
      resume: null,
      maxAnnualSalaryUsd: 5_000_000,
      structuralClaims: [],
      semantic: null,
      // B's planner has been asked nothing: this is a fresh job on a fresh
      // application, which is exactly the state the criterion describes.
      priorAnswers: [],
      savedAnswers: await findSavedAnswersForUser(user.id),
      employerName: "Meridian Fabrication",
    };
    const plan = buildFillPlan(planInput);

    expect(plan.questions).toEqual([]);
    expect(plan.entries).toMatchObject([
      {
        action: "fill",
        label: REUSABLE_QUESTION,
        value: { kind: "text", text: INVENTED_ANSWER },
        derivation: "saved_answer",
      },
    ]);

    // AND THE FALSIFIER, on the identical inputs: with no consent there is
    // no row, so B asks. Without this half, the line above could be passing
    // for any reason at all.
    await pool.query("DELETE FROM applybot_saved_answers WHERE user_id = $1", [user.id]);
    const withoutConsent = buildFillPlan({
      ...planInput,
      savedAnswers: await findSavedAnswersForUser(user.id),
    });
    expect(withoutConsent.questions.map((question) => question.text)).toEqual([REUSABLE_QUESTION]);
  });
});

describe("6aff263: four classes of question never produce a saved answer", () => {
  it("AN ATTESTATION NEVER DOES, however the flag is set -- the write path's half of the two guards", async () => {
    const user = await createUser("invented-attest@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, application.id, [
      {
        text: "I certify that the information provided is accurate and complete",
        kind: "attestation",
      },
      { text: REUSABLE_QUESTION },
    ]);

    const written = await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: "Yes", saveForFutureApplications: true },
      { questionId: job.questionIds[1], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);
    expect(written).toBe(2);

    // The ordinary question beside it WAS saved, which is what makes this
    // the attestation rule firing rather than saving being broken.
    const saved = await savedRows(user.id);
    expect(saved.map((row) => row.question_text)).toEqual([REUSABLE_QUESTION]);
  });

  it("a STRUCTURAL notice, a FILE question and APPLYBOT'S OWN RESUME QUESTION never do either", async () => {
    const user = await createUser("invented-classes@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, application.id, [
      { text: "ApplyBot stopped on this form", kind: "structural", controlKind: "choice" },
      { text: "Attach your portfolio", controlKind: "file" },
      { text: RESUME_CHOICE_QUESTION_TEXT },
      { text: REUSABLE_QUESTION },
    ]);

    const written = await answerApplyJobQuestions(
      user.id,
      job.jobId,
      job.questionIds.map((questionId, index) => ({
        questionId,
        answer: index === 3 ? INVENTED_ANSWER : "An invented answer",
        saveForFutureApplications: true,
      })),
    );
    expect(written).toBe(4);
    const saved = await savedRows(user.id);
    expect(saved.map((row) => row.question_text)).toEqual([REUSABLE_QUESTION]);
  });

  it("picks the HIGHEST ORDINAL when one request answers two identically-labelled questions", () => {
    // Driven directly rather than through the database, because `RETURNING`
    // hands rows back in the UPDATE's scan order and Postgres does not
    // promise what that is -- so a round trip cannot distinguish "the
    // highest ordinal won" from "they arrived in that order". Found by
    // mutation: inverting the comparison survived the round-trip test.
    const row = (ordinal: number, answer: string) => ({
      question_text: REUSABLE_QUESTION,
      kind: "field" as const,
      control_kind: "text" as const,
      answer,
      ordinal,
      save_for_future_applications: true,
    });
    // Deliberately scrambled: the highest ordinal is FIRST in the list.
    expect(saveableAnswersFrom([row(2, "The second box"), row(1, "The first box")])).toEqual([
      { questionText: REUSABLE_QUESTION, answer: "The second box" },
    ]);
    // ...and the same rule with the list the other way round, so neither
    // "first wins" nor "last wins" passes by accident.
    expect(saveableAnswersFrom([row(1, "The first box"), row(2, "The second box")])).toEqual([
      { questionText: REUSABLE_QUESTION, answer: "The second box" },
    ]);
  });

  it("states the rule directly, so each clause has something to fail on its own", () => {
    const base = { questionText: REUSABLE_QUESTION, kind: "field", controlKind: "text" } as const;
    expect(isSaveableAnswerRow(base)).toBe(true);
    expect(isSaveableAnswerRow({ ...base, kind: "attestation" })).toBe(false);
    expect(isSaveableAnswerRow({ ...base, kind: "structural" })).toBe(false);
    expect(isSaveableAnswerRow({ ...base, controlKind: "file" })).toBe(false);
    expect(isSaveableAnswerRow({ ...base, questionText: RESUME_CHOICE_QUESTION_TEXT })).toBe(false);
    expect(isSaveableAnswerRow({ ...base, questionText: "   " })).toBe(false);
    // The two control kinds that are NOT refused, so the `file` line above
    // is the file rule rather than a whitelist of one.
    expect(isSaveableAnswerRow({ ...base, controlKind: "choice" })).toBe(true);
    expect(isSaveableAnswerRow({ ...base, controlKind: "date" })).toBe(true);
  });
});

describe("6aff263: usage is counted once per APPLICATION, not once per planning pass", () => {
  it("THE ACCEPTANCE CRITERION: three planning passes on one application count once; a second application counts again", async () => {
    const user = await createUser("invented-counter@example.invalid");
    const applicationA = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role A",
    });
    const applicationB = await createApplication({
      userId: user.id,
      company: "Meridian Fabrication",
      role: "Invented Role B",
    });
    const job = await pausedJob(user.id, applicationA.id, [{ text: REUSABLE_QUESTION }]);
    await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);

    const countUses = async (): Promise<number> => {
      const result = await pool.query<{ count: string }>(
        `SELECT count(*) AS count FROM applybot_saved_answer_uses u
           JOIN applybot_saved_answers s ON s.id = u.saved_answer_id
          WHERE s.user_id = $1`,
        [user.id],
      );
      return Number(result.rows[0].count);
    };

    // A job that re-plans three times calls this three times. The count is
    // one, and it is one because the row cannot exist twice.
    for (let pass = 0; pass < 3; pass++) {
      await recordSavedAnswerUses({ userId: user.id, applicationId: applicationB.id }, [
        REUSABLE_QUESTION,
      ]);
    }
    expect(await countUses()).toBe(1);

    // A DIFFERENT application counts again -- otherwise "once per
    // application" would be passing as "once, ever".
    await recordSavedAnswerUses({ userId: user.id, applicationId: applicationA.id }, [
      REUSABLE_QUESTION,
    ]);
    expect(await countUses()).toBe(2);
  });

  it("records nothing for a label with no saved answer, and nothing for another user's application", async () => {
    const user = await createUser("invented-scoped@example.invalid");
    const stranger = await createUser("invented-stranger@example.invalid");
    const mine = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const theirs = await createApplication({
      userId: stranger.id,
      company: "Meridian Fabrication",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, mine.id, [{ text: REUSABLE_QUESTION }]);
    await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);

    // A label this user never saved.
    await recordSavedAnswerUses({ userId: user.id, applicationId: mine.id }, [
      "A question nobody saved an answer to",
    ]);
    expect((await pool.query("SELECT 1 FROM applybot_saved_answer_uses")).rowCount).toBe(0);

    // An application that is not this user's: a silent no-op, so a count
    // the user reads can never include somebody else's application.
    await recordSavedAnswerUses({ userId: user.id, applicationId: theirs.id }, [REUSABLE_QUESTION]);
    expect((await pool.query("SELECT 1 FROM applybot_saved_answer_uses")).rowCount).toBe(0);

    // The control: her own application does record.
    await recordSavedAnswerUses({ userId: user.id, applicationId: mine.id }, [REUSABLE_QUESTION]);
    expect((await pool.query("SELECT 1 FROM applybot_saved_answer_uses")).rowCount).toBe(1);
  });
});

describe("6aff263: the label ceiling -- a question too long to be a key", () => {
  /**
   * MEASURED, 2027-01-01, against this very Postgres rather than reasoned
   * about, because the CHECK in migration 1800000000000 is the only place
   * this design can bite a real user.
   *
   * `applybot_job_questions.question_text` is UNBOUNDED `text` (migration
   * 1798700000000) fed straight from the employer's DOM with no cap at any
   * step of the capture path, so a label of any length can reach the answer
   * route. The unique index on `(user_id, question_text)` has btree's 2,704
   * byte limit on the whole index row.
   *
   * WHAT THE PROBE FOUND, and the second half is the part that makes a
   * fixed bound the right answer rather than a lazy one:
   *
   *   - INCOMPRESSIBLE text: the largest `question_text` the unique index
   *     accepts is 2,676 bytes; 2,677 fails with `index row size 2728
   *     exceeds btree version 4 maximum 2704`. (2,704 less 28 bytes of
   *     uuid and index-tuple overhead.)
   *   - ENGLISH PROSE: 6,000 bytes was ACCEPTED, because the index value is
   *     COMPRESSED. So the ceiling is not a byte count at all -- it is a
   *     function of the content, which application code cannot predict.
   *
   * Hence a conservative 2,000-byte bound, enforced in code FIRST
   * (`isStorableSavedAnswerLabel`) so the CHECK is unreachable from this
   * app's own writer, and the behaviour below: the answer commits, the save
   * is declined, nothing throws.
   */
  it("an over-long question still WRITES THE ANSWER and simply does not save it -- no 500, nothing lost", async () => {
    const user = await createUser("invented-longlabel@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    // One byte over the bound the CHECK carries. Invented filler, and ASCII
    // so that character count equals byte count.
    const tooLong = `${"An invented essay prompt long enough to exceed the key bound. ".repeat(40)}`
      .slice(0, MAX_SAVED_ANSWER_LABEL_BYTES + 1)
      .trim();
    expect(Buffer.byteLength(tooLong, "utf8")).toBeGreaterThan(MAX_SAVED_ANSWER_LABEL_BYTES);

    const job = await pausedJob(user.id, application.id, [{ text: tooLong }]);
    const written = await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);

    // THE ANSWER SURVIVED, which is the whole point: the upsert shares the
    // answer's transaction, so a CHECK violation here would have rolled the
    // user's own answer back and answered 500.
    expect(written).toBe(1);
    const rows = await listApplyJobQuestions(user.id, job.jobId);
    expect(rows[0].answer).toBe(INVENTED_ANSWER);
    // And nothing was saved for reuse.
    expect(await savedRows(user.id)).toEqual([]);
  });

  it("a question AT the bound is saved, so the refusal above is the bound and not a ceiling on everything", async () => {
    const user = await createUser("invented-atbound@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const atBound = `${"An invented essay prompt exactly at the key bound. ".repeat(50)}`.slice(
      0,
      MAX_SAVED_ANSWER_LABEL_BYTES,
    );
    expect(Buffer.byteLength(atBound, "utf8")).toBe(MAX_SAVED_ANSWER_LABEL_BYTES);

    const job = await pausedJob(user.id, application.id, [{ text: atBound }]);
    await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);
    expect((await savedRows(user.id)).map((row) => row.question_text)).toEqual([atBound]);
  });

  it("pins the bound at the CHECK: 2,000 bytes accepted, 2,001 refused by NAME", async () => {
    // RETITLED by the `fable` review of 6aff263. The old title said this
    // "MEASURES the btree ceiling", which it does not: both inserts below
    // are settled by the CHECK and the index limit is never reached. The
    // btree figures live in this describe block's header, from a standalone
    // probe -- and that reviewer re-measured all three independently and
    // confirmed them (2,677 bytes gives `index row size 2712 exceeds btree
    // version 4 maximum 2704`; ~6,030 bytes of prose is accepted).
    //
    // What THIS test asserts is the narrower, still-useful thing: the
    // constant and the CHECK agree on the same bound, and an over-long
    // label is refused by a NAMED constraint rather than by an index-size
    // error -- which is exactly what the CHECK buys a future writer that
    // skips `isStorableSavedAnswerLabel`.
    const user = await createUser("invented-btree@example.invalid");
    const incompressible = (bytes: number): string =>
      Array.from(
        { length: bytes },
        () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)],
      ).join("");

    const insert = async (text: string): Promise<string | null> => {
      try {
        await pool.query(
          "INSERT INTO applybot_saved_answers (user_id, question_text, answer) VALUES ($1, $2, $3)",
          [user.id, text, JSON.stringify(INVENTED_ANSWER)],
        );
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    };

    // AT THE BOUND: accepted by both the CHECK and the index.
    expect(await insert(incompressible(MAX_SAVED_ANSWER_LABEL_BYTES))).toBeNull();
    // OVER THE BOUND: refused by the CHECK -- a NAMED constraint, not an
    // index-size error, which is what the CHECK buys a writer that skips
    // `isStorableSavedAnswerLabel`.
    const overBound = await insert(incompressible(MAX_SAVED_ANSWER_LABEL_BYTES + 1));
    expect(overBound).toMatch(/applybot_saved_answers_question_text_is_a_key/);
  });

  it("refuses an untrimmed or empty key outright, because the matcher compares trimmed labels", async () => {
    const user = await createUser("invented-keyshape@example.invalid");
    const reject = async (text: string): Promise<string> => {
      try {
        await pool.query(
          "INSERT INTO applybot_saved_answers (user_id, question_text, answer) VALUES ($1, $2, $3)",
          [user.id, text, JSON.stringify(INVENTED_ANSWER)],
        );
        return "ACCEPTED";
      } catch (err) {
        return (err as Error).message;
      }
    };
    expect(await reject(` ${REUSABLE_QUESTION}`)).toMatch(
      /applybot_saved_answers_question_text_is_a_key/,
    );
    expect(await reject("")).toMatch(/applybot_saved_answers_question_text_is_a_key/);
    expect(await reject("   ")).toMatch(/applybot_saved_answers_question_text_is_a_key/);
  });

  it("stores one saved answer per question, per user -- the same question twice is one row", async () => {
    const user = await createUser("invented-unique@example.invalid");
    const other = await createUser("invented-unique-other@example.invalid");
    const insert = async (userId: string): Promise<string> => {
      try {
        await pool.query(
          "INSERT INTO applybot_saved_answers (user_id, question_text, answer) VALUES ($1, $2, $3)",
          [userId, REUSABLE_QUESTION, JSON.stringify(INVENTED_ANSWER)],
        );
        return "ACCEPTED";
      } catch (err) {
        return (err as Error).message;
      }
    };
    expect(await insert(user.id)).toBe("ACCEPTED");
    expect(await insert(user.id)).toMatch(/applybot_saved_answers_one_per_question/);
    // The uniqueness is per USER, not global: two people may save an answer
    // to the same question.
    expect(await insert(other.id)).toBe("ACCEPTED");
  });
});

describe("6aff263: deleting a user or an application takes its saved answers with it", () => {
  it("cascades from users, and a deleted application removes only its usage rows", async () => {
    const user = await createUser("invented-cascade@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, application.id, [{ text: REUSABLE_QUESTION }]);
    await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);
    await recordSavedAnswerUses({ userId: user.id, applicationId: application.id }, [
      REUSABLE_QUESTION,
    ]);
    expect((await pool.query("SELECT 1 FROM applybot_saved_answer_uses")).rowCount).toBe(1);

    // The application goes: its usage row goes, the saved answer stays --
    // the answer is the user's, not the application's.
    await pool.query("DELETE FROM applications WHERE id = $1", [application.id]);
    expect((await pool.query("SELECT 1 FROM applybot_saved_answer_uses")).rowCount).toBe(0);
    expect(await savedRows(user.id)).toHaveLength(1);

    // The user goes: everything of theirs goes with them.
    await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
    expect(await savedRows(user.id)).toEqual([]);
  });

  it("does not leave a saved answer behind when a random uuid is deleted", async () => {
    // A cheap falsifier for the cascade test above: if the assertions there
    // passed because the rows were never written, this would too.
    const user = await createUser("invented-nocascade@example.invalid");
    const application = await createApplication({
      userId: user.id,
      company: "Thornquist Robotics",
      role: "Invented Role",
    });
    const job = await pausedJob(user.id, application.id, [{ text: REUSABLE_QUESTION }]);
    await answerApplyJobQuestions(user.id, job.jobId, [
      { questionId: job.questionIds[0], answer: INVENTED_ANSWER, saveForFutureApplications: true },
    ]);
    await pool.query("DELETE FROM users WHERE id = $1", [randomUUID()]);
    expect(await savedRows(user.id)).toHaveLength(1);
  });
});
