import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type {
  ApplyBotAbandonResponse,
  ApplyBotAnswerQuestionsRequest,
  ApplyBotAnswerQuestionsResponse,
  ApplyBotHeldSessionResponse,
  ApplyBotHeldSessionSubmitResponse,
  ApplyBotPausedJobResponse,
  ApplyBotPausedQuestionResponse,
  ApplyBotQueueStatusResponse,
  ApplyBotResumeResponse,
  ListApplyBotPausedJobsResponse,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import { findCompanyNameForApplication } from "../db/queries.js";
import { classifyQuestionReuse } from "./fields/reuse.js";
import {
  type ApplyJob,
  type ApplyJobQuestion,
  type ApplyJobQuestionAnswerInput,
  abandonApplyJob,
  answerApplyJobQuestions,
  findApplyJob,
  getApplyBotQueueStatusForUser,
  isAttestationPauseQuestion,
  isStructuralPauseQuestion,
  listApplyJobQuestions,
  listApplyJobsNeedingInputForUser,
  resumeApplyJob,
} from "./jobs.js";
import { findApplyJobPlan } from "./submission/store.js";
import {
  lookupHeldSession,
  openHeldSessionScreencast,
  submitHeldSession,
} from "./worker-client.js";

// --------------------------------------------------------------------------
// ApplyBot pause-and-resume, surfaced (ticket b1f1a40, child #6 of epic
// 7dfa30b, design §4.3 / §6.8 / §7.2) -- plus the queue status read the
// button/display added by child #7 (ticket b3235ef) needs.
//
// Five capabilities, four routes -- "the questions" and "the fill plan"
// share one GET, since a paused job's own detail is exactly those two
// things together and nothing here is large enough to earn a second round
// trip:
//
//   GET  /applybot/jobs/needs-input        -- every paused job, with its
//                                              questions and plan
//   POST /applybot/jobs/:jobId/answers     -- answer collection
//   POST /applybot/jobs/:jobId/resume      -- resume
//   POST /applybot/jobs/:jobId/abandon     -- end a structural pause
//                                              (ticket 5774682)
//   GET  /applybot/jobs/queue              -- this user's own queue depth
//
// Plus the two this ticket's step 2 (f2c6c46) adds, which are not about
// pausing at all -- they are how a HELD session (ticket 26e06fe) becomes
// visible:
//
//   GET  /applybot/held-session            -- is ApplyBot holding a filled
//                                              page open for me right now?
//   GET  /applybot/held-session/stream     -- if so, the frames of it, as
//                                              Server-Sent Events
//
// Plus the ONE step 3 (35b79cd) adds, which is the only route in this file
// that can cause anything to happen to a page:
//
//   POST /applybot/held-session/submit     -- she presses Submit on the
//                                              page ApplyBot is holding
//
// **AND IT IS THE ONLY ROUTE ANYWHERE THAT CROSSES THE SUBMIT BOUNDARY**,
// which this file's header used to say was out of scope entirely (corrected
// below). It is a POST with no body: there is nothing for a caller to
// supply, because the control it presses was resolved by `plan` before the
// page was ever held.
//
// Both of those reach out of this process to the WORKER, which is the only
// thing that knows -- see ./worker-client.ts and ./worker-control.ts, where
// the whole transport argument lives.
//
// Every route requires a session, and every job lookup is scoped to the
// caller's own user_id -- a job id belonging to someone else answers 404,
// indistinguishable from an id that does not exist, the same posture
// src/applications/routes.ts uses.
//
// ENQUEUING a job (child #7) is a POST under /applications/:id instead of
// under /applybot/jobs here: see src/applications/routes.ts's
// POST .../applybot-jobs. That route's ownership question is "does this
// APPLICATION belong to the caller", the composite check
// enqueueApplyJob's own INSERT already makes -- not "does this JOB belong
// to the caller", which is what every route in this file checks.
//
// **CORRECTED 2027-01-01 BY TICKET 35b79cd.** What stood here was: "The
// submit boundary (child #8) is still OUT of scope and has no route
// anywhere yet. This file otherwise only ever moves a job that is ALREADY
// `needs_human` pre-submit -- it never creates a job and never lets one
// cross the boundary." There is now exactly one route that does let a job
// cross it -- POST /applybot/held-session/submit above -- and it does so
// only when a human presses Submit on a page ApplyBot is already holding
// open for her. The rest survives: every OTHER route here only moves a job
// that is already `needs_human` pre-submit, and nothing here creates one.
// --------------------------------------------------------------------------

// applybot_jobs.id and applybot_job_questions.id are `uuid` columns --
// checked here, before ever reaching Postgres, so a malformed id 400s with
// a clear error instead of a raw, unhandled "invalid input syntax for type
// uuid" 500 (same posture as src/applications/routes.ts's UUID_PATTERN).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function badRequest(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(400).send({ error, message });
}

