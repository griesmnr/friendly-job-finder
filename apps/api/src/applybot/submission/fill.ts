import type { ApplyBotFillEntry, ApplyBotFillValue } from "@friendly-job-finder/shared";
import type { Locator } from "playwright";
import { buildSelectedOptionsScript, buildValidityProbeScript } from "../ats/dom-probe.js";
import {
  type ControlHandle,
  type ControlHandleMember,
  optionKeyOf,
  resolveControl,
} from "../fields/inventory.js";
import type { InventoryControl } from "../fields/types.js";
import type { ApplyJobQuestionDraft, ClaimedApplyJob } from "../jobs.js";
import {
  challengePauseQuestion,
  midFillChallengePauseSummary,
  readRenderedChallenge,
} from "./bot-check.js";
import { chooseFetchedOption, fetchedOptionRuleFor } from "./fetched-options.js";
import { installSubmissionObserver } from "./observer.js";
import { resolveSubmitControl } from "./submit-control.js";
import {
  type ApplyBotFillOutcome,
  ControlNotOperableError,
  type PreparedApplication,
  ReadBackMismatchError,
  type SubmissionDependencies,
  type SubmissionPage,
  questionDraftFor,
} from "./types.js";

/**
 * DESIGN §5.1'S `fill`, STEPS 6-9: "the user's data goes into the page.
 * Only ever reached when something will actually be submitted."
 *
 * **"SOMETHING" IS NOW NICOLE (ticket 35b79cd, 2027-01-01).** This step's
 * successful ending used to be `{ kind: "filled" }`, which the worker read
 * as "submit it"; it is now `{ kind: "hold" }`, which the worker reads as
 * "hold this page open and stream it to her, and submit only if she presses
 * Submit". §5.1's sentence survives that unchanged -- the user's data still
 * only goes into a page that is going to be submitted -- but WHO presses the
 * control is different, and the last lines of this function carry the
 * argument and the measurement behind it. Read those before changing them.
 *
 * Nothing in this file runs for a `prep_only` user, and not because it
 * checks: the capability that user's job is handed has no `fill` property
 * on it at all (design §5.5, ./types.ts, ../worker.ts). That is the whole
 * point of the union -- "a bug in the fill code cannot leak a prep-only
 * user's PII into an employer's page".
 *
 * NOTHING HERE TOUCHES THE DISK. The resume reaches `setInputFiles` as an
 * in-memory Buffer with its stored name and content type (§8's mechanics,
 * consistent with f8c096b). There is no `node:fs` import in this module and
 * a test asserts there is none, because the absence is the property.
 */

/**
 * Per-operation bound. runBrowserJob sets the page's default timeout to
 * the NAVIGATION timeout (30s), which is the wrong unit for typing into a
 * box that is already on screen: a form with twenty controls could
 * otherwise spend ten minutes failing. A control that is not actionable in
 * five seconds is one this job should stop on and say so.
 */
export const CONTROL_ACTION_TIMEOUT_MS = 5_000;

export interface FillStepOptions {
  deps: SubmissionDependencies;
}

