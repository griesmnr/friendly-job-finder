import type { ApplyBotPlanRecord, ApplyBotQuestion } from "@friendly-job-finder/shared";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  type ApplyJobQuestionDraft,
  RESUME_CHOICE_QUESTION_TEXT,
  STRUCTURAL_PAUSE_OPTIONS,
  abandonApplyJob,
  answerApplyJobQuestions,
  beginApplyJobSubmit,
  claimNextApplyJob,
  enqueueApplyJob,
  findApplyJob,
  isAttestationPauseQuestion,
  isStructuralPauseQuestion,
  listApplyJobQuestions,
  listApplyJobsNeedingInputForUser,
  markApplyJobFilling,
  markApplyJobSucceeded,
  pauseApplyJobForQuestions,
  recordApplyJobError,
  resumeApplyJob,
} from "../src/applybot/jobs.js";
import { pauseSummary } from "../src/applybot/submission/fill.js";
import { resumeChoiceFor } from "../src/applybot/submission/index.js";
import { recordApplyJobPlan } from "../src/applybot/submission/store.js";
import { questionDraftFor } from "../src/applybot/submission/types.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createSession, createUser } from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket b1f1a40 (ApplyBot epic 7dfa30b, child #6): surfacing a pause --
// its questions, its plan, answer collection, and resume.
//
// THE DURABLE CLAIM THIS FILE PINS: answers are stored as faithful tuples
// (question text, control shape, the user's answer), not normalised --
// design §4.3 -- and a structural pause is distinguishable from a field
// question. jobs.ts and submission/plan.ts already have the production
// code; this is its test coverage plus the HTTP surface in routes.ts.
//
// Needs a real, migrated Postgres (the per-run database the suite creates;
// see test/setup/per-run-database.ts), same as every other applybot test.
// --------------------------------------------------------------------------

const pool = getPool();

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "applybot_jobs"]);
});

afterAll(async () => {
  await closePool();
});

let counter = 0;

interface Fixture {
  userId: string;
  applicationId: string;
  jobId: string;
}

async function makeJob(): Promise<Fixture> {
  counter++;
  const user = await createUser(`questions-ui-${counter}@example.com`);
  const app = await createApplication({
    userId: user.id,
    company: `Co ${counter}`,
    role: "Engineer",
    jobUrl: `https://example.com/${counter}`,
  });
  const outcome = await enqueueApplyJob(user.id, app.id, "user");
  if (outcome.kind !== "enqueued") {
    throw new Error(`expected enqueued, got ${outcome.kind}`);
  }
  return { userId: user.id, applicationId: app.id, jobId: outcome.job.id };
}

/**
 * `makeJob`'s twin, for the `0974a0b` suite below: callers there need a
 * KNOWN, literal employer name to write a company-specific question
 * against (`makeJob`'s auto-incrementing `Co ${counter}` works fine as an
 * ordinary employer but is awkward to embed verbatim in a question's own
 * text from inside a test body).
 */
async function makeJobWithCompany(company: string): Promise<Fixture> {
  counter++;
  const user = await createUser(`questions-ui-company-${counter}@example.com`);
  const app = await createApplication({
    userId: user.id,
    company,
    role: "Engineer",
    jobUrl: `https://example.com/company-${counter}`,
  });
  const outcome = await enqueueApplyJob(user.id, app.id, "user");
  if (outcome.kind !== "enqueued") {
    throw new Error(`expected enqueued, got ${outcome.kind}`);
  }
  return { userId: user.id, applicationId: app.id, jobId: outcome.job.id };
}

/** Claims the fixture's own job (it is the only queued one). */
async function claimFixture(fixture: Fixture): Promise<{ leaseId: string }> {
  const claimed = await claimNextApplyJob();
  if (claimed === null || claimed.id !== fixture.jobId) {
    throw new Error(`expected to claim ${fixture.jobId}, got ${claimed?.id ?? "nothing"}`);
  }
  return { leaseId: claimed.leaseId };
}

/**
 * The exact, slightly-unusual text an employer's own form might carry --
 * mixed case, an ampersand, curly punctuation, trailing whitespace inside
 * the sentence. Chosen so a bug that trims, lowercases or otherwise
 * "cleans up" the text on the way in or out has something to catch it on.
 */
const EMPLOYER_QUESTION_TEXT =
  "How many years of  Kubernetes & Terraform experience do you have—total?";

function fieldQuestion(text = EMPLOYER_QUESTION_TEXT): readonly ApplyJobQuestionDraft[] {
  return [{ questionText: text, controlKind: "text", kind: "field" }];
}

function booleanFieldQuestion(text: string): readonly ApplyJobQuestionDraft[] {
  return [{ questionText: text, controlKind: "choice", kind: "field" }];
}

function structuralQuestion(text: string): readonly ApplyJobQuestionDraft[] {
  return [
    {
      questionText: text,
      controlKind: "choice",
      options: STRUCTURAL_PAUSE_OPTIONS,
      kind: "structural",
    },
  ];
}

async function pauseFixture(
  fixture: Fixture,
  leaseId: string,
  questions: readonly ApplyJobQuestionDraft[],
  summary = "needs an answer",
): Promise<void> {
  const outcome = await pauseApplyJobForQuestions(fixture.jobId, leaseId, summary, questions);
  if (outcome !== "paused") {
    throw new Error(`expected to pause, got ${outcome}`);
  }
}

describe("answerApplyJobQuestions -- the write side of §4.3's faithful tuple", () => {
  it("stores the question text, control shape and answer VERBATIM -- never normalised", async () => {
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());

    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    // The text as written, byte for byte, BEFORE any answer is recorded --
    // pauseApplyJobForQuestions' own contract, re-asserted here as the
    // baseline this ticket's write path must not disturb.
    expect(question.questionText).toBe(EMPLOYER_QUESTION_TEXT);
    expect(question.controlKind).toBe("text");
    expect(question.answer).toBeNull();
    expect(question.answeredAt).toBeNull();

    const answerText = "  Five years, give or take (mostly Terraform).  ";
    const updated = await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
      { questionId: question.id, answer: answerText, saveForFutureApplications: false },
    ]);
    expect(updated).toBe(1);

    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    // The QUESTION is still exactly what the employer's form asked --
    // answering never touches it.
    expect(after.questionText).toBe(EMPLOYER_QUESTION_TEXT);
    // The ANSWER is exactly what the user typed -- including the leading/
    // trailing whitespace a "helpful" trim would have eaten. §4.3 says
    // "as the user gave it", not "as this layer thinks it should look".
    expect(after.answer).toBe(answerText);
    expect(after.answeredAt).toBeInstanceOf(Date);
  });

  it("is scoped to the owning user -- another user's write touches nothing", async () => {
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    const intruder = await createUser(`intruder-${counter}@example.com`);
    const updated = await answerApplyJobQuestions(intruder.id, fixture.jobId, [
      { questionId: question.id, answer: "nope", saveForFutureApplications: false },
    ]);
    expect(updated).toBe(0);

    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
    expect(after.answeredAt).toBeNull();
  });

  it("is scoped to the job -- a questionId from a DIFFERENT job of the same user writes nothing", async () => {
    const fixtureA = await makeJob();
    const { leaseId: leaseA } = await claimFixture(fixtureA);
    await pauseFixture(fixtureA, leaseA, fieldQuestion("Question on job A"));
    const [questionA] = await listApplyJobQuestions(fixtureA.userId, fixtureA.jobId);

    // A second application for the SAME user, so userId matches but jobId
    // does not -- the case a user_id-only scope would miss.
    counter++;
    const appB = await createApplication({
      userId: fixtureA.userId,
      company: `Co ${counter}`,
      role: "Engineer",
      jobUrl: `https://example.com/${counter}`,
    });
    const enqueuedB = await enqueueApplyJob(fixtureA.userId, appB.id, "user");
    if (enqueuedB.kind !== "enqueued") throw new Error("expected enqueued");
    const claimedB = await claimNextApplyJob();
    if (claimedB === null) throw new Error("expected a second claimable job");

    const updated = await answerApplyJobQuestions(fixtureA.userId, claimedB.id, [
      { questionId: questionA.id, answer: "wrong job", saveForFutureApplications: false },
    ]);
    expect(updated).toBe(0);

    const [after] = await listApplyJobQuestions(fixtureA.userId, fixtureA.jobId);
    expect(after.answer).toBeNull();
  });

  it("is a no-op once the job has moved on from needs_human (e.g. after resume)", async () => {
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    const resumed = await resumeApplyJob(fixture.userId, fixture.jobId);
    expect(resumed.kind).toBe("resumed");

    const updated = await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
      { questionId: question.id, answer: "too late", saveForFutureApplications: false },
    ]);
    expect(updated).toBe(0);
  });

  it("lets the user OVERWRITE an earlier answer before resuming", async () => {
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
      { questionId: question.id, answer: "first try", saveForFutureApplications: false },
    ]);
    await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
      { questionId: question.id, answer: "corrected", saveForFutureApplications: false },
    ]);

    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBe("corrected");
  });

  it("returns 0 for an empty answers list without querying anything malformed", async () => {
    const fixture = await makeJob();
    await expect(answerApplyJobQuestions(fixture.userId, fixture.jobId, [])).resolves.toBe(0);
  });
});

