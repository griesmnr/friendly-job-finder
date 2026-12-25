/**
 * Shared types for job-source adapters (ticket fdb379a, porting the pattern
 * proved out in Nicole's other repo,
 * https://github.com/griesmnr/llm-job-search-orchestrator). This app has no
 * existing "job posting" type to align with -- apps/api/src/db/types.ts
 * models `Application` (a user's own tracked application: company, role,
 * notes, jobUrl), which is a different concept from a raw posting fetched
 * off an employer's job board. `NormalizedJob` is deliberately its own
 * shape, not forced onto `Application`'s fields, except where the two
 * genuinely overlap: `jobUrl` is named the same here as on `Application`
 * because both mean exactly the same thing, "the posting's URL". Wiring a
 * `NormalizedJob` into an actual `Application` row (dedup, status, etc.) is
 * a later integration ticket's job, not this one's -- this ticket is
 * fetch-and-normalize only, nothing here touches the database.
 */

/** The job sources this app has an adapter for -- the original 8 planned
 * ones, ported across waves fdb379a/aa5723b/3d1b356/b55d61f, plus
 * `himalayas` (ticket 865a655). A new adapter's `dataSource` must be added
 * here, since `JobSource.dataSource` is typed as
 * `NormalizedJob["dataSource"]`.
 *
 * `himalayas` is NOT like the other 8: every one of those is
 * employer-enumerated (a hand-typed list of company board tokens/slugs
 * bounds its supply), and USAJOBS aside, none of them run a server-side
 * search at all -- see himalayas.ts's top-of-file comment for why this one
 * is both query-driven AND has no employer list to enumerate. */
export type JobDataSource =
  | "greenhouse"
  | "lever"
  | "ashby"
  | "smartrecruiters"
  | "rippling"
  | "recruitee"
  | "workable"
  | "usajobs"
  | "himalayas";

/**
 * Everything a source adapter can say about one posting. No `id` field --
 * that's a database primary key assigned at insertion time by whatever
 * later ticket actually writes these to Postgres; an adapter has no
 * business minting one.
 */
