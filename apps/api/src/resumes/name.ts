import { CONTROL_CHARACTER_PATTERN } from "../validation/constants.js";

/**
 * Resume naming (ticket 63b9edb, epic 2876bb5 decision 2): a resume MUST
 * have a name, but the first upload happens on the splash page BEFORE
 * sign-in -- the app's main conversion step -- where a blocking required
 * field is expensive. The fix is this module: a name is always PREFILLED
 * from the uploaded file's name (deriveResumeName), so "always has a
 * name" holds without ever asking a pre-auth visitor to type one before
 * they can proceed, while an explicitly-given name (the splash page's
 * edited value, or a later PATCH /resumes/:id rename) is still fully
 * validated (validateResumeName) and can be rejected with a clean 400.
 *
 * See src/resumes/routes.ts for how POST /onboarding/resume combines the
 * two: an explicitly-sent `name` field is validated and can fail the
 * request; an OMITTED one falls back to the derived default and can't.
 */

/**
 * Longest resume name this app will store. A sane-column-limit cap, not a
 * Postgres constraint (the `name` column is a plain `text`, unlimited) --
 * same "generous but not unbounded" posture as MAX_ENTRY_LENGTH in
 * src/validation/constants.ts (200, the same number, but a DELIBERATELY
 * SEPARATE constant/metric -- see below). Applies to both
 * validateResumeName (which REJECTS a too-long explicit name) and
 * deriveResumeName (which TRUNCATES instead -- see that function's own
 * comment for why rejecting isn't an option there).
 *
 * NOT unified with MAX_ENTRY_LENGTH (ticket f24cbd3 decision): this
 * constant is measured and enforced by Unicode CODE POINT
 * (`Array.from(x).length`, both here and in validateResumeName/
 * deriveResumeName below), while MAX_ENTRY_LENGTH is measured by UTF-16
 * code unit (plain `.length`). They happen to share the value 200 today,
 * but that is coincidence, not a reason to merge them into one constant
 * -- deriveResumeName can SERVER-GENERATE a name and validateResumeName
 * must then accept it, so those two must agree with EACH OTHER on the
 * metric (see validateResumeName's own comment for the concrete bug this
 * fixed in ticket 63b9edb); nothing requires this field to agree with
 * MAX_ENTRY_LENGTH's call sites, and doing so would silently change
 * either this invariant or the preferences-field limit for astral-plane
 * input. See src/validation/constants.ts's MAX_ENTRY_LENGTH doc for the
 * mirror of this reasoning.
 */
export const MAX_RESUME_NAME_LENGTH = 200;

/**
 * What a resume is called when nothing usable survives derivation from its
 * filename -- e.g. the filename was empty, was nothing but separators, or
 * was only an extension (".pdf" with no name part at all).
 */
const FALLBACK_RESUME_NAME = "Resume";

/** A global copy of CONTROL_CHARACTER_PATTERN: the imported constant has no
 * /g flag (every other caller uses it with .test(), which doesn't need
 * one), but deriveResumeName needs to strip every occurrence, not just
 * the first. */
const CONTROL_CHARACTERS_GLOBAL = new RegExp(CONTROL_CHARACTER_PATTERN.source, "g");

