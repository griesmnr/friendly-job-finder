import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DomainRateLimiter } from "../src/applybot/ats/rate-limit.js";
import { HeldSessionReleasedError } from "../src/applybot/held-sessions.js";
import {
  type ApplyJob,
  type ClaimedApplyJob,
  enqueueApplyJob,
  findActiveApplyBotJobsForApplications,
  findApplyJob,
  getApplyBotQueueStatusForUser,
  listApplyJobQuestions,
} from "../src/applybot/jobs.js";
import {
  type ApplyBotSubmission,
  type ApplyBotWorker,
  createApplyBotWorker,
} from "../src/applybot/worker.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";
import {
  type FixtureRoute,
  type FixtureServer,
  startFixtureServer,
} from "./helpers/recording-http-server.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// TICKET 26e06fe: a browser session that OUTLIVES THE FILL STEP, and the
// lifecycle that makes holding one safe. Step 1 of the four Nicole approved
// on 2027-01-01 (epic 389767f) -- ApplyBot fills everything, holds the live
// page open, streams it to her dashboard, and she presses submit herself.
//
// WHAT THIS FILE PROVES, and the standard it is held to: the page is alive
// because something was READ OFF IT after the fill phase returned, never
// because a flag said so. `read.inputValue(...)` is a real DOM query against
// a real Chromium; it cannot succeed against a context that has been closed,
// which is what the third test demonstrates by watching the same call start
// failing the moment the session is released.
//
// NOTHING HERE TYPES OR CLICKS ANYTHING, and the suite enforces that rather
// than asserting it: every stub below carries a `submit` that THROWS, the
// fixture form's values are in the fixture's own HTML (so a read-back proves
// the page is live without anything having written to it), and every test
// finishes by checking the fixture server received zero POSTs.
//
// THE STUB SUBMISSION, and why it is a stub. The real submission module's
// `ApplyBotFillOutcome` has no `hold` member -- deliberately; see
// src/applybot/worker.ts's note on that union -- so production cannot reach
// this path and these tests cannot go through production's `createFillStep`
// to get there. What is under test is the WORKER'S LIFECYCLE, which owns the
// ordering and holds no user data, so a stub that returns `{ kind: "hold" }`
// exercises exactly the code this ticket added and nothing it did not.
//
// Chromium's OS sandbox is off here for the same reason as in every other
// ApplyBot test (ticket 88c8cc0: the suite runs as root).
// --------------------------------------------------------------------------

const pool = getPool();

/**
 * The form these tests hold open. Its values are PRE-FILLED IN THE HTML --
 * nothing in this suite types -- so `read.inputValue("#first_name")` coming
 * back as "Avery" is proof that a live DOM answered, and not proof that
 * anything was written to the page.
 */
const FORM = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Apply -- Held Open</title></head>
<body><h1 id="heading">Application for Staff Engineer</h1>
<form id="application-form" method="POST" action="/apply">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" value="Avery" required></div>
  <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" value="Quinn" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;

function route(method: string, path: string): FixtureRoute {
  if (method === "GET" && path === "/posting") {
    return { body: FORM };
  }
  if (method === "POST" && path === "/apply") {
    // Reachable only if something in this ticket clicked submit, which is the
    // defect this file exists to rule out. Answered rather than refused so a
    // failure shows up as a recorded request, not as a page error.
    return { body: "<!doctype html><title>Submitted</title><p>This must never happen.</p>" };
  }
  return { status: 404, contentType: "text/plain", body: "not found" };
}

type Prepared = { readonly marker: "held-session-test" };

/**
 * plan -> fill -> HOLD. `submit` exists (so the capability really is the
 * `{ plan, fill, submit }` half of design §5.5's union, the half that CAN
 * submit) and throws if anything ever calls it.
 */
function holdingSubmission(): (job: ClaimedApplyJob) => Promise<ApplyBotSubmission<Prepared>> {
  return async () => ({
    async plan() {
      return { kind: "fill" as const, prepared: { marker: "held-session-test" as const } };
    },
    async fill() {
      return { kind: "hold" as const };
    },
    async submit() {
      throw new Error(
        "submit must be unreachable from a held session: the hold returns before beginApplyJobSubmit",
      );
    },
  });
}

