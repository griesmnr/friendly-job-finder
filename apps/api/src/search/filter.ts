import type { NormalizedJob } from "../sources/types.js";
import { compileNearbyCityMatchers } from "./nearbyCities.js";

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
 *
 *     OPTIONAL NEARBY-CITY EXPANSION (ticket 9cdd004, epic d62da24): when
 *     `expandNearbyCities` is true, a posting ALSO passes rule 2 if its
 *     location is within nearbyCities.ts's NEARBY_CITY_RADIUS_MILES of a
 *     nearLocations phrase, even one that never names that phrase
 *     literally (e.g. nearLocations ["Seattle"] matching a "Bellevue, WA"
 *     posting) -- see nearbyCities.ts's own module comment for the full
 *     rationale (region disambiguation, the 60-mile radius, and why this is
 *     opt-in). ADDITIVE AND OPT-IN ONLY: the literal `locationMatchers`
 *     above are always compiled and tested FIRST, unmodified, so a posting
 *     that matched with the flag off always still matches with it on.
 *     `expandNearbyCities: false` (the default) must behave byte-
 *     identically to this file before ticket 9cdd004 -- this is an
 *     explicit acceptance criterion, not a nice-to-have, which is why the
 *     nearby-city matchers below are only ever compiled when the flag is
 *     true (nothing in nearbyCities.ts is even invoked in the off branch).
 *
 *  3. SALARY (ticket 4b7070d, epic 550f649): optional, additive, and
 *     "don't penalize missing data" like rule 2's remoteOk -- see
 *     `JobMatchCriteria.minAnnualSalaryUsd`'s doc comment and
 *     `passesMinSalary` below for the full rule. A posting fails this rule
 *     ONLY when its own `salaryRange` is present, its `currency` is
 *     absent or explicitly "USD", its `interval` is one this file knows
 *     how to annualize, AND the annualized top of its range is still
 *     below the threshold. `minAnnualSalaryUsd` unset, a missing
 *     `salaryRange`, an explicitly non-USD `currency` (this file has no
 *     conversion logic), or an interval this file doesn't recognize all
 *     mean "no restriction" for this posting.
 */

export interface JobMatchCriteria {
  titleInclude: readonly string[];
  nearLocations: readonly string[];
  remoteOk: boolean;
  /**
   * Opt-in "include nearby cities" (ticket 9cdd004, epic d62da24): expands
   * nearLocations' location matching via nearbyCities.ts's distance-based
   * matcher when true. See this interface's module comment, "OPTIONAL
   * NEARBY-CITY EXPANSION", above.
   *
   * OPTIONAL, not required like the other three fields -- `undefined` is
   * treated exactly like `false` (see compileJobMatcher). This is
   * deliberate, not an oversight: it is what keeps every caller (and every
   * existing test) written before this field existed compiling and
   * behaving exactly as before without being touched, which is this
   * field's own acceptance criterion. src/preferences/routes.ts, the one
   * caller that persists this choice, always sends an explicit boolean.
   */
  expandNearbyCities?: boolean;
  /**
   * Minimum acceptable ANNUAL salary, whole US dollars (ticket a452d00,
   * epic 550f649's child 1 -- `SearchPreferences.minAnnualSalaryUsd`).
   * `null`/`undefined` mean "no minimum set" -- a no-op, same contract as
   * every other optional field here (OPTIONAL, not required like
   * titleInclude/nearLocations/remoteOk, for the same reason
   * `expandNearbyCities` is optional: every caller/test written before
   * this field existed keeps compiling and behaving exactly as before
   * without being touched).
   *
   * See `passesMinSalary` for the exact rule (ticket 4b7070d): a posting
   * is excluded ONLY when its own `NormalizedJob.salaryRange` is present,
   * its `interval` is one this file can annualize, and the annualized top
   * of its range (`salaryRange.max`) still falls below this threshold.
   * Unknown salary, or an unrecognized/ambiguous interval, NEVER
   * excludes -- the same "don't penalize missing data" philosophy as
   * `nearLocations`/`remoteOk`.
   */
  minAnnualSalaryUsd?: number | null;
}

export type MatchableJob = Pick<
  NormalizedJob,
  "title" | "location" | "locationType" | "salaryRange"
>;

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

