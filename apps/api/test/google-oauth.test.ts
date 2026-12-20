import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GMAIL_READONLY_SCOPE,
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_CALLBACK_PATH,
  GOOGLE_OAUTH_SCOPES,
  GOOGLE_TOKEN_ENDPOINT,
  GoogleOAuthNotConfiguredError,
  buildGoogleRedirectUri,
  readGoogleOAuthConfig,
} from "../src/integrations/google/config.js";
import {
  GoogleEmailUnverifiedError,
  type GoogleIdentity,
  GoogleIdentityError,
  GoogleOAuthError,
  GoogleReauthRequiredError,
  GoogleTokenResponse,
  buildAuthorizationUrl,
  createPkcePair,
  createStateValue,
  exchangeRefreshToken,
  grantedScopes,
  revokeGoogleToken,
} from "../src/integrations/google/oauth.js";
import {
  ALL_SCOPES_GRANTED,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  makeIdToken,
  oauthErrorResponse,
  stubGoogle,
  tokenResponseBody,
} from "./helpers/google.js";

// No database and no network. Config functions all take `env`, so nothing
// here mutates process.env; the two that make HTTP calls run against the
// stubbed fetch in ./helpers/google.ts.

const CONFIG = {
  clientId: TEST_CLIENT_ID,
  clientSecret: TEST_CLIENT_SECRET,
  redirectUri: `http://localhost:5173/api${GOOGLE_CALLBACK_PATH}`,
};

afterEach(() => {
  vi.unstubAllGlobals();
  // The no-leak test below spies on console. Restoring centrally means a
  // failed assertion in it cannot leave console mocked for every later test
  // in the file.
  vi.restoreAllMocks();
});

// --------------------------------------------------------------------------
// Credential-leak harness (ticket f044794)
//
// Every describeOAuthError call site gets the same two tests: a hostile
// `error_description` that echoes the credentials the request carried back at
// us, and the same thing positioned across describeOAuthError's 300-character
// cut. The cut is the interesting one -- fe288d1's leak was not missing code
// but the wrong ORDER (scrub after truncate), and a needle sliced in half no
// longer matches itself, so a credential prefix came through while every
// "does it scrub" test stayed green.
//
// A leak is only a leak once it is observable, so these assert all four
// surfaces the ticket names -- message, stack, String(err) and anything that
// reached the console -- rather than `message` alone, which is the gap in
// fe288d1's own straddle test.
// --------------------------------------------------------------------------

/** Every console method, including `trace`, which the earlier version missed. */
const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

interface ConsoleCapture {
  /** Raw argument lists, in call order. Empty means nothing printed at all. */
  readonly calls: unknown[][];
  /** Everything printed, flattened to one searchable string. */
  text(): string;
}

/**
 * Silences and records console.{log,info,warn,error,debug,trace}.
 *
 * Errors are rendered with their message AND stack even when nested inside a
 * logged object (`console.error({ err })` is the shape auth/routes.ts uses),
 * because a plain JSON.stringify turns an Error into `{}` and would make this
 * harness blind to exactly the value it exists to catch.
 */
function captureConsole(): ConsoleCapture {
  const calls: unknown[][] = [];
  for (const method of CONSOLE_METHODS) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      calls.push(args);
    });
  }
  return {
    calls,
    text: () => calls.map((args) => args.map(renderLoggedValue).join(" ")).join("\n"),
  };
}

function renderLoggedValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ""}`;
  try {
    return (
      JSON.stringify(value, (_key, nested: unknown) =>
        nested instanceof Error
          ? { name: nested.name, message: nested.message, stack: nested.stack }
          : nested,
      ) ?? String(value)
    );
  } catch {
    return String(value);
  }
}

/**
 * Asserts that none of `needles` -- nor any 12-character prefix of one, which
 * is how a truncation-straddle leak shows up -- appears in the thrown error's
 * message, stack or string form, or in anything printed to the console.
 *
 * 12 is not arbitrary: it is withoutSecretValues' minimum needle length, so a
 * prefix at least that long is both something the scrubber was supposed to
 * catch and more of a credential than a log should ever hold.
 */
function expectNoCredentialAnywhere(
  err: unknown,
  captured: ConsoleCapture,
  needles: readonly string[],
): void {
  const error = err as Error;
  const surfaces: Record<string, string> = {
    message: error.message,
    stack: error.stack ?? "",
    "String(err)": String(error),
    console: captured.text(),
  };
  for (const needle of needles) {
    expect(needle.length).toBeGreaterThanOrEqual(12);
    for (const [name, surface] of Object.entries(surfaces)) {
      expect(surface, `credential reached err.${name}`).not.toContain(needle);
      expect(surface, `credential PREFIX reached err.${name}`).not.toContain(needle.slice(0, 12));
    }
  }
}

/**
 * describeOAuthError caps the detail at 300 characters. This builds an
 * `error_description` that puts `credential` across that cut: long enough
 * before it that the credential starts inside the cap and ends outside it.
 *
 * `errorCode` accounts for the `"<error>: "` prefix describeOAuthError puts
 * in front of the description, since the cap applies to the joined detail.
 */
const DETAIL_CAP = 300;
function straddlingDescription(credential: string, errorCode: string): string {
  const prefixLength = `${errorCode}: `.length;
  // Put half the credential each side of the cut, whatever its length. Half
  // is the hostile choice: a scrub-after-cap implementation then leaves the
  // longest prefix it can, and for every credential shape used here that half
  // is already longer than withoutSecretValues' 12-character floor.
  const beforeCut = Math.ceil(credential.length / 2);
  const proseLength = Math.max(0, DETAIL_CAP - beforeCut - prefixLength);
  const prose = "Token has been expired or revoked. ".repeat(20).slice(0, proseLength);
  const description = `${prose}${credential} -- see the OAuth 2.0 specification.`;
  // Guard the fixture itself: if this stops straddling, the test stops
  // testing what it claims to.
  const start = prefixLength + prose.length;
  expect(start).toBeLessThan(DETAIL_CAP);
  expect(start + credential.length).toBeGreaterThan(DETAIL_CAP);
  // The prefix a scrub-after-cap implementation would leak must itself be
  // long enough for expectNoCredentialAnywhere's 12-character check to be a
  // real assertion rather than a vacuous one.
  expect(DETAIL_CAP - start).toBeGreaterThanOrEqual(12);
  return description;
}

/**
 * Synthetic credentials, shaped like the real ones (Google client secrets are
 * `GOCSPX-` + 28 characters; refresh tokens start `1//` and run ~100). Nothing
 * here is or ever was a live value -- see CLAUDE.md on what this repository
 * has previously committed.
 */
