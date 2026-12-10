import { type ChildProcess, spawn } from "node:child_process";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  APPLY_JOB_PHASES,
  MAX_APPLY_JOB_ATTEMPTS,
  PRE_SUBMIT_PHASES,
  SUBMIT_BOUNDARY_PHASES,
  beginApplyJobSubmit,
  claimNextApplyJob,
  enqueueApplyJob,
  findApplyJob,
  isPastSubmitBoundary,
  markApplyJobFilling,
  markApplyJobSubmitted,
  markApplyJobSucceeded,
  recordApplyJobError,
  recoverAbandonedApplyJobs,
} from "../src/applybot/jobs.js";
import type { ApplyJob, ClaimedApplyJob } from "../src/applybot/jobs.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
import type { WorkerChildConfig } from "./helpers/applybot-worker-child.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// ApplyBot crash-retry idempotency (ticket c71be74, design record b3d1f62,
// epic 7dfa30b): the submit boundary, and what a crash on either side of it
// does.
//
// NICOLE'S DECISION, which this file is the proof of: **never auto-retry
// past submit.** A crash before the boundary is retried and finishes; a
// crash at or after it stops, becomes 'needs_human', and is never claimed
// again by any worker. A double-submitted application is unrecoverable and
// embarrassing with a real employer.
//
// HOW THE KILLS ARE REAL. The worker is its own process on purpose (ticket
// fb67794), and the failure that matters is SIGKILL: no caught exception,
// no rejected promise, no `finally`, no shutdown hook -- the process stops
// between two statements and the only thing that survives is the row. A
// test that throws a mocked exception at the right moment demonstrates
// none of that; it exercises the error path, which is the easy case. So
// every crash below is `kill(-pid, SIGKILL)` on a real child process
// (test/helpers/applybot-worker-child.ts) running the real worker against
// the real Postgres and a real Chromium, and the recovery is done by a
// SECOND, separately spawned process that learns the state only from the
// database. (This project has rejected two tests that could not fail --
// 86d8cc7's tautology and 7d905d5's vacuous save -- so each assertion here
// is written to break if the mechanism is removed; the comments say how.)
//
// Needs a real, migrated Postgres and Playwright's Chromium, same as
// test/applybot.test.ts -- see that file's header for setup.
// --------------------------------------------------------------------------

const pool = getPool();
const API_DIR = new URL("..", import.meta.url).pathname;
const CHILD_SCRIPT = path.join(API_DIR, "test/helpers/applybot-worker-child.ts");

// Fast enough for a test, and still a valid worker configuration: the
// worker itself refuses an abandonedAfterMs under 3x the heartbeat, so
// these are the same proportions production runs at (90s / 5s), scaled
// down. A kill therefore becomes visible to the recovery sweep in about
// 1.5s instead of 90.
const TIMINGS = {
  pollIntervalMs: 25,
  heartbeatIntervalMs: 200,
  abandonedAfterMs: 1500,
  recoverySweepIntervalMs: 150,
} as const;

beforeAll(async () => {
  try {
    await pool.query("SELECT phase, lease_id, heartbeat_at, attempts FROM applybot_jobs LIMIT 0");
  } catch (err) {
    throw new Error(
      `applybot-crash-retry.test.ts needs a Postgres migrated past 1797300000000_applybot-submit-boundary: ${(err as Error).message}`,
    );
  }
});

afterAll(async () => {
  await closePool();
});

// --------------------------------------------------------------------------
// A local HTTP server, so nothing in here touches a third-party site.
//   /page/<token>      a trivial 200 page for the job to navigate to,
//                      counted so a job run twice is visible.
//   /step/<kind>/<jobId>/<attempt>
//                      pinged by the child worker as the FIRST action of
//                      its filling / submit step. Recorded in arrival
//                      order, which is how "the submit step ran exactly
//                      once, and only on the attempt that was allowed to"
//                      becomes checkable.
// --------------------------------------------------------------------------

interface JobServer {
  origin: string;
  host: string;
  pageHits: Map<string, number>;
  steps: string[];
  stepsFor(jobId: string): string[];
  close(): Promise<void>;
}

