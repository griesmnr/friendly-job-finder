import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import {
  OAUTH_STATE_COOKIE_NAME,
  OAUTH_VERIFIER_COOKIE_NAME,
  SESSION_COOKIE_NAME,
} from "../src/auth/config.js";
import { hashToken } from "../src/auth/tokens.js";
import { SECRET_ENCRYPTION_KEY_ENV, openSecret } from "../src/crypto/secrets.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createSession,
  createUser,
  findUserByEmail,
  linkResumeToUser,
  setSelectedResumesForScoring,
  upsertSearchPreferences,
} from "../src/db/queries.js";
// Imported as a namespace too (alongside the named imports above) because
// one assertion calls queries.userHasResume directly (around line 1031).
// Nothing here spies on or stubs it; all calls go to the real functions
// against the real test database.
import * as queries from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import { GMAIL_READONLY_SCOPE, GOOGLE_AUTH_ENDPOINT } from "../src/integrations/google/config.js";
import {
  type ResumeAnalysisOutcome,
  type ResumeAnalyzer,
  createClaudeResumeAnalyzer,
} from "../src/resumes/analysis.js";
import { RESUME_TOKEN_COOKIE_NAME } from "../src/resumes/config.js";
import { DOCX_CONTENT_TYPE } from "../src/resumes/docx-text.js";
import { buildTestDocx } from "./helpers/docx-fixture.js";
import {
  ALL_SCOPES_GRANTED,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  makeIdToken,
  oauthErrorResponse,
  stubGoogle,
  tokenResponseBody,
} from "./helpers/google.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and same reasoning as test/db.test.ts's header (the thing
// worth testing is that the schema, the queries and the routes agree with
// each other). See that file for the setup steps if these fail to connect.
//
// NOTHING here talks to Google. Every test either stubs the global fetch
// (see ./helpers/google.ts, which answers only Google's token and revoke
// endpoints and records what was sent) or deliberately leaves the Google
// environment empty to exercise the not-configured path.
//
// WHAT THIS SUITE CANNOT PROVE, stated up front: there is no Google Cloud
// OAuth client for this app yet, so no test here exercises a real consent
// screen, a real authorization code, or the redirect-URI match in the
// console. These tests pin this app's behaviour against the documented
// protocol (RFC 6749/7636, OpenID Connect Core 1.0); the end-to-end
// sign-in is blocked on the credential.
// --------------------------------------------------------------------------

// Lazily-built pool (src/db/client.ts), asked for once here. Same note as
// test/db.test.ts: fine in a suite that cannot run without Postgres, not
// something production code should do.
const pool = getPool();

/**
 * Environment variables these tests own. Each test starts with all of them
 * UNSET: that is both the honest default for a machine on which Nicole has
 * not yet created the Google Cloud client, and what makes the
 * "not configured" tests meaningful.
 */
const OWNED_ENV_KEYS = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_OAUTH_REDIRECT_URI",
  SECRET_ENCRYPTION_KEY_ENV,
  "WEB_APP_BASE_URL",
] as const;

let savedEnv: Partial<Record<(typeof OWNED_ENV_KEYS)[number], string | undefined>> = {};

const TEST_ENCRYPTION_KEY = randomBytes(32).toString("base64");

/** Sets everything the sign-in routes need. Tests that want a failure skip it. */
function configureGoogle(): void {
  process.env.GOOGLE_CLIENT_ID = TEST_CLIENT_ID;
  process.env.GOOGLE_CLIENT_SECRET = TEST_CLIENT_SECRET;
  process.env[SECRET_ENCRYPTION_KEY_ENV] = TEST_ENCRYPTION_KEY;
}

function setCookieHeader(headers: Record<string, unknown>): string | undefined {
  const raw = headers["set-cookie"];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join("\n") : String(raw);
}

/** Reads one cookie's value out of a Set-Cookie header. */
function cookieValue(headers: Record<string, unknown>, name: string): string | undefined {
  const header = setCookieHeader(headers);
  if (header === undefined) return undefined;
  const match = header.match(new RegExp(`${name}=([^;\\s]*)`));
  return match === null ? undefined : decodeURIComponent(match[1]);
}

function sessionTokenFromHeaders(headers: Record<string, unknown>): string {
  const token = cookieValue(headers, SESSION_COOKIE_NAME);
  if (token === undefined || token === "") {
    throw new Error(`no ${SESSION_COOKIE_NAME} cookie in: ${setCookieHeader(headers)}`);
  }
  return token;
}

interface SignInAttempt {
  state: string;
  verifier: string;
  cookies: Record<string, string>;
  authorizationUrl: string;
}

/**
 * Uploads a trivial resume via the real multipart route and returns the
 * resume correlation token the browser would now hold in its cookie --
 * ticket 95e99a7 made this a PREREQUISITE of GET /auth/google, so any test
 * that wants past that gate has to go through here first, exactly as a
 * real browser would via the splash page's upload-before-sign-in flow.
 */
async function uploadTestResume(app: ReturnType<typeof buildApp>): Promise<string> {
  // A REAL .docx, built in memory from invented strings. Ticket 87295d9
  // made .docx the only format POST /onboarding/resume accepts (enforced
  // server-side), so the ASCII "%PDF-1.4 fake resume bytes" this used to
  // send is now refused with a 400 -- and every test that needs past GET
  // /auth/google's resume gate depends on this upload SUCCEEDING.
  const boundary = "test-boundary";
  const payload = Buffer.concat([
    Buffer.from(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="resume"; filename="resume.docx"',
        `Content-Type: ${DOCX_CONTENT_TYPE}`,
        "",
        "",
      ].join("\r\n"),
    ),
    buildTestDocx(["Jordan Avery", "Backend Engineer"]),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const response = await app.inject({
    method: "POST",
    url: "/onboarding/resume",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload,
  });
  const token = cookieValue(response.headers, RESUME_TOKEN_COOKIE_NAME);
  if (token === undefined || token === "") {
    throw new Error(
      `resume upload did not set a ${RESUME_TOKEN_COOKIE_NAME} cookie: ${setCookieHeader(response.headers)}`,
    );
  }
  return token;
}

/**
 * Runs GET /auth/google and captures what the browser would now be holding.
 * Uploads a resume first -- see uploadTestResume's comment -- and carries
 * its cookie forward in `cookies` so completeCallback (below) presents it
 * at the callback too, the same way a real browser would hold onto it
 * across the whole round trip to Google and back.
 */
async function startSignIn(app: ReturnType<typeof buildApp>): Promise<SignInAttempt> {
  const resumeToken = await uploadTestResume(app);

  const response = await app.inject({
    method: "GET",
    url: "/auth/google",
    cookies: { [RESUME_TOKEN_COOKIE_NAME]: resumeToken },
  });
  expect(response.statusCode, response.body).toBe(302);

  const state = cookieValue(response.headers, OAUTH_STATE_COOKIE_NAME);
  const verifier = cookieValue(response.headers, OAUTH_VERIFIER_COOKIE_NAME);
  if (state === undefined || verifier === undefined) {
    throw new Error(`sign-in did not set both cookies: ${setCookieHeader(response.headers)}`);
  }

  return {
    state,
    verifier,
    cookies: {
      [OAUTH_STATE_COOKIE_NAME]: state,
      [OAUTH_VERIFIER_COOKIE_NAME]: verifier,
      [RESUME_TOKEN_COOKIE_NAME]: resumeToken,
    },
    authorizationUrl: String(response.headers.location),
  };
}

/** Plays Google's redirect back to the callback. */
async function completeCallback(
  app: ReturnType<typeof buildApp>,
  attempt: SignInAttempt,
  overrides: { code?: string; state?: string; error?: string } = {},
) {
  const query = new URLSearchParams();
  if (overrides.error !== undefined) {
    query.set("error", overrides.error);
  } else {
    query.set("code", overrides.code ?? "4/test-authorization-code");
  }
  query.set("state", overrides.state ?? attempt.state);

  return app.inject({
    method: "GET",
    url: `/auth/google/callback?${query.toString()}`,
    cookies: attempt.cookies,
  });
}

/**
 * The whole flow: returns the session cookie value a browser would now
 * hold. Lands on "/dashboard" -- ticket 5c0fd31 removed the fork that used
 * to send a signed-in, resume-linked user with no saved search preferences
 * to "/preferences" instead (ticket b2c6b89's original behavior); every
 * caller of this helper now lands on the dashboard regardless of whether a
 * search_preferences row was ever saved.
 */
async function signInWithGoogle(app: ReturnType<typeof buildApp>): Promise<string> {
  const attempt = await startSignIn(app);
  const response = await completeCallback(app, attempt);
  expect(response.statusCode, response.body).toBe(302);
  expect(response.headers.location).toBe("http://localhost:5173/dashboard");
  return sessionTokenFromHeaders(response.headers);
}

interface TokenRow {
  user_id: string;
  google_subject: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string | null;
  access_token_expires_at: Date | null;
  scope: string;
}

async function tokenRows(): Promise<TokenRow[]> {
  const result = await pool.query<TokenRow>("SELECT * FROM google_oauth_tokens");
  return result.rows;
}

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM google_oauth_tokens LIMIT 0");
    await pool.query("SELECT 1 FROM sessions LIMIT 0");
    await pool.query("SELECT 1 FROM resumes LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `auth.test.ts needs a real, migrated Postgres (google_oauth_tokens, sessions and resumes tables). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  savedEnv = {};
  for (const key of OWNED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "google_oauth_tokens",
    "sessions",
    "resumes",
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of OWNED_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

afterAll(async () => {
  await closePool();
});

describe("GET /auth/google", () => {
  it("redirects to Google's consent screen asking for identity and Gmail together", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });
    const resumeToken = await uploadTestResume(app);

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [RESUME_TOKEN_COOKIE_NAME]: resumeToken },
    });

    expect(response.statusCode).toBe(302);
    const location = new URL(String(response.headers.location));
    expect(`${location.origin}${location.pathname}`).toBe(GOOGLE_AUTH_ENDPOINT);
    expect(location.searchParams.get("scope")).toBe(ALL_SCOPES_GRANTED);
    expect(location.searchParams.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost:5173/api/auth/google/callback",
    );
    // A response carrying two single-use secrets in Set-Cookie headers must
    // not be cached anywhere.
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("sets HttpOnly, SameSite=Lax state and verifier cookies the callback will check", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });
    const resumeToken = await uploadTestResume(app);

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [RESUME_TOKEN_COOKIE_NAME]: resumeToken },
    });

    const header = setCookieHeader(response.headers) ?? "";
    for (const name of [OAUTH_STATE_COOKIE_NAME, OAUTH_VERIFIER_COOKIE_NAME]) {
      expect(header).toContain(`${name}=`);
    }
    expect(header).toContain("HttpOnly");
    // Lax, NOT Strict: the callback is a cross-site top-level navigation
    // from accounts.google.com, and Strict would withhold these cookies on
    // exactly that request -- every sign-in would fail its own state check.
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/");
    expect(header).toContain("Max-Age=900");
    // Plain http here (the dev default), so Secure must be off or the
    // browser would refuse to store the cookies at all.
    expect(header).not.toContain("Secure");

    // The state in the URL is the state in the cookie.
    const attempt = await startSignIn(app);
    expect(new URL(attempt.authorizationUrl).searchParams.get("state")).toBe(attempt.state);
  });

  it("marks the cookies Secure when the web app is served over https", async () => {
    configureGoogle();
    process.env.WEB_APP_BASE_URL = "https://jobs.example.com";
    const app = buildApp({ logger: false });
    const resumeToken = await uploadTestResume(app);

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [RESUME_TOKEN_COOKIE_NAME]: resumeToken },
    });

    expect(setCookieHeader(response.headers) ?? "").toContain("Secure");
    expect(new URL(String(response.headers.location)).searchParams.get("redirect_uri")).toBe(
      "https://jobs.example.com/api/auth/google/callback",
    );
  });

  it("never sends a predictable state or verifier", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });

    const first = await startSignIn(app);
    const second = await startSignIn(app);

    expect(first.state).not.toBe(second.state);
    expect(first.verifier).not.toBe(second.verifier);
    expect(first.state.length).toBeGreaterThanOrEqual(43);
  });

  it("fails lazily and clearly when GOOGLE_CLIENT_ID/SECRET are unset, without taking the server down", async () => {
    // Nothing configured (see beforeEach) -- the normal state of every
    // machine until Nicole creates the Google Cloud client.
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/auth/google" });

    expect(response.statusCode).toBe(500);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("google_not_configured");
    expect(body.message).toContain("GOOGLE_CLIENT_ID");
    expect(body.message).toContain("GOOGLE_CLIENT_SECRET");
    // Nothing was written and nobody was sent anywhere.
    expect(response.headers.location).toBeUndefined();
    expect(setCookieHeader(response.headers)).toBeUndefined();
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
  });

  it("refuses BEFORE redirecting to Google when the encryption key is missing", async () => {
    // The ordering is the point: checking the key only in the callback
    // would mean a user grants permanent mailbox access and THEN gets an
    // error, leaving a live grant they never benefited from.
    process.env.GOOGLE_CLIENT_ID = TEST_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = TEST_CLIENT_SECRET;
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/auth/google" });

    expect(response.statusCode).toBe(500);
    expect((response.json() as { error: string }).error).toBe("google_not_configured");
    expect((response.json() as { message: string }).message).toContain(SECRET_ENCRYPTION_KEY_ENV);
    expect(response.headers.location).toBeUndefined();
  });

  it("leaves every other route working with the whole Google configuration unset", async () => {
    // The lazy-configuration contract, stated as a test: an apps/api with
    // no Google credentials still boots and still serves everything else.
    const app = buildApp({ logger: false });
    const user = await createUser("nicole@example.com");
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });
    // GET /applications now also requires a linked resume (requireResume,
    // ticket 95e99a7) -- inserted directly rather than through the upload
    // route, since this test is about every OTHER route surviving a
    // Google misconfiguration, not about the resume flow itself.
    await createAnonymousResumeUpload({
      correlationTokenHash: "test-hash-for-other-routes-still-work",
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    await linkResumeToUser("test-hash-for-other-routes-still-work", user.id);

    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/onboarding/resume",
          headers: { "content-type": "multipart/form-data; boundary=test-boundary" },
          payload: Buffer.concat([
            Buffer.from(
              [
                "--test-boundary",
                'Content-Disposition: form-data; name="resume"; filename="resume.docx"',
                `Content-Type: ${DOCX_CONTENT_TYPE}`,
                "",
                "",
              ].join("\r\n"),
            ),
            buildTestDocx(["Jordan Avery", "Backend Engineer"]),
            Buffer.from("\r\n--test-boundary--\r\n"),
          ]),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/applications",
          cookies: { [SESSION_COOKIE_NAME]: sessionToken },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/auth/session",
          cookies: { [SESSION_COOKIE_NAME]: sessionToken },
        })
      ).statusCode,
    ).toBe(200);
    expect((await app.inject({ method: "POST", url: "/auth/sign-out" })).statusCode).toBe(204);
    // And the server is still up after the one route that does fail.
    await app.inject({ method: "GET", url: "/auth/google" });
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });
});