const SYNTHETIC = {
  clientSecret: `GOCSPX-${"S".repeat(28)}`,
  authorizationCode: `4/0A${"C".repeat(70)}`,
  codeVerifier: `V${"v".repeat(63)}`,
  refreshToken: `1//0g${"R".repeat(100)}`,
} as const;

describe("readGoogleOAuthConfig", () => {
  it("throws lazily, naming each missing variable, when the client is not configured", () => {
    expect(() => readGoogleOAuthConfig({})).toThrow(GoogleOAuthNotConfiguredError);

    try {
      readGoogleOAuthConfig({});
      expect.unreachable("should have thrown");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("GOOGLE_CLIENT_ID");
      expect(message).toContain("GOOGLE_CLIENT_SECRET");
      // The message has to say where to GET them, not just what is missing.
      expect(message).toContain("console.cloud.google.com");
      // And it has to say the exact redirect URI to register, since a
      // mismatch there fails before the user sees a consent screen.
      expect(message).toContain(`/api${GOOGLE_CALLBACK_PATH}`);
    }
  });

  it("names only the one that is missing", () => {
    expect(() => readGoogleOAuthConfig({ GOOGLE_CLIENT_ID: "id" })).toThrow(
      /GOOGLE_CLIENT_SECRET is not set/,
    );
    expect(() => readGoogleOAuthConfig({ GOOGLE_CLIENT_SECRET: "secret" })).toThrow(
      /GOOGLE_CLIENT_ID is not set/,
    );
  });

  it("treats a whitespace-only value as unset", () => {
    expect(() =>
      readGoogleOAuthConfig({ GOOGLE_CLIENT_ID: "   ", GOOGLE_CLIENT_SECRET: "secret" }),
    ).toThrow(GoogleOAuthNotConfiguredError);
  });

  it("returns the credentials and the derived redirect URI when configured", () => {
    expect(
      readGoogleOAuthConfig({
        GOOGLE_CLIENT_ID: TEST_CLIENT_ID,
        GOOGLE_CLIENT_SECRET: TEST_CLIENT_SECRET,
      }),
    ).toEqual(CONFIG);
  });
});

describe("buildGoogleRedirectUri", () => {
  it("defaults to the WEB app's origin plus the /api proxy prefix, not the API's own origin", () => {
    // The callback's response sets the session cookie; set from the API's
    // own origin it would be third-party relative to the page and silently
    // useless.
    expect(buildGoogleRedirectUri({})).toBe(`http://localhost:5173/api${GOOGLE_CALLBACK_PATH}`);
    expect(buildGoogleRedirectUri({ WEB_APP_BASE_URL: "https://jobs.example.com/" })).toBe(
      `https://jobs.example.com/api${GOOGLE_CALLBACK_PATH}`,
    );
  });

  it("honours an explicit override verbatim, since Google matches it byte for byte", () => {
    expect(
      buildGoogleRedirectUri({ GOOGLE_OAUTH_REDIRECT_URI: "https://app.example.com/oauth/cb" }),
    ).toBe("https://app.example.com/oauth/cb");
  });

  it("rejects an override that is not an absolute http(s) URL", () => {
    expect(() => buildGoogleRedirectUri({ GOOGLE_OAUTH_REDIRECT_URI: "/oauth/cb" })).toThrow(
      GoogleOAuthNotConfiguredError,
    );
    expect(() =>
      buildGoogleRedirectUri({ GOOGLE_OAUTH_REDIRECT_URI: "javascript:alert(1)" }),
    ).toThrow(GoogleOAuthNotConfiguredError);
  });
});

