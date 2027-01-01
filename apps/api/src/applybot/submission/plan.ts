import type {
  ApplicationPreferences,
  ApplyBotFillPermission,
  ApplyBotFillPlan,
  ApplyBotPlanRecord,
  SubmissionMode,
} from "@friendly-job-finder/shared";
import { type DestinationPolicyFn, readAtsContext } from "../ats/read.js";
import type { AtsAdapter } from "../ats/types.js";
import { assertNavigableUrl } from "../browser-job.js";
import { type ControlHandle, readFieldInventory } from "../fields/inventory.js";
import { buildFillPlan } from "../fields/plan.js";
import { claimStructuralAll } from "../fields/structural.js";
import type { InventoryControl, InventoryOption, PriorQuestionAnswer } from "../fields/types.js";
import {
  type ApplyJobQuestionDraft,
  type ClaimedApplyJob,
  STRUCTURAL_PAUSE_OPTIONS,
} from "../jobs.js";
import {
  challengePauseQuestion,
  challengePauseSummary,
  readRenderedChallenge,
} from "./bot-check.js";
import {
  assertAtMostOneFetchedOptionControl,
  fetchOptionsFor,
  fetchedOptionRuleFor,
  unreadableWidget,
} from "./fetched-options.js";
import { locateSubmitControl } from "./submit-control.js";
import {
  type ApplyBotPlanOutcome,
  type ApplyBotUserPresence,
  ApplyFormUnreachableError,
  DestinationNotAutomatableError,
  type PreparedApplication,
  type SubmissionDependencies,
  type SubmissionPage,
} from "./types.js";

/**
 * DESIGN §5.1'S `plan`, STEPS 1-5. The whole contract of this file is one
 * sentence from that section:
 *
 *   "**`plan` -- no user data reaches the page.** Reading a public posting
 *   and its public apply form is what any visitor does."
 *
 * So: this module navigates, reads the DOM, asks the user's own database
 * for their stored answers, builds a plan from them IN NODE, and writes
 * that plan to our own database. The only things it ever hands the page are
 * our own selectors. It calls nothing on a `Locator` but `count()` and
 * `getAttribute()`, and nothing on the `Page` but `url()`, `goto()` and
 * `evaluate()` of a script this repo wrote.
 *
 * A test proves that rather than trusting this comment: it plans a form with
 * a preference set whose every string is a unique sentinel, then reads the
 * whole rendered document back -- `outerHTML` plus every control's live
 * `value` property -- and asserts not one sentinel appears, and that the
 * fixture server recorded no request carrying one.
 */

export interface PlanStepOptions {
  deps: SubmissionDependencies;
  /**
   * The user's own setting. It decides which capability the factory built
   * (./index.ts), and it is passed here only so the recorded plan can say
   * WHICH `prepare_only` applied -- design §6.3's last requirement.
   */
  submissionMode: SubmissionMode;
  /**
   * Whether the capability this `plan` belongs to actually has a `fill` on
   * it. PASSED IN RATHER THAN INFERRED from the mode: a `plan` that
   * inferred "they are submit_on_behalf, so filling is permitted" would
   * hand the worker a `fill` outcome against a capability that cannot
   * fill. (Child #8's `submit` DOES exist as of 98c9697 and production
   * passes one, so in production this is `"present"` for every
   * `submit_on_behalf` job -- but the factory still builds `{ plan }`
   * whenever no `submit` is supplied, which is the shape the tests build.)
   */
  fillCapability: "present" | "absent";
  /**
   * TEST-ONLY, and never passed in production -- see
   * ../ats/read.ts's `DestinationPolicyFn` for why it exists at all.
   * (It was written when `AUTOMATE_ALLOWLIST` was empty, so that proving
   * fill-phase reachability did not require loosening the shipped table.
   * `fbf4c11` has since loosened the table deliberately; the override now
   * serves the opposite purpose -- pinning what a refused destination
   * does.)
   */
  destinationPolicy?: DestinationPolicyFn;
  /**
   * Whether the user is watching this run (Nicole, 2026-12-29: "Only when
   * you're there"). Resolved per job by the factory from
   * `deps.userPresence`; see that field's comment in ./types.ts for the
   * decision this ticket made about an absent user, and `permissionFor`
   * below for where it lands.
   */
  userPresence: ApplyBotUserPresence;
}

