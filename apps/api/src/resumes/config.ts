import { MAX_SELECTED_RESUMES_FOR_SCORING } from "@friendly-job-finder/shared";
import { readWebAppBaseUrl } from "../auth/config.js";

/**
 * Configuration and timing constants for the pre-auth resume upload step
 * (ticket 95e99a7) and for resume management generally (ticket 63b9edb).
 *
 * Mirrors src/auth/config.ts's split between "what's independent of how a
 * session got created" and "the thing that created it" -- here, the cookie
 * mechanics live here, and the upload route/the OAuth callback that reads it
 * back live in src/resumes/routes.ts and src/auth/routes.ts respectively.
 */

/** Fastify's own default bodyLimit is 1MB; raised per-route (not globally -- see app.ts) for real resume files. */
export const MAX_RESUME_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * Epic 2876bb5 decision 1: storage is unlimited, but at most this many of
 * a user's resumes may be SELECTED for scoring at once. Scoring is one
 * Anthropic API call per job x resume (ticket 9e54e6e priced the 1x
 * case), so this is a real cost control, not a UI nicety -- enforced
 * server-side in both PUT /resumes/selected-for-scoring
 * (src/resumes/routes.ts) and, redundantly, setSelectedResumesForScoring
 * (src/db/queries.ts), never only in a client that could simply omit the
 * check.
 *
 * Lives in @friendly-job-finder/shared (ticket 7dff538's review fix, F2)
 * and is just re-exported here -- this is the COST-CONTROL number, so a
 * server/client drift here is worse than the *Response type drift the
 * epic worried about: raise the server cap and apps/web's checkbox UI
 * would keep disabling at the old, stale number; lower it and a user
 * clicks a checkbox the server was always going to reject. Re-exported
 * (not just imported where used) so every existing `from "./config.js"`
 * import in this app -- src/resumes/routes.ts, src/db/queries.ts -- keeps
 * working unchanged.
 */
export { MAX_SELECTED_RESUMES_FOR_SCORING };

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
