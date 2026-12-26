import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCORING_TAIL_GRACE_MS,
  formatSpendReport,
  parseAiSpendArgs,
  readUsageGroups,
  resolveWindow,
} from "../scripts/ai-spend.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  PRICE_TABLE_DATING_CAVEAT,
  PROMPT_VERSION_CAVEAT,
} from "../src/integrations/anthropic/usage-report.js";
import { createUser, recordAiUsageEvent } from "../src/db/queries.js";
import type { AiUsageEvent } from "../src/integrations/anthropic/usage.js";
import { createDbUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { SCORING_MODEL } from "../src/matching/scoring.js";
import { RESUME_ANALYSIS_MODEL } from "../src/resumes/analysis.js";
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
  await truncateTestTables(pool, [
    "users",
    "applications",
    "resumes",
    "application_resume_scores",
    "search_runs",
    "ai_usage_events",
  ]);
});

afterAll(async () => {
  await closePool();
});

const AT = new Date("2026-12-10T18:00:00Z");

/** A search run row, returned with its id. */
async function seedRun(
  userId: string,
  startedAt: Date,
  completedAt: Date | null,
  newApplicationCount = 1,
): Promise<string> {
  const run = await pool.query<{ id: string }>(
    "INSERT INTO search_runs (user_id, triggered_by, started_at, completed_at, new_application_count) VALUES ($1, 'manual', $2, $3, $4) RETURNING id",
    [userId, startedAt, completedAt, newApplicationCount],
  );
  return run.rows[0].id;
}

/**
 * An application created at `createdAt` with one score row written at
 * `scoredAt` -- the only record of when a run's scoring actually stopped.
 */
