import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createApplication,
  createSession,
  createUser,
  linkResumeToUser,
} from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// POST /applications/:id/posting-clicks -- ticket 2533436, Part 1 of "did
// the user apply through us?".
//
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/applications.test.ts's header.
//
// THE THREE CLAIMS THIS FILE EXISTS TO PIN (the ticket's own acceptance
// criteria):
//
//  1. ONLY THE OWNER. Another user's application id cannot have a click
//     recorded against it, and "not yours" is answered identically to
//     "does not exist" -- a 404, not a 403.
//  2. POSTING_URL IS CAPTURED FROM THE APPLICATION, NOT FROM THE CLIENT.
//     The route takes no URL in its body at all; recordPostingClick reads
//     the application's own job_url in the same statement that checks
//     ownership.
//  3. APPEND-ONLY. Two clicks on the same application are two rows, not a
//     conflict, and there is no PATCH/PUT/DELETE on this path.
//
// What this file does NOT cover: the client never blocking navigation on a
// failed request -- that is a property of apps/web's fetch call, not of
// this route, and is covered by apps/web/src/pages/DashboardPage.test.tsx
// and apps/web/src/lib/api.test.ts instead.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM application_posting_clicks LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `posting-clicks.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "sessions",
    "resumes",
    "application_posting_clicks",
  ]);
});

afterAll(async () => {
  await closePool();
});

/** A session plus the linked resume requireResume insists on -- same helper
 * as test/delete-application.test.ts, same reason: every route on this
 * surface is gated on both. */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  await createAnonymousResumeUpload({
    correlationTokenHash: `test-resume-for-${userId}`,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("test resume bytes"),
  });
  await linkResumeToUser(`test-resume-for-${userId}`, userId);
  return token;
}