export type NormalizedJob = {
  /** The id the SOURCE uses to address this specific posting (Greenhouse's
   * numeric `id`, Lever's UUID `id`) -- stable across repeated fetches of
   * the same still-open posting. Combined with `dataSource`, this is the
   * natural key a future ingestion step would dedupe on. */
  externalId: string;
  dataSource: JobDataSource;
  title: string;
  /** Plain text, not HTML -- see greenhouse.ts/lever.ts and html.ts for why
   * each source's raw markup is decoded and stripped before this is set. */
  description: string;
  company: string;
  /**
   * Closed enums for pay period, employment type, and work arrangement.
   * Optional because a source frequently has no unambiguous value to offer
   * (e.g. Greenhouse's public API carries no compensation or
   * employment-type data at all -- see greenhouse.ts's header comment).
   * "Not stated" is the honest representation of a posting that doesn't
   * state it; an adapter must never guess at one of these three to avoid
   * leaving a field undefined.
   */
  payType?: "hourly" | "salary";
  commitment?: "full-time" | "part-time" | "contract";
  locationType?: "remote" | "onsite" | "hybrid";
  /** Free text as the source wrote it -- not normalized into a structured
   * city/region, and not guaranteed to be a single place (see lever.ts's
   * handling of `categories.allLocations`). */
  location?: string;
  /**
   * A real, structured numeric salary range, set only when the source's raw
   * API response states one explicitly -- never inferred, derived, or
   * fabricated from anything else on the posting. `min`/`max` are read
   * directly off the upstream payload's own numeric (or numeric-string)
   * fields.
   *
   * Populated by ashby.ts (`compensation.compensationTiers[].
   * components[]`'s `minValue`/`maxValue`/`currencyCode` -- only present at
   * all when the request includes `includeCompensation=true`, which
   * ashby.ts always sends), usajobs.ts (`PositionRemuneration[]`'s
   * `MinimumRange`/`MaximumRange`, sent as numeric strings and parsed here),
   * lever.ts (its own `salaryRange.min`/`max`/`currency`, already the
   * same object `mapPayType` reads to derive `payType` -- ticket 6b5cc39),
   * rippling.ts (`payRangeDetails[]`'s `rangeStart`/`rangeEnd`/`currency` --
   * a field this adapter's own header comment once described as unused;
   * ticket 6b5cc39 found it does carry real numbers on some postings and
   * widened this adapter to capture them, as the span across every entry
   * sharing a currency and frequency when a posting has several -- see
   * rippling.ts's own `mapSalaryRange` doc comment), recruitee.ts (`salary.min`/
   * `max`/`currency`, parsed from the numeric strings the raw API sends --
   * ticket 6b5cc39), and himalayas.ts (`minSalary`/`maxSalary`/`currency`,
   * already real numerics on the raw payload -- ticket 865a655; see that
   * file's header comment for why this is gated on BOTH `minSalary` and
   * `maxSalary` being actual numbers, not on `salaryPeriod`'s mere
   * presence, which defaults to `"annual"` even on postings with no salary
   * disclosed at all). Every other adapter (greenhouse, smartrecruiters,
   * workable) has no equivalent structured field in its own raw API
   * response -- not a lesser-effort omission, see each adapter's own header
   * comment -- so this stays `undefined` there, same as any other "source
   * doesn't state it" field on this type.
   *
   * There is no dedicated salary field on `Application`
   * (apps/api/src/db/types.ts) yet -- that is a separate, not-yet-built
   * epic child (epic 550f649). This field exists so the real numbers
   * captured here survive past this adapter's parsing step instead of being
   * silently dropped, ready for that later ticket to pick up without having
   * to re-derive them from the raw response again.
   */
  salaryRange?: {
    min: number;
    max: number;
    /** ISO 4217 currency code, when the source states one (e.g. Ashby's
     * `currencyCode`). USAJOBS' raw response states no currency field at
     * all (it's exclusively USD in practice, but that's not something this
     * adapter reads off the record, so it isn't guessed here either). */
    currency?: string;
    /**
     * The pay period `min`/`max` are stated in, as the source itself wrote
     * it -- not normalized into a closed enum. Without this, a number here
     * is ambiguous: Ashby states real monthly stipends (interval `"1
     * MONTH"`, e.g. a $11,700/month internship) alongside annual salaries
     * (`"1 YEAR"`) in the exact same numeric field, and USAJOBS states
     * hourly rates (`RateIntervalCode` `"PH"`) alongside annual ones
     * (`"PA"`) in its own. `payType` alone does not disambiguate this: an
     * Ashby monthly stipend and a USAJOBS annual salary both map to
     * `payType: "salary"`, but a consumer comparing `min`/`max` against an
     * annual expectation (e.g. the salary-filter epic, 550f649) needs to
     * know which period the numbers actually cover.
     *
     * Populated from the same compensation component `min`/`max` are read
     * off of -- Ashby's component `interval` (e.g. `"1 YEAR"`, `"1
     * MONTH"`) and USAJOBS' `PositionRemuneration` entry's
     * `RateIntervalCode` (e.g. `"PA"`, `"PH"`). Left `undefined` when the
     * underlying field isn't present, same no-fabrication discipline as
     * every other optional field here.
     */
    interval?: string;
  };
  /** The posting's own URL -- named to match `Application.jobUrl`
   * (apps/api/src/db/types.ts), the same concept once this is wired into a
   * tracked application. */
  jobUrl: string;
  postedAt: Date;
  /**
   * Set when the SOURCE's own terms require visible, on-screen credit next
   * to a displayed posting (not just a working apply link) -- `undefined`
   * for every source that imposes no such condition. Today that is only
   * himalayas.ts (ticket 865a655): Himalayas' API docs state, in the
   * `applicationLink` field's own description, "Always link to this when
   * presenting job results to users, and credit Himalayas
   * (https://himalayas.app) as the source." `label`/`url` are exactly what
   * that credit needs to render -- a name and where it should link.
   *
   * THE CREDIT ITSELF IS NOT YET RENDERED ANYWHERE. This field only carries
   * the requirement through the adapter layer so a later, not-yet-built UI
   * ticket (explicitly out of ticket 865a655's scope -- see himalayas.ts
   * and search/sources.ts) has the data it needs without re-deriving it.
   * Until that ticket ships (and wires it all the way through
   * createApplicationFromSearch/the dashboard, which do not read this
   * field today), a `NormalizedJob` with this set must not be surfaced to
   * a user anywhere the credit it names is not ALSO shown -- see
   * search/sources.ts's own registration comment for the live risk this
   * creates the moment a user selects "himalayas" as a search source
   * before that UI ticket lands.
   */
  requiredAttribution?: { label: string; url: string };
};