export function createFillStep(
  options: FillStepOptions,
): (
  page: SubmissionPage,
  job: ClaimedApplyJob,
  prepared: PreparedApplication,
) => Promise<ApplyBotFillOutcome> {
  const { deps } = options;

  return async function fill(
    page: SubmissionPage,
    job: ClaimedApplyJob,
    prepared: PreparedApplication,
  ): Promise<ApplyBotFillOutcome> {
    const controls = new Map(
      prepared.inventory.controls.map((control) => [control.controlId, control]),
    );
    /**
     * controlId -> the file name `fill` actually attached.
     *
     * NOT `prepared.resume.fileName`, which is the name `plan` recorded.
     * The two differ when the user renames or replaces the resume between
     * the two steps, and reading back against the stale copy would fail a
     * job that attached exactly the right file. `./index.ts` already takes
     * the CONTENT TYPE from the row for the same reason; this is the other
     * half of it.
     */
    const attached = new Map<string, string>();

    // ---- Step 6. ANY ask pauses, and pauses BEFORE anything is typed.
    // The plan's questions are the whole list, in form order; §4.4 item 2's
    // "one rule, two renderings" is this branch -- `submit_on_behalf` turns
    // them into a pause, `prep_only` lists them, and the rendering belongs
    // to the worker rather than to the plan.
    if (prepared.plan.questions.length > 0) {
      // Mapped ONCE and handed to both (ticket 439cdbb): the summary now
      // depends on each draft's `kind`, not just on how many there are, so
      // counting the plan's questions and mapping them separately would be
      // two readings of one list that could disagree.
      const questions = prepared.plan.questions.map(questionDraftFor);
      return {
        kind: "pause",
        summary: pauseSummary(questions),
        questions,
      };
    }

    const filled = prepared.plan.entries.filter(
      (entry): entry is ApplyBotFillEntry => entry.action === "fill",
    );

    // ---- Step 7. Set every value by `controlId` handle -- never by the
    // page's own id, which is data and not identity (design §3 layer 2).
    for (const entry of filled) {
      const control = controls.get(entry.controlId);
      if (control === undefined) {
        // The plan is built from this very inventory, so this cannot
        // happen without the two having been mixed up between jobs.
        throw new ControlNotOperableError(
          entry.controlId,
          entry.label,
          "it is not in the inventory this plan was built from",
        );
      }
      await applyValue(page, prepared, control, entry, deps, job, attached);
    }

    // ---- Step 8. READ BACK every filled value FROM THE HANDLE IT WAS
    // WRITTEN TO, and compare to the plan. Done as a second pass rather
    // than after each write: a vendor that re-renders the form when one
    // field changes (Ashby re-renders after a resume attach) can undo an
    // earlier write, and a per-write check would have already passed.
    for (const entry of filled) {
      const control = controls.get(entry.controlId);
      if (control === undefined) continue;
      await readBack(page, prepared, control, entry, attached);
    }

    // ---- TICKET 6aff263: WHICH SAVED ANSWERS THIS APPLICATION ACTUALLY
    // USED -- `d27018f`'s "how many applications have used it".
    //
    // **HERE, AND NOT IN `plan`, BECAUSE THIS IS THE FIRST LINE AFTER
    // WHICH THE SENTENCE IS TRUE.** Every value above has been typed into
    // the employer's own page (step 7) and read back off it (step 8), so
    // "this saved answer was used on this application" is a statement
    // about what happened rather than about what was intended. A plan is
    // built for every job, including ones that type nothing at all -- a
    // pause, a refused submit control, a capability with no `fill` -- and
    // counting those would make the number the user reads in her
    // preferences mean "ApplyBot considered this", which is not what the
    // column is for and not what she asked to see.
    //
    // BEFORE THE VALIDATION SWEEP AND THE MID-FILL CHALLENGE READ, both of
    // which can still stop this job. That is deliberate and it is the
    // honest side of the line: those two can abandon a form that has
    // already been filled, and the answer reached the employer's page
    // either way. What is counted is "this answer went into a real form",
    // which is exactly what the user needs to decide whether it is still
    // the answer she wants going out.
    //
    // NOT WRAPPED IN A CATCH. A failure here fails the job, pre-submit,
    // where the user can re-queue it -- the same contract `recordPlan` has
    // in `plan`. Swallowing it would under-report the count silently, and
    // a count that is quietly wrong is worse than a job that says so.
    //
    // ONE CALL FOR THE WHOLE FORM, and idempotent per application on the
    // other side (see `recordSavedAnswerUses`), so a re-filled job counts
    // once however many times it gets here.
    await deps.recordSavedAnswerUses(
      job,
      filled.filter((entry) => entry.derivation === "saved_answer").map((entry) => entry.label),
    );

    // ---- Step 9. The pre-submit validation sweep, asked of the BROWSER
    // rather than of our own inventory -- an independent second opinion is
    // the only kind worth having here.
    await assertNothingInvalid(page, prepared);

    // ---- §6.3's unconditional row, asked a SECOND time (ticket 98c9697).
    // `plan` already refused a form with a challenge on screen, and this
    // is the case that one cannot catch: a vendor that renders its
    // challenge in response to the form being touched -- a resume attach,
    // the last required box -- has drawn it since. Asked after the writes
    // and before the boundary, which is the last moment a pause is still
    // free.
    //
    // THE FORM IS ALREADY FILLED BY THIS POINT, and pausing here therefore
    // leaves the user's answers in a page that will be thrown away, which
    // is exactly the §5.0 exposure this split exists to avoid. It is the
    // lesser of the two: the alternative is clicking submit underneath a
    // challenge nobody solved, which is both a likely silent failure and
    // the never-list's "prove you're human" item.
    //
    // AND THEREFORE ITS OWN SENTENCE. `plan`'s summary says ApplyBot
    // "stopped without typing anything into it", which is true there and
    // false here -- `filled` has been written to the page by step 7 above.
    // `midFillChallengePauseSummary` takes the count so the sentence the
    // user reads in their job's `error` column describes what actually
    // happened to their application. Importing `challengePauseSummary`
    // here instead is the regression; it has a test.
    const challenge = await readRenderedChallenge(page);
    if (challenge.kind === "rendered") {
      return {
        kind: "pause",
        summary: midFillChallengePauseSummary(challenge, filled.length),
        questions: [challengePauseQuestion()],
      };
    }

    // The submit control was resolved in `plan`, before any of this ran.
    // Re-resolving it here, pre-submit, is what lets §5.2's `submit` be a
    // single click with no searching: if the page moved it while the form
    // was being filled, this job stops on THIS side of the boundary.
    await resolveSubmitControl(page, prepared.adapter, prepared.submitControl);

    // ---- Step 10 (design §5.1), AND IT IS THE LAST THING `fill` DOES.
    //
    // "The response listener must be attached before the click, and
    // attaching it is not an irreversible act, so it belongs on this side
    // of the boundary" (§5.4's first ordering rule). `submit` refuses to
    // click at all if it finds no observer attached to its page -- a
    // refusal on the safe side -- so this line is load-bearing rather than
    // preparatory, and removing it stops submission entirely instead of
    // producing an unobserved click.
    //
    // Attached AFTER every write above, not before, for one measured
    // reason: filling a form makes requests of its own on a React vendor
    // (Ashby re-renders after a resume attach), and the observation record
    // §5.4 wants is of the SUBMIT, not of the typing. The matcher would
    // reject those requests anyway; keeping them out of the record keeps
    // it readable by the operator who has to calibrate a vendor from it.
    installSubmissionObserver(
      page,
      prepared.adapter.submit.kind === "declared" ? prepared.adapter.submit.matcher : null,
    );

    // ---- AND THE FORM IS NOW WAITING FOR A HUMAN (ticket 35b79cd, step 3
    // of the four Nicole approved on 2027-01-01, epic 389767f).
    //
    // **THIS LINE IS THE PRODUCT CHANGE. It used to be
    // `return { kind: "filled" }`, which the worker read as "cross the
    // submit boundary and press Submit".** It now hands the filled page
    // back to be HELD OPEN, streamed to her dashboard, and submitted by her
    // if she presses Submit -- and never submitted at all if she does not.
    //
    // HER DECISION, in her own words (`389767f` #5, 2027-01-01), chosen
    // over "make submit-on-behalf trustworthy instead": **"Keep the session
    // alive and let me click in"** -- ApplyBot fills everything, holds the
    // live page open, and she presses Submit herself, in that session. And
    // the priority she set the same night: "we should be definitely
    // focusing on the path that fills and then the user has to submit."
    //
    // THE EVIDENCE BEHIND IT, because the cost of being wrong here is an
    // application nobody can get back. On 2027-01-01 she ran three real
    // applications under `submit_on_behalf` across three different
    // employers, all Lever. All three pressed Submit. All three produced
    // the identical outcome: `submit_attempted_at` set, `needs_human`, 11
    // non-GET requests -- every one to `api.hcaptcha.com` or
    // `www.linkedin.com`, NONE to Lever's own submit endpoint -- and no
    // confirmation email. Lever invokes a bot check AT SUBMIT TIME (ticket
    // af267d5), which is why §6.3's pre-fill challenge read sees nothing.
    // Identical counts and hosts across three employers is structural. So
    // on this class of site the submission did not happen at all and
    // **each attempt permanently burned one application**: the row is past
    // the write-once boundary and unrecoverable by her own decision
    // (`8d6db9b`), and three of hers are stuck there now.
    //
    // **SHE IS THE HUMAN WHO CAN SATISFY THAT CHECK AND APPLYBOT IS NOT.**
    // That is the whole of it. Pressing Submit on her behalf is not a
    // slightly-worse way to do what she wants; on this vendor it is a way
    // of destroying an application while telling her nothing. Holding the
    // page costs her one queue slot for up to the TTL and sends nothing if
    // she walks away -- which is the cheap side of every trade here.
    //
    // WHAT THIS DOES *NOT* DECIDE, and it is hers: whether
    // `submission_mode` should still be SPELLED `submit_on_behalf`, and
    // whether ApplyBot should ever press Submit itself again on a vendor
    // measured not to gate it (`389767f`: "Whether `submit_on_behalf`
    // survives at all" is explicitly undecided; step 4 is where the
    // vocabulary is settled). `{ kind: "filled" }` is still in the union
    // and the worker still honours it; nothing in production returns it.
    return { kind: "hold" };
  };
}