/**
 * How far a `navigate` resolution may be followed. ONE hop: the apply form
 * is one link from the posting on every vendor measured (§2.1), and a
 * second hop is the shape of a redirect loop or a careers-site maze. The
 * egress filter sees every hop either way; this bounds how many pages
 * ApplyBot will open looking for a form.
 */
const MAX_APPLY_FORM_HOPS = 1;

export function createPlanStep(
  options: PlanStepOptions,
): (
  page: SubmissionPage,
  job: ClaimedApplyJob,
) => Promise<ApplyBotPlanOutcome<PreparedApplication>> {
  const { deps, submissionMode, fillCapability, userPresence } = options;

  return async function plan(
    page: SubmissionPage,
    job: ClaimedApplyJob,
  ): Promise<ApplyBotPlanOutcome<PreparedApplication>> {
    // ---- Steps 1 and 2: which vendor, where the form is, what the
    // destination policy says. readAtsContext does all three from
    // `page.url()` -- the URL we actually landed on, not the stored one.
    let context = await readAtsContext(page, { destinationPolicy: options.destinationPolicy });
    for (let hop = 0; ; hop++) {
      // THE POLICY IS CONSULTED BEFORE THE FORM IS READ IN DETAIL, and
      // again after every hop: §5.1 step 1 says resolution "may change
      // host", and a `never` destination reached by an apply link is still
      // a `never` destination.
      if (context.policy.policy === "never") {
        throw new DestinationNotAutomatableError(context.policy.reason);
      }
      if (context.applyForm.kind === "already-here") break;
      if (context.applyForm.kind === "not-found") {
        throw new ApplyFormUnreachableError(context.applyForm.reason);
      }
      if (hop >= MAX_APPLY_FORM_HOPS) {
        throw new ApplyFormUnreachableError(
          `after following ${hop} apply link(s) the form is still somewhere else (${context.applyForm.url})`,
        );
      }
      // http(s) only, checked here as well as by the egress proxy: a
      // `javascript:` apply link should die at resolution.
      const target = assertNavigableUrl(context.applyForm.url);
      await page.goto(target.href, { waitUntil: "load" });
      context = await readAtsContext(page, { destinationPolicy: options.destinationPolicy });
    }

    const applyFormUrl = page.url();
    const adapter = context.resolution.adapter;

    // ---- Step 3: the field inventory, with its one-to-one handles.
    // ControlUniquenessError from here is a hard failure by design: an
    // inventory that is not provably one-to-one must not be planned
    // against.
    const { inventory, handles } = await readFieldInventory(page, adapter);

    // ---- §6.3's UNCONDITIONAL ROW, checked here and again at the end of
    // `fill`: a VISIBLE, RENDERED challenge always pauses.
    //
    // READ HERE, ACTED ON AT `:218`, AND THE GAP IS DELIBERATE -- a
    // previous version of this comment claimed the read saved the cost of
    // a layer-4 reading, and it does not: `deps.fieldMapper.map` is called
    // below and the pause returns after it. The ordering that matters is
    // the other one -- the read happens before the submit control, before
    // the plan is built and long before anything is typed, so the page is
    // measured as the user would first see it rather than after ApplyBot
    // has touched it. The pause itself waits until the plan has been
    // RECORDED, because §6.8's last bullet wants the plan recorded
    // alongside every pause: a form that stopped ApplyBot is one whose
    // reviewable artifact is worth the most, not the least. See
    // ./bot-check.ts for why neither the destination policy nor the
    // inventory's own bot-check refusal covers this case.
    const challenge = await readRenderedChallenge(page);

    // ---- Step 5, run BEFORE the plan is built on purpose: locating the
    // submit control costs one page read and no money, and a form ApplyBot
    // cannot submit is one it should stop on before paying for a layer-4
    // reading of it. The plan is still built and recorded below for a
    // refusal -- what the form asks is worth knowing even when ApplyBot
    // cannot finish it -- so this only orders the work, never skips it.
    const submit = await locateSubmitControl(page, adapter);

    // ---- Step 4: the fill plan. Layers 3 and 4 and their agreement rule,
    // the never-answer table, and the resume CHOICE (never the bytes).
    const answers = await deps.loadAnswers(job.userId);
    const structuralClaims = claimStructuralAll(inventory.controls);
    // A THROW from the mapper fails the job rather than producing a plan
    // with no layer-4 reading. That is this ticket's call, which
    // fields/mapper.ts explicitly left to it: a plan built without the
    // second reading fills NOTHING (the agreement rule has nothing to
    // agree with), so presenting it as "here is what ApplyBot would answer"
    // would misdescribe the form rather than report a failure. A pre-submit
    // `failed` job is re-queueable by the user, which is the retry.
    //
    // A `skipped` outcome is different and is NOT a failure: that is the
    // feature being off (no ANTHROPIC_API_KEY), and
    // integrations/anthropic/wiring.ts documents the resulting
    // fills-nothing plan as the intended behaviour.
    const semantic = await deps.fieldMapper.map({ inventory });
    // TICKET 988c9c9: the JOB, not `(job.userId, job.applicationId)`. That
    // pair could not find the user's stored answer, so a resumed job
    // reached the identical `ask` and paused again, forever. The resume
    // decision stays entirely inside `chooseResume`/`resumeChoiceFor` --
    // this file deliberately knows no rule about it, only the call.
    const resumeChoice = await deps.chooseResume(job);
    // TICKET 551ddf0: the answers the user already typed for THIS job, which
    // `buildFillPlan` reads back so that a question already answered is
    // filled rather than asked a second time. A separate dependency from
    // `loadAnswers` above because the scope is different -- that one is the
    // user's settings, this one is this posting's own conversation; see
    // `loadPriorAnswers` in submission/types.ts. Like `chooseResume`, the
    // RULE lives entirely in fields/plan.ts and this file knows only the
    // call.
    const priorAnswers = await deps.loadPriorAnswers(job);
    // TICKET 6aff263: the answers this user asked to keep for FUTURE
    // applications, and the name of the employer whose form this is.
    //
    // TWO CALLS, NOT ONE, AND THEY ANSWER DIFFERENT QUESTIONS. The saved
    // answers are a user-scoped read whose rows exist only where consent
    // was given; the employer name is an application-scoped read, in
    // `postedSalaryRange`'s own shape, and it is the piece `f4caf89`'s
    // parent ticket wrongly believed was already here. Like
    // `chooseResume` and `loadPriorAnswers`, the RULE lives entirely in
    // fields/plan.ts -- this file knows only the calls.
    const savedAnswers = await deps.loadSavedAnswers(job.userId);
    const planInput = {
      inventory,
      preferences: answers.preferences,
      disclosures: answers.disclosures,
      postedSalaryRange: await deps.postedSalaryRange(job.applicationId),
      employerName: await deps.employerName(job.applicationId),
      resume: resumeChoice.kind === "chosen" ? resumeChoice.resume : null,
      maxAnnualSalaryUsd: deps.maxAnnualSalaryUsd,
      structuralClaims,
      semantic,
      priorAnswers,
      savedAnswers,
    };
    let fillPlan = buildFillPlan(planInput);

    // ---- HOISTED ABOVE THE PLAN RECORD (ticket `20576dc`), because the
    // step below is the first thing in `plan` that may TYPE, and it may
    // only do so for a job that is actually permitted to fill. Nothing
    // about the permission itself changed -- it is the same pure call on
    // the same inputs, asked earlier.
    const fillPermission = permissionFor(
      { submissionMode, fillCapability, userPresence },
      context.policy,
      submit.kind === "resolved",
    );

    // ---- Step 4b: the list-backed boxes (ticket `20576dc`).
    //
    // A widget whose options exist only once it has been typed into
    // cannot be planned from the DOM alone: `buildFillPlan` above saw a
    // choice control with NO options and correctly asked. To turn that
    // into a question the user can actually answer -- and, on a resumed
    // job, into the option she already chose -- the options have to be
    // fetched, which means typing a query into the employer's page.
    //
    // NICOLE AUTHORISED EXACTLY THIS, 2027-01-01, and it is the one
    // deliberate exception to "nothing is typed before you answer": what
    // reaches the employer is a location SEARCH, and the widget's own
    // clear-on-blur empties both its fields afterwards, so the form is
    // left as it was found rather than half-filled. See
    // docs/applybot-form-filling.md §5.1 step 6.
    //
    // GATED ON `fillPermission`, which is what keeps the promise that
    // matters most: a `prep_only` job types NOTHING. That user's
    // capability has no `fill` at all, and this step declines here for
    // the same reason -- so "it reads the form and types nothing into the
    // page" stays true word for word for them.
    // AND ON THE CHALLENGE, which `permissionFor` does not read (F1 of this
    // ticket's `fable` review). Without this conjunct the order of
    // operations types a lookup query into a page that is ALREADY showing a
    // bot check, and the pause below then writes "...so ApplyBot stopped
    // without typing anything into it" into the job's own `error` column --
    // a sentence the user reads, made false by the line that typed. The
    // `98c9697` review caught the identical shape mid-fill; this is the
    // same mistake one step earlier.
    //
    // WIDENED HERE RATHER THAN MOVED AFTER THE PAUSE, deliberately. The
    // challenge pause is taken AFTER the plan is recorded, because §6.8
    // wants the plan recorded alongside every pause -- and the plan is
    // what the lookup contributes to. Running the lookup after the pause
    // would mean recording a plan whose options are missing and then
    // recording it again, so the artifact the user reviews would no longer
    // show the choices they were asked about. A second conjunct on the
    // gate costs one line and changes no ordering.
    //
    // NOT a third reading of the page: `challenge` was read at the top of
    // this function, before anything of the user's was in scope.
    const mayLookUp = fillPermission.permitted && challenge.kind !== "rendered";
    if (mayLookUp) {
      const fetched = await fetchListBackedOptions(
        page,
        adapter,
        inventory.controls,
        handles,
        fillPlan,
        answers.preferences,
        priorAnswers,
      );
      if (fetched.size > 0) {
        // REBUILT, NOT PATCHED. The second call is the same pure function
        // on the same inputs with the options now present, so the user's
        // prior answer is resolved by `answeredFillValue` exactly as it is
        // for any other choice control -- against the options this run
        // actually observed, never against a stored list. Teaching this
        // file how to turn an answer into a fill would have been a second
        // implementation of the rule that lives in fields/plan.ts.
        fillPlan = buildFillPlan({
          ...planInput,
          inventory: {
            ...inventory,
            controls: inventory.controls.map((control) => {
              const options = fetched.get(control.controlId);
              return options === undefined ? control : { ...control, options };
            }),
          },
        });
      }
    }
    const record: ApplyBotPlanRecord = {
      version: 1,
      applyFormUrl,
      vendor: context.resolution.vendor,
      destination: { policy: context.policy.policy, reason: context.policy.reason },
      fillPermission,
      resume: resumeChoice.kind === "chosen" ? resumeChoice.resume : null,
      submitControlLabel: submit.kind === "resolved" ? submit.control.label : null,
      plan: fillPlan,
    };
    // RECORDED BEFORE ANY DECISION IS RETURNED. Every branch below either
    // pauses or ends the job, and §6.8's last bullet wants the plan
    // "recorded alongside" in each of them: the reviewable artifact
    // `prep_only` needs, and the best debugging record an adapter bug can
    // have.
    await deps.recordPlan(job, record);

    // ---- §6.3's pause, FIRST among the pauses: a challenge on screen is
    // true of the whole form, while a submit-control refusal is a fact
    // about one control, and the challenge is the more useful thing to
    // tell someone who is going to finish this application by hand.
    if (challenge.kind === "rendered") {
      return {
        kind: "pause",
        summary: challengePauseSummary(challenge),
        questions: [challengePauseQuestion()],
      };
    }

    // ---- Step 5's refusal, which is a pause and not a failure: the user
    // can still apply in their own browser, and a multi-page form is a
    // product fact about that posting rather than a broken job.
    if (submit.kind === "refused") {
      return {
        kind: "pause",
        summary: pauseSummaryForSubmitRefusal(submit.refusal.kind, submit.refusal.detail),
        questions: [submitRefusalQuestion(submit.refusal.kind)],
      };
    }

    // §8's placeholder, and §8 chose its shape: "more than one -> ask".
    // Only when the form actually renders a resume control -- design §4.2's
    // scoping principle is that a preference no form asked about can never
    // cause a pause, and that applies to the resume as much as to a salary.
    if (resumeChoice.kind === "ask" && planWantsAResume(fillPlan)) {
      return {
        kind: "pause",
        // "more than one to choose from", not "you have more than one"
        // (changed 2026-12-29, ticket 0c08b43): an `ask` can now mean one
        // base resume plus the file tailored for this posting, and telling
        // a user with a single resume that she has more than one is a
        // sentence she would rightly argue with. The option list says which
        // files they are.
        summary:
          "This application asks for a resume and there is more than one to choose from, so ApplyBot stopped to ask which one to send.",
        questions: [resumeChoice.question],
      };
    }

    if (!fillPermission.permitted) {
      return { kind: "prepared-only", reason: fillPermission.reason };
    }

    return {
      kind: "fill",
      prepared: {
        job,
        applyFormUrl,
        vendor: context.resolution.vendor,
        adapter,
        inventory,
        handles,
        plan: fillPlan,
        resume: record.resume,
        submitControl: submit.control,
        record,
      },
    };
  };
}

