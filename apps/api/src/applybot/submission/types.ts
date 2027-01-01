import type {
  ApplicationPreferences,
  ApplyBotFillPlan,
  ApplyBotPlanRecord,
  ApplyBotPlannedResumeChoice,
  ApplyBotQuestion,
  ApplyBotSubmitObservation,
  VoluntaryDisclosures,
} from "@friendly-job-finder/shared";
import type { AtsAdapter, AtsVendor } from "../ats/types.js";
import type { ControlHandle } from "../fields/inventory.js";
import type { FieldMapper } from "../fields/mapper.js";
import type {
  FieldInventory,
  PostedSalaryRange,
  PriorQuestionAnswer,
  SavedQuestionAnswer,
} from "../fields/types.js";
import type { ApplyJobQuestionDraft, ClaimedApplyJob } from "../jobs.js";
import type { SavedAnswerUseContext } from "../saved-answers.js";

/**
 * THE TWO HALVES OF THE RETRIABLE STEP (ticket af70329, child #5 of epic
 * 7dfa30b; design docs/applybot-form-filling.md §5.0, §5.1, §5.5).
 *
 *   submit-control.ts  which control `submit` will click, resolved ONCE
 *   plan.ts            §5.1 steps 1-5: no user data reaches the page
 *   fill.ts            §5.1 steps 6-9: all of it does
 *   store.ts           the durable plan record (§6.8's last bullet)
 *   index.ts           the factory that decides WHICH capability a job gets
 *
 * The seam between plan and fill is a privacy boundary, not a tidiness
 * one. §5.0, quoted, because it is the reason this file exists at all:
 *
 *   "under `prep_only` the deliverable exists at step 4, and steps 6-10
 *   would then type the user's name, phone, email, work-authorisation
 *   answers and city into a third-party page, attach their resume, and
 *   throw all of it away when the context closes. Nothing is gained and
 *   everything is exposed."
 */

/**
 * What `plan` produced and what `fill` and `submit` consume. OPAQUE TO THE
 * WORKER: `ApplyBotSubmission` is generic in this type precisely so the
 * worker can hand it from one step to the next without ever being able to
 * read it. The worker owns the ORDERING; it holds no user data.
 */
export interface PreparedApplication {
  job: ClaimedApplyJob;
  /** The URL the form was actually read from, after any apply-link hop. */
  applyFormUrl: string;
  vendor: AtsVendor | null;
  /** The adapter whose DOM rules read this form; `fill` re-uses it. */
  adapter: AtsAdapter;
  /** Text only; no HTML, no page prose (design §3 layer 2). */
  inventory: FieldInventory;
  /** controlId -> how to reach it. Every write goes through these. */
  handles: ReadonlyMap<string, ControlHandle>;
  plan: ApplyBotFillPlan;
  /** Chosen in `plan`, attached in `fill`. Never the bytes (design §8). */
  resume: ApplyBotPlannedResumeChoice | null;
  /**
   * The ONE control `submit` clicks. Resolved here and never searched for
   * again -- design §5.2: "`submit` never searches for a button."
   */
  submitControl: SubmitControlHandle;
  /** Exactly what was written to applybot_job_plans. */
  record: ApplyBotPlanRecord;
}

/**
 * The page-side address of the submit control, plus what the element at
 * that address WAS when `plan` resolved it. Re-verified before the click
 * (./submit-control.ts's `resolveSubmitControl`), for the same reason
 * fields/inventory.ts re-verifies a field handle: one element is not the
 * same claim as the RIGHT element.
 */
export interface SubmitControlHandle {
  selector: string;
  tag: string;
  type: string | null;
  domId: string | null;
  domName: string | null;
  /**
   * The rendered label, normalised. Part of the identity check because on
   * Ashby it is the ONLY distinguishing attribute the submit button has --
   * measured on the committed fixture: no `id`, no `name`, no `type`.
   */
  label: string;
}

/**
 * What `plan` returns, and the ONE place the fill decision is expressed.
 *
 * Design §6.3 asked for exactly this shape: "the decision is a property of
 * the returned plan, not a flag read later (so the worker's one check is
 * 'does this plan permit filling?', at the single point where `fill` would
 * be called)". The outcome's own KIND is that property -- there is no
 * boolean for a later reader to forget.
 */
