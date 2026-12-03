import { WEB_API_PATH_PREFIX, readWebAppBaseUrl } from "../../auth/config.js";

/**
 * Configuration for Google sign-in -- this app's ONLY way in.
 *
 * Nothing in here is constructed at import or at server start. Every
 * function takes `env` and is called inside a request handler, so an
 * apps/api with no Google credentials at all still boots, still serves
 * /health, /applications, /onboarding/resume and /auth/session, still
 * builds, and still passes the test suite -- and fails only on the two
 * OAuth routes, at request time, with a message naming what to set. That is
 * the same lazy-configuration contract the Postgres pool
 * (src/db/client.ts) follows, and it is deliberate: Nicole has not created
 * the Google Cloud OAuth client yet, so "unset" is the normal state of
 * every machine this runs on today.
 */

/** Thrown when the OAuth client is not configured. Maps to a clear 500. */
export class GoogleOAuthNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleOAuthNotConfiguredError";
  }
}

/**
 * Google's OAuth 2.0 / OpenID Connect endpoints.
 *
 * Hard-coded rather than discovered from
 * https://accounts.google.com/.well-known/openid-configuration: discovery
 * is one more network call on the sign-in path that can fail, and these
 * three URLs have been stable for years and are the ones Google's own
 * documentation tells integrators to post to. If they ever move, the
 * failure is loud (a 404 from a named URL in an error message) rather than
 * subtle.
 */
export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

/** The `iss` claim Google puts in an ID token. Both spellings are legitimate. */
export const GOOGLE_ID_TOKEN_ISSUERS: readonly string[] = [
  "https://accounts.google.com",
  "accounts.google.com",
];

/**
 * Everything this app asks for, in ONE consent screen. This single list is
 * the entire point of the Google-only pivot (ticket 3036c3d): identity and
 * mailbox access are the same grant, so the user says yes once instead of
 * signing in and then being asked for their inbox separately.
 *
 *  * openid  -- asks for an ID token at all (OpenID Connect Core 1.0 §3.1.2.1
 *               requires this scope for the authorization code flow to be
 *               an OIDC request rather than plain OAuth).
 *  * email   -- the `email` and `email_verified` claims. This is the
 *               identity this app keys users on: it feeds
 *               findOrCreateUserByEmail, exactly where the magic-link
 *               address used to go.
 *  * profile -- name/picture claims. Not used by any route today; requested
 *               now because adding a scope later re-prompts every existing
 *               user for consent, and "show the user their own name" is a
 *               certainty for a dashboard that already greets them.
 *  * gmail.readonly -- READ-only mailbox access, the narrowest Gmail scope
 *               that can see message bodies. The tracker only ever needs to
 *               read; gmail.modify or the full gmail scope would let this
 *               app delete someone's mail, which it must never be able to
 *               do even by accident. Note Google classes this as a
 *               RESTRICTED scope: a published app using it needs
 *               verification plus a security assessment, which is Nicole's
 *               call to make on the Google Cloud side, not something code
 *               can arrange.
 */
export const GOOGLE_OAUTH_SCOPES: readonly string[] = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.readonly",
];

/** The one scope that makes the status tracker possible at all. */
export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/**
 * Path of the callback route ON THIS API. Documented here, in one place,
 * because it has to agree in three places that cannot check each other:
 * the route definition (src/auth/routes.ts), the redirect_uri sent to
 * Google, and the "Authorised redirect URI" typed into the Google Cloud
 * console by hand.
 */
export const GOOGLE_CALLBACK_PATH = "/auth/google/callback";

/** Path that starts sign-in. The web app's one CTA points here. */
export const GOOGLE_SIGN_IN_PATH = "/auth/google";

export interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/**
 * The redirect_uri sent to Google and registered in the Google Cloud
 * console.
 *
 * Defaults to the WEB app's origin plus the "/api" proxy prefix --
 * http://localhost:5173/api/auth/google/callback in dev -- NOT to this
 * API's own origin, for the same two reasons the magic link pointed at the
 * web origin:
 *
 *  1. The response to the callback sets the session cookie. Set from the
 *     API's own origin (localhost:3000) it is a third-party cookie
 *     relative to the page at localhost:5173 and silently useless; set
 *     through the proxy it is first-party on the origin the app runs on.
 *  2. It is derived from configuration, never from the incoming request.
 *     Origin/Referer on an inbound request are attacker-controlled, and
 *     redirect_uri is the single most security-critical parameter in the
 *     whole flow -- it is where the authorization code gets delivered.
 *     Building it from a request header would be handing an attacker the
 *     ability to have Google deliver a code for someone else's sign-in to
 *     a host of their choosing. These functions take no request argument
 *     at all, so there is nothing a caller could accidentally pass in.
 *
 * GOOGLE_OAUTH_REDIRECT_URI overrides it for a deployment that is not
 * shaped like "one origin, /api proxied to the API" -- it must match the
 * console entry byte for byte or Google answers redirect_uri_mismatch
 * before the user ever sees a consent screen.
 */
export function buildGoogleRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GOOGLE_OAUTH_REDIRECT_URI?.trim();
  if (override !== undefined && override !== "") {
    let parsed: URL;
    try {
      parsed = new URL(override);
    } catch {
      throw new GoogleOAuthNotConfiguredError(
        `GOOGLE_OAUTH_REDIRECT_URI is not a valid absolute URL (got "${override}"). It must be the full callback URL registered in the Google Cloud console, e.g. http://localhost:5173${WEB_API_PATH_PREFIX}${GOOGLE_CALLBACK_PATH} -- see .env.example.`,
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new GoogleOAuthNotConfiguredError(
        `GOOGLE_OAUTH_REDIRECT_URI must be an http(s) URL (got protocol "${parsed.protocol}"). See .env.example.`,
      );
    }
    return override;
  }

  return `${readWebAppBaseUrl(env)}${WEB_API_PATH_PREFIX}${GOOGLE_CALLBACK_PATH}`;
}

/**
 * Reads the client credentials, or throws naming exactly what is missing.
 *
 * Both are required together: a client id with no secret cannot complete
 * the token exchange, and failing at the redirect step with a clear message
 * is far better than sending the user to Google, having them consent, and
 * only then failing on the way back with their mailbox already granted.
 */
export function readGoogleOAuthConfig(env: NodeJS.ProcessEnv = process.env): GoogleOAuthConfig {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();

  const missing = [
    clientId ? undefined : "GOOGLE_CLIENT_ID",
    clientSecret ? undefined : "GOOGLE_CLIENT_SECRET",
  ].filter((name): name is string => name !== undefined);

  if (missing.length > 0) {
    throw new GoogleOAuthNotConfiguredError(
      `Cannot sign in with Google: ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set. Create an OAuth 2.0 Client ID (type "Web application") at https://console.cloud.google.com/apis/credentials, register ${buildGoogleRedirectUri(env)} as an authorised redirect URI, and set both values (see .env.example). Every other route works without them, so the server starts regardless.`,
    );
  }

  return {
    // Non-null assertions are sound: `missing` is empty here, which is
    // exactly the condition that both are non-empty strings.
    clientId: clientId as string,
    clientSecret: clientSecret as string,
    redirectUri: buildGoogleRedirectUri(env),
  };
}
