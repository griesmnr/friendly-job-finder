import { createHash, randomBytes } from "node:crypto";
import {
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_ID_TOKEN_ISSUERS,
  GOOGLE_OAUTH_SCOPES,
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  type GoogleOAuthConfig,
} from "./config.js";

/**
 * The OAuth 2.0 authorization code flow against Google, by hand.
 *
 * No googleapis / google-auth-library SDK, for the same reason
 * src/email/sender.ts called SendGrid and Resend over plain HTTPS before
 * it was deleted: the whole of this app's use of Google's OAuth surface is
 * one GET redirect, one POST to the token endpoint and one POST to the
 * revoke endpoint, all of it standardised. google-auth-library drags in a
 * transitive tree (gaxios, gcp-metadata, gtoken, google-logging-utils) to
 * wrap three HTTP calls, and its auth-discovery behaviour -- falling back
 * to GCP metadata servers and ambient Application Default Credentials --
 * is actively undesirable in a container that should only ever use the one
 * client it was configured with.
 *
 * Everything here follows published, stable specifications rather than
 * guesswork, which matters because this had to be written before the real
 * Google Cloud client existed to test against:
 *
 *  * RFC 6749 (OAuth 2.0): §4.1.1 authorization request, §4.1.3 token
 *    request, §5.1 token response, §5.2 error response.
 *  * RFC 7636 (PKCE): §4.1-4.2 code_verifier/code_challenge (S256).
 *  * RFC 7009 (token revocation) -- Google's revoke endpoint takes the
 *    same `token` parameter.
 *  * OpenID Connect Core 1.0: §3.1.3.3 ID token in the token response,
 *    §3.1.3.7 ID token validation, §5.1 standard claims (email,
 *    email_verified, sub, name).
 *
 * Google-specific additions on top of those, all documented by Google and
 * none invented here: `access_type=offline` (required to be issued a
 * refresh token at all) and `prompt=consent` (required to be RE-issued one
 * on a repeat authorization; Google returns refresh_token only on a fresh
 * grant otherwise).
 */

/** How long to wait on one of Google's endpoints before giving up. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Thrown when Google rejected a request, or could not be reached. */
export class GoogleOAuthError extends Error {
  /**
   * Whether this failure means the USER has to grant access again, as
   * opposed to something that may well work on the next attempt.
   *
   * False here; overridden to true by GoogleReauthRequiredError below. It is
   * a FIELD rather than only a subclass so that "retry or re-consent" is a
   * single boolean test instead of an `instanceof` ordering puzzle:
   * GoogleReauthRequiredError IS-A GoogleOAuthError, so a caller that tests
   * the base class first and retries on it would retry a permanently revoked
   * grant forever, which is precisely the loop ticket fe288d1 exists to
   * prevent.
   */
  readonly requiresReauth: boolean = false;

  constructor(message: string) {
    super(message);
    this.name = "GoogleOAuthError";
  }
}

/** Why a grant can no longer produce an access token. */
export type GoogleReauthReason =
  /** Google rejected the stored refresh token: revoked, expired, or for another client. */
  | "invalid_grant"
  /** There is no stored Google grant for this user at all. */
  | "no_grant"
  /** There is a grant, but Google never issued (or we never stored) a refresh token. */
  | "no_refresh_token";

/**
 * Thrown when this user's Google grant cannot produce an access token and
 * retrying will never change that -- they have to go through consent again.
 *
 * This is the distinction callers actually need, and the reason it is a
 * separate class rather than one more GoogleOAuthError message: a network
 * blip or a Google 5xx is a "try again in a minute" with NO user-visible
 * consequence, while a revoked refresh token is a dead end until the user
 * re-grants, which does have one (a "reconnect Gmail" prompt). Conflating
 * them produces either a retry loop against an error that cannot clear, or a
 * spurious "reconnect your account" shown for a transient outage.
 *
 * A subclass of GoogleOAuthError rather than a sibling, following
 * GoogleEmailUnverifiedError above, so that existing `catch (err) { if (err
 * instanceof GoogleOAuthError) }` sites keep classifying it as "a Google
 * problem" -- but see `requiresReauth` for why they must consult the field
 * before deciding to retry.
 */