export type ApplyBotPlanOutcome<P> =
  /** A plan was built AND filling is permitted. The only kind `fill` follows. */
  | { kind: "fill"; prepared: P }
  /**
   * A plan was built and recorded, and nothing may be typed into the page.
   * Either the user's mode is `prep_only` (§5.5, in which case the worker
   * does not hold `fill` either) or the destination policy said so (§7.3).
   */
  | { kind: "prepared-only"; reason: string }
  /** Design §6.8: `needs_human`, pre-submit, with questions to answer. */
  | { kind: "pause"; summary: string; questions: readonly ApplyJobQuestionDraft[] };

/** What `fill` returns. A mismatch or an operation failure THROWS. */
export type ApplyBotFillOutcome =
  /**
   * The form is filled and ApplyBot should submit it itself.
   *
   * **NOTHING IN PRODUCTION RETURNS THIS AS OF TICKET 35b79cd** -- see
   * `"hold"` below, and ./fill.ts's last line for the argument. It is kept
   * because the worker's boundary ordering is written against it and
   * because the question "should ApplyBot ever press Submit itself again?"
   * is Nicole's, not this ticket's (`389767f`: "Whether `submit_on_behalf`
   * survives at all ... is NOT decided").
   */
  | { kind: "filled" }
  | { kind: "pause"; summary: string; questions: readonly ApplyJobQuestionDraft[] }
  /**
   * THE FORM IS FILLED AND THE PAGE STAYS OPEN FOR THE USER TO PRESS SUBMIT
   * (ticket 35b79cd, step 3 of the four Nicole approved on 2027-01-01).
   *
   * **THIS MEMBER'S ABSENCE WAS STEP 1'S SAFETY ARGUMENT AND ITS ARRIVAL IS
   * STEP 3'S WHOLE JOB.** ../worker.ts has had a `hold` branch since ticket
   * 26e06fe and this union deliberately did not, so production could not
   * ask for one: "the worker can hold; the submission module cannot yet ASK
   * it to". Holding a page nobody could see would have occupied Nicole's
   * only running job slot for nothing. Step 2 made it visible and step 3
   * makes it pressable, so the ask is now worth making.
   *
   * What the worker does with it: holds this job's browser session open
   * (../held-sessions.ts), streams it to her dashboard, and waits. If she
   * presses Submit, `submit` runs -- through the same boundary ordering
   * ApplyBot's own click would have used. If she does not, the hold expires
   * and nothing was ever sent.
   */
  | { kind: "hold" };

/**
 * `prep_only`: the plan, and nothing else. Design §5.5 -- "the capability
 * is absent, not declined". There is no `fill` and no `submit` on this
 * object, so a bug in either cannot run for this user.
 */
export interface PlanOnlyCapability<P> {
  plan(page: SubmissionPage, job: ClaimedApplyJob): Promise<ApplyBotPlanOutcome<P>>;
}

/**
 * `submit_on_behalf`: all three, in the one order the worker enforces.
 *
 * WHO CALLS `submit` CHANGED ON 2027-01-01 (ticket 35b79cd) AND THE UNION
 * DID NOT. Since `fill` ends in `{ kind: "hold" }`, the worker no longer
 * reaches `submit` off the back of a successful fill -- a human pressing
 * Submit on the held page does, through
 * `HeldPageReader.submitOnUserRequest`. The capability still has to CARRY
 * it for the same §5.5 reason it always did: a `prep_only` user's object
 * has no `submit` property, so no press of anything can submit their
 * application, and that is checkable by looking at the object rather than
 * by watching a call not happen.
 */
export interface FillAndSubmitCapability<P> extends PlanOnlyCapability<P> {
  fill(page: SubmissionPage, job: ClaimedApplyJob, prepared: P): Promise<ApplyBotFillOutcome>;
  submit(page: SubmissionPage, job: ClaimedApplyJob, prepared: P): Promise<void>;
}