// ---------------------------------------------------------------------------
// Salary filter (ticket 4b7070d, epic 550f649's child 2).
//
// `NormalizedJob.salaryRange` (sources/types.ts) is a real numeric
// min/max/currency/interval, populated today only by ashby.ts and
// usajobs.ts -- every other adapter leaves it `undefined` because its
// source states nothing structured (same "don't guess" discipline as
// every other optional NormalizedJob field). This filter is written
// against the field generically, so it works unchanged for Lever/
// Rippling/Recruitee whenever a future ticket widens those adapters too.
//
// `search_preferences.minAnnualSalaryUsd` (db/types.ts) is explicitly
// ANNUAL. A posting's own range may be stated per year, per month, or per
// hour -- `salaryRange.interval` is free text as the SOURCE wrote it, not
// a closed enum (see salaryRange's doc comment in sources/types.ts), so
// this file has to read it rather than assume it matches the threshold's
// unit.
// ---------------------------------------------------------------------------

/** 40hr/week x 52wk -- the standard full-time-hours convention. Used to
 * annualize an hourly rate. This codebase has no per-posting
 * hours-per-week figure to do better with; the alternative would be to
 * refuse to compare hourly postings against the threshold at all, which
 * is worse for a filter whose whole point is to catch real mismatches. */
const STANDARD_WORK_HOURS_PER_YEAR = 2080;
const MONTHS_PER_YEAR = 12;
const WEEKS_PER_YEAR = 52;
const FORTNIGHTS_PER_YEAR = WEEKS_PER_YEAR / 2;

/**
 * Himalayas' own `salaryPeriod` enum, carried through unchanged by
 * himalayas.ts's mapSalaryRange (NormalizedJob.salaryRange.interval is
 * "as the source itself wrote it, not normalized into a closed enum" --
 * see that field's doc comment in sources/types.ts -- so this file, not
 * the adapter, is where these five words get annualized). Found by
 * review on ticket 865a655: none of `"annual"`/`"hourly"`/`"monthly"`/
 * `"weekly"`/`"fortnightly"` matched `"pa"`/`"ph"`, ASHBY_STYLE_INTERVAL
 * (`"year"`/`"month"`/`"week"`/`"hour"`, no "-ly"), or LEVER_STYLE_INTERVAL
 * -- so `annualMultiplierForInterval` returned `null` for EVERY Himalayas
 * posting, and `passesMinSalary` returns `true` on `null` (treating a real,
 * correct, present salary as if it were simply absent). Measured on the
 * ticket's own real fixture: a $200,000 floor admitted both a
 * $75,000-$90,000/"annual" posting and a $75-$95/"hourly" one. Verified
 * against the live OpenAPI spec (himalayas.app/docs/openapi.json): this is
 * the complete, closed `salaryPeriod` enum -- there is no sixth value to
 * account for. `fortnightly` annualizes at 26/year (WEEKS_PER_YEAR / 2) --
 * the only one of the five with no existing per-year constant above it.
 */
const HIMALAYAS_PERIOD_MULTIPLIER: Record<string, number> = {
  annual: 1,
  hourly: STANDARD_WORK_HOURS_PER_YEAR,
  monthly: MONTHS_PER_YEAR,
  weekly: WEEKS_PER_YEAR,
  fortnightly: FORTNIGHTS_PER_YEAR,
};

/** Ashby's free-text interval, e.g. `"1 YEAR"`, `"1 MONTH"` (real data --
 * see ashby.ts's mapSalaryRange comment). Parsed generically as "<count>
 * <unit>" rather than hardcoding "1", in case a future posting states e.g.
 * "2 WEEK". The count is OPTIONAL (ticket 1d9d78b): Rippling's real
 * `frequency` is a bare unit name with no count at all (`"YEAR"`, see
 * rippling.ts's mapSalaryRange), and so is Recruitee's real `period`
 * (`"month"`/`"year"`, see recruitee.ts's mapSalaryRange and the
 * `-real-response-channable`/`-topicsoftwaredevelopment` fixtures) -- a
 * bare unit is just as unambiguous as "1 <unit>", so it annualizes the
 * same way (count defaults to 1 below).
 *
 * SEEN, NOT OVERLOOKED: making the count optional also means a bare
 * PLURAL with no number at all (`"weeks"`, `"months"`) now matches and
 * defaults to count=1, same as the singular. No adapter sends this today
 * (Rippling's real value is singular `"YEAR"`; Recruitee's are singular
 * `"month"`/`"year"`) -- it's a latent assumption this regex's shape
 * creates, not something it was asked to handle, so it's flagged here
 * rather than silently relied on. */