describe("buildAuthorizationUrl", () => {
  function params(url: string): URLSearchParams {
    return new URL(url).searchParams;
  }

  it("asks for identity AND Gmail read access in one consent screen", () => {
    // This single assertion is the point of the whole Google-only pivot:
    // one screen, both grants.
    const scope = params(
      buildAuthorizationUrl({ config: CONFIG, state: "s", codeChallenge: "c" }),
    ).get("scope");

    expect(scope).toBe("openid email profile https://www.googleapis.com/auth/gmail.readonly");
    expect(scope?.split(" ")).toEqual([...GOOGLE_OAUTH_SCOPES]);
    expect(scope).toContain(GMAIL_READONLY_SCOPE);
  });

  it("asks for the narrowest Gmail scope that can read mail, and no write scope", () => {
    const scope =
      params(buildAuthorizationUrl({ config: CONFIG, state: "s", codeChallenge: "c" })).get(
        "scope",
      ) ?? "";

    // gmail.modify / the full gmail scope would let this app delete
    // someone's mail. It must never be able to, even by accident.
    expect(scope).not.toContain("gmail.modify");
    expect(scope).not.toContain("gmail.send");
    expect(scope).not.toContain("https://mail.google.com/");
    expect(scope).not.toMatch(/auth\/gmail(\s|$)/);
  });

  it("targets Google's authorization endpoint with the documented parameters", () => {
    const url = buildAuthorizationUrl({
      config: CONFIG,
      state: "state-value",
      codeChallenge: "challenge-value",
    });

    expect(url.startsWith(`${GOOGLE_AUTH_ENDPOINT}?`)).toBe(true);
    const query = params(url);
    expect(query.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(query.get("redirect_uri")).toBe(CONFIG.redirectUri);
    expect(query.get("response_type")).toBe("code");
    expect(query.get("state")).toBe("state-value");
    expect(query.get("code_challenge")).toBe("challenge-value");
    expect(query.get("code_challenge_method")).toBe("S256");
    // Without access_type=offline there is no refresh token, so mailbox
    // access would die an hour after each sign-in.
    expect(query.get("access_type")).toBe("offline");
    // Without prompt=consent Google omits the refresh token on a repeat
    // authorization.
    expect(query.get("prompt")).toBe("consent");
  });

  it("never puts the client secret in the URL the browser is sent to", () => {
    const url = buildAuthorizationUrl({ config: CONFIG, state: "s", codeChallenge: "c" });

    expect(url).not.toContain(TEST_CLIENT_SECRET);
    expect(url).not.toContain("client_secret");
  });
});

describe("createPkcePair / createStateValue", () => {
  it("derives the challenge as base64url(SHA-256(verifier)), per RFC 7636 §4.2", () => {
    const { verifier, challenge } = createPkcePair();

    expect(challenge).toBe(createHash("sha256").update(verifier, "ascii").digest("base64url"));
  });

  it("produces a verifier in RFC 7636's allowed length and alphabet", () => {
    const { verifier } = createPkcePair();

    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]+$/);
  });

  it("produces unpredictable, non-repeating values", () => {
    const states = new Set(Array.from({ length: 50 }, () => createStateValue()));
    const verifiers = new Set(Array.from({ length: 50 }, () => createPkcePair().verifier));

    expect(states.size).toBe(50);
    expect(verifiers.size).toBe(50);
  });
});