async function startJobServer(): Promise<JobServer> {
  const pageHits = new Map<string, number>();
  const steps: string[] = [];

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://x");
    const [, kind, ...rest] = url.pathname.split("/");
    if (kind === "page") {
      const token = rest.join("/");
      pageHits.set(token, (pageHits.get(token) ?? 0) + 1);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><head><title>job ${token}</title></head><body>ok</body></html>`,
      );
      return;
    }
    if (kind === "step") {
      const [stepKind, jobId, attempt] = rest;
      steps.push(`${stepKind}/${jobId}/${attempt}`);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    res.writeHead(404);
    res.end();
  }

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${port}`;
  return {
    origin: `http://${host}`,
    host,
    pageHits,
    steps,
    stepsFor(jobId) {
      return steps
        .filter((step) => step.split("/")[1] === jobId)
        .map((step) => `${step.split("/")[0]}/${step.split("/")[2]}`);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// --------------------------------------------------------------------------
// Child worker processes.
//
// `detached: true` puts each child in its OWN process group, so the kill
// below can be sent to the whole group (`-pid`) and takes the worker's
// Chromium with it. Killing only the Node process would leave an orphaned
// browser holding the page -- a less honest crash than the one production
// would suffer, and a source of leaked processes in CI.
// --------------------------------------------------------------------------

interface WorkerProcess {
  pid: number;
  child: ChildProcess;
  exited: Promise<number | null>;
  output: string[];
}

const spawned: WorkerProcess[] = [];

async function startWorkerProcess(config: WorkerChildConfig): Promise<WorkerProcess> {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD_SCRIPT, JSON.stringify(config)], {
    cwd: API_DIR,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output: string[] = [];
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => output.push(chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => output.push(chunk));
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => resolve(code));
  });
  const worker: WorkerProcess = { pid: child.pid ?? -1, child, exited, output };
  spawned.push(worker);
  await waitFor(
    () => output.join("").includes("child worker started"),
    `child worker ${worker.pid} to start`,
    30_000,
    () => output.join(""),
  );
  return worker;
}

/** A real SIGKILL to the worker's whole process group. No cleanup runs. */
async function sigkill(worker: WorkerProcess): Promise<void> {
  process.kill(-worker.pid, "SIGKILL");
  const code = await worker.exited;
  // 137 = 128 + SIGKILL(9) when a shell reports it; Node reports signal
  // exits as a null code. Either way it must NOT be a clean 0, which would
  // mean the process shut down gracefully and the test proved nothing.
  expect(code, `worker ${worker.pid} exit code (0 would mean a graceful stop)`).not.toBe(0);
}

async function stopWorkerProcess(worker: WorkerProcess): Promise<void> {
  try {
    process.kill(-worker.pid, "SIGTERM");
  } catch {
    return; // already gone
  }
  const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 10_000));
  if ((await Promise.race([worker.exited, timeout])) === "timeout") {
    try {
      process.kill(-worker.pid, "SIGKILL");
    } catch {
      /* raced with its own exit */
    }
    await worker.exited;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 30_000,
  describe?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${what}${describe ? `\n--- context ---\n${describe()}` : ""}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function requireJob(jobId: string): Promise<ApplyJob> {
  const job = await findApplyJob(jobId);
  if (job === null) {
    throw new Error(`job ${jobId} vanished`);
  }
  return job;
}

let emailCounter = 0;
async function makeJob(jobUrl: string | null): Promise<{
  userId: string;
  applicationId: string;
  jobId: string;
}> {
  emailCounter++;
  const user = await createUser(`crash-retry-${emailCounter}@example.com`);
  const app = await createApplication({
    userId: user.id,
    company: `Co ${emailCounter}`,
    role: "Engineer",
    jobUrl,
  });
  const outcome = await enqueueApplyJob(user.id, app.id);
  if (outcome.kind !== "enqueued") {
    throw new Error(`expected enqueued, got ${outcome.kind}`);
  }
  return { userId: user.id, applicationId: app.id, jobId: outcome.job.id };
}

async function claimOne(): Promise<ClaimedApplyJob> {
  const claimed = await claimNextApplyJob();
  if (claimed === null) {
    throw new Error("expected a claimable job, got none");
  }
  return claimed;
}

/** Makes a running job look like its worker has gone silent. */
async function silenceHeartbeat(jobId: string): Promise<void> {
  await pool.query(
    "UPDATE applybot_jobs SET heartbeat_at = now() - interval '1 hour' WHERE id = $1",
    [jobId],
  );
}

let server: JobServer;

beforeAll(async () => {
  server = await startJobServer();
});

afterAll(async () => {
  await server?.close();
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "applybot_jobs"]);
  server.pageHits.clear();
  server.steps.length = 0;
});

