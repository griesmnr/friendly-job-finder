import { MAX_ANNUAL_SALARY_USD } from "@friendly-job-finder/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { destinationPolicy } from "../src/applybot/ats/policy.js";
import { DomainRateLimiter } from "../src/applybot/ats/rate-limit.js";
import type { AtsAdapter } from "../src/applybot/ats/types.js";
import type { FieldMapper } from "../src/applybot/fields/mapper.js";
import { claimStructuralAll } from "../src/applybot/fields/structural.js";
import {
  type ApplyJob,
  enqueueApplyJob,
  findApplyJob,
  listApplyJobQuestions,
} from "../src/applybot/jobs.js";
import {
  buildSubmissionDependencies,
  createApplyBotSubmissionFor,
} from "../src/applybot/submission/index.js";
import { createSubmitStep } from "../src/applybot/submission/submit.js";
import type {
  ApplyBotPlanOutcome,
  PreparedApplication,
  SubmissionDependencies,
} from "../src/applybot/submission/types.js";
import {
  type HeldSessionControlServer,
  createHeldSessionControlServer,
} from "../src/applybot/worker-control.js";
import { type ApplyBotWorker, createApplyBotWorker } from "../src/applybot/worker.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createApplication,
  createSession,
  createUser,
  upsertApplicationPreferences,
} from "../src/db/queries.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";
import {
  type FixtureRoute,
  type FixtureServer,
  startFixtureServer,
} from "./helpers/recording-http-server.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// TICKET 35b79cd: HER CLICK. Step 3 of the four Nicole approved on
// 2027-01-01 (epic 389767f) -- step 1 holds a filled page open, step 2 puts
// it on her dashboard, and this is the one that ends with a real application
// being sent because a human pressed Submit.
//
// WHAT THIS FILE HAS TO PROVE, and the standard it holds itself to, because
// the thing it is testing cannot be undone:
//
//   1. **END TO END, AGAINST A FIXTURE THAT RECORDS THE POST.** A real
//      Chromium opens a real form, production's own `plan` and `fill` type
//      the user's stored answers into it, the worker holds the page, the
//      dashboard's own routes stream it, and a POST carrying her session
//      cookie presses Submit. The proof is the fixture server's RECORD of
//      the employer-side request -- its method, its path and the fields in
//      its body -- not an assertion that some dispatch function was called.
//      A test that stubbed the click could not tell a submission from a
//      function call, which is the entire distinction this ticket is about.
//
//   2. **`submit_attempted_at` IS STAMPED EXACTLY ONCE, BY HER PRESS.**
//      This is the field that burns an application: a row past the submit
//      boundary is unrecoverable by Nicole's own decision (`8d6db9b`) and
//      three of hers are already stuck there after a submit-time bot check
//      (ticket af267d5). Asserted four ways -- NULL while the page is merely
//      held, set after the press, unchanged by a second press, and refused
//      by the write-once `ENABLE ALWAYS` trigger when SQL itself tries to
//      move it.
//
//   3. **NO PRESS CAN REACH ANOTHER USER'S SESSION.** A second signed-in
//      user, asking with the owner's own id in the query string, gets 404
//      and presses nothing -- measured off the wire -- while the owner's own
//      stream is live in the same test, so a refusal is a SCOPE result and
//      not a dead instrument.
//
// PRIVACY. Every value on every page here is invented -- "Avery Quinn",
// "Held Press Co". Nothing in this file touches a real application, a real
// employer, or Nicole's own answers.
//
// Chromium's OS sandbox is off here for the same reason as in every other
// ApplyBot test (ticket 88c8cc0: the suite runs as root).
// --------------------------------------------------------------------------

const pool = getPool();

/** The shared secret the API and the worker's control surface both read. */
const CONTROL_TOKEN = "35b79cd-test-control-token-not-a-real-secret";

const SILENT = { info: () => {}, error: () => {} };

/**
 * The employer's form. Its boxes are EMPTY in the fixture, deliberately:
 * everything the POST below carries was typed into this page by production's
 * own `fill`, so the recorded request is evidence of a real fill and not of
 * a fixture's defaults being echoed back.
 */
const FORM = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Apply -- Press Submit</title></head>
<body><h1>Application for Staff Engineer</h1>
<form id="application-form" method="POST" action="/submit/accepted">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required></div>
  <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;

function route(method: string, pathname: string): FixtureRoute {
  if (method === "GET" && pathname === "/posting") {
    return { body: FORM };
  }
  if (method === "POST" && pathname === "/submit/accepted") {
    return { body: "<!doctype html><title>Thanks</title><p>Thanks for applying.</p>" };
  }
  return { status: 404, contentType: "text/plain", body: "not found" };
}

// --------------------------------------------------------------------------
// Reading the event stream. A cut-down copy of the reader in
// test/applybot-held-session-stream.test.ts -- the reader is HELD rather than
// the body, because cancelling the READER is what closes the connection (see
// that file for the 120-second measurement that taught us so).
// --------------------------------------------------------------------------

interface SseEvent {
  event: string;
  data: string;
}