/**
 * The §5.5 union itself.
 *
 *   "The cleanest expression of `submission_mode = 'prep_only'` is not
 *   'call the later steps but make them no-ops'. It is: the worker is
 *   never handed the functions at all."
 *
 * A reviewer verifies that by looking for the property, not by watching a
 * call not happen: `"fill" in submission` is false, and
 * `Object.keys(submission)` is `["plan"]`.
 */
export type ApplyBotSubmission<P> = PlanOnlyCapability<P> | FillAndSubmitCapability<P>;

/**
 * The Playwright `Page` surface these steps use, named so this module's
 * dependency on a browser is a stated, narrow list rather than "a Page".
 * Structurally satisfied by a real `Page`; the type is not a seam for
 * faking one (the tests drive a real Chromium against real fixtures).
 */
export type SubmissionPage = import("playwright").Page;

/** The user's stored answers, as `plan` needs them. */
export interface StoredAnswers {
  preferences: ApplicationPreferences;
  /** Null when the user has no voluntary-disclosures row; it is deletable alone. */
  disclosures: VoluntaryDisclosures | null;
}

/**
 * Marks a `tailored_resumes.id` apart from a `resumes.id` in an option's
 * `value`. The two are both uuids and cannot collide, which is exactly the
 * hazard: a reader of a stored answer has no way to tell which table to look
 * in, and `findResumeFileForUser` would answer "no such resume" rather than
 * "wrong table". Prefixed, a consumer that has not been taught about
 * tailored resumes fails visibly instead.
 *
 * LIVES HERE SINCE TICKET 988c9c9 (it was in ./index.ts). The reason given
 * then was that ./fill.ts had become a consumer -- it refused a tailored
 * choice by name -- and ./index.ts imports ./fill.ts, so the constant could
 * not live in ./index.ts without a cycle. **`a15cda7` deleted that refusal,
 * so that particular cycle is gone**, and this constant stays here anyway:
 * ./index.ts is the consumer now (its `loadResumeFile` routes on the
 * prefix), ./types.ts is where the submission module's shared vocabulary
 * belongs, and moving it back would make an id-space marker live in the same
 * file as one of the two things it keeps apart. Still re-exported from
 * ./index.ts by its `export * from "./types.js"`, so every importer is
 * unaffected either way.
 */
export const TAILORED_RESUME_OPTION_VALUE_PREFIX = "tailored:";

/**
 * THE THREE FACTS CHOOSING A RESUME NEEDS (widened by ticket 988c9c9).
 *
 * `userId` and `applicationId` were the whole argument list until this
 * ticket, and the missing third one is why a resumed job re-asked the
 * identical question forever: `chooseResume` was a pure function of the
 * resume rows, so a re-plan could only ever reach the same `ask`. The
 * user's answer is stored against the JOB (applybot_job_questions.job_id),
 * so without `id` there was nothing to read it back by.
 *
 * Structurally a subset of `ClaimedApplyJob`, which is what production
 * passes (./plan.ts). Narrow on purpose: nothing about choosing a resume
 * depends on the lease, the attempt or the URL, and a test should not have
 * to invent them.
 */
export interface ResumeChoiceContext {
  /** The applybot_jobs row whose stored answers are read back. */
  id: string;
  userId: string;
  applicationId: string;
}

/** §8's seam, with §8's placeholder behaviour until `a98738f` is decided. */
export type ResumeChoice =
  | { kind: "chosen"; resume: ApplyBotPlannedResumeChoice }
  /** No resume at all. The plan asks only if the form needs one (§6.6). */
  | { kind: "none" }
  /** More than one, so ApplyBot does not pick (design §8, candidate 5). */
  | { kind: "ask"; question: ApplyJobQuestionDraft };

/**
 * Who, and for which application, a resume file is being loaded FOR
 * (ticket `a15cda7`).
 *
 * The user alone was enough while only `resumes.id` could be resolved --
 * that table has a `user_id` column of its own. A `tailored_resumes` row
 * does not: it belongs to a user only through `applications.user_id`, and
 * it was written against ONE posting whose employer its text names. So the
 * application is both how ownership is established and the scope that stops
 * a file tailored for one employer being sent to another.
 *
 * A strict subset of `ClaimedApplyJob` on purpose, the same way
 * `ResumeChoiceContext` is: nothing about loading a file depends on the
 * lease, the attempt or the URL.
 */
