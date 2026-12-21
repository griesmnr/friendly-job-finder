import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_ENCRYPTION_KEY_ENV } from "../src/crypto/secrets.js";
import { closePool, getPool } from "../src/db/client.js";
import { createUser, readGoogleTokens, upsertGoogleOAuthToken } from "../src/db/queries.js";
import { GOOGLE_TOKEN_ENDPOINT } from "../src/integrations/google/config.js";
import {
  GmailApiError,
  createGmailClient,
  googleAccessTokenAuthorizer,
} from "../src/integrations/google/gmail/client.js";
import { GoogleReauthRequiredError } from "../src/integrations/google/oauth.js";
import { ALL_SCOPES_GRANTED, TEST_CLIENT_ID, TEST_CLIENT_SECRET } from "./helpers/google.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket d50845b: the amended 401 rule, END TO END.
//
// test/gmail-client.test.ts proves the client's own latch against a
// recording authorizer. This file proves the WHOLE CHAIN -- Gmail 401 ->
// getGoogleAccessToken(rejectedAccessToken) -> Google's token endpoint ->
// the stored row -> the retried Gmail request -- and the thing it counts is
// ACTUAL POSTs to Google's token endpoint, which is the only unfakeable
// measure of "at most one token exchange per Gmail operation".
//
// It needs a real Postgres for the same reason google-token-refresh.test.ts
// does: the bound is enforced by comparing the rejected token against the
// STORED one, and a fake repository would prove nothing about that
// comparison, including that the encrypted round trip works.
//
// Only `Date` is faked, deliberately -- see google-token-refresh.test.ts's
// beforeEach: faking setTimeout alongside a real Postgres socket stops pg's
// own connection timers from ever firing. The client's sleep is injected
// instead, so nothing in this file waits either.
//
// NO NETWORK: global fetch is stubbed. Any URL that is neither Gmail's API
// nor Google's token endpoint is recorded and answered 500.
// --------------------------------------------------------------------------

const pool = getPool();

const CONFIG = {
  clientId: TEST_CLIENT_ID,
  clientSecret: TEST_CLIENT_SECRET,
  redirectUri: "http://localhost:5173/api/auth/google/callback",
};

/** Distinctive and >= 12 chars, so a leak into a message is unmistakable. */
const SEEDED_ACCESS_TOKEN = "ya29.SEEDED-GMAIL-ACCESS-TOKEN";
const SEEDED_REFRESH_TOKEN = "1//SEEDED-GMAIL-REFRESH-TOKEN";
const REFRESHED_ACCESS_TOKEN = "ya29.REFRESHED-GMAIL-ACCESS-TOKEN";

const SECRET_SUBJECT = "CONFIDENTIAL-SUBJECT-LINE-VALUE";
const SECRET_SENDER = "Recruiting <confidential-sender@private-company.example>";

const TEST_ENCRYPTION_KEY = randomBytes(32).toString("base64");
let savedEncryptionKey: string | undefined;

const TOKEN_LIFETIME_SECONDS = 3599;
const T0 = new Date("2026-12-20T12:00:00.000Z");

let seedCounter = 0;

/** Creates a user with a Google grant whose access token is NOT near expiry,
 * so nothing but a 401 could cause an exchange. */
async function seedGrant(): Promise<string> {
  seedCounter += 1;
  const user = await createUser(`gmail-401-${seedCounter}@example.com`);
  await upsertGoogleOAuthToken({
    userId: user.id,
    googleSubject: `1000000000000000000${seedCounter}`,
    accessToken: SEEDED_ACCESS_TOKEN,
    refreshToken: SEEDED_REFRESH_TOKEN,
    accessTokenExpiresAt: new Date(T0.getTime() + TOKEN_LIFETIME_SECONDS * 1000),
    scope: ALL_SCOPES_GRANTED,
  });
  return user.id;
}

interface ChainStub {
  /** One entry per POST to Google's token endpoint. THE COUNT THAT MATTERS. */
  exchanges: URLSearchParams[];
  /** One entry per Gmail request: the bearer token it carried. */
  gmailAuthorizations: string[];
  /** Any other URL. Must stay empty. */
  otherCalls: string[];
}

interface ChainStubOptions {
  /** Gmail's answer, by zero-based Gmail-call index. */
  gmail: (index: number) => Response;
  /** The token endpoint's answer. Defaults to a fresh access token. */
  token?: (index: number) => Response;
}

