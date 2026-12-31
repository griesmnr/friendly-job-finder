import { MAX_ANNUAL_SALARY_USD, type SubmissionMode } from "@friendly-job-finder/shared";
import { DEFAULT_APPLICATION_PREFERENCES } from "../../application-preferences/routes.js";
import {
  findApplicationPreferences,
  findCurrentTailoredResumeForUser,
  findPostedSalaryRangeForApplication,
  findResumeFileForUser,
  findVoluntaryDisclosures,
  listResumeScoresForApplications,
  listResumesForUser,
} from "../../db/queries.js";
import type { FieldMapper } from "../fields/mapper.js";
import { type ClaimedApplyJob, RESUME_CHOICE_QUESTION_TEXT } from "../jobs.js";
import { createFillStep } from "./fill.js";
import { type PlanStepOptions, createPlanStep } from "./plan.js";
import { recordApplyJobPlan, recordApplyJobSubmitObservation } from "./store.js";
import { createSubmitStep } from "./submit.js";
import type {
  ApplyBotFillOutcome,
  ApplyBotSubmission,
  ApplyBotUserPresence,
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
 * `submit` ARRIVES AS AN ARGUMENT, and until ticket 98c9697 (child #8)
 * production passed none -- which was the strongest possible statement of
 * "ApplyBot cannot submit an application yet", stronger than the
 * destination policy, which only says it will not. **Child #8 implemented
 * it and production now passes one** (./submit.ts, scripts/applybot-
 * worker.ts), so that structural statement is gone on purpose and what
 * keeps ApplyBot from sending anything to anyone is the thing that was
 * always meant to: `AUTOMATE_ALLOWLIST` is empty, every destination is
 * `prepare_only`, and a test pins it that way (../ats/policy.ts).
 *
 * The argument stays optional rather than becoming a hardcoded import, and
 * that is not vestigial: it is what lets a test build a `{ plan }`
 * capability for a `submit_on_behalf` user and assert the union's shape
 * directly, and what keeps "which code can submit" answerable by reading
 * one construction site instead of a module graph.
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
   * The irreversible step (./submit.ts). While it is ABSENT no capability
   * this factory builds has a `submit` -- or a `fill`, since filling a form
   * nothing can submit is the exposure §5.0 exists to prevent.
   */
  submit?: SubmitStep;
  /**
   * TEST-ONLY. Passed through to `plan`; production passes none. See
   * ../ats/read.ts's `DestinationPolicyFn`.
   */
  destinationPolicy?: PlanStepOptions["destinationPolicy"];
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
    // READ PER JOB, like the mode, and for the same reason: whether the
    // user is watching is a fact about this run (Nicole, 2026-12-29 --
    // "Only when you're there"), not about the worker. It decides a
    // PERMISSION inside `plan` and deliberately not the capability's shape:
    // the shape is §5.5's union and belongs to the user's own setting, and
    // folding a per-run fact into it would make `Object.keys(capability)`
    // mean two different things. See `userPresence` in ./types.ts.
    const userPresence: ApplyBotUserPresence = await deps.userPresence(job);
    const plan = createPlanStep({
      deps,
      submissionMode,
      fillCapability: canFill ? "present" : "absent",
      userPresence,
      destinationPolicy: options.destinationPolicy,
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
    // Ticket 5284798 consolidated this into packages/shared -- imported
    // from there, not copied. fields/plan.ts still takes it as a required
    // parameter rather than importing it directly itself, so that nothing
    // in that file can quietly invent its own value; see its own comment.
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
    recordSubmitObservation: recordApplyJobSubmitObservation,
    /**
     * NICOLE, 2026-12-29: "Only when you're there." A CONSTANT, AND SAID
     * OUT LOUD RATHER THAN OMITTED.
     *
     * There is no presence signal in this system yet -- `claimNextApplyJob`
     * returns a job's id, user, application, lease, attempt and URL, and
     * nothing about whether anyone is looking at a screen -- so the honest
     * value for a job drained from the unattended queue is `"absent"`, and
     * the honest consequence is that the fill phase never starts there.
     * That is her decision implemented rather than merely recorded, and it
     * is the fail-closed direction: a future ticket that adds a real signal
     * replaces this line, and until then nothing types.
     *
     * The natural future source is the RESUME path -- a user answering a
     * paused job's questions is, by construction, present -- but resuming
     * puts the row back on the queue (`resumeApplyJob`), where it is
     * claimed by a worker with no idea who asked for it. Carrying presence
     * across that hand-off needs a column and is a ticket, not a line.
     */
    async userPresence() {
      return "absent";
    },
  };
}

/**
 * DESIGN §8's SEAM. THE RULE WAS REWRITTEN 2026-12-29 (ticket 0c08b43).
 * What stood here until then was:
 *
 *   exactly one resume -> use it; more than one -> ask, surfacing the
 *   match scores; none -> nothing to attach
 *
 * and "resume" in it meant `resumes` only -- the user's BASE files. The one
 * document built for this posting, the application's current
 * `tailored_resumes` row, was never read at all, so it was invisible at the
 * single moment it is most useful. Nicole, 2026-12-29, on seeing ApplyBot's
 * first real question: "shouldn't we be offering my tailored resume also?"
 *
 * THE RULE NOW:
 *
 *   no base resumes             -> nothing to attach; the plan asks only if
 *                                  the form needs one (§6.6)
 *   no CURRENT tailored resume  -> exactly one base -> use it; more than one
 *                                  -> ask, surfacing the match scores, with
 *                                  the highest-scoring option marked as the
 *                                  recommendation (f895ad5; 0c08b43 shipped
 *                                  this branch unmarked)
 *   a current tailored resume   -> ALWAYS ask -- INCLUDING when there is
 *                                  exactly one base resume -- with the
 *                                  tailored file offered first and the
 *                                  highest-scoring option marked as the
 *                                  recommendation
 *
 * THE SINGLE-RESUME EARLY RETURN IS WHY THE THIRD LINE SAYS "INCLUDING".
 * It used to fire before anything tailored was considered, so a user with
 * one base resume was never asked and silently got the generic file --
 * which, under the highest-score rule below, is also the WRONG file whenever
 * the tailored one scores higher. "Exactly one resume" now means "exactly
 * one option", and a tailored attempt is an option.
 *
 * WHY `kind: "chosen"` IS STILL ALWAYS A BASE RESUME. An
 * `ApplyBotPlannedResumeChoice.resumeId` is consumed by `loadResumeFile`
 * (above), which reads the `resumes` table; handing it a
 * `tailored_resumes.id` would resolve to no file at all. ApplyBot therefore
 * never AUTO-attaches a tailored resume -- it offers it and waits for an
 * answer. Attaching the answered file is a later ticket's work (§4.3: there
 * is no answer bank yet, and nothing reads these answers back today), which
 * is also why a tailored option's value carries
 * `TAILORED_RESUME_OPTION_VALUE_PREFIX`: a future consumer that forgets the
 * two id spaces are different then gets an unparseable value rather than a
 * silent `findResumeFileForUser` miss.
 *
 * `resumeUploadConsent` is NOT read here. It gates the ATTACHMENT and
 * fields/plan.ts owns that gate (§4.1's row); choosing which resume a plan
 * would send is a different question, and a user who later grants consent
 * should not find that the plan was built as though they had no resume.
 */
export async function chooseResume(userId: string, applicationId: string): Promise<ResumeChoice> {
  const [resumes, tailored] = await Promise.all([
    listResumesForUser(userId),
    // The CURRENT attempt only (`is_current`), which is the same row the
    // dashboard offers to download. A superseded attempt is not a choice:
    // the user replaced it on purpose.
    findCurrentTailoredResumeForUser(userId, applicationId),
  ]);
  if (resumes.length === 0) {
    // Nothing to attach, and `tailored` cannot contradict that: a
    // `tailored_resumes` row references `resumes.id` ON DELETE CASCADE
    // (migration 1797800000000), so a user with no base resumes has no
    // tailored ones either. Returned before the scores query for the same
    // reason it always was -- there is nothing to score.
    return { kind: "none" };
  }
  if (tailored === null && resumes.length === 1) {
    // Today's early return, kept exactly where it was for the case it was
    // written for: one file, no tailored attempt, nothing to ask about.
    const only = resumes[0];
    return {
      kind: "chosen",
      resume: { resumeId: only.id, fileName: only.fileName, contentType: only.contentType },
    };
  }
  const scores = (await listResumeScoresForApplications(userId, [applicationId])).get(
    applicationId,
  );
  return resumeChoiceFor({ resumes, scores, tailored });
}

/**
 * Marks a `tailored_resumes.id` apart from a `resumes.id` in an option's
 * `value`. The two are both uuids and cannot collide, which is exactly the
 * hazard: a reader of a stored answer has no way to tell which table to look
 * in, and `findResumeFileForUser` would answer "no such resume" rather than
 * "wrong table". Prefixed, a consumer that has not been taught about
 * tailored resumes fails visibly instead.
 */
export const TAILORED_RESUME_OPTION_VALUE_PREFIX = "tailored:";

/*
 * RESUME_CHOICE_QUESTION_TEXT -- verbatim as the user reads it
 * (ApplyJobQuestionDraft.questionText) -- moved to ../jobs.ts by ticket
 * 6dbe783 and imported above. It is still THIS file that writes it (see
 * `askWith` below); the constant moved because the dashboard now has to
 * recognise the row again on the way back out
 * (`isNotYetActionableQuestion`), and two string literals agreeing is not
 * the same thing as one constant.
 */

/**
 * NICOLE'S PRE-SELECTION, AS FAR AS THE SERVER CAN EXPRESS IT (ticket
 * 0c08b43, her decision of 2026-12-29: pre-select whichever scores highest,
 * tailored or not).
 *
 * `ApplyJobQuestionOption` is `{value, label}` and nothing in the stored
 * question says which option starts selected, so the API cannot check a
 * radio button -- the dashboard renders every option unselected until the
 * user clicks one (apps/web's ApplyBotNeedsInputSection `QuestionField`).
 * What the server CAN do is say which one it would pick, in the one field
 * the user reads, and that is what this is. The label deliberately says
 * "recommended" rather than "pre-selected": claiming a selection the UI does
 * not make would be a label whose plain-English reading differs from its
 * behaviour, which is the most expensive mistake on this project's record.
 */
const RECOMMENDED_SUFFIX = " -- highest score, recommended";

/** Today's base-resume label, unchanged: a resume not scored against this
 * job simply does not carry a score (§8 asks for "the per-resume match
 * scores", and these are measured ones). */
function baseResumeLabel(name: string, measuredScore: number | null): string {
  return measuredScore === null ? name : `${name} (match ${measuredScore})`;
}

/**
 * THE LABEL THIS TICKET EXISTS FOR, and the honesty requirement that comes
 * with it.
 *
 * `offered_edits_ceiling_score`'s own column comment says: "Never compare it
 * with a measured score as if it were one -- except in ticket 0c08b43 ...
 * that consumer labels the number as a projection and states its own tie
 * rule, which is what makes the comparison deliberate rather than the bug
 * this sentence otherwise warns about." This function is the first half of
 * being that exception; `recommendedOptionValue` below is the second.
 *
 * So the number is called a PROJECTED match and never a match: it is the
 * score a document built from EVERY offered edit received, and the user
 * generally keeps a subset, so the file actually stored usually scores
 * lower.
 *
 * WHEN THERE IS NO PROJECTION the label says it was not RECORDED -- a
 * statement about our data, not about the document. All four of Nicole's
 * existing tailored resumes predate `6809999` and have nothing stored, so
 * this is the label she sees today, and the defect this ticket opened on was
 * precisely that the file built for the job read as the only unscored and
 * therefore worst-looking option. Provenance carries it instead: "Tailored
 * for this job" is a stronger recommendation than any number, and it is
 * first in the list.
 *
 * `fromName` is the base resume it was built from, so a user with several
 * can tell which one was tailored. Null only defensively -- the row's
 * `resume_id` is a NOT NULL foreign key into that same list -- in which case
 * the clause is dropped rather than rendered as "from null".
 */
function tailoredResumeLabel(fromName: string | null, ceilingScore: number | null): string {
  const provenance =
    fromName === null ? "Tailored for this job" : `Tailored for this job, from "${fromName}"`;
  return ceilingScore === null
    ? `${provenance} (projected match not recorded)`
    : `${provenance} (projected match ${ceilingScore})`;
}

interface RankableOption {
  value: string;
  label: string;
  /** Null means "there is no number" -- and a null never wins. See below. */
  score: number | null;
}

/**
 * HER RULE: highest score wins, tailored or not. Everything about it that is
 * deliberate rather than emergent:
 *
 * 1. A NULL SCORE CAN NEVER WIN, by construction: an option with no score is
 *    not a candidate at all, rather than a number that happens to compare
 *    badly. It is not coerced to 0 (which would make "unscored" mean "worst"
 *    -- and 0 is a score a resume can genuinely have) and not to Infinity,
 *    and nothing here does arithmetic on it. Recorded on the ticket as a
 *    named requirement: "A null must not sort as zero *or* as infinity by
 *    accident." When NO option carries a score -- entirely possible: an
 *    unscored tailored attempt plus base resumes that are unchecked for
 *    scoring -- there is no recommendation and nothing is marked. Saying
 *    nothing is the honest outcome; the user still sees every option and the
 *    provenance of the tailored one.
 *
 * 2. THE TIE RULE: a tie goes to the MEASURED score, i.e. to the base
 *    resume. `offeredEditsCeilingScore` is a CEILING over every offered edit
 *    and the stored file usually keeps a subset, so at the same number the
 *    base resume's score is the better-evidenced of the two: it describes
 *    the file that would actually be sent, while the ceiling describes a
 *    best case for a file that may not reach it. Breaking the tie the other
 *    way would quietly add to a number this project has already agreed not
 *    to adjust in either direction (migration 1799400000000: "do not quietly
 *    add a correction factor"). This is a stated preference between kinds of
 *    evidence -- not the accident of whichever option the loop reached
 *    first.
 *
 *    The mechanism is `>` (strictly greater) over an array whose base
 *    resumes come FIRST, so the first maximum wins: base beats tailored at
 *    equal scores, and base beats base in `listResumesForUser` order (newest
 *    upload first), which is the order the question lists them in. That
 *    ranking order is deliberately NOT the display order -- the tailored
 *    option displays first -- so the two are built separately below rather
 *    than one derived from the other.
 */
function recommendedOptionValue(rankingOrder: readonly RankableOption[]): string | null {
  let best: { value: string; score: number } | null = null;
  for (const option of rankingOrder) {
    const score = option.score;
    if (score === null) continue;
    if (best === null || score > best.score) best = { value: option.value, score };
  }
  return best === null ? null : best.value;
}

/**
 * The pure half of `chooseResume`: given the rows, decide. Separated so the
 * rule above can be exercised at every combination without a database, and
 * so the IO above reads as the queries it is.
 */
export function resumeChoiceFor(inputs: {
  /** `listResumesForUser` order (newest upload first). Never empty here. */
  resumes: readonly { id: string; name: string; fileName: string; contentType: string }[];
  /**
   * MEASURED per-resume scores for this application, or undefined when it
   * has none at all. Only resumes checked for scoring appear in it, so a
   * base resume legitimately has no score
   * (`listResumeScoresForApplications`).
   */
  scores: readonly { resumeId: string; matchScore: number | null }[] | undefined;
  /** The application's CURRENT tailored attempt, or null when it has none. */
  tailored: { id: string; resumeId: string; offeredEditsCeilingScore: number | null } | null;
}): ResumeChoice {
  const { resumes, scores, tailored } = inputs;
  const measuredScore = (resumeId: string): number | null =>
    scores?.find((entry) => entry.resumeId === resumeId)?.matchScore ?? null;

  const baseOptions: RankableOption[] = resumes.map((resume) => ({
    value: resume.id,
    label: baseResumeLabel(resume.name, measuredScore(resume.id)),
    score: measuredScore(resume.id),
  }));

  if (tailored === null) {
    // SUPERSEDED BY TICKET f895ad5, on Nicole's instruction: every resume
    // question gets a recommendation now, tailored or not -- her reason is
    // consistency, never wondering why one question is annotated and
    // another is not. `0c08b43` shipped this branch with nothing ever
    // marked (see the test named for that below); same options, same
    // labels, same order here -- only the recommendation suffix is new.
    return askWith(baseOptions, recommendedOptionValue(baseOptions));
  }

  const fromName = resumes.find((resume) => resume.id === tailored.resumeId)?.name ?? null;
  const tailoredOption: RankableOption = {
    value: `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${tailored.id}`,
    label: tailoredResumeLabel(fromName, tailored.offeredEditsCeilingScore),
    score: tailored.offeredEditsCeilingScore,
  };

  // RANKING ORDER: base resumes first, so `>` resolves a tie to the measured
  // score (recommendedOptionValue's rule 2).
  const recommended = recommendedOptionValue([...baseOptions, tailoredOption]);
  // DISPLAY ORDER: the tailored file FIRST, whatever it scores. It was built
  // for this posting, and burying an unscored projection at the bottom of a
  // score-sorted list is the defect this ticket opened on -- the option made
  // for the job reading as the afterthought. Position says "this one is
  // about this job"; the suffix says which one scores best. Those are
  // different claims and are allowed to point at different options.
  return askWith([tailoredOption, ...baseOptions], recommended);
}

function askWith(
  options: readonly RankableOption[],
  recommendedValue: string | null,
): ResumeChoice {
  return {
    kind: "ask",
    question: {
      questionText: RESUME_CHOICE_QUESTION_TEXT,
      controlKind: "choice",
      // A FIELD question (ticket fa0a422): the user genuinely answers
      // this -- which resume to send -- unlike the structural notices in
      // submission/plan.ts's submitRefusalQuestion. A real, non-empty
      // option list already makes this read as `field` under the old
      // `options.length === 0` convention too; `kind` just says so
      // directly now.
      kind: "field",
      options: options.map((option) => ({
        value: option.value,
        // The score is in the LABEL because that is what §8 asks for
        // ("surfacing the per-resume match scores") and the question row's
        // options are `{value, label}` pairs.
        label:
          recommendedValue !== null && option.value === recommendedValue
            ? `${option.label}${RECOMMENDED_SUFFIX}`
            : option.label,
      })),
    },
  };
}

export * from "./bot-check.js";
export * from "./fill.js";
export * from "./observer.js";
export * from "./plan.js";
export * from "./store.js";
export * from "./submit.js";
export * from "./submit-control.js";
export * from "./types.js";
