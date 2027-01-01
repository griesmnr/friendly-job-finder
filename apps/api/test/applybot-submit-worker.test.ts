import { type ApplyBotSubmitObservation, MAX_ANNUAL_SALARY_USD } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { destinationPolicy } from "../src/applybot/ats/policy.js";
import { DomainRateLimiter } from "../src/applybot/ats/rate-limit.js";
import type { AtsAdapter } from "../src/applybot/ats/types.js";
import type { BrowserJobOptions } from "../src/applybot/browser-job.js";
import { type FieldMapper, disabledFieldMapper } from "../src/applybot/fields/mapper.js";
import { claimStructuralAll } from "../src/applybot/fields/structural.js";
import type { HeldPageSubmitOutcome } from "../src/applybot/held-sessions.js";
import {
  type ApplyJob,
  type ApplyJobOrigin,
  enqueueApplyJob,
  findApplyJob,
  listApplyJobQuestions,
} from "../src/applybot/jobs.js";
import {
  buildSubmissionDependencies,
  createApplyBotSubmissionFor,
} from "../src/applybot/submission/index.js";
import { createPlanStep } from "../src/applybot/submission/plan.js";
import {
  findApplyJobPlan,
  findApplyJobSubmitObservation,
} from "../src/applybot/submission/store.js";
import { createSubmitStep } from "../src/applybot/submission/submit.js";
import type {
  ApplyBotPlanOutcome,
  PreparedApplication,
  SubmissionDependencies,
} from "../src/applybot/submission/types.js";
import { type ApplyBotWorker, createApplyBotWorker } from "../src/applybot/worker.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createApplication,
  createSession,
  createUser,
  linkResumeToUser,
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
// Ticket 98c9697 (child #8), THE HALF THAT NEEDS A REAL ROW.
//
// test/applybot-submit.test.ts proves what `submit` DECIDES. This file
// proves the three things only a real worker against a real Postgres can:
//
//   1. The worker REACHES `submit` -- and reaches it only for a
//      `submit_on_behalf` job whose destination policy permits it.
//
//      **AND SINCE TICKET 35b79cd IT REACHES IT ONLY WHEN A HUMAN PRESSES
//      SUBMIT.** `fill` now ends in `{ kind: "hold" }`: the filled page is
//      held open and streamed to the user's dashboard, and `submit` runs
//      when she presses Submit on it, through the identical boundary
//      ordering (`crossBoundaryAndSubmit`). So every submitting test below
//      now presses -- `pressSubmit` -- and a test that did not press would
//      watch its job expire with nothing sent, which is the point. The
//      press here is made against the worker's own registry rather than
//      over HTTP; the HTTP path, with her session cookie and a second user
//      refused, is test/applybot-held-session-submit.test.ts.
//   2. The row's own story is right on each side of the verdict: phase
//      'submitted' + 'succeeded' for a positive, phase 'submitting' +
//      'needs_human' with §5.4's employer-answered sentence for a 422, and
//      `submit_attempted_at` set exactly once either way.
//   3. Nothing in production can get there at all, today.
//
// THE POLICY OVERRIDE, AND WHY IT IS STILL THE RIGHT INSTRUMENT. 98c9697's
// acceptance criterion said it in these words: "prove reachability with a
// test-only policy override rather than by changing the shipped table."
// `fbf4c11` (2026-12-30) then changed the shipped table on purpose -- every
// destination that is not `never` answers `automate` -- so the override no
// longer loosens anything. It stays because it keeps these tests
// independent of the table; it is passed through
// `createApplyBotSubmissionFor`, whose production call site
// (scripts/applybot-worker.ts) passes none.
//
// THE ADAPTER'S SUBMIT DECLARATION IS ALSO SUBSTITUTED, in ONE test, and
// that is a second test-only thing worth naming. A localhost fixture
// resolves to the GENERIC adapter, whose submit endpoint is
// `uncalibrated` -- so §5.4's positive verdict is structurally unreachable
// through the real resolution path, for the same reason it is unreachable
// for Greenhouse and Ashby in production. Substituting a declared matcher
// is how the positive path gets tested at all; it is done by wrapping
// `plan`'s OUTPUT in this file, and no production code has a seam for it.
// --------------------------------------------------------------------------

const pool = getPool();

/** Every control answerable from stored preferences, and one real submit. */
function form(action: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Apply</title></head>
<body><form id="application-form" method="POST" action="${action}">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required></div>
  <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;
}

