import type { Locator } from "playwright";
import {
  type RawSubmitCandidate,
  type SubmitProbeResult,
  buildSubmitProbeScript,
} from "../ats/dom-probe.js";
import type { AtsAdapter } from "../ats/types.js";
import { labelMatches, normalizeLabel } from "../fields/vocabulary.js";
import type { SubmissionPage, SubmitControlHandle } from "./types.js";

/**
 * DESIGN §5.1 STEP 5, AND THE SINGLE-CLICK GUARANTEE IT ESTABLISHES.
 *
 *   "Locate the submit control and resolve it uniquely. If it cannot be
 *   uniquely resolved, or the only forward control is a Next/Continue
 *   (§6.5), pause. This is where the single-click guarantee is
 *   established -- `submit` never searches for a button."
 *
 * The searching happens HERE, in `plan`, before anything has been typed and
 * while a wrong answer costs nothing. What crosses the boundary is one
 * verified path. §5.2 forbids `submit` from locating a control, and the
 * only thing that makes that instruction keepable is that the control is
 * already located.
 */

/**
 * Labels that mean "this is the application's final submit".
 *
 * BARE "apply" IS NOT HERE, and that is measured rather than cautious:
 * Greenhouse's captured form renders `<button type="button"
 * aria-label="Apply">Apply</button>` as the control that REVEALS the form.
 * With "apply" in this list that button and the real `<button
 * type="submit">Submit application</button>` both match, the control is
 * ambiguous, and every Greenhouse application pauses for a button that was
 * never a submit.
 */
export const SUBMIT_CONTROL_PHRASES: readonly string[] = [
  "submit",
  "send application",
  "send my application",
  "apply now",
  "finish",
];

/**
 * Design §6.5's continue vocabulary, verbatim: "Next, Continue, Save and
 * continue, Review, Proceed".
 */
export const CONTINUE_CONTROL_PHRASES: readonly string[] = [
  "next",
  "continue",
  "save and continue",
  "review",
  "proceed",
];

/** Why no single submit control could be handed to `submit`. */
export type SubmitControlRefusal =
  /** Design §6.5: a multi-page flow. v1 fills single-page forms only. */
  | { kind: "multi_page"; detail: string }
  /** Nothing in the form looks like a submit at all. */
  | { kind: "not_found"; detail: string }
  /** Several do, and guessing between them is how a form gets clicked twice. */
  | { kind: "ambiguous"; detail: string };

export type SubmitControlDecision =
  | { kind: "resolved"; control: SubmitControlHandle }
  | { kind: "refused"; refusal: SubmitControlRefusal };

function describe(candidate: RawSubmitCandidate): string {
  const label = candidate.label === "" ? "(no label)" : JSON.stringify(candidate.label);
  const id = candidate.domId === null ? "" : `#${candidate.domId}`;
  return `${candidate.tag}${id} ${label}`;
}

/**
 * PURE. Everything about the page is in the probe result, so the whole
 * decision table is unit-testable without a browser -- the same split
 * ats/apply-form.ts uses.
 *
 * ORDER OF THE RULES IS THE RULE. A step indicator means ApplyBot is
 * looking at one page of several and has no evidence it filled the
 * others, so it loses to nothing: a form that shows "Step 1 of 3" AND a
 * Submit button is still a multi-page flow, and clicking its submit would
 * send an application missing every page ApplyBot never saw. That is the
 * fail-closed direction, and it is the direction §6.5's own decision
 * ("v1 fills single-page forms only") points.
 */
export function decideSubmitControl(probe: SubmitProbeResult): SubmitControlDecision {
  if (probe.stepIndicatorText !== null) {
    return {
      kind: "refused",
      refusal: {
        kind: "multi_page",
        detail: `this application has more than one page (${JSON.stringify(probe.stepIndicatorText)})`,
      },
    };
  }

  const visible = probe.candidates.filter((candidate) => !candidate.ariaHidden);
  // IN THE FORM FIRST, THE WHOLE PAGE ONLY IF THE FORM HAS NONE. Measured:
  // Ashby's submit button sits outside its form root (see
  // `RawSubmitCandidate.inFormRoot`), so a form-scoped-only rule cannot
  // submit on one of the three vendors with an adapter -- while widening
  // unconditionally would let a page's own furniture ("Submit feedback" in
  // a footer) compete with the real control on the other two.
  const inForm = visible.filter((candidate) => candidate.inFormRoot);
  const scoped = inForm.some((candidate) => labelMatches(candidate.label, SUBMIT_CONTROL_PHRASES))
    ? inForm
    : visible;
  const submits = scoped.filter((candidate) =>
    labelMatches(candidate.label, SUBMIT_CONTROL_PHRASES),
  );

  if (submits.length === 1) {
    const chosen = submits[0];
    if (chosen.disabled) {
      // A disabled submit is not a control that can be clicked, and
      // clicking "the nearest enabled thing" instead is exactly the
      // second-application risk §5.2 forbids.
      return {
        kind: "refused",
        refusal: {
          kind: "not_found",
          detail: `the only submit control on this form is disabled (${describe(chosen)})`,
        },
      };
    }
    return { kind: "resolved", control: handleFor(chosen) };
  }

  if (submits.length > 1) {
    return {
      kind: "refused",
      refusal: {
        kind: "ambiguous",
        detail: `${submits.length} controls on this form look like the submit (${submits
          .map(describe)
          .join("; ")})`,
      },
    };
  }

  const continues = scoped.filter((candidate) =>
    labelMatches(candidate.label, CONTINUE_CONTROL_PHRASES),
  );
  if (continues.length > 0) {
    return {
      kind: "refused",
      refusal: {
        kind: "multi_page",
        detail: `this application has more than one page: its only forward control is ${describe(
          continues[0],
        )}`,
      },
    };
  }

  return {
    kind: "refused",
    refusal: {
      kind: "not_found",
      detail:
        probe.candidates.length === 0
          ? "this form has no button ApplyBot could find"
          : `none of this form's ${probe.candidates.length} buttons is a submit (${probe.candidates
              .map(describe)
              .join("; ")})`,
    },
  };
}

