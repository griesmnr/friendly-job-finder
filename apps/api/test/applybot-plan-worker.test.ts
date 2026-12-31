import type { ApplyBotPlanRecord } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { type RateLimiter, hostnameOf } from "../src/applybot/ats/rate-limit.js";
import { disabledFieldMapper } from "../src/applybot/fields/mapper.js";
import {
  type ApplyJob,
  type ApplyJobQuestion,
  enqueueApplyJob,
  findApplyJob,
  listApplyJobQuestions,
} from "../src/applybot/jobs.js";
import {
  buildSubmissionDependencies,
  createApplyBotSubmissionFor,
} from "../src/applybot/submission/index.js";
import { findApplyJobPlan } from "../src/applybot/submission/store.js";
import { ReadBackMismatchError } from "../src/applybot/submission/types.js";
import type {
  ApplyBotFillOutcome,
  ApplyBotPlanOutcome,
  ApplyBotSubmission,
} from "../src/applybot/worker.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createApplication,
  createResumeForUser,
  createUser,
  upsertApplicationPreferences,
} from "../src/db/queries.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";
import { type FixtureServer, startFixtureServer } from "./helpers/recording-http-server.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket af70329's acceptance criterion that needs a REAL worker, a REAL
// browser and a REAL database at once: "a `prep_only` job runs end to end on
// `plan` alone".
//
// What each test here can prove that test/applybot-plan-and-fill.test.ts
// cannot: that the ROW ends up in the right state. The phase is the whole
// of design §5.0's "happy side effect" -- under `prep_only` a job never
// advances past `navigating`, because nothing is ever filled, so
// `phase='filling'` finally means what its name says.
//
// Chromium's OS sandbox is off here for the same reason as in every other
// ApplyBot test (ticket 88c8cc0: the suite runs as root). The default is
// still "required" and test/applybot-sandbox.test.ts owns it.
// --------------------------------------------------------------------------

const pool = getPool();

/** The one form these tests plan against: every control answerable. */
const FORM = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Apply</title></head>
<body><form id="application-form" method="POST" action="/apply">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required></div>
  <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <div class="field"><label for="resume">Resume *</label><input id="resume" name="resume" type="file" accept=".docx" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;

/** Design §6.5: a step indicator, so `plan` pauses. */
const MULTI_PAGE = FORM.replace(
  "<form",
  '<div role="progressbar" aria-label="Step 1 of 4">Step 1 of 4</div><form',
);

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

let emailCounter = 0;
async function makeUser(options: {
  submissionMode?: "prep_only" | "submit_on_behalf";
  withResume?: boolean;
  jobUrl: string;
}): Promise<{ userId: string; applicationId: string; jobId: string }> {
  emailCounter++;
  const user = await createUser(`applybot-plan-${emailCounter}@example.com`);
  await upsertApplicationPreferences(user.id, {
    ...DEFAULT_APPLICATION_PREFERENCES,
    firstName: "Nicole",
    lastName: "Example",
    email: `applybot-plan-${emailCounter}@example.com`,
    resumeUploadConsent: true,
    submissionMode: options.submissionMode ?? "prep_only",
  });
  if (options.withResume !== false) {
    await createResumeForUser({
      userId: user.id,
      name: "Resume 1",
      fileName: "resume.docx",
      contentType: DOCX,
      fileBytes: Buffer.from("not really a docx"),
    });
  }
  const application = await createApplication({
    userId: user.id,
    company: `Plan Co ${emailCounter}`,
    role: "Engineer",
    jobUrl: options.jobUrl,
  });
  const outcome = await enqueueApplyJob(user.id, application.id, "user");
  if (outcome.kind !== "enqueued") throw new Error(`expected enqueued, got ${outcome.kind}`);
  return { userId: user.id, applicationId: application.id, jobId: outcome.job.id };
}