describe("isStructuralPauseQuestion -- telling a form's SHAPE apart from one of its FIELDS", () => {
  // Ticket fa0a422: reads `kind` ONLY. `controlKind`/`options` are no
  // longer inspected at all -- see jobs.ts's own comment on why.
  it("is true for kind: 'structural'", () => {
    expect(isStructuralPauseQuestion({ kind: "structural" })).toBe(true);
  });

  it("is false for kind: 'field'", () => {
    expect(isStructuralPauseQuestion({ kind: "field" })).toBe(false);
  });

  /**
   * THE WHOLE POINT OF THE COLUMN (ticket fa0a422's acceptance criteria):
   * the two signals can now DISAGREE, and `kind` wins either way. Before
   * this ticket, a structural row's options were conventionally `[]` and
   * a field row's were conventionally absent/null/non-empty -- but that
   * was never enforced, and these two tests are exactly the cases the old
   * convention could not have survived: a structural row that happens to
   * carry real options, and a field row that happens to carry an empty
   * array.
   */
  it("reads structural even when `options` is a non-empty array -- `kind` wins over the old signal", () => {
    const disagreeing: ApplyJobQuestionDraft = {
      questionText: "would be read as a real choice question under the old convention",
      kind: "structural",
      controlKind: "choice",
      options: [{ value: "a", label: "A" }],
    };
    expect(isStructuralPauseQuestion(disagreeing)).toBe(true);
  });

  it("reads field even when `options` is a present, empty array -- `kind` wins over the old signal", () => {
    const disagreeing: ApplyJobQuestionDraft = {
      questionText: "would be read as structural under the old convention",
      kind: "field",
      controlKind: "choice",
      options: [],
    };
    expect(isStructuralPauseQuestion(disagreeing)).toBe(false);
  });

  /** TICKET 439cdbb: the third kind is NOT structural, deliberately. */
  it("is false for kind: 'attestation' -- that pause keeps its own rendering and its own Resume behaviour", () => {
    expect(isStructuralPauseQuestion({ kind: "attestation" })).toBe(false);
  });
});

/**
 * TICKET 439cdbb -- `isAttestationPauseQuestion`, the one place the
 * "nothing to answer HERE" rule lives for an attestation.
 *
 * Same posture as `isStructuralPauseQuestion`: `kind` only. The label is
 * matched ONCE, by `fields/plan.ts`, and nothing downstream re-decides it
 * from the question text -- a second reading of `ATTESTATION_PHRASES` in
 * the route or the dashboard is the convention fa0a422 removed, rebuilt
 * one layer up.
 */
/**
 * TICKET 439cdbb (review fix) -- the sentence ABOVE the notice.
 *
 * `job.summary` is `applybot_jobs.error`, written by `fill`'s pause and
 * rendered under the company and role before anything is expanded. It used
 * to count the plan's questions, attestations included, so an
 * attestation-only pause said "ApplyBot needs one answer before it can fill
 * this application in." directly above a notice saying there is nothing to
 * answer here -- the card contradicting itself on exactly the pause this
 * ticket exists for, and the first thing a user would have read.
 *
 * Fixed at the SOURCE and tested here rather than in the dashboard: the
 * same string reaches DashboardPage and the applications row surface, and
 * a per-surface patch would leave each of them to contradict the card
 * independently.
 */
describe("pauseSummary (submission/fill.ts) -- the line a scanning user reads", () => {
  const field = (text: string): ApplyJobQuestionDraft => ({
    questionText: text,
    controlKind: "text",
    kind: "field",
  });
  const attestation = (text: string): ApplyJobQuestionDraft => ({
    questionText: text,
    controlKind: "choice",
    kind: "attestation",
  });

  it("is unchanged for a pause with no attestation at all -- one answer, and several", () => {
    expect(pauseSummary([field("How did you hear about us?")])).toBe(
      "ApplyBot needs one answer before it can fill this application in.",
    );
    expect(pauseSummary([field("a"), field("b"), field("c")])).toBe(
      "ApplyBot needs 3 answers before it can fill this application in.",
    );
  });

  it("does not ask for an answer when the only thing outstanding is an attestation", () => {
    const summary = pauseSummary([attestation("I certify that this is accurate.")]);
    expect(summary).toBe(
      "ApplyBot stopped on a box it will never tick for you, so this application is yours to finish.",
    );
    // THE CONTRADICTION, pinned as an absence: the notice beneath this line
    // says there is nothing to answer here.
    expect(summary).not.toContain("needs one answer");
    expect(summary).not.toContain("answers before it can fill");
  });

  it("pluralises the boxes rather than claiming one", () => {
    expect(pauseSummary([attestation("I certify."), attestation("I agree to the terms.")])).toBe(
      "ApplyBot stopped on 2 boxes it will never tick for you, so this application is yours to finish.",
    );
  });

  it("counts only the answerable questions on a MIXED pause -- the likely real case", () => {
    // Two attestation boxes alongside one ordinary field is the Greenhouse
    // form docs/applybot-form-filling.md §7.4 cites. This used to read
    // "ApplyBot needs 3 answers".
    const summary = pauseSummary([
      attestation("I certify."),
      field("How many years of Postgres experience do you have?"),
      attestation("I agree to the terms."),
    ]);
    expect(summary).toBe(
      "ApplyBot stopped on 2 boxes it will never tick for you, so this application is yours to finish." +
        " It couldn't answer one other question either.",
    );
    expect(summary).not.toContain("3 answers");
  });

  it("pluralises the other questions too", () => {
    expect(pauseSummary([attestation("I certify."), field("a"), field("b")])).toBe(
      "ApplyBot stopped on a box it will never tick for you, so this application is yours to finish." +
        " It couldn't answer 2 other questions either.",
    );
  });
});

describe("isAttestationPauseQuestion -- a real control the product refuses on every plan", () => {
  it("is true for kind: 'attestation'", () => {
    expect(isAttestationPauseQuestion({ kind: "attestation" })).toBe(true);
  });

  it("is false for 'field' and for 'structural'", () => {
    expect(isAttestationPauseQuestion({ kind: "field" })).toBe(false);
    expect(isAttestationPauseQuestion({ kind: "structural" })).toBe(false);
  });

  it("reads `kind` alone -- a question whose TEXT reads like an attestation but whose kind is 'field' is not one", () => {
    // This is the case that would be wrong if any layer below the planner
    // re-matched the phrase list for itself.
    const looksLikeOne: ApplyJobQuestionDraft = {
      questionText: "I certify that the information provided is accurate and complete.",
      kind: "field",
      controlKind: "choice",
    };
    expect(isAttestationPauseQuestion(looksLikeOne)).toBe(false);
  });
});

