/**
 * ApplyBot's fill plan (ticket 1a7b0e8, child 2 of the design in
 * docs/applybot-form-filling.md).
 *
 *   types.ts       the field inventory a rendered form produces
 *   inventory.ts   layer 2: the reader that produces one from a rendered
 *                  DOM, with the controlId uniqueness assertion (child
 *                  #4, 4a812f0)
 *   vocabulary.ts  the label vocabularies and the visible-text rules both
 *                  identification layers share
 *   structural.ts  layer 3: an allowlist of preference-key claims
 *   mapper.ts      layer 4: the injected Anthropic call site
 *   plan.ts        the agreement rule, the never-answer rules, and §4.1's
 *                  mapping table as code
 *   reuse.ts       whether ONE question's answer is safe to reuse on a
 *                  different employer's form -- the saved-answers
 *                  classification (f4caf89). Reads labels only; it is not
 *                  part of the fill decision and changes no refusal.
 *
 * Everything here is pure except `mapper.ts`'s real implementation, which
 * is injected, and `inventory.ts`'s three browser-facing functions, which
 * take a Playwright `Page`. `inventory.ts` keeps its DECISIONS pure --
 * grouping, classification, the uniqueness assertion and the inventory
 * build are all plain functions over plain records, and only the DOM
 * reads touch a page. Nothing here fills or submits.
 */
export * from "./inventory.js";
export * from "./mapper.js";
export * from "./plan.js";
export * from "./reuse.js";
export * from "./structural.js";
export * from "./types.js";
export * from "./vocabulary.js";