/**
 * Is the "save this answer for future applications" checkbox offered on
 * this question at all (ticket `0974a0b`, child of Nicole's saved-answers
 * decision `d27018f`)? THE ONE PLACE THIS IS DECIDED -- both read paths
 * below (the paused-jobs list and the answers route's echo) go through
 * `toQuestionResponse`, which calls this, so the web never has to compose
 * this rule itself out of several fields.
 *
 * SUPPRESSED ON ATTESTATIONS AND STRUCTURAL PAUSES, BEFORE THE CLASSIFIER
 * EVER RUNS -- Nicole scoped saving to general questions and excluded
 * attestations explicitly (`a4fd1a7` settled that ApplyBot will never tick
 * one), and a structural pause has no question text of the form's own to
 * classify at all (see `ApplyBotPausedQuestionResponse.structural`'s own
 * comment). Checked first so a structural/attestation row never even builds
 * the synthetic control below.
 *
 * OTHERWISE, `classifyQuestionReuse`'s OWN `reusableAcrossEmployers` FIELD
 * DECIDES IT -- never a comparison against `verdict` written here. That
 * field is deliberately redundant with `verdict` so a caller cannot
 * mistake `undecided` for offering the checkbox; see reuse.ts's own
 * comment on why `verdict !== "company_specific"` is the wrong test.
 *
 * THE SYNTHETIC CONTROL. `classifyQuestionReuse` was designed against the
 * field-inventory shape fields/plan.ts builds while reading a live form,
 * but by the time a question reaches THIS route it has already been
 * flattened to an `applybot_job_questions` row (ticket b1f1a40) --
 * `questionText`/`controlKind`/`multiline`, no live DOM control in sight.
 * Reconstructing a control here rather than persisting a verdict column
 * keeps the classification a live read of the CURRENT employer name (a
 * company row's name can change after the question was asked) and needs no
 * migration: of every member of `ControlKind` (fields/types.ts),
 * `classifyQuestionReuse` only ever treats `"textarea"` specially
 * (fields/reuse.ts's `FREE_PROSE_CONTROL_KINDS`), which is exactly what
 * `multiline` already records.
 *
 * ONLY `kind` AND `visibleLabel` ARE CONSTRUCTED -- review fix (`opus`, F3,
 * ticket `0974a0b`). An earlier version of this function also invented a
 * `controlId` and a hardcoded `required: false` because `classifyQuestionReuse`
 * took the full `InventoryControl` and the type demanded them; nothing ever
 * read either, which mutation confirmed by flipping `required` to `true`
 * and watching the whole suite stay green. `classifyQuestionReuse`'s
 * parameter is now narrowed to `Pick<InventoryControl, "visibleLabel" |
 * "kind">` for exactly that reason, so this object can supply only what the
 * persisted row actually has an honest answer for -- no field here is a
 * fabricated placeholder the compiler merely tolerates.
 */
function offerSaveForFutureApplications(
  question: ApplyJobQuestion,
  employerName: string | null,
): boolean {
  if (isAttestationPauseQuestion(question)) return false;
  if (isStructuralPauseQuestion(question)) return false;
  // Ticket 0974a0b, beyond the ticket's own named suppressions: a `file`
  // question has no typed-or-chosen answer on this card at all
  // (QuestionField's own `file` branch renders a plain "attach this
  // yourself" notice, with no draft state and no `onChange` wired to it),
  // so "save this answer" has nothing to attach to. Classifying its LABEL
  // text for reuse regardless would have offered a checked-by-default
  // checkbox next to a control nothing here ever writes an answer into.
  if (question.controlKind === "file") return false;
  const classification = classifyQuestionReuse(
    {
      kind: question.multiline ? "textarea" : "text",
      visibleLabel: question.questionText,
    },
    employerName,
  );
  return classification.reusableAcrossEmployers;
}