function stubChain(options: ChainStubOptions): ChainStub {
  const stub: ChainStub = { exchanges: [], gmailAuthorizations: [], otherCalls: [] };

  vi.stubGlobal("fetch", async (input: string, init: RequestInit): Promise<Response> => {
    const raw = String(input);
    if (raw === GOOGLE_TOKEN_ENDPOINT) {
      const form = new URLSearchParams(String(init.body ?? ""));
      stub.exchanges.push(form);
      const index = stub.exchanges.length - 1;
      return options.token === undefined ? refreshResponse() : options.token(index);
    }
    if (raw.startsWith("https://gmail.googleapis.com/")) {
      const headers = (init.headers ?? {}) as Record<string, string>;
      stub.gmailAuthorizations.push(headers.authorization ?? "");
      return options.gmail(stub.gmailAuthorizations.length - 1);
    }
    stub.otherCalls.push(raw);
    return new Response("unexpected outbound request in a test", { status: 500 });
  });

  return stub;
}

/** A 200 refresh response (RFC 6749 §6 -- no id_token on a refresh). */
function refreshResponse(accessToken = REFRESHED_ACCESS_TOKEN): Response {
  return new Response(
    JSON.stringify({
      access_token: accessToken,
      expires_in: TOKEN_LIFETIME_SECONDS,
      scope: ALL_SCOPES_GRANTED,
      token_type: "Bearer",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Google's documented revoked/expired-refresh-token answer -- the ONLY
 * evidence that a grant is actually gone. */
function invalidGrantResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "invalid_grant",
      error_description: "Token has been expired or revoked.",
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

/** A Gmail 401 whose free-text field echoes our token and the mailbox back. */
function unauthorizedWithHostileBody(): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 401,
        status: "UNAUTHENTICATED",
        message: `Invalid credentials ${SEEDED_ACCESS_TOKEN} / ${SEEDED_REFRESH_TOKEN}; subject "${SECRET_SUBJECT}"; from ${SECRET_SENDER}`,
      },
    }),
    { status: 401, headers: { "content-type": "application/json" } },
  );
}