/** Search inputs common to every source. Add fields here, not per-adapter,
 * so every adapter keeps taking the same shape. */
export type SearchCriteria = {
  /**
   * Phrases to search for, "ANY of these" semantics (ticket e0a549a). The
   * engine passes ALL of a user's saved title phrases here in ONE call per
   * source per run, instead of calling each adapter once per phrase.
   *
   * Replaces the former single `keyword?: string` field rather than sitting
   * next to it: with both present, an adapter would have to pick a rule for
   * combining them, and the reference app's own types.ts records that
   * ambiguity as a latent bug (setting both would have silently
   * AND-filtered). One field, one meaning.
   *
   * How each adapter honors it:
   *  - USAJOBS searches server-side, and its `Keyword` parameter has no OR
   *    operator (see usajobs.ts), so it runs one search per phrase INSIDE
   *    its single `search()` call and merges them.
   *  - Every other adapter has no server-side search: it fetches each
   *    configured board ONCE and keeps a posting when ANY keyword appears in
   *    its title or full description (see keywords.ts). For
   *    SmartRecruiters/Rippling that means one detail fan-out per run, not
   *    one per phrase.
   *
   * Empty/absent (or only blank entries) means NO keyword restriction, the
   * same as an absent single `keyword` meant before. See
   * keywords.ts's `activeKeywords`.
   */
  keywords?: readonly string[];
  location?: string;
};

/**
 * A record the source returned that could not be safely normalized --
 * typically because one of `NormalizedJob`'s closed enums (`payType`,
 * `commitment`, `locationType`) has no unambiguous mapping from the
 * source's value, or because something structural was missing (no id, an
 * unparseable date). We surface these instead of guessing; the caller
 * decides whether to log, alert, or drop them.
 */
export type SkippedRecord = {
  /** undefined only when the source record was too malformed to even
   * extract an id from. */
  externalId: string | undefined;
  reason: string;
};

export type SourceSearchResult = {
  jobs: NormalizedJob[];
  skipped: SkippedRecord[];
  /**
   * `skipped.length / (jobs.length + skipped.length)`, or `0` when the
   * source matched nothing at all. Exists so "found nothing" (a legitimate
   * empty search) can't be confused with "found things but couldn't map any
   * of them" (a mapper bug or an upstream schema change) -- both otherwise
   * present to a caller as `jobs: []`. A caller should treat a high
   * `skipRate` on a non-empty result as a signal to alert, not just log.
   *
   * An adapter that fetches multiple upstream collections in one `search()`
   * call (e.g. one HTTP request per configured board token/company slug)
   * may contribute a `SkippedRecord` for a whole failed collection, not
   * just for one unmappable posting. That collection-level skip is diluted
   * into the same denominator as every record-level skip from every other
   * configured collection, so `skipRate` alone won't reliably surface it in
   * a multi-collection search -- `skipped[].reason` is the channel that
   * does.
   */
  skipRate: number;
  /**
   * Populated by sources that shard a single `search()` call into one HTTP
   * request per employer "token" (Greenhouse today -- one request per
   * board token, see `GreenhouseSource`). Absent (`undefined`) for sources
   * that don't have this concept (Lever's `LeverSource` doesn't set this
   * field at all) -- callers must treat a missing/empty array as "no
   * per-token breakdown available", not as "zero employers configured".
   *
   * Exists because without it, three genuinely different outcomes are
   * indistinguishable from a caller's point of view:
   *   - a configured token that doesn't resolve to a real board (404)
   *   - a real board with zero open postings right now
   *   - a real board with postings, none of which survived a caller's own
   *     filtering
   * -- and a user staring at an empty result list has no way to tell a
   * broken config from a quiet market from a shortlist that's simply
   * strict. See `TokenOutcome`.
   */
  tokenOutcomes?: TokenOutcome[];
  /**
   * Set when the adapter got PART of the way through a multi-step search
   * and then hit a failure that stopped it, but still has real postings
   * from the steps that succeeded (ticket e0a549a). `jobs`/`skipped` hold
   * those partial results; this is the failure that cut it short.
   *
   * Exists because a single `search()` call now covers every keyword: an
   * adapter that must do one server-side search per keyword (USAJOBS) would
   * otherwise have to choose between throwing (losing the postings already
   * fetched for earlier keywords, which the engine used to keep when it
   * made one call per keyword) and returning them silently (hiding that
   * later keywords were never searched). The engine records this as the
   * source's `error` AND keeps `jobs`, the same outcome the old
   * per-keyword loop produced.
   *
   * Also set when the caller aborted the call (`SearchOptions.signal`):
   * then it is a `SearchAbortedError` and `jobs` holds everything fetched
   * before the abort.
   *
   * Absent on a complete result. Adapters that fail atomically keep
   * throwing as before.
   */
  partialFailure?: Error;
};