/**
 * Direct coverage of the actual enforcement mechanism (adversarial review,
 * round 1, on ticket 95e99a7): every other test in this file reaches
 * GET /auth/google only through startSignIn/uploadTestResume, which always
 * presents a cookie that matches a genuine pending upload. That proves the
 * HAPPY path works, but it never exercises the route's own refusal logic --
 * a mutation test that deleted the gate entirely still passed all of them.
 * These tests call the route directly with the cookie states a real
 * attacker or a confused browser could actually present.
 */
describe("GET /auth/google -- the resume gate itself (ticket 95e99a7)", () => {
  it("refuses with no resume cookie at all: redirects to the splash page with ?error=resume_required, never to Google", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/auth/google" });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
    // Not Google, and nothing security-sensitive was set.
    expect(String(response.headers.location)).not.toContain(GOOGLE_AUTH_ENDPOINT);
    expect(setCookieHeader(response.headers)).toBeUndefined();
  });

  it("refuses a resume cookie that matches no stored upload at all (garbage/unknown value)", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [RESUME_TOKEN_COOKIE_NAME]: "not-a-real-token-nobody-ever-uploaded-this" },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
    expect(String(response.headers.location)).not.toContain(GOOGLE_AUTH_ENDPOINT);
  });

  it("refuses an empty-string resume cookie the same way as a missing one", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [RESUME_TOKEN_COOKIE_NAME]: "" },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
  });

  it("refuses a resume cookie whose upload has ALREADY been linked to a user by a completed sign-in (fix for review round 1)", async () => {
    // The exact scenario the reviewer's mutation test found: upload once,
    // sign in once (linking the resume), then reuse that SAME cookie to
    // start a second sign-in. Before this fix,
    // findPendingResumeByCorrelationTokenHash matched the row regardless of
    // whether it was already linked, so this returned 302 straight to
    // Google -- letting an already-spent resume cookie be replayed to start
    // sign-in for a second account with no new upload at all.
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });

    const attempt = await startSignIn(app);
    const firstSignIn = await completeCallback(app, attempt);
    expect(firstSignIn.statusCode, firstSignIn.body).toBe(302);
    // The redirect itself isn't what this test is about -- it just has to
    // be the dashboard, not still pointed at Google (ticket 5c0fd31: every
    // signed-in, resume-linked user lands here regardless of saved search
    // preferences).
    expect(firstSignIn.headers.location).toBe("http://localhost:5173/dashboard");

    // The resume is confirmed linked (belt-and-suspenders on the scenario).
    const linkedRow = await pool.query<{ user_id: string | null }>(
      "SELECT user_id FROM resumes WHERE correlation_token_hash = $1",
      [hashToken(attempt.cookies[RESUME_TOKEN_COOKIE_NAME])],
    );
    expect(linkedRow.rows[0]?.user_id).not.toBeNull();

    // Reuse of the SAME resume cookie -- the callback clears it on success
    // in a real browser, but nothing stops a client from replaying an
    // older Cookie header regardless, so this has to be refused on its own
    // merits, not rely on the browser having already discarded it.
    const replay = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [RESUME_TOKEN_COOKIE_NAME]: attempt.cookies[RESUME_TOKEN_COOKIE_NAME] },
    });

    expect(replay.statusCode).toBe(302);
    expect(replay.headers.location).toBe("http://localhost:5173/?error=resume_required");
    expect(String(replay.headers.location)).not.toContain(GOOGLE_AUTH_ENDPOINT);
  });
});

/**
 * Ticket 8749d39: GET /auth/google is also the route 3f76583's "Reconnect
 * Gmail" / "Grant Gmail access" links point at, for a user who disconnected
 * or who signed in without granting the Gmail scope. Before this ticket,
 * those links were a dead end -- the already-signed-in user they are shown
 * to has no resume correlation cookie (it was consumed and cleared at their
 * original sign-in), so they always failed the 95e99a7 resume gate above
 * and bounced back to the dashboard with no way to actually reach Google.
 */