/**
 * Design §6.3's table, as code: WHICH `prepare_only` applied, and how
 * strong the guarantee behind it is.
 *
 * The `submission_mode` branch is the structural one -- a capability with
 * no `fill` on it (§5.5) -- and it is checked FIRST so the recorded reason
 * names the user's own setting rather than the site's policy when both
 * apply. "That's your setting" is the answer the user can act on.
 */
/**
 * Fetch the options for every list-backed control on this form, keyed by
 * `controlId`. Empty when the form has none, which is every vendor but
 * Lever today.
 *
 * WHAT IT TYPES, and the order is the point. A resumed job types the
 * answer the USER ALREADY CHOSE; a first run types her stored preference,
 * purely as a search term. Neither is an answer to the form: both are
 * queries, and whatever comes back is put to her rather than acted on.
 *
 * WHY HER CHOSEN ANSWER RATHER THAN HER STORED CITY ON A RESUME -- stated
 * as the ASSUMPTION it is, not as a measurement. The intent is that
 * querying the canonical string returns the option it names, so her choice
 * is in the list that comes back and `answeredFillValue` can match it.
 * Whether Lever's geocoder actually re-queries its own canonical names to
 * themselves is NOT measured -- the committed fixture's geocoder is
 * invented, and a mutant that types the stored city here survives because
 * a prefix matcher cannot tell the two apart (noted by this ticket's
 * `fable` review).
 *
 * It is safe to be wrong about: if the canonical string comes back with no
 * match, `answeredOptionValueMatch` finds nothing, the control keeps its
 * `ask`, and the user is asked again. The failure is a re-ask, never a
 * wrong city -- which is the asymmetry this whole ticket turns on.
 *
 * A CONTROL THAT IS NOT BEING ASKED ABOUT IS LEFT ALONE. The only entries
 * considered are `ask`s -- if `buildFillPlan` already refused this control
 * for a never-answer reason, or filled it from a prior answer that needed
 * no list, there is nothing here to learn and no reason to touch the page.
 */