export interface ResumeFileContext {
  userId: string;
  applicationId: string;
}

/**
 * Whose answers, and on which job (ticket 551ddf0).
 *
 * BOTH, AND NEITHER IS OPTIONAL. `applybot_job_questions` is queried by
 * `job_id` AND `user_id` together -- that is `listApplyJobQuestions`'s own
 * discipline and `applybot-choose-resume.test.ts` pins both halves of it
 * ("does not read another job's answer", "does not read the answer as
 * another USER"). The application is deliberately NOT here: an answer the
 * user typed about this employer's form belongs to the attempt that asked
 * it, not to the application, and widening the scope is how one posting's
 * answer would reach another's.
 *
 * A strict subset of `ClaimedApplyJob`, like `ResumeChoiceContext`: nothing
 * about reading an answer back depends on the lease, the attempt or the URL.
 */
export interface PriorAnswerContext {
  /** The applybot_jobs row whose question rows are read. */
  id: string;
  userId: string;
}

/** The resume's bytes, loaded in `fill` and never earlier. */
export interface ResumeFile {
  fileName: string;
  contentType: string;
  bytes: Buffer;
}

/**
 * Everything the two steps reach outside the page. Injected rather than
 * imported so the database and the Anthropic call are both visible at the
 * one construction site (./index.ts) -- the pattern
 * src/resumes/analysis.ts and src/matching/scoring.ts already follow.
 */
