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
  constructor(message: string) {
    super(message);
    this.name = "GoogleOAuthError";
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

/** Google's token response. Field names and types are RFC 6749 §5.1 + OIDC §3.1.3.3. */
export interface GoogleTokenResponse {
  accessToken: string;
  /** Absent when Google chose not to issue one (see prompt=consent above). */
  refreshToken: string | null;
  /** Seconds until the access token expires, as Google reported it. */
  expiresInSeconds: number | null;
  /** Space-delimited list of the scopes ACTUALLY granted, which can be narrower than requested. */
  scope: string;
  /** The OIDC ID token. Required: this flow requests the `openid` scope. */
  idToken: string;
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
 */
function describeOAuthError(status: number, body: string): string {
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
  const suffix = detail === "" ? "" : ` -- ${detail.slice(0, 300)}`;
  return `Google answered HTTP ${status}${suffix}`;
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

/**
 * Trades the authorization code for tokens (RFC 6749 §4.1.3).
 *
 * The client secret goes in the POST body rather than an Authorization:
 * Basic header. Both are allowed -- §2.3.1 permits the body form and
 * Google's own documentation uses it -- and the body keeps the secret out
 * of any header-logging middleware.
 */
export async function exchangeAuthorizationCode(
  input: ExchangeCodeInput,
): Promise<GoogleTokenResponse> {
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

  const response = await postForm(GOOGLE_TOKEN_ENDPOINT, form);
  const body = await response.text();

  if (!response.ok) {
    throw new GoogleOAuthError(describeOAuthError(response.status, body));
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
    // This means the `openid` scope did not make it into the request, which
    // is a bug in this app rather than something a user did -- and without
    // an ID token there is no verified identity to sign anyone in as.
    throw new GoogleOAuthError(
      "Google's token response contained no id_token, so there is no verified identity to sign in with",
    );
  }

  return {
    accessToken,
    refreshToken: typeof record.refresh_token === "string" ? record.refresh_token : null,
    expiresInSeconds:
      typeof record.expires_in === "number" && Number.isFinite(record.expires_in)
        ? record.expires_in
        : null,
    scope: typeof record.scope === "string" ? record.scope : "",
    idToken,
  };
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
 * Reads the verified identity out of an ID token that came back IN THE
 * TOKEN ENDPOINT'S RESPONSE BODY -- and nowhere else. The name is long on
 * purpose, because that provenance is the whole security argument.
 *
 * ON NOT VERIFYING THE SIGNATURE. This function does not fetch Google's
 * JWKS and does not check the RS256 signature, and that is a deliberate,
 * spec-sanctioned decision, not an oversight. OpenID Connect Core 1.0
 * §3.1.3.7 step 6 says: "If the ID Token is received via direct
 * communication between the Client and the Token Endpoint (which it is in
 * this flow), the TLS server validation MAY be used to validate the issuer
 * in place of checking the token signature." Every precondition for that
 * sentence holds here:
 *
 *  * The token arrives as the body of OUR OWN outbound HTTPS POST to a
 *    hard-coded https://oauth2.googleapis.com/token (see config.ts), with
 *    Node's default certificate validation on. It is not read from a
 *    request, a query string, a cookie or a header.
 *  * That POST is authenticated with the client secret, so the response is
 *    not something an unauthenticated party can elicit.
 *  * The code being redeemed was bound to a PKCE verifier that never left
 *    this app's cookie on the user's browser.
 *
 * Verifying the signature anyway would add a JWKS fetch, a key cache, a
 * cache-invalidation story and a new way for sign-in to fail, to defend
 * against an attacker who can already MITM TLS to Google -- who could
 * equally serve us their own JWKS. What it WOULD buy is defence in depth
 * against a future refactor that starts feeding this function tokens from
 * somewhere untrusted, and that is a real risk: an ID token accepted from a
 * request parameter with no signature check is a complete authentication
 * bypass. Hence the name, hence this comment, and hence the rule: if an ID
 * token ever needs to be accepted from anywhere other than the token
 * endpoint response, this function must NOT be reused -- a real
 * JWKS-verifying implementation is required instead.
 *
 * Claims are still validated: issuer, audience, expiry, and -- the one that
 * actually matters for account takeover -- `email_verified`.
 */
export function readIdentityFromTokenEndpointIdToken(
  idToken: string,
  expectedClientId: string,
  now: Date = new Date(),
): GoogleIdentity {
  const claims = decodeJwtPayload(idToken);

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

  // `exp` is seconds since the epoch (OIDC §2). No leeway is granted: this
  // token is seconds old, and accepting an expired one buys nothing.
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

  // THE load-bearing check. This app keys accounts on the email address, so
  // an UNVERIFIED email claim would mean anyone who can create a Google
  // account with an arbitrary address typed into it could sign in as the
  // owner of that address here. Google sends this as a real boolean;
  // compared strictly so the string "false" cannot pass as truthy.
  if (claims.email_verified !== true) {
    throw new GoogleEmailUnverifiedError(
      "Google has not verified that email address, so it cannot be used to sign in",
    );
  }

  return {
    subject,
    email,
    name: typeof claims.name === "string" && claims.name.trim() !== "" ? claims.name.trim() : null,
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
  throw new GoogleOAuthError(describeOAuthError(response.status, body));
}