describe("GET /auth/google -- already-signed-in reconnect/re-grant (ticket 8749d39)", () => {
  /**
   * A signed-in user who already has a linked resume -- the real
   * precondition for a reconnect/re-grant (their resume was linked at their
   * original sign-in). Since ticket 3d76870 the gate bypass applies ONLY to
   * such users; a signed-in user with zero resumes is gated like a new
   * visitor (see that ticket's tests below).
   */
  async function signedInSessionCookie(): Promise<string> {
    const user = await createUser("already-signed-in@example.com");
    const correlationTokenHash = hashToken(randomBytes(32).toString("base64url"));
    await createAnonymousResumeUpload({
      correlationTokenHash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("resume linked at original sign-in"),
    });
    await linkResumeToUser(correlationTokenHash, user.id);
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });
    return sessionToken;
  }

  it("lets an already-signed-in user through with NO resume correlation cookie at all, straight to Google's authorization redirect", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });
    const sessionToken = await signedInSessionCookie();

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      // No RESUME_TOKEN_COOKIE_NAME cookie whatsoever -- the exact
      // situation a real reconnect/re-grant click arrives in, since the
      // resume cookie was already consumed at this user's original sign-in.
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode, response.body).toBe(302);
    const location = new URL(String(response.headers.location));
    expect(`${location.origin}${location.pathname}`).toBe(GOOGLE_AUTH_ENDPOINT);
    // Never the resume-gate's error redirect.
    expect(String(response.headers.location)).not.toContain("error=resume_required");
  });

  it("still applies the full, unchanged resume_required gate to a genuinely new, not-yet-signed-in visitor (no session, no linked resume)", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });

    // No session cookie, no resume cookie -- a brand-new visitor who has
    // never uploaded anything and never signed in. This must behave
    // identically to the pre-ticket, 95e99a7-only behaviour.
    const response = await app.inject({ method: "GET", url: "/auth/google" });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
    expect(String(response.headers.location)).not.toContain(GOOGLE_AUTH_ENDPOINT);
  });

  it("does NOT treat a garbage/unknown session cookie as signed-in -- it still falls through to the resume gate", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [SESSION_COOKIE_NAME]: "not-a-real-session-token" },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
  });

  it("does NOT treat a real but EXPIRED session as signed-in -- it still falls through to the resume gate", async () => {
    // Distinct from the garbage-cookie test above: this is a genuine
    // `sessions` row, for a real user, with a real token hash that matches
    // -- the ONLY thing wrong with it is `expires_at` being in the past.
    // findSessionUser's query filters on `expires_at > now()`, so this must
    // be refused exactly like no session at all, not treated as valid just
    // because the row and hash both exist.
    configureGoogle();
    const app = buildApp({ logger: false });
    const user = await createUser("expired-session@example.com");
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() - 60_000),
    });

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
    expect(String(response.headers.location)).not.toContain(GOOGLE_AUTH_ENDPOINT);
  });

  it("re-requests prompt=consent for an already-signed-in user too, so re-granting a previously-declined scope actually re-shows Google's consent screen instead of silently skipping it", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });
    const sessionToken = await signedInSessionCookie();

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode, response.body).toBe(302);
    const location = new URL(String(response.headers.location));
    // Google only re-shows the consent screen (letting a previously
    // declined scope actually be re-granted) when prompt=consent is
    // present; omitting it lets Google silently reuse the prior grant
    // instead. apps/api/src/integrations/google/oauth.ts's
    // buildAuthorizationUrl sets this unconditionally -- asserted here
    // against the actual URL this route produces for this exact scenario,
    // not just against buildAuthorizationUrl in isolation (see
    // test/google-oauth.test.ts for that unit-level coverage).
    expect(location.searchParams.get("prompt")).toBe("consent");
    expect(location.searchParams.get("scope")).toBe(ALL_SCOPES_GRANTED);
  });

  it("an already-signed-in user's session cookie wins even when a resume cookie is ALSO present and would itself be valid", async () => {
    // Belt-and-suspenders: proves the session check is checked first and
    // short-circuits, rather than merely "no resume cookie happens to also
    // work" by some other accident of the control flow.
    configureGoogle();
    const app = buildApp({ logger: false });
    const sessionToken = await signedInSessionCookie();
    const resumeToken = await uploadTestResume(app);

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: {
        [SESSION_COOKIE_NAME]: sessionToken,
        [RESUME_TOKEN_COOKIE_NAME]: resumeToken,
      },
    });

    expect(response.statusCode, response.body).toBe(302);
    const location = new URL(String(response.headers.location));
    expect(`${location.origin}${location.pathname}`).toBe(GOOGLE_AUTH_ENDPOINT);
  });

  it("refuses to create a new, resume-less account when an already-signed-in user's callback resolves to a DIFFERENT, never-before-seen Google account (review round 1: wrong-account reconnect click)", async () => {
    // The concrete scenario the reviewer reproduced: Alice is signed in,
    // clicks "Reconnect Gmail", and on Google's own account-chooser screen
    // picks a DIFFERENT Google account (not a crafted request -- an
    // entirely ordinary click). That account has never signed into this
    // app before and Alice's attempt carries no resume cookie (hers was
    // consumed at her original sign-in). Before this fix, the callback's
    // plain find-or-CREATE happily minted a brand-new, resume-less account
    // for the other address and signed Alice into it -- breaking 95e99a7's
    // "no account without a resume" invariant and leaving Alice's own
    // Gmail still disconnected. This must now be refused the same way a
    // genuinely new, no-resume visitor is refused.
    configureGoogle();
    const stub = stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            id_token: makeIdToken({
              email: "someone-else@example.com",
              sub: "100000000000000099999",
            }),
          }),
        ),
    });
    const app = buildApp({ logger: false });
    const sessionToken = await signedInSessionCookie();

    // Alice starts a reconnect attempt: signed in, no resume cookie.
    const start = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(start.statusCode, start.body).toBe(302);
    const state = cookieValue(start.headers, OAUTH_STATE_COOKIE_NAME);
    const verifier = cookieValue(start.headers, OAUTH_VERIFIER_COOKIE_NAME);
    if (state === undefined || verifier === undefined) {
      throw new Error(`sign-in did not set both cookies: ${setCookieHeader(start.headers)}`);
    }

    const usersBefore = (await pool.query("SELECT id FROM users")).rows;
    expect(usersBefore).toHaveLength(1); // just Alice

    // Google sends the browser back having authenticated the OTHER
    // account -- Alice's own session cookie rides along too, same as a
    // real browser, but carries no resume cookie.
    const callbackResponse = await completeCallback(
      app,
      {
        state,
        verifier,
        cookies: {
          [OAUTH_STATE_COOKIE_NAME]: state,
          [OAUTH_VERIFIER_COOKIE_NAME]: verifier,
          [SESSION_COOKIE_NAME]: sessionToken,
        },
        authorizationUrl: String(start.headers.location),
      },
      {},
    );

    expect(callbackResponse.headers.location).toBe("http://localhost:5173/?error=resume_required");
    // No new account for the other address -- and no third account either.
    expect(await findUserByEmail("someone-else@example.com")).toBeNull();
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(1);
    expect(await tokenRows()).toHaveLength(0);
    // Alice's own session is untouched -- NOT silently replaced with a
    // session for the other account.
    expect(setCookieHeader(callbackResponse.headers) ?? "").not.toContain(
      `${SESSION_COOKIE_NAME}=`,
    );
    // The grant that WAS obtained for the other account is handed back,
    // not left live and unrecorded.
    expect(stub.revokeCalls).toHaveLength(1);
    expect(stub.revokeCalls[0].get("token")).toBe("1//test-refresh-token-value");
  });
});

/**
 * Ticket 3d76870: a resume correlation cookie reaching the callback is only
 * honoured when GET /auth/google's resume gate was actually ENFORCED for that
 * same attempt ("gated": no valid session, OR a session whose user has zero
 * resumes). When the gate was BYPASSED because the session's user already
 * has a resume ("session"), any resume cookie in the browser was never
 * validated for this attempt and is ignored. The callback's signal is "was
 * the gate enforced", decided once at GET /auth/google -- the first attempt
 * at this ticket instead checked the CALLBACK account's resume count and
 * broke the returning-user re-upload path the first test below pins; the
 * second attempt bypassed the gate for every session and locked out
 * signed-in users with zero resumes (pinned by the recovery-path test).
 */