/**
 * SUPERSEDED BY TICKET 988c9c9, not deleted silently.
 *
 * This block used to pin `isNotYetActionableQuestion` -- 6dbe783's THIRD
 * pause category, *answerable but not yet actionable* -- true on the
 * resume-choice question and false on everything else. Five tests asserted
 * it: true for the real producer's question, false for an employer's field
 * question, false for a structural notice, false for a structural row
 * carrying the same sentence, false for a near-miss sentence.
 *
 * The predicate is GONE, and so is the `notYetActionable` wire field it fed.
 * Its own type comment said it would be ("EXPECTED TO BECOME ALWAYS-FALSE AND
 * THEN TO BE DELETED ... when `988c9c9` lands an answer consumer"), and the
 * alternative -- a predicate named `isNotYetActionableQuestion` that returns
 * `false` for everything -- is exactly the label-vs-behaviour trap this
 * project's rule 1 names. The answer IS consumed now (`chooseResume` reads
 * it; test/applybot-answered-resume.test.ts proves it end to end), so Resume
 * resolves this pause and there is nothing left for the category to be true
 * of.
 *
 * WHAT SURVIVES IS THE PIN WORTH KEEPING. 6dbe783 moved
 * RESUME_CHOICE_QUESTION_TEXT into jobs.ts so two layers could agree on one
 * constant, and that is MORE load-bearing now, not less: it is the join key
 * `findAnsweredResumeChoice` matches a stored answer's row on. A re-wording
 * that drifted the producer from the constant would silently stop a resumed
 * job from finding its own answer -- so the producer is still run, not
 * re-typed.
 */
describe("the resume-choice question's text IS the exported join key (6dbe783's constant, 988c9c9's reader)", () => {
  const base = (id: string, name: string) => ({
    id,
    name,
    fileName: `${name}.pdf`,
    contentType: "application/pdf",
  });

  it("the real producer writes RESUME_CHOICE_QUESTION_TEXT verbatim, as a field question with its options intact", () => {
    const choice = resumeChoiceFor({
      resumes: [base("r1", "First"), base("r2", "Second")],
      scores: undefined,
      tailored: null,
    });
    expect(choice.kind).toBe("ask");
    if (choice.kind !== "ask") throw new Error("unreachable");
    // The constant, not a copy of the sentence: this is what
    // submission/index.ts's `findAnsweredResumeChoice` compares against when
    // a resumed job looks for which row held the answer.
    expect(choice.question.questionText).toBe(RESUME_CHOICE_QUESTION_TEXT);
    expect(choice.question.kind).toBe("field");
    expect(isStructuralPauseQuestion(choice.question)).toBe(false);
    expect(choice.question.options?.length).toBe(2);
  });
});

/**
 * Review fix (b1f1a40), UPDATED (not deleted) for ticket fa0a422: mutation
 * M4 (deleting `&& question.options.length > 0` from questionDraftFor's
 * `if`) survived every apps/api test before b1f1a40's own review added the
 * first assertion below, because nothing pinned the one invariant a plain
 * BOOLEAN question depends on -- that it leaves `options` absent/null
 * rather than a present empty array. With that guard gone, every ordinary
 * yes/no question would be written with `options: []` (an empty array IS
 * still truthy/mappable even though its length is 0 -- the bug is the
 * clause disappearing, not the array becoming non-empty).
 *
 * Under the OLD convention that made a boolean question misread as
 * STRUCTURAL_PAUSE_OPTIONS' sentinel and therefore unanswerable. Under the
 * NEW `kind` column (fa0a422) `questionDraftFor` always sets `kind:
 * "field"`, so the mutation can no longer flip `isStructuralPauseQuestion`
 * -- but it is still a real bug: a boolean question would reach the wire
 * with `options: []` instead of `options: null`, which is not what a
 * plain yes/no is supposed to carry. `expect(draft.options).toBeUndefined()`
 * below is what keeps the mutation DEAD: it fails on `[]` regardless of
 * `kind`, which is why this is the assertion to keep, not the
 * isStructuralPauseQuestion call that used to sit next to it.
 */
describe("questionDraftFor (submission/types.ts) -- the boundary a boolean question must not drift across", () => {
  function booleanPlanQuestion(overrides: Partial<ApplyBotQuestion> = {}): ApplyBotQuestion {
    return {
      controlId: "c-relocate",
      text: "Are you willing to relocate?",
      shape: "boolean",
      options: [],
      required: false,
      reason: "no_stored_answer",
      preferenceKey: "willingToRelocate",
      maxLength: null,
      multiline: false,
      ...overrides,
    };
  }

  it("leaves `options` absent for a boolean question (mutation M4's guard), and marks it `field`", () => {
    const draft = questionDraftFor(booleanPlanQuestion());
    expect(draft.controlKind).toBe("choice");
    expect(draft.options).toBeUndefined();
    expect(draft.kind).toBe("field");
    expect(isStructuralPauseQuestion({ kind: draft.kind })).toBe(false);
  });

  it("DOES carry options for a real choice question with real options -- the guard's other half", () => {
    const draft = questionDraftFor(
      booleanPlanQuestion({
        shape: "choice",
        options: [{ value: "yes", label: "Yes" }],
      }),
    );
    expect(draft.options).toEqual([{ value: "yes", label: "Yes" }]);
    expect(draft.kind).toBe("field");
  });

  /**
   * TICKET 439cdbb -- the line above USED to read `kind: "field"`
   * unconditionally, and these two tests are what make the revert visible.
   *
   * The defect was not in the never-attest rule (`fields/plan.ts` refuses
   * an attestation on every plan, which two reviewers verified) -- it was
   * that the refusal reached the dashboard wearing a FIELD question's
   * clothes, so the dashboard offered a Yes/No and Resume for an answer no
   * part of the server ever reads. Each press re-planned, re-refused,
   * appended a duplicate question and spent another $0.22-$0.24.
   */
  it("marks a `never_attestation` question `attestation`, not `field`", () => {
    const draft = questionDraftFor(
      booleanPlanQuestion({
        controlId: "c-certify",
        text: "I certify that the information provided is accurate and complete.",
        reason: "never_attestation",
        preferenceKey: null,
      }),
    );
    expect(draft.kind).toBe("attestation");
    expect(isAttestationPauseQuestion({ kind: draft.kind })).toBe(true);
    // Still NOT structural: it came off one of the form's own controls and
    // carries that control's verbatim label, which is the one thing
    // `structural` promises is not the case.
    expect(isStructuralPauseQuestion({ kind: draft.kind })).toBe(false);
    // And the label is still verbatim (§6.8) -- a notice is not a paraphrase.
    expect(draft.questionText).toBe(
      "I certify that the information provided is accurate and complete.",
    );
  });

  it("leaves every OTHER ask reason a `field` question -- including the other never-answer ones", () => {
    // 439cdbb's scope line, pinned: the whole NEVER_ANSWER_REASONS family
    // re-fires on a re-plan the same way an attestation does, but widening
    // this mapping is a product call nobody has made. If a later ticket
    // widens it, this test is the one that says so out loud.
    for (const reason of ["never_own_words", "bundled_consent", "no_stored_answer"] as const) {
      const draft = questionDraftFor(booleanPlanQuestion({ reason }));
      expect(draft.kind).toBe("field");
      expect(isAttestationPauseQuestion({ kind: draft.kind })).toBe(false);
    }
  });

  /**
   * TICKET 5911aec -- `maxLength`/`multiline` only ever reach the wire for
   * a `text` question. `booleanPlanQuestion`'s `shape: "boolean"` maps to
   * `controlKind: "choice"` (QUESTION_CONTROL_KIND), so overriding the
   * plan question's `maxLength`/`multiline` here is a control case: if the
   * `controlKind === "text"` guard ever came out, this is the test that
   * would start failing on a CHOICE question carrying a limit that makes
   * no sense for it.
   */
  it("never carries maxLength/multiline onto a non-text draft, even if the plan question has them", () => {
    const draft = questionDraftFor(booleanPlanQuestion({ maxLength: 500, multiline: true }));
    expect(draft.controlKind).toBe("choice");
    expect(draft.maxLength).toBeUndefined();
    expect(draft.multiline).toBeUndefined();
  });

  it("carries maxLength/multiline onto a text draft when the plan question has them", () => {
    const draft = questionDraftFor(
      booleanPlanQuestion({
        shape: "text",
        reason: "never_own_words",
        maxLength: 1000,
        multiline: true,
      }),
    );
    expect(draft.controlKind).toBe("text");
    expect(draft.maxLength).toBe(1000);
    expect(draft.multiline).toBe(true);
  });

  it("leaves maxLength/multiline ABSENT on a text draft with neither (the common, short-field case)", () => {
    const draft = questionDraftFor(booleanPlanQuestion({ shape: "text" }));
    expect(draft.controlKind).toBe("text");
    expect(draft.maxLength).toBeUndefined();
    expect(draft.multiline).toBeUndefined();
  });
});