afterEach(async () => {
  // Every child must be gone before the next test truncates underneath it.
  await Promise.all(spawned.splice(0).map(stopWorkerProcess));
});

function childConfig(
  overrides: Partial<WorkerChildConfig> & {
    submission?: WorkerChildConfig["submission"];
  } = {},
): WorkerChildConfig {
  return {
    allowedAddresses: [server.host],
    ...TIMINGS,
    concurrency: 1,
    ...overrides,
  };
}

// ==========================================================================
// The two acceptance criteria that need a real killed process.
// ==========================================================================

describe("a worker SIGKILLed BEFORE the submit boundary", () => {
  it("leaves a pre-submit row, is retried automatically by a new process, and completes", async () => {
    const url = `${server.origin}/page/presubmit`;
    const { jobId } = await makeJob(url);

    // Attempt 1 stops responding inside the pre-submit step and never
    // returns, so the kill lands at a known phase rather than a guessed
    // instant.
    const hangOnFirstFill = childConfig({
      submission: { pingOrigin: server.origin, hangIn: "filling", hangOnAttempt: 1 },
    });
    const first = await startWorkerProcess(hangOnFirstFill);
    await waitFor(
      () => server.steps.includes(`filling/${jobId}/1`),
      "the first worker to reach the filling step",
      60_000,
      () => first.output.join(""),
    );

    // Read immediately, with no retry loop. The worker commits the phase
    // BEFORE calling the step, and the step pings before doing anything
    // else, so this is already true the moment the ping arrives. If anyone
    // ever reorders that to act-then-record, this read sees the old phase
    // and the test fails.
    const running = await requireJob(jobId);
    expect(running.status).toBe("running");
    expect(running.phase).toBe("filling");
    expect(running.attempts).toBe(1);
    expect(running.leaseId).not.toBeNull();
    const firstLease = running.leaseId;

    await sigkill(first);

    // Nothing ran on the way out -- this is what makes it a crash and not a
    // shutdown. The row is exactly as the dead process left it.
    const afterKill = await requireJob(jobId);
    expect(afterKill.status).toBe("running");
    expect(afterKill.phase).toBe("filling");
    expect(afterKill.finishedAt).toBeNull();
    expect(afterKill.error).toBeNull();
    expect(afterKill.leaseId).toBe(firstLease);

    // A brand-new process, which knows nothing except what is in the
    // database, recovers and retries it. hangOnAttempt is 1, so attempt 2
    // runs all the way through.
    const second = await startWorkerProcess(hangOnFirstFill);
    expect(second.pid).not.toBe(first.pid);
    await waitFor(
      async () => (await requireJob(jobId)).status === "succeeded",
      "the second worker to finish the retried job",
      60_000,
      () => second.output.join(""),
    );

    const done = await requireJob(jobId);
    expect(done.attempts).toBe(2);
    expect(done.phase).toBe("submitted");
    expect(done.leaseId).toBeNull();
    expect(done.heartbeatAt).toBeNull();
    expect(done.error).toBeNull();
    expect(done.result?.finalUrl).toBe(url);

    // THE assertion for "retried freely before the boundary, exactly once
    // at it": the pre-submit step ran on both attempts, the irreversible
    // one only on the attempt that got past the boundary. If a crashed
    // mid-submit job were ever retried, this list would hold two submits.
    expect(server.stepsFor(jobId)).toEqual(["filling/1", "filling/2", "submit/2"]);
    // The posting really was opened twice -- the retry was a fresh browser
    // run, not a resumed one.
    expect(server.pageHits.get("presubmit")).toBe(2);
  }, 180_000);
});

