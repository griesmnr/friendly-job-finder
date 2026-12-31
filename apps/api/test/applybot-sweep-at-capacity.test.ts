import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaimedApplyJob } from "../src/applybot/jobs.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";

// --------------------------------------------------------------------------
// Ticket 12ab682: pinning the fix from c71be74 (merged 7a8ffc4), which was
// shipped without a test of its own.
//
// THE DEFECT c71be74 FOUND. sweepAbandonedIfDue() used to be called from
// inside the claim loop, right before claimNextApplyJob(). The loop's very
// first line is:
//
//     if (inFlight.size >= concurrency) {
//       await Promise.race(inFlight);
//       continue;
//     }
//
// so once every concurrency slot is occupied, the loop parks on
// Promise.race(inFlight) and `continue`s without ever reaching the sweep
// call -- for as long as nothing in inFlight settles. A worker whose only
// slot is wedged (the production case: a crash or hang during `prepare()`
// leaves a browser job that never resolves) therefore stopped sweeping
// abandoned jobs at exactly the moment a sweep was needed: a single-worker,
// all-slots-hung deployment would never surface a crashed submission as
// needs_human, because the recovery mechanism was starved by the very job
// it existed to recover.
//
// THE PROPERTY THE FIX ESTABLISHES. sweepAbandonedIfDue() now runs off the
// upkeep `setInterval`, which fires on wall-clock time regardless of
// whether the claim loop is blocked. So: the sweep's cadence no longer
// depends on the claim loop ever completing an iteration. This test proves
// exactly that disjunction -- it wedges the worker's only slot forever and
// then shows the sweep keeps firing anyway -- which is the one thing that
// cannot be true if the sweep is reachable only from inside the loop.
//
// LAYER. Mocked at the jobs-module boundary, like applybot-sweep-timeout.ts
// (ticket e48ef3d) -- no database. browser-job.js is ALSO mocked here,
// because proving the slot is "genuinely wedged" (not just slow, and not
// merely unclaimed) means the one claimed job's execution must never
// resolve, and letting that job reach a real Chromium would make this test
// an integration test for no benefit: the loop does not care *why*
// inFlight's one entry never settles, only *that* it doesn't.
// --------------------------------------------------------------------------

const claimNextApplyJobMock = vi.hoisted(() => vi.fn());
const recoverAbandonedApplyJobsMock = vi.hoisted(() => vi.fn());
const heartbeatApplyJobsMock = vi.hoisted(() => vi.fn());
const markApplyJobSucceededMock = vi.hoisted(() => vi.fn());

vi.mock("../src/applybot/jobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/applybot/jobs.js")>();
  return {
    ...actual,
    // The claim loop needs no database: one job is handed out, then never
    // again (concurrency: 1 means the worker never asks a second time once
    // its only slot is full).
    claimNextApplyJob: claimNextApplyJobMock,
    // What is under test: does this keep getting called while the loop is
    // parked at capacity?
    recoverAbandonedApplyJobs: recoverAbandonedApplyJobsMock,
    // Called every upkeep tick once a job is held; must not error or touch
    // a database.
    heartbeatApplyJobs: heartbeatApplyJobsMock,
    // Only reached during teardown, once the wedge is released below, so
    // this whole file -- cleanup included -- never opens a real connection.
    markApplyJobSucceeded: markApplyJobSucceededMock,
  };
});

const launchFilteredChromiumMock = vi.hoisted(() => vi.fn());
const runBrowserJobMock = vi.hoisted(() => vi.fn());

vi.mock("../src/applybot/browser-job.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/applybot/browser-job.js")>();
  return {
    ...actual,
    // Never launches a real Chromium process.
    launchFilteredChromium: launchFilteredChromiumMock,
    // Never resolves: this IS the wedge. The claimed job's `execute()` call
    // (and so its entry in the worker's `inFlight` set) hangs forever,
    // standing in for a browser job stuck in `prepare()` the way a real
    // crash or a hung page load would leave it.
    runBrowserJob: runBrowserJobMock,
  };
});