/**
 * Ticket fa0a422's schema-level acceptance criterion: `kind` is NOT NULL
 * with a CHECK allowing exactly `'field' | 'structural'`. Asserted against
 * Postgres directly rather than through `pauseApplyJobForQuestions` --
 * that function's own `ApplyJobQuestionDraft["kind"]` type already refuses
 * a third value at compile time, which proves nothing about the DATABASE
 * refusing it for a write that bypasses TypeScript (a different worker
 * version, a hand-written migration, a future caller). "Assert the
 * rejection, don't assume it" means hitting Postgres with the bad value,
 * not trusting the type checker.
 */
describe("applybot_job_questions.kind -- NOT NULL with a three-value CHECK", () => {
  async function insertRawQuestion(
    fixture: Fixture,
    kind: string | null,
    ordinal = 1,
  ): Promise<{ code?: string }> {
    try {
      await pool.query(
        `INSERT INTO applybot_job_questions
           (job_id, user_id, ordinal, question_text, control_kind, kind)
         VALUES ($1, $2, $3, 'raw insert', 'text', $4)`,
        [fixture.jobId, fixture.userId, ordinal, kind],
      );
      return {};
    } catch (err) {
      return { code: (err as { code?: string }).code };
    }
  }

  it("rejects a kind outside 'field' | 'structural' | 'attestation' with a CHECK violation (23514)", async () => {
    const fixture = await makeJob();
    const result = await insertRawQuestion(fixture, "bogus");
    expect(result.code).toBe("23514");
    expect(await listApplyJobQuestions(fixture.userId, fixture.jobId)).toEqual([]);
  });

  it("rejects a NULL kind with a not-null violation (23502)", async () => {
    const fixture = await makeJob();
    const result = await insertRawQuestion(fixture, null);
    expect(result.code).toBe("23502");
  });

  /**
   * WIDENED BY TICKET 439cdbb, not rewritten: this test used to read
   * "accepts both legal values, 'field' and 'structural'" and asserted
   * exactly those two. `'attestation'` is the third
   * (1799500000000_applybot-question-kind-attestation.ts), and it is
   * asserted HERE, against Postgres, for the reason this whole describe
   * exists -- `ApplyJobQuestionDraft["kind"]` refusing a bad value at
   * compile time proves nothing about a write that bypasses TypeScript.
   */
  it("accepts all three legal values, 'field', 'structural' and 'attestation'", async () => {
    const fixture = await makeJob();
    expect(await insertRawQuestion(fixture, "field", 1)).toEqual({});
    expect(await insertRawQuestion(fixture, "structural", 2)).toEqual({});
    expect(await insertRawQuestion(fixture, "attestation", 3)).toEqual({});
    const questions = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(questions.map((q) => q.kind)).toEqual(["field", "structural", "attestation"]);
  });
});

describe("listApplyJobsNeedingInputForUser", () => {
  it("lists a user's PRE-SUBMIT needs_human jobs and nobody else's", async () => {
    const mine = await makeJob();
    const { leaseId } = await claimFixture(mine);
    await pauseFixture(mine, leaseId, fieldQuestion());

    const someoneElse = await makeJob();
    const theirs = await claimFixture(someoneElse);
    await pauseFixture(someoneElse, theirs.leaseId, fieldQuestion());

    const mineList = await listApplyJobsNeedingInputForUser(mine.userId);
    expect(mineList).toHaveLength(1);
    expect(mineList[0].id).toBe(mine.jobId);
  });

  it("excludes a job that is just queued, running, succeeded or failed", async () => {
    // claimNextApplyJob() claims the globally oldest QUEUED job, not one
    // scoped to a fixture -- so every `claimFixture` below has to happen
    // before the next fixture's row is created, and the one case that
    // stays queued (never claimed) has to go LAST, or it would be the
    // "oldest queued job" every subsequent claim picks up by mistake.
    const running = await makeJob();
    await claimFixture(running);
    expect(await listApplyJobsNeedingInputForUser(running.userId)).toEqual([]);

    const succeeded = await makeJob();
    const succeededLease = await claimFixture(succeeded);
    expect(
      await markApplyJobSucceeded(succeeded.jobId, succeededLease.leaseId, {
        finalUrl: "https://example.com/done",
        pageTitle: "Thanks",
        httpStatus: 200,
      }),
    ).toBe(true);
    expect(await listApplyJobsNeedingInputForUser(succeeded.userId)).toEqual([]);

    const queued = await makeJob();
    expect(await listApplyJobsNeedingInputForUser(queued.userId)).toEqual([]);
  });

  it("excludes a POST-BOUNDARY needs_human job (an unknown/unrecorded submit, §5.4) -- that is not a pause", async () => {
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    // Drive it to needs_human with phase 'submitting' via the real crash
    // path, the same way applybot-pause-resume.test.ts does, rather than
    // writing the row by hand.
    expect(await markApplyJobFilling(fixture.jobId, leaseId)).toBe(true);
    expect(await beginApplyJobSubmit(fixture.jobId, leaseId)).toBe(true);
    const outcome = await recordApplyJobError(fixture.jobId, leaseId, "the click timed out");
    expect(outcome).toBe("needs_human");

    expect(await listApplyJobsNeedingInputForUser(fixture.userId)).toEqual([]);
  });
});

// --------------------------------------------------------------------------
// HTTP surface: GET /applybot/jobs/needs-input, POST .../answers, POST
// .../resume.
// --------------------------------------------------------------------------

type App = ReturnType<typeof buildApp>;

function request(app: App, method: "GET" | "POST", url: string, token?: string, payload?: unknown) {
  return app.inject({
    method,
    url,
    ...(token === undefined ? {} : { cookies: { [SESSION_COOKIE_NAME]: token } }),
    ...(payload === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, payload: payload as object }),
  });
}

async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

function fakePlan(applyFormUrl: string, label: string | null = null): ApplyBotPlanRecord {
  return {
    version: 1,
    applyFormUrl,
    vendor: null,
    destination: { policy: "prepare_only", reason: "no destination policy decided yet" },
    fillPermission: {
      permitted: false,
      source: "submission_mode",
      reason: "prepared only, not filled",
    },
    resume: null,
    submitControlLabel: label,
    plan: { entries: [], questions: [], rejectedMappings: [] },
  };
}

describe("authentication", () => {
  it.each([
    ["GET", "/applybot/jobs/needs-input"],
    ["POST", "/applybot/jobs/00000000-0000-4000-8000-000000000000/answers"],
    ["POST", "/applybot/jobs/00000000-0000-4000-8000-000000000000/resume"],
    ["POST", "/applybot/jobs/00000000-0000-4000-8000-000000000000/abandon"],
  ] as const)("%s %s without a session is 401", async (method, url) => {
    const app = buildApp({ logger: false });
    const response = await request(app, method, url);
    expect(response.statusCode).toBe(401);
  });
});

