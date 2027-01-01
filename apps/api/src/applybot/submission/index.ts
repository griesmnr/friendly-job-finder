import {
  type ApplyBotPlannedResumeChoice,
  MAX_ANNUAL_SALARY_USD,
  type SubmissionMode,
} from "@friendly-job-finder/shared";
import { DEFAULT_APPLICATION_PREFERENCES } from "../../application-preferences/routes.js";
import {
  findApplicationPreferences,
  findCompanyNameForApplication,
  findCurrentTailoredResumeForUser,
  findPostedSalaryRangeForApplication,
  findResumeFileForUser,
  findTailoredResumeFileForUser,
  findVoluntaryDisclosures,
  listResumeScoresForApplications,
  listResumesForUser,
} from "../../db/queries.js";
import type { FieldMapper } from "../fields/mapper.js";
import type { PriorQuestionAnswer } from "../fields/types.js";
import {
  type ClaimedApplyJob,
  RESUME_CHOICE_QUESTION_TEXT,
  listApplyJobQuestions,
} from "../jobs.js";
import { findSavedAnswersForUser, recordSavedAnswerUses } from "../saved-answers.js";
import { createFillStep } from "./fill.js";
import { type PlanStepOptions, createPlanStep } from "./plan.js";
import { recordApplyJobPlan, recordApplyJobSubmitObservation } from "./store.js";
import { createSubmitStep } from "./submit.js";
import {
  type ApplyBotFillOutcome,
  type ApplyBotSubmission,
  type ApplyBotUserPresence,
  type PreparedApplication,
  type PriorAnswerContext,
  type ResumeChoice,
  type ResumeChoiceContext,
  type ResumeFileContext,
  type StoredAnswers,
  type SubmissionDependencies,
  type SubmissionPage,
  TAILORED_RESUME_OPTION_VALUE_PREFIX,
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
 * worker.ts), so that structural statement is gone on purpose.
 *
 * **AND THE POLICY STATEMENT THAT REPLACED IT IS GONE TOO, as of ticket
 * `fbf4c11` (2026-12-30).** `AUTOMATE_ALLOWLIST` has been removed and every
 * destination that is not `never` answers `automate` (../ats/policy.ts),
 * because Nicole reversed the prepare-only posture: "if they've selected
 * that I want it to submit, I'm hoping that it could still submit." The
 * union above is what now carries her decision -- a `prep_only` user still
 * receives `{ plan }` and literally has no `fill` or `submit` to call.
 *
 * **AND `deps.userPresence` BELOW, THE LAST GATE, OPENED ON 2026-12-31
 * (ticket `ca53c77`).** It was the documented constant `"absent"` and is
 * now `"present"`, because Nicole decided presence is a gesture the user
 * has already made rather than something to observe: see that function's
 * own comment for the argument and for what it does NOT change. So the
 * union above is the whole of what separates a `prep_only` user from a
 * submitted application, which is the day this file's one `if` was written
 * for.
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
    loadPriorAnswers,
    /**
     * TICKET `a15cda7`: THE LOADER KNOWS BOTH ID SPACES NOW, and that is
     * the whole of what made the tailored file attachable.
     *
     * The gap it closes, stated as the user met it: a user whose
     * application has a current tailored resume is ALWAYS asked which file
     * to send, the tailored one is offered FIRST and may carry the
     * recommendation -- and choosing it used to reach ./fill.ts's attach
     * step, which refused by name, failing the job AFTER her real answers
     * were already typed into the employer's live form. The file was there
     * the whole time (`tailored_resumes.file_bytes`); nothing could resolve
     * its id.
     *
     * THE PREFIX IS A ROUTE, NOT A THING TO STRIP AND FORGET. Both id
     * spaces are uuids and cannot be told apart once the marker is gone
     * (TAILORED_RESUME_OPTION_VALUE_PREFIX's own comment), so this is the
     * one place that is allowed to take it off -- and it takes it off only
     * to hand the remainder to the query that reads the OTHER table. A
     * prefixed id never reaches `findResumeFileForUser`, which is a
     * property with its own test: that query would answer "no such resume"
     * for a row that is simply in a different table, or raise a raw 22P02
     * trying to parse `tailored:<uuid>` as a uuid.
     *
     * WHAT IS DELIBERATELY NOT RE-DECIDED HERE: which tailored row is the
     * right one. `chooseResume` below resolves the stored answer against
     * the CURRENT attempt and will not return a superseded one, so this
     * loads the row the plan names, by id, and lets that decision stand in
     * the one place it is made. See `findTailoredResumeFileForUser`.
     */
    async loadResumeFile(job: ResumeFileContext, resumeId: string) {
      if (resumeId.startsWith(TAILORED_RESUME_OPTION_VALUE_PREFIX)) {
        const tailoredResumeId = resumeId.slice(TAILORED_RESUME_OPTION_VALUE_PREFIX.length);
        const tailored = await findTailoredResumeFileForUser(
          job.userId,
          job.applicationId,
          tailoredResumeId,
        );
        if (tailored === null) return null;
        // One query, and the content type comes off the same row as the
        // bytes -- a tailored attempt is immutable (a retailoring inserts a
        // new row and supersedes this one), so there is no replaced-between-
        // plan-and-fill case for the base path's second query to cover.
        return {
          fileName: tailored.fileName,
          contentType: tailored.contentType,
          bytes: tailored.fileBytes,
        };
      }
      // The CONTENT TYPE comes from the resume row, not from the plan's
      // copy of it: a user can replace a resume between `plan` and `fill`,
      // and setInputFiles must describe the bytes it is actually sending.
      const [file, resumes] = await Promise.all([
        findResumeFileForUser(job.userId, resumeId),
        listResumesForUser(job.userId),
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
    // TICKET 6aff263, and all three are the same ticket's plumbing.
    //
    // `loadSavedAnswers` is the cross-application READ -- the query whose
    // rows exist only where the user ticked the box, which is what makes
    // the consent rule structural rather than a clause somebody can drop.
    //
    // `employerName` is the DEBT THIS TICKET PAYS. `f4caf89`'s parent
    // claimed the employer name already reached the planner; measured
    // twice, it did not. One lookup per plan, handed straight to
    // `buildFillPlan`, which uses it for exactly one thing: re-classifying
    // a saved answer's question against the employer whose form is in
    // front of it. It is `findCompanyNameForApplication` unchanged --
    // `0974a0b` added that query for the dashboard's read path and said
    // the worker could import it as it stands; it could.
    //
    // `recordSavedAnswerUses` is the count `d27018f` asks the preferences
    // section to show. Called from `fill`, after the read-back: see its
    // declaration in ./types.ts for why not from `plan`.
    loadSavedAnswers: findSavedAnswersForUser,
    employerName: findCompanyNameForApplication,
    recordSavedAnswerUses,
    recordPlan: recordApplyJobPlan,
    recordSubmitObservation: recordApplyJobSubmitObservation,
    /**
     * NICOLE, 2026-12-31 (`8452607`, implemented by `ca53c77`): "I think
     * resume is the presence signal, and we should have it queue and run
     * again when somebody hits resume."
     *
     * SO IT IS `"present"` FOR A ROW A USER PRESSED FOR, AND NOT BECAUSE
     * MEASURING WAS GIVEN UP ON. Nothing here observes a screen and nothing
     * here claims to. What changed is WHAT PRESENCE MEANS, and Nicole is the
     * one who changed it: presence is a GESTURE THE USER HAS ALREADY MADE,
     * not a fact about a browser tab.
     *
     * **IT IS NO LONGER A CONSTANT (2026-12-31, ticket `a492791`), AND THE
     * REASON IS THE ENUMERATION BELOW RATHER THAN A NEW PRINCIPLE.** What
     * stood here was `return "present"` for every claimed job, justified by
     * (1)-(3) -- every row exists because somebody asked for it. Caller (1b)
     * in that list, the operator CLI, is the one where "the user" and
     * "whoever asked" are different people, and `ca53c77` named it as such
     * while making the constant true of the other callers. Once the fill
     * gate opened, a row that CLI created became indistinguishable from one
     * she pressed for: claimed, filled, and SUBMITTED to a real employer on
     * her behalf with nobody having pressed anything. "Enqueue a job to
     * reproduce the issue" is an ordinary thing to tell an agent, and this
     * repository runs agents against it constantly.
     *
     * So the gesture is now READ OFF THE ROW rather than assumed of the
     * queue: `applybot_jobs.origin` (migration 1799700000000) records which
     * caller inserted it, `claimNextApplyJob` reads it inside the same
     * locked statement, and this function answers `"absent"` for anything
     * that is not `'user'`. ../jobs.ts's `ApplyJobOrigin` carries the
     * argument for why the distinction is stored on the row instead of
     * checked in the script.
     *
     * NOTHING IN `permissionFor` CHANGED, and that is the point of doing it
     * here. The refusal an operator-originated job gets is the presence
     * branch that was already there, with the reason sentence `ca53c77`
     * already rewrote to be a claim about THIS RUN -- "ApplyBot could not
     * confirm you asked for this particular run, so it read the form and
     * wrote down what it would answer without typing anything into it."
     * That sentence is not merely survivable for an operator row, it is
     * exactly and literally true of one, and this is the first caller that
     * ever makes it render. The comment one file over predicted this shape
     * precisely -- "the branch a future presence rule switches back on by
     * changing one dependency and no logic here".
     *
     * That is checkable rather than hopeful, and the check is worth stating
     * exactly, because the obvious version of it is wrong -- an earlier
     * draft of this comment said Resume calls `enqueueApplyJob`, and the
     * `fable` review of this ticket measured that it does not. HOW A ROW
     * REACHES THIS WORKER, in full:
     *
     *   1. ONE `INSERT INTO applybot_jobs` exists in this codebase
     *      (`enqueueApplyJob`, ../jobs.ts). It has exactly two callers:
     *      POST /applications/:id/applybot -- "Apply with ApplyBot", the
     *      authenticated route behind the button (src/applications/
     *      routes.ts) -- and `scripts/applybot-enqueue.ts`, an OPERATOR CLI
     *      (`pnpm applybot:enqueue <userId> <applicationId>`) with no user
     *      press behind it at all. **Those two callers now pass different
     *      `origin` values** (`a492791`): the route `'user'`, the CLI
     *      `'operator'`, and `enqueueApplyJob`'s third parameter is
     *      required so a third caller has to choose.
     *   2. RESUME INSERTS NO `applybot_jobs` ROW. `resumeApplyJob`
     *      (../jobs.ts) is an
     *      `UPDATE ... SET status='queued', phase='queued'` on the row that
     *      already exists, guarded on `submit_attempted_at IS NULL` and a
     *      pre-submit phase. So a resumed run is the SAME row returning to
     *      the queue, which is if anything a stronger version of the
     *      claim -- the user has now looked at this specific job and
     *      answered its questions.
     *   3. THE LEASE SWEEP RE-QUEUES TOO (../jobs.ts's recovery sweep): a
     *      pre-submit `running` row whose heartbeat went stale, with
     *      attempts left, goes back to `queued`. So a claimed run can be a
     *      RETRY of an earlier press rather than a press of its own.
     *
     * None of those three is a path that invents work out of nothing, which
     * is what the gate is about: a row exists because a signed-in user
     * pressed something, or because an operator deliberately typed that
     * user's id, and (2) and (3) only move a row that already exists. So
     * for a CLAIMED job, "the user asked for this run" is a property of how
     * the row came to exist rather than an inference about a human at a
     * screen -- with the operator CLI as the one caller where "the user"
     * and "whoever pressed" can differ.
     *
     * **THAT LAST CLAUSE USED TO END "which is a property of that script
     * and not of this value", AND `a492791` MADE IT A PROPERTY OF THIS
     * VALUE.** It is retired rather than deleted because the sentence was
     * the honest description of a one-day state and reads, now, as the
     * ticket that followed it: if the difference between those two callers
     * is real, then the thing that decides whether a form gets filled has
     * to be able to see it. Stored on the row is where it can.
     *
     * WHAT THIS TURNS ON, SAID PLAINLY BECAUSE IT IS THE LARGEST STATE
     * CHANGE IN THIS PROJECT. This was the last of `permissionFor`'s four
     * gates still closed (../submission/plan.ts). A `submit_on_behalf` user,
     * on a destination not on `NEVER_HOST_SUFFIXES`, whose form has a
     * resolvable submit control and no required attestation, now gets the
     * real form FILLED and the real submit button PRESSED. What still stops
     * it is unchanged and none of it belongs to this function: §6.3's
     * visible-CAPTCHA pause, §7.4's never-attest rule, `locateSubmitControl`'s
     * refusal, the phase CHECK, and the write-once `submit_attempted_at`
     * trigger's at-most-one-attempt-ever guarantee.
     *
     * NO WARNING, NO CONFIRMATION, NO FIRST-RUN GATE sits in front of this,
     * and that is an answer rather than an omission. Asked directly,
     * 2026-12-31 (`ca53c77`): "I don't think I want a warning right now ...
     * they've already said whether they want to submit on our behalf or
     * not. They get the luxury of deciding before ApplyBot's even in the
     * picture. It's the first question we ask them." The consent moment is
     * the `submission_mode` choice, which is gate (1) of `permissionFor`
     * and is read per job from the user's own row. A second confirmation
     * here would ask the same question twice and imply the first answer did
     * not count.
     *
     * WHY NOT THE PER-JOB CLEARANCE COLUMN `8452607` originally scoped. She
     * chose that shape on 2026-12-30 -- the highest-friction of four
     * options -- `ab799e1` built the button so she could press it before
     * anything was stored, and she reversed herself the next day having
     * pressed it: "This little prototype button about like, 'Hey, I'm here,
     * we can do this stuff,' is kinda strange because we already are gonna
     * say resume." The column, the second gesture and the expiry question
     * that would have followed it are all what that reversal deleted.
     *
     * THE NAME IS KEPT, AND THAT IS A JUDGMENT CALL. "Presence" is Nicole's
     * own word for this gesture ("resume is the presence signal"), the
     * recorded `fillPermission.source` is the persisted string
     * `user_not_present` in `applybot_job_plans` rows that already exist,
     * and the predicate is NOT a no-op -- `permissionFor` still refuses on
     * `"absent"`, and a capability built with it still fills nothing. What
     * the name must no longer be read as is an OBSERVATION of a watching
     * human: it answers "did the user ask for this run", which production
     * can answer for a claimed job without looking at anything.
     *
     * It stays a per-job async function rather than collapsing into a
     * literal, for the reason it always was one: the question `8452607`
     * raised and `ca53c77` deliberately does NOT answer -- presence at
     * the moment ApplyBot SUBMITS, which may be minutes after the user
     * walked away -- is answered by replacing this body, and nothing else.
     * `a492791` is the first ticket to take that up on it, and it needed
     * the parameter and nothing more.
     *
     * STILL `async` THOUGH IT NOW AWAITS NOTHING. The value is already on
     * the claimed row, read in the statement that locked it, so this needs
     * no query of its own -- and a presence rule that does (an expiry on
     * the press, a per-job clearance row) is the next thing to land in this
     * body. The signature is the seam; narrowing it to a synchronous
     * function would have to be widened back.
     */
    async userPresence(job) {
      // THE ONLY VALUE THAT PERMITS A FILL. Written as "is it 'user'"
      // rather than "is it not 'operator'" deliberately: a third origin
      // added later -- an admin tool, an imported backlog, a scheduler --
      // reads as absent until somebody decides otherwise, instead of
      // inheriting permission to submit on a user's behalf by not being
      // the one value that was spelled out.
      return job.origin === "user" ? "present" : "absent";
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
 * WHY ApplyBot NEVER AUTO-ATTACHES A TAILORED RESUME -- and it is no longer
 * because it CANNOT. What stood here said `kind: "chosen"` is "STILL ALWAYS
 * A BASE RESUME", because `loadResumeFile` read only the `resumes` table and
 * "handing it a `tailored_resumes.id` would resolve to no file at all".
 * **Ticket `a15cda7` made that false**: the loader knows both id spaces, and
 * a tailored choice attaches. The rule above survives for the reason it
 * always should have rested on -- a tailored file is one Nicole chose to
 * have made for one posting, so ApplyBot OFFERS it and waits for an answer
 * rather than deciding for her. Which option is RECOMMENDED, and the
 * tailored-first display order, are `0329400`/`17cb833`'s, not this
 * function's.
 *
 * **AND `17cb833` HAS NOW LANDED, so the sentence above describes the
 * DEFAULT rather than the only behaviour.** ApplyBot still waits for an
 * answer from a user who has not said otherwise -- which is everyone until
 * they tick the box -- but a user who has granted `resumeChoiceConsent`
 * asked, once, not to be asked again. (`0329400` is parked and is not
 * coming: the score-comparison filter it carried was never Nicole's
 * decision. Nothing in this file waits on it.)
 *
 * A tailored option's value still carries
 * `TAILORED_RESUME_OPTION_VALUE_PREFIX`, and that is now a ROUTE rather than
 * only a tripwire: ./index.ts's `loadResumeFile` reads it to decide which
 * table to ask. A consumer that forgets the two id spaces are different
 * still gets an unresolvable value rather than a silent
 * `findResumeFileForUser` miss.
 *
 * `resumeUploadConsent` is NOT read here. It gates the ATTACHMENT and
 * fields/plan.ts owns that gate (§4.1's row); choosing which resume a plan
 * would send is a different question, and a user who later grants consent
 * should not find that the plan was built as though they had no resume.
 *
 * `resumeChoiceConsent` IS read here, and it is the other half of that
 * sentence (ticket 17cb833). It answers the question this function owns --
 * who picks -- so a user who has said "pick for me" gets the recommendation
 * as a `chosen` and no pause at all. EVERY RULE ABOVE IS UNCHANGED BY IT:
 * the three-line rule still decides what would be asked, the tailored file
 * still displays first, and `recommendedOptionValue` still decides which
 * option wins. Consent only decides whether that answer is returned or
 * confirmed. See `consentedChoice` below for the argument, the
 * highest-score-including-tailored rule it implements, and the case where
 * a consenting user is still asked (nothing on offer has a score).
 *
 * --------------------------------------------------------------------
 * TICKET 988c9c9: AND NOW IT READS THE ANSWER BACK.
 *
 * Everything above describes how the question is ASKED. Until this ticket
 * nothing anywhere read the reply: this function took `(userId,
 * applicationId)` and was therefore a pure function of the resume rows, so
 * a resumed job re-planned, reached the identical `ask`, and paused again
 * -- forever, at ~$0.22 of layer-4 reading per press. Across the whole
 * database there were 5 question rows on 4 jobs and ZERO answers consumed;
 * the loop had never completed for anyone.
 *
 * The fix is the argument list. It takes the JOB now, which is the only
 * thing that can find the answer (`applybot_job_questions.job_id`), and
 * the three-line sketch of what it does with it is:
 *
 *   ask -> user answers -> resume -> re-plan -> the answer NAMES one of the
 *   options this function would offer -> `chosen`, not `ask`.
 *
 * TWO DELIBERATE PROPERTIES OF THAT LAST CLAUSE:
 *
 * 1. THE ANSWER IS RESOLVED AGAINST THE OPTIONS AS THEY ARE NOW, not
 *    against the options as they were when the question was written. That
 *    is what makes staleness correct for free: a resume deleted since the
 *    pause, or a tailored attempt superseded by a newer one, is not an
 *    option any more, so the answer resolves to nothing and the choice
 *    falls through to the rule below. A job whose answer still names a live
 *    option is never asked twice.
 *
 *    CORRECTED BY THE `fable` REVIEW: "and the user is asked again" was
 *    false for the deletion case, which is the case it named. Falling
 *    through does not mean asking -- it means re-entering the rule from the
 *    top, and if the deletion left ONE base resume and no tailored attempt
 *    the single-resume early return in `chooseResume` above fires and
 *    chooses the survivor without asking anything. That early return is a
 *    pre-existing rule ("one file, nothing to ask about"), it is reached
 *    BEFORE the answer is ever read, and this ticket deliberately does not
 *    change it. Asking again is what happens when more than one option
 *    still exists.
 *
 * 2. NO OPTION SILENTLY UPGRADES INTO ANOTHER (Nicole, 2026-12-29, on
 *    `a98738f`): "If they want to use resume A and they've tailored it,
 *    but they've told us that they don't care to use a tailored resume and
 *    they don't care to be asked, we should send resume A as they've
 *    asked." So the resolution is an EQUALITY against the stored value and
 *    nothing else -- no scoring, no preference, no tier. The answer is
 *    read literally.
 *
 * WHICH QUESTION IS THE RESUME QUESTION. A job can pause more than once
 * and its questions accumulate, so the answer has to be found rather than
 * assumed. Two independent conditions, both required: the row's
 * `questionText` is `RESUME_CHOICE_QUESTION_TEXT` (the constant this module
 * writes, so the row and the lookup cannot drift apart) AND its answer
 * resolves to an option offered now. The first finds the row; the second,
 * in `resumeChoiceFor`, decides whether it still means anything. Neither
 * alone is enough: question text is a string a schema does not police, and
 * a value that happens to match an option could in principle sit on some
 * other question.
 */
export async function chooseResume(job: ResumeChoiceContext): Promise<ResumeChoice> {
  const { userId, applicationId } = job;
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
  const [scoresByApplication, priorAnswer, preferences] = await Promise.all([
    listResumeScoresForApplications(userId, [applicationId]),
    // READ ONLY WHEN THERE IS SOMETHING TO ASK. The two early returns above
    // never asked anything, so a job in either of those states has no
    // resume answer to find and this query would always come back empty.
    findAnsweredResumeChoice(job),
    // TICKET 17cb833, AND IT IS READ HERE FOR THE SAME REASON: consent only
    // changes what happens when there is something to ASK. Both early
    // returns above already choose without asking, so a user's answer to
    // this question cannot change their outcome and this query would be
    // spent finding that out.
    findApplicationPreferences(userId),
  ]);
  return resumeChoiceFor({
    resumes,
    scores: scoresByApplication.get(applicationId),
    tailored,
    priorAnswer,
    // A user who has never saved preferences is ASKED -- the same direction
    // `DEFAULT_APPLICATION_PREFERENCES` carries, read through it rather
    // than re-spelled as a literal `false` so the default lives in exactly
    // one place.
    consent: (preferences ?? DEFAULT_APPLICATION_PREFERENCES).resumeChoiceConsent,
  });
}

/**
 * The stored answer to THIS job's resume question, or null when it has none
 * -- the IO half of the answer path, kept next to the queries it is.
 *
 * The LAST answered resume question wins, by ordinal. A job can pause,
 * be answered, run on, and pause again, and `pauseApplyJobForQuestions`
 * numbers each pause's questions after the previous pause's -- so if the
 * same question has been asked and answered twice, the later answer is the
 * user's more recent word on it. (`listApplyJobQuestions` returns rows
 * ordered by ordinal, so this is the last match in that order.)
 *
 * NOTHING IS LOGGED HERE, and nothing may be: the value is the user's own
 * choice of document and the question text is the employer's own form
 * wording.
 */
async function findAnsweredResumeChoice(job: ResumeChoiceContext): Promise<unknown> {
  const questions = await listApplyJobQuestions(job.userId, job.id);
  let answer: unknown = null;
  for (const question of questions) {
    if (question.questionText !== RESUME_CHOICE_QUESTION_TEXT) continue;
    if (question.answeredAt === null) continue;
    answer = question.answer;
  }
  return answer;
}

/**
 * EVERY OTHER ANSWER THIS JOB HAS BEEN GIVEN (ticket 551ddf0) -- the IO
 * half of the general answer path, kept next to `findAnsweredResumeChoice`
 * because it is the same query with the opposite filter.
 *
 * `findAnsweredResumeChoice` above finds the ONE question ApplyBot authored
 * itself. This finds the employer's, and before this ticket nothing did:
 * every answer the user typed into a pause card was saved, displayed, and
 * then ignored by the next plan, which re-read the form and asked again.
 *
 * WHAT IT FILTERS, AND WHY EACH:
 *
 * - UNANSWERED rows, because `answered_at IS NULL` is a question still
 *   waiting, not an answer. (The user may also re-answer an already
 *   answered row -- `answerApplyJobQuestions` allows that deliberately --
 *   and that is still just an answered row.)
 * - `structural` and `attestation` rows, because neither is a question the
 *   server may answer FOR the user: a structural notice has no form control
 *   behind it at all, and an attestation is refused on every plan by design
 *   (§1 item 2; ticket 439cdbb). The planner refuses the attestation again
 *   on its own, from the control's label, so this is the first of two
 *   independent guards rather than the only one.
 * - the RESUME-CHOICE row, so that the two readers of this table are
 *   disjoint as a fact and not as an argument about how unlikely it is that
 *   an employer labels a control with our own sentence. `chooseResume` owns
 *   that answer; ticket 17f7bf2 made it work and this ticket does not touch
 *   it.
 *
 * WHAT IT DOES NOT DO IS DEDUPLICATE. The rows come back in ordinal order
 * (`listApplyJobQuestions`) and go to the planner in that order, which is
 * where "last answered wins" is applied -- see `priorAnswersByLabel` in
 * ../fields/plan.ts. Keeping the rule there keeps it testable without a
 * database, and keeping the order here is the whole of what this function
 * has to promise.
 *
 * NOTHING IS LOGGED HERE, and nothing may be: `answer` is the user's own
 * words -- an essay, an address, a salary -- and `questionText` is the
 * employer's verbatim wording.
 */
async function loadPriorAnswers(job: PriorAnswerContext): Promise<readonly PriorQuestionAnswer[]> {
  const questions = await listApplyJobQuestions(job.userId, job.id);
  const answers: PriorQuestionAnswer[] = [];
  for (const question of questions) {
    if (question.answeredAt === null) continue;
    if (question.kind !== "field") continue;
    if (question.questionText === RESUME_CHOICE_QUESTION_TEXT) continue;
    answers.push({ questionText: question.questionText, answer: question.answer });
  }
  return answers;
}

/*
 * RESUME_CHOICE_QUESTION_TEXT -- verbatim as the user reads it
 * (ApplyJobQuestionDraft.questionText) -- lives in ../jobs.ts and is
 * imported above. It is still THIS file that writes it (see `askWith`
 * below), and since ticket 988c9c9 this file also READS IT BACK: it is the
 * join key `findAnsweredResumeChoice` above uses to find which of a job's
 * accumulated question rows held the resume answer. One constant is what
 * makes the producer and the reader agree as a fact rather than as a
 * coincidence between two string literals.
 *
 * It was moved to ../jobs.ts by ticket 6dbe783 for a reason this ticket has
 * since removed (`isNotYetActionableQuestion`, deleted here -- the answer
 * IS consumed now). It stays there anyway: `jobs.ts` owns the question row,
 * and this file imports rather than re-exports so there is exactly one
 * place to look.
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
 * TICKET 988c9c9'S RULE, AND THE WHOLE OF IT: does the stored answer name a
 * document ApplyBot can still send? Pure, so every case below is testable
 * without a database.
 *
 * It is an EQUALITY against the option values this module writes, and
 * deliberately nothing cleverer:
 *
 *   - A NON-STRING IS NOT AN ANSWER TO THIS QUESTION. `answer` is jsonb and
 *     design §4.3 stores whatever the user gave, so a number, an object, a
 *     bare `null` or an array can all physically land in the column. None of
 *     them identifies a resume, and none is coerced into one -- `String(x)`
 *     here would turn `["a","b"]` into `"a,b"` and a tailored id typed into
 *     a text box into a silent match. Not a string, no choice.
 *
 *   - THE `tailored:` PREFIX IS KEPT, NOT STRIPPED. The two id spaces are
 *     both uuids and cannot be told apart once the prefix is gone (see
 *     TAILORED_RESUME_OPTION_VALUE_PREFIX's own comment), and the whole
 *     point of the marker is that a consumer which confuses them fails
 *     visibly. So a tailored answer's `resumeId` carries the prefix all the
 *     way into the recorded plan, where the loader routes on it and asks
 *     `findTailoredResumeFileForUser` for the other table -- rather than
 *     asking `findResumeFileForUser` for a row that cannot be in it.
 *     **CORRECTED BY `a15cda7`: what stood here said `fill` "recognises it
 *     and refuses by name", and that ApplyBot "still cannot ATTACH a
 *     tailored file".** Both were true when written and are not now; the
 *     refusal is deleted and the attachment is built. What is unchanged is
 *     the thing this bullet is actually about: the prefix is KEPT, all the
 *     way into the recorded plan, so no reader of a stored choice can
 *     mistake which table its id is in.
 *
 *   - AN ANSWER THAT NAMES NOTHING CURRENT IS NOT AN ANSWER. The user's
 *     resume may have been deleted and the tailored attempt superseded
 *     between the pause and the resume. Returning null then sends the
 *     question back to the user, which is right: there is no file at that
 *     id to send, and quietly substituting the nearest one is precisely the
 *     silent upgrade Nicole ruled out.
 */
function answeredResumeChoice(inputs: {
  resumes: readonly { id: string; fileName: string; contentType: string }[];
  tailored: { id: string; fileName: string; contentType: string } | null;
  priorAnswer: unknown;
}): ApplyBotPlannedResumeChoice | null {
  const { resumes, tailored, priorAnswer } = inputs;
  if (typeof priorAnswer !== "string" || priorAnswer === "") return null;
  if (priorAnswer.startsWith(TAILORED_RESUME_OPTION_VALUE_PREFIX)) {
    if (tailored === null) return null;
    if (priorAnswer !== `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${tailored.id}`) return null;
    return {
      resumeId: priorAnswer,
      fileName: tailored.fileName,
      contentType: tailored.contentType,
    };
  }
  const base = resumes.find((resume) => resume.id === priorAnswer);
  if (base === undefined) return null;
  return { resumeId: base.id, fileName: base.fileName, contentType: base.contentType };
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
  /**
   * The application's CURRENT tailored attempt, or null when it has none.
   *
   * `fileName`/`contentType` are needed since ticket 988c9c9: when the
   * stored answer names this option the choice has to describe the file,
   * not just identify the row.
   */
  tailored: {
    id: string;
    resumeId: string;
    fileName: string;
    contentType: string;
    offeredEditsCeilingScore: number | null;
  } | null;
  /**
   * TICKET 988c9c9: the user's stored answer to this job's resume question,
   * exactly as it came out of `applybot_job_questions.answer` -- `unknown`
   * because the column is jsonb and design §4.3 stores whatever the user
   * gave, unnormalised. Absent/null means "never answered", which is the
   * behaviour every caller had before this ticket.
   */
  priorAnswer?: unknown;
  /**
   * TICKET 17cb833: `application_preferences.resume_choice_consent` -- has
   * this user said ApplyBot may pick the file instead of asking?
   *
   * Defaults to `false`, which is both the stored default and exactly the
   * behaviour every caller had before this ticket, so an omitted argument
   * cannot silently opt anybody in.
   */
  consent?: boolean;
}): ResumeChoice {
  const { resumes, scores, tailored, priorAnswer = null, consent = false } = inputs;
  const measuredScore = (resumeId: string): number | null =>
    scores?.find((entry) => entry.resumeId === resumeId)?.matchScore ?? null;

  const baseOptions: RankableOption[] = resumes.map((resume) => ({
    value: resume.id,
    label: baseResumeLabel(resume.name, measuredScore(resume.id)),
    score: measuredScore(resume.id),
  }));

  // TICKET 988c9c9, AND IT IS THE FIRST THING THIS FUNCTION NOW DOES: if
  // the user has already answered, that answer is the choice. Before every
  // label, every score and every tie rule below -- all of which exist to
  // decide what to ASK, and none of which gets a say once the person whose
  // documents these are has said which one to send.
  //
  // AND BEFORE 17cb833'S CONSENT, WHICH IS THE ORDER THAT TICKET SETTLED
  // (see `consentedChoice` below for the whole of the argument): a stored
  // answer is this user's word about THIS posting, and a general standing
  // permission must not overrule it. The case that makes the order visible
  // is a user who answers a paused job's resume question and THEN ticks the
  // consent box: the file they named is still the file that gets sent.
  const answered = answeredResumeChoice({ resumes, tailored, priorAnswer });
  if (answered !== null) return { kind: "chosen", resume: answered };

  if (tailored === null) {
    // SUPERSEDED BY TICKET f895ad5, on Nicole's instruction: every resume
    // question gets a recommendation now, tailored or not -- her reason is
    // consistency, never wondering why one question is annotated and
    // another is not. `0c08b43` shipped this branch with nothing ever
    // marked (see the test named for that below); same options, same
    // labels, same order here -- only the recommendation suffix is new.
    return consentedChoice({
      displayOrder: baseOptions,
      recommended: recommendedOptionValue(baseOptions),
      resumes,
      tailored,
      consent,
    });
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
  //
  // AND WHEN CONSENT TURNS THIS INTO A CHOICE, THE DISPLAY ORDER IS NOT
  // WHAT GETS SENT -- the RECOMMENDATION is. That is deliberate and it is
  // the one place these two rules could have been confused: see
  // `consentedChoice`.
  return consentedChoice({
    displayOrder: [tailoredOption, ...baseOptions],
    recommended,
    resumes,
    tailored,
    consent,
  });
}

/**
 * TICKET 17cb833 -- NICOLE'S CONSENT BOX, AND THE WHOLE OF WHAT IT DOES.
 *
 * Her design, in her own words (2026-12-31): "we should explain ApplyBot's
 * default behavior is to upload the highest scoring resume, including
 * tailored ones that are often the highest score. If you don't like that
 * default behavior, don't consent to us uploading a resume for you and
 * choose which one you want each time."
 *
 * So: one boolean, and the question it answers is WHO PICKS, never WHICH
 * ONE. Everything above this function -- the labels, the tie rule, the
 * tailored-first display order, `recommendedOptionValue` -- is untouched
 * and is still the only thing that decides which file wins. This function
 * decides only whether the answer it already computed is returned as a
 * CHOICE or handed to the user as an ASK.
 *
 * THE RULE, STATED SO IT CAN BE ARGUED WITH:
 *
 *   consent + a recommendation exists  ->  send the recommended file
 *   consent + NO recommendation         ->  ask, exactly as today
 *   no consent                          ->  ask, exactly as today
 *
 * WHAT "THE RECOMMENDED FILE" RESOLVES TO, AND WHY THIS IS THE RULE --
 * the question the ticket said to settle rather than assume, which is what
 * a consenting user gets when the highest-scoring resume is a TAILORED one,
 * or when a tailored file exists with no score at all.
 *
 * 1. THE RECOMMENDATION IS THE ANSWER, INCLUDING WHEN IT IS THE TAILORED
 *    FILE. `recommendedOptionValue` already implements "highest score,
 *    tailored or not" -- it is Nicole's own rule from `0c08b43`, and a
 *    tailored option carrying a projection competes in it on the number.
 *    Her sentence here says "the highest scoring resume, including tailored
 *    ones", which is that rule verbatim. Consent sends the file the ask
 *    path would have marked " -- highest score, recommended".
 *
 *    That identity is the point, not a convenience: the label a
 *    non-consenting user reads and the file a consenting user gets are the
 *    SAME computation, so the option text cannot drift away from the
 *    behaviour it describes. (`CLAUDE.md`, "Working With Nicole" rule 1 --
 *    the costliest class of mistake on this project is a label whose
 *    plain-English reading differs from what the code does.)
 *
 * 2. THE DISPLAY ORDER IS NOT THE ANSWER, and the ticket flagged this as
 *    the thing most likely to go wrong. The tailored file displays FIRST
 *    whatever it scores (see the call site above), on purpose. A consenting
 *    user does not get "the first one in the list"; they get the highest
 *    score. Those two deliberately differ, and only one of them is a claim
 *    about which document is best.
 *
 * 3. AN UNSCORED TAILORED FILE DOES NOT WIN, so a consenting user whose
 *    highest MEASURED score is a plain resume gets that plain resume. This
 *    is not a new decision: `recommendedOptionValue`'s rule 1 is that a
 *    null score is not a candidate at all, recorded on `0c08b43` as a named
 *    requirement. Her sentence asks for "the highest scoring resume", and a
 *    file with no recorded score is not a higher-scoring one -- it is a
 *    file nothing has measured. Reading it as a winner would mean inventing
 *    a score for it, which is exactly what this module's projection
 *    labelling exists to avoid.
 *
 * 4. NO SCORES AT ALL MEANS ASK, and this is the case that matters most for
 *    real data rather than least. When nothing on offer carries a score,
 *    `recommendedOptionValue` returns null -- there is no highest-scoring
 *    resume, so her sentence names no file, and the honest thing to do with
 *    a consent given to "upload the highest scoring resume" is to notice
 *    that there is not one and ask. Four of Nicole's own six tailored
 *    resumes had no stored score, so this is the state a consenting user
 *    can really be in. The alternative -- picking whichever option happened
 *    to be built first -- would be the silent substitution Nicole ruled out
 *    on `a98738f`, dressed up as a recommendation.
 *
 * WHY THE FILE IS RESOLVED THROUGH `answeredResumeChoice`. The recommended
 * value is a string in the same namespace as a stored answer (a bare
 * `resumes.id`, or a `tailored:`-prefixed `tailored_resumes.id`), so the
 * function that already turns such a string into a file is reused rather
 * than re-implemented. That is not only less code: it makes it structurally
 * impossible for the consent path to produce a file identity the answered
 * path could not, including the prefix-routing that keeps the two id spaces
 * apart.
 *
 * ITS NULL IS UNREACHABLE HERE AND IS STILL HANDLED. `recommended` always
 * names one of the options built from these same `resumes`/`tailored` rows,
 * so the lookup cannot miss. It is written as a fallback to the ASK rather
 * than as a non-null assertion because the failure direction matters: a
 * future bug that breaks that invariant should cost a user one pause, not
 * attach a file nobody chose.
 *
 * WHAT THIS FUNCTION IS NOT. It is not a gate on ATTACHING a resume --
 * `resumeUploadConsent` is that, and fields/plan.ts owns it (§4.1's row).
 * A user who grants this consent but not the upload consent gets a plan
 * that attaches nothing, unchanged; it just no longer asks WHICH file --
 * a required file control still becomes an `ask` on
 * `resume_consent_withheld` there, so such a user can still be paused about
 * the resume, just not about choosing between them. And it is not an ordering, a
 * ranking or a per-application preference: Nicole named that as the
 * complexity trap in the same breath as the design and excluded it.
 */
function consentedChoice(inputs: {
  /** The options as the user would READ them, if this ends up an ask. */
  displayOrder: readonly RankableOption[];
  /** `recommendedOptionValue`'s verdict over the RANKING order. */
  recommended: string | null;
  resumes: readonly { id: string; fileName: string; contentType: string }[];
  tailored: { id: string; fileName: string; contentType: string } | null;
  consent: boolean;
}): ResumeChoice {
  const { displayOrder, recommended, resumes, tailored, consent } = inputs;
  if (consent && recommended !== null) {
    const picked = answeredResumeChoice({ resumes, tailored, priorAnswer: recommended });
    if (picked !== null) return { kind: "chosen", resume: picked };
  }
  return askWith(displayOrder, recommended);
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