/**
 * The one-line status `applybot_jobs.error` carries for a pause -- the
 * sentence the dashboard shows under the company and role, before anything
 * is expanded (`ApplyBotNeedsInputSection.tsx`), and the only part of a
 * pause a user scanning the list reads at all.
 *
 * EXPORTED FOR ITS TESTS, which is a seam worth paying for rather than a
 * convenience: every branch below is a user-visible sentence, two of them
 * pluralise, and the alternative is reaching them only through a browser
 * fixture that happens to have the right mix of controls on it.
 *
 * TICKET 439cdbb -- IT USED TO COUNT ATTESTATIONS, and that made the card
 * contradict itself on exactly the pause this ticket is about. An
 * attestation-only pause read "ApplyBot needs one answer before it can fill
 * this application in." directly above a notice saying there is nothing to
 * answer here; a pause with two attestation boxes and one real question
 * claimed "3 answers" when one was answerable. The count is now of the
 * questions she can actually answer HERE, and when that count is not the
 * whole story the sentence stops leading with it.
 *
 * WHY THE WORDING MATCHES THE NOTICE BENEATH IT. "doesn't tick" is the same
 * verb and the same present tense as the attestation notice's "ApplyBot
 * doesn't tick a box that certifies something on your behalf" -- the two
 * have to read as one thought rather than two systems talking, and neither
 * may promise what ApplyBot will ALWAYS do, since Nicole's attestation
 * position is open. "a box it doesn't tick for you" is also deliberately
 * not "a box only you can tick": the second claims she is the only one who
 * ever could, which is hers to decide and not ours to assert.
 *
 * RETIRED 2026-12-31 (`a4fd1a7`): she decided -- "Settled -- it never
 * attests." Caught by that ticket's own `opus` review, one layer down: the
 * notice beneath this headline strengthened from "doesn't" to "will never",
 * and the paragraph above's whole argument was that the two have to read
 * as one thought, so leaving this one hedged recreated, inside a single
 * card, the exact two-surfaces-disagree defect the ticket was filed to
 * fix. Strengthened to match below -- "it doesn't tick for you" to "it
 * will never tick for you" -- for the same reason the notice did: the
 * hedge protected against retracting a stronger promise while her answer
 * was pending, and that protection has nothing left to do now that she
 * has answered. The paragraph above's second half (not "a box only you
 * can tick") is untouched by her decision and still holds: she decided
 * ApplyBot never will, not that she is the only one who ever could have.
 */