async function seedScoredApplication(
  userId: string,
  createdAt: Date,
  scoredAt: Date,
  tag = String(scoredAt.getTime()),
): Promise<void> {
  const application = await pool.query<{ id: string }>(
    "INSERT INTO applications (user_id, company, role, created_at) VALUES ($1, $2, 'Backend Engineer', $3) RETURNING id",
    [userId, `Acme ${tag}`, createdAt],
  );
  const resume = await pool.query<{ id: string }>(
    "INSERT INTO resumes (correlation_token_hash, user_id, file_name, content_type, file_size, file_bytes, name) VALUES ($1, $2, 'r.pdf', 'application/pdf', 4, $3, 'Resume') RETURNING id",
    [`seed-${userId}-${tag}`, userId, Buffer.from("%PDF")],
  );
  await pool.query(
    `INSERT INTO application_resume_scores
       (application_id, resume_id, match_score, component_scores, rationale, level_fit, level_fit_note, strengths, gaps, scored_at)
     VALUES ($1, $2, 80, '{"skillsMatch":80,"experienceDepth":80,"domainFit":80,"keywordCoverage":80}'::jsonb, 'fine', 'well_matched', 'fine', '[]'::jsonb, '[]'::jsonb, $3)`,
    [application.rows[0].id, resume.rows[0].id, scoredAt],
  );
}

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

  it("counts the scoring that ran AFTER completed_at -- the half a run's spend that straddles the window end", async () => {
    // THE REGRESSION 838fca8's fable review found. finishSearchRun sets
    // completed_at when FETCHING finishes; scoring is dispatched and never
    // awaited (src/search/run.ts: "NEVER AWAITED by runOneSource"), so it
    // outlives the run row. On Nicole's real 68-job run, 34 of 68 scores
    // were written up to 17.7s after completed_at -- a window bounded by
    // completed_at reported half the spend under a header naming her run.
    const user = await createUser("tail@example.com");
    const startedAt = new Date("2026-12-10T17:00:00Z");
    const completedAt = new Date("2026-12-10T17:00:48Z");
    const run = await pool.query<{ id: string }>(
      "INSERT INTO search_runs (user_id, triggered_by, started_at, completed_at, new_application_count) VALUES ($1, 'manual', $2, $3, 2) RETURNING id",
      [user.id, startedAt, completedAt],
    );

    // An application this run created, and a resume to score it against.
    const application = await pool.query<{ id: string }>(
      "INSERT INTO applications (user_id, company, role, created_at) VALUES ($1, 'Acme', 'Backend Engineer', $2) RETURNING id",
      [user.id, new Date("2026-12-10T17:00:20Z")],
    );
    const resume = await pool.query<{ id: string }>(
      "INSERT INTO resumes (correlation_token_hash, user_id, file_name, content_type, file_size, file_bytes, name) VALUES ($1, $2, 'r.pdf', 'application/pdf', 4, $3, 'Resume') RETURNING id",
      [`tail-${user.id}`, user.id, Buffer.from("%PDF")],
    );
    // The score that landed 18s AFTER the run was marked complete: the
    // only record of when this run's scoring actually stopped.
    const lastScoreAt = new Date("2026-12-10T17:01:06Z");
    await pool.query(
      `INSERT INTO application_resume_scores
         (application_id, resume_id, match_score, component_scores, rationale, level_fit, level_fit_note, strengths, gaps, scored_at)
       VALUES ($1, $2, 80, '{"skillsMatch":80,"experienceDepth":80,"domainFit":80,"keywordCoverage":80}'::jsonb, 'fine', 'well_matched', 'fine', '[]'::jsonb, '[]'::jsonb, $3)`,
      [application.rows[0].id, resume.rows[0].id, lastScoreAt],
    );

    // Half the calls inside the fetch window, half in the scoring tail --
    // the real run's shape.
    for (const at of [
      new Date("2026-12-10T17:00:30Z"),
      new Date("2026-12-10T17:00:47Z"),
      new Date("2026-12-10T17:00:49Z"), // 1s after completed_at
      lastScoreAt, // 18s after completed_at
    ]) {
      await recordAiUsageEvent(event({ occurredAt: at }));
    }
    // ...and one well past the tail, which must still be excluded.
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:05:00Z") }));

    const args = parseAiSpendArgs(["--run", run.rows[0].id]);
    const window = await resolveWindow(pool, args);
    expect(window.to).toEqual(lastScoreAt);

    const groups = await readUsageGroups(pool, window, args.feature);
    expect(groups[0].calls).toBe(4);

    const report = formatSpendReport(window, groups);
    expect(report).toContain("18.0s of scoring after it finished fetching");
    expect(report).toContain("last score write");
  });

  it("does NOT stretch a run's window to a score written days later (ticket 50c8135's re-score)", async () => {
    // THE OVERCOUNT the re-review found: max(scored_at) is unbounded on the
    // late side and saveJobScore upserts scored_at = now(), so one score
    // written three days later -- which 50c8135's "check a new resume,
    // re-score existing applications" feature makes normal use -- dragged
    // run A's window across every run in between. Reproduced at 16 calls
    // instead of 2, an 8x overcount whose only tell was the label's tail
    // seconds.
    const user = await createUser("restretch@example.com");
    const startedAt = new Date("2026-12-10T17:00:00Z");
    const completedAt = new Date("2026-12-10T17:00:48Z");
    const runId = await seedRun(user.id, startedAt, completedAt);
    // This run's own scoring: inside the tail.
    await seedScoredApplication(
      user.id,
      new Date("2026-12-10T17:00:20Z"),
      new Date("2026-12-10T17:01:06Z"),
      "own",
    );
    // THE RE-SCORE, three days later, on an application this run created.
    await seedScoredApplication(
      user.id,
      new Date("2026-12-10T17:00:25Z"),
      new Date("2026-12-13T09:00:00Z"),
      "rescore",
    );

    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:00:30Z") }));
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:01:06Z") }));
    // Three days of OTHER runs' spend, which must not be swallowed.
    for (let call = 0; call < 14; call++) {
      await recordAiUsageEvent(
        event({ occurredAt: new Date(Date.parse("2026-12-11T10:00:00Z") + call * 60_000) }),
      );
    }

    const args = parseAiSpendArgs(["--run", runId]);
    const window = await resolveWindow(pool, args);
    // The window stops at this run's own tail, not at the re-score.
    expect(window.to).toEqual(new Date("2026-12-10T17:01:06Z"));
    const groups = await readUsageGroups(pool, window, args.feature);
    expect(groups[0].calls).toBe(2);

    // AND IT DOES NOT CRY WOLF (round-3 review): the window ends at a
    // MEASURED write and the figure is complete, so the loud cut line must
    // not fire -- once 50c8135 lands, every old run has later writes, and
    // a report that shouts on all of them trains the reader to ignore the
    // one case that matters.
    const report = formatSpendReport(window, groups);
    expect(window.truncationNote).toBeUndefined();
    expect(report).not.toContain("WINDOW CUT");
    // It says so informationally, in both directions, and keeps the
    // measured-tail wording in the label.
    expect(window.laterWritesNote).toContain("2026-12-13T09:00:00.000Z");
    expect(window.laterWritesNote).toContain("this figure is LOW");
    expect(window.laterWritesNote).toContain("the figure is complete");
    expect(window.label).toContain("plus 18.0s of scoring after it finished fetching");
  });

  it("caps a tail longer than the grace period and SAYS it truncated, rather than believing it", async () => {
    const user = await createUser("capped@example.com");
    const startedAt = new Date("2026-12-10T17:00:00Z");
    const completedAt = new Date("2026-12-10T17:00:48Z");
    const runId = await seedRun(user.id, startedAt, completedAt);
    const wayLater = new Date(completedAt.getTime() + SCORING_TAIL_GRACE_MS + 60_000);
    await seedScoredApplication(user.id, new Date("2026-12-10T17:00:20Z"), wayLater);

    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:00:30Z") }));
    // Inside the grace window: counted.
    await recordAiUsageEvent(event({ occurredAt: new Date(completedAt.getTime() + 5 * 60_000) }));
    // Past the cap: not counted, and the report says the window was cut.
    await recordAiUsageEvent(event({ occurredAt: wayLater }));

    const args = parseAiSpendArgs(["--run", runId]);
    const window = await resolveWindow(pool, args);
    expect(window.to).toEqual(new Date(completedAt.getTime() + SCORING_TAIL_GRACE_MS));
    expect(window.truncationNote).toContain("WINDOW CUT AT THE CAP");
    expect(window.truncationNote).toContain("10-minute scoring-tail cap");
    // The label must not read as a measured tail when it is really a cap.
    expect(window.label).toContain("window capped 600.0s after it finished fetching");
    expect(window.label).not.toContain("of scoring after");

    const groups = await readUsageGroups(pool, window, args.feature);
    expect(groups[0].calls).toBe(2);
    const report = formatSpendReport(window, groups);
    expect(report).toContain("WINDOW CUT AT THE CAP");
    expect(report).toContain(wayLater.toISOString());
    // Both directions, because the reader cannot tell which they have.
    expect(report).toContain("this figure is LOW");
  });

  it("caps a run's tail at the same user's NEXT run, so back-to-back runs stop swallowing each other", async () => {
    // Live today, not latent: createSearchScheduler only blocks while a run
    // is itself in flight, so B can start while A's tail is still
    // draining. Uncapped, A reported 4 calls instead of 2 and B 4 instead
    // of 3.
    const user = await createUser("backtoback@example.com");
    const aStarted = new Date("2026-12-10T17:00:00Z");
    const aCompleted = new Date("2026-12-10T17:00:48Z");
    const bStarted = new Date("2026-12-10T17:01:00Z");
    const bCompleted = new Date("2026-12-10T17:01:50Z");
    const runA = await seedRun(user.id, aStarted, aCompleted);
    const runB = await seedRun(user.id, bStarted, bCompleted);
    // A's scoring runs past B's start -- the overlap.
    await seedScoredApplication(
      user.id,
      new Date("2026-12-10T17:00:20Z"),
      new Date("2026-12-10T17:01:30Z"),
      "a",
    );
    await seedScoredApplication(
      user.id,
      new Date("2026-12-10T17:01:20Z"),
      new Date("2026-12-10T17:02:10Z"),
      "b",
    );

    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:00:30Z") })); // A, fetch
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:00:55Z") })); // A, tail
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:01:10Z") })); // B
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:02:10Z") })); // B, tail

    const windowA = await resolveWindow(pool, parseAiSpendArgs(["--run", runA]));
    expect(windowA.to).toEqual(bStarted);
    expect(windowA.truncationNote).toContain("this user's next run started then");
    expect((await readUsageGroups(pool, windowA, null))[0].calls).toBe(2);

    const windowB = await resolveWindow(pool, parseAiSpendArgs(["--run", runB]));
    expect(windowB.to).toEqual(new Date("2026-12-10T17:02:10Z"));
    expect((await readUsageGroups(pool, windowB, null))[0].calls).toBe(2);
  });

  it("counts a call that happened at exactly started_at", async () => {
    // Pins the window's START bound the way the tail test pins its end: a
    // mutation of `occurred_at >= from` to `>` must fail something.
    const user = await createUser("startbound@example.com");
    const startedAt = new Date("2026-12-10T17:00:00Z");
    const runId = await seedRun(user.id, startedAt, new Date("2026-12-10T17:00:48Z"));
    await recordAiUsageEvent(event({ occurredAt: startedAt }));

    const args = parseAiSpendArgs(["--run", runId]);
    const window = await resolveWindow(pool, args);
    expect((await readUsageGroups(pool, window, args.feature))[0].calls).toBe(1);
  });

  it("a run that never finished ends where the same user's NEXT run started, not at now()", async () => {
    // FIX 1 (round-3 review). A process killed mid-run -- a Railway
    // redeploy during a search is enough -- leaves completed_at NULL
    // forever. The window used to run to now(), so that dead run reported
    // every later call this user ever made as its own (reproduced: 3 calls
    // where 1 was right), with no cut line, because the next-run cap was
    // derived FROM now() and so could never bite.
    //
    // A successor is PROOF the first run is dead: the scheduler blocks
    // same-user concurrency in-process, so only a restart lets B start
    // while A is unfinished.
    const user = await createUser("deadrun@example.com");
    const deadStarted = new Date("2026-12-08T17:00:00Z");
    const nextStarted = new Date("2026-12-08T18:00:00Z");
    const deadRun = await seedRun(user.id, deadStarted, null, 0);
    await seedRun(user.id, nextStarted, new Date("2026-12-08T18:00:50Z"));

    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-08T17:00:10Z") }));
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-08T18:00:30Z") }));
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-09T12:00:00Z") }));

    const args = parseAiSpendArgs(["--run", deadRun]);
    const window = await resolveWindow(pool, args);
    expect(window.to).toEqual(nextStarted);
    expect((await readUsageGroups(pool, window, args.feature))[0].calls).toBe(1);
    // And it does not call itself "still running", which it is not.
    expect(window.label).toContain("never finished");
    expect(window.label).not.toContain("still running");
  });

  it("a genuinely in-flight run (no completed_at, no successor) still runs to now()", async () => {
    const user = await createUser("inflight@example.com");
    const startedAt = new Date(Date.now() - 30_000);
    const runId = await seedRun(user.id, startedAt, null, 0);
    await recordAiUsageEvent(event({ occurredAt: new Date(Date.now() - 10_000) }));

    const args = parseAiSpendArgs(["--run", runId]);
    const window = await resolveWindow(pool, args);
    expect(window.to.getTime()).toBeGreaterThan(Date.now() - 5_000);
    expect((await readUsageGroups(pool, window, args.feature))[0].calls).toBe(1);
    expect(window.label).toContain("still running");
  });

  it("does not cap a run at ANOTHER user's next run", async () => {
    // Pins the per-user filter on the next-run subquery: without it,
    // somebody else starting a search truncates this user's window.
    const mine = await createUser("mine-run@example.com");
    const theirs = await createUser("theirs-run@example.com");
    const startedAt = new Date("2026-12-10T17:00:00Z");
    const completedAt = new Date("2026-12-10T17:00:48Z");
    const runId = await seedRun(mine.id, startedAt, completedAt);
    // Their run starts 10s into my scoring tail.
    await seedRun(theirs.id, new Date("2026-12-10T17:00:58Z"), new Date("2026-12-10T17:01:40Z"));
    await seedScoredApplication(
      mine.id,
      new Date("2026-12-10T17:00:20Z"),
      new Date("2026-12-10T17:01:06Z"),
    );
    await recordAiUsageEvent(event({ occurredAt: new Date("2026-12-10T17:01:06Z") }));

    const args = parseAiSpendArgs(["--run", runId]);
    const window = await resolveWindow(pool, args);
    expect(window.to).toEqual(new Date("2026-12-10T17:01:06Z"));
    expect((await readUsageGroups(pool, window, args.feature))[0].calls).toBe(1);
  });

  it("blames the next run, not the grace period, when the successor started mid-fetch", async () => {
    // FIX 3: cap_at then sits BELOW completed_at, so the TypeScript floor
    // holds the window at completed_at. The window must not invert, and
    // the reason string must name the real cause.
    const user = await createUser("midfetch@example.com");
    const startedAt = new Date("2026-12-10T17:00:00Z");
    const completedAt = new Date("2026-12-10T17:00:48Z");
    const runId = await seedRun(user.id, startedAt, completedAt);
    // A successor that began while this run was still fetching (only
    // reachable after a restart, but the report must still be coherent).
    await seedRun(user.id, new Date("2026-12-10T17:00:30Z"), new Date("2026-12-10T17:01:20Z"));
    await seedScoredApplication(
      user.id,
      new Date("2026-12-10T17:00:10Z"),
      new Date("2026-12-10T17:01:06Z"),
    );

    const window = await resolveWindow(pool, parseAiSpendArgs(["--run", runId]));
    expect(window.to).toEqual(completedAt);
    expect(window.from.getTime()).toBeLessThanOrEqual(window.to.getTime());
    const note = window.truncationNote ?? window.laterWritesNote ?? "";
    expect(note).toContain("this user's next run started then");
    expect(note).not.toContain("scoring-tail cap");
  });

  it("falls back to completed_at for a run that scored nothing", async () => {
    // No checked resumes, scoring disabled, or no new applications: there
    // is no score write to extend the window to, and the old behaviour is
    // exactly right.
    const user = await createUser("noscores@example.com");
    const completedAt = new Date("2026-12-10T17:00:48Z");
    const run = await pool.query<{ id: string }>(
      "INSERT INTO search_runs (user_id, triggered_by, started_at, completed_at) VALUES ($1, 'manual', $2, $3) RETURNING id",
      [user.id, new Date("2026-12-10T17:00:00Z"), completedAt],
    );
    const window = await resolveWindow(pool, parseAiSpendArgs(["--run", run.rows[0].id]));
    expect(window.to).toEqual(completedAt);
    expect(window.label).not.toContain("scoring after it finished fetching");
  });

  it("does not extend a run's window using ANOTHER user's scores", async () => {
    const mine = await createUser("mine@example.com");
    const theirs = await createUser("theirs@example.com");
    const completedAt = new Date("2026-12-10T17:00:48Z");
    const run = await pool.query<{ id: string }>(
      "INSERT INTO search_runs (user_id, triggered_by, started_at, completed_at) VALUES ($1, 'manual', $2, $3) RETURNING id",
      [mine.id, new Date("2026-12-10T17:00:00Z"), completedAt],
    );
    const application = await pool.query<{ id: string }>(
      "INSERT INTO applications (user_id, company, role, created_at) VALUES ($1, 'Hooli', 'Platform Engineer', $2) RETURNING id",
      [theirs.id, new Date("2026-12-10T17:00:20Z")],
    );
    const resume = await pool.query<{ id: string }>(
      "INSERT INTO resumes (correlation_token_hash, user_id, file_name, content_type, file_size, file_bytes, name) VALUES ($1, $2, 'r.pdf', 'application/pdf', 4, $3, 'Resume') RETURNING id",
      [`other-${theirs.id}`, theirs.id, Buffer.from("%PDF")],
    );
    await pool.query(
      `INSERT INTO application_resume_scores
         (application_id, resume_id, match_score, component_scores, rationale, level_fit, level_fit_note, strengths, gaps, scored_at)
       VALUES ($1, $2, 80, '{"skillsMatch":80,"experienceDepth":80,"domainFit":80,"keywordCoverage":80}'::jsonb, 'fine', 'well_matched', 'fine', '[]'::jsonb, '[]'::jsonb, $3)`,
      [application.rows[0].id, resume.rows[0].id, new Date("2026-12-10T17:02:00Z")],
    );

    const window = await resolveWindow(pool, parseAiSpendArgs(["--run", run.rows[0].id]));
    expect(window.to).toEqual(completedAt);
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
    // A FABRICATED model id, deliberately: both models this app actually
    // uses are priced (838fca8 review round -- claude-opus-5-5's published
    // price was added), so the unpriced path needs a model that cannot
    // ever acquire a price entry. This is the shape of "a new model shipped
    // and nobody updated pricing.ts yet", which will happen again.
    const unknownModel = "claude-not-a-real-model-9-9";
    await recordAiUsageEvent(event({ feature: "resume_analysis", model: unknownModel }));
    const window = await resolveWindow(pool, parseAiSpendArgs(["--days", "365"]));
    const report = formatSpendReport(window, await readUsageGroups(pool, window, null));

    expect(report).toContain("UNPRICED");
    expect(report).toContain("TOTAL (INCOMPLETE)");
    expect(report).toContain(unknownModel);
    // The token counts are still there to price later.
    expect(report).toContain("cache read 2,773");
  });

  it("prices BOTH models this app really uses, so neither feature reports UNPRICED", async () => {
    await recordAiUsageEvent(event({ feature: "match_scoring", model: SCORING_MODEL }));
    await recordAiUsageEvent(
      event({ feature: "resume_analysis", model: RESUME_ANALYSIS_MODEL, cacheReadInputTokens: 0 }),
    );
    const window = await resolveWindow(pool, parseAiSpendArgs(["--days", "365"]));
    const report = formatSpendReport(window, await readUsageGroups(pool, window, null));

    expect(report).not.toContain("UNPRICED");
    expect(report).toContain("TOTAL: $");
    // Both provenance lines are printed, so no figure looks more
    // authoritative than the page it was copied from.
    expect(report).toContain("platform.claude.com/docs/en/about-claude/pricing");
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

  // Added by the PM at merge time, ticket 18aefc8. The opus review found that
  // this file's header and usage-report.ts's three comments all claimed BOTH
  // surfaces printed the caveats while only the admin endpoint did -- and the
  // CLI is the surface Nicole named as preferred. The fix was four lines in
  // formatSpendReport; this is what stops it silently regressing, since every
  // other assertion here would stay green with the footer removed.
  //
  // Asserts the SHARED CONSTANTS by identity rather than matching prose, so a
  // reworded caveat cannot pass while a deleted one fails.
  it("prints the shared price-dating and prompt-version caveats whenever it prints a dollar figure", async () => {
    // Seeded deliberately: the empty-window path returns BEFORE the footer and
    // prints no caveats, which is correct -- with no calls there is no dollar
    // figure to qualify. The defect was undisclosed TOTALS, so the assertion
    // has to be made against a report that actually has one.
    await recordAiUsageEvent(event({ occurredAt: AT }));
    const window = await resolveWindow(pool, parseAiSpendArgs(["--since", "2026-12-01"]));
    const report = formatSpendReport(window, await readUsageGroups(pool, window, undefined));
    expect(report).toContain("TOTAL");
    expect(report).toContain(PRICE_TABLE_DATING_CAVEAT);
    expect(report).toContain(PROMPT_VERSION_CAVEAT);
  });
});
