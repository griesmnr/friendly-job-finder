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

/**
 * The biggest resume FILE PART this app accepts: 10 MB.
 *
 * Enforced by @fastify/multipart's `limits.fileSize` (see
 * RESUME_UPLOAD_MULTIPART_LIMITS below and its registration in app.ts),
 * which throws RequestFileTooLargeError from a part's `toBuffer()` and so
 * answers 413.
 *
 * CORRECTED (ticket cac43a7): this comment used to say "Fastify's own
 * default bodyLimit is 1MB; raised per-route (not globally -- see app.ts)
 * for real resume files", which credited the wrong mechanism. `bodyLimit`
 * is a NO-OP on the multipart path -- Fastify only enforces it in
 * rawBody() for string/buffer content-type parsers, and
 * @fastify/multipart's parser is a pass-through -- so the per-route
 * bodyLimit on both upload routes bounds nothing that reaches the upload
 * logic. It is kept there only because it is NOT dead for a
 * non-multipart POST to those URLs. The fable review of 0c56e1f found
 * this and demonstrated it with a 14.3 MB multipart body answering 200 on
 * a route whose bodyLimit is 10 MB. `fileSize` is what actually bounds a
 * resume file, and the other limits next to it are what bound everything
 * else in the request.
 */
export const MAX_RESUME_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * Upper bound on ONE non-file multipart field's value: 1 KiB.
 *
 * Only one non-file field is part of either upload's contract -- `name`
 * (optional on POST /onboarding/resume, required on POST /resumes) --
 * and validateResumeName (src/resumes/name.ts) caps an accepted name at
 * MAX_RESUME_NAME_LENGTH = 200 Unicode CODE POINTS. A code point encodes
 * to at most 4 UTF-8 bytes, so the largest name this app will ever store
 * is 800 bytes; 1 KiB is that number rounded up with headroom, and still
 * 1,024x smaller than busboy's 1 MB default.
 *
 * THE FLOOR IS NOT ARBITRARY and must not be lowered below 800 bytes.
 * busboy does not reject an over-long field: it TRUNCATES the value and
 * reports `valueTruncated` on the part (measured, see
 * collectResumeUploadParts, which is where this app turns that flag into
 * a refusal). A limit under 800 bytes could therefore silently clip a
 * legitimate 200-code-point name into a shorter one that still passes
 * validateResumeName -- storing a mangled name with a 200 response. At
 * 1 KiB a truncated value is always longer than the name cap, so even if
 * the explicit `valueTruncated` check were removed the request would
 * still be refused rather than silently mangled.
 */
export const MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES = 1024;

/**
 * THE DELIBERATE MULTIPART LIMITS (ticket cac43a7), registered once in
 * app.ts and therefore in force on both upload routes -- the only two
 * multipart routes this app has.
 *
 * WHY THIS EXISTS. Before this ticket only `fileSize` and `files` were
 * chosen; `fields`, `parts` and `fieldSize` were whatever
 * @fastify/multipart and busboy happen to default to, by accident rather
 * than by decision. Those defaults are `parts: 1000` and busboy's
 * `fieldSize: 1 MB`, and because bodyLimit bounds nothing here (see
 * MAX_RESUME_SIZE_BYTES above), the worst case was roughly 1,000 x 1 MB
 * -- about 1 GB that the server would read off the wire for ONE request.
 * On POST /resumes that needs a session. On POST /onboarding/resume, the
 * app's only unauthenticated write endpoint, it needs NOTHING: an
 * anonymous caller could make the API drain ~1 GB per request, in a loop,
 * with no account. Measured before this change on the pre-auth route: 15
 * fields of 1,000,000 bytes plus a tiny file -- a 15,001,243-byte body --
 * answered 200.
 *
 * THE NUMBERS, AGAINST WHAT A REAL UPLOAD NEEDS. apps/web sends exactly
 * one file part named `resume` plus, on the signed-in route only, one
 * `name` field (lib/api.ts's uploadResume appends only `resume`;
 * addResume appends `resume` and `name`). So:
 *
 *  - files: 1 -- one resume per request. Unchanged by this ticket; a
 *    second file part already answered 413 FST_FILES_LIMIT.
 *  - fileSize: MAX_RESUME_SIZE_BYTES -- unchanged, and still the only
 *    limit that bounds the file itself.
 *  - fields: 1 -- the one `name` field, and nothing else. Both upload
 *    routes deliberately IGNORE unknown fields (a `userId` a client might
 *    try on the signed-in route is read off the wire and dropped); with
 *    this limit such a request is refused outright instead, which is
 *    stricter than before and intended. A request exceeding it answers
 *    413 FST_FIELDS_LIMIT.
 *  - parts: 2 -- files + fields, counted together by busboy: the one
 *    file plus the one field, exactly. Verified against the real routes
 *    that the two shapes apps/web actually sends (file alone, and file +
 *    name) both still succeed at this limit, because busboy raises
 *    `partsLimit` only on the part AFTER the limit is reached. A third
 *    part answers 413 FST_PARTS_LIMIT.
 *  - fieldSize: MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES -- see its own comment
 *    for why 1 KiB and why it must not go below 800 bytes.
 *
 * Worst case after this change is therefore ~10 MB (the file) + ~1 KiB
 * (the field) + part headers, instead of ~1 GB.
 *
 * NOT ROUTE-SCOPED, AND THAT IS FINE HERE. @fastify/multipart takes its
 * limits at registration, so these apply to every multipart request this
 * app parses. Both of them are resume uploads with the same contract, so
 * "plugin-wide" and "route-specific" are the same set today. A future
 * multipart route with a different shape has to pass its own `limits` to
 * `request.parts({ limits })` rather than widening these.
 */
export const RESUME_UPLOAD_MULTIPART_LIMITS = {
  fileSize: MAX_RESUME_SIZE_BYTES,
  files: 1,
  fields: 1,
  parts: 2,
  fieldSize: MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES,
} as const;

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