export function pauseSummary(questions: readonly ApplyJobQuestionDraft[]): string {
  const attestations = questions.filter((question) => question.kind === "attestation").length;
  const answerable = questions.length - attestations;

  if (attestations === 0) {
    return answerable === 1
      ? "ApplyBot needs one answer before it can fill this application in."
      : `ApplyBot needs ${answerable} answers before it can fill this application in.`;
  }

  const boxes = attestations === 1 ? "a box" : `${attestations} boxes`;
  const stopped = `ApplyBot stopped on ${boxes} it will never tick for you, so this application is yours to finish.`;
  if (answerable === 0) return stopped;
  return answerable === 1
    ? `${stopped} It couldn't answer one other question either.`
    : `${stopped} It couldn't answer ${answerable} other questions either.`;
}

// --------------------------------------------------------------------------
// Writing
// --------------------------------------------------------------------------

async function handleFor(
  page: SubmissionPage,
  prepared: PreparedApplication,
  controlId: string,
  optionValue?: string,
): Promise<Locator> {
  return await resolveControl(page, prepared.handles, controlId, optionValue);
}

/**
 * ONE RULE FOR BOTH OPTION PATHS (ticket 9e2933a).
 *
 * A group whose members do not all carry a DISTINCT option key cannot be
 * addressed per option at all -- the lookup would hand back the first
 * member for every one of them, which is the "two controls made
 * indistinguishable" failure the whole handle mechanism exists to prevent.
 * So it stops instead of ticking something at random.
 *
 * `resolveControl` refuses this too, and refusing there is what makes the
 * property true everywhere rather than only where someone remembered to
 * ask. This exists on top of it for ONE reason: the sentence. A refusal
 * from `resolveControl` reaches the user through `applyValue`'s catch as
 * "the option value could not be set (ControlUniquenessError)", which
 * tells someone watching ApplyBot stall nothing at all. This names the
 * control the human can see and says what is actually wrong with it.
 *
 * This guard used to live on the checkbox-GROUP path only, keyed on
 * `member.optionValue === null`. The singular radio/checkbox path had
 * nothing, which is the asymmetry 9e2933a was filed about -- and keying on
 * the raw attribute also missed a group whose options share a real
 * `value`. Both are now the same question, asked once.
 */
function assertOptionsAreDistinguishable(
  control: InventoryControl,
  handle: ControlHandle,
  optionKey: string,
): void {
  if (handle.members.filter((member) => optionKeyOf(member) === optionKey).length > 1) {
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      "this group's options cannot be told apart, so ApplyBot will not guess which one to tick",
    );
  }
}

