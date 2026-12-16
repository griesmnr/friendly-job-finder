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
//  - NOTHING BRANCHES ON THESE NUMBERS. A wrong number here can make a
//    reported figure wrong; it can never make the app behave differently.
//    Read by the report script (scripts/ai-spend.ts), the one-off spend
//    measurement script (scripts/measure-scoring-fanout.ts), and -- since
//    ticket 50c8135 -- by src/search/missingScores.ts, which is the first
//    caller inside the app itself. (An earlier version of this comment
//    said "NO REQUEST PATH IMPORTS THIS FILE", which that ticket made
//    false; the conclusion it supported is unaffected, and is the stronger
//    claim anyway.) That caller uses the price for exactly one thing: the
//    "this sweep will cost about $X" line it logs before it starts. Its
//    cap, which pairs it picks, and whether it runs at all are all
//    independent of the price -- see estimateUsdPerScoringCall's own doc
//    comment, which states that property so the next person to touch it
//    knows it is a property and not an accident.
//  - A MODEL WITH NO ENTRY IS REPORTED AS UNPRICED, NOT AS $0. Silently
//    pricing an unknown model at zero would understate spend and look like
//    an answer. ai-spend.ts prints unpriced models' token counts in their
//    own section and says the total is incomplete.
//
// HOW TO ADD OR CORRECT A MODEL: open Anthropic's pricing page
// (platform.claude.com/docs/en/about-claude/pricing), copy the four
// per-million-token rates for that exact model id, and record the date you
// read it in `source`. Cache write is usually 1.25x input and cache read a
// model-specific reduced rate -- do NOT derive either, because "usually"
// has been wrong before: both models below read cache at 0.05x of input,
// not the standard 0.1x. Copy the published numbers.
//
// `cacheWrite` IS THE 5-MINUTE CACHE WRITE PRICE, which is the only cache
// write this app can produce. Exactly ONE call site caches at all:
// src/matching/scoring.ts's resumeDocument sends a bare
// `cache_control: { type: "ephemeral" }` with no `ttl`, i.e. the default
// 5-minute cache. src/resumes/analysis.ts sends NO cache_control -- its own
// comment says so, and a one-call-per-upload analysis has no prefix to
// reuse. (An earlier version of this comment said "both call sites", which
// was simply wrong; the conclusion it supported is unaffected.) The
// published 1-hour write price is higher (2x input rather than 1.25x), and
// ai_usage_events does not record which TTL a call used -- so if anyone
// ever sets `ttl: "1h"`, this table needs a second write column and the
// recorder needs to store the TTL. Until then, one column is honest.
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
  // was priced with. Note the cache-read rate: 0.05x of input, not the
  // standard 0.1x, which is specific to Sonnet 5.5 and Opus 5.5.
  "claude-sonnet-5-5": {
    input: 2.0,
    output: 10.0,
    cacheWrite: 2.5,
    cacheRead: 0.1,
    source:
      "platform.claude.com/docs/en/about-claude/pricing, read 2026-12-10 (also matches ticket 9e54e6e's hand-entered table)",
  },

  // RESUME_ANALYSIS_MODEL (src/resumes/analysis.ts). Added on 838fca8's
  // review round: the first pass left this unpriced on the reasoning that a
  // guessed number is worse than none, which was right -- but the number is
  // published, so "no price" was just a gap. Read from the same table as
  // above on the same day.
  "claude-opus-5-5": {
    input: 4.0,
    output: 20.0,
    cacheWrite: 5.0,
    cacheRead: 0.2,
    source: "platform.claude.com/docs/en/about-claude/pricing, read 2026-12-10",
  },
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