function toQuestionResponse(
  question: ApplyJobQuestion,
  employerName: string | null,
): ApplyBotPausedQuestionResponse {
  return {
    id: question.id,
    ordinal: question.ordinal,
    questionText: question.questionText,
    controlKind: question.controlKind,
    options: question.options,
    // Computed from the row's own `kind` column (ticket fa0a422), not
    // from `options` -- see isStructuralPauseQuestion's own comment.
    structural: isStructuralPauseQuestion(question),
    // Likewise from `kind` (ticket 439cdbb). Computed HERE, in the one
    // response mapper both read paths go through -- the paused-jobs list
    // AND the answers route's echo (`toQuestionResponse` is called from
    // both) -- rather than joined from the plan, which the answers route
    // does not load and which is nullable besides.
    attestation: isAttestationPauseQuestion(question),
    // Ticket 0974a0b: same posture as `attestation`/`structural` above --
    // computed here, in the one mapper both read paths share, rather than
    // left for the web to re-derive from `classifyQuestionReuse` plus the
    // two suppression rules itself.
    offerSaveForFutureApplications: offerSaveForFutureApplications(question, employerName),
    // Ticket 5911aec: straight off the row -- `null`/`false` for anything
    // but a `text` question that carried them (jobs.ts's mapQuestionRow).
    maxLength: question.maxLength,
    multiline: question.multiline,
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
  const [questions, plan, employerName] = await Promise.all([
    listApplyJobQuestions(job.userId, job.id),
    findApplyJobPlan(job.id),
    // Ticket 0974a0b: NOT already plumbed here -- measured, not assumed;
    // see that ticket's own note for the positive control. One lookup per
    // job, reused for every question on it.
    findCompanyNameForApplication(job.applicationId),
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
    questions: questions.map((question) => toQuestionResponse(question, employerName)),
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
 * answer matching one of that question's own option values, say) -- that
 * would mean fetching each question's metadata before writing just to
 * police a shape mismatch here, on the write path.
 *
 * ANSWERS ARE READ BACK NOW (ticket 551ddf0): `buildFillPlan`'s
 * `consumePriorAnswer` (`apps/api/src/applybot/fields/plan.ts`) matches a
 * prior answer to a question on the next planning pass by exact label, and
 * hands what it finds to `answeredFillValue`, which resolves it against
 * that control AS IT IS NOW -- the form's current option list for a
 * `choice`-shaped control, this product's own yes/no words for a boolean
 * one. A stored answer `answeredFillValue` cannot place lands on `null`,
 * and `consumePriorAnswer` reads that as "leave it `unanswered`" rather
 * than filling anything -- so a required control asks again, and an
 * optional one is skipped as `unclaimed_optional`. Either way NOTHING is
 * filled from an answer the control cannot carry, which is what
 * still makes the write path's looseness here safe to leave alone:
 * tightening this function would be duplicating a check the read path
 * already makes on every fill, not closing a gap that is open today. What
 * this DOES guard against is garbage that could never be a faithful
 * answer to anything: objects, numbers, booleans, and blank strings.
 */
function isWellFormedAnswer(value: unknown): value is string | string[] {
  if (typeof value === "string") return value.trim().length > 0;
  return isNonEmptyStringArray(value);
}

/**
 * Ticket 0974a0b: returns `ApplyJobQuestionAnswerInput[]` -- jobs.ts's
 * write-side type -- rather than the wire type `ApplyBotAnswerInput`, so
 * that what crosses into the database layer is the shape that layer
 * declares rather than whatever the wire happens to carry.
 *
 * TICKET 6aff263 READS `saveForFutureApplications` NOW. `0974a0b` parsed
 * it only to reject a non-boolean and then discarded the value, because
 * nothing persisted it; this ticket is the persistence, so the parsed
 * boolean is carried through to `answerApplyJobQuestions` and becomes the
 * consent record authorising that answer to reach a different employer's
 * form. The validation below is unchanged and is what makes this safe to
 * read: a payload that omitted the field, or sent `"maybe"`, is a 400
 * rather than a consent record that is not a boolean.
 */
function parseAnswers(
  body: unknown,
): { ok: true; value: ApplyJobQuestionAnswerInput[] } | { ok: false; message: string } {
  if (body === null || typeof body !== "object" || !("answers" in body)) {
    return { ok: false, message: "body must be { answers: [...] }." };
  }
  const answers = (body as ApplyBotAnswerQuestionsRequest).answers;
  if (!Array.isArray(answers) || answers.length === 0) {
    return { ok: false, message: "answers must be a non-empty array." };
  }
  const parsed: ApplyJobQuestionAnswerInput[] = [];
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
    // Review fix (opus, F4, ticket 0974a0b): `ApplyBotAnswerInput.
    // saveForFutureApplications` is declared a required `boolean` on the
    // wire and was validated NOWHERE -- a request omitting it, or sending
    // `"maybe"`/`null`/`{}`, was accepted silently, because this function
    // discards the field today (persisting it is `6aff263`'s job). Harmless
    // while nothing reads it back; not harmless once `6aff263` starts
    // reading it as the consent record authorising cross-employer reuse.
    // So: reject a non-boolean here. `0974a0b` also DISCARDED the value
    // after checking it, because nothing persisted it yet; ticket 6aff263
    // carries it through to `answerApplyJobQuestions` instead, and this
    // check is what that persistence stands on.
    //
    // THIS CHECK RUNS LAST, AND THAT ORDERING IS ITSELF A HAZARD -- caught
    // by the opus re-review, which is why it is written down here and not
    // only in a git-bug comment. CORRECTED the same night: the first
    // version of this comment said a check "placed before the behaviour a
    // test is exercising" un-pins older payloads -- backwards, and
    // measured to be backwards. This check runs AFTER every guard above it
    // (the questionId-uuid check, `isWellFormedAnswer`) and every guard
    // earlier in this route (the `jobId` `UUID_PATTERN` guard), and it
    // returns the SAME 400 status as every one of them. That is what makes
    // it dangerous: deleting one of those earlier guards does not flip a
    // malformed-input test's response to 200/404 where it would be caught
    // loudly -- this check still fires on the same payload and returns the
    // identical 400, so the test stays green and the deletion is masked.
    // `test/applybot-questions-ui.test.ts` had exactly three rows un-pinned
    // this way until it was repaired to supply
    // `saveForFutureApplications: true` on every payload those rows
    // exercise -- confirmed by mutation, not assumed: with each of those
    // three guards deleted and the repair NOT yet applied, the row named
    // for that guard still passed. So the rule is not about where a new
    // check sits relative to the behaviour under test -- it is that ANY
    // check returning the same status as an existing one can mask that
    // other check's deletion, whichever order they run in. The payloads to
    // repair are every older one that can now trip the new check too, not
    // only the ones a given change happens to touch.
    if (
      typeof (entry as { saveForFutureApplications?: unknown }).saveForFutureApplications !==
      "boolean"
    ) {
      return {
        ok: false,
        message: "each answer's `saveForFutureApplications` must be a boolean.",
      };
    }
    parsed.push({
      questionId: (entry as { questionId: string }).questionId,
      answer,
      // Read, not invented: the check immediately above has established
      // this is a boolean, which is the whole reason that check exists.
      saveForFutureApplications: (entry as { saveForFutureApplications: boolean })
        .saveForFutureApplications,
    });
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

  /**
   * This user's own queue depth (ticket b3235ef, child #7) -- what the
   * dashboard's calm queue display shows, and what drives the "busy"
   * global-vs-per-application button label (see
   * getApplyBotQueueStatusForUser's own doc comment in jobs.ts for the
   * exact definition and why `needs_human` jobs are not counted here).
   */
  app.get("/applybot/jobs/queue", { preHandler: [requireSession] }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;
    const summary = await getApplyBotQueueStatusForUser(user.id);
    const response: ApplyBotQueueStatusResponse = summary;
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

      // Ticket b26ada9: NO separate pre-write ownership/status lookup any
      // more -- there used to be one (findApplyJob, null/ownership only),
      // and it is exactly what let this route answer 200 for a job that
      // had moved on: findApplyJob has no status predicate, so a
      // cancelled/succeeded/failed/already-resumed job still passed it,
      // and the write's own return count was then discarded, so nothing
      // ever caught the zero.
      //
      // answerApplyJobQuestions' UPDATE already carries user_id AND
      // status='needs_human' AND phase=ANY(PRE_SUBMIT_PHASES) in its own
      // WHERE clause (see that function's doc comment) -- the same
      // "predicate is the whole function" shape resumeApplyJob and
      // abandonApplyJob use, and for the same reason: deciding the
      // outcome from the one write's actual row count is immune to a
      // pre-check going stale between the read and the write. So this
      // route now reads that count instead of discarding it: zero means
      // either "not yours", "does not exist", or "not currently
      // answerable" -- deliberately one outcome, same posture as
      // ResumeApplyJobOutcome/AbandonApplyJobOutcome, so a stranger's job
      // id is 404-indistinguishable from one that simply isn't paused any
      // more.
      const answeredCount = await answerApplyJobQuestions(user.id, jobId, parsed.value);
      if (answeredCount === 0) {
        return reply.code(404).send({ error: "job_not_answerable" });
      }

      // Ticket 0974a0b: the write above already confirmed this job is the
      // caller's own, so the post-write read here needs no ownership check
      // of its own -- `findApplyJob` is unscoped by user for exactly that
      // reason (see its own comment). `job` is never null in practice (the
      // write just touched rows under this job_id), but a null here falls
      // back to an unknown employer -- `offerSaveForFutureApplications`'s
      // `undecided` path -- rather than throwing on an echo of a write that
      // already succeeded.
      const job = await findApplyJob(jobId);
      const employerName =
        job === null ? null : await findCompanyNameForApplication(job.applicationId);
      const questions = await listApplyJobQuestions(user.id, jobId);
      const response: ApplyBotAnswerQuestionsResponse = {
        questions: questions.map((question) => toQuestionResponse(question, employerName)),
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

  /**
   * Abandon (ticket 5774682): ends a structural pause -- a multi-page form,
   * an unresolvable submit control -- that Resume can never actually
   * resolve, since re-planning the same form reaches the same pause every
   * time. A thin wrapper over jobs.ts's abandonApplyJob; see that function
   * for the predicate (identical in shape to resumeApplyJob's) and for why
   * it is refused for `running` and for any post-submit-boundary job.
   *
   * 404, not 403, for both "not yours" and "not in an abandonable state" --
   * same composite-ownership, indistinguishable-from-not-found posture
   * every route in this file uses. `abandonApplyJob`'s WHERE clause already
   * makes the ownership check and the state check inseparable (a stranger's
   * job and a running job are both just zero rows back), so there is
   * nothing here for this handler to get wrong independently of that
   * query -- which is also why the acceptance criteria mutate THAT
   * predicate, not this handler, to prove the guard is real.
   */
  app.post<{ Params: { jobId: string } }>(
    "/applybot/jobs/:jobId/abandon",
    { preHandler: [requireSession] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const { jobId } = request.params;
      if (!UUID_PATTERN.test(jobId)) {
        return badRequest(reply, "invalid_job_id", "jobId must be a uuid.");
      }
      const outcome = await abandonApplyJob(user.id, jobId);
      if (outcome.kind === "not-abandonable") {
        return reply.code(404).send({ error: "job_not_abandonable" });
      }
      const response: ApplyBotAbandonResponse = { status: "abandoned" };
      return response;
    },
  );

  // ------------------------------------------------------------------
  // WATCHING THE PAGE APPLYBOT IS HOLDING OPEN (ticket f2c6c46, step 2).
  //
  // THE AUTHORISATION FOR BOTH ROUTES IS HERE AND NOWHERE ELSE THAT
  // MATTERS. `requireSession` says who is asking; `user.id` -- read off the
  // request the guard populated, never off the query string or the path --
  // is the only user id that reaches the worker. There is deliberately no
  // `:jobId` in either URL: a job id in the path would be a thing to tamper
  // with, and there is nothing it could buy, since at most one session can
  // be held for a user at a time.
  //
  // AND THERE IS NO SECOND OPINION ON IDENTITY ANYWHERE, so these two lines
  // are load-bearing on their own -- corrected by this ticket's review,
  // which found the claim that stood here ("the worker then re-checks the id
  // against its own registry, so a scoping mistake here does not leak frames
  // on its own") to be FALSE. The worker checks that the id it is given OWNS
  // a held session; it cannot check that the id IS the caller, because it
  // has no session table. So passing a client-supplied id from here would
  // leak another user's frames and nothing downstream would catch it -- which
  // is precisely what mutants M2 and M3 do, and why they are in the
  // acceptance criteria.
  //
  // WHAT THE FRAMES ARE: her name, her address and her typed answers,
  // rendered on a real employer's page. That is why the scoping is asserted
  // by a test that runs a SECOND user against a live held session, and why
  // that test's mutants rewrite exactly these two lines.
  // ------------------------------------------------------------------

  /**
   * Is ApplyBot holding a filled page open for me, and for how much longer?
   *
   * Polled by the dashboard, which is why `lookupHeldSession` carries a short
   * timeout and why an unreachable worker is an ORDINARY 200 with
   * `workerReachable: false` rather than a 503: "ApplyBot is not running" is
   * an answer to this question, not a failure to answer it.
   */
  app.get("/applybot/held-session", { preHandler: [requireSession] }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;
    const lookup = await lookupHeldSession(user.id);
    const response: ApplyBotHeldSessionResponse = {
      workerReachable: lookup.reachable,
      held:
        lookup.held === null
          ? null
          : {
              jobId: lookup.held.jobId,
              applicationId: lookup.held.applicationId,
              heldAt: new Date(lookup.held.heldAt).toISOString(),
              expiresAt: new Date(lookup.held.expiresAt).toISOString(),
              url: lookup.held.url,
              title: lookup.held.title,
            },
    };
    return response;
  });

  /**
   * The frames themselves: a `text/event-stream` proxied straight through
   * from the worker, one `frame` event per real repaint of the page.
   *
   * A PROXY AND NOT A RE-ENCODER. The worker's body is piped to the client
   * untouched, so nothing here parses, buffers or re-frames her page: the
   * back-pressure chain runs from her browser's socket, through this pipe,
   * through the worker's response, to the CDP frame acknowledgement that
   * Chromium waits on before painting the next one. Decoding the stream in
   * this process would break that chain and put her frames in this heap for
   * no reason.
   *
   * SHE LOOKED AWAY -> THE SCREENCAST STOPS, and this is the whole mechanism:
   * closing the view closes this request, which aborts the upstream fetch,
   * which closes the worker's response, which stops the screencast. There is
   * no "stop" message and nothing to remember to send.
   */
  /**
   * SHE PRESSES SUBMIT (ticket 35b79cd, step 3 of the four Nicole approved
   * on 2027-01-01). The one route in this app that crosses the submit
   * boundary, and the only way a held page can ever be submitted.
   *
   * THE CLICK IS HERS AND NOTHING ELSE CAN ASK FOR IT. Read the chain, it is
   * short: this route requires her session cookie, sends the worker only
   * `user.id`, and the worker presses Submit only on the session that id
   * OWNS. There is no schedule, no retry, no "submit it if the TTL is about
   * to run out" and no other caller of
   * `HeldPageReader.submitOnUserRequest()` anywhere -- which is the whole
   * point, because the reason she is the one pressing it is that three real
   * applications were burned by a submit-time bot check that a human can
   * satisfy and ApplyBot cannot (ticket af267d5).
   *
   * NO BODY, NO PARAMETERS, NO COORDINATES. There is nothing for a caller
   * to supply: the control was resolved by `plan` before the page was held,
   * and re-verified before the press (see submission/submit-control.ts).
   * And no `:jobId` in the path, for the same reason the other two routes
   * have none -- at most one session can be held per user, so a job id
   * would be a thing to tamper with that buys nothing.
   *
   * IT WAITS for the employer's answer rather than returning 202, because
   * the next thing she is owed after pressing the one irreversible button
   * in this product is what happened. See `submitHeldSession`'s timeout for
   * the bound, and for why a timeout here means "read the row" rather than
   * "nothing happened".
   *
   * **EVERY ANSWER IS A 200**, including the refusals. The question "what
   * did my press do?" was answered in each case; a 4xx would make the
   * dashboard's error branch responsible for five different sentences, four
   * of which are ordinary outcomes. The one exception is the 503 below,
   * which really is a failure to answer at all.
   */
  app.post(
    "/applybot/held-session/submit",
    { preHandler: [requireSession] },
    async (request, reply) => {
      // CSRF, DEFENCE IN DEPTH -- the same three lines
      // `POST /auth/google/disconnect` already carries, on the one route in
      // this product that cannot be undone. The session cookie is
      // `SameSite=Lax` (../auth/config.ts), so a browser will not attach it
      // to a cross-site POST at all and that is already the defence; this
      // costs one header comparison against that reasoning being wrong
      // somewhere, and leaves clients that send no such header alone.
      // Added on this ticket's review, which noted that the irreversible
      // route had less of this than the reversible one did.
      if (request.headers["sec-fetch-site"] === "cross-site") {
        return reply
          .code(403)
          .send({ error: "cross_site_blocked", message: "This action must start from this site." });
      }
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const result = await submitHeldSession(user.id);
      if (!result.reachable) {
        // The worker is gone, or did not answer inside the bound. NOT reported
        // as "nothing was sent": a press that crossed the boundary runs to its
        // verdict in the worker whatever happens to this connection, and the
        // row is where that lands. §5.4's rule applies to this sentence as
        // much as to the row's.
        return reply.code(503).send({
          error: "worker_unreachable",
          message:
            "ApplyBot did not answer. If the page was still open, check this application's own row before pressing Submit again -- ApplyBot will not press it twice.",
        });
      }
      const response: ApplyBotHeldSessionSubmitResponse =
        result.outcome === null
          ? {
              outcome: "gone",
              reason:
                "ApplyBot is not holding that page open any more, so nothing was sent to the employer. Run it again when you are ready to press Submit.",
            }
          : result.outcome.kind === "submitted"
            ? { outcome: "submitted", reason: null }
            : result.outcome.kind === "already-pressed"
              ? { outcome: "already_pressed", reason: null }
              : {
                  outcome: result.outcome.kind === "refused" ? "refused" : "unresolved",
                  reason: result.outcome.reason,
                };
      return response;
    },
  );

  app.get(
    "/applybot/held-session/stream",
    { preHandler: [requireSession] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const abort = new AbortController();
      // `request.raw` and not `reply`: this has to fire when the SOCKET goes,
      // which is what a closed tab or a closed dialog looks like from here.
      request.raw.on("close", () => abort.abort());

      const upstream = await openHeldSessionScreencast(user.id, abort.signal);
      if (!upstream.ok) {
        abort.abort();
        return upstream.status === 404
          ? reply.code(404).send({ error: "no_held_session" })
          : reply
              .code(503)
              .send({ error: "worker_unreachable", message: "ApplyBot is not running right now." });
      }

      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      // Fastify must not also try to send a response: from here the socket is
      // ours until the stream ends.
      reply.hijack();

      try {
        await pipeline(
          Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream<Uint8Array>),
          reply.raw,
        );
      } catch {
        // The viewer went away mid-stream, or the worker did. Both are normal
        // endings for an event stream, and both have already stopped the
        // screencast by closing their end of it.
      } finally {
        // REDUNDANT BY MEASUREMENT, and kept anyway. A mutation that deletes
        // just this line survives the whole suite: `pipeline` destroys its
        // source when its destination dies, which cancels the web stream and
        // closes the fetch, and the `close` handler above covers the case
        // where there is no pipeline yet. It stays because a `finally` that
        // ends the socket but leaves its own AbortController un-aborted is a
        // trap for the next person to add an await in here.
        abort.abort();
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    },
  );
}