describe("a worker SIGKILLed AT the submit boundary", () => {
  it("comes back needs_human, is never re-claimed, and does not wedge the user's other jobs", async () => {
    const url = `${server.origin}/page/at-boundary`;
    const { userId, applicationId, jobId } = await makeJob(url);

    const first = await startWorkerProcess(
      childConfig({
        submission: { pingOrigin: server.origin, hangIn: "submit", hangOnAttempt: 1 },
      }),
    );
    await waitFor(
      () => server.steps.includes(`submit/${jobId}/1`),
      "the first worker to enter the submit step",
      60_000,
      () => first.output.join(""),
    );

    // COMMIT-BEFORE-ACT, read with no tolerance: the submit step's very
    // first action is this ping, and the worker committed phase
    // 'submitting' before calling it. So by the time the ping is here, the
    // row already says the irreversible act may have begun. Swap those two
    // and the row still reads 'filling' and this fails.
    const atBoundary = await requireJob(jobId);
    expect(atBoundary.status).toBe("running");
    expect(atBoundary.phase).toBe("submitting");
    expect(atBoundary.leaseId).not.toBeNull();

    await sigkill(first);

    const afterKill = await requireJob(jobId);
    expect(afterKill.status).toBe("running");
    expect(afterKill.phase).toBe("submitting");
    expect(afterKill.finishedAt).toBeNull();

    // A fresh process -- note hangIn "none", so if it ever DID claim this
    // job it would run it to completion and we would see a second submit
    // ping below.
    const second = await startWorkerProcess(
      childConfig({
        submission: { pingOrigin: server.origin, hangIn: "none", hangOnAttempt: 0 },
      }),
    );
    await waitFor(
      async () => (await requireJob(jobId)).status === "needs_human",
      "the second worker to surface the crashed submission to the user",
      60_000,
      () => second.output.join(""),
    );

    const stuck = await requireJob(jobId);
    expect(stuck.status).toBe("needs_human");
    // The phase is kept, not reset: it is what tells the later UI which
    // question to ask ("I do not know" vs "it did submit").
    expect(stuck.phase).toBe("submitting");
    expect(stuck.finishedAt).not.toBeNull();
    expect(stuck.leaseId).toBeNull();
    expect(stuck.error).toMatch(/does not know whether it went through/);
    expect(stuck.error).toMatch(/will not retry/i);
    expect(stuck.attempts).toBe(1);

    // NEVER RE-CLAIMED. The second worker has been polling this whole time;
    // give it many more poll intervals, and ask the claim query directly as
    // well, from this process.
    await new Promise((resolve) => setTimeout(resolve, 3 * TIMINGS.abandonedAfterMs));
    for (let i = 0; i < 20; i++) {
      expect(await claimNextApplyJob()).toBeNull();
    }
    const later = await requireJob(jobId);
    expect(later.status).toBe("needs_human");
    expect(later.attempts).toBe(1);
    expect(later.leaseId).toBeNull();
    // The irreversible step ran once, ever, and the job was never even
    // re-filled.
    expect(server.stepsFor(jobId)).toEqual(["filling/1", "submit/1"]);
    expect(server.pageHits.get("at-boundary")).toBe(1);

    // The user cannot re-queue THAT application while its outcome is
    // unknown -- a second click would be the same double application.
    const again = await enqueueApplyJob(userId, applicationId);
    expect(again.kind).toBe("needs-human");
    if (again.kind === "needs-human") {
      expect(again.job.id).toBe(jobId);
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM applybot_jobs")).rows[0].n).toBe(1);

    // But the needs_human job holds no worker slot, so the user's OTHER
    // applications keep moving. (one-active-per-application includes
    // needs_human; one-running-per-user deliberately does not.)
    const otherApp = await createApplication({
      userId,
      company: "Other Co",
      role: "Engineer",
      jobUrl: `${server.origin}/page/other`,
    });
    const otherOutcome = await enqueueApplyJob(userId, otherApp.id);
    expect(otherOutcome.kind).toBe("enqueued");
    const otherJobId = otherOutcome.kind === "enqueued" ? otherOutcome.job.id : "";
    await waitFor(
      async () => (await requireJob(otherJobId)).status === "succeeded",
      "the user's next application to run while the crashed one waits",
      60_000,
      () => second.output.join(""),
    );
    expect((await requireJob(jobId)).status).toBe("needs_human");
  }, 180_000);
});

// ==========================================================================
// Real concurrency.
// ==========================================================================

describe("two worker processes running at the same time", () => {
  it("never run the same job twice, and every job runs exactly once", async () => {
    const jobs: Array<{ jobId: string; token: string }> = [];
    for (let i = 0; i < 6; i++) {
      const token = `concurrent-${i}`;
      // A user each, so both workers can be busy at once (the queue allows
      // one running job per user by design).
      const { jobId } = await makeJob(`${server.origin}/page/${token}`);
      jobs.push({ jobId, token });
    }

    const config = childConfig({
      concurrency: 2,
      submission: { pingOrigin: server.origin, hangIn: "none", hangOnAttempt: 0 },
    });
    const workers = await Promise.all([startWorkerProcess(config), startWorkerProcess(config)]);

    await waitFor(
      async () => {
        const done = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM applybot_jobs WHERE status = 'succeeded'",
        );
        return done.rows[0].n === jobs.length;
      },
      "all jobs to finish under two concurrent worker processes",
      120_000,
      () => workers.map((w) => w.output.join("")).join("\n---\n"),
    );

    for (const { jobId, token } of jobs) {
      const job = await requireJob(jobId);
      // attempts counts CLAIMS. Two workers claiming the same row -- the
      // thing FOR UPDATE SKIP LOCKED exists to prevent -- would show up
      // here as 2, and as two page hits and two submit pings below.
      expect(job.attempts, `${token} attempts`).toBe(1);
      expect(job.status).toBe("succeeded");
      expect(job.phase).toBe("submitted");
      expect(job.leaseId).toBeNull();
      expect(server.pageHits.get(token), `${token} page hits`).toBe(1);
      expect(server.stepsFor(jobId), `${token} steps`).toEqual(["filling/1", "submit/1"]);
    }
  }, 180_000);

  it("only one of many simultaneous claimers gets a given job", async () => {
    const { jobId } = await makeJob(null);
    const claims = await Promise.all(Array.from({ length: 16 }, () => claimNextApplyJob()));
    const got = claims.filter((claim) => claim !== null);
    expect(got).toHaveLength(1);
    expect(got[0]?.id).toBe(jobId);
    expect((await requireJob(jobId)).attempts).toBe(1);
  });
});