async function waitForFinished(jobId: string, timeoutMs = 60_000): Promise<ApplyJob> {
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

describe("a prep_only job runs end to end on `plan` alone", () => {
  let server: FixtureServer;

  beforeAll(async () => {
    try {
      await pool.query("SELECT 1 FROM applybot_job_plans LIMIT 0");
    } catch (err) {
      throw new Error(
        `needs a real, migrated Postgres: ${(err as Error).message}. See test/db.test.ts's header.`,
      );
    }
    server = await startFixtureServer((method, pathname) => {
      if (method !== "GET") return { body: "<!doctype html><title>Received</title>" };
      if (pathname === "/multi-page") return { body: MULTI_PAGE };
      return { body: FORM };
    });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  beforeEach(async () => {
    await truncateTestTables(pool, [
      "users",
      "applications",
      "applybot_jobs",
      "applybot_job_plans",
      "applybot_job_questions",
      "resumes",
    ]);
  });

  function worker(options: { host: string; rateLimiter?: RateLimiter }) {
    return createApplyBotWorker({
      concurrency: 1,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      abandonedAfterMs: 60_000,
      recoverySweepIntervalMs: 30_000,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      egress: { unsafeAllowedAddresses: [options.host] },
      rateLimiter: options.rateLimiter,
      // PRODUCTION'S OWN WIRING, with production's own `submit`: none.
      // scripts/applybot-worker.ts passes exactly this.
      submissionFor: createApplyBotSubmissionFor({
        deps: buildSubmissionDependencies({ fieldMapper: disabledFieldMapper }),
        async loadSubmissionMode() {
          return "prep_only";
        },
      }),
      logger: { info: () => {}, error: () => {} },
    });
  }

  function hostOf(server: FixtureServer): string {
    return new URL(server.origin).host;
  }

  it("succeeds, never reaches phase 'filling', and leaves a durable plan behind", async () => {
    const jobUrl = `${server.origin}/apply-form`;
    const { userId, jobId } = await makeUser({ jobUrl });
    const running = worker({ host: hostOf(server) });
    running.start();
    try {
      const job = await waitForFinished(jobId);

      expect(job.status).toBe("succeeded");
      // THE PROPERTY §5.0 PROMISED: nothing was filled, so the job never
      // advanced past navigating and `submit_attempted_at` is still null.
      expect(job.phase).toBe("navigating");
      expect(job.submitAttemptedAt).toBeNull();
      expect(job.error).toBeNull();

      // The deliverable (design §5.1, §7.2): a reviewable plan, stored.
      const record = await findApplyJobPlan(jobId);
      expect(record).not.toBeNull();
      const plan = record as ApplyBotPlanRecord;
      expect(plan.version).toBe(1);
      expect(plan.applyFormUrl).toBe(jobUrl);
      expect(plan.fillPermission).toMatchObject({ permitted: false, source: "submission_mode" });
      expect(plan.submitControlLabel).toBe("submit application");
      // One entry per rendered control, in form order.
      expect(plan.plan.entries.map((entry) => entry.label)).toEqual([
        "First Name *",
        "Last Name *",
        "Email *",
        "Resume *",
      ]);
      // With no layer-4 reading (the mapper is off, exactly as production
      // with no ANTHROPIC_API_KEY), the agreement rule has nothing to agree
      // with, so NOTHING fills -- the documented feature-off behaviour, and
      // the reason this test asserts the entries exist rather than that
      // they are fills.
      expect(plan.plan.entries.every((entry) => entry.action !== "fill")).toBe(true);
      expect(plan.resume).toMatchObject({ fileName: "resume.docx", contentType: DOCX });

      // The row's owner, which the composite FK makes unforgeable.
      const owner = await pool.query<{ user_id: string }>(
        "SELECT user_id FROM applybot_job_plans WHERE job_id = $1",
        [jobId],
      );
      expect(owner.rows[0].user_id).toBe(userId);

      // A `prep_only` job does NOT write question rows: §7.2 renders the
      // plan's asks as "left for you" and ends succeeded. The pause table
      // is for jobs that stopped.
      expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("pauses a multi-page application as needs_human, pre-submit, with a question and a plan", async () => {
    const jobUrl = `${server.origin}/multi-page`;
    const { userId, jobId } = await makeUser({ jobUrl });
    const running = worker({ host: hostOf(server) });
    running.start();
    try {
      const job = await waitForFinished(jobId);

      expect(job.status).toBe("needs_human");
      // §6.8: phase pre-submit and submit_attempted_at null is what makes
      // it structurally resumable.
      expect(job.phase).toBe("navigating");
      expect(job.submitAttemptedAt).toBeNull();
      expect(job.error).toMatch(/single-page/);
      expect(job.finishedAt).not.toBeNull();

      const questions: ApplyJobQuestion[] = await listApplyJobQuestions(userId, jobId);
      expect(questions).toHaveLength(1);
      expect(questions[0].questionText).toMatch(/more than one page/);
      expect(questions[0].answeredAt).toBeNull();

      // And the plan is recorded alongside, so the user sees what it DID
      // decide and not only what it got stuck on.
      const record = await findApplyJobPlan(jobId);
      expect(record?.submitControlLabel).toBeNull();
      expect(record?.plan.entries.length).toBe(4);
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("consults the per-destination-domain rate limiter before navigating, by the job's own host, and waits what it's told to (design §7.3)", async () => {
    const jobUrl = `${server.origin}/apply-form`;
    const { jobId } = await makeUser({ jobUrl });
    const calls: string[] = [];
    const DELAY_MS = 400;
    const rateLimiter: RateLimiter = {
      reserveDelayMs(host) {
        calls.push(host);
        return DELAY_MS;
      },
    };
    const startedAt = Date.now();
    const running = worker({ host: hostOf(server), rateLimiter });
    running.start();
    try {
      const job = await waitForFinished(jobId);
      expect(job.status).toBe("succeeded");
      // Called exactly once, with THIS job's hostname -- not the fixture
      // server's host:port string, the bare hostname `hostnameOf` reads,
      // same as the production wiring in worker.ts.
      expect(calls).toEqual([hostnameOf(jobUrl)]);
      // And the delay it returned was actually waited out before the
      // browser opened the page -- not just requested and ignored.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(DELAY_MS);
    } finally {
      await running.stop();
    }
  }, 120_000);
});

// ==========================================================================
// The worker's own half of design §5.5: what it does with each shape.
// ==========================================================================

describe("the worker enforces the order, and cannot fill what it was not handed", () => {
  let server: FixtureServer;

  beforeAll(async () => {
    server = await startFixtureServer(() => ({ body: FORM }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  beforeEach(async () => {
    await truncateTestTables(pool, [
      "users",
      "applications",
      "applybot_jobs",
      "applybot_job_plans",
      "applybot_job_questions",
      "resumes",
    ]);
  });

  function workerWith(
    submission: ApplyBotSubmission<null>,
    host: string,
  ): ReturnType<typeof createApplyBotWorker> {
    return createApplyBotWorker({
      concurrency: 1,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      abandonedAfterMs: 60_000,
      recoverySweepIntervalMs: 30_000,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      egress: { unsafeAllowedAddresses: [host] },
      submissionFor: async () => submission,
      logger: { info: () => {}, error: () => {} },
    });
  }

  it("does not fill even when `plan` says to, if the capability has no `fill`", async () => {
    // THE STRUCTURAL GUARANTEE, TESTED BY MAKING THE PLAN LIE. This `plan`
    // returns the outcome that permits filling -- the strongest possible
    // instruction to fill -- against a capability that has no `fill`
    // property. Nothing is called, because there is nothing to call. A
    // no-op `fill` would pass a weaker version of this test; an absent one
    // is what design §5.5 asks for.
    const jobUrl = `${server.origin}/apply-form`;
    const { jobId } = await makeUser({ jobUrl });
    const planOnly: ApplyBotSubmission<null> = {
      async plan(): Promise<ApplyBotPlanOutcome<null>> {
        return { kind: "fill", prepared: null };
      },
    };
    const running = workerWith(planOnly, new URL(server.origin).host);
    running.start();
    try {
      const job = await waitForFinished(jobId);
      expect(job.status).toBe("succeeded");
      // markApplyJobFilling is reachable ONLY through the `"fill" in step`
      // branch, so the phase is the observable proof that it was not taken.
      expect(job.phase).toBe("navigating");
      expect(job.submitAttemptedAt).toBeNull();
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("commits each phase BEFORE the step that needs it, in order", async () => {
    const jobUrl = `${server.origin}/apply-form`;
    const { jobId } = await makeUser({ jobUrl, submissionMode: "submit_on_behalf" });
    const phasesSeen: string[] = [];
    const recordPhase = async (): Promise<void> => {
      const job = await findApplyJob(jobId);
      phasesSeen.push(`${job?.status}/${job?.phase}`);
    };
    const full: ApplyBotSubmission<null> = {
      async plan(): Promise<ApplyBotPlanOutcome<null>> {
        await recordPhase();
        return { kind: "fill", prepared: null };
      },
      async fill(): Promise<ApplyBotFillOutcome> {
        await recordPhase();
        return { kind: "filled" };
      },
      async submit(): Promise<void> {
        await recordPhase();
      },
    };
    const running = workerWith(full, new URL(server.origin).host);
    running.start();
    try {
      const job = await waitForFinished(jobId);
      expect(job.status).toBe("succeeded");
      expect(job.phase).toBe("submitted");
      // `plan` runs in `navigating`, `fill` in `filling`, `submit` in
      // `submitting` -- each committed before the step it names, which is
      // the ordering ticket c71be74 built and this ticket extended by one
      // step. Reverse any pair and this list changes.
      expect(phasesSeen).toEqual(["running/navigating", "running/filling", "running/submitting"]);
      expect(job.submitAttemptedAt).not.toBeNull();
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("turns a read-back mismatch from `fill` into a failed job, pre-submit, with the control named", async () => {
    // Design §5.1 step 8: "Any mismatch -> stop, pre-submit, with the plan
    // and the mismatch recorded." The STOP is a thrown error, so the path
    // it takes to the row is `execute`'s generic catch and
    // recordApplyJobError's phase-decides-status SQL -- which nothing
    // asserted until this test. `failed` and not `needs_human` is the
    // point: a mismatch is not a question the user can answer, and the job
    // never crossed the boundary.
    const jobUrl = `${server.origin}/apply-form`;
    const { userId, jobId } = await makeUser({ jobUrl, submissionMode: "submit_on_behalf" });
    let submitted = false;
    const mismatching: ApplyBotSubmission<null> = {
      async plan(): Promise<ApplyBotPlanOutcome<null>> {
        return { kind: "fill", prepared: null };
      },
      async fill(): Promise<ApplyBotFillOutcome> {
        throw new ReadBackMismatchError(
          "ctl-3",
          "Email *",
          "the box holds 3 character(s) and ApplyBot typed 24",
        );
      },
      async submit(): Promise<void> {
        submitted = true;
      },
    };
    const running = workerWith(mismatching, new URL(server.origin).host);
    running.start();
    try {
      const job = await waitForFinished(jobId);
      expect(job.status).toBe("failed");
      expect(job.phase).toBe("filling");
      expect(job.submitAttemptedAt).toBeNull();
      expect(submitted).toBe(false);
      // The row carries the control's own label, so a human can see WHICH
      // question went wrong...
      expect(job.error).toContain("Email *");
      expect(job.error).toMatch(/stopped before submitting/);
      // ...and carries no stored VALUE, because `applybot_jobs.error` is a
      // human sentence column and not a PII store.
      expect(job.error).not.toContain("@example.com");
      // Nothing was asked of the user, so nothing blocks a re-queue: a
      // mismatch is ours to fix, not theirs to answer.
      expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("turns a pause from `fill` into needs_human, pre-submit, without ever submitting", async () => {
    const jobUrl = `${server.origin}/apply-form`;
    const { userId, jobId } = await makeUser({ jobUrl, submissionMode: "submit_on_behalf" });
    let submitted = false;
    const pausing: ApplyBotSubmission<null> = {
      async plan(): Promise<ApplyBotPlanOutcome<null>> {
        return { kind: "fill", prepared: null };
      },
      async fill(): Promise<ApplyBotFillOutcome> {
        return {
          kind: "pause",
          summary: "ApplyBot needs one answer before it can fill this application in.",
          questions: [
            { questionText: "How did you hear about us?", controlKind: "text", kind: "field" },
          ],
        };
      },
      async submit(): Promise<void> {
        submitted = true;
      },
    };
    const running = workerWith(pausing, new URL(server.origin).host);
    running.start();
    try {
      const job = await waitForFinished(jobId);
      expect(job.status).toBe("needs_human");
      // The phase is kept where the pause happened, and it is pre-submit,
      // which is exactly what makes the job resumable (§5.3, §6.8).
      expect(job.phase).toBe("filling");
      expect(job.submitAttemptedAt).toBeNull();
      expect(submitted).toBe(false);
      const questions = await listApplyJobQuestions(userId, jobId);
      expect(questions.map((question) => question.questionText)).toEqual([
        "How did you hear about us?",
      ]);
    } finally {
      await running.stop();
    }
  }, 120_000);
});

// ==========================================================================
// The one promise in this ticket that a comment cannot keep.
// ==========================================================================

describe("the production dependency reads the posting's stored salary range", () => {
  // LAST BLOCK IN THE FILE, so this is where the pool is closed: an
  // `afterAll` runs when its own describe finishes, not when the file does,
  // so closing it in an earlier block would pull the connection out from
  // under this one.
  afterAll(async () => {
    await closePool();
  });

  beforeEach(async () => {
    await truncateTestTables(pool, ["users", "applications", "application_postings"]);
  });

  /**
   * WHY THIS TEST LOOKS SO SMALL AND IS NOT OPTIONAL.
   *
   * `buildSubmissionDependencies`'s `postedSalaryRange` used to be a
   * documented constant `null`, because nothing stored a posting's pay
   * range -- so all three of design §4.4's range-relative answers were
   * unreachable and `buildFillPlan` answered `salary_no_posting_range`
   * every time. Ticket `13990ad` added the storage and the query; this
   * dependency is the join between them.
   *
   * Until `13990ad` merged, the guard that stood here was conditional: it
   * failed the moment `src/db/queries.ts` could read a range while this
   * dependency still returned null. It did exactly that, which is why the
   * wiring above exists -- and it is now REPLACED rather than deleted,
   * because deleting it would leave the join itself unpinned, which is how
   * this whole class of gap started. `13990ad`'s own end-to-end test covers
   * the storage and `buildFillPlan`; nothing else covers the one line
   * between them.
   */
  it("returns the stored range for THIS application, and null for an application with none", async () => {
    const user = await createUser("applybot-salary-dep@example.com");
    const withRange = await createApplication({
      userId: user.id,
      company: "Range Co",
      role: "Engineer",
      jobUrl: "https://example.invalid/with-range",
    });
    const withoutRange = await createApplication({
      userId: user.id,
      company: "No Range Co",
      role: "Engineer",
      jobUrl: "https://example.invalid/no-range",
    });
    // Written with SQL on purpose: the writer is private to queries.ts and
    // `13990ad` owns testing it. What this test is about is whether the
    // ApplyBot dependency READS what is there.
    await pool.query(
      `INSERT INTO application_postings
         (application_id, description, salary_range_min, salary_range_max, salary_range_currency)
       VALUES ($1, 'A posting', 150000, 190000, 'USD')`,
      [withRange.id],
    );
    await pool.query(
      "INSERT INTO application_postings (application_id, description) VALUES ($1, 'A posting')",
      [withoutRange.id],
    );

    const deps = buildSubmissionDependencies({ fieldMapper: disabledFieldMapper });

    expect(await deps.postedSalaryRange(withRange.id)).toEqual({
      minUsd: 150_000,
      maxUsd: 190_000,
    });
    // The other half of the same assertion: a dependency that returned a
    // constant range would pass the first expectation and fail this one,
    // and the constant `null` it used to be would do the reverse.
    expect(await deps.postedSalaryRange(withoutRange.id)).toBeNull();
  });
});
