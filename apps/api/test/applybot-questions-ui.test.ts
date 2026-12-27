import type { ApplyBotPlanRecord, ApplyBotQuestion } from "@friendly-job-finder/shared";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  type ApplyJobQuestionDraft,
  STRUCTURAL_PAUSE_OPTIONS,
  answerApplyJobQuestions,
  beginApplyJobSubmit,
  claimNextApplyJob,
  enqueueApplyJob,
  findApplyJob,
  isStructuralPauseQuestion,
  listApplyJobQuestions,
  listApplyJobsNeedingInputForUser,
  markApplyJobFilling,
  markApplyJobSucceeded,
  pauseApplyJobForQuestions,
  recordApplyJobError,
  resumeApplyJob,
} from "../src/applybot/jobs.js";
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
  const outcome = await enqueueApplyJob(user.id, app.id);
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
  return [{ questionText: text, controlKind: "text" }];
}

function booleanFieldQuestion(text: string): readonly ApplyJobQuestionDraft[] {
  return [{ questionText: text, controlKind: "choice" }];
}

function structuralQuestion(text: string): readonly ApplyJobQuestionDraft[] {
  return [{ questionText: text, controlKind: "choice", options: STRUCTURAL_PAUSE_OPTIONS }];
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
      { questionId: question.id, answer: answerText },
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
      { questionId: question.id, answer: "nope" },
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
    const enqueuedB = await enqueueApplyJob(fixtureA.userId, appB.id);
    if (enqueuedB.kind !== "enqueued") throw new Error("expected enqueued");
    const claimedB = await claimNextApplyJob();
    if (claimedB === null) throw new Error("expected a second claimable job");

    const updated = await answerApplyJobQuestions(fixtureA.userId, claimedB.id, [
      { questionId: questionA.id, answer: "wrong job" },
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
      { questionId: question.id, answer: "too late" },
    ]);
    expect(updated).toBe(0);
  });

  it("lets the user OVERWRITE an earlier answer before resuming", async () => {
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);

    await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
      { questionId: question.id, answer: "first try" },
    ]);
    await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
      { questionId: question.id, answer: "corrected" },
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
  it("is true only for controlKind choice with a PRESENT, EMPTY options array", () => {
    expect(
      isStructuralPauseQuestion({ controlKind: "choice", options: STRUCTURAL_PAUSE_OPTIONS }),
    ).toBe(true);
  });

  it("is false for an ordinary yes/no FIELD question (choice, options absent/null)", () => {
    expect(isStructuralPauseQuestion({ controlKind: "choice", options: null })).toBe(false);
    expect(isStructuralPauseQuestion({ controlKind: "choice", options: undefined })).toBe(false);
  });

  it("is false for a real choice question with real options", () => {
    expect(
      isStructuralPauseQuestion({
        controlKind: "choice",
        options: [{ value: "a", label: "A" }],
      }),
    ).toBe(false);
  });

  it("is false for any non-choice control kind, options or not", () => {
    expect(isStructuralPauseQuestion({ controlKind: "text", options: null })).toBe(false);
    expect(isStructuralPauseQuestion({ controlKind: "multi_choice", options: [] })).toBe(false);
  });
});

/**
 * Review fix (b1f1a40): mutation M4 (deleting `&& question.options.length >
 * 0` from questionDraftFor's `if`) survived every apps/api test, because
 * nothing pinned the one invariant isStructuralPauseQuestion depends on --
 * that a plain BOOLEAN question leaves `options` absent/null rather than a
 * present empty array. With that guard gone, every ordinary yes/no
 * question would be written with `options: []` (an empty array IS still
 * truthy/mappable even though its length is 0 -- the bug is the clause
 * disappearing, not the array becoming non-empty), which is EXACTLY
 * STRUCTURAL_PAUSE_OPTIONS' sentinel: the dashboard would render it as a
 * structural notice with no input, making the question unanswerable.
 */
describe("questionDraftFor (submission/types.ts) -- the boundary isStructuralPauseQuestion depends on", () => {
  function booleanPlanQuestion(overrides: Partial<ApplyBotQuestion> = {}): ApplyBotQuestion {
    return {
      controlId: "c-relocate",
      text: "Are you willing to relocate?",
      shape: "boolean",
      options: [],
      required: false,
      reason: "no_stored_answer",
      preferenceKey: "willingToRelocate",
      ...overrides,
    };
  }

  it("leaves `options` absent for a boolean question, so it never reads as structural", () => {
    const draft = questionDraftFor(booleanPlanQuestion());
    expect(draft.controlKind).toBe("choice");
    expect(draft.options).toBeUndefined();
    expect(
      isStructuralPauseQuestion({ controlKind: draft.controlKind, options: draft.options }),
    ).toBe(false);
  });

  it("DOES carry options for a real choice question with real options -- the guard's other half", () => {
    const draft = questionDraftFor(
      booleanPlanQuestion({
        shape: "choice",
        options: [{ value: "yes", label: "Yes" }],
      }),
    );
    expect(draft.options).toEqual([{ value: "yes", label: "Yes" }]);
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

  it("returns an empty list for a user with nothing paused", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser(`no-pauses-${counter}@example.com`);
    const token = await signInAs(user.id);
    const response = await request(app, "GET", "/applybot/jobs/needs-input", token);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ jobs: [] });
  });
});

describe("POST /applybot/jobs/:jobId/answers", () => {
  it("writes the answer and returns the job's updated questions", async () => {
    const app = buildApp({ logger: false });
    const fixture = await makeJob();
    const { leaseId } = await claimFixture(fixture);
    await pauseFixture(fixture, leaseId, fieldQuestion());
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    const token = await signInAs(fixture.userId);

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: "about five years" }],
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
      answers: [{ questionId: question.id, answer: paddedAnswer }],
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
      },
    ]);
    const [question] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    const token = await signInAs(fixture.userId);

    const response = await request(app, "POST", `/applybot/jobs/${fixture.jobId}/answers`, token, {
      answers: [{ questionId: question.id, answer: ["a", "b"] }],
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
      answers: [{ questionId: question.id, answer: "nope" }],
    });
    expect(response.statusCode).toBe(404);

    const [after] = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(after.answer).toBeNull();
  });

  it.each([
    ["not an object", "garbage"],
    ["answers missing", {}],
    ["answers empty", { answers: [] }],
    ["questionId not a uuid", { answers: [{ questionId: "not-a-uuid", answer: "x" }] }],
    [
      "answer is blank",
      { answers: [{ questionId: "00000000-0000-4000-8000-000000000000", answer: "   " }] },
    ],
    [
      "answer is a number",
      { answers: [{ questionId: "00000000-0000-4000-8000-000000000000", answer: 5 }] },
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
    const response = await request(app, "POST", "/applybot/jobs/not-a-uuid/answers", token, {
      answers: [{ questionId: "00000000-0000-4000-8000-000000000000", answer: "x" }],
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
