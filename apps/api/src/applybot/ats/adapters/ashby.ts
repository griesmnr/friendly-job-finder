import type { AtsAdapter } from "../types.js";

/**
 * Ashby (design §2.1, measured against
 * test/fixtures/applybot-forms/forms/ashby.html).
 *
 * THE STRUCTURAL FACT THAT SHAPES THE WHOLE EXTRACTOR: Ashby's apply form
 * has NO `<form>` ELEMENT. It is a React tree of inputs. Every rule in
 * this extractor that could have been written as "inside the form" had to
 * be written as "inside the form ROOT", where the root may be an ordinary
 * div -- and a vendor-less page with no form at all falls back to the
 * document.
 *
 * Its labels are `<label>` elements whose `for` names the field path
 * rather than any element's id -- `<label for="e01a85db-...">` over an
 * `<input name="e01a85db-..." >` with NO id at all. So id association
 * resolves to nothing and the label is found by the field wrapper
 * instead, which is what `fieldWrapperSelector` is for.
 */
export const ashbyAdapter: AtsAdapter = {
  vendor: "ashby",
  hostPatterns: [/^jobs\.ashbyhq\.com$/],
  fingerprintSelectors: [
    ".ashby-application-form-container",
    ".ashby-application-form-field-entry",
  ],
  applyFormLocation: {
    kind: "path-suffix",
    suffix: "/application",
    alreadyApplyUrl: /\/application\/?$/,
  },
  applyLinkSelectors: ['a[href$="/application"]'],
  domRules: {
    formRootSelectors: [".ashby-application-form-container"],
    fieldWrapperSelector: ".ashby-application-form-field-entry",
    fieldLabelSelector: ".ashby-application-form-question-title",
    // The "autofill your application from a resume" dropzone at the top of
    // an Ashby form is a convenience widget, not a field: it takes a file
    // and prefills the others. The real resume control is
    // `#_systemfield_resume`. Without this the inventory carries two
    // unlabelled file inputs and nothing downstream can tell which one the
    // resume belongs on -- and §4.1's resume row attaches to exactly one.
    excludeSelectors: [".ashby-application-form-autofill-uploader input"],
  },
  submit: {
    kind: "uncalibrated",
    reason:
      "Ashby submits from JavaScript, possibly through a shared endpoint (§5.4 names its GraphQL shape as the reason a matcher needs a body predicate at all). Unobservable from a script-sanitised fixture; §5.4's observation record calibrates it on the first real submission.",
  },
};