async function fetchListBackedOptions(
  page: SubmissionPage,
  adapter: AtsAdapter,
  controls: readonly InventoryControl[],
  handles: ReadonlyMap<string, ControlHandle>,
  plan: ApplyBotFillPlan,
  preferences: ApplicationPreferences,
  priorAnswers: readonly PriorQuestionAnswer[],
): Promise<Map<string, InventoryOption[]>> {
  const found = new Map<string, InventoryOption[]>();
  const candidates = controls.filter((control) => control.optionsAreFetched === true);
  if (candidates.length === 0) return found;
  // Refuses a form carrying two of these rather than risking one widget's
  // options being offered as the other's. See ./fetched-options.ts.
  assertAtMostOneFetchedOptionControl(controls);

  const asked = new Set(
    plan.entries.filter((entry) => entry.action === "ask").map((entry) => entry.controlId),
  );
  for (const control of candidates) {
    if (!asked.has(control.controlId)) continue;
    const rule = fetchedOptionRuleFor(adapter, handles.get(control.controlId));
    if (rule === null) continue;
    const query = lookupQueryFor(control, plan, preferences, priorAnswers);
    if (query === null) continue;
    const handle = handles.get(control.controlId);
    if (handle === undefined) continue;
    const outcome = await fetchOptionsFor(
      page,
      rule,
      control,
      page.locator(handle.members[0].selector),
      query,
    );
    // A TIMEOUT STOPS THE JOB (F2 of this ticket's `fable` review). It is
    // not `no_results`: the widget was asked and never answered, so
    // nothing is known about the place the user stored, and treating it
    // as an empty list would become "ApplyBot could not look this up" --
    // a claim about her data made from a slow network.
    if (outcome.kind === "timed_out") throw unreadableWidget(control);
    // `no_results` deliberately records NOTHING: with no options the
    // control keeps the `ask` it already has, and the user is asked with
    // the honest shape -- a box whose suggestions did not include her
    // place -- rather than an empty list pretending to be a choice.
    if (outcome.kind === "options") found.set(control.controlId, outcome.options);
  }
  return found;
}

