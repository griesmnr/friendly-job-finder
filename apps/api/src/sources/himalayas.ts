import { htmlToPlainText } from "./html.js";
import {
  AuthFailedError,
  ForbiddenError,
  type JobSource,
  MalformedResponseError,
  type NormalizedJob,
  RateLimitedError,
  SearchAbortedError,
  type SearchCriteria,
  type SearchOptions,
  type SkippedRecord,
  type SourceSearchResult,
  TransientSourceError,
  UnexpectedStatusError,
} from "./types.js";

// ---------------------------------------------------------------------------
// Adapter for the Himalayas public Remote Jobs API
// (https://himalayas.app/docs/remote-jobs-api, OpenAPI spec at
// https://himalayas.app/docs/openapi.json -- ticket 865a655). Measured live
// against the real API on 2026-12-25; every field/endpoint/parameter claim
// below was checked against a real response or the live OpenAPI document,
// not assumed from memory of either.
//
// WHY THIS ADAPTER IS DIFFERENT FROM THE OTHER 8. Every existing source
// except USAJOBS is employer-enumerated: `createConfiguredSources()`
// (search/sources.ts) reads a hand-typed, comma-separated list of company
// board tokens/slugs out of `.env`, so job supply is capped by what someone
// typed in, not by what the user is actually searching for. Himalayas needs
// no employer list at all -- it is ONE feed covering ~125,000 postings
// across every company it indexes -- so this is the first adapter that
// removes that cap. It also needs no credentials (an optional
// `HIMALAYAS_API_KEY` only raises rate limits -- see
// `createHimalayasSourceFromEnv`), and it is the only candidate besides
// USAJOBS that runs a real server-side search, and the only one of the 9
// that states a real numeric salary range for the general market
// (USAJOBS' salary data is federal postings only).
//
// THE TRAP THE TICKET NAMED, CONFIRMED LIVE: an unrecognised filter
// parameter is SILENTLY IGNORED and the endpoint returns 200 with the
// ENTIRE unfiltered feed instead of an error. Measured against
// `/jobs/api/search`:
//
//   ?q=backend                  -> totalCount 5,000 (see cap note below),
//                                  first result genuinely about backend work
//   ?keyword=backend+engineer   -> totalCount 125,409 (unfiltered) --
//                                  `keyword` is the parameter name the
//                                  published prose docs describe; it does
//                                  NOT work
//   ?keywords=/?query=          -> also 125,409, also unfiltered
//
// `q` is the correct parameter -- confirmed independently against the live
// OpenAPI spec (`/jobs/api/search`'s own parameter list documents `q`,
// "Free-text job search query", and has no `keyword`/`keywords`/`query`
// parameter at all). So `#fetchPage` below sends `q`, never `keyword`, and
// every test in himalayas.test.ts that closes this trap asserts a
// DIFFERENT totalCount for a filtered vs. unfiltered request, not merely
// that jobs come back -- a mapper written faithfully from the prose docs
// would pass a "jobs came back" test while quietly serving the whole feed.
//
// treat 5,000 as a reported CEILING, not a count, per the ticket's own
// warning that it is too round to trust as a measurement -- confirmed live:
// `?q=backend&page=250` still returns 20 jobs (offset 4,980) and
// `?q=backend&page=251` returns zero (offset 5,000 exactly). This is a real,
// hard per-query cap `/jobs/api/search` enforces, not a coincidence of this
// one query.
//
// A SECOND TRAP, NOT NAMED IN THE TICKET, FOUND DURING THIS ADAPTER'S OWN
// LIVE VERIFICATION: the ticket's own instruction to "paginate with
// nextCursor, not the deprecated offset" does not apply to the endpoint
// this adapter actually needs. `limit`/`offset`/`cursor` are ALL silently
// ignored on `/jobs/api/search` -- measured: `?q=backend&limit=3` still
// returns 20 jobs (the response even echoes back `"limit":20` regardless of
// what was requested), and `?q=backend&offset=100` returns byte-identical
// jobs to `?q=backend&offset=0`. The live OpenAPI spec confirms this isn't a
// bug to route around: `/jobs/api/search`'s parameter list has NO
// `limit`/`offset`/`cursor` entry at all -- cursor pagination
// (`nextCursor`) exists ONLY on the unfiltered browse endpoint,
// `/jobs/api` (its own spec entry says so explicitly: "Browse endpoint
// only"), which has no `q`/search parameter of its own either (confirmed:
// `/jobs/api?q=backend` returns the near-full unfiltered count, same
// silent-ignore trap as `keyword` above). The two endpoints' pagination
// schemes do not mix.
//
// The real, documented pagination for `/jobs/api/search` is `page`
// (1-based, default 1) -- confirmed by the live OpenAPI spec's own
// parameter description, quoted here because it is the authoritative
// answer to "when do I stop": "Pages can hold fewer jobs than the limit
// before the end of the results, so keep requesting until a page returns
// no jobs, and de-duplicate on guid because results can shift between
// pages." The response schema's own `totalCount` field doc repeats this
// instruction almost verbatim ("on search, stop at the first page that
// returns no jobs... Do not use it to decide when to stop paging"). So
// `#searchOne` below loops `page = 1, 2, 3, ...` until a page's `jobs`
// array is empty, exactly as documented, with a safety-valve `maxPages`
// (same purpose as usajobs.ts's own `DEFAULT_MAX_PAGES`: this endpoint's
// own per-query cap stops a keyworded search at page 251 regardless, but an
// UNKEYWORDED search has no such cap and would otherwise walk the entire
// ~125k-posting feed).
//
// ANY-OF-PHRASES SEMANTICS. `SearchCriteria.keywords` means "ANY of these
// phrases" (ticket e0a549a), and this adapter runs a real server-side
// search, so -- same shape as usajobs.ts, for the same reason: there is no
// verified OR operator for `q` -- this issues one fully-paginated `q=`
// search PER PHRASE, sequentially, merging pages as they arrive and
// de-duplicating across phrases on `guid` (see below). No keywords at all
// (only reachable by a direct caller -- search/run.ts never calls an
// adapter with titlePhrases empty) means ONE search with no `q` at all,
// still bounded by `maxPages`.
//
// `criteria.location` IS NOT SENT UPSTREAM. The live OpenAPI spec also
// documents a `country` filter parameter ("Country filter. Supports ISO
// alpha-2, common country names, slugs, and common abbreviations.") and,
// unlike the silently-ignored trap above, an invalid value for THIS
// parameter fails LOUDLY: `?country=Seattle` returns HTTP 400,
// `{"ok":false,"errors":"Invalid country"}` -- confirmed live. That is
// exactly the wrong failure mode for `criteria.location`, which is free
// text a user typed (frequently a CITY, e.g. "Seattle", not a country), so
// sending it straight through as `country` would turn the common case into
// a guaranteed 400 on every search. This adapter does not guess at which
// free-text values happen to also be valid country names/ISO
// codes/abbreviations Himalayas accepts -- that list isn't enumerated
// anywhere this adapter reads -- so `criteria.location` is applied
// CLIENT-SIDE instead, against each job's own `locationRestrictions`
// array, the same "fetch broad, filter narrow" shape every employer-
// enumerated adapter already uses for this field (see e.g. greenhouse.ts's
// `itemMatchesCriteria`). The live OpenAPI Job schema states an empty
// `locationRestrictions` array means "open worldwide with no geographic
// restrictions" -- those postings match ANY requested location, the same
// "no restriction" semantics as an absent field everywhere else on
// `NormalizedJob`. See `itemMatchesLocation`.
//
// FIELD MAPPING FINDINGS:
//
//  - `guid` (a stable URL, e.g.
//    "https://himalayas.app/companies/stripe/jobs/senior-software-engineer")
//    is `externalId`. The live OpenAPI schema itself says so ("Unique
//    identifier for the job listing"), and a live sample of 120 real
//    postings had zero duplicate `guid`s. There is no numeric/UUID `id`
//    field anywhere on the payload -- `guid` is the only candidate.
//
//  - `jobUrl` IS `applicationLink`, VERBATIM -- never constructed. This is
//    not only the ticket's own instruction; the live OpenAPI schema states
//    it directly in `applicationLink`'s own field description: "Direct
//    application URL for this job found on Himalayas. Always link to this
//    when presenting job results to users, and credit Himalayas
//    (https://himalayas.app) as the source." Confirmed live across 200 real
//    postings: every single `applicationLink` is a `https://himalayas.app/
//    companies/{slug}/jobs/{slug}?utm_source=api` URL -- Himalayas' own
//    hosted listing page, never a direct employer/ATS link -- which is
//    exactly the ToS requirement the ticket names ("every apply action...
//    rather than a direct employer/ATS link").
//
//  - ATTRIBUTION IS STILL OWED (ticket 865a655's explicit out-of-scope
//    item). The same `applicationLink` description above is ALSO the
//    visible-credit requirement: Himalayas' terms require on-screen credit
//    next to a DISPLAYED listing, not only a working apply link. This
//    adapter sets `NormalizedJob.requiredAttribution` to
//    `{ label: "Himalayas", url: "https://himalayas.app" }` on every job it
//    returns, so the data a future credit-rendering UI needs survives this
//    layer -- see that field's own doc comment on types.ts. THAT UI DOES
//    NOT EXIST YET, and neither does the plumbing: search/run.ts's
//    `createApplicationFromSearch` stores only `company`/`role`/`jobUrl`
//    (apps/api/src/db/queries.ts) and reads nothing off
//    `requiredAttribution`, so a real search run that selects "himalayas"
//    as a source today creates real, visible Application rows on the
//    dashboard with NO on-screen Himalayas credit next to them -- see
//    search/sources.ts's own registration comment for why this ticket
//    registers the source anyway, and why that specific risk is a live one
//    until the UI ticket lands, not a hypothetical.
//
//  - `salaryRange` is read from `minSalary`/`maxSalary`/`currency` --
//    genuinely numeric (confirmed: a live sample of 200 postings had
//    `minSalary`/`maxSalary` typed only as `number` or `null`, never a
//    numeric string the way USAJOBS sends them) -- but ONLY when BOTH
//    `minSalary` AND `maxSalary` are real numbers, same no-partial-range
//    discipline as usajobs.ts/ashby.ts. A live sample of 200 postings never
//    produced exactly one of the two set (76 had both, 124 had neither,
//    zero had only one), so this is a real, not merely theoretical,
//    invariant to gate on.
//
//  - `payType` IS GATED ON THE SAME CONDITION AS `salaryRange`, NOT ON
//    `salaryPeriod` ALONE -- this is the one non-obvious finding in this
//    file. `salaryPeriod` (`"hourly" | "weekly" | "fortnightly" |
//    "monthly" | "annual"`) looks like an independent, always-present
//    signal of how the posting pays (confirmed live: 0 of 160 real postings
//    sampled had a null/missing `salaryPeriod`), but the live OpenAPI
//    schema's own field description says it "Defaults to annual for legacy
//    data" -- i.e. a posting that discloses NO salary information at all
//    still carries `salaryPeriod: "annual"` as a schema default, not a real
//    statement about that job's actual pay structure. Confirmed live: the
//    very first unfiltered posting sampled during this adapter's
//    development had `minSalary: null, maxSalary: null, salaryPeriod:
//    "annual"`. Deriving `payType: "salary"` from `salaryPeriod` alone
//    would therefore fabricate a pay-structure claim on every posting with
//    no disclosed salary -- exactly the kind of guess this project's other
//    adapters go out of their way not to make (see ashby.ts's `mapPayType`
//    for the same "only trust a real signal, not a schema default"
//    discipline). So `mapPayType`/`mapSalaryRange` share one gate: both
//    `minSalary` and `maxSalary` must be actual numbers, or both
//    `payType`/`salaryRange` are left `undefined` -- `salaryPeriod` is read
//    only once that gate is already open.
//
//  - `employmentType` maps onto `commitment`. The live OpenAPI schema
//    documents exactly 7 values: `"Full Time"`, `"Part Time"`,
//    `"Contractor"`, `"Temporary"`, `"Intern"`, `"Volunteer"`, `"Other"`.
//    Only the first three have an unambiguous mapping onto
//    `NormalizedJob["commitment"]`'s 3-value enum
//    (`"full-time"|"part-time"|"contract"`, the schema's own description
//    text says `"Contractor"` "includes freelance and contract roles");
//    `"Temporary"`/`"Intern"`/`"Volunteer"`/`"Other"` are genuinely
//    ambiguous (same reasoning as ashby.ts's Intern/Temporary -> undefined)
//    and left unmapped rather than guessed. A live sample of 120 postings
//    exercised `"Contractor"`, `"Full Time"`, `"Temporary"`, `"Part Time"`,
//    and `"Intern"` -- `"Volunteer"`/`"Other"` never turned up on any
//    sampled posting, so those two branches are real code backed by the
//    documented enum, not by an observed example -- flagged honestly, same
//    disclosure ashby.ts's own untested branches make.
//
//  - `locationType` IS ASSERTED AS `"remote"` FOR EVERY POSTING -- BY
//    NICOLE'S DECISION, NOT BY ANYTHING THE PAYLOAD STATES. What the data
//    actually says, unchanged from this adapter's first pass: nothing on
//    the raw payload states a per-posting workplace type at all, and the
//    live OpenAPI spec's own `/jobs/api/search` parameters include
//    `worldwide` ("Limit results to worldwide-friendly jobs") as its own
//    separate filter, which is a real signal that not every posting is
//    open to every LOCATION. `locationRestrictions` (geographic
//    ELIGIBILITY -- which countries a candidate may be located in, or an
//    absent/empty array for a worldwide-eligible posting -- see
//    `itemMatchesLocation` and the `location` field below, both of which
//    still read it unchanged) and `timezoneRestrictions` are real fields,
//    but neither one, nor anything else on the payload, states
//    on-site/remote/hybrid WORKPLACE type, which is what
//    `NormalizedJob.locationType` means. That observation is still true
//    and is exactly why this was an open question rather than a reading:
//    an adapter has no business asserting a claim it cannot verify off
//    its own payload, the same "no per-record signal, no guess"
//    discipline greenhouse.ts/smartrecruiters.ts/workable.ts apply to
//    fields their own APIs don't state.
//
//    So this is not a per-posting reading -- it is a claim made at the
//    SOURCE level: Himalayas' entire catalogue is remote work, because
//    being a remote-jobs board is the board's whole premise, not a
//    property of any individual listing. Nicole decided, 2026-12-25, to
//    assert `"remote"` unconditionally rather than leave `locationType`
//    honest-but-useless, after the PM's measured consequence of leaving
//    it `undefined`: `compileJobMatcher({ nearLocations: ["Seattle"],
//    remoteOk: true, ... })` against this adapter's real fixture matched
//    **0 of 3** postings -- a user who fills in a location (which the
//    preferences UI actively encourages) and also checks "remote OK"
//    would see every Himalayas result vanish, the single most likely way
//    this feature reads as broken. The alternative this decision rejects
//    is exactly the one the paragraph above still argues for in the
//    abstract (don't guess); Nicole's call is the one that overrides it
//    here, deliberately, not a silent reversal of that reasoning.
//
//  - `description` is "sanitized HTML" per the live OpenAPI schema, and
//    confirmed live (120 real postings) to be single-encoded, real markup
//    (120/120 had a literal, unescaped `<p`/`<div`/`<h`/`<ul`/`<li`/
//    `<strong` substring -- Greenhouse-style double-encoding would make
//    those `&lt;p&gt;` etc. instead), with one real posting ALSO carrying a
//    literal escaped `&lt;`/`&gt;` inside ordinary body text alongside the
//    real tags -- the same ashby.ts/lever.ts shape this discovery pattern
//    keeps finding on different sources. `htmlToPlainText(...,
//    { doubleEncoded: false })` is the correct pipeline, same reasoning as
//    ashby.ts/lever.ts's own header comments.
//
//  - `pubDate` is a Unix timestamp in SECONDS (confirmed live: a real
//    `pubDate` of 1798189021 is 2026-12-25, today, not some multi-century-
//    off date a milliseconds misread would produce) -- `postedAt` is
//    `new Date(pubDate * 1000)`.
//
//  - `companyName`/`title`/`description`/`guid` were never missing across
//    every live sample taken during this adapter's development (200+
//    postings) -- still checked explicitly in `normalizeItem`, same
//    no-guess-on-structural-fields discipline as every other adapter, in
//    case a future posting genuinely lacks one.
//
// AUTHENTICATION AND ERROR CLASSIFICATION (per the live OpenAPI spec's
// `JobsApiKey` security scheme and `/jobs/api/search`'s own documented
// responses):
//
//  - Optional bearer key (`Authorization: Bearer <HIMALAYAS_API_KEY>`,
//    format `hml_<secret>`). Requests work with NO key at all; a free key
//    only raises the rate limit (60/min, 10,000/UTC-day; cached responses
//    don't count) -- see `createHimalayasSourceFromEnv`.
//  - HTTP 401: "Invalid, revoked, suspended or unverified API key" ->
//    `AuthFailedError`.
//  - HTTP 429: rate limited, `Retry-After` header present -> `RateLimitedError`,
//    same `parseRetryAfter` pattern as every other adapter.
//  - HTTP 503: "Job data or authorization is temporarily unavailable. Retry
//    later." -> `TransientSourceError` (falls into the generic `>= 500`
//    branch, same as every other adapter).
//  - HTTP 400 ("Invalid explicit filter value") is never expected in
//    practice -- this adapter only ever sends `q`/`page`[/`Authorization`],
//    none of which Himalayas validates this way -- but is classified via
//    the same generic `!response.ok` fallback (`UnexpectedStatusError`)
//    every other adapter uses for an unmapped 4xx, not specially parsed.
//  - HTTP 403 is not documented by Himalayas at all, but classified for
//    completeness as `ForbiddenError`, same precautionary reasoning (and
//    same "not observed against the real API" disclosure) as ashby.ts's
//    own 403 branch.
// ---------------------------------------------------------------------------