function collectSse(body: ReadableStream<Uint8Array>): {
  events: SseEvent[];
  frames: () => SseEvent[];
  stop: () => Promise<void>;
} {
  const events: SseEvent[] = [];
  const reader = body.getReader();
  const reading = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const boundary = buffer.indexOf("\n\n");
          if (boundary === -1) break;
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let event = "";
          const data: string[] = [];
          for (const line of raw.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice("event: ".length);
            else if (line.startsWith("data: ")) data.push(line.slice("data: ".length));
          }
          if (event !== "") events.push({ event, data: data.join("\n") });
        }
      }
    } catch {
      // The test cancelled it, or the server went away. Either is an ending.
    }
  })();
  return {
    events,
    frames: () => events.filter((event) => event.event === "frame"),
    async stop() {
      await reader.cancel().catch(() => {});
      await reading;
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  describeFailure: () => string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms: ${describeFailure()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A layer-4 reading that agrees with layer 3 on everything it claimed. */
function agreeingMapper(): FieldMapper {
  return {
    async map({ inventory }) {
      return {
        status: "mapped",
        mappings: claimStructuralAll(inventory.controls).map((claim) => ({
          controlId: claim.controlId,
          action: "fill" as const,
          preferenceKey: claim.preferenceKey,
          polarity: claim.polarity,
        })),
      };
    },
  };
}

let emailCounter = 0;

interface SignedInUser {
  id: string;
  email: string;
  cookie: string;
}

async function makeUser(): Promise<SignedInUser> {
  emailCounter++;
  const email = `applybot-press-${emailCounter}@example.com`;
  const user = await createUser(email);
  await upsertApplicationPreferences(user.id, {
    ...DEFAULT_APPLICATION_PREFERENCES,
    // Invented, like every value in this file.
    firstName: "Avery",
    lastName: "Quinn",
    email,
    authorizedToWorkInUs: true,
    submissionMode: "submit_on_behalf",
  });
  const token = generateToken();
  await createSession({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return { id: user.id, email, cookie: `${SESSION_COOKIE_NAME}=${token}` };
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

describe("her press reaches the held page, and an application is actually sent", () => {
  let server: FixtureServer;
  let apiOrigin: string;
  let closeApi: () => Promise<void>;
  let control: HeldSessionControlServer | null = null;
  let running: ApplyBotWorker | null = null;

  beforeAll(async () => {
    server = await startFixtureServer(route);
    const app = buildApp({ logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP address");
    }
    apiOrigin = `http://127.0.0.1:${address.port}`;
    closeApi = async () => {
      await app.close();
    };
  }, 180_000);

  afterAll(async () => {
    await closeApi?.();
    await server?.close();
    await closePool();
  });

  beforeEach(async () => {
    await truncateTestTables(pool, [
      "users",
      "sessions",
      "applications",
      "applybot_jobs",
      "applybot_job_plans",
      "applybot_job_questions",
    ]);
  });

  afterEach(async () => {
    await control?.close();
    control = null;
    await running?.stop();
    running = null;
    vi.unstubAllEnvs();
  });

  /** `automate`, for this file only. The shipped table is untouched. */
  const permissive = () => ({ policy: "automate" as const, reason: "test-only override" });

  function deps(): SubmissionDependencies {
    return {
      ...buildSubmissionDependencies({ fieldMapper: agreeingMapper() }),
      // Production's own `recordPlan`, `recordSubmitObservation` and
      // `userPresence` are kept -- the last of those matters most: this job
      // reaches the fill phase because the ROW says a user queued it, not
      // because this file said so.
      async chooseResume() {
        return { kind: "none" };
      },
      async loadResumeFile() {
        return null;
      },
    };
  }

  /**
   * Substitutes a DECLARED submit matcher onto whatever adapter resolution
   * chose, exactly as test/applybot-submit-worker.test.ts does and for the
   * same reason: a localhost fixture resolves to the GENERIC adapter, whose
   * submit endpoint is `uncalibrated`, and §5.4's positive verdict is
   * structurally unreachable for an un-studied vendor. Without this the
   * press could only ever produce an honest "I cannot tell", which is a real
   * outcome but not the one this file is about. No production code has a
   * seam for it; it is done by wrapping `plan`'s OUTPUT here.
   */
  function withDeclaredEndpoint(adapter: AtsAdapter): AtsAdapter {
    return {
      ...adapter,
      submit: {
        kind: "declared",
        derivedFrom: "the fixture server's own form action (test only)",
        matcher: {
          method: "POST",
          originPattern: new RegExp(`^${server.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
          pathPattern: /^\/submit\//,
        },
      },
    };
  }

  function submissionFor() {
    const used = deps();
    const build = createApplyBotSubmissionFor({
      deps: used,
      submit: createSubmitStep({ deps: used, observationTimeoutMs: 10_000 }),
      destinationPolicy: permissive,
      async loadSubmissionMode() {
        return "submit_on_behalf";
      },
    });
    return async (job: Parameters<typeof build>[0]) => {
      const capability = await build(job);
      if (!("fill" in capability)) return capability;
      const inner = capability.plan;
      return {
        ...capability,
        async plan(page: Parameters<typeof inner>[0], planJob: Parameters<typeof inner>[1]) {
          const outcome = (await inner(page, planJob)) as ApplyBotPlanOutcome<PreparedApplication>;
          if (outcome.kind !== "fill") return outcome;
          return {
            kind: "fill" as const,
            prepared: {
              ...outcome.prepared,
              adapter: withDeclaredEndpoint(outcome.prepared.adapter),
            },
          };
        },
      };
    };
  }

  /**
   * `viewable` IS THE PRODUCTION PREDICATE'S SHAPE, not a boolean flag
   * (ticket 35b79cd's merge gate). The worker refuses to hold a page nothing
   * can show, and production answers that off the control surface's
   * listening socket -- so tests that bring the surface up pass `() => true`
   * (they are the viewer, and they read the session in-process), while the
   * surface-off test passes the real expression and never starts one.
   */
  function startWorker(
    ttlMs = 180_000,
    viewable: (() => boolean) | "unset" = () => true,
  ): ApplyBotWorker {
    const worker = createApplyBotWorker({
      ...(viewable === "unset" ? {} : { heldSessionsViewable: viewable }),
      concurrency: 1,
      maxHeldSessions: 1,
      heldSessionTtlMs: ttlMs,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      abandonedAfterMs: 60_000,
      recoverySweepIntervalMs: 30_000,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      egress: { unsafeAllowedAddresses: [new URL(server.origin).host] },
      rateLimiter: new DomainRateLimiter({ minIntervalMs: 0 }),
      submissionFor: submissionFor(),
      logger: SILENT,
    });
    worker.start();
    running = worker;
    return worker;
  }

  /** Brings the worker's control surface up and points the API at it. */
  async function startControl(worker: ApplyBotWorker): Promise<HeldSessionControlServer> {
    const surface = await createHeldSessionControlServer({
      registry: worker.heldSessions,
      token: CONTROL_TOKEN,
      port: 0,
      logger: SILENT,
    });
    control = surface;
    vi.stubEnv("APPLYBOT_WORKER_CONTROL_TOKEN", CONTROL_TOKEN);
    vi.stubEnv("APPLYBOT_WORKER_CONTROL_PORT", String(surface.port));
    return surface;
  }

  /** Queues a real job for this user and waits until its page is held. */
  async function holdAFilledPage(
    worker: ApplyBotWorker,
    user: SignedInUser,
    timeoutMs = 120_000,
  ): Promise<{ applicationId: string; jobId: string }> {
    emailCounter++;
    const application = await createApplication({
      userId: user.id,
      company: `Held Press Co ${emailCounter}`,
      role: "Staff Engineer",
      jobUrl: `${server.origin}/posting`,
    });
    const outcome = await enqueueApplyJob(user.id, application.id, "user");
    if (outcome.kind !== "enqueued") throw new Error(`expected enqueued, got ${outcome.kind}`);
    const jobId = outcome.job.id;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (worker.heldSessions.get(jobId) !== undefined) {
        return { applicationId: application.id, jobId };
      }
      if (Date.now() > deadline) {
        const job = await findApplyJob(jobId);
        throw new Error(
          `job ${jobId} was not held (row says ${job?.status}/${job?.phase}, error ${JSON.stringify(job?.error)})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * HOW MANY APPLICATIONS HAVE REACHED THE EMPLOYER SINCE THIS TEST STARTED.
   *
   * A DELTA AND NOT A TOTAL, deliberately. `startFixtureServer` runs once
   * for the whole file and its request log is cumulative, so an absolute
   * `toHaveLength(1)` is a count of every test that ran before this one --
   * it passes for the first test, fails for the rest, and (worse, if the
   * sign had gone the other way) would have read "0 sent" in a test whose
   * own press had in fact sent one. The same instrument trap CLAUDE.md
   * names: a measurement that cannot tell "my press sent nothing" from
   * "somebody else's press is in the number".
   */
  function submitsSoFar(): number {
    return server.requestsTo("POST", "/submit/accepted").length;
  }

  function pressSubmit(cookie: string, query = ""): Promise<Response> {
    return fetch(`${apiOrigin}/applybot/held-session/submit${query}`, {
      method: "POST",
      headers: { cookie },
    });
  }

  it("fills a real form, holds it, streams it, and sends it when SHE presses Submit -- exactly once", async () => {
    const sentBefore = submitsSoFar();
    const worker = startWorker();
    const user = await makeUser();
    const { applicationId, jobId } = await holdAFilledPage(worker, user);
    await startControl(worker);

    // ---- WHAT APPLYBOT HAS DONE SO FAR, READ OFF THE LIVE PAGE. The boxes
    // were empty in the fixture; these values are the user's own stored
    // preferences, typed in by production's `fill`.
    const session = worker.heldSessions.get(jobId);
    if (session === undefined) throw new Error("expected a held session");
    expect(await session.read.inputValue("#first_name")).toBe("Avery");
    expect(await session.read.inputValue("#last_name")).toBe("Quinn");
    expect(await session.read.inputValue("#email")).toBe(user.email);

    // ---- AND NOTHING HAS BEEN SENT. This is the whole shape of the
    // feature: a filled form that the employer has not heard about, waiting
    // for a human. Measured off the wire, not inferred from a status.
    expect(submitsSoFar() - sentBefore).toBe(0);
    const held = await findApplyJob(jobId);
    expect(held?.status).toBe("running");
    expect(held?.phase).toBe("filling");
    // THE FIELD THAT BURNS AN APPLICATION, still NULL: holding a page is not
    // approaching the submit boundary.
    expect(held?.submitAttemptedAt).toBeNull();

    // ---- HER DASHBOARD. Presence first, then the frames, because that is
    // the order the panel asks in.
    const presence = await fetch(`${apiOrigin}/applybot/held-session`, {
      headers: { cookie: user.cookie },
    });
    expect(presence.status).toBe(200);
    const presenceBody = (await presence.json()) as {
      workerReachable: boolean;
      held: { jobId: string; applicationId: string } | null;
    };
    expect(presenceBody.workerReachable).toBe(true);
    expect(presenceBody.held?.jobId).toBe(jobId);
    expect(presenceBody.held?.applicationId).toBe(applicationId);

    const stream = await fetch(`${apiOrigin}/applybot/held-session/stream`, {
      headers: { cookie: user.cookie, accept: "text/event-stream" },
    });
    expect(stream.status).toBe(200);
    if (stream.body === null) throw new Error("the stream had no body");
    const sink = collectSse(stream.body);
    await waitFor(
      () => sink.frames().length >= 1,
      () => `no frame arrived: ${JSON.stringify(sink.events.map((e) => e.event))}`,
    );

    // ======================================================================
    // SHE PRESSES SUBMIT. One POST, carrying her own session cookie, with no
    // body -- the same request the panel's button makes.
    // ======================================================================
    const pressed = await pressSubmit(user.cookie);
    expect(pressed.status).toBe(200);
    expect(await pressed.json()).toEqual({ outcome: "submitted", reason: null });

    // ---- THE PROOF, MEASURED ON THE EMPLOYER'S SIDE. One request, to the
    // form's own action, carrying the three answers ApplyBot typed. Nothing
    // about this assertion can pass against a dispatch function that was
    // called and did nothing.
    const posts = server.requestsTo("POST", "/submit/accepted");
    expect(posts.length - sentBefore).toBe(1);
    const sent = posts.at(-1);
    expect(Object.keys(sent?.fields ?? {}).sort()).toEqual(["email", "first_name", "last_name"]);
    expect(sent?.fields?.first_name).toBe("Avery");
    expect(sent?.fields?.email).toBe(user.email);

    // ---- AND THE ROW SAYS SO. `succeeded` at phase `submitted`, which is
    // what a later crash would be read from, with the boundary column set.
    const finished = await waitForFinished(jobId);
    expect(finished.status).toBe("succeeded");
    expect(finished.phase).toBe("submitted");
    expect(finished.submitAttemptedAt).not.toBeNull();
    expect(finished.error).toBeNull();
    // A submission is not a pause: nothing was written for her to answer.
    expect(await listApplyJobQuestions(user.id, jobId)).toEqual([]);

    // ---- SHE WAS WATCHING WHEN IT ENDED, which is the difference between
    // this feature and the "it just sorta disappeared" defect it came from.
    await waitFor(
      () => sink.events.some((event) => event.event === "ended"),
      () => `no ended event: ${JSON.stringify(sink.events.map((e) => e.event))}`,
    );
    await sink.stop();

    // ======================================================================
    // AND IT CANNOT HAPPEN TWICE. Three independent guards, asserted in the
    // order a second press would meet them.
    // ======================================================================

    // (1) THE SESSION IS GONE, so a second press reaches nothing at all --
    // and the answer is the same 404 a stranger gets, which is what stops it
    // telling anyone whether a session ever existed.
    const again = await pressSubmit(user.cookie);
    expect(again.status).toBe(200);
    expect((await again.json()) as { outcome: string }).toMatchObject({ outcome: "gone" });
    expect(submitsSoFar() - sentBefore).toBe(1);

    // (2) THE PHASE STEP. `beginApplyJobSubmit` only moves `filling ->
    // submitting`, and this row is at `submitted`, so even a worker that
    // still held the lease could not cross the boundary a second time.
    expect(finished.phase).toBe("submitted");

    // (3) THE WRITE-ONCE TRIGGER, asked in SQL rather than taken on trust
    // (migration 1798700000000, `ENABLE ALWAYS`). Both statements the
    // migration's own header calls out are refused: moving the timestamp,
    // and the consistent three-column clear that satisfies BOTH CHECKs and
    // would erase the fact of submission.
    await expect(
      pool.query(
        "UPDATE applybot_jobs SET submit_attempted_at = now() + interval '1 hour' WHERE id = $1",
        [jobId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(
        `UPDATE applybot_jobs
            SET status = 'queued', phase = 'queued', submit_attempted_at = NULL
          WHERE id = $1`,
        [jobId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    // Still exactly where her press left it.
    const afterSql = await findApplyJob(jobId);
    expect(afterSql?.submitAttemptedAt?.getTime()).toBe(finished.submitAttemptedAt?.getTime());
    expect(afterSql?.status).toBe("succeeded");
  }, 300_000);

  it("presses NOTHING for a second user, even one naming the owner's id -- and the owner's own stream is live", async () => {
    const sentBefore = submitsSoFar();
    const worker = startWorker();
    const owner = await makeUser();
    const { jobId } = await holdAFilledPage(worker, owner);
    await startControl(worker);
    const stranger = await makeUser();

    // ---- THE CONTROL, FIRST. The owner really can see her own page, so the
    // refusals below are a SCOPE result and not a dead instrument. This is
    // the half that a test asserting only "the stranger got 404" cannot
    // distinguish from a surface that is simply broken.
    const ownerStream = await fetch(`${apiOrigin}/applybot/held-session/stream`, {
      headers: { cookie: owner.cookie, accept: "text/event-stream" },
    });
    expect(ownerStream.status).toBe(200);
    if (ownerStream.body === null) throw new Error("the owner's stream had no body");
    const ownerSink = collectSse(ownerStream.body);
    await waitFor(
      () => ownerSink.frames().length >= 1,
      () => "the owner never got a frame, so this test proves nothing",
    );

    // ---- THE STRANGER. Signed in, with a valid session of her own, asking
    // the submit route four ways -- including with the OWNER'S id in the
    // query string, which is the mutation M1 below rewrites the route to
    // trust.
    for (const query of [
      "",
      `?userId=${encodeURIComponent(owner.id)}`,
      `?jobId=${jobId}`,
      `?userId=${encodeURIComponent(owner.id)}&jobId=${jobId}`,
    ]) {
      const refused = await pressSubmit(stranger.cookie, query);
      expect(refused.status, query).toBe(200);
      expect((await refused.json()) as { outcome: string }, query).toMatchObject({
        outcome: "gone",
      });
      // MEASURED OFF THE WIRE, every time round the loop: not one request
      // reached the employer.
      expect(submitsSoFar() - sentBefore, query).toBe(0);
    }

    // And the stranger's stream is still refused outright, unchanged by this
    // ticket -- asserted here because a submit route that leaked would very
    // likely have been reached by way of the stream route.
    const strangerStream = await fetch(
      `${apiOrigin}/applybot/held-session/stream?userId=${encodeURIComponent(owner.id)}`,
      { headers: { cookie: stranger.cookie, accept: "text/event-stream" } },
    );
    expect(strangerStream.status).toBe(404);
    expect(strangerStream.headers.get("content-type") ?? "").not.toContain("text/event-stream");

    // ---- UNAUTHENTICATED PRESSES NOTHING EITHER, and neither does a
    // request that reaches the worker's own loopback surface without the
    // shared secret.
    const anonymous = await fetch(`${apiOrigin}/applybot/held-session/submit`, { method: "POST" });
    expect(anonymous.status).toBe(401);
    const surface = control;
    if (surface === null) throw new Error("expected a control surface");
    const direct = `http://127.0.0.1:${surface.port}/held-session/submit?userId=${encodeURIComponent(owner.id)}`;
    expect((await fetch(direct, { method: "POST" })).status).toBe(401);
    expect(
      (await fetch(direct, { method: "POST", headers: { authorization: "Bearer not-the-token" } }))
        .status,
    ).toBe(401);
    // A CORS PREFLIGHT IS STILL REFUSED with no CORS headers, which is what
    // stops a same-host browser being used as a confused deputy against a
    // route that can now submit an application.
    const preflight = await fetch(direct, { method: "OPTIONS" });
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();

    // STILL NOTHING SENT, after every one of those.
    expect(submitsSoFar() - sentBefore).toBe(0);
    const untouched = await findApplyJob(jobId);
    expect(untouched?.submitAttemptedAt).toBeNull();

    // ---- AND THEN THE OWNER PRESSES IT, in the same test, so that every
    // refusal above is provably about WHO asked rather than about the press
    // being broken.
    const pressed = await pressSubmit(owner.cookie);
    expect(pressed.status).toBe(200);
    expect(await pressed.json()).toEqual({ outcome: "submitted", reason: null });
    expect(submitsSoFar() - sentBefore).toBe(1);
    const finished = await waitForFinished(jobId);
    expect(finished.status).toBe("succeeded");
    expect(finished.submitAttemptedAt).not.toBeNull();

    await ownerSink.stop();
  }, 300_000);

  it("will not hold a page nothing can show: declines fast, stalls nothing, submits nothing", async () => {
    // **FOUND AT THIS TICKET'S MERGE GATE, AGAINST HER ACTUAL ENVIRONMENT.**
    // `APPLYBOT_WORKER_CONTROL_TOKEN` is not set on Nicole's worker -- by
    // deliberate choice, because the frames carry her name, her address and
    // her answers -- and her worker logs exactly that on boot. Until this
    // guard existed, the next job she queued would have filled the form,
    // HELD THE PAGE FOR FIVE MINUTES, stalled her entire ApplyBot queue
    // (`claimNextApplyJob` allows one running job per user), shown her
    // nothing, and then ended `failed` on the TTL. Strictly worse than every
    // option it replaced, and the first thing she would have hit.
    //
    // THREE LEGS, AND THE THIRD IS THE ONE THAT PINS THE DEFAULT:
    //   (a) with the production predicate and NO surface, the job declines;
    //   (b) with a surface listening, the very same worker holds -- so (a)
    //       is a result about viewability and not a broken instrument;
    //   (c) a worker constructed with NO `heldSessionsViewable` AT ALL also
    //       declines, which is what stops a future call site that forgets
    //       the option from quietly reproducing the defect.
    const sentBefore = submitsSoFar();
    // The real expression production uses. `control` is null throughout leg
    // (a) because `startControl` has not been called.
    const worker = startWorker(180_000, () => control?.listening === true);
    const user = await makeUser();
    const application = await createApplication({
      userId: user.id,
      company: "Unviewable Co",
      role: "Staff Engineer",
      jobUrl: `${server.origin}/posting`,
    });
    const queued = await enqueueApplyJob(user.id, application.id, "user");
    if (queued.kind !== "enqueued") throw new Error(`expected enqueued, got ${queued.kind}`);

    // ---- (a) IT DECLINES, AND FAST. `waitForFinished` would also pass on a
    // five-minute TTL expiry, so the elapsed time is asserted: the whole
    // defect was that this took the TTL.
    const startedAt = Date.now();
    const declined = await waitForFinished(queued.job.id, 120_000);
    const elapsedMs = Date.now() - startedAt;

    expect(declined.status).toBe("failed");
    expect(declined.phase).toBe("filling");
    // NOTHING APPROACHED THE BOUNDARY, and nothing reached the employer.
    expect(declined.submitAttemptedAt).toBeNull();
    expect(submitsSoFar() - sentBefore).toBe(0);
    // It never held at all -- not "held and released".
    expect(worker.heldSessions.size()).toBe(0);
    // Well under the 180s TTL this worker was built with. A hold that
    // expired would land at ~180s; the real figure here is a couple of
    // seconds of Chromium.
    expect(elapsedMs).toBeLessThan(90_000);

    // ---- AND THE SENTENCE SAYS WHY, which is the difference between this
    // and the silence it replaced. No environment variable in it: she is the
    // operator today and a friend will not be.
    expect(declined.error).toMatch(/could not show you the page/);
    expect(declined.error).toMatch(/live view is not switched on/);
    expect(declined.error).toMatch(/Nothing was sent to the employer/);
    expect(declined.error).not.toMatch(/APPLYBOT_WORKER_CONTROL_TOKEN/);

    // ---- HER QUEUE IS FREE. The application is enqueueable again straight
    // away, which is the whole point of declining rather than parking.
    const again = await enqueueApplyJob(user.id, application.id, "user");
    expect(again.kind).toBe("enqueued");
    if (again.kind !== "enqueued") throw new Error("expected enqueued");

    // ---- (b) THE CONTROL. Bring the surface up; the SAME worker now holds
    // the re-queued job, because the predicate is read at every hold rather
    // than cached at startup.
    await startControl(worker);
    const deadline = Date.now() + 120_000;
    for (;;) {
      if (worker.heldSessions.get(again.job.id) !== undefined) break;
      if (Date.now() > deadline) {
        const row = await findApplyJob(again.job.id);
        throw new Error(
          `with the surface listening the job still did not hold (${row?.status}/${row?.phase}, ${JSON.stringify(row?.error)}) -- leg (a) proved nothing`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(worker.heldSessions.size()).toBe(1);
    worker.heldSessions.get(again.job.id)?.release("requested");
    await waitForFinished(again.job.id, 120_000);

    // ---- (d) A SURFACE THAT EXISTS AND IS NO LONGER LISTENING COUNTS AS
    // NONE, which is the only thing that makes `listening` more than
    // decoration -- and it is a REAL state, not a contrived one: the worker
    // script closes the control surface FIRST on shutdown and only then
    // waits for in-flight jobs, so a job reaching the fill step during a
    // shutdown meets exactly this. Reading the configuration, or merely the
    // existence of the handle, would answer "yes" here and park a page
    // nobody can open on a process that is going away.
    const surface = control;
    if (surface === null) throw new Error("expected a control surface");
    await surface.close();
    expect(surface.listening).toBe(false);

    const third = await enqueueApplyJob(user.id, application.id, "user");
    if (third.kind !== "enqueued") throw new Error(`expected enqueued, got ${third.kind}`);
    const afterClose = await waitForFinished(third.job.id, 120_000);
    expect(afterClose.status).toBe("failed");
    expect(afterClose.error).toMatch(/live view is not switched on/);
    expect(afterClose.submitAttemptedAt).toBeNull();
    expect(worker.heldSessions.size()).toBe(0);

    // Still nothing sent, through all four legs: this test presses nothing.
    expect(submitsSoFar() - sentBefore).toBe(0);
  }, 300_000);

  it("declines the hold for a worker built with no viewability answer at all", async () => {
    // LEG (c), as its own test because it is about the DEFAULT rather than
    // about a predicate: a call site that never passes
    // `heldSessionsViewable` must not hold. Mutating the default from
    // `false` to `true` is invisible to every test that passes the option
    // explicitly -- this is the one that catches it, and the reason the
    // default is fail-closed at all.
    const sentBefore = submitsSoFar();
    const worker = startWorker(180_000, "unset");
    const user = await makeUser();
    const application = await createApplication({
      userId: user.id,
      company: "No Answer Co",
      role: "Staff Engineer",
      jobUrl: `${server.origin}/posting`,
    });
    const queued = await enqueueApplyJob(user.id, application.id, "user");
    if (queued.kind !== "enqueued") throw new Error(`expected enqueued, got ${queued.kind}`);

    const startedAt = Date.now();
    const declined = await waitForFinished(queued.job.id, 120_000);
    expect(Date.now() - startedAt).toBeLessThan(90_000);
    expect(declined.status).toBe("failed");
    expect(declined.submitAttemptedAt).toBeNull();
    expect(declined.error).toMatch(/live view is not switched on/);
    expect(worker.heldSessions.size()).toBe(0);
    expect(submitsSoFar() - sentBefore).toBe(0);
  }, 300_000);

  it("never tells a row that nothing was submitted when the BOUNDARY ITSELF threw", async () => {
    // THE REVIEW'S FIX 2, AS A REGRESSION TEST. `crossBoundaryAndSubmit`
    // catches a throw from `step.submit`, but not one from the two database
    // calls around it. When `markApplyJobSubmitted` threw, the worker could
    // not tell a press from no press: the hold resolved with cause
    // `"submitted"`, nothing had been recorded, and `execute` fell through
    // to the RELEASE sentence -- "You pressed Submit on this application's
    // filled page, so ApplyBot let the page go. The application's own row
    // says what happened next." -- written ONTO THE ROW IT POINTS AT, for
    // an application that had already reached the employer, and logged as
    // "filled an application that was never submitted".
    //
    // THE FAULT IS INJECTED IN SQL, NOT IN PRODUCTION CODE. A trigger on
    // this run's own database raises on the `-> submitted` phase step, which
    // is exactly the shape of the real failure (a database exception out of
    // `stepPhase`) and needs no seam in `src/` that production would then
    // ship. It is dropped in a `finally`, and the per-run database is this
    // run's alone (test/setup/per-run-database.ts).
    const sentBefore = submitsSoFar();
    const worker = startWorker();
    const user = await makeUser();
    const { jobId } = await holdAFilledPage(worker, user);
    await startControl(worker);

    await pool.query(`
      CREATE FUNCTION applybot_test_fail_on_submitted() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'injected failure recording a completed submission';
      END $$;
    `);
    await pool.query(`
      CREATE TRIGGER applybot_test_fail_on_submitted
      BEFORE UPDATE ON applybot_jobs
      FOR EACH ROW WHEN (NEW.phase = 'submitted')
      EXECUTE FUNCTION applybot_test_fail_on_submitted();
    `);
    try {
      const pressed = await pressSubmit(user.cookie);
      expect(pressed.status).toBe(200);
      const body = (await pressed.json()) as { outcome: string; reason: string | null };

      // ---- THE APPLICATION REALLY WAS SENT. Everything below is about a
      // row describing THIS, measured off the employer's side of the wire.
      expect(submitsSoFar() - sentBefore).toBe(1);

      // ---- WHAT SHE IS TOLD: unresolved, never "nothing was sent".
      expect(body.outcome).toBe("unresolved");
      expect(body.reason).not.toMatch(/nothing was sent/i);

      // ---- AND WHAT THE ROW SAYS. `needs_human` at phase `submitting`,
      // decided in SQL from the phase, carrying §5.4's "I do not know"
      // question -- NOT the hold's release sentence, which would be a row
      // claiming the page was let go unsubmitted and referring the reader
      // to itself for the details.
      const finished = await waitForFinished(jobId);
      expect(finished.status).toBe("needs_human");
      expect(finished.phase).toBe("submitting");
      expect(finished.submitAttemptedAt).not.toBeNull();
      expect(finished.error).toMatch(/injected failure recording a completed submission/);
      expect(finished.error).toMatch(/does not know whether it went through/);
      // The three sentences that must never appear on a row for an
      // application that was sent.
      expect(finished.error).not.toMatch(/let the page go/);
      expect(finished.error).not.toMatch(/own row says what happened next/);
      expect(finished.error).not.toMatch(/Nothing was sent to the employer/);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS applybot_test_fail_on_submitted ON applybot_jobs");
      await pool.query("DROP FUNCTION IF EXISTS applybot_test_fail_on_submitted()");
    }
  }, 300_000);

  it("refuses the press -- and says nothing was sent -- when the worker no longer owns the job", async () => {
    // THE ONE SENTENCE IN THIS FEATURE THAT IS ALLOWED TO SAY "Nothing was
    // sent to the employer", and therefore the one that has to be pinned.
    // Design §5.4 is explicit that there is no "definitely not submitted"
    // once the control has been pressed -- an edge can answer 502 over an
    // origin that stored the application perfectly -- so that sentence is
    // licensed by ONE thing only: `beginApplyJobSubmit` refusing BEFORE the
    // click. If the refusal ever moved to the other side of the press, the
    // copy would become a confident lie about a real employer, and only
    // this test would notice.
    //
    // The lease is taken away in SQL, which is exactly what
    // `recoverAbandonedApplyJobs` does to a worker it has declared
    // abandoned -- the real way this happens.
    const sentBefore = submitsSoFar();
    const worker = startWorker();
    const user = await makeUser();
    const { jobId } = await holdAFilledPage(worker, user);
    await startControl(worker);

    await pool.query("UPDATE applybot_jobs SET lease_id = gen_random_uuid() WHERE id = $1", [
      jobId,
    ]);

    const pressed = await pressSubmit(user.cookie);
    expect(pressed.status).toBe(200);
    const body = (await pressed.json()) as { outcome: string; reason: string | null };
    expect(body.outcome).toBe("refused");
    expect(body.reason).toMatch(/Nothing was sent to the employer/);

    // AND IT IS TRUE, measured off the wire rather than read off the
    // sentence that claims it.
    expect(submitsSoFar() - sentBefore).toBe(0);
    // The boundary column was never written: the refusal really is on the
    // safe side of it, which is the whole licence for the sentence above.
    //
    // READ OFF THE ROW DIRECTLY, not after waiting for the job to finish.
    // A job whose lease has been taken away cannot write to its own row at
    // all -- `recordApplyJobError` is scoped by `lease_id` like every other
    // write -- so it stays `running` until the recovery sweep reaches it,
    // which is that sweep's business and is covered by
    // test/applybot-crash-retry.test.ts. What this test is about is the
    // single claim the copy makes, and that is true or false the instant
    // the press returns.
    const afterPress = await findApplyJob(jobId);
    expect(afterPress?.submitAttemptedAt).toBeNull();
    expect(afterPress?.phase).toBe("filling");
    // And the session really is gone, so the refusal was not "nothing was
    // held in the first place" wearing a different sentence.
    expect(worker.heldSessions.get(jobId)).toBeUndefined();
  }, 300_000);

  it("a second dashboard tab does not leave the first one frozen and counted", async () => {
    // FOLDED IN FROM STEP 2'S REVIEW (ticket 35b79cd's notes). A second
    // viewer REPLACES the first's screencast by design -- refusing it would
    // lock a user out of her own held page after a network blip -- but the
    // displaced response used to stay open, counted in
    // `activeScreencasts()`, showing a frozen picture of a live page with no
    // `ended` and no frames until the hold ended.
    const sentBefore = submitsSoFar();
    const worker = startWorker();
    const user = await makeUser();
    await holdAFilledPage(worker, user);
    const surface = await startControl(worker);

    const first = await fetch(`${apiOrigin}/applybot/held-session/stream`, {
      headers: { cookie: user.cookie, accept: "text/event-stream" },
    });
    if (first.body === null) throw new Error("the first stream had no body");
    const firstSink = collectSse(first.body);
    await waitFor(
      () => firstSink.frames().length >= 1,
      () => "the first tab never got a frame",
    );
    expect(surface.activeScreencasts()).toBe(1);

    // The second tab. Its own frames prove the replacement really happened.
    const second = await fetch(`${apiOrigin}/applybot/held-session/stream`, {
      headers: { cookie: user.cookie, accept: "text/event-stream" },
    });
    if (second.body === null) throw new Error("the second stream had no body");
    const secondSink = collectSse(second.body);
    await waitFor(
      () => secondSink.frames().length >= 1,
      () => "the second tab never got a frame, so nothing was replaced",
    );

    // ---- THE FIX. The displaced response ends, which is what puts the
    // first tab's panel into "the live view stopped -- close this and reopen
    // it to try again" instead of a frozen picture. Without it this count
    // stays at 2 forever and the first socket never closes.
    await waitFor(
      () => surface.activeScreencasts() === 1,
      () => `the displaced viewer is still counted: ${surface.activeScreencasts()} open`,
    );

    await firstSink.stop();
    await secondSink.stop();
    // Nothing was pressed in this test, so nothing reached the employer.
    expect(submitsSoFar() - sentBefore).toBe(0);
  }, 300_000);
});

// ==========================================================================
// What a press can and cannot be reached BY, asserted rather than asserted
// about -- the same posture test/applybot-submit-worker.test.ts takes next
// to the submit code.
// ==========================================================================

describe("what a press can reach", () => {
  it("still refuses USAJOBS outright, whoever presses", () => {
    // The press does not widen the destination policy, and the one refusal
    // that was never in question is still there: a login wall is not
    // something a held page can be held on.
    expect(destinationPolicy("https://www.usajobs.gov/job/1", null).policy).toBe("never");
  });

  it("feeds the plan step the shared salary cap", () => {
    const production = buildSubmissionDependencies({ fieldMapper: agreeingMapper() });
    expect(production.maxAnnualSalaryUsd).toBe(MAX_ANNUAL_SALARY_USD);
  });
});