/**
 * The string to look up: the user's own prior answer for this control if
 * she has given one, else her stored preference.
 *
 * NEVER A MODEL-AUTHORED STRING and never a composition -- the same rule
 * the fill values themselves follow. A control with neither returns null
 * and is simply asked, which is what happens today.
 */
function lookupQueryFor(
  control: InventoryControl,
  plan: ApplyBotFillPlan,
  preferences: ApplicationPreferences,
  priorAnswers: readonly PriorQuestionAnswer[],
): string | null {
  const label = control.visibleLabel.trim();
  for (let i = priorAnswers.length - 1; i >= 0; i--) {
    const prior = priorAnswers[i];
    if (prior.questionText.trim() !== label) continue;
    if (typeof prior.answer === "string" && prior.answer.trim() !== "") {
      return prior.answer.trim();
    }
  }
  const entry = plan.entries.find(
    (candidate) => candidate.controlId === control.controlId && candidate.action === "ask",
  );
  const key = entry?.action === "ask" ? entry.preferenceKey : null;
  if (key === null || key === undefined) return null;
  // Read by key rather than switched on: this asks only "is there a
  // stored STRING under this key", and a key whose preference is not a
  // plain string (a number, a list, a composition) correctly answers no.
  const stored = (preferences as unknown as Record<string, unknown>)[key];
  return typeof stored === "string" && stored.trim() !== "" ? stored.trim() : null;
}