const DEFAULT_BASE_URL = "https://himalayas.app/jobs/api/search";
// Comfortably above the real, measured per-query cap (page 251 is already
// empty for a filtered `q=backend` search -- see the top-of-file comment),
// while still bounding an UNKEYWORDED search (no cap at all) to a finite
// number of requests. Same safety-valve role as usajobs.ts's
// DEFAULT_MAX_PAGES, scaled to this endpoint's fixed 20-per-page size.
const DEFAULT_MAX_PAGES = 300;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Every Himalayas posting requires this same visible credit -- see
 * `NormalizedJob.requiredAttribution`'s doc comment and this file's
 * top-of-file "ATTRIBUTION IS STILL OWED" note. One constant, not a
 * literal repeated at every `normalizeItem` call site. */
const HIMALAYAS_ATTRIBUTION = { label: "Himalayas", url: "https://himalayas.app" } as const;

export type HimalayasConfig = {
  /** From `HIMALAYAS_API_KEY` -- entirely optional. Sent as
   * `Authorization: Bearer <apiKey>` when present; omitted entirely
   * otherwise (never an empty/placeholder header). Raises Himalayas' rate
   * limit from the shared public allowance to 60 requests/minute and
   * 10,000/UTC-day for the account -- see this file's top-of-file comment.
   * Unlike USAJOBS_API_KEY, this is never required for a request to
   * succeed. */
  apiKey?: string;
  /** Override for testing; defaults to the real Himalayas search endpoint
   * (`https://himalayas.app/jobs/api/search`). */
  baseUrl?: string;
  /** Override for testing; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  maxPages?: number;
  requestTimeoutMs?: number;
};

/**
 * Reads the optional `HIMALAYAS_API_KEY` from the environment and builds a
 * `HimalayasSource` -- NEVER THROWS. Unlike every createXSourceFromEnv in
 * this app that reads env-based config (including every other adapter's,
 * USAJOBS' lazy-fail contract included), there is no required variable
 * here to be missing: Himalayas' search endpoint works fully unauthenticated,
 * and an absent/empty `HIMALAYAS_API_KEY` just means this source runs
 * against the shared public rate limit instead of the account one. See
 * search/sources.ts's own comment for why this is the deliberate shape of
 * this adapter's "absent iff unconfigured" story, not an oversight.
 */
export function createHimalayasSourceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): HimalayasSource {
  const apiKey = env.HIMALAYAS_API_KEY?.trim();
  return new HimalayasSource(apiKey ? { apiKey } : {});
}

