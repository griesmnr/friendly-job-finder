import type { Locator } from "playwright";
import type { AtsAdapter, FetchedOptionControlRule } from "../ats/types.js";
import type { ControlHandle } from "../fields/inventory.js";
import type { InventoryControl, InventoryOption } from "../fields/types.js";
import { ControlNotOperableError, type SubmissionPage } from "./types.js";

/**
 * TICKET `20576dc` -- the widget whose value cannot be typed.
 *
 * Lever renders "Current location" as a text box whose real answer lives
 * in a hidden input, and whose own script EMPTIES both the box and that
 * hidden input on blur unless the value was chosen from a list it fetches
 * as you type. Playwright's `.fill()` dispatches `input` (which opens the
 * list) but never `keydown` (which fetches it), so a filled value is
 * guaranteed to be wiped: the fill arms the very condition that clears it.
 * Measured on the live page and reproduced against Lever's own shipped
 * `retrieveLocations.js` -- see ../ats/adapters/lever.ts for the handlers.
 *
 * WHAT THIS MODULE DOES, AND THE ONE THING IT REFUSES TO DO.
 *
 * It types a query in order to LEARN what the widget offers, and it
 * clicks an option the USER has already chosen. It never chooses one
 * itself -- not the only option, not the closest, not the first. Nicole,
 * 2027-01-01, deciding this mechanism: "pauses and asks her to pick one".
 * There is no arity under which that becomes automatic, and a single
 * returned option is still hers to confirm.
 *
 * WHY TYPING HERE IS NOT A BREACH OF "NOTHING IS TYPED BEFORE YOU ANSWER".
 * It is a deliberate, named exception she authorised, on a measured basis:
 * the blur that follows a lookup empties both fields, so the employer's
 * form is left exactly as it was found rather than half-filled. What
 * reaches the employer before she answers is a location search. See
 * `docs/applybot-form-filling.md` §5.1 step 6.
 */

/**
 * How long to wait for the widget's own fetch after the last keystroke.
 *
 * Generous on purpose, and NOT `CONTROL_ACTION_TIMEOUT_MS`: that bounds
 * "is this control actionable", which is a local question, while this one
 * includes the widget's debounce plus a network round trip of the
 * vendor's own making (Lever debounces 500ms, then issues an XHR). Too
 * short here does not fail safe -- it looks like "this place does not
 * exist", which is a question put to the user for no reason.
 */
export const FETCHED_OPTIONS_TIMEOUT_MS = 15_000;

/** Between keystrokes, so the widget's own debounce and handlers run. */
const KEYSTROKE_DELAY_MS = 40;

/** The poll interval while waiting for the list to settle. */
const SETTLE_POLL_MS = 100;

/**
 * The rule governing this control, or null when the adapter declares none.
 *
 * Matched by the control's OWN selector against the adapter's declared
 * ones. `optionsAreFetched` was set from exactly this match at extraction
 * time (../ats/dom-probe.ts), so this re-derivation is a lookup of WHICH
 * rule, never a second opinion on WHETHER.
 */
export function fetchedOptionRuleFor(
  adapter: AtsAdapter,
  handle: ControlHandle | undefined,
): FetchedOptionControlRule | null {
  const rules = adapter.domRules.fetchedOptionControls ?? [];
  if (rules.length === 0 || handle === undefined) return null;
  // THE FIRST RULE, AND THAT IS A STUB RATHER THAN A RESOLUTION -- said
  // plainly because an earlier version of this comment claimed "the
  // control's own element decides which", which the code never did
  // (minor 1 of this ticket's `fable` review).
  //
  // It is correct today only because no adapter declares more than one
  // rule, and because a FORM carrying more than one list-backed control is
  // refused outright by `assertAtMostOneFetchedOptionControl` below. A
  // vendor that declares a second rule must make this choose by element:
  // ../ats/dom-probe.ts knows which selector matched at extraction time
  // and would have to record the index, since nothing here can re-ask the
  // page without touching it.
  return rules[0] ?? null;
}

/**
 * REFUSES A FORM WITH MORE THAN ONE SUCH WIDGET.
 *
 * The adapter's option selector is document-wide (`.dropdown-location`),
 * because that is how the vendor's own script addresses it. With one
 * widget on the form that is exact; with two it is ambiguous, and the
 * ambiguity is the dangerous kind -- the options of one widget read as the
 * options of the other, and the user would be choosing a city for the
 * wrong question. Measured: Lever's apply form renders exactly one
 * (`document.querySelectorAll('input.location-input').length === 1`, live,
 * 2026-12-31).
 *
 * So this stops rather than guessing, in the same spirit as
 * `assertOptionsAreDistinguishable` in ./fill.ts.
 */
