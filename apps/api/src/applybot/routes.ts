import type {
  ApplyBotAnswerInput,
  ApplyBotAnswerQuestionsRequest,
  ApplyBotAnswerQuestionsResponse,
  ApplyBotPausedJobResponse,
  ApplyBotPausedQuestionResponse,
  ApplyBotResumeResponse,
  ListApplyBotPausedJobsResponse,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import {
  type ApplyJob,
  type ApplyJobQuestion,
  answerApplyJobQuestions,
  findApplyJob,
  isStructuralPauseQuestion,
  listApplyJobQuestions,
  listApplyJobsNeedingInputForUser,
  resumeApplyJob,
} from "./jobs.js";
import { findApplyJobPlan } from "./submission/store.js";

// --------------------------------------------------------------------------
// ApplyBot pause-and-resume, surfaced (ticket b1f1a40, child #6 of epic
// 7dfa30b, design §4.3 / §6.8 / §7.2).
//
// Four capabilities, three routes -- "the questions" and "the fill plan"
// share one GET, since a paused job's own detail is exactly those two
// things together and nothing here is large enough to earn a second round
// trip:
//
//   GET  /applybot/jobs/needs-input        -- every paused job, with its
//                                              questions and plan
//   POST /applybot/jobs/:jobId/answers     -- answer collection
//   POST /applybot/jobs/:jobId/resume      -- resume
//
// Every route requires a session, and every job lookup is scoped to the
// caller's own user_id -- a job id belonging to someone else answers 404,
// indistinguishable from an id that does not exist, the same posture
// src/applications/routes.ts uses.
//
// Enqueuing a job (child #7) and the submit boundary (child #8) are OUT of
// scope and have no routes here. This file only ever moves a job that is
// ALREADY `needs_human` pre-submit -- it never creates a job and never
// lets one cross the boundary.
// --------------------------------------------------------------------------

// applybot_jobs.id and applybot_job_questions.id are `uuid` columns --
// checked here, before ever reaching Postgres, so a malformed id 400s with
// a clear error instead of a raw, unhandled "invalid input syntax for type
// uuid" 500 (same posture as src/applications/routes.ts's UUID_PATTERN).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function badRequest(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(400).send({ error, message });
}

function toQuestionResponse(question: ApplyJobQuestion): ApplyBotPausedQuestionResponse {
  return {
    id: question.id,
    ordinal: question.ordinal,
    questionText: question.questionText,
    controlKind: question.controlKind,
    options: question.options,
    // Computed from the row's own `kind` column (ticket fa0a422), not
    // from `options` -- see isStructuralPauseQuestion's own comment.
    structural: isStructuralPauseQuestion(question),
    // `answer` is `unknown` end to end (jsonb) -- this route is the one
    // place it is asserted into the wire shape every writer here actually
    // produces (see answerApplyJobQuestions' own input type and
    // ApplyBotAnswerInput): a string, or a list of strings for
    // multi_choice.
    answer: (question.answer as string | string[] | null) ?? null,
    answeredAt: question.answeredAt?.toISOString() ?? null,
  };
}

async function toPausedJobResponse(job: ApplyJob): Promise<ApplyBotPausedJobResponse> {
  const [questions, plan] = await Promise.all([
    listApplyJobQuestions(job.userId, job.id),
    findApplyJobPlan(job.id),
  ]);
  return {
    jobId: job.id,
    applicationId: job.applicationId,
    // The one-line human summary a pause already carries (see jobs.ts's
    // pauseApplyJobForQuestions) -- never empty for a row this route ever
    // returns, since every pause writes one, but `?? ""` keeps this
    // honest about the column's own nullability rather than asserting.
    summary: job.error ?? "",
    pausedAt: (job.finishedAt ?? job.createdAt).toISOString(),
    questions: questions.map(toQuestionResponse),
    plan,
  };
}

/** Is this a non-empty array of non-empty strings? Used for `multi_choice`. */
function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

/**
 * Loose, generic validation: every answer is a non-empty trimmed string or
 * a non-empty array of them. NOT validated per-`controlKind` (a `choice`
 * answer matching one of that question's own option values, say) --
 * that would mean fetching each question's metadata before writing just
 * to police a shape mismatch that, today, nothing downstream reads back
 * at all (§4.3: there is no answer bank yet). What this DOES guard against
 * is garbage that could never be a faithful answer to anything: objects,
 * numbers, booleans, and blank strings.
 */