export class HimalayasSource implements JobSource {
  readonly dataSource = "himalayas" as const;

  readonly #apiKey: string | undefined;
  readonly #baseUrl: string;
  readonly #fetchImpl: typeof fetch;
  readonly #maxPages: number;
  readonly #requestTimeoutMs: number;

  constructor(config: HimalayasConfig) {
    this.#apiKey = config.apiKey;
    this.#baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.#fetchImpl = config.fetchImpl ?? fetch;
    this.#maxPages = config.maxPages ?? DEFAULT_MAX_PAGES;
    this.#requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Searches every phrase in `criteria.keywords` ("ANY of these") and
   * returns one merged result -- same shape and same reasoning as
   * usajobs.ts's own `search()`: one fully-paginated `q=` search PER
   * PHRASE (no verified OR operator for `q`), run SEQUENTIALLY, merged and
   * deduplicated on `guid` (the stable key -- see `normalizeItem`). No
   * keywords at all means one search with no `q` parameter.
   *
   * `criteria.location`, when present, filters client-side against each
   * job's own `locationRestrictions` (see `itemMatchesLocation` and this
   * file's top-of-file comment for why it is never sent upstream as
   * `country`).
   *
   * FAILURES and ABORT follow usajobs.ts's own contract exactly (see that
   * file's `search()` doc comment): the first failure stops everything,
   * with whatever was already fetched (earlier phrases AND earlier pages
   * of the failing phrase) kept and returned as `partialFailure`, unless
   * nothing was fetched yet, in which case it throws. `options.signal` is
   * checked before every page request and passed into the in-flight
   * `fetch`, so once it fires no further request is made.
   */
  async search(criteria: SearchCriteria, options?: SearchOptions): Promise<SourceSearchResult> {
    const signal = options?.signal;
    const phrases = distinctPhrases(criteria.keywords);
    const queries: (string | undefined)[] = phrases.length > 0 ? phrases : [undefined];

    const jobs: NormalizedJob[] = [];
    const skipped: SkippedRecord[] = [];
    const seenJobs = new Set<string>();
    const seenSkips = new Set<string>();
    let pagesFetched = 0;
    let partialFailure: Error | undefined;

    const addPage = (page: { jobs: NormalizedJob[]; skipped: SkippedRecord[] }) => {
      pagesFetched += 1;
      for (const job of page.jobs) {
        if (seenJobs.has(job.externalId)) continue;
        seenJobs.add(job.externalId);
        jobs.push(job);
      }
      for (const record of page.skipped) {
        if (record.externalId !== undefined) {
          const key = `${record.externalId}\u0000${record.reason}`;
          if (seenSkips.has(key)) continue;
          seenSkips.add(key);
        }
        skipped.push(record);
      }
    };

    for (let i = 0; i < queries.length; i++) {
      try {
        await this.#searchOne(queries[i], criteria.location, signal, addPage);
      } catch (err) {
        const failure = signal?.aborted
          ? new SearchAbortedError(
              `Himalayas search stopped by the caller after ${pagesFetched} page(s); phrase ${i + 1} of ${queries.length} was not finished`,
              { cause: err },
            )
          : err instanceof Error
            ? err
            : new Error(String(err));
        if (pagesFetched === 0) throw failure;
        partialFailure = failure;
        break;
      }
    }

    const total = jobs.length + skipped.length;
    const skipRate = total === 0 ? 0 : skipped.length / total;

    return partialFailure === undefined
      ? { jobs, skipped, skipRate }
      : { jobs, skipped, skipRate, partialFailure };
  }