/** One employer/token's outcome within a sharded `search()` call. See
 * `SourceSearchResult.tokenOutcomes`. */
export type TokenStatus =
  /** The token itself does not resolve (e.g. HTTP 404) -- a configuration
   * problem (typo, renamed/departed employer, wrong ATS guess), not a
   * signal about the job market. */
  | "not-found"
  /** The token resolves to a real board; it currently has zero postings. */
  | "empty"
  /** The token resolves to a real board with at least one posting. Says
   * nothing about whether any posting survives a caller's own filtering --
   * that is what `postingCount` (raw, pre-filter) is for. */
  | "ok"
  /** The fetch for this token failed for a reason that is NOT "the token
   * doesn't exist" -- a timeout, a network error, a 5xx, a per-request WAF
   * block (403), a rate limit (429), or -- for a token `search()` never
   * got around to attempting because an earlier 429 stopped it from
   * issuing further requests this run -- "not checked" (see `message`).
   * Distinct from "not-found": this token may well be a real, healthy
   * board; this run just couldn't confirm that. See
   * `GreenhouseSource#search`'s per-error-kind isolation policy for which
   * failures land here vs. abort the whole `search()` call. */
  | "error";

export type TokenOutcome = {
  /** The token/slug as configured -- e.g. a Greenhouse board token. */
  token: string;
  status: TokenStatus;
  /** Raw posting count for this token, before any `SearchCriteria` or
   * caller-side filter narrowing. Always `0` for "not-found", "empty", and
   * "error". */
  postingCount: number;
  /**
   * The employer's own display name, as self-reported by the FIRST
   * posting in this token's response, when available. `undefined` for
   * "not-found" and "error" (nothing was successfully fetched) and
   * possible for "empty" (nothing to read a name from).
   *
   * WARNING: this is free text an employer typed into a form field, not a
   * stable key. A caller that correlates results back to a token by
   * matching this name against a posting's own `company` field can
   * silently misattribute:
   *   - two different tokens can self-report the identical name (a
   *     double-count: both entries claim the same results)
   *   - the FIRST posting's name can differ from the name on postings that
   *     actually matched (a board with mixed casing/legal-entity-suffix
   *     listings, e.g. "Acme" vs "Acme, Inc.")
   *   - `undefined` here (missing company name on the first item) drops
   *     every one of that token's results to zero in such a correlation,
   *     even if all of them have a `company` set
   * None of this is asserted to be rare or impossible -- it is a latent
   * hazard inherent to treating free text as a key, not a guarantee this
   * type makes safe.
   */
  companyName: string | undefined;
  /** Present only when `status` is `"error"` -- the underlying failure's
   * message, for a human deciding whether to retry. `undefined` for every
   * other status. */
  message: string | undefined;
  /**
   * How many of THIS token's own raw postings failed normalization and
   * landed in `SourceSearchResult.skipped`. Always `0` for "not-found",
   * "empty", and "error" (nothing was normalized).
   *
   * Exists because `SourceSearchResult.skipRate` is aggregated across
   * every configured token: with enough boards configured, one board that
   * failed to normalize entirely dilutes to a skipRate that reads as
   * healthy even though that one board is completely broken. A per-token
   * count is what preserves the signal `skipRate` exists for.
   */
  skippedCount: number;
};

/**
 * How the CALLER controls a `search()` call, as opposed to what to search
 * for (`SearchCriteria`). Kept separate so criteria stay plain data.
 */
