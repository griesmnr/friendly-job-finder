import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { MAGIC_LINK_RATE_LIMIT_MAX, SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createMagicLinkToken, createSession, findUserByEmail } from "../src/db/queries.js";
import type { EmailMessage, EmailSender } from "../src/email/sender.js";

// --------------------------------------------------------------------------
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and same reasoning as test/db.test.ts's header (the thing
// worth testing is that the schema, the queries and the routes agree with
// each other). See that file for the setup steps if these fail to connect.
//
// Email is NEVER sent for real here: every test either injects a fake
// EmailSender or deliberately leaves the provider environment empty to
// exercise the not-configured path. The global fetch is never reached, and
// test/email-sender.test.ts covers the provider HTTP calls themselves with
// fetch stubbed.
// --------------------------------------------------------------------------

// Lazily-built pool (src/db/client.ts), asked for once here. Same note as
// test/db.test.ts: fine in a suite that cannot run without Postgres, not
// something production code should do.
const pool = getPool();

/**
 * Environment variables these tests own. Each test starts with all of them
 * UNSET: that is both the honest default for a fresh dev machine and what
 * makes the "email is not configured" test meaningful.
 */
const OWNED_ENV_KEYS = [
  "SENDGRID_API_KEY",
  "RESEND_API_KEY",
  "MAGIC_LINK_FROM_EMAIL",
  "WEB_APP_BASE_URL",
] as const;

let savedEnv: Partial<Record<(typeof OWNED_ENV_KEYS)[number], string | undefined>> = {};

interface FakeSender extends EmailSender {
  sent: EmailMessage[];
}

function fakeSender(): FakeSender {
  const sent: EmailMessage[] = [];
  return {
    provider: "resend",
    sent,
    async send(message: EmailMessage): Promise<void> {
      sent.push(message);
    },
  };
}

function failingSender(): EmailSender {
  return {
    provider: "sendgrid",
    async send(): Promise<void> {
      throw new Error("provider exploded");
    },
  };
}

/** Pulls the token back out of the link the user would have clicked. */
function tokenFromEmail(message: EmailMessage): string {
  const match = message.text.match(/[?&]token=([^\s&]+)/);
  if (match === null) {
    throw new Error(`no token in the sign-in email:\n${message.text}`);
  }
  return decodeURIComponent(match[1]);
}

function setCookieHeader(headers: Record<string, unknown>): string | undefined {
  const raw = headers["set-cookie"];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join("\n") : String(raw);
}

/** Reads the session token out of a Set-Cookie header. */
function sessionTokenFromHeaders(headers: Record<string, unknown>): string {
  const header = setCookieHeader(headers);
  if (header === undefined) {
    throw new Error("no Set-Cookie header on the response");
  }
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;\\s]+)`));
  if (match === null) {
    throw new Error(`no ${SESSION_COOKIE_NAME} cookie in: ${header}`);
  }
  return decodeURIComponent(match[1]);
}

/** Requests a link and returns the raw token that was emailed. */
async function requestMagicLink(
  app: ReturnType<typeof buildApp>,
  sender: FakeSender,
  email: string,
): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/auth/magic-link",
    payload: { email },
  });
  expect(response.statusCode).toBe(202);
  return tokenFromEmail(sender.sent[sender.sent.length - 1]);
}

/**
 * Submits the confirmation form the way a browser would: an
 * application/x-www-form-urlencoded POST with the token in a hidden field.
 * This -- not the GET -- is what actually spends the token.
 */
async function confirmSignIn(app: ReturnType<typeof buildApp>, token: string) {
  return app.inject({
    method: "POST",
    url: "/auth/verify",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: `token=${encodeURIComponent(token)}`,
  });
}

/** Whether the token is still unspent, read straight from the table. */
async function tokenIsUnspent(token: string): Promise<boolean> {
  const rows = await pool.query<{ consumed_at: Date | null }>(
    "SELECT consumed_at FROM magic_link_tokens WHERE token_hash = $1",
    [hashToken(token)],
  );
  return rows.rows.length === 1 && rows.rows[0].consumed_at === null;
}

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM magic_link_tokens LIMIT 0");
    await pool.query("SELECT 1 FROM sessions LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `auth.test.ts needs a real, migrated Postgres (magic_link_tokens and sessions tables). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  savedEnv = {};
  for (const key of OWNED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  await pool.query(
    "TRUNCATE users, applications, status_events, magic_link_tokens, sessions RESTART IDENTITY CASCADE",
  );
});