let emailCounter = 0;
async function makeJob(jobUrl: string): Promise<{
  userId: string;
  applicationId: string;
  jobId: string;
}> {
  emailCounter++;
  const user = await createUser(`applybot-held-${emailCounter}@example.com`);
  const application = await createApplication({
    userId: user.id,
    company: `Held Open Co ${emailCounter}`,
    role: "Staff Engineer",
    jobUrl,
  });
  const outcome = await enqueueApplyJob(user.id, application.id, "user");
  if (outcome.kind !== "enqueued") throw new Error(`expected enqueued, got ${outcome.kind}`);
  return { userId: user.id, applicationId: application.id, jobId: outcome.job.id };
}

async function waitForFinished(jobId: string, timeoutMs = 90_000): Promise<ApplyJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await findApplyJob(jobId);
    if (job && job.status !== "queued" && job.status !== "running") return job;
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} still ${job?.status}/${job?.phase} after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Waits until the worker is holding this job's session, then hands it over. */
async function waitForHeld(worker: ApplyBotWorker, jobId: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const session = worker.heldSessions.get(jobId);
    if (session !== undefined) return session;
    if (Date.now() > deadline) {
      const job = await findApplyJob(jobId);
      throw new Error(
        `job ${jobId} was not held after ${timeoutMs}ms (row says ${job?.status}/${job?.phase}, error ${JSON.stringify(job?.error)})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Waits for the capacity invariant: of these jobs, exactly one is still held
 * and exactly one has finished. Returns the finished row.
 */
async function waitForExactlyOneDeclined(
  worker: ApplyBotWorker,
  jobIds: readonly string[],
  timeoutMs = 90_000,
): Promise<ApplyJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await Promise.all(jobIds.map((jobId) => findApplyJob(jobId)));
    const finished = rows.filter(
      (job): job is ApplyJob => job !== null && job.status !== "queued" && job.status !== "running",
    );
    if (finished.length === 1 && worker.heldSessions.size() === 1) {
      return finished[0];
    }
    if (finished.length > 1) {
      throw new Error(
        `expected one job to be declined and one to stay held; both finished: ${finished
          .map((job) => `${job.id} ${job.status}/${job.phase} ${JSON.stringify(job.error)}`)
          .join(" | ")}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `after ${timeoutMs}ms: ${worker.heldSessions.size()} held, rows ${rows
          .map((job) => `${job?.status}/${job?.phase}`)
          .join(" | ")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("a filled page is held open past the fill step, and released three ways", () => {
  let server: FixtureServer;

  beforeAll(async () => {
    server = await startFixtureServer(route);
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    await closePool();
  });

  beforeEach(async () => {
    await truncateTestTables(pool, [
      "users",
      "applications",
      "applybot_jobs",
      "applybot_job_plans",
      "applybot_job_questions",
    ]);
  });

  function worker(options: { ttlMs?: number; concurrency?: number; maxHeld?: number } = {}) {
    return createApplyBotWorker<Prepared>({
      concurrency: options.concurrency ?? 1,
      maxHeldSessions: options.maxHeld ?? 1,
      heldSessionTtlMs: options.ttlMs ?? 120_000,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      abandonedAfterMs: 60_000,
      recoverySweepIntervalMs: 30_000,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      egress: { unsafeAllowedAddresses: [new URL(server.origin).host] },
      rateLimiter: new DomainRateLimiter({ minIntervalMs: 0 }),
      submissionFor: holdingSubmission(),
      logger: { info: () => {}, error: () => {} },
    });
  }

  it("leaves the page readable after the fill phase returned, and says `running` while it does", async () => {
    const { userId, applicationId, jobId } = await makeJob(`${server.origin}/posting`);
    const running = worker();
    running.start();
    try {
      const session = await waitForHeld(running, jobId);

      // ---- THE EVIDENCE. Four live reads off a page whose fill phase has
      // already returned. `inputValue` is a query against the real DOM: a
      // closed context answers it with an exception, never with a string.
      expect(session.read.url()).toBe(`${server.origin}/posting`);
      expect(await session.read.title()).toBe("Apply -- Held Open");
      expect(await session.read.textContent("#heading")).toBe("Application for Staff Engineer");
      expect(await session.read.inputValue("#first_name")).toBe("Avery");
      expect(await session.read.inputValue("#last_name")).toBe("Quinn");

      // ---- WHAT THE ROW SAYS WHILE IT IS HELD. No new status, no new
      // phase, no migration: the job has not finished, and the row says
      // exactly that.
      const held = await findApplyJob(jobId);
      expect(held?.status).toBe("running");
      expect(held?.phase).toBe("filling");
      expect(held?.leaseId).not.toBeNull();
      expect(held?.finishedAt).toBeNull();
      expect(held?.error).toBeNull();
      // The write-once boundary column is untouched: a held session has not
      // approached the submit boundary.
      expect(held?.submitAttemptedAt).toBeNull();

      // ---- AND THE HEARTBEAT IS STILL BEATING, which is what keeps the
      // recovery sweep from declaring a genuinely-held session abandoned.
      const firstBeat = held?.heartbeatAt?.getTime() ?? 0;
      expect(firstBeat).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 600));
      const laterBeat = (await findApplyJob(jobId))?.heartbeatAt?.getTime() ?? 0;
      expect(laterBeat).toBeGreaterThan(firstBeat);

      // ---- `one_active_per_application` BEHAVES. A held session is active,
      // so the same application cannot be queued a second time.
      const again = await enqueueApplyJob(userId, applicationId, "user");
      expect(again.kind).toBe("already-active");

      // ---- AND SO DO THE DASHBOARD'S COUNTS. One running job, nothing
      // queued, and the per-row answer that disables "Apply with ApplyBot"
      // for this application -- not past the submit boundary.
      const queue = await getApplyBotQueueStatusForUser(userId);
      expect(queue).toMatchObject({ queuedCount: 0, runningCount: 1 });
      expect(queue.applicationIds).toEqual([applicationId]);
      const active = await findActiveApplyBotJobsForApplications(userId, [applicationId]);
      expect(active.get(applicationId)).toMatchObject({
        status: "running",
        pastSubmitBoundary: false,
      });

      // ---- RELEASE PATH 2 OF 3: somebody asked for it back.
      session.release("requested");
      const finished = await waitForFinished(jobId);
      expect(finished.status).toBe("failed");
      expect(finished.phase).toBe("filling");
      expect(finished.submitAttemptedAt).toBeNull();
      expect(finished.error).toMatch(/let go of this application's filled page/);
      expect(finished.error).toMatch(/Nothing was sent to the employer/);
      expect(running.heldSessions.size()).toBe(0);

      // A released hold is not a pause: no questions were written, and there
      // is nothing for the user to answer.
      expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
      // NOTHING WAS SUBMITTED. Measured off the wire, not asserted.
      expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
    } finally {
      await running.stop();
    }
  }, 180_000);

  it("releases the session when its TTL runs out, and tells the user nothing was sent", async () => {
    const { userId, jobId } = await makeJob(`${server.origin}/posting`);
    // Two seconds, so the TTL is the thing under test rather than the clock.
    const running = worker({ ttlMs: 2_000 });
    running.start();
    try {
      const session = await waitForHeld(running, jobId);
      // Alive BEFORE the TTL: otherwise "released by the TTL" could just as
      // well mean "never held in the first place".
      expect(await session.read.inputValue("#first_name")).toBe("Avery");
      expect(session.expiresAt - session.heldAt).toBe(2_000);

      // ---- RELEASE PATH 1 OF 3: nobody submitted it in time.
      const finished = await waitForFinished(jobId, 60_000);
      expect(finished.status).toBe("failed");
      expect(finished.phase).toBe("filling");
      expect(finished.submitAttemptedAt).toBeNull();
      expect(finished.error).toMatch(/held the page open for 2 seconds/);
      expect(finished.error).toMatch(/Nothing was sent to the employer/);
      expect(finished.error).toMatch(/Run it again when you are ready to press submit/);
      expect(running.heldSessions.get(jobId)).toBeUndefined();

      // ---- AND THE READER REFUSES AFTERWARDS, rather than serving whatever
      // a half-closed page answers. Step 2 is going to show what this returns
      // to a human as a picture of a live page.
      await expect(session.read.inputValue("#first_name")).rejects.toThrow(
        HeldSessionReleasedError,
      );
      await expect(session.read.title()).rejects.toThrow(/already released \(ttl\)/);
      expect(() => session.read.url()).toThrow(/its page is gone/);

      expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
      expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
    } finally {
      await running.stop();
    }
  }, 180_000);

  it("releases held sessions on worker shutdown instead of waiting for them", async () => {
    const { userId, jobId } = await makeJob(`${server.origin}/posting`);
    // A TTL far longer than this test: if `stop()` resolves, it is because
    // the shutdown released the session, not because the TTL expired.
    const running = worker({ ttlMs: 600_000 });
    running.start();
    try {
      const session = await waitForHeld(running, jobId);
      expect(await session.read.inputValue("#last_name")).toBe("Quinn");

      // ---- RELEASE PATH 3 OF 3: the worker is going away. The PM restarts
      // this worker routinely, so this is the common case, not the exotic
      // one. Raced against a deadline rather than simply awaited, so a
      // shutdown that hangs fails with an assertion instead of a timeout.
      const startedStopping = Date.now();
      let deadlineTimer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        running.stop().then(() => "stopped" as const),
        new Promise<"still-waiting">((resolve) => {
          deadlineTimer = setTimeout(() => resolve("still-waiting"), 30_000);
        }),
      ]);
      clearTimeout(deadlineTimer);
      expect(outcome).toBe("stopped");
      expect(Date.now() - startedStopping).toBeLessThan(30_000);
      expect(running.heldSessions.size()).toBe(0);

      // The row was written on the way out -- she is told what happened
      // rather than left with a row that says `running` until the sweep
      // notices.
      const finished = await findApplyJob(jobId);
      expect(finished?.status).toBe("failed");
      expect(finished?.phase).toBe("filling");
      expect(finished?.submitAttemptedAt).toBeNull();
      expect(finished?.error).toMatch(/ApplyBot was restarted while it was holding/);
      expect(finished?.error).toMatch(/Nothing was sent to the employer/);

      // The page really is gone, not merely deregistered.
      await expect(session.read.title()).rejects.toThrow(/already released \(shutdown\)/);

      expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
      expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
    } finally {
      // Cleanup must not depend on the behaviour under test. If the shutdown
      // release is ever broken, `stop()` hangs on the held job and this
      // test's real failure -- the assertion above -- would be buried under a
      // test timeout instead. Releasing here first makes the mutation show up
      // as the assertion it actually is.
      running.heldSessions.close("requested");
      await running.stop();
    }
  }, 180_000);

  it("never holds the worker's last slot: a second session is declined, with a sentence that says which", async () => {
    // TWO USERS, because `claimNextApplyJob` refuses a second `running` job
    // for one user -- so a single user cannot have two sessions held at once
    // whatever this worker is configured with, and proving the cap needs a
    // second person's job in the other slot.
    const first = await makeJob(`${server.origin}/posting`);
    const second = await makeJob(`${server.origin}/posting`);
    const running = worker({ concurrency: 2, maxHeld: 1 });
    running.start();
    try {
      // One of the two is held and the other is declined; WHICH one depends
      // on which reached the capacity check first, so this polls for the
      // INVARIANT -- exactly one held, exactly one finished -- rather than
      // for an ordering the worker never promised.
      const declined = await waitForExactlyOneDeclined(running, [first.jobId, second.jobId]);

      expect(running.heldSessions.size()).toBe(1);
      expect(declined.status).toBe("failed");
      expect(declined.phase).toBe("filling");
      expect(declined.submitAttemptedAt).toBeNull();
      expect(declined.error).toMatch(/could not hold the page open/);
      expect(declined.error).toMatch(/already holding another one open for you/);
      expect(declined.error).toMatch(/Finish that one, then run this again/);

      expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
    } finally {
      await running.stop();
    }
  }, 180_000);
});
