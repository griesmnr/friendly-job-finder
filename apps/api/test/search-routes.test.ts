import type { DataSourceId } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createSession, createUser, upsertSearchPreferences } from "../src/db/queries.js";
import { RateLimitedError } from "../src/sources/types.js";
import type {
  JobSource,
  NormalizedJob,
  SearchCriteria,
  SourceSearchResult,
} from "../src/sources/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// POST /search/run + GET /search/status (ticket 395fabc), end to end
// through real HTTP (app.inject) against a REAL, disposable test Postgres
// -- same requirements as test/preferences.test.ts's header -- with
// hand-written FAKE job sources (same discipline as test/search-run.test.ts
// and test/search-scheduler.test.ts; no module mocking, no network).
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  await pool.query("SELECT 1 FROM search_runs LIMIT 0");
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "search_preferences",
    "search_runs",
    "sessions",
  ]);
});

afterAll(async () => {
  await closePool();
});

/** Establishes a session directly through the query layer, same shortcut
 * test/preferences.test.ts and test/applications.test.ts use. */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

async function userReadyToSearch(email: string, dataSources: DataSourceId[] = ["greenhouse"]) {
  const user = await createUser(email);
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Software Engineer"],
    nearLocations: [],
    remoteOk: false,
    expandNearbyCities: false,
    dataSources,
    minAnnualSalaryUsd: null,
  });
  return { user, token: await signInAs(user.id) };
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

/** A fake JobSource whose search() does not resolve until `release()` is
 * called -- lets a test control exactly when a triggered run finishes. */
function deferredSource(): {
  source: JobSource;
  release: () => void;
  calls: SearchCriteria[];
} {
  const calls: SearchCriteria[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source: JobSource = {
    dataSource: "greenhouse",
    async search(criteria) {
      calls.push(criteria);
      await gate;
      return { jobs: [posting()], skipped: [], skipRate: 0 } satisfies SourceSearchResult;
    },
  };
  return { source, release, calls };
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("POST /search/run", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });
    const response = await app.inject({ method: "POST", url: "/search/run" });
    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("triggers a real search run WITHOUT blocking the HTTP response -- the response returns before the search finishes", async () => {
    const { source, release, calls } = deferredSource();
    const app = buildApp({ logger: false, searchSources: { greenhouse: source } });
    const { user, token } = await userReadyToSearch("async-trigger@example.com");

    // If the route ever awaited runJobSearch directly, this would hang
    // until the test times out, since `release()` below is not called
    // until AFTER this resolves.
    const response = await app.inject({
      method: "POST",
      url: "/search/run",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ started: true });
    // Not finished: no application row yet, and the status endpoint
    // still reports it running (both true regardless of exactly how far
    // the background run has gotten -- it cannot have produced a result
    // without calling the adapter, which is gated).
    expect(
      (await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id])).rows,
    ).toEqual([]);
    const status = await app.inject({
      method: "GET",
      url: "/search/status",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(status.json()).toMatchObject({ running: true });

    // Confirms the run genuinely reached the adapter (not just that it
    // hadn't finished) before releasing it to complete.
    await waitUntil(() => Promise.resolve(calls.length >= 1));
    release();
    await waitUntil(async () => {
      const r = await app.inject({
        method: "GET",
        url: "/search/status",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      return (r.json() as { running: boolean }).running === false;
    });
    expect(
      (await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id])).rows,
    ).toHaveLength(1);
  });

  it("rejects a SECOND concurrent request for the SAME user with 409, instead of double-triggering", async () => {
    const { source, release } = deferredSource();
    const app = buildApp({ logger: false, searchSources: { greenhouse: source } });
    const { token } = await userReadyToSearch("concurrent-same-user@example.com");

    const inject = () =>
      app.inject({
        method: "POST",
        url: "/search/run",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });

    // Genuinely concurrent: both requests are in flight together, not one
    // awaited before the other starts.
    const [first, second] = await Promise.all([inject(), inject()]);

    const statuses = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([202, 409]);
    const rejected = first.statusCode === 409 ? first : second;
    expect(rejected.json()).toMatchObject({ error: "search_already_running" });

    release();
    // Drains the ACCEPTED request's still-in-flight background run
    // (app.close() awaits the scheduler's onClose hook) before the test
    // ends -- otherwise it can still be running when the NEXT test's
    // beforeEach TRUNCATEs these same tables, or even past this file's
    // final closePool().
    await app.close();
  });

  it("does NOT block a DIFFERENT user's concurrent search -- per-user, not global, in-flight tracking", async () => {
    // ONE app, ONE scheduler instance, ONE shared (deferred) fake source --
    // the realistic production shape, where SearchScheduler.trigger() is
    // keyed by userId on a single in-process Map. If the tracking were
    // accidentally global (e.g. a single shared boolean/promise instead of
    // a Map keyed by userId -- the easy mistake the ticket calls out),
    // user B's trigger below would wrongly come back 409.
    const { source, release, calls } = deferredSource();
    const app = buildApp({ logger: false, searchSources: { greenhouse: source } });
    const { token: tokenA } = await userReadyToSearch("alice-search@example.com");
    const { token: tokenB } = await userReadyToSearch("bob-search@example.com");

    const responseA = await app.inject({
      method: "POST",
      url: "/search/run",
      cookies: { [SESSION_COOKIE_NAME]: tokenA },
    });
    expect(responseA.statusCode).toBe(202);

    // B's trigger succeeds immediately -- never serialized behind A's
    // still-running search, which has not been released yet. If the
    // tracking were global, this would come back 409.
    const responseB = await app.inject({
      method: "POST",
      url: "/search/run",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
    });
    expect(responseB.statusCode).toBe(202);

    // Confirms both runs genuinely reached the (shared, gated) adapter --
    // i.e. both actually started -- before releasing them to complete.
    await waitUntil(() => Promise.resolve(calls.length >= 2));
    release();
    // Drains BOTH users' still-in-flight background runs (app.close()
    // awaits every entry the scheduler's onClose hook is holding) before
    // the test ends -- otherwise either can still be running when the
    // NEXT test's beforeEach TRUNCATEs these same tables.
    await app.close();
  });
});

