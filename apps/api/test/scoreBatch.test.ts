import { describe, expect, it } from "vitest";
import {
  DEFAULT_SCORING_CONCURRENCY,
  createBoundedScoreJob,
  createScoringConcurrencyLimiter,
} from "../src/matching/scoreBatch.js";
import { UNSCORED } from "../src/matching/scoring.js";
import type { ScoreJobFn } from "../src/matching/scoring.js";
import type { NormalizedJob } from "../src/sources/types.js";

// --------------------------------------------------------------------------
// Pure unit tests for createScoringConcurrencyLimiter/createBoundedScoreJob
// (ticket ef3d963): no Postgres, no network -- every underlying ScoreJobFn
// here is a hand-written fake with controllable timing, same pattern as
// test/scoring.test.ts and test/search-run.test.ts's scoreJob fakes. The
// production wiring (resume-bytes fetch, createScoreJob, ONE shared
// limiter actually being used across real search runs) is covered
// separately in test/search-scheduler.test.ts.
// --------------------------------------------------------------------------

let postingCounter = 0;
function job(overrides: Partial<NormalizedJob> = {}): NormalizedJob {
  postingCounter += 1;
  return {
    externalId: `ext-${postingCounter}`,
    dataSource: "greenhouse",
    title: "Software Engineer",
    description: "",
    company: "Acme",
    jobUrl: `https://jobs.example.com/${postingCounter}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("createScoringConcurrencyLimiter / createBoundedScoreJob", () => {
  it("DEFAULT_SCORING_CONCURRENCY is a positive integer", () => {
    expect(DEFAULT_SCORING_CONCURRENCY).toBeGreaterThan(0);
    expect(Number.isInteger(DEFAULT_SCORING_CONCURRENCY)).toBe(true);
  });

  it("acceptance criterion: the max simultaneous in-flight calls never exceeds the cap", async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const fake: ScoreJobFn = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return UNSCORED;
    };
    const concurrency = 3;
    const limiter = createScoringConcurrencyLimiter(concurrency);
    const bounded = createBoundedScoreJob(fake, limiter);

    // Fire 10 calls at once, well over the cap, none awaited individually
    // yet -- this is the real shape of run.ts's usage: many
    // `void dispatchScoring(...)` fire-and-forget calls in flight together.
    const total = 10;
    const results = Array.from({ length: total }, () => bounded(job()));

    // Give every call a chance to start; only `concurrency` of them should
    // have actually entered the fake scorer, however many are queued.
    await waitUntil(() => active === concurrency);
    expect(active).toBe(concurrency);
    expect(maxActive).toBe(concurrency);

    // Release the in-flight calls one at a time. Each release frees exactly
    // one slot, which the semaphore immediately hands to the next queued
    // caller -- so `active` should dip by one and then climb straight back
    // to `concurrency` (never above it) until the queue itself runs out.
    let released = 0;
    while (released < total) {
      // Release exactly one currently-in-flight call.
      const release = releases.shift();
      expect(release).toBeDefined();
      release?.();
      released += 1;
      const remaining = total - released;
      const expectedActive = Math.min(concurrency, remaining);
      await waitUntil(() => active === expectedActive);
      expect(active).toBeLessThanOrEqual(concurrency);
    }

    await Promise.all(results);
    expect(maxActive).toBe(concurrency);
  });

  it("ONE SHARED LIMITER caps the COMBINED concurrency of two different scorers wrapped with it -- the whole point of the review fix that split the limiter out from createBoundedScoreJob", async () => {
    // Models src/search/scheduler.ts's real shape: ONE limiter, shared
    // across what would be two different search runs' own resume-bound
    // scorers (createScoreJob returns a NEW function per run) -- NOT two
    // independent limiters each getting their own full cap, which is
    // exactly the bug this fix closes (a fresh semaphore per run let two
    // overlapping runs each get the full cap, doubling the real in-flight
    // total).
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const makeFake = (): ScoreJobFn => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return UNSCORED;
    };

    const concurrency = 4;
    const sharedLimiter = createScoringConcurrencyLimiter(concurrency);
    // Two independently-constructed scorers (standing in for two different
    // search runs' own createScoreJob results), both wrapped with the SAME
    // limiter instance.
    const runA = createBoundedScoreJob(makeFake(), sharedLimiter);
    const runB = createBoundedScoreJob(makeFake(), sharedLimiter);

    // 6 calls to runA + 6 calls to runB = 12 total, well over the shared
    // cap of 4 -- fired together, exactly as two overlapping search runs'
    // fire-and-forget dispatchScoring calls would be.
    const callsA = Array.from({ length: 6 }, () => runA(job()));
    const callsB = Array.from({ length: 6 }, () => runB(job()));

    await waitUntil(() => active === concurrency);
    // The combined total across BOTH scorers never exceeds the one shared
    // cap -- not 4 from runA plus a separate 4 from runB.
    expect(active).toBe(concurrency);
    expect(maxActive).toBe(concurrency);

    // Drain everything.
    while (releases.length > 0) {
      const release = releases.shift();
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await Promise.all([...callsA, ...callsB]);
    expect(maxActive).toBe(concurrency);
  });

  it("isolation: a call that rejects does not block or fail any other call, and frees its slot", async () => {
    const calls: string[] = [];
    // Written as a NormalizedJob-taking function cast to ScoreJobFn, the
    // same way the two cases below already are: ScoreJobFn itself is
    // handed only the fields the scoring prompt reads (ScorableJob, ticket
    // 50c8135 -- which is what lets the re-score sweep score a stored
    // posting snapshot), and this case identifies its calls by
    // `externalId`, which is not one of them. The cast is safe here
    // because every call below really is passed a whole NormalizedJob.
    const fake = (async (j: NormalizedJob) => {
      calls.push(j.externalId);
      if (j.externalId === "bad") {
        throw new Error("boom");
      }
      return UNSCORED;
    }) as ScoreJobFn;
    const bounded = createBoundedScoreJob(fake, createScoringConcurrencyLimiter(2));

    const jobs = [job({ externalId: "a" }), job({ externalId: "bad" }), job({ externalId: "c" })];
    const settled = await Promise.allSettled(jobs.map((j) => bounded(j)));

    expect(settled[0]?.status).toBe("fulfilled");
    expect(settled[1]?.status).toBe("rejected");
    expect(settled[2]?.status).toBe("fulfilled");
    expect(calls.sort()).toEqual(["a", "bad", "c"]);
  });

  it("isolation: a rejection does not leak the semaphore slot -- a call queued behind it still runs", async () => {
    const bounded = createBoundedScoreJob(
      (async (j: NormalizedJob) => {
        if (j.externalId === "reject-me") throw new Error("boom");
        return UNSCORED;
      }) as ScoreJobFn,
      createScoringConcurrencyLimiter(1),
    );

    // With concurrency 1, the second call can only start once the first's
    // slot is released -- including when the first call REJECTS.
    const first = bounded(job({ externalId: "reject-me" })).catch(() => "caught" as const);
    const second = bounded(job({ externalId: "ok" }));

    await expect(first).resolves.toBe("caught");
    await expect(second).resolves.toEqual(UNSCORED);
  });

  it("progressive completion: a fast call queued BEHIND a slow one, once both are inside the cap, resolves on its own schedule, not held back", async () => {
    const bounded = createBoundedScoreJob(
      (async (j: NormalizedJob) => {
        const delayMs = j.externalId === "slow" ? 60 : 5;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return UNSCORED;
      }) as ScoreJobFn,
      createScoringConcurrencyLimiter(2),
    );

    const order: string[] = [];
    const slow = bounded(job({ externalId: "slow" })).then(() => order.push("slow"));
    const fast = bounded(job({ externalId: "fast" })).then(() => order.push("fast"));

    await Promise.all([slow, fast]);
    // Both started together (both fit under the concurrency-2 cap), so the
    // fast one finishes first -- it is never forced to wait for "slow"
    // just because "slow" was dispatched first.
    expect(order).toEqual(["fast", "slow"]);
  });

  it("a call queued beyond the cap runs as soon as ANY occupied slot frees, not only once every earlier call finishes", async () => {
    let releaseA: (() => void) | undefined;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const bounded = createBoundedScoreJob(
      (async (j: NormalizedJob) => {
        if (j.externalId === "a") await gateA;
        else if (j.externalId === "b") await new Promise((resolve) => setTimeout(resolve, 10));
        return UNSCORED;
      }) as ScoreJobFn,
      createScoringConcurrencyLimiter(2),
    );

    const a = bounded(job({ externalId: "a" })); // occupies a slot; blocked until releaseA()
    const b = bounded(job({ externalId: "b" })); // occupies the other slot; finishes quickly on its own
    const queued = bounded(job({ externalId: "queued" })); // both slots taken: queues

    // "queued" becomes runnable the moment b's slot frees -- it must
    // resolve WITHOUT waiting for "a", which is still blocked on gateA.
    await expect(queued).resolves.toEqual(UNSCORED);

    releaseA?.();
    await expect(a).resolves.toEqual(UNSCORED);
    await expect(b).resolves.toEqual(UNSCORED);
  });

  it("rejects construction with a non-positive or non-integer concurrency instead of hanging every caller forever", () => {
    expect(() => createScoringConcurrencyLimiter(0)).toThrow();
    expect(() => createScoringConcurrencyLimiter(-1)).toThrow();
    expect(() => createScoringConcurrencyLimiter(1.5)).toThrow();
  });
});
