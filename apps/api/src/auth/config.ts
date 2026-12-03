/**
 * Configuration and timing constants for magic-link sign-in.
 */

/**
 * How long an emailed sign-in link stays valid: 20 minutes.
 *
 * The window has to cover the slowest realistic "request link -> email is
 * delivered -> person notices it and clicks" round trip. Transactional mail
 * is usually seconds, but greylisting at the recipient's server routinely
 * delays a first message by several minutes, and people switch to their
 * phone to read it. Much below ~15 minutes and ordinary users start hitting
 * expired links; much above ~30 and a link sitting in an unattended,
 * already-compromised or shared inbox stays usable for no good reason. 20
 * minutes sits in the middle of that band.
 *
 * Note this is the OUTER bound only -- the token is single-use, so the
 * normal lifetime of a link is "until it is clicked once".
 */
export const MAGIC_LINK_TTL_MS = 20 * 60 * 1000;

/** How long a signed-in session lasts before the user must sign in again. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Cookie carrying the opaque session token. */
export const SESSION_COOKIE_NAME = "fjf_session";

/**
 * Rate limit for POST /auth/magic-link: how many requests a single source
 * IP may make before getting a 429.
 *
 * Dimension chosen: per-IP, not per-email. The risk this closes (flagged in
 * review of the magic-link ticket) is cost/nuisance -- an automated client
 * hammering the route burns our email-provider quota and, at volume, could
 * make the service rate-limit or suspend our provider account. That risk
 * scales with how fast a single client can fire requests, which is exactly
 * what a per-IP limiter bounds. It is not an anti-enumeration measure
 * (POST /auth/magic-link already answers identically regardless of whether
 * the address has an account, limiter or not).
 *
 * This BOUNDS the abuse, it does not eliminate it: at this limit, one IP
 * can still make 10 requests/minute indefinitely -- 14,400/day to a single
 * address. That is real mailbombing, and at that volume it would exhaust a
 * typical free-tier provider quota (e.g. Resend's 3,000/month) in about 5
 * hours. The point of this limiter is to make that cost deliberate and
 * slow instead of free and instantaneous (which is what "no rate limit at
 * all" meant), not to make sustained single-IP abuse impossible. Getting
 * closer to "impossible" would mean a much lower limit, which starts
 * fighting legitimate retries, or a smarter (e.g. exponentially backing
 * off, or multi-tier) limiter -- out of scope for the "doesn't need to be
 * sophisticated" v1 this ticket asked for.
 *
 * Per-email limiting was considered and deliberately left out of v1: it
 * would require parsing/validating the body before the limiter can even
 * run (today it's a cheap preHandler keyed on nothing but the connection),
 * and it only helps against a distributed (many-IP) attacker targeting one
 * address specifically -- a real but lower-severity residual risk (inbox
 * nuisance to that one person, not cost to us) that the ticket's "doesn't
 * need to be sophisticated" framing does not ask for. It can be layered on
 * later without touching this constant.
 *
 * 10 requests per minute per IP: comfortably above anything a legitimate
 * user does (one request, maybe a deliberate retry or two) and comfortably
 * above the heaviest *sequential* request count any single existing test
 * fires against one app instance (5, in the "rejects a body with no
 * email..." case) -- while still low enough to make automated hammering
 * visibly throttled within a short test run.
 */
export const MAGIC_LINK_RATE_LIMIT_MAX = 10;
export const MAGIC_LINK_RATE_LIMIT_WINDOW = "1 minute";

/**
 * Path prefix the WEB app (apps/web) proxies through to this API.
 *
 * The emailed link must point at the web origin, not at this API's origin,
 * for two independent reasons:
 *
 *  1. .env.example is explicit that the link target is WEB_APP_BASE_URL.
 *  2. The session cookie is set by the response to that link. Set from the
 *     API's own origin (localhost:3000) it would be a third-party cookie
 *     relative to the page at localhost:5173 and silently useless; set via
 *     the proxy it is a first-party cookie on the origin the app actually
 *     runs on.
 *
 * "/api" is the convention already established by apps/web (see
 * apps/web/vite.config.ts's proxy and apps/web/src/lib/api.ts, which
 * documents the same prefix for production behind a single reverse proxy).
 * It is a constant rather than a new environment variable on purpose:
 * adding an undocumented env var would put this out of step with
 * .env.example, which this ticket must not edit.
 */
export const WEB_API_PATH_PREFIX = "/api";

/**
 * Reads WEB_APP_BASE_URL, with .env.example's documented default (Vite's
 * dev server) when unset, and validates it.
 *
 * This value is never derived from the request. .env.example spells out
 * why: Origin/Referer on an inbound request are attacker-controlled, so
 * building the link from them would turn POST /auth/magic-link into a
 * machine for mailing somebody a valid sign-in token pointed at a site of
 * the attacker's choosing. Reading it only from the environment is what
 * makes that impossible, so this function takes no request parameter at
 * all -- there is nothing a caller could accidentally pass in.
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
  // without producing "//auth/verify".
  return value.replace(/\/+$/, "");
}

/** The URL that goes in the sign-in email. */
export function buildMagicLinkUrl(token: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = readWebAppBaseUrl(env);
  return `${base}${WEB_API_PATH_PREFIX}/auth/verify?token=${encodeURIComponent(token)}`;
}

/**
 * The URL the confirmation page's form POSTs to -- the same path as the
 * emailed link, through the web origin's proxy prefix, so the POST is
 * same-origin with the page and the session cookie it sets is first-party.
 *
 * Built from configuration, not from the incoming request, for the same
 * reason the link itself is (see readWebAppBaseUrl).
 */
export function buildVerifyFormAction(env: NodeJS.ProcessEnv = process.env): string {
  return `${readWebAppBaseUrl(env)}${WEB_API_PATH_PREFIX}/auth/verify`;
}

/** Where a successful sign-in lands. The page itself is a separate ticket. */
export function buildDashboardUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${readWebAppBaseUrl(env)}/dashboard`;
}

/** Where a bad/expired/already-used link lands. */
export function buildSignInErrorUrl(
  reason: "invalid_link",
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
 *  * sameSite=lax, NOT strict: the sign-in link is a top-level navigation
 *    that starts in the user's mail client, i.e. cross-site. Lax is sent on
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
