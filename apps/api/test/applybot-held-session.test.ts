import type { Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DomainRateLimiter } from "../src/applybot/ats/rate-limit.js";
import {
  type HeldSessionRelease,
  HeldSessionReleasedError,
  createHeldSessionRegistry,
} from "../src/applybot/held-sessions.js";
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

/** One of the worker's structured log lines, as the tests read them back. */
type LoggedLine = { msg: string; obj: Record<string, unknown> };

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

// --------------------------------------------------------------------------
// THE REGISTRY ON ITS OWN -- no Chromium, no database, no worker.
//
// Added by this ticket's review, which mutated two things the end-to-end
// tests in the next describe block could not see:
//
//   M4  fire the TTL timer at `ttlMs * 10`. All four tests stayed green: the
//       row still finished, `expiresAt` still reported the honest instant,
//       and the sentence still said the configured seconds. Nothing asserted
//       WHEN the release happened.
//   M5  delete `hold()`'s early return for a CLOSED registry. Nothing
//       failed -- the comments claimed to close that race twice and no test
//       covered it. With the guard gone, a job that finishes filling during a
//       shutdown parks on a hold nobody is left to release, `stop()` waits the
//       full TTL, and the row gets the `ttl` sentence instead of the
//       "ApplyBot was restarted" one.
//
// Both are properties of the registry, so they are pinned here, in
// milliseconds rather than minutes.
// --------------------------------------------------------------------------

/**
 * The four methods `HeldPageReader` reaches for, and nothing else. A cast
 * rather than a real `Page` because the registry's contract with the page is
 * exactly these four calls -- the end-to-end tests in the next describe block
 * are what prove the contract holds against a real Chromium.
 */
function fakePage(): Page {
  return {
    url: () => "https://example.invalid/posting",
    title: async () => "Fake",
    textContent: async () => "fake text",
    inputValue: async () => "fake value",
  } as unknown as Page;
}

function holdInput(jobId: string) {
  return {
    jobId,
    userId: "00000000-0000-4000-8000-000000000001",
    applicationId: "00000000-0000-4000-8000-000000000002",
    page: fakePage(),
  };
}