export type SearchOptions = {
  /**
   * Aborted when the caller has given up on this call (the engine's
   * per-source time budget is nearly spent; see fetchFromSource in
   * src/search/run.ts). An adapter that makes many requests in one call
   * should check it before starting each request, stop making requests once
   * it fires, and RETURN what it already has with a `partialFailure` rather
   * than throwing it away. It must do so promptly: the caller waits only a
   * short grace period after aborting before it discards the call's result.
   *
   * Optional for adapters: one that ignores it behaves exactly as before
   * (its result is discarded if it misses the budget). Honored by the three
   * adapters that make many requests per call: USAJOBS (pages x phrases),
   * and SmartRecruiters and Rippling (one detail fetch per posting, ticket
   * f62d62a). The rest make one request per configured board.
   */
  signal?: AbortSignal;
};

/**
 * Thrown (or returned as `partialFailure`) by an adapter that stopped
 * because `SearchOptions.signal` was aborted. Not a SourceError: it says
 * nothing about the source's health, only that the caller stopped waiting.
 */
export class SearchAbortedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SearchAbortedError";
  }
}

/**
 * The interface every job source implements. A small config object
 * (secrets + optional overrides for testing), a `dataSource` tag matching
 * `NormalizedJob["dataSource"]`, and a `search` method that fully
 * paginates/shards internally and returns everything it found in one
 * result.
 */
export interface JobSource {
  readonly dataSource: NormalizedJob["dataSource"];
  search(criteria: SearchCriteria, options?: SearchOptions): Promise<SourceSearchResult>;
}

// ---------------------------------------------------------------------------
// Typed errors
//
// A caller needs to make a retry decision from the error's *type*, not by
// pattern-matching a message string. Every subclass fixes its own `kind`
// and `retryable`, so callers can branch on whichever they prefer:
//
//   if (err instanceof RateLimitedError) { ... }
//   if (err instanceof SourceError && err.retryable) { ... }
// ---------------------------------------------------------------------------

export type SourceErrorKind =
  | "rate-limited"
  | "auth-failed"
  | "forbidden"
  | "transient"
  | "malformed-response"
  | "unexpected-status";

export abstract class SourceError extends Error {
  abstract readonly kind: SourceErrorKind;
  abstract readonly retryable: boolean;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = this.constructor.name;
  }
}

/** The source is throttling us (HTTP 429). Retry later -- ideally after
 * `retryAfterMs` if the source told us how long to wait. */
export class RateLimitedError extends SourceError {
  readonly kind = "rate-limited";
  readonly retryable = true;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryAfterMs?: number, options?: { cause?: unknown }) {
    super(message, options);
    this.retryAfterMs = retryAfterMs;
  }
}

/** The source told us, in a response it authenticated as its own (JSON body,
 * not a WAF page), that our credentials are invalid (HTTP 401). Retrying the
 * same request will never succeed -- this needs a human to fix the API key
 * or user agent, not a retry loop. */
export class AuthFailedError extends SourceError {
  readonly kind = "auth-failed";
  readonly retryable = false;
}

/** HTTP 403. Deliberately *not* folded into `AuthFailedError`: for a public,
 * unauthenticated job-board API, a 403 is more likely a WAF/edge block
 * (which can clear on its own, or change with the next request's
 * fingerprint) than the API itself telling us our credentials are bad --
 * there usually are no credentials to be bad. Kept as its own kind rather
 * than merged into `transient` so a caller can alert on a run of 403s
 * distinctly from a run of 5xxs. */
export class ForbiddenError extends SourceError {
  readonly kind = "forbidden";
  readonly retryable = true;
}

/** A network-level failure (timeout, DNS, connection reset) or a 5xx from
 * the source. Transient by nature -- retry with backoff. */
export class TransientSourceError extends SourceError {
  readonly kind = "transient";
  readonly retryable = true;
}

/** The response came back 2xx but didn't match the shape we know how to
 * parse (bad JSON, missing expected fields). Retrying an identical request
 * will get the identical response -- do not retry. */
export class MalformedResponseError extends SourceError {
  readonly kind = "malformed-response";
  readonly retryable = false;
}

/** Any non-2xx status we don't have a more specific classification for.
 * Treated as non-retryable by default since most such statuses (400, 404,
 * ...) indicate a request problem that won't fix itself on retry. */
export class UnexpectedStatusError extends SourceError {
  readonly kind = "unexpected-status";
  readonly retryable = false;
  readonly status: number;

  constructor(message: string, status: number, options?: { cause?: unknown }) {
    super(message, options);
    this.status = status;
  }
}
