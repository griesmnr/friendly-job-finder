import type { SubmissionMode } from "@friendly-job-finder/shared";
import {
  DEFAULT_APPLICATION_PREFERENCES,
  MAX_ANNUAL_SALARY_USD,
} from "../../application-preferences/routes.js";
import {
  findApplicationPreferences,
  findPostedSalaryRangeForApplication,
  findResumeFileForUser,
  findVoluntaryDisclosures,
  listResumeScoresForApplications,
  listResumesForUser,
} from "../../db/queries.js";
import type { FieldMapper } from "../fields/mapper.js";
import type { ClaimedApplyJob } from "../jobs.js";
import { createFillStep } from "./fill.js";
import { createPlanStep } from "./plan.js";
import { recordApplyJobPlan } from "./store.js";
import type {
  ApplyBotFillOutcome,
  ApplyBotSubmission,
  PreparedApplication,
  ResumeChoice,
  StoredAnswers,
  SubmissionDependencies,
  SubmissionPage,
} from "./types.js";

/**
 * WHERE §5.5'S UNION IS DECIDED (ticket af70329, child #5).
 *
 * One function, one `if`, and the user's own setting on the left of it:
 *
 *   prep_only          -> { plan }
 *   submit_on_behalf   -> { plan, fill, submit }
 *
 * The object a `prep_only` job's worker receives has ONE property. Not a
 * `fill` that returns early, not a `submit` that throws -- no property.
 * That is what makes design §5.5's claim checkable rather than asserted:
 *
 *   "a bug in the fill code cannot leak a prep-only user's PII into an
 *   employer's page, and a bug in the submit code cannot submit a
 *   prep-only user's application. Neither function is present to be
 *   called."
 *
 * And `submit` IS NOT IMPLEMENTED HERE. Child #8 owns it (design §5.2,
 * §5.4), so it arrives as a required argument: without one, this factory
 * cannot build the second shape at all, whatever a user's setting says.
 * Production passes none today, which is the strongest possible statement
 * of "ApplyBot cannot submit an application yet" -- stronger than the
 * destination policy, which only says it will not.
 */

/** The step child #8 fills in. Typed here so the union has a shape to hold. */
export type SubmitStep = (
  page: SubmissionPage,
  job: ClaimedApplyJob,
  prepared: PreparedApplication,
) => Promise<void>;

export interface ApplyBotSubmissionFactoryOptions {
  deps: SubmissionDependencies;
  /** The user's stored `submission_mode`, read per job. */
  loadSubmissionMode(userId: string): Promise<SubmissionMode>;
  /**
   * Child #8's irreversible step. ABSENT IN PRODUCTION TODAY, and while it
   * is absent no capability this factory builds has a `submit` -- or a
   * `fill`, since filling a form nothing can submit is the exposure §5.0
   * exists to prevent.
   */
  submit?: SubmitStep;
}

/**
 * Builds ONE job's capability. A function of the job rather than of the
 * worker, because `submission_mode` is per user and a worker serves many:
 * a per-worker capability would have to decide the question once, for
 * everyone, at startup.
 */
export function createApplyBotSubmissionFor(
  options: ApplyBotSubmissionFactoryOptions,
): (job: ClaimedApplyJob) => Promise<ApplyBotSubmission<PreparedApplication>> {
  const { deps, loadSubmissionMode, submit } = options;

  return async function submissionFor(
    job: ClaimedApplyJob,
  ): Promise<ApplyBotSubmission<PreparedApplication>> {
    const submissionMode = await loadSubmissionMode(job.userId);
    const canFill = submissionMode === "submit_on_behalf" && submit !== undefined;
    const plan = createPlanStep({
      deps,
      submissionMode,
      fillCapability: canFill ? "present" : "absent",
    });

    if (!canFill || submit === undefined) {
      // THE WHOLE TICKET, IN ONE OBJECT LITERAL. One property.
      return { plan };
    }

    const fill: (
      page: SubmissionPage,
      job: ClaimedApplyJob,
      prepared: PreparedApplication,
    ) => Promise<ApplyBotFillOutcome> = createFillStep({ deps });
    return { plan, fill, submit };
  };
}

/**
 * Production's dependencies: the user's own database rows, and layer 4's
 * injected call site.
 *
 * Everything that reads user data is HERE rather than inside `plan`/`fill`,
 * so the one question a reviewer has to answer about those two modules --
 * "what does this reach for?" -- is answered by their argument list.
 */