// ==========================================================================
// The boundary in the claim predicate and in the schema.
// ==========================================================================

describe("the boundary this code draws is the boundary the database draws", () => {
  // The migration inlines its own copies of these lists, because a
  // migration has to be self-contained -- it must keep applying years from
  // now whatever src/ has become. That is the right call and it is also
  // exactly how two sources of truth drift apart, so this is the test that
  // notices.
  it("agrees with the database about which phases exist", async () => {
    const check = await pool.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'applybot_jobs_phase_check'",
    );
    const inDatabase = new Set(
      (check.rows[0].def.match(/'[a-z_]+'/g) ?? []).map((q) => q.slice(1, -1)),
    );
    expect([...inDatabase].sort()).toEqual([...APPLY_JOB_PHASES].sort());
  });

  it("agrees with the one-active-per-application index about which statuses block a re-enqueue", async () => {
    // enqueueApplyJob's ON CONFLICT names this index's predicate verbatim;
    // if they drift, enqueue throws instead of returning the existing job.
    const index = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'applybot_jobs_one_active_per_application'",
    );
    const inDatabase = new Set(
      (index.rows[0].indexdef.match(/'[a-z_]+'/g) ?? []).map((q) => q.slice(1, -1)),
    );
    expect([...inDatabase].sort()).toEqual(["needs_human", "queued", "running"]);
  });

  it("puts the boundary between 'filling' and 'submitting', and fails closed on anything new", () => {
    for (const phase of PRE_SUBMIT_PHASES) {
      expect(isPastSubmitBoundary(phase), phase).toBe(false);
    }
    for (const phase of SUBMIT_BOUNDARY_PHASES) {
      expect(isPastSubmitBoundary(phase), phase).toBe(true);
    }
    // A phase someone adds later, without revisiting this decision, is
    // treated as past the boundary: the cost of wrongly asking the user is
    // a question, the cost of wrongly retrying is a second application.
    expect(isPastSubmitBoundary("reviewing-confirmation-page")).toBe(true);
  });
});

