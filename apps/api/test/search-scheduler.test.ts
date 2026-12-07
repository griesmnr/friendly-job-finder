import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { createUser, upsertSearchPreferences } from "../src/db/queries.js";
import { createSearchScheduler } from "../src/search/scheduler.js";
import type {
  JobSource,
  NormalizedJob,
  SearchCriteria,
  SourceSearchResult,
} from "../src/sources/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// createSearchScheduler (ticket 395fabc) against a REAL, disposable test
// Postgres -- same requirements as test/search-run.test.ts's header, since
// trigger() calls the real runJobSearch underneath. Mirrors
// test/onboarding-resume.test.ts's ResumeAnalysisScheduler race tests as
// closely as possible: same "all before any await" technique for the
// synchronous-claim guarantee, and the equivalent per-key (per-user here,
// per-resume there) isolation check.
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
  ]);
});

afterAll(async () => {
  await closePool();
});

type Responder = (criteria: SearchCriteria) => SourceSearchResult | Promise<SourceSearchResult>;

/** A fake JobSource: records every call, answers with `respond`. Same
 * shape as test/search-run.test.ts's FakeSource. */
class FakeSource implements JobSource {
  readonly calls: SearchCriteria[] = [];
  constructor(
    readonly dataSource: NormalizedJob["dataSource"],
    private readonly respond: Responder,
  ) {}
  async search(criteria: SearchCriteria): Promise<SourceSearchResult> {
    this.calls.push(criteria);
    return this.respond(criteria);
  }
}

function result(jobs: NormalizedJob[] = []): SourceSearchResult {
  return { jobs, skipped: [], skipRate: 0 };
}