afterEach(() => {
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

describe("POST /auth/magic-link", () => {
  it("creates the user, stores only a hash of the token, and emails a link built from WEB_APP_BASE_URL", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    const response = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: "nicole@example.com" },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: "sent" });

    const user = await findUserByEmail("nicole@example.com");
    expect(user).not.toBeNull();

    // Exactly one email, to that address, pointing at the WEB app's origin
    // (.env.example's documented default when WEB_APP_BASE_URL is unset)
    // through the /api proxy prefix -- not at the API's own origin.
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0].to).toBe("nicole@example.com");
    const rawToken = tokenFromEmail(sender.sent[0]);
    expect(sender.sent[0].text).toContain(
      `http://localhost:5173/api/auth/verify?token=${rawToken}`,
    );
    expect(sender.sent[0].html).toContain("http://localhost:5173/api/auth/verify?token=");

    // One token row, holding the SHA-256 digest and not the token.
    const rows = await pool.query("SELECT * FROM magic_link_tokens");
    expect(rows.rows).toHaveLength(1);
    const row = rows.rows[0] as {
      user_id: string;
      token_hash: string;
      expires_at: Date;
      consumed_at: Date | null;
    };
    expect(row.user_id).toBe(user?.id);
    expect(row.token_hash).toBe(hashToken(rawToken));
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.token_hash).not.toBe(rawToken);
    expect(row.consumed_at).toBeNull();

    // Nothing anywhere in the row contains the raw token -- not just the
    // hash column. This is the acceptance criterion stated directly.
    expect(JSON.stringify(rows.rows)).not.toContain(rawToken);

    // Expiry is in the future and inside the documented 20-minute window.
    const ttlMs = row.expires_at.getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(18 * 60 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(20 * 60 * 1000);
  });

  it("treats the address case-insensitively instead of creating a second account", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    const first = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: "Nicole@Example.com" },
    });
    const second = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: "nicole@example.com" },
    });

    // The second request must not blow up on users.email's unique
    // constraint -- the sign-in path is the second insert path into users,
    // so it has to normalise the way createUser does.
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);

    const users = await pool.query("SELECT id, email FROM users");
    expect(users.rows).toHaveLength(1);
    expect((users.rows[0] as { email: string }).email).toBe("nicole@example.com");
    // Mail goes to the normalised address.
    expect(sender.sent.map((message) => message.to)).toEqual([
      "nicole@example.com",
      "nicole@example.com",
    ]);
  });

  it("rejects a malformed address with 400 and creates no user", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    for (const email of ["not-an-email", "two@@at.com", "no@domain", "spaced out@example.com"]) {
      const response = await app.inject({
        method: "POST",
        url: "/auth/magic-link",
        payload: { email },
      });
      expect(response.statusCode, email).toBe(400);
    }

    expect(sender.sent).toHaveLength(0);
    const users = await pool.query("SELECT id FROM users");
    expect(users.rows).toHaveLength(0);
  });

  it("rejects a body with no email, or the wrong type of email, with 400", async () => {
    const app = buildApp({ logger: false, emailSender: fakeSender() });

    for (const payload of [
      {},
      { email: null },
      { email: 42 },
      { email: {} },
      { email: ["a@b.com", "c@d.com"] },
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/auth/magic-link",
        payload,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }

    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
  });

  it("accepts a one-element array as the address it coerces to, and nothing stranger", async () => {
    // Documenting a real framework behaviour rather than pretending it
    // isn't there: Fastify's Ajv defaults to coerceTypes: 'array', so
    // {"email": ["a@b.com"]} arrives at the handler as the string
    // "a@b.com". That is harmless -- it still has to pass the address check
    // and the link still goes to that address -- but it is worth a test so
    // the behaviour is noticed if the default ever changes.
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    const response = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: ["nicole@example.com"] },
    });

    expect(response.statusCode).toBe(202);
    expect(sender.sent[0].to).toBe("nicole@example.com");
  });

  it("drops an unexpected body field instead of letting it reach the handler", async () => {
    // additionalProperties: false plus Fastify's default removeAdditional
    // STRIPS unknown fields rather than 400ing on them (see the schema's
    // comment in src/auth/routes.ts). The guarantee being pinned here is
    // that the extra field cannot influence anything -- in particular that
    // a client cannot smuggle in a user id and have a link minted for
    // someone else's account.
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const other = await pool.query<{ id: string }>(
      "INSERT INTO users (email) VALUES ('victim@example.com') RETURNING id",
    );

    const response = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: "attacker@example.com", userId: other.rows[0].id },
    });

    expect(response.statusCode).toBe(202);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0].to).toBe("attacker@example.com");
    const attacker = await findUserByEmail("attacker@example.com");
    const tokens = await pool.query<{ user_id: string }>("SELECT user_id FROM magic_link_tokens");
    expect(tokens.rows).toHaveLength(1);
    expect(tokens.rows[0].user_id).toBe(attacker?.id);
    expect(tokens.rows[0].user_id).not.toBe(other.rows[0].id);
  });

  it("invalidates an earlier outstanding link when a new one is requested", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    const firstToken = await requestMagicLink(app, sender, "nicole@example.com");
    const secondToken = await requestMagicLink(app, sender, "nicole@example.com");
    expect(secondToken).not.toBe(firstToken);

    // The stale link fails at both steps: its confirmation page is not even
    // offered, and submitting it anyway is refused.
    const stalePage = await app.inject({
      method: "GET",
      url: `/auth/verify?token=${encodeURIComponent(firstToken)}`,
    });
    expect(stalePage.statusCode).toBe(302);
    expect(stalePage.headers.location).toBe("http://localhost:5173/?error=invalid_link");
    expect(setCookieHeader(stalePage.headers)).toBeUndefined();

    const staleConfirm = await confirmSignIn(app, firstToken);
    expect(staleConfirm.statusCode).toBe(303);
    expect(staleConfirm.headers.location).toBe("http://localhost:5173/?error=invalid_link");
    expect(setCookieHeader(staleConfirm.headers)).toBeUndefined();

    const fresh = await confirmSignIn(app, secondToken);
    expect(fresh.statusCode).toBe(303);
    expect(fresh.headers.location).toBe("http://localhost:5173/dashboard");
  });

  it("fails lazily and clearly when neither SENDGRID_API_KEY nor RESEND_API_KEY is set, without taking the server down", async () => {
    // No emailSender injected, so the route goes through the real, lazy
    // resolveEmailSender(). Both provider keys are unset (see beforeEach).
    const app = buildApp({ logger: false });

    // buildApp() itself must not have thrown, and unrelated routes must
    // still work -- the whole point of the lazy contract.
    const healthBefore = await app.inject({ method: "GET", url: "/health" });
    expect(healthBefore.statusCode).toBe(200);

    const response = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: "nicole@example.com" },
    });

    expect(response.statusCode).toBe(500);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("email_not_configured");
    // The message has to actually say what to set, naming both keys.
    expect(body.message).toContain("SENDGRID_API_KEY");
    expect(body.message).toContain("RESEND_API_KEY");

    // The server is still up and serving afterwards.
    const healthAfter = await app.inject({ method: "GET", url: "/health" });
    expect(healthAfter.statusCode).toBe(200);

    // Nothing was written: no user row for an address we cannot mail, and
    // no token row either.
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
    expect((await pool.query("SELECT id FROM magic_link_tokens")).rows).toHaveLength(0);
  });

  it("fails lazily and clearly when a provider key is set but MAGIC_LINK_FROM_EMAIL is not", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: "nicole@example.com" },
    });

    expect(response.statusCode).toBe(500);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("email_not_configured");
    expect(body.message).toContain("MAGIC_LINK_FROM_EMAIL");
    expect((await pool.query("SELECT id FROM users")).rows).toHaveLength(0);
  });

  it("answers 502 when the provider rejects the send", async () => {
    const app = buildApp({ logger: false, emailSender: failingSender() });

    const response = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      payload: { email: "nicole@example.com" },
    });

    expect(response.statusCode).toBe(502);
    expect((response.json() as { error: string }).error).toBe("email_send_failed");
  });
});