describe("GET /auth/google/callback -- leftover resume cookies (ticket 3d76870)", () => {
  /** The address stubGoogle()'s default ID token resolves to. */
  const STUB_EMAIL = "nicole@example.com";

  async function sessionFor(userId: string): Promise<string> {
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });
    return sessionToken;
  }

  /** Links an older resume to `userId`, as a previous sign-in would have. */
  async function giveExistingResume(userId: string): Promise<string> {
    const correlationTokenHash = hashToken(randomBytes(32).toString("base64url"));
    await createAnonymousResumeUpload({
      correlationTokenHash,
      fileName: "old-resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("an older resume from a previous session"),
    });
    await linkResumeToUser(correlationTokenHash, userId);
    return correlationTokenHash;
  }

  async function resumeOwner(resumeToken: string): Promise<string | null | undefined> {
    const result = await pool.query<{ user_id: string | null }>(
      "SELECT user_id FROM resumes WHERE correlation_token_hash = $1",
      [hashToken(resumeToken)],
    );
    return result.rows[0]?.user_id;
  }

  async function resumeCount(userId: string): Promise<number> {
    const result = await pool.query("SELECT id FROM resumes WHERE user_id = $1", [userId]);
    return result.rows.length;
  }

  /**
   * Starts an attempt the way an already-signed-in browser that ALSO holds a
   * leftover resume cookie would: both cookies go to GET /auth/google, and
   * all of them (state, verifier, session, leftover resume) ride back to the
   * callback, as a real browser's cookie jar would.
   */
  async function startSignedInAttemptWithLeftover(
    app: ReturnType<typeof buildApp>,
    sessionToken: string,
    leftoverResumeToken: string,
  ): Promise<SignInAttempt> {
    const start = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: {
        [SESSION_COOKIE_NAME]: sessionToken,
        [RESUME_TOKEN_COOKIE_NAME]: leftoverResumeToken,
      },
    });
    expect(start.statusCode, start.body).toBe(302);
    const state = cookieValue(start.headers, OAUTH_STATE_COOKIE_NAME);
    const verifier = cookieValue(start.headers, OAUTH_VERIFIER_COOKIE_NAME);
    if (state === undefined || verifier === undefined) {
      throw new Error(`sign-in did not set both cookies: ${setCookieHeader(start.headers)}`);
    }
    return {
      state,
      verifier,
      cookies: {
        [OAUTH_STATE_COOKIE_NAME]: state,
        [OAUTH_VERIFIER_COOKIE_NAME]: verifier,
        [SESSION_COOKIE_NAME]: sessionToken,
        [RESUME_TOKEN_COOKIE_NAME]: leftoverResumeToken,
      },
      authorizationUrl: String(start.headers.location),
    };
  }

  it("REGRESSION GUARD: a signed-out returning user who already has a resume re-uploads to sign back in, and the NEW upload is linked", async () => {
    // The ordinary "session expired / signed out" path. With no session,
    // GET /auth/google's gate REQUIRES a fresh upload, so the user uploads
    // again -- and that upload must land on their account even though the
    // account already holds an older resume. The rejected first attempt at
    // this ticket silently dropped it here.
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });
    const existing = await createUser(STUB_EMAIL);
    await giveExistingResume(existing.id);
    expect(await resumeCount(existing.id)).toBe(1);

    const attempt = await startSignIn(app); // no session cookie: gate enforced
    const response = await completeCallback(app, attempt);

    expect(response.statusCode, response.body).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/dashboard");
    expect(await resumeOwner(attempt.cookies[RESUME_TOKEN_COOKIE_NAME])).toBe(existing.id);
    expect(await resumeCount(existing.id)).toBe(2);
    // Still exactly one account, and the spent cookie is cleared.
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(1);
    expect(setCookieHeader(response.headers) ?? "").toMatch(
      new RegExp(`${RESUME_TOKEN_COOKIE_NAME}=;`),
    );
  });

  it("does NOT link a leftover resume cookie on an already-signed-in attempt (gate bypassed), for a user who already has a resume", async () => {
    // The original bug: signed in, clicks "Reconnect Gmail" (8749d39's
    // bypass), and an unrelated abandoned upload's cookie is still in the
    // browser. The gate never looked at it, so it is not this attempt's.
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const user = await createUser(STUB_EMAIL);
    await giveExistingResume(user.id);
    const sessionToken = await sessionFor(user.id);
    const leftover = await uploadTestResume(app);

    const attempt = await startSignedInAttemptWithLeftover(app, sessionToken, leftover);
    // Has a resume -> bypass -> "session", so the leftover is never honoured.
    expect(attempt.state.endsWith(".session")).toBe(true);
    const response = await completeCallback(app, attempt);

    // The reconnect itself still succeeds normally.
    expect(response.statusCode, response.body).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/dashboard");
    expect(stub.revokeCalls).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(1);
    // But the leftover is untouched: unlinked, and its cookie not consumed.
    expect(await resumeOwner(leftover)).toBeNull();
    expect(await resumeCount(user.id)).toBe(1);
    expect(setCookieHeader(response.headers) ?? "").not.toContain(`${RESUME_TOKEN_COOKIE_NAME}=`);
  });

  it("GATES a signed-in user with ZERO resumes: the resume cookie is validated at GET /auth/google and LINKED at the callback", async () => {
    // A session whose user has no resume does not get the bypass -- the
    // gate runs (and the attempt is stamped "gated"), so a pending upload's
    // cookie in the browser is checked and honoured exactly as for a new
    // visitor. Linking it is the point: this user cannot get past
    // requireResume any other way.
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });
    const user = await createUser(STUB_EMAIL);
    const sessionToken = await sessionFor(user.id);
    const upload = await uploadTestResume(app);
    expect(await resumeCount(user.id)).toBe(0);

    const attempt = await startSignedInAttemptWithLeftover(app, sessionToken, upload);
    expect(attempt.state.endsWith(".gated")).toBe(true);
    const response = await completeCallback(app, attempt);

    expect(response.statusCode, response.body).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/dashboard");
    expect(await resumeOwner(upload)).toBe(user.id);
    expect(await resumeCount(user.id)).toBe(1);
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(1);
    // The cookie was this attempt's and is consumed.
    expect(setCookieHeader(response.headers) ?? "").toMatch(
      new RegExp(`${RESUME_TOKEN_COOKIE_NAME}=;`),
    );
  });

  it("GATES a signed-in user with ZERO resumes and no resume cookie: refused with resume_required, never sent to Google", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });
    const user = await createUser(STUB_EMAIL);
    const sessionToken = await sessionFor(user.id);

    const response = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
    expect(cookieValue(response.headers, OAUTH_STATE_COOKIE_NAME)).toBeUndefined();
  });

  it("RECOVERY PATH: a signed-in user with zero resumes (403'd by the dashboard) uploads a fresh resume, signs in again, and gets through requireResume", async () => {
    // The lockout the second attempt at this ticket introduced: a legacy /
    // interrupted-link account has a live 30-day session but no resume, so
    // every requireResume route 403s it and the Settings reconnect link is
    // unreachable. Its only way back is splash -> upload -> "Sign in with
    // Google", with the stale session cookie still in the browser.
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });
    const user = await createUser(STUB_EMAIL);
    const staleSession = await sessionFor(user.id);

    const before = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: staleSession },
    });
    expect(before.statusCode).toBe(403);
    expect(before.json()).toMatchObject({ error: "resume_required" });

    const freshUpload = await uploadTestResume(app);
    const attempt = await startSignedInAttemptWithLeftover(app, staleSession, freshUpload);
    const response = await completeCallback(app, attempt);

    expect(response.statusCode, response.body).toBe(302);
    expect(String(response.headers.location)).not.toContain("error=");
    expect(await resumeOwner(freshUpload)).toBe(user.id);
    expect(await queries.userHasResume(user.id)).toBe(true);

    const newSession = sessionTokenFromHeaders(response.headers);
    const after = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: newSession },
    });
    expect(after.statusCode, after.body).toBe(200);
  });

  it("refuses the 8749d39 misclick to a brand-new Google account even when a leftover resume cookie is present, and does not link it", async () => {
    // Alice is signed in (and has a resume, so she gets the reconnect
    // bypass), starts a reconnect, and picks a DIFFERENT, never-seen Google
    // account. A leftover pending upload's cookie is in the browser. The new
    // account has zero resumes -- but the attempt was the bypass path, so
    // that cookie must not justify creating the account nor get linked to
    // it.
    configureGoogle();
    const stub = stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            id_token: makeIdToken({
              email: "someone-else@example.com",
              sub: "100000000000000099999",
            }),
          }),
        ),
    });
    const app = buildApp({ logger: false });
    const alice = await createUser("alice@example.com");
    await giveExistingResume(alice.id);
    const sessionToken = await sessionFor(alice.id);
    const leftover = await uploadTestResume(app);

    const attempt = await startSignedInAttemptWithLeftover(app, sessionToken, leftover);
    expect(attempt.state.endsWith(".session")).toBe(true);
    const response = await completeCallback(app, attempt);

    expect(response.headers.location).toBe("http://localhost:5173/?error=resume_required");
    expect(await findUserByEmail("someone-else@example.com")).toBeNull();
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(1);
    expect(await resumeOwner(leftover)).toBeNull();
    expect(await tokenRows()).toHaveLength(0);
    // Alice's session is not replaced, and the other account's grant is
    // handed back.
    expect(setCookieHeader(response.headers) ?? "").not.toContain(`${SESSION_COOKIE_NAME}=`);
    expect(stub.revokeCalls).toHaveLength(1);
  });

  it("still links on the gated path when a brand-new visitor signs in (no regression to 95e99a7's happy path)", async () => {
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });

    const attempt = await startSignIn(app);
    const response = await completeCallback(app, attempt);

    expect(response.statusCode, response.body).toBe(302);
    const user = await findUserByEmail(STUB_EMAIL);
    expect(await resumeOwner(attempt.cookies[RESUME_TOKEN_COOKIE_NAME])).toBe(user?.id);
  });

  it("records the gate decision in the state value sent to Google and kept in the cookie", async () => {
    configureGoogle();
    const app = buildApp({ logger: false });

    const gated = await startSignIn(app);
    expect(gated.state.endsWith(".gated")).toBe(true);
    expect(new URL(gated.authorizationUrl).searchParams.get("state")).toBe(gated.state);

    // Signed in WITH a resume: bypass, stamped "session".
    const user = await createUser("signed-in@example.com");
    await giveExistingResume(user.id);
    const sessionToken = await sessionFor(user.id);
    const bypass = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    const bypassState = cookieValue(bypass.headers, OAUTH_STATE_COOKIE_NAME) ?? "";
    expect(bypassState.endsWith(".session")).toBe(true);
    expect(new URL(String(bypass.headers.location)).searchParams.get("state")).toBe(bypassState);

    // Signed in with ZERO resumes, holding a valid upload: gated.
    const resumeless = await createUser("resumeless@example.com");
    const resumelessSession = await sessionFor(resumeless.id);
    const upload = await uploadTestResume(app);
    const resumelessStart = await app.inject({
      method: "GET",
      url: "/auth/google",
      cookies: {
        [SESSION_COOKIE_NAME]: resumelessSession,
        [RESUME_TOKEN_COOKIE_NAME]: upload,
      },
    });
    const resumelessState = cookieValue(resumelessStart.headers, OAUTH_STATE_COOKIE_NAME) ?? "";
    expect(resumelessState.endsWith(".gated")).toBe(true);
  });

  it("refuses, without calling Google, a callback whose (matching) state carries no recognisable mode", async () => {
    // E.g. an attempt started by a build that predates the mode field. The
    // callback must not guess: "gated" would reintroduce the leftover bug,
    // "session" would silently drop a legitimate upload.
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const resumeToken = await uploadTestResume(app);

    for (const state of [
      randomBytes(32).toString("base64url"),
      `${randomBytes(32).toString("base64url")}.bogus`,
      ".gated",
    ]) {
      const response = await completeCallback(app, {
        state,
        verifier: "v".repeat(43),
        cookies: {
          [OAUTH_STATE_COOKIE_NAME]: state,
          [OAUTH_VERIFIER_COOKIE_NAME]: "v".repeat(43),
          [RESUME_TOKEN_COOKIE_NAME]: resumeToken,
        },
        authorizationUrl: "",
      });
      expect(response.headers.location, state).toBe("http://localhost:5173/?error=sign_in_expired");
    }
    expect(stub.tokenCalls).toHaveLength(0);
    expect(await resumeOwner(resumeToken)).toBeNull();
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
  });

  // ------------------------------------------------------------------
  // Ticket 2d37e3f auto-checks a user's FIRST resume for scoring, and it
  // does so inside linkPendingResumeToUser's own UPDATE -- so it is
  // reachable ONLY where that function is called, which is the "gated"
  // path with a cookie this attempt's gate validated. These are the two
  // paths where it must therefore do nothing at all. Nested here, not in
  // their own top-level block, because they need this describe's session /
  // leftover-cookie helpers and they are testing exactly the two bugs this
  // describe exists for.
  // ------------------------------------------------------------------
  describe("auto-checking the first resume for scoring (ticket 2d37e3f)", () => {
    /** How many of this user's resumes are checked for scoring. */
    async function checkedCount(userId: string): Promise<number> {
      const result = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM resumes WHERE user_id = $1 AND selected_for_scoring",
        [userId],
      );
      return result.rows[0].n;
    }

    /**
     * Puts a user who already HAS a resume into the "nothing checked"
     * state, the way someone who unchecked everything in preferences would
     * be. Explicit, because giveExistingResume goes through the real link
     * path, which now checks a first resume as it links it -- the whole
     * point of these two tests is that NOTHING re-checks it behind the
     * user's back on a path that links nothing.
     */
    async function uncheckEverything(userId: string): Promise<void> {
      expect((await setSelectedResumesForScoring(userId, [])).ok).toBe(true);
      expect(await checkedCount(userId)).toBe(0);
    }

    it("a re-grant/reconnect (ticket 8749d39) checks nothing and changes nothing", async () => {
      // No resume cookie at all: the ordinary "Reconnect Gmail" click. The
      // gate is bypassed, nothing is linked, and a user who has deliberately
      // unchecked every resume must not find one checked again afterwards.
      configureGoogle();
      const stub = stubGoogle();
      const app = buildApp({ logger: false });
      const user = await createUser(STUB_EMAIL);
      await giveExistingResume(user.id);
      await uncheckEverything(user.id);
      const sessionToken = await sessionFor(user.id);

      const start = await app.inject({
        method: "GET",
        url: "/auth/google",
        cookies: { [SESSION_COOKIE_NAME]: sessionToken },
      });
      expect(start.statusCode, start.body).toBe(302);
      const state = cookieValue(start.headers, OAUTH_STATE_COOKIE_NAME);
      const verifier = cookieValue(start.headers, OAUTH_VERIFIER_COOKIE_NAME);
      if (state === undefined || verifier === undefined) {
        throw new Error(`sign-in did not set both cookies: ${setCookieHeader(start.headers)}`);
      }
      expect(state.endsWith(".session")).toBe(true);

      const response = await completeCallback(app, {
        state,
        verifier,
        cookies: {
          [OAUTH_STATE_COOKIE_NAME]: state,
          [OAUTH_VERIFIER_COOKIE_NAME]: verifier,
          [SESSION_COOKIE_NAME]: sessionToken,
        },
        authorizationUrl: String(start.headers.location),
      });

      // The re-grant itself succeeds, as it must.
      expect(response.statusCode, response.body).toBe(302);
      expect(response.headers.location).toBe("http://localhost:5173/dashboard");
      expect(await tokenRows()).toHaveLength(1);
      expect(stub.revokeCalls).toHaveLength(0);
      // And the user's resume selection is exactly as they left it.
      expect(await resumeCount(user.id)).toBe(1);
      expect(await checkedCount(user.id)).toBe(0);
    });

    it("cannot check a resume onto the WRONG account: a leftover cookie plus a misclick to a real SECOND user's Google account (ticket 3d76870)", async () => {
      // The shipped-and-fixed bug's exact shape, with two real accounts.
      // Signed in as A (who has a resume, so the gate is bypassed -> the
      // attempt is "session"), a stale pending upload's cookie still in the
      // browser, and the consent screen hands back B's address instead.
      // Nothing may be linked, and -- the new part -- nothing may be
      // CHECKED, for either account: not B, whose cookie this never was,
      // and not A, whose attempt this was.
      configureGoogle();
      stubGoogle();
      const app = buildApp({ logger: false });
      const userA = await createUser("misclicking-user@example.com");
      await giveExistingResume(userA.id);
      await uncheckEverything(userA.id);
      // B is the account Google's stubbed ID token resolves to.
      const userB = await createUser(STUB_EMAIL);
      await giveExistingResume(userB.id);
      await uncheckEverything(userB.id);
      const sessionToken = await sessionFor(userA.id);
      const leftover = await uploadTestResume(app);

      const attempt = await startSignedInAttemptWithLeftover(app, sessionToken, leftover);
      expect(attempt.state.endsWith(".session")).toBe(true);
      const response = await completeCallback(app, attempt);

      expect(response.statusCode, response.body).toBe(302);
      // The leftover upload is untouched: unlinked, and unchecked.
      expect(await resumeOwner(leftover)).toBeNull();
      const leftoverRow = await pool.query<{ selected_for_scoring: boolean }>(
        "SELECT selected_for_scoring FROM resumes WHERE correlation_token_hash = $1",
        [hashToken(leftover)],
      );
      expect(leftoverRow.rows[0].selected_for_scoring).toBe(false);
      // Neither real account gained a resume OR a checked one.
      expect(await resumeCount(userA.id)).toBe(1);
      expect(await checkedCount(userA.id)).toBe(0);
      expect(await resumeCount(userB.id)).toBe(1);
      expect(await checkedCount(userB.id)).toBe(0);
      // Still exactly the two accounts, and three resumes in total (A's,
      // B's, and the still-anonymous leftover).
      expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(2);
      expect((await pool.query("SELECT id FROM resumes")).rows).toHaveLength(3);
    });
  });
});