export interface SubmissionDependencies {
  /** Layer 4 (design §3). `disabledFieldMapper` is the feature-off default. */
  fieldMapper: FieldMapper;
  /**
   * The app's accepted upper bound for a salary. A parameter for the
   * reason fields/plan.ts states: even with `MAX_ANNUAL_SALARY_USD` in
   * packages/shared (ticket 5284798), importing it here too would be a
   * fourth copy with nothing forcing it to stay in sync -- a required
   * parameter is what makes every caller supply it explicitly.
   */
  maxAnnualSalaryUsd: number;
  loadAnswers(userId: string): Promise<StoredAnswers>;
  /**
   * Which resume to attach. Takes the JOB, not a (user, application) pair,
   * because the user's stored answer to a previous pause's resume question
   * lives on the job -- see `ResumeChoiceContext`.
   */
  chooseResume(job: ResumeChoiceContext): Promise<ResumeChoice>;
  /**
   * The bytes of the file `chooseResume` settled on, by the id it settled
   * on -- WHICHEVER OF THE TWO ID SPACES THAT ID IS IN (ticket `a15cda7`).
   *
   * TAKES A CONTEXT OBJECT, NOT `(userId, resumeId)`, AND THAT IS THIS
   * TICKET'S CHANGE TO THIS LINE. A `tailored:`-prefixed id names a row in
   * `tailored_resumes`, which belongs to an APPLICATION -- so resolving one
   * needs the application, and the base path needs it for nothing. Three
   * positional strings would have been the cheaper edit and the wrong one:
   * every pre-existing fake of this dependency was written
   * `(userId, resumeId)`, so inserting a third string in the middle would
   * have left each of them reading an applicationId as a resumeId, type-
   * checking cleanly and silently asking the wrong question. An object
   * makes each of those a compile error instead.
   *
   * `ClaimedApplyJob` satisfies it structurally, which is what the one
   * production call site (./fill.ts's `attachResume`) passes.
   */
  loadResumeFile(job: ResumeFileContext, resumeId: string): Promise<ResumeFile | null>;
  /**
   * THE ANSWERS THE USER TYPED INTO THIS JOB'S EARLIER PAUSE CARDS (ticket
   * 551ddf0), oldest first.
   *
   * A SEPARATE DEPENDENCY FROM `loadAnswers`, AND THAT IS THE POINT.
   * `loadAnswers` reads the user's SETTINGS -- preferences and voluntary
   * disclosures, keyed by user, written once and reused by every
   * application. These are keyed by JOB: what this person typed about this
   * posting, for this employer's own wording of a question. Folding them
   * into one call would make `StoredAnswers` mean two different scopes, and
   * ticket `d27018f` is about to add a third thing (an answer the user
   * chooses to SAVE for future applications) that belongs with the first
   * and not with these. Keeping the per-job read on its own is what leaves
   * that decision open.
   *
   * Takes the JOB for the same reason `chooseResume` does: the answer lives
   * on `applybot_job_questions.job_id` and there is nothing else to find it
   * by.
   */
  loadPriorAnswers(job: PriorAnswerContext): Promise<readonly PriorQuestionAnswer[]>;
  /**
   * THE ANSWERS THIS USER ASKED TO KEEP FOR FUTURE APPLICATIONS (ticket
   * 6aff263, Nicole's decision `d27018f`).
   *
   * A THIRD DEPENDENCY, AND A THIRD SCOPE. `loadPriorAnswers` above
   * predicted this one: "ticket `d27018f` is about to add a third thing (an
   * answer the user chooses to SAVE for future applications) that belongs
   * with the first and not with these." It is keyed by USER, like
   * `loadAnswers`, and unlike it the answers are the employer's questions
   * rather than this app's settings.
   *
   * **IT IS A SEPARATE CALL FROM `loadPriorAnswers` BECAUSE ONLY ONE OF
   * THEM NEEDS CONSENT.** Ticket 6aff263 is explicit: `551ddf0` reuses an
   * answer within one application because the user just typed it there;
   * reusing it on a DIFFERENT employer's form is permitted only when the
   * user said so. One query returning both would make that distinction a
   * property of which element a reader happened to look at. Production's
   * implementation is a query over a table whose rows EXIST only with that
   * consent -- see `findSavedAnswersForUser`.
   *
   * TAKES THE USER, NOT THE JOB. There is nothing job-shaped about it: the
   * whole point is that these outlive the application that produced them.
   */
  loadSavedAnswers(userId: string): Promise<readonly SavedQuestionAnswer[]>;
  /**
   * THE COMPANY ON THIS APPLICATION (ticket 6aff263) -- production passes
   * `findCompanyNameForApplication`.
   *
   * THE PLUMBING `6aff263` EXISTS TO PAY, and it is deliberately shaped
   * exactly like `postedSalaryRange` below: one application id in, one
   * application-scoped value out, `null` when there is nothing to find.
   * `f4caf89`'s parent ticket asserted the employer name "reaches the
   * planner already"; it was measured false twice -- `FillPlanInput` had no
   * employer field and nothing under `applybot/` received one, because
   * `company` lives on the `applications` row and a job references it only
   * by `application_id`.
   *
   * WHAT THE PLANNER DOES WITH IT is exactly one thing: re-classify a
   * SAVED answer's question against the employer whose form is being filled
   * now (`consumeSavedAnswer`). It is never a value, never typed, and no
   * other rule consults it.
   */
  employerName(applicationId: string): Promise<string | null>;
  /**
   * RECORDS WHICH SAVED ANSWERS THIS APPLICATION ACTUALLY FILLED FROM
   * (ticket 6aff263) -- `d27018f`'s "how many applications have used it".
   *
   * CALLED FROM `fill`, AFTER THE READ-BACK, AND THAT PLACEMENT IS THE
   * CLAIM. Not from `plan`: a plan is built for every job, including ones
   * that never type a character (a pause, a refused submit control, a user
   * whose capability has no `fill`), and counting those would make the
   * number the user reads mean "ApplyBot thought about using this" rather
   * than "this went out". By the time `fill` calls it, every planned value
   * has been written to the employer's page AND read back off it.
   *
   * IDEMPOTENT PER APPLICATION, which is the acceptance criterion: a job
   * that re-plans or re-fills must count once. Production makes that
   * structural (a primary key plus `ON CONFLICT DO NOTHING`, see
   * `recordSavedAnswerUses`) rather than relying on this being called once.
   *
   * Takes the labels the plan filled from, which is the handle a saved
   * answer is keyed by.
   */
  recordSavedAnswerUses(
    context: SavedAnswerUseContext,
    questionTexts: readonly string[],
  ): Promise<void>;
  /**
   * The pay range stored for THIS posting (design §4.4), or null when none
   * was captured -- a tracker import and a hand-added application have no
   * `application_postings` row at all, and a live-search posting that
   * published no range has the columns NULL.
   *
   * Production passes `findPostedSalaryRangeForApplication` (ticket
   * `13990ad`). Before that query existed this was a documented constant
   * `null` and all three of §4.4's range-relative answers were unreachable;
   * `./index.ts` says what changed.
   */
  postedSalaryRange(applicationId: string): Promise<PostedSalaryRange | null>;
  /** Writes applybot_job_plans. See ./store.ts. */
  recordPlan(job: ClaimedApplyJob, record: ApplyBotPlanRecord): Promise<void>;
  /**
   * Writes design §5.4's observation record (ticket 98c9697). Called by
   * `submit` on every outcome other than a clean positive, and by nothing
   * else -- it is the only durable evidence of which request WAS the
   * submit, and so the only route out of the uncalibrated-vendor default.
   */
  recordSubmitObservation(
    job: ClaimedApplyJob,
    observation: ApplyBotSubmitObservation,
  ): Promise<void>;
  /**
   * NICOLE, 2026-12-29: "Only when you're there."
   *
   *   "The first pass is read-only -- it opens the posting, reads the
   *   form, and records what it cannot answer. The typing happens when the
   *   user comes back."
   *
   * Her reasoning, which is architectural and not only cautious: only one
   * visit ever types, so the bot-detection exposure that was the original
   * reason for the prepare-only posture is not doubled; and the §6.7
   * attestation problem solves itself, because if the user is present when
   * the box needs ticking there is no "ApplyBot ticked it on your behalf
   * after you said yes" path at all.
   *
   * SHE LEFT ONE QUESTION FOR THIS TICKET, verbatim: "Whoever builds #8
   * must decide what the worker does when it reaches the typing step with
   * nobody present -- pause and wait, or not start the fill phase at all
   * -- and say which." **This ticket's answer is: NOT START THE FILL PHASE
   * AT ALL.** A pause is §6.8's shape for a question the user can answer,
   * and "come back and watch this" is not a question: it would occupy the
   * one-active-per-application slot, read on the dashboard as though
   * ApplyBot were stuck on the form, and blur the one distinction the
   * pause vocabulary exists to keep (`needs_human` pre-submit = waiting on
   * an answer). Not filling is what `prep_only` already produces -- a
   * recorded plan, a `succeeded` job, and the user applying from what it
   * found -- so the behaviour already exists, is already rendered, and
   * needs no new state.
   *
   * THE CONSTANT `"absent"` IS GONE AND THIS GATE IS OPEN (2026-12-31,
   * ticket `ca53c77`). What stood here -- "THERE IS NO PRESENCE SIGNAL IN
   * THIS SYSTEM YET, so production passes a documented constant `"absent"`
   * and the fill phase therefore never starts in the unattended queue" --
   * described the fail-closed state between 98c9697 and `ca53c77`, and is
   * retired rather than deleted so a reader who remembers it can see it was
   * answered rather than forgotten. It was, by then, the ONLY gate left:
   * `fbf4c11` retired the destination table (../ats/policy.ts), so for one
   * day a `submit_on_behalf` job got past the mode, the capability and the
   * policy and stopped here, recording `user_not_present`.
   *
   * **Nicole closed the question by changing what presence means**: "I think
   * resume is the presence signal, and we should have it queue and run again
   * when somebody hits resume" (`8452607`, 2026-12-31). So production
   * answers `"present"` for a claimed job the user pressed for, and the
   * honest basis for that is the single `INSERT` in ../jobs.ts, not an
   * observation of anybody's screen. ./index.ts's `userPresence` carries
   * the full argument, what it does not change, and why the name stayed.
   *
   * **ONE CLAUSE CORRECTED 2026-12-31 (ticket `a492791`).** This said "a
   * row reaches this queue only because a signed-in user pressed 'Apply
   * with ApplyBot' or 'Resume'". That single `INSERT` has a SECOND caller
   * -- `scripts/applybot-enqueue.ts`, an operator CLI with no press behind
   * it -- which `ca53c77` named elsewhere and this sentence did not, and
   * once this gate opened such a row submitted for somebody who pressed
   * nothing. The value is therefore no longer a constant: it is read per
   * job from `applybot_jobs.origin`, `"absent"` for anything but `'user'`.
   *
   * THE PARAMETER AND THE TYPE ARE NOT VESTIGIAL. `permissionFor` still
   * refuses on `"absent"` with `source: "user_not_present"`, and the
   * question `8452607` raised and `ca53c77` deliberately did not answer --
   * presence at the moment ApplyBot SUBMITS, minutes after the user walked
   * away -- is answered by giving this function a row to read, and nothing
   * else.
   */
  userPresence(job: ClaimedApplyJob): Promise<ApplyBotUserPresence>;
}