  /**
   * Fully paginates ONE `q=` search (or an unkeyworded one), handing each
   * page's normalized records to `onPage` as soon as it arrives -- same
   * "deliver pages as they come" shape as usajobs.ts's `#searchOne`, so a
   * failure partway through keeps every earlier page instead of discarding
   * them. Stops at the first page whose `jobs` array is empty -- the
   * documented contract for this endpoint (see top-of-file comment) -- or
   * at `#maxPages`, whichever comes first.
   */
  async #searchOne(
    phrase: string | undefined,
    location: string | undefined,
    signal: AbortSignal | undefined,
    onPage: (page: { jobs: NormalizedJob[]; skipped: SkippedRecord[] }) => void,
  ): Promise<void> {
    let page = 1;

    for (;;) {
      if (signal?.aborted) {
        throw new SearchAbortedError("Himalayas search stopped by the caller", {
          cause: signal.reason,
        });
      }
      const data = await this.#fetchPage(phrase, page, signal);
      const items = data.jobs;

      const jobs: NormalizedJob[] = [];
      const skipped: SkippedRecord[] = [];
      for (const item of items) {
        if (!itemMatchesLocation(item, location)) continue;
        const result = normalizeItem(item);
        if (result.ok) {
          jobs.push(result.job);
        } else {
          skipped.push({ externalId: result.externalId, reason: result.reason });
        }
      }
      onPage({ jobs, skipped });

      if (items.length === 0 || page >= this.#maxPages) break;
      page += 1;
    }
  }

  async #fetchPage(
    phrase: string | undefined,
    page: number,
    callerSignal: AbortSignal | undefined,
  ): Promise<HimalayasSearchResponse> {
    const url = new URL(this.#baseUrl);
    if (phrase) url.searchParams.set("q", phrase);
    url.searchParams.set("page", String(page));

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#requestTimeoutMs);

    let response: Response;
    try {
      response = await this.#fetchImpl(url, {
        headers: {
          Accept: "application/json",
          // Omitted entirely (not an empty-string header) when no key is
          // configured -- see HimalayasConfig.apiKey's doc comment.
          ...(this.#apiKey ? { Authorization: `Bearer ${this.#apiKey}` } : {}),
        },
        signal:
          callerSignal === undefined
            ? controller.signal
            : AbortSignal.any([controller.signal, callerSignal]),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new TransientSourceError(
          `Himalayas request timed out after ${this.#requestTimeoutMs}ms`,
          { cause: err },
        );
      }
      throw new TransientSourceError("Himalayas request failed (network error)", { cause: err });
    } finally {
      clearTimeout(timeout);
    }

    return parseResponse(response);
  }
}