export class GoogleReauthRequiredError extends GoogleOAuthError {
  override readonly requiresReauth = true;
  readonly reason: GoogleReauthReason;

  constructor(reason: GoogleReauthReason, message: string) {
    super(message);
    this.name = "GoogleReauthRequiredError";
    this.reason = reason;
  }
}

/** Thrown when the identity in Google's response cannot be trusted or used. */
export class GoogleIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleIdentityError";
  }
}

/**
 * Thrown specifically when Google has the address but has not verified it.
 *
 * A subclass rather than one more GoogleIdentityError message, because this
 * is the only identity failure that is the USER's situation rather than a
 * bug or an attack, and it is the only one the callback route turns into a
 * distinct, actionable message ("email_unverified") instead of the generic
 * "sign-in failed".
 */
export class GoogleEmailUnverifiedError extends GoogleIdentityError {
  constructor(message: string) {
    super(message);
    this.name = "GoogleEmailUnverifiedError";
  }
}

export interface PkcePair {
  /** The secret. Stays in a cookie on the user's browser; never sent to Google in the first leg. */
  verifier: string;
  /** SHA-256 of the verifier, base64url. Sent to Google with the authorization request. */
  challenge: string;
}

/**
 * Generates a PKCE verifier/challenge pair (RFC 7636, S256 method).
 *
 * PKCE is not strictly required for a confidential client like this one --
 * the token exchange is already authenticated with the client secret -- but
 * RFC 9700 (OAuth 2.0 Security Best Current Practice) §2.1.1 recommends it
 * for ALL clients, including confidential ones, specifically because it
 * closes authorization-code injection: an attacker who gets hold of a
 * victim's code (a leaked Referer, a shared browser, a logged URL) cannot
 * redeem it, because they do not have the verifier sitting in the victim's
 * cookie jar. It costs about fifteen lines here, so there is no reason not
 * to.
 *
 * 32 random bytes as base64url is 43 characters, which is the minimum
 * length RFC 7636 §4.1 allows (43-128) and uses only the unreserved
 * characters it requires.
 */
export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

/** An unguessable value for the `state` parameter (CSRF defence). */
export function createStateValue(): string {
  return randomBytes(32).toString("base64url");
}

export interface AuthorizationUrlInput {
  config: GoogleOAuthConfig;
  state: string;
  codeChallenge: string;
  /**
   * Pre-fills the account chooser. Only ever set from an email the user
   * typed; absent today -- there is no sign-in form to type into.
   */
  loginHint?: string;
}

/**
 * Builds the URL to send the browser to -- Google's consent screen, asking
 * for identity and Gmail read access together.
 */
export function buildAuthorizationUrl(input: AuthorizationUrlInput): string {
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  const params = url.searchParams;

  params.set("client_id", input.config.clientId);
  params.set("redirect_uri", input.config.redirectUri);
  params.set("response_type", "code");
  // Space-delimited, per RFC 6749 §3.3. URLSearchParams percent-encodes the
  // spaces, which is what Google expects.
  params.set("scope", GOOGLE_OAUTH_SCOPES.join(" "));
  params.set("state", input.state);
  params.set("code_challenge", input.codeChallenge);
  params.set("code_challenge_method", "S256");

  // Without access_type=offline Google issues an access token only, which
  // expires in an hour and cannot be renewed -- the background sync this
  // app exists for would then work for exactly one hour after each manual
  // sign-in.
  params.set("access_type", "offline");

  // Google omits refresh_token when the user has already granted these
  // scopes and is simply signing in again. Since sign-in and Gmail access
  // are now the same grant, every sign-in is also the moment we might need
  // to (re-)store a refresh token -- e.g. after the stored one was revoked
  // or lost -- so consent is requested explicitly to guarantee one comes
  // back. The cost is an extra screen on each sign-in; see
  // upsertGoogleOAuthToken, which never overwrites a stored refresh token
  // with nothing if Google does omit it anyway.
  params.set("prompt", "consent");

  // Asks Google to include scopes the user has previously granted this
  // client in the new grant, so re-consenting cannot silently narrow an
  // existing grant.
  params.set("include_granted_scopes", "true");

  if (input.loginHint !== undefined && input.loginHint !== "") {
    params.set("login_hint", input.loginHint);
  }

  return url.toString();
}