describe("GET /search/status", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });
    const response = await app.inject({ method: "GET", url: "/search/status" });
    expect(response.statusCode).toBe(401);
  });

  it("reports running:false and lastRun:null for a user who has never searched", async () => {
    const app = buildApp({ logger: false });
    const { token } = await userReadyToSearch("never-searched@example.com");

    const response = await app.inject({
      method: "GET",
      url: "/search/status",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ running: false, lastRun: null });
  });

  it("reports the last COMPLETED run's full summary, including a per-source failure, once it finishes", async () => {
    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      async search() {
        return { jobs: [posting()], skipped: [], skipRate: 0 };
      },
    };
    const lever: JobSource = {
      dataSource: "lever",
      search() {
        throw new RateLimitedError("Lever rate limit exceeded (HTTP 429)");
      },
    };
    const app = buildApp({ logger: false, searchSources: { greenhouse, lever } });
    const { user, token } = await userReadyToSearch("with-failure@example.com");
    // Re-save with BOTH sources selected -- userReadyToSearch's default is
    // just ["greenhouse"].
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse", "lever"],
      minAnnualSalaryUsd: null,
    });

    const trigger = await app.inject({
      method: "POST",
      url: "/search/run",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(trigger.statusCode).toBe(202);

    await waitUntil(async () => {
      const r = await app.inject({
        method: "GET",
        url: "/search/status",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      return (r.json() as { running: boolean }).running === false;
    });

    const response = await app.inject({
      method: "GET",
      url: "/search/status",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      running: boolean;
      lastRun: {
        triggeredBy: string;
        newApplicationCount: number;
        error: string | null;
        startedAt: string;
        completedAt: string;
        sources: Record<string, { newCount: number; error: string | null }>;
      };
    };

    expect(body.running).toBe(false);
    expect(body.lastRun).not.toBeNull();
    expect(body.lastRun.triggeredBy).toBe("manual");
    expect(body.lastRun.error).toBeNull();
    expect(body.lastRun.newApplicationCount).toBe(1);
    expect(new Date(body.lastRun.startedAt).getTime()).not.toBeNaN();
    expect(new Date(body.lastRun.completedAt).getTime()).not.toBeNaN();
    expect(body.lastRun.sources.greenhouse).toMatchObject({ newCount: 1, error: null });
    expect(body.lastRun.sources.lever).toMatchObject({
      newCount: 0,
      error: "rate-limited: Lever rate limit exceeded (HTTP 429)",
    });
  });

  it("never returns another user's running state or last run -- cross-user isolation", async () => {
    const { source, release } = deferredSource();
    const app = buildApp({ logger: false, searchSources: { greenhouse: source } });
    const { token: tokenA } = await userReadyToSearch("iso-a@example.com");
    const { token: tokenB } = await userReadyToSearch("iso-b@example.com");

    const trigger = await app.inject({
      method: "POST",
      url: "/search/run",
      cookies: { [SESSION_COOKIE_NAME]: tokenA },
    });
    expect(trigger.statusCode).toBe(202);

    const statusB = await app.inject({
      method: "GET",
      url: "/search/status",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
    });
    expect(statusB.json()).toEqual({ running: false, lastRun: null });

    release();
    // Drains A's still-in-flight background run before the test ends --
    // otherwise it can still be running when the NEXT test's beforeEach
    // TRUNCATEs these same tables, or even past this file's final
    // closePool().
    await app.close();
  });
});
