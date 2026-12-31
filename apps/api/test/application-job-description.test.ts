import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import fastifyCookie from "@fastify/cookie";
import type { ApplicationJobDescriptionResponse } from "@friendly-job-finder/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  MAX_JOB_DESCRIPTION_LENGTH,
  registerApplicationRoutes,
} from "../src/applications/routes.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createApplication,
  createApplicationFromSearch,
  createSession,
  createUser,
  findApplicationIdsWithPostings,
  findTailoringJobDescriptionForUser,
  findUnscoredScorePairsForUser,
  linkResumeToUser,
  saveApplicationJobDescriptionForUser,
  setSelectedResumesForScoring,
} from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import { buildJobSuffix } from "../src/matching/scoring.js";
import type { ScorableJob, ScoredJobFields } from "../src/matching/scoring.js";
import { createScoringClaims } from "../src/matching/scoringClaims.js";
import { sweepMissingScores, toScorableJob } from "../src/search/missingScores.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// ---------------------------------------------------------------------------
// TICKET b42b56b: SAVING A JOB DESCRIPTION ON AN APPLICATION THAT HAS NONE,
// WHICH PROMOTES AN EMAIL-IMPORTED ROW FROM UNSCORABLE TO SCORABLE.
//
// Against a REAL, disposable test Postgres -- same requirements and reasoning
// as test/missing-scores.test.ts's header, and for the same reason: every
// claim in this file IS the database. "This application is scorable now" is
// not a property of a response body, it is the presence of a row in
// `application_postings` as seen by findUnscoredScorePairsForUser's INNER
// JOIN, and only a real database can answer that.
//
// WHAT THIS FILE IS ACTUALLY FOR, beyond "a text field round-trips". The
// ticket's load-bearing criterion is the TIER CHANGE: an email-imported
// application cannot be scored or tailored (epic c7015f7's two-tier split),
// and the gate is exactly the presence of a posting row. So the central test
// below does not stop at "the text came back" -- it runs the REAL re-score
// sweep with a fake scorer and asserts that a score row appears for a pair
// that had none, carrying the description the user typed.
//
// NOT ONE ANTHROPIC CALL IS MADE ANYWHERE IN THIS FILE. The one sweep that
// runs is handed a hand-written ScoringTarget; test/setup/no-live-anthropic.ts
// is the backstop.
//
// PRIVACY. Every description in this file is INVENTED (see FIXTURE_JD) --
// this ticket's own PRIVACY note forbids using real captured text as a
// fixture, because a job description that arrived by email is third-party
// content and the message around it carries a recruiter's name and signature.
// ---------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT description, captured_at FROM application_postings LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `application-job-description.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "application_postings",
    "sessions",
    "resumes",
    "application_resume_scores",
  ]);
});

const activeApps: FastifyInstance[] = [];

afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    await app?.close();
  }
});

afterAll(async () => {
  await closePool();
});

/**
 * A wholly INVENTED job description -- no part of it is captured text from
 * anyone's mailbox or any employer's page. Multi-line on purpose: a real
 * paste is full of newlines and tabs, which are U+0000-U+001F control
 * characters, so a fixture without them would not exercise the one place
 * this route's validation deliberately differs from every other free-text
 * field in the app (see parseJobDescriptionBody's own comment).
 */
const FIXTURE_JD = [
  "Widget Reliability Engineer, Platform",
  "",
  "You will:",
  "\t- keep the widget fleet upright",
  "\t- write the runbook nobody has written yet",
  "",
  "We are looking for someone who has carried a pager and has opinions about why.",
].join("\n");

const AFTER_EVERYTHING = new Date(Date.now() + 60_000);

/** Signs a user in and links the resume `requireResume` insists on. Returns
 * the cookie header value. */