describe("GET /auth/google/callback", () => {
  it("creates a brand-new user from Google's verified email and signs them in", async () => {
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });

    const attempt = await startSignIn(app);
    const response = await completeCallback(app, attempt, { code: "4/the-real-code" });

    expect(response.statusCode).toBe(302);
    // "/dashboard", not "/preferences" (ticket 5c0fd31): this brand-new user
    // has a resume linked (startSignIn uploads one) but has never saved
    // search_preferences, and the callback no longer forks on that -- every
    // signed-in, resume-linked user lands on the dashboard now.
    // DashboardPage's own EmptyState is this user's first-time entry point
    // instead (apps/web/src/pages/DashboardPage.tsx).
    expect(response.headers.location).toBe("http://localhost:5173/dashboard");

    // The code was redeemed with the PKCE verifier from the cookie.
    expect(stub.tokenCalls).toHaveLength(1);
    expect(stub.tokenCalls[0].get("code")).toBe("4/the-real-code");
    expect(stub.tokenCalls[0].get("code_verifier")).toBe(attempt.verifier);
    expect(stub.otherCalls).toEqual([]);

    // The account exists, keyed on the verified address.
    const user = await findUserByEmail("nicole@example.com");
    expect(user).not.toBeNull();
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(1);

    // The session was established through the unchanged session path.
    const header = setCookieHeader(response.headers) ?? "";
    expect(header).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    const sessionToken = sessionTokenFromHeaders(response.headers);
    const sessions = await pool.query<{ token_hash: string }>("SELECT token_hash FROM sessions");
    expect(sessions.rows).toHaveLength(1);
    expect(sessions.rows[0].token_hash).toBe(hashToken(sessionToken));

    const whoami = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(whoami.statusCode).toBe(200);
    expect(whoami.json()).toEqual({
      user: { id: user?.id, email: "nicole@example.com" },
      gmail: { connected: true, readonlyGranted: true },
      // Resume linked (startSignIn uploaded one before signing in), but no
      // search_preferences row has ever been saved for this brand-new user.
      // `preferencesConfigured` is still reported here (GET /auth/session
      // itself is unchanged), even though the callback above no longer
      // reads it to decide where to redirect (ticket 5c0fd31).
      hasResume: true,
      preferencesConfigured: false,
    });
  });

  it("links the resume uploaded before sign-in to the real user, and unblocks the dashboard (ticket 95e99a7 happy path)", async () => {
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });

    // The full flow: upload (anonymous) -> sign in -> resume linked ->
    // dashboard reachable. startSignIn already uploads a resume before
    // calling GET /auth/google (see its comment above) -- this test is
    // what proves the callback actually finishes the job.
    const attempt = await startSignIn(app);
    const response = await completeCallback(app, attempt);
    expect(response.statusCode, response.body).toBe(302);

    const user = await findUserByEmail("nicole@example.com");
    expect(user).not.toBeNull();

    // Durably linked in the database -- not just "the callback didn't
    // error", but a real row with this exact user's id on it.
    const resumeRows = await pool.query<{ user_id: string | null; file_name: string }>(
      "SELECT user_id, file_name FROM resumes",
    );
    expect(resumeRows.rows).toHaveLength(1);
    expect(resumeRows.rows[0].user_id).toBe(user?.id);
    expect(resumeRows.rows[0].file_name).toBe("resume.docx");

    // The resume cookie is spent -- no further use for it once linked.
    expect(setCookieHeader(response.headers) ?? "").toMatch(
      new RegExp(`${RESUME_TOKEN_COOKIE_NAME}=;`),
    );

    // And the dashboard's actual gate (GET /applications, see
    // test/applications.test.ts's dedicated requireResume block) now lets
    // this exact user through.
    const sessionToken = sessionTokenFromHeaders(response.headers);
    const dashboardCall = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(dashboardCall.statusCode).toBe(200);
  });

  it("checks that first resume for scoring, so a brand-new user's dashboard has a match score to show (ticket 2d37e3f)", async () => {
    // Nicole, verbatim: "The first resume will be there the first time with
    // it checked." The whole real flow, end to end: upload on the splash
    // page, sign in with Google, and the one resume the account now owns is
    // CHECKED -- not merely linked. Without this,
    // listResumeScoresForApplications (ticket 2b94cb8) returns nothing for
    // every application and the dashboard shows no match badges at all,
    // which is exactly the new-user flow she walks most often.
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });

    const attempt = await startSignIn(app);
    const response = await completeCallback(app, attempt);
    expect(response.statusCode, response.body).toBe(302);

    const user = await findUserByEmail("nicole@example.com");
    expect(user).not.toBeNull();
    const rows = await pool.query<{ user_id: string | null; selected_for_scoring: boolean }>(
      "SELECT user_id, selected_for_scoring FROM resumes",
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].user_id).toBe(user?.id);
    expect(rows.rows[0].selected_for_scoring).toBe(true);

    // And it is visible as checked through the API the preferences picker
    // reads (ticket 63b9edb's GET /resumes), not just in the table.
    const sessionToken = sessionTokenFromHeaders(response.headers);
    const listed = await app.inject({
      method: "GET",
      url: "/resumes",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as { resumes: { selectedForScoring: boolean }[] };
    expect(body.resumes.map((resume) => resume.selectedForScoring)).toEqual([true]);
  });

  describe("landing redirect no longer depends on saved search preferences (ticket 5c0fd31)", () => {
    // Ticket b2c6b89 originally made this fork on whether a
    // search_preferences row existed, sending a never-configured user to
    // "/preferences" instead of "/dashboard". Ticket 5c0fd31 removed that
    // fork entirely -- every signed-in, resume-linked user lands on
    // "/dashboard" now, whether or not they have ever saved preferences.
    // DashboardPage's own EmptyState (apps/web/src/pages/DashboardPage.tsx)
    // is the first-time user's entry point instead, via its own
    // "Tell me what you're looking for" CTA into /preferences.

    it("sends a freshly-signed-in user with a resume but no saved search_preferences row to /dashboard, not /preferences", async () => {
      configureGoogle();
      stubGoogle();
      const app = buildApp({ logger: false });

      // startSignIn already uploads and links a resume; nothing here ever
      // calls upsertSearchPreferences, so this user has no saved
      // preferences at the moment the callback redirects -- and must still
      // land on /dashboard regardless.
      const attempt = await startSignIn(app);
      const response = await completeCallback(app, attempt);

      expect(response.statusCode, response.body).toBe(302);
      expect(response.headers.location).toBe("http://localhost:5173/dashboard");

      const user = await findUserByEmail("nicole@example.com");
      const preferences = await pool.query("SELECT 1 FROM search_preferences WHERE user_id = $1", [
        user?.id,
      ]);
      expect(preferences.rows).toHaveLength(0);
    });

    it("sends a signed-in user with a resume AND a saved search_preferences row to /dashboard too, unchanged", async () => {
      configureGoogle();
      stubGoogle();
      const app = buildApp({ logger: false });

      // Pre-create the account and save preferences for it BEFORE signing
      // in, mirroring a returning user whose previous session already did
      // this -- findOrCreateUserByEmail (see the callback) finds this same
      // existing user rather than creating a second one, the same pattern
      // "finds the existing user instead of creating a second one" below
      // relies on.
      const existing = await createUser("nicole@example.com");
      await upsertSearchPreferences({
        userId: existing.id,
        titleInclude: ["Staff Engineer"],
        nearLocations: [],
        remoteOk: true,
        expandNearbyCities: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
      });

      const attempt = await startSignIn(app);
      const response = await completeCallback(app, attempt);

      expect(response.statusCode, response.body).toBe(302);
      expect(response.headers.location).toBe("http://localhost:5173/dashboard");

      const whoami = await app.inject({
        method: "GET",
        url: "/auth/session",
        cookies: { [SESSION_COOKIE_NAME]: sessionTokenFromHeaders(response.headers) },
      });
      expect((whoami.json() as { preferencesConfigured: boolean }).preferencesConfigured).toBe(
        true,
      );
    });
  });

  it("finds the existing user instead of creating a second one, matching the address case-insensitively", async () => {
    configureGoogle();
    const existing = await createUser("nicole@example.com");
    // Google returns the address in whatever case the account carries.
    stubGoogle({
      token: () =>
        new Response(tokenResponseBody({ id_token: makeIdToken({ email: "Nicole@Example.COM" }) })),
    });
    const app = buildApp({ logger: false });

    const sessionToken = await signInWithGoogle(app);

    const users = await pool.query<{ id: string; email: string }>("SELECT id, email FROM users");
    expect(users.rows).toHaveLength(1);
    expect(users.rows[0].id).toBe(existing.id);
    expect(users.rows[0].email).toBe("nicole@example.com");

    // The grant is attached to that same existing user.
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(existing.id);

    const whoami = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect((whoami.json() as { user: { id: string } }).user.id).toBe(existing.id);
  });

  it("stores the Gmail tokens ENCRYPTED, never raw", async () => {
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });

    await signInWithGoogle(app);

    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    const row = rows[0];

    // Neither token appears anywhere in the table, in any column.
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain("ya29.test-access-token-value");
    expect(dump).not.toContain("1//test-refresh-token-value");

    // What IS stored is a v1 AES-256-GCM envelope...
    expect(row.access_token_encrypted).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(row.refresh_token_encrypted).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    // ...which opens, with the right key and the right per-row context,
    // back to the tokens Google sent.
    expect(
      openSecret(
        row.access_token_encrypted,
        `google_oauth_tokens:access_token:${row.user_id}`,
        process.env,
      ),
    ).toBe("ya29.test-access-token-value");
    expect(
      openSecret(
        row.refresh_token_encrypted as string,
        `google_oauth_tokens:refresh_token:${row.user_id}`,
        process.env,
      ),
    ).toBe("1//test-refresh-token-value");

    // The metadata around them is the metadata Google reported.
    expect(row.google_subject).toBe("100000000000000000001");
    expect(row.scope).toBe(ALL_SCOPES_GRANTED);
    const ttlMs = (row.access_token_expires_at as Date).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(3500 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(3599 * 1000);
  });

  it("clamps a large expires_in at sign-in to MAX_TOKEN_LIFETIME_SECONDS", async () => {
    // Ticket a8ee6c0: the sign-in path previously had no clamp. A bogus
    // large expires_in would make the stored token look valid until the
    // user's next sign-in, every Gmail call failing with 401 for that whole
    // time, and no code path re-examining it.
    configureGoogle();
    stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            expires_in: 10_000_000,
          }),
        ),
    });
    const app = buildApp({ logger: false });

    await signInWithGoogle(app);

    const row = (await tokenRows())[0];
    const ttlMs = (row.access_token_expires_at as Date).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(3500 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(3600 * 1000);
  });

  it("clamps a negative expires_in at sign-in to 0, producing a valid timestamp and not an Invalid Date", async () => {
    // Ticket a8ee6c0: a finite huge NEGATIVE value passes Number.isFinite
    // and previously would produce an Invalid Date and a raw pg error at
    // sign-in. The clamp's floor (Math.max with 0) prevents this.
    configureGoogle();
    stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            expires_in: -8.64e12,
          }),
        ),
    });
    const app = buildApp({ logger: false });

    await signInWithGoogle(app);

    const row = (await tokenRows())[0];
    const expiry = row.access_token_expires_at as Date;
    expect(expiry).toBeTruthy();
    expect(expiry.getTime()).toBeLessThanOrEqual(Date.now());
    expect(expiry.toString()).not.toBe("Invalid Date");
  });

  it("clamps a value above 8.64e12 at sign-in to MAX_TOKEN_LIFETIME_SECONDS", async () => {
    // Ticket a8ee6c0: a value above 8.64e12 produces an Invalid Date when
    // multiplied by 1000 and used with the Date constructor. The clamp's
    // ceiling prevents this at sign-in.
    configureGoogle();
    stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            expires_in: 8.64e12,
          }),
        ),
    });
    const app = buildApp({ logger: false });

    await signInWithGoogle(app);

    const row = (await tokenRows())[0];
    const expiry = row.access_token_expires_at as Date;
    expect(expiry).toBeTruthy();
    expect(expiry.toString()).not.toBe("Invalid Date");
    // Should be clamped to 1 hour from now
    const ttlMs = expiry.getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(3500 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(3600 * 1000);
  });

  it("keeps the stored refresh token when a later sign-in does not come with a new one", async () => {
    // Google only reissues a refresh token on a fresh grant or a
    // re-prompted consent. Overwriting unconditionally would silently
    // destroy the long-lived credential, and the symptom (sync dies an hour
    // later) appears nowhere near the cause.
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });
    await signInWithGoogle(app);
    const firstEnvelope = (await tokenRows())[0].refresh_token_encrypted;

    vi.unstubAllGlobals();
    stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            refresh_token: undefined,
            access_token: "ya29.second-access-token",
          }),
        ),
    });
    await signInWithGoogle(app);

    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].refresh_token_encrypted).toBe(firstEnvelope);
    expect(
      openSecret(
        rows[0].access_token_encrypted,
        `google_oauth_tokens:access_token:${rows[0].user_id}`,
        process.env,
      ),
    ).toBe("ya29.second-access-token");
  });

  it("signs the user in but records the narrower grant when they withhold Gmail access", async () => {
    // Google's consent screen lets a user untick individual permissions, so
    // "signed in, cannot read mail" is a real state. Refusing to sign them
    // in would be worse: they could not even reach a page that explains
    // what is missing.
    configureGoogle();
    stubGoogle({
      token: () => new Response(tokenResponseBody({ scope: "openid email profile" })),
    });
    const app = buildApp({ logger: false });

    const sessionToken = await signInWithGoogle(app);

    const rows = await tokenRows();
    expect(rows[0].scope).toBe("openid email profile");
    expect(rows[0].scope).not.toContain(GMAIL_READONLY_SCOPE);

    const whoami = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect((whoami.json() as { gmail: unknown }).gmail).toEqual({
      connected: true,
      readonlyGranted: false,
    });
  });

  it("rejects a callback with no sign-in attempt cookie, without calling Google at all", async () => {
    // What a forged callback from a third-party page looks like, and what
    // an expired attempt looks like. Rejected before any outbound request,
    // which is also why these routes need no rate limiter.
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/auth/google/callback?code=4/attacker-code&state=attacker-state",
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_expired");
    expect(stub.tokenCalls).toHaveLength(0);
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(0);
  });

  it("rejects a callback whose state does not match the cookie (login CSRF), without calling Google", async () => {
    // Without this check an attacker could complete their OWN authorization
    // at Google and then get a victim's browser to load the resulting
    // callback URL, signing the victim into the ATTACKER's account -- after
    // which everything the victim does is visible to the attacker.
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt, {
      state: "a-state-this-browser-never-saw",
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_expired");
    expect(stub.tokenCalls).toHaveLength(0);
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(0);
  });

  it("rejects a callback with a missing or empty state parameter", async () => {
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    for (const url of [
      "/auth/google/callback?code=4/code",
      "/auth/google/callback?code=4/code&state=",
    ]) {
      const response = await app.inject({ method: "GET", url, cookies: attempt.cookies });
      expect(response.statusCode, url).toBe(302);
      expect(response.headers.location, url).toBe("http://localhost:5173/?error=sign_in_expired");
    }
    expect(stub.tokenCalls).toHaveLength(0);
  });

  it("clears the attempt cookies, so a replay of the same callback cannot work", async () => {
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt);

    const header = setCookieHeader(response.headers) ?? "";
    // Both cleared, by name, with the same Path they were set with -- a
    // mismatched path would leave the originals in place.
    expect(header).toMatch(new RegExp(`${OAUTH_STATE_COOKIE_NAME}=;`));
    expect(header).toMatch(new RegExp(`${OAUTH_VERIFIER_COOKIE_NAME}=;`));
    expect(response.headers["cache-control"]).toBe("no-store");

    // A browser that honoured those clears now has no attempt cookie, so
    // replaying the callback URL lands on "start again" rather than
    // signing anyone in a second time.
    const replay = await app.inject({
      method: "GET",
      url: `/auth/google/callback?code=4/test-authorization-code&state=${encodeURIComponent(attempt.state)}`,
    });
    expect(replay.headers.location).toBe("http://localhost:5173/?error=sign_in_expired");
  });

  it("treats Google's access_denied as a cancellation, not a failure", async () => {
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt, { error: "access_denied" });

    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_cancelled");
    expect(stub.tokenCalls).toHaveLength(0);
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
  });

  it("reports any other Google-side error as a generic failure", async () => {
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt, { error: "invalid_scope" });

    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_failed");
  });

  it("rejects a callback carrying neither a code nor an error", async () => {
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await app.inject({
      method: "GET",
      url: `/auth/google/callback?state=${encodeURIComponent(attempt.state)}`,
      cookies: attempt.cookies,
    });

    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_failed");
    expect(stub.tokenCalls).toHaveLength(0);
  });

  it("creates nothing when Google refuses the code exchange", async () => {
    configureGoogle();
    const stub = stubGoogle({
      token: oauthErrorResponse(400, "invalid_grant", "Bad Request"),
    });
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt);

    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_failed");
    expect(setCookieHeader(response.headers) ?? "").not.toContain(`${SESSION_COOKIE_NAME}=`);
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(0);
    // The failure was at the token endpoint; no revoke to attempt, since
    // there is nothing granted to hand back.
    expect(stub.revokeCalls).toHaveLength(0);
  });

  it("refuses an unverified email address, creates no account, and hands the grant back", async () => {
    // This app keys accounts on the email address, so an unverified claim
    // would let anyone who can type an address into a Google account sign
    // in as its owner.
    configureGoogle();
    const stub = stubGoogle({
      token: () =>
        new Response(tokenResponseBody({ id_token: makeIdToken({ email_verified: false }) })),
    });
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt);

    expect(response.headers.location).toBe("http://localhost:5173/?error=email_unverified");
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(0);
    // The user DID consent, and we are not keeping it: the grant is
    // revoked rather than left live and unusable.
    expect(stub.revokeCalls).toHaveLength(1);
    expect(stub.revokeCalls[0].get("token")).toBe("1//test-refresh-token-value");
  });

  it("refuses an ID token minted for a different OAuth client", async () => {
    configureGoogle();
    stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            id_token: makeIdToken({ aud: "999-someone-else.apps.googleusercontent.com" }),
          }),
        ),
    });
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt);

    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_failed");
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
  });

  it("survives a best-effort revoke that itself fails, still refusing the sign-in", async () => {
    configureGoogle();
    stubGoogle({
      token: () =>
        new Response(tokenResponseBody({ id_token: makeIdToken({ email_verified: false }) })),
      revoke: oauthErrorResponse(500, "backend_error"),
    });
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt);

    expect(response.headers.location).toBe("http://localhost:5173/?error=email_unverified");
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(0);
  });
});