/** Is the user watching this run happen? (Nicole, 2026-12-29.) */
export type ApplyBotUserPresence = "present" | "absent";

/**
 * Design §6.7's "Posting gone / closed / no form" row: `failed`, NOT
 * `needs_human`, "there is nothing the user can answer. Same reasoning as
 * `SsrfBlockedError` being a hard failure."
 */
export class ApplyFormUnreachableError extends Error {
  constructor(reason: string) {
    super(`ApplyBot could not reach an application form: ${reason}`);
    this.name = "ApplyFormUnreachableError";
  }
}

/**
 * The destination policy said `never` (design §7.3). Not a submission
 * question and not something a user can answer by typing: the whole
 * destination is out of scope for automation, so the job fails with the
 * policy's own sentence as its reason.
 */
export class DestinationNotAutomatableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "DestinationNotAutomatableError";
  }
}

/**
 * Read-back found a control holding something other than what the plan
 * said to put there (design §5.1 step 8, §3.1's second mitigation). A hard
 * stop, pre-submit.
 *
 * NO VALUES IN THE MESSAGE -- not the expected one and not the one found.
 * The message is written to `applybot_jobs.error`, which is a human
 * sentence column and not a PII store, and this project has already put a
 * value back into the object database by quoting it in a write-up (see
 * CLAUDE.md). The control's own label says which question went wrong,
 * which is the part a human needs; the plan recorded next to it says what
 * the intended answer was.
 */
