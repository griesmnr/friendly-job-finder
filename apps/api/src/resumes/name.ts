import { CONTROL_CHARACTER_PATTERN } from "../validation/constants.js";

/**
 * Resume naming (epic 2876bb5 decision 2, REVISED 2026-12-09). The
 * original version of this module derived a default name from the
 * uploaded file's name (`deriveResumeName`/`resolveResumeName`) so a
 * resume could never be nameless without ever asking a pre-auth visitor
 * to type one. Nicole, after seeing that implementation: "I don't think
 * it should infer. I think it should require a name and be blank. Or you
 * can do what I did in my other app and just call it resume 1 and make
 * them, or give them the option to rename." The chosen resolution has NO
 * filename inference anywhere: the first (pre-auth) upload's default name
 * is the plain literal "Resume 1", assigned directly in
 * src/resumes/routes.ts (not derived from the file at all -- see that
 * route for why: a resume row is inserted with `user_id` NULL and linked
 * later in the OAuth callback, so "how many resumes does this user have?"
 * is unanswerable at upload time, but the FIRST pre-auth upload is always
 * exactly this one). Numbering beyond 1, and renaming, both live in child
 * E (ticket 7dff538, PATCH /resumes/:id) once a session exists.
 *
 * `deriveResumeName`/`resolveResumeName` were removed as dead code rather
 * than left as a trap for the next agent to wire back up -- see ticket
 * 7d905d5's rejected implementation and the epic's "DECISION 2 REVISED"
 * comment for the full history. `validateResumeName` below is UNCHANGED:
 * it is still the real validator for any EXPLICITLY-provided name, used
 * by PATCH /resumes/:id (always required there) and, for an
 * explicitly-sent `name` field only, by POST /onboarding/resume.
 */

/**
 * Longest resume name this app will store. A sane-column-limit cap, not a
 * Postgres constraint (the `name` column is a plain `text`, unlimited) --
 * same "generous but not unbounded" posture as MAX_ENTRY_LENGTH in
 * src/validation/constants.ts (200, the same number, but a DELIBERATELY
 * SEPARATE constant/metric -- see below).
 *
 * NOT unified with MAX_ENTRY_LENGTH (ticket f24cbd3 decision): this
 * constant is measured and enforced by Unicode CODE POINT
 * (`Array.from(x).length`, same as validateResumeName below), while
 * MAX_ENTRY_LENGTH is measured by UTF-16 code unit (plain `.length`).
 * They happen to share the value 200 today, but that is coincidence, not
 * a reason to merge them into one constant. See
 * src/validation/constants.ts's MAX_ENTRY_LENGTH doc for the mirror of
 * this reasoning.
 */
export const MAX_RESUME_NAME_LENGTH = 200;

export type FieldResult<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Validates an EXPLICITLY-provided resume name: required, well-formed
 * Unicode, non-empty after trimming, at most MAX_RESUME_NAME_LENGTH
 * characters, no control characters. Same checks, same order, as
 * application-preferences/routes.ts's checkText and preferences/
 * routes.ts's parseStringList (ticket d76418e standardized this across
 * the API) -- this is that same existing approach, applied to this
 * field, not a new ad-hoc check.
 *
 * Used by PATCH /resumes/:id (a name is always required there) and, for
 * an explicitly-sent `name` field only, by POST /onboarding/resume -- see
 * that route for how an OMITTED field is handled instead (the literal
 * default "Resume 1" for the first pre-auth upload; this function is
 * never called for that case).
 *
 * MEASURES THE LENGTH CAP BY UNICODE CODE POINT (`Array.from(trimmed)`),
 * NOT raw `.length` (UTF-16 code units). This metric choice predates the
 * decision-2 revision above and is unrelated to it -- kept as-is.
 */
export function validateResumeName(raw: unknown, field = "name"): FieldResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, message: `${field} must be a string.` };
  }
  const trimmed = raw.trim();
  if (!trimmed.isWellFormed()) {
    return { ok: false, message: `${field} must be valid Unicode text.` };
  }
  if (trimmed === "") {
    return { ok: false, message: `${field} must not be empty.` };
  }
  if (Array.from(trimmed).length > MAX_RESUME_NAME_LENGTH) {
    return { ok: false, message: `${field} must be at most ${MAX_RESUME_NAME_LENGTH} characters.` };
  }
  if (CONTROL_CHARACTER_PATTERN.test(trimmed)) {
    return { ok: false, message: `${field} must not contain control characters.` };
  }
  return { ok: true, value: trimmed };
}