/**
 * Pulls the human-readable complaint out of an OAuth error response
 * (RFC 6749 §5.2: `{ error, error_description, error_uri }`).
 *
 * Deliberately NOT "include the response body", and deliberately NOT
 * "include the request body". The request we just sent carries the client
 * secret, the authorization code and the PKCE verifier; the response can
 * carry access and refresh tokens. An error path that pastes either into an
 * exception message -- which is then logged -- is precisely how a
 * credential ends up in a log file. This takes only the two standard error
 * fields and caps the length.
 *
 * `secrets` are scrubbed from the detail BEFORE it is capped. The order is
 * load-bearing: a token that straddles the 300-character cut would survive a
 * scrub run afterwards, because the full-length needle no longer matches the
 * truncated text -- leaving a token prefix in the message. Found in review of
 * ticket fe288d1 with a 105-character refresh token after ~245 characters of
 * description: 40 characters of it came through.
 *
 * `secrets` is REQUIRED and deliberately has no default. It used to default
 * to `[]`, which meant a call site opted out of scrubbing by saying nothing
 * -- and two of the three did, so a hostile `error_description` put a whole
 * refresh token or client secret into a thrown-then-logged message
 * (ticket f044794). Required, the compiler enumerates the call sites
 * instead. Pass every credential the failing request CARRIED, even when the
 * list is empty for a documented reason: `[]` written out is a decision,
 * `[]` by omission is an accident.
 */
function describeOAuthError(
  status: number,
  body: string,
  secrets: readonly (string | null)[],
): string {
  let detail = "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      const code = typeof record.error === "string" ? record.error : "";
      const description =
        typeof record.error_description === "string" ? record.error_description : "";
      detail = [code, description].filter((part) => part !== "").join(": ");
    }
  } catch {
    // Non-JSON error body (a proxy's HTML page, say) -- status alone it is.
  }
  const scrubbed = withoutSecretValues(detail, secrets);
  const suffix = scrubbed === "" ? "" : ` -- ${scrubbed.slice(0, 300)}`;
  return `Google answered HTTP ${status}${suffix}`;
}

/**
 * Last line of defence against a token reaching a log: removes the literal
 * token values from a message before it becomes an exception.
 *
 * describeOAuthError above already refuses to echo request or response
 * bodies, which is the structural fix. This is the belt to that pair of
 * braces, and it is not hypothetical paranoia: `error_description` is free
 * text chosen by the SERVER, so the one field a credential could ride home
 * in is the one field we deliberately do surface. Scrubbing the values we
 * sent costs a string compare on a path that only runs when something has
 * already failed.
 *
 * Values shorter than 12 characters are ignored, so a short or empty secret
 * in a misconfigured test environment cannot turn this into a search-and-
 * replace that mangles unrelated text (and `split("")` on an empty needle
 * would shred the message entirely).
 */
function withoutSecretValues(message: string, secrets: readonly (string | null)[]): string {
  let scrubbed = message;
  for (const secret of secrets) {
    if (secret === null || secret.length < 12) continue;
    scrubbed = scrubbed.split(secret).join("[redacted]");
  }
  return scrubbed;
}

