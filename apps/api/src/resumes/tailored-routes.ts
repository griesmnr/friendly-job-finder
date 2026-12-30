import { createHash } from "node:crypto";
import type { MatchScoreComponents } from "@friendly-job-finder/shared";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import {
  findCurrentTailoredResumeFileForUser,
  findCurrentTailoredResumeForUser,
  findResumeFileForUser,
  findScoreProjectionInputsForUser,
  findTailoredScoreCeiling,
  findTailoringJobDescriptionForUser,
  insertCurrentTailoredResume,
  saveTailoredScoreCeiling,
} from "../db/queries.js";
import type { AnthropicMessagesClient } from "../integrations/anthropic/client.js";
import { createClaudeScoreJob } from "../matching/scoring.js";
import { toScorableJob } from "../search/missingScores.js";
import {
  type ApprovedTailoringChange,
  type DocxEditOutcome,
  type DocxEditRefusalReason,
  applyApprovedTailoring,
} from "./docx-edit.js";
import {
  DOCX_CONTENT_TYPE,
  type DocxContentHazardReason,
  type DocxExtractionFailure,
  extractDocxParagraphs,
} from "./docx-text.js";
import {
  DEFAULT_TAILORING_LENGTH_PERCENT,
  MAX_TAILORING_SUGGESTIONS,
  type ParagraphAnchor,
  type TailoringLengthConstraint,
  type TailoringPlacement,
  type TailoringRefusal,
  type TailoringSuggester,
  type TailoringSuggestion,
  tailoringSuggestionId,
} from "./tailoring.js";

/**
 * THE TAILORED-RESUME SEAM (ticket e974eb6, epic 491aaa0): the four routes
 * that turn three already-reviewed pieces into a feature.
 *
 *     POST /applications/:id/tailored-resume/suggestions  -- ask for changes
 *     POST /applications/:id/tailored-resume              -- approve a subset, get a file
 *     GET  /applications/:id/tailored-resume              -- what was generated
 *     GET  /applications/:id/tailored-resume/file         -- the .docx itself
 *
 * Plus, added by ticket 218d9d9 (see TailoredScoreProjectionResponse and
 * the route's own comment for why it is a separate call rather than part
 * of /suggestions):
 *
 *     POST /applications/:id/tailored-resume/score-projection
 *                                 -- what these changes would score
 *
 * The pieces, none of which this module re-decides anything for:
 *  - src/resumes/docx-text.ts    reads a .docx into numbered paragraphs
 *  - src/resumes/tailoring.ts    turns those plus a posting into approvable changes
 *  - src/resumes/docx-edit.ts    writes an approved subset back
 *  - `tailored_resumes`          stores the result (migration 1797800000000)
 *
 * ==========================================================================
 * NOTHING IS PERSISTED BETWEEN THE TWO POSTs, AND THAT IS A CONSTRAINT, NOT
 * A PREFERENCE
 * ==========================================================================
 *
 * The ticket's in-scope list says the suggestions endpoint "persists the
 * returned suggestion set". It cannot, and the table's own header says so
 * in as many words: every file column on `tailored_resumes` is NOT NULL
 * because "a row is only ever written once an attempt actually HAS a
 * resulting file ... That earlier, in-progress state (which suggestions
 * are pending approval) is scoped to the review-UI ticket and is not
 * persisted here at all." A pending suggestion set has no file, so it has
 * nowhere to live without a new table, and this ticket adds no migration.
 *
 * So the review round trip is STATELESS: POST .../suggestions returns the
 * set, the client approves a subset of it, and POST .../tailored-resume
 * carries those suggestions back whole. What IS persisted is what the
 * schema was built for -- the approved changes, on the generated row, with
 * BOTH anchors and `placement`, so a client can show the user that a change
 * was relocated rather than placed where asked (Nicole, 2026-12-17).
 *
 * AMENDED 2026-12-29 (ticket 6809999), and narrowly: the review round trip
 * is still stateless in every respect above -- no pending suggestion set,
 * no replacement text, nothing that could reconstruct a document, is
 * persisted between the two POSTs. One thing now is: the single integer the
 * score-projection call measured, in `tailored_resume_score_ceilings`
 * (migration 1799400000000, which is the "new table" this paragraph said
 * such state would require), so the generate request can freeze it onto the
 * row it creates. It is a cache of a number plus one hash per offered edit,
 * not the persisted review session this paragraph contemplates, and the
 * consequence below is unaffected by it.
 *
 * The consequence to be honest about: because the server kept no copy, it
 * cannot prove a `replacementText` that comes back is the one the model
 * produced. A user editing their own resume is not a threat to themselves,
 * so this costs nothing in v1 -- but it is a real difference from "approve
 * a stored suggestion by id", and a persisted review session (the UI
 * ticket's natural home) is what would close it.
 *
 * ==========================================================================
 * THE TWO DESIGN CALLS THE TICKET ASKS FOR, DECIDED HERE
 * ==========================================================================
 *
 * 1. APPROVING ZERO CHANGES IS A 400, not a no-op 200 and not an empty
 *    attempt row. applyApprovedTailoring returns the ORIGINAL buffer for an
 *    empty approval set, so storing a row would create a "tailored resume"
 *    that is byte-identical to the source, flagged `is_current`, and shown
 *    to the user as a tailored file -- a claim nothing supports. The user
 *    who approved nothing wants no file, so they get none, with the reason
 *    named.
 *
 * 2. A STALE ANCHOR REFUSES THE WHOLE GENERATE (409), and nothing is
 *    stored. The resume can be replaced between the two POSTs; when it is,
 *    the writer reports `text_mismatch` / `no_such_paragraph` rather than
 *    editing the wrong paragraph (that check is its whole point). The
 *    choice this module makes is what to do with a PARTIAL success, and it
 *    refuses the set: the user approved N changes under one gate (Nicole:
 *    one approval gate, not two), and quietly shipping N-1 of them is
 *    exactly the "silently wrong" outcome she ruled out. Every refusal is
 *    returned with its suggestionId, so a client can show which ones died
 *    and re-request suggestions against the current resume.
 *
 *    This is deliberately STRICTER than the writer, which is built so one
 *    refusal never blocks the rest -- that property is what makes a partial
 *    apply SAFE, and this route still declines to make one, because safe
 *    and expected are different things. A writer-side refusal that is not
 *    about staleness (`crosses_layout_atom`, `twin_unsyncable`) refuses the
 *    set the same way; splitting those out would be a second rule for the
 *    same event, and the remedy is identical either way -- un-approve that
 *    change and generate again.
 *
 * ==========================================================================
 * THE STORED RESUME IS NEVER TOUCHED
 * ==========================================================================
 *
 * Carried from ticket 97f8a46's review, where it was named as the next
 * caller's hazard: applyApprovedTailoring is a pure function that leaves
 * its input buffer alone and writes nothing on throw. This module reads
 * `resumes.file_bytes`, holds the NEW bytes in hand, and only then INSERTs
 * a `tailored_resumes` row. There is no UPDATE of `resumes` anywhere in
 * this file -- the tailored file is a new row in a different table, and the
 * original resume remains exactly as the user uploaded it, whatever
 * happens here.
 *
 * ==========================================================================
 * OWNERSHIP
 * ==========================================================================
 *
 * `tailored_resumes` has no user_id of its own; a row belongs to a user
 * through `applications.user_id`. Every read and the one write go through
 * a src/db/queries.ts function that takes `userId` and filters on it in
 * SQL (see that file's "Tailored resumes" section header). Every
 * not-found response here is the same 404 whether the id does not exist or
 * belongs to someone else -- the posture every other per-resource route in
 * this app uses.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The length budget every suggestion request in v1 is made under.
 *
 * `lengthConstraint` is required by the engine with no default, on purpose
 * -- either default would decide something invisibly -- so SOMEBODY has to
 * choose, and the route is that somebody. Bounded, not unbounded: spike
 * 7506927 found that nearly every layout failure it produced was a LENGTH
 * problem (a clipped fixed-height text box, a line pushed over a column
 * boundary), and preserving the user's layout is the whole promise of
 * editing their .docx in place rather than regenerating it.
 *
 * THE FIGURE IS NO LONGER THAT SPIKE'S 5%. DEFAULT_TAILORING_LENGTH_PERCENT
 * is 40 as of ticket 67fb8ba, because under the then-current NEVER DROP rule
 * a replacement had to carry every fact of the original, so +5% of a
 * 100-character bullet left room for one short word -- the only replacement
 * that could fit was one saying the same things in the same space: a
 * reordering -- see that constant for Nicole's decision and its reasoning.
 * This route still chooses BOUNDED over unbounded, which is the decision that
 * lives here; the number itself lives with the engine.
 *
 * Not a request parameter: "try a tighter version" is repeat tailoring,
 * which this ticket's scope explicitly excludes. The parameter already
 * exists in the engine for the day that ships.
 */
const TAILORING_LENGTH_CONSTRAINT: TailoringLengthConstraint = {
  mode: "within_percent",
  percent: DEFAULT_TAILORING_LENGTH_PERCENT,
};

/** What this app calls a file it generated, from the resume it tailored. */
export function tailoredFileName(sourceFileName: string): string {
  const dot = sourceFileName.lastIndexOf(".");
  if (dot <= 0) return `${sourceFileName}-tailored`;
  return `${sourceFileName.slice(0, dot)}-tailored${sourceFileName.slice(dot)}`;
}

/**
 * How long a single segment (company or role) may run before
 * `tailoredResumeDownloadFilename` below truncates it. The company keeps
 * the larger budget on purpose: it is the single fact someone scanning a
 * downloads folder reaches for first, so it is cut only when it is
 * genuinely unreasonable, while the role -- the field Nicole herself
 * flagged as the one that "might get long" (job titles routinely carry a
 * team or ladder-level qualifier a company name rarely does) -- is cut
 * sooner.
 */
const MAX_COMPANY_SEGMENT_LENGTH = 50;
const MAX_ROLE_SEGMENT_LENGTH = 40;

/**
 * How long the emitted EXTENSION may run (review fix, ticket 3387ba3 F1).
 * A real extension (".docx") is a handful of characters; this exists only
 * to bound the attacker-reachable case below, not to accommodate a
 * legitimate one.
 */
const MAX_EXTENSION_LENGTH = 10;