export function permissionFor(
  capability: {
    submissionMode: SubmissionMode;
    fillCapability: "present" | "absent";
    userPresence: ApplyBotUserPresence;
  },
  policy: { policy: string; reason: string },
  submitControlResolved: boolean,
): ApplyBotFillPermission {
  if (capability.submissionMode === "prep_only") {
    return {
      permitted: false,
      source: "submission_mode",
      reason:
        "Your ApplyBot setting is to prepare applications and let you submit them yourself, so ApplyBot read this form and wrote down what it would answer without typing anything into it.",
    };
  }
  if (capability.fillCapability === "absent") {
    // `submission_mode` is §6.3's name for the STRUCTURAL row -- "worker
    // holds { plan }", "the capability is absent" -- and that is exactly
    // this case, whatever put the worker there. NOTHING PUTS PRODUCTION
    // HERE ANY MORE: child #8 (98c9697) built `submit` and
    // scripts/applybot-worker.ts passes one, so a `submit_on_behalf` job
    // always has a `fill`. The branch stays because the factory's `submit`
    // is still optional by design (./index.ts says why) and because
    // filling a form nothing can submit is the §5.0 exposure -- a
    // capability built without one must still refuse rather than fill.
    //
    // THE WORD "yet" CAME OUT OF THIS SENTENCE ON 2026-12-30 (`fbf4c11`).
    // It read "ApplyBot cannot send applications on your behalf YET",
    // which is a build-state claim -- the exact kind this ticket exists to
    // stop shipping -- and it was false the moment 98c9697 landed. The
    // sentence now says something true of THIS RUN, which is all a
    // permission reason is ever entitled to say.
    return {
      permitted: false,
      source: "submission_mode",
      reason:
        "ApplyBot isn't able to send this one on your behalf, so it prepared the application and left the submit to you.",
    };
  }
  if (policy.policy !== "automate") {
    return { permitted: false, source: "destination_policy", reason: policy.reason };
  }
  if (capability.userPresence !== "present") {
    // NICOLE, 2026-12-29: "Only when you're there." See `userPresence` in
    // ./types.ts for the full decision and for why an absent user means
    // "do not start the fill phase" rather than "pause and wait".
    //
    // PRODUCTION REACHES THIS BRANCH FOR OPERATOR-ENQUEUED ROWS
    // (2026-12-31, ticket `a492791`), AND THIS PARAGRAPH SAID THE OPPOSITE
    // UNTIL IT DID. What stood here was: "PRODUCTION NO LONGER REACHES THIS
    // BRANCH (2026-12-31, `ca53c77`): `buildSubmissionDependencies` answers
    // `"present"` for every claimed job ... every row on this queue was put
    // there by a press of 'Apply with ApplyBot' or of Resume." That was
    // true of `ca53c77`'s constant and ONE ROW-CLASS TOO GENEROUS about the
    // queue: `enqueueApplyJob`'s second caller is `scripts/applybot-
    // enqueue.ts`, an operator CLI with no press behind it, and once this
    // gate opened such a row became indistinguishable from a pressed one --
    // filled and SUBMITTED to a real employer for somebody who pressed
    // nothing. `a492791` closed that by giving the row an `origin` and
    // having `buildSubmissionDependencies` answer `"absent"` for anything
    // that is not `'user'`, so THIS IS THE REFUSAL AN OPERATOR ROW NOW
    // GETS, in production, today. Nothing in this function changed to make
    // that happen -- its input did.
    //
    // For one day between `fbf4c11` and `ca53c77` this was also the
    // operative branch for EVERY job, and the reason a user saw flipped
    // from `destination_policy` to `user_not_present`; before `fbf4c11` the
    // policy declined first and this was unreachable.
    //
    // IT STAYS, AND IT WAS NEVER DEAD CODE. It is one of the four refusals
    // `permissionFor` is: a capability constructed with `"absent"` must
    // still fill nothing, which is what makes "the user's own gesture is
    // the only thing that starts a fill" checkable rather than asserted.
    // The sentence that used to end this paragraph -- "the branch a future
    // presence rule (presence at the moment of SUBMIT -- `8452607`'s open
    // question) switches back on by changing one dependency and no logic
    // here" -- predicted `a492791` exactly, and `a492791` took it up on the
    // mechanism while leaving `8452607`'s narrower question open.
    //
    // THE SENTENCE BELOW WAS REWRITTEN WITH THE GATE, and it had to be.
    // It read: "ApplyBot only types into an application while you're there
    // to see it happen, so this first pass read the form and wrote down
    // what it would answer without touching it." That is a claim about the
    // PRODUCT, and `ca53c77` made it false -- ApplyBot now types for a
    // `submit_on_behalf` user without anyone watching, by her own decision.
    // Unreachable in production is not a reason to leave it: it renders the
    // day any dependency answers `"absent"`, it is the exact class of copy
    // `fbf4c11` exists to stop shipping, and a false sentence waiting in a
    // branch is harder to find than one on screen. What replaces it says
    // only what is true of THIS RUN, which is all a permission reason is
    // ever entitled to say (the same correction `fbf4c11` made two branches
    // up, where "yet" came out).
    return {
      permitted: false,
      source: "user_not_present",
      reason:
        "ApplyBot could not confirm you asked for this particular run, so it read the form and wrote down what it would answer without typing anything into it.",
    };
  }
  if (!submitControlResolved) {
    // Unreachable in practice -- a refused submit control pauses before
    // this value is read -- but filling a form ApplyBot cannot submit is
    // the exposure §5.0 exists to prevent, so the permission says no
    // rather than relying on the caller's order.
    return {
      permitted: false,
      source: "destination_policy",
      reason: "ApplyBot could not identify this form's submit button, so it did not fill it in.",
    };
  }
  return { permitted: true };
}