async function postForm(url: string, form: URLSearchParams): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Network failure or timeout. The cause's message is a DNS or socket
    // error, never our payload, so it is safe to surface.
    throw new GoogleOAuthError(`could not reach Google at ${url}: ${(err as Error).message}`);
  }
}

export interface ExchangeCodeInput {
  config: GoogleOAuthConfig;
  code: string;
  codeVerifier: string;
}

export interface GoogleIdentity {
  /** Google's stable, never-reused account identifier (OIDC `sub`). */
  subject: string;
  /** The user's verified email address. This is what identifies the account here. */
  email: string;
  /** The `name` claim, when `profile` was granted. */
  name: string | null;
}

interface IdTokenClaims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
}

function decodeJwtPayload(idToken: string): IdTokenClaims {
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new GoogleIdentityError("Google's id_token is not a three-part JWT");
  }
  let json: string;
  try {
    json = Buffer.from(parts[1], "base64url").toString("utf8");
  } catch {
    throw new GoogleIdentityError("Google's id_token payload is not valid base64url");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new GoogleIdentityError("Google's id_token payload is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new GoogleIdentityError("Google's id_token payload is not a JSON object");
  }
  return parsed as IdTokenClaims;
}

/**
 * The construction capability for GoogleTokenResponse. Module-private and
 * NEVER exported -- see the class comment below for why that matters.
 */
const CONSTRUCT_KEY: unique symbol = Symbol("GoogleTokenResponse.construct");

/**
 * Google's token response, and the only thing that can read an identity out
 * of it.
 *
 * A CLASS, not the interface this used to be, and that is a security
 * decision rather than a style one. The identity check below trusts its ID
 * token WITHOUT verifying the token's signature, which is only sound
 * because of where that token came from (see readVerifiedIdentity). The
 * previous shape of this code -- an exported function taking a bare
 * `idToken: string` -- made that provenance a naming convention and a
 * comment asking people not to misuse it. Nothing stopped a later caller
 * from passing a string pulled out of a query parameter, a cookie or a
 * request body, and that call would have compiled, run, and been a complete
 * authentication bypass.
 *
 * So provenance is now structural, and enforced at RUNTIME, not only by the
 * type checker:
 *
 *  * The constructor demands CONSTRUCT_KEY as its first argument and throws
 *    before doing anything else if it gets anything else. CONSTRUCT_KEY is a
 *    Symbol created in this module and never exported, so no code outside
 *    this file can produce it -- a Symbol cannot be forged by recreating it
 *    with the same description. This is the guard that actually holds:
 *    `private constructor` (below) is a TypeScript compile-time check only,
 *    and on its own a deliberate `Reflect.construct(GoogleTokenResponse,
 *    [...])` or `new (GoogleTokenResponse as any)(...)` would call the
 *    constructor function just fine and produce a genuine instance holding
 *    an ID token of the caller's choosing. With the key check, both throw
 *    before #idToken is ever assigned. The only code that passes the key is
 *    exchangeAuthorizationCode() below, after a successful HTTPS POST to the
 *    hard-coded token endpoint.
 *  * The constructor is also `private`, so the mistake is caught at compile
 *    time too, rather than first being discovered as a runtime throw.
 *  * `#idToken` is a true private field, which makes this class NOMINALLY
 *    typed: no object literal, however carefully shaped, is assignable to
 *    GoogleTokenResponse. And because it is a real JavaScript private
 *    field, not just a TypeScript one, an object that did not come out of
 *    this constructor -- a `{...} as GoogleTokenResponse` assertion, or
 *    Object.create(GoogleTokenResponse.prototype) -- throws a TypeError the
 *    moment readVerifiedIdentity touches `this.#idToken`.
 *  * The raw ID token is not readable from outside at all, so it cannot be
 *    extracted here and fed to something else later.
 *
 * Every forging route the reviews found -- type assertion, prototype
 * swap, Reflect.construct, an `as any` new -- is pinned by a test that it
 * throws rather than authenticating anyone.
 *
 * Field names and types below follow RFC 6749 §5.1 and OIDC §3.1.3.3.
 */