const ASHBY_STYLE_INTERVAL = /^(?:(\d+(?:\.\d+)?)\s*)?(year|month|week|hour)s?$/;

/** Lever's free-text interval, e.g. `"per-year-salary"` (the only value
 * seen on any real board checked -- see lever.ts's mapSalaryRange and
 * mapPayType comments, and the committed Outreach/Match Group fixtures).
 * Lever's own mapPayType deliberately doesn't hardcode that one literal
 * either, but it does so by SUBSTRING-matching ("hour"/"salary"), so a
 * hypothetical "per-hour..." still classifies correctly there. This
 * function does NOT mirror that -- substring-matching here would also
 * annualize something like "per hour" or "annual-salary" that this file
 * has never actually seen, which is more guessing than the real evidence
 * supports. Instead this is an EXACT match against the closed set of four
 * periods, which is the stricter and safer choice for a function whose
 * output changes which postings get excluded: it still generalizes one
 * step past the single "per-year-salary" literal observed (to
 * "per-month-salary"/"per-week-salary"/"per-hour-salary" on the chance
 * Lever ever sends one), just without mapPayType's substring leniency. */
const LEVER_STYLE_INTERVAL = /^per-(year|month|week|hour)-salary$/;

/** How many of each unit occur in a year, for annualizing an Ashby-style
 * "<count> <unit>" interval: `UNITS_PER_YEAR[unit] / count` periods occur
 * per year, and a posting's `max` covers one period, so multiplying `max`
 * by that many periods annualizes it. E.g. "1 MONTH" -> 12/1 = 12 periods
 * a year -> a $11,700/month figure annualizes to $140,400. */
const UNITS_PER_YEAR: Record<string, number> = {
  year: 1,
  month: MONTHS_PER_YEAR,
  week: WEEKS_PER_YEAR,
  hour: STANDARD_WORK_HOURS_PER_YEAR,
};

/**
 * Converts a `salaryRange.interval` string into the multiplier that turns
 * `salaryRange.max` into an annual figure, or returns `null` when the
 * interval is missing or not one of the handful of strings this
 * codebase's adapters are known to emit.
 *
 * `null` is a DELIBERATE "don't know", not "treat as annual" (which would
 * silently multiply a monthly or hourly figure by 1 and could wrongly
 * exclude a perfectly good posting) and not "treat as zero" (which would
 * wrongly exclude every posting with an unrecognized interval). Callers
 * must treat `null` the same as "no salary data at all" -- see
 * `passesMinSalary`.
 *
 * Recognized today:
 *  - USAJOBS' `RateIntervalCode`, carried through unchanged (see
 *    usajobs.ts's mapSalaryRange): `"PA"` (per annum, multiplier 1) and
 *    `"PH"` (per hour, annualized via `STANDARD_WORK_HOURS_PER_YEAR`).
 *    These are the only two codes usajobs.ts's own `mapPayType` ever lets
 *    a posting through on (every other code, e.g. `"PD"` Per Day, makes
 *    the whole record unmappable before it would ever reach this filter
 *    -- see usajobs.ts's `mapPayType` comment) -- but this function
 *    returns `null` for any other code rather than leaning on that
 *    invariant holding forever.
 *  - Ashby's free-text "<count> <unit>" interval (see ashby.ts's
 *    mapSalaryRange): `"1 YEAR"` (the overwhelming majority of real
 *    Salary components) and `"1 MONTH"` (the one real internship
 *    stipend observed) are the two values actually seen; `"<n> week"`/
 *    `"<n> hour"` are handled the same way even though no real posting
 *    has shown them yet, since the format is free text, not a closed set.
 *  - The SAME pattern with no count at all (ticket 1d9d78b): Rippling's
 *    real `"YEAR"` (rippling.ts's mapSalaryRange; every numeric
 *    `payRangeDetails` entry observed uses it) and Recruitee's real
 *    `"month"`/`"year"` (recruitee.ts's mapSalaryRange; both forms are in
 *    the committed fixtures). A bare unit name is exactly as unambiguous
 *    as "1 <unit>" -- it was only ever unrecognized because the old regex
 *    required a leading count -- so it annualizes with count=1.
 *  - Himalayas' `salaryPeriod` enum (ticket 865a655, review fix), carried
 *    through unchanged by himalayas.ts's mapSalaryRange: `"annual"`,
 *    `"hourly"`, `"monthly"`, `"weekly"`, `"fortnightly"` -- see
 *    `HIMALAYAS_PERIOD_MULTIPLIER`'s own doc comment for why none of the
 *    existing patterns above already covered these ("annual" is not
 *    "year"; "hourly" is not "hour" or "ph").
 *  - Lever's free-text `"per-<unit>-salary"` (ticket 1d9d78b; see
 *    lever.ts's mapSalaryRange/mapPayType): `"per-year-salary"` is the
 *    only value any real board checked has sent, but `"per-month-salary"`/
 *    `"per-week-salary"`/`"per-hour-salary"` annualize the same way on the
 *    chance Lever ever sends one -- an EXACT match against that closed
 *    set of four, not mapPayType's own looser substring match (see
 *    LEVER_STYLE_INTERVAL's own comment for why the two deliberately
 *    differ).
 */
