import type { ApplyBotPlanRecord } from "@friendly-job-finder/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { DomainRateLimiter } from "../src/applybot/ats/rate-limit.js";
import type { AtsAdapter } from "../src/applybot/ats/types.js";
import { type FieldMapper, disabledFieldMapper } from "../src/applybot/fields/mapper.js";
import { claimStructuralAll } from "../src/applybot/fields/structural.js";
import {
  type ApplyJob,
  RESUME_CHOICE_QUESTION_TEXT,
  answerApplyJobQuestions,
  enqueueApplyJob,
  findApplyJob,
  listApplyJobQuestions,
  resumeApplyJob,
} from "../src/applybot/jobs.js";
import {
  buildSubmissionDependencies,
  createApplyBotSubmissionFor,
} from "../src/applybot/submission/index.js";
import { findApplyJobPlan } from "../src/applybot/submission/store.js";
import { createSubmitStep } from "../src/applybot/submission/submit.js";
import type { ApplyBotPlanOutcome, PreparedApplication } from "../src/applybot/submission/types.js";
import { TAILORED_RESUME_OPTION_VALUE_PREFIX } from "../src/applybot/submission/types.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createApplication,
  createResumeForUser,
  createUser,
  insertCurrentTailoredResume,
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
// TICKET `a15cda7`: THE TAILORED RESUME IS ATTACHABLE, AND THE OPTION SHE IS
// MOST LIKELY TO PICK NO LONGER FAILS THE JOB.
//
// WHAT WAS BROKEN, as the user met it. An application with a current tailored
// resume ALWAYS asks which file to send (`chooseResume`), the tailored one is
// offered FIRST and may carry the recommendation -- and choosing it reached
// `attachResume`, which refused by name. `fill` applies entries in INVENTORY
// ORDER and the resume control is rarely first, so the refusal landed AFTER
// the user's real name, email and every other resolved answer had been typed
// into the employer's live form, which the job then abandoned. Nothing was
// submitted; a real employer still received a half-filled attempt carrying
// her personal data.
//
// WHAT THIS FILE PINS, and the first of the three is the one the ticket is
// for:
//
//   1. END TO END: a job whose answered resume is the TAILORED one attaches
//      that file and crosses the submit boundary -- asserted off the wire,
//      from the employer fixture's own record of the multipart body, not
//      from the plan or from a stubbed dependency.
//   2. THE BASE PATH IS UNCHANGED. The common case, and the regression a
//      careless id-space change causes.
//   3. THE TWO ID SPACES STAY DISTINGUISHABLE, in BOTH directions: a bare
//      `tailored_resumes.id` resolves to nothing (it is not a `resumes.id`),
//      and a `tailored:`-prefixed `resumes.id` resolves to nothing either (the
//      prefix is a route to the other table, not a decoration to strip).
//
// REAL POSTGRES throughout, and a REAL WORKER + REAL CHROMIUM for (1), for the
// reason test/applybot-answered-resume.test.ts gives: the criterion is about
// what an employer's server received, and nothing short of a browser driving
// the real form can produce that.
//
// THE DECLARED SUBMIT MATCHER IS SUBSTITUTED in the end-to-end test, exactly
// as test/applybot-submit-worker.test.ts substitutes it and for the same
// reason: a localhost fixture resolves to the GENERIC adapter, whose submit
// endpoint is `uncalibrated`, and `decideSubmitVerdict` can never return a
// positive verdict for one of those. Without the substitution the POST still
// happens but the row ends `needs_human`, which would make "reaches the submit
// boundary" a weaker claim than it should be.
//
// PRIVACY: every byte, name, file name, company and role below is invented
// here. Nothing came from a real resume, a real posting or a real form, and
// nothing is read out of Nicole's own rows -- these users are created by this
// file and truncated between tests.
// --------------------------------------------------------------------------