/**
 * The phrases to search, in the caller's order: trimmed, blank entries
 * dropped, exact duplicates removed. Duplicates differing only in case are
 * KEPT -- same reasoning as usajobs.ts's own `distinctPhrases`: whether
 * Himalayas' `q` matching ignores case has not been verified live, so
 * collapsing case-differing phrases would be a guess.
 */
function distinctPhrases(keywords: readonly string[] | undefined): string[] {
  if (!Array.isArray(keywords)) return [];
  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const value of keywords) {
    if (typeof value !== "string") continue;
    const phrase = value.trim();
    if (phrase === "" || seen.has(phrase)) continue;
    seen.add(phrase);
    phrases.push(phrase);
  }
  return phrases;
}

async function parseResponse(response: Response): Promise<HimalayasSearchResponse> {
  if (response.status === 401) {
    throw new AuthFailedError(
      "Himalayas rejected our API key (HTTP 401 -- invalid, revoked, suspended or unverified). Check HIMALAYAS_API_KEY, or unset it to fall back to the unauthenticated public rate limit.",
    );
  }
  if (response.status === 403) {
    // Not documented or observed against the real API (it takes no
    // credentials by default) -- classified for completeness, same
    // precautionary reasoning as ashby.ts's own 403 branch.
    throw new ForbiddenError("Himalayas request was blocked with HTTP 403");
  }
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers.get("Retry-After"));
    throw new RateLimitedError("Himalayas rate limit exceeded (HTTP 429)", retryAfterMs);
  }
  if (response.status >= 500) {
    throw new TransientSourceError(`Himalayas server error (HTTP ${response.status})`);
  }
  if (!response.ok) {
    // Covers HTTP 400 ("Invalid explicit filter value") among any other
    // unmapped 4xx -- see top-of-file comment for why this is never
    // expected in practice (this adapter only ever sends `q`/`page`, which
    // Himalayas does not validate this way) but is still classified rather
    // than left to throw an unrelated error later.
    throw new UnexpectedStatusError(
      `Himalayas returned unexpected HTTP status ${response.status}`,
      response.status,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (err) {
    throw new MalformedResponseError("Himalayas response was not valid JSON", { cause: err });
  }

  return parseSearchResponseShape(body);
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (!Number.isNaN(seconds)) return seconds * 1000;
  const asDate = Date.parse(header);
  if (!Number.isNaN(asDate)) return Math.max(0, asDate - Date.now());
  return undefined;
}

// ---------------------------------------------------------------------------
// Himalayas response shape -- only the fields this adapter reads, verified
// against real captured responses and the live OpenAPI document (see
// top-of-file comment).
// ---------------------------------------------------------------------------

type HimalayasJob = {
  title?: string;
  companyName?: string;
  /** Required by the schema, numeric-string Unix seconds in practice --
   * confirmed real, not guessed. */
  pubDate?: number;
  /** "Sanitized HTML" per the live OpenAPI schema -- see `buildDescription`. */
  description?: string;
  /** Unique identifier for the job listing (a stable URL) -- externalId. */
  guid?: string;
  /** THE apply URL this adapter's `jobUrl` must be, verbatim -- see
   * top-of-file comment. */
  applicationLink?: string;
  employmentType?: string;
  /**
   * Real numerics (`number`) or `null` when not disclosed -- confirmed on
   * a live sample, never a numeric string. See top-of-file "payType IS
   * GATED..." finding for why these, not `salaryPeriod` alone, are the
   * real disclosure signal.
   */
  minSalary?: number | null;
  maxSalary?: number | null;
  /** ISO 4217 code, or `null` when no salary is disclosed -- confirmed
   * real on a live sample (the schema's own enum type omits `null`, but
   * real responses send it; this adapter trusts the live response over the
   * schema's stated type, same "verify, don't trust the doc" discipline as
   * usajobs.ts/ashby.ts). */
  currency?: string | null;
  /** Defaults to `"annual"` even with no salary disclosed at all -- see
   * top-of-file "payType IS GATED..." finding. Never itself used as the
   * sole signal that a salary is disclosed. */
  salaryPeriod?: string;
  /** Full English country names a candidate must be located in to be
   * eligible. An empty array means "open worldwide, no restriction" --
   * per the live OpenAPI schema's own field description. See
   * `itemMatchesLocation`. */
  locationRestrictions?: string[];
};

type HimalayasSearchResponse = {
  jobs: HimalayasJob[];
};

function parseSearchResponseShape(body: unknown): HimalayasSearchResponse {
  if (
    typeof body !== "object" ||
    body === null ||
    !("jobs" in body) ||
    !Array.isArray((body as Record<string, unknown>).jobs)
  ) {
    throw new MalformedResponseError(
      'Himalayas response did not match the expected shape (missing "jobs" array)',
    );
  }
  return body as HimalayasSearchResponse;
}

// ---------------------------------------------------------------------------
// Client-side location filtering -- see top-of-file comment for why
// `criteria.location` is never sent upstream as Himalayas' own `country`
// filter parameter.
// ---------------------------------------------------------------------------

/**
 * Whether `item` is eligible for `location` (free text, e.g. a city). An
 * empty/absent `locationRestrictions` means the posting is open worldwide
 * (per the live OpenAPI schema's own field description) and matches ANY
 * requested location, the same "no restriction" semantics an absent field
 * has everywhere else on this adapter. Otherwise a case-insensitive
 * substring match against the restriction list, same shape as every other
 * adapter's own `itemMatchesCriteria` location check (e.g. greenhouse.ts).
 * No `location` requested at all always matches.
 */
function itemMatchesLocation(item: HimalayasJob, location: string | undefined): boolean {
  if (!location) return true;
  const restrictions = item.locationRestrictions ?? [];
  if (restrictions.length === 0) return true;
  const needle = location.toLowerCase();
  return restrictions.some((entry) => entry.toLowerCase().includes(needle));
}

// ---------------------------------------------------------------------------
// Per-record normalization
// ---------------------------------------------------------------------------

type NormalizeResult =
  | { ok: true; job: NormalizedJob }
  | { ok: false; externalId: string | undefined; reason: string };

function normalizeItem(item: HimalayasJob): NormalizeResult {
  // `guid` is the stable, unique identifier the live OpenAPI schema itself
  // documents as such -- see top-of-file comment. There is no numeric/UUID
  // id anywhere else on the payload.
  const externalId = typeof item.guid === "string" && item.guid.length > 0 ? item.guid : undefined;
  if (!externalId) {
    return { ok: false, externalId: undefined, reason: "missing guid" };
  }

  const title = item.title?.trim();
  if (!title) {
    return { ok: false, externalId, reason: "missing title" };
  }

  const company = item.companyName?.trim();
  if (!company) {
    return { ok: false, externalId, reason: "missing companyName" };
  }

  // jobUrl MUST be applicationLink, VERBATIM -- see top-of-file comment and
  // this file's own ToS-compliance reasoning. Never constructed from guid
  // or anything else, even though guid is itself a real, working
  // himalayas.app URL -- applicationLink is the one Himalayas' own docs
  // name as the required apply target.
  const jobUrl = item.applicationLink;
  if (!jobUrl) {
    return { ok: false, externalId, reason: "missing applicationLink" };
  }

  const description = buildDescription(item);
  if (!description) {
    return { ok: false, externalId, reason: "missing description content" };
  }

  const postedAtRaw = item.pubDate;
  if (typeof postedAtRaw !== "number") {
    return { ok: false, externalId, reason: "missing pubDate" };
  }
  const postedAt = new Date(postedAtRaw * 1000);
  if (Number.isNaN(postedAt.getTime())) {
    return { ok: false, externalId, reason: `unparseable pubDate "${postedAtRaw}"` };
  }

  const hasDisclosedSalary =
    typeof item.minSalary === "number" && typeof item.maxSalary === "number";
  const payType = hasDisclosedSalary ? mapPayType(item) : undefined;
  const salaryRange = hasDisclosedSalary ? mapSalaryRange(item) : undefined;
  const commitment = mapCommitment(item);

  const location =
    Array.isArray(item.locationRestrictions) && item.locationRestrictions.length > 0
      ? item.locationRestrictions.join("; ")
      : undefined;

  // locationType is "remote" for EVERY Himalayas posting, unconditionally
  // -- not read off anything on this specific record. See top-of-file
  // comment's "locationType IS ASSERTED AS remote" note for what the
  // per-posting data actually says (nothing), why this is a source-level
  // claim rather than a reading, and Nicole's 2026-12-25 decision that
  // made it one.
  const locationType: NormalizedJob["locationType"] = "remote";

  return {
    ok: true,
    job: {
      externalId,
      dataSource: "himalayas",
      title,
      description,
      company,
      payType,
      commitment,
      locationType,
      location,
      salaryRange,
      jobUrl,
      postedAt,
      requiredAttribution: HIMALAYAS_ATTRIBUTION,
    },
  };
}

/**
 * `description` is "sanitized HTML" per the live OpenAPI schema --
 * confirmed live to be single-encoded real markup (not Greenhouse-style
 * double-encoded), same `doubleEncoded: false` pipeline as ashby.ts/
 * lever.ts. See top-of-file comment for the live verification this is
 * based on.
 */
function buildDescription(item: HimalayasJob): string {
  const raw = item.description ?? "";
  return htmlToPlainText(raw, { doubleEncoded: false }).trim();
}

/**
 * Maps `employmentType` onto `NormalizedJob["commitment"]`. Only called
 * once there's a structural posting to map at all -- unrelated to the
 * salary-disclosure gate `payType`/`salaryRange` share. See top-of-file
 * "employmentType maps onto commitment" finding for the live-verified enum
 * and which branches are backed by an observed example vs. the documented
 * enum alone.
 */
function mapCommitment(item: HimalayasJob): NormalizedJob["commitment"] | undefined {
  const raw = item.employmentType?.trim().toLowerCase();
  if (raw === "full time") return "full-time";
  if (raw === "part time") return "part-time";
  // The live OpenAPI schema's own description: "'Contractor' includes
  // freelance and contract roles."
  if (raw === "contractor") return "contract";
  // Temporary/Intern/Volunteer/Other: genuinely ambiguous, left unmapped
  // rather than guessed -- same reasoning as ashby.ts's Intern/Temporary.
  return undefined;
}

/**
 * Maps `salaryPeriod` onto `NormalizedJob["payType"]`. ONLY called when
 * the caller has already confirmed both `minSalary`/`maxSalary` are real
 * numbers (see `normalizeItem`'s `hasDisclosedSalary` gate) -- this
 * function itself does not re-check that, so it must never be called
 * unconditionally off `salaryPeriod`'s mere presence, which defaults to
 * `"annual"` even with nothing disclosed (see top-of-file "payType IS
 * GATED..." finding).
 */
function mapPayType(item: HimalayasJob): NormalizedJob["payType"] | undefined {
  const period = item.salaryPeriod?.trim().toLowerCase();
  if (period === "hourly") return "hourly";
  if (
    period === "weekly" ||
    period === "fortnightly" ||
    period === "monthly" ||
    period === "annual"
  ) {
    return "salary";
  }
  return undefined;
}

/**
 * Maps `minSalary`/`maxSalary`/`currency`/`salaryPeriod` onto
 * `NormalizedJob.salaryRange`. ONLY called when the caller has already
 * confirmed both `minSalary`/`maxSalary` are real numbers (see
 * `normalizeItem`'s `hasDisclosedSalary` gate) -- same "never called
 * unconditionally" contract as `mapPayType`, and for the identical reason.
 */
function mapSalaryRange(item: HimalayasJob): NormalizedJob["salaryRange"] | undefined {
  const { minSalary, maxSalary, currency, salaryPeriod } = item;
  if (typeof minSalary !== "number" || typeof maxSalary !== "number") return undefined;
  return {
    min: minSalary,
    max: maxSalary,
    currency: typeof currency === "string" ? currency : undefined,
    interval: typeof salaryPeriod === "string" ? salaryPeriod : undefined,
  };
}