function listPage(ids: string[]): Response {
  return new Response(
    JSON.stringify({ messages: ids.map((id) => ({ id, threadId: `t-${id}` })) }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** A client wired to the REAL getGoogleAccessToken for this user. */
function clientFor(userId: string) {
  return createGmailClient({
    authorizer: googleAccessTokenAuthorizer({ userId, config: CONFIG }),
    minRequestIntervalMs: 0,
    // Injected rather than fake-timed: see this file's header.
    sleep: () => Promise.resolve(),
    random: () => 0,
  });
}

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

function captureConsole(): { calls: unknown[][]; text(): string } {
  const calls: unknown[][] = [];
  for (const method of CONSOLE_METHODS) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      calls.push(args);
    });
  }
  return {
    calls,
    text: () =>
      calls
        .map((args) =>
          args
            .map((value) =>
              value instanceof Error
                ? `${value.name}: ${value.message}\n${value.stack ?? ""}`
                : typeof value === "string"
                  ? value
                  : String(value),
            )
            .join(" "),
        )
        .join("\n"),
  };
}

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM google_oauth_tokens LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `gmail-token-401.test.ts needs a real, migrated Postgres (users and google_oauth_tokens). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. See test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  savedEncryptionKey = process.env[SECRET_ENCRYPTION_KEY_ENV];
  process.env[SECRET_ENCRYPTION_KEY_ENV] = TEST_ENCRYPTION_KEY;
  await truncateTestTables(pool, ["users", "google_oauth_tokens"]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (savedEncryptionKey === undefined) {
    delete process.env[SECRET_ENCRYPTION_KEY_ENV];
  } else {
    process.env[SECRET_ENCRYPTION_KEY_ENV] = savedEncryptionKey;
  }
});

afterAll(async () => {
  await closePool();
});

describe("401 -> one forced refresh -> one retry, against a real stored grant", () => {
  it("exchanges once, retries with the new token, and persists it", async () => {
    const userId = await seedGrant();
    const stub = stubChain({
      gmail: (index) => (index === 0 ? unauthorizedWithHostileBody() : listPage(["m1"])),
    });

    const page = await clientFor(userId).listMessageIds({ query: "q" });

    expect(page.messageIds).toEqual(["m1"]);
    // Exactly one exchange, and it was a refresh_token grant.
    expect(stub.exchanges).toHaveLength(1);
    expect(stub.exchanges[0].get("grant_type")).toBe("refresh_token");
    expect(stub.exchanges[0].get("refresh_token")).toBe(SEEDED_REFRESH_TOKEN);
    // The first request used the stored token, the retry the refreshed one.
    expect(stub.gmailAuthorizations).toEqual([
      `Bearer ${SEEDED_ACCESS_TOKEN}`,
      `Bearer ${REFRESHED_ACCESS_TOKEN}`,
    ]);
    // And the refreshed token was persisted, so the NEXT scan starts fresh.
    const stored = await readGoogleTokens(userId);
    expect(stored?.accessToken).toBe(REFRESHED_ACCESS_TOKEN);
    expect(stub.otherCalls).toEqual([]);
  });

  it("a persistent 401 produces EXACTLY ONE token exchange for the operation", async () => {
    // THE ACCEPTANCE CRITERION, measured where it cannot be faked: POSTs to
    // Google's token endpoint. A consumer that forced on every 401 would
    // show up here as two, or as one per page.
    const userId = await seedGrant();
    const stub = stubChain({ gmail: () => unauthorizedWithHostileBody() });

    const err = await clientFor(userId)
      .listMessageIds({ query: "q" })
      .catch((e: unknown) => e);

    expect(stub.exchanges).toHaveLength(1);
    expect(stub.gmailAuthorizations).toHaveLength(2);
    expect(err).toBeInstanceOf(GmailApiError);
    expect(err).not.toBeInstanceOf(GoogleReauthRequiredError);
    expect((err as GmailApiError).status).toBe(401);
  });

  it("a persistent 401 across many pages still exchanges only once", async () => {
    const userId = await seedGrant();
    const stub = stubChain({
      gmail: (index) => {
        if (index === 0) {
          return new Response(
            JSON.stringify({ messages: [{ id: "a1" }], nextPageToken: "page-2" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return unauthorizedWithHostileBody();
      },
    });

    await clientFor(userId)
      .listMessageIds({ query: "q", maxPages: 40 })
      .catch(() => undefined);

    expect(stub.exchanges).toHaveLength(1);
  });

  it("surfaces re-consent only when the exchange returns invalid_grant", async () => {
    const userId = await seedGrant();
    const stub = stubChain({
      gmail: () => unauthorizedWithHostileBody(),
      token: () => invalidGrantResponse(),
    });

    const err = await clientFor(userId)
      .listMessageIds({ query: "q" })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GoogleReauthRequiredError);
    expect((err as GoogleReauthRequiredError).requiresReauth).toBe(true);
    expect((err as GoogleReauthRequiredError).reason).toBe("invalid_grant");
    expect(stub.exchanges).toHaveLength(1);
    // The retry never happened: there was no token to retry with.
    expect(stub.gmailAuthorizations).toHaveLength(1);
  });

  it("a 401 BURST across concurrent operations still exchanges only once", async () => {
    // WHY `rejectedAccessToken` TAKES THE TOKEN VALUE AND NOT A BOOLEAN.
    // One revocation 401s every in-flight Gmail call at once, so the forced
    // refreshes arrive in a burst. With a boolean, every forced caller that
    // arrived after the first refresh landed would start another exchange and
    // a 401 storm would become a refresh storm. Comparing the rejected VALUE
    // against the stored one answers "has a refresh happened since the token
    // I used was issued?", so the rest of the burst takes the stored
    // replacement with no exchange.
    //
    // This holds whichever way the two interleave, which is why it is not a
    // timing-dependent test: a caller that arrives while the refresh is in
    // flight joins it through the library's single-flight map, and one that
    // arrives after it landed finds a stored token that is no longer the one
    // it is complaining about.
    const userId = await seedGrant();
    const stub = stubChain({
      gmail: (index) => (index < 2 ? unauthorizedWithHostileBody() : listPage(["m1"])),
    });
    const client = clientFor(userId);

    const results = await Promise.allSettled([
      client.listMessageIds({ query: "q" }),
      client.listMessageIds({ query: "q" }),
    ]);

    expect(stub.exchanges).toHaveLength(1);
    for (const result of results) {
      expect(result.status).toBe("fulfilled");
    }
  });

  it("keeps tokens and mailbox content out of every surface on the real chain", async () => {
    const captured = captureConsole();
    const userId = await seedGrant();
    stubChain({ gmail: () => unauthorizedWithHostileBody() });

    const err = await clientFor(userId)
      .listMessageIds({ query: "q" })
      .catch((e: unknown) => e);

    const error = err as Error;
    const surfaces: Record<string, string> = {
      message: error.message,
      stack: error.stack ?? "",
      "String(err)": String(error),
      console: captured.text(),
    };
    for (const needle of [
      SEEDED_ACCESS_TOKEN,
      SEEDED_REFRESH_TOKEN,
      REFRESHED_ACCESS_TOKEN,
      SECRET_SUBJECT,
      SECRET_SENDER,
    ]) {
      for (const [name, surface] of Object.entries(surfaces)) {
        expect(surface, `leaked into ${name}`).not.toContain(needle);
        expect(surface, `prefix leaked into ${name}`).not.toContain(needle.slice(0, 12));
      }
    }
    expect(captured.calls).toEqual([]);
  });
});

describe("the ordinary path does not exchange at all", () => {
  it("reuses a healthy stored token with no token-endpoint call", async () => {
    const userId = await seedGrant();
    const stub = stubChain({ gmail: () => listPage(["m1"]) });

    await clientFor(userId).listMessageIds({ query: "q" });

    expect(stub.exchanges).toEqual([]);
    expect(stub.gmailAuthorizations).toEqual([`Bearer ${SEEDED_ACCESS_TOKEN}`]);
  });
});
