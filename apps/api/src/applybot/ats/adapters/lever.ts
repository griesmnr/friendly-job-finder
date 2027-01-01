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
    // "Current location" -- the widget that stopped the first complete
    // application this product ever made (ticket `20576dc`).
    //
    // WHY THIS SELECTOR AND NOT THE OTHER TWO CANDIDATES. Three things on
    // the page identify this widget: the sibling `.dropdown-container`,
    // the hidden `input#selected-location[name=selectedLocation]` that
    // actually carries the answer, and Lever's own
    // `data-qa="structured-contact-location-question"` wrapper. All three
    // are Lever-specific, so none of them wins on generality. This one
    // wins on COUPLING: Lever's own shipped script binds its behaviour to
    // exactly this selector --
    //
    //     $('input.location-input').on('input',  ...)   // opens the list
    //     $('input.location-input').on('keydown', ...)  // fetches it
    //     $('input.location-input').on('blur',   ...)   // CLEARS both
    //
    // (https://jobs.lever.co/js/retrieveLocations.js, read 2026-12-31).
    // So the class cannot drift away from the behaviour without Lever's
    // own widget breaking first, which is not true of a wrapper's
    // `data-qa` or of a presentational container class.
    //
    // THE BEHAVIOUR, measured rather than inferred: `.fill()` dispatches
    // `input`, which sets `.dropdown-container` to `display:flex`; it
    // dispatches no `keydown`, so the list is never fetched; the blur
    // handler then sees an open container and empties BOTH the visible box
    // and `#selected-location`. Typing therefore cannot answer this
    // control at all -- not badly, not at all -- and the only paths that
    // ever set the hidden input are a mousedown on a rendered option, Enter
    // on a highlighted one, and Lever's own resume/LinkedIn autofill.
    fetchedOptionControls: [
      {
        controlSelector: "input.location-input",
        // Appended by `getLocationResultsByInput` as
        // `<div class="... dropdown-location ..." id="location-<index>">`,
        // one per result, with the canonical place name as its text.
        optionSelector: ".dropdown-location",
        // "No location found. Try entering a different location" -- shown
        // when the fetch succeeded and returned an empty list.
        noResultsSelector: ".dropdown-no-results",
        // (The widget also renders `.dropdown-loading-results` while its
        // fetch is in flight. Not declared: nothing reads it, and the wait
        // loop already distinguishes the three outcomes it needs from the
        // options and the no-results marker alone.)
      },
    ],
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