describe("GoogleTokenResponse.exchangeAuthorizationCode", () => {
  it("posts the documented form to Google's token endpoint and maps the response", async () => {
    const stub = stubGoogle();

    const tokens = await GoogleTokenResponse.exchangeAuthorizationCode({
      config: CONFIG,
      code: "4/auth-code",
      codeVerifier: "verifier-value",
    });

    expect(stub.tokenCalls).toHaveLength(1);
    const form = stub.tokenCalls[0];
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("4/auth-code");
    expect(form.get("code_verifier")).toBe("verifier-value");
    expect(form.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(form.get("client_secret")).toBe(TEST_CLIENT_SECRET);
    // Must be byte-identical to the authorization request's (RFC 6749 §4.1.3).
    expect(form.get("redirect_uri")).toBe(CONFIG.redirectUri);

    expect(tokens.accessToken).toBe("ya29.test-access-token-value");
    expect(tokens.refreshToken).toBe("1//test-refresh-token-value");
    expect(tokens.expiresInSeconds).toBe(3599);
    expect(tokens.scope).toBe(ALL_SCOPES_GRANTED);
    // The ID token itself is deliberately NOT readable off the response
    // (it is a `#private` field) -- the only thing that can be done with it
    // is read an identity out of it, so that is what is asserted.
    expect(tokens.readVerifiedIdentity(TEST_CLIENT_ID).email).toBe("nicole@example.com");
    expect(stub.otherCalls).toEqual([]);
  });

  it("reports a missing refresh token as null rather than inventing one", async () => {
    stubGoogle({ token: () => new Response(tokenResponseBody({ refresh_token: undefined })) });

    const tokens = await GoogleTokenResponse.exchangeAuthorizationCode({
      config: CONFIG,
      code: "c",
      codeVerifier: "v",
    });

    expect(tokens.refreshToken).toBeNull();
  });

  it("surfaces Google's own error code and description on a rejection", async () => {
    stubGoogle({
      token: oauthErrorResponse(400, "invalid_grant", "Code was already redeemed."),
    });

    await expect(
      GoogleTokenResponse.exchangeAuthorizationCode({
        config: CONFIG,
        code: "c",
        codeVerifier: "v",
      }),
    ).rejects.toThrow(GoogleOAuthError);
    await expect(
      GoogleTokenResponse.exchangeAuthorizationCode({
        config: CONFIG,
        code: "c",
        codeVerifier: "v",
      }),
    ).rejects.toThrow(/invalid_grant: Code was already redeemed/);
  });

  it("never echoes the request or response body into the error it throws", async () => {
    // The request carries the client secret, the code and the PKCE
    // verifier; the response can carry tokens. An error message that pastes
    // either in is how a credential reaches a log file.
    stubGoogle({
      token: () =>
        new Response(
          JSON.stringify({
            error: "invalid_client",
            error_description: "Unauthorized",
            access_token: "ya29.LEAKED-ACCESS-TOKEN",
            refresh_token: "1//LEAKED-REFRESH-TOKEN",
          }),
          { status: 401 },
        ),
    });

    try {
      await GoogleTokenResponse.exchangeAuthorizationCode({
        config: CONFIG,
        code: "4/SECRET-CODE",
        codeVerifier: "SECRET-VERIFIER",
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("invalid_client");
      expect(message).not.toContain("LEAKED-ACCESS-TOKEN");
      expect(message).not.toContain("LEAKED-REFRESH-TOKEN");
      expect(message).not.toContain("SECRET-CODE");
      expect(message).not.toContain("SECRET-VERIFIER");
      expect(message).not.toContain(TEST_CLIENT_SECRET);
    }
  });

  // ---- describeOAuthError call site 1 of 3 (oauth.ts, the !response.ok
  // branch of exchangeAuthorizationCode). Until ticket f044794 this site
  // passed no `secrets` at all, so a whole client secret could come home in
  // error_description and be logged by auth/routes.ts:486-490.

  const HOSTILE_CONFIG = {
    clientId: TEST_CLIENT_ID,
    clientSecret: SYNTHETIC.clientSecret,
    redirectUri: CONFIG.redirectUri,
  };

  it("scrubs every credential the request carried when error_description echoes them back", async () => {
    const captured = captureConsole();
    stubGoogle({
      token: oauthErrorResponse(
        400,
        "invalid_client",
        `client_secret=${SYNTHETIC.clientSecret} for code=${SYNTHETIC.authorizationCode} with code_verifier=${SYNTHETIC.codeVerifier} was rejected`,
      ),
    });

    const thrown = await GoogleTokenResponse.exchangeAuthorizationCode({
      config: HOSTILE_CONFIG,
      code: SYNTHETIC.authorizationCode,
      codeVerifier: SYNTHETIC.codeVerifier,
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleOAuthError);
    expectNoCredentialAnywhere(thrown, captured, [
      SYNTHETIC.clientSecret,
      SYNTHETIC.authorizationCode,
      SYNTHETIC.codeVerifier,
    ]);
    // The diagnostic value survives the scrubbing -- a message that said
    // nothing would also pass the assertions above.
    expect((thrown as Error).message).toContain("invalid_client");
    expect((thrown as Error).message).toContain("[redacted]");
    expect(captured.calls).toEqual([]);
  });

  it("scrubs a credential that straddles the 300-character cut, for each credential the body carries", async () => {
    for (const [name, credential] of [
      ["client secret", SYNTHETIC.clientSecret],
      ["authorization code", SYNTHETIC.authorizationCode],
      ["PKCE verifier", SYNTHETIC.codeVerifier],
    ] as const) {
      const captured = captureConsole();
      stubGoogle({
        token: oauthErrorResponse(
          400,
          "invalid_request",
          straddlingDescription(credential, "invalid_request"),
        ),
      });

      const thrown = await GoogleTokenResponse.exchangeAuthorizationCode({
        config: HOSTILE_CONFIG,
        code: SYNTHETIC.authorizationCode,
        codeVerifier: SYNTHETIC.codeVerifier,
      }).catch((err: unknown) => err);

      expect(thrown, name).toBeInstanceOf(GoogleOAuthError);
      expectNoCredentialAnywhere(thrown, captured, [credential]);
      expect((thrown as Error).message, name).toContain("[redacted]");
      // Scrubbing is not "replace the message with nothing": the cap is still
      // applied, to the scrubbed text.
      expect((thrown as Error).message.length, name).toBeLessThan(400);

      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("prints nothing at all on the happy path", async () => {
    const captured = captureConsole();
    stubGoogle();

    await GoogleTokenResponse.exchangeAuthorizationCode({
      config: CONFIG,
      code: "4/success",
      codeVerifier: "verifier",
    });

    expect(captured.calls).toEqual([]);
  });

  it("fails clearly when Google cannot be reached at all", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("getaddrinfo ENOTFOUND oauth2.googleapis.com");
    });

    await expect(
      GoogleTokenResponse.exchangeAuthorizationCode({
        config: CONFIG,
        code: "c",
        codeVerifier: "v",
      }),
    ).rejects.toThrow(GoogleOAuthError);
    await expect(
      GoogleTokenResponse.exchangeAuthorizationCode({
        config: CONFIG,
        code: "c",
        codeVerifier: "v",
      }),
    ).rejects.toThrow(new RegExp(GOOGLE_TOKEN_ENDPOINT.replace(/[/.]/g, "\\$&")));
  });

  it("rejects a 200 that is not a usable token response", async () => {
    for (const body of [
      "",
      "<html>not json</html>",
      "[]",
      JSON.stringify({ token_type: "Bearer" }),
    ]) {
      stubGoogle({ token: () => new Response(body, { status: 200 }) });
      await expect(
        GoogleTokenResponse.exchangeAuthorizationCode({
          config: CONFIG,
          code: "c",
          codeVerifier: "v",
        }),
      ).rejects.toThrow(GoogleOAuthError);
      vi.unstubAllGlobals();
    }
  });

  it("refuses a token response with no id_token, since there is then no verified identity", async () => {
    stubGoogle({ token: () => new Response(tokenResponseBody({ id_token: undefined })) });

    await expect(
      GoogleTokenResponse.exchangeAuthorizationCode({
        config: CONFIG,
        code: "c",
        codeVerifier: "v",
      }),
    ).rejects.toThrow(/no id_token/);
  });
});

describe("GoogleTokenResponse.readVerifiedIdentity", () => {
  /**
   * The ONLY way to reach the identity check: through a stubbed token
   * endpoint. GoogleTokenResponse has a private constructor and a
   * `#idToken` private field, so a test cannot fabricate one and hand it a
   * chosen ID token -- which is exactly the misuse the class exists to make
   * impossible, and it applies to test code too. These tests therefore
   * exercise the real path rather than a shortcut around it.
   */
  async function identityFrom(
    idToken: string,
    expectedClientId: string = TEST_CLIENT_ID,
    now?: Date,
  ): Promise<GoogleIdentity> {
    vi.unstubAllGlobals();
    stubGoogle({ token: () => new Response(tokenResponseBody({ id_token: idToken })) });
    const tokens = await GoogleTokenResponse.exchangeAuthorizationCode({
      config: CONFIG,
      code: "c",
      codeVerifier: "v",
    });
    return tokens.readVerifiedIdentity(expectedClientId, now);
  }

  it("reads the verified identity out of a well-formed ID token", async () => {
    await expect(identityFrom(makeIdToken())).resolves.toEqual({
      subject: "100000000000000000001",
      email: "nicole@example.com",
      name: "Nicole Griesmeyer",
    });
  });

  it("accepts either spelling of Google's issuer", async () => {
    for (const iss of ["https://accounts.google.com", "accounts.google.com"]) {
      const identity = await identityFrom(makeIdToken({ iss }));
      expect(identity.email, String(iss)).toBe("nicole@example.com");
    }
  });

  it("REFUSES an unverified email address", async () => {
    // The load-bearing check. This app keys accounts on the email address,
    // so accepting an unverified claim would mean anyone who can type an
    // address into a Google account could sign in as its owner here.
    for (const emailVerified of [false, "true", 1, null, undefined]) {
      await expect(identityFrom(makeIdToken({ email_verified: emailVerified }))).rejects.toThrow(
        GoogleEmailUnverifiedError,
      );
    }
  });

  it("refuses a token minted for a different OAuth client", async () => {
    await expect(
      identityFrom(makeIdToken({ aud: "999-someone-elses.apps.googleusercontent.com" })),
    ).rejects.toThrow(/different OAuth client/);
  });

  it("accepts an array aud that contains our client id, per OIDC §3.1.3.7", async () => {
    await expect(
      identityFrom(makeIdToken({ aud: ["other-client", TEST_CLIENT_ID] })),
    ).resolves.toMatchObject({ email: "nicole@example.com" });
    await expect(identityFrom(makeIdToken({ aud: ["other-client"] }))).rejects.toThrow(
      GoogleIdentityError,
    );
  });

  it("refuses a token from the wrong issuer", async () => {
    for (const iss of ["https://evil.example.com", "", undefined, 42]) {
      await expect(identityFrom(makeIdToken({ iss }))).rejects.toThrow(/accounts\.google\.com/);
    }
  });

  it("refuses an expired token, with no clock leeway", async () => {
    const now = new Date();
    await expect(
      identityFrom(makeIdToken({ exp: Math.floor(now.getTime() / 1000) - 1 }), TEST_CLIENT_ID, now),
    ).rejects.toThrow(/expired/);
    await expect(
      identityFrom(makeIdToken({ exp: undefined }), TEST_CLIENT_ID, now),
    ).rejects.toThrow(/exp claim/);
  });

  it("refuses a token with no sub or no email", async () => {
    await expect(identityFrom(makeIdToken({ sub: undefined }))).rejects.toThrow(/sub claim/);
    await expect(identityFrom(makeIdToken({ email: undefined }))).rejects.toThrow(
      /no email address/,
    );
  });

  it("refuses a structurally broken token instead of throwing something unexpected", async () => {
    for (const bogus of [
      "a.b",
      "not.a.jwt",
      "a.!!!!.c",
      `a.${Buffer.from("[]").toString("base64url")}.c`,
    ]) {
      await expect(identityFrom(bogus), bogus).rejects.toThrow(GoogleIdentityError);
    }
  });

  it("reports a missing name as null rather than an empty string", async () => {
    await expect(identityFrom(makeIdToken({ name: "" }))).resolves.toMatchObject({ name: null });
    await expect(identityFrom(makeIdToken({ name: undefined }))).resolves.toMatchObject({
      name: null,
    });
  });
});

describe("GoogleTokenResponse provenance", () => {
  it("cannot be constructed except by exchanging an authorization code", async () => {
    // The fix fable's review required: "this ID token came from the token
    // endpoint" is a compile-time guarantee, not a comment asking people
    // not to misuse an exported function.
    //
    // At compile time, a `private constructor` plus a `#idToken` private
    // field mean no object literal is assignable to GoogleTokenResponse and
    // `new GoogleTokenResponse(...)` does not compile outside the module.
    // The runtime half -- the constructor refusing to run without the
    // module-private CONSTRUCT_KEY -- is pinned by the tests below. This one
    // pins the shape: the class exposes no way to supply or read an ID
    // token, and the static exchange does produce a real instance.
    const descriptors = Object.getOwnPropertyNames(GoogleTokenResponse.prototype);
    expect(descriptors).toContain("readVerifiedIdentity");
    expect(descriptors).not.toContain("idToken");

    stubGoogle();
    const tokens = await GoogleTokenResponse.exchangeAuthorizationCode({
      config: CONFIG,
      code: "c",
      codeVerifier: "v",
    });
    expect(tokens).toBeInstanceOf(GoogleTokenResponse);
    // The raw ID token is not reachable through the instance at all.
    expect(Object.keys(tokens)).not.toContain("idToken");
    expect((tokens as unknown as Record<string, unknown>).idToken).toBeUndefined();
  });

  it("fails loudly rather than silently authenticating when a fake is forced through by a cast", () => {
    // TypeScript still permits a deliberate `as GoogleTokenResponse`
    // assertion -- an explicit, greppable lie rather than an
    // innocent-looking call, but worth pinning what it actually buys.
    // Answer: nothing. readVerifiedIdentity reads `this.#idToken`, and
    // touching a private field on an object that is not a real instance is
    // a TypeError. A forged response cannot produce an identity.
    const forged = { accessToken: "x", refreshToken: null, expiresInSeconds: null, scope: "" };
    Object.setPrototypeOf(forged, GoogleTokenResponse.prototype);

    expect(() => (forged as GoogleTokenResponse).readVerifiedIdentity(TEST_CLIENT_ID)).toThrow(
      TypeError,
    );
  });

  describe("refuses construction outside exchangeAuthorizationCode, at runtime", () => {
    // `private constructor` is a TypeScript-only check: before the
    // CONSTRUCT_KEY guard, each of these produced a genuine instance whose
    // readVerifiedIdentity() returned whatever identity the forged ID token
    // claimed -- a silent authentication bypass. They must now throw at
    // construction, before any ID token is stored.
    const forgedFields = {
      accessToken: "x",
      refreshToken: null,
      expiresInSeconds: null,
      scope: "",
      idToken: makeIdToken({ email: "victim@example.com", sub: "attacker" }),
    };
    const NOT_DIRECT = /cannot be constructed directly/;

    it("Reflect.construct with the fields alone", () => {
      expect(() => Reflect.construct(GoogleTokenResponse, [forgedFields])).toThrow(NOT_DIRECT);
    });

    it("a type-asserted `new`", () => {
      // biome-ignore lint/suspicious/noExplicitAny: this IS the bypass under test
      const Forge = GoogleTokenResponse as any;
      expect(() => new Forge(forgedFields)).toThrow(NOT_DIRECT);
    });

    it("a look-alike key: a Symbol with the same description is a different Symbol", () => {
      for (const key of [
        Symbol("GoogleTokenResponse.construct"),
        Symbol.for("GoogleTokenResponse.construct"),
        "GoogleTokenResponse.construct",
        undefined,
      ]) {
        expect(() => Reflect.construct(GoogleTokenResponse, [key, forgedFields])).toThrow(
          NOT_DIRECT,
        );
      }
    });

    it("a subclass calling super()", () => {
      // biome-ignore lint/suspicious/noExplicitAny: this IS the bypass under test
      const Base = GoogleTokenResponse as any;
      class Forged extends Base {
        constructor() {
          super(forgedFields);
        }
      }
      expect(() => new Forged()).toThrow(NOT_DIRECT);
    });
  });
});

// --------------------------------------------------------------------------
// exchangeRefreshToken (ticket fe288d1). The protocol half of the
// access-token refresh: one POST, no database, no caching. The caching,
// persistence and single-flight half is tested against a real Postgres in
// test/google-token-refresh.test.ts.
// --------------------------------------------------------------------------

/** Distinctive, >=12 characters, so a leak is unmistakable in an assertion. */
const STORED_REFRESH_TOKEN = "1//SECRET-STORED-REFRESH-TOKEN";
const FRESH_ACCESS_TOKEN = "ya29.SECRET-FRESH-ACCESS-TOKEN";

/** A refresh response (RFC 6749 §6 -- no id_token, usually no refresh_token). */
function refreshResponseBody(overrides: Record<string, unknown> = {}): string {
  const body: Record<string, unknown> = {
    access_token: FRESH_ACCESS_TOKEN,
    expires_in: 3599,
    scope: ALL_SCOPES_GRANTED,
    token_type: "Bearer",
    ...overrides,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete body[key];
  }
  return JSON.stringify(body);
}

describe("exchangeRefreshToken", () => {
  it("posts a refresh_token grant and returns the new access token", async () => {
    const stub = stubGoogle({ token: () => new Response(refreshResponseBody(), { status: 200 }) });

    const refreshed = await exchangeRefreshToken({
      config: CONFIG,
      refreshToken: STORED_REFRESH_TOKEN,
    });

    expect(refreshed).toEqual({
      accessToken: FRESH_ACCESS_TOKEN,
      expiresInSeconds: 3599,
      // Google normally does not rotate the refresh token.
      refreshToken: null,
      scope: ALL_SCOPES_GRANTED,
    });

    expect(stub.tokenCalls).toHaveLength(1);
    const form = stub.tokenCalls[0];
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe(STORED_REFRESH_TOKEN);
    expect(form.get("client_id")).toBe(TEST_CLIENT_ID);
    expect(form.get("client_secret")).toBe(TEST_CLIENT_SECRET);
    // §6 takes neither of these. `scope` in particular must stay absent:
    // naming one would narrow the token to it.
    expect(form.get("redirect_uri")).toBeNull();
    expect(form.get("scope")).toBeNull();
    expect(form.get("code")).toBeNull();
    expect(stub.otherCalls).toEqual([]);
  });

  it("surfaces a rotated refresh token when Google sends one", async () => {
    stubGoogle({
      token: () =>
        new Response(refreshResponseBody({ refresh_token: "1//ROTATED-REFRESH-TOKEN" }), {
          status: 200,
        }),
    });

    const refreshed = await exchangeRefreshToken({
      config: CONFIG,
      refreshToken: STORED_REFRESH_TOKEN,
    });

    expect(refreshed.refreshToken).toBe("1//ROTATED-REFRESH-TOKEN");
  });

  it("reports a missing expires_in as null rather than inventing a lifetime", async () => {
    stubGoogle({
      token: () => new Response(refreshResponseBody({ expires_in: undefined }), { status: 200 }),
    });

    await expect(
      exchangeRefreshToken({ config: CONFIG, refreshToken: STORED_REFRESH_TOKEN }),
    ).resolves.toMatchObject({ expiresInSeconds: null });
  });

  it("turns invalid_grant into a typed re-consent error, not a transient one", async () => {
    stubGoogle({
      token: oauthErrorResponse(400, "invalid_grant", "Token has been expired or revoked."),
    });

    try {
      await exchangeRefreshToken({ config: CONFIG, refreshToken: STORED_REFRESH_TOKEN });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(GoogleReauthRequiredError);
      expect((err as GoogleReauthRequiredError).reason).toBe("invalid_grant");
      expect((err as GoogleReauthRequiredError).requiresReauth).toBe(true);
      // Still a GoogleOAuthError, so existing catch sites keep working.
      expect(err).toBeInstanceOf(GoogleOAuthError);
      expect((err as Error).message).toContain("grant access again");
    }
  });

  describe("does NOT ask for re-consent", () => {
    /**
     * The whole point of the typed error: a caller may retry these and must
     * not send the user to a consent screen over any of them. Each case
     * asserts the NEGATIVE instanceof, because "it threw a GoogleOAuthError"
     * is true of the re-consent error too -- GoogleReauthRequiredError
     * extends it -- so only the negative pins the distinction.
     */
    const transient: [string, () => void][] = [
      ["a 500 from Google", () => stubGoogle({ token: oauthErrorResponse(500, "backend_error") })],
      [
        "a 503 whose body happens to say invalid_grant",
        () =>
          stubGoogle({
            token: () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 503 }),
          }),
      ],
      [
        "a 429 rate limit",
        () => stubGoogle({ token: oauthErrorResponse(429, "rateLimitExceeded") }),
      ],
      [
        "a 400 for a DIFFERENT reason (an operator's misconfiguration, not the user's grant)",
        () => stubGoogle({ token: oauthErrorResponse(400, "invalid_client", "Unauthorized") }),
      ],
      [
        "a 400 that only MENTIONS invalid_grant in its description",
        () =>
          stubGoogle({
            token: oauthErrorResponse(400, "invalid_request", "this is not an invalid_grant"),
          }),
      ],
      [
        "a network failure",
        () =>
          vi.stubGlobal("fetch", async () => {
            throw new Error("getaddrinfo ENOTFOUND oauth2.googleapis.com");
          }),
      ],
      [
        "a non-JSON error page from something in between",
        () =>
          stubGoogle({
            token: () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
          }),
      ],
    ];

    for (const [name, stub] of transient) {
      it(name, async () => {
        stub();
        try {
          await exchangeRefreshToken({ config: CONFIG, refreshToken: STORED_REFRESH_TOKEN });
          expect.unreachable("should have thrown");
        } catch (err) {
          expect(err).toBeInstanceOf(GoogleOAuthError);
          expect(err).not.toBeInstanceOf(GoogleReauthRequiredError);
          expect((err as GoogleOAuthError).requiresReauth).toBe(false);
        }
        vi.unstubAllGlobals();
      });
    }
  });

  it("rejects a 200 that is not a usable refresh response", async () => {
    for (const body of [
      "",
      "<html>not json</html>",
      "[]",
      JSON.stringify({ token_type: "Bearer" }),
      JSON.stringify({ access_token: "" }),
      JSON.stringify({ access_token: 42 }),
    ]) {
      stubGoogle({ token: () => new Response(body, { status: 200 }) });
      const thrown = await exchangeRefreshToken({
        config: CONFIG,
        refreshToken: STORED_REFRESH_TOKEN,
      }).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(GoogleOAuthError);
      // A malformed 200 is Google (or a proxy) misbehaving, not a revoked
      // grant: retryable, and NOT a reason to re-prompt anyone.
      expect(thrown).not.toBeInstanceOf(GoogleReauthRequiredError);
      vi.unstubAllGlobals();
    }
  });

  // ---- describeOAuthError call site 2 of 3 (the !response.ok branch of
  // exchangeRefreshToken). This one has passed its secrets since fe288d1;
  // the assertions below are widened to all four surfaces per f044794.

  it("never puts a token value in the error, however hard the response tries", async () => {
    // The hostile case: an error_description -- free text chosen by the
    // server, and the one field describeOAuthError deliberately DOES
    // surface -- echoing the credentials straight back at us.
    const captured = captureConsole();
    const hostileConfig = { ...CONFIG, clientSecret: SYNTHETIC.clientSecret };

    stubGoogle({
      token: oauthErrorResponse(
        400,
        "invalid_grant",
        `refresh_token=${SYNTHETIC.refreshToken} with client_secret=${SYNTHETIC.clientSecret} was rejected`,
      ),
    });

    const thrown = await exchangeRefreshToken({
      config: hostileConfig,
      refreshToken: SYNTHETIC.refreshToken,
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleReauthRequiredError);
    expectNoCredentialAnywhere(thrown, captured, [SYNTHETIC.refreshToken, SYNTHETIC.clientSecret]);
    // The useful part still survives the scrubbing.
    expect((thrown as Error).message).toContain("invalid_grant");
    expect(captured.calls).toEqual([]);
  });

  it("scrubs a credential that straddles the message's length cap, not just one that fits inside it", async () => {
    // Review finding on fe288d1: describeOAuthError capped the detail at 300
    // characters and the scrub ran AFTERWARDS, so a token cut in half by the
    // cap no longer matched the needle and its first half came through. Its
    // own test asserted `message` only, which is the gap f044794 closes.
    for (const [name, credential] of [
      ["refresh token", SYNTHETIC.refreshToken],
      ["client secret", SYNTHETIC.clientSecret],
    ] as const) {
      const captured = captureConsole();
      const hostileConfig = { ...CONFIG, clientSecret: SYNTHETIC.clientSecret };
      stubGoogle({
        token: oauthErrorResponse(
          400,
          "invalid_grant",
          straddlingDescription(credential, "invalid_grant"),
        ),
      });

      const thrown = await exchangeRefreshToken({
        config: hostileConfig,
        refreshToken: SYNTHETIC.refreshToken,
      }).catch((err: unknown) => err);

      expect(thrown, name).toBeInstanceOf(GoogleReauthRequiredError);
      expectNoCredentialAnywhere(thrown, captured, [credential]);
      expect((thrown as Error).message, name).toContain("[redacted]");
      // The cap still applies to what is left. GoogleReauthRequiredError
      // prefixes its own ~200-character explanation, hence the looser bound.
      expect((thrown as Error).message.length, name).toBeLessThan(700);

      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("prints nothing at all on the happy path", async () => {
    const captured = captureConsole();
    stubGoogle({ token: () => new Response(refreshResponseBody(), { status: 200 }) });

    await exchangeRefreshToken({ config: CONFIG, refreshToken: STORED_REFRESH_TOKEN });

    expect(captured.calls).toEqual([]);
  });
});

describe("grantedScopes", () => {
  it("splits Google's space-delimited scope string", () => {
    expect(grantedScopes(ALL_SCOPES_GRANTED)).toEqual([
      "openid",
      "email",
      "profile",
      GMAIL_READONLY_SCOPE,
    ]);
    expect(grantedScopes("")).toEqual([]);
    expect(grantedScopes("  openid   email  ")).toEqual(["openid", "email"]);
  });
});

describe("revokeGoogleToken", () => {
  it("posts the token to Google's revoke endpoint", async () => {
    const stub = stubGoogle();

    await expect(revokeGoogleToken("1//refresh")).resolves.toBe(true);

    expect(stub.revokeCalls).toHaveLength(1);
    expect(stub.revokeCalls[0].get("token")).toBe("1//refresh");
  });

  it("treats an already-revoked token as success, since that is the desired end state", async () => {
    stubGoogle({ revoke: oauthErrorResponse(400, "invalid_token") });

    await expect(revokeGoogleToken("1//already-gone")).resolves.toBe(true);
  });

  it("raises on any other refusal so the caller can report it honestly", async () => {
    stubGoogle({ revoke: oauthErrorResponse(500, "backend_error") });

    await expect(revokeGoogleToken("1//refresh")).rejects.toThrow(GoogleOAuthError);
  });

  // ---- describeOAuthError call site 3 of 3. The worst of the three before
  // ticket f044794: the token this hands Google is the REFRESH token (see
  // auth/routes.ts, which passes `tokens.refreshToken ?? tokens.accessToken`),
  // the site passed no `secrets`, and routes.ts:510-515 and :843-848 log the
  // thrown message.

  it("scrubs the revoked token when error_description echoes it back", async () => {
    const captured = captureConsole();
    stubGoogle({
      revoke: oauthErrorResponse(
        403,
        "forbidden",
        `token=${SYNTHETIC.refreshToken} does not belong to this client`,
      ),
    });

    const thrown = await revokeGoogleToken(SYNTHETIC.refreshToken).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleOAuthError);
    expectNoCredentialAnywhere(thrown, captured, [SYNTHETIC.refreshToken]);
    expect((thrown as Error).message).toContain("forbidden");
    expect((thrown as Error).message).toContain("[redacted]");
    expect(captured.calls).toEqual([]);
  });

  it("scrubs a revoked token that straddles the 300-character cut", async () => {
    const captured = captureConsole();
    stubGoogle({
      revoke: oauthErrorResponse(
        403,
        "forbidden",
        straddlingDescription(SYNTHETIC.refreshToken, "forbidden"),
      ),
    });

    const thrown = await revokeGoogleToken(SYNTHETIC.refreshToken).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(GoogleOAuthError);
    expectNoCredentialAnywhere(thrown, captured, [SYNTHETIC.refreshToken]);
    expect((thrown as Error).message).toContain("[redacted]");
    expect((thrown as Error).message.length).toBeLessThan(400);
  });

  it("prints nothing at all on the happy path", async () => {
    const captured = captureConsole();
    stubGoogle();

    await expect(revokeGoogleToken(SYNTHETIC.refreshToken)).resolves.toBe(true);

    expect(captured.calls).toEqual([]);
  });
});