/**
 * Collapses a third-party string down to the same character whitelist the
 * route below already trusted for the user's OWN filename (ticket 3387ba3
 * EXTENDS that sanitising rather than replacing it): word characters, `.`,
 * `-` and space survive; every run of anything else becomes a single `_`.
 *
 * The company and the role are hostile input in a way the user's own
 * filename is not -- they arrive verbatim from a job posting, a third
 * party, and reach an HTTP header -- and this one whitelist is what rules
 * out everything that matters for that header:
 *   - CRLF (header injection) is not in the whitelist, so it cannot split
 *     this header into two;
 *   - `"` is not in the whitelist, so nothing can break out of the
 *     surrounding quoted-string;
 *   - `/` and `\` are not in the whitelist, so a `../../etc/passwd`-shaped
 *     title collapses to `.._.._etc_passwd` -- no path separator survives,
 *     so there is no segment left for a traversal to use even though `.`
 *     itself stays allowed;
 *   - anything non-ASCII is replaced rather than carried through -- but
 *     NOT because RFC 5987 encoding is risky. An earlier version of this
 *     comment claimed "this header never attempts the RFC 5987 encoding a
 *     literal non-ASCII filename would need and a mis-encoded value is
 *     worse than a dropped one"; ticket ca7ccca's reviewer established
 *     that is false. `filename*=UTF-8''${encodeURIComponent(name)}`
 *     (RFC 5987/6266) is one line, universally supported since 2011, and
 *     carries no mis-encoding risk -- it is emitted ALONGSIDE this ASCII
 *     `filename=` parameter below (see `tailoredResumeDownloadFilenameUtf8`
 *     and `encodeRfc5987ExtValue`). The real, measured reason the
 *     whitelist still strips non-ASCII from THIS parameter is that Node's
 *     own header validator rejects CJK, Cyrillic, anything at or above
 *     U+0100, and astral characters like emoji outright (`ERR_INVALID_CHAR`,
 *     confirmed directly against `node:http`'s `OutgoingMessage.setHeader`)
 *     -- but NOT every non-ASCII byte: U+0080-U+00FF (the Latin-1
 *     Supplement -- `é`, `ñ`, `ü`, and the rest) is accepted untouched,
 *     `filename="Société.docx"` passes the validator exactly as written.
 *     Carrying that range through anyway would still be wrong: an
 *     unencoded Latin-1 byte in a header is legacy mojibake (there is no
 *     declared charset for `filename=`, so a recipient has to guess one),
 *     which is precisely what `filename*` exists to avoid -- so the
 *     whitelist strips it too, just not because Node would reject it.
 *     Stripping the characters Node DOES reject is what keeps this route
 *     off a 500; stripping the Latin-1 range it accepts is what keeps
 *     `filename=` from silently emitting mojibake for a `Société`-shaped
 *     name instead of plain ASCII.
 * Whitespace is then folded to `-` so company/role segments read as one
 * hyphenated name (`Northwind-Systems`, not `Northwind Systems`) and join
 * cleanly with the separator between them.
 */
function sanitizeFilenameSegment(value: string): string {
  return value
    .trim()
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/\s+/g, "-");
}

/** True once a sanitised segment still carries a letter or digit -- i.e. is
 * worth keeping. A company or role that sanitises down to nothing but `_`
 * and `-` (an input that was ENTIRELY hostile characters) carries no
 * information, so it is treated as missing rather than kept as a
 * meaningless token in the final name. */
function isMeaningfulSegment(segment: string): boolean {
  return /[A-Za-z0-9]/.test(segment);
}

/**
 * Cuts an already-sanitised segment to at most `maxLength` characters,
 * backing up to the last `-` inside the budget so the cut lands on a whole
 * word rather than mid-word. A straight slice at the limit is shorter but
 * not RECOGNISABLE -- "Senior-Staff-Software-Engineer-Platform-Infrastruc"
 * tells a reader nothing the full title would have -- so this marks the cut
 * with "..." (already in the allowed character set, so it needs no further
 * sanitising) instead of silently dropping the tail. When there is no `-`
 * to back up to (a single very long hostile token), it falls back to a hard
 * cut: still bounded and safe, just not word-aligned, because there is no
 * word to align to.
 */
function truncateSegment(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const marker = "...";
  const budget = Math.max(maxLength - marker.length, 1);
  const cut = value.slice(0, budget);
  const lastBoundary = cut.lastIndexOf("-");
  const trimmed = lastBoundary > 0 ? cut.slice(0, lastBoundary) : cut;
  return `${trimmed}${marker}`;
}

/**
 * Sanitise, truncate, THEN check meaningfulness -- in that order (review fix,
 * ticket 3387ba3 F4). The earlier version checked meaningfulness BEFORE
 * truncating, which is the wrong string to check: truncation can remove
 * every alphanumeric character even when the pre-truncation value had one,
 * whenever the real characters sit past the budget behind a long run of
 * separators (e.g. sixty hyphens followed by one letter). The property this
 * function promises -- "never emit a segment with nothing in it" -- has to
 * be verified against what will ACTUALLY be emitted, not against an
 * intermediate value that gets cut afterward.
 */
function buildFilenameSegment(value: string, maxLength: number): string {
  const truncated = truncateSegment(sanitizeFilenameSegment(value), maxLength);
  return isMeaningfulSegment(truncated) ? truncated : "";
}

/**
 * Sanitises the EXTENSION taken from `storedFileName` (review fix, ticket
 * 3387ba3 F1). `storedFileName` is built from the user's own uploaded
 * resume's file name, which is attacker-reachable from the upload itself
 * (a quote survives busboy; ticket 3387ba3's review measured a part
 * filename of `resume.do"cx` landing in the row verbatim) and, defensively,
 * from a hostile DB row via any other path. The earlier version of this
 * module took `storedFileName.slice(dot)` AS THE EXTENSION VERBATIM,
 * un-sanitised -- the one field `main`'s old whole-name sanitise call used
 * to cover, lost when this ticket's diff replaced that call rather than
 * extending it. Three concrete failures that closes:
 *   - a `"` in the extension breaks out of the header's quoted-string;
 *   - because `lastIndexOf(".")` finds the LAST dot, a storedFileName with
 *     no second "." turns everything from the first (only) dot to the end
 *     of the string into the "extension" -- so an injected
 *     `"; filename=...` tail is not a short suffix, it is the whole rest of
 *     the string;
 *   - a raw CRLF anywhere in that tail makes Node's header validator throw,
 *     which 500s the download every time it is requested.
 * Run through the SAME whitelist as company/role (so none of those three
 * characters survive) and bounded to `MAX_EXTENSION_LENGTH` (so the
 * "whole rest of the string" case above cannot make the header arbitrarily
 * large either). A normal extension (".docx") is far under the bound and
 * comes back untouched.
 */
function sanitizeExtension(rawExtension: string): string {
  if (rawExtension.length === 0) return "";
  const sanitized = sanitizeFilenameSegment(rawExtension);
  if (sanitized.length === 0) return "";
  const bounded =
    sanitized.length > MAX_EXTENSION_LENGTH ? sanitized.slice(0, MAX_EXTENSION_LENGTH) : sanitized;
  return bounded.startsWith(".") ? bounded : `.${bounded}`;
}

/**
 * The Content-Disposition filename for a tailored resume's DOWNLOAD --
 * deliberately not the same string as `tailoredFileName` above, which names
 * the STORED copy and is the same value for every attempt made against one
 * resume ("jordan-avery-tailored.docx", every time). That sameness is
 * Nicole's exact complaint (ticket 3387ba3): "I have Nicole resume
 * tailored, I have resume tailored one, two, three, four, five. And I
 * don't know what those were for." The source resume's own name cannot be
 * the discriminator because it does not change between attempts; the
 * company and the role the attempt was FOR are what distinguishes one
 * download from another, so they replace it here.
 *
 * NOT the applicant's own name (the ticket's example, "Nicole-Griesmeyer-
 * Stripe-Backend-Engineer.docx", has one): there is nowhere to get it from.
 * `users` is `(id, email, created_at)` -- no name column -- and
 * `resumes.name` is the user's own label for the SOURCE resume (out of
 * scope by this ticket's own text) which defaults to the literal string
 * "Resume 1" rather than anything derived from the person. Filename-
 * inference from the upload once existed and was deliberately deleted
 * (ticket 63b9edb) after Nicole said she did not want it. Putting a name in
 * this filename would mean reviving exactly that, or building new name
 * capture -- a new product surface, not this one.
 *
 * `role` is nullable (ticket a4a782c): an email-imported application can be
 * certain of the employer and never learn a title. When it is null, or
 * when it sanitises down to nothing meaningful, the name is company-only.
 * `company` is typed as a non-null string, but nothing at the database
 * level forbids an empty one, and an imported row is exactly the path most
 * likely to carry unusual data -- so when company ALSO has nothing
 * meaningful to contribute (missing, blank, or entirely hostile
 * characters), this falls back to a fixed, app-controlled name rather than
 * emitting a filename built from nothing.
 *
 * ONE MORE case falls into that same "nothing meaningful survives" bucket,
 * found by this function's own reviewer (ticket ca7ccca): a company and
 * role that are entirely NON-LATIN. The ASCII whitelist above replaces
 * every such character with `_`, so a Japanese, Chinese or Cyrillic name
 * sanitises to a string of underscores -- `isMeaningfulSegment` correctly
 * calls that "nothing", and every such application collapsed to the exact
 * same `Tailored-Resume.docx` this function exists to stop producing.
 *
 * This ASCII string is NOT where the fix for non-Latin text belongs --
 * see `tailoredResumeDownloadFilenameUtf8` below, which is emitted
 * alongside this one as the header's `filename*` parameter and carries
 * the real text losslessly. But THIS string is still what every client
 * that does not understand `filename*` will show, so two non-Latin
 * companies must not collide here either. The fix is narrow: only when
 * the base is empty AND the reason is that non-ASCII content got
 * discarded (not a genuinely blank/whitespace/punctuation-only input,
 * which keeps the exact fixed fallback it always had), append a short
 * hash of the untouched company+role so the two downloads at least read
 * as two different (if unpronounceable) files. A hash was chosen over
 * transliteration: transliteration is a per-script guessing game (there
 * is no single correct ASCII spelling of a Japanese company name) and a
 * wrong guess is worse than an honest "these differ" token; a hash never
 * claims to represent the name, only to distinguish it.
 */