describe("the held-session registry's own lifecycle", () => {
  it("releases a hold WHEN the TTL says, not merely eventually", async () => {
    const registry = createHeldSessionRegistry({ ttlMs: 200 });
    const startedAt = Date.now();
    const release = await registry.hold(holdInput("job-ttl"));
    const elapsed = Date.now() - startedAt;

    expect(release.cause).toBe("ttl");
    expect(release.heldForMs).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeGreaterThanOrEqual(200);
    // A timer that fires at ten times the TTL -- the surviving mutant -- lands
    // at 2,000ms and fails here; scheduling jitter does not.
    expect(elapsed).toBeLessThan(700);
    expect(registry.size()).toBe(0);
  });

  it("resolves a hold immediately once the registry is CLOSED, instead of parking forever", async () => {
    // THE SHUTDOWN RACE, which is the whole reason `close()` latches rather
    // than merely releasing what it finds: `worker.stop()` closes the registry
    // and only then waits for in-flight jobs, so a job that finishes filling
    // in between must not park on a hold nobody is left to release. Without
    // this, `stop()` waits out the TTL -- minutes in production.
    const registry = createHeldSessionRegistry({ ttlMs: 600_000 });
    registry.close("shutdown");

    const startedAt = Date.now();
    // RACED, not simply awaited: a hold that parks forever would otherwise
    // fail as "Test timed out", which says nothing about what broke. This way
    // the mutant reports that the hold was still parked.
    let deadlineTimer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      registry.hold(holdInput("job-after-close")),
      new Promise<"still-parked">((resolve) => {
        deadlineTimer = setTimeout(() => resolve("still-parked"), 1_000);
      }),
    ]);
    clearTimeout(deadlineTimer);
    expect(outcome).not.toBe("still-parked");
    const release = outcome as HeldSessionRelease;

    expect(release.cause).toBe("shutdown");
    expect(release.heldForMs).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(500);
    // It was never registered, so nothing holds a page that is about to close.
    expect(registry.get("job-after-close")).toBeUndefined();
    expect(registry.size()).toBe(0);
    expect(release.reason).toMatch(/ApplyBot was restarted while it was holding/);
  });

  it("releases what it is already holding when it closes, with the closing cause", async () => {
    const registry = createHeldSessionRegistry({ ttlMs: 600_000 });
    const held = registry.hold(holdInput("job-open"));
    expect(registry.size()).toBe(1);

    registry.close("shutdown");
    const release = await held;

    expect(release.cause).toBe("shutdown");
    expect(registry.size()).toBe(0);
  });

  it("holds again after `open()`, so a restarted worker is not permanently closed", async () => {
    const registry = createHeldSessionRegistry({ ttlMs: 600_000 });
    registry.close("shutdown");
    registry.open();

    const held = registry.hold(holdInput("job-reopened"));
    const session = registry.get("job-reopened");
    expect(session).toBeDefined();
    expect(await session?.read.title()).toBe("Fake");

    session?.release("requested");
    expect((await held).cause).toBe("requested");
  });

  it("refuses a second hold for the same job: one job, one page, one release", async () => {
    const registry = createHeldSessionRegistry({ ttlMs: 600_000 });
    const held = registry.hold(holdInput("job-twice"));

    await expect(registry.hold(holdInput("job-twice"))).rejects.toThrow(
      /is already holding a browser session/,
    );

    // The FIRST hold must still be the one the registry is holding. Without
    // the refusal above, the second `sessions.set` overwrites the first
    // entry, `close` releases only the survivor, and the first hold's promise
    // -- the one a real job is awaiting inside `onPageReady` -- is orphaned
    // forever. Raced rather than awaited so that reads as an assertion
    // instead of a five-second test timeout, the same reason the closed-
    // registry test above is raced.
    expect(registry.size()).toBe(1);
    registry.close("shutdown");
    let deadlineTimer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      held,
      new Promise<"orphaned">((resolve) => {
        deadlineTimer = setTimeout(() => resolve("orphaned"), 1_000);
      }),
    ]);
    clearTimeout(deadlineTimer);
    expect(outcome).not.toBe("orphaned");
    expect((outcome as HeldSessionRelease).cause).toBe("shutdown");
  });

  it("refuses a maxHeldSessions that would decline every job, or silently remove the cap", () => {
    // `createApplyBotWorker` launches nothing; the throw is in construction.
    //
    // WHY THIS GUARD EXISTS AT ALL, since the default can never be invalid:
    // `0` makes `size() >= maxHeldSessions` true before anything is held, so
    // every filled job is declined with a sentence claiming another
    // application is already open -- CLAUDE.md's copy rule broken through a
    // setting rather than a sentence. `NaN` makes the same comparison
    // permanently false, removing the cap with nothing logged. Both were
    // reachable until this ticket's review measured them.
    const base = { logger: { info: () => {}, error: () => {} } };
    expect(() => createApplyBotWorker({ ...base, maxHeldSessions: 0 })).toThrow(
      /at least 1.*decline every filled job/s,
    );
    expect(() => createApplyBotWorker({ ...base, maxHeldSessions: -1 })).toThrow(/at least 1/);
    expect(() => createApplyBotWorker({ ...base, maxHeldSessions: 1.5 })).toThrow(/whole number/);
    expect(() => createApplyBotWorker({ ...base, maxHeldSessions: Number.NaN })).toThrow(
      /remove the cap entirely/,
    );
  });

  it("refuses a TTL that is not a positive number of milliseconds", () => {
    expect(() => createHeldSessionRegistry({ ttlMs: 0 })).toThrow(
      /positive number of milliseconds/,
    );
    expect(() => createHeldSessionRegistry({ ttlMs: -1 })).toThrow(
      /positive number of milliseconds/,
    );
  });
});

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

  function worker(
    options: {
      ttlMs?: number;
      concurrency?: number;
      maxHeld?: number;
      /** Collects the worker's own `info` lines, for the release's heldForMs. */
      logs?: LoggedLine[];
    } = {},
  ) {
    const logs = options.logs;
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
      logger: {
        info: (obj, msg) => {
          logs?.push({ msg, obj: obj as Record<string, unknown> });
        },
        error: () => {},
      },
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

      // ---- AND THE PAGE ITSELF IS NOT ON THE OBJECT. Until this assertion
      // existed, the no-write-surface guarantee was held by TypeScript and a
      // reviewer's eye alone: vitest strips types, so adding `page:
      // input.page` to the session left the whole suite green and only
      // `pnpm build` would have objected -- and nothing would have objected
      // at all once some future ticket widened the interface. The whole
      // point of this object is that nothing reachable through it can act on
      // the page, so it is pinned here.
      // `Reflect.ownKeys` and NOT `Object.keys`, because this ticket's review
      // walked straight past the obvious spelling: `Object.defineProperty
      // (session, "browser", { value: input.page, enumerable: false })` passes
      // `Object.keys`, passes `"page" in session`, and passes the reader's key
      // list -- one test, green. A Symbol key slips through the same way.
      // `Reflect.ownKeys` enumerates non-enumerable and Symbol keys too, and
      // the prototype check closes the last door: a getter installed on a
      // prototype is not an own key of anything.
      expect(Reflect.ownKeys(session).map(String).sort()).toEqual([
        "applicationId",
        "expiresAt",
        "heldAt",
        "jobId",
        "read",
        "release",
        "userId",
      ]);
      expect(Object.getPrototypeOf(session)).toBe(Object.prototype);
      // FIVE AS OF TICKET f2c6c46 (step 2), and the fifth is still a READ:
      // `screencast` streams JPEG frames of what the page already shows and
      // accepts nothing back. The CDP session it needs is created inside
      // held-sessions.ts and never handed out -- which matters, because the
      // protocol carrying screencast frames also carries
      // `Input.dispatchMouseEvent`. This list is where a reviewer is made to
      // see step 3 widening the surface, so it is spelled out rather than
      // counted.
      expect(Reflect.ownKeys(session.read).map(String).sort()).toEqual([
        "inputValue",
        "screencast",
        "textContent",
        "title",
        "url",
      ]);
      expect(Object.getPrototypeOf(session.read)).toBe(Object.prototype);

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
    const logs: LoggedLine[] = [];
    const running = worker({ ttlMs: 2_000, logs });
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

      // ---- AND IT WAS RELEASED WHEN THE TTL SAID, not merely eventually.
      // Review fix: a timer firing at ten times the TTL left every assertion
      // above green -- the row still finished, the sentence still said "2
      // seconds", and `expiresAt` still reported the honest instant. The
      // release's own measured duration is the only thing that pins WHEN.
      const release = logs.find((line) => line.msg === "applybot released a held application");
      expect(release?.obj.cause).toBe("ttl");
      const heldForMs = release?.obj.heldForMs as number;
      expect(heldForMs).toBeGreaterThanOrEqual(2_000);
      // Generous on the upper side, because the gap between the timer firing
      // and `now()` being read is scheduling, not behaviour -- but ten times
      // the TTL is nowhere near inside it.
      expect(heldForMs).toBeLessThan(2_000 + 5_000);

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

  it("declines a second concurrent hold, with a sentence that does not blame the reader for it", async () => {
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
      expect(declined.error).toMatch(/already holding another application open/);
      expect(declined.error).toMatch(/Try again in a few minutes/);
      // THE SENTENCE MUST NOT CLAIM THE OTHER SESSION IS THIS USER'S (review
      // fix): the cap is reachable only across two users, because
      // `claimNextApplyJob` refuses a second `running` job for one user -- so
      // "holding another one open FOR YOU" named a page the reader could
      // neither see nor finish. These two jobs belong to two different users,
      // which is exactly the case the copy has to be true in.
      expect(declined.error).not.toMatch(/for you/);
      expect(declined.error).not.toMatch(/Finish that one/);

      expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
    } finally {
      await running.stop();
    }
  }, 180_000);
});
