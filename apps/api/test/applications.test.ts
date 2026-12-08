import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createAnonymousResumeUpload,
  createApplication,
  createSession,
  createUser,
  getApplicationStatusHistory,
  getCurrentApplicationStatus,
  linkResumeToUser,
  listApplicationsForUser,
  saveJobScore,
} from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/db.test.ts and test/auth.test.ts's
// headers. See test/db.test.ts for setup steps if these fail to connect.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM applications LIMIT 0");
    await pool.query("SELECT 1 FROM resumes LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `applications.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "google_oauth_tokens",
    "sessions",
    "resumes",
  ]);
});

afterAll(async () => {
  await closePool();
});

/**
 * Establishes a session for a user directly through the query layer,
 * bypassing the Google sign-in flow -- these tests are about /applications, not
 * sign-in (already covered by test/auth.test.ts), so going straight to a
 * session keeps each test focused on what it's actually checking.
 *
 * ALSO links a resume to the user directly through the query layer, for the
 * same reason: GET /applications is now gated on requireResume as well as
 * requireSession (ticket 95e99a7), and every test below except the
 * dedicated "no resume" describe block is about applications data, not the
 * resume gate -- so they all need a resume-having user to even reach the
 * handler. The "no resume" gate itself is covered on its own below.
 */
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