function annualMultiplierForInterval(interval: string | undefined): number | null {
  if (interval === undefined) return null;
  const trimmed = interval.trim().toLowerCase();
  if (trimmed === "") return null;

  if (trimmed === "pa") return 1;
  if (trimmed === "ph") return STANDARD_WORK_HOURS_PER_YEAR;

  // `Object.hasOwn` and not a bare lookup: this is the only place in this
  // file that indexes a `Record<string, number>` with ARBITRARY upstream
  // text. `UNITS_PER_YEAR` below has the identical shape but is reachable
  // only through `ASHBY_STYLE_INTERVAL`, so it is never exposed to one.
  // Without the guard, an interval spelled `constructor` or `__proto__`
  // reads the prototype chain, returns a function/object that is
  // `!== undefined`, makes `max * multiplier` NaN, and -- since
  // `NaN >= floor` is false -- WRONGLY EXCLUDES the posting. That directly
  // contradicts this function's own contract below: `null` means "don't
  // know", explicitly NOT "treat as zero (which would wrongly exclude
  // every posting with an unrecognized interval)". Only those two keys
  // reach it, because `trimmed` is already lower-cased and every other
  // prototype member is mixed-case (`toString` arrives as `tostring`,
  // which is correctly absent). Found by the opus reviewer of 865a655.
  if (Object.hasOwn(HIMALAYAS_PERIOD_MULTIPLIER, trimmed)) {
    return HIMALAYAS_PERIOD_MULTIPLIER[trimmed];
  }

  const ashbyMatch = ASHBY_STYLE_INTERVAL.exec(trimmed);
  if (ashbyMatch) {
    const count = ashbyMatch[1] === undefined ? 1 : Number.parseFloat(ashbyMatch[1]);
    if (!Number.isFinite(count) || count <= 0) return null;
    const unitsPerYear = UNITS_PER_YEAR[ashbyMatch[2]];
    return unitsPerYear === undefined ? null : unitsPerYear / count;
  }

  const leverMatch = LEVER_STYLE_INTERVAL.exec(trimmed);
  if (leverMatch) {
    const unitsPerYear = UNITS_PER_YEAR[leverMatch[1]];
    return unitsPerYear === undefined ? null : unitsPerYear;
  }

  return null;
}

/**
 * Whether `salaryRange.currency` should block a USD-threshold comparison.
 * `minAnnualSalaryUsd` is explicitly a USD figure (see
 * `JobMatchCriteria.minAnnualSalaryUsd`'s doc comment), and this file has
 * no currency-conversion logic -- comparing a non-USD `max` straight
 * against it would be wrong, not just imprecise (a real example: Ashby's
 * Ramp fixture states GBP 60,000-82,000, which is roughly $104k, well
 * above a $90k threshold, yet 82,000 < 90,000 if compared raw).
 *
 * `undefined`/absent counts as USD, not "different" -- USAJOBS sends no
 * currency field at all (see `NormalizedJob.salaryRange.currency`'s doc
 * comment in sources/types.ts), so treating a missing currency as
 * "non-USD" would wrongly stop comparing every USAJOBS posting. Only an
 * EXPLICITLY different currency code should short-circuit the comparison;
 * comparison is case-insensitive since currency codes aren't guaranteed
 * casing by source.
 *
 * EXPORTED for ticket 13990ad's `findPostedSalaryRangeForApplication`
 * (src/db/queries.ts), which needs the identical rule for the identical
 * reason: `PostedSalaryRange` (src/applybot/fields/types.ts) is USD-only,
 * so a stored range whose currency is explicitly not USD must not become
 * a `PostedSalaryRange` -- same no-conversion, no-guessing posture, a
 * second feature reusing one rule rather than growing a second copy of it.
 */