/**
 * TICKET af267d5: THE PRESS INVOKES A BOT CHECK AND REACHES NOTHING.
 *
 * `preventDefault`, then a POST to the challenge vendor's API, then one
 * local beacon on a path the declared matcher does not cover -- the shape
 * all three of Nicole's 2027-01-01 runs produced, on a real row.
 *
 * THE VENDOR HOST NEVER RESOLVES. The worker builds its own pages, so
 * `page.route` is not available here the way it is in
 * test/applybot-submit.test.ts; the equivalent is the egress filter's own
 * test seam (`EgressPolicyOptions.resolve`, ../src/applybot/egress.ts).
 * `botCheckProofResolver` below refuses EVERY hostname, so this test
 * cannot make a DNS query, let alone a request -- and the hostnames it was
 * asked about are the positive control that the call really was attempted.
 *
 * A refusal to RESOLVE and not a blocked ADDRESS, deliberately: only an
 * `EgressBlockedError` lands in the proxy's `blocked` list, and
 * runBrowserJob turns a non-empty list into an `SsrfBlockedError` that
 * would stand in for the verdict this test is about.
 */
const BOT_CHECK_AT_SUBMIT = form("/submit/never-reached").replace(
  "</form>",
  `</form><script>
  document.getElementById('application-form').addEventListener('submit', function (event) {
    event.preventDefault();
    fetch('https://api.hcaptcha.com/checkcaptcha', { method: 'POST', body: 'x' })
      .catch(function () {})
      .then(function () {
        return fetch('/tracking/beacon', { method: 'POST', body: 'x' }).catch(function () {});
      });
  });
</script>`,
);

const PAGES: Record<string, string> = {
  "/accepted": form("/submit/accepted"),
  "/rejected": form("/submit/rejected"),
  "/bot-check-at-submit": BOT_CHECK_AT_SUBMIT,
};

function route(method: string, pathname: string): FixtureRoute {
  if (method === "GET") {
    const body = PAGES[pathname];
    return body === undefined
      ? { status: 404, contentType: "text/plain", body: "not found" }
      : { body };
  }
  if (pathname === "/submit/rejected") {
    return { status: 422, body: "<!doctype html><title>No</title><p>Not accepted.</p>" };
  }
  return { body: "<!doctype html><title>Thanks</title><p>Thanks for applying.</p>" };
}