describe("GET /applybot/jobs/needs-input", () => {
  it("returns the caller's paused jobs with their questions and plan, and nobody else's", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await recordApplyJobPlan(
      {
        id: fixture.jobId,
        userId: fixture.userId,
        applicationId: fixture.applicationId,
        leaseId,
        attempt: 1,
        jobUrl: "https://example.com/1",
        origin: "user",
      },
      fakePlan("https://example.com/1/apply"),
    );
    await pauseFixture(
      fixture,
      leaseId,
      fieldQuestion(),
      "ApplyBot needs one answer before it can fill this application in.",
    );

    const other = await makeJob();
    const otherLease = await claimFixture(other);
    await pauseFixture(other, otherLease.leaseId, fieldQuestion("not mine"));

    const token = await signInAs(fixture.userId);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);

    expect(response.statusCode).toBe(200);
    const body = response.json() as { jobs: Array<Record<string, unknown>> };
    expect(body.jobs).toHaveLength(1);
    const job = body.jobs[0];
    expect(job.jobId).toBe(fixture.jobId);
    expect(job.applicationId).toBe(fixture.applicationId);
    expect(job.summary).toBe("ApplyBot needs one answer before it can fill this application in.");
    expect(job.plan).toMatchObject({ applyFormUrl: "https://example.com/1/apply" });
    const questions = job.questions as Array<Record<string, unknown>>;
    expect(questions).toHaveLength(1);
    expect(questions[0].questionText).toBe(EMPLOYER_QUESTION_TEXT);
    expect(questions[0].structural).toBe(false);
    expect(questions[0].answer).toBeNull();
  });

  it("carries maxLength/multiline through the DB round trip (ticket 5911aec), and omits them where they were never set", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, [
      {
        questionText: "Why are you interested in this role?",
        controlKind: "text",
        kind: "field",
        maxLength: 1000,
        multiline: true,
      },
      {
        questionText: "Phone number",
        controlKind: "text",
        kind: "field",
        maxLength: 20,
      },
      // The common case: a plain text question with neither. Must not
      // come back as 0/false by accident -- NULL/false are the real
      // defaults this asserts.
      ...fieldQuestion("Referred by"),
    ]);

    const token = await signInAs(fixture.userId);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
    expect(response.statusCode).toBe(200);
    const body = response.json() as { jobs: Array<{ questions: Array<Record<string, unknown>> }> };
    const questions = body.jobs[0].questions;

    const essay = questions.find((q) => q.questionText === "Why are you interested in this role?");
    expect(essay).toMatchObject({ maxLength: 1000, multiline: true });

    const phone = questions.find((q) => q.questionText === "Phone number");
    expect(phone).toMatchObject({ maxLength: 20, multiline: false });

    const referred = questions.find((q) => q.questionText === "Referred by");
    expect(referred).toMatchObject({ maxLength: null, multiline: false });
  });

  it("marks a structural pause as structural, and a plain yes/no field question as not", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, [
      ...booleanFieldQuestion("Are you willing to relocate?"),
      ...structuralQuestion(
        "This application has more than one page, so ApplyBot did not fill it in. Open the application and finish it yourself.",
      ),
    ]);

    const token = await signInAs(fixture.userId);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
    expect(response.statusCode).toBe(200);
    const body = response.json() as { jobs: Array<{ questions: Array<Record<string, unknown>> }> };
    const questions = body.jobs[0].questions;
    expect(questions).toHaveLength(2);
    const booleanQ = questions.find((q) => q.questionText === "Are you willing to relocate?");
    const structuralQ = questions.find((q) =>
      (q.questionText as string).includes("more than one page"),
    );
    expect(booleanQ?.structural).toBe(false);
    expect(booleanQ?.options).toBeNull();
    expect(structuralQ?.structural).toBe(true);
    expect(structuralQ?.options).toEqual([]);
  });

  /**
   * SUPERSEDED BY TICKET 988c9c9. This used to assert `notYetActionable:
   * true` on the resume-choice row over HTTP -- 6dbe783's third pause
   * category, read off the wire by the dashboard. The category is deleted
   * (the answer is consumed now), so the INVERSE is what has to be pinned:
   * the field is not on the wire at all, and the resume-choice row is an
   * ordinary answerable `field` question with its options intact. A reader
   * that still expected `notYetActionable` would get `undefined`, which is
   * falsy and would quietly re-enable Resume by accident; asserting its
   * absence explicitly is what makes the removal deliberate.
   */
  it("no longer reports notYetActionable on a resume-choice row -- the field is off the wire entirely", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    const produced = resumeChoiceFor({
      resumes: [
        { id: "r1", name: "First", fileName: "first.pdf", contentType: "application/pdf" },
        { id: "r2", name: "Second", fileName: "second.pdf", contentType: "application/pdf" },
      ],
      scores: undefined,
      tailored: null,
    });
    if (produced.kind !== "ask") throw new Error("expected an ask");
    await pauseFixture(fixture, leaseId, [produced.question, ...fieldQuestion()]);

    const token = await signInAs(fixture.userId);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
    expect(response.statusCode).toBe(200);
    const body = response.json() as { jobs: Array<{ questions: Array<Record<string, unknown>> }> };
    const questions = body.jobs[0].questions;
    expect(questions).toHaveLength(2);
    const resumeQ = questions.find((q) => q.questionText === RESUME_CHOICE_QUESTION_TEXT);
    const employerQ = questions.find((q) => q.questionText === EMPLOYER_QUESTION_TEXT);
    // The key is ABSENT, not false -- `in` rather than a value comparison,
    // since `undefined` and `false` are indistinguishable to `toBe(false)`.
    expect(resumeQ).toBeDefined();
    expect("notYetActionable" in (resumeQ as Record<string, unknown>)).toBe(false);
    expect("notYetActionable" in (employerQ as Record<string, unknown>)).toBe(false);
    // An ordinary answerable field question, options intact: picking one is
    // what the user does here, and now it is also what the next run reads.
    expect(resumeQ?.structural).toBe(false);
    expect(resumeQ?.options).toHaveLength(2);
    expect(employerQ?.structural).toBe(false);
  });

  /**
   * Ticket fa0a422's acceptance criterion, proved end to end through the
   * database and the HTTP route rather than just against
   * isStructuralPauseQuestion directly: a `structural` row WITH a
   * non-empty `options` array still reads structural, and a `field` row
   * with an EMPTY `options` array still reads field. Both are rows the
   * old `options.length === 0` convention would have classified the wrong
   * way around.
   */
  it("kind wins over options even when the two disagree, through the full read path", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, [
      {
        questionText: "A structural notice with a (meaningless) non-empty option list",
        controlKind: "choice",
        options: [{ value: "a", label: "A" }],
        kind: "structural",
      },
      {
        questionText: "A field question with a present, empty option list",
        controlKind: "choice",
        options: [],
        kind: "field",
      },
    ]);

    const token = await signInAs(fixture.userId);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
    expect(response.statusCode).toBe(200);
    const body = response.json() as { jobs: Array<{ questions: Array<Record<string, unknown>> }> };
    const questions = body.jobs[0].questions;
    const structuralWithOptions = questions.find((q) =>
      (q.questionText as string).startsWith("A structural notice"),
    );
    const fieldWithEmptyOptions = questions.find((q) =>
      (q.questionText as string).startsWith("A field question"),
    );
    expect(structuralWithOptions?.options).toEqual([{ value: "a", label: "A" }]);
    expect(structuralWithOptions?.structural).toBe(true);
    expect(fieldWithEmptyOptions?.options).toEqual([]);
    expect(fieldWithEmptyOptions?.structural).toBe(false);
  });

  /**
   * TICKET 439cdbb -- `attestation` on the wire, from the row's own `kind`.
   *
   * Asserted over HTTP rather than on `toQuestionResponse` directly because
   * the dashboard reads the FIELD, not the predicate, and because both read
   * paths funnel through that one mapper (this list route and the answers
   * route's echo) -- a plan-join alternative would have got the second one
   * wrong, since that route never loads the plan.
   */
  it("marks an attestation row `attestation` and not `structural`, with an ordinary field question as the control", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, [
      ...booleanFieldQuestion("Are you willing to relocate?"),
      {
        questionText: "I certify that the information provided is accurate and complete.",
        controlKind: "choice",
        kind: "attestation",
      },
    ]);

    const token = await signInAs(fixture.userId);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
    expect(response.statusCode).toBe(200);
    const body = response.json() as { jobs: Array<{ questions: Array<Record<string, unknown>> }> };
    const questions = body.jobs[0].questions;
    expect(questions).toHaveLength(2);
    const relocate = questions.find((q) => q.questionText === "Are you willing to relocate?");
    const certify = questions.find((q) => (q.questionText as string).startsWith("I certify"));

    expect(certify?.attestation).toBe(true);
    expect(certify?.structural).toBe(false);
    // The employer's wording survives the trip verbatim -- the notice shows
    // it, so the user can recognise which box is theirs to tick.
    expect(certify?.questionText).toBe(
      "I certify that the information provided is accurate and complete.",
    );

    // THE CONTROL, in the same response: an ordinary question is untouched.
    expect(relocate?.attestation).toBe(false);
    expect(relocate?.structural).toBe(false);
  });

  it("returns an empty list for a user with nothing paused", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser(`no-pauses-${counter}@example.com`);
    const token = await signInAs(user.id);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ jobs: [] });
  });

  /**
   * `offerSaveForFutureApplications` (ticket `0974a0b`, child of Nicole's
   * saved-answers decision `d27018f`) -- whether the "save this answer for
   * future applications" checkbox is offered at all. This is THE PLUMBING
   * that ticket's own note says was missing: `f4caf89`'s
   * `classifyQuestionReuse` takes an employer name as a parameter
   * precisely because it does not already have one, and this suite proves
   * the employer name this route passes it is the REAL company on the
   * application the question came from, read back through
   * `findCompanyNameForApplication` -- not a guess, not a constant.
   */
  describe('"save this answer for future applications" (ticket 0974a0b)', () => {
    it("offers the checkbox on an ordinary reusable question, with a real employer known", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJob(); // company: `Co ${counter}` -- unrelated to the question text below.
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(fixture, leaseId, fieldQuestion()); // EMPLOYER_QUESTION_TEXT names no employer.

      const token = await signInAs(fixture.userId);
      const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        jobs: Array<{ questions: Array<Record<string, unknown>> }>;
      };
      expect(body.jobs[0].questions[0].offerSaveForFutureApplications).toBe(true);
    });

    /**
     * HER OWN REAL CASE, reproduced: "Why are you interested in
     * Wealthfront?" against an employer actually named Wealthfront. An
     * invented employer name stands in for it, per `f4caf89`'s own
     * instruction not to put her real employer in a test file.
     */
    it("withholds the checkbox on a question naming the employer -- company-specific, layer 1", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJobWithCompany("Acme Robotics");
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(
        fixture,
        leaseId,
        fieldQuestion("Why are you interested in Acme Robotics?"),
      );

      const token = await signInAs(fixture.userId);
      const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
      const body = response.json() as {
        jobs: Array<{ questions: Array<Record<string, unknown>> }>;
      };
      expect(body.jobs[0].questions[0].offerSaveForFutureApplications).toBe(false);
    });

    /** The generically-phrased company question layer 1 cannot see -- layer 2's curated phrase list. */
    it("withholds the checkbox on a generically-phrased company question -- layer 2", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJobWithCompany("Acme Robotics");
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(fixture, leaseId, fieldQuestion("Why do you want to work here?"));

      const token = await signInAs(fixture.userId);
      const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
      const body = response.json() as {
        jobs: Array<{ questions: Array<Record<string, unknown>> }>;
      };
      expect(body.jobs[0].questions[0].offerSaveForFutureApplications).toBe(false);
    });

    /**
     * `undecided` -- f4caf89's real third verdict. Free prose with no
     * company signal: neither layer fires, and a textarea is exactly what
     * layer 3 (not yet built) would be needed to read. Must NOT be folded
     * into `reusable` -- the asymmetry Nicole's decision turns on.
     */
    it("withholds the checkbox on free prose with no company signal -- undecided, not reusable", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJobWithCompany("Acme Robotics");
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(fixture, leaseId, [
        {
          questionText: "What would your first ninety days look like?",
          controlKind: "text",
          kind: "field",
          multiline: true,
        },
      ]);

      const token = await signInAs(fixture.userId);
      const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
      const body = response.json() as {
        jobs: Array<{ questions: Array<Record<string, unknown>> }>;
      };
      expect(body.jobs[0].questions[0].offerSaveForFutureApplications).toBe(false);
    });

    /** Attestations are excluded entirely, on the row's own `kind` -- before the classifier ever runs. */
    it("withholds the checkbox on an attestation, even though its own text names no employer", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJobWithCompany("Acme Robotics");
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(fixture, leaseId, [
        {
          questionText: "I certify that the information provided is accurate and complete.",
          controlKind: "choice",
          kind: "attestation",
        },
      ]);

      const token = await signInAs(fixture.userId);
      const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
      const body = response.json() as {
        jobs: Array<{ questions: Array<Record<string, unknown>> }>;
      };
      expect(body.jobs[0].questions[0].offerSaveForFutureApplications).toBe(false);
    });

    /** Same for a structural pause -- there is no question text of the form's own to classify at all. */
    it("withholds the checkbox on a structural pause", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJobWithCompany("Acme Robotics");
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(
        fixture,
        leaseId,
        structuralQuestion("This application has more than one page."),
      );

      const token = await signInAs(fixture.userId);
      const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
      const body = response.json() as {
        jobs: Array<{ questions: Array<Record<string, unknown>> }>;
      };
      expect(body.jobs[0].questions[0].offerSaveForFutureApplications).toBe(false);
    });

    /**
     * A `file` question: beyond the ticket's own named suppressions, added
     * while implementing it -- there is no typed-or-chosen answer on the
     * card for a `file` question at all (the dashboard renders it as a
     * plain notice), so there is nothing for "save this answer" to attach
     * to, whatever the label text alone would classify as.
     */
    it("withholds the checkbox on a file question, even with no company signal in its label", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJobWithCompany("Acme Robotics");
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(fixture, leaseId, [
        { questionText: "Attach your portfolio.", controlKind: "file", kind: "field" },
      ]);

      const token = await signInAs(fixture.userId);
      const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
      const body = response.json() as {
        jobs: Array<{ questions: Array<Record<string, unknown>> }>;
      };
      expect(body.jobs[0].questions[0].offerSaveForFutureApplications).toBe(false);
    });

    /**
     * BOTH READ PATHS SHARE ONE MAPPER -- proved, not assumed. The answers
     * route's echo (`toQuestionResponse`, called a second time from a
     * different handler with its own employer-name lookup) must agree
     * with the list route on the same question.
     */
    it("the answers route's echo carries the same field, looked up the same way", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJobWithCompany("Acme Robotics");
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(
        fixture,
        leaseId,
        fieldQuestion("How many years of experience do you have?"),
      );
      const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
      const token = await signInAs(fixture.userId);

      const response = await request(
        app,
        "POST",
        `/applybot/jobs/${fixture.jobId}/answers`,
        token,
        {
          answers: [
            { questionId: question.id, answer: "six years", saveForFutureApplications: true },
          ],
        },
      );
      expect(response.statusCode).toBe(200);
      const body = response.json() as { questions: Array<Record<string, unknown>> };
      expect(body.questions[0].offerSaveForFutureApplications).toBe(true);
    });

    /**
     * THE FLAG REACHES THE SERVER AND NO FURTHER (the ticket's own OUT
     * scope) -- sending `saveForFutureApplications` alongside the answer
     * must not be rejected, and must not change what gets written to
     * `applybot_job_questions.answer`. Persisting the flag itself is
     * `6aff263`'s job.
     */
    it("accepts saveForFutureApplications in the request body without rejecting or storing it specially", async () => {
      const app = buildApp({ logger: false });
      const fixture = await makeJob();
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(fixture, leaseId, fieldQuestion());
      const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
      const token = await signInAs(fixture.userId);

      const response = await request(
        app,
        "POST",
        `/applybot/jobs/${fixture.jobId}/answers`,
        token,
        {
          answers: [
            {
              questionId: question.id,
              answer: "about five years",
              saveForFutureApplications: false,
            },
          ],
        },
      );
      expect(response.statusCode).toBe(200);
      const body = response.json() as { questions: Array<Record<string, unknown>> };
      expect(body.questions[0].answer).toBe("about five years");

      const [stored] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
      expect(stored.answer).toBe("about five years");
    });
  });
});

