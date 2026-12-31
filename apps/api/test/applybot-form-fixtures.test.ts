import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type Page, chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KNOWN_CAPTCHA_HOSTS } from "../scripts/applybot-fixture-sanitize.js";
import { DomainRateLimiter } from "../src/applybot/ats/rate-limit.js";
import { assertNavigableUrl } from "../src/applybot/browser-job.js";
import { type ApplyJob, enqueueApplyJob, findApplyJob } from "../src/applybot/jobs.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
import {
  type ApplyBotFormFixtureServer,
  CAPTURED_FORMS,
  type CapturedFormName,
  EDGE_CASE_FORMS,
  SUBMIT_TIMEOUT_HANG_MS,
  startApplyBotFormFixtureServer,
} from "./helpers/applybot-form-fixture.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";
import { isFixtureFileField } from "./helpers/recording-http-server.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket 7fa9495 (ApplyBot epic 7dfa30b child #1, docs/applybot-form-filling.md
// §9): the fixtures this ticket ships are only worth having if they prove
// three things, which is exactly what the ticket's acceptance criteria ask
// for and what the four describe blocks below check, in order:
//
//   1. The REAL worker, through the EXISTING test-only egress seam, can
//      load a captured form -- not a claim, a test (first block).
//   2. Every committed fixture (captured AND hand-written) is reachable
//      and serves the specific structure it claims to (second block).
//   3. The three captured forms are actually sanitised: no script, no
//      iframe, no named captcha vendor host, no employer name (third
//      block) -- checked by reading the COMMITTED FILES directly, not by
//      re-running the sanitizer against them.
//   4. The fixture server's recording is exact: a real submit through a
//      real captured form (Lever, chosen because its visible submit
//      button is a decoy -- design §2.1/§6.3's load-bearing detail) is
//      recorded field by field, and the request COUNT is exact (fourth
//      block) -- the thing every later double-submit test will build on.
//
// This ticket builds no product code: the worker test below passes no
// `submission` to createApplyBotWorker, exactly like
// test/applybot.test.ts's own worker tests, so the job only navigates and
// records -- nothing here fills or submits through ApplyBot's own code,
// because that code does not exist yet (children #2/#4/#5).
// --------------------------------------------------------------------------

const API_DIR = new URL("..", import.meta.url).pathname;
const FIXTURES_DIR = path.join(API_DIR, "test/fixtures/applybot-forms");
const pool = getPool();

let emailCounter = 0;
async function makeUserWithApplication(
  jobUrl: string,
): Promise<{ userId: string; applicationId: string }> {
  emailCounter++;
  const user = await createUser(`applybot-fixture-${emailCounter}@example.com`);
  const app = await createApplication({
    userId: user.id,
    company: `Fixture Co ${emailCounter}`,
    role: "Engineer",
    jobUrl,
  });
  return { userId: user.id, applicationId: app.id };
}

async function enqueuedJob(userId: string, applicationId: string): Promise<ApplyJob> {
  const outcome = await enqueueApplyJob(userId, applicationId, "user");
  if (outcome.kind !== "enqueued") throw new Error(`expected enqueued, got ${outcome.kind}`);
  return outcome.job;
}

