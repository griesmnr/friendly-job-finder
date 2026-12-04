import { readWebAppBaseUrl } from "../auth/config.js";

/**
 * Configuration and timing constants for the pre-auth resume upload step
 * (ticket 95e99a7).
 *
 * Mirrors src/auth/config.ts's split between "what's independent of how a
 * session got created" and "the thing that created it" -- here, the cookie
 * mechanics live here, and the upload route/the OAuth callback that reads it
 * back live in src/resumes/routes.ts and src/auth/routes.ts respectively.
 */

/** Fastify's own default bodyLimit is 1MB; raised per-route (not globally -- see app.ts) for real resume files. */
export const MAX_RESUME_SIZE_BYTES = 10 * 1024 * 1024;

/** Cookie carrying the random correlation token between an anonymous upload and the OAuth callback that links it to a user. */
export const RESUME_TOKEN_COOKIE_NAME = "fjf_resume_token";

/**
 * How long an uploaded-but-not-yet-signed-in resume stays reachable via its
 * cookie: 1 hour.
 *
 * Longer than OAUTH_TRANSACTION_TTL_MS (15 minutes, src/auth/config.ts) on
 * purpose: that window only has to cover the round trip to Google's consent
 * screen, but this one also has to cover a visitor reading the splash page,
 * deciding, and THEN starting that round trip -- the resume can be uploaded
 * well before "Sign in with Google" is ever clicked. Not security-critical
 * either way: this is a correlation token, not a credential, and letting it
 * expire sooner only means a slow visitor has to re-upload, not that
 * anything is exposed.
 */
export const RESUME_TOKEN_TTL_MS = 60 * 60 * 1000;

export interface ResumeTokenCookieOptions {
  path: string;
  httpOnly: boolean;
  sameSite: "lax";
  secure: boolean;
  maxAge: number;
}

/**
 * Attributes for the resume correlation cookie.
 *
 *  * httpOnly: script on the page never needs to read this value -- it only
 *    ever has to ride along on requests to this app's own API.
 *  * sameSite=lax, for the same reason as the OAuth state/verifier cookies
 *    (src/auth/config.ts's oauthTransactionCookieOptions): it has to still
 *    be present on the request that lands back from Google's consent
 *    screen, which is a cross-site top-level navigation. `strict` would not
 *    be sent on that request at all.
 *  * secure: derived from the configured web app origin, same reasoning as
 *    every other cookie in this app -- hard-coding either value breaks one
 *    of "works on http://localhost" or "never sends a cookie over plain
 *    http in production".
 */
export function resumeTokenCookieOptions(
  env: NodeJS.ProcessEnv = process.env,
): ResumeTokenCookieOptions {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: readWebAppBaseUrl(env).startsWith("https:"),
    maxAge: Math.floor(RESUME_TOKEN_TTL_MS / 1000),
  };
}