/** Does this form have a resume control at all? (design §4.2's scoping.) */
function planWantsAResume(plan: ApplyBotFillPlan): boolean {
  return plan.entries.some((entry) => entry.preferenceKey === "resumeFile");
}

function pauseSummaryForSubmitRefusal(kind: string, detail: string): string {
  if (kind === "multi_page") {
    return `ApplyBot only fills single-page applications, and ${detail}. It wrote down what it would answer and stopped.`;
  }
  return `ApplyBot would not be able to send this application: ${detail}. It wrote down what it would answer and stopped.`;
}

/**
 * A pause needs at least one question -- jobs.ts refuses one with none,
 * because needs_human with nothing to answer is a job the user can never
 * release.
 *
 * THESE ARE NOT FORM QUESTIONS, and §6.8's "exactly as the user would read
 * it on the form" cannot apply to them: the thing ApplyBot got stuck on is
 * the form's SHAPE, not one of its fields. Flagged on af70329 as the one
 * place the pause record's contract is stretched; ticket b1f1a40 (child
 * #6, the ticket that makes a pause visible to a user at all) is where
 * that stretch had to become visible on the dashboard rather than just in
 * this comment.
 *
 * CORRECTED IN b1f1a40's REVIEW: this used to phrase the text as a
 * question -- "Would you like to finish it yourself?" -- and the dashboard
 * has no way to accept an answer to it (the structural branch renders a
 * notice, deliberately no input; see STRUCTURAL_PAUSE_OPTIONS below).
 * Resuming does not help either: `plan` re-reads the same page and hits
 * the same refusal, so the job pauses again with a near-duplicate question
 * appended (ordinals continue rather than restart -- see
 * pauseApplyJobForQuestions), and nothing short of a dedicated abandon
 * path (filed separately) ever clears it. So the text now STATES the fact
 * and points at the one real action -- the apply link the plan recorded,
 * which the dashboard renders alongside this notice -- rather than asking
 * for an answer the UI cannot take.
 *
 * `kind: "structural"` is what actually tells the dashboard this apart
 * from an ordinary yes/no FIELD question, which ALSO has `controlKind:
 * "choice"` with no options (see submission/types.ts's questionDraftFor)
 * -- see ApplyJobQuestionKind's own comment in jobs.ts.
 * `options: STRUCTURAL_PAUSE_OPTIONS` (a PRESENT, EMPTY array) stays for
 * presentation -- this is a `controlKind: "choice"` with nothing to
 * choose -- but as of ticket fa0a422 it is `kind`, not `options`, that
 * `isStructuralPauseQuestion` reads.
 */
function submitRefusalQuestion(refusalKind: string): ApplyJobQuestionDraft {
  return {
    questionText:
      refusalKind === "multi_page"
        ? "This application has more than one page, so ApplyBot did not fill it in. Open the application and finish it yourself."
        : "ApplyBot could not find the button that sends this application, so it did not fill it in. Open the application and finish it yourself.",
    controlKind: "choice",
    options: STRUCTURAL_PAUSE_OPTIONS,
    kind: "structural",
  };
}
