import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MIN_INTERVAL_MS } from "../src/applybot/ats/rate-limit.js";
import type { ClaimedApplyJob } from "../src/applybot/jobs.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";

// --------------------------------------------------------------------------
// Ticket 4d41276 / design §7.3 -- the fix an adversarial `opus` review found
// missing: nothing pinned that `createApplyBotWorker`'s rate limiter is ON
// BY DEFAULT in production. Every other test in this diff either overrides
// `rateLimiter` (a stub, or `minIntervalMs: 0`) or enqueues only one job per
// host, so a mutation that replaces
// `options.rateLimiter ?? new DomainRateLimiter()` with a permanent no-op
// (`{ reserveDelayMs: () => 0 }`) passed all 110 tests across every
// worker-constructing file. This file is the one test that calls
// `createApplyBotWorker` with NO `rateLimiter` option at all and checks
// what the real default actually does.
//
// LAYER. Mocked at the jobs-module and browser-job-module boundary, same
// as applybot-sweep-at-capacity.test.ts -- no database, no real Chromium.
// That is what makes testing the REAL 20-SECOND default affordable: with
// `vi.useFakeTimers()` controlling both `setTimeout` and `Date.now` (which
// is exactly what an unconfigured `DomainRateLimiter` reads its clock
// from), advancing fake time by 20 real-seconds-worth costs nothing. A
// test that tried this against a real browser would have to actually wait
// it out.
// --------------------------------------------------------------------------

const claimNextApplyJobMock = vi.hoisted(() => vi.fn());
const recoverAbandonedApplyJobsMock = vi.hoisted(() => vi.fn());
const heartbeatApplyJobsMock = vi.hoisted(() => vi.fn());
const markApplyJobSucceededMock = vi.hoisted(() => vi.fn());

vi.mock("../src/applybot/jobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/applybot/jobs.js")>();
  return {
    ...actual,
    claimNextApplyJob: claimNextApplyJobMock,
    recoverAbandonedApplyJobs: recoverAbandonedApplyJobsMock,
    heartbeatApplyJobs: heartbeatApplyJobsMock,
    markApplyJobSucceeded: markApplyJobSucceededMock,
  };
});

const launchFilteredChromiumMock = vi.hoisted(() => vi.fn());
const runBrowserJobMock = vi.hoisted(() => vi.fn());

vi.mock("../src/applybot/browser-job.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/applybot/browser-job.js")>();
  return {
    ...actual,
    launchFilteredChromium: launchFilteredChromiumMock,
    runBrowserJob: runBrowserJobMock,
  };
});

const NOTHING_RECOVERED = { requeued: 0, needsHuman: 0, failed: 0 };

function fakeJob(id: string, jobUrl: string): ClaimedApplyJob {
  return {
    id,
    userId: `user-${id}`,
    applicationId: `app-${id}`,
    leaseId: `lease-${id}`,
    attempt: 1,
    jobUrl,
    origin: "user",
  };
}

const SAME_HOST = "https://job-boards.greenhouse.io/exampleco/jobs/1";
const JOB_A = fakeJob("11111111-1111-1111-1111-111111111111", SAME_HOST);
const JOB_B = fakeJob("22222222-2222-2222-2222-222222222222", `${SAME_HOST}?b`);

describe("createApplyBotWorker's rate limiter DEFAULT (design §7.3) -- no override passed at all", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    claimNextApplyJobMock.mockReset();
    recoverAbandonedApplyJobsMock.mockReset();
    heartbeatApplyJobsMock.mockReset();
    markApplyJobSucceededMock.mockReset();
    launchFilteredChromiumMock.mockReset();
    runBrowserJobMock.mockReset();

    claimNextApplyJobMock.mockResolvedValueOnce(JOB_A);
    claimNextApplyJobMock.mockResolvedValueOnce(JOB_B);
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
    runBrowserJobMock.mockImplementation((_browser, input: { jobId: string }) =>
      Promise.resolve({ finalUrl: input.jobId, pageTitle: "", httpStatus: 200 }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("spaces two same-host jobs by roughly the real default interval, not by zero", async () => {
    const worker = createApplyBotWorker({
      concurrency: 2,
      pollIntervalMs: 10,
      heartbeatIntervalMs: 20,
      abandonedAfterMs: 90,
      recoverySweepIntervalMs: 20,
      logger: { info: () => {}, error: () => {} },
      // NO rateLimiter option. This is the whole point of the test: the
      // production default must be doing something, not nothing.
    });
    worker.start();
    try {
      // Job A's rate-limit reservation is its host's FIRST ever, so it owes
      // nothing: let a few virtual ticks pass and confirm it already ran.
      await vi.advanceTimersByTimeAsync(50);
      expect(runBrowserJobMock).toHaveBeenCalledTimes(1);
      expect(runBrowserJobMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ jobId: JOB_A.id }),
        expect.anything(),
      );

      // Job B shares A's host. A no-op rate limiter (the mutant the review
      // caught) would let it through on the very same tick. The real
      // default must not -- advancing to just BEFORE the interval elapses,
      // B still must not have run.
      await vi.advanceTimersByTimeAsync(DEFAULT_MIN_INTERVAL_MS - 100);
      expect(runBrowserJobMock).toHaveBeenCalledTimes(1);

      // And once the real default's interval has actually elapsed, B runs.
      await vi.advanceTimersByTimeAsync(200);
      expect(runBrowserJobMock).toHaveBeenCalledTimes(2);
      expect(runBrowserJobMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ jobId: JOB_B.id }),
        expect.anything(),
      );
    } finally {
      await worker.stop();
    }
  });
});
