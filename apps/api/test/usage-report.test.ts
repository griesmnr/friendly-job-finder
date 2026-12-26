import { describe, expect, it } from "vitest";
import { priceFor, usdForTokens } from "../src/integrations/anthropic/pricing.js";
import { type UsageGroup, summarizeSpend } from "../src/integrations/anthropic/usage-report.js";
import { SCORING_MODEL } from "../src/matching/scoring.js";

// --------------------------------------------------------------------------
// Pure unit tests for summarizeSpend (ticket 18aefc8, epic cc203ca) -- the
// ONE pricing arithmetic both scripts/ai-spend.ts's CLI report and the
// /admin/ai-spend route call. No database: readUsageGroups (the SQL half)
// is already covered against a real Postgres by test/ai-spend.test.ts
// (which imports it, under its original name, via scripts/ai-spend.ts's
// re-export) and test/admin-ai-spend.test.ts.
// --------------------------------------------------------------------------

function group(overrides: Partial<UsageGroup> = {}): UsageGroup {
  return {
    feature: "match_scoring",
    model: SCORING_MODEL,
    calls: 10,
    errorCalls: 0,
    inputTokens: 1000,
    outputTokens: 500,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    ...overrides,
  };
}

describe("summarizeSpend", () => {
  it("prices a known model from pricing.ts, matching usdForTokens exactly", () => {
    const g = group();
    const summary = summarizeSpend([g]);

    const price = priceFor(SCORING_MODEL);
    if (price === null) throw new Error("fixture model has no price -- fix the test");
    const expected = usdForTokens(g, price);

    expect(summary.priced).toHaveLength(1);
    expect(summary.priced[0].usd).toBe(expected);
    expect(summary.pricedTotalUsd).toBe(expected);
    expect(summary.unpriced).toHaveLength(0);
    expect(summary.sourcesByModel.get(SCORING_MODEL)).toBe(price.source);
  });

  it("reports an unpriced model's group with null price and null usd, never 0", () => {
    const g = group({ model: "not-a-real-model" });
    const summary = summarizeSpend([g]);

    expect(summary.priced).toHaveLength(1);
    expect(summary.priced[0].price).toBeNull();
    expect(summary.priced[0].usd).toBeNull();
    expect(summary.unpriced).toEqual([g]);
    expect(summary.pricedTotalUsd).toBe(0);
    expect(summary.sourcesByModel.size).toBe(0);
  });

  it("excludes unpriced groups from the total rather than counting them as $0", () => {
    const priced = group({
      feature: "match_scoring",
      calls: 1,
      inputTokens: 1_000_000,
      outputTokens: 0,
    });
    const unpriced = group({ feature: "resume_analysis", model: "ghost-model", calls: 1 });
    const summary = summarizeSpend([priced, unpriced]);

    const price = priceFor(SCORING_MODEL);
    if (price === null) throw new Error("fixture model has no price -- fix the test");
    // Only the priced group's input-token cost, not zero contribution from
    // the unpriced one AND not a thrown error.
    expect(summary.pricedTotalUsd).toBeCloseTo((1_000_000 * price.input) / 1_000_000, 10);
    expect(summary.unpriced).toEqual([unpriced]);
  });

  it("sums calls across every group, priced or not", () => {
    const a = group({ calls: 3 });
    const b = group({ model: "ghost-model", calls: 4 });
    const summary = summarizeSpend([a, b]);
    expect(summary.totalCalls).toBe(7);
  });

  it("returns an empty summary for no groups", () => {
    const summary = summarizeSpend([]);
    expect(summary.priced).toEqual([]);
    expect(summary.unpriced).toEqual([]);
    expect(summary.pricedTotalUsd).toBe(0);
    expect(summary.totalCalls).toBe(0);
    expect(summary.sourcesByModel.size).toBe(0);
  });
});
