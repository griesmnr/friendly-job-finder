import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatSpendReport,
  parseAiSpendArgs,
  readUsageGroups,
  resolveWindow,
} from "../scripts/ai-spend.js";
import { closePool, getPool } from "../src/db/client.js";
import { createUser, recordAiUsageEvent } from "../src/db/queries.js";
import type { AiUsageEvent } from "../src/integrations/anthropic/usage.js";
import { createDbUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { SCORING_MODEL } from "../src/matching/scoring.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket 838fca8, the database half: the real INSERT (recordAiUsageEvent),
// and the read path that answers Nicole's question --
// scripts/ai-spend.ts's window resolution, grouping query and report.
//
// Needs a REAL, MIGRATED Postgres, same contract as test/db.test.ts (see
// that file's header): POSTGRES_* pointed at a disposable "_test" database
// and ALLOW_TEST_DB_TRUNCATE=1. No Anthropic calls of any kind happen here
// -- the events are constructed objects.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM ai_usage_events LIMIT 0");
  } catch (err) {
    throw new Error(
      `ai-spend.test.ts needs a real, migrated Postgres (including ticket 838fca8's migration). Got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against the TEST database.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "search_runs", "ai_usage_events"]);
});

afterAll(async () => {
  await closePool();
});

const AT = new Date("2026-12-10T18:00:00Z");

function event(overrides: Partial<AiUsageEvent> = {}): AiUsageEvent {
  return {
    occurredAt: AT,
    feature: "match_scoring",
    model: SCORING_MODEL,
    outcome: "ok",
    errorName: null,
    inputTokens: 221,
    outputTokens: 410,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 2773,
    ...overrides,
  };
}

describe("recordAiUsageEvent", () => {
  it("stores every field, including both cache columns, exactly as given", async () => {
    await recordAiUsageEvent(event({ cacheCreationInputTokens: 2773, cacheReadInputTokens: 0 }));

    const stored = await pool.query(
      "SELECT feature, model, outcome, error_name, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, occurred_at FROM ai_usage_events",
    );
    expect(stored.rows).toEqual([
      {
        feature: "match_scoring",
        model: SCORING_MODEL,
        outcome: "ok",
        error_name: null,
        input_tokens: 221,
        output_tokens: 410,
        cache_creation_input_tokens: 2773,
        cache_read_input_tokens: 0,
        occurred_at: AT,
      },
    ]);
  });

  it("stores a failed call as a zero-token error row, so a retry is visible", async () => {
    await recordAiUsageEvent(
      event({
        outcome: "error",
        errorName: "APIConnectionTimeoutError",
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      }),
    );
    const stored = await pool.query<{ outcome: string; error_name: string }>(
      "SELECT outcome, error_name FROM ai_usage_events",
    );
    expect(stored.rows).toEqual([{ outcome: "error", error_name: "APIConnectionTimeoutError" }]);
  });

  it("never writes an error name onto a successful call, even if one is handed in", async () => {
    // The CHECK would reject it; this function drops it instead, so a
    // caller bug cannot turn into a lost row.
    await recordAiUsageEvent(event({ outcome: "ok", errorName: "Error" }));
    const stored = await pool.query<{ error_name: string | null }>(
      "SELECT error_name FROM ai_usage_events",
    );
    expect(stored.rows).toEqual([{ error_name: null }]);
  });

  it("floors and rounds a nonsense token count rather than raising a constraint error", async () => {
    await recordAiUsageEvent(
      event({ inputTokens: -5, outputTokens: 1.6, cacheReadInputTokens: Number.NaN }),
    );
    const stored = await pool.query<{
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens: number;
    }>("SELECT input_tokens, output_tokens, cache_read_input_tokens FROM ai_usage_events");
    expect(stored.rows).toEqual([
      { input_tokens: 0, output_tokens: 2, cache_read_input_tokens: 0 },
    ]);
  });

  it("is what createDbUsageRecorder actually writes through (end to end, fire and forget)", async () => {
    const warn = vi.fn();
    const recorder = createDbUsageRecorder({ log: () => ({ warn }) });
    recorder.record(event({ feature: "resume_analysis", model: "claude-opus-5-5" }));
    await recorder.drain();

    expect(warn).not.toHaveBeenCalled();
    const stored = await pool.query<{ feature: string; model: string }>(
      "SELECT feature, model FROM ai_usage_events",
    );
    expect(stored.rows).toEqual([{ feature: "resume_analysis", model: "claude-opus-5-5" }]);
  });
});

describe("the question this ticket exists to answer", () => {
  it("reports a search run's token counts and derived cost without counting score rows", async () => {
    // Nicole's run, reproduced at its measured per-call shape: 68 scoring
    // calls against one resume -- one cache WRITE of the shared prefix,
    // then 67 cache READS of it.
    const user = await createUser("spend@example.com");
    const run = await pool.query<{ id: string; started_at: Date }>(
      "INSERT INTO search_runs (user_id, triggered_by, started_at, completed_at, new_application_count) VALUES ($1, 'manual', $2, $3, 68) RETURNING id, started_at",
      [user.id, new Date("2026-12-10T17:00:00Z"), new Date("2026-12-10T17:04:00Z")],
    );
    const runId = run.rows[0].id;

    const cachedPrefix = 2773;
    for (let call = 0; call < 68; call++) {
      await recordAiUsageEvent(
        event({
          occurredAt: new Date(Date.parse("2026-12-10T17:01:00Z") + call * 1000),
          cacheCreationInputTokens: call === 0 ? cachedPrefix : 0,
          cacheReadInputTokens: call === 0 ? 0 : cachedPrefix,
        }),
      );
    }
    // A call from OUTSIDE the run's window, which must not be counted.
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T19:00:00Z") }));

    const args = parseAiSpendArgs(["--run", runId]);
    const window = await resolveWindow(pool, args);
    const groups = await readUsageGroups(pool, window, args.feature);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      feature: "match_scoring",
      model: SCORING_MODEL,
      calls: 68,
      errorCalls: 0,
      inputTokens: 68 * 221,
      outputTokens: 68 * 410,
      cacheCreationInputTokens: cachedPrefix,
      cacheReadInputTokens: 67 * cachedPrefix,
    });

    // The number the PM had to reconstruct by hand: ~$0.33, range
    // $0.29-0.36.
    const report = formatSpendReport(window, groups);
    const dollars = Number(/TOTAL: \$([0-9.]+)/.exec(report)?.[1]);
    expect(dollars).toBeGreaterThan(0.29);
    expect(dollars).toBeLessThan(0.36);
    expect(report).toContain("68 call(s)");
    expect(report).toContain(`search run ${runId}`);
    // And it says out loud what the window-based attribution means.
    expect(report).toContain("no run id");
  });

  it("--last-run picks the most recent run, and --feature narrows to one feature", async () => {
    const user = await createUser("spend2@example.com");
    await pool.query(
      "INSERT INTO search_runs (user_id, triggered_by, started_at, completed_at) VALUES ($1, 'manual', $2, $3)",
      [user.id, new Date("2026-12-01T10:00:00Z"), new Date("2026-12-01T10:05:00Z")],
    );
    const newest = await pool.query<{ id: string }>(
      "INSERT INTO search_runs (user_id, triggered_by, started_at, completed_at) VALUES ($1, 'scheduled', $2, $3) RETURNING id",
      [user.id, new Date("2026-12-09T10:00:00Z"), new Date("2026-12-09T10:05:00Z")],
    );

    const inNewest = new Date("2026-12-09T10:01:00Z");
    await recordAiUsageEvent(event({ occurredAt: inNewest }));
    await recordAiUsageEvent(
      event({ occurredAt: inNewest, feature: "resume_analysis", model: "claude-opus-5-5" }),
    );
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-01T10:01:00Z") }));

    const window = await resolveWindow(pool, parseAiSpendArgs(["--last-run"]));
    expect(window.label).toContain(newest.rows[0].id);

    expect((await readUsageGroups(pool, window, null)).map((group) => group.feature)).toEqual([
      "match_scoring",
      "resume_analysis",
    ]);
    expect(
      (await readUsageGroups(pool, window, "match_scoring")).map((group) => group.calls),
    ).toEqual([1]);
  });

  it("reports an unpriced model's TOKENS and calls the total incomplete, never $0", async () => {
    // claude-opus-5-5 (resume analysis) deliberately has no price entry
    // yet -- see src/integrations/anthropic/pricing.ts. The report must
    // make that visible rather than quietly pricing it at nothing.
    await recordAiUsageEvent(event({ feature: "resume_analysis", model: "claude-opus-5-5" }));
    const window = await resolveWindow(pool, parseAiSpendArgs(["--days", "365"]));
    const report = formatSpendReport(window, await readUsageGroups(pool, window, null));

    expect(report).toContain("UNPRICED");
    expect(report).toContain("TOTAL (INCOMPLETE)");
    expect(report).toContain("claude-opus-5-5");
    // The token counts are still there to price later.
    expect(report).toContain("cache read 2,773");
  });

  it("says plainly when a window has no calls, instead of printing $0.00000", async () => {
    const window = await resolveWindow(pool, parseAiSpendArgs([]));
    const report = formatSpendReport(window, await readUsageGroups(pool, window, null));
    expect(report).toContain("No Anthropic calls recorded in this window");
    expect(report).not.toContain("TOTAL");
  });

  it("counts failed calls separately, so a retry storm is visible in the report", async () => {
    await recordAiUsageEvent(event());
    await recordAiUsageEvent(
      event({
        outcome: "error",
        errorName: "InternalServerError",
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      }),
    );
    const window = await resolveWindow(pool, parseAiSpendArgs(["--days", "365"]));
    const groups = await readUsageGroups(pool, window, null);
    expect(groups[0]).toMatchObject({ calls: 2, errorCalls: 1 });
    expect(formatSpendReport(window, groups)).toContain("1 failed");
  });
});

describe("parseAiSpendArgs", () => {
  it("defaults to the last 30 days", () => {
    expect(parseAiSpendArgs([])).toMatchObject({ days: null, since: null, runId: null });
    // resolveWindow turns that into 30 days; the label says so.
  });

  it("ignores the bare -- that pnpm run forwards", () => {
    expect(parseAiSpendArgs(["--", "--days", "7"]).days).toBe(7);
  });

  it("refuses to combine two window selectors", () => {
    expect(() => parseAiSpendArgs(["--days", "7", "--last-run"])).toThrow(/Pick ONE window/);
    expect(() => parseAiSpendArgs(["--since", "2026-12-01", "--run", "x"])).toThrow(
      /Pick ONE window/,
    );
  });

  it("rejects a typo instead of silently reporting the default window", () => {
    expect(() => parseAiSpendArgs(["--dayz", "7"])).toThrow(/Unknown option/);
    expect(() => parseAiSpendArgs(["--days"])).toThrow(/needs a value/);
    expect(() => parseAiSpendArgs(["--days", "0"])).toThrow(/positive/);
    expect(() => parseAiSpendArgs(["--since", "not-a-date"])).toThrow(/not a date/);
    expect(() => parseAiSpendArgs(["--until", "2026-12-01"])).toThrow(/only makes sense/);
    expect(() => parseAiSpendArgs(["--since", "2026-12-02", "--until", "2026-12-01"])).toThrow(
      /must be after/,
    );
  });

  it("resolves --days into an explicit, printed window", async () => {
    const window = await resolveWindow(pool, parseAiSpendArgs(["--days", "7"]));
    expect(window.label).toContain("last 7 day(s)");
    expect(window.to.getTime() - window.from.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("errors, rather than reporting an empty window, when a run id does not exist", async () => {
    await expect(
      resolveWindow(pool, parseAiSpendArgs(["--run", "00000000-0000-0000-0000-000000000000"])),
    ).rejects.toThrow(/No search_runs row/);
  });
});
