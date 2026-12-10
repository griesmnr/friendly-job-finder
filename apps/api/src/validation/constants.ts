// Dependency-free leaf module (ticket f24cbd3). This file MUST have zero
// imports -- that is the entire point of its existence. These two
// constants used to live in src/preferences/routes.ts, a route module
// that itself imports ../db/queries.js. Three other modules
// (resumes/analysis.ts, application-preferences/routes.ts and, before this
// ticket, resumes/name.ts) needed these same constants but could not
// safely import them from a route module: anything the db layer also
// depends on (directly, or transitively through resumes/name.ts, which
// db/queries.ts imports for resolveResumeName) creates a genuine import
// cycle back through that route module to db/queries.ts.
//
// Ticket 63b9edb hit this first and worked around it with a local,
// duplicated copy of the control-character pattern in resumes/name.ts
// rather than importing it -- the opus reviewer of that ticket confirmed
// the cycle was real, judged the duplicate an acceptable but weaker
// remedy, and asked for this module instead. Moving the constants to a
// leaf with NO imports at all (not even types) means nothing that imports
// this file can ever be part of an import cycle through it again.
//
// Verified cycle, before this ticket: with resumes/name.ts rewritten to
// import CONTROL_CHARACTER_PATTERN from ../preferences/routes.js (the
// naive fix, instead of duplicating it), `tsx -e
// "import('./src/preferences/routes.ts')"` throws `ReferenceError: Cannot
// access 'CONTROL_CHARACTER_PATTERN' before initialization` -- a live
// probe, not just graph reasoning. Entering the cycle through
// db/queries.ts directly happens not to crash (routes.ts's own top-level
// constants don't depend on anything it imports back from queries.ts), but
// entering it through preferences/routes.ts does, which is exactly the
// order-dependent TDZ hazard the ticket describes: safe today because of
// which module happens to import which first, not safe by construction.

/**
 * C0 control characters (U+0000-U+001F) and DEL (U+007F) -- most notably
 * the null byte, U+0000. Round-4 review (ticket d76418e) sent a literal
 * null byte in a title and got back a raw Postgres encoding error
 * ("invalid byte sequence for encoding "UTF8": 0x00") as a 500, because
 * nothing rejected it before the INSERT reached the database. This is
 * checked explicitly so that case (and other invisible/control bytes that
 * have no business in a job title, city name, or resume name) becomes a
 * clean 400 instead of a leaked database error.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are the point of this pattern.
export const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * Per-entry cap for free-text fields validated against
 * CONTROL_CHARACTER_PATTERN: titleInclude/nearLocations/dataSources
 * entries (src/preferences/routes.ts), suggested titles
 * (src/resumes/analysis.ts), and the personal-info text fields
 * (src/application-preferences/routes.ts). Deliberately generous rather
 * than tight (round-4 adversarial review on the preferences ticket got a
 * 200 back for a single 500,000-character title, with no limit at all
 * before this) -- these numbers just cap how much one request can force
 * the app to store and echo back on every later GET.
 *
 * Measured in UTF-16 code units (plain `.length`), NOT Unicode code
 * points. This is deliberately a DIFFERENT metric from
 * src/resumes/name.ts's MAX_RESUME_NAME_LENGTH, which measures code
 * points (`Array.from(x).length`) -- see that file for why: a resume name
 * can be SERVER-GENERATED (deriveResumeName truncates by code point) and
 * then re-validated against the same limit, so deriving and validating
 * must agree on the metric or the server can produce a value its own
 * validator rejects. None of this constant's current call sites have
 * that generate-then-validate requirement, so there is no forcing reason
 * to switch metrics here, and doing so would silently tighten this cap
 * for any astral-plane (surrogate-pair) input already in the field it
 * applies to. Kept as its own distinct constant/metric rather than
 * unified with MAX_RESUME_NAME_LENGTH for that reason (ticket f24cbd3).
 */
export const MAX_ENTRY_LENGTH = 200;
