import type { AtsAdapter } from "../types.js";

/**
 * Greenhouse (design docs/applybot-form-filling.md §2.1, measured against
 * test/fixtures/applybot-forms/forms/greenhouse.html).
 *
 * The posting page IS the application page: the form is rendered inline,
 * so there is no posting -> apply-form navigation to do.
 *
 * THE DECOYS THIS VENDOR SHIPS, both measured on the committed fixture:
 *
 *  - NINE `<input required tabindex="-1" aria-hidden="true">` elements,
 *    one per required react-select combobox, carrying no label and no
 *    name. A reader that walks every input emits nine anonymous REQUIRED
 *    text boxes, and a plan built on that stops the user nine times for
 *    questions that do not exist. (Counted on the committed fixture by a
 *    test; an earlier draft of this comment said seven, from reading
 *    rather than counting.) They are dropped by the GENERIC
 *    aria-hidden rule in fields/inventory.ts, not by a selector here --
 *    which is the better place for it, because the same framework ships
 *    the same decoy on other vendors.
 *  - `input.iti__search-input`, the country-dial-code picker's own search
 *    box. That one is NOT aria-hidden and is a real, focusable text input;
 *    nothing generic distinguishes it from a field. It is this adapter's
 *    job to know it is widget furniture.
 *
 * WHAT IS NOT HERE, DELIBERATELY: the combobox OPTION lists. Greenhouse
 * renders them with react-select, so the options do not exist in the DOM
 * until the flyout is opened -- an interaction, which is #5's half of the
 * boundary, not this read-only ticket's. Design §3.1 already expects this
 * ("comboboxes whose options are not even in the inventory"), and
 * fields/plan.ts already handles an option-less choice control by asking.
 */
export const greenhouseAdapter: AtsAdapter = {
  vendor: "greenhouse",
  hostPatterns: [/(^|\.)greenhouse\.io$/],
  // An embedded board is the employer's own host with the posting id in
  // the query string; the form, and the submit, are still Greenhouse's.
  urlQueryKeys: ["gh_jid"],
  fingerprintSelectors: ["form#application-form", ".application--container"],
  applyFormLocation: { kind: "same-page" },
  domRules: {
    formRootSelectors: ["form#application-form"],
    fieldWrapperSelector: ".field-wrapper",
    // Matches `label.label` on text fields and `div.label.upload-label`
    // on the two file fields -- where the nearer `<label class="visually-
    // hidden" for="resume">Attach</label>` is the BUTTON's label, not the
    // field's. Document order picks the right one: the group heading
    // ("Resume") precedes the button's label ("Attach").
    fieldLabelSelector: ".label",
    excludeSelectors: ["input.iti__search-input"],
  },
  // §5.4's calibration problem, verbatim: "Greenhouse's and Ashby's
  // submits go out from JavaScript -- so for those two vendors there is no
  // honest way to know the matcher in advance." The fixtures are sanitised
  // of scripts, so this repo cannot observe it either. Declaring a guess
  // would be worse than declaring nothing: a wrong matcher makes a REAL
  // submit unrecognisable, which is the silently-lost-application failure
  // §5.4 exists to prevent, whereas no matcher only forces needs_human.
  submit: {
    kind: "uncalibrated",
    reason:
      "Greenhouse submits from JavaScript; the committed fixture is sanitised of scripts, so the request cannot be observed here. §5.4's observation record calibrates this on the first real submission.",
  },
};
