import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_ENCRYPTION_KEY_ENV } from "../src/crypto/secrets.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createUser,
  deleteGoogleOAuthToken,
  findGoogleConnection,
  readGoogleTokens,
  updateGoogleAccessToken,
  upsertGoogleOAuthToken,
} from "../src/db/queries.js";
import { getGoogleAccessToken } from "../src/integrations/google/access-token.js";
import { GOOGLE_TOKEN_ENDPOINT } from "../src/integrations/google/config.js";
import { GoogleOAuthError, GoogleReauthRequiredError } from "../src/integrations/google/oauth.js";
import { ALL_SCOPES_GRANTED, TEST_CLIENT_ID, TEST_CLIENT_SECRET } from "./helpers/google.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket fe288d1: the CACHING, PERSISTENCE and CONCURRENCY half of Google
// access-token refresh. The protocol half (what gets POSTed, and which
// failures mean what) is in test/google-oauth.test.ts and needs no database.
//
// Against a REAL Postgres, like test/db.test.ts and test/auth.test.ts (see
// db.test.ts's header for the setup this needs), because the things worth
// proving here are all about the stored row: that an unexpired token is
// reused without a write, that a refreshed one is persisted with its new
// expiry, that two concurrent callers do not both write, and that a failed
// refresh leaves the stored grant exactly as it found it. A fake repository
// would prove none of that, including that the encrypted round trip works.
//
// NO NETWORK: global fetch is stubbed in every test here. An unexpected
// outbound URL is recorded and answered 500 so it fails visibly.
// --------------------------------------------------------------------------

const pool = getPool();

const CONFIG = {
  clientId: TEST_CLIENT_ID,
  clientSecret: TEST_CLIENT_SECRET,
  redirectUri: "http://localhost:5173/api/auth/google/callback",
};

/** Distinctive and >= 12 chars, so any leak into a message is unmistakable. */
const SEEDED_ACCESS_TOKEN = "ya29.SEEDED-ACCESS-TOKEN-VALUE";
const SEEDED_REFRESH_TOKEN = "1//SEEDED-REFRESH-TOKEN-VALUE";

const TEST_ENCRYPTION_KEY = randomBytes(32).toString("base64");
let savedEncryptionKey: string | undefined;

/** An hour, which is what Google actually issues. */
const TOKEN_LIFETIME_SECONDS = 3599;

/** A fixed, arbitrary "now" for the fake clock. */
const T0 = new Date("2026-12-20T12:00:00.000Z");

interface SeedOptions {
  /** Where the seeded access token's expiry sits relative to the fake clock. */
  expiresAt?: Date | null;
  refreshToken?: string | null;
  accessToken?: string;
}

let seedCounter = 0;

/** Creates a user with a Google grant and returns the user id. */
async function seedGrant(options: SeedOptions = {}): Promise<string> {
  seedCounter += 1;
  const user = await createUser(`refresh-${seedCounter}@example.com`);
  await upsertGoogleOAuthToken({
    userId: user.id,
    googleSubject: `1000000000000000000${seedCounter}`,
    accessToken: options.accessToken ?? SEEDED_ACCESS_TOKEN,
    refreshToken: options.refreshToken === undefined ? SEEDED_REFRESH_TOKEN : options.refreshToken,
    accessTokenExpiresAt:
      options.expiresAt === undefined
        ? new Date(T0.getTime() + TOKEN_LIFETIME_SECONDS * 1000)
        : options.expiresAt,
    scope: ALL_SCOPES_GRANTED,
  });
  return user.id;
}

interface TokenEndpointStub {
  /** One entry per POST to Google's token endpoint. */
  calls: URLSearchParams[];
  /** Any other URL the code tried to reach. Must stay empty. */
  otherCalls: string[];
}

/**
 * Stubs the token endpoint with a handler that may be async -- which the
 * shared helper's `() => Response` cannot be, and which the
 * "disconnected mid-refresh" test needs in order to run a DELETE while the
 * exchange is in flight.
 */
function stubTokenEndpoint(
  handler: (form: URLSearchParams, callIndex: number) => Promise<Response> | Response,
): TokenEndpointStub {
  const stub: TokenEndpointStub = { calls: [], otherCalls: [] };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit): Promise<Response> => {
    if (url !== GOOGLE_TOKEN_ENDPOINT) {
      stub.otherCalls.push(url);
      return new Response("unexpected outbound request in a test", { status: 500 });
    }
    const form = new URLSearchParams(String(init?.body ?? ""));
    stub.calls.push(form);
    return await handler(form, stub.calls.length - 1);
  });
  return stub;
}