export class ReadBackMismatchError extends Error {
  constructor(
    readonly controlId: string,
    readonly label: string,
    readonly detail: string,
  ) {
    super(
      `ApplyBot checked what it typed and found something different in "${label}" (${controlId}): ${detail}. It stopped before submitting.`,
    );
    this.name = "ReadBackMismatchError";
  }
}

/** A control the plan named could not be operated at all (§6.6's first bullet). */
export class ControlNotOperableError extends Error {
  constructor(controlId: string, label: string, detail: string) {
    super(
      `ApplyBot could not fill "${label}" (${controlId}): ${detail}. It stopped before submitting.`,
    );
    this.name = "ControlNotOperableError";
  }
}

/**
 * Maps a plan question to the row shape `applybot_job_questions` stores.
 *
 * A `Record` and not a `switch`, so a new `ApplyBotQuestionShape` fails to
 * COMPILE here rather than falling through to "text". The two vocabularies
 * are deliberately different (see jobs.ts's
 * APPLY_JOB_QUESTION_CONTROL_KINDS): one describes what the extractor found
 * in the DOM, the other what the user is being asked to DO.
 */
const QUESTION_CONTROL_KIND: Record<
  ApplyBotQuestion["shape"],
  ApplyJobQuestionDraft["controlKind"]
> = {
  text: "text",
  // A number is typed into a box like any other text; the pause UI has no
  // numeric kind and inventing one here would outrun child #6.
  number: "text",
  // A yes/no. `choice` with no option list is legal in the schema (the
  // CHECK only forbids options on a NON-choice kind), and child #6 renders
  // the two answers -- this layer must not invent option LABELS that are
  // not on the form.
  boolean: "choice",
  choice: "choice",
  multi_choice: "multi_choice",
  date: "date",
  file: "file",
};