describe("POST /auth/google/disconnect", () => {
  it("revokes the grant at Google, forgets the tokens, and leaves the user signed in", async () => {
    // The product decision recorded in the route's comment: the user's
    // applications live here, not in Google, so throwing them out of a page
    // full of their own data to prove a point about a permission would be
    // gratuitous. Tracking stops until they reconnect; nothing else changes.
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const sessionToken = await signInWithGoogle(app);

    const response = await app.inject({
      method: "POST",
      url: "/auth/google/disconnect",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "disconnected", revokedAtGoogle: true });

    // Google was told, with the REFRESH token -- revoking that revokes the
    // whole grant; revoking only the access token would leave the
    // long-lived credential alive.
    expect(stub.revokeCalls).toHaveLength(1);
    expect(stub.revokeCalls[0].get("token")).toBe("1//test-refresh-token-value");

    expect(await tokenRows()).toHaveLength(0);

    // Still signed in, and honest about Gmail now being gone.
    const whoami = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(whoami.statusCode).toBe(200);
    expect((whoami.json() as { gmail: unknown }).gmail).toEqual({
      connected: false,
      readonlyGranted: false,
    });
  });

  it("drops the tokens even when Google will not confirm the revocation, and says so", async () => {
    // Holding a mailbox credential the user has explicitly asked us to drop
    // is the worse of the two failures, so the row goes either way -- and
    // the response says truthfully that Google was not told.
    configureGoogle();
    stubGoogle({ revoke: oauthErrorResponse(503, "backend_error") });
    const app = buildApp({ logger: false });
    const sessionToken = await signInWithGoogle(app);

    const response = await app.inject({
      method: "POST",
      url: "/auth/google/disconnect",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { revokedAtGoogle: boolean; message: string };
    expect(body.revokedAtGoogle).toBe(false);
    expect(body.message).toContain("myaccount.google.com/permissions");
    expect(await tokenRows()).toHaveLength(0);
  });

  it("is idempotent: disconnecting when nothing is connected succeeds", async () => {
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const user = await createUser("nicole@example.com");
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const response = await app.inject({
      method: "POST",
      url: "/auth/google/disconnect",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "not_connected", revokedAtGoogle: false });
    expect(stub.revokeCalls).toHaveLength(0);
  });

  it("drops a grant it can no longer decrypt, reporting that Google was not told", async () => {
    // A rotated or wrong SECRET_ENCRYPTION_KEY. We cannot revoke what we
    // cannot read, but the user asked us to stop holding it.
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });
    const sessionToken = await signInWithGoogle(app);

    process.env[SECRET_ENCRYPTION_KEY_ENV] = randomBytes(32).toString("base64");
    const response = await app.inject({
      method: "POST",
      url: "/auth/google/disconnect",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { revokedAtGoogle: boolean }).revokedAtGoogle).toBe(false);
    expect(await tokenRows()).toHaveLength(0);
  });

  it("requires a session", async () => {
    configureGoogle();
    stubGoogle();
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "POST", url: "/auth/google/disconnect" });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("refuses a cross-site submission without touching the grant", async () => {
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const sessionToken = await signInWithGoogle(app);

    const response = await app.inject({
      method: "POST",
      url: "/auth/google/disconnect",
      headers: { "sec-fetch-site": "cross-site" },
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(403);
    expect(stub.revokeCalls).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(1);
  });
});

describe("GET /auth/session's hasResume and preferencesConfigured (ticket b2c6b89)", () => {
  it("reports both false for a signed-in user with no resume and no saved preferences", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("blank-slate@example.com");
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const response = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { hasResume: boolean; preferencesConfigured: boolean };
    expect(body.hasResume).toBe(false);
    expect(body.preferencesConfigured).toBe(false);
  });

  it("reports hasResume true and preferencesConfigured false for a user with a linked resume but no saved search_preferences row", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("resume-no-prefs@example.com");
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await createAnonymousResumeUpload({
      correlationTokenHash: "test-hash-for-hasresume-check",
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    await linkResumeToUser("test-hash-for-hasresume-check", user.id);

    const response = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    const body = response.json() as { hasResume: boolean; preferencesConfigured: boolean };
    expect(body.hasResume).toBe(true);
    expect(body.preferencesConfigured).toBe(false);
  });

  it("reports preferencesConfigured true once a search_preferences row exists, even if every field in it is empty", async () => {
    // findSearchPreferences(userId) !== null is the check, deliberately NOT
    // a check of the row's field contents -- a user who explicitly saved
    // "nothing selected" is still a user who has configured preferences
    // once, which is a different state from never having saved at all.
    const app = buildApp({ logger: false });
    const user = await createUser("all-empty-prefs@example.com");
    const sessionToken = randomBytes(32).toString("base64url");
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: [],
      minAnnualSalaryUsd: null,
    });

    const response = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    const body = response.json() as { preferencesConfigured: boolean };
    expect(body.preferencesConfigured).toBe(true);
  });
});