describe("GET /applications", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/applications" });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("rejects a bogus session cookie the same way as no cookie", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: "not-a-real-session-token" },
    });

    expect(response.statusCode).toBe(401);
  });

  it("returns an empty list -- not an error, not a 404 -- for a user with no applications", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("empty@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    });
  });

  it("returns the user's applications with current status and status history", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("has-apps@example.com");
    const token = await signInAs(user.id);

    const application = await createApplication({
      userId: user.id,
      company: "Acme Corp",
      role: "Staff Engineer",
      notes: "Referred by a friend",
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      detectedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "interviewing",
      source: "email",
      detectedAt: new Date("2026-01-05T00:00:00Z"),
      rawNote: "Recruiter screen scheduled",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{
        id: string;
        company: string;
        role: string;
        notes: string | null;
        currentStatus: string | null;
        statusHistory: Array<{ status: string; source: string; rawNote: string | null }>;
      }>;
      pagination: { limit: number; offset: number; total: number };
    };

    expect(body.pagination).toEqual({ limit: 20, offset: 0, total: 1 });
    expect(body.applications).toHaveLength(1);
    const returned = body.applications[0];
    expect(returned.id).toBe(application.id);
    expect(returned.company).toBe("Acme Corp");
    expect(returned.role).toBe("Staff Engineer");
    expect(returned.notes).toBe("Referred by a friend");
    expect(returned.currentStatus).toBe("interviewing");
    expect(returned.statusHistory.map((event) => event.status)).toEqual([
      "applied",
      "interviewing",
    ]);
    expect(returned.statusHistory[1].source).toBe("email");
    expect(returned.statusHistory[1].rawNote).toBe("Recruiter screen scheduled");
  });

  it("returns jobUrl for an application that has one, and null for one that doesn't (ticket f33049c)", async () => {
    // Regression coverage for a real gap this ticket found: the SELECT
    // behind listApplicationsForUser never fetched job_url at all, even
    // though Application/ApplicationRow's types both declared it present --
    // so GET /applications silently returned `jobUrl: undefined` for every
    // application, not `null`, before this ticket's fix.
    const app = buildApp({ logger: false });
    const user = await createUser("has-job-url@example.com");
    const token = await signInAs(user.id);

    const withUrl = await createApplication({
      userId: user.id,
      company: "Acme Corp",
      role: "Staff Engineer",
      jobUrl: "https://jobs.example.com/acme/staff-engineer",
    });
    const withoutUrl = await createApplication({
      userId: user.id,
      company: "Beta Inc",
      role: "PM",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; jobUrl: string | null }>;
    };
    const returnedWithUrl = body.applications.find((a) => a.id === withUrl.id);
    const returnedWithoutUrl = body.applications.find((a) => a.id === withoutUrl.id);
    expect(returnedWithUrl?.jobUrl).toBe("https://jobs.example.com/acme/staff-engineer");
    expect(returnedWithoutUrl?.jobUrl).toBeNull();
  });

  it("returns all six match-scoring fields for a scored application, and all six null for one that hasn't been scored yet (ticket 12f2508)", async () => {
    // This is the dashboard-UI ticket's own wiring: GET /applications
    // previously never returned match_score/rationale/level_fit/
    // level_fit_note/strengths/gaps at all (see this file's "schema drift
    // guards" describe block -- they were real columns, deliberately left
    // off ApplicationRow/APPLICATION_COLUMNS until this ticket). Checks
    // both halves of the "not yet scored" contract: a genuinely scored row
    // round-trips every field, and an unscored row comes back with real
    // SQL NULLs (never 0, an empty string, or an empty array -- any of
    // which would misreport "pending" as "scored with a zero/empty
    // result").
    const app = buildApp({ logger: false });
    const user = await createUser("scored-apps@example.com");
    const token = await signInAs(user.id);

    const scored = await createApplication({
      userId: user.id,
      company: "Scored Co",
      role: "Senior Engineer",
    });
    await saveJobScore(scored.id, {
      matchScore: 87,
      rationale: "Strong backend overlap; missing recent Kubernetes experience.",
      levelFit: "well_matched",
      levelFitNote: "Posting's level matches this candidate's experience.",
      strengths: ["Node.js", "Postgres"],
      gaps: ["Kubernetes"],
    });
    const unscored = await createApplication({
      userId: user.id,
      company: "Unscored Co",
      role: "Staff Engineer",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{
        id: string;
        matchScore: number | null;
        rationale: string | null;
        levelFit: string | null;
        levelFitNote: string | null;
        strengths: string[] | null;
        gaps: string[] | null;
      }>;
    };
    const returnedScored = body.applications.find((a) => a.id === scored.id);
    const returnedUnscored = body.applications.find((a) => a.id === unscored.id);

    expect(returnedScored?.matchScore).toBe(87);
    expect(returnedScored?.rationale).toBe(
      "Strong backend overlap; missing recent Kubernetes experience.",
    );
    expect(returnedScored?.levelFit).toBe("well_matched");
    expect(returnedScored?.levelFitNote).toBe(
      "Posting's level matches this candidate's experience.",
    );
    expect(returnedScored?.strengths).toEqual(["Node.js", "Postgres"]);
    expect(returnedScored?.gaps).toEqual(["Kubernetes"]);

    expect(returnedUnscored?.matchScore).toBeNull();
    expect(returnedUnscored?.rationale).toBeNull();
    expect(returnedUnscored?.levelFit).toBeNull();
    expect(returnedUnscored?.levelFitNote).toBeNull();
    expect(returnedUnscored?.strengths).toBeNull();
    expect(returnedUnscored?.gaps).toBeNull();
  });

  it("returns null currentStatus and empty history for an application with no status events yet", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("fresh-app@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Beta Inc", role: "PM" });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const body = response.json() as {
      applications: Array<{ currentStatus: string | null; statusHistory: unknown[] }>;
    };
    expect(body.applications[0].currentStatus).toBeNull();
    expect(body.applications[0].statusHistory).toEqual([]);
  });

  it("never returns another user's applications -- cross-user isolation", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("alice@example.com");
    const userB = await createUser("bob@example.com");
    const tokenA = await signInAs(userA.id);
    const tokenB = await signInAs(userB.id);

    const appA = await createApplication({ userId: userA.id, company: "Alice Co", role: "Eng" });
    const appB = await createApplication({ userId: userB.id, company: "Bob Co", role: "Sales" });
    await addStatusEvent({ applicationId: appA.id, status: "applied", source: "manual" });
    await addStatusEvent({ applicationId: appB.id, status: "offer", source: "manual" });

    const responseA = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: tokenA },
    });
    const responseB = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
    });

    const bodyA = responseA.json() as {
      applications: Array<{ company: string }>;
      pagination: { total: number };
    };
    const bodyB = responseB.json() as {
      applications: Array<{ company: string }>;
      pagination: { total: number };
    };

    expect(bodyA.applications).toHaveLength(1);
    expect(bodyA.applications[0].company).toBe("Alice Co");
    expect(bodyB.applications).toHaveLength(1);
    expect(bodyB.applications[0].company).toBe("Bob Co");

    // Not just the returned rows: the reported total must also be scoped to
    // the requesting user, not a global count across every user's
    // applications. A count query that dropped its WHERE user_id clause
    // would still pass every assertion above (each user has exactly one
    // application) while leaking the global total of 2 here instead of 1.
    expect(bodyA.pagination.total).toBe(1);
    expect(bodyB.pagination.total).toBe(1);

    // Neither response contains the other user's data anywhere in its body.
    expect(JSON.stringify(bodyA)).not.toContain("Bob Co");
    expect(JSON.stringify(bodyB)).not.toContain("Alice Co");
  });

  it("only returns the most recent STATUS_HISTORY_LIMIT events but still reports the true currentStatus", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("long-history@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({ userId: user.id, company: "Gamma", role: "QA" });

    const statuses = [
      "applied",
      "applied",
      "applied",
      "interviewing",
      "interviewing",
      "interviewing",
      "offer",
    ] as const;
    const base = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < statuses.length; i++) {
      await addStatusEvent({
        applicationId: application.id,
        status: statuses[i],
        source: "manual",
        detectedAt: new Date(base.getTime() + i * 86_400_000),
      });
    }

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const body = response.json() as {
      applications: Array<{ currentStatus: string; statusHistory: Array<{ status: string }> }>;
    };
    expect(body.applications[0].currentStatus).toBe("offer");
    // Only the last 5 of the 7 events logged.
    expect(body.applications[0].statusHistory).toHaveLength(5);
    expect(body.applications[0].statusHistory.map((event) => event.status)).toEqual([
      "applied",
      "interviewing",
      "interviewing",
      "interviewing",
      "offer",
    ]);
  });

  it("orders applications newest-created first", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("order@example.com");
    const token = await signInAs(user.id);

    await createApplication({ userId: user.id, company: "First", role: "A" });
    await createApplication({ userId: user.id, company: "Second", role: "B" });
    await createApplication({ userId: user.id, company: "Third", role: "C" });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const body = response.json() as { applications: Array<{ company: string }> };
    expect(body.applications.map((application) => application.company)).toEqual([
      "Third",
      "Second",
      "First",
    ]);
  });

  it("paginates with limit/offset and reports a stable total", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("paged@example.com");
    const token = await signInAs(user.id);

    for (let i = 0; i < 5; i++) {
      await createApplication({ userId: user.id, company: `Company ${i}`, role: "Role" });
    }

    const firstPage = await app.inject({
      method: "GET",
      url: "/applications?limit=2&offset=0",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    const secondPage = await app.inject({
      method: "GET",
      url: "/applications?limit=2&offset=2",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const firstBody = firstPage.json() as {
      applications: Array<{ company: string }>;
      pagination: { limit: number; offset: number; total: number };
    };
    const secondBody = secondPage.json() as {
      applications: Array<{ company: string }>;
      pagination: { limit: number; offset: number; total: number };
    };

    expect(firstBody.applications).toHaveLength(2);
    expect(firstBody.pagination).toEqual({ limit: 2, offset: 0, total: 5 });
    expect(secondBody.applications).toHaveLength(2);
    expect(secondBody.pagination).toEqual({ limit: 2, offset: 2, total: 5 });
    // No overlap between the two pages.
    const firstCompanies = firstBody.applications.map((application) => application.company);
    const secondCompanies = secondBody.applications.map((application) => application.company);
    for (const company of secondCompanies) {
      expect(firstCompanies).not.toContain(company);
    }
  });

  it("clamps an excessively large limit to MAX_LIMIT instead of erroring", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("big-limit@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Only Co", role: "Role" });

    const response = await app.inject({
      method: "GET",
      url: "/applications?limit=99999",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { pagination: { limit: number } };
    expect(body.pagination.limit).toBe(1000);
  });

  it("400s on a non-integer or negative limit instead of silently falling back", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-limit@example.com");
    const token = await signInAs(user.id);

    for (const limit of ["not-a-number", "-1", "0", "1.5", "NaN"]) {
      const response = await app.inject({
        method: "GET",
        url: `/applications?limit=${encodeURIComponent(limit)}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode, limit).toBe(400);
      expect((response.json() as { error: string }).error, limit).toBe("invalid_limit");
    }
  });

  it("400s on a non-integer or negative offset instead of silently falling back", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-offset@example.com");
    const token = await signInAs(user.id);

    for (const offset of ["not-a-number", "-1", "-5", "1.5", "NaN"]) {
      const response = await app.inject({
        method: "GET",
        url: `/applications?offset=${encodeURIComponent(offset)}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode, offset).toBe(400);
      expect((response.json() as { error: string }).error, offset).toBe("invalid_offset");
    }
  });

  it("clamps an absurdly large offset instead of ever reaching Postgres with it", async () => {
    // These are exactly the values that previously 500ed with a raw
    // Postgres SQLSTATE/error message in the response body: offset values
    // bigger than Postgres's bigint OFFSET can represent. They must now
    // either clamp to a safe value (what this asserts) or 400 -- the one
    // outcome that is never acceptable is a 500 leaking a database error.
    const app = buildApp({ logger: false });
    const user = await createUser("huge-offset@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Only Co", role: "Role" });

    for (const offset of ["1e21", "99999999999999999999", "9223372036854775807"]) {
      const response = await app.inject({
        method: "GET",
        url: `/applications?offset=${encodeURIComponent(offset)}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode, offset).toBe(200);
      const body = response.json() as { pagination: { offset: number } };
      // Clamped well below the absurd requested value -- and in particular
      // small enough that Postgres never sees the original number.
      expect(body.pagination.offset, offset).toBeLessThanOrEqual(1_000_000);
      // An offset this far past the one application that exists simply
      // yields an empty page, not an error.
      expect((response.json() as { applications: unknown[] }).applications).toEqual([]);
    }
  });

  it("paginates with valid limit/offset together with no invalid-param rejection", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("valid-params@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Only Co", role: "Role" });

    const response = await app.inject({
      method: "GET",
      url: "/applications?limit=10&offset=0",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(
      (response.json() as { pagination: { limit: number; offset: number } }).pagination,
    ).toEqual({ limit: 10, offset: 0, total: 1 });
  });
});

/**
 * The dashboard's second gate (ticket 95e99a7): a signed-in user still
 * needs a linked resume to get past GET /applications, which is -- per
 * apps/web/src/pages/DashboardPage.tsx's own module comment -- the
 * dashboard's entire auth/onboarding check. Deliberately separate from
 * signInAs above (which links a resume for every OTHER test in this file)
 * so these tests can construct a signed-in-but-resume-less user on purpose.
 */
describe("GET /applications -- the resume gate (requireResume)", () => {
  /** Like signInAs, but WITHOUT linking a resume -- the state this block exists to test. */
  async function signInWithoutResume(userId: string): Promise<string> {
    const token = generateToken();
    await createSession({
      userId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    return token;
  }

  it("blocks a signed-in user with no resume on file: 403 resume_required, not the application data", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-resume@example.com");
    const token = await signInWithoutResume(user.id);
    // Prove there WOULD be data to leak if the gate were missing.
    await createApplication({ userId: user.id, company: "Should Not Be Seen Co", role: "Role" });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: "resume_required",
      message: "Upload a resume to continue.",
    });
  });

  it("runs requireResume AFTER requireSession: an unauthenticated request still gets 401, not 403", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/applications" });

    // If this were ever 403, requireResume would be running for a request
    // with no request.authUser at all -- a crash waiting to happen (it
    // reads request.authUser.id) that 401-first prevents.
    expect(response.statusCode).toBe(401);
  });

  it("lets the same user through once a resume is linked -- the gate re-checks live state, not a cached flag", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("gains-a-resume@example.com");
    const token = await signInWithoutResume(user.id);

    const before = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(before.statusCode).toBe(403);

    await createAnonymousResumeUpload({
      correlationTokenHash: "gains-a-resume-token-hash",
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    await linkResumeToUser("gains-a-resume-token-hash", user.id);

    const after = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(after.statusCode).toBe(200);
  });
});

/**
 * Ticket f1c6cc0: the app's first user-triggered (not email-inferred, not
 * search-inferred) status change. Restricted to applications CURRENTLY
 * "backlog" or "needs_action" -- see markApplicationNotInterested's own
 * doc comment in src/db/queries.ts for why.
 */
describe("POST /applications/:id/not-interested", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/applications/00000000-0000-0000-0000-000000000000/not-interested",
    });

    expect(response.statusCode).toBe(401);
  });

  it.each(["backlog", "needs_action"] as const)(
    "marks a '%s' application not_interested, recording a manual status_events row",
    async (eligibleStatus) => {
      const app = buildApp({ logger: false });
      const user = await createUser(`eligible-${eligibleStatus}@example.com`);
      const token = await signInAs(user.id);
      const application = await createApplication({
        userId: user.id,
        company: "Acme Corp",
        role: "Staff Engineer",
      });
      await addStatusEvent({
        applicationId: application.id,
        status: eligibleStatus,
        source: "search",
      });

      const response = await app.inject({
        method: "POST",
        url: `/applications/${application.id}/not-interested`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        status: string;
        source: string;
        rawNote: string | null;
      };
      expect(body.status).toBe("not_interested");
      expect(body.source).toBe("manual");
      expect(body.rawNote).toBeNull();

      // The actual status_events history, not just the response body --
      // proves a real row was written, not just echoed back.
      const history = await getApplicationStatusHistory(application.id);
      expect(history.map((event) => event.status)).toEqual([eligibleStatus, "not_interested"]);
      expect(history.at(-1)?.source).toBe("manual");
    },
  );

  it("still reports not_interested -- not a revert to the prior status -- when the latest existing event is future-dated", async () => {
    // Reproduces a real failure mode: an email-derived (or hand-seeded)
    // status_events row can carry a detected_at ahead of real time.
    // getCurrentApplicationStatus/getApplicationStatusHistory both order by
    // detected_at (then id) to find "the latest" -- so if the new
    // not_interested row were stamped with a bare now(), it would sort
    // BEFORE this future row, and the application's reported status would
    // revert to "backlog" (silently, on the very next read) instead of
    // staying "not_interested". See markApplicationNotInterested's
    // GREATEST(now(), ...) fix in src/db/queries.ts.
    const app = buildApp({ logger: false });
    const user = await createUser("future-dated@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Future Co",
      role: "Engineer",
    });
    const farFuture = new Date(Date.now() + 1000 * 60 * 60 * 24 * 365);
    await addStatusEvent({
      applicationId: application.id,
      status: "backlog",
      source: "search",
      detectedAt: farFuture,
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { status: string }).status).toBe("not_interested");

    // The real, durable signal: re-reading history/current-status afterward
    // must still say not_interested, not revert to "backlog" because the
    // new row sorted before the future-dated one.
    const history = await getApplicationStatusHistory(application.id);
    expect(history.at(-1)?.status).toBe("not_interested");
    expect(history.at(-1)?.detectedAt.getTime()).toBeGreaterThanOrEqual(farFuture.getTime());
    expect(await getCurrentApplicationStatus(application.id)).toBe("not_interested");
  });

  it("still reports not_interested -- not a revert -- when the latest existing event's detected_at has sub-millisecond precision that a JS Date round-trip would truncate", async () => {
    // The previous test seeds its future row via addStatusEvent, which passes
    // detected_at through pg's JS Date mapping -- and JS Date is only
    // millisecond-precision, so that seed can never carry the sub-millisecond
    // digits needed to catch the actual bug the reviewer found: the old
    // implementation read the latest event's detected_at back out of Postgres
    // into a JS Date (silently truncating e.g. ...30.413828 to ...30.413) and
    // then passed that truncated value back into GREATEST(now(), $2) as a
    // query parameter. If the real stored value's sub-millisecond digits were
    // nonzero, the truncated value compared as LESS than it, and the new
    // not_interested row sorted BEFORE the existing future row instead of
    // after it -- so this test seeds the future row with raw SQL instead,
    // keeping Postgres's full microsecond precision, matching the reviewer's
    // exact repro: now() + 1 year + 123 microseconds.
    const app = buildApp({ logger: false });
    const user = await createUser("microsecond-future@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Microsecond Co",
      role: "Engineer",
    });
    await pool.query(
      `INSERT INTO status_events (application_id, status, source, detected_at)
       VALUES ($1, 'backlog', 'search', now() + interval '1 year' + interval '123 microseconds')`,
      [application.id],
    );

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    // The function's own return value, per the reviewer's repro: the old,
    // buggy code also returned 200/not_interested here -- the bug was only
    // visible on a later, independent read, never in this response.
    expect(response.statusCode).toBe(200);
    expect((response.json() as { status: string }).status).toBe("not_interested");

    // The real, durable signal: independently re-reading history and current
    // status must still say not_interested, not revert to "backlog" because
    // the new row's GREATEST() comparison used a millisecond-truncated value
    // that sorted below the full-precision future row.
    const history = await getApplicationStatusHistory(application.id);
    expect(history.at(-1)?.status).toBe("not_interested");
    expect(await getCurrentApplicationStatus(application.id)).toBe("not_interested");
  });

  it.each(["applied", "interviewing", "rejected", "closed"] as const)(
    "rejects marking an application not_interested when its current status is '%s', and writes no row",
    async (ineligibleStatus) => {
      const app = buildApp({ logger: false });
      const user = await createUser(`ineligible-${ineligibleStatus}@example.com`);
      const token = await signInAs(user.id);
      const application = await createApplication({
        userId: user.id,
        company: "Beta Inc",
        role: "PM",
      });
      await addStatusEvent({
        applicationId: application.id,
        status: ineligibleStatus,
        source: "manual",
      });

      const response = await app.inject({
        method: "POST",
        url: `/applications/${application.id}/not-interested`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });

      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: string }).error).toBe("ineligible_status");

      // No new status_events row -- still exactly the one event set up above.
      const history = await getApplicationStatusHistory(application.id);
      expect(history).toHaveLength(1);
      expect(history[0].status).toBe(ineligibleStatus);
    },
  );

  it("rejects an application with no status events at all (null current status), and writes no row", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-status-yet@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({ userId: user.id, company: "Gamma", role: "QA" });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(409);
    const history = await getApplicationStatusHistory(application.id);
    expect(history).toHaveLength(0);
  });

  it("404s for an application id that doesn't exist", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-such-app@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "POST",
      url: "/applications/00000000-0000-0000-0000-000000000000/not-interested",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("application_not_found");
  });

  it("404s -- not 200, not a leak -- for an application that belongs to a different user", async () => {
    const app = buildApp({ logger: false });
    const owner = await createUser("owner@example.com");
    const other = await createUser("other@example.com");
    const otherToken = await signInAs(other.id);
    const application = await createApplication({
      userId: owner.id,
      company: "Owner's Co",
      role: "Role",
    });
    await addStatusEvent({ applicationId: application.id, status: "backlog", source: "search" });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: otherToken },
    });

    expect(response.statusCode).toBe(404);
    // Unaffected: the real owner's application is still backlog, not touched.
    const history = await getApplicationStatusHistory(application.id);
    expect(history).toHaveLength(1);
    expect(history[0].status).toBe("backlog");
  });

  it("400s on a malformed (non-uuid) id instead of ever reaching Postgres with it", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-id@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "POST",
      url: "/applications/not-a-real-id/not-interested",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_id");
  });

  it("requires a linked resume, same as GET /applications (requireResume runs here too)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-resume-dismiss@example.com");
    const token = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const application = await createApplication({ userId: user.id, company: "Delta", role: "X" });
    await addStatusEvent({ applicationId: application.id, status: "backlog", source: "search" });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(403);
  });
});

describe("schema drift guards (ticket 9758507, following f33049c's job_url finding)", () => {
  // f33049c's review found that listApplicationsForUser's hand-written
  // SELECT never listed job_url, even though ApplicationRow declared it
  // and mapApplicationRow read it -- so every application's jobUrl came
  // back `undefined` forever, and nothing noticed because
  // `pool.query<ApplicationRow>()`'s generic is just a cast; pg never
  // checks it against the real SQL. ticket 9758507 fixed the column list
  // itself to come from one shared constant (APPLICATION_COLUMNS /
  // APPLICATION_SELECT in src/db/queries.ts, `satisfies`-checked against
  // ApplicationRow) so that direction can no longer compile silently.
  // These two tests are the runtime backstop for what the compiler can't
  // see: whether the actual, live database agrees.
  //
  // IMPORTANT: if a field is ever added to (or removed from)
  // ApplicationRow/Application, update BOTH of these tests' expected
  // column lists and the fixture below -- that is the maintenance cost of
  // a hand-maintained guard, traded deliberately for not needing a bigger
  // framework for this table (13 columns as of ticket 12f2508).

  it("keeps the applications table's real columns in sync with what the application queries assume", async () => {
    const result = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'applications'`,
    );
    const actualColumns = result.rows.map((row) => row.column_name).sort();

    // Mirrors APPLICATION_COLUMNS in src/db/queries.ts -- not imported
    // from there on purpose: importing it would make this test tautological
    // (it would always match itself) and catch nothing if the SHARED
    // constant itself silently fell out of sync with the real schema (e.g.
    // a migration renames or drops a column but nobody touches
    // queries.ts). This independent, hand-written list is the actual check.
    //
    // match_score/rationale/level_fit/level_fit_note/strengths/gaps
    // (ticket bde55f3, epic 9e55f38) are REAL columns as of
    // add-match-scoring-columns-to-applications.ts, and as of ticket
    // 12f2508 (epic 9e55f38, child 4 of 5) are now also wired into
    // ApplicationRow/APPLICATION_COLUMNS/Application/mapApplicationRow so
    // GET /applications can surface them to the dashboard.
    const expectedColumns = [
      "id",
      "user_id",
      "company",
      "role",
      "notes",
      "job_url",
      "created_at",
      "match_score",
      "rationale",
      "level_fit",
      "level_fit_note",
      "strengths",
      "gaps",
    ].sort();

    expect(actualColumns).toEqual(expectedColumns);
  });

  it("returns every ApplicationRow field with its real value through listApplicationsForUser -- not a silently-undefined one (mutation-tested: this fails if job_url, or any other column, is dropped from the generated SELECT)", async () => {
    const user = await createUser("drift-guard@example.com");
    const created = await createApplication({
      userId: user.id,
      company: "Drift Guard Co",
      role: "Staff Engineer",
      notes: "some notes",
      // A real, non-null, non-default value for every nullable field, so a
      // query that silently drops a column reads back `undefined` --
      // which fails a `toBe(...)` assertion against a concrete expected
      // value, unlike a bare `toBeDefined()` which `undefined` would also
      // dodge for the wrong reason (it would fail, which is fine), but
      // unlike a loose check this also proves the RIGHT value made the
      // round trip, not merely *a* value.
      jobUrl: "https://example.com/drift-guard-job",
    });
    // Same "real, non-null value for every nullable field" reasoning for
    // the six match-scoring columns (ticket 12f2508 wired these into
    // ApplicationRow/mapApplicationRow): a dropped column here reads back
    // `undefined`, not `null`, so `toBe(87)`/`toEqual([...])` below catch
    // it the same way the jobUrl assertion already does.
    await saveJobScore(created.id, {
      matchScore: 87,
      rationale: "Strong overlap on core requirements.",
      levelFit: "well_matched",
      levelFitNote: "Matches the posting's stated level.",
      strengths: ["TypeScript"],
      gaps: ["GraphQL"],
    });

    const page = await listApplicationsForUser(user.id, { limit: 10, offset: 0 });

    expect(page.applications).toHaveLength(1);
    const application = page.applications[0];
    expect(application.id).toBe(created.id);
    expect(application.userId).toBe(user.id);
    expect(application.company).toBe("Drift Guard Co");
    expect(application.role).toBe("Staff Engineer");
    expect(application.notes).toBe("some notes");
    expect(application.jobUrl).toBe("https://example.com/drift-guard-job");
    expect(application.createdAt).toBeInstanceOf(Date);
    expect(application.matchScore).toBe(87);
    expect(application.rationale).toBe("Strong overlap on core requirements.");
    expect(application.levelFit).toBe("well_matched");
    expect(application.levelFitNote).toBe("Matches the posting's stated level.");
    expect(application.strengths).toEqual(["TypeScript"]);
    expect(application.gaps).toEqual(["GraphQL"]);
  });
});