describe("POST /auth/magic-link rate limiting", () => {
  /**
   * Fires one request too many from a single simulated source IP and
   * returns both the responses and the sender's log, so each test below
   * can assert on whichever part it cares about.
   */
  async function hammer(
    app: ReturnType<typeof buildApp>,
    sender: FakeSender,
    remoteAddress: string,
    count: number,
  ) {
    const responses = [];
    for (let i = 0; i < count; i++) {
      responses.push(
        await app.inject({
          method: "POST",
          url: "/auth/magic-link",
          remoteAddress,
          payload: { email: "nicole@example.com" },
        }),
      );
    }
    return { responses, sentCount: sender.sent.length };
  }

  it("rate-limits rapid repeated requests from the same source instead of emailing every one of them", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    // One more than the configured max, all from the same simulated IP and
    // in quick succession -- exactly the "automated client hammering the
    // route" scenario the limiter exists for.
    const { responses, sentCount } = await hammer(
      app,
      sender,
      "203.0.113.5",
      MAGIC_LINK_RATE_LIMIT_MAX + 1,
    );

    const allowed = responses.filter((response) => response.statusCode === 202);
    const limited = responses.filter((response) => response.statusCode === 429);
    expect(allowed).toHaveLength(MAGIC_LINK_RATE_LIMIT_MAX);
    expect(limited).toHaveLength(1);

    // The request that got a 429 never reached the handler: no corresponding
    // (mocked) email went out for it. A real, unmocked send would have cost
    // real provider quota -- this is the property the ticket exists for.
    expect(sentCount).toBe(MAGIC_LINK_RATE_LIMIT_MAX);

    // The 429 body says only "too many requests" -- nothing about IP,
    // email, or whether an account exists, and no more than the normal 202
    // already reveals (which is nothing).
    const limitedBody = limited[0].json() as { error: string; message: string };
    expect(limitedBody.error).toBe("rate_limited");
    expect(limitedBody.message).not.toMatch(/exist|account|registered|ip address/i);
    expect(JSON.stringify(limitedBody)).not.toContain("nicole@example.com");
    expect(JSON.stringify(limitedBody)).not.toContain("203.0.113.5");
  });

  it("leaves normal usage -- a few requests under the limit -- unaffected", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    // Comfortably below the limit: one deliberate request plus a couple of
    // spaced-out retries, the way a real user actually behaves.
    const under = Math.min(3, MAGIC_LINK_RATE_LIMIT_MAX - 1);
    const { responses, sentCount } = await hammer(app, sender, "198.51.100.9", under);

    expect(responses.every((response) => response.statusCode === 202)).toBe(true);
    expect(sentCount).toBe(under);
  });

  it("tracks the limit per source IP, so one exhausted client does not block another", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });

    const attacker = await hammer(app, sender, "203.0.113.77", MAGIC_LINK_RATE_LIMIT_MAX + 1);
    expect(attacker.responses.at(-1)?.statusCode).toBe(429);

    // A different source, right after, is unaffected by the first one's
    // exhausted bucket.
    const legitimate = await app.inject({
      method: "POST",
      url: "/auth/magic-link",
      remoteAddress: "198.51.100.42",
      payload: { email: "someoneelse@example.com" },
    });
    expect(legitimate.statusCode).toBe(202);
  });

  it("leaves other routes alone -- the limiter is scoped to this route, not global", async () => {
    // @fastify/rate-limit is registered app-wide with `global: false` (see
    // src/app.ts) so that it does nothing unless a route opts in via
    // `config.rateLimit`, which only POST /auth/magic-link does today.
    // Nothing protects that scoping from regressing -- a future change to
    // `global: true`, or a global `max`/`timeWindow` added to the plugin's
    // own registration options, would silently start throttling every
    // OTHER route registered inside the same app.register(async (instance)
    // => {...}) wrapper as /auth/magic-link (see app.ts) -- i.e. the rest
    // of this file's routes: /auth/session, /auth/sign-out, /auth/verify.
    // It would NOT reach /health, /applications, or /onboarding/resume,
    // which sit directly on the root app, registered before that wrapper
    // ever boots, and so are structurally unreachable by the plugin's
    // onRoute hook regardless of its config (the exact avvio-ordering trap
    // documented at the registerApplicationRoutes(app) call site).
    //
    // GET /auth/session is picked deliberately: it IS inside that wrapper
    // (so this test actually exercises the plugin's global reach, unlike
    // asserting on a root route, which would pass unconditionally) and it
    // needs no setup to call repeatedly -- an unauthenticated request just
    // answers 401 every time.
    const app = buildApp({ logger: false, emailSender: fakeSender() });

    const responses = [];
    for (let i = 0; i < MAGIC_LINK_RATE_LIMIT_MAX + 5; i++) {
      responses.push(
        await app.inject({
          method: "GET",
          url: "/auth/session",
          remoteAddress: "203.0.113.200",
        }),
      );
    }

    expect(responses.every((response) => response.statusCode === 401)).toBe(true);
    expect(responses.some((response) => response.statusCode === 429)).toBe(false);
  });
});

