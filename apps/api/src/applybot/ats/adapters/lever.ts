import type { AtsAdapter } from "../types.js";

/**
 * Lever (design §2.1/§5.4, measured against
 * test/fixtures/applybot-forms/forms/lever.html).
 *
 * The one vendor of the three whose submit endpoint is derivable WITHOUT
 * a real submission, and only because its markup is declarative: the
 * committed fixture's form is `<form id="application-form" method="POST">`
 * with no `action`, and an action-less POST form posts to the document's
 * own URL. So the submit request is "POST to the apply URL", readable off
 * the page rather than guessed.
 *
 * Its visible "Submit application" control is `button#btn-submit` with
 * `type="button"` -- a decoy; the real submit is `#hcaptchaSubmitBtn`,
 * hidden. That is #5/#8's problem, recorded here because it is the same
 * measurement.
 */
export const leverAdapter: AtsAdapter = {
  vendor: "lever",
  hostPatterns: [/^jobs(\.eu)?\.lever\.co$/],
  fingerprintSelectors: ["form#application-form", "li.application-question"],
  applyFormLocation: {
    kind: "path-suffix",
    suffix: "/apply",
    alreadyApplyUrl: /\/apply\/?$/,
  },
  applyLinkSelectors: ['a[href$="/apply"]', "a.postings-btn"],
  domRules: {
    formRootSelectors: ["form#application-form"],
    // Lever wraps each field in an <li>; the question text is in
    // `.application-label` (directly for a text field, wrapping a `.text`
    // child for a multiple-choice card).
    fieldWrapperSelector: "li.application-question, li.application-additional-question",
    fieldLabelSelector: ".application-label",
  },
  submit: {
    kind: "declared",
    derivedFrom:
      "the committed fixture's <form id='application-form' method='POST'> carries no action attribute, so it posts to the apply URL itself (design §5.4 condition 2, 'verified live')",
    matcher: {
      method: "POST",
      originPattern: /^https:\/\/jobs(\.eu)?\.lever\.co$/,
      pathPattern: /^\/[^/]+\/[^/]+\/apply\/?$/,
      // CAVEAT, recorded rather than smoothed over: §5.4 states that
      // Lever's success shape is a 3xx to a thank-you page and that this
      // was verified live, but it does not name the PATH, and nothing in
      // this repo measures it -- the fixture server answers 200 to the
      // fixture's self-submit. This pattern is therefore the one part of
      // the Lever matcher that is asserted rather than measured, and it
      // is exactly what §5.4's observation record confirms or corrects on
      // the first real Lever submission. Being wrong here costs a
      // needs_human, never a false positive: condition 2 only ever turns
      // an unknown into a success, so an unrecognised redirect stays
      // unknown.
      confirmationUrlPattern: /^https:\/\/jobs(\.eu)?\.lever\.co\/[^/]+\/[^/]+\/thanks\/?(\?|$)/,
    },
  },
};