export function assertAtMostOneFetchedOptionControl(controls: readonly InventoryControl[]): void {
  const fetched = controls.filter((control) => control.optionsAreFetched === true);
  if (fetched.length <= 1) return;
  throw new ControlNotOperableError(
    fetched[1].controlId,
    fetched[1].visibleLabel,
    "this form has more than one list-backed box and ApplyBot cannot tell their options apart, so it will not choose for either",
  );
}

/**
 * What a lookup found.
 *
 * `no_results` is an ANSWER -- the widget fetched a list and it was empty,
 * so there is no such place and the user is asked. `timed_out` is NOT an
 * answer: nothing was learned, and reporting it as an empty list would put
 * a false sentence in front of the user (see `waitForList`).
 */
export type FetchedOptionsOutcome =
  | { kind: "options"; options: InventoryOption[] }
  | { kind: "no_results" }
  | { kind: "timed_out" };

/**
 * Type `query` into the widget and report what it offers.
 *
 * LEAVES THE FIELD AS IT WAS FOUND. The last thing this does is blur,
 * which is what makes the vendor's own clear-on-blur handler run --
 * the behaviour that broke filling is the behaviour that cleans up after
 * a lookup, and relying on it is deliberate rather than incidental. The
 * caller must not assume the typed text survives; nothing should.
 */
export async function fetchOptionsFor(
  page: SubmissionPage,
  rule: FetchedOptionControlRule,
  control: InventoryControl,
  locator: Locator,
  query: string,
): Promise<FetchedOptionsOutcome> {
  const text = query.trim();
  if (text === "") {
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      "ApplyBot had nothing to look this up with",
    );
  }
  try {
    // REAL KEYSTROKES, and that is the whole reason this path exists:
    // the widget fetches on `keydown`, which `.fill()` does not send.
    await locator.click({ timeout: FETCHED_OPTIONS_TIMEOUT_MS });
    await locator.pressSequentially(text, {
      delay: KEYSTROKE_DELAY_MS,
      timeout: FETCHED_OPTIONS_TIMEOUT_MS,
    });
    const outcome = await waitForList(page, rule);
    return outcome;
  } finally {
    // ALWAYS, including on the throw path: a lookup that failed half way
    // must not leave the user's query sitting in an employer's form.
    await blurAway(page, locator);
  }
}

/**
 * The refusal for "this widget never answered", shared by both callers so
 * that the sentence the user reads cannot drift between them.
 *
 * It names the BOX rather than the answer, because that is all that is
 * known: the widget was asked and said nothing, which is a fact about the
 * page and not about anything the user stored.
 */
export function unreadableWidget(control: InventoryControl): ControlNotOperableError {
  return new ControlNotOperableError(
    control.controlId,
    control.visibleLabel,
    "this box did not offer any suggestions in time, so ApplyBot could not find out what it accepts",
  );
}

/**
 * Wait until the widget has either rendered options or said it has none.
 *
 * THE "NO RESULTS" MARKER IS WHY THIS CAN TERMINATE HONESTLY. Without it,
 * an empty list and a slow one are the same observation and the only
 * available answer is a timeout, which would report "this place does not
 * exist" for a slow network.
 */
async function waitForList(
  page: SubmissionPage,
  rule: FetchedOptionControlRule,
): Promise<FetchedOptionsOutcome> {
  const deadline = Date.now() + FETCHED_OPTIONS_TIMEOUT_MS;
  for (;;) {
    const options = await readOptions(page, rule);
    if (options.length > 0) return { kind: "options", options };
    if (rule.noResultsSelector !== undefined) {
      const empty = await page.locator(rule.noResultsSelector).first().isVisible();
      if (empty) return { kind: "no_results" };
    }
    if (Date.now() >= deadline) {
      // A TIMEOUT IS NOT "no results", and this used to return that it
      // was -- F2 of this ticket's `fable` review, where the code
      // contradicted this very comment. The consequence was a lie told in
      // the user's own words: a geocoder slower than the deadline became
      // "ApplyBot could not look this up" on a first run and, on a resume,
      // "the answer you chose is no longer one of this box's suggestions"
      // -- a false statement about HER data, for a network that was merely
      // slow. Nothing was learned here, so nothing is claimed.
      return { kind: "timed_out" };
    }
    await page.waitForTimeout(SETTLE_POLL_MS);
  }
}

/**
 * The rendered options, as the user would read them.
 *
 * VALUE AND LABEL ARE THE SAME STRING, deliberately. The widget has no
 * separate machine value to offer -- what it writes into the visible box
 * when an option is clicked IS this text (Lever: `$('input.location-
 * input').val(event.target.textContent)`). Making them equal is what lets
 * `readBack` compare the box against the plan's recorded value with no
 * translation step in between, and therefore with nothing to get wrong.
 */