describe("the submit boundary is enforced by the claim query itself", () => {
  const CONSTRAINT = "applybot_jobs_queued_is_pre_submit";

  it("skips a queued row that is past the boundary even with the CHECK constraint removed", async () => {
    // The CHECK makes such a row unwritable, which is the backstop. The
    // ticket asks for the boundary in the PREDICATE, so the only way to
    // show the predicate is load-bearing on its own is to take the backstop
    // away and try to feed the query exactly the row it must refuse. Delete
    // the row and restore the constraint in `finally`.
    const past = await makeJob("https://example.com/past-boundary");
    // A second, legitimate job for a DIFFERENT user, enqueued after, so the
    // bad row sorts first by created_at: the claim must skip it and reach
    // this one, not merely return null.
    const good = await makeJob("https://example.com/claimable");

    await pool.query(`ALTER TABLE applybot_jobs DROP CONSTRAINT ${CONSTRAINT}`);
    try {
      await pool.query("UPDATE applybot_jobs SET phase = 'submitting' WHERE id = $1", [past.jobId]);
      expect((await requireJob(past.jobId)).phase).toBe("submitting");

      const claimed = await claimNextApplyJob();
      expect(claimed?.id).toBe(good.jobId);
      // And the skipped row is still queued and untouched: skipped, not
      // claimed-then-rejected.
      const skipped = await requireJob(past.jobId);
      expect(skipped.status).toBe("queued");
      expect(skipped.attempts).toBe(0);
      expect(skipped.leaseId).toBeNull();
      // Nothing else is claimable: it is not merely ordered last.
      expect(await claimNextApplyJob()).toBeNull();
    } finally {
      await pool.query("DELETE FROM applybot_jobs WHERE id = $1", [past.jobId]);
      await pool.query(
        `ALTER TABLE applybot_jobs ADD CONSTRAINT ${CONSTRAINT} CHECK (status <> 'queued' OR phase = 'queued')`,
      );
    }
  });

  it("refuses, in the database, to make a past-boundary job claimable", async () => {
    const { jobId } = await makeJob("https://example.com/x");
    await expect(
      pool.query("UPDATE applybot_jobs SET phase = 'submitting' WHERE id = $1", [jobId]),
    ).rejects.toThrow(new RegExp(CONSTRAINT));

    const claimed = await claimOne();
    expect(await markApplyJobFilling(claimed.id, claimed.leaseId)).toBe(true);
    expect(await beginApplyJobSubmit(claimed.id, claimed.leaseId)).toBe(true);
    // The one row the whole ticket is about: 'submitting' and claimable.
    await expect(
      pool.query(
        "UPDATE applybot_jobs SET status = 'queued', lease_id = NULL, started_at = NULL WHERE id = $1",
        [jobId],
      ),
    ).rejects.toThrow(new RegExp(CONSTRAINT));
  });

  it("refuses a running job with no lease, and a lease on a job nobody owns", async () => {
    const { jobId } = await makeJob(null);
    const claimed = await claimOne();
    await expect(
      pool.query("UPDATE applybot_jobs SET lease_id = NULL WHERE id = $1", [jobId]),
    ).rejects.toThrow(/applybot_jobs_running_holds_a_lease/);
    expect(
      await markApplyJobSucceeded(claimed.id, claimed.leaseId, {
        finalUrl: "https://example.com/",
        pageTitle: "",
        httpStatus: 200,
      }),
    ).toBe(true);
    await expect(
      pool.query("UPDATE applybot_jobs SET lease_id = gen_random_uuid() WHERE id = $1", [jobId]),
    ).rejects.toThrow(/applybot_jobs_running_holds_a_lease/);
  });
});

// ==========================================================================
// Recovery's branches, and the lease.
// ==========================================================================

