/**
 * Configuration and timing constants for sign-in and sessions.
 *
 * Sign-in is Google OAuth only (ticket 3036c3d) -- the Google-specific
 * pieces (client credentials, scopes, endpoints, redirect URI) live in
 * src/integrations/google/config.ts. What stays here is everything that is
 * independent of HOW a session got created: the session cookie, its
 * lifetime, and the handful of URLs on the web app that sign-in redirects
 * to.
 */

/** How long a signed-in session lasts before the user must sign in again. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Cookie carrying the opaque session token. */
export const SESSION_COOKIE_NAME = "fjf_session";

/** Cookie carrying the OAuth `state` nonce while the user is away at Google. */
export const OAUTH_STATE_COOKIE_NAME = "fjf_oauth_state";

/** Cookie carrying the PKCE code_verifier while the user is away at Google. */
export const OAUTH_VERIFIER_COOKIE_NAME = "fjf_oauth_verifier";

/**
 * How long a half-finished sign-in stays valid: 15 minutes.
 *
 * This is the window between "we redirected you to Google" and "Google
 * redirected you back", so it only has to cover reading a consent screen
 * and -- the slow case -- signing into a Google account first, possibly
 * with 2FA on a second device. Fifteen minutes covers that comfortably
 * while making an abandoned attempt's cookies clear themselves out rather
 * than sitting in the browser indefinitely. Nothing security-critical
 * depends on the exact number: the `state` nonce is single-use in practice
 * (both cookies are cleared the moment the callback runs) and the
 * authorization code Google issues has its own short life.
 */
export const OAUTH_TRANSACTION_TTL_MS = 15 * 60 * 1000;

/**
 * Path prefix the WEB app (apps/web) proxies through to this API.
 *
 * Sign-in URLs must be on the web origin, not this API's origin, for two
 * independent reasons:
 *
 *  1. The session cookie is set by the response to the OAuth callback. Set
 *     from the API's own origin (localhost:3000) it would be a third-party
 *     cookie relative to the page at localhost:5173 and silently useless;
 *     set via the proxy it is a first-party cookie on the origin the app
 *     actually runs on.
 *  2. Google only redirects to redirect_uri values registered in the Cloud
 *     console, and the one registered there is the web-origin URL (see
 *     src/integrations/google/config.ts).
 *
 * "/api" is the convention already established by apps/web (see
 * apps/web/vite.config.ts's proxy, which strips the prefix before
 * forwarding, and apps/web/src/lib/api.ts, which documents the same prefix
 * for production behind a single reverse proxy).
 */
export const WEB_API_PATH_PREFIX = "/api";

/**
 * Reads WEB_APP_BASE_URL, with .env.example's documented default (Vite's
 * dev server) when unset, and validates it.
 *
 * This value is never derived from the request. .env.example spells out
 * why: Origin/Referer on an inbound request are attacker-controlled, so
 * building a redirect target from them would let a caller steer where a
 * sign-in lands -- and in the OAuth flow, where the authorization code
 * itself gets delivered. Reading it only from the environment is what makes
 * that impossible, so this function takes no request parameter at all --
 * there is nothing a caller could accidentally pass in.
 */
export function readWebAppBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.WEB_APP_BASE_URL?.trim();
  const value = raw === undefined || raw === "" ? "http://localhost:5173" : raw;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(
      `WEB_APP_BASE_URL is not a valid absolute URL (got "${value}"). It must be the web app's origin, e.g. http://localhost:5173 -- see .env.example.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `WEB_APP_BASE_URL must be an http(s) URL (got protocol "${parsed.protocol}"). See .env.example.`,
    );
  }

  // Strip any trailing slash so callers can concatenate a rooted path
  // without producing "//dashboard".
  return value.replace(/\/+$/, "");
}

/** Where a successful sign-in lands. */
export function buildDashboardUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${readWebAppBaseUrl(env)}/dashboard`;
}

/**
 * Where a successful sign-in lands instead, for a user who has a resume
 * linked but has never saved a search_preferences row (ticket b2c6b89) --
 * see src/auth/routes.ts's callback for the findSearchPreferences(userId)
 * check that picks between this and buildDashboardUrl above.
 */