function hasNonAsciiContent(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

/** An 8-hex-character fingerprint of the untouched company/role pair, used
 * only as a last-resort distinguisher in the ASCII fallback name above --
 * never as the UTF-8 name itself, and never fed into a header unescaped
 * (it is hex, already ASCII-safe). Collisions are not a security property
 * here, only a "did Nicole's downloads folder tell these apart" one, and
 * 8 hex characters (32 bits) is far more than that needs. */
function distinguishingToken(company: string, role: string | null): string {
  return createHash("sha256")
    .update(`${company} ${role ?? ""}`)
    .digest("hex")
    .slice(0, 8);
}

export function tailoredResumeDownloadFilename(
  storedFileName: string,
  company: string,
  role: string | null,
): string {
  const dot = storedFileName.lastIndexOf(".");
  const extension = sanitizeExtension(dot > 0 ? storedFileName.slice(dot) : "");

  const companySegment = buildFilenameSegment(company, MAX_COMPANY_SEGMENT_LENGTH);
  const roleSegment = role === null ? "" : buildFilenameSegment(role, MAX_ROLE_SEGMENT_LENGTH);

  const base = [companySegment, roleSegment].filter((segment) => segment.length > 0).join("-");
  if (base.length > 0) return `${base}${extension}`;

  // Base is empty. Distinguish "genuinely nothing to work with" (keep the
  // exact fixed fallback this function has always returned) from "there
  // WAS content, but it was entirely non-Latin and the whitelist above had
  // to discard all of it" (ticket ca7ccca) -- only the latter gets a
  // distinguishing token, so a blank/whitespace-only company still reads
  // as the plain "Tailored-Resume.docx" every existing test expects.
  const discardedNonAscii =
    hasNonAsciiContent(company) || (role !== null && hasNonAsciiContent(role));
  if (!discardedNonAscii) return `Tailored-Resume${extension}`;
  return `Tailored-Resume-${distinguishingToken(company, role)}${extension}`;
}

/**
 * Preserves non-Latin company/role text losslessly, for the header's
 * `filename*` parameter (RFC 5987/6266) -- the counterpart to
 * `tailoredResumeDownloadFilename` above, which is forced to discard that
 * same text because Node's header validator rejects raw non-ASCII bytes in
 * an unencoded `filename=` value.
 *
 * This does NOT need a character whitelist for HEADER safety the way the
 * ASCII segment does: `encodeRfc5987ExtValue` below percent-encodes
 * everything outside RFC 5987's `attr-char`, which covers CR, LF, `"`,
 * `;`, every other control character, and all non-ASCII bytes -- there is
 * no character this value could contain that reaches the wire unescaped.
 * What this function still strips, defensively, is `/` and `\`: even
 * percent-encoded, a client that decodes the suggested filename before
 * writing it to disk could read either as a path separator, and nothing
 * here can know every client's decode-then-save behaviour. Whitespace is
 * folded to `-` for the same readability reason as the ASCII segment.
 */
function sanitizeUtf8FilenameSegment(value: string): string {
  return value
    .trim()
    .replace(/[/\\]+/g, "_")
    .replace(/\s+/g, "-");
}

/**
 * True once a sanitised UTF-8 segment carries at least one Unicode LETTER
 * or NUMBER (`\p{L}` / `\p{N}`, any script -- CJK, Cyrillic, Latin, digits,
 * anything). Unlike `isMeaningfulSegment`, this is NOT restricted to
 * `[A-Za-z0-9]`: that would call every non-Latin name "meaningless" again,
 * which is the exact defect this file exists to fix.
 *
 * It is ALSO not simply "any character besides `-`" (ca7ccca review fix):
 * that first version let punctuation-only input through as "meaningful",
 * so `company=".."` with no extension emitted `filename*=UTF-8''..` --
 * exactly the literal `..` this module's own `sanitizeUtf8FilenameSegment`
 * docblock argues must never reach a client, for the same "cannot know
 * every client's decode-then-save behaviour" reason it strips `/` and `\`.
 * `_`, `;` and `"` passed the same way. Requiring a real letter or digit
 * closes all of those at once while still treating every script as
 * equally meaningful.
 */
function isMeaningfulUtf8Segment(segment: string): boolean {
  return /[\p{L}\p{N}]/u.test(segment);
}

/**
 * Same cut-at-a-word-boundary idea as `truncateSegment`, but walking Unicode
 * code points (`Array.from`) rather than UTF-16 code units. A plain
 * `value.slice(0, budget)` can land in the middle of a surrogate pair for
 * any character outside the Basic Multilingual Plane, which would hand an
 * unpaired surrogate to `encodeRfc5987ExtValue` -- `encodeURIComponent`
 * throws a `URIError` on exactly that input (`ERR_INVALID_URI` / "URI
 * malformed"), which would 500 the whole download. Company and role names
 * are overwhelmingly BMP text, but there is no reason to leave that one
 * case live when iterating by code point costs nothing extra here.
 */
function truncateUtf8Segment(value: string, maxLength: number): string {
  const codePoints = Array.from(value);
  if (codePoints.length <= maxLength) return value;
  const marker = "...";
  const budget = Math.max(maxLength - marker.length, 1);
  const cut = codePoints.slice(0, budget).join("");
  const lastBoundary = cut.lastIndexOf("-");
  const trimmed = lastBoundary > 0 ? cut.slice(0, lastBoundary) : cut;
  return `${trimmed}${marker}`;
}

function buildUtf8FilenameSegment(value: string, maxLength: number): string {
  const truncated = truncateUtf8Segment(sanitizeUtf8FilenameSegment(value), maxLength);
  return isMeaningfulUtf8Segment(truncated) ? truncated : "";
}

export function tailoredResumeDownloadFilenameUtf8(
  storedFileName: string,
  company: string,
  role: string | null,
): string {
  const dot = storedFileName.lastIndexOf(".");
  const extension = sanitizeExtension(dot > 0 ? storedFileName.slice(dot) : "");

  const companySegment = buildUtf8FilenameSegment(company, MAX_COMPANY_SEGMENT_LENGTH);
  const roleSegment = role === null ? "" : buildUtf8FilenameSegment(role, MAX_ROLE_SEGMENT_LENGTH);

  const base = [companySegment, roleSegment].filter((segment) => segment.length > 0).join("-");
  return `${base.length > 0 ? base : "Tailored-Resume"}${extension}`;
}

/**
 * RFC 5987 `ext-value` encoder for the `filename*` parameter's value --
 * `UTF-8''<this>`. `encodeURIComponent` is necessary but NOT sufficient
 * here (the gap ticket ca7ccca asked this diff to check specifically):
 * it percent-encodes everything except
 * `A-Z a-z 0-9 - _ . ! ~ * ' ( )`, but RFC 5987's `attr-char` -- the set
 * `ext-value` is allowed to leave unescaped -- is narrower than that. It
 * excludes `*`, `'`, `(` and `)` (attr-char is `ALPHA / DIGIT / "!" / "#"
 * / "$" / "&" / "+" / "-" / "." / "^" / "_" / "` " / "|" / "~"`, RFC 5987
 * §3.2.1). Left alone, a company like `O'Brien (Ltd)*Co` would leave `'`,
 * `(`, `)` and `*` literal in the header value -- not a Node validator
 * failure (measured: `OutgoingMessage.setHeader` accepts it as-is) and not
 * a header-injection risk (none of the four can start a new parameter or
 * break quoting), but not RFC 5987-conformant either, which is the
 * standard this parameter is claiming to speak. So those four are
 * percent-encoded explicitly on top of `encodeURIComponent`'s output.
 * Every character `encodeURIComponent` itself does escape -- CR, LF,
 * space, `"`, `;`, `/`, `\`, and the rest of non-ASCII -- lands as a
 * `%XX` triple made of digits and uppercase A-F, which is itself a strict
 * subset of `attr-char`, so none of that needs a second pass.
 */
export function encodeRfc5987ExtValue(value: string): string {
  return encodeURIComponent(value).replace(
    /[*'()]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The suggestion set, exactly as the review UI will need it. */
export interface TailoringSuggestionsResponse {
  applicationId: string;
  resumeId: string;
  /**
   * "skipped" means no call was made and nothing was spent (`skippedReason`
   * says why). "suggested" means the model answered -- possibly with
   * nothing.
   */
  status: "suggested" | "skipped";
  skippedReason: "disabled" | "empty_resume" | "empty_job_description" | null;
  /**
   * THE STORY THIS SET TELLS (ticket 7bc03a9, Nicole's decision 9): a short
   * label, returned so the review UI can show the STRATEGY above the cards
   * rather than leaving the user to infer it from twelve of them. A posting
   * read as backend when she knows it is full-stack is then one second's
   * reading, not a discovery made on card nine.
   *
   * A LABEL, NOT A BUNDLE. Every suggestion in `suggestions` still stands
   * entirely on its own and any subset may be approved -- see
   * src/resumes/tailoring.ts's header point 4b. Nothing downstream reads
   * this field; it is not an input to generating, scoring or applying
   * anything.
   *
   * Null when the model sent none, and always null for a skipped call --
   * there was no call, so there is no story. A client shows nothing.
   */
  positioning: string | null;
  suggestions: TailoringSuggestion[];
  /**
   * NEVER COLLAPSED INTO THE ABSENCE OF SUGGESTIONS. "the model suggested
   * nothing" and "the model suggested six things we could not anchor" are
   * different events -- the second is a bug on our side -- and this array
   * is the only signal the user has that something went wrong (ticket
   * ee665fb's TailoringRefusal doc comment).
   */
  refusals: TailoringRefusal[];
}

/** What every approved change carries, whichever kind it is. */
interface ApprovedSuggestionInputBase {
  suggestionId: string;
  requestedAnchor: ParagraphAnchor;
  actualAnchor: ParagraphAnchor;
  placement: TailoringPlacement;
  reason: string;
}

/**
 * One approved change, as the client hands it back.
 *
 * `operation` IS DERIVED FROM WHICH TEXT FIELD ARRIVED, not read from the
 * client (see parseApproved). A client that sends `replacementText` is
 * approving a rewording; one that sends `insertedText` is approving a new
 * paragraph; one that sends both is told so and nothing is written. That is
 * the same discrimination src/resumes/docx-edit.ts makes, and it is made the
 * same way for the same reason: an `operation` string can be absent from a
 * request, and whatever an absent operation defaults to, one of the two
 * answers OVERWRITES a paragraph the user wanted a bullet added after.
 */
export type ApprovedSuggestionInput =
  | (ApprovedSuggestionInputBase & { operation: "replace"; replacementText: string })
  | (ApprovedSuggestionInputBase & { operation: "insert_after"; insertedText: string });

/**
 * What `approved_changes` holds for a generated row -- exactly what was
 * approved, operation included, so a reader of the row can see whether a
 * paragraph was rewritten or followed.
 *
 * The column took both shapes from the day it was created, with no CHECK and
 * no discriminator, specifically so that allowing insertion later would need
 * no migration (ticket 64d0d83). It needed none.
 */
export type StoredApprovedChange = ApprovedSuggestionInput;

export interface TailoredResumeResponse {
  id: string;
  applicationId: string;
  resumeId: string;
  fileName: string;
  contentType: string;
  fileSize: number;
  createdAt: string;
  /** 0-100, or null -- re-scoring the tailored file is a separate ticket. */
  matchScore: number | null;
  /**
   * 0-100, or null. NOT A SCORE OF THIS FILE, and a client must never
   * render it as one (ticket 6809999).
   *
   * It is the score measured for a document built from EVERY edit this app
   * offered for this (application, resume) pair -- the ceiling the user
   * would have reached by accepting all of them. They usually accept a
   * subset, so THIS file generally scores lower. A client showing it must
   * label it as a best case ("if you'd accepted every suggestion"), exactly
   * as `TailoredScoreProjectionResponse.projectedScore` must be labelled,
   * and must never put it beside a base resume's measured score as a
   * like-for-like comparison without saying which is which.
   *
   * `matchScore` above is the field that would mean "this file, scored".
   * It is still never written by anything.
   *
   * NULL IS ROUTINE, never an error: no projection was requested for this
   * generate, the stored ceiling covered a different suggestion set, or the
   * row predates this field. Render the file with no number.
   */
  offeredEditsCeilingScore: number | null;
  /**
   * Every change that went into the file, both anchors and `placement`
   * included. A `relocated` entry is the "this moved" flag Nicole's
   * 2026-12-17 decision requires on the generated file: the same approval
   * gate with feedback, so she can go back and un-approve it.
   */
  approvedChanges: StoredApprovedChange[];
}

/**
 * WHAT THE SCORE PROJECTION ANSWERS (ticket 218d9d9): "tailoring this gets
 * you from X% to Y%", before the user works through twelve cards.
 *
 * ==========================================================================
 * BOTH NUMBERS ARE MEASURED IN THIS REQUEST. TICKET ff3402d'S WHOLE POINT.
 * ==========================================================================
 *
 * `projectedScore` is the existing scorer's own answer for the document
 * `applyApprovedTailoring(resume, ALL suggestions)` produces in memory --
 * not a number the suggestions model asserted (ticket ee665fb's schema has
 * no field for one, and that stands). `baselineScore` is that SAME
 * scorer's answer for the user's unmodified resume, scored against the
 * same posting, through the same client, in the same request.
 *
 * IT USED TO BE THE STORED `application_resume_scores` ROW, read and never
 * recomputed, which kept this endpoint to one AI call. That is the defect
 * ff3402d fixes. Two single samples of a non-deterministic judge taken at
 * different times -- possibly under different prompts, rubrics, weightings
 * or models -- were being rendered as a delta with 100% of the difference
 * attributed to the user's edits. See findScoreProjectionInputsForUser
 * (src/db/queries.ts) for the removal, and SCORE_NOISE_FLOOR
 * (packages/shared) for the measurement that forced it.
 *
 * WHAT THE SECOND CALL COSTS, MEASURED, not estimated. Recorded
 * `tailoring_score_projection` usage over its first 10 real calls prices a
 * projection scoring call at $0.0172 (claude-sonnet-5-5: ~1,940 input,
 * ~540 output, ~3,167 cache-write tokens, zero cache reads -- a tailored
 * document's prefix is never warm). A tailoring action before this change
 * cost $0.1133: one Opus suggestions call at a measured $0.0961 plus that
 * $0.0172.
 *
 * THE COLD CASE IS THE NORMAL ONE, and this comment said otherwise until
 * ff3402d's review. The baseline call sends the same preamble with the
 * UNMODIFIED resume, and that prefix IS byte-identical to the one
 * `match_scoring` sends for the same resume -- but a cache hit also needs
 * `match_scoring` to have SENT it within the last five minutes, i.e. a
 * search run finishing moments before the user opens the tailoring dialog.
 * That is the exception, not the rule. So:
 *
 *     cold (typical)   + $0.0172  ->  $0.1305   + 15.2%
 *     warm (a search
 *     ran < 5 min ago) + $0.0096  ->  $0.1229   +  8.5%
 *
 * Quote +15.2% when one number is wanted.
 *
 * WHAT IT BUYS: the only version of this feature whose headline is not
 * partly an artefact of when the dashboard happened to score the resume.
 * It does NOT buy freedom from sampling noise -- two fresh calls are still
 * two draws -- which is why the band in `compareMatchScores` exists on top
 * of it. Latency is unchanged: the two calls are issued concurrently, so
 * the request waits for the slower, not for their sum.
 *
 * `projectedScore` IS NULLABLE AND ITS ABSENCE IS NOT AN ERROR. The whole
 * endpoint is an enhancement: a client that gets no number must still
 * render, approve and generate. See the route's own comment.
 */
export interface TailoredScoreProjectionResponse {
  applicationId: string;
  resumeId: string;
  /**
   * 0-100: the real score of the user's UNMODIFIED resume against this
   * posting, measured in this request by the same scorer and against the
   * same posting snapshot as `projectedScore`.
   *
   * NULL MEANS THE BASELINE CALL FAILED, NOT "never scored". The old
   * stored-read version was null when the pair had no
   * `application_resume_scores` row; there is no such case any more, since
   * the number is produced here rather than looked up. A client must
   * therefore not say "this resume hasn't been scored yet" -- it must say
   * the before number could not be worked out this time.
   *
   * Null whenever `projectedScore` is null for a whole-endpoint reason
   * (`scoring_disabled`), and independently null when only this call
   * failed: a projection with no baseline is still worth rendering, it
   * just cannot be rendered as a delta.
   */
  baselineScore: number | null;
  /**
   * The four sub-scores `baselineScore` was derived from. Null exactly
   * when `baselineScore` is null -- they come from one scoring call, which
   * either produced a usable reply or did not (ScoredJobFields is all-null
   * or all-populated).
   *
   * THE PAIR OF COMPONENT OBJECTS IS THE WHOLE POINT OF 5d0c45f. Nicole
   * got 80% -> 80% and 72% -> 72% out of tailoring on 2026-12-18, and a
   * flat total alone cannot say whether tailoring did nothing or whether
   * the headline is too blunt to show what it did. keywordCoverage
   * 55 -> 80 under a total that stayed 80 is the second case, and it is
   * only visible with both of these.
   */
  baselineComponents: MatchScoreComponents | null;
  /**
   * 0-100: the real score of the document with EVERY suggestion applied.
   * Null when no projection could be produced, with `unavailableReason`
   * saying which case it was.
   *
   * IT DESCRIBES A DOCUMENT THE USER MAY NEVER GET -- it assumes every
   * suggestion is accepted. Any client showing this MUST label it as such
   * ("if you accept all changes"); presenting it as the current number
   * once a suggestion has been rejected is the silent-wrongness class
   * Nicole has ruled out twice. Nothing here is stored, for the same
   * reason: it is a hypothetical document.
   */
  projectedScore: number | null;
  /**
   * The four sub-scores `projectedScore` was derived from. Null exactly
   * when `projectedScore` is null -- they come from the same one scoring
   * call, which either produced a usable reply or did not.
   *
   * IT DESCRIBES THE SAME HYPOTHETICAL DOCUMENT `projectedScore` does, and
   * carries the same labelling obligation: these are the components of a
   * file the user only gets if they accept every suggestion.
   */
  projectedComponents: MatchScoreComponents | null;
  /**
   * Null exactly when `projectedScore` is a number.
   *
   * IT IS ABOUT `projectedScore` ONLY, and has been since ff3402d made the
   * baseline a measurement rather than a lookup. A request where the
   * tailored document scored fine and the BASELINE call failed returns
   * `unavailableReason: null` with `baselineScore: null` -- there is a
   * projection, it just has no before number to sit beside. Folding that
   * into this field would tell a client "no projected score" about a
   * projected score it is holding.
   */
  unavailableReason: "scoring_disabled" | "scoring_failed" | null;
  /**
   * Text boxes applying EVERY suggestion would push past their declared
   * height (ticket a59f5e9, carrying forward 580cff3's own acceptance
   * criterion -- "where growth is refused instead, the user learns which
   * part was left alone and why" -- which that ticket built the detection
   * for and deliberately did not surface). ALWAYS computed, independent of
   * `unavailableReason`: the document this is read off is
   * `applyApprovedTailoring(resume, ALL suggestions)`, built before the
   * scoring call runs, so it exists whether that call succeeds, fails, or
   * never happens.
   *
   * EMPTY IS THE NORMAL CASE. See docx-edit.ts's own header: none of the
   * three real resumes this project holds contains a text box at all, so
   * this protects a user who brings a template that has one -- it is not a
   * response to damage any of Nicole's own documents have taken.
   */
  textBoxWarnings: TailoredResumeTextBoxWarning[];
}

/**
 * One text box this hypothetical document's layout review flagged, with
 * enough to point the warning at the specific review card(s) responsible
 * (ticket a59f5e9).
 *
 * SURFACED ONLY FOR `verdict: "overflows"`. Never `already_overflowing` --
 * that box was over-full before any of these changes, so approving or
 * rejecting a change here does nothing about it, and warning about it as a
 * consequence of THIS edit would be false (see docx-geometry.ts's own
 * `TextBoxFitVerdict` doc comment). Never `grows_to_fit` or `unknown`
 * either, which have no boundary to cross.
 *
 * THIS IS A REPORT OF AN ESTIMATE, NOT A MEASUREMENT, carried forward
 * unchanged from `TextBoxFitChange` (docx-geometry.ts) -- see that type's
 * own header for the error analysis. `borderline` is passed through rather
 * than resolved: resolving it one way or the other here would invent
 * certainty this endpoint does not have. A client MUST render `borderline:
 * true` as "this may not fit" and must never render `borderline: false` as
 * "this will not fit" -- it is a floor on the estimate, not a bound.
 */
export interface TailoredResumeTextBoxWarning {
  /**
   * `suggestionId`s (`part#paragraphIndex`, see `tailoringSuggestionId`) of
   * the approved changes that landed inside this box, by the PRE-EDIT
   * paragraph indices `TextBoxFitChange.paragraphIndexes` carries for
   * exactly this reason -- it is what lets a client point the warning at
   * the specific cards the user is looking at, not just "something
   * overflows". Never empty: a box whose fill changed with nothing this
   * endpoint can attribute it to is dropped rather than shown unattributed
   * (see `buildTextBoxWarnings`).
   */
  suggestionIds: string[];
  /** `TextBoxFitChange.borderline`, passed through unchanged. */
  borderline: boolean;
  /** `TextBoxFitChange.overflowPt`, passed through -- an estimate. */
  overflowPt: number;
}

export interface TailoredResumeRouteOptions {
  /**
   * The engine (src/resumes/tailoring.ts). REQUIRED, not
   * optional-with-a-disabled-default: src/app.ts already defaults it, and a
   * second default here would let a future registration silently wire a
   * live, money-spending dependency's absence into a route that reports
   * "tailoring is off" with no error anywhere.
   */
  tailoringSuggester: TailoringSuggester;
  /**
   * The client the SCORE PROJECTION scores through, already labelled
   * `tailoring_score_projection` by
   * src/integrations/anthropic/wiring.ts's buildTailoringAiDependencies --
   * a label of its own, not `match_scoring`, so one projection per
   * tailoring never hides inside a search run's per-job scoring spend
   * (epic cc203ca).
   *
   * `null` means ANTHROPIC_API_KEY is unset: the projection reports
   * `scoring_disabled` and makes no call. REQUIRED the same way
   * `tailoringSuggester` is, and for the same reason: a default here would
   * let a future registration wire the absence of a money-spending
   * dependency in silently.
   */
  scoreProjectionClient: AnthropicMessagesClient | null;
}

function badRequest(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(400).send({ error, message });
}

function applicationNotFound(reply: FastifyReply): FastifyReply {
  // Deliberately the same response whether the id does not exist or
  // belongs to a different user. Same posture as every other per-user
  // lookup in this codebase.
  return reply.code(404).send({
    error: "application_not_found",
    message: "No application with that id exists for this account.",
  });
}

/**
 * The message for a `resume_unreadable` 409, across all THREE call sites
 * below (/suggestions, the score projection, and the apply route) -- one
 * place rather than three copies that could say different things about the
 * same failure code.
 *
 * TWO OF THE FOUR REASONS ARE NEW (ticket 5a9f908): "tracked_changes" and
 * "content_control" are a document this engine REFUSES TO EDIT AT ALL
 * (extractDocxParagraphs / applyApprovedTailoring both now detect this
 * before doing anything else -- see docx-text.ts's
 * "TRACKED CHANGES AND CONTENT CONTROLS MUST BE REFUSED"), and the
 * ticket's own acceptance criterion is that the message name what the user
 * should do about it: "accept or reject the tracked changes in Word, then
 * re-upload" is actionable, "This resume could not be read as a .docx
 * (tracked_changes)" -- the pre-existing generic template below -- is not.
 * The other two reasons ("not_a_docx", "docx_too_large") genuinely have
 * nothing more specific to say -- the file is either not readable at all or
 * too big to process -- so they keep the template unchanged.
 */
function resumeUnreadableMessage(failure: DocxExtractionFailure | DocxContentHazardReason): string {
  switch (failure) {
    case "tracked_changes":
      return (
        "This resume has tracked changes turned on, so Word is keeping both the current wording and " +
        "whatever was deleted, and we can't safely tell which is which. In Word: Review > Accept All " +
        "Changes (or Reject All Changes, if the deletions should stay gone), save, and re-upload before " +
        "tailoring this resume."
      );
    case "content_control":
      return (
        "This resume contains a content control (a structured field Word manages, like a dropdown or a " +
        "date picker), and editing text inside one isn't safe -- Word can silently discard the change or " +
        "break the control. Remove it in Word (select it, then Developer tab > Controls > Remove Content " +
        "Control, or retype that text as plain text) and re-upload before tailoring this resume."
      );
    default:
      return `This resume could not be read as a .docx (${failure}).`;
  }
}

/** `{ resumeId }`, from an unvalidated JSON body. */
function readResumeId(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const resumeId = (body as { resumeId?: unknown }).resumeId;
  return typeof resumeId === "string" && UUID_PATTERN.test(resumeId) ? resumeId : null;
}

function isAnchor(value: unknown): value is ParagraphAnchor {
  if (typeof value !== "object" || value === null) return false;
  const anchor = value as Record<string, unknown>;
  return (
    typeof anchor.part === "string" &&
    typeof anchor.paragraphIndex === "number" &&
    Number.isInteger(anchor.paragraphIndex) &&
    anchor.paragraphIndex >= 0 &&
    typeof anchor.expectedText === "string"
  );
}

type ApprovedParse =
  | { ok: true; approved: ApprovedSuggestionInput[] }
  | { ok: false; error: string; message: string };

/**
 * Validates the approved subset.
 *
 * THE suggestionId CHECK IS NOT CEREMONY. The id is `part#paragraphIndex`
 * derived from the ACTUAL anchor (ticket ee665fb), so re-deriving it and
 * comparing is what makes "approve by suggestionId" mean something on a
 * stateless round trip: a client that pairs the id of one change with the
 * anchor of another is told so, rather than having its mismatch written
 * into a resume. The duplicate check is the same invariant from the other
 * side -- the engine refuses two suggestions on one paragraph because two
 * edits to one paragraph cannot both be approved independently, and an
 * approval list must not reintroduce what it refused.
 */
function parseApproved(body: unknown): ApprovedParse {
  const raw = (body as { approved?: unknown } | null)?.approved;
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: "invalid_approved",
      message: "approved must be an array of suggestions returned by the suggestions endpoint.",
    };
  }
  if (raw.length > MAX_TAILORING_SUGGESTIONS) {
    return {
      ok: false,
      error: "too_many_changes",
      message: `At most ${MAX_TAILORING_SUGGESTIONS} changes can be approved at once.`,
    };
  }

  const approved: ApprovedSuggestionInput[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      return {
        ok: false,
        error: "invalid_approved",
        message: "Each approved entry must be an object.",
      };
    }
    const change = entry as Record<string, unknown>;
    if (!isAnchor(change.requestedAnchor) || !isAnchor(change.actualAnchor)) {
      return {
        ok: false,
        error: "invalid_approved",
        message:
          "Each approved entry needs requestedAnchor and actualAnchor as {part, paragraphIndex, expectedText}.",
      };
    }
    if (change.placement !== "as_requested" && change.placement !== "relocated") {
      return {
        ok: false,
        error: "invalid_approved",
        message: "Each approved entry needs placement 'as_requested' or 'relocated'.",
      };
    }
    // WHICH KIND OF CHANGE THIS IS, decided by which text field arrived and
    // never by an `operation` string the client may or may not have sent.
    // See ApprovedSuggestionInput.
    const hasReplacement = change.replacementText !== undefined;
    const hasInsertion = change.insertedText !== undefined;
    if (hasReplacement && hasInsertion) {
      return {
        ok: false,
        error: "invalid_approved",
        message:
          "An approved entry is either a replacement or an insertion: send replacementText or insertedText, never both.",
      };
    }
    if (hasInsertion) {
      if (typeof change.insertedText !== "string" || change.insertedText.trim() === "") {
        // An empty insertion would add a blank paragraph to the user's
        // document. The writer refuses it too; refusing it here names it as
        // a client bug instead of a mid-set failure.
        return {
          ok: false,
          error: "invalid_approved",
          message: "Each approved insertion needs a non-empty insertedText.",
        };
      }
    } else if (typeof change.replacementText !== "string" || change.replacementText.trim() === "") {
      // Substitution cannot delete a paragraph -- a replacement with nothing
      // in it is a deletion wearing a rewrite's clothes (ticket ee665fb,
      // point 1). The writer refuses this too; refusing it here names it as
      // a client bug instead of a mid-set failure.
      return {
        ok: false,
        error: "invalid_approved",
        message: "Each approved entry needs a non-empty replacementText.",
      };
    }
    // AND AN `operation` THAT ARRIVES MUST AGREE WITH THE FIELD THAT ARRIVED.
    //
    // The field decides, so a request could simply omit `operation` -- the
    // real client does, and that is fine. What is NOT fine is the two
    // disagreeing: `operation: "insert_after"` carrying `replacementText`
    // asks to add a bullet and supplies the bytes that OVERWRITE the
    // paragraph it would have followed, and silently honouring the field is
    // exactly the destructive answer this whole discrimination exists to
    // prevent. Reproduced on the real route by 63dc09e's fable reviewer:
    // before this check it returned 200 with paragraph 3 overwritten.
    //
    // The shipped web client cannot send it (ApprovedChangeDto has no such
    // field), but a hand-rolled request is this module's own stated threat
    // model -- it is the reason the writer still refuses a section-ending
    // anchor -- so the boundary has to be as strict as the model-side parser
    // already is (src/resumes/tailoring.ts, parseTailoringResponse).
    const impliedOperation = hasInsertion ? "insert_after" : "replace";
    if (change.operation !== undefined && change.operation !== impliedOperation) {
      return {
        ok: false,
        error: "invalid_approved",
        message: `An approved entry says operation ${JSON.stringify(change.operation)} but carries the text of a ${impliedOperation}.`,
      };
    }
    const expectedId = tailoringSuggestionId(change.actualAnchor);
    if (change.suggestionId !== expectedId) {
      return {
        ok: false,
        error: "suggestion_id_mismatch",
        message: `suggestionId ${JSON.stringify(change.suggestionId)} does not match its actualAnchor (expected ${JSON.stringify(expectedId)}).`,
      };
    }
    if (seen.has(expectedId)) {
      return {
        ok: false,
        error: "duplicate_suggestion",
        message: `More than one approved change targets ${expectedId}.`,
      };
    }
    seen.add(expectedId);
    const base: ApprovedSuggestionInputBase = {
      suggestionId: expectedId,
      requestedAnchor: change.requestedAnchor,
      actualAnchor: change.actualAnchor,
      placement: change.placement,
      reason: typeof change.reason === "string" ? change.reason : "",
    };
    approved.push(
      hasInsertion
        ? { ...base, operation: "insert_after", insertedText: change.insertedText as string }
        : { ...base, operation: "replace", replacementText: change.replacementText as string },
    );
  }
  return { ok: true, approved };
}

/**
 * One approved change, narrowed to what the writer needs: the anchor and the
 * text. Nothing else travels -- not the suggestion id, not the placement,
 * not the reason -- because the writer decides what to WRITE and none of
 * those are inputs to that.
 */
function toWriterChange(change: ApprovedSuggestionInput): ApprovedTailoringChange {
  return change.operation === "insert_after"
    ? { actualAnchor: change.actualAnchor, insertedText: change.insertedText }
    : { actualAnchor: change.actualAnchor, replacementText: change.replacementText };
}

/**
 * An opaque, stable identifier for ONE edit -- what the offered-edits
 * ceiling's `offered_suggestions` column stores, one per edit the scored
 * document was built from (ticket 6809999, migration 1799400000000).
 *
 * WHAT IT COVERS IS EXACTLY WHAT DETERMINES THE DOCUMENT, and nothing else:
 * the operation, the actual anchor (part, paragraph index, and the text
 * that paragraph was expected to hold), and the new text. That is precisely
 * the set `toWriterChange` above keeps -- so two changes with equal
 * fingerprints produce byte-identical edits, and the generate path can ask
 * "was this edit one of the ones the ceiling was measured over?" and get a
 * real answer.
 *
 * `suggestionId`, `placement` and `reason` are DELIBERATELY NOT IN IT.
 * `toWriterChange` drops all three because none of them is an input to what
 * gets written; including them here would void a perfectly good ceiling
 * whenever a client sent, say, a differently-worded `reason` to the two
 * endpoints. (`suggestionId` is additionally redundant: parseApproved
 * re-derives it from `actualAnchor` and refuses a mismatch, so it carries
 * no information the anchor does not.)
 *
 * HASHED, NOT STORED PLAIN, and that is a privacy requirement rather than a
 * size one: the tuple below contains the user's own resume wording and the
 * model's replacement for it. The ceiling table is a cache of ONE NUMBER
 * and must not become a second copy of anyone's resume (see the migration's
 * header). A hash answers "same edit?" and nothing else; it cannot be read
 * back into text.
 *
 * NUL-SEPARATED because the fields are user- and model-supplied strings and
 * a separator that can occur inside one of them is a collision waiting to
 * happen -- `part` is a .docx part name, but `expectedText` and the
 * replacement are free text. NUL cannot appear in either: the email-import
 * path (ticket fdeb402) had to sanitise NUL out precisely because Postgres
 * `text` rejects it, so a value that reached this function through the
 * database cannot contain one, and a request body carrying one would fail
 * on the way in.
 */
export function suggestionFingerprint(change: ApprovedSuggestionInput): string {
  const text = change.operation === "insert_after" ? change.insertedText : change.replacementText;
  const tuple = [
    change.operation,
    change.actualAnchor.part,
    String(change.actualAnchor.paragraphIndex),
    change.actualAnchor.expectedText,
    text,
  ].join("\u0000");
  return createHash("sha256").update(tuple, "utf8").digest("hex");
}

/**
 * ==========================================================================
 * THE ONE DECISION: WHICH SUGGESTION SET THE STORED NUMBER DESCRIBES
 * ==========================================================================
 *
 * Ticket 6809999. Changing this is meant to be a one-line edit here, and
 * the cost of each answer is stated so whoever changes it sees the bill at
 * the moment of changing it rather than in next month's usage report.
 *
 *  - `"all_offered_edits"` (TODAY'S ANSWER). The number is the ceiling the
 *    score-projection request already measured over EVERY offered edit.
 *    **Costs nothing**: that call has already happened and been paid for,
 *    and the generate route spends nothing on scoring. The number can
 *    overstate the file actually produced, because the user usually accepts
 *    a subset -- `offeredEditsCeilingScore` is named and commented to say
 *    exactly that, everywhere it appears.
 *
 *  - `"approved_edits_only"` (THE ALTERNATIVE, DECLINED). Score the
 *    document the user actually approved, which is a different document
 *    from the one above and therefore **costs one additional SCORING_MODEL
 *    call per generate** (~$0.0172 measured, see
 *    TailoredScoreProjectionResponse's header) on a path that currently
 *    spends nothing. Nicole declined it on cost, 2026-12-29: "I didn't want
 *    to spend another tailoring call ... on figuring out what the new
 *    resume actually scores against the job description. It's just these
 *    tailoring calls are already expensive. That's why I said good enough
 *    also." And it would buy a noisy number, not a true one: 35868e6
 *    measured this scorer fifteen times over byte-identical bytes and 32%
 *    of pairings show a DROP on a document that did not change
 *    (SCORE_NOISE_FLOOR, packages/shared).
 *
 * WHOEVER FLIPS THIS: the flip is this constant plus `ceilingScoreToStore`
 * below, and it is NOT only a code change -- it is a decision to start
 * spending a third scoring call on every generate, and the column's name,
 * comment and every doc comment pointing at it stop being accurate the
 * moment it is flipped. Rename the column in the same change; a "ceiling"
 * that is really a measurement is the silent-wrongness class this project
 * has ruled out repeatedly.
 */
type StoredProjectionBasis = "all_offered_edits" | "approved_edits_only";
export const STORED_PROJECTION_BASIS: StoredProjectionBasis = "all_offered_edits";

/**
 * THE SWITCH POINT'S ONE IMPLEMENTATION: what the generate route freezes
 * onto the row it is about to create, under `STORED_PROJECTION_BASIS`
 * above. Every other part of this ticket -- the column, the carrier table,
 * the response field -- is plumbing around this function's answer.
 *
 * `"all_offered_edits"` means the answer is a LOOKUP, not a measurement, and
 * so this function makes no AI call, spends nothing, and adds no latency
 * beyond one indexed primary-key read.
 *
 * THREE WAYS IT HONESTLY RETURNS NULL, none of them an error:
 *  1. No ceiling for the pair -- the user generated without ever opening
 *     the projection, which the dialog does not require.
 *  2. The stored ceiling does not cover every change in this file. The
 *     carrier is keyed by (application, resume), which is the only key both
 *     requests can compute, so a ceiling CAN be left over from a projection
 *     of an entirely different suggestion set -- re-requested suggestions
 *     after editing the resume, say. Copying it then would put a number
 *     measured over other edits onto this file, which is exactly the
 *     silent wrongness the column's name exists to prevent. The approved
 *     set must be a SUBSET of the offered set (the user un-approves cards;
 *     they cannot invent new ones), so "every approved change is one the
 *     ceiling covers" is the right check -- not set equality, which would
 *     throw the ceiling away in the normal case of accepting a subset.
 *  3. The read failed. A missing label is a smaller harm than a 500 on a
 *     file the user has already waited for, and the file itself is complete
 *     without it.
 *
 * It must never return a number for a file whose edits it cannot account
 * for. Everything above is in service of that one property.
 */
async function ceilingScoreToStore(args: {
  userId: string;
  applicationId: string;
  resumeId: string;
  approved: ApprovedSuggestionInput[];
  log: FastifyBaseLogger;
}): Promise<number | null> {
  // TO SWITCH TO `"approved_edits_only"`: this lookup is replaced by a
  // createClaudeScoreJob call over the bytes the generate route is holding
  // -- which is ONE MORE SCORING_MODEL CALL ON EVERY GENERATE, on a path
  // that currently spends nothing. Read STORED_PROJECTION_BASIS above
  // before doing it; it is a spending decision, not a refactor.
  try {
    const ceiling = await findTailoredScoreCeiling(args.userId, args.applicationId, args.resumeId);
    if (ceiling === null) return null;
    const covered = new Set(ceiling.offeredSuggestions);
    const uncovered = args.approved.filter((change) => !covered.has(suggestionFingerprint(change)));
    if (uncovered.length > 0) {
      args.log.warn(
        {
          applicationId: args.applicationId,
          resumeId: args.resumeId,
          // COUNTS ONLY, never the changes: this path handles the user's
          // resume wording and a posting's text, and a log line is the
          // easiest place for either to leak.
          approvedCount: args.approved.length,
          uncoveredCount: uncovered.length,
          offeredCount: ceiling.offeredSuggestions.length,
        },
        "stored offered-edits ceiling does not cover every approved change; storing no projection for this file",
      );
      return null;
    }
    return ceiling.ceilingScore;
  } catch (err: unknown) {
    args.log.warn(
      {
        applicationId: args.applicationId,
        resumeId: args.resumeId,
        errorName: err instanceof Error ? err.name : "unknown",
        // A pg DatabaseError's `.name` is literally "error" -- see the
        // email-import trap (ticket fdeb402). The SQLSTATE is the only
        // thing that distinguishes a deadlock from a constraint violation.
        code: (err as { code?: unknown } | null)?.code,
        constraint: (err as { constraint?: unknown } | null)?.constraint,
      },
      "offered-edits ceiling could not be read; generating without a projection",
    );
    return null;
  }
}

/**
 * Turn the writer's layout report (`DocxEditOutcome.textBoxFit`) into
 * something a client can act on (ticket a59f5e9): drop every verdict but
 * `overflows` -- which is how "does not fire on a box that was already
 * over-full before any edit" is satisfied, since `already_overflowing` is a
 * distinct verdict that never reaches this filter -- and attribute each
 * remaining one to the `suggestionId`s of the applied changes whose
 * PRE-EDIT anchor paragraph sits inside that box's PRE-EDIT paragraph list.
 * `DocxEditApplication.paragraphIndex` and `TextBoxFitChange.paragraphIndexes`
 * are the same index space for exactly this reason -- see both types' own
 * doc comments.
 */
function buildTextBoxWarnings(written: DocxEditOutcome): TailoredResumeTextBoxWarning[] {
  const warnings: TailoredResumeTextBoxWarning[] = [];
  for (const change of written.textBoxFit) {
    if (change.verdict !== "overflows") continue;
    const boxParagraphs = new Set(change.paragraphIndexes);
    const suggestionIds = written.applied
      .filter((application) => boxParagraphs.has(application.paragraphIndex))
      .map((application) => tailoringSuggestionId(application));
    // Defensive, not expected: reportTextBoxFit (docx-edit.ts) only reports
    // a box whose fill actually changed, which cannot happen without some
    // applied change landing inside it. Showing an overflow this endpoint
    // cannot pin on a specific change would violate the one thing this
    // ticket requires beyond detection -- SAYING which change -- so an
    // unattributable warning is dropped rather than shown vague.
    if (suggestionIds.length === 0) continue;
    warnings.push({ suggestionIds, borderline: change.borderline, overflowPt: change.overflowPt });
  }
  return warnings;
}

export function registerTailoredResumeRoutes(
  app: FastifyInstance,
  options: TailoredResumeRouteOptions,
): void {
  /**
   * Ask for suggestions. Spends real money (one Opus call at effort
   * "high"), so every cheap refusal -- unknown application, unknown resume,
   * no posting snapshot, unreadable .docx -- happens BEFORE the call.
   */
  app.post<{ Params: { id: string }; Body: unknown }>(
    "/applications/:id/tailored-resume/suggestions",
    { preHandler: requireSession },
    async (request, reply): Promise<TailoringSuggestionsResponse | FastifyReply> => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }
      const resumeId = readResumeId(request.body);
      if (resumeId === null) {
        return badRequest(reply, "invalid_resume_id", "resumeId must be a valid resume id.");
      }

      const application = await findTailoringJobDescriptionForUser(user.id, request.params.id);
      if (application === null) return applicationNotFound(reply);
      if (application.jobDescription === null) {
        return reply.code(409).send({
          error: "no_posting",
          message:
            "This application has no stored job posting, so there is nothing to tailor towards.",
        });
      }

      const resume = await findResumeFileForUser(user.id, resumeId);
      if (resume === null) {
        return reply.code(404).send({
          error: "resume_not_found",
          message: "No resume with that id exists for this account.",
        });
      }

      const read = extractDocxParagraphs(resume.fileBytes);
      if (read.paragraphs === null) {
        return reply.code(409).send({
          error: "resume_unreadable",
          message: resumeUnreadableMessage(read.failure ?? "not_a_docx"),
        });
      }

      const outcome = await options.tailoringSuggester.suggest({
        // UNTRUSTED, and passed as data: it was scraped from an employer's
        // page. The engine's preamble is what fences it.
        jobDescription: application.jobDescription,
        paragraphs: read.paragraphs,
        lengthConstraint: TAILORING_LENGTH_CONSTRAINT,
      });

      if (outcome.status === "skipped") {
        return {
          applicationId: application.applicationId,
          resumeId: resume.id,
          status: "skipped",
          skippedReason: outcome.reason,
          // No call was made, so there is no story to show.
          positioning: null,
          suggestions: [],
          refusals: [],
        };
      }
      return {
        applicationId: application.applicationId,
        resumeId: resume.id,
        status: "suggested",
        skippedReason: null,
        positioning: outcome.positioning,
        suggestions: outcome.suggestions,
        refusals: outcome.refusals,
      };
    },
  );

  /**
   * THE SCORE PROJECTION (ticket 218d9d9): "if you accept all changes,
   * this resume scores Y% instead of X%".
   *
   * A SEPARATE CALL FROM /suggestions, NOT FOLDED INTO IT, and that is the
   * ticket's own design call kept rather than overturned. The suggestions
   * call is Opus at effort "high" over a whole resume and a whole posting
   * and routinely takes tens of seconds; the client bounds it with
   * SUGGESTIONS_TIMEOUT_MS (90s, apps/web's TailoredResumeDialog). Adding
   * a second model round trip -- a Sonnet scoring call over the whole
   * tailored document -- inside that same request puts both calls under
   * one deadline, so a slow projection would turn a perfectly good
   * suggestion set into a timeout and leave the user with NOTHING. Split,
   * the worst case is suggestions that render immediately and a number
   * that never arrives, which is exactly the degradation this endpoint is
   * designed for. No measurement overturned that: the arithmetic is
   * one-sided (any added latency strictly raises the chance of blowing a
   * deadline the suggestions call already owns), and the only thing the
   * split costs is one HTTP round trip on a path that is already seconds
   * long.
   *
   * SPENDS REAL MONEY (TWO SCORING_MODEL calls since ticket ff3402d -- the
   * tailored document and the unmodified one), so every cheap refusal --
   * unknown application or resume, no posting snapshot, an unreadable
   * .docx, a stale anchor -- happens BEFORE either call, the same posture
   * the suggestions route takes. The measured price of the pair, and what
   * the second call buys, are in TailoredScoreProjectionResponse's header.
   *
   * STORES NOTHING. The document it scores exists only in memory and the
   * number describes a hypothetical: `tailored_resumes.match_score` is for
   * a file that actually exists, and writing this there would make a
   * number about a document the user may never generate look like a
   * property of one they did.
   *
   * AMENDED 2026-12-29 (ticket 6809999): "STORES NOTHING" is no longer
   * literally true, and the REASON above is exactly why what it now stores
   * is stored where it is. The document is still built in memory and
   * dropped; `tailored_resumes.match_score` is still never written by
   * anything. What is kept is the NUMBER, alone, in
   * `tailored_resume_score_ceilings` (migration 1799400000000), so the
   * generate request that may follow can freeze it onto the row it creates
   * as `offered_edits_ceiling_score` -- a differently-named column whose
   * name and comment say it is a CEILING over the offered edits and not a
   * measurement of any file. Nicole asked for this ("we should save that
   * ... and then when we're in ApplyBot, it'll know a close enough score")
   * and declined the alternative, scoring the file actually produced, on
   * cost: it would need a third SCORING_MODEL call on a path that spends
   * nothing. See STORED_PROJECTION_BASIS for that decision and the one
   * place to change it.
   */
  app.post<{ Params: { id: string }; Body: unknown }>(
    "/applications/:id/tailored-resume/score-projection",
    { preHandler: requireSession },
    async (request, reply): Promise<TailoredScoreProjectionResponse | FastifyReply> => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }
      const resumeId = readResumeId(request.body);
      if (resumeId === null) {
        return badRequest(reply, "invalid_resume_id", "resumeId must be a valid resume id.");
      }
      // The SAME validation the generate route runs, on the SAME payload
      // shape -- the client sends the whole suggestion set here, and the
      // approved subset there, so a payload that could not be generated
      // from must not be projected from either.
      const parsed = parseApproved(request.body);
      if (!parsed.ok) return badRequest(reply, parsed.error, parsed.message);
      if (parsed.approved.length === 0) {
        return badRequest(
          reply,
          "no_changes_approved",
          "There are no changes to project a score for.",
        );
      }

      const inputs = await findScoreProjectionInputsForUser(user.id, request.params.id);
      if (inputs === null) return applicationNotFound(reply);
      if (inputs.posting === null) {
        // Same refusal as the suggestions route, for the same reason: with
        // no stored posting there is nothing to score against -- neither
        // document, since both halves of the comparison are scored against
        // this one snapshot.
        return reply.code(409).send({
          error: "no_posting",
          message:
            "This application has no stored job posting, so there is nothing to score against.",
        });
      }

      const resume = await findResumeFileForUser(user.id, resumeId);
      if (resume === null) {
        return reply.code(404).send({
          error: "resume_not_found",
          message: "No resume with that id exists for this account.",
        });
      }

      // THE PROJECTED DOCUMENT. applyApprovedTailoring is pure and
      // persists nothing (its own header, and this module's "the stored
      // resume is never touched" section), which is exactly what an
      // in-memory projection needs: these bytes are scored and dropped.
      const changes: ApprovedTailoringChange[] = parsed.approved.map(toWriterChange);
      const written = applyApprovedTailoring(resume.fileBytes, changes);
      if (written.failure !== null || written.bytes === null) {
        return reply.code(409).send({
          error: "resume_unreadable",
          message: resumeUnreadableMessage(written.failure ?? "not_a_docx"),
        });
      }
      if (written.refused.length > 0) {
        // Decision 2 in this module's header, applied here BEFORE spending
        // anything: a projection of a partially-applied set would be a
        // number for a document nobody is going to be offered. One rule
        // for the same event, and the remedy is the same -- request
        // suggestions again against the current resume.
        return reply.code(409).send({
          error: "changes_refused",
          message:
            "Some of these changes no longer match this resume, so no score could be projected. Request suggestions again.",
          refused: written.refused.map((refusal) => ({
            suggestionId: tailoringSuggestionId(refusal),
            reason: refusal.reason satisfies DocxEditRefusalReason,
            part: refusal.part,
            paragraphIndex: refusal.paragraphIndex,
          })),
        });
      }

      // THE LAYOUT WARNING (ticket a59f5e9), read off the SAME `written`
      // the score projection already produced -- no second apply pass, and
      // computed here so it reaches the client whether scoring is on, off,
      // or fails below: the document it describes exists regardless.
      const textBoxWarnings = buildTextBoxWarnings(written);

      if (options.scoreProjectionClient === null) {
        return {
          applicationId: inputs.applicationId,
          resumeId: resume.id,
          baselineScore: null,
          baselineComponents: null,
          projectedScore: null,
          projectedComponents: null,
          unavailableReason: "scoring_disabled",
          textBoxWarnings,
        };
      }

      // ==================================================================
      // THE TWO AI CALLS (ticket ff3402d), ISSUED TOGETHER
      // ==================================================================
      //
      // The real scorer, twice: once over the real tailored bytes and once
      // over the user's UNMODIFIED resume. createClaudeScoreJob extracts
      // the .docx's text itself (src/matching/scoring.ts), so what reaches
      // the model is the actual wording of each document, and nothing here
      // re-implements any part of scoring. Both see the same posting, from
      // the same stored snapshot, narrowed by the same toScorableJob --
      // which is what the word "comparable" has to mean.
      //
      // CONCURRENTLY, so the request waits for the slower call rather than
      // for their sum. `allSettled`, not `all`: a rejected baseline must
      // not discard a perfectly good projection (nor the reverse), and
      // `all` would reject the pair on the first failure. Each promise
      // therefore has to be CREATED before either is awaited -- a `try`
      // around two sequential `await`s is the shape that silently serialises
      // them.
      //
      // TWO SEPARATE createClaudeScoreJob CALLS, not one scorer reused:
      // that factory binds the resume content block per resume (it caches
      // the extracted text and marks the cache breakpoint), so one scorer
      // cannot score two documents. The two prefixes differ, so they do not
      // share a prompt-cache entry with each other -- but the baseline's
      // prefix IS byte-identical to the one `match_scoring` sends for this
      // resume, so it hits a warm cache whenever this resume was scored in
      // the last five minutes.
      //
      // Both narrowings are hoisted into locals first. TypeScript's
      // narrowing of `options.scoreProjectionClient` (non-null since the
      // early return above) and `inputs.posting` (non-null since the 409)
      // does not survive into a closure, and the alternative to two consts
      // is two `as` casts asserting what the control flow already proved.
      const scoringClient = options.scoreProjectionClient;
      const scorablePosting = toScorableJob(inputs.posting);
      const scoreDocument = (bytes: Buffer) =>
        createClaudeScoreJob(scoringClient, bytes)(scorablePosting);
      const [baseline, projected] = await Promise.allSettled([
        scoreDocument(resume.fileBytes),
        scoreDocument(written.bytes),
      ]);

      // DEGRADES, NEVER GATES, independently per call. A failed or refused
      // scoring call leaves the suggestions this projection describes
      // perfectly usable and approvable -- the client simply shows one
      // number fewer. Logged at warn with the error's class only (never its
      // message, which can echo model output -- same posture as the usage
      // recorder's errorName).
      //
      // THE PROJECTION INHERITS THE SCORER'S SHAPE FOR FREE, which is
      // exactly what ticket 5d0c45f needed from it: this route never had
      // its own schema, prompt or parser, so the components arrive the
      // moment the scorer returns them, with nothing here to keep in sync.
      // Taken as a PAIR with matchScore, never separately: ScoredJobFields
      // is all-null or all-populated.
      const unwrap = (
        settled: PromiseSettledResult<Awaited<ReturnType<typeof scoreDocument>>>,
        which: "baseline" | "projected",
      ): { score: number | null; components: MatchScoreComponents | null } => {
        if (settled.status === "fulfilled") {
          return { score: settled.value.matchScore, components: settled.value.components };
        }
        const err: unknown = settled.reason;
        request.log.warn(
          {
            applicationId: inputs.applicationId,
            resumeId: resume.id,
            half: which,
            errorName: err instanceof Error ? err.name : "unknown",
          },
          "tailored-resume score projection call failed; returning no number for that half",
        );
        return { score: null, components: null };
      };
      const before = unwrap(baseline, "baseline");
      const after = unwrap(projected, "projected");

      // ==================================================================
      // THE ONE THING THIS REQUEST NOW REMEMBERS (ticket 6809999)
      // ==================================================================
      //
      // This route's header used to say "STORES NOTHING", and the REASON it
      // gave is untouched: a number about a document the user may never
      // generate must not be written where a measurement of a real file
      // belongs. `tailored_resumes.match_score` is still never written by
      // anything, here or in the generate route.
      //
      // What is remembered is the number ALONE, in its own table, keyed by
      // the pair, so the generate request that may follow can freeze it
      // onto the row it creates. Nothing about the DOCUMENT is stored: the
      // bytes scored above are still dropped, and `offered_suggestions`
      // holds one hash per edit, never the edits (see
      // `suggestionFingerprint`). A ceiling nobody generates against is a
      // stale integer and a list of hashes.
      //
      // ONLY ON A REAL NUMBER. A disabled or failed scoring call writes
      // nothing, so "no row" means "no ceiling" with no null case to
      // interpret -- application_resume_scores' discipline, which this
      // table can afford because its rows are driven by having a SCORE
      // rather than by having a file.
      //
      // DEGRADES, NEVER GATES, the same way the scoring calls above do. The
      // user asked for a projection and it is in hand; failing their
      // request because a cache write failed would trade the thing they
      // asked for against a label on a file they have not generated yet.
      // Logged with the error's CLASS only -- never its message, which can
      // carry query text, and never any document content.
      if (after.score !== null) {
        try {
          const saved = await saveTailoredScoreCeiling({
            userId: user.id,
            applicationId: inputs.applicationId,
            resumeId: resume.id,
            ceilingScore: after.score,
            offeredSuggestions: parsed.approved.map(suggestionFingerprint),
          });
          if (!saved) {
            request.log.warn(
              { applicationId: inputs.applicationId, resumeId: resume.id },
              "offered-edits ceiling not recorded: the application/resume pair is no longer this user's",
            );
          }
        } catch (err: unknown) {
          request.log.warn(
            {
              applicationId: inputs.applicationId,
              resumeId: resume.id,
              errorName: err instanceof Error ? err.name : "unknown",
              // See the "a Postgres error reaches the logs as the word
              // 'error'" trap: errorName alone cannot tell a deadlock from
              // a constraint violation.
              code: (err as { code?: unknown } | null)?.code,
              constraint: (err as { constraint?: unknown } | null)?.constraint,
            },
            "offered-edits ceiling could not be recorded; the projection is unaffected",
          );
        }
      }

      return {
        applicationId: inputs.applicationId,
        resumeId: resume.id,
        // NULL HERE MEANS "the baseline call failed", never "never
        // scored" -- see this field's own doc comment. It is deliberately
        // NOT folded into `unavailableReason`, which is about the
        // projection.
        baselineScore: before.score,
        baselineComponents: before.components,
        projectedScore: after.score,
        projectedComponents: after.components,
        // A scorer that resolved with UNSCORED (unreadable bytes, no API
        // answer it could use) is reported the same way a thrown one is:
        // from the client's side both are "no number this time".
        unavailableReason: after.score === null ? "scoring_failed" : null,
        textBoxWarnings,
      };
    },
  );

  /**
   * Approve a subset and get the file. One gate: no second whole-file
   * confirmation (Nicole, 2026-12-17).
   */
  app.post<{ Params: { id: string }; Body: unknown }>(
    "/applications/:id/tailored-resume",
    { preHandler: requireSession },
    async (request, reply): Promise<TailoredResumeResponse | FastifyReply> => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }
      const resumeId = readResumeId(request.body);
      if (resumeId === null) {
        return badRequest(reply, "invalid_resume_id", "resumeId must be a valid resume id.");
      }
      const parsed = parseApproved(request.body);
      if (!parsed.ok) return badRequest(reply, parsed.error, parsed.message);
      if (parsed.approved.length === 0) {
        // Decision 1 in this module's header: no file, and the reason named.
        return badRequest(
          reply,
          "no_changes_approved",
          "Approve at least one change to generate a tailored resume.",
        );
      }

      const application = await findTailoringJobDescriptionForUser(user.id, request.params.id);
      if (application === null) return applicationNotFound(reply);

      const resume = await findResumeFileForUser(user.id, resumeId);
      if (resume === null) {
        return reply.code(404).send({
          error: "resume_not_found",
          message: "No resume with that id exists for this account.",
        });
      }

      // The anchors are checked against the resume AS IT IS NOW, not as it
      // was when the suggestions were made. That is the stale-anchor
      // defence and it is the writer's own: an anchor whose paragraph no
      // longer says what it expects is `text_mismatch`, never a blind edit.
      const changes: ApprovedTailoringChange[] = parsed.approved.map(toWriterChange);
      const written = applyApprovedTailoring(resume.fileBytes, changes);

      if (written.failure !== null || written.bytes === null) {
        return reply.code(409).send({
          error: "resume_unreadable",
          message: resumeUnreadableMessage(written.failure ?? "not_a_docx"),
        });
      }
      if (written.refused.length > 0) {
        // Decision 2 in this module's header: nothing is stored, and every
        // refusal comes back with the suggestionId that died.
        return reply.code(409).send({
          error: "changes_refused",
          message:
            "Some approved changes no longer match this resume, so no file was generated. Request suggestions again.",
          refused: written.refused.map((refusal) => ({
            suggestionId: tailoringSuggestionId(refusal),
            reason: refusal.reason satisfies DocxEditRefusalReason,
            part: refusal.part,
            paragraphIndex: refusal.paragraphIndex,
          })),
        });
      }

      // Only now, holding the new bytes, is anything written down -- and
      // what is written is a NEW row, never an overwrite of `resumes`.
      // Already carries its own operation, derived from the text field that
      // arrived rather than from anything the client asserted.
      const approvedChanges: StoredApprovedChange[] = parsed.approved;
      // THE ONE NUMBER THIS ROUTE FREEZES ONTO THE ROW (ticket 6809999).
      // A lookup, not a measurement -- this route still makes no AI call of
      // any kind, which is the cost constraint the whole design turns on.
      // Null is routine; see ceilingScoreToStore for all three ways.
      const offeredEditsCeilingScore = await ceilingScoreToStore({
        userId: user.id,
        applicationId: application.applicationId,
        resumeId: resume.id,
        approved: parsed.approved,
        log: request.log,
      });
      const stored = await insertCurrentTailoredResume({
        userId: user.id,
        applicationId: application.applicationId,
        resumeId: resume.id,
        origin: "generated",
        fileName: tailoredFileName(resume.fileName),
        contentType: DOCX_CONTENT_TYPE,
        fileBytes: written.bytes,
        approvedChanges,
        offeredEditsCeilingScore,
      });
      if (stored === null) return applicationNotFound(reply);

      return {
        id: stored.id,
        applicationId: stored.applicationId,
        resumeId: stored.resumeId,
        fileName: stored.fileName,
        contentType: stored.contentType,
        fileSize: stored.fileSize,
        createdAt: stored.createdAt.toISOString(),
        matchScore: stored.matchScore,
        // Read back off the INSERTed row rather than echoed from the local
        // above: what a client is told is what the database actually holds.
        offeredEditsCeilingScore: stored.offeredEditsCeilingScore,
        approvedChanges,
      };
    },
  );

  /** The current attempt's record, including which changes moved. */
  app.get<{ Params: { id: string } }>(
    "/applications/:id/tailored-resume",
    { preHandler: requireSession },
    async (request, reply): Promise<TailoredResumeResponse | FastifyReply> => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }
      const stored = await findCurrentTailoredResumeForUser(user.id, request.params.id);
      if (stored === null) {
        return reply.code(404).send({
          error: "tailored_resume_not_found",
          message: "No tailored resume exists for that application.",
        });
      }
      return {
        id: stored.id,
        applicationId: stored.applicationId,
        resumeId: stored.resumeId,
        fileName: stored.fileName,
        contentType: stored.contentType,
        fileSize: stored.fileSize,
        createdAt: stored.createdAt.toISOString(),
        matchScore: stored.matchScore,
        offeredEditsCeilingScore: stored.offeredEditsCeilingScore,
        // The column is shape-free jsonb by design, so this is a cast of
        // what OUR write path put there -- see TailoredResume's comment.
        approvedChanges: (stored.approvedChanges ?? []) as StoredApprovedChange[],
      };
    },
  );

  /** The file itself. */
  app.get<{ Params: { id: string } }>(
    "/applications/:id/tailored-resume/file",
    { preHandler: requireSession },
    async (request, reply): Promise<FastifyReply> => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }
      const file = await findCurrentTailoredResumeFileForUser(user.id, request.params.id);
      if (file === null) {
        return reply.code(404).send({
          error: "tailored_resume_not_found",
          message: "No tailored resume exists for that application.",
        });
      }
      // Distinctive, not just sanitised (ticket 3387ba3): the stored name is
      // constant across every attempt against one resume, which is why
      // Nicole could not tell her downloads apart. The company and role
      // the attempt was FOR are the discriminator; see
      // tailoredResumeDownloadFilename's own comment for the sanitising
      // argument (it extends, not replaces, the whitelist already used
      // here) and the truncation argument for long titles.
      //
      // Two parameters, not one (ticket ca7ccca): `filename=` is the ASCII
      // fallback every client understands (never collapsing to a shared
      // "Tailored-Resume.docx" for two different non-Latin companies, see
      // that function's own comment); `filename*=UTF-8''...` is the
      // RFC 5987/6266 parameter that carries the real company/role text
      // losslessly for every client built since 2011. The ASCII value is
      // NOT percent-encoded -- it is the quoted-string `filename=` has
      // always used -- only the `filename*` value needs that.
      const downloadFilename = tailoredResumeDownloadFilename(
        file.fileName,
        file.company,
        file.role,
      );
      const downloadFilenameUtf8 = tailoredResumeDownloadFilenameUtf8(
        file.fileName,
        file.company,
        file.role,
      );
      return reply
        .header("content-type", file.contentType)
        .header(
          "content-disposition",
          `attachment; filename="${downloadFilename}"; filename*=UTF-8''${encodeRfc5987ExtValue(downloadFilenameUtf8)}`,
        )
        .send(file.fileBytes);
    },
  );
}
