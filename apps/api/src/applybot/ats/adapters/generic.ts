import type { AtsAdapter } from "../types.js";

/**
 * The no-vendor adapter: design §3.1's "secondary failure mode: nothing to
 * agree with". It contributes no vendor knowledge at all, which is the
 * point -- on a vendor we have not studied, layer 3 claims almost nothing,
 * every control is a layer-4-only reading, and the design degenerates to
 * "a distilled inventory plus the unconditional never-answer rules". That
 * is acceptable and it is still ~600 tokens rather than 184k.
 *
 * `fingerprintSelectors` is EMPTY ON PURPOSE and `hostPatterns` with it:
 * this adapter must never be selected by matching. It is what resolution
 * returns when nothing else matched, and `atsAdapterFor(null)` is the only
 * way to reach it.
 */
export const genericAdapter: AtsAdapter = {
  vendor: null,
  hostPatterns: [],
  fingerprintSelectors: [],
  applyFormLocation: { kind: "same-page" },
  domRules: {
    // Falls back to `document` when the page has no form element -- which
    // is not hypothetical: Ashby's real form has none.
    formRootSelectors: ["form"],
  },
  submit: {
    kind: "uncalibrated",
    reason:
      "no adapter: an unrecognised destination has no declared submit endpoint, so §5.4's positive verdict is unreachable for it. destinationPolicy() independently returns prepare_only for a vendor-less destination.",
  },
};