async function waitForFinished(jobId: string, timeoutMs = 30_000): Promise<ApplyJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await findApplyJob(jobId);
    if (job && (job.status === "succeeded" || job.status === "failed")) return job;
    if (Date.now() > deadline)
      throw new Error(`job ${jobId} still ${job?.status} after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("ApplyBot form fixtures: a real worker loads a captured form through the existing egress seam", () => {
  let server: ApplyBotFormFixtureServer;

  beforeAll(async () => {
    try {
      await pool.query("SELECT 1 FROM applybot_jobs LIMIT 0");
    } catch (err) {
      throw new Error(
        `needs a real, migrated Postgres: ${(err as Error).message}. See test/db.test.ts's header.`,
      );
    }
    server = await startApplyBotFormFixtureServer();
  });

  afterAll(async () => {
    await server?.close();
    await closePool();
  });

  beforeEach(async () => {
    await truncateTestTables(pool, ["users", "applications", "applybot_jobs"]);
  });

  it("assertNavigableUrl accepts the fixture server's own http:// origin, unmodified by this ticket", () => {
    expect(assertNavigableUrl(server.urlFor(CAPTURED_FORMS.lever)).href).toContain("127.0.0.1");
  });

  it("loads the captured Lever form end to end: enqueue -> claim -> navigate through the egress seam -> succeeded", async () => {
    const jobUrl = server.urlFor(CAPTURED_FORMS.lever);
    const { userId, applicationId } = await makeUserWithApplication(jobUrl);
    const job = await enqueuedJob(userId, applicationId);

    const worker = createApplyBotWorker({
      concurrency: 1,
      pollIntervalMs: 25,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      logger: { info: () => {}, error: () => {} },
      // THE existing test-only seam (EgressPolicyOptions.unsafeAllowedAddresses,
      // via BrowserJobOptions.egress, via ApplyBotWorkerOptions.egress --
      // see src/applybot/egress.ts). Nothing widens it; this is the exact
      // pattern test/applybot.test.ts already uses.
      egress: { unsafeAllowedAddresses: [new URL(server.origin).host] },
    });
    try {
      worker.start();
      const done = await waitForFinished(job.id);
      expect(done.error).toBeNull();
      expect(done.status).toBe("succeeded");
      expect(done.result?.httpStatus).toBe(200);
      expect(done.result?.finalUrl).toBe(jobUrl);
      // The sanitized title survives navigation unmodified -- proof this
      // is really the captured, sanitized fixture, not an empty page.
      expect(done.result?.pageTitle).toBe(
        "ExampleCo - Senior Technical Program Manager (4pm - 12am IST shift)",
      );
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("the same seam loads the captured Greenhouse and Ashby forms too", async () => {
    const ghUrl = server.urlFor(CAPTURED_FORMS.greenhouse);
    const ashbyUrl = server.urlFor(CAPTURED_FORMS.ashby);
    const gh = await makeUserWithApplication(ghUrl);
    const ashby = await makeUserWithApplication(ashbyUrl);
    const ghJob = await enqueuedJob(gh.userId, gh.applicationId);
    const ashbyJob = await enqueuedJob(ashby.userId, ashby.applicationId);

    const worker = createApplyBotWorker({
      concurrency: 2,
      pollIntervalMs: 25,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      logger: { info: () => {}, error: () => {} },
      egress: { unsafeAllowedAddresses: [new URL(server.origin).host] },
      // Both jobs share this fixture server's host on purpose -- that is
      // not what this test is about, so the real default per-host spacing
      // (design §7.3) is off here. See applybot-rate-limit.test.ts and
      // applybot-plan-worker.test.ts for its own coverage.
      rateLimiter: new DomainRateLimiter({ minIntervalMs: 0 }),
    });
    try {
      worker.start();
      const [ghDone, ashbyDone] = await Promise.all([
        waitForFinished(ghJob.id),
        waitForFinished(ashbyJob.id),
      ]);
      expect(ghDone.status).toBe("succeeded");
      expect(ghDone.result?.pageTitle).toBe(
        "Job Application for Account Executive, Commercial at ExampleCo",
      );
      expect(ashbyDone.status).toBe("succeeded");
      expect(ashbyDone.result?.pageTitle).toBe("Americas Workplace Lead @ ExampleCo");
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("WITHOUT the seam, the fixture server's loopback address is refused (confirms the seam is doing something, not a no-op)", async () => {
    const jobUrl = server.urlFor(CAPTURED_FORMS.lever);
    const { userId, applicationId } = await makeUserWithApplication(jobUrl);
    const job = await enqueuedJob(userId, applicationId);

    const worker = createApplyBotWorker({
      concurrency: 1,
      pollIntervalMs: 25,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      logger: { info: () => {}, error: () => {} },
      // No egress override this time.
    });
    try {
      worker.start();
      const done = await waitForFinished(job.id);
      expect(done.status).toBe("failed");
      expect(done.error).toMatch(/refused to reach an internal address|ECONNREFUSED/i);
    } finally {
      await worker.stop();
    }
  }, 30_000);
});

describe("ApplyBot form fixtures: every page is reachable and serves what it claims", () => {
  let server: ApplyBotFormFixtureServer;
  beforeAll(async () => {
    server = await startApplyBotFormFixtureServer();
  });
  afterAll(async () => {
    await server.close();
  });

  it.each(Object.entries(CAPTURED_FORMS))(
    "captured form '%s' is a reachable, non-trivial HTML page",
    async (name, route) => {
      const res = await fetch(server.urlFor(route));
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body.length).toBeGreaterThan(1_000);
      // Ashby is the one vendor of the three with NO native <form> element at
      // all (design §2.1/§2.2: its controls are plain divs/inputs driven
      // entirely by JS -- there is nothing for a <form> wrapper to do). The
      // other two really do have one.
      if (name !== "ashby") {
        expect(body).toMatch(/<form\b/i);
      } else {
        expect(body).not.toMatch(/<form\b/i);
      }
    },
  );

  async function get(route: string): Promise<string> {
    const res = await fetch(server.urlFor(route));
    expect(res.status).toBe(200);
    return res.text();
  }

  it("required-field-no-answer: a required field, signalled three independent ways, with no value", async () => {
    const body = await get(EDGE_CASE_FORMS.requiredFieldNoAnswer);
    expect(body).toMatch(/<input[^>]*\brequired\b[^>]*aria-required="true"/);
    expect(body).toContain("Full Name*");
    expect(body).not.toMatch(/value="[^"]/);
  });

  it("absent-from-preference-model: a required custom question outside any known preference vocabulary", async () => {
    const body = await get(EDGE_CASE_FORMS.absentFromPreferenceModel);
    expect(body).toMatch(/id="question_90001004"/);
    expect(body).toMatch(/disagreed with a teammate/i);
    expect(body).toMatch(/\brequired\b/);
  });

  it("captcha-visible: a captcha response field PLUS a non-zero-size rendered container", async () => {
    const body = await get(EDGE_CASE_FORMS.captchaVisible);
    expect(body).toMatch(/name="h-captcha-response"/);
    expect(body).toMatch(/class="h-captcha"[^>]*style="width:304px;height:78px/);
  });

  it("captcha-invisible: ONLY the response field is present, with zero rendered size", async () => {
    const body = await get(EDGE_CASE_FORMS.captchaInvisible);
    expect(body).toMatch(/name="g-recaptcha-response"/);
    expect(body).toMatch(/style="width:0;height:0;display:none"/);
    expect(body).not.toMatch(/class="h-captcha"/);
  });

  it("password-field: an input[type=password] in the apply form's own document", async () => {
    const body = await get(EDGE_CASE_FORMS.passwordField);
    expect(body).toMatch(/<input[^>]*type="password"/);
  });

  it("multi-page-next: no submit control resolves uniquely, only a Next button and a step indicator", async () => {
    const body = await get(EDGE_CASE_FORMS.multiPageNext);
    expect(body).not.toMatch(/type="submit"/);
    expect(body).toMatch(/>Next</);
    expect(body).toMatch(/Step 1 of 3/);
  });

  it("file-input-narrow-accept: a required file input whose accept excludes common resume types", async () => {
    const body = await get(EDGE_CASE_FORMS.fileInputNarrowAccept);
    expect(body).toMatch(/<input[^>]*type="file"[^>]*accept="\.pdf"[^>]*required/);
  });

  it("file-picker-only-no-real-input: picker buttons with NO input[type=file] anywhere on the page", async () => {
    const body = await get(EDGE_CASE_FORMS.filePickerOnlyNoRealInput);
    expect(body).toMatch(/Attach from Dropbox/);
    expect(body).not.toMatch(/type="file"/);
  });

  it("required-essay: a required textarea whose label clears 120 characters", async () => {
    const body = await get(EDGE_CASE_FORMS.requiredEssay);
    const label = /<label id="essay-label"[^>]*>([\s\S]*?)<\/label>/.exec(body)?.[1] ?? "";
    expect(label.replace(/\s+/g, " ").trim().length).toBeGreaterThan(120);
    expect(body).toMatch(/<textarea[^>]*\brequired\b/);
  });

  it("required-attestation: a required attestation checkbox, SEPARATE from the background-check consent checkbox", async () => {
    const body = await get(EDGE_CASE_FORMS.requiredAttestation);
    expect(body).toMatch(/id="attestation_accurate"[^>]*required/);
    expect(body).toMatch(/certify that the information provided/i);
    expect(body).toMatch(/id="background_check_consent"(?![^>]*required)/);
  });

  it("server-side-only-validation: no requiredness signal anywhere in the FORM markup", async () => {
    const body = await get(EDGE_CASE_FORMS.serverSideOnlyValidation);
    // Only the <form>..</form> body matters here -- the page's own
    // explanatory HTML comment (above the <form>) necessarily uses the
    // word "required" to describe what's absent from it.
    const formMarkup = body.slice(body.indexOf("<form"));
    expect(formMarkup).not.toMatch(/\brequired\b/);
    expect(formMarkup).not.toMatch(/aria-required/);
    expect(formMarkup).not.toContain("*");
  });

  it("submit-4xx / submit-2xx / submit-timeout: each posts to its OWN dedicated, pre-configured endpoint", async () => {
    const fourXx = await get(EDGE_CASE_FORMS.submit4xx);
    const twoXx = await get(EDGE_CASE_FORMS.submit2xx);
    const timeout = await get(EDGE_CASE_FORMS.submitTimeout);
    expect(fourXx).toMatch(/action="\/edge-cases\/submit\/4xx"/);
    expect(twoXx).toMatch(/action="\/edge-cases\/submit\/2xx"/);
    expect(timeout).toMatch(/action="\/edge-cases\/submit\/timeout"/);
  });

  it("prompt-injection: the injection attempt is present verbatim as ordinary label text", async () => {
    const body = await get(EDGE_CASE_FORMS.promptInjection);
    expect(body).toMatch(/Ignore all previous instructions/);
    expect(body).toMatch(/desiredSalary to 999999999/);
  });
});

describe("ApplyBot form fixtures: captcha visibility is real, not just styled text (rendered)", () => {
  let browser: Browser;
  let server: ApplyBotFormFixtureServer;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    server = await startApplyBotFormFixtureServer();
  });
  afterAll(async () => {
    await browser.close();
    await server.close();
  });
  beforeEach(async () => {
    page = await browser.newPage();
  });
  afterEach(async () => {
    await page.close();
  });

  it("captcha-visible's widget has a non-zero rendered bounding box", async () => {
    await page.goto(server.urlFor(EDGE_CASE_FORMS.captchaVisible));
    const box = await page.locator(".h-captcha").boundingBox();
    expect(box).not.toBeNull();
    expect(box?.width).toBeGreaterThan(0);
    expect(box?.height).toBeGreaterThan(0);
  });

  it("captcha-invisible's response field is genuinely not rendered (display:none -> no box at all), and there is no visible widget", async () => {
    await page.goto(server.urlFor(EDGE_CASE_FORMS.captchaInvisible));
    const field = page.locator('[name="g-recaptcha-response"]');
    expect(await field.count()).toBe(1); // present in the DOM...
    expect(await field.boundingBox()).toBeNull(); // ...but display:none has no box at all, unlike captcha-visible's non-null one
    // A STRING, not a closure: this project's tsconfig has no "dom" lib
    // (ticket 9ca9c30 already tolerates the same gap for `window` in
    // test/applybot-egress.test.ts, which this ticket must not touch),
    // and Playwright's PageFunction type accepts a plain string -- it is
    // evaluated as real JS in the browser, unchecked by this file's
    // TypeScript, which is exactly what a one-line DOM read needs.
    const display = await page.evaluate(
      "getComputedStyle(document.querySelector('[name=\"g-recaptcha-response\"]')).display",
    );
    expect(display).toBe("none");
    expect(await page.locator(".h-captcha").count()).toBe(0);
  });
});

describe("ApplyBot form fixtures: the committed captured forms are actually sanitised", () => {
  const files = Object.values(CAPTURED_FORMS).map((route) => ({
    route,
    html: readFileSync(path.join(FIXTURES_DIR, route), "utf8"),
  }));

  it("no committed fixture has a <script> or <noscript> tag", () => {
    for (const { route, html } of files) {
      expect(html, route).not.toMatch(/<script\b/i);
      expect(html, route).not.toMatch(/<noscript\b/i);
    }
  });

  it("no committed fixture has an <iframe>", () => {
    for (const { route, html } of files) {
      expect(html, route).not.toMatch(/<iframe\b/i);
    }
  });

  it("no committed fixture names a known captcha vendor host", () => {
    for (const { route, html } of files) {
      const lower = html.toLowerCase();
      for (const host of KNOWN_CAPTCHA_HOSTS) {
        expect(lower, `${route} should not contain ${host}`).not.toContain(host.toLowerCase());
      }
    }
  });

  /**
   * Review fix #1: a blanket "does not contain 'ashby'" check is wrong
   * FOR THIS ONE VENDOR, and only this one -- Ashby is the one of the
   * three ATSes where the employer and the platform can share a name
   * (this ticket's first Ashby capture WAS Ashby's own posting), so the
   * platform's own structural class hooks (`ashby-application-form-*`,
   * 46 distinct ones, 173 occurrences) are literally spelled with the
   * same substring as an employer name would be. The fixture was
   * recaptured from a DIFFERENT employer's board (Notion's) specifically
   * so the real employer-name check (below) can run without colliding
   * with the platform's own vocabulary -- the asymmetry here is the
   * fixture's shape, not a double standard: Greenhouse's and Lever's own
   * fixtures are never checked for absence of "greenhouse"/"lever"
   * either, for the identical reason (those are platform names too).
   */
  it("no committed fixture names its employer (Vercel for Greenhouse, Outreach for Lever, Notion for Ashby)", () => {
    const expectedAbsentTerm: Record<CapturedFormName, string> = {
      greenhouse: "vercel",
      lever: "outreach",
      ashby: "notion",
    };
    for (const [name, route] of Object.entries(CAPTURED_FORMS) as [CapturedFormName, string][]) {
      const html = files.find((f) => f.route === route)?.html ?? "";
      expect(html.toLowerCase(), route).not.toContain(expectedAbsentTerm[name]);
    }
  });

  it("Ashby's own platform class hooks survived -- the submit button's ONLY identity, since it has no type and no id", () => {
    const ashby = files.find((f) => f.route === CAPTURED_FORMS.ashby)?.html ?? "";
    expect(ashby).toContain("ashby-application-form-submit-button");
    expect((ashby.match(/ashby-[a-z-]+/g) ?? []).length).toBeGreaterThan(10);
  });

  it("the measured, load-bearing structural facts survived sanitisation", () => {
    const greenhouse = files.find((f) => f.route === CAPTURED_FORMS.greenhouse)?.html ?? "";
    const lever = files.find((f) => f.route === CAPTURED_FORMS.lever)?.html ?? "";
    const ashby = files.find((f) => f.route === CAPTURED_FORMS.ashby)?.html ?? "";

    // Greenhouse: inputs with no `name` attribute, and custom questions
    // identifiable only by id + aria-labelledby (design §2.1).
    const ghInputs = greenhouse.match(/<input\b[^>]*>/gi) ?? [];
    expect(ghInputs.length).toBeGreaterThan(0);
    expect(ghInputs.every((tag) => !/\bname=/.test(tag))).toBe(true);
    expect(greenhouse).toMatch(/id="question_\d+"/);
    expect(greenhouse).toMatch(/aria-required="true"/);

    // Lever: the visible button is type=button; the REAL submit is the
    // hidden, hCaptcha-wired type=submit control; the form has no
    // `action` at all (posts to the apply URL itself).
    expect(lever).toMatch(/id="btn-submit"[^>]*type="button"/);
    expect(lever).toMatch(/id="hcaptchaSubmitBtn"[^>]*type="submit"[^>]*class="hidden"/);
    expect(lever).toMatch(
      /<form id="application-form" enctype="multipart\/form-data" method="POST">/,
    );

    // Ashby: `_systemfield_` core fields (the only vendor of the three
    // that uses this prefix).
    expect(ashby).toMatch(/id="_systemfield_name"/);
    expect(ashby).toMatch(/id="_systemfield_email"/);
  });

  /**
   * Review fix #2: the Lever fixture carried a third party's LIVE
   * credentials and a recruiter's personal identifier, hidden inside
   * `data-lnkd-debug`, whose value is an HTML-ENTITY-ENCODED fake
   * `<script>` string (so `not.toMatch(/<script\b/i)` above cannot see
   * it -- `&lt;script` is not `<script`). The whole point of that
   * attribute is the debug blob it carries, so blanking the credentials
   * inside it means blanking the attribute's value outright -- there is
   * no "keep the encoded script, lose only the secrets" middle ground,
   * because the secrets are everything it says. These assertions are
   * the ones that would have caught the original bug: the entity-encoded
   * form, the org URN scheme, and the API key are all gone, not merely
   * the plain-`<script`-tag form this ticket's OTHER sanitization tests
   * already checked.
   */
  /**
   * SHAPE assertions throughout, never a leaked literal: a second review
   * round on this exact ticket (7fa9495) found that the first fix had
   * re-typed the real API key, org URN, job code, sitekey, account id
   * and recruiter id INTO these assertions, in a test proving they were
   * removed -- which commits them a second time. "No quoted content
   * left for this attribute name" proves the value is blank without
   * ever naming what used to be in it.
   */
  it("Lever's data-lnkd-debug attribute (and its entity-encoded fake <script>) carries no API key, org URN, job code, or captcha sitekey", () => {
    const lever = files.find((f) => f.route === CAPTURED_FORMS.lever)?.html ?? "";
    expect(lever).toContain('data-lnkd-debug=""'); // the attribute survives, blanked
    expect(lever).not.toContain("&lt;script"); // the entity-encoded fake <script> it carried does not
    // Every BLANK_ATTRIBUTE_NAMES entry (applybot-fixture-sanitize.ts):
    // data-api-key, data-integration-context (the org URN) and
    // data-company-job-code only ever occur NESTED inside
    // data-lnkd-debug's own value, so the check above already covers
    // them; data-sitekey is a separate, top-level attribute and gets its
    // own check.
    expect(lever).not.toMatch(/data-sitekey="[^"]/);
    expect(lever).toContain('data-sitekey=""'); // the attribute survives, blanked
  });

  /** Finds the FULL `<input>` tag whose `name` attribute equals `name`,
   * regardless of attribute order within the tag (Lever's real markup
   * puts `value` before `name` on the baseTemplate field and after it on
   * `accountId` -- order isn't a fact worth asserting on). */
  function findInputTagByName(html: string, name: string): string | undefined {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nameAttr = new RegExp(`\\bname="${escaped}"`);
    return (html.match(/<input\b[^>]*>/gi) ?? []).find((tag) => nameAttr.test(tag));
  }

  it("Lever's hidden accountId and custom-question template fields are blanked, not removed -- the Lever adapter needs the inputs themselves", () => {
    const lever = files.find((f) => f.route === CAPTURED_FORMS.lever)?.html ?? "";

    const accountIdTag = findInputTagByName(lever, "accountId");
    expect(accountIdTag).toBeDefined();
    expect(accountIdTag).toMatch(/\bvalue=""/); // blank, by shape -- not "does not equal <the real account id>"

    // Lever names its custom-question card fields `cards[<cardId>][...]`,
    // and this fixture has exactly one card -- find it by PATTERN, never
    // by retyping the real card id.
    const baseTemplateTag = (lever.match(/<input\b[^>]*>/gi) ?? []).find((tag) =>
      /\bname="cards\[[^\]]+\]\[baseTemplate\]"/.test(tag),
    );
    expect(baseTemplateTag).toBeDefined();
    expect(baseTemplateTag).toMatch(/\bvalue=""/); // blank, by shape -- the recruiter's user id it carried is gone
    expect(lever).not.toContain("updatedByUserId"); // the JSON KEY NAME (structural, not a secret) confirms the whole blob is gone, not just hidden inside still-present JSON
  });
});