/** One member of a radio/checkbox group, addressed by the option it carries. */
async function memberLocator(
  page: SubmissionPage,
  prepared: PreparedApplication,
  control: InventoryControl,
  member: ControlHandleMember,
  memberCount: number,
): Promise<Locator> {
  const handle = prepared.handles.get(control.controlId);
  if (handle !== undefined && memberCount > 1) {
    assertOptionsAreDistinguishable(control, handle, optionKeyOf(member));
  }
  // ADDRESSED BY THE PUBLISHED KEY, not by `optionValue ?? undefined`
  // (9e2933a). The old form passed `undefined` for a value-less member,
  // which resolves `members[0]` -- the FIRST member, whichever one it was
  // asked about. The guard above meant that never happened, but it also
  // meant this call depended on the guard for its CORRECTNESS and not
  // only for its message. `resolveControl` now refuses the same ambiguity
  // on its own, so removing the guard above costs the sentence and not
  // the safety -- measured, by removing it: the job still stops.
  return await handleFor(page, prepared, control.controlId, optionKeyOf(member));
}

/**
 * One value into one control. Every branch addresses the control through
 * `resolveControl`, which re-verifies at use time that the element is still
 * the one the inventory measured.
 */
async function applyValue(
  page: SubmissionPage,
  prepared: PreparedApplication,
  control: InventoryControl,
  entry: ApplyBotFillEntry,
  deps: SubmissionDependencies,
  job: ClaimedApplyJob,
  attached: Map<string, string>,
): Promise<void> {
  const value = entry.value;
  // TICKET `20576dc`. A list-backed widget can only ever be answered by
  // CHOOSING, so a typed value reaching it is a bug upstream, not a
  // fallback to attempt. Refusing here rather than letting `.fill()` run
  // matters because `.fill()` on this widget is actively harmful: it
  // opens the flyout, and the blur that follows wipes both the visible
  // box and the hidden input the employer actually receives.
  //
  // `fields/plan.ts` already makes this unreachable -- the control is not
  // a free-text control, so `textFill` never fires for it, and
  // `answeredFillValue` only ever produces an `option` for a combobox.
  // This exists so that the property is enforced where the damage would
  // happen rather than only where it is currently prevented.
  if (control.optionsAreFetched === true && (value.kind === "text" || value.kind === "number")) {
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      "this box only accepts one of its own suggestions, so ApplyBot will not type into it",
    );
  }
  try {
    switch (value.kind) {
      case "text":
        await (await handleFor(page, prepared, control.controlId)).fill(value.text, {
          timeout: CONTROL_ACTION_TIMEOUT_MS,
        });
        return;
      case "number":
        await (await handleFor(page, prepared, control.controlId)).fill(String(value.number), {
          timeout: CONTROL_ACTION_TIMEOUT_MS,
        });
        return;
      case "boolean":
        await (await handleFor(page, prepared, control.controlId)).setChecked(value.checked, {
          // `force` skips Playwright's visibility wait and nothing else.
          // Vendors render the real input under a styled label; the check
          // that matters -- "is this still the element the inventory
          // measured" -- was already made by resolveControl.
          force: true,
          timeout: CONTROL_ACTION_TIMEOUT_MS,
        });
        return;
      case "option":
        await setOneOption(page, prepared, control, value.option);
        return;
      case "options":
        await setManyOptions(page, prepared, control, value.options);
        return;
      case "file":
        await attachResume(page, prepared, control, deps, job, attached);
        return;
    }
  } catch (err) {
    if (err instanceof ControlNotOperableError) throw err;
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      reasonFrom(err, value),
    );
  }
}

/**
 * A caught Playwright failure, reduced to something safe to store.
 *
 * THE VALUE IS NEVER IN THE MESSAGE. Playwright's own timeout errors quote
 * the call they were making -- `fill("Nicole")` -- so passing the original
 * message through would write the user's name into `applybot_jobs.error`,
 * which is a human-sentence column and not a PII store. Only the operation
 * and the control are reported; the plan recorded next to the job says what
 * the intended answer was.
 */
function reasonFrom(err: unknown, value: ApplyBotFillValue): string {
  const name = err instanceof Error ? err.name : "Error";
  return `the ${value.kind} value could not be set (${name})`;
}