let emailCounter = 0;
async function makeJob(options: {
  jobUrl: string;
  submissionMode: "prep_only" | "submit_on_behalf";
  /**
   * Which caller this row is pretending to have come from (`a492791`).
   * Defaults to `"user"` -- a signed-in press -- because that is what every
   * test in this file was written against; `"operator"` is the CLI row that
   * must never reach the fill phase.
   */
  origin?: ApplyJobOrigin;
}): Promise<{ userId: string; jobId: string }> {
  emailCounter++;
  const user = await createUser(`applybot-submit-${emailCounter}@example.com`);
  await upsertApplicationPreferences(user.id, {
    ...DEFAULT_APPLICATION_PREFERENCES,
    firstName: "Testy",
    lastName: "Fixture",
    email: `applybot-submit-${emailCounter}@example.com`,
    authorizedToWorkInUs: true,
    submissionMode: options.submissionMode,
  });
  const application = await createApplication({
    userId: user.id,
    company: `Submit Co ${emailCounter}`,
    role: "Engineer",
    jobUrl: options.jobUrl,
  });
  const outcome = await enqueueApplyJob(user.id, application.id, options.origin ?? "user");
  if (outcome.kind !== "enqueued") throw new Error(`expected enqueued, got ${outcome.kind}`);
  return { userId: user.id, jobId: outcome.job.id };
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

/**
 * WAITS FOR THE FILLED PAGE TO BE HELD, THEN PRESSES SUBMIT (ticket
 * 35b79cd) -- what Nicole does on her dashboard, minus the transport.
 *
 * Returns what the press decided, so a test can assert on BOTH halves: the
 * answer she is given on screen and the row the worker then writes. They are
 * produced by different code (the registry's outcome versus
 * `recordApplyJobError`/`markApplyJobSubmitted`) and a disagreement between
 * them is exactly the "it just sorta disappeared" defect in new clothes.
 */
async function pressSubmit(
  worker: ApplyBotWorker,
  jobId: string,
  timeoutMs = 90_000,
): Promise<HeldPageSubmitOutcome> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const session = worker.heldSessions.get(jobId);
    if (session !== undefined) {
      return await session.read.submitOnUserRequest();
    }
    if (Date.now() > deadline) {
      const job = await findApplyJob(jobId);
      throw new Error(
        `job ${jobId} was never held, so nothing could press submit (row says ${job?.status}/${job?.phase}, error ${JSON.stringify(job?.error)})`,
      );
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

describe("the worker reaches `submit`, and the row says what happened", () => {
  let server: FixtureServer;

  beforeAll(async () => {
    try {
      await pool.query("SELECT submit_observation FROM applybot_jobs LIMIT 0");
    } catch (err) {
      throw new Error(
        `needs a Postgres migrated past 1799300000000_applybot-submit-observation: ${(err as Error).message}`,
      );
    }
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

  function hostOf(): string {
    return new URL(server.origin).host;
  }

  /** `automate`, for this file only. The shipped table is untouched. */
  const permissive = () => ({ policy: "automate" as const, reason: "test-only override" });

  function deps(): SubmissionDependencies {
    return {
      ...buildSubmissionDependencies({ fieldMapper: agreeingMapper() }),
      // Production's own `recordSubmitObservation` and `recordPlan` are kept
      // (they are the point -- this file reads the rows back); only the two
      // user-data readers are replaced, because these users have no resume
      // and the posting has no stored range.
      async chooseResume() {
        return { kind: "none" };
      },
      async loadResumeFile() {
        return null;
      },
      // THE PRESENCE OVERRIDE THAT USED TO BE HERE IS GONE (`ca53c77`,
      // 2026-12-31), and its absence is load-bearing. It read `async
      // userPresence() { return "present"; }` with a comment explaining
      // that `buildSubmissionDependencies` shipped `"absent"` and that this
      // file had to override it to reach the submit path at all.
      //
      // Production now ships `"present"` itself, so the spread above
      // supplies it and nothing in this file substitutes a value. That
      // turns every submitting test below from "ApplyBot can submit if
      // something tells it the user is there" into **"ApplyBot submits with
      // production's own dependencies"** -- which is the claim this ticket
      // actually makes, and the one a reader of this file is entitled to
      // check. The one test that still needs `"absent"` passes it
      // explicitly through `submissionFor`, so the refusal branch is
      // exercised by a value a test chose rather than by a default.
    };
  }

  /**
   * Substitutes a DECLARED submit matcher onto whatever adapter resolution
   * chose. See this file's header: a localhost fixture resolves to the
   * generic adapter, whose endpoint is `uncalibrated`, so without this the
   * positive verdict cannot be reached through the real plan at all.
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

  function submissionFor(options: {
    submissionMode: "prep_only" | "submit_on_behalf";
    userPresence?: "present" | "absent";
    declareEndpoint?: boolean;
  }) {
    const used = {
      ...deps(),
      ...(options.userPresence === undefined
        ? {}
        : { userPresence: async () => options.userPresence as "present" | "absent" }),
    };
    const build = createApplyBotSubmissionFor({
      deps: used,
      submit: createSubmitStep({ deps: used, observationTimeoutMs: 10_000 }),
      destinationPolicy: permissive,
      async loadSubmissionMode() {
        return options.submissionMode;
      },
    });
    if (options.declareEndpoint !== true) return build;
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

  function worker(
    submission: ReturnType<typeof submissionFor>,
    egress: BrowserJobOptions["egress"] = { unsafeAllowedAddresses: [hostOf()] },
  ) {
    return createApplyBotWorker({
      concurrency: 1,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      abandonedAfterMs: 60_000,
      recoverySweepIntervalMs: 30_000,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      egress,
      rateLimiter: new DomainRateLimiter({ minIntervalMs: 0 }),
      submissionFor: submission,
      // SEE `pressSubmit` BELOW: since ticket 35b79cd a real fill HOLDS
      // the page, and the worker will not hold one nothing can show. This
      // test is the viewer -- it presses through `worker.heldSessions`.
      heldSessionsViewable: () => true,
      logger: { info: () => {}, error: () => {} },
    });
  }

  it("holds the filled page, and HER PRESS crosses the boundary once and records it as succeeded", async () => {
    const jobUrl = `${server.origin}/accepted`;
    const { jobId } = await makeJob({ jobUrl, submissionMode: "submit_on_behalf" });
    const running = worker(
      submissionFor({ submissionMode: "submit_on_behalf", declareEndpoint: true }),
    );
    running.start();
    try {
      // NOTHING HAS BEEN SENT YET, AND THAT IS THE CHANGE ticket 35b79cd
      // MADE. The form is filled and the page is being held; the employer
      // has heard nothing. Measured before the press, so "one POST" below
      // is provably caused by the press and not merely coincident with it.
      const before = server.requestsTo("POST", "/submit/accepted").length;
      const pressed = await pressSubmit(running, jobId);
      expect(pressed).toEqual({ kind: "submitted" });
      expect(server.requestsTo("POST", "/submit/accepted").length - before).toBe(1);

      const job = await waitForFinished(jobId);

      expect(job.status).toBe("succeeded");
      // The boundary was crossed and completed: 'submitted', not
      // 'submitting'. The phase is what a later crash would be read from.
      expect(job.phase).toBe("submitted");
      expect(job.submitAttemptedAt).not.toBeNull();
      expect(job.error).toBeNull();

      // ONE REQUEST. The whole guarantee, measured off the wire.
      expect(server.requestsTo("POST", "/submit/accepted")).toHaveLength(1);
      // AND A SECOND PRESS CANNOT PRODUCE A SECOND ONE. The session is gone
      // by now, so the press does not even reach the at-most-once guard --
      // it is refused by the reader, which is the outermost of the three
      // defences on `submit_attempted_at`.
      await expect(pressSubmit(running, jobId, 500)).rejects.toThrow(/never held/);
      expect(server.requestsTo("POST", "/submit/accepted")).toHaveLength(1);
      // And the user's data actually arrived -- this is the end-to-end part.
      const sent = server.lastRequest("POST", "/submit/accepted");
      expect(Object.keys(sent?.fields ?? {}).sort()).toEqual(["email", "first_name", "last_name"]);

      // A clean positive writes no observation record (§5.4 asks for one
      // "on any outcome other than a clean positive").
      expect(await findApplyJobSubmitObservation(jobId)).toBeNull();
      // The plan is still the durable artifact either way.
      expect(await findApplyJobPlan(jobId)).not.toBeNull();
    } finally {
      await running.stop();
    }
  }, 180_000);

  it("turns a 422 into needs_human with §5.4's employer-answered question, and an observation record", async () => {
    const jobUrl = `${server.origin}/rejected`;
    const { userId, jobId } = await makeJob({ jobUrl, submissionMode: "submit_on_behalf" });
    const running = worker(
      submissionFor({ submissionMode: "submit_on_behalf", declareEndpoint: true }),
    );
    running.start();
    try {
      // HER PRESS, AND WHAT SHE IS TOLD IT DID. `unresolved` and NOT
      // "failed": design §5.4 has no "definitely not submitted" past the
      // click, so the sentence she reads must not imply one even on a 422.
      const pressed = await pressSubmit(running, jobId);
      expect(pressed.kind).toBe("unresolved");
      expect(pressed.kind === "unresolved" && pressed.reason).toMatch(
        /could not establish that the application went through/,
      );
      expect(pressed.kind === "unresolved" && pressed.reason).not.toMatch(/nothing was sent/i);

      const job = await waitForFinished(jobId);

      // THE TWO-VERDICT RULE, ON A REAL ROW. A rejected submit is NOT
      // `failed` -- `failed` leaves "Apply with ApplyBot" clickable and the
      // next click sends a second application to a real employer.
      expect(job.status).toBe("needs_human");
      expect(job.phase).toBe("submitting");
      expect(job.submitAttemptedAt).not.toBeNull();
      expect(job.error).toMatch(/answered 422/);
      expect(job.error).toMatch(/check before you try again/);
      expect(server.requestsTo("POST", "/submit/rejected")).toHaveLength(1);

      // §5.4's calibration record, on the row, with no body in it.
      const record = (await findApplyJobSubmitObservation(jobId)) as ApplyBotSubmitObservation;
      expect(record).not.toBeNull();
      expect(record.requests).toEqual([
        expect.objectContaining({
          method: "POST",
          url: `${server.origin}/submit/rejected`,
          status: 422,
          matchedSubmitEndpoint: true,
        }),
      ]);
      const serialized = JSON.stringify(record);
      expect(serialized).not.toContain("Testy");
      expect(serialized).not.toContain("Fixture");

      // A post-boundary stop is NOT a pause: no questions are written,
      // because `pauseApplyJobForQuestions` refuses a job at or past the
      // boundary and the worker never calls it from there.
      expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
    } finally {
      await running.stop();
    }
  }, 180_000);

  // ========================================================================
  // TICKET af267d5: WHAT A SUBMIT-TIME BOT CHECK COSTS, ON A REAL ROW.
  //
  // The verdict's WORDING is pinned in test/applybot-submit.test.ts. This
  // is the half only a row can answer, and it is the half the ticket calls
  // "the whole cost of being wrong": **`submit_attempted_at` IS STAMPED.**
  //
  // IT IS STAMPED BECAUSE THE BOUNDARY COMMITS BEFORE THE PRESS, by design
  // (`beginApplyJobSubmit` is awaited first -- worker.ts's
  // `crossBoundaryAndSubmit`, ticket c71be74), so naming the bot check does
  // not and must not change it. The column is write-once (migration
  // 1798700000000) and the row is unrecoverable past the boundary by
  // Nicole's own decision (`8d6db9b`), so this row is one application she
  // cannot get back -- exactly as it was before this ticket. **Anything
  // that made this assertion flip would mean the diagnosis had been bought
  // by weakening the at-most-once guarantee, which is the one thing
  // af267d5 puts out of scope outright.**
  // ========================================================================
  it("stamps submit_attempted_at and needs_human when the press hits a bot check", async () => {
    /**
     * Refuses EVERY hostname, and records what it was asked. Nothing in
     * this test can reach the network by name: the fixture server is an IP
     * literal, so `resolvePublicAddress` never consults a resolver for it,
     * and the only hostname the page mentions is the challenge vendor's.
     */
    const askedToResolve: string[] = [];
    const egress = {
      unsafeAllowedAddresses: [hostOf()],
      async resolve(hostname: string) {
        askedToResolve.push(hostname);
        throw new Error(`test resolver refuses ${hostname}`);
      },
    };

    const jobUrl = `${server.origin}/bot-check-at-submit`;
    const { userId, jobId } = await makeJob({ jobUrl, submissionMode: "submit_on_behalf" });
    const running = worker(
      submissionFor({ submissionMode: "submit_on_behalf", declareEndpoint: true }),
      egress,
    );
    running.start();
    try {
      const pressed = await pressSubmit(running, jobId);
      // What she is told on the panel she pressed: unresolved, never
      // "nothing was sent" -- §5.4's two-verdict rule is untouched by
      // knowing more about WHY.
      expect(pressed.kind).toBe("unresolved");

      const job = await waitForFinished(jobId);

      // ---- THE PIN. The press crossed the boundary, so the application is
      // spent, and the row says so rather than looking retriable.
      expect(job.submitAttemptedAt).not.toBeNull();
      expect(job.status).toBe("needs_human");
      expect(job.phase).toBe("submitting");

      // ---- AND THE ROW NOW SAYS WHY, which is the ticket.
      expect(job.error).toMatch(/a bot check was invoked when Submit was pressed/);
      expect(job.error).toContain("api.hcaptcha.com");
      expect(job.error).not.toMatch(/no request matched this application system's submit endpoint/);

      // ---- THE POSITIVE CONTROL, without which everything above would
      // pass just as well on a page that made no challenge call at all:
      // the vendor's host really was asked for, and really was refused
      // here, so nothing left this machine.
      expect(askedToResolve).toContain("api.hcaptcha.com");

      // Nothing reached the employer's submit endpoint, off the wire.
      expect(server.requestsTo("POST", "/submit/never-reached")).toHaveLength(0);
      // Not a pause: a post-boundary stop writes no questions.
      expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);

      // §5.4's calibration record carries the same sentence and no body.
      const record = (await findApplyJobSubmitObservation(jobId)) as ApplyBotSubmitObservation;
      expect(record.verdict).toMatch(/a bot check was invoked/);
      expect(record.requests[0]).toMatchObject({
        url: "https://api.hcaptcha.com/checkcaptcha",
        status: null,
        matchedSubmitEndpoint: false,
      });
      const serialized = JSON.stringify(record);
      expect(serialized).not.toContain("Testy");
      expect(serialized).not.toContain("Fixture");
    } finally {
      await running.stop();
    }
  }, 180_000);

  it("never reaches the boundary for a prep_only user, even with the policy permissive", async () => {
    // The STRUCTURAL half of design §5.5, on a real row: this user's
    // capability has no `submit` property at all, so nothing that makes the
    // two tests above submit changes anything for them.
    //
    // **THE REGRESSION THIS IS NOW THE GUARD AGAINST (`ca53c77`).** Until
    // 2026-12-31 a `prep_only` user was protected twice over -- by the
    // missing capability AND by `userPresence` shipping `"absent"` for
    // everyone -- so this test could have passed on the second reason while
    // the first was broken. The second reason is gone: this job runs with
    // production's own `"present"`, a permissive policy and a declared
    // submit endpoint, and the user's own setting is the ONLY thing between
    // it and a real submission. Nicole intends to test both modes, so a
    // `prep_only` user who got anything typed into a form is the worst
    // defect this change could produce, and it is pinned at the boundary
    // that matters: `submit_attempted_at` null, zero POSTs on the wire, and
    // the phase never past `navigating`.
    const jobUrl = `${server.origin}/accepted`;
    const { jobId } = await makeJob({ jobUrl, submissionMode: "prep_only" });
    const before = server.requestsTo("POST", "/submit/accepted").length;
    const running = worker(submissionFor({ submissionMode: "prep_only", declareEndpoint: true }));
    running.start();
    try {
      const job = await waitForFinished(jobId);
      expect(job.status).toBe("succeeded");
      expect(job.phase).toBe("navigating");
      expect(job.submitAttemptedAt).toBeNull();
      expect(server.requestsTo("POST", "/submit/accepted").length - before).toBe(0);
      const plan = await findApplyJobPlan(jobId);
      expect(plan?.fillPermission).toMatchObject({
        permitted: false,
        source: "submission_mode",
      });
    } finally {
      await running.stop();
    }
  }, 180_000);

  // ========================================================================
  // TICKET `a492791`: THE OPERATOR CLI CANNOT CAUSE A SUBMISSION.
  //
  // These two tests are one claim with two halves, and the second half is
  // the one that costs something if it is wrong. Half one: a row
  // `scripts/applybot-enqueue.ts` created does not fill and does not submit.
  // Half two: a row the AUTHENTICATED ROUTE created still does both, all
  // the way from an HTTP request. A guard that only satisfies the first is
  // satisfied by deleting ApplyBot.
  //
  // BOTH RUN WITH PRODUCTION'S OWN `userPresence` -- neither passes the
  // `userPresence` option to `submissionFor`, so the only thing deciding
  // either outcome is `buildSubmissionDependencies` reading
  // `job.origin` off the claimed row. Substituting a presence value here
  // would make these tests pass with the hazard wide open.
  // ========================================================================

  it("`a492791`: an operator-enqueued job for a submit_on_behalf user fills nothing and submits nothing", async () => {
    // THE HAZARD THIS TICKET CLOSED, as behaviour. Everything about this job
    // says "submit it": the mode is `submit_on_behalf`, a `submit` step
    // exists, the policy is permissive, and the form has a real submit
    // control. The ONLY difference from the submitting test at the top of
    // this file is that the row was inserted with `origin: "operator"` --
    // `pnpm applybot:enqueue <userId> <applicationId>`, somebody typing a
    // user's id at a command line with no press behind it.
    //
    // PINNED AT THE BOUNDARY, NOT AT THE CLI. A test that asserted the
    // script refuses would prove only that the script refuses; this one
    // proves that the ROW cannot submit, which is what also holds for the
    // second script somebody writes next month. The two assertions that
    // carry it are `submitAttemptedAt` still NULL and ZERO POSTs recorded
    // by the fixture server -- nothing typed into anybody's form, measured
    // off the wire rather than inferred from a status.
    const jobUrl = `${server.origin}/accepted`;
    const { jobId } = await makeJob({
      jobUrl,
      submissionMode: "submit_on_behalf",
      origin: "operator",
    });
    const before = server.requestsTo("POST", "/submit/accepted").length;
    const running = worker(
      submissionFor({ submissionMode: "submit_on_behalf", declareEndpoint: true }),
    );
    running.start();
    try {
      const job = await waitForFinished(jobId);

      // Same shape as every other refusal: `succeeded` at phase
      // `navigating`, not `failed` and not `needs_human`. There is nothing
      // for the user to answer -- this job was never theirs to answer for --
      // and a pause would hold the one-active-per-application slot against
      // a real press.
      expect(job.status).toBe("succeeded");
      expect(job.phase).toBe("navigating");
      expect(job.submitAttemptedAt).toBeNull();
      expect(server.requestsTo("POST", "/submit/accepted").length - before).toBe(0);

      // AND THE RECORDED REASON IS THE PRESENCE ONE, not the mode or the
      // policy. The distinction matters: a refusal recorded as
      // `submission_mode` would be claiming the user chose prepare-only,
      // which is false -- this user chose `submit_on_behalf` and this run
      // still refused.
      const plan = await findApplyJobPlan(jobId);
      expect(plan?.fillPermission).toMatchObject({
        permitted: false,
        source: "user_not_present",
      });
      // The plan is still recorded, which is what makes the script useful
      // at all: ApplyBot read the form and wrote down what it would answer.
      expect(plan?.plan.entries.length).toBeGreaterThan(0);
    } finally {
      await running.stop();
    }
  }, 180_000);

  it("`a492791`: a job from the authenticated route still fills, holds, and submits on a press -- POST /applications/:id/applybot-jobs, end to end", async () => {
    // THE REGRESSION A BLUNT GUARD CAUSES, pinned so that a blunt guard
    // cannot pass. This is the path that matters and the only one Nicole
    // ever uses: a signed-in press of "Apply with ApplyBot".
    //
    // It goes through the REAL ROUTE rather than calling `enqueueApplyJob`
    // like the rest of this file, because the route's `"user"` argument is
    // the single thing in the codebase that asserts a press happened. A
    // test that enqueued directly would pin the worker's behaviour given a
    // `'user'` row while leaving the route free to stop producing one --
    // which is exactly how a guard at the wrong layer breaks the button and
    // keeps the suite green.
    emailCounter++;
    const email = `applybot-route-submit-${emailCounter}@example.com`;
    const user = await createUser(email);
    await upsertApplicationPreferences(user.id, {
      ...DEFAULT_APPLICATION_PREFERENCES,
      firstName: "Testy",
      lastName: "Fixture",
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
    // `requireResume` guards this route, so the press is only reachable for
    // a user who has uploaded one -- same fixture shape as
    // test/applications.test.ts's `signInAs`.
    await createAnonymousResumeUpload({
      correlationTokenHash: `test-resume-for-${user.id}`,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test resume bytes"),
    });
    await linkResumeToUser(`test-resume-for-${user.id}`, user.id);
    const application = await createApplication({
      userId: user.id,
      company: `Route Co ${emailCounter}`,
      role: "Engineer",
      jobUrl: `${server.origin}/accepted`,
    });

    const app = buildApp({ logger: false });
    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(response.statusCode).toBe(201);
    const { jobId } = response.json() as { status: string; jobId: string };

    const before = server.requestsTo("POST", "/submit/accepted").length;
    const running = worker(
      submissionFor({ submissionMode: "submit_on_behalf", declareEndpoint: true }),
    );
    running.start();
    try {
      // The press is still part of the path that matters: her button queues
      // it, ApplyBot fills it, and her press on the held page sends it.
      expect(await pressSubmit(running, jobId)).toEqual({ kind: "submitted" });
      const job = await waitForFinished(jobId);

      expect(job.status).toBe("succeeded");
      expect(job.phase).toBe("submitted");
      expect(job.submitAttemptedAt).not.toBeNull();
      expect(job.error).toBeNull();
      // THE WHOLE POINT, measured off the wire: the button's job really did
      // reach the employer's form, exactly once, carrying the user's own
      // answers.
      expect(server.requestsTo("POST", "/submit/accepted").length - before).toBe(1);
      const sent = server.lastRequest("POST", "/submit/accepted");
      expect(Object.keys(sent?.fields ?? {}).sort()).toEqual(["email", "first_name", "last_name"]);
      const plan = await findApplyJobPlan(jobId);
      expect(plan?.fillPermission).toEqual({ permitted: true });
    } finally {
      await running.stop();
    }
  }, 180_000);

  it("does not start the fill phase when the user is not there (Nicole, 2026-12-29)", async () => {
    // Her decision, as behaviour: "Only when you're there." The capability
    // IS the full three -- the mode is submit_on_behalf and a `submit`
    // exists -- and the policy IS permissive. The only thing stopping this
    // is that nobody is watching, and the answer this ticket chose is "do
    // not start the fill phase at all", not "pause and wait".
    const jobUrl = `${server.origin}/accepted`;
    const { jobId } = await makeJob({ jobUrl, submissionMode: "submit_on_behalf" });
    const before = server.requestsTo("POST", "/submit/accepted").length;
    const running = worker(
      submissionFor({
        submissionMode: "submit_on_behalf",
        userPresence: "absent",
        declareEndpoint: true,
      }),
    );
    running.start();
    try {
      const job = await waitForFinished(jobId);
      // NOT needs_human: a pause is §6.8's shape for a question the user can
      // answer, and "come back and watch" is not one -- it would hold the
      // one-active-per-application slot and read as though ApplyBot were
      // stuck on the form.
      expect(job.status).toBe("succeeded");
      expect(job.phase).toBe("navigating");
      expect(job.submitAttemptedAt).toBeNull();
      expect(server.requestsTo("POST", "/submit/accepted").length - before).toBe(0);
      const plan = await findApplyJobPlan(jobId);
      expect(plan?.fillPermission).toMatchObject({
        permitted: false,
        source: "user_not_present",
      });
    } finally {
      await running.stop();
    }
  }, 180_000);
});

// ==========================================================================
// What production can actually do today, asserted rather than asserted ABOUT.
//
// REWRITTEN TWICE, AND THE HEADING WAS THE CLAIM BOTH TIMES.
//
// 2026-12-30 (`fbf4c11`): what stood here was
// `expect(AUTOMATE_ALLOWLIST).toEqual([])` under the heading "nothing in
// production can submit anything today", with the comment "the emptiness of
// this list is the only thing between ApplyBot and a real employer". That
// list is gone: Nicole reversed the prepare-only posture and the shipped
// table now answers `automate` for every destination that is not `never`.
// The heading survived that pass, for a different and single reason --
// `deps.userPresence` was the constant `"absent"`.
//
// **2026-12-31 (`ca53c77`): THE HEADING IS NOW FALSE AND IS GONE WITH THE
// CONSTANT.** Nicole decided presence is the user's own gesture ("resume is
// the presence signal"), and declined a warning in front of it on the
// argument that the consent moment is the submission-mode choice. So
// production ships `"present"`, every one of `permissionFor`'s four gates
// can open, and the honest thing to assert next to the submit code is what
// production's dependencies actually SAY rather than a reassurance about
// what they withhold.
// ==========================================================================

describe("what production's own dependencies permit", () => {
  it("the shipped destination table permits every real destination -- it is no longer the gate", () => {
    // The inverse of the assertion this test used to make, pinned here as
    // well as in test/applybot-ats-resolution.test.ts because THIS is the
    // file that sits next to the submit code: a reader asking "what stops
    // this reaching an employer?" must not be told "the allowlist" any
    // more, because it would send them to a file that no longer has one.
    for (const url of [
      "https://jobs.lever.co/acme/123/apply",
      "https://boards.greenhouse.io/acme/jobs/123",
      "https://jobs.ashbyhq.com/acme/123/application",
      "https://careers.example.com/apply",
    ]) {
      expect(destinationPolicy(url, null).policy, url).toBe("automate");
    }
    // And the one refusal that was never in question.
    expect(destinationPolicy("https://www.usajobs.gov/job/1", null).policy).toBe("never");
  });

  it("feeds the plan step the shared salary cap, not a locally invented value", () => {
    // Ticket 5284798's review-fix pass. `fields/plan.ts`'s enforcement site
    // (`if (amount < 0 || amount > input.maxAnnualSalaryUsd)`) is fed by
    // exactly this function in production, and nothing in the suite had
    // ever asserted on the value it supplies -- the fixtures that exercise
    // the bound logic deliberately use their own TEST_MAX_ANNUAL_SALARY_USD,
    // which pins the *logic* but not this *wiring*. Mutating this call site
    // to `maxAnnualSalaryUsd: 1` left every ApplyBot suite green; this is
    // the assertion that now catches it.
    const production = buildSubmissionDependencies({ fieldMapper: disabledFieldMapper });
    expect(production.maxAnnualSalaryUsd).toBe(MAX_ANNUAL_SALARY_USD);
  });

  it("answers `userPresence` from the row's own origin -- present for a press, absent for the operator CLI", async () => {
    // THE SINGLE LINE `ca53c77` EXISTED TO CHANGE, pinned by value rather
    // than by prose -- and `a492791` has since made it a FUNCTION of the
    // row. What this test asserted until 2026-12-31 was that production
    // answers `"present"` for ANY claimed job, with the comment "every row
    // this worker can claim exists because somebody asked for it:
    // `applybot_jobs` has ONE `INSERT` (`enqueueApplyJob`) with two callers
    // -- the authenticated 'Apply with ApplyBot' route and the operator CLI
    // `scripts/applybot-enqueue.ts`". Both halves of that were true. The
    // conclusion drawn from them was not: those two callers are exactly
    // where "the user" and "whoever asked" come apart, and with the fill
    // gate open a row the CLI created was claimed, filled and SUBMITTED to
    // a real employer on the named user's behalf with nobody having pressed
    // anything. The enumeration was right and the constant it justified was
    // one caller too generous.
    //
    // So `applybot_jobs.origin` (migration 1799700000000) now records which
    // caller inserted the row, `claimNextApplyJob` reads it in the same
    // locked statement, and this is the mapping -- the whole of this
    // ticket's behaviour change, in two assertions.
    //
    // WHAT A FAILURE HERE MEANS, IN EITHER DIRECTION. Making the first
    // assertion fail breaks the product: a real press stops filling and the
    // user watches a job succeed having typed nothing, which is the "job
    // that silently did nothing" `fbf4c11`'s implementer raised. Making the
    // SECOND one fail reopens the hazard: `pnpm applybot:enqueue`, or any
    // script written after it, submits a real application for a user who
    // pressed nothing. Neither is a default to be arrived at by accident,
    // which is why both are asserted here, next to the submit code, rather
    // than inferred from the permission tests in
    // applybot-plan-and-fill.test.ts.
    const production = buildSubmissionDependencies({ fieldMapper: disabledFieldMapper });
    const claimed = (origin: "user" | "operator") => ({
      id: "00000000-0000-4000-8000-000000000001",
      userId: "00000000-0000-4000-8000-000000000002",
      applicationId: "00000000-0000-4000-8000-000000000003",
      leaseId: "00000000-0000-4000-8000-000000000004",
      attempt: 1,
      jobUrl: null,
      origin,
    });
    expect(await production.userPresence(claimed("user"))).toBe("present");
    expect(await production.userPresence(claimed("operator"))).toBe("absent");
  });
});