async function signIn(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const correlationTokenHash = `jd-resume-${userId}`;
  await createAnonymousResumeUpload({
    correlationTokenHash,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("%PDF-1.4 job description test"),
    name: "Resume 1",
  });
  expect(await linkResumeToUser(correlationTokenHash, userId)).toBe(true);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

function newApp(): FastifyInstance {
  const app = buildApp({ logger: false });
  activeApps.push(app);
  return app;
}

/**
 * An application shaped exactly like one the email importer creates: origin
 * 'email', no job_url, and -- the part that matters -- NO row in
 * `application_postings`, which is what makes it unscorable.
 *
 * Created through createApplication rather than by driving a whole fake
 * mailbox through the scan, because what every test here needs is the SHAPE,
 * and the shape is three column values. The one claim that genuinely needs
 * the real importer -- "survives a re-scan" -- drives the real scan endpoint
 * instead; see test/email-import-create-on-scan.test.ts's own describe block
 * for this ticket.
 */
async function importedApplication(userId: string, company = "Widgetworks"): Promise<string> {
  const created = await createApplication({
    userId,
    company,
    role: "Widget Reliability Engineer",
    origin: "email",
  });
  // The premise of every test below, asserted rather than assumed: this row
  // starts in the tier that cannot be scored.
  expect(await findApplicationIdsWithPostings(userId, [created.id])).toEqual(new Set());
  return created.id;
}

function putDescription(
  app: FastifyInstance,
  cookie: string,
  applicationId: string,
  description: unknown,
) {
  return app.inject({
    method: "PUT",
    url: `/applications/${applicationId}/job-description`,
    headers: { cookie },
    payload: { description },
  });
}

function getDescription(app: FastifyInstance, cookie: string, applicationId: string) {
  return app.inject({
    method: "GET",
    url: `/applications/${applicationId}/job-description`,
    headers: { cookie },
  });
}

/** `captured_at` for one application's snapshot, or null if it has none. */
async function capturedAt(applicationId: string): Promise<Date | null> {
  const result = await pool.query<{ captured_at: Date }>(
    "SELECT captured_at FROM application_postings WHERE application_id = $1",
    [applicationId],
  );
  return result.rows.length === 0 ? null : result.rows[0].captured_at;
}

describe("PUT /applications/:id/job-description -- the door", () => {
  it("answers 401 for an unauthenticated request, before touching anything", async () => {
    const app = newApp();
    const response = await app.inject({
      method: "PUT",
      url: `/applications/${randomUUID()}/job-description`,
      payload: { description: FIXTURE_JD },
    });
    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("answers 403 resume_required for a signed-in user with no linked resume -- the same gate as every other route on this file", async () => {
    const app = newApp();
    const user = await createUser("no-resume@example.com");
    const token = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const response = await putDescription(
      app,
      `${SESSION_COOKIE_NAME}=${token}`,
      randomUUID(),
      FIXTURE_JD,
    );
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: string }).error).toBe("resume_required");
  });

  it("answers 400 invalid_id for an id that is not a uuid", async () => {
    const app = newApp();
    const user = await createUser("bad-id@example.com");
    const cookie = await signIn(user.id);
    const response = await putDescription(app, cookie, "not-a-uuid", FIXTURE_JD);
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_id");
  });

  it("answers 404 for an application that belongs to SOMEONE ELSE -- indistinguishable from one that does not exist, and writes nothing", async () => {
    const app = newApp();
    const owner = await createUser("owner@example.com");
    const intruder = await createUser("intruder@example.com");
    const applicationId = await importedApplication(owner.id);
    const cookie = await signIn(intruder.id);

    const response = await putDescription(app, cookie, applicationId, FIXTURE_JD);

    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("application_not_found");
    // The ownership check is inside the statement, so there is nothing to
    // write and nothing was written -- not even an empty snapshot row.
    expect(await capturedAt(applicationId)).toBeNull();
    // And the response is byte-identical to the one a genuinely unknown id
    // gets, which is the point: it never confirms the row exists.
    const unknown = await putDescription(app, cookie, randomUUID(), FIXTURE_JD);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual(response.json());
  });

  it("refuses an empty or whitespace-only description with 400 invalid_description, rather than promoting a row on the strength of nothing", async () => {
    const app = newApp();
    const user = await createUser("empty@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    for (const candidate of ["", "   ", "\n\t \r\n"]) {
      const response = await putDescription(app, cookie, applicationId, candidate);
      expect(response.statusCode, JSON.stringify(candidate)).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_description");
    }
    // Still unscorable -- a refused save must not have created the row that
    // IS the capability.
    expect(await findApplicationIdsWithPostings(user.id, [applicationId])).toEqual(new Set());
  });

  it("refuses a description that is EMPTY ONLY AFTER SANITIZING -- NUL is not whitespace, so trim() alone let a body of nothing but NUL promote the row", async () => {
    const app = newApp();
    const user = await createUser("nul-only@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    // The ordering bug the fable review of b42b56b found: trim() ran in the
    // route and toJsonbSafeText ran in the query, and NUL is not whitespace.
    // So the emptiness check APPROVED a body that the sanitizer then emptied,
    // and the row was promoted to scorable on the strength of nothing -- the
    // exact state this route's doc comment says it refuses, costing an
    // Anthropic call per checked resume on a description of "".
    const NUL = String.fromCharCode(0);
    for (const candidate of [NUL, `${NUL}${NUL}`, `  ${NUL} \n${NUL}\t `]) {
      const response = await putDescription(app, cookie, applicationId, candidate);
      expect(response.statusCode, JSON.stringify(candidate)).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_description");
    }
    // Still unscorable: nothing was promoted.
    expect(await findApplicationIdsWithPostings(user.id, [applicationId])).toEqual(new Set());
  });

  it("refuses a non-string description with 400 invalid_description", async () => {
    const app = newApp();
    const user = await createUser("nonstring@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    for (const candidate of [null, 42, true, { text: "x" }, ["x"]]) {
      const response = await putDescription(app, cookie, applicationId, candidate);
      expect(response.statusCode, JSON.stringify(candidate)).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_description");
    }
    const missing = await app.inject({
      method: "PUT",
      url: `/applications/${applicationId}/job-description`,
      headers: { cookie },
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
  });

  it("accepts a description exactly at MAX_JOB_DESCRIPTION_LENGTH and refuses one character more, naming the limit", async () => {
    const app = newApp();
    const user = await createUser("long@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    const atLimit = "w".repeat(MAX_JOB_DESCRIPTION_LENGTH);
    const accepted = await putDescription(app, cookie, applicationId, atLimit);
    expect(accepted.statusCode).toBe(200);

    const tooLong = await putDescription(
      app,
      cookie,
      applicationId,
      "w".repeat(MAX_JOB_DESCRIPTION_LENGTH + 1),
    );
    expect(tooLong.statusCode).toBe(400);
    const body = tooLong.json() as { error: string; message: string };
    expect(body.error).toBe("invalid_description");
    expect(body.message).toContain(String(MAX_JOB_DESCRIPTION_LENGTH));
    expect(body.message).toContain(String(MAX_JOB_DESCRIPTION_LENGTH + 1));

    // The refused request left the accepted one standing, unchanged.
    const stored = await findTailoringJobDescriptionForUser(user.id, applicationId);
    expect(stored?.jobDescription).toBe(atLimit);
  });

  it("trims surrounding whitespace, so a paste that picked up a blank line stores the same text as a clean one", async () => {
    const app = newApp();
    const user = await createUser("trim@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    const response = await putDescription(app, cookie, applicationId, `\n\n  ${FIXTURE_JD}  \n\t`);

    expect(response.statusCode).toBe(200);
    expect((response.json() as ApplicationJobDescriptionResponse).description).toBe(FIXTURE_JD);
    const stored = await findTailoringJobDescriptionForUser(user.id, applicationId);
    expect(stored?.jobDescription).toBe(FIXTURE_JD);
  });

  it("strips a NUL byte at the write boundary instead of 500ing on Postgres's own encoding error -- pasted text is third-party text", async () => {
    const app = newApp();
    const user = await createUser("nul@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    // ` ` is a character Postgres `text` cannot hold at all. Third-party
    // JSON can legally encode one (migration 1798800000000's own measurement
    // found exactly this reaching the database as SQLSTATE 22021), and a
    // clipboard can carry one.
    const withNul = `Widget${String.fromCharCode(0)}works role`;

    const response = await putDescription(app, cookie, applicationId, withNul);

    expect(response.statusCode).toBe(200);
    const stored = await findTailoringJobDescriptionForUser(user.id, applicationId);
    expect(stored?.jobDescription).toBe("Widgetworks role");
    // The 200 echoes WHAT WAS STORED, not what arrived. Before the
    // sanitize-first fix the response carried the raw text, so the body and
    // the row disagreed by exactly the characters Postgres had refused --
    // and the editor prefills from this field.
    expect((response.json() as ApplicationJobDescriptionResponse).description).toBe(
      "Widgetworks role",
    );
    expect((response.json() as ApplicationJobDescriptionResponse).description).not.toContain(
      String.fromCharCode(0),
    );
  });
});

describe("GET /applications/:id/job-description", () => {
  it("reports an application with no posting as hasPosting false and description null -- not a 404, because that is the state the PUT exists to leave", async () => {
    const app = newApp();
    const user = await createUser("absent@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    const response = await getDescription(app, cookie, applicationId);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      applicationId,
      hasPosting: false,
      description: null,
    } satisfies ApplicationJobDescriptionResponse);
  });

  it("returns what was saved, so the editor can be prefilled with it -- which is what makes a wrong paste fixable", async () => {
    const app = newApp();
    const user = await createUser("prefill@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);
    const response = await getDescription(app, cookie, applicationId);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      applicationId,
      hasPosting: true,
      description: FIXTURE_JD,
    } satisfies ApplicationJobDescriptionResponse);
  });

  it("answers 404 for another account's application, and 400 for a non-uuid id", async () => {
    const app = newApp();
    const owner = await createUser("get-owner@example.com");
    const intruder = await createUser("get-intruder@example.com");
    const applicationId = await importedApplication(owner.id);
    const cookie = await signIn(intruder.id);

    expect((await getDescription(app, cookie, applicationId)).statusCode).toBe(404);
    expect((await getDescription(app, cookie, "nope")).statusCode).toBe(400);
  });

  it("answers 401 unauthenticated with no session", async () => {
    const app = newApp();
    const response = await app.inject({
      method: "GET",
      url: `/applications/${randomUUID()}/job-description`,
    });
    expect(response.statusCode).toBe(401);
  });
});

describe("editing: a user who pastes the wrong thing can fix it", () => {
  it("REPLACES the stored description on a second save, rather than appending or creating a second row", async () => {
    const app = newApp();
    const user = await createUser("edit@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    await putDescription(app, cookie, applicationId, "Pasted the wrong posting entirely.");
    const second = await putDescription(app, cookie, applicationId, FIXTURE_JD);

    expect(second.statusCode).toBe(200);
    expect((second.json() as ApplicationJobDescriptionResponse).description).toBe(FIXTURE_JD);
    const rows = await pool.query<{ description: string }>(
      "SELECT description FROM application_postings WHERE application_id = $1",
      [applicationId],
    );
    // ONE row -- application_id is the primary key, and an edit is an UPDATE
    // through it, not a second snapshot.
    expect(rows.rows).toEqual([{ description: FIXTURE_JD }]);
  });

  it("overwrites a description live search captured, because the user looking at the row is the better authority", async () => {
    const app = newApp();
    const user = await createUser("overwrite-search@example.com");
    const cookie = await signIn(user.id);
    const created = await createApplicationFromSearch({
      userId: user.id,
      company: "Widgetworks",
      role: "Widget Reliability Engineer",
      jobUrl: "https://jobs.example.com/widget-reliability",
      rawNote: "seeded by application-job-description.test.ts",
      posting: { description: "What the board said on the day it was scraped." },
    });
    if (created === null) throw new Error("fixture: the search insert was deduplicated");

    const response = await putDescription(app, cookie, created.id, FIXTURE_JD);

    expect(response.statusCode).toBe(200);
    const stored = await findTailoringJobDescriptionForUser(user.id, created.id);
    expect(stored?.jobDescription).toBe(FIXTURE_JD);
  });

  it("moves captured_at forward on an edit, so 'how stale is the text we would re-score against' stays an honest question", async () => {
    const app = newApp();
    const user = await createUser("captured@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    await putDescription(app, cookie, applicationId, "First attempt.");
    expect(await capturedAt(applicationId)).not.toBeNull();
    // Backdated so the comparison does not depend on two now() calls landing
    // in different microseconds.
    await pool.query(
      "UPDATE application_postings SET captured_at = captured_at - interval '2 days' WHERE application_id = $1",
      [applicationId],
    );
    const backdated = await capturedAt(applicationId);

    await putDescription(app, cookie, applicationId, FIXTURE_JD);

    const after = await capturedAt(applicationId);
    expect(after).not.toBeNull();
    expect((after as Date).getTime()).toBeGreaterThan((backdated as Date).getTime());
  });

  it("leaves the application row itself completely alone -- no origin change, no new status event", async () => {
    const app = newApp();
    const user = await createUser("untouched@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    const before = await pool.query(
      "SELECT company, role, notes, job_url, origin, created_at FROM applications WHERE id = $1",
      [applicationId],
    );
    const eventsBefore = await pool.query(
      "SELECT count(*)::int AS n FROM status_events WHERE application_id = $1",
      [applicationId],
    );

    await putDescription(app, cookie, applicationId, FIXTURE_JD);

    const after = await pool.query(
      "SELECT company, role, notes, job_url, origin, created_at FROM applications WHERE id = $1",
      [applicationId],
    );
    expect(after.rows).toEqual(before.rows);
    const eventsAfter = await pool.query(
      "SELECT count(*)::int AS n FROM status_events WHERE application_id = $1",
      [applicationId],
    );
    expect(eventsAfter.rows[0]).toEqual(eventsBefore.rows[0]);
  });

  it("does not invent the posting fields the user never answered", async () => {
    const app = newApp();
    const user = await createUser("sparse@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    await putDescription(app, cookie, applicationId, FIXTURE_JD);

    const row = await pool.query(
      `SELECT location, location_type, pay_type, commitment,
              salary_range_min, salary_range_max, salary_range_currency
         FROM application_postings WHERE application_id = $1`,
      [applicationId],
    );
    expect(row.rows[0]).toEqual({
      location: null,
      location_type: null,
      pay_type: null,
      commitment: null,
      salary_range_min: null,
      salary_range_max: null,
      salary_range_currency: null,
    });
  });
});

// ---------------------------------------------------------------------------
// THE TIER CHANGE -- the acceptance criterion this whole ticket turns on.
// ---------------------------------------------------------------------------

describe("the tier change: an imported application becomes scorable and tailorable", () => {
  /**
   * The capability flag the dashboard reads, end to end over the wire. This is
   * the SAME question findApplicationIdsWithPostings answers and the same one
   * `ApplicationResponse.hasPosting` reports -- see that field's doc comment
   * for why `origin` is never the thing to read.
   */
  it("flips hasPosting on GET /applications from false to true, while leaving origin 'email'", async () => {
    const app = newApp();
    const user = await createUser("tier-haspos@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    const before = await app.inject({ method: "GET", url: "/applications", headers: { cookie } });
    const beforeRow = (before.json() as { applications: Array<Record<string, unknown>> })
      .applications[0];
    expect(beforeRow.id).toBe(applicationId);
    expect(beforeRow.hasPosting).toBe(false);
    expect(beforeRow.origin).toBe("email");

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    const after = await app.inject({ method: "GET", url: "/applications", headers: { cookie } });
    const afterRow = (after.json() as { applications: Array<Record<string, unknown>> })
      .applications[0];
    expect(afterRow.hasPosting).toBe(true);
    // Provenance did not change: where this row came from is still the inbox.
    expect(afterRow.origin).toBe("email");
    // And the list response still carries NO description text -- Nicole's own
    // 2026-12-29 decision ("the regular apps dont show JDs, so these ones
    // dont need to either"). Putting it here would multiply the dashboard's
    // one big request by the one thing the page never renders.
    expect(Object.keys(afterRow)).not.toContain("description");
    expect(Object.keys(afterRow)).not.toContain("jobDescription");
  });

  /**
   * THE SCORABILITY CLAIM ITSELF, measured where scorability actually lives:
   * findUnscoredScorePairsForUser, whose INNER JOIN on `application_postings`
   * is the entire two-tier split. Before the save the sweep cannot see this
   * application at all; after it, the pair is there WITH the user's own text
   * as the posting description.
   */
  it("puts the (application, checked resume) pair into the re-score sweep's set, carrying the typed description", async () => {
    const app = newApp();
    const user = await createUser("tier-pairs@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    const resumeId = await checkTheResume(user.id);

    const before = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(before.totalPairs).toBe(0);
    expect(before.pairs).toEqual([]);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    const after = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(after.totalPairs).toBe(1);
    expect(after.pairs).toHaveLength(1);
    expect(after.pairs[0].applicationId).toBe(applicationId);
    expect(after.pairs[0].resumeId).toBe(resumeId);
    expect(after.pairs[0].posting.description).toBe(FIXTURE_JD);
    // Title and company come from the APPLICATION row, not from the snapshot
    // -- so an imported row brings its own, and nothing had to be invented.
    expect(after.pairs[0].posting.company).toBe("Widgetworks");
    expect(after.pairs[0].posting.title).toBe("Widget Reliability Engineer");
  });

  /**
   * END TO END, through the REAL sweep. The pair query above is the gate; this
   * is the thing the gate is for. A fake scorer stands in for Claude (no
   * Anthropic call is made or possible here), but everything else --
   * sweepMissingScores, the claim set, saveJobScore, the score row -- is the
   * production path that runs after a user's next search.
   */
  it("gets a REAL score row written for a pair that could not be scored before the save", async () => {
    const app = newApp();
    const user = await createUser("tier-sweep@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    const resumeId = await checkTheResume(user.id);

    const jobsScored: ScorableJob[] = [];
    const deps = {
      scoring: [
        {
          resumeId,
          scoreJob: async (job: ScorableJob): Promise<ScoredJobFields> => {
            jobsScored.push(job);
            return FULL_SCORE;
          },
        },
      ],
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    };

    // Before the save: the sweep finds nothing to do, because the INNER JOIN
    // has nothing to join to.
    const beforeSweep = await sweepMissingScores(app, user.id, deps);
    expect(beforeSweep.totalMissingPairs).toBe(0);
    expect(jobsScored).toEqual([]);
    expect(await scoreRowCount(applicationId)).toBe(0);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    const afterSweep = await sweepMissingScores(app, user.id, deps);

    expect(afterSweep.totalMissingPairs).toBe(1);
    expect(afterSweep.scored).toBe(1);
    // The scorer was handed the user's own text, not an empty posting.
    expect(jobsScored).toHaveLength(1);
    expect(jobsScored[0].description).toBe(FIXTURE_JD);
    // And the row that renders as a filled-in score bar now exists.
    expect(await scoreRowCount(applicationId)).toBe(1);
    const stored = await pool.query<{ match_score: number }>(
      "SELECT match_score FROM application_resume_scores WHERE application_id = $1",
      [applicationId],
    );
    expect(stored.rows[0].match_score).toBe(FULL_SCORE.matchScore);
  });

  /**
   * WHAT SCORING TURNS OUT TO REQUIRE BEYOND THE DESCRIPTION, pinned here
   * because the ticket asks for it to be established rather than assumed.
   *
   * THE ANSWER: a posting row and at least one CHECKED resume, and nothing
   * else that an imported application does not already have. No job_url is
   * needed anywhere on the scoring path (findUnscoredScorePairsForUser does
   * not read it, and neither does buildJobSuffix). `company` is NOT NULL on
   * `applications`, so it is always there. `role` is the one real gap, and it
   * is a PRE-EXISTING one: migration 1798200000000 made it nullable, and
   * findUnscoredScorePairsForUser's SELECT (`a.role AS title`) is typed
   * `title: string` while the column can be NULL.
   *
   * THIS TEST WAS WRITTEN AS A PIN ON A DEFECT AND IS NOW A PIN ON THE FIX --
   * deliberately the same test, flipped, not a new one, so that anyone who
   * remembers "there's a test that says the prompt reads `Title: null`" finds
   * it here saying the opposite rather than wondering where it went. The
   * earlier version asserted `toContain("Title: null")` and this comment said
   * fixing it "belongs in its own ticket" (filed as `15f70a1`). The fable
   * review of b42b56b argued the opposite and the PM agreed: this ticket was
   * asked to establish what scoring actually REQUIRES, the answer turned out
   * to be "a title, or a fallback for one", so deferring left the ticket
   * answering its own central question incompletely -- and a test that
   * asserts a defect is a strange thing to merge when the fix is one `??`.
   * `15f70a1` is closed as absorbed here.
   *
   * WHAT WAS WRONG: `applications.role` has been nullable since migration
   * 1798200000000, findUnscoredScorePairsForUser's SELECT (`a.role AS title`)
   * was typed `title: string` against it, and buildJobSuffix interpolated
   * `job.title` with no fallback while every other field in that prompt uses
   * `?? "not stated"`. So a role-less application scored against a prompt
   * reading the literal four characters `Title: null`.
   *
   * WHY IT MATTERED HERE AND NOT BEFORE: a role-less application is almost
   * always one the email importer created (42 of the 53 messages Nicole's real
   * import could not resolve were `no_role` -- see that migration's header),
   * and before this route existed such a row had no posting snapshot and could
   * therefore never reach the sweep at all. The gap was unreachable. This
   * route makes it reachable -- and an untitled imported row is the MODAL
   * shape of what this feature is for, so it is the common case rather than a
   * corner. The fix was also zero-risk for prompt caching: the suffix sits
   * after the cached prefix's cache_control breakpoint, so editing it
   * invalidates nothing.
   *
   * The promotion half is unchanged and still the point: a role-less
   * application IS promoted and IS scored, because a description plus an
   * employer is a real thing to score against.
   */
  it("promotes an application with NO KNOWN ROLE too -- and its null title reaches the scoring prompt as 'not stated', like every other absent field (was a pin on `Title: null`; b42b56b fixed it)", async () => {
    const app = newApp();
    const user = await createUser("tier-no-role@example.com");
    const cookie = await signIn(user.id);
    const created = await createApplication({
      userId: user.id,
      company: "Widgetworks",
      role: null,
      origin: "email",
    });
    await checkTheResume(user.id);

    expect((await putDescription(app, cookie, created.id, FIXTURE_JD)).statusCode).toBe(200);

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(found.totalPairs).toBe(1);
    expect(found.pairs[0].posting.company).toBe("Widgetworks");
    // Still null all the way out of the database -- nothing invents a title.
    // The type now SAYS so, too (it read `title: string` before b42b56b).
    expect(found.pairs[0].posting.title).toBeNull();

    // And this is what that becomes in the prompt. The inverted assertion is
    // the fix: it used to read toContain("Title: null").
    const suffix = buildJobSuffix(toScorableJob(found.pairs[0].posting));
    expect(suffix).toContain("Title: not stated");
    expect(suffix).not.toContain("Title: null");
    // Not a one-off: it now reads exactly like the other absent fields, which
    // is the whole argument for "not stated" over any other placeholder.
    expect(suffix).toContain("Location: not stated");
  });

  /**
   * THE TAILORING HALF of the same tier. The tailoring routes refuse with 409
   * `no_posting` exactly when findTailoringJobDescriptionForUser reports a null
   * description (apps/api/src/resumes/tailored-routes.ts), so this is the
   * whole of what the save changes for them.
   */
  it("gives the tailoring read path a description to tailor towards, where it had none", async () => {
    const app = newApp();
    const user = await createUser("tier-tailor@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    expect((await findTailoringJobDescriptionForUser(user.id, applicationId))?.jobDescription).toBe(
      null,
    );

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    expect((await findTailoringJobDescriptionForUser(user.id, applicationId))?.jobDescription).toBe(
      FIXTURE_JD,
    );
  });
});

// ---------------------------------------------------------------------------
// NOT CLOBBERED BY A LATER WRITE.
//
// The email importer never writes to `application_postings` at all -- the
// re-scan half of this criterion is proved against the REAL scan endpoint in
// test/email-import-create-on-scan.test.ts, which already owns a fake mailbox.
// What lives here is the OTHER writer: the ed55128 upgrade path inside
// createApplicationFromSearch, which is the only code in this app that writes
// a posting snapshot onto an application it did not just create.
// ---------------------------------------------------------------------------

describe("a later live search does not clobber the description the user typed", () => {
  it("keeps the user's text when search upgrades the same imported row in place", async () => {
    const app = newApp();
    const user = await createUser("upgrade@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    // Live search now finds the real posting for the SAME (company, role).
    // ed55128: exactly one URL-less, origin 'email' candidate matches, so this
    // upgrades that row in place and returns null rather than inserting a
    // second application.
    const upgraded = await createApplicationFromSearch({
      userId: user.id,
      company: "Widgetworks",
      role: "Widget Reliability Engineer",
      jobUrl: "https://jobs.example.com/widget-reliability",
      rawNote: "found by live search after the user had already typed a description",
      posting: { description: "The board's own copy, scraped later." },
    });
    expect(upgraded, "ed55128 upgrades in place and returns null").toBeNull();

    // The URL landed -- so the upgrade really did run over this row, which is
    // what makes the next assertion mean something.
    const row = await pool.query<{ job_url: string | null }>(
      "SELECT job_url FROM applications WHERE id = $1",
      [applicationId],
    );
    expect(row.rows[0].job_url).toBe("https://jobs.example.com/widget-reliability");

    // And the description the USER typed survived it.
    const stored = await findTailoringJobDescriptionForUser(user.id, applicationId);
    expect(stored?.jobDescription).toBe(FIXTURE_JD);
  });
});

// ---------------------------------------------------------------------------
// TICKET 8232a6d: the SAME upgrade merges in the posting's structured
// fields, instead of discarding them the way `ON CONFLICT ... DO NOTHING`
// did. Two directions, each pinned by its own test:
//
//  1. A field the hand-described row never had (always the case in
//     practice -- saveApplicationJobDescriptionForUser never writes
//     location/location_type/pay_type/commitment/salary_range_*, see its
//     own doc comment and the "does not invent the posting fields" test
//     above) gets FILLED from the incoming posting.
//  2. A field the row already has (a shape not reachable through this
//     app's own routes today, since the only two writers of this table are
//     this merge and that hand-description path -- seeded directly via SQL
//     here, the same way the "does not invent" test above reads the row
//     directly rather than only through the HTTP layer) is left alone,
//     exactly like `description`.
//
// Both tests use a TITLED row (importedApplication always sets a role) --
// the ticket's own note that a role-less row never reaches ed55128's match
// at all, so a fixture built on one would prove nothing about this code
// path.
// ---------------------------------------------------------------------------

describe("a later live search fills in the posting's structured fields (ticket 8232a6d)", () => {
  it("fills location/type/commitment/salary from the posting, without losing the user's description", async () => {
    const app = newApp();
    const user = await createUser("merge-fill@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    const upgraded = await createApplicationFromSearch({
      userId: user.id,
      company: "Widgetworks",
      role: "Widget Reliability Engineer",
      jobUrl: "https://jobs.example.com/widget-reliability-full",
      rawNote: "found by live search after the user had already typed a description",
      posting: {
        description: "The board's own copy, scraped later.",
        location: "Remote (US)",
        locationType: "remote",
        payType: "salary",
        commitment: "full_time",
        salaryRange: { min: 120_000, max: 150_000, currency: "USD" },
      },
    });
    expect(upgraded, "ed55128 upgrades in place and returns null").toBeNull();

    const row = await pool.query<{
      job_url: string | null;
      location: string | null;
      location_type: string | null;
      pay_type: string | null;
      commitment: string | null;
      salary_range_min: string | null;
      salary_range_max: string | null;
      salary_range_currency: string | null;
    }>(
      `SELECT a.job_url, p.location, p.location_type, p.pay_type, p.commitment,
              p.salary_range_min, p.salary_range_max, p.salary_range_currency
         FROM applications a
         JOIN application_postings p ON p.application_id = a.id
        WHERE a.id = $1`,
      [applicationId],
    );
    expect(row.rows).toHaveLength(1);
    const posting = row.rows[0];

    // The URL landed, so the upgrade really did run over this row.
    expect(posting.job_url).toBe("https://jobs.example.com/widget-reliability-full");

    // The fields the user never typed are now filled from the posting --
    // this is the defect: they used to stay null forever.
    expect(posting.location).toBe("Remote (US)");
    expect(posting.location_type).toBe("remote");
    expect(posting.pay_type).toBe("salary");
    expect(posting.commitment).toBe("full_time");
    expect(posting.salary_range_min).toBe("120000");
    expect(posting.salary_range_max).toBe("150000");
    expect(posting.salary_range_currency).toBe("USD");

    // And the description the user typed is untouched -- the property the
    // old `ifAbsent` flag protected (by discarding the rest of the
    // posting) and `onConflictMerge`'s real DO UPDATE must keep protecting
    // without that collateral loss.
    const stored = await findTailoringJobDescriptionForUser(user.id, applicationId);
    expect(stored?.jobDescription).toBe(FIXTURE_JD);
  });

  it("never overwrites a structured field the row already has, going the other direction", async () => {
    const app = newApp();
    const user = await createUser("merge-protect@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    // Seed a value directly -- not reachable through any route today (the
    // only two writers of this table are this exact merge and the
    // hand-description path, which never sets these columns), but the
    // COALESCE direction must hold regardless of how a non-null value got
    // there. Proves the merge fills ABSENT fields without being a
    // last-writer-wins overwrite of whatever is already present.
    await pool.query(
      `UPDATE application_postings
          SET location = 'Existing Office (Pre-Search)',
              salary_range_min = 200000, salary_range_max = 250000,
              salary_range_currency = 'GBP'
        WHERE application_id = $1`,
      [applicationId],
    );

    const upgraded = await createApplicationFromSearch({
      userId: user.id,
      company: "Widgetworks",
      role: "Widget Reliability Engineer",
      jobUrl: "https://jobs.example.com/widget-reliability-protect",
      rawNote: "found by live search after the row already had structured fields",
      posting: {
        description: "The board's own copy, scraped later.",
        location: "Remote (US)",
        locationType: "remote",
        salaryRange: { min: 120_000, max: 150_000, currency: "USD" },
      },
    });
    expect(upgraded, "ed55128 upgrades in place and returns null").toBeNull();

    const row = await pool.query<{
      location: string | null;
      location_type: string | null;
      salary_range_min: string | null;
      salary_range_max: string | null;
      salary_range_currency: string | null;
    }>(
      `SELECT location, location_type, salary_range_min, salary_range_max, salary_range_currency
         FROM application_postings WHERE application_id = $1`,
      [applicationId],
    );
    expect(row.rows).toHaveLength(1);

    // The pre-existing value wins -- not overwritten by the incoming posting.
    expect(row.rows[0].location).toBe("Existing Office (Pre-Search)");
    expect(row.rows[0].salary_range_min).toBe("200000");
    expect(row.rows[0].salary_range_max).toBe("250000");
    expect(row.rows[0].salary_range_currency).toBe("GBP");

    // location_type was null on the seeded row (only location and salary
    // were seeded above), so it IS filled from the incoming posting -- this
    // is the other half of the same test, confirming the seed didn't
    // accidentally freeze every column.
    expect(row.rows[0].location_type).toBe("remote");

    const stored = await findTailoringJobDescriptionForUser(user.id, applicationId);
    expect(stored?.jobDescription).toBe(FIXTURE_JD);
  });

  it("never pairs an existing range's bounds with an incoming currency that never described them (opus review, Finding 2)", async () => {
    const app = newApp();
    const user = await createUser("merge-partial-triple@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);

    // Seed the shape sanitizeSalaryRangeForStorage itself produces for a
    // posting whose source states a range but no currency (USAJOBS, per
    // migration 1798800000000's header) -- a range with a NULL currency.
    // Not reachable through this app's own routes today (same caveat as
    // the "never overwrites" test above: the only two writers of this
    // table are this merge and the hand-description path, and the latter
    // never touches these columns), seeded directly to pin the merge's
    // behaviour against this shape regardless of how it could arise.
    await pool.query(
      `UPDATE application_postings
          SET salary_range_min = 100000, salary_range_max = 120000,
              salary_range_currency = NULL
        WHERE application_id = $1`,
      [applicationId],
    );

    const upgraded = await createApplicationFromSearch({
      userId: user.id,
      company: "Widgetworks",
      role: "Widget Reliability Engineer",
      jobUrl: "https://jobs.example.com/widget-reliability-partial-triple",
      rawNote: "found by live search after the row already had a currency-less range",
      posting: {
        description: "The board's own copy, scraped later.",
        salaryRange: { min: 80_000, max: 90_000, currency: "GBP" },
      },
    });
    expect(upgraded, "ed55128 upgrades in place and returns null").toBeNull();

    const row = await pool.query<{
      salary_range_min: string | null;
      salary_range_max: string | null;
      salary_range_currency: string | null;
    }>(
      `SELECT salary_range_min, salary_range_max, salary_range_currency
         FROM application_postings WHERE application_id = $1`,
      [applicationId],
    );
    expect(row.rows).toHaveLength(1);

    // The existing bounds win (min was already set, so the row is
    // protected like every other already-present field) -- AND the
    // currency stays with them rather than being taken from the incoming
    // posting. A bare COALESCE on currency alone would take the incoming
    // "GBP" here, pairing it with bounds it never described.
    expect(row.rows[0].salary_range_min).toBe("100000");
    expect(row.rows[0].salary_range_max).toBe("120000");
    expect(row.rows[0].salary_range_currency).toBeNull();
  });

  it("leaves captured_at alone on this merge, unlike an edit which deliberately bumps it", async () => {
    const app = newApp();
    const user = await createUser("merge-captured-at@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    await putDescription(app, cookie, applicationId, FIXTURE_JD);
    expect(await capturedAt(applicationId)).not.toBeNull();
    // Backdated so the comparison does not depend on two now() calls
    // landing in different microseconds -- same technique as the "moves
    // captured_at forward on an edit" test above, which pins the OPPOSITE
    // behaviour on the hand-edit path.
    await pool.query(
      "UPDATE application_postings SET captured_at = captured_at - interval '2 days' WHERE application_id = $1",
      [applicationId],
    );
    const backdated = await capturedAt(applicationId);

    const upgraded = await createApplicationFromSearch({
      userId: user.id,
      company: "Widgetworks",
      role: "Widget Reliability Engineer",
      jobUrl: "https://jobs.example.com/widget-reliability-captured-at",
      rawNote: "found by live search well after the user's description was captured",
      posting: {
        description: "The board's own copy, scraped later.",
        location: "Remote (US)",
      },
    });
    expect(upgraded, "ed55128 upgrades in place and returns null").toBeNull();

    const after = await capturedAt(applicationId);
    expect(after).not.toBeNull();
    // Not bumped: the merge fills structured fields but never re-captures
    // the description, so captured_at -- "how stale is the text we would
    // re-score against" -- has nothing to update.
    expect((after as Date).getTime()).toBe((backdated as Date).getTime());
  });
});

// ---------------------------------------------------------------------------
// Local fixtures used by the tier-change block.
// ---------------------------------------------------------------------------

const FULL_SCORE: ScoredJobFields = {
  matchScore: 71,
  components: { skillsMatch: 71, experienceDepth: 71, domainFit: 71, keywordCoverage: 71 },
  rationale: "Covers the core of the posting.",
  levelFit: "well_matched",
  levelFitNote: "",
  strengths: ["Runbooks"],
  gaps: ["Kubernetes"],
};

/**
 * Checks the one resume signIn linked, for scoring, and returns its id.
 * findUnscoredScorePairsForUser CROSS JOINs the checked set, so with nothing
 * checked there are no pairs for ANY application and the tier-change tests
 * would pass for the wrong reason.
 */
async function checkTheResume(userId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "SELECT id::text AS id FROM resumes WHERE user_id = $1",
    [userId],
  );
  expect(result.rows, "signIn links exactly one resume").toHaveLength(1);
  const resumeId = result.rows[0].id;
  expect((await setSelectedResumesForScoring(userId, [resumeId])).ok).toBe(true);
  return resumeId;
}

async function scoreRowCount(applicationId: string): Promise<number> {
  const result = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM application_resume_scores WHERE application_id = $1",
    [applicationId],
  );
  return result.rows[0].n;
}

// ---------------------------------------------------------------------------
// TICKET 8c8a3f8: THE SAVE NOW SCHEDULES THE SCORING.
//
// Everything above this line proves the tier change -- the text saves, the
// pair becomes visible to findUnscoredScorePairsForUser, and a sweep run BY
// HAND against it writes a real score row. Every one of those is true and not
// one of them asks whether anything TRIGGERS. It did not: sweepMissingScores
// had exactly one caller (the end of a search run), so Nicole pasted a
// recruiter-sent description onto a row whose account had not searched for a
// week and reported "I think it might have hung". Nothing hung and nothing
// started.
//
// So the criterion these tests exist for is "a score row appears WITHOUT ANY
// SEARCH RUN" -- no createSearchScheduler.trigger(), no runJobSearch, no
// hand-called sweepMissingScores anywhere below. The only thing that happens
// is a PUT.
//
// STILL NOT ONE LIVE ANTHROPIC CALL. Every client below is a hand-written
// AnthropicMessagesClient fake (same pattern as test/search-scheduler.ts's
// fakeAnthropicClient); test/setup/no-live-anthropic.ts is the backstop. The
// fakes here count and gate calls, which is what makes "no call the save did
// not ask for" an assertion rather than an intention.
// ---------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

/** A well-formed scoring reply -- the shape parseScoringResponse expects.
 * Same payload shape as test/search-scheduler.test.ts's GOOD_SCORE_REPLY. */
function scoringReply(): BetaMessage {
  return {
    id: "msg_8c8a3f8",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [
      {
        type: "text",
        citations: null,
        text: JSON.stringify({
          components: {
            skillsMatch: 64,
            experienceDepth: 64,
            domainFit: 64,
            keywordCoverage: 64,
          },
          rationale: "Keeps widgets upright for a living.",
          levelFit: "well_matched",
          levelFitNote: "",
          strengths: ["Runbooks"],
          gaps: [],
        }),
      },
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as unknown as BetaMessage;
}

/**
 * A fake client that records every request and can be made to HOLD each one
 * until `open()` -- which is what makes "the 200 did not wait for scoring" a
 * measurement: with the gate shut, a response that arrives while a call is
 * provably still in flight cannot have waited for it.
 *
 * `gated: false` resolves immediately and is the plain counting client.
 */
function fakeScoringClient(gated: boolean) {
  const requests: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  let active = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params) {
          requests.push(params);
          active += 1;
          if (gated) await gate;
          active -= 1;
          return scoringReply();
        },
      },
    },
  };
  return {
    client,
    requests,
    callCount: () => requests.length,
    active: () => active,
    open: () => release(),
  };
}

/** A fake client whose every call rejects, for the "a failing scorer must
 * not fail the save" criterion. */
function rejectingScoringClient() {
  let calls = 0;
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create() {
          calls += 1;
          // Named, not anonymous: describeError logs only the class name, so
          // this is what a reader of the log would see.
          const err = new Error("fake scorer refuses");
          err.name = "FakeScorerError";
          throw err;
        },
      },
    },
  };
  return { client, callCount: () => calls };
}

/** buildApp with scoring WIRED -- the production shape, minus the network.
 * `newApp()` above deliberately leaves anthropicClient null (scoring off),
 * which is why every test in this block builds its own. */
function newScoringApp(client: AnthropicMessagesClient): FastifyInstance {
  const app = buildApp({ logger: false, anthropicClient: client });
  activeApps.push(app);
  return app;
}

/**
 * Polls `predicate` until it is true. Scoring on save is fire-and-forget by
 * design, so there is no promise for a test to await -- the only honest way
 * to observe it is to watch for its effect, which is also the only way the
 * user observes it.
 *
 * Fails with `label` rather than a bare timeout, because "the row never
 * appeared" and "the call was never made" are different defects.
 */
async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Links a SECOND (and third) resume to a user `signIn` has already set up,
 * and checks the given set for scoring. Returns the checked ids. */
async function checkResumes(userId: string, extraNames: string[]): Promise<string[]> {
  for (const [index, name] of extraNames.entries()) {
    const hash = `jd-extra-resume-${userId}-${index}`;
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: `${name}.pdf`,
      contentType: "application/pdf",
      fileBytes: Buffer.from(`%PDF-1.4 ${name}`),
      name,
    });
    expect(await linkResumeToUser(hash, userId)).toBe(true);
  }
  const all = await pool.query<{ id: string }>(
    "SELECT id::text AS id FROM resumes WHERE user_id = $1 ORDER BY created_at, id",
    [userId],
  );
  const ids = all.rows.map((row) => row.id);
  expect((await setSelectedResumesForScoring(userId, ids)).ok).toBe(true);
  return ids;
}

/** A second INVENTED description, so a request's payload can be attributed to
 * one application rather than the other. */
const OTHER_FIXTURE_JD = [
  "Sprocket Calibration Lead",
  "",
  "You will own the calibration bench and the queue in front of it.",
].join("\n");

/** Every score row for one application, as (resume id, match score). */
async function scoreRows(applicationId: string): Promise<Array<[string, number]>> {
  const result = await pool.query<{ resume_id: string; match_score: number }>(
    "SELECT resume_id::text AS resume_id, match_score FROM application_resume_scores WHERE application_id = $1 ORDER BY resume_id",
    [applicationId],
  );
  return result.rows.map((row) => [row.resume_id, row.match_score]);
}

describe("PUT /applications/:id/job-description -- IT SCHEDULES THE SCORING (ticket 8c8a3f8)", () => {
  it("writes a REAL score row with NO SEARCH RUN ANYWHERE -- the one criterion b42b56b's otherwise-thorough proof left open", async () => {
    const fake = fakeScoringClient(false);
    const app = newScoringApp(fake.client);
    const user = await createUser("on-save-e2e@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    const resumeId = await checkTheResume(user.id);

    // The premise, asserted rather than assumed: nothing has scored this,
    // nothing has run a search, and there is no search run row at all.
    expect(await scoreRowCount(applicationId)).toBe(0);
    const runs = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM search_runs WHERE user_id = $1",
      [user.id],
    );
    expect(runs.rows[0].n).toBe(0);

    const response = await putDescription(app, cookie, applicationId, FIXTURE_JD);
    expect(response.statusCode).toBe(200);

    await waitUntil(async () => (await scoreRowCount(applicationId)) === 1, "the score row");

    // The row the dashboard renders as a filled-in bar, keyed to the resume
    // that was checked.
    expect(await scoreRows(applicationId)).toEqual([[resumeId, 64]]);
    // And still no search run: the trigger was the PUT, nothing else.
    const runsAfter = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM search_runs WHERE user_id = $1",
      [user.id],
    );
    expect(runsAfter.rows[0].n).toBe(0);
    // Exactly one Anthropic call, carrying the user's own text.
    expect(fake.callCount()).toBe(1);
    expect(JSON.stringify(fake.requests[0])).toContain("keep the widget fleet upright");
  });

  it("answers 200 while the scoring call is STILL IN FLIGHT -- the response provably does not wait for it", async () => {
    // The gate is the whole test: every scoring call blocks until open(), so
    // a 200 that arrives first cannot have waited for one.
    const fake = fakeScoringClient(true);
    const app = newScoringApp(fake.client);
    const user = await createUser("on-save-nowait@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    await checkTheResume(user.id);

    const response = await putDescription(app, cookie, applicationId, FIXTURE_JD);
    expect(response.statusCode).toBe(200);
    // The saved text came back on the response that did not wait.
    expect((response.json() as ApplicationJobDescriptionResponse).description).toBe(FIXTURE_JD);

    // At the instant the response landed, scoring cannot have finished --
    // nothing has released the gate.
    expect(await scoreRowCount(applicationId)).toBe(0);

    // Now show it genuinely STARTED behind the response, rather than not
    // having been scheduled at all: the call reaches the client and sits
    // there, held, with the 200 already delivered.
    await waitUntil(() => fake.active() === 1, "the scoring call to reach the held client");
    expect(await scoreRowCount(applicationId)).toBe(0);

    fake.open();
    await waitUntil(async () => (await scoreRowCount(applicationId)) === 1, "the score row");
  });

  /**
   * FABLE REVIEW OF THIS TICKET: the save path's own comment claims its
   * scoring calls are drained through `trackScoringCall` on shutdown, same
   * as a search run's and a post-run sweep's -- and nothing in this file
   * pinned it. Dropping `onScoringDispatched: trackScoringCall` from
   * `scoreApplicationOnSave` (src/search/scheduler.ts) survived every other
   * test here, because every one of them waits for the score row by
   * polling, never by racing `app.close()` against it. A shutdown-order
   * regression is exactly the invisible-until-production class: the save
   * still answers 200, the row still eventually appears under normal
   * conditions, and only a graceful shutdown landing in the gap would ever
   * show the difference -- by silently dropping an in-flight write instead
   * of waiting for it.
   *
   * Shape: start a save-path scoring call against a GATED client, call
   * app.close(), and prove it is still pending while the gate stays shut --
   * only then open the gate and let it resolve.
   */
  it("app.close() waits for a save-path scoring call to settle -- not just for ones dispatched by a search run or its post-run sweep", async () => {
    const fake = fakeScoringClient(true);
    const app = newScoringApp(fake.client);
    const user = await createUser("on-save-shutdown-drain@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    await checkTheResume(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);
    await waitUntil(() => fake.active() === 1, "the save-path call to reach the held client");
    expect(await scoreRowCount(applicationId)).toBe(0);

    const closed = app.close();
    // The gate is still shut. If onScoringDispatched were dropped from the
    // save path, nothing would be tracking this call at all and close()
    // would resolve right now, regardless. Race it against a timer to prove
    // it has NOT resolved -- not merely "has not resolved yet by the time we
    // happened to check".
    const STILL_PENDING = Symbol("still pending");
    const outcome = await Promise.race([
      closed.then(() => "closed" as const),
      new Promise((resolve) => setTimeout(() => resolve(STILL_PENDING), 200)),
    ]);
    expect(outcome).toBe(STILL_PENDING);
    expect(await scoreRowCount(applicationId)).toBe(0);

    fake.open();
    await closed;

    // The INSTANT close() resolves, the write must already be visible --
    // not "eventually, if you poll a little longer after this" -- same
    // exactness search-scheduler.test.ts's drain tests pin for the other
    // two dispatchers.
    expect(await scoreRowCount(applicationId)).toBe(1);
  }, 10_000);

  it("makes ONE call per CHECKED RESUME and not one more -- and cannot reach the user's other unscored applications", async () => {
    const fake = fakeScoringClient(false);
    const app = newScoringApp(fake.client);
    const user = await createUser("on-save-budget@example.com");
    const cookie = await signIn(user.id);
    const [resumeA, resumeB] = await checkResumes(user.id, ["Resume 2"]);
    expect([resumeA, resumeB]).toHaveLength(2);

    const saved = await importedApplication(user.id, "Widgetworks");
    // A SECOND application of the same user's, equally unscored and equally
    // scorable -- its description is written straight to the database rather
    // than through the route, so nothing has ever scheduled scoring for it.
    // This is the "back door to a full sweep" guard: Nicole has objected to
    // unrequested spend by name, and a save must not pay for this row.
    const bystander = await importedApplication(user.id, "Sprocketworks");
    expect(
      (await saveApplicationJobDescriptionForUser(user.id, bystander, OTHER_FIXTURE_JD)).ok,
    ).toBe(true);
    // The bystander is genuinely eligible RIGHT NOW -- two pairs sitting in
    // this user's USER-scoped backlog before the save is even made. Asserted,
    // so "the save did not score it" cannot be confused with "it was never
    // scorable".
    const before = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(before.totalPairs).toBe(2);
    expect(new Set(before.pairs.map((pair) => pair.applicationId))).toEqual(new Set([bystander]));

    expect((await putDescription(app, cookie, saved, FIXTURE_JD)).statusCode).toBe(200);
    await waitUntil(async () => (await scoreRowCount(saved)) === 2, "both score rows");

    // TWO calls: one per checked resume on the row that was saved.
    expect(fake.callCount()).toBe(2);
    expect((await scoreRows(saved)).map(([id]) => id).sort()).toEqual([resumeA, resumeB].sort());
    // And nothing at all for the bystander -- no row, and no request
    // carrying its description.
    expect(await scoreRowCount(bystander)).toBe(0);
    expect(JSON.stringify(fake.requests)).not.toContain("Sprocket Calibration Lead");

    // Settled, not merely "not yet": give the fire-and-forget path room to
    // make a third and fourth call if it were ever going to, then re-assert.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fake.callCount()).toBe(2);
    expect(await scoreRowCount(bystander)).toBe(0);
    // The bystander's two pairs are STILL missing -- which is the shape of
    // the bound: a user-wide sweep at this moment would find four pairs and
    // pay for two more, and the save did not.
    const after = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(after.totalPairs).toBe(2);
    expect(new Set(after.pairs.map((pair) => pair.applicationId))).toEqual(new Set([bystander]));
  });

  it("a scorer that REJECTS leaves the save at 200, writes no row, and raises no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const fake = rejectingScoringClient();
      const app = newScoringApp(fake.client);
      const user = await createUser("on-save-failing@example.com");
      const cookie = await signIn(user.id);
      const applicationId = await importedApplication(user.id);
      await checkTheResume(user.id);

      const response = await putDescription(app, cookie, applicationId, FIXTURE_JD);
      // The save succeeded, because it HAD succeeded before scoring was ever
      // attempted -- scoring is dispatched after the write and cannot
      // retract it.
      expect(response.statusCode).toBe(200);
      expect((response.json() as ApplicationJobDescriptionResponse).hasPosting).toBe(true);

      await waitUntil(() => fake.callCount() === 1, "the failing scoring call");
      // The description is still stored: a failed score does not roll the
      // save back.
      expect(
        (await findTailoringJobDescriptionForUser(user.id, applicationId))?.jobDescription,
      ).toBe(FIXTURE_JD);
      // No row -- the pair stays missing, which is exactly the state a later
      // attempt looks for.
      expect(await scoreRowCount(applicationId)).toBe(0);

      // Let the rejection propagate as far as it is ever going to. Node
      // reports an unhandled rejection after the microtask queue drains, so a
      // real timer here is what gives it the chance to fire.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does NOT serialize per user: a second save dispatches while the first save's scoring is still in flight", async () => {
    // Why this is pinned rather than assumed -- see
    // scoreApplicationOnSave's own comment. The post-run sweep is guarded by
    // a per-user `sweepInFlight` Set that makes a second sweep SKIP ENTIRELY,
    // and the save path deliberately does not consult it. If it ever did,
    // this test is what would fail: the second save would score nothing.
    const fake = fakeScoringClient(true);
    const app = newScoringApp(fake.client);
    const user = await createUser("on-save-concurrent@example.com");
    const cookie = await signIn(user.id);
    await checkTheResume(user.id);
    const first = await importedApplication(user.id, "Widgetworks");
    const second = await importedApplication(user.id, "Sprocketworks");

    expect((await putDescription(app, cookie, first, FIXTURE_JD)).statusCode).toBe(200);
    await waitUntil(() => fake.active() === 1, "the first save's call to be in flight");

    // The first save's scoring is held open RIGHT NOW. Save the second.
    expect((await putDescription(app, cookie, second, OTHER_FIXTURE_JD)).statusCode).toBe(200);
    await waitUntil(() => fake.active() === 2, "the second save's call to be in flight TOO");

    fake.open();
    await waitUntil(
      async () => (await scoreRowCount(first)) === 1 && (await scoreRowCount(second)) === 1,
      "both applications' score rows",
    );
    expect(fake.callCount()).toBe(2);
  });

  /**
   * THE REASON THE SAVE PATH DOES NOT SHARE `sweepInFlight`, measured.
   *
   * That Set makes a second post-run sweep skip entirely rather than queue,
   * and its own comment argues that is safe because "the sweep is driven by a
   * query over current state, so the in-flight one will already pick up
   * anything the skipped one would have". THE TICKET ASKED WHETHER THAT HOLDS
   * FOR A ROW THAT BECOMES ELIGIBLE MID-SWEEP. It does not, and this is the
   * measurement: a sweep queries ONCE, at its start, and then awaits the
   * pairs that query returned. "Current state" means current as of that one
   * query, not continuously.
   *
   * For the post-run sweep the consequence is bounded -- the NEXT run's sweep
   * finds the row. A save has no next run, which is this whole ticket. So
   * sharing the guard would have reproduced the defect inside its own fix, in
   * the window hardest to notice.
   *
   * No route is involved here: this is the sweep's own behaviour, driven by
   * hand, which is the only way to hold a sweep open across a save.
   */
  it("a row that becomes eligible DURING a sweep is invisible to that sweep -- so 'the in-flight sweep will pick it up' is FALSE for a save", async () => {
    const app = newApp();
    const user = await createUser("on-save-midsweep@example.com");
    // signIn only to get the resume linked; no request is made in this test.
    await signIn(user.id);
    const resumeId = await checkTheResume(user.id);
    const early = await importedApplication(user.id, "Widgetworks");
    const late = await importedApplication(user.id, "Sprocketworks");
    expect((await saveApplicationJobDescriptionForUser(user.id, early, FIXTURE_JD)).ok).toBe(true);

    // A scorer that blocks, so the sweep can be held between its query and
    // its completion.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scored: ScorableJob[] = [];
    const sweepPromise = sweepMissingScores(app, user.id, {
      scoring: [
        {
          resumeId,
          scoreJob: async (job: ScorableJob): Promise<ScoredJobFields> => {
            scored.push(job);
            await gate;
            return FULL_SCORE;
          },
        },
      ],
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    // The sweep has queried and dispatched: its one pair is at the scorer.
    await waitUntil(() => scored.length === 1, "the sweep's first pair to reach the scorer");

    // NOW the second application becomes eligible -- exactly what a save
    // does. It is eligible by the query's own standard, asserted here so the
    // claim below cannot be confused with "it was never eligible".
    expect((await saveApplicationJobDescriptionForUser(user.id, late, OTHER_FIXTURE_JD)).ok).toBe(
      true,
    );
    const nowEligible = await findUnscoredScorePairsForUser(user.id, {
      applicationId: late,
      limit: 100,
    });
    expect(nowEligible.totalPairs).toBe(1);

    release();
    const outcome = await sweepPromise;

    // THE FINDING: the in-flight sweep scored one pair and never saw the
    // other, because its query had already run. Its own totals say so.
    expect(outcome.totalMissingPairs).toBe(1);
    expect(outcome.attempted).toBe(1);
    expect(outcome.scored).toBe(1);
    expect(scored).toHaveLength(1);
    expect(scored[0].description).toBe(FIXTURE_JD);
    expect(await scoreRowCount(early)).toBe(1);
    expect(await scoreRowCount(late)).toBe(0);
  });

  it("scores NOTHING when scoring is not configured -- the save still succeeds, which is what every other test in this file has been relying on", async () => {
    // buildApp's anthropicClient default is null, so buildScoringTargets
    // returns an empty list and the sweep is a no-op that runs no query at
    // all. Stated as its own assertion because "no LLM call the save did not
    // ask for" has to include the case where there is no LLM.
    const app = newApp();
    const user = await createUser("on-save-no-client@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    await checkTheResume(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await scoreRowCount(applicationId)).toBe(0);
    // The pair IS eligible -- it just has nothing to score it with.
    expect(
      (await findUnscoredScorePairsForUser(user.id, { applicationId, limit: 100 })).totalPairs,
    ).toBe(1);
  });

  it("the application scope is still OWNERSHIP-scoped: another account's id returns no pairs and the PUT 404s without scoring anything", async () => {
    const fake = fakeScoringClient(false);
    const app = newScoringApp(fake.client);
    const owner = await createUser("on-save-owner@example.com");
    const intruder = await createUser("on-save-intruder@example.com");
    const ownerCookie = await signIn(owner.id);
    await checkTheResume(owner.id);
    const intruderCookie = await signIn(intruder.id);
    await checkTheResume(intruder.id);
    const applicationId = await importedApplication(owner.id);
    expect(
      (await saveApplicationJobDescriptionForUser(owner.id, applicationId, FIXTURE_JD)).ok,
    ).toBe(true);

    // The query narrows an owner's own set; it does not replace `user_id`.
    expect(
      (await findUnscoredScorePairsForUser(owner.id, { applicationId, limit: 100 })).totalPairs,
    ).toBe(1);
    expect(
      (await findUnscoredScorePairsForUser(intruder.id, { applicationId, limit: 100 })).totalPairs,
    ).toBe(0);

    // And the route never gets as far as scheduling: the 404 is returned
    // before the save, so there is nothing to score.
    expect((await putDescription(app, intruderCookie, applicationId, FIXTURE_JD)).statusCode).toBe(
      404,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fake.callCount()).toBe(0);
    expect(await scoreRowCount(applicationId)).toBe(0);
    // The owner's own save still works, so the 404 above was about ownership
    // and not about the row being unsaveable.
    expect((await putDescription(app, ownerCookie, applicationId, FIXTURE_JD)).statusCode).toBe(
      200,
    );
    await waitUntil(
      async () => (await scoreRowCount(applicationId)) === 1,
      "the owner's score row",
    );
    expect(fake.callCount()).toBe(1);
  });

  it("a scheduler that throws SYNCHRONOUSLY still leaves the save at 200 -- the saved row must not be reported as a failure", async () => {
    // Not a hypothetical about scoring: scoreApplicationOnSave is the LAST
    // statement before the response, so anything it throws would be reported
    // to the user as a failed save of a description that is, in fact, saved.
    // Driven through a bare Fastify instance rather than buildApp, because
    // this is the one property that needs a dependency buildApp will never
    // hand over: one that is broken.
    const instance = Fastify({ logger: false });
    activeApps.push(instance);
    await instance.register(fastifyCookie);
    const thrown: Array<[string, string]> = [];
    registerApplicationRoutes(instance, {
      scoreApplicationOnSave: (userId, applicationId) => {
        thrown.push([userId, applicationId]);
        throw new Error("scheduler is wired wrong");
      },
    });

    const user = await createUser("on-save-throwing-dep@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);

    const response = await putDescription(instance, cookie, applicationId, FIXTURE_JD);
    expect(response.statusCode).toBe(200);
    expect((response.json() as ApplicationJobDescriptionResponse).hasPosting).toBe(true);
    // It really was called, with this user and this application -- so the
    // 200 is the catch working, not the call being skipped.
    expect(thrown).toEqual([[user.id, applicationId]]);
    // And the description is stored, which is what the 200 claimed.
    expect((await findTailoringJobDescriptionForUser(user.id, applicationId))?.jobDescription).toBe(
      FIXTURE_JD,
    );
  });

  /**
   * WHAT AN EDIT OF AN ALREADY-SCORED DESCRIPTION DOES TODAY -- RAISED FOR
   * NICOLE, NOT DECIDED.
   *
   * It spends NOTHING and changes no score. The pair already has a row, the
   * query's `NOT EXISTS` therefore excludes it, and re-scoring something that
   * already has a score is explicitly out of this ticket's scope.
   *
   * THE CONSEQUENCE, STATED PLAINLY SO IT IS A DECISION RATHER THAN A
   * DISCOVERY: after an edit, the stored score was computed against the OLD
   * text, and nothing anywhere says so. The honest answer is probably that an
   * edit SHOULD re-score -- the thing the number describes has changed -- but
   * that spends one call per checked resume per edit, and the fix for a typo
   * in a pasted posting would cost the same as the original paste. That is
   * Nicole's call.
   *
   * This test pins today's behaviour either way, so whichever way she decides
   * it is a deliberate change to a known state.
   */
  it("spends NOTHING on an EDIT of an already-scored description -- the old score stands, computed against the old text (raised for Nicole, not decided)", async () => {
    const fake = fakeScoringClient(false);
    const app = newScoringApp(fake.client);
    const user = await createUser("on-save-edit@example.com");
    const cookie = await signIn(user.id);
    const applicationId = await importedApplication(user.id);
    await checkTheResume(user.id);

    expect((await putDescription(app, cookie, applicationId, FIXTURE_JD)).statusCode).toBe(200);
    await waitUntil(async () => (await scoreRowCount(applicationId)) === 1, "the first score row");
    expect(fake.callCount()).toBe(1);
    const firstRows = await scoreRows(applicationId);

    // The user fixes a typo, or pastes a fuller version of the posting.
    const edited = `${FIXTURE_JD}\n\nAlso: you will be on call one week in four.`;
    expect((await putDescription(app, cookie, applicationId, edited)).statusCode).toBe(200);
    // Give the fire-and-forget path every chance to spend a second call.
    await new Promise((resolve) => setTimeout(resolve, 200));

    // The NEW text is stored...
    expect((await findTailoringJobDescriptionForUser(user.id, applicationId))?.jobDescription).toBe(
      edited,
    );
    // ...and the score is the OLD one, with no second call made.
    expect(fake.callCount()).toBe(1);
    expect(await scoreRows(applicationId)).toEqual(firstRows);
    expect(JSON.stringify(fake.requests)).not.toContain("on call one week in four");
  });
});