/** A single choice: a <select>, one radio in a group, or a lone checkbox. */
async function setOneOption(
  page: SubmissionPage,
  prepared: PreparedApplication,
  control: InventoryControl,
  option: string,
): Promise<void> {
  if (control.kind === "select") {
    await (await handleFor(page, prepared, control.controlId)).selectOption(option, {
      timeout: CONTROL_ACTION_TIMEOUT_MS,
    });
    return;
  }
  if (control.kind === "radio_group" || control.kind === "checkbox") {
    // The MEMBER carrying this option, resolved by its own verified path --
    // which is why a radio group keeps one handle member per option
    // (fields/inventory.ts). `force` skips Playwright's visibility wait and
    // nothing else: vendors render the real input under a styled label, and
    // this element's identity has already been re-verified by
    // resolveControl, which is the check that actually matters.
    //
    // Checked FIRST (9e2933a): on an Ashby radio group every option
    // publishes the same key, and the user deserves to be told that rather
    // than to read "the option value could not be set".
    const handle = prepared.handles.get(control.controlId);
    if (handle !== undefined) assertOptionsAreDistinguishable(control, handle, option);
    await (await handleFor(page, prepared, control.controlId, option)).check({
      force: true,
      timeout: CONTROL_ACTION_TIMEOUT_MS,
    });
    return;
  }
  if (control.kind === "combobox" || control.kind === "text") {
    if (control.optionsAreFetched === true) {
      // TICKET `20576dc`. This widget's value cannot be typed at all: its
      // own script empties the box -- and the hidden input that actually
      // carries the answer -- on blur, unless the value was CHOSEN from
      // the list it fetches as you type. `.fill()` below would not merely
      // fail to stick; it opens the flyout and thereby arms the clear.
      //
      // `option` here is the answer the USER picked off the card, which is
      // one of this same widget's own option texts, captured on a previous
      // run by ./fetched-options.ts. Clicking it is what sets the hidden
      // input, and it leaves the visible box holding exactly that text --
      // so step 8's read-back compares like with like and is not softened
      // by a single character.
      const rule = fetchedOptionRuleFor(prepared.adapter, prepared.handles.get(control.controlId));
      if (rule === null) {
        throw new ControlNotOperableError(
          control.controlId,
          control.visibleLabel,
          "this box needs its suggestions and ApplyBot no longer knows how to read them",
        );
      }
      await chooseFetchedOption(
        page,
        rule,
        control,
        await handleFor(page, prepared, control.controlId),
        option,
      );
      return;
    }
    // A combobox that published its options in the DOM. Typing is all
    // ApplyBot can do -- opening a flyout is a vendor-specific interaction
    // -- and design §3.1 names exactly this case as the one read-back
    // exists for: "typeahead comboboxes that silently discarded the typed
    // text" are caught in step 8, not here.
    await (await handleFor(page, prepared, control.controlId)).fill(option, {
      timeout: CONTROL_ACTION_TIMEOUT_MS,
    });
    return;
  }
  throw new ControlNotOperableError(
    control.controlId,
    control.visibleLabel,
    `ApplyBot does not know how to pick an option on a ${control.kind} control`,
  );
}

/** Several choices: a multiple <select>, or a checkbox group. */
async function setManyOptions(
  page: SubmissionPage,
  prepared: PreparedApplication,
  control: InventoryControl,
  options: readonly string[],
): Promise<void> {
  if (control.kind === "multi_select" && control.options !== undefined) {
    const handle = prepared.handles.get(control.controlId);
    if (handle !== undefined && handle.members.length > 1) {
      // A checkbox GROUP. The plan's option list is the COMPLETE answer for
      // this control, so every member is set -- including the ones that are
      // not in it. A form that ships a box pre-ticked (design §4.1's opt-in
      // row) would otherwise send an answer the user never gave.
      for (const member of handle.members) {
        const optionValue = optionKeyOf(member);
        const locator = await memberLocator(page, prepared, control, member, handle.members.length);
        await locator.setChecked(options.includes(optionValue), {
          force: true,
          timeout: CONTROL_ACTION_TIMEOUT_MS,
        });
      }
      return;
    }
    await (await handleFor(page, prepared, control.controlId)).selectOption([...options], {
      timeout: CONTROL_ACTION_TIMEOUT_MS,
    });
    return;
  }
  throw new ControlNotOperableError(
    control.controlId,
    control.visibleLabel,
    `ApplyBot does not know how to pick several options on a ${control.kind} control`,
  );
}

/**
 * §8's mechanics, and §3's resume-exfiltration note: "the file comes from
 * `resumes.file_bytes` as an in-memory Buffer into `setInputFiles` with
 * `resumes.file_name` and `content_type` -- never written to disk".
 *
 * The bytes are loaded HERE and nowhere earlier: `plan` chose the resume by
 * id and never held its contents, so a prep-only job never reads them out
 * of the database at all.
 */