describe("GET /auth/verify (confirmation page)", () => {
  it("does NOT consume the token -- an automated prefetch of the link leaves it usable", async () => {
    // The scenario this exists for: Microsoft Defender Safe Links, Google's
    // link scanner and most mail security gateways fetch every URL in a
    // message before the recipient touches it. If that GET spent the token,
    // sign-in would be broken for everyone on a managed mail tenant.
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    // Several GETs, as a scanner and then the user's own browser would do.
    for (let i = 0; i < 3; i++) {
      const page = await app.inject({
        method: "GET",
        url: `/auth/verify?token=${encodeURIComponent(token)}`,
      });
      expect(page.statusCode).toBe(200);
      // No session is established by a GET, at all.
      expect(setCookieHeader(page.headers)).toBeUndefined();
    }

    expect(await tokenIsUnspent(token)).toBe(true);
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(0);

    // Only the form submission signs in -- and only then is it spent.
    const confirmed = await confirmSignIn(app, token);
    expect(confirmed.statusCode).toBe(303);
    expect(confirmed.headers.location).toBe("http://localhost:5173/dashboard");
    expect(await tokenIsUnspent(token)).toBe(false);
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(1);
  });

  it("renders a no-JavaScript form that POSTs the token back, with the token HTML-escaped", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const response = await app.inject({
      method: "GET",
      url: `/auth/verify?token=${encodeURIComponent(token)}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    // A page carrying a live token must not be cached anywhere.
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");

    const html = response.body;
    expect(html).toContain('method="post"');
    expect(html).toContain('action="http://localhost:5173/api/auth/verify"');
    expect(html).toContain(`name="token" value="${token}"`);
    expect(html).toContain('type="submit"');
    // A scanner will not press a button; it also must find nothing that
    // runs or fetches on its own.
    expect(html).not.toContain("<script");
    expect(html).not.toContain("javascript:");
  });

  it("escapes a hostile token instead of reflecting it into the page", async () => {
    // Unreachable today (the page only renders for a token that is
    // currently valid, and valid tokens are base64url) -- escaped anyway,
    // because "currently unreachable" is not a security property.
    const app = buildApp({ logger: false, emailSender: fakeSender() });
    const user = await pool.query<{ id: string }>(
      "INSERT INTO users (email) VALUES ('xss@example.com') RETURNING id",
    );
    const token = '"><script>alert(1)</script>';
    await createMagicLinkToken({
      userId: user.rows[0].id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const response = await app.inject({
      method: "GET",
      url: `/auth/verify?token=${encodeURIComponent(token)}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("<script>alert(1)</script>");
    expect(response.body).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("redirects an unknown, expired or already-spent token away without rendering a form", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");
    await confirmSignIn(app, token);

    const spent = await app.inject({
      method: "GET",
      url: `/auth/verify?token=${encodeURIComponent(token)}`,
    });
    const unknown = await app.inject({ method: "GET", url: "/auth/verify?token=nope" });
    const missing = await app.inject({ method: "GET", url: "/auth/verify" });
    const empty = await app.inject({ method: "GET", url: "/auth/verify?token=" });

    for (const response of [spent, unknown, missing, empty]) {
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe("http://localhost:5173/?error=invalid_link");
      expect(response.body).not.toContain("Confirm sign-in");
    }
  });
});

describe("POST /auth/verify", () => {
  it("signs the user in: redirects to the dashboard and sets an HttpOnly, SameSite=Lax session cookie", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const response = await confirmSignIn(app, token);

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("http://localhost:5173/dashboard");

    const header = setCookieHeader(response.headers) ?? "";
    expect(header).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/");
    expect(header).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    // WEB_APP_BASE_URL is plain http here (the dev default), so Secure must
    // be off or the browser would refuse to store the cookie at all.
    expect(header).not.toContain("Secure");
  });

  it("marks the cookie Secure when the web app is served over https", async () => {
    process.env.WEB_APP_BASE_URL = "https://jobs.example.com";
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const response = await confirmSignIn(app, token);

    expect(response.headers.location).toBe("https://jobs.example.com/dashboard");
    expect(setCookieHeader(response.headers) ?? "").toContain("Secure");
    expect(sender.sent[0].text).toContain("https://jobs.example.com/api/auth/verify?token=");
  });

  it("stores only a hash of the session token", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const response = await confirmSignIn(app, token);
    const sessionToken = sessionTokenFromHeaders(response.headers);

    const rows = await pool.query("SELECT * FROM sessions");
    expect(rows.rows).toHaveLength(1);
    expect((rows.rows[0] as { token_hash: string }).token_hash).toBe(hashToken(sessionToken));
    expect(JSON.stringify(rows.rows)).not.toContain(sessionToken);
  });

  it("verifies exactly once: a second use of the same token fails and issues no second session", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const first = await confirmSignIn(app, token);
    expect(first.statusCode).toBe(303);
    expect(first.headers.location).toBe("http://localhost:5173/dashboard");
    const sessionToken = sessionTokenFromHeaders(first.headers);

    const second = await confirmSignIn(app, token);
    expect(second.statusCode).toBe(303);
    expect(second.headers.location).toBe("http://localhost:5173/?error=invalid_link");
    expect(setCookieHeader(second.headers)).toBeUndefined();

    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(1);

    // And the session the first (legitimate) use established is untouched.
    const session = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(session.statusCode).toBe(200);
  });

  it("refuses two concurrent uses of the same token -- only one wins", async () => {
    // The single-use guarantee has to hold when the check and the spend
    // interleave, not just when they are sequential: a read-then-write
    // implementation passes the test above and fails this one.
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const results = await Promise.all(Array.from({ length: 5 }, () => confirmSignIn(app, token)));

    const signedIn = results.filter(
      (result) => result.headers.location === "http://localhost:5173/dashboard",
    );
    expect(signedIn).toHaveLength(1);
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(1);
  });

  it("rejects an expired token", async () => {
    const app = buildApp({ logger: false, emailSender: fakeSender() });
    const user = await pool.query<{ id: string }>(
      "INSERT INTO users (email) VALUES ('expired@example.com') RETURNING id",
    );

    // Written directly so the row is already past its expiry -- the point
    // is the expiry check, not how the clock got there.
    const token = "a-known-raw-token-for-the-expiry-test";
    await createMagicLinkToken({
      userId: user.rows[0].id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() - 1000),
    });

    const response = await confirmSignIn(app, token);

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("http://localhost:5173/?error=invalid_link");
    expect(setCookieHeader(response.headers)).toBeUndefined();
    expect((await pool.query("SELECT id FROM sessions")).rows).toHaveLength(0);
  });

  it("rejects an unknown, missing or empty token with the same response as every other failure", async () => {
    const app = buildApp({ logger: false, emailSender: fakeSender() });

    const unknown = await confirmSignIn(app, "nope");
    const empty = await confirmSignIn(app, "");
    const noField = await app.inject({
      method: "POST",
      url: "/auth/verify",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "",
    });

    for (const response of [unknown, empty, noField]) {
      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toBe("http://localhost:5173/?error=invalid_link");
      expect(setCookieHeader(response.headers)).toBeUndefined();
    }
  });

  it("accepts a JSON body too, so the web app can confirm without a form post", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const response = await app.inject({
      method: "POST",
      url: "/auth/verify",
      payload: { token },
    });

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("http://localhost:5173/dashboard");
  });

  it("refuses a cross-site form submission (login CSRF) without consuming the token", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");

    const response = await app.inject({
      method: "POST",
      url: "/auth/verify",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-site": "cross-site",
      },
      payload: `token=${encodeURIComponent(token)}`,
    });

    expect(response.statusCode).toBe(403);
    expect(setCookieHeader(response.headers)).toBeUndefined();
    // Refused before the consume, so a blocked attempt does not burn the
    // user's link.
    expect(await tokenIsUnspent(token)).toBe(true);

    // Same-origin submission still works.
    const sameOrigin = await app.inject({
      method: "POST",
      url: "/auth/verify",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-site": "same-origin",
      },
      payload: `token=${encodeURIComponent(token)}`,
    });
    expect(sameOrigin.statusCode).toBe(303);
    expect(sameOrigin.headers.location).toBe("http://localhost:5173/dashboard");
  });
});