describe("requireSession", () => {
  it("rejects a request with no session cookie", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/auth/session" });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("rejects a bogus or blank session cookie, indistinguishably from having none", async () => {
    const app = buildApp({ logger: false });

    const none = await app.inject({ method: "GET", url: "/auth/session" });
    const bogus = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: "not-a-real-session-token" },
    });
    const blank = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: "" },
    });

    expect(bogus.statusCode).toBe(401);
    expect(blank.statusCode).toBe(401);
    // Same body for every failure mode: no oracle for someone guessing.
    expect(bogus.json()).toEqual(none.json());
    expect(blank.json()).toEqual(none.json());
  });

  it("rejects an expired session", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("stale@example.com");
    const sessionToken = "a-known-raw-session-token-for-the-expiry-test";
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() - 1000),
    });

    const response = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(401);
  });
});

describe("POST /auth/sign-out", () => {
  it("revokes the session server-side and clears the cookie, without dropping the Google grant", async () => {
    // Signing out is not disconnecting: the stored tokens stay, so signing
    // back in does not have to re-ask for mailbox access and the tracker
    // keeps working while the user is away.
    configureGoogle();
    const stub = stubGoogle();
    const app = buildApp({ logger: false });
    const sessionToken = await signInWithGoogle(app);

    const signOut = await app.inject({
      method: "POST",
      url: "/auth/sign-out",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(signOut.statusCode).toBe(204);
    // Cleared with the same Path it was set with, or the browser would keep
    // the original cookie.
    expect(setCookieHeader(signOut.headers) ?? "").toContain("Path=/");

    // Revocation is server-side: replaying the same cookie value now fails,
    // which is the property a stateless JWT could not give us.
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(0);
    const after = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(after.statusCode).toBe(401);

    // The grant is untouched, and nothing was revoked at Google.
    expect(await tokenRows()).toHaveLength(1);
    expect(stub.revokeCalls).toHaveLength(0);
  });

  it("succeeds when there is no session to sign out of", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "POST", url: "/auth/sign-out" });

    expect(response.statusCode).toBe(204);
  });
});

describe("logging", () => {
  it("never writes a raw OAuth credential to a log line", async () => {
    // The authorization code has to travel in the callback's query string,
    // and Fastify logs req.url verbatim by default -- so without the
    // redacting serializer in buildApp(), every sign-in would print a
    // redeemable credential to stdout. The tokens must not appear either:
    // they are never in a URL, and nothing may log them from the handler.
    configureGoogle();
    stubGoogle();
    const lines: string[] = [];
    const app = buildApp({
      logDestination: {
        write(message: string): void {
          lines.push(message);
        },
      },
    });

    const attempt = await startSignIn(app);
    const code = "4/VERY-SECRET-AUTHORIZATION-CODE";
    const response = await completeCallback(app, attempt, { code });
    expect(response.statusCode).toBe(302);
    const sessionToken = sessionTokenFromHeaders(response.headers);

    // And the disconnect path, which handles decrypted tokens.
    await app.inject({
      method: "POST",
      url: "/auth/google/disconnect",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    const logOutput = lines.join("\n");
    // Sanity check that logging actually happened -- otherwise this test
    // would pass trivially on an app that logs nothing.
    expect(logOutput).toContain("/auth/google/callback");
    expect(logOutput).toContain("code=REDACTED");
    expect(logOutput).toContain("state=REDACTED");

    expect(logOutput).not.toContain(code);
    expect(logOutput).not.toContain("VERY-SECRET");
    expect(logOutput).not.toContain("ya29.test-access-token-value");
    expect(logOutput).not.toContain("1//test-refresh-token-value");
    expect(logOutput).not.toContain(attempt.verifier);
    expect(logOutput).not.toContain(attempt.state);
    expect(logOutput).not.toContain(sessionToken);
    expect(logOutput).not.toContain(TEST_CLIENT_SECRET);
    expect(logOutput).not.toContain(TEST_ENCRYPTION_KEY);
  });

  // ------------------------------------------------------------------
  // Ticket f044794. The unit tests in test/google-oauth.test.ts prove
  // describeOAuthError scrubs; these prove it at the three places the
  // scrubbed message is actually LOGGED (src/auth/routes.ts:486-490,
  // :510-515 and :843-848), through the real pino instance, because an
  // error message that is clean in a unit test and dirty in a log line is
  // the failure anyone would actually suffer.
  //
  // Every credential below is synthetic and shaped like the real thing; a
  // live value has reached this repository's object database four times
  // (see CLAUDE.md), so none is quoted from anywhere.
  // ------------------------------------------------------------------

  const LEAK_BAIT = {
    clientSecret: `GOCSPX-${"S".repeat(28)}`,
    authorizationCode: `4/0A${"C".repeat(70)}`,
    refreshToken: `1//0g${"R".repeat(100)}`,
  } as const;

  /** A credential has leaked if even 12 characters of it reach a log. */
  function expectAbsent(logOutput: string, needles: readonly string[]): void {
    for (const needle of needles) {
      expect(logOutput).not.toContain(needle);
      expect(logOutput).not.toContain(needle.slice(0, 12));
    }
  }

  it("keeps the client secret and the authorization code out of the log when the code exchange is refused", async () => {
    configureGoogle();
    process.env.GOOGLE_CLIENT_SECRET = LEAK_BAIT.clientSecret;
    // Google's error_description is free text chosen by the server. This is
    // the hostile version of it: our own credentials, handed straight back.
    stubGoogle({
      token: oauthErrorResponse(
        401,
        "invalid_client",
        `client_secret=${LEAK_BAIT.clientSecret} presented with code=${LEAK_BAIT.authorizationCode} is not valid`,
      ),
    });
    const lines: string[] = [];
    const app = buildApp({ logDestination: { write: (line) => lines.push(line) } });

    const attempt = await startSignIn(app);
    const response = await completeCallback(app, attempt, {
      code: LEAK_BAIT.authorizationCode,
    });
    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_failed");

    const logOutput = lines.join("\n");
    // Sanity: the handler really did log, so the assertions below are not
    // passing against an empty string.
    expect(logOutput).toContain("could not exchange the Google authorization code for tokens");
    expect(logOutput).toContain("invalid_client");
    expectAbsent(logOutput, [
      LEAK_BAIT.clientSecret,
      LEAK_BAIT.authorizationCode,
      attempt.verifier,
    ]);
  });

  it("keeps the refresh token out of the log when abandoning a grant cannot be revoked", async () => {
    // The sign-in gets as far as holding real tokens and then fails the
    // identity check, so routes.ts hands the grant back -- and that revoke
    // is refused, with the refresh token echoed in the refusal.
    configureGoogle();
    stubGoogle({
      token: () =>
        new Response(
          tokenResponseBody({
            refresh_token: LEAK_BAIT.refreshToken,
            id_token: makeIdToken({ email_verified: false }),
          }),
          { status: 200 },
        ),
      revoke: oauthErrorResponse(
        403,
        "forbidden",
        `token=${LEAK_BAIT.refreshToken} cannot be revoked by this client`,
      ),
    });
    const lines: string[] = [];
    const app = buildApp({ logDestination: { write: (line) => lines.push(line) } });

    const attempt = await startSignIn(app);
    const response = await completeCallback(app, attempt);
    expect(response.statusCode).toBe(302);

    const logOutput = lines.join("\n");
    expect(logOutput).toContain("could not revoke the Google grant for an abandoned sign-in");
    expectAbsent(logOutput, [LEAK_BAIT.refreshToken]);
  });

  it("keeps the refresh token out of the log when the disconnect revoke is refused", async () => {
    configureGoogle();
    stubGoogle({
      token: () =>
        new Response(tokenResponseBody({ refresh_token: LEAK_BAIT.refreshToken }), { status: 200 }),
    });
    const lines: string[] = [];
    const app = buildApp({ logDestination: { write: (line) => lines.push(line) } });
    const sessionToken = await signInWithGoogle(app);

    // Now make the revoke fail, echoing the token it was asked to revoke.
    stubGoogle({
      revoke: oauthErrorResponse(
        403,
        "forbidden",
        `token=${LEAK_BAIT.refreshToken} cannot be revoked by this client`,
      ),
    });
    const response = await app.inject({
      method: "POST",
      url: "/auth/google/disconnect",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ revokedAtGoogle: false });

    const logOutput = lines.join("\n");
    expect(logOutput).toContain("Google refused or could not be reached for a token revocation");
    expectAbsent(logOutput, [LEAK_BAIT.refreshToken]);
  });

  it("does not leak Google's rejection detail into the redirect it sends the browser", async () => {
    configureGoogle();
    stubGoogle({
      token: oauthErrorResponse(400, "invalid_grant", "Token has been expired or revoked."),
    });
    const app = buildApp({ logger: false });
    const attempt = await startSignIn(app);

    const response = await completeCallback(app, attempt);

    // The reason code is coarse on purpose: the detail belongs in the
    // server log, not in a URL that lands in browser history.
    expect(response.headers.location).toBe("http://localhost:5173/?error=sign_in_failed");
    expect(String(response.headers.location)).not.toContain("invalid_grant");
  });
});

// --------------------------------------------------------------------------
// Resume analysis at sign-in (ticket c025609). Analysis starts when the
// OAuth callback links the uploaded resume to the signed-in user -- never
// at the anonymous upload (see test/onboarding-resume.test.ts for that
// side). The Anthropic API is never called: a fake AnthropicMessagesClient
// is wrapped in the real createClaudeResumeAnalyzer, so the real request
// building and reply parsing run. `await app.close()` drains background
// analysis (createResumeAnalysisScheduler's onClose hook).
// --------------------------------------------------------------------------

const ANALYSIS_REPLY = {
  readable: true,
  suggested_titles: ["Software Engineer", "Backend Engineer"],
  federal_titles: ["IT Specialist"],
  summary: "Backend-heavy engineer: APIs, Postgres, queues and deploy tooling.",
};

function fakeAnthropicClient(reply: unknown | Error) {
  let calls = 0;
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create() {
          calls += 1;
          if (reply instanceof Error) throw reply;
          return {
            id: "msg_test",
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: JSON.stringify(reply), citations: null }],
            stop_reason: "end_turn",
            stop_sequence: null,
            stop_details: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          } as never;
        },
      },
    },
  };
  return { client, callCount: () => calls };
}