const pool = getPool();

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * INVENTED BYTES, AND DELIBERATELY OF DIFFERENT LENGTHS.
 *
 * The employer fixture records an uploaded part as
 * `{ filename, contentType, size }`, so a test that only asserted "a file
 * arrived" would pass just as happily on the BASE resume. The lengths differ
 * so `size` discriminates which document was sent even if both file names
 * were somehow equal.
 */
const BASE_RESUME_BYTES = Buffer.from("PK invented base resume fixture bytes");
const TAILORED_RESUME_BYTES = Buffer.from(
  "PK invented TAILORED resume fixture bytes, deliberately a different length from the base one",
);

/**
 * Every control answerable from stored preferences, plus a file input.
 *
 * `enctype="multipart/form-data"` IS LOAD-BEARING AND WAS MISSING AT FIRST,
 * which is worth recording because the failure was silent in the direction
 * that matters: a form with a file input and NO enctype defaults to
 * `application/x-www-form-urlencoded`, and in that encoding a browser sends
 * a file input's NAME as a plain string and no bytes at all. So the POST
 * still arrived, still carried `resume: "invented-tailored.docx"`, and a
 * test asserting only the file name would have passed while proving nothing
 * about the document. Every real ATS form measured for this project posts
 * multipart; this fixture now does too, and the assertion is on the part's
 * SIZE as well as its name.
 */