describe("recovery decides from the phase, not from the status", () => {
  it("surfaces a crash in 'submitted' as 'it DID submit', a different question for the user", async () => {
    const { jobId } = await makeJob(null);
    const claimed = await claimOne();
    await markApplyJobFilling(claimed.id, claimed.leaseId);
    await beginApplyJobSubmit(claimed.id, claimed.leaseId);
    expect(await markApplyJobSubmitted(claimed.id, claimed.leaseId)).toBe(true);

    await silenceHeartbeat(jobId);
    expect(await recoverAbandonedApplyJobs(1000)).toEqual({
      requeued: 0,
      needsHuman: 1,
      failed: 0,
    });
    const job = await requireJob(jobId);
    expect(job.status).toBe("needs_human");
    expect(job.phase).toBe("submitted");
    expect(job.error).toMatch(/submitted this application but stopped/);
    expect(job.error).toMatch(/retrying would apply twice/);
  });

  it("gives up rather than retrying forever when every attempt dies pre-submit", async () => {
    const { jobId } = await makeJob(null);
    for (let attempt = 1; attempt < MAX_APPLY_JOB_ATTEMPTS; attempt++) {
      const claimed = await claimOne();
      expect(claimed.attempt).toBe(attempt);
      await silenceHeartbeat(jobId);
      expect(await recoverAbandonedApplyJobs(1000)).toEqual({
        requeued: 1,
        needsHuman: 0,
        failed: 0,
      });
    }
    const last = await claimOne();
    expect(last.attempt).toBe(MAX_APPLY_JOB_ATTEMPTS);
    await silenceHeartbeat(jobId);
    expect(await recoverAbandonedApplyJobs(1000)).toEqual({
      requeued: 0,
      needsHuman: 0,
      failed: 1,
    });
    const job = await requireJob(jobId);
    expect(job.status).toBe("failed");
    expect(job.error).toMatch(/abandoned by its worker on all 3 attempts/);
    expect(await claimNextApplyJob()).toBeNull();
  });

  it("leaves a job whose worker is still heartbeating alone", async () => {
    const { jobId } = await makeJob(null);
    await claimOne();
    expect(await recoverAbandonedApplyJobs(1000)).toEqual({
      requeued: 0,
      needsHuman: 0,
      failed: 0,
    });
    expect((await requireJob(jobId)).status).toBe("running");
  });
});

describe("the lease", () => {
  it("locks out every write by a worker whose job was recovered from under it", async () => {
    const { jobId } = await makeJob(null);
    const stale = await claimOne();
    await markApplyJobFilling(stale.id, stale.leaseId);
    await silenceHeartbeat(jobId);
    expect((await recoverAbandonedApplyJobs(1000)).requeued).toBe(1);

    // The old process wakes up and tries to carry on. Every door is shut --
    // in particular beginApplyJobSubmit, which is the one that would let it
    // submit an application the new owner is also about to submit.
    expect(await markApplyJobFilling(stale.id, stale.leaseId)).toBe(false);
    expect(await beginApplyJobSubmit(stale.id, stale.leaseId)).toBe(false);
    expect(await markApplyJobSubmitted(stale.id, stale.leaseId)).toBe(false);
    expect(
      await markApplyJobSucceeded(stale.id, stale.leaseId, {
        finalUrl: "https://example.com/",
        pageTitle: "",
        httpStatus: 200,
      }),
    ).toBe(false);
    expect(await recordApplyJobError(stale.id, stale.leaseId, "boom")).toBe("not-owned");

    const job = await requireJob(jobId);
    expect(job.status).toBe("queued");
    expect(job.phase).toBe("queued");
  });

  it("will not let a phase be skipped, even with a valid lease", async () => {
    await makeJob(null);
    const claimed = await claimOne();
    // 'submitting' is reachable only from 'filling', so no code holding a
    // job id and a lease can jump the boundary.
    expect(await beginApplyJobSubmit(claimed.id, claimed.leaseId)).toBe(false);
    expect(await markApplyJobSubmitted(claimed.id, claimed.leaseId)).toBe(false);
    expect((await requireJob(claimed.id)).phase).toBe("navigating");
  });
});

describe("a caught error", () => {
  it("is a plain failure before the boundary", async () => {
    const { jobId } = await makeJob(null);
    const claimed = await claimOne();
    expect(await recordApplyJobError(claimed.id, claimed.leaseId, "no job URL")).toBe("failed");
    const job = await requireJob(jobId);
    expect(job.status).toBe("failed");
    expect(job.error).toBe("no job URL");
    expect(job.leaseId).toBeNull();
  });

  it("is needs_human at or after the boundary, because an exception cannot prove nothing was sent", async () => {
    const { jobId } = await makeJob(null);
    const claimed = await claimOne();
    await markApplyJobFilling(claimed.id, claimed.leaseId);
    await beginApplyJobSubmit(claimed.id, claimed.leaseId);
    expect(await recordApplyJobError(claimed.id, claimed.leaseId, "click timed out")).toBe(
      "needs_human",
    );
    const job = await requireJob(jobId);
    expect(job.status).toBe("needs_human");
    expect(job.error).toMatch(/does not know whether it went through/);
    // The original reason is kept too -- the user's question is "did it
    // submit", but whoever debugs it still needs the exception.
    expect(job.error).toMatch(/click timed out/);
    expect(await claimNextApplyJob()).toBeNull();
  });
});