describe("POST /applications/:id/posting-clicks", () => {
  it("401s without a session", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-session@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/toast/engineer",
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      payload: { surface: "dashboard_row" },
    });

    expect(response.statusCode).toBe(401);
    const rows = await pool.query("SELECT 1 FROM application_posting_clicks");
    expect(rows.rows).toHaveLength(0);
  });

  it("records a click, capturing the application's job_url (not anything the client sends), and answers 201", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("owner@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/toast/engineer",
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      // Deliberately a DIFFERENT url, to prove the route never reads it:
      // posting_url comes only from the application's own job_url.
      payload: { surface: "dashboard_row", postingUrl: "https://attacker.example.com/not-this" },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body).toMatchObject({
      applicationId: application.id,
      postingUrl: "https://jobs.example.com/toast/engineer",
      surface: "dashboard_row",
    });
    expect(typeof body.id).toBe("string");
    expect(typeof body.clickedAt).toBe("string");
    expect(new Date(body.clickedAt).toString()).not.toBe("Invalid Date");

    const stored = await pool.query<{
      user_id: string;
      application_id: string;
      posting_url: string | null;
      surface: string;
    }>("SELECT user_id, application_id, posting_url, surface FROM application_posting_clicks");
    expect(stored.rows).toEqual([
      {
        user_id: user.id,
        application_id: application.id,
        posting_url: "https://jobs.example.com/toast/engineer",
        surface: "dashboard_row",
      },
    ]);
  });

  // Ticket 579a412's own decision on this case: a click with no job_url to
  // capture has nothing self-describing to record it as (`posting_url`
  // became mandatory, specifically so every row stays self-describing once
  // its application is gone), so it is NOT RECORDABLE rather than recorded
  // with a hole in it -- a 409, not a 201. This test used to assert a 201
  // with `postingUrl: null` (ticket 2533436); that shape no longer exists.
  it("refuses to record a click when the application has no job_url -- 409 no_posting_url, nothing written", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-url@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "dashboard_row" },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "no_posting_url",
      message:
        "This application has no stored job URL, so there is nothing to record a click against.",
    });

    const rows = await pool.query("SELECT 1 FROM application_posting_clicks WHERE user_id = $1", [
      user.id,
    ]);
    expect(rows.rows).toHaveLength(0);
  });

  it("APPEND-ONLY: two clicks on the same application are two independent rows, not a conflict", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("clicks-twice@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/toast/engineer",
    });

    const first = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "dashboard_row" },
    });
    const second = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "dashboard_row" },
    });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(first.json().id).not.toBe(second.json().id);
    const rows = await pool.query(
      "SELECT 1 FROM application_posting_clicks WHERE application_id = $1",
      [application.id],
    );
    expect(rows.rows).toHaveLength(2);
  });

  it("answers the SAME 404 -- not a 500 -- when the application is deleted concurrently, between the ownership check and the insert's own FK check", async () => {
    // THE RACE: recordPostingClick's INSERT ... SELECT is one statement,
    // but the SELECT's row-visibility check and the INSERT's foreign-key
    // check are not the same check. Hold an uncommitted DELETE of the
    // application on a separate connection, fire the real HTTP request,
    // confirm it is genuinely blocked on that row (not just slow), commit
    // the DELETE, and only then let the request's INSERT proceed -- at
    // which point Postgres raises 23503
    // (application_posting_clicks_application_id_fkey), which the route
    // must catch and answer 404, not let become an unhandled 500.
    const app = buildApp({ logger: false });
    const user = await createUser("deleted-mid-flight@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/toast/engineer",
    });

    const deleter = await pool.connect();
    try {
      await deleter.query("BEGIN");
      await deleter.query("DELETE FROM applications WHERE id = $1", [application.id]);

      const waitingOnLock = async () =>
        (
          await pool.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND pid <> pg_backend_pid()`,
          )
        ).rows.length > 0;
      expect(await waitingOnLock(), "nothing should be waiting yet").toBe(false);

      const responsePromise = app.inject({
        method: "POST",
        url: `/applications/${application.id}/posting-clicks`,
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { surface: "dashboard_row" },
      });

      const deadline = Date.now() + 5_000;
      let blocked = false;
      while (Date.now() < deadline) {
        if (await waitingOnLock()) {
          blocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      // Proves this test actually exercises the race, not just "the route
      // 404s for an unrelated reason" -- if the insert never blocked, the
      // DELETE's commit below would have raced it instead of preceding it.
      expect(blocked, "the insert should be blocked on the DELETE's row lock").toBe(true);

      await deleter.query("COMMIT");

      const response = await responsePromise;
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({
        error: "application_not_found",
        message: "No application with that id exists for this account.",
      });
    } finally {
      deleter.release();
    }

    const rows = await pool.query("SELECT 1 FROM application_posting_clicks");
    expect(rows.rows).toHaveLength(0);
  });

  it("refuses another user's application with the SAME 404 as an id that does not exist, and records nothing", async () => {
    const app = buildApp({ logger: false });
    const owner = await createUser("victim@example.com");
    const attacker = await createUser("attacker@example.com");
    const attackerToken = await signInAs(attacker.id);
    const application = await createApplication({
      userId: owner.id,
      company: "Smartsheet",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/smartsheet/engineer",
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: attackerToken },
      payload: { surface: "dashboard_row" },
    });

    // 404, worded exactly as it is for an id that does not exist at all --
    // never a signal that this id is real under someone else's account.
    // Same posture and same wording as deleteApplication/
    // markApplicationNotInterested.
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "application_not_found",
      message: "No application with that id exists for this account.",
    });

    const rows = await pool.query("SELECT 1 FROM application_posting_clicks");
    expect(rows.rows).toHaveLength(0);
  });

  it("answers the same 404 for an id that does not exist, and 400 for one that is not an id", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("nothing-there@example.com");
    const token = await signInAs(user.id);

    const missing = await app.inject({
      method: "POST",
      url: "/applications/00000000-0000-4000-8000-000000000000/posting-clicks",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "dashboard_row" },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe("application_not_found");

    const malformed = await app.inject({
      method: "POST",
      url: "/applications/not-a-uuid/posting-clicks",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "dashboard_row" },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({
      error: "invalid_id",
      message: "id must be a valid application id.",
    });
  });

  it("400s on a missing or unrecognized surface, and records nothing", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-surface@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/toast/engineer",
    });

    const missing = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toBe("invalid_surface");

    const unrecognized = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "a_surface_nobody_has_shipped_yet" },
    });
    expect(unrecognized.statusCode).toBe(400);
    expect(unrecognized.json().error).toBe("invalid_surface");

    const rows = await pool.query("SELECT 1 FROM application_posting_clicks");
    expect(rows.rows).toHaveLength(0);
  });

  it("403s without a resume (requireResume), same gate as the rest of this surface", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-resume@example.com");
    const token = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/toast/engineer",
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "dashboard_row" },
    });

    // requireResume answers 403 resume_required for a signed-in user with
    // no linked resume -- same gate, same code, as every other route this
    // file's signInAs helper exists to satisfy for every OTHER test.
    expect(response.statusCode).toBe(403);
    const rows = await pool.query("SELECT 1 FROM application_posting_clicks");
    expect(rows.rows).toHaveLength(0);
  });

  it("APPEND-ONLY: there is no update or delete route at this path", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-mutation-path@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Toast",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/toast/engineer",
    });
    const created = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/posting-clicks`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { surface: "dashboard_row" },
    });
    const clickId = created.json().id as string;

    for (const method of ["PATCH", "PUT", "DELETE"] as const) {
      const response = await app.inject({
        method,
        url: `/applications/${application.id}/posting-clicks/${clickId}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      // Fastify's own 404 for a route that was never registered -- not
      // this file's own application_not_found 404, which only exists on
      // the one route (POST) that is registered.
      expect(response.statusCode).toBe(404);
    }

    const stored = await pool.query<{ surface: string }>(
      "SELECT surface FROM application_posting_clicks WHERE id = $1",
      [clickId],
    );
    expect(stored.rows).toEqual([{ surface: "dashboard_row" }]);
  });
});