export function buildSubmissionDependencies(options: {
  fieldMapper: FieldMapper;
}): SubmissionDependencies {
  return {
    fieldMapper: options.fieldMapper,
    // 5284798 (consolidating this into packages/shared) is still open, so
    // this is IMPORTED from the module that validates the very fields the
    // plan reads -- `fixedSalaryAskUsd` and `minAnnualSalaryUsd` -- rather
    // than copied. fields/plan.ts takes it as a required parameter for
    // exactly this reason.
    maxAnnualSalaryUsd: MAX_ANNUAL_SALARY_USD,
    async loadAnswers(userId: string): Promise<StoredAnswers> {
      const [preferences, disclosures] = await Promise.all([
        findApplicationPreferences(userId),
        findVoluntaryDisclosures(userId),
      ]);
      return {
        // A user who has never saved preferences still gets a plan: it is a
        // dry run that tells them what the form asks, which is exactly what
        // §7.2 says `prep_only` is for. Every answer is null, so every
        // required control asks -- the honest result, not a degraded one.
        preferences: preferences ?? DEFAULT_APPLICATION_PREFERENCES,
        disclosures,
      };
    },
    chooseResume,
    async loadResumeFile(userId: string, resumeId: string) {
      // The CONTENT TYPE comes from the resume row, not from the plan's
      // copy of it: a user can replace a resume between `plan` and `fill`,
      // and setInputFiles must describe the bytes it is actually sending.
      const [file, resumes] = await Promise.all([
        findResumeFileForUser(userId, resumeId),
        listResumesForUser(userId),
      ]);
      if (file === null) return null;
      const row = resumes.find((resume) => resume.id === resumeId);
      if (row === undefined) return null;
      return { fileName: file.fileName, contentType: row.contentType, bytes: file.fileBytes };
    },
    // DESIGN §4.4's POSTING-RELATIVE ROWS, WIRED (ticket `13990ad`, merged).
    //
    // Three of `a2830b9`'s four salary answers are range-relative, and
    // until `13990ad` stored `application_postings.salary_range_min/max`
    // there was nothing for them to be relative TO -- so `buildFillPlan`
    // answered `salary_no_posting_range` for every one of them, always.
    // This line is what makes those three rows reachable for the first
    // time, and `findPostedSalaryRangeForApplication` is the only reader:
    // it owns the NULL-half, non-USD and `numeric`-as-string handling, so
    // nothing about a stored range is re-interpreted here.
    postedSalaryRange: findPostedSalaryRangeForApplication,
    recordPlan: recordApplyJobPlan,
  };
}

/**
 * DESIGN §8's SEAM, with design §8's placeholder behaviour -- "deliberately
 * the pause-shaped option `a98738f` itself lists as candidate 5":
 *
 *   exactly one resume            -> use it
 *   more than one                 -> ask, surfacing the match scores
 *   none                          -> nothing to attach; the plan asks only
 *                                    if the form needs one (§6.6)
 *
 * `resumeUploadConsent` is NOT read here. It gates the ATTACHMENT and
 * fields/plan.ts owns that gate (§4.1's row); choosing which resume a plan
 * would send is a different question, and a user who later grants consent
 * should not find that the plan was built as though they had no resume.
 */
export async function chooseResume(userId: string, applicationId: string): Promise<ResumeChoice> {
  const resumes = await listResumesForUser(userId);
  if (resumes.length === 0) return { kind: "none" };
  if (resumes.length === 1) {
    const only = resumes[0];
    return {
      kind: "chosen",
      resume: { resumeId: only.id, fileName: only.fileName, contentType: only.contentType },
    };
  }
  const scores = (await listResumeScoresForApplications(userId, [applicationId])).get(
    applicationId,
  );
  return {
    kind: "ask",
    question: {
      questionText: "Which resume should ApplyBot send with this application?",
      controlKind: "choice",
      // A FIELD question (ticket fa0a422): the user genuinely answers
      // this -- which resume to send -- unlike the structural notices in
      // submission/plan.ts's submitRefusalQuestion. A real, non-empty
      // option list already makes this read as `field` under the old
      // `options.length === 0` convention too; `kind` just says so
      // directly now.
      kind: "field",
      options: resumes.map((resume) => {
        const score = scores?.find((entry) => entry.resumeId === resume.id)?.matchScore ?? null;
        return {
          value: resume.id,
          // The match score is in the LABEL because that is what §8 asks
          // for ("surfacing the per-resume match scores") and the question
          // row's options are `{value, label}` pairs; a resume that has not
          // been scored against this job simply does not carry one.
          label: score === null ? resume.name : `${resume.name} (match ${score})`,
        };
      }),
    },
  };
}

export * from "./fill.js";
export * from "./plan.js";
export * from "./store.js";
export * from "./submit-control.js";
export * from "./types.js";