/** A 200 refresh response (RFC 6749 §6 -- no id_token). */
function refreshResponse(accessToken: string, overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      access_token: accessToken,
      expires_in: TOKEN_LIFETIME_SECONDS,
      scope: ALL_SCOPES_GRANTED,
      token_type: "Bearer",
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Google's documented revoked/expired-refresh-token answer. */
function invalidGrantResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "invalid_grant",
      error_description: "Token has been expired or revoked.",
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Parks the token endpoint so a refresh can be held mid-flight.
 *
 * THIS IS WHY THE CONCURRENCY TESTS BELOW ARE TRUSTWORTHY, and it was not
 * optional: the obvious version of those tests -- fire two calls with
 * Promise.all and count the exchanges -- PASSES WITH THE GUARD REMOVED,
 * because the second caller's database read often needs a new pool
 * connection and the handshake takes longer than the first caller's whole
 * read-exchange-write cycle on an already-warm one. It then reads the
 * already-refreshed row and never exchanges. A race test that depends on
 * connection warm-up to fail is a race test that proves nothing, and this
 * one was measured doing exactly that (one exchange, test green, guard
 * gone).
 *
 * Holding the first exchange at the network step removes the timing
 * entirely: the stored row is still stale, by construction, at the moment
 * every later caller reads it. With the guard they join the in-flight
 * refresh and exactly one exchange happens; without it they each start their
 * own, which the count catches every time.
 */
function parkedTokenEndpoint(response: (callIndex: number) => Response): {
  stub: TokenEndpointStub;
  /** Resolves once the first exchange has reached Google. */
  firstCallArrived: Promise<void>;
  /** Lets every parked exchange return. */
  release: () => void;
} {
  const arrived = deferred<void>();
  const gate = deferred<void>();
  const stub = stubTokenEndpoint(async (_form, index) => {
    if (index === 0) arrived.resolve();
    await gate.promise;
    return response(index);
  });
  return {
    stub,
    firstCallArrived: arrived.promise,
    release: () => {
      gate.resolve();
    },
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
      `google-token-refresh.test.ts needs a real, migrated Postgres (users and google_oauth_tokens). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  savedEncryptionKey = process.env[SECRET_ENCRYPTION_KEY_ENV];
  process.env[SECRET_ENCRYPTION_KEY_ENV] = TEST_ENCRYPTION_KEY;
  await truncateTestTables(pool, ["users", "google_oauth_tokens"]);

  // ONLY Date is faked, deliberately. Every expiry assertion here is about
  // what time it is, never about a pending timer, and these tests talk to a
  // real Postgres over a real socket -- faking setTimeout/setImmediate as
  // well would mean pg's own connection timers never fire and vitest's test
  // timeout stops being a safety net, for no benefit. "Fake timers, not
  // waiting" is the point (ticket fe288d1): no test here sleeps.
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

describe("getGoogleAccessToken: the cache and the skew window", () => {
  it("reuses a stored token that is not near expiry, with no network call and no write", async () => {
    const userId = await seedGrant();
    const before = await findGoogleConnection(userId);
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));

    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      SEEDED_ACCESS_TOKEN,
    );

    expect(stub.calls).toEqual([]);
    expect(stub.otherCalls).toEqual([]);
    // Not merely "the same token came back": nothing was written either. A
    // refresh that happened and stored an identical value would pass the
    // assertion above and fail this one.
    const after = await findGoogleConnection(userId);
    expect(after?.updatedAt).toEqual(before?.updatedAt);
  });

  it("reuses, then refreshes, the SAME row as the clock crosses into the skew window", async () => {
    // One seeded token, one moving clock: this is the whole caching contract
    // in a single test, and neither branch can pass by accident because both
    // run against identical stored state.
    const userId = await seedGrant();
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));

    // Expiry is T0 + 3599s. 61s before that, there is still (just) more than
    // the 60s skew left, so the stored token stands.
    vi.setSystemTime(new Date(T0.getTime() + (TOKEN_LIFETIME_SECONDS - 61) * 1000));
    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      SEEDED_ACCESS_TOKEN,
    );
    expect(stub.calls).toHaveLength(0);

    // Two seconds later it is inside the window: still valid by Google's
    // clock, but not for long enough to hand to a caller.
    vi.setSystemTime(new Date(T0.getTime() + (TOKEN_LIFETIME_SECONDS - 59) * 1000));
    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      "ya29.REFRESHED-ACCESS-TOKEN",
    );
    expect(stub.calls).toHaveLength(1);
  });

  it("refreshes a token that has already expired", async () => {
    const userId = await seedGrant({ expiresAt: new Date(T0.getTime() - 60_000) });
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));

    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      "ya29.REFRESHED-ACCESS-TOKEN",
    );
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].get("grant_type")).toBe("refresh_token");
    expect(stub.calls[0].get("refresh_token")).toBe(SEEDED_REFRESH_TOKEN);
  });

  it("treats a null expiry as 'may already be dead' and refreshes", async () => {
    const userId = await seedGrant({ expiresAt: null });
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));

    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      "ya29.REFRESHED-ACCESS-TOKEN",
    );
    expect(stub.calls).toHaveLength(1);
  });

  it("persists the refreshed token and its expiry, computed from now", async () => {
    const userId = await seedGrant({ expiresAt: new Date(T0.getTime() - 1) });
    stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));

    await getGoogleAccessToken({ userId, config: CONFIG });

    const stored = await readGoogleTokens(userId);
    expect(stored?.accessToken).toBe("ya29.REFRESHED-ACCESS-TOKEN");
    expect(stored?.accessTokenExpiresAt).toEqual(
      new Date(T0.getTime() + TOKEN_LIFETIME_SECONDS * 1000),
    );
    // The grant itself is untouched: a refresh is not a new grant.
    const connection = await findGoogleConnection(userId);
    expect(connection?.scope).toBe(ALL_SCOPES_GRANTED);
    expect(connection?.hasRefreshToken).toBe(true);
    // And the stored token survives a round trip through the cache: the next
    // call reuses it without going near Google.
    const stub2 = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));
    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      "ya29.REFRESHED-ACCESS-TOKEN",
    );
    expect(stub2.calls).toEqual([]);
  });

  it("stores a rotated refresh token, and keeps the old one when Google sends none", async () => {
    const userId = await seedGrant({ expiresAt: null });

    stubTokenEndpoint(() => refreshResponse("ya29.FIRST", { refresh_token: "1//ROTATED-REFRESH" }));
    await getGoogleAccessToken({ userId, config: CONFIG });
    expect((await readGoogleTokens(userId))?.refreshToken).toBe("1//ROTATED-REFRESH");

    // No refresh_token in the response must NOT clear the stored one -- that
    // would destroy the grant, visibly only an hour later.
    vi.setSystemTime(new Date(T0.getTime() + TOKEN_LIFETIME_SECONDS * 1000));
    stubTokenEndpoint(() => refreshResponse("ya29.SECOND"));
    await getGoogleAccessToken({ userId, config: CONFIG });
    const stored = await readGoogleTokens(userId);
    expect(stored?.accessToken).toBe("ya29.SECOND");
    expect(stored?.refreshToken).toBe("1//ROTATED-REFRESH");
  });

  it("does not believe an expires_in longer than an hour (a dead token would otherwise be cached until the next sign-in)", async () => {
    // Review finding on fe288d1. Google never issues more than 3599s; a
    // malformed value taken at face value would leave this row "valid" and
    // every Gmail call failing, with no code path that ever re-examines it.
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => refreshResponse("ya29.LONG-LIVED", { expires_in: 10_000_000 }));

    await getGoogleAccessToken({ userId, config: CONFIG });

    expect((await readGoogleTokens(userId))?.accessTokenExpiresAt).toEqual(
      new Date(T0.getTime() + 3600 * 1000),
    );
  });

  it("stores a null expiry when Google omits expires_in", async () => {
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => refreshResponse("ya29.NO-EXPIRY", { expires_in: undefined }));

    await getGoogleAccessToken({ userId, config: CONFIG });

    expect((await readGoogleTokens(userId))?.accessTokenExpiresAt).toBeNull();
  });

  it("clamps a negative expires_in to 0, producing a valid timestamp and not an Invalid Date", async () => {
    // Ticket a8ee6c0: a finite huge NEGATIVE value passes Number.isFinite
    // and previously would produce an Invalid Date and a raw pg error. The
    // clamp's floor (Math.max with 0) prevents this.
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => refreshResponse("ya29.NEGATIVE", { expires_in: -8.64e12 }));

    await getGoogleAccessToken({ userId, config: CONFIG });

    const expiry = (await readGoogleTokens(userId))?.accessTokenExpiresAt;
    expect(expiry).toBeTruthy();
    expect(expiry?.getTime()).toBeLessThanOrEqual(Date.now());
    expect(expiry?.toString()).not.toBe("Invalid Date");
  });

  it("clamps a value above 8.64e12 (MAX_SAFE_INTEGER / 100) to MAX_TOKEN_LIFETIME_SECONDS", async () => {
    // Ticket a8ee6c0: a value above 8.64e12 produces an Invalid Date when
    // multiplied by 1000 and used with the Date constructor. The clamp's
    // ceiling prevents this.
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => refreshResponse("ya29.HUGE", { expires_in: 8.64e12 }));

    await getGoogleAccessToken({ userId, config: CONFIG });

    const expiry = (await readGoogleTokens(userId))?.accessTokenExpiresAt;
    expect(expiry).toBeTruthy();
    expect(expiry?.toString()).not.toBe("Invalid Date");
    // Should be clamped to 1 hour from now
    expect(expiry?.getTime()).toBeLessThanOrEqual(T0.getTime() + 3600 * 1000 + 100);
  });

  it("does not extend a legitimately short expires_in", async () => {
    // Ticket a8ee6c0: the clamp should be a floor-and-ceiling, never
    // something that raises a short expiry. 1 stays 1, 300 stays 300.
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => refreshResponse("ya29.SHORT", { expires_in: 300 }));

    await getGoogleAccessToken({ userId, config: CONFIG });

    const expiry = (await readGoogleTokens(userId))?.accessTokenExpiresAt;
    expect(expiry).toBeTruthy();
    // 300 seconds from T0, give or take a millisecond
    expect(expiry?.getTime()).toBeCloseTo(T0.getTime() + 300 * 1000, 100);
  });
});

describe("getGoogleAccessToken: concurrency", () => {
  it("fires exactly ONE exchange for a second caller arriving mid-refresh, and gives both the same token", async () => {
    const userId = await seedGrant({ expiresAt: null });
    // A different token per exchange, so a second one cannot hide behind an
    // identical value: if two happened, the two callers disagree AND the
    // stored row holds whichever lost the race.
    const parked = parkedTokenEndpoint((index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    const first = getGoogleAccessToken({ userId, config: CONFIG });
    await parked.firstCallArrived;
    // The stored row is now provably still stale: the refresh that will
    // replace it is parked at Google.
    const second = getGoogleAccessToken({ userId, config: CONFIG });
    parked.release();

    expect(await first).toBe("ya29.EXCHANGE-0");
    expect(await second).toBe("ya29.EXCHANGE-0");
    expect(parked.stub.calls).toHaveLength(1);
    expect((await readGoogleTokens(userId))?.accessToken).toBe("ya29.EXCHANGE-0");
  });

  it("collapses a burst of callers arriving mid-refresh into that one exchange", async () => {
    const userId = await seedGrant({ expiresAt: null });
    const parked = parkedTokenEndpoint((index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    const first = getGoogleAccessToken({ userId, config: CONFIG });
    await parked.firstCallArrived;
    const rest = Array.from({ length: 7 }, () => getGoogleAccessToken({ userId, config: CONFIG }));
    parked.release();

    const tokens = await Promise.all([first, ...rest]);

    expect(parked.stub.calls).toHaveLength(1);
    expect(new Set(tokens)).toEqual(new Set(["ya29.EXCHANGE-0"]));
  });

  it("also collapses callers that all arrive in the same tick", async () => {
    // The unparked version of the test above. On its own this one is NOT a
    // reliable guard detector (see parkedTokenEndpoint), but it is the shape
    // real callers actually have, and it costs nothing to keep.
    const userId = await seedGrant({ expiresAt: null });
    const stub = stubTokenEndpoint((_form, index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    const tokens = await Promise.all(
      Array.from({ length: 8 }, () => getGoogleAccessToken({ userId, config: CONFIG })),
    );

    expect(stub.calls).toHaveLength(1);
    expect(new Set(tokens)).toEqual(new Set(["ya29.EXCHANGE-0"]));
  });

  it("does not make one user's refresh wait behind another's", async () => {
    // The guard is per user, not global: this is a multi-user app, and a
    // single shared lock would serialise everyone behind one slow refresh.
    const userA = await seedGrant({ expiresAt: null, refreshToken: "1//USER-A-REFRESH-TOKEN" });
    const userB = await seedGrant({ expiresAt: null, refreshToken: "1//USER-B-REFRESH-TOKEN" });
    const stub = stubTokenEndpoint((form) =>
      refreshResponse(`ya29.FOR-${form.get("refresh_token")}`),
    );

    const [a, b] = await Promise.all([
      getGoogleAccessToken({ userId: userA, config: CONFIG }),
      getGoogleAccessToken({ userId: userB, config: CONFIG }),
    ]);

    expect(stub.calls).toHaveLength(2);
    expect(a).toBe("ya29.FOR-1//USER-A-REFRESH-TOKEN");
    expect(b).toBe("ya29.FOR-1//USER-B-REFRESH-TOKEN");
    expect((await readGoogleTokens(userA))?.accessToken).toBe(a);
    expect((await readGoogleTokens(userB))?.accessToken).toBe(b);
  });

  it("releases the in-flight slot once a refresh settles, so a later one still happens", async () => {
    const userId = await seedGrant({ expiresAt: null });
    const stub = stubTokenEndpoint((_form, index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    await getGoogleAccessToken({ userId, config: CONFIG });
    // Past the new token's expiry, so this genuinely needs a second exchange.
    vi.setSystemTime(new Date(T0.getTime() + (TOKEN_LIFETIME_SECONDS + 1) * 1000));
    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe("ya29.EXCHANGE-1");

    expect(stub.calls).toHaveLength(2);
  });

  it("releases the slot after a FAILED refresh, rather than caching the rejection forever", async () => {
    const userId = await seedGrant({ expiresAt: null });
    const stub = stubTokenEndpoint((_form, index) =>
      index === 0 ? new Response("{}", { status: 503 }) : refreshResponse("ya29.SECOND-TRY"),
    );

    await expect(getGoogleAccessToken({ userId, config: CONFIG })).rejects.toThrow(
      GoogleOAuthError,
    );
    // Same instant on the fake clock: if the rejected promise were still in
    // the map, this would return the same failure instead of retrying.
    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe("ya29.SECOND-TRY");
    expect(stub.calls).toHaveLength(2);
  });

  it("gives every concurrent caller the same failure, from one exchange", async () => {
    const userId = await seedGrant({ expiresAt: null });
    const parked = parkedTokenEndpoint(() => invalidGrantResponse());

    // .catch collects the error AND keeps the rejection handled while the
    // test waits for the exchange to arrive at Google.
    const first = getGoogleAccessToken({ userId, config: CONFIG }).catch((err: unknown) => err);
    await parked.firstCallArrived;
    const joiners = Array.from({ length: 2 }, () =>
      getGoogleAccessToken({ userId, config: CONFIG }).catch((err: unknown) => err),
    );
    parked.release();

    const reasons = await Promise.all([first, ...joiners]);

    // A failed refresh writes nothing, so without the guard the joiners would
    // each find the same stale row and start their own doomed exchange.
    expect(parked.stub.calls).toHaveLength(1);
    for (const reason of reasons) {
      expect(reason).toBeInstanceOf(GoogleReauthRequiredError);
    }
  });
});

describe("getGoogleAccessToken: what the caller must be able to tell apart", () => {
  it("reports a revoked grant as re-consent-required and leaves the stored row alone", async () => {
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => invalidGrantResponse());

    const thrown = await getGoogleAccessToken({ userId, config: CONFIG }).catch(
      (err: unknown) => err,
    );

    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("invalid_grant");
    expect((thrown as GoogleReauthRequiredError).requiresReauth).toBe(true);

    // Nothing was written: not the tokens, and not a deletion either. Clearing
    // the grant here would be this function quietly deciding to disconnect
    // someone's account, which belongs to the (future) re-consent flow, not to
    // a token refresh.
    const stored = await readGoogleTokens(userId);
    expect(stored?.accessToken).toBe(SEEDED_ACCESS_TOKEN);
    expect(stored?.refreshToken).toBe(SEEDED_REFRESH_TOKEN);
  });

  it("reports a Google outage as retryable, NOT as re-consent-required", async () => {
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => new Response("{}", { status: 500 }));

    const thrown = await getGoogleAccessToken({ userId, config: CONFIG }).catch(
      (err: unknown) => err,
    );

    expect(thrown).toBeInstanceOf(GoogleOAuthError);
    expect(thrown).not.toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleOAuthError).requiresReauth).toBe(false);
  });

  it("reports an unreachable Google as retryable, NOT as re-consent-required", async () => {
    const userId = await seedGrant({ expiresAt: null });
    vi.stubGlobal("fetch", async () => {
      throw new Error("getaddrinfo ENOTFOUND oauth2.googleapis.com");
    });

    const thrown = await getGoogleAccessToken({ userId, config: CONFIG }).catch(
      (err: unknown) => err,
    );

    expect(thrown).toBeInstanceOf(GoogleOAuthError);
    expect(thrown).not.toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleOAuthError).requiresReauth).toBe(false);
  });

  it("reports a user with no Google grant at all", async () => {
    const user = await createUser("no-grant@example.com");
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));

    const thrown = await getGoogleAccessToken({ userId: user.id, config: CONFIG }).catch(
      (err: unknown) => err,
    );

    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("no_grant");
    expect(stub.calls).toEqual([]);
  });

  it("reports a grant with no refresh token, without calling Google", async () => {
    const userId = await seedGrant({ refreshToken: null, expiresAt: null });
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));

    const thrown = await getGoogleAccessToken({ userId, config: CONFIG }).catch(
      (err: unknown) => err,
    );

    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("no_refresh_token");
    expect(stub.calls).toEqual([]);
  });

  it("still serves a cached token for a grant that has no refresh token", async () => {
    // Usable now, unusable in an hour -- a real state (see the migration's
    // comment). It must not be turned into an error while the token works.
    const userId = await seedGrant({ refreshToken: null });
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));

    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      SEEDED_ACCESS_TOKEN,
    );
    expect(stub.calls).toEqual([]);
  });

  it("discards a token refreshed for a grant the user disconnected mid-flight", async () => {
    const userId = await seedGrant({ expiresAt: null });
    // The DELETE lands while the exchange is in flight -- the user clicked
    // "disconnect Gmail" between the read and the write.
    const stub = stubTokenEndpoint(async () => {
      await deleteGoogleOAuthToken(userId);
      return refreshResponse("ya29.TOO-LATE");
    });

    const thrown = await getGoogleAccessToken({ userId, config: CONFIG }).catch(
      (err: unknown) => err,
    );

    expect(stub.calls).toHaveLength(1);
    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("no_grant");
    // Critically, the row is NOT resurrected: a refresh must not undo a
    // disconnect.
    expect(await findGoogleConnection(userId)).toBeNull();
  });
});

// --------------------------------------------------------------------------
// Ticket 881ceef: forcing a refresh after a 401.
//
// The gap these cover: a cached access token is handed out for its whole
// nominal hour, so a user who revokes access in their Google account gets an
// hour of 401s that nothing re-examines, and the typed re-consent error only
// appears at the next scheduled refresh.
//
// Every concurrency test below uses parkedTokenEndpoint for the reason set
// out at that helper -- a Promise.all pair is not a detector here.
// --------------------------------------------------------------------------
describe("getGoogleAccessToken: forcing a refresh after a 401", () => {
  it("exchanges for a rejected token even though the stored one looks fresh, and persists the replacement", async () => {
    // The token has most of its hour left; only the 401 says otherwise.
    const userId = await seedGrant();
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));

    await expect(
      getGoogleAccessToken({ userId, config: CONFIG, rejectedAccessToken: SEEDED_ACCESS_TOKEN }),
    ).resolves.toBe("ya29.REFRESHED-ACCESS-TOKEN");

    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.get("grant_type")).toBe("refresh_token");
    const stored = await readGoogleTokens(userId);
    expect(stored?.accessToken).toBe("ya29.REFRESHED-ACCESS-TOKEN");
    expect(stored?.accessTokenExpiresAt?.getTime()).toBe(
      T0.getTime() + TOKEN_LIFETIME_SECONDS * 1000,
    );
    expect(stub.otherCalls).toEqual([]);
  });

  it("leaves an unrelated cached token alone: naming a token that is not the stored one is not a force", async () => {
    const userId = await seedGrant();
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));

    // A caller that 401d on a token from before the last refresh. Nothing to
    // do: what is stored already supersedes it.
    await expect(
      getGoogleAccessToken({
        userId,
        config: CONFIG,
        rejectedAccessToken: "ya29.SOME-OLDER-ACCESS-TOKEN",
      }),
    ).resolves.toBe(SEEDED_ACCESS_TOKEN);
    expect(stub.calls).toEqual([]);
  });

  it("JOINS an in-flight refresh instead of starting a second exchange, and both callers get the same token", async () => {
    const userId = await seedGrant({ expiresAt: null });
    const parked = parkedTokenEndpoint((index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    // A scheduled refresh is parked at Google, so the stored row provably
    // still holds the token the forced caller below is complaining about --
    // the replacement exists only inside the parked exchange.
    const scheduled = getGoogleAccessToken({ userId, config: CONFIG });
    await parked.firstCallArrived;
    const forced = getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });
    parked.release();

    expect(await scheduled).toBe("ya29.EXCHANGE-0");
    expect(await forced).toBe("ya29.EXCHANGE-0");
    expect(parked.stub.calls).toHaveLength(1);
  });

  it("collapses a 401 storm into ONE exchange", async () => {
    // The real shape of a revocation: every Gmail call in flight 401s at
    // once, and every one of them asks for a new token. Parked, so all eight
    // read the stale row by construction.
    const userId = await seedGrant();
    const parked = parkedTokenEndpoint((index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    const first = getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });
    await parked.firstCallArrived;
    const rest = Array.from({ length: 7 }, () =>
      getGoogleAccessToken({ userId, config: CONFIG, rejectedAccessToken: SEEDED_ACCESS_TOKEN }),
    );
    parked.release();

    const tokens = await Promise.all([first, ...rest]);

    expect(parked.stub.calls).toHaveLength(1);
    expect(new Set(tokens)).toEqual(new Set(["ya29.EXCHANGE-0"]));
  });

  it("does not exchange again for a 401 that lands AFTER the replacement was stored", async () => {
    // The other half of the storm, and the half a boolean `force` flag gets
    // wrong: these callers were still holding the revoked token when their
    // requests failed, but by the time their 401s get here the first one has
    // already exchanged. "A refresh has happened since the token I used was
    // issued" is true for them, so the answer is the stored token.
    const userId = await seedGrant();
    const stub = stubTokenEndpoint((_form, index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    const firstToReact = await getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });
    expect(firstToReact).toBe("ya29.EXCHANGE-0");
    expect(stub.calls).toHaveLength(1);

    const concurrentLateComers = await Promise.all(
      Array.from({ length: 7 }, () =>
        getGoogleAccessToken({ userId, config: CONFIG, rejectedAccessToken: SEEDED_ACCESS_TOKEN }),
      ),
    );
    // And one more on its own, so a single-flight collapse cannot be what is
    // keeping the count down.
    const lastLateComer = await getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });

    expect(stub.calls).toHaveLength(1);
    expect(new Set([...concurrentLateComers, lastLateComer])).toEqual(new Set(["ya29.EXCHANGE-0"]));
  });

  it("exchanges once the refresh it joined turns out to have been a cache read of the rejected token", async () => {
    // A plain caller is mid-flight on a token that still LOOKS fresh, so its
    // resolution is a cache read and it will hand back the very value Gmail
    // has just rejected. Joining it was still right -- racing it is the bug
    // the map exists to prevent -- but it settles nothing, so the forced
    // caller has to exchange after it returns. Registration is synchronous,
    // so the join here is not a timing accident.
    const userId = await seedGrant();
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));

    const cacheRead = getGoogleAccessToken({ userId, config: CONFIG });
    const forced = getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });

    expect(await cacheRead).toBe(SEEDED_ACCESS_TOKEN);
    expect(await forced).toBe("ya29.REFRESHED-ACCESS-TOKEN");
    expect(stub.calls).toHaveLength(1);
  });

  it("collapses the SECOND passes of several forced callers that all joined one cache read into ONE exchange", async () => {
    // The storm, arriving through the second pass instead of the first: a
    // plain caller's cache read is in flight, every forced caller joins it,
    // every one of them gets the rejected token back, and every one of them
    // goes round again. The first to go round registers an exchange
    // synchronously; the rest must join THAT, not start their own. Without
    // the dedup on the second pass this is one exchange per forced caller
    // (reviewer probe, ticket 881ceef: fails deterministically with the
    // map lookup removed, 'EXCHANGE-1' where 'EXCHANGE-0' is expected).
    const userId = await seedGrant();
    const stub = stubTokenEndpoint((_form, index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    // Pre-warm the pool so every caller below is served by an already-
    // established connection. Otherwise the first second-pass's read ->
    // exchange -> write can land before the other callers' own first-ever
    // connections finish handshaking, so they read the already-replaced
    // token and take the cache branch -- the test would then see one
    // exchange even with the dedup gone. This makes them race for real.
    await Promise.all(Array.from({ length: 6 }, () => readGoogleTokens(userId)));

    const cacheRead = getGoogleAccessToken({ userId, config: CONFIG });
    const forced = Array.from({ length: 3 }, () =>
      getGoogleAccessToken({ userId, config: CONFIG, rejectedAccessToken: SEEDED_ACCESS_TOKEN }),
    );

    expect(await cacheRead).toBe(SEEDED_ACCESS_TOKEN);
    expect(new Set(await Promise.all(forced))).toEqual(new Set(["ya29.EXCHANGE-0"]));
    expect(stub.calls).toHaveLength(1);
  });

  it("surfaces a revoked grant as re-consent-required on the FIRST forced refresh, not an hour later", async () => {
    const userId = await seedGrant();
    const stub = stubTokenEndpoint(() => invalidGrantResponse());

    // The blind spot itself: with no 401 signal the revoked token is handed
    // straight back, for as long as its stored expiry says it is good.
    await expect(getGoogleAccessToken({ userId, config: CONFIG })).resolves.toBe(
      SEEDED_ACCESS_TOKEN,
    );
    expect(stub.calls).toEqual([]);

    const thrown = await getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("invalid_grant");
    expect((thrown as GoogleReauthRequiredError).requiresReauth).toBe(true);
    expect(stub.calls).toHaveLength(1);
    // Still not this function's business to disconnect the grant.
    const stored = await readGoogleTokens(userId);
    expect(stored?.refreshToken).toBe(SEEDED_REFRESH_TOKEN);
    expect(stored?.accessToken).toBe(SEEDED_ACCESS_TOKEN);
  });

  it("gives every caller in a 401 storm the same typed re-consent error, from one exchange", async () => {
    // Revocation causes the storm AND the invalid_grant, so this pair arrives
    // together in practice: N callers must not mean N rejected exchanges.
    const userId = await seedGrant();
    const parked = parkedTokenEndpoint(() => invalidGrantResponse());

    const first = getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    }).catch((err: unknown) => err);
    await parked.firstCallArrived;
    const joiners = Array.from({ length: 3 }, () =>
      getGoogleAccessToken({
        userId,
        config: CONFIG,
        rejectedAccessToken: SEEDED_ACCESS_TOKEN,
      }).catch((err: unknown) => err),
    );
    parked.release();

    const reasons = await Promise.all([first, ...joiners]);

    expect(parked.stub.calls).toHaveLength(1);
    for (const reason of reasons) {
      expect(reason).toBeInstanceOf(GoogleReauthRequiredError);
      expect((reason as GoogleReauthRequiredError).reason).toBe("invalid_grant");
    }
  });

  it("reports a Google outage on a forced refresh as retryable, NOT as re-consent-required", async () => {
    const userId = await seedGrant();
    stubTokenEndpoint(() => new Response("upstream is sad", { status: 503 }));

    const thrown = await getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleOAuthError);
    expect(thrown).not.toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleOAuthError).requiresReauth).toBe(false);
  });

  it("does not resurrect a grant disconnected while a forced refresh was in flight", async () => {
    const userId = await seedGrant();
    const stub = stubTokenEndpoint(async () => {
      await deleteGoogleOAuthToken(userId);
      return refreshResponse("ya29.TOO-LATE");
    });

    const thrown = await getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    }).catch((err: unknown) => err);

    expect(stub.calls).toHaveLength(1);
    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("no_grant");
    expect(await findGoogleConnection(userId)).toBeNull();
  });

  it("still reports no_grant for a forced refresh when there is no grant at all, without calling Google", async () => {
    const user = await createUser("forced-no-grant@example.com");
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));

    const thrown = await getGoogleAccessToken({
      userId: user.id,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("no_grant");
    expect(stub.calls).toEqual([]);
  });

  it("reports no_refresh_token rather than handing back a rejected token it cannot renew", async () => {
    // Without the 401 this grant legitimately serves its cached token (there
    // is a test above that insists on it). Once Google has rejected that
    // token there is nothing to renew it with, so re-consent is the answer.
    const userId = await seedGrant({ refreshToken: null });
    const stub = stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED"));

    const thrown = await getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expect((thrown as GoogleReauthRequiredError).reason).toBe("no_refresh_token");
    expect(stub.calls).toEqual([]);
  });

  it("does not make one user's forced refresh wait behind another user's", async () => {
    const userA = await seedGrant({ refreshToken: "1//USER-A-REFRESH-TOKEN" });
    const userB = await seedGrant({ refreshToken: "1//USER-B-REFRESH-TOKEN" });
    const parked = parkedTokenEndpoint((index) => refreshResponse(`ya29.EXCHANGE-${index}`));

    const a = getGoogleAccessToken({
      userId: userA,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });
    await parked.firstCallArrived;
    const b = getGoogleAccessToken({
      userId: userB,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });
    parked.release();

    await Promise.all([a, b]);
    // Two users, two exchanges -- the dedup must not have collapsed them.
    expect(parked.stub.calls).toHaveLength(2);
    expect(new Set(parked.stub.calls.map((form) => form.get("refresh_token")))).toEqual(
      new Set(["1//USER-A-REFRESH-TOKEN", "1//USER-B-REFRESH-TOKEN"]),
    );
  });
});

describe("getGoogleAccessToken: no token ever reaches a log or an error", () => {
  /** Captures anything the code under test prints. */
  function captureConsole(): unknown[][] {
    const logged: unknown[][] = [];
    for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    return logged;
  }

  const secrets = [SEEDED_ACCESS_TOKEN, SEEDED_REFRESH_TOKEN, TEST_CLIENT_SECRET];

  /**
   * Every way the exchange can fail, each arranged to hand our own
   * credentials back to us -- which is the only way one of them could end up
   * in a message, since nothing here echoes a request or a response body.
   */
  function failureStubs(): [string, () => void][] {
    return [
      [
        "invalid_grant whose description echoes our own tokens back",
        () =>
          stubTokenEndpoint(
            () =>
              new Response(
                JSON.stringify({
                  error: "invalid_grant",
                  error_description: `refresh_token ${SEEDED_REFRESH_TOKEN} with client_secret ${TEST_CLIENT_SECRET} is revoked`,
                }),
                { status: 400 },
              ),
          ),
      ],
      [
        "a 500 that echoes the whole request back",
        () =>
          stubTokenEndpoint(
            (form) => new Response(`upstream rejected: ${form.toString()}`, { status: 500 }),
          ),
      ],
      [
        "a 200 that is not a token response at all",
        () =>
          stubTokenEndpoint(
            (form) => new Response(JSON.stringify({ echo: form.toString() }), { status: 200 }),
          ),
      ],
      [
        "an unreachable Google",
        () =>
          vi.stubGlobal("fetch", async () => {
            throw new Error("socket hang up");
          }),
      ],
    ];
  }

  it("keeps both token values out of every failure path, and prints nothing at all", async () => {
    for (const [name, stub] of failureStubs()) {
      const userId = await seedGrant({ expiresAt: null });
      const logged = captureConsole();
      stub();

      const thrown = (await getGoogleAccessToken({ userId, config: CONFIG }).catch(
        (err: unknown) => err,
      )) as Error;

      expect(thrown, name).toBeInstanceOf(Error);
      for (const secret of secrets) {
        expect(thrown.message, `${name}: message`).not.toContain(secret);
        expect(thrown.stack ?? "", `${name}: stack`).not.toContain(secret);
        expect(String(thrown), `${name}: toString`).not.toContain(secret);
        expect(JSON.stringify(logged), `${name}: logs`).not.toContain(secret);
      }
      expect(logged, `${name}: printed something`).toEqual([]);

      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("keeps the REJECTED token value out of every forced-refresh failure path too", async () => {
    // The forced path (ticket 881ceef) is handed a token value by its caller
    // and compares it against the stored one, so it is a new way for a token
    // to be in scope on a failing code path -- including the two failures
    // that are thrown before any exchange. Same assertions, same values, one
    // extra entry: the token the caller says was rejected.
    // Each case says how its user is seeded, because the two pre-exchange
    // failures are defined by what is NOT stored: no refresh token, or no
    // grant at all.
    const cases: [string, () => Promise<string>, () => void][] = [
      ...failureStubs().map(([name, stub]): [string, () => Promise<string>, () => void] => [
        name,
        () => seedGrant({ expiresAt: null }),
        stub,
      ]),
      [
        "a forced refresh for a grant with no refresh token",
        () => seedGrant({ refreshToken: null }),
        () => stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED")),
      ],
      [
        "a forced refresh for a user with no grant at all",
        async () => (await createUser("forced-leak-no-grant@example.com")).id,
        () => stubTokenEndpoint(() => refreshResponse("ya29.SHOULD-NOT-BE-REACHED")),
      ],
    ];

    for (const [name, seed, stub] of cases) {
      const userId = await seed();
      const logged = captureConsole();
      stub();

      const thrown = (await getGoogleAccessToken({
        userId,
        config: CONFIG,
        rejectedAccessToken: SEEDED_ACCESS_TOKEN,
      }).catch((err: unknown) => err)) as Error;

      expect(thrown, name).toBeInstanceOf(Error);
      for (const secret of secrets) {
        expect(thrown.message, `${name}: message`).not.toContain(secret);
        expect(thrown.stack ?? "", `${name}: stack`).not.toContain(secret);
        expect(String(thrown), `${name}: toString`).not.toContain(secret);
        expect(JSON.stringify(logged), `${name}: logs`).not.toContain(secret);
      }
      expect(logged, `${name}: printed something`).toEqual([]);

      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("prints nothing on a forced refresh that succeeds", async () => {
    const userId = await seedGrant();
    stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));
    const logged = captureConsole();

    await getGoogleAccessToken({
      userId,
      config: CONFIG,
      rejectedAccessToken: SEEDED_ACCESS_TOKEN,
    });

    expect(logged).toEqual([]);
  });

  it("prints nothing on the happy path either", async () => {
    const userId = await seedGrant({ expiresAt: null });
    stubTokenEndpoint(() => refreshResponse("ya29.REFRESHED-ACCESS-TOKEN"));
    const logged = captureConsole();

    await getGoogleAccessToken({ userId, config: CONFIG });

    expect(logged).toEqual([]);
  });
});

describe("updateGoogleAccessToken", () => {
  it("returns null, and creates nothing, when there is no grant to update", async () => {
    const user = await createUser("vanished@example.com");

    await expect(
      updateGoogleAccessToken({
        userId: user.id,
        accessToken: "ya29.NEW",
        accessTokenExpiresAt: new Date(T0.getTime() + 3_600_000),
        refreshToken: null,
      }),
    ).resolves.toBeNull();

    expect(await findGoogleConnection(user.id)).toBeNull();
  });
});