/**
 * Turns an uploaded file's name into a human-friendly default resume name
 * -- "Frontend_Resume_v3.pdf" -> "Frontend Resume v3". Always returns a
 * non-empty string: there is no "can't derive a name" outcome, because the
 * one invariant this whole ticket exists to guarantee (a resume row can
 * never be nameless, through ANY code path) depends on that being true
 * unconditionally, not just for "normal" filenames.
 *
 * Steps, in order:
 *
 *  1. Strip exactly one trailing extension -- the LAST "." and everything
 *     after it -- but only when there is at least one character before
 *     it AND at least one after it. A filename that is NOTHING BUT an
 *     extension (".pdf", lastDot === 0) has no "name" part to keep, so
 *     that case clears the string entirely rather than stripping to a
 *     bare, confusing ".pdf"; a trailing dot with nothing after it
 *     ("resume.") isn't a real extension either, so it's left alone
 *     rather than stripped into nothing.
 *  2. Make it well-formed Unicode. A filename is attacker/browser-supplied
 *     text that never passes through validateResumeName's isWellFormed()
 *     check (that check can REJECT a request; this function has no error
 *     path to reject with), so a lone UTF-16 surrogate is replaced with
 *     U+FFFD here via String.prototype.toWellFormed() -- the same
 *     replacement Postgres would otherwise perform silently and
 *     invisibly on INSERT (ticket d76418e). If the result matters, the
 *     user can always fix it afterward via PATCH /resumes/:id, which DOES
 *     reject malformed input outright instead of papering over it.
 *  3. Drop control characters outright (the same CONTROL_CHARACTER_PATTERN
 *     every other free-text field in this API is checked against).
 *  4. Replace runs of underscores/hyphens with a single space.
 *  5. Collapse whitespace and trim.
 *  6. Fall back to FALLBACK_RESUME_NAME if steps 1-5 left nothing.
 *  7. Truncate to MAX_RESUME_NAME_LENGTH, measured and sliced by Unicode
 *     CODE POINT (via Array.from, not raw .length/.slice, which count
 *     UTF-16 code units) so truncation can't split a surrogate pair --
 *     an emoji or other astral-plane character -- in half and leave a
 *     dangling lone surrogate of this function's own making. Re-trimmed
 *     and re-fallback-checked afterward, in case the cut landed right
 *     after what was trailing whitespace.
 */
export function deriveResumeName(fileName: string): string {
  let name = fileName;

  const lastDot = name.lastIndexOf(".");
  if (lastDot > 0 && lastDot < name.length - 1) {
    // "name.ext" -- a real extension with a real name before it.
    name = name.slice(0, lastDot);
  } else if (lastDot === 0) {
    // ".ext" and nothing else -- there is no name part to keep.
    name = "";
  }

  name = name.toWellFormed();
  name = name.replace(CONTROL_CHARACTERS_GLOBAL, "");
  name = name.replace(/[_-]+/g, " ");
  name = name.replace(/\s+/g, " ").trim();

  if (name === "") {
    name = FALLBACK_RESUME_NAME;
  }

  const codePoints = Array.from(name);
  if (codePoints.length > MAX_RESUME_NAME_LENGTH) {
    name = codePoints.slice(0, MAX_RESUME_NAME_LENGTH).join("").trim();
    if (name === "") name = FALLBACK_RESUME_NAME;
  }

  return name;
}

/**
 * What createAnonymousResumeUpload (src/db/queries.ts) actually writes to
 * the `name` column: the caller's name if it gave one (trimmed, non-
 * blank), otherwise deriveResumeName(fileName). This is the LOWER-LAYER
 * backstop for "a resume row can never be nameless" -- it makes the
 * guarantee hold for every caller of that query function, including ones
 * (tests, future code) that never pass a name at all -- not the primary
 * enforcement mechanism. POST /onboarding/resume (the only HTTP caller
 * today) already resolves and validates an explicit name itself before
 * calling in; see that route for the validate-vs-fallback split that
 * belongs at the HTTP layer, which this function deliberately does NOT
 * duplicate (it trusts an already-given name rather than re-checking
 * Unicode well-formedness/control characters/length on it).
 */
export function resolveResumeName(rawName: string | undefined, fileName: string): string {
  const trimmed = rawName?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : deriveResumeName(fileName);
}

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
 * that route for why an OMITTED field is handled differently (falls back
 * to deriveResumeName instead of failing validation; this function is
 * never called for that case).
 *
 * MEASURES THE LENGTH CAP BY UNICODE CODE POINT (`Array.from(trimmed)`),
 * NOT raw `.length` (UTF-16 code units) -- deliberately matching
 * deriveResumeName's own truncation metric, not merely similar to it.
 * Opus review on ticket 63b9edb found these had DRIFTED: this function
 * used to measure `.length` while deriveResumeName truncates by code
 * point, so a filename built mostly out of astral-plane characters (each
 * one code point but TWO UTF-16 units) could derive to a stored name that
 * is exactly MAX_RESUME_NAME_LENGTH code points long but 2x that many
 * units -- a value THIS validator would then reject as too long. Concrete
 * failure that produced: a user opens PATCH /resumes/:id's rename field,
 * changes nothing, saves, and gets a 400 on the exact value the server
 * itself wrote via deriveResumeName. Keeping both functions on the same
 * unit is what makes "anything the server generates always passes the
 * server's own validator" actually true, not just usually true.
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