function isWellFormedAnswer(value: unknown): value is string | string[] {
  if (typeof value === "string") return value.trim().length > 0;
  return isNonEmptyStringArray(value);
}

function parseAnswers(
  body: unknown,
): { ok: true; value: ApplyBotAnswerInput[] } | { ok: false; message: string } {
  if (body === null || typeof body !== "object" || !("answers" in body)) {
    return { ok: false, message: "body must be { answers: [...] }." };
  }
  const answers = (body as ApplyBotAnswerQuestionsRequest).answers;
  if (!Array.isArray(answers) || answers.length === 0) {
    return { ok: false, message: "answers must be a non-empty array." };
  }
  const parsed: ApplyBotAnswerInput[] = [];
  for (const entry of answers) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof (entry as { questionId?: unknown }).questionId !== "string" ||
      !UUID_PATTERN.test((entry as { questionId: string }).questionId)
    ) {
      return { ok: false, message: "each answer needs a uuid questionId." };
    }
    const answer = (entry as { answer?: unknown }).answer;
    if (!isWellFormedAnswer(answer)) {
      return {
        ok: false,
        message: "each answer's `answer` must be a non-empty string, or a non-empty array of them.",
      };
    }
    parsed.push({ questionId: (entry as { questionId: string }).questionId, answer });
  }
  return { ok: true, value: parsed };
}

export function registerApplyBotRoutes(app: FastifyInstance): void {
  /**
   * Every job of the caller's currently waiting on them -- "needs your
   * input", deliberately not phrased or counted anywhere as an
   * announcement (see ApplyBotPausedJobResponse's `summary` comment and
   * the Notes section of ticket b1f1a40).
   */
  app.get("/applybot/jobs/needs-input", { preHandler: [requireSession] }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;
    const jobs = await listApplyJobsNeedingInputForUser(user.id);
    const response: ListApplyBotPausedJobsResponse = {
      jobs: await Promise.all(jobs.map(toPausedJobResponse)),
    };
    return response;
  });

  /** Answer collection -- see answerApplyJobQuestions' own doc comment for the write's exact scoping. */
  app.post<{ Params: { jobId: string } }>(
    "/applybot/jobs/:jobId/answers",
    { preHandler: [requireSession] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const { jobId } = request.params;
      if (!UUID_PATTERN.test(jobId)) {
        return badRequest(reply, "invalid_job_id", "jobId must be a uuid.");
      }
      const parsed = parseAnswers(request.body);
      if (!parsed.ok) {
        return badRequest(reply, "invalid_answers", parsed.message);
      }

      // Ownership check BEFORE the write, so a job id belonging to someone
      // else or not existing at all answers 404 -- indistinguishable, the
      // same posture src/applications/routes.ts uses. answerApplyJobQuestions
      // re-checks ownership itself (it is also called nowhere else, so this
      // is belt-and-suspenders rather than the only guard), but a 404 here
      // tells a legitimate caller something an "answered 0 of N" response
      // would not: the job itself is not theirs, not merely unresolvable.
      const job = await findApplyJob(jobId);
      if (job === null || job.userId !== user.id) {
        return reply.code(404).send({ error: "job_not_found" });
      }

      await answerApplyJobQuestions(user.id, jobId, parsed.value);

      const questions = await listApplyJobQuestions(user.id, jobId);
      const response: ApplyBotAnswerQuestionsResponse = {
        questions: questions.map(toQuestionResponse),
      };
      return response;
    },
  );

  /** Resume -- a thin wrapper over jobs.ts's resumeApplyJob; see that function for the predicate. */
  app.post<{ Params: { jobId: string } }>(
    "/applybot/jobs/:jobId/resume",
    { preHandler: [requireSession] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const { jobId } = request.params;
      if (!UUID_PATTERN.test(jobId)) {
        return badRequest(reply, "invalid_job_id", "jobId must be a uuid.");
      }
      const outcome = await resumeApplyJob(user.id, jobId);
      if (outcome.kind === "not-resumable") {
        return reply.code(404).send({ error: "job_not_resumable" });
      }
      const response: ApplyBotResumeResponse = { status: "resumed" };
      return response;
    },
  );
}