export function buildPreferencesUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${readWebAppBaseUrl(env)}/preferences`;
}

/**
 * Why a sign-in attempt did not finish. These exact strings are what
 * apps/web's splash page matches on to show a message (see
 * apps/web/src/pages/SplashPage.tsx), so they are a contract between the
 * two apps, not free text.
 *
 *  * sign_in_cancelled -- the user said no at Google's consent screen, or
 *    closed it. Not an error; the page says so gently.
 *  * sign_in_expired -- the browser came back without the state/verifier
 *    cookies this app set before the redirect: the attempt is older than
 *    OAUTH_TRANSACTION_TTL_MS, or the cookies were cleared, or the callback
 *    was reached without going through /auth/google first. "Start again" is
 *    the whole remedy.
 *  * email_unverified -- Google has the address but has not verified it, so
 *    it cannot be used as an identity here (see
 *    GoogleTokenResponse.readVerifiedIdentity).
 *  * sign_in_failed -- anything else, deliberately undifferentiated: a
 *    rejected code, an unreachable Google, a misconfigured client. The
 *    detail goes in the server log, not in a URL the user's browser (and
 *    its history, and any proxy in between) keeps.
 *  * resume_required -- ticket 95e99a7: GET /auth/google refused to even
 *    start a sign-in because the browser presented no valid resume
 *    correlation cookie (src/resumes/config.ts). This is the hard gate the
 *    ticket asks for ("no resume, no 'Sign in with Google'") made real on
 *    the server, not just a disabled button -- see that route's comment.
 *    Reachable in normal use only by bypassing/outrunning the disabled
 *    button apps/web renders for the same condition (a direct navigation,
 *    a stale page, or a forged/expired cookie).
 */
export type SignInErrorReason =
  | "sign_in_cancelled"
  | "sign_in_expired"
  | "email_unverified"
  | "sign_in_failed"
  | "resume_required";

/** Where a failed or abandoned sign-in lands. */
export function buildSignInErrorUrl(
  reason: SignInErrorReason,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${readWebAppBaseUrl(env)}/?error=${reason}`;
}

export interface SessionCookieOptions {
  path: string;
  httpOnly: boolean;
  sameSite: "lax";
  secure: boolean;
  maxAge?: number;
}

/**
 * Attributes for the session cookie.
 *
 *  * httpOnly: script on the page can never read the session token, so an
 *    XSS bug cannot exfiltrate it.
 *  * sameSite=lax, NOT strict: the OAuth callback is a top-level navigation
 *    that starts at accounts.google.com, i.e. cross-site. Lax is sent on
 *    exactly that case (top-level GET) while still being withheld from
 *    cross-site POSTs and subresource requests, which is the CSRF-relevant
 *    part. Strict is withheld on cross-site-initiated navigations and their
 *    redirects, which would mean the user arrives at the dashboard
 *    immediately after a successful sign-in still looking logged out.
 *  * secure: on whenever the web app is served over https, off for plain
 *    http dev. Hard-coding `true` would make the cookie silently
 *    unstorable on http://localhost and break local sign-in; hard-coding
 *    `false` would let a deployed session token travel in clear text.
 *    Deriving it from the configured (not request-supplied) base URL gets
 *    both right with nothing extra to remember.
 *  * maxAge matches the DB row's expires_at. The DB is the authority --
 *    the cookie expiring is a client-side courtesy, and a client that
 *    ignores it gains nothing because findSessionUser also checks
 *    expires_at.
 */
export function sessionCookieOptions(env: NodeJS.ProcessEnv = process.env): SessionCookieOptions {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: readWebAppBaseUrl(env).startsWith("https:"),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  };
}

/**
 * Attributes for the two short-lived cookies that carry a sign-in attempt's
 * `state` nonce and PKCE verifier across the trip to Google.
 *
 * Same httpOnly/secure reasoning as the session cookie. Two differences
 * that matter:
 *
 *  * sameSite MUST be lax, for a stronger reason than the session cookie's:
 *    these cookies are READ on the callback request, which is a cross-site
 *    top-level navigation from accounts.google.com. Under `strict` the
 *    browser would not send them at all, and every single sign-in would
 *    fail its own state check. (This is also why they cannot be `none`
 *    without `secure`, which is why `secure` is derived the same way.)
 *  * maxAge is minutes, not weeks: an abandoned attempt should stop being
 *    a live half-transaction quickly, and these cookies are useless the
 *    moment the callback has run (it clears them).
 *
 * Path is "/" rather than the callback's own path because the browser only
 * sends a cookie whose path is a prefix of the request path, and these are
 * set on a response to /auth/google but read on a request to
 * /auth/google/callback -- which, through the web app's proxy, the browser
 * sees as /api/auth/google/callback. "/" is the one value that is correct
 * for every deployment shape, including one where the API is mounted
 * somewhere other than /api.
 */
export function oauthTransactionCookieOptions(
  env: NodeJS.ProcessEnv = process.env,
): SessionCookieOptions {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: readWebAppBaseUrl(env).startsWith("https:"),
    maxAge: Math.floor(OAUTH_TRANSACTION_TTL_MS / 1000),
  };
}