export function isExplicitlyNonUsd(currency: string | undefined): boolean {
  if (currency === undefined) return false;
  return currency.trim().toUpperCase() !== "USD";
}

/**
 * Whether a posting passes the minimum-annual-salary rule (ticket
 * 4b7070d). "Don't penalize missing data", the same philosophy as
 * `isConfirmedRemote`/`nearLocations` above: a posting fails ONLY when
 * ALL of the following hold --
 *
 *  1. `minAnnualSalaryUsd` is actually set (not `null`/`undefined`).
 *  2. The posting's own `salaryRange` is present.
 *  3. `salaryRange.currency` is absent, or is explicitly "USD"
 *     (case-insensitive) -- an explicitly different currency is treated
 *     exactly like an unrecognized interval (see `isExplicitlyNonUsd`):
 *     this file has no conversion logic to do a real comparison, so it
 *     does not guess and does not exclude.
 *  4. `salaryRange.interval` is one `annualMultiplierForInterval`
 *     recognizes (an absent, unparseable, or unrecognized interval is
 *     treated as AMBIGUOUS -- the safe default under this philosophy is
 *     to NOT exclude, exactly as if `salaryRange` were absent).
 *  5. Even the TOP of the posting's range, annualized, is still below the
 *     threshold -- comparing against `max` rather than `min` is the most
 *     permissive reading of a range against a single floor, consistent
 *     with every other "don't guess against the user" choice in this
 *     file (epic 550f649, comment #2).
 */
export function passesMinSalary(
  job: Pick<NormalizedJob, "salaryRange">,
  minAnnualSalaryUsd: number | null | undefined,
): boolean {
  if (minAnnualSalaryUsd === null || minAnnualSalaryUsd === undefined) return true;
  const { salaryRange } = job;
  if (!salaryRange) return true;

  if (isExplicitlyNonUsd(salaryRange.currency)) return true;

  const multiplier = annualMultiplierForInterval(salaryRange.interval);
  if (multiplier === null) return true;

  const annualMax = salaryRange.max * multiplier;
  return annualMax >= minAnnualSalaryUsd;
}

function compilePhrases(phrases: readonly string[]): ((haystack: string) => boolean)[] {
  return phrases
    .map(makePhraseMatcher)
    .filter((matcher): matcher is (haystack: string) => boolean => matcher !== null);
}

/**
 * Compiles the user's criteria once into a per-posting predicate. See the
 * module comment for the rule.
 *
 * `nearbyMatchers` is built from nearbyCities.ts ONLY when
 * `criteria.expandNearbyCities` is true -- when it is false (the default),
 * `compileNearbyCityMatchers` is never even called, so this function's
 * behavior is byte-identical to its pre-9cdd004 self (see JobMatchCriteria's
 * doc comment).
 */
export function compileJobMatcher(criteria: JobMatchCriteria): (job: MatchableJob) => boolean {
  const titleMatchers = compilePhrases(criteria.titleInclude);
  const locationMatchers = compilePhrases(criteria.nearLocations);
  const nearbyMatchers = criteria.expandNearbyCities
    ? criteria.nearLocations.flatMap((phrase) => compileNearbyCityMatchers(phrase))
    : [];
  const { remoteOk, minAnnualSalaryUsd } = criteria;

  return (job) => {
    if (!titleMatchers.some((matches) => matches(job.title))) return false;
    if (!passesMinSalary(job, minAnnualSalaryUsd)) return false;
    if (locationMatchers.length === 0 && nearbyMatchers.length === 0) return true;
    const location = job.location ?? "";
    if (locationMatchers.some((matches) => matches(location))) return true;
    if (nearbyMatchers.some((matches) => matches(location))) return true;
    return remoteOk && isConfirmedRemote(job);
  };
}
