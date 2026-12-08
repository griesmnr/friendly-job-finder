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
// Adapter for the USAJOBS public Search API
// (https://developer.usajobs.gov/api-reference/get-search). Ported from a
// sibling project (llm-job-search-orchestrator), where this is explicitly
// called out as the reference `JobSource` shape to copy for a new adapter:
// credentials + overrides live in the constructor's config object (never
// read from `process.env` inside the class itself — that's
// `createUsajobsSourceFromEnv`'s job, which keeps the class testable
// without env mutation); `search()` fully paginates and returns one
// combined result; per-record mapping failures are collected into
// `skipped` rather than aborting the whole page; HTTP status is classified
// into typed errors before the body is even parsed.
//
// UNLIKE the other seven adapters ported into this app (Greenhouse, Lever,
// Ashby, SmartRecruiters, Rippling, Recruitee, Workable), USAJOBS requires
// real credentials (`USAJOBS_API_KEY`, `USAJOBS_USER_AGENT`) — see
// `createUsajobsSourceFromEnv` below for the lazy-fail contract this
// follows, the same pattern as this app's
// apps/api/src/integrations/google/config.ts.
//
// MULTIPLE KEYWORDS (ticket e0a549a). `SearchCriteria.keywords` means "ANY
// of these phrases", and the engine now passes every saved phrase in ONE
// `search()` call. USAJOBS cannot answer that in one request: its `Keyword`
// parameter has NO OR operator. Verified live by the origin project
// (2026-09-08, recorded in its sources/types.ts `SearchCriteria.keywords`
// doc comment): `Keyword=software engineer` returns FEWER results than
// either "software" or "engineer" alone, i.e. an AND/phrase match, so
// joining phrases into one `Keyword` value would ask for postings matching
// ALL of them, not any. The origin project reached the same conclusion and
// searches once per phrase. So does `search()` below: one fully-paginated
// `Keyword` search per phrase, run SEQUENTIALLY (the same request count and
// the same one-at-a-time pacing the engine produced before, when it called
// this adapter once per phrase), merged and deduplicated on
// `MatchedObjectId`. The difference is only WHERE the loop lives: inside
// the adapter, so the engine makes one call per source per run for every
// source alike.
//
// STILL NOT PORTED: the origin project's later switch from `Keyword` to
// the `PositionTitle` parameter (with bounded concurrency, a relevance-aware
// early stop, and the token-dropping normalization `PositionTitle`'s
// OR-of-words tokenizer requires). That is a precision change to WHICH
// parameter each per-phrase search uses, not part of the call-count fix
// ticket e0a549a makes, and it is real, measured prior art in the origin
// repo when someone takes it on. Worth knowing before then: the origin
// project measured the `Keyword` path this file uses as low precision on
// its own, roughly 3,400 distinct postings fetched for 6 real matches in a
// 10-phrase run. The local filter (src/search/filter.ts) still makes the
// actual match decision, so this costs requests, not correctness.
//
// Real field-mapping findings preserved from the original adapter:
//
//  - `MatchedObjectId` (not `PositionID`, the agency's human-readable
//    announcement number) is the stable `(dataSource, externalId)` key —
//    agencies reuse announcement numbers across reposted/amended vacancies,
//    which would violate this app's uniqueness assumption. See
//    `normalizeItem`.
//  - `PositionRemuneration[0].RateIntervalCode` ("PA"/"PH") maps cleanly
//    onto `payType`; every other rate interval (Per Day, Biweekly, Piece
//    Work, Without Compensation, ...) is genuinely ambiguous between
//    hourly/salary and is left `undefined` rather than guessed. See
//    `mapPayType`.
//  - `PositionSchedule[0].Name` is unreliable in practice (empty on some
//    real records, inconsistently cased/spaced on others in the same
//    response) — `Code` ("1" full-time, "2" part-time) is matched first;
//    `Name` is only a loose fallback. USAJOBS postings are federal
//    *employment*, never a contractor engagement, so "contract" is never
//    produced here. See `mapCommitment`.
//  - USAJOBS has no single tri-state remote/onsite/hybrid field; combining
//    the two booleans it does have (`RemoteIndicator`, `TeleworkEligible`)
//    is the closest honest signal. See `mapLocationType`.
//  - A connection dropped mid-body-read (undici raises this as a
//    `TypeError` with message `"terminated"`, `.cause.code ===
//    "UND_ERR_SOCKET"` — observed for real during the origin project's own
//    live verification runs) is a transient network condition, not the
//    source's own permanent bug, and must be classified as
//    `TransientSourceError`, not `MalformedResponseError` — see
//    `isConnectionTerminatedError` and its call site in `parseResponse`.
//    Misclassifying it would make a caller's retry logic treat a flaky
//    connection as a permanent, non-retryable failure.
// ---------------------------------------------------------------------------