describe("POST /applybot/jobs/:jobId/answers", () => {
  /**
   * TICKET 6aff263: THE ROUTE CARRIES THE USER'S OWN FLAG, AND DOES NOT
   * INVENT ONE.
   *
   * FOUND BY MUTATION, not by design: replacing `parseAnswers`'s
   * `saveForFutureApplications` with a hardcoded `true` survived the whole
   * saved-answers suite, because every test there calls
   * `answerApplyJobQuestions` directly. Nothing stood between the checkbox
   * the user unticked and a consent record stored anyway -- which is this
   * feature's one unrecoverable mistake, sitting on the one code path the
   * web actually uses.
   */
  it("6aff263: the UNTICKED box stores no consent record, and the ticked one does", async () => {
    const app = buildApp({ logger: false });
    const label = "What was your major field of study?";

    const answerWith = async (save: boolean): Promise<string> => {
      const fixture = await makeJob();
      const { leaseId } = await claimFixture(fixture);
      await pauseFixture(fixture, leaseId, fieldQuestion(label));
      const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
      const token = await signInAs(fixture.userId);
      const response = await request(
        app,
        "POST",
        `/applybot/jobs/${fixture.jobId}/answers`,
        token,
        {
          answers: [
            {
              questionId: question.id,
              answer: "An invented field of study",
              saveForFutureApplications: save,
            },
          ],
        },
      );
      expect(response.statusCode).toBe(200);
      return fixture.userId;
    };

    const untickedUser = await answerWith(false);
    const unticked = await pool.query("SELECT 1 FROM applybot_saved_answers WHERE user_id = $1", [
      untickedUser,
    ]);
    expect(unticked.rowCount).toBe(0);

    const tickedUser = await answerWith(true);
    const ticked = await pool.query<{ question_text: string; answer: unknown }>(
      "SELECT question_text, answer FROM applybot_saved_answers WHERE user_id = $1",
      [tickedUser],
    );
    expect(ticked.rows).toEqual([{ question_text: label, answer: "An invented field of study" }]);
  });

  it("writes the answer and returns the job's updated questions", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    const token = await signInAs(fixture.userId);

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [
        { questionId: question.id, answer: "about five years", saveForFutureApplications: true },
      ],
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { questions: Array<Record<string, unknown>> };
    expect(body.questions).toHaveLength(1);
    expect(body.questions[0].answer).toBe("about five years");
    expect(body.questions[0].questionText).toBe(EMPLOYER_QUESTION_TEXT);
    expect(typeof body.questions[0].answeredAt).toBe("string");
  });

  /**
   * Review fix (b1f1a40): mutation M5 -- storing `answer.trim()` in the
   * route instead of the raw value -- survived the entire test file,
   * because the only whitespace-only payload exercised through HTTP is
   * the all-blank one that is EXPECTED to 400 ("answer is blank" in the
   * malformed-input table below), so no padded-but-REAL answer ever
   * traversed the route. The route is exactly where such an edit would
   * land -- it already calls `.trim()` twice, two lines away, purely for
   * validation. This is the faithfulness pin at the HTTP boundary, not
   * just the jobs.ts function boundary the earlier test covers.
   */
  it("stores a padded-but-real answer BYTE-IDENTICAL through the route -- no trim", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    const token = await signInAs(fixture.userId);
    const paddedAnswer = "  five years  ";

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: paddedAnswer, saveForFutureApplications: true }],
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { questions: Array<Record<string, unknown>> };
    expect(body.questions[0].answer).toBe(paddedAnswer);

    // And the row itself, not just this response -- re-reading confirms
    // the route's success body isn't lying about what got written.
    const [stored] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(stored.answer).toBe(paddedAnswer);
  });

  it("accepts a multi_choice answer as a list of strings", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, [
      {
        questionText: "Which tools have you used?",
        controlKind: "multi_choice",
        options: [
          { value: "a", label: "Claude" },
          { value: "b", label: "Cursor" },
        ],
        kind: "field",
      },
    ]);
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    const token = await signInAs(fixture.userId);

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: ["a", "b"], saveForFutureApplications: true }],
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { questions: Array<Record<string, unknown>> };
    expect(body.questions[0].answer).toEqual(["a", "b"]);
  });

  it("404s for a job that is not the caller's, and writes nothing", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    const intruder = await createUser(`intruder-get-${counter}@example.com`);
    const token = await signInAs(intruder.id);

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: "nope", saveForFutureApplications: true }],
    });
    expect(response.statusCode).toBe(404);

    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
  });

  // ------------------------------------------------------------------------
  // Ticket b26ada9: the job moved on while the user's answer form was still
  // open. Pre-existing for `succeeded`/`failed`/already-`resumed` jobs, and
  // newly ordinary (not newly broken) now that 5774682's abandon route puts
  // "End this application" on the same card as the answer form -- a user can
  // press End and then submit the still-open form, and used to be told it
  // worked.
  //
  // Each status below is reached by a DIFFERENT real sequence of calls, not
  // by poking the row directly: a single representative wouldn't prove the
  // write's `status`/`phase` predicate actually covers every one of these,
  // since each is a different combination of the predicate's two columns at
  // the moment of the write (resumed: status flips, phase doesn't; failed/
  // succeeded: both flip, by two different paths; cancelled: status flips to
  // a value neither resume nor the original pause predicate ever produces).
  // Every one re-reads the question row afterward -- the caution in this
  // ticket about trusting a status code alone, same as the ownership test
  // above already does.
  // ------------------------------------------------------------------------

  it("404s for a job that was resumed (now queued) and writes nothing, for a stale answer form still open", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    const resumed = await resumeApplyJob(fixture.userId, fixture.jobId);
    expect(resumed.kind).toBe("resumed");

    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: "too late", saveForFutureApplications: true }],
    });
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("queued");
    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
  });

  it("404s for a job that succeeded after the pause was resumed and re-run, and writes nothing", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    const resumed = await resumeApplyJob(fixture.userId, fixture.jobId);
    expect(resumed.kind).toBe("resumed");
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== fixture.jobId) {
      throw new Error(`expected to reclaim ${fixture.jobId}`);
    }
    const succeeded = await markApplyJobSucceeded(fixture.jobId, claimed.leaseId, {
      finalUrl: "https://example.com/",
      pageTitle: "",
      httpStatus: 200,
    });
    expect(succeeded).toBe(true);

    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: "too late", saveForFutureApplications: true }],
    });
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("succeeded");
    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
  });

  it("404s for a job that failed after the pause was resumed and re-run, and writes nothing", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    const resumed = await resumeApplyJob(fixture.userId, fixture.jobId);
    expect(resumed.kind).toBe("resumed");
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== fixture.jobId) {
      throw new Error(`expected to reclaim ${fixture.jobId}`);
    }
    // Still pre-submit (phase 'navigating', fresh off the claim), so this
    // lands 'failed', not 'needs_human' -- see recordApplyJobError's own
    // doc comment on the phase-decides-the-status CASE.
    const outcome = await recordApplyJobError(
      fixture.jobId,
      claimed.leaseId,
      "the click timed out",
    );
    expect(outcome).toBe("failed");

    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: "too late", saveForFutureApplications: true }],
    });
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("failed");
    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
  });

  it("404s for a job abandoned (cancelled) while its answer form was still open, and writes nothing", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(
      fixture,
      leaseId,
      structuralQuestion("A multi-page form ApplyBot cannot complete."),
    );
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    const abandoned = await abandonApplyJob(fixture.userId, fixture.jobId);
    expect(abandoned.kind).toBe("abandoned");

    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: "too late", saveForFutureApplications: true }],
    });
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("cancelled");
    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
  });

  it("404s for a needs_human job PAST the submit boundary, whose question row is still unanswered", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    // The user resumes WITHOUT answering -- resume has no answer
    // precondition -- so the question row stays live while the worker runs on.
    expect((await resumeApplyJob(fixture.userId, fixture.jobId)).kind).toBe("resumed");
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== fixture.jobId) {
      throw new Error(`expected to reclaim ${fixture.jobId}`);
    }
    expect(await markApplyJobFilling(fixture.jobId, claimed.leaseId)).toBe(true);
    expect(await beginApplyJobSubmit(fixture.jobId, claimed.leaseId)).toBe(true);
    // Past the boundary, recordApplyJobError lands needs_human, NOT failed.
    expect(await recordApplyJobError(fixture.jobId, claimed.leaseId, "the click timed out")).toBe(
      "needs_human",
    );

    const boundaryJob = await findApplyJob(fixture.jobId);
    expect(boundaryJob?.status).toBe("needs_human");
    expect(boundaryJob?.phase).toBe("submitting");
    // Not in "Needs your input" (that view filters to PRE_SUBMIT_PHASES), so
    // only an already-open form can still reach this job's question ids.
    expect(await listApplyJobsNeedingInputForUser(fixture.userId)).toHaveLength(0);

    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: "too late", saveForFutureApplications: true }],
    });
    // `status` is still 'needs_human' here, so the phase clause is the ONLY
    // thing between this request and an answer stamped onto a job that may
    // already have submitted.
    expect(response.statusCode).toBe(404);

    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
    expect(after.answeredAt).toBeNull();
  });

  it.each([
    ["not an object", "garbage"],
    ["answers missing", {}],
    ["answers empty", { answers: [] }],
    // Review fix (opus re-review, ticket 0974a0b): each of these four
    // payloads now needs `saveForFutureApplications: true`, or the NEW
    // check below (added for F4, and which runs LAST in `parseAnswers`)
    // 400s them for ITS OWN reason, and returns the SAME 400 the guard
    // each row is actually named for would have returned. Without this,
    // all three production guards these rows exercise could be deleted
    // from `routes.ts` and this table would stay green: measured by
    // mutation, removing the `questionId` uuid check, the
    // `isWellFormedAnswer` check, or the `jobId` `UUID_PATTERN` guard below
    // all SURVIVED with zero failures until this fix -- each row still
    // passed, 400 for 400, with the guard it claims to pin already gone.
    // CORRECTED the same night this landed: an earlier version of this
    // comment, and of `af267d5`'s own, stated the rule as "a check that
    // runs BEFORE the behaviour under test" -- measured backwards. A check
    // placed before the behaviour under test fails LOUDLY (expected
    // 200/404, got 400), which is exactly why every OTHER payload in this
    // file that wasn't already a 400 had to be repaired in the earlier
    // review round and nothing could hide among them. THE REAL RULE: a new
    // check that returns the SAME status code as an existing guard masks
    // that guard's deletion, regardless of which runs first -- and that
    // failure is silent, visible only under mutation. The payloads to
    // repair are every older one that can now trip the new check, not only
    // the ones the change that added it happened to touch.
    [
      "questionId not a uuid",
      {
        answers: [{ questionId: "not-a-uuid", answer: "x", saveForFutureApplications: true }],
      },
    ],
    [
      "answer is blank",
      {
        answers: [
          {
            questionId: "00000000-0000-4000-8000-000000000000",
            answer: "   ",
            saveForFutureApplications: true,
          },
        ],
      },
    ],
    [
      "answer is a number",
      {
        answers: [
          {
            questionId: "00000000-0000-4000-8000-000000000000",
            answer: 5,
            saveForFutureApplications: true,
          },
        ],
      },
    ],
    // F4's own check, below: `saveForFutureApplications` is a required
    // boolean on the wire and was validated nowhere -- these two pin it.
    [
      "saveForFutureApplications missing",
      { answers: [{ questionId: "00000000-0000-4000-8000-000000000000", answer: "x" }] },
    ],
    [
      "saveForFutureApplications not a boolean",
      {
        answers: [
          {
            questionId: "00000000-0000-4000-8000-000000000000",
            answer: "x",
            saveForFutureApplications: "maybe",
          },
        ],
      },
    ],
  ] as const)("400s on malformed input: %s", async (_label, payload) => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const token = await signInAs(fixture.userId);
    const response = await request(
      app,
      "POST",
      `/applybot/jobs/${fixture.jobId}/answers`,
      token,
      payload,
    );
    expect(response.statusCode).toBe(400);
  });

  it("400s on a malformed jobId", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const token = await signInAs(fixture.userId);
    // Review fix (opus re-review): `saveForFutureApplications: true` added
    // so this 400 is pinned to the `jobId` `UUID_PATTERN` guard this test is
    // named for -- without it, the body's own missing field would 400 on
    // the new F4 check regardless of whether the jobId guard still existed,
    // the same SAME-STATUS masking the malformed-input table above
    // describes (both return 400, so one can silently stand in for the
    // other once the guard is deleted). See that table's own comment for
    // the measured mutation evidence.
    const response = await request(app, "POST", "/applybot/jobs/not-a-uuid/answers", token, {
      answers: [
        {
          questionId: "00000000-0000-4000-8000-000000000000",
          answer: "x",
          saveForFutureApplications: true,
        },
      ],
    });
    expect(response.statusCode).toBe(400);
  });
});

