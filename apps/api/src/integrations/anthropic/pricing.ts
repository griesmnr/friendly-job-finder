import type { AiUsageEvent } from "./usage.js";

// --------------------------------------------------------------------------
// HAND-MAINTAINED ANTHROPIC PRICES. A HUMAN EDITS THIS FILE; NOTHING ELSE
// DOES (ticket 838fca8, epic cc203ca).
//
// READ THIS BEFORE CHANGING A NUMBER:
//
//  - The API returns TOKENS, never dollars. Every dollar figure this app
//    ever prints is arithmetic on the table below, which came from a human
//    reading Anthropic's published pricing. That is why ai_usage_events
//    stores token counts and no dollar column: change a price here and
//    every historical figure scripts/ai-spend.ts prints changes with it,
//    which is the property epic cc203ca asked for.
//  - NO REQUEST PATH IMPORTS THIS FILE. It is read by the report script
//    (scripts/ai-spend.ts) and by the one-off spend measurement script
//    (scripts/measure-scoring-fanout.ts). A wrong number here can make a
//    report wrong; it can never make the app behave differently.
//  - A MODEL WITH NO ENTRY IS REPORTED AS UNPRICED, NOT AS $0. Silently
//    pricing an unknown model at zero would understate spend and look like
//    an answer. ai-spend.ts prints unpriced models' token counts in their
//    own section and says the total is incomplete.
//
// HOW TO ADD OR CORRECT A MODEL: open Anthropic's pricing page, copy the
// four per-million-token rates for that exact model id, and add an entry
// with the date you read it. Cache write is usually 1.25x input and cache
// read a model-specific reduced rate -- do NOT derive either, because
// "usually" has been wrong before; copy the published numbers.
// --------------------------------------------------------------------------

/** US dollars per million tokens, per token kind. */
export interface ModelPricePerMTok {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** Where these four numbers came from, and when. Printed by the report
   * so a figure is never presented as more authoritative than its source. */
  source: string;
}

export const MODEL_PRICES_PER_MTOK: Readonly<Record<string, ModelPricePerMTok>> = {
  // SCORING_MODEL (src/matching/scoring.ts) -- the model Nicole's 68-job
  // search run spent money on, and the one the epic's $0.06549 measurement
  // was priced with.
  "claude-sonnet-5-5": {
    input: 2.0,
    output: 10.0,
    cacheWrite: 2.5,
    cacheRead: 0.1,
    source: "hand-entered from ticket 9e54e6e's price table, 2026-12-10",
  },

  // DELIBERATELY ABSENT: "claude-opus-5-5", which RESUME_ANALYSIS_MODEL
  // (src/resumes/analysis.ts) uses. Nobody on this ticket had a verified
  // published price for it, and the epic is explicit that a stale or
  // guessed number in a report is worse than no number -- so resume
  // analysis currently reports TOKENS with its cost flagged unpriced.
  // Fixing it is a four-number copy-paste from the pricing page into an
  // entry here; no code change, no migration, and it retroactively prices
  // every row already recorded.
};

export function priceFor(model: string): ModelPricePerMTok | null {
  return MODEL_PRICES_PER_MTOK[model] ?? null;
}

/** Token counts in the four kinds this app records. Exactly the shape of an
 * AiUsageEvent's token fields, so a recorded row or a summed group of them
 * can be priced without reshaping. */
export type TokenCounts = Pick<
  AiUsageEvent,
  "inputTokens" | "outputTokens" | "cacheCreationInputTokens" | "cacheReadInputTokens"
>;

/** Dollars for `tokens` at `price`. Pure arithmetic -- the caller decides
 * what to do when there is no price (see usdForTokensOrNull). */
export function usdForTokens(tokens: TokenCounts, price: ModelPricePerMTok): number {
  return (
    (tokens.inputTokens * price.input +
      tokens.outputTokens * price.output +
      tokens.cacheCreationInputTokens * price.cacheWrite +
      tokens.cacheReadInputTokens * price.cacheRead) /
    1_000_000
  );
}

/** Dollars, or null when this app has no published price for `model` --
 * never 0, which would read as "this was free". */
export function usdForTokensOrNull(model: string, tokens: TokenCounts): number | null {
  const price = priceFor(model);
  return price === null ? null : usdForTokens(tokens, price);
}
