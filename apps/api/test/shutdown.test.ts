import type Anthropic from "@anthropic-ai/sdk";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createUser,
  linkResumeToUser,
  upsertSearchPreferences,
} from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import { createSearchScheduler } from "../src/search/scheduler.js";
import { createShutdownHandler } from "../src/shutdown.js";
import type {
  JobSource,
  NormalizedJob,
  SearchCriteria,
  SourceSearchResult,
} from "../src/sources/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// createShutdownHandler (ticket 30b99c9): the SIGTERM/SIGINT sequencing
// src/server.ts wires up -- app.close() (which runs every onClose drain
// hook, including the real ticket ecb327a scoring drain against a REAL,
// disposable test Postgres, same requirements as test/search-scheduler.ts's
// header) THEN closePool(), never the other order.
//
// Exercises the real onClose hooks via createSearchScheduler bound to a
// bare Fastify instance -- the same technique test/search-scheduler.test.ts
// already uses -- rather than going through buildApp()'s HTTP routes:
// what's under test here is createShutdownHandler's own sequencing, not
// the HTTP layer, and this keeps the test independent of session/auth
// setup. src/shutdown.ts's createShutdownHandler takes any FastifyInstance,
// so this is exactly the object src/server.ts hands it in production, just
// assembled by hand instead of through buildApp().
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  await pool.query("SELECT 1 FROM applications LIMIT 0");
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "search_preferences",
    "search_runs",
    "resumes",
    "application_resume_scores",
  ]);
});

afterAll(async () => {
  await closePool();
});

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

const GOOD_SCORE_REPLY = {
  components: {
    skillsMatch: 70,
    experienceDepth: 70,
    domainFit: 70,
    keywordCoverage: 70,
  },
  rationale: "Solid overlap.",
  levelFit: "well_matched",
  levelFitNote: "",
  strengths: ["Node.js"],
  gaps: [],
};

function scoringReply(): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text: JSON.stringify(GOOD_SCORE_REPLY), citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as unknown as BetaMessage;
}

/** A fake AnthropicMessagesClient that resolves after a controllable delay
 * -- same technique test/search-scheduler.test.ts's fakeAnthropicClient
 * uses -- so a test can observe "the scoring call is genuinely still in
 * flight" before triggering shutdown. */
function delayedAnthropicClient(delayMs: number) {
  const calls: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return scoringReply();
        },
      },
    },
  };
  return { client, calls };
}

/** An AnthropicMessagesClient whose calls never resolve -- the genuinely
 * stuck case that exercises the drain TIMEOUT path, as distinct from the
 * merely-slow-but-finite case delayedAnthropicClient covers. */
function hangingAnthropicClient() {
  let calls = 0;
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        create() {
          calls += 1;
          return new Promise(() => {
            // Deliberately never settles.
          });
        },
      },
    },
  };
  return { client, calls: () => calls };
}