export class GoogleTokenResponse {
  readonly accessToken: string;
  /** Absent when Google chose not to issue one (see prompt=consent above). */
  readonly refreshToken: string | null;
  /** Seconds until the access token expires, as Google reported it. */
  readonly expiresInSeconds: number | null;
  /** Space-delimited list of the scopes ACTUALLY granted, which can be narrower than requested. */
  readonly scope: string;

  /**
   * The OIDC ID token, kept private. Deliberately not exposed: the ONLY
   * legitimate thing to do with it is readVerifiedIdentity() below, and a
   * public getter would hand the next developer back exactly the footgun
   * this class exists to remove.
   */
  readonly #idToken: string;

  private constructor(
    key: typeof CONSTRUCT_KEY,
    fields: {
      accessToken: string;
      refreshToken: string | null;
      expiresInSeconds: number | null;
      scope: string;
      idToken: string;
    },
  ) {
    // Checked FIRST, before any field is touched: this is the runtime half of
    // `private`, which TypeScript alone does not enforce.
    if (key !== CONSTRUCT_KEY) {
      throw new TypeError(
        "GoogleTokenResponse cannot be constructed directly; use GoogleTokenResponse.exchangeAuthorizationCode()",
      );
    }
    this.accessToken = fields.accessToken;
    this.refreshToken = fields.refreshToken;
    this.expiresInSeconds = fields.expiresInSeconds;
    this.scope = fields.scope;
    this.#idToken = fields.idToken;
  }