async function analysisColumns() {
  const result = await pool.query<{
    user_id: string | null;
    suggested_titles: unknown;
    parsed_summary: string | null;
  }>("SELECT user_id, suggested_titles, parsed_summary FROM resumes");
  return result.rows;
}

describe("resume analysis at sign-in (ticket c025609)", () => {
  it("makes exactly one Anthropic call when the callback links the resume, and stores titles + summary", async () => {
    configureGoogle();
    stubGoogle();
    const fake = fakeAnthropicClient(ANALYSIS_REPLY);
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const attempt = await startSignIn(app);
    // The upload alone (inside startSignIn) has not triggered anything.
    expect(fake.callCount()).toBe(0);

    const response = await completeCallback(app, attempt);
    expect(response.statusCode, response.body).toBe(302);
    await app.close();

    expect(fake.callCount()).toBe(1);
    const rows = await analysisColumns();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).not.toBeNull();
    // Current-field titles first, then the federal one (ticket 384f0d5).
    expect(rows[0].suggested_titles).toEqual([
      ...ANALYSIS_REPLY.suggested_titles,
      ...ANALYSIS_REPLY.federal_titles,
    ]);
    expect(rows[0].parsed_summary).toBe(ANALYSIS_REPLY.summary);
  });

  it("does not analyze again when the same callback is replayed (no second paid call)", async () => {
    configureGoogle();
    stubGoogle();
    const fake = fakeAnthropicClient(ANALYSIS_REPLY);
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const attempt = await startSignIn(app);
    await completeCallback(app, attempt);
    // Same cookies, same code/state, presented again -- whatever the
    // callback answers, the already-linked resume must not be re-analyzed.
    await completeCallback(app, attempt);
    await app.close();

    expect(fake.callCount()).toBe(1);
  });

  it("on an analysis failure: sign-in still completes normally and both columns stay null", async () => {
    configureGoogle();
    stubGoogle();
    const fake = fakeAnthropicClient(new Error("simulated API outage"));
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const sessionToken = await signInWithGoogle(app);
    const dashboard = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    await app.close();

    expect(dashboard.statusCode).toBe(200);
    expect(fake.callCount()).toBe(1);
    const rows = await analysisColumns();
    expect(rows).toHaveLength(1);
    expect(rows[0].suggested_titles).toBeNull();
    expect(rows[0].parsed_summary).toBeNull();
  });

  it("does not make the callback wait for analysis", async () => {
    configureGoogle();
    stubGoogle();
    let release: (outcome: ResumeAnalysisOutcome) => void = () => {};
    let started = false;
    const slowAnalyzer: ResumeAnalyzer = {
      analyze() {
        started = true;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    };
    const app = buildApp({ logger: false, resumeAnalyzer: slowAnalyzer });

    // Redirects to /preferences while analysis is still pending.
    await signInWithGoogle(app);
    await vi.waitFor(() => expect(started).toBe(true));
    expect((await analysisColumns())[0].suggested_titles).toBeNull();

    release({
      status: "analyzed",
      analysis: { suggestedTitles: ["Data Engineer"], summary: "Pipelines." },
    });
    await app.close();

    const rows = await analysisColumns();
    expect(rows[0].suggested_titles).toEqual(["Data Engineer"]);
    expect(rows[0].parsed_summary).toBe("Pipelines.");
  });

  it("makes no call when no resume gets linked (callback with no resume cookie)", async () => {
    configureGoogle();
    stubGoogle();
    const fake = fakeAnthropicClient(ANALYSIS_REPLY);
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const attempt = await startSignIn(app);
    const { [RESUME_TOKEN_COOKIE_NAME]: _dropped, ...withoutResume } = attempt.cookies;
    await completeCallback(app, { ...attempt, cookies: withoutResume });
    await app.close();

    expect(fake.callCount()).toBe(0);
  });

  it("never logs the resume's content, the suggested titles or the summary", async () => {
    configureGoogle();
    stubGoogle();
    const lines: string[] = [];
    const fake = fakeAnthropicClient(ANALYSIS_REPLY);
    const app = buildApp({
      logDestination: { write: (line) => lines.push(line) },
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    await signInWithGoogle(app);
    await app.close();

    const logged = lines.join("\n");
    expect(logged).toContain("resume analysis stored");
    expect(logged).not.toContain("Backend Engineer");
    expect(logged).not.toContain(ANALYSIS_REPLY.summary);
    expect(logged).not.toContain("fake resume bytes");
  });

  describe("GET /preferences/suggested-titles `pending` across the real first-time flow", () => {
    async function suggestions(app: ReturnType<typeof buildApp>, sessionToken: string) {
      const response = await app.inject({
        method: "GET",
        url: "/preferences/suggested-titles",
        cookies: { [SESSION_COOKIE_NAME]: sessionToken },
      });
      expect(response.statusCode).toBe(200);
      return response.json() as { suggestedTitles: string[]; pending: boolean };
    }

    it("reports pending while the just-started analysis runs, then the titles with pending:false", async () => {
      configureGoogle();
      stubGoogle();
      let release: (outcome: ResumeAnalysisOutcome) => void = () => {};
      const slowAnalyzer: ResumeAnalyzer = {
        analyze() {
          return new Promise((resolve) => {
            release = resolve;
          });
        },
      };
      const app = buildApp({ logger: false, resumeAnalyzer: slowAnalyzer });

      // Exactly what a first-time user's browser does: the callback
      // redirects to /preferences, which asks for suggestions right away.
      const sessionToken = await signInWithGoogle(app);
      expect(await suggestions(app, sessionToken)).toEqual({ suggestedTitles: [], pending: true });

      release({
        status: "analyzed",
        analysis: { suggestedTitles: ["Backend Engineer"], summary: "s" },
      });
      await vi.waitFor(async () => {
        expect(await suggestions(app, sessionToken)).toEqual({
          suggestedTitles: ["Backend Engineer"],
          pending: false,
        });
      });
      await app.close();
    });

    it("stops reporting pending once a failed analysis settles (answers [] with pending:false)", async () => {
      configureGoogle();
      stubGoogle();
      let fail: (err: Error) => void = () => {};
      const failingAnalyzer: ResumeAnalyzer = {
        analyze() {
          return new Promise((_resolve, reject) => {
            fail = reject;
          });
        },
      };
      const app = buildApp({ logger: false, resumeAnalyzer: failingAnalyzer });

      const sessionToken = await signInWithGoogle(app);
      expect((await suggestions(app, sessionToken)).pending).toBe(true);

      fail(new Error("simulated API outage"));
      await vi.waitFor(async () => {
        expect(await suggestions(app, sessionToken)).toEqual({
          suggestedTitles: [],
          pending: false,
        });
      });
      await app.close();
    });

    it("reports pending:false when analysis is disabled (no key): nothing is ever coming", async () => {
      configureGoogle();
      stubGoogle();
      const app = buildApp({ logger: false });

      const sessionToken = await signInWithGoogle(app);
      await vi.waitFor(async () => {
        expect(await suggestions(app, sessionToken)).toEqual({
          suggestedTitles: [],
          pending: false,
        });
      });
      await app.close();
    });
  });
});
