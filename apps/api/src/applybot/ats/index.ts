/**
 * ApplyBot's per-ATS knowledge (ticket 4a812f0, child #4 of epic 7dfa30b,
 * design docs/applybot-form-filling.md 3 layer 1, 5.4 condition 1, 7.3).
 *
 *   types.ts        what an adapter is: fingerprint, DOM rules, apply-form
 *                   location, declared submit endpoint
 *   adapters/       greenhouse, lever, ashby, and the no-vendor generic one
 *   vendor.ts       URL + DOM fingerprint -> vendor identity and (separately)
 *                   licence to use that vendor's DOM rules
 *   apply-form.ts   posting -> apply form, pure
 *   policy.ts       7.3's destinationPolicy table (4d41276) and per-host
 *                   rate limiting (rate-limit.ts)
 *   dom-probe.ts    the only code that runs inside the page
 *   read.ts         the three of them against a live Page
 *
 * Nothing here fills or submits. The inventory reader these feed is
 * ../fields/inventory.ts.
 */
export * from "./adapters/ashby.js";
export * from "./adapters/generic.js";
export * from "./adapters/greenhouse.js";
export * from "./adapters/lever.js";
export * from "./apply-form.js";
export * from "./dom-probe.js";
export * from "./policy.js";
export * from "./rate-limit.js";
export * from "./read.js";
export * from "./types.js";
export * from "./vendor.js";