function handleFor(candidate: RawSubmitCandidate): SubmitControlHandle {
  return {
    selector: candidate.selector,
    tag: candidate.tag,
    type: candidate.type,
    domId: candidate.domId,
    domName: candidate.domName,
    label: normalizeLabel(candidate.label),
  };
}

/** The browser half: one read, then the pure decision above. */
export async function locateSubmitControl(
  page: SubmissionPage,
  adapter: AtsAdapter,
): Promise<SubmitControlDecision> {
  const probe = (await page.evaluate(buildSubmitProbeScript(adapter))) as SubmitProbeResult;
  return decideSubmitControl(probe);
}

/**
 * The element at this handle's path is no longer the control `plan`
 * resolved. Fails the job pre-submit rather than clicking whatever is
 * there now.
 */
export class SubmitControlMovedError extends Error {
  constructor(detail: string) {
    super(
      `ApplyBot resolved this form's submit button before filling it, and that button has changed: ${detail}. It stopped before submitting.`,
    );
    this.name = "SubmitControlMovedError";
  }
}

/**
 * Re-resolves the control `plan` chose, verifying BOTH cardinality and
 * identity -- the same two checks fields/inventory.ts's `resolveControl`
 * makes, and for the same reason: a `:nth-child` path is positional, so one
 * matching element is not the same claim as the right one.
 *
 * THE LABEL IS PART OF THE FINGERPRINT HERE, where it deliberately is not
 * for a field. Measured on the committed Ashby fixture, that vendor's
 * submit button has no `id`, no `name` and no `type` attribute at all --
 * tag plus path is the entire rest of its identity, and "the button whose
 * text says Submit Application" is the only other thing true about it. The
 * React hazard child #4 found does not reach here: React 18 rewrites the
 * `value` ATTRIBUTE of a controlled INPUT on re-render, and a button's
 * rendered text is not a controlled value. It is compared normalised, so a
 * reflow or a casing change is not a mismatch.
 *
 * NOT CALLED BY `submit` IN ORDER TO FIND A BUTTON -- it is handed the one
 * path `plan` produced. That is the difference between resolving and
 * searching, and §5.2 only forbids the second.
 */
export async function resolveSubmitControl(
  page: SubmissionPage,
  adapter: AtsAdapter,
  control: SubmitControlHandle,
): Promise<Locator> {
  const locator = page.locator(control.selector);
  const count = await locator.count();
  if (count !== 1) {
    throw new SubmitControlMovedError(
      `its path now matches ${count} elements (${control.selector})`,
    );
  }
  // RE-READ THROUGH THE SAME PROBE `plan` USED, and compare the facts it
  // reports rather than re-deriving them here. A second reading written by
  // hand would differ in exactly the way that produces false alarms:
  // Playwright's `innerText` includes `aria-hidden` subtrees and applies
  // `text-transform` (Lever's button reads "SUBMIT APPLICATION" through it
  // and "Submit application" through the probe's own `visibleText`), so two
  // spellings of "the label" would disagree on an unchanged page. One code
  // path, compared against itself.
  const probe = (await page.evaluate(buildSubmitProbeScript(adapter))) as SubmitProbeResult;
  const found = probe.candidates.filter((candidate) => candidate.selector === control.selector);
  if (found.length !== 1) {
    throw new SubmitControlMovedError(
      `${found.length} button(s) are now at its path (${control.selector})`,
    );
  }
  const actual = found[0];
  const mismatches: string[] = [];
  if (actual.tag !== control.tag) {
    mismatches.push(`tag ${JSON.stringify(actual.tag)} (expected ${JSON.stringify(control.tag)})`);
  }
  if (actual.type !== control.type) {
    mismatches.push(
      `type ${JSON.stringify(actual.type)} (expected ${JSON.stringify(control.type)})`,
    );
  }
  if (actual.domId !== control.domId) {
    mismatches.push(
      `id ${JSON.stringify(actual.domId)} (expected ${JSON.stringify(control.domId)})`,
    );
  }
  if (actual.domName !== control.domName) {
    mismatches.push(
      `name ${JSON.stringify(actual.domName)} (expected ${JSON.stringify(control.domName)})`,
    );
  }
  if (normalizeLabel(actual.label) !== control.label) {
    mismatches.push(
      `label ${JSON.stringify(normalizeLabel(actual.label))} (expected ${JSON.stringify(control.label)})`,
    );
  }
  if (mismatches.length > 0) {
    throw new SubmitControlMovedError(`${mismatches.join(", ")} (${control.selector})`);
  }
  return locator;
}
