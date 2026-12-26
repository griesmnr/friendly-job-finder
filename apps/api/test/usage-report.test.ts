import { DatabaseError, type Pool, type PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { priceFor, usdForTokens } from "../src/integrations/anthropic/pricing.js";
import {
  type UsageGroup,
  readUsageGroupsReadOnly,
  summarizeSpend,
} from "../src/integrations/anthropic/usage-report.js";
import { SCORING_MODEL } from "../src/matching/scoring.js";

// --------------------------------------------------------------------------
// Pure unit tests for summarizeSpend (ticket 18aefc8, epic cc203ca) -- the
// ONE pricing arithmetic both scripts/ai-spend.ts's CLI report and the
// /admin/ai-spend route call. No database: readUsageGroups (the SQL half)
// is already covered against a real Postgres by test/ai-spend.test.ts
// (which imports it, under its original name, via scripts/ai-spend.ts's
// re-export) and test/admin-ai-spend.test.ts.
//
// The readUsageGroupsReadOnly describe block below is ALSO database-free --
// a hand-built fake PoolClient, not a real connection -- because what it
// pins is a DECISION (ROLLBACK-or-not, release()-or-release(err)), not SQL
// behaviour. test/admin-ai-spend.test.ts separately proves the end-to-end
// consequence (a poisoned connection) against a real Postgres.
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

/** A fake PoolClient whose .query is driven by a queue of responses --
 * thrown or resolved -- consumed in call order. No real socket. */
function fakeClient(responses: Array<{ throws: unknown } | { resolves: unknown }>): {
  client: PoolClient;
  calls: string[];
} {
  const calls: string[] = [];
  const queue = [...responses];
  const client = {
    query: vi.fn(async (sql: string) => {
      calls.push(sql);
      const next = queue.shift();
      if (next === undefined) {
        throw new Error(`fakeClient: no queued response for query #${calls.length} (${sql})`);
      }
      if ("throws" in next) throw next.throws;
      return next.resolves;
    }),
    release: vi.fn(),
  } as unknown as PoolClient;
  return { client, calls };
}

function fakePool(client: PoolClient): Pool {
  return { connect: vi.fn(async () => client) } as unknown as Pool;
}

describe("readUsageGroupsReadOnly -- ROLLBACK and release discipline", () => {
  // Fixed in review (opus, ticket 18aefc8): the original cut had neither.
  // Carried over unchanged from scripts/ai-spend.ts, where it was harmless
  // because a CLI process exits on its only error and never returns a
  // connection to a pool at all -- lifted into apps/api's long-lived
  // server pool, the same cut left a thrown query's connection ABORTED
  // (Postgres 25P02) and released it to the pool anyway, so the very next,
  // completely unrelated request to use that connection failed too. These
  // four tests pin the exact decision src/db/queries.ts and
  // src/applications/delete.ts already use (ticket 32b0e78), now also
  // here -- see this file's own doc comment for the full argument.

  it("on an ordinary query failure (DatabaseError), ROLLBACK is attempted and the client is released PLAIN", async () => {
    const queryError = new DatabaseError("invalid input syntax for type timestamp", 0, "error");
    const { client, calls } = fakeClient([
      { resolves: undefined }, // BEGIN READ ONLY
      { throws: queryError }, // the SELECT
      { resolves: undefined }, // ROLLBACK
    ]);

    await expect(
      readUsageGroupsReadOnly(fakePool(client), new Date(0), new Date(), null),
    ).rejects.toBe(queryError);

    expect(calls).toEqual(["BEGIN READ ONLY", expect.stringContaining("SELECT"), "ROLLBACK"]);
    // A successful ROLLBACK on a non-connection-failure means release()
    // with NO argument -- passing the error here would make pg's Pool
    // DESTROY a perfectly healthy connection instead of recycling it.
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it("on a connection failure, ROLLBACK is SKIPPED and release(err) is called with the ORIGINAL error", async () => {
    const connErr = Object.assign(new Error("Connection terminated unexpectedly"), {});
    const { client, calls } = fakeClient([
      { resolves: undefined }, // BEGIN READ ONLY
      { throws: connErr }, // the SELECT, socket already dead
    ]);

    await expect(
      readUsageGroupsReadOnly(fakePool(client), new Date(0), new Date(), null),
    ).rejects.toBe(connErr);

    // No ROLLBACK attempt: it cannot succeed on a dead socket, and trying
    // anyway would just cost this caller a second, pointless failure.
    expect(calls).toEqual(["BEGIN READ ONLY", expect.stringContaining("SELECT")]);
    // release(err) -- the ORIGINAL connection error -- so pg's Pool
    // destroys this client rather than recycling a broken one.
    expect(client.release).toHaveBeenCalledWith(connErr);
  });

  it("throws the ORIGINAL error, not a ROLLBACK failure, when ROLLBACK itself fails without being a connection failure", async () => {
    const queryError = new DatabaseError("deadlock detected", 0, "error");
    const rollbackError = new DatabaseError("some other server-side failure", 0, "error");
    const { client } = fakeClient([
      { resolves: undefined }, // BEGIN READ ONLY
      { throws: queryError }, // the SELECT
      { throws: rollbackError }, // ROLLBACK itself fails, but not a connection failure
    ]);

    await expect(
      readUsageGroupsReadOnly(fakePool(client), new Date(0), new Date(), null),
    ).rejects.toBe(queryError);
    // Neither error was a connection failure, so release() is still plain.
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it("when ROLLBACK itself fails as a connection failure, THAT decides the release -- but the thrown error is still the original", async () => {
    const queryError = new DatabaseError("deadlock detected", 0, "error");
    const rollbackConnErr = Object.assign(new Error("Connection terminated unexpectedly"), {});
    const { client } = fakeClient([
      { resolves: undefined }, // BEGIN READ ONLY
      { throws: queryError }, // the SELECT
      { throws: rollbackConnErr }, // ROLLBACK discovers the socket is dead too
    ]);

    await expect(
      readUsageGroupsReadOnly(fakePool(client), new Date(0), new Date(), null),
    ).rejects.toBe(queryError);
    expect(client.release).toHaveBeenCalledWith(rollbackConnErr);
  });

  it("commits and releases plain on success", async () => {
    const { client, calls } = fakeClient([
      { resolves: undefined }, // BEGIN READ ONLY
      { resolves: { rows: [] } }, // the SELECT
      { resolves: undefined }, // COMMIT
    ]);

    const groups = await readUsageGroupsReadOnly(fakePool(client), new Date(0), new Date(), null);

    expect(groups).toEqual([]);
    expect(calls).toEqual(["BEGIN READ ONLY", expect.stringContaining("SELECT"), "COMMIT"]);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });
});
