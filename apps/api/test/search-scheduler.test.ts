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
    expandNearbyCities: false,
    dataSources: ["greenhouse"],
  });
  return user;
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

/** A single pino NDJSON line, parsed -- just the fields these tests check. */
interface LogLine {
  level: number;
  msg: string;
  userId?: string;
  runId?: string;
}

function parseLogLines(raw: string[]): LogLine[] {
  return raw.filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as LogLine);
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

  it("does NOT block a DIFFERENT user's trigger() while one user's search is running on the SAME scheduler instance -- per-user, not global, tracking", async () => {
    const userA = await userWithPreferences("alice@example.com");
    const userB = await userWithPreferences("bob@example.com");
    let releaseA: (() => void) | undefined;
    const blockedA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let sourceCalls = 0;
    // ONE shared FakeSource, used by BOTH users through ONE shared
    // scheduler instance -- this is the part that actually exercises
    // "per-user, not global". Two separate scheduler instances (the old
    // version of this test) each get their own tracking state no matter
    // how it's implemented, so a global "anything running" flag INSIDE
    // one instance would never collide with the other instance's own
    // global flag, and the old test would pass even against that bug (as
    // the opus review for ticket 395fabc found). Here, if trigger() used
    // a single global flag instead of a Map keyed by userId, A's trigger
    // below would already have set it, and B's trigger() on this SAME
    // instance would wrongly come back false.
    const greenhouse = new FakeSource("greenhouse", async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        // The first call into the adapter is A's: block it so A's run is
        // still genuinely in flight when B triggers.
        await blockedA;
      }
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    expect(scheduler.trigger(userA.id)).toBe(true);
    expect(scheduler.isRunning(userA.id)).toBe(true);

    // Confirm A's run has actually reached (and is blocked inside) the
    // shared adapter before triggering B. Each run issues DB queries
    // through a shared connection pool before it ever reaches the job
    // source, so without this wait, B's trigger below could race ahead
    // and reach the adapter FIRST under load -- making B, not A, the
    // "first call" that blocks on `blockedA`, which breaks every
    // assumption below about which user is still running after B settles.
    await waitUntil(() => sourceCalls === 1);

    // B's trigger, on the SAME scheduler instance, while A's run is still
    // blocked inside the shared adapter.
    expect(scheduler.trigger(userB.id)).toBe(true);
    expect(scheduler.isRunning(userB.id)).toBe(true);

    // B's call into the adapter is the SECOND call, so it resolves
    // immediately and B's run completes on its own, concurrently with A
    // still blocked -- genuinely concurrent on one instance, not just two
    // isolated instances that never interacted.
    await waitUntil(() => !scheduler.isRunning(userB.id));
    expect(greenhouse.calls).toHaveLength(2);

    // A's run is STILL in flight, unaffected by B's trigger and completion.
    expect(scheduler.isRunning(userA.id)).toBe(true);

    releaseA?.();
    await instance.close();
    expect(scheduler.isRunning(userA.id)).toBe(false);

    const appsA = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [userA.id]);
    expect(appsA.rows).toHaveLength(1);
    const appsB = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [userB.id]);
    expect(appsB.rows).toHaveLength(1);
  });

  it("does not report a user who was never triggered as running", async () => {
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: {} });
    expect(scheduler.isRunning("00000000-0000-0000-0000-000000000000")).toBe(false);
    await instance.close();
  });

  it("a user deleted mid-run (SearchRunUserGoneError) is logged at info (never warn), never crashes the process, and frees the slot so a LATER trigger() for the SAME user id succeeds again", async () => {
    const user = await userWithPreferences("deleted-mid-run@example.com");
    const lines: string[] = [];
    // A REAL logger that records every line, not `logger: false`: with
    // logging silenced, "logged at info" and "logged at warn" (the
    // generic catch-all branch) are indistinguishable, which is exactly
    // what let the opus review for ticket 395fabc delete the
    // SearchRunUserGoneError-specific branch in scheduler.ts entirely
    // without failing any of these tests.
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    let sourceCalls = 0;
    const greenhouse = new FakeSource("greenhouse", async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        // Deleted while the FIRST run is fetching, as scripts/reset-user.ts
        // would (same technique as test/search-run.test.ts's equivalent
        // case).
        await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      }
      return result([posting("greenhouse")]);
    });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    expect(scheduler.trigger(user.id)).toBe(true);
    // If the scheduler ever let SearchRunUserGoneError propagate out of
    // run() unhandled, the FIRST run's promise would reject, and
    // isRunning would never settle back to false (or app.close() later
    // would reject) -- so this wait is itself part of "never crashes the
    // process", not just a setup step.
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    const goneLines = entries.filter((e) => e.msg === "search run stopped: user no longer exists");
    expect(goneLines).toHaveLength(1);
    // pino level 30 is "info"; 40 is "warn". The generic catch-all branch
    // ("search run failed") logs at warn -- distinguishing the two is the
    // entire point of this assertion.
    expect(goneLines[0]?.level).toBe(30);
    expect(entries.some((e) => e.msg === "search run failed")).toBe(false);

    // The slot is free again: a LATER trigger() for the SAME user id is
    // not stuck "running" forever. (This second run will itself also
    // fail, since the user still doesn't exist -- that's not what this
    // asserts; only that trigger() accepts a new claim for this key.)
    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("ticket 01b6a85: a user deleted BEFORE any source attempts an insert is ALSO logged at info (never warn), never crashes the process, and frees the slot the same way the after-first-insert case does", async () => {
    const user = await userWithPreferences("deleted-before-any-insert@example.com");
    const lines: string[] = [];
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    let sourceCalls = 0;
    const greenhouse = new FakeSource("greenhouse", async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        // Deleted before this source's fetch even returns, so there is no
        // posting for runOneSource to match or insert at all -- unlike the
        // existing "mid-run" test above, where a real posting is returned
        // and the FIRST INSERT ATTEMPT is what discovers the user is gone
        // (23503). Here nothing is ever inserted: the user being gone is
        // only discovered at runJobSearch's final close (see run.ts),
        // which is the path this ticket fixes.
        await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      }
      // Returning no postings here keeps this FIRST run on the one new
      // code path this ticket added (discovered at the final close, with
      // userExists confirming the user is really gone), rather than
      // quietly re-exercising the already-existing after-first-insert
      // (23503) path instead -- which is what returning a real posting
      // here used to do, for no reason this test needed. That path
      // already has its own dedicated coverage above.
      //
      // What this source returns on a later call (see the second
      // trigger() below) makes no difference: by then the user is
      // already deleted, so that run fails immediately at
      // createSearchRun's own INSERT (FK violation) and this source is
      // never called a second time.
      return result([]);
    });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    expect(scheduler.trigger(user.id)).toBe(true);
    // Same "never crashes the process" guarantee as the mid-run test: if
    // the scheduler let this error propagate out of run() unhandled,
    // isRunning would never settle back to false.
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    const goneLines = entries.filter((e) => e.msg === "search run stopped: user no longer exists");
    expect(goneLines).toHaveLength(1);
    // pino level 30 is "info"; 40 is "warn". Before ticket 01b6a85, this
    // scenario fell through to the generic catch-all branch ("search run
    // failed"), logged at warn (40) -- fixing that inconsistency is the
    // entire point of this assertion.
    expect(goneLines[0]?.level).toBe(30);
    expect(entries.some((e) => e.msg === "search run failed")).toBe(false);

    // The slot is free again: a LATER trigger() for the same user id is
    // accepted, which is all this second call is here to prove -- that
    // the per-user slot was correctly freed after the first run's
    // failure, so it doesn't stay stuck rejecting later triggers for this
    // user. It does NOT re-exercise the new "deleted before any insert"
    // path ticket 01b6a85 fixed: by now the user row is already gone, so
    // this run fails immediately at createSearchRun's own INSERT (FK
    // violation) instead, before the source above is ever reached again.
    // That path (triggering for an ALREADY-deleted user, as opposed to one
    // deleted mid-run) used to fall through to the old generic warn level
    // -- ticket 2a1b1d2's gap, fixed by that ticket and covered by its own
    // dedicated test below, not re-asserted here beyond "the slot is
    // free".
    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("ticket 2a1b1d2: triggering a search for a user ALREADY deleted before the call (not mid-run) is also logged at info (never warn), never crashes the process, and frees the slot", async () => {
    const user = await userWithPreferences("already-deleted@example.com");
    const lines: string[] = [];
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    // Deleted BEFORE trigger() is ever called -- unlike the two tests
    // above, which delete the user WHILE the fake source's own search() is
    // running (i.e. after createSearchRun already succeeded and opened a
    // row). Here there is no search_runs row at all: the very first
    // database call runJobSearch makes, createSearchRun's own INSERT,
    // already violates the FK constraint on search_runs.user_id, before
    // this source is ever reached.
    await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
    const greenhouse = new FakeSource("greenhouse", () => {
      throw new Error("must never be called: the run should fail before any source is reached");
    });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    expect(scheduler.trigger(user.id)).toBe(true);
    // Same "never crashes the process" guarantee as the other two variants:
    // if the scheduler let this error propagate out of run() unhandled,
    // isRunning would never settle back to false.
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    const goneLines = entries.filter((e) => e.msg === "search run stopped: user no longer exists");
    expect(goneLines).toHaveLength(1);
    // pino level 30 is "info"; 40 is "warn". Before ticket 2a1b1d2, this
    // scenario -- triggering for a user already gone, as opposed to one
    // deleted mid-run -- failed at createSearchRun's own INSERT and fell
    // through to the generic catch-all branch ("search run failed"),
    // logged at warn (40). Fixing that inconsistency is the entire point
    // of this assertion.
    expect(goneLines[0]?.level).toBe(30);
    expect(entries.some((e) => e.msg === "search run failed")).toBe(false);

    // The slot is free again: a LATER trigger() for the same user id is
    // accepted, not stuck "running" forever.
    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("opus review follow-up (ticket 01b6a85): a run closed by something other than the user being deleted, while the user still exists, is logged at the old warn level ('search run failed'), not info -- not misclassified as the user being gone", async () => {
    const user = await userWithPreferences("closed-out-of-band@example.com");
    const lines: string[] = [];
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    const greenhouse = new FakeSource("greenhouse", async () => {
      // Simulates an out-of-band close (an operator's manual UPDATE, or a
      // future stale-run sweeper -- see run.ts's own comment at this
      // close site) racing this run's own completion, while the user row
      // is left completely untouched. This is the exact symptom a user
      // deletion also leaves (finishSearchRun's own final close finding no
      // open row), which is why run.ts now verifies with userExists
      // instead of inferring -- this test is the regression coverage for
      // that verification actually mattering end to end, through the
      // scheduler's logging.
      await pool.query("UPDATE search_runs SET completed_at = now() WHERE user_id = $1", [user.id]);
      return result([]);
    });
    const scheduler = createSearchScheduler(instance, { sources: { greenhouse } });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    // NOT the "user is gone" info-level branch: the user was never deleted.
    expect(entries.some((e) => e.msg === "search run stopped: user no longer exists")).toBe(false);
    const failedLines = entries.filter((e) => e.msg === "search run failed");
    expect(failedLines).toHaveLength(1);
    // pino level 40 is "warn" -- the old, generic, unclassified-failure
    // level, which is exactly what this condition should still get: it is
    // not the expected/informational "user is gone" case.
    expect(failedLines[0]?.level).toBe(40);

    await expect(instance.close()).resolves.toBeUndefined();
  });
});