/** True exactly for the kinds `applybot_job_questions` may carry options on. */
function kindTakesOptions(kind: ApplyJobQuestionDraft["controlKind"]): boolean {
  return kind === "choice" || kind === "multi_choice";
}

export function questionDraftFor(question: ApplyBotQuestion): ApplyJobQuestionDraft {
  const controlKind = QUESTION_CONTROL_KIND[question.shape];
  const draft: ApplyJobQuestionDraft = {
    // VERBATIM (§6.8). The visible label the human reads, never a
    // paraphrase and never the accessible name.
    questionText: question.text,
    controlKind,
    // Every question this function builds maps one of the form's own
    // controls, from the plan's `questions` list (design §4.4 item 2's "one
    // rule, two renderings"). A structural notice is never a plan question;
    // see submission/plan.ts's submitRefusalQuestion for the only
    // structural writer.
    //
    // TICKET 439cdbb: ...but "one of the form's own controls" is not the
    // same claim as "the user can answer it here", and this line used to
    // say `kind: "field"` unconditionally, which made it that claim.
    // `never_attestation` is refused on EVERY plan, on the label alone
    // (fields/plan.ts:503-509, design §1 item 2), so the answer a `field`
    // question invites is one the server never reads: the dashboard
    // rendered the attestation as a Yes/No with Resume as its primary
    // action, and each press re-planned, re-refused, appended a duplicate
    // question and spent another $0.22-$0.24. The kind is what tells the
    // dashboard which of those two things this row is; see
    // jobs.ts's APPLY_JOB_QUESTION_KINDS.
    //
    // DELIBERATELY ONLY `never_attestation`, and that is a scope decision
    // rather than a finding. The other seven reasons in `fields/plan.ts`'s
    // NEVER_ANSWER_REASONS re-fire on a re-plan unchanged, so for them the
    // futility is not attestation-specific -- but WHICH of them should stop
    // offering an answer box is a product call, and 439cdbb's is scoped to
    // the one Nicole has seen.
    //
    // TICKET 0550509 IS THE ONE EXCEPTION: `never_own_words` re-fires
    // UNLESS the user's own typed answer is available to transcribe, and
    // even then only if re-deciding the control with own-words
    // classification suppressed (`fields/plan.ts`'s
    // `ownWordsHidesAnotherRefusal`) does not surface another refusal. So
    // offering a `field` box for it is no longer always futile -- it is
    // sometimes how the user's own words get in. A later ticket widening
    // this set changes this expression and nothing else.
    kind: question.reason === "never_attestation" ? "attestation" : "field",
  };
  if (kindTakesOptions(controlKind) && question.options.length > 0) {
    draft.options = question.options.map((option) => ({
      value: option.value,
      label: option.label,
    }));
  }
  // TICKET 5911aec: only a `text` question has a box the card sizes by
  // these. `fields/plan.ts`'s `buildQuestion` already produces
  // `null`/`false` for every other shape TODAY, but that is a fact about
  // its one caller, not something the type of `ApplyBotQuestion` enforces
  // -- `maxLength`/`multiline` are plain `number | null` / `boolean`
  // fields with no correlation to `shape` at the type level.
  //
  // CORRECTED BY REVIEW (`opus`, ticket 5911aec): this guard is
  // LOAD-BEARING, not belt-and-braces. `applybot_job_questions` has a CHECK
  // constraint requiring `max_length IS NULL OR control_kind = 'text'` (and
  // the same shape for `multiline`, migration `1799800000000`) -- without
  // this `if`, a future caller of `questionDraftFor` that ever attached a
  // `maxLength`/`multiline` to a non-text question would have it written
  // straight through to `draft`, and `pauseApplyJobForQuestions`'s insert
  // would then fail with a CHECK violation the caller never saw coming.
  // This `if` is what stops a non-`text` control before the database CHECK
  // ever gets a chance to.
  if (controlKind === "text") {
    if (question.maxLength !== null) draft.maxLength = question.maxLength;
    if (question.multiline) draft.multiline = true;
  }
  return draft;
}