let postingCounter = 0;
function posting(): NormalizedJob {
  postingCounter += 1;
  return {
    externalId: `ext-${postingCounter}`,
    dataSource: "greenhouse",
    title: "Software Engineer",
    description: "",
    company: "Acme",
    jobUrl: `https://jobs.example.com/greenhouse/${postingCounter}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

function result(jobs: NormalizedJob[] = []): SourceSearchResult {
  return { jobs, skipped: [], skipRate: 0 };
}

class FakeSource implements JobSource {
  readonly dataSource: NormalizedJob["dataSource"] = "greenhouse";
  readonly calls: SearchCriteria[] = [];
  constructor(private readonly respond: () => SourceSearchResult | Promise<SourceSearchResult>) {}
  async search(criteria: SearchCriteria): Promise<SourceSearchResult> {
    this.calls.push(criteria);
    return this.respond();
  }
}

async function userWithLinkedResume(email: string) {
  const user = await createUser(email);
  const hash = `30b99c9-resume-${email}`;
  await createAnonymousResumeUpload({
    correlationTokenHash: hash,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("%PDF-1.7\nfake resume for 30b99c9\n%%EOF"),
  });
  await linkResumeToUser(hash, user.id);
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Software Engineer"],
    nearLocations: [],
    remoteOk: false,
    expandNearbyCities: false,
    dataSources: ["greenhouse"],
    minAnnualSalaryUsd: null,
  });
  return user;
}

/** How many of this user's applications have a stored score (ticket
 * 2b94cb8: one row per (application, resume) pair, so this counts DISTINCT
 * applications rather than rows). */
async function scoredCountFor(userId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    `SELECT count(DISTINCT ars.application_id)
     FROM application_resume_scores ars
     JOIN applications a ON a.id = ars.application_id
     WHERE a.user_id = $1`,
    [userId],
  );
  return Number(rows.rows[0].count);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("createShutdownHandler", () => {
  it("app.close() drains the in-flight scoring write BEFORE closePool() is called -- order, not just eventual completion", async () => {
    const user = await userWithLinkedResume("shutdown-order@example.com");
    const greenhouse = new FakeSource(() => result([posting()]));
    // Long enough that the search run itself finishes well before scoring
    // does, so shutdown below is unambiguously invoked while scoring is
    // still genuinely in flight (same reasoning as
    // test/search-scheduler.test.ts's shutdown-drain tests).
    const { client } = delayedAnthropicClient(150);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: client,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));
    expect(await scoredCountFor(user.id)).toBe(0);

    // Load-bearing ordering check (opus review fix, round 2 of 30b99c9):
    // the earlier version of this test only checked that closePool() got
    // called and the score eventually landed in the DB -- true under
    // EITHER call order, so it couldn't tell "drain finished, then pool
    // closed" apart from "pool closed, then drain happened to finish
    // anyway" (the reviewer proved this by swapping the order in
    // shutdown.ts and watching every assertion here still pass).
    //
    // Instead, spy on the pool's own `query` so `scoringWriteCompleted`
    // flips to true at the exact moment the real `saveJobScore` UPDATE
    // resolves -- not a timestamp, a plain boolean set synchronously as
    // part of that query's own completion. The closePool spy below reads
    // that boolean SYNCHRONOUSLY, as the very first thing it does, before
    // any `await` of its own -- so it captures exactly what was true at
    // the instant closePool() was invoked. If closePool ran even one tick
    // before the drain's write had resolved, this captures `false`.
    let scoringWriteCompleted = false;
    const originalQuery = pool.query.bind(pool);
    const querySpy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
      const text = args[0];
      const resultPromise = (originalQuery as (...a: unknown[]) => Promise<unknown>)(...args);
      return resultPromise.then((value) => {
        // The scoring write is now an upsert INTO application_resume_scores
        // (ticket 2b94cb8), not an `UPDATE applications SET match_score`.
        if (typeof text === "string" && text.includes("INSERT INTO application_resume_scores")) {
          scoringWriteCompleted = true;
        }
        return value;
      });
    }) as typeof pool.query);

    let poolClosedAt: number | null = null;
    let scoringWriteCompletedWhenClosePoolRan: boolean | null = null;
    const closePoolSpy = vi.fn(async () => {
      // Read BEFORE any await -- this is "at the moment closePool was
      // invoked", not "eventually, after giving the drain more time".
      scoringWriteCompletedWhenClosePoolRan = scoringWriteCompleted;
      poolClosedAt = Date.now();
    });
    const shutdown = createShutdownHandler(instance, { closePool: closePoolSpy });

    try {
      await shutdown("SIGTERM");
    } finally {
      querySpy.mockRestore();
    }

    expect(closePoolSpy).toHaveBeenCalledTimes(1);
    expect(poolClosedAt).not.toBeNull();
    // The actual ordering assertion: by the time closePool() ran, the
    // scoring write had ALREADY completed. Swapping shutdown.ts's call
    // order (closePool() before app.close()) makes this `false` and fails
    // this test -- verified by hand against this exact file.
    expect(scoringWriteCompletedWhenClosePoolRan).toBe(true);
    expect(await scoredCountFor(user.id)).toBe(1);
  }, 10_000);

  it("a stuck scoring call still lets shutdown resolve, bounded by the drain timeout -- and closePool() still only runs after that bounded wait, never before", async () => {
    const user = await userWithLinkedResume("shutdown-timeout@example.com");
    const greenhouse = new FakeSource(() => result([posting()]));
    const hanging = hangingAnthropicClient();
    const instance = Fastify({ logger: false });
    const drainTimeoutMs = 150;
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: hanging.client,
      scoringDrainTimeoutMs: drainTimeoutMs,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));
    await waitUntil(() => hanging.calls() === 1);

    let closePoolCalledAt: number | null = null;
    const closePoolSpy = vi.fn(async () => {
      closePoolCalledAt = Date.now();
    });
    const shutdown = createShutdownHandler(instance, { closePool: closePoolSpy });

    const startedAt = Date.now();
    await expect(shutdown("SIGTERM")).resolves.toBeUndefined();
    const elapsedMs = Date.now() - startedAt;

    // Bounded, not instant and not "never" -- same generous slack as
    // test/search-scheduler.test.ts's equivalent assertion.
    expect(elapsedMs).toBeGreaterThanOrEqual(drainTimeoutMs - 30);
    expect(elapsedMs).toBeLessThan(drainTimeoutMs + 5_000);
    expect(closePoolSpy).toHaveBeenCalledTimes(1);
    expect(closePoolCalledAt).not.toBeNull();
    // The hung call's score is never written -- the accepted cost of the
    // timeout, not a bug this test is papering over.
    expect(await scoredCountFor(user.id)).toBe(0);
  }, 10_000);

  it("is idempotent: a second call (e.g. SIGINT arriving right after SIGTERM) does not close the app or the pool twice", async () => {
    const instance = Fastify({ logger: false });
    createSearchScheduler(instance, { sources: {}, anthropicClient: null });
    const closeSpy = vi.spyOn(instance, "close");
    const closePoolSpy = vi.fn(async () => {});
    const shutdown = createShutdownHandler(instance, { closePool: closePoolSpy });

    const first = shutdown("SIGTERM");
    const second = shutdown("SIGINT");

    await Promise.all([first, second]);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closePoolSpy).toHaveBeenCalledTimes(1);
    // Both calls observe the SAME outcome, not two independent shutdowns.
    expect(first).toBe(second);
  });

  // --------------------------------------------------------------------
  // Overall hard deadline (ticket 6b2d058): found during an opus review
  // of ff08ead, which only bounded the three onClose drains (24s worst
  // case). TWO other steps in the same sequence were, and without this,
  // still are, themselves unbounded: app.close() itself (waits on
  // in-flight HTTP requests; ticket cac43a7's REQUEST_TIMEOUT_MS bounds
  // only how long a client may take to SEND one, not how long a handler
  // may take to answer it) and closePool() (waits on checked-out
  // connections, no statement_timeout). These tests use a
  // short injected hardDeadlineMs/forceExit, same technique as the
  // drainTimeoutMs tests above, rather than waiting out the real 27s.
  // --------------------------------------------------------------------

  it("forces exit at the hard deadline if app.close() itself hangs (e.g. a stuck in-flight HTTP request) -- a case none of the three onClose drain timeouts cover", async () => {
    const instance = Fastify({ logger: false });
    createSearchScheduler(instance, { sources: {}, anthropicClient: null });
    // Simulates Fastify's own close() waiting forever on an in-flight
    // request that never finishes -- this happens BEFORE any onClose
    // drain hook even runs, so SEARCH_RUN_DRAIN_TIMEOUT_MS and friends
    // cannot bound it; only the overall deadline can.
    // THE CAST IS ABOUT OVERLOAD SELECTION, NOT ABOUT THE VALUE. Fastify
    // declares `close(): Promise<undefined>` and `close(cb): undefined`;
    // vi.spyOn types the mock from the LAST overload, while the handler
    // under test calls the no-arg one. The implementation below really does
    // return a never-resolving promise, which is what this test needs.
    vi.spyOn(instance, "close").mockImplementation(
      (() => new Promise<undefined>(() => {})) as unknown as () => undefined,
    );
    const closePoolSpy = vi.fn(async () => {});
    const forceExit = vi.fn();
    const hardDeadlineMs = 100;

    const shutdown = createShutdownHandler(instance, {
      closePool: closePoolSpy,
      hardDeadlineMs,
      forceExit,
    });

    const startedAt = Date.now();
    // Deliberately not awaited: runShutdown's own promise never settles
    // in this scenario (that's the whole point), so awaiting it would
    // hang this test forever. What's under test is that forceExit still
    // fires on time regardless.
    void shutdown("SIGTERM");
    await waitUntil(() => forceExit.mock.calls.length > 0);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(hardDeadlineMs - 30);
    expect(elapsedMs).toBeLessThan(hardDeadlineMs + 5_000);
    expect(forceExit).toHaveBeenCalledTimes(1);
    // closePool() never runs: app.close() -- the step stuck here -- is
    // still pending when the deadline fires, same real-world ordering
    // src/shutdown.ts's own doc comment describes (closePool() must not
    // run until app.close() has finished).
    expect(closePoolSpy).not.toHaveBeenCalled();
  });

  it("forces exit at the hard deadline if closePool() itself hangs (e.g. a query that never returns, blocking pool.end()) -- even though app.close() and every onClose drain already finished", async () => {
    const instance = Fastify({ logger: false });
    createSearchScheduler(instance, { sources: {}, anthropicClient: null });
    // Simulates pool.end() waiting forever on a checked-out connection
    // whose query never returns -- this happens AFTER every onClose
    // drain has already finished, so it's a different stuck step than
    // the previous test, and still none of the three drain timeouts
    // apply to it.
    const closePoolSpy = vi.fn(() => new Promise<void>(() => {}));
    const forceExit = vi.fn();
    const hardDeadlineMs = 100;

    const shutdown = createShutdownHandler(instance, {
      closePool: closePoolSpy,
      hardDeadlineMs,
      forceExit,
    });

    const startedAt = Date.now();
    void shutdown("SIGTERM");
    await waitUntil(() => forceExit.mock.calls.length > 0);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(hardDeadlineMs - 30);
    expect(elapsedMs).toBeLessThan(hardDeadlineMs + 5_000);
    expect(forceExit).toHaveBeenCalledTimes(1);
    // closePool() DID get called this time -- proving it's the step
    // that's stuck, not that app.close() never reached it.
    expect(closePoolSpy).toHaveBeenCalledTimes(1);
  });

  it("does not trip the hard deadline on a normal, fast shutdown -- the deadline's existence doesn't slow down or otherwise affect the happy path", async () => {
    const instance = Fastify({ logger: false });
    createSearchScheduler(instance, { sources: {}, anthropicClient: null });
    const closePoolSpy = vi.fn(async () => {});
    const forceExit = vi.fn();
    // Short on purpose: if the deadline timer affected the happy path at
    // all (e.g. shutdown waited for it instead of resolving as soon as
    // app.close()/closePool() finish), this would either fail outright
    // (forceExit firing) or make the elapsed-time assertion below fail.
    const hardDeadlineMs = 100;

    const shutdown = createShutdownHandler(instance, {
      closePool: closePoolSpy,
      hardDeadlineMs,
      forceExit,
    });

    const startedAt = Date.now();
    await shutdown("SIGTERM");
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(hardDeadlineMs);
    expect(closePoolSpy).toHaveBeenCalledTimes(1);
    expect(forceExit).not.toHaveBeenCalled();

    // The deadline timer is unref()'d and cleared on settle (see
    // src/shutdown.ts), so it must not still be live and able to fire
    // after the fact -- wait past where it would have fired and confirm
    // forceExit is still never called.
    await new Promise((resolve) => setTimeout(resolve, hardDeadlineMs + 50));
    expect(forceExit).not.toHaveBeenCalled();
  });

  it("never runs on its own -- building the handler does not close the app or the pool until it is actually invoked", async () => {
    const instance = Fastify({ logger: false });
    createSearchScheduler(instance, { sources: {}, anthropicClient: null });
    const closeSpy = vi.spyOn(instance, "close");
    const closePoolSpy = vi.fn(async () => {});

    createShutdownHandler(instance, { closePool: closePoolSpy });
    // No signal, no invocation -- mirrors a process that exits normally
    // without ever receiving SIGTERM/SIGINT (src/server.ts never calls
    // the returned function itself; only its two process.on listeners do).
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(closeSpy).not.toHaveBeenCalled();
    expect(closePoolSpy).not.toHaveBeenCalled();

    await instance.close();
  });
});