describe("POST /applybot/jobs/:jobId/resume", () => {
  it("resumes a paused job and it drops off the needs-input list", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const token = await signInAs(fixture.userId);

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/resume`, token);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "resumed" });

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("queued");

    const stillNeedsInput = await listApplyJobsNeedingInputForUser(fixture.userId);
    expect(stillNeedsInput).toEqual([]);
  });

  it("404s for a job that is not the caller's", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());

    const intruder = await createUser(`intruder-resume-${counter}@example.com`);
    const token = await signInAs(intruder.id);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/resume`, token);
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("needs_human");
  });

  it("400s on a malformed jobId", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", "/applybot/jobs/not-a-uuid/resume", token);
    expect(response.statusCode).toBe(400);
  });

  it("404s for a job that is not currently paused (e.g. still queued)", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/resume`, token);
    expect(response.statusCode).toBe(404);
  });
});

// --------------------------------------------------------------------------
// POST /applybot/jobs/:jobId/abandon (ticket 5774682): the bound on a
// structural pause that Resume alone cannot provide. Same test shape as
// the resume block above, since abandonApplyJob's predicate is the same
// shape as resumeApplyJob's -- plus the two mutation-sensitive cases the
// ticket's acceptance criteria call out by name: the ownership predicate,
// and the 404-not-403 posture.
// --------------------------------------------------------------------------
describe("POST /applybot/jobs/:jobId/abandon", () => {
  it("ends a structural pause and it drops off the needs-input list, with the application enqueueable again", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(
      fixture,
      leaseId,
      structuralQuestion("A multi-page form ApplyBot cannot complete."),
    );
    const token = await signInAs(fixture.userId);

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/abandon`, token);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "abandoned" });

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("cancelled");

    const stillNeedsInput = await listApplyJobsNeedingInputForUser(fixture.userId);
    expect(stillNeedsInput).toEqual([]);

    // The acceptance criterion: child #7's ACTIVE_STATUSES no longer sees
    // this application as having an active job.
    const reenqueued = await enqueueApplyJob(fixture.userId, fixture.applicationId, "user");
    expect(reenqueued.kind).toBe("enqueued");
  });

  /**
   * MUTATION-SENSITIVE (ticket 5774682's acceptance criteria name this
   * case explicitly): removing the `user_id = $2` clause from
   * abandonApplyJob's UPDATE would make this pass too (any user's row
   * would be found), so the 404 alone is not proof the ownership
   * predicate exists. The job's own status, re-read below, is the part
   * that actually catches that mutation.
   */
  it("404s for a job that is not the caller's, and leaves the job untouched", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());

    const intruder = await createUser(`intruder-abandon-${counter}@example.com`);
    const token = await signInAs(intruder.id);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/abandon`, token);
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("needs_human");
  });

  it("400s on a malformed jobId", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", "/applybot/jobs/not-a-uuid/abandon", token);
    expect(response.statusCode).toBe(400);
  });

  it("404s for a job that is not currently paused (e.g. still queued)", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/abandon`, token);
    expect(response.statusCode).toBe(404);
  });

  it("is refused -- 404, not 403 -- for a job running under a worker's lease", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    await claimFixture(fixture);
    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/abandon`, token);
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("running");
  });

  it("is refused for a job parked past the submit boundary (an unknown-submit needs_human, not a pause)", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    const filling = await markApplyJobFilling(fixture.jobId, leaseId);
    if (!filling) throw new Error("expected to advance to filling");
    const submitting = await beginApplyJobSubmit(fixture.jobId, leaseId);
    if (!submitting) throw new Error("expected to cross the submit boundary");
    const outcome = await recordApplyJobError(fixture.jobId, leaseId, "the click timed out");
    expect(outcome).toBe("needs_human");

    const token = await signInAs(fixture.userId);
    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/abandon`, token);
    expect(response.statusCode).toBe(404);

    const job = await findApplyJob(fixture.jobId);
    expect(job?.status).toBe("needs_human");
    expect(job?.submitAttemptedAt).not.toBeNull();
  });
});