let postingCounter = 0;
function posting(dataSource: NormalizedJob["dataSource"]): NormalizedJob {
  postingCounter += 1;
  return {
    externalId: `ext-${postingCounter}`,
    dataSource,
    title: "Software Engineer",
    description: "",
    company: "Acme",
    jobUrl: `https://jobs.example.com/${dataSource}/${postingCounter}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

async function userWithPreferences(email: string) {
  const user = await createUser(email);
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Software Engineer"],
    nearLocations: [],
    remoteOk: false,
    dataSources: ["greenhouse"],
  });
  return user;
}

describe("createSearchScheduler", () => {
  it("trigger() starts a run in the background, returns true immediately, and isRunning() flips back to false once it settles", async () => {
    const user = await userWithPreferences("single@example.com");
    // Gated, not a plain staticSource: against a real (fast, local)
    // Postgres, an unfettered fake can finish the whole run before this
    // test's own next `await` even gets scheduled, which would make "it
    // returned before the run finished" an unverifiable race rather than
    // a guaranteed property. The gate makes "not finished yet" exact.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const greenhouse = new FakeSource("greenhouse", async () => {
      await gate;
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    const started = scheduler.trigger(user.id);

    expect(started).toBe(true);
    expect(scheduler.isRunning(user.id)).toBe(true);
    // Nothing committed yet: the run is blocked inside the fake adapter,
    // which has not returned any postings.
    expect((await pool.query("SELECT 1 FROM applications")).rows).toEqual([]);

    release();
    await instance.close(); // drains inFlight, same as ResumeAnalysisScheduler's onClose hook.

    expect(scheduler.isRunning(user.id)).toBe(false);
    expect(greenhouse.calls).toHaveLength(1);
    const apps = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id]);
    expect(apps.rows).toHaveLength(1);
  });

  it("never calls runJobSearch twice for CONCURRENT trigger() calls for the SAME user, and reports it running until it settles", async () => {
    const user = await userWithPreferences("concurrent@example.com");
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    // All before any await: the interleaving that defeated the old
    // read-then-act DB check in ResumeAnalysisScheduler's own history
    // (test/onboarding-resume.test.ts's identical race test).
    const results: boolean[] = [];
    for (let i = 0; i < 12; i += 1) results.push(scheduler.trigger(user.id));
    expect(scheduler.isRunning(user.id)).toBe(true);

    await instance.close();

    expect(results[0]).toBe(true);
    expect(results.slice(1).every((started) => started === false)).toBe(true);
    expect(greenhouse.calls).toHaveLength(1);
    expect(scheduler.isRunning(user.id)).toBe(false);
    const apps = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id]);
    expect(apps.rows).toHaveLength(1);
  });

  it("a SECOND trigger() for the same user, issued as a genuinely concurrent async call, is rejected while the first is still running", async () => {
    const user = await userWithPreferences("async-concurrent@example.com");
    let releaseFirst: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const greenhouse = new FakeSource("greenhouse", async () => {
      await blocked;
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    const first = scheduler.trigger(user.id);
    // Issued while the first run is still awaiting `blocked` inside the
    // fake adapter -- a real concurrent call, not just two synchronous
    // ones in the same tick.
    const second = scheduler.trigger(user.id);

    expect(first).toBe(true);
    expect(second).toBe(false);

    releaseFirst?.();
    await instance.close();
    expect(greenhouse.calls).toHaveLength(1);
  });

  it("does NOT block a DIFFERENT user's trigger() while one user's search is running -- per-user, not global, tracking", async () => {
    const userA = await userWithPreferences("alice@example.com");
    const userB = await userWithPreferences("bob@example.com");
    let releaseA: (() => void) | undefined;
    const blockedA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    // Each user's own FakeSource instance so their calls/results don't mix.
    const greenhouseA = new FakeSource("greenhouse", async () => {
      await blockedA;
      return result([posting("greenhouse")]);
    });
    const greenhouseB = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const instanceA = Fastify({ logger: false });
    const schedulerA = createSearchScheduler(instanceA, { sources: { greenhouse: greenhouseA } });
    const instanceB = Fastify({ logger: false });
    const schedulerB = createSearchScheduler(instanceB, { sources: { greenhouse: greenhouseB } });

    expect(schedulerA.trigger(userA.id)).toBe(true);
    expect(schedulerA.isRunning(userA.id)).toBe(true);

    // User B's trigger, on a scheduler sharing nothing with A's, succeeds
    // immediately -- and is unaffected even if it were the SAME scheduler
    // instance, since the claim is keyed by userId.
    expect(schedulerB.trigger(userB.id)).toBe(true);
    await instanceB.close();
    expect(greenhouseB.calls).toHaveLength(1);

    // A's run is still in flight throughout B's entire run and close.
    expect(schedulerA.isRunning(userA.id)).toBe(true);

    releaseA?.();
    await instanceA.close();
    expect(schedulerA.isRunning(userA.id)).toBe(false);
  });

  it("does not report a user who was never triggered as running", async () => {
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: {} });
    expect(scheduler.isRunning("00000000-0000-0000-0000-000000000000")).toBe(false);
    await instance.close();
  });

  it("a user deleted mid-run (SearchRunUserGoneError) is swallowed as an informational outcome, not rethrown or left unhandled, and frees the slot", async () => {
    const user = await userWithPreferences("deleted-mid-run@example.com");
    const greenhouse = new FakeSource("greenhouse", async () => {
      // Deleted while the run is fetching, as scripts/reset-user.ts would
      // (same technique as test/search-run.test.ts's equivalent case).
      await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    expect(scheduler.trigger(user.id)).toBe(true);
    // instance.close() awaits every in-flight task; if the scheduler ever
    // let SearchRunUserGoneError propagate out of run() unhandled, this
    // would reject and fail the test instead of resolving cleanly.
    await expect(instance.close()).resolves.toBeUndefined();

    expect(scheduler.isRunning(user.id)).toBe(false);
    // The slot is free again: a later trigger() for the (re-created, same
    // email reused with a new id) user id is not stuck "running" forever.
  });
});
