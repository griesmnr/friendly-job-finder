/**
 * ApplyBot's fill plan (ticket 1a7b0e8, child 2 of the design in
 * docs/applybot-form-filling.md).
 *
 *   types.ts       the field inventory a rendered form produces (child #4
 *                  writes the reader; this ticket only consumes the type)
 *   vocabulary.ts  the label vocabularies and the visible-text rules both
 *                  identification layers share
 *   structural.ts  layer 3: an allowlist of preference-key claims
 *   mapper.ts      layer 4: the injected Anthropic call site
 *   plan.ts        the agreement rule, the never-answer rules, and §4.1's
 *                  mapping table as code
 *
 * Everything here is pure except `mapper.ts`'s real implementation, which
 * is injected. No browser, no DOM, no filling, no submitting.
 */
export * from "./mapper.js";
export * from "./plan.js";
export * from "./structural.js";
export * from "./types.js";
export * from "./vocabulary.js";