describe("requireSession", () => {
  it("rejects a request with no session cookie", async () => {
    const app = buildApp({ logger: false, emailSender: fakeSender() });

    const response = await app.inject({ method: "GET", url: "/auth/session" });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("rejects a request with a bogus session cookie, indistinguishably from having none", async () => {
    const app = buildApp({ logger: false, emailSender: fakeSender() });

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

  it("accepts an authenticated request and exposes the signed-in user", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");
    const verify = await confirmSignIn(app, token);
    const sessionToken = sessionTokenFromHeaders(verify.headers);

    const response = await app.inject({
      method: "GET",
      url: "/auth/session",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });

    expect(response.statusCode).toBe(200);
    const user = await findUserByEmail("nicole@example.com");
    expect(response.json()).toEqual({ user: { id: user?.id, email: "nicole@example.com" } });
  });

  it("rejects an expired session", async () => {
    const app = buildApp({ logger: false, emailSender: fakeSender() });
    const user = await pool.query<{ id: string }>(
      "INSERT INTO users (email) VALUES ('stale@example.com') RETURNING id",
    );
    const sessionToken = "a-known-raw-session-token-for-the-expiry-test";
    await createSession({
      userId: user.rows[0].id,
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
  it("revokes the session server-side and clears the cookie", async () => {
    const sender = fakeSender();
    const app = buildApp({ logger: false, emailSender: sender });
    const token = await requestMagicLink(app, sender, "nicole@example.com");
    const verify = await confirmSignIn(app, token);
    const sessionToken = sessionTokenFromHeaders(verify.headers);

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
  });

  it("succeeds when there is no session to sign out of", async () => {
    const app = buildApp({ logger: false, emailSender: fakeSender() });

    const response = await app.inject({ method: "POST", url: "/auth/sign-out" });

    expect(response.statusCode).toBe(204);
  });
});

describe("logging", () => {
  it("never writes a raw magic-link token to a log line", async () => {
    // A magic-link token has to travel in a URL, and Fastify logs req.url
    // verbatim by default -- so without the redacting serializer in
    // buildApp(), every sign-in would print a live credential to stdout.
    const lines: string[] = [];
    const sender = fakeSender();
    const app = buildApp({
      logDestination: {
        write(message: string): void {
          lines.push(message);
        },
      },
      emailSender: sender,
    });

    const token = await requestMagicLink(app, sender, "nicole@example.com");
    // Both steps of the flow: the GET carries the token in its URL (the
    // leak this guards), the POST carries it in a body (never logged).
    await app.inject({ method: "GET", url: `/auth/verify?token=${encodeURIComponent(token)}` });
    const confirmed = await confirmSignIn(app, token);
    expect(confirmed.statusCode).toBe(303);

    const logOutput = lines.join("\n");
    // Sanity check that logging actually happened -- otherwise this test
    // would pass trivially on an app that logs nothing.
    expect(logOutput).toContain("/auth/verify");
    expect(logOutput).toContain("token=REDACTED");
    expect(logOutput).not.toContain(token);
  });
});
