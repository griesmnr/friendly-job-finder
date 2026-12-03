import { vi } from "vitest";
import {
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
} from "../../src/integrations/google/config.js";

/**
 * Test doubles for Google's OAuth endpoints.
 *
 * NOTHING in the suite talks to Google. This is the same approach the
 * deleted email-provider tests took with SendGrid/Resend: stub the global
 * fetch, capture what would have been sent, and hand back a response shaped
 * exactly as the specification says (RFC 6749 §5.1/§5.2 for the token
 * endpoint, OpenID Connect Core §3.1.3.3 for the id_token in it).
 *
 * This is also the honest limit of what can be verified without the real
 * Google Cloud OAuth client, which does not exist yet: these tests prove
 * the app's own logic against the documented protocol. They cannot prove
 * that Google behaves as documented, or that the console's redirect URI
 * matches -- only a real end-to-end sign-in can, and that is blocked on the
 * credential.
 */

export const TEST_CLIENT_ID = "123456789-testclient.apps.googleusercontent.com";
export const TEST_CLIENT_SECRET = "GOCSPX-test-client-secret";

export interface IdTokenClaimOverrides {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
}

/**
 * Builds an ID token: a real three-part JWT structure with a FAKE
 * signature.
 *
 * A fake signature is correct here, not a shortcut, because
 * GoogleTokenResponse.readVerifiedIdentity deliberately does not verify
 * signatures -- see the long comment on that method for the OIDC §3.1.3.7
 * reasoning (the token's trust comes from arriving in the body of our own
 * authenticated HTTPS POST to the token endpoint, which is exactly what the
 * stub below simulates). What the tests DO exercise is every claim check:
 * issuer, audience, expiry and email_verified.
 *
 * Note that this means a test cannot hand an ID token straight to the
 * identity check any more: the only way in is through a stubbed token
 * endpoint, because GoogleTokenResponse cannot be constructed from outside
 * its own module. That is the point of the class, and it makes these tests
 * exercise the real path rather than a shortcut around it.
 */
export function makeIdToken(overrides: IdTokenClaimOverrides = {}): string {
  const header = { alg: "RS256", kid: "test-key", typ: "JWT" };
  const claims: Record<string, unknown> = {
    iss: "https://accounts.google.com",
    aud: TEST_CLIENT_ID,
    sub: "100000000000000000001",
    email: "nicole@example.com",
    email_verified: true,
    name: "Nicole Griesmeyer",
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    ...overrides,
  };
  // An override of `undefined` means "omit the claim entirely", which is a
  // different thing from "present but wrong" and both need testing.
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete claims[key];
  }

  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

  return `${encode(header)}.${encode(claims)}.${Buffer.from("not-a-real-signature").toString("base64url")}`;
}

export interface TokenResponseOverrides {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  id_token?: unknown;
  token_type?: unknown;
}

export const ALL_SCOPES_GRANTED =
  "openid email profile https://www.googleapis.com/auth/gmail.readonly";

/** A successful token-endpoint response (RFC 6749 §5.1). */
export function tokenResponseBody(overrides: TokenResponseOverrides = {}): string {
  const body: Record<string, unknown> = {
    access_token: "ya29.test-access-token-value",
    refresh_token: "1//test-refresh-token-value",
    expires_in: 3599,
    scope: ALL_SCOPES_GRANTED,
    token_type: "Bearer",
    id_token: makeIdToken(),
    ...overrides,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete body[key];
  }
  return JSON.stringify(body);
}

export interface GoogleStub {
  /** The form bodies posted to the token endpoint, in order. */
  tokenCalls: URLSearchParams[];
  /** The form bodies posted to the revoke endpoint, in order. */
  revokeCalls: URLSearchParams[];
  /** Any other URL the app tried to reach -- should always be empty. */
  otherCalls: string[];
}

export interface StubGoogleOptions {
  /** Response for the token endpoint. Defaults to a 200 with everything granted. */
  token?: () => Response;
  /** Response for the revoke endpoint. Defaults to a 200. */
  revoke?: () => Response;
}

/**
 * Replaces the global fetch with one that answers only Google's token and
 * revoke endpoints, recording what was sent. Any other URL is recorded in
 * `otherCalls` and answered 500, so an unexpected outbound call shows up as
 * a visible assertion failure rather than a real network attempt.
 */
export function stubGoogle(options: StubGoogleOptions = {}): GoogleStub {
  const stub: GoogleStub = { tokenCalls: [], revokeCalls: [], otherCalls: [] };

  vi.stubGlobal("fetch", async (url: string, init: RequestInit): Promise<Response> => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (url === GOOGLE_TOKEN_ENDPOINT) {
      stub.tokenCalls.push(body);
      return options.token ? options.token() : new Response(tokenResponseBody(), { status: 200 });
    }
    if (url === GOOGLE_REVOKE_ENDPOINT) {
      stub.revokeCalls.push(body);
      return options.revoke ? options.revoke() : new Response("", { status: 200 });
    }
    stub.otherCalls.push(url);
    return new Response("unexpected outbound request in a test", { status: 500 });
  });

  return stub;
}

/** An OAuth error response (RFC 6749 §5.2). */
export function oauthErrorResponse(
  status: number,
  error: string,
  description?: string,
): () => Response {
  return () =>
    new Response(
      JSON.stringify(
        description === undefined ? { error } : { error, error_description: description },
      ),
      { status, headers: { "content-type": "application/json" } },
    );
}