function form(action: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Apply</title></head>
<body><form id="application-form" method="POST" enctype="multipart/form-data" action="${action}">
  <div class="field"><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required></div>
  <div class="field"><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required></div>
  <div class="field"><label for="email">Email *</label><input id="email" name="email" type="email" required></div>
  <div class="field"><label for="resume">Resume *</label><input id="resume" name="resume" type="file" required></div>
  <button type="submit">Submit application</button>
</form></body></html>`;
}

function route(method: string, pathname: string): FixtureRoute {
  if (method === "GET") {
    return pathname === "/apply-form"
      ? { body: form("/submit/apply-form") }
      : { status: 404, contentType: "text/plain", body: "not found" };
  }
  return { body: "<!doctype html><title>Thanks</title><p>Thanks for applying.</p>" };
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

interface Fixture {
  userId: string;
  applicationId: string;
  jobId: string;
  baseResumeId: string;
  tailoredResumeId: string;
}

/**
 * One user, one base resume, one application with a CURRENT tailored attempt
 * against that resume, and one queued job.
 *
 * `submissionMode` is a parameter because the end-to-end test needs
 * `submit_on_behalf` and the loader tests do not care; `jobUrl` likewise, so
 * the pure-loader tests do not have to stand up a server they never visit.
 */
async function makeFixture(options: {
  jobUrl: string;
  submissionMode?: "prep_only" | "submit_on_behalf";
}): Promise<Fixture> {
  emailCounter++;
  const email = `applybot-tailored-attach-${emailCounter}@example.com`;
  const user = await createUser(email);
  await upsertApplicationPreferences(user.id, {
    ...DEFAULT_APPLICATION_PREFERENCES,
    firstName: "Invented",
    lastName: "Fixture",
    email,
    // Without consent the plan answers `resume_consent_withheld` and no
    // attachment is ever planned, which would make every assertion below
    // vacuous.
    resumeUploadConsent: true,
    submissionMode: options.submissionMode ?? "submit_on_behalf",
  });
  const base = await createResumeForUser({
    userId: user.id,
    name: "Invented Base",
    fileName: "invented-base.docx",
    contentType: DOCX,
    fileBytes: BASE_RESUME_BYTES,
  });
  const application = await createApplication({
    userId: user.id,
    company: `Tailored Attach Co ${emailCounter}`,
    role: "Engineer",
    jobUrl: options.jobUrl,
  });
  const tailored = await insertCurrentTailoredResume({
    userId: user.id,
    applicationId: application.id,
    resumeId: base.id,
    origin: "generated",
    fileName: "invented-tailored.docx",
    contentType: DOCX,
    fileBytes: TAILORED_RESUME_BYTES,
    approvedChanges: null,
    offeredEditsCeilingScore: null,
  });
  if (tailored === null) throw new Error("fixture: insertCurrentTailoredResume returned null");
  const outcome = await enqueueApplyJob(user.id, application.id, "user");
  if (outcome.kind !== "enqueued") throw new Error(`expected enqueued, got ${outcome.kind}`);
  return {
    userId: user.id,
    applicationId: application.id,
    jobId: outcome.job.id,
    baseResumeId: base.id,
    tailoredResumeId: tailored.id,
  };
}

async function waitForStatus(
  jobId: string,
  status: ApplyJob["status"],
  timeoutMs = 90_000,
): Promise<ApplyJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await findApplyJob(jobId);
    if (job && job.status === status) return job;
    if (Date.now() > deadline) {
      throw new Error(
        `job ${jobId} is ${job?.status}/${job?.phase} after ${timeoutMs}ms, wanted ${status}; error=${job?.error}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ==========================================================================
// 1. `loadResumeFile`, through PRODUCTION's own dependencies, against real
//    rows. The id-space half of the ticket, with no browser in it.
// ==========================================================================

describe("loadResumeFile resolves BOTH id spaces, and keeps them apart", () => {
  beforeAll(async () => {
    try {
      await pool.query("SELECT file_bytes FROM tailored_resumes LIMIT 0");
    } catch (err) {
      throw new Error(
        `needs a real, migrated Postgres: ${(err as Error).message}. See test/db.test.ts's header.`,
      );
    }
  }, 60_000);

  // NO `closePool()` HERE, and it is not an omission: the two describe
  // blocks in this file share one module-level pool, a describe's `afterAll`
  // runs before the NEXT describe's tests, and closing it here made every
  // test in the second block fail with "Cannot use a pool after calling end
  // on the pool" -- which surfaced as this file's own "needs a migrated
  // Postgres" message and read exactly like a broken environment. The close
  // lives in the LAST block.

  beforeEach(async () => {
    await truncateTestTables(pool, [
      "users",
      "applications",
      "applybot_jobs",
      "applybot_job_plans",
      "applybot_job_questions",
      "resumes",
      "tailored_resumes",
    ]);
  });

  /** Production's wiring. The mapper is irrelevant to this dependency. */
  function loader() {
    return buildSubmissionDependencies({ fieldMapper: disabledFieldMapper }).loadResumeFile;
  }

  it("THE TICKET: a `tailored:`-prefixed id loads the TAILORED row's bytes, name and content type", async () => {
    const fixture = await makeFixture({ jobUrl: "https://example.invalid/apply" });
    const file = await loader()(
      { userId: fixture.userId, applicationId: fixture.applicationId },
      `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${fixture.tailoredResumeId}`,
    );

    // ON MAIN THIS IS NULL AT BEST: `findResumeFileForUser` is the only
    // lookup there was, and a `tailored_resumes.id` is not in that table.
    expect(file).not.toBeNull();
    expect(file?.fileName).toBe("invented-tailored.docx");
    expect(file?.contentType).toBe(DOCX);
    // THE BYTES, COMPARED EXACTLY, and against the TAILORED buffer -- a
    // loader that resolved the base resume instead would satisfy every
    // other assertion in this test but this one.
    expect(file?.bytes.equals(TAILORED_RESUME_BYTES)).toBe(true);
    expect(file?.bytes.equals(BASE_RESUME_BYTES)).toBe(false);
  });

  it("a BASE resume id behaves exactly as it did before -- the common path", async () => {
    const fixture = await makeFixture({ jobUrl: "https://example.invalid/apply" });
    const file = await loader()(
      { userId: fixture.userId, applicationId: fixture.applicationId },
      fixture.baseResumeId,
    );

    expect(file).not.toBeNull();
    expect(file?.fileName).toBe("invented-base.docx");
    expect(file?.contentType).toBe(DOCX);
    expect(file?.bytes.equals(BASE_RESUME_BYTES)).toBe(true);
  });

  it("a BARE `tailored_resumes.id` resolves to NOTHING -- it is not mistakable for a `resumes.id`", async () => {
    // HALF ONE of the prefix's job. Both id spaces are uuids, so without the
    // marker a reader cannot tell which table to look in; with it, a consumer
    // that has not been taught about tailored resumes misses visibly rather
    // than resolving something plausible. Asserting NULL here is asserting
    // that the loader has not been "helpfully" widened to search both tables
    // for any id it is handed, which would erase the distinction while making
    // every other test in this file pass.
    const fixture = await makeFixture({ jobUrl: "https://example.invalid/apply" });
    const file = await loader()(
      { userId: fixture.userId, applicationId: fixture.applicationId },
      fixture.tailoredResumeId,
    );
    expect(file).toBeNull();
  });

  it("a `tailored:`-prefixed BASE resume id resolves to NOTHING -- the prefix is a route, not a decoration", async () => {
    // HALF TWO, and it is the one that catches the tempting wrong fix: strip
    // the prefix, hand the remainder to the resumes table, call it done.
    // That would return the base resume's bytes here. It returns null,
    // because the remainder is looked up in `tailored_resumes` and this id is
    // not a row in it.
    const fixture = await makeFixture({ jobUrl: "https://example.invalid/apply" });
    const file = await loader()(
      { userId: fixture.userId, applicationId: fixture.applicationId },
      `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${fixture.baseResumeId}`,
    );
    expect(file).toBeNull();
  });

  it("will not hand one user's tailored file to another user, or to another application", async () => {
    // The security property of the whole `tailored_resumes` section of
    // db/queries.ts: the table has no `user_id` of its own, so a query that
    // forgot the `applications` join would serve another user's resume bytes.
    // The APPLICATION half is narrower and specific to this table -- a
    // tailored resume's text names the employer it was written for, so
    // sending one to a different employer's form is a product harm even
    // within one user's own documents.
    const mine = await makeFixture({ jobUrl: "https://example.invalid/apply" });
    const theirs = await makeFixture({ jobUrl: "https://example.invalid/apply" });
    const prefixed = `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${theirs.tailoredResumeId}`;

    // Another user's row, asked for with my own ids.
    expect(
      await loader()({ userId: mine.userId, applicationId: mine.applicationId }, prefixed),
    ).toBeNull();
    // Their row, their application, but MY user id.
    expect(
      await loader()({ userId: mine.userId, applicationId: theirs.applicationId }, prefixed),
    ).toBeNull();
    // Their user id, but MY application: the row is theirs and so is the
    // user, and it still must not resolve against an application it was not
    // written for.
    expect(
      await loader()({ userId: theirs.userId, applicationId: mine.applicationId }, prefixed),
    ).toBeNull();
    // The control: their own ids DO resolve it, so the four nulls above are
    // the scoping working and not a fixture that never existed.
    expect(
      await loader()({ userId: theirs.userId, applicationId: theirs.applicationId }, prefixed),
    ).not.toBeNull();
  });
});

// ==========================================================================
// 2. END TO END: pause on the resume question, answer it with the TAILORED
//    option, resume, and watch the file reach the employer.
// ==========================================================================

describe("a job whose answered resume is the TAILORED one attaches it and submits", () => {
  let server: FixtureServer;
  let running: ReturnType<typeof createApplyBotWorker> | null = null;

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
      "resumes",
      "tailored_resumes",
    ]);
  });

  afterEach(async () => {
    const worker = running;
    running = null;
    await worker?.stop();
  });

  /** `automate`, for this file only. The shipped table is untouched. */
  const permissive = () => ({ policy: "automate" as const, reason: "test-only override" });

  /** See this file's header: the generic adapter is `uncalibrated`. */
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

  function startWorker(): void {
    // PRODUCTION'S OWN DEPENDENCIES, and that is the point of this test:
    // `chooseResume` and `loadResumeFile` are the two the ticket is about and
    // neither is substituted. Only the layer-4 mapper (an Anthropic call) and
    // the destination policy are.
    const deps = buildSubmissionDependencies({ fieldMapper: agreeingMapper() });
    const build = createApplyBotSubmissionFor({
      deps,
      submit: createSubmitStep({ deps, observationTimeoutMs: 10_000 }),
      destinationPolicy: permissive,
      async loadSubmissionMode() {
        return "submit_on_behalf";
      },
    });
    running = createApplyBotWorker({
      concurrency: 1,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      abandonedAfterMs: 60_000,
      recoverySweepIntervalMs: 30_000,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      egress: { unsafeAllowedAddresses: [new URL(server.origin).host] },
      // Production's real limiter spaces two passes against one host ~20s
      // apart, which is politeness rather than this file's subject
      // (test/applybot-rate-limit.test.ts owns that rule).
      rateLimiter: new DomainRateLimiter({ minIntervalMs: 0 }),
      // SEE `pressSubmit` BELOW: since ticket 35b79cd a real fill HOLDS
      // the page, and the worker will not hold one nothing can show. This
      // test is the viewer -- it presses through `worker.heldSessions`.
      heldSessionsViewable: () => true,
      async submissionFor(job) {
        const capability = await build(job);
        if (!("fill" in capability)) return capability;
        const inner = capability.plan;
        return {
          ...capability,
          async plan(page: Parameters<typeof inner>[0], planJob: Parameters<typeof inner>[1]) {
            const outcome = (await inner(
              page,
              planJob,
            )) as ApplyBotPlanOutcome<PreparedApplication>;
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
      },
      logger: { info: () => {}, error: () => {} },
    });
    running.start();
  }

  /**
   * WAITS FOR THE FILLED PAGE TO BE HELD, THEN PRESSES SUBMIT (ticket
   * 35b79cd). Since step 3, `fill` ends by HOLDING the page open for the
   * user -- so a test that waited for `succeeded` without pressing would
   * watch the hold expire and the row end `failed`, which is the feature
   * working and not a regression. The press goes through the worker's own
   * registry here; the HTTP path with her session cookie is
   * test/applybot-held-session-submit.test.ts's subject.
   */
  async function pressSubmitWhenHeld(jobId: string, timeoutMs = 120_000): Promise<void> {
    const worker = running;
    if (worker === null) throw new Error("no worker is running");
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const session = worker.heldSessions.get(jobId);
      if (session !== undefined) {
        const outcome = await session.read.submitOnUserRequest();
        expect(outcome).toEqual({ kind: "submitted" });
        return;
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

  it("THE WHOLE TICKET: she picks the tailored file, and THAT file reaches the employer across the boundary", async () => {
    const jobUrl = `${server.origin}/apply-form`;
    const fixture = await makeFixture({ jobUrl, submissionMode: "submit_on_behalf" });
    const tailoredValue = `${TAILORED_RESUME_OPTION_VALUE_PREFIX}${fixture.tailoredResumeId}`;
    const before = server.requestsTo("POST", "/submit/apply-form").length;
    startWorker();

    // ---- Pass one: ApplyBot stops and asks which resume to send, and the
    // tailored option is FIRST (submission/index.ts's display order). Nothing
    // has been typed -- the pause is `plan`'s, before `fill` exists.
    const paused = await waitForStatus(fixture.jobId, "needs_human");
    expect(paused.submitAttemptedAt).toBeNull();
    expect(server.requestsTo("POST", "/submit/apply-form").length - before).toBe(0);
    const asked = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(asked).toHaveLength(1);
    expect(asked[0].questionText).toBe(RESUME_CHOICE_QUESTION_TEXT);
    expect((asked[0].options ?? []).map((option) => option.value)).toEqual([
      tailoredValue,
      fixture.baseResumeId,
    ]);

    // ---- She picks it. ON MAIN THIS IS THE DEAD END: the job re-plans,
    // consumes the answer, types her name and email into the employer's form,
    // reaches the resume control and throws
    // "ApplyBot cannot attach a resume tailored for this job yet".
    expect(
      await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
        { questionId: asked[0].id, answer: tailoredValue, saveForFutureApplications: false },
      ]),
    ).toBe(1);
    expect((await resumeApplyJob(fixture.userId, fixture.jobId)).kind).toBe("resumed");

    // ---- Pass two: it fills, attaches, HOLDS the page open -- and her
    // press is what crosses the boundary (ticket 35b79cd).
    await pressSubmitWhenHeld(fixture.jobId);
    const finished = await waitForStatus(fixture.jobId, "succeeded", 120_000);
    expect(finished.error).toBeNull();
    // THE BOUNDARY, NOT MERELY THE FILL: phase `submitted` is what `submit`
    // writes after a positive verdict, and `submit_attempted_at` is the
    // write-once trigger's own record that the irreversible step ran.
    expect(finished.phase).toBe("submitted");
    expect(finished.submitAttemptedAt).not.toBeNull();

    // ---- AND THE FILE THE EMPLOYER ACTUALLY RECEIVED. Off the wire, from
    // the fixture's own parse of the multipart body -- not from the plan,
    // which is ApplyBot's own account of what it meant to do.
    const posts = server.requestsTo("POST", "/submit/apply-form");
    expect(posts.length - before).toBe(1);
    const sent = posts[posts.length - 1];
    expect(sent.bodyParseError).toBeNull();
    expect(sent.fields.resume).toEqual({
      filename: "invented-tailored.docx",
      contentType: DOCX,
      // The two fixtures' lengths differ, so this is what makes the
      // assertion about WHICH document arrived rather than merely that one
      // did. The base resume would be BASE_RESUME_BYTES.length here.
      size: TAILORED_RESUME_BYTES.length,
    });
    expect(TAILORED_RESUME_BYTES.length).not.toBe(BASE_RESUME_BYTES.length);
    // Her other answers arrived in the same request, which is what makes
    // this a submitted application rather than a lone file upload.
    expect(sent.fields.first_name).toBe("Invented");
    expect(sent.fields.email).toBe(`applybot-tailored-attach-${emailCounter}@example.com`);

    // The recorded plan names the file it sent, prefix intact: the two id
    // spaces are still distinguishable in the durable record.
    const record = (await findApplyJobPlan(fixture.jobId)) as ApplyBotPlanRecord;
    expect(record.resume?.resumeId).toBe(tailoredValue);
    expect(record.resume?.fileName).toBe("invented-tailored.docx");
  }, 240_000);

  it("and a BASE answer still sends the base file -- the regression an id-space change causes", async () => {
    const jobUrl = `${server.origin}/apply-form`;
    const fixture = await makeFixture({ jobUrl, submissionMode: "submit_on_behalf" });
    const before = server.requestsTo("POST", "/submit/apply-form").length;
    startWorker();

    const paused = await waitForStatus(fixture.jobId, "needs_human");
    expect(paused.submitAttemptedAt).toBeNull();
    const asked = await listApplyJobQuestions(fixture.userId, fixture.jobId);
    expect(asked).toHaveLength(1);
    // SHE PICKS THE SECOND OPTION, which is also the non-tailored one: an
    // implementation that quietly sent the tailored file whenever one exists
    // would pass a test that answered the first option.
    const chosen = (asked[0].options ?? [])[1];
    expect(chosen.value).toBe(fixture.baseResumeId);
    expect(
      await answerApplyJobQuestions(fixture.userId, fixture.jobId, [
        { questionId: asked[0].id, answer: chosen.value, saveForFutureApplications: false },
      ]),
    ).toBe(1);
    expect((await resumeApplyJob(fixture.userId, fixture.jobId)).kind).toBe("resumed");

    await pressSubmitWhenHeld(fixture.jobId);
    const finished = await waitForStatus(fixture.jobId, "succeeded", 120_000);
    expect(finished.error).toBeNull();
    expect(finished.phase).toBe("submitted");

    const posts = server.requestsTo("POST", "/submit/apply-form");
    expect(posts.length - before).toBe(1);
    expect(posts[posts.length - 1].fields.resume).toEqual({
      filename: "invented-base.docx",
      contentType: DOCX,
      size: BASE_RESUME_BYTES.length,
    });
  }, 240_000);
});