/** Resolves once `predicate` holds, or gives up at `timeoutMs` (the
 * assertion that follows is what reports the failure, not this helper). */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const NOTHING_RECOVERED = { requeued: 0, needsHuman: 0, failed: 0 };

const FAKE_JOB: ClaimedApplyJob = {
  id: "11111111-1111-1111-1111-111111111111",
  userId: "22222222-2222-2222-2222-222222222222",
  applicationId: "33333333-3333-3333-3333-333333333333",
  leaseId: "44444444-4444-4444-4444-444444444444",
  attempt: 1,
  jobUrl: "https://example.com/job",
  origin: "user",
};

// Tiny but valid: the constructor refuses abandonedAfterMs under
// 3x heartbeatIntervalMs.
const TIMINGS = {
  concurrency: 1,
  pollIntervalMs: 10,
  heartbeatIntervalMs: 20,
  abandonedAfterMs: 90,
  recoverySweepIntervalMs: 20,
} as const;

describe("the abandoned-job sweep runs even while the worker is at capacity (ticket 12ab682, fix c71be74)", () => {
  /** Set once runBrowserJobMock is called; releasing it lets execute()
   * finish so worker.stop() (which awaits every in-flight job) can return
   * during teardown. */
  let releaseWedgedJob: (() => void) | null = null;

  beforeEach(() => {
    claimNextApplyJobMock.mockReset();
    recoverAbandonedApplyJobsMock.mockReset();
    heartbeatApplyJobsMock.mockReset();
    markApplyJobSucceededMock.mockReset();
    launchFilteredChromiumMock.mockReset();
    runBrowserJobMock.mockReset();
    releaseWedgedJob = null;

    // One job, then nothing -- concurrency 1 means the loop should never
    // ask again once that job fills the only slot.
    claimNextApplyJobMock.mockResolvedValueOnce(FAKE_JOB);
    claimNextApplyJobMock.mockResolvedValue(null);

    recoverAbandonedApplyJobsMock.mockResolvedValue(NOTHING_RECOVERED);
    heartbeatApplyJobsMock.mockImplementation((leases: readonly string[]) =>
      Promise.resolve(leases.length),
    );
    markApplyJobSucceededMock.mockResolvedValue(true);

    launchFilteredChromiumMock.mockResolvedValue({
      on: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    });
    // The wedge: this promise does not settle until the test releases it,
    // so the job stays in `inFlight` and the loop stays parked for as long
    // as the test needs -- but teardown can still ask it to finish.
    runBrowserJobMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseWedgedJob = () =>
            resolve({ finalUrl: FAKE_JOB.jobUrl, pageTitle: "", httpStatus: 200 });
        }),
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("keeps sweeping on the timer while the claim loop is permanently parked on its one wedged slot", async () => {
    const logger = { info: () => {}, error: () => {} };
    const worker = createApplyBotWorker({ ...TIMINGS, logger });
    worker.start();
    try {
      // Wait until the one job has actually been handed to execute() and is
      // sitting in runBrowserJob -- i.e. the slot is genuinely occupied, not
      // merely about to be.
      await waitFor(() => runBrowserJobMock.mock.calls.length >= 1);
      expect(claimNextApplyJobMock).toHaveBeenCalledTimes(1);

      // Give the sweep several timer ticks' worth of time to run while that
      // slot stays wedged.
      await waitFor(() => recoverAbandonedApplyJobsMock.mock.calls.length >= 3, 2_000);

      // THE PROPERTY: the sweep fired repeatedly...
      expect(recoverAbandonedApplyJobsMock.mock.calls.length).toBeGreaterThanOrEqual(3);

      // ...while the loop genuinely never got back around to claiming or
      // starting a second job. Without this the test could not tell "the
      // sweep runs independent of the loop" from "the loop happened to run
      // fast enough to sweep on its own between claims".
      expect(claimNextApplyJobMock).toHaveBeenCalledTimes(1);
      expect(runBrowserJobMock).toHaveBeenCalledTimes(1);
    } finally {
      releaseWedgedJob?.();
      await worker.stop();
    }
  }, 10_000);
});