const DEFAULT_BASE_URL = "https://data.usajobs.gov/api/search";
const DEFAULT_RESULTS_PER_PAGE = 25;
// Safety valve against an infinite loop if USAJOBS ever returns a
// SearchResultCountAll that we can never catch up to (e.g. it changes
// between pages because new postings land mid-fetch). Comfortably above
// any single realistic search's result count at the default page size.
const DEFAULT_MAX_PAGES = 200;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Thrown by `createUsajobsSourceFromEnv` when USAJOBS_API_KEY and/or
 * USAJOBS_USER_AGENT are unset. Named (not a plain `Error`) for the same
 * reason apps/api/src/integrations/google/config.ts's
 * `GoogleOAuthNotConfiguredError` is: a caller that wants to distinguish
 * "USAJOBS isn't configured" from any other startup/config failure can
 * `instanceof` it rather than pattern-match a message string. */
export class UsajobsNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsajobsNotConfiguredError";
  }
}

export type UsajobsConfig = {
  /** From `USAJOBS_API_KEY`. Sent as the `Authorization-Key` header. */
  apiKey: string;
  /** From `USAJOBS_USER_AGENT` — must be the email address registered with
   * USAJOBS. Sent as the `User-Agent` header. */
  userAgent: string;
  /** Override for testing; defaults to the real USAJOBS Search API. */
  baseUrl?: string;
  /** Override for testing; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  resultsPerPage?: number;
  maxPages?: number;
  requestTimeoutMs?: number;
};

/**
 * Reads USAJOBS credentials from the environment. Throws synchronously
 * naming exactly which variable(s) are actually missing — not both,
 * regardless of which one is actually unset — this is a startup
 * misconfiguration, not something a caller should retry. This is called
 * LAZILY: nothing at module load time reads `process.env` or constructs a
 * `UsajobsSource` — only an actual call to this factory function (at
 * request/use time, same contract as this app's
 * apps/api/src/integrations/google/config.ts `readGoogleOAuthConfig`) can
 * throw, so importing this file, or every other adapter in this app, never
 * fails just because USAJOBS_API_KEY/USAJOBS_USER_AGENT happen to be unset
 * — which is the normal state of every machine this runs on today, since
 * getting a real USAJOBS key (https://developer.usajobs.gov/apirequest/)
 * is a separate, later step for whoever wires search execution together,
 * not something this ticket obtains or requires.
 *
 * Builds the list of ACTUALLY missing variables and reports only those —
 * same pattern as `readGoogleOAuthConfig` (apps/api/src/integrations/
 * google/config.ts), which builds a `missing` array rather than a single
 * combined `||` check. A combined check (`!apiKey || !userAgent`) is a trap
 * here specifically: it makes the thrown message identical no matter which
 * one is actually missing, and that is a real bug class, not merely
 * imprecise wording — a developer who set USAJOBS_API_KEY but mistyped
 * USAJOBS_USER_AGENT gets told "set both", which sends them to double-check
 * the one variable that was already correct. See usajobs.test.ts's
 * "lazy-fail contract" tests for the regression this guards: asserting the
 * message both contains the one missing name AND omits the other missing
 * name is the only way to actually prove this, since a message naming both
 * unconditionally would pass a test that only checks "the name appears".
 *
 * Never logs `env`; only the two keys we need are read out of it.
 */
export function createUsajobsSourceFromEnv(env: NodeJS.ProcessEnv = process.env): UsajobsSource {
  const apiKey = env.USAJOBS_API_KEY;
  const userAgent = env.USAJOBS_USER_AGENT;

  const missing = [
    apiKey ? undefined : "USAJOBS_API_KEY",
    userAgent ? undefined : "USAJOBS_USER_AGENT",
  ].filter((name): name is string => name !== undefined);

  if (missing.length > 0) {
    // The USAJOBS_USER_AGENT-specific hint is appended ONLY when that
    // variable is itself one of the actually-missing ones -- naming it
    // unconditionally (even in the USAJOBS_API_KEY-only-missing case) would
    // reintroduce the exact bug this function exists to avoid: a message
    // that mentions a variable's name regardless of whether IT is the one
    // that's actually wrong. See usajobs.test.ts's "lazy-fail contract"
    // tests, which assert the OTHER variable's name is absent entirely,
    // not just that the missing one is present.
    const userAgentHint = missing.includes("USAJOBS_USER_AGENT")
      ? " USAJOBS_USER_AGENT must be the email address registered with USAJOBS."
      : "";
    throw new UsajobsNotConfiguredError(
      `${missing.join(" and ")} must ${missing.length === 1 ? "be" : "both be"} set.${userAgentHint} Request credentials at https://developer.usajobs.gov/apirequest/ (see .env.example).`,
    );
  }

  return new UsajobsSource({
    // Non-null assertions are sound: `missing` is empty here, which is
    // exactly the condition that both are non-empty strings.
    apiKey: apiKey as string,
    userAgent: userAgent as string,
  });
}

export class UsajobsSource implements JobSource {
  readonly dataSource = "usajobs" as const;

  // Real private fields (not TS `private`) so credentials can't leak via
  // `console.log(source)`, `JSON.stringify(source)`, or a `for...in` loop —
  // all of which would still see a TS-`private` field.
  readonly #apiKey: string;
  readonly #userAgent: string;
  readonly #baseUrl: string;
  readonly #fetchImpl: typeof fetch;
  readonly #resultsPerPage: number;
  readonly #maxPages: number;
  readonly #requestTimeoutMs: number;

  constructor(config: UsajobsConfig) {
    this.#apiKey = config.apiKey;
    this.#userAgent = config.userAgent;
    this.#baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.#fetchImpl = config.fetchImpl ?? fetch;
    this.#resultsPerPage = config.resultsPerPage ?? DEFAULT_RESULTS_PER_PAGE;
    this.#maxPages = config.maxPages ?? DEFAULT_MAX_PAGES;
    this.#requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Searches every phrase in `criteria.keywords` ("ANY of these") and
   * returns one merged result. See the top-of-file comment for why that is
   * one fully-paginated `Keyword` search PER PHRASE (USAJOBS has no OR
   * operator), run sequentially. No keywords at all means one search with
   * no `Keyword` parameter, as an absent single keyword did before.
   *
   * Postings are deduplicated across phrases on `MatchedObjectId` (the
   * stable key, see `normalizeItem`); a record skipped identically under
   * two phrases is reported once.
   *
   * FAILURES. The first failure stops everything: no further page and no
   * further phrase. A 401/403/429 will not improve on the next request, and
   * continuing would only spend more of the rate limit. Results are merged
   * PAGE BY PAGE as they arrive, so whatever was fetched before the failure
   * (earlier phrases AND earlier pages of the failing phrase) is real and is
   * returned, with the error as `partialFailure` (see `SourceSearchResult`),
   * which the engine records as this source's error while keeping the
   * postings. Only a failure before ANY page succeeded is thrown, as a
   * single failed request always was: there is nothing to keep.
   *
   * ABORT (`options.signal`, review fix for ticket e0a549a). The engine
   * aborts this call shortly before its per-source time budget runs out.
   * The signal is checked before every page request and is also passed to
   * the in-flight `fetch`, so once it fires NO further request is made to
   * USAJOBS (not the next page, not the next phrase), and the call returns
   * at once with everything fetched so far and a `SearchAbortedError` as
   * `partialFailure`. Without this, the engine would give up on the call
   * while the loop kept requesting every remaining page of every remaining
   * phrase in the background, against a rate-limited, keyed API.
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
        // Whatever the in-flight request failed with once the caller has
        // aborted (an AbortError from fetch, or from reading the body), the
        // reason it stopped is the abort.
        const failure = signal?.aborted
          ? new SearchAbortedError(
              `USAJOBS search stopped by the caller after ${pagesFetched} page(s); phrase ${i + 1} of ${queries.length} was not finished`,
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
   * Fully paginates ONE `Keyword` search (or an unkeyworded one), handing
   * each page's normalized records to `onPage` as soon as it arrives.
   *
   * Pages are delivered as they come rather than returned at the end, so a
   * failure on page N no longer discards pages 1..N-1 (the limitation the
   * origin adapter had): they are already merged into `search()`'s result,
   * which returns them with the failure as `partialFailure`. A caller that
   * retries still starts again from page 1; making a search resumable from
   * a page number is not done here.
   */
  async #searchOne(
    keyword: string | undefined,
    location: string | undefined,
    signal: AbortSignal | undefined,
    onPage: (page: { jobs: NormalizedJob[]; skipped: SkippedRecord[] }) => void,
  ): Promise<void> {
    let page = 1;
    let seen = 0;

    for (;;) {
      if (signal?.aborted) {
        throw new SearchAbortedError("USAJOBS search stopped by the caller", {
          cause: signal.reason,
        });
      }
      const data = await this.#fetchPage(keyword, location, page, signal);
      const items = data.SearchResult.SearchResultItems;
      const totalCount = data.SearchResult.SearchResultCountAll;

      const jobs: NormalizedJob[] = [];
      const skipped: SkippedRecord[] = [];
      for (const item of items) {
        const result = normalizeItem(item);
        if (result.ok) {
          jobs.push(result.job);
        } else {
          skipped.push({ externalId: result.externalId, reason: result.reason });
        }
      }
      onPage({ jobs, skipped });

      seen += items.length;
      const hasMore = items.length > 0 && seen < totalCount;

      if (!hasMore || page >= this.#maxPages) break;
      page += 1;
    }
  }

  async #fetchPage(
    keyword: string | undefined,
    location: string | undefined,
    page: number,
    callerSignal: AbortSignal | undefined,
  ): Promise<UsajobsSearchResponse> {
    const url = new URL(this.#baseUrl);
    if (keyword) url.searchParams.set("Keyword", keyword);
    if (location) url.searchParams.set("LocationName", location);
    url.searchParams.set("ResultsPerPage", String(this.#resultsPerPage));
    url.searchParams.set("Page", String(page));
    // Min (the default) omits UserArea.Details entirely, which is where
    // JobSummary/TeleworkEligible/RemoteIndicator live — without this,
    // every record fails normalization and search() returns zero jobs no
    // matter how the mapping functions below are written.
    url.searchParams.set("Fields", "Full");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#requestTimeoutMs);

    let response: Response;
    try {
      response = await this.#fetchImpl(url, {
        headers: {
          "Authorization-Key": this.#apiKey,
          "User-Agent": this.#userAgent,
          Accept: "application/json",
        },
        // The caller's abort cancels the in-flight request too, so search()
        // returns promptly instead of waiting out a slow response.
        signal:
          callerSignal === undefined
            ? controller.signal
            : AbortSignal.any([controller.signal, callerSignal]),
      });
    } catch (err) {
      // A caller abort is reclassified by search(); this branch is only
      // ever reached as such for the per-request timeout.
      if (err instanceof Error && err.name === "AbortError") {
        throw new TransientSourceError(
          `USAJOBS request timed out after ${this.#requestTimeoutMs}ms`,
          { cause: err },
        );
      }
      throw new TransientSourceError("USAJOBS request failed (network error)", { cause: err });
    } finally {
      clearTimeout(timeout);
    }

    return parseResponse(response);
  }
}

/**
 * The phrases to search, in the caller's order: trimmed, blank entries
 * dropped, exact duplicates removed. Duplicates differing only in case are
 * KEPT (same rule as the engine's own uniquePhrases): whether USAJOBS'
 * `Keyword` matching ignores case has not been verified against the live
 * API, so collapsing them would be a guess.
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

async function parseResponse(response: Response): Promise<UsajobsSearchResponse> {
  if (response.status === 401) {
    throw new AuthFailedError(
      "USAJOBS rejected our credentials (HTTP 401). Check USAJOBS_API_KEY and USAJOBS_USER_AGENT.",
    );
  }
  if (response.status === 403) {
    // USAJOBS sits behind Akamai. A 403 here is typically Akamai blocking
    // the request (e.g. on an unrecognized User-Agent) before it ever
    // reaches the USAJOBS API, not the API itself rejecting our key — that
    // comes back as a 401 with a JSON body. See ForbiddenError's doc comment.
    throw new ForbiddenError(
      "Request was blocked with HTTP 403 (likely Akamai/WAF, not a USAJOBS auth rejection — check USAJOBS_USER_AGENT is a plausible User-Agent string).",
    );
  }
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers.get("Retry-After"));
    throw new RateLimitedError("USAJOBS rate limit exceeded (HTTP 429)", retryAfterMs);
  }
  if (response.status >= 500) {
    throw new TransientSourceError(`USAJOBS server error (HTTP ${response.status})`);
  }
  if (!response.ok) {
    throw new UnexpectedStatusError(
      `USAJOBS returned unexpected HTTP status ${response.status}`,
      response.status,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (err) {
    // A socket drop mid-parse (the connection is terminated while the body
    // is still streaming in) throws from `response.json()` exactly the
    // same way a genuinely malformed JSON payload does — both are just
    // "the promise rejected here" from this catch block's point of view.
    // But they are not the same failure: a socket drop is a transient
    // network condition (the same request, retried, has every reason to
    // succeed) where malformed JSON is the source's own, permanent bug
    // (the identical request would produce the identical broken body
    // again). Observed for real, repeatedly, in the origin project's own
    // live verification runs: undici raises this as a `TypeError` with
    // message `"terminated"`, `.cause.code === "UND_ERR_SOCKET"` — see
    // `isConnectionTerminatedError`. Misclassifying it matters concretely:
    // `TransientSourceError` is retryable; `MalformedResponseError` is not
    // — a caller's retry logic would treat a flaky connection as a
    // permanent, non-retryable failure if this were left as the default
    // `MalformedResponseError` branch below.
    if (isConnectionTerminatedError(err)) {
      throw new TransientSourceError(
        "USAJOBS connection was terminated while reading the response body (socket drop) — retryable",
        { cause: err },
      );
    }
    throw new MalformedResponseError("USAJOBS response was not valid JSON", { cause: err });
  }

  return parseSearchResponseShape(body);
}

/**
 * Detects the undici "connection terminated mid-body" failure — see
 * `parseResponse`'s catch block for the full reasoning. Checked two ways,
 * either sufficient on its own, since either individual signal has been
 * observed live: the exact message undici raises (`"terminated"`) and the
 * underlying socket error code it wraps as `.cause` (`UND_ERR_SOCKET`).
 * Deliberately narrow — this must only catch a genuine connection drop,
 * never a real malformed-JSON bug, or a source data problem would start
 * being silently retried forever instead of surfaced.
 */
function isConnectionTerminatedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.message === "terminated") return true;
  const cause = (err as { cause?: unknown }).cause;
  if (cause !== null && typeof cause === "object" && "code" in cause) {
    return (cause as { code?: unknown }).code === "UND_ERR_SOCKET";
  }
  return false;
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
// USAJOBS response shape — only the fields this adapter reads. USAJOBS'
// actual payload has many more fields (UserArea.Details alone has ~30); we
// deliberately type only what we consume.
// ---------------------------------------------------------------------------

type UsajobsSearchResponse = {
  SearchResult: {
    SearchResultCountAll: number;
    SearchResultItems: UsajobsSearchResultItem[];
  };
};

type UsajobsRemuneration = {
  /**
   * The machine-readable pay basis code, e.g. `"PA"` (Per Annum/Year),
   * `"PH"` (Per Hour). `Description` is the human-readable sibling (e.g.
   * `"Per Year"`) — verified against a live captured response
   * (test/sources/__fixtures__/usajobs-real-response.json). Note `"PW"` is
   * Piece Work, not Per Week — do not add it as an hourly/salary alias.
   */
  RateIntervalCode?: string;
  Description?: string;
  /**
   * Real numeric values, sent as STRINGS (e.g. `"99954"`, not `99954`) —
   * verified against the live captured response
   * (test/sources/__fixtures__/usajobs-real-response.json). See
   * `mapSalaryRange`, which parses these into `NormalizedJob.salaryRange`'s
   * numeric `min`/`max`. No currency field appears anywhere on a real
   * captured response, so `salaryRange.currency` is never set for USAJOBS.
   */
  MinimumRange?: string;
  MaximumRange?: string;
};

type UsajobsSchedule = {
  /**
   * Unreliable in practice: observed as `""` on some real records and
   * `"Full Time"` (space, capital T) on others in the same response, so it
   * cannot be matched as a fixed literal. `Code` is the reliable field
   * (`"1"` = Full-time, `"2"` = Part-time per USAJOBS' schedule code list)
   * — match on `Code` first and treat `Name` only as a loose fallback.
   */
  Name?: string;
  Code?: string;
};

type UsajobsDetails = {
  JobSummary?: string;
  QualificationSummary?: string;
  /** Boolean in USAJOBS' actual payload (verified against a live captured
   * response — an earlier assumption of "Yes"/"No" strings was wrong and
   * silently made every record unmappable). */
  TeleworkEligible?: boolean;
  RemoteIndicator?: boolean;
};

type UsajobsSearchResultItem = {
  MatchedObjectId?: string;
  MatchedObjectDescriptor?: {
    PositionTitle?: string;
    PositionURI?: string;
    ApplyURI?: string[];
    OrganizationName?: string;
    DepartmentName?: string;
    PositionLocationDisplay?: string;
    PositionRemuneration?: UsajobsRemuneration[];
    PositionSchedule?: UsajobsSchedule[];
    PublicationStartDate?: string;
    PositionStartDate?: string;
    UserArea?: {
      Details?: UsajobsDetails;
    };
  };
};

function parseSearchResponseShape(body: unknown): UsajobsSearchResponse {
  if (
    typeof body !== "object" ||
    body === null ||
    !("SearchResult" in body) ||
    typeof (body as Record<string, unknown>).SearchResult !== "object" ||
    (body as Record<string, unknown>).SearchResult === null
  ) {
    throw new MalformedResponseError(
      "USAJOBS response did not match the expected shape (missing SearchResult)",
    );
  }

  const searchResult = (body as { SearchResult: Record<string, unknown> }).SearchResult;
  if (!Array.isArray(searchResult.SearchResultItems)) {
    throw new MalformedResponseError(
      "USAJOBS response did not match the expected shape (SearchResult.SearchResultItems is not an array)",
    );
  }
  if (typeof searchResult.SearchResultCountAll !== "number") {
    throw new MalformedResponseError(
      "USAJOBS response did not match the expected shape (SearchResult.SearchResultCountAll is not a number)",
    );
  }

  return body as UsajobsSearchResponse;
}

// ---------------------------------------------------------------------------
// Per-record normalization
// ---------------------------------------------------------------------------

type NormalizeResult =
  | { ok: true; job: NormalizedJob }
  | { ok: false; externalId: string | undefined; reason: string };

function normalizeItem(item: UsajobsSearchResultItem): NormalizeResult {
  // USAJOBS' own permalink for a posting is
  // https://www.usajobs.gov/job/{MatchedObjectId} — this is the durable
  // identifier USAJOBS itself uses to address a specific announcement, so
  // it is what we key on for (dataSource, externalId) stability. It is
  // *not* PositionID (the agency's human-readable announcement number,
  // e.g. "ST-12345-25-AB"): agencies reuse announcement numbers across
  // reposted or amended vacancies, which would violate our uniqueness
  // assumption. MatchedObjectId is unique per announcement instance and
  // does not change on repeated fetches of the same still-open posting.
  const externalId = item.MatchedObjectId;
  if (!externalId) {
    return { ok: false, externalId: undefined, reason: "missing MatchedObjectId" };
  }

  const d = item.MatchedObjectDescriptor;
  if (!d) {
    return { ok: false, externalId, reason: "missing MatchedObjectDescriptor" };
  }

  const title = d.PositionTitle;
  if (!title) {
    return { ok: false, externalId, reason: "missing PositionTitle" };
  }

  const company = d.OrganizationName ?? d.DepartmentName;
  if (!company) {
    return { ok: false, externalId, reason: "missing OrganizationName and DepartmentName" };
  }

  const description = d.UserArea?.Details?.JobSummary || d.UserArea?.Details?.QualificationSummary;
  if (!description) {
    return {
      ok: false,
      externalId,
      reason: "no description text available (UserArea.Details.JobSummary/QualificationSummary)",
    };
  }

  const jobUrl = d.ApplyURI?.[0] || d.PositionURI;
  if (!jobUrl) {
    return { ok: false, externalId, reason: "missing ApplyURI and PositionURI" };
  }

  const postedAtRaw = d.PublicationStartDate ?? d.PositionStartDate;
  if (!postedAtRaw) {
    return { ok: false, externalId, reason: "missing PublicationStartDate and PositionStartDate" };
  }
  const postedAt = new Date(postedAtRaw);
  if (Number.isNaN(postedAt.getTime())) {
    return { ok: false, externalId, reason: `unparseable posted date "${postedAtRaw}"` };
  }

  const payType = mapPayType(d.PositionRemuneration);
  if (!payType) {
    const entry = d.PositionRemuneration?.[0];
    return {
      ok: false,
      externalId,
      reason: `cannot determine payType from RateIntervalCode "${entry?.RateIntervalCode ?? "(none)"}" (Description "${entry?.Description ?? "(none)"}")`,
    };
  }

  const commitment = mapCommitment(d.PositionSchedule);
  if (!commitment) {
    const entry = d.PositionSchedule?.[0];
    return {
      ok: false,
      externalId,
      reason: `cannot determine commitment from PositionSchedule Code "${entry?.Code ?? "(none)"}" (Name "${entry?.Name ?? "(none)"}")`,
    };
  }

  const locationType = mapLocationType(d.UserArea?.Details);
  if (!locationType) {
    return {
      ok: false,
      externalId,
      reason:
        "cannot determine locationType (UserArea.Details.RemoteIndicator/TeleworkEligible absent or ambiguous)",
    };
  }

  const salaryRange = mapSalaryRange(d.PositionRemuneration);

  return {
    ok: true,
    job: {
      externalId,
      dataSource: "usajobs",
      title,
      description,
      company,
      payType,
      commitment,
      locationType,
      location: d.PositionLocationDisplay,
      salaryRange,
      jobUrl,
      postedAt,
    },
  };
}

/**
 * Only USAJOBS' two unambiguous annual/hourly codes map. Everything else
 * (Per Day, Biweekly, Piece Work, Without Compensation, ...) genuinely could
 * be either "hourly" or "salary" depending on the position, and
 * `NormalizedJob["payType"]` has no third option — so we surface it as
 * unmappable instead of guessing.
 *
 * Matches on `RateIntervalCode` (machine-readable, e.g. `"PA"`) first, and
 * falls back to the human-readable `Description` sibling (e.g. `"Per
 * Year"`) only if the code isn't one we recognize — some records may use a
 * code we haven't seen but still spell out an unambiguous description.
 */
function mapPayType(
  remuneration: UsajobsRemuneration[] | undefined,
): NormalizedJob["payType"] | undefined {
  const entry = remuneration?.[0];
  if (!entry) return undefined;

  if (entry.RateIntervalCode === "PA") return "salary";
  if (entry.RateIntervalCode === "PH") return "hourly";

  if (entry.Description === "Per Year") return "salary";
  if (entry.Description === "Per Hour") return "hourly";

  return undefined;
}

/**
 * Parses `PositionRemuneration[0]`'s real `MinimumRange`/`MaximumRange` —
 * sent as numeric STRINGS, e.g. `"99954"`/`"127443"` (confirmed against the
 * live captured fixture, test/sources/__fixtures__/usajobs-real-response.json)
 * — into `NormalizedJob.salaryRange`'s numeric `min`/`max`. Ticket 83612b4.
 *
 * Also carries the same entry's `RateIntervalCode` (e.g. `"PA"`) into
 * `salaryRange.interval`, unchanged -- this is the only thing that
 * disambiguates the period these numbers cover (USAJOBS states hourly
 * `"PH"` rates in the exact same `min`/`max` numeric fields as annual `"PA"`
 * ones; `mapPayType` collapses both down to `payType: "salary" | "hourly"`,
 * which is not precise enough for a consumer doing real arithmetic on
 * `min`/`max`). `undefined` when `RateIntervalCode` itself is absent, same
 * no-fabrication discipline as everything else here.
 *
 * Uses the same single entry (`[0]`) `mapPayType`/`mapCommitment` already
 * key off of, not every entry in the array — consistent with the rest of
 * this adapter's "first entry is the one that matters" reading of
 * `PositionRemuneration`.
 *
 * Both values must parse to a finite number or this returns `undefined`
 * rather than a guessed/partial range: an absent field, an empty string, or
 * a genuinely non-numeric value (none observed on any real record, but not
 * ruled out by the type system — `PositionRemuneration` is read off an
 * unvalidated cast, same as every other field on this response) are all
 * treated the same honest way every other unmappable-but-optional field on
 * this adapter is.
 */
function mapSalaryRange(
  remuneration: UsajobsRemuneration[] | undefined,
): NormalizedJob["salaryRange"] | undefined {
  const entry = remuneration?.[0];
  if (!entry) return undefined;

  const min = parseRangeValue(entry.MinimumRange);
  const max = parseRangeValue(entry.MaximumRange);
  if (min === undefined || max === undefined) return undefined;

  return {
    min,
    max,
    interval: typeof entry.RateIntervalCode === "string" ? entry.RateIntervalCode : undefined,
  };
}

/** Trims and parses a `MinimumRange`/`MaximumRange`-style numeric string.
 * `undefined` for anything absent, blank, or not a finite number — an empty
 * string must NOT parse to `0` (`Number("")` is `0`, a real but wrong
 * value), so blankness is checked explicitly before `Number()` runs. */
function parseRangeValue(raw: string | undefined): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * `PositionSchedule.Name` is unreliable in practice — observed empty on
 * some real records and inconsistently cased/spaced on others in the same
 * response — so it cannot be matched as a fixed literal. `Code` is the
 * reliable field (`"1"` = Full-time, `"2"` = Part-time); `Name` is only
 * used as a loose fallback when `Code` is absent or unrecognized. Codes
 * beyond full/part-time (e.g. "4" Intermittent, "6" Multiple Schedules)
 * are left unmapped rather than guessed. USAJOBS postings are federal
 * *employment*, never a contractor engagement, so "contract" is never
 * produced by this adapter.
 */
function mapCommitment(
  schedule: UsajobsSchedule[] | undefined,
): NormalizedJob["commitment"] | undefined {
  const entry = schedule?.[0];
  if (!entry) return undefined;

  if (entry.Code === "1") return "full-time";
  if (entry.Code === "2") return "part-time";

  const name = entry.Name?.trim().toLowerCase();
  if (name === "full-time" || name === "full time") return "full-time";
  if (name === "part-time" || name === "part time") return "part-time";

  return undefined;
}

/**
 * USAJOBS has no single clean tri-state remote/onsite/hybrid field. We
 * combine the two closest signals, both booleans: `RemoteIndicator` (flags
 * fully remote postings) and `TeleworkEligible` (whether the position
 * allows some telework). Presence is checked explicitly first — a missing
 * signal must fall out through one clearly-named branch, not by silently
 * failing to match three separate strict-equality checks.
 */
function mapLocationType(
  details: UsajobsDetails | undefined,
): NormalizedJob["locationType"] | undefined {
  if (details === undefined) return undefined;

  const { RemoteIndicator, TeleworkEligible } = details;
  if (RemoteIndicator === undefined || TeleworkEligible === undefined) return undefined;

  if (RemoteIndicator) return "remote";
  if (TeleworkEligible) return "hybrid";
  return "onsite";
}