  /**
   * Trades the authorization code for tokens (RFC 6749 §4.1.3). The one and
   * only way to obtain a GoogleTokenResponse.
   *
   * The client secret goes in the POST body rather than an Authorization:
   * Basic header. Both are allowed -- §2.3.1 permits the body form and
   * Google's own documentation uses it -- and the body keeps the secret out
   * of any header-logging middleware.
   */
  static async exchangeAuthorizationCode(input: ExchangeCodeInput): Promise<GoogleTokenResponse> {
    const form = new URLSearchParams({
      code: input.code,
      client_id: input.config.clientId,
      client_secret: input.config.clientSecret,
      // Must be byte-identical to the one in the authorization request
      // (§4.1.3) -- which is why it comes from the same single builder.
      redirect_uri: input.config.redirectUri,
      grant_type: "authorization_code",
      code_verifier: input.codeVerifier,
    });

    // GOOGLE_TOKEN_ENDPOINT is a module constant (see ./config.ts): a
    // hard-coded https:// URL that no request, header or environment
    // variable can influence. That is load-bearing for
    // readVerifiedIdentity below, not incidental.
    const response = await postForm(GOOGLE_TOKEN_ENDPOINT, form);
    const body = await response.text();

    if (!response.ok) {
      // Every credential the form above carried, scrubbed inside
      // describeOAuthError so the scrub runs before its length cap. The
      // client secret is the long-lived one; the authorization code and the
      // PKCE verifier are single-use, but a code is redeemable for a refresh
      // token while it lives and a verifier is the thing that proves the
      // redemption is ours -- none of the three belongs in a log line.
      throw new GoogleOAuthError(
        describeOAuthError(response.status, body, [
          input.config.clientSecret,
          input.code,
          input.codeVerifier,
        ]),
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new GoogleOAuthError("Google's token response was not valid JSON");
    }
    if (parsed === null || typeof parsed !== "object") {
      throw new GoogleOAuthError("Google's token response was not a JSON object");
    }
    const record = parsed as Record<string, unknown>;

    const accessToken = typeof record.access_token === "string" ? record.access_token : "";
    if (accessToken === "") {
      throw new GoogleOAuthError("Google's token response contained no access_token");
    }

    const idToken = typeof record.id_token === "string" ? record.id_token : "";
    if (idToken === "") {
      // This means the `openid` scope did not make it into the request,
      // which is a bug in this app rather than something a user did -- and
      // without an ID token there is no verified identity to sign anyone in
      // as.
      throw new GoogleOAuthError(
        "Google's token response contained no id_token, so there is no verified identity to sign in with",
      );
    }

    return new GoogleTokenResponse(CONSTRUCT_KEY, {
      accessToken,
      refreshToken: typeof record.refresh_token === "string" ? record.refresh_token : null,
      expiresInSeconds:
        typeof record.expires_in === "number" && Number.isFinite(record.expires_in)
          ? record.expires_in
          : null,
      scope: typeof record.scope === "string" ? record.scope : "",
      idToken,
    });
  }

  /**
   * Reads the verified identity out of this response's ID token.
   *
   * ON NOT VERIFYING THE SIGNATURE. This does not fetch Google's JWKS and
   * does not check the RS256 signature, and that is a deliberate,
   * spec-sanctioned decision. OpenID Connect Core 1.0 §3.1.3.7 step 6 says:
   * "If the ID Token is received via direct communication between the
   * Client and the Token Endpoint (which it is in this flow), the TLS
   * server validation MAY be used to validate the issuer in place of
   * checking the token signature." Every precondition for that sentence
   * holds, and -- unlike in the earlier version of this code -- the type
   * system now holds them rather than a comment:
   *
   *  * The token arrived as the body of this class's OWN outbound HTTPS
   *    POST to a hard-coded https://oauth2.googleapis.com/token, with
   *    Node's default certificate validation on. It cannot have come from
   *    a request, a query string, a cookie or a header, because the only
   *    code that can put a value in #idToken is
   *    exchangeAuthorizationCode above: the constructor refuses to run
   *    without the module-private CONSTRUCT_KEY (a runtime check, not just
   *    `private`), and the `#idToken` private field means nothing that did
   *    not come out of that constructor can be read as an instance.
   *  * That POST is authenticated with the client secret, so the response
   *    is not something an unauthenticated party can elicit.
   *  * The code being redeemed was bound to a PKCE verifier that never
   *    left this app's HttpOnly cookie on the user's browser.
   *
   * Verifying the signature anyway would add a JWKS fetch, a key cache, a
   * cache-invalidation story and a new way for sign-in to fail, to defend
   * against an attacker who can already MITM TLS to Google -- who could
   * equally serve us their own JWKS. The defence-in-depth argument for
   * doing it anyway was "a future refactor might feed this function a
   * token from somewhere untrusted"; that refactor is now a compile error,
   * and forcing it past the compiler is a runtime throw -- which is a better answer than a signature check would have been.
   *
   * If an ID token ever has to be accepted from anywhere OTHER than this
   * class's own token-endpoint response -- a client-side flow, a
   * Google-issued assertion forwarded by something else -- it must NOT be
   * routed through here. That needs a separate, real JWKS-verifying
   * implementation.
   *
   * Claims are still validated: issuer, audience, expiry, and -- the one
   * that actually matters for account takeover -- `email_verified`.
   */
  readVerifiedIdentity(expectedClientId: string, now: Date = new Date()): GoogleIdentity {
    const claims = decodeJwtPayload(this.#idToken);

    const issuer = typeof claims.iss === "string" ? claims.iss : "";
    if (!GOOGLE_ID_TOKEN_ISSUERS.includes(issuer)) {
      throw new GoogleIdentityError("Google's id_token was not issued by accounts.google.com");
    }

    // `aud` is the client id this token was minted for. Checking it is what
    // stops a token Google issued for a DIFFERENT application from being
    // accepted here (OIDC §3.1.3.7 step 3). `aud` may legitimately be a
    // single string or an array of strings.
    const audience = claims.aud;
    const audienceMatches = Array.isArray(audience)
      ? audience.includes(expectedClientId)
      : audience === expectedClientId;
    if (!audienceMatches) {
      throw new GoogleIdentityError("Google's id_token was issued for a different OAuth client");
    }

    // `exp` is seconds since the epoch (OIDC §2). No leeway is granted:
    // this token is seconds old, and accepting an expired one buys nothing.
    const exp = typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp : null;
    if (exp === null) {
      throw new GoogleIdentityError("Google's id_token has no usable exp claim");
    }
    if (exp * 1000 <= now.getTime()) {
      throw new GoogleIdentityError("Google's id_token has already expired");
    }

    const subject = typeof claims.sub === "string" ? claims.sub.trim() : "";
    if (subject === "") {
      throw new GoogleIdentityError("Google's id_token has no sub claim");
    }

    const email = typeof claims.email === "string" ? claims.email.trim() : "";
    if (email === "") {
      throw new GoogleIdentityError(
        "Google's id_token carries no email address, so there is no identity to sign in as",
      );
    }

    // THE load-bearing check. This app keys accounts on the email address,
    // so an UNVERIFIED email claim would mean anyone who can create a
    // Google account with an arbitrary address typed into it could sign in
    // as the owner of that address here. Google sends this as a real
    // boolean; compared strictly so the string "false" cannot pass as
    // truthy.
    if (claims.email_verified !== true) {
      throw new GoogleEmailUnverifiedError(
        "Google has not verified that email address, so it cannot be used to sign in",
      );
    }

    return {
      subject,
      email,
      name:
        typeof claims.name === "string" && claims.name.trim() !== "" ? claims.name.trim() : null,
    };
  }
}

export interface RefreshAccessTokenInput {
  config: GoogleOAuthConfig;
  /** The PLAINTEXT refresh token, straight from readGoogleTokens(). */
  refreshToken: string;
}

/**
 * What Google sends back for a refresh (RFC 6749 §5.1 minus the bits a
 * refresh never carries).
 *
 * Deliberately NOT a GoogleTokenResponse. A refresh response has no
 * `id_token` -- Google does not re-assert identity on a refresh -- and
 * GoogleTokenResponse's entire reason for existing is to be the provenance
 * proof for an ID token it is allowed to trust unverified. Minting one here
 * with an empty or synthesised id_token would weaken exactly the invariant
 * that class enforces, for the sake of reusing four fields.
 */
export interface RefreshedGoogleAccessToken {
  accessToken: string;
  /** Seconds until the new access token expires, as Google reported it. */
  expiresInSeconds: number | null;
  /**
   * A REPLACEMENT refresh token, when Google chose to rotate ours.
   *
   * Normally absent: Google's refresh tokens are long-lived and reusable, so
   * a refresh response usually omits this and the stored token stays good.
   * It is handled anyway because the one time it is present is the one time
   * ignoring it would break the grant permanently.
   */
  refreshToken: string | null;
  /** The scopes this access token actually carries. May be narrower than the grant. */
  scope: string;
}

/**
 * Was this an `invalid_grant`, i.e. a refresh token Google will never accept
 * again?
 *
 * Two conditions, both required:
 *
 *  * The parsed `error` field equals "invalid_grant" EXACTLY. Not
 *    `body.includes("invalid_grant")`: a proxy's error page, or an
 *    `error_description` mentioning the string, would otherwise be read as a
 *    permanent revocation and send the user to a re-consent screen they did
 *    not need.
 *  * The status is in the 4xx range. RFC 6749 §5.2 puts invalid_grant at
 *    400, and the whole point of this function is telling "this user must
 *    re-consent" apart from "Google is having a bad minute" -- so a 5xx is
 *    treated as transient no matter what its body says.
 */
function isInvalidGrant(status: number, body: string): boolean {
  if (status < 400 || status >= 500) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object") return false;
    return (parsed as Record<string, unknown>).error === "invalid_grant";
  } catch {
    return false;
  }
}

/**
 * Trades a stored refresh token for a fresh access token (RFC 6749 §6).
 *
 * The protocol half of the access-token story; the caching, persistence and
 * single-flight half lives in ./access-token.ts, which is what application
 * code should call. This function is deliberately stateless: it reads no
 * database and writes none, so it can be reasoned about (and tested) as
 * "what does Google say to this one request".
 *
 * Note what is NOT sent: no `redirect_uri` (§6 does not take one) and no
 * `scope` (omitting it asks for the same scopes as the original grant, which
 * is what we want -- naming a narrower set here would silently downgrade the
 * token, and a wider one is rejected).
 *
 * Throws GoogleReauthRequiredError for an invalid_grant, GoogleOAuthError
 * for everything else -- a network failure, a timeout, a 5xx, or a response
 * that does not parse. Neither message ever contains a token value; see
 * describeOAuthError and withoutSecretValues above.
 */
export async function exchangeRefreshToken(
  input: RefreshAccessTokenInput,
): Promise<RefreshedGoogleAccessToken> {
  const form = new URLSearchParams({
    client_id: input.config.clientId,
    client_secret: input.config.clientSecret,
    refresh_token: input.refreshToken,
    grant_type: "refresh_token",
  });

  const response = await postForm(GOOGLE_TOKEN_ENDPOINT, form);
  const body = await response.text();

  if (!response.ok) {
    // Both values this request CARRIED, scrubbed from the one field of
    // Google's error body that describeOAuthError passes through -- inside
    // describeOAuthError, so the scrub runs before its length cap.
    const described = describeOAuthError(response.status, body, [
      input.refreshToken,
      input.config.clientSecret,
    ]);
    if (isInvalidGrant(response.status, body)) {
      throw new GoogleReauthRequiredError(
        "invalid_grant",
        `Google will not accept this user's stored Google refresh token any more, so they have to grant access again -- it was revoked, expired, or issued to a different OAuth client. ${described}`,
      );
    }
    throw new GoogleOAuthError(described);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new GoogleOAuthError("Google's refresh response was not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new GoogleOAuthError("Google's refresh response was not a JSON object");
  }
  const record = parsed as Record<string, unknown>;

  const accessToken = typeof record.access_token === "string" ? record.access_token : "";
  if (accessToken === "") {
    throw new GoogleOAuthError("Google's refresh response contained no access_token");
  }

  return {
    accessToken,
    expiresInSeconds:
      typeof record.expires_in === "number" && Number.isFinite(record.expires_in)
        ? record.expires_in
        : null,
    refreshToken: typeof record.refresh_token === "string" ? record.refresh_token : null,
    scope: typeof record.scope === "string" ? record.scope : "",
  };
}

/** Did the user actually grant Gmail read access, or did they untick it? */
export function grantedScopes(scope: string): string[] {
  return scope.split(/\s+/).filter((part) => part !== "");
}

/**
 * Asks Google to revoke a grant (RFC 7009; Google's /revoke endpoint).
 *
 * Pass the REFRESH token when there is one: revoking a refresh token
 * revokes the whole grant, access tokens included. Revoking only an access
 * token leaves the refresh token -- the long-lived credential -- alive.
 *
 * Returns true when Google confirmed the revocation. A 400 with
 * `invalid_token` means the token was already revoked or expired, which is
 * the desired end state, so it counts as success; anything else is
 * reported as a failure for the caller to decide about.
 */
export async function revokeGoogleToken(token: string): Promise<boolean> {
  const response = await postForm(GOOGLE_REVOKE_ENDPOINT, new URLSearchParams({ token }));
  if (response.ok) {
    return true;
  }

  const body = await response.text();
  if (response.status === 400 && body.includes("invalid_token")) {
    return true;
  }
  // `token` is the one value this request carried, and on the path that
  // matters it is the REFRESH token -- the longest-lived credential this app
  // holds. Scrubbed inside describeOAuthError, before its length cap.
  throw new GoogleOAuthError(describeOAuthError(response.status, body, [token]));
}
