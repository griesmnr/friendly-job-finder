import type { NormalizedJob } from "../sources/types.js";

/**
 * The deterministic matcher live search uses to decide which fetched
 * postings become applications (ticket 615f83c). Deterministic by decision,
 * not by omission: epic c8d2314 settled that v1 has no LLM relevance call
 * per posting. It is cheaper, repeatable, and when a run surfaces a wrong
 * posting, the reason can be read straight off the rules below.
 *
 * Ported from the reference app's sources/criteria.ts (compileFilter,
 * makePhraseMatcher, isConfirmedRemote; llm-job-search-orchestrator), minus
 * features this app has no preference for (titleExclude, commitmentIn,
 * metro-area expansion, role-word synonyms). The matching primitive itself
 * is kept as it was there, because that version already survived real
 * false-positive and false-negative reports.
 *
 * THE RULE. A posting matches when BOTH hold:
 *
 *  1. TITLE: its title contains at least one of the user's titleInclude
 *     phrases as a whole-word phrase (see makePhraseMatcher). An EMPTY
 *     titleInclude matches NOTHING (product-confirmed, and documented on
 *     the shared SearchPreferencesResponse.titleInclude). "No restriction"
 *     would mean a backlog application for every posting on every selected
 *     board, hundreds of rows the user never asked for, in their real
 *     tracker. runJobSearch does not even call the adapters in that case.
 *     nearLocations is the opposite: empty there IS no restriction.
 *
 *  2. LOCATION: when nearLocations is EMPTY, no location restriction at
 *     all. When it is non-empty, the posting's location text must contain
 *     one of those phrases (same whole-word rule), OR remoteOk is true and
 *     the posting is confirmed remote (see isConfirmedRemote).
 *
 *     This follows ticket 615f83c's stated rule. The reference app differed
 *     in one case: remoteOk with EMPTY nearLocations meant "remote only"
 *     there, but under the ticket's rule it is no restriction at all. The
 *     product owner confirmed the ticket's rule (615f83c review round 1).
 */

export interface JobMatchCriteria {
  titleInclude: readonly string[];
  nearLocations: readonly string[];
  remoteOk: boolean;
}

export type MatchableJob = Pick<NormalizedJob, "title" | "location" | "locationType">;

function escapeForRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compiles one user-typed phrase into a case-insensitive, whole-word
 * phrase matcher. Returns null for a blank phrase, which callers drop,
 * because a blank phrase would otherwise match everything.
 *
 * WHY WORD BOUNDARIES, NOT A RAW SUBSTRING. A plain substring is the
 * obvious rule and has a named, real false positive: "Engineer" is a
 * substring of "Engineering Manager", so a user who wants individual-
 * contributor engineering jobs would get management postings created in
 * their tracker. The reference app hit the same class of bug with
 * locations ("us" firing inside "Houston" and "Austin"). Anchoring the
 * phrase with `\b` means "engineer" must be a whole word: it matches
 * "Senior Software Engineer" and "Engineer II", not "Engineering Manager"
 * or "Reengineering Lead".
 *
 * WHY ANCHOR EACH END ONLY WHEN IT IS A WORD CHARACTER (reference ticket
 * 59fdc52). `\b` only fires between a word character and a non-word one.
 * An unconditional `\bc\+\+\b` silently matches nothing in "Senior C++
 * Engineer" (no boundary between "+" and the following space). So "C++"
 * anchors only its leading "c", and ".NET" only its trailing "t".
 *
 * WHITESPACE INSIDE A PHRASE matches any run of whitespace, so a
 * double-spaced chip or a title with a stray double space still matches.
 *
 * WHAT IT DOES NOT SOLVE (false negatives, accepted for v1, and the price
 * of rejecting the substring false positives above):
 *  - Plurals and other inflections: "Engineer" does not match "Engineers"
 *    or "Engineering". A user who wants both adds both.
 *  - Spelling variants: "Frontend Engineer" does not match "Front-End
 *    Engineer" or "Front End Engineer". Same for "Sr." vs "Senior".
 *  - Synonyms: "Software Engineer" does not match "Software Developer".
 *    The reference app added a curated synonym table for this later
 *    (reference ticket 0298b20). That is a possible follow-up, not v1.
 *  - JavaScript's `\b` and `\w` are ASCII-only, so a phrase that starts or
 *    ends on a non-ASCII letter ("Café") is unanchored at that end and can
 *    match as a prefix/suffix of a longer word.
 * And one false positive it deliberately allows: a broad phrase matches
 * every title containing it as words. "Engineer" matches "Sales Engineer",
 * and "Manager" matches "Engineering Manager". That is the phrase the user
 * chose, and exclusion phrases are not a v1 preference.
 */
export function makePhraseMatcher(phrase: string): ((haystack: string) => boolean) | null {
  const trimmed = phrase.trim();
  if (trimmed === "") return null;
  const body = trimmed.split(/\s+/).map(escapeForRegex).join("\\s+");
  const leftBoundary = /^\w/.test(trimmed) ? "\\b" : "";
  const rightBoundary = /\w$/.test(trimmed) ? "\\b" : "";
  const pattern = new RegExp(`${leftBoundary}${body}${rightBoundary}`, "i");
  return (haystack: string) => pattern.test(haystack);
}

const REMOTE_TEXT = /\bremote\b/i;

/**
 * Whether a posting is remote, for the remoteOk rule. The adapter's
 * structured locationType wins whenever it is set: "hybrid" and "onsite"
 * are NOT remote, even when the location text says "Remote" somewhere
 * (e.g. "Remote-friendly, Seattle office"). Only when the source did not
 * state a work arrangement does this fall back to the location text
 * containing the word "remote". Most Greenhouse boards never set
 * locationType (see greenhouse.ts), and "Remote - US" in the location
 * field is how they say it, so without the fallback remoteOk would find
 * almost nothing there.
 *
 * Residual: the text fallback does not read geography, so "Remote -
 * Canada" counts as remote for a US-based user. The preference means
 * "remote roles anywhere" (shared SearchPreferencesResponse.remoteOk).
 */
export function isConfirmedRemote(job: Pick<NormalizedJob, "location" | "locationType">): boolean {
  if (job.locationType) return job.locationType === "remote";
  return REMOTE_TEXT.test(job.location ?? "");
}

function compilePhrases(phrases: readonly string[]): ((haystack: string) => boolean)[] {
  return phrases
    .map(makePhraseMatcher)
    .filter((matcher): matcher is (haystack: string) => boolean => matcher !== null);
}

/**
 * Compiles the user's criteria once into a per-posting predicate. See the
 * module comment for the rule.
 */
export function compileJobMatcher(criteria: JobMatchCriteria): (job: MatchableJob) => boolean {
  const titleMatchers = compilePhrases(criteria.titleInclude);
  const locationMatchers = compilePhrases(criteria.nearLocations);
  const { remoteOk } = criteria;

  return (job) => {
    if (!titleMatchers.some((matches) => matches(job.title))) return false;
    if (locationMatchers.length === 0) return true;
    const location = job.location ?? "";
    if (locationMatchers.some((matches) => matches(location))) return true;
    return remoteOk && isConfirmedRemote(job);
  };
}