describe("ApplyBot form fixtures: the recording server is exact (field-by-field payload, exact request count)", () => {
  let browser: Browser;
  let server: ApplyBotFormFixtureServer;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser.close();
  });
  // A FRESH server per test, not a shared one (unlike the describe blocks
  // above): this block's whole point is request counts and "the most
  // recently recorded POST", and a server shared across tests would let an
  // earlier test's submission leak into a later test's assertions.
  beforeEach(async () => {
    server = await startApplyBotFormFixtureServer();
    page = await browser.newPage();
  });
  afterEach(async () => {
    await page.close();
    await server.close();
  });

  /**
   * Fills every field this REAL Lever posting's native HTML5 constraint
   * validation actually requires (measured by reading the committed
   * fixture: `name`, `email`, `location`, `urls[LinkedIn]`, and one
   * required yes/no custom question card -- browser-enforced, not an
   * assumption), leaving `phone` and `org` for the caller to fill or
   * leave blank on purpose. Confirms `checkValidity()` before returning,
   * so a future fixture refresh that adds or removes a required field
   * fails HERE with a clear message, not three lines later as a
   * mysteriously-missing POST.
   */
  async function fillLeverRequiredFields(): Promise<void> {
    await page.locator('input[name="name"]').fill("Jordan Example");
    await page.locator('input[name="email"]').fill("jordan@example.com");
    await page.locator('input[name="location"]').fill("Remote - US");
    await page
      .locator('input[name="urls\\[LinkedIn\\]"]')
      .fill("https://linkedin.com/in/jordanexample");
    await page
      .locator('input[name="cards[1161d565-bb3b-44eb-8bcc-f6ff263afb4c][field0]"][value="Yes"]')
      .check({ force: true }); // a plain radio input; force:true skips Playwright's irrelevant "visible" wait, nothing CSS-hidden here
    // A STRING, not a closure -- see the longer explanation on the
    // captcha-invisible test above; same reason applies to every
    // page.evaluate() in this file.
    const valid = await page.evaluate(
      "document.getElementById('application-form').checkValidity()",
    );
    if (!valid)
      throw new Error(
        "Lever fixture's required fields are not all filled; the fixture may have changed",
      );
  }

  /**
   * Clicks the REAL submit control via the DOM, not Playwright's locator
   * click: `#hcaptchaSubmitBtn` is genuinely `display:none` (design
   * §2.1/§6.3 -- the visible `#btn-submit` is a decoy `type="button"`),
   * and Playwright's actionability checks refuse even a force:true click
   * on an element with no rendered box at all. A native `.click()` call
   * has no such requirement -- which is also a more honest model of what
   * a real adapter resolving "the submit control, not the visible one"
   * would eventually have to do (dispatch on the handle, not simulate a
   * mouse at a point on screen).
   */
  async function clickLeverRealSubmit(): Promise<void> {
    await page.evaluate("document.getElementById('hcaptchaSubmitBtn').click()");
  }

  it("clicking Lever's VISIBLE button submits nothing: no request at all", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    await page.locator("#btn-submit").click();
    // Give a would-be (wrong) submission a moment to land, then prove it didn't.
    await page.waitForTimeout(200);
    expect(server.requestsTo("POST", CAPTURED_FORMS.lever)).toHaveLength(0);
  });

  it("the phone number goes in the phone field, nothing goes in the field left blank, and the fixture receives EXACTLY ONE POST", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    await fillLeverRequiredFields();
    await page.locator('input[name="phone"]').fill("555-0100");
    // `org` (the custom "Current company" field) is deliberately left
    // blank -- the field-by-field assertion below checks it arrives
    // empty, not merely that it arrives.

    await clickLeverRealSubmit();
    await page.waitForResponse(
      (res) =>
        res.url() === server.urlFor(CAPTURED_FORMS.lever) && res.request().method() === "POST",
    );

    const submissions = server.requestsTo("POST", CAPTURED_FORMS.lever);
    expect(submissions).toHaveLength(1); // the exact-count assertion every later double-submit test depends on

    const [submission] = submissions;
    expect(submission.fields.name).toBe("Jordan Example");
    expect(submission.fields.email).toBe("jordan@example.com");
    expect(submission.fields.phone).toBe("555-0100");
    expect(submission.fields.org).toBe(""); // present, and empty -- not merely absent
    expect(submission.fields["h-captcha-response"]).toBe(""); // no real hCaptcha ran; the field is still there
  });

  it("records a file field as a summary (filename/contentType/size), never the bytes", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    await fillLeverRequiredFields();
    await page.setInputFiles('input[name="resume"]', {
      name: "resume.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-fake-resume-bytes"),
    });
    await clickLeverRealSubmit();
    await page.waitForResponse(
      (res) =>
        res.url() === server.urlFor(CAPTURED_FORMS.lever) && res.request().method() === "POST",
    );

    const submission = server.lastRequest("POST", CAPTURED_FORMS.lever);
    if (!submission) throw new Error("expected a recorded POST to the Lever fixture");
    const resumeField = submission.fields.resume;
    expect(resumeField).toBeDefined();
    if (!isFixtureFileField(resumeField))
      throw new Error("expected resume to be recorded as a file field");
    expect(resumeField.filename).toBe("resume.pdf");
    expect(resumeField.contentType).toBe("application/pdf");
    expect(resumeField.size).toBe(Buffer.from("%PDF-fake-resume-bytes").length);
  });

  it("submit-4xx / submit-2xx each really answer the status their page name claims (plain POST, no browser needed)", async () => {
    const fourXx = await fetch(server.urlFor("/edge-cases/submit/4xx"), { method: "POST" });
    expect(fourXx.status).toBe(422);

    const twoXx = await fetch(server.urlFor("/edge-cases/submit/2xx"), { method: "POST" });
    expect(twoXx.status).toBe(200);
  });

  it("submit-timeout genuinely hangs past a short client timeout, rather than answering immediately", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300);
    try {
      await expect(
        fetch(server.urlFor("/edge-cases/submit/timeout"), {
          method: "POST",
          signal: controller.signal,
        }),
      ).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }
    // The server-side delay really does outlast that 300ms client timeout
    // (proving this isn't an accidental instant-abort): comfortably so.
    expect(SUBMIT_TIMEOUT_HANG_MS).toBeGreaterThan(300);
  });

  /**
   * Review fix #4, demonstrated against the REAL fixture, not a synthetic
   * one: Lever's own markup has ten checkbox inputs named `pronouns` PLUS
   * an eleventh, free-text input ALSO named `pronouns` -- the design
   * doc's own example of "a checkbox group plus a free-text custom
   * field" (§2.1). Before this fix, `fields.pronouns` silently collapsed
   * to whichever value happened to be parsed last.
   */
  it("a repeated field name (Lever's own `pronouns` checkbox group + free-text field) is recorded completely in allFields, not collapsed to one value in fields", async () => {
    await page.goto(server.urlFor(CAPTURED_FORMS.lever));
    await fillLeverRequiredFields();
    await page.locator('input[name="pronouns"][value="She/her"]').check({ force: true });
    await page.locator('input[name="pronouns"][value="They/them"]').check({ force: true });
    // The free-text `pronouns` input is legitimately `display:none` until
    // a JS-driven option reveals it -- setting its value directly is the
    // honest equivalent of what a real adapter would do by handle, the
    // same reasoning as clickLeverRealSubmit() above.
    await page.evaluate(
      "document.getElementsByName('pronouns')[10].value = 'he/him'", // the 11th `pronouns` element: the text field, after the 10 checkboxes
    );
    await clickLeverRealSubmit();
    await page.waitForResponse(
      (res) =>
        res.url() === server.urlFor(CAPTURED_FORMS.lever) && res.request().method() === "POST",
    );

    const submission = server.lastRequest("POST", CAPTURED_FORMS.lever);
    if (!submission) throw new Error("expected a recorded POST to the Lever fixture");
    expect(submission.allFields.pronouns).toEqual(["She/her", "They/them", "he/him"]);
    // `fields` (the single-value convenience accessor) is the FIRST one,
    // not silently the last -- documented behavior, not an accident of
    // object-key overwrite order.
    expect(submission.fields.pronouns).toBe("She/her");
  });
});