async function attachResume(
  page: SubmissionPage,
  prepared: PreparedApplication,
  control: InventoryControl,
  deps: SubmissionDependencies,
  job: ClaimedApplyJob,
  attached: Map<string, string>,
): Promise<void> {
  const chosen = prepared.resume;
  if (chosen === null) {
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      "the plan says to attach a resume and none was chosen",
    );
  }
  // TICKET 988c9c9'S GUARD STOOD HERE AND IS GONE -- ticket `a15cda7`
  // BUILT THE THING IT WAS GUARDING THE ABSENCE OF.
  //
  // What it was: a `throw` on a `TAILORED_RESUME_OPTION_VALUE_PREFIX`-ed
  // id, reading "ApplyBot cannot attach a resume tailored for this job yet,
  // and that is the file you chose". It was honest about a real gap --
  // `loadResumeFile` could resolve only `resumes.id`, and a
  // `tailored_resumes.id` is not in that table -- and building the
  // attachment was out of 988c9c9's scope.
  //
  // WHY ITS REMOVAL IS THE FIX AND NOT THE LOSS OF A SAFETY NET. The guard
  // fired HERE, at the resume control, and `fill` applies entries in
  // INVENTORY ORDER -- so by the time it fired the user's real name, email
  // and every other resolved answer were already typed into the employer's
  // live form, and the job then abandoned the page mid-way. Nothing was
  // submitted (the boundary is `submit`'s, and it was never reached), but
  // "the job fails" undersells it: a real employer received a half-filled
  // application attempt carrying her personal data. A refusal that costs
  // that much is worth removing by making the thing work, which is what
  // `a15cda7` did.
  //
  // WHERE THE ID SPACES ARE TOLD APART NOW: ./index.ts's `loadResumeFile`,
  // which routes on the prefix and asks `findTailoredResumeFileForUser`
  // for the other table. The distinction the prefix exists for is intact --
  // it is a ROUTE rather than a refusal, and a prefixed id still never
  // reaches `findResumeFileForUser`. NOTHING ELSE IN THIS FILE KNOWS ABOUT
  // EITHER ID SPACE, which is the property to preserve: `attachResume`
  // takes an id from the plan and asks for its bytes, and the one place
  // that knows which table an id lives in is the one place that reads
  // tables.
  //
  // AND THERE IS NO PLAN-TIME REFUSAL EITHER, deliberately. The question
  // `a15cda7` asked was whether the check belongs in `chooseResume` or
  // `buildFillPlan` instead of here -- cheaper, and before the first
  // keystroke. The answer is that there is no check: with the attachment
  // built, a tailored choice is attachable, so a guard anywhere would be
  // dead code asserting a gap that no longer exists. The one refusal still
  // reachable below -- "no longer there" -- is the resume row having
  // vanished between `plan` and `fill`, which is a genuine race, is
  // identical for both id spaces, cannot be known earlier, and predates
  // this ticket.
  const file = await deps.loadResumeFile(job, chosen.resumeId);
  if (file === null) {
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      "the resume the plan chose is no longer there",
    );
  }
  // setInputFiles accepts a hidden input, which every measured vendor needs:
  // Greenhouse's and Ashby's resume inputs sit behind an "Attach" button and
  // Ashby's renders at one pixel square (fields/inventory.ts's isFieldRecord).
  await (await handleFor(page, prepared, control.controlId)).setInputFiles(
    { name: file.fileName, mimeType: file.contentType, buffer: file.bytes },
    { timeout: CONTROL_ACTION_TIMEOUT_MS },
  );
  attached.set(control.controlId, file.fileName);
}

// --------------------------------------------------------------------------
// Reading back (design §5.1 step 8, §3.1's second mitigation)
// --------------------------------------------------------------------------

/**
 * Compares what the control now holds against what the plan said.
 *
 * THROUGH `resolveControl`, AND WITH NO VALUE COMPARISON OF ITS OWN ON TOP
 * OF IT. Child #4 measured why: `resolveControl`'s identity check compares
 * the `value` ATTRIBUTE only for radios and checkboxes, because React 18
 * rewrites that attribute on every re-render of a controlled input and
 * Greenhouse and Ashby are React -- so a stricter identity check here would
 * fail closed on every controlled text box on two of three vendors. What
 * this function compares is the control's live VALUE PROPERTY
 * (`inputValue`) / checked state, which is the thing that gets submitted
 * and is not what the identity fingerprint reads.
 *
 * What read-back cannot catch, stated because it is the reason `controlId`
 * exists: a handle that resolved to the wrong element. It verifies the
 * WRITE, not the TARGET. The target is guaranteed by extraction-time
 * uniqueness plus `resolveControl`'s identity check.
 */