async function readOptions(
  page: SubmissionPage,
  rule: FetchedOptionControlRule,
): Promise<InventoryOption[]> {
  const texts = await page.locator(rule.optionSelector).allTextContents();
  const options: InventoryOption[] = [];
  const seen = new Set<string>();
  for (const raw of texts) {
    const text = raw.trim();
    if (text === "") continue;
    // A DUPLICATE IS DROPPED, NOT RENAMED. Two options with one text
    // cannot be told apart by a later click, and the card would show the
    // user the same choice twice.
    if (seen.has(text)) continue;
    seen.add(text);
    options.push({ value: text, label: text });
  }
  return options;
}

/**
 * Click the option the user chose, matched BYTE-FOR-BYTE on its text.
 *
 * NO NORMALISATION, for the same reason `answeredOptionValueMatch` in
 * ../fields/plan.ts refuses it: the string came from the card, which sent
 * back an option value this module itself produced, so it either equals
 * one of today's options exactly or names one the widget no longer
 * offers. The second is a stop, never a near miss to be recovered.
 *
 * ONE SURVIVING MUTANT HERE, NAMED RATHER THAN LEFT TO BE REDISCOVERED:
 * making `exactText` CASE-INSENSITIVE does not fail any test. The exact
 * pin covers substring matching only -- a longer suggestion containing a
 * shorter one is a real geocoder result, and there is a test for it --
 * whereas two suggestions differing only by case is not a shape any
 * geocoder produces, so a fixture for it would pin a situation that does
 * not exist. Judged low risk and left: the string being matched is this
 * module's own option text, captured from the same widget on an earlier
 * run, so a case difference between it and today's rendering would mean
 * the vendor had re-cased its own data between two runs of one job. If
 * that is ever observed, the fix is a test with a re-cased fixture
 * option, not a looser matcher.
 */
export async function chooseFetchedOption(
  page: SubmissionPage,
  rule: FetchedOptionControlRule,
  control: InventoryControl,
  locator: Locator,
  option: string,
): Promise<void> {
  const outcome = await typeAndKeepList(page, rule, control, locator, option);
  if (outcome.kind === "timed_out") {
    // DISTINGUISHED FROM "no longer offered", which is the whole of F2: a
    // slow geocoder is not evidence about her answer.
    await blurAway(page, locator);
    throw unreadableWidget(control);
  }
  if (outcome.kind === "no_results") {
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      "the answer you chose is no longer one of this box's suggestions",
    );
  }
  const match = page.locator(rule.optionSelector).filter({ hasText: exactText(option) });
  const count = await match.count();
  if (count !== 1) {
    // EITHER ZERO OR AMBIGUOUS, and both stop. `readBack` would catch a
    // wrong value afterwards, but catching it here names the real problem
    // and never puts a wrong city into the box in the first place.
    await blurAway(page, locator);
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      count === 0
        ? "the answer you chose is no longer one of this box's suggestions"
        : "this box now offers that answer more than once, so ApplyBot will not guess which",
    );
  }
  // The vendor's handler is bound to `mousedown`, which `click` sends.
  await match.first().click({ timeout: FETCHED_OPTIONS_TIMEOUT_MS });
}

/**
 * Like `fetchOptionsFor`, but WITHOUT the blur -- the list has to still be
 * open for the option to be clickable. The caller owns the cleanup.
 */
async function typeAndKeepList(
  page: SubmissionPage,
  rule: FetchedOptionControlRule,
  control: InventoryControl,
  locator: Locator,
  query: string,
): Promise<FetchedOptionsOutcome> {
  const text = query.trim();
  if (text === "") {
    throw new ControlNotOperableError(
      control.controlId,
      control.visibleLabel,
      "ApplyBot had nothing to look this up with",
    );
  }
  await locator.click({ timeout: FETCHED_OPTIONS_TIMEOUT_MS });
  await locator.pressSequentially(text, {
    delay: KEYSTROKE_DELAY_MS,
    timeout: FETCHED_OPTIONS_TIMEOUT_MS,
  });
  return await waitForList(page, rule);
}

/**
 * An exact-text matcher for Playwright's `hasText`.
 *
 * A bare string is a SUBSTRING match, which would make "Springfield" match
 * "Springfield Gardens" -- the precise class of near miss this module
 * refuses everywhere else.
 */
function exactText(text: string): RegExp {
  return new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
}

/**
 * Move focus off the widget so the vendor's clear-on-blur handler runs.
 *
 * `locator.blur()` rather than focusing some other control: this must not
 * depend on there being a next field, and it must not touch a control the
 * plan has its own intentions about.
 */
async function blurAway(page: SubmissionPage, locator: Locator): Promise<void> {
  try {
    await locator.blur({ timeout: FETCHED_OPTIONS_TIMEOUT_MS });
  } catch {
    // A blur that cannot happen (the element went away under us) is not
    // worth failing a job over, and the caller's own read-back is what
    // decides whether anything was actually written.
  }
}