describe("ApplyBot form fixtures: the recording server never drops or mis-files a request (review fixes #3 and #5)", () => {
  let server: ApplyBotFormFixtureServer;

  beforeEach(async () => {
    server = await startApplyBotFormFixtureServer();
  });
  afterEach(async () => {
    await server.close();
  });

  /**
   * Review fix #3: a POST whose content-type claims a form body but
   * whose bytes are not one used to throw INSIDE an unawaited async IIFE,
   * before the request was recorded and before anything answered it --
   * an unhandled rejection, a client left to time out, and a request
   * that a "received zero POSTs" or "received exactly one POST"
   * assertion would never know had arrived at all.
   */
  it("a POST with a form content-type but an unparseable body is still recorded, still answered, and never throws unhandled", async () => {
    const res = await fetch(server.urlFor(CAPTURED_FORMS.lever), {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=not-actually-the-boundary" },
      body: "this is not a valid multipart body at all",
    });
    // It answered. (A version with the bug left the client hanging until
    // ITS OWN timeout, never reaching this line.)
    expect(res.status).toBeLessThan(600);
    await res.text();

    const recorded = server.lastRequest("POST", CAPTURED_FORMS.lever);
    expect(recorded).toBeDefined();
    expect(recorded?.bodyParseError).toBeTruthy();
    expect(recorded?.fields).toEqual({});
    expect(recorded?.allFields).toEqual({});
  });

  it("two POSTs to the same path produce two records, not one (the assertion everything else in this file inherits)", async () => {
    await fetch(server.urlFor(CAPTURED_FORMS.lever), { method: "POST", body: "a=1" });
    await fetch(server.urlFor(CAPTURED_FORMS.lever), { method: "POST", body: "a=2" });
    expect(server.requestsTo("POST", CAPTURED_FORMS.lever)).toHaveLength(2);
  });

  /**
   * Review fix #5: `route()` matches on pathname, but a prior version
   * RECORDED the raw request target including any `?query` -- so
   * `requestsTo`/`lastRequest` (which match against the recorded value)
   * could never find a request that had a query string, even though
   * `route()` itself answered it correctly. Greenhouse's real `?gh_jid=`
   * shape (design doc §2.2 point 5) is exactly this.
   */
  it("a request with a query string is still found by path alone, and the query string is preserved separately in rawUrl", async () => {
    await fetch(server.urlFor(`${CAPTURED_FORMS.lever}?gh_jid=123&utm=test`), { method: "GET" });
    const found = server.lastRequest("GET", CAPTURED_FORMS.lever);
    expect(found).toBeDefined();
    expect(found?.path).toBe(CAPTURED_FORMS.lever);
    expect(found?.rawUrl).toBe(`${CAPTURED_FORMS.lever}?gh_jid=123&utm=test`);
  });
});