async function readBack(
  page: SubmissionPage,
  prepared: PreparedApplication,
  control: InventoryControl,
  entry: ApplyBotFillEntry,
  attached: Map<string, string>,
): Promise<void> {
  const value = entry.value;
  const mismatch = async (detail: string): Promise<never> => {
    throw new ReadBackMismatchError(control.controlId, control.visibleLabel, detail);
  };

  switch (value.kind) {
    case "text":
    case "number": {
      const expected = value.kind === "text" ? value.text : String(value.number);
      const actual = await (await handleFor(page, prepared, control.controlId)).inputValue();
      if (actual !== expected) {
        // LENGTHS, NOT VALUES: enough for a human to tell "it was cleared"
        // from "it was reformatted", and the stored plan says what the
        // intended answer was.
        await mismatch(
          `the box holds ${actual.length} character(s) and ApplyBot typed ${expected.length}`,
        );
      }
      return;
    }
    case "boolean": {
      const actual = await (await handleFor(page, prepared, control.controlId)).isChecked();
      if (actual !== value.checked) {
        await mismatch(`it is ${actual ? "ticked" : "not ticked"} and the plan says the opposite`);
      }
      return;
    }
    case "option": {
      if (control.kind === "radio_group" || control.kind === "checkbox") {
        const member = await handleFor(page, prepared, control.controlId, value.option);
        if (!(await member.isChecked())) {
          await mismatch("the answer ApplyBot picked is not the one selected");
        }
        return;
      }
      const actual = await (await handleFor(page, prepared, control.controlId)).inputValue();
      if (actual !== value.option) {
        await mismatch("the control is not holding the answer ApplyBot chose");
      }
      return;
    }
    case "options": {
      const handle = prepared.handles.get(control.controlId);
      if (handle !== undefined && handle.members.length > 1) {
        for (const member of handle.members) {
          const optionValue = optionKeyOf(member);
          const locator = await memberLocator(
            page,
            prepared,
            control,
            member,
            handle.members.length,
          );
          if ((await locator.isChecked()) !== value.options.includes(optionValue)) {
            await mismatch("the boxes ApplyBot ticked are not the ones that are ticked now");
          }
        }
        return;
      }
      // Re-resolved first, so the identity check runs before the read --
      // the page script below addresses the element by path and has no
      // identity check of its own.
      await handleFor(page, prepared, control.controlId);
      const member = prepared.handles.get(control.controlId)?.members[0];
      const selected =
        member === undefined
          ? null
          : await page.evaluate(buildSelectedOptionsScript(member.selector));
      const actual = Array.isArray(selected) ? (selected as string[]) : [];
      if (
        actual.length !== value.options.length ||
        !value.options.every((v) => actual.includes(v))
      ) {
        await mismatch("the options ApplyBot chose are not the ones selected now");
      }
      return;
    }
    case "file": {
      // The name `fill` ACTUALLY ATTACHED, falling back to the plan's copy
      // only if nothing was recorded -- which would itself be a bug, and
      // the empty-string guard below turns it into a stop rather than a
      // pass.
      const expectedName = attached.get(control.controlId) ?? prepared.resume?.fileName ?? "";
      // A file input's own value is `C:\fakepath\<name>` in every browser --
      // the path is fiction, the NAME is the browser's own report of what is
      // attached, which is exactly the read-back this step wants. No page
      // script and no file-system access is involved in reading it.
      const actual = await (await handleFor(page, prepared, control.controlId)).inputValue();
      if (expectedName === "" || !actual.endsWith(expectedName)) {
        await mismatch("the file attached is not the resume the plan chose");
      }
      return;
    }
  }
}

/**
 * Design §5.1 step 9: "no control the form marks required is still empty;
 * no validation error is rendered."
 *
 * Asked of the browser's own constraint validation, which is a reading
 * independent of our inventory -- and then INTERSECTED with the inventory,
 * which is not a softening but a measured necessity: Greenhouse ships nine
 * `required aria-hidden tabindex="-1"` validation decoys, one per required
 * combobox, which are permanently `:invalid` and deliberately excluded from
 * the inventory. A sweep that reported them would stop every Greenhouse
 * application for nine fields that do not exist.
 */
async function assertNothingInvalid(
  page: SubmissionPage,
  prepared: PreparedApplication,
): Promise<void> {
  const invalidPaths = (await page.evaluate(
    buildValidityProbeScript(prepared.adapter),
  )) as string[];
  if (invalidPaths.length === 0) return;
  const paths = new Set(invalidPaths);
  for (const control of prepared.inventory.controls) {
    const handle = prepared.handles.get(control.controlId);
    if (handle === undefined) continue;
    if (handle.members.some((member) => paths.has(member.selector))) {
      throw new ReadBackMismatchError(
        control.controlId,
        control.visibleLabel,
        "the form still rejects this answer, so ApplyBot stopped rather than sending an application the employer would refuse",
      );
    }
  }
}
