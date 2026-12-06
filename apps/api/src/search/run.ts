import type { DataSourceId } from "@friendly-job-finder/shared";
import {
  createApplicationFromSearch,
  createSearchRun,
  findSearchPreferences,
  finishSearchRun,
} from "../db/queries.js";
import type { SearchRunSourceResult, SearchRunTrigger } from "../db/types.js";
import { type JobSource, type NormalizedJob, SourceError } from "../sources/types.js";
import { compileJobMatcher } from "./filter.js";

/**
 * Live job search execution (ticket 615f83c, epic c8d2314): saved
 * preferences -> each selected source's adapter -> deterministic filter
 * (./filter.ts) -> dedup on job_url -> new 'backlog' applications, with one
 * search_runs row recording the outcome.
 *
 * No HTTP route and no scheduler here. Ticket 395fabc wires this to an
 * endpoint with the fire-and-forget pattern resume analysis uses, and
 * builds the real adapter registry from configuration.
 *
 * TESTING DISCIPLINE, same as resume analysis (src/resumes/analysis.ts's
 * ResumeAnalyzer): the network-facing dependency comes in through `deps`
 * as the narrow JobSource interface, so tests pass hand-written fakes.
 * No module mocking, no fetch stubbing. The database is real (a disposable
 * test Postgres, like every other suite here), because whether the dedup
 * actually holds is a property of the schema, which a fake cannot show.
 */

/** Generous on purpose: one source call can be many paginated HTTP
 * requests (USAJOBS) or one request per configured board (Greenhouse), each
 * with its own per-request timeout inside the adapter. This only bounds a
 * source that hangs overall, so it cannot hold the whole run open. */
export const DEFAULT_SOURCE_TIMEOUT_MS = 180_000;

/** Stored error strings are capped: they are shown to a person, and an
 * upstream error message can embed an arbitrarily long response body. */
const MAX_ERROR_LENGTH = 500;

export interface JobSearchDeps {
  /**
   * The adapters to search, keyed by data source id. A source the user
   * selected but that has no entry here (not configured on this server, or
   * a stale id) is recorded as a failed source, not skipped silently: the
   * user picked it, so "it was not searched" must show up in the result.
   */
  sources: Partial<Record<DataSourceId, JobSource>>;
  /** Defaults to "manual", the only trigger that exists today. */
  triggeredBy?: SearchRunTrigger;
  /** Per-source overall time budget; see DEFAULT_SOURCE_TIMEOUT_MS. */
  sourceTimeoutMs?: number;
}

export interface SearchRunResult {
  runId: string;
  triggeredBy: SearchRunTrigger;
  startedAt: Date;
  completedAt: Date;
  /** Keyed by data source id, one entry per source the user selected. */
  sources: Record<string, SearchRunSourceResult>;
  newApplicationCount: number;
  /** Ids of the applications this run created, in creation order. */
  newApplicationIds: string[];
}

interface FetchOutcome {
  jobs: NormalizedJob[];
  error: string | null;
}

/**
 * Runs one search for one user and records it in search_runs.
 *
 * Steps, in order:
 *
 *  1. Opens the search_runs row (completed_at NULL = in flight) BEFORE
 *     anything else, so even a run that fails on its first query leaves a
 *     record.
 *  2. Reads the user's saved preferences. No preferences row, no usable
 *     title phrase, or no selected source means there is nothing to search
 *     for: the run completes immediately with no adapter called and an
 *     empty per-source result. That is not an error. See filter.ts for why
 *     empty titles match nothing rather than everything.
 *  3. Fetches from every selected source CONCURRENTLY (different job
 *     boards, independent rate limits). Each source is isolated: an
 *     adapter that throws or exceeds its time budget becomes that source's
 *     `error`, and the others carry on (epic decision: one flaky board
 *     never blocks the run). See fetchFromSource.
 *  4. Filters, then creates applications SEQUENTIALLY in the user's own
 *     source order, so a posting two sources both return goes to the first
 *     source deterministically.
 *     - A posting with no job_url (missing, empty or whitespace) is skipped.
 *       KNOWN V1 LIMITATION: without a URL there is no dedup key. Creating it
 *       anyway would add a duplicate row on every re-run. Every current
 *       adapter already drops postings without a URL, so in practice this
 *       guards against future or misbehaving adapters.
 *     - A posting whose exact job_url this user already has is skipped by the
 *       database itself (createApplicationFromSearch's ON CONFLICT on the
 *       unique per-user job_url index). That includes rows the user tracked
 *       by hand or imported, and rows created earlier in this same run.
 *       Exact URL equality only; fuzzy/cross-board dedup is deferred (epic
 *       c8d2314).
 *  5. Closes the run row with the per-source results and the total.
 *
 * A failure that is NOT one source's problem (the database going away
 * mid-run) closes the run row with a run-level `error` and is rethrown.
 * Applications created before it stay; each one was committed together
 * with its status event, and a re-run will not duplicate them. If even
 * closing the row fails, the row stays in flight (see the migration).
 */
export async function runJobSearch(userId: string, deps: JobSearchDeps): Promise<SearchRunResult> {
  const triggeredBy = deps.triggeredBy ?? "manual";
  const timeoutMs = deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
  const run = await createSearchRun(userId, triggeredBy);

  const sourceResults: Record<string, SearchRunSourceResult> = {};
  const newApplicationIds: string[] = [];

  try {
    const preferences = await findSearchPreferences(userId);
    const titlePhrases = uniquePhrases(preferences?.titleInclude ?? []);
    const dataSources = uniquePhrases(preferences?.dataSources ?? []);

    if (preferences !== null && titlePhrases.length > 0 && dataSources.length > 0) {
      const matches = compileJobMatcher({
        titleInclude: titlePhrases,
        nearLocations: preferences.nearLocations,
        remoteOk: preferences.remoteOk,
      });

      const fetched = await Promise.all(
        dataSources.map((id) => {
          const source = deps.sources[id as DataSourceId];
          if (source === undefined) {
            return Promise.resolve<FetchOutcome>({
              jobs: [],
              error: `no adapter configured for data source "${id}"`,
            });
          }
          return fetchFromSource(source, titlePhrases, timeoutMs);
        }),
      );

      for (const [index, id] of dataSources.entries()) {
        const { jobs, error } = fetched[index];
        const result: SearchRunSourceResult = {
          foundCount: jobs.length,
          matchedCount: 0,
          newCount: 0,
          error,
        };
        sourceResults[id] = result;

        for (const job of jobs) {
          if (!matches(job)) continue;
          result.matchedCount += 1;

          const jobUrl = typeof job.jobUrl === "string" ? job.jobUrl.trim() : "";
          if (jobUrl === "") continue;

          const created = await createApplicationFromSearch({
            userId,
            company: job.company,
            role: job.title,
            jobUrl,
            rawNote: `Found by live search (${id}, search run ${run.id}).`,
          });
          if (created !== null) {
            result.newCount += 1;
            newApplicationIds.push(created.id);
          }
        }
      }
    }
  } catch (err) {
    await finishSearchRun(run.id, {
      sourceResults,
      newApplicationCount: newApplicationIds.length,
      error: truncate(`run failed: ${describeError(err)}`),
    }).catch(() => {});
    throw err;
  }

  const finished = await finishSearchRun(run.id, {
    sourceResults,
    newApplicationCount: newApplicationIds.length,
    error: null,
  });
  if (finished === null || finished.completedAt === null) {
    throw new Error(`search run ${run.id} was no longer open when it finished`);
  }

  return {
    runId: run.id,
    triggeredBy,
    startedAt: run.startedAt,
    completedAt: finished.completedAt,
    sources: sourceResults,
    newApplicationCount: newApplicationIds.length,
    newApplicationIds,
  };
}

/**
 * Searches one source once per title phrase and merges the results.
 * NEVER rejects: every failure becomes the returned `error`.
 *
 * ONE CALL PER PHRASE because JobSource.search takes a single `keyword`,
 * and for some sources that keyword is what keeps the result set small at
 * all: USAJOBS searches server-side, so a call with no keyword would page
 * through every open federal posting. The keyword is only a narrowing
 * hint. Adapters apply it loosely (Greenhouse/Lever match it anywhere in
 * the title OR description), and the local filter makes the actual match
 * decision. COST: board-per-request sources (Greenhouse, Lever) re-fetch
 * every configured board once per phrase. The fix for that is a
 * multi-keyword SearchCriteria in the adapters, like the reference app's
 * `keywords`, not engine-side knowledge of which adapter is which.
 *
 * Phrases run SEQUENTIALLY within a source, to be gentle on its rate
 * limit, and the FIRST failure stops further calls to it: a source that
 * just returned 429 or 401 will not do better on the next phrase.
 * Postings already fetched before a failure or timeout are kept (they are
 * real postings), so a failed source can still contribute matches.
 *
 * Postings are deduplicated across phrases by job URL (falling back to the
 * source's own externalId for URL-less ones), so a posting that two phrases
 * both returned counts once in foundCount.
 *
 * TIMEOUT. The whole source (all phrases) gets `timeoutMs`. A timed-out
 * adapter call cannot be cancelled through JobSource, so it keeps running
 * in the background. `abandoned` makes sure nothing it returns afterwards is
 * merged into this run, and its eventual rejection is swallowed rather than
 * surfacing as an unhandled rejection.
 */
async function fetchFromSource(
  source: JobSource,
  phrases: readonly string[],
  timeoutMs: number,
): Promise<FetchOutcome> {
  const collected = new Map<string, NormalizedJob>();
  let abandoned = false;

  const work = (async () => {
    for (const phrase of phrases) {
      const result = await source.search({ keyword: phrase });
      if (abandoned) return;
      if (result === null || typeof result !== "object" || !Array.isArray(result.jobs)) {
        throw new Error("adapter returned a result with no jobs array");
      }
      for (const job of result.jobs) {
        const key = dedupKey(job);
        if (!collected.has(key)) collected.set(key, job);
      }
    }
  })();
  work.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  try {
    const outcome = await Promise.race([work.then(() => "done" as const), timedOut]);
    abandoned = true;
    const jobs = [...collected.values()];
    if (outcome === "timeout") {
      return { jobs, error: `timed out after ${timeoutMs}ms` };
    }
    return { jobs, error: null };
  } catch (err) {
    abandoned = true;
    return { jobs: [...collected.values()], error: truncate(describeError(err)) };
  } finally {
    clearTimeout(timer);
  }
}

function dedupKey(job: NormalizedJob): string {
  const url = typeof job.jobUrl === "string" ? job.jobUrl.trim() : "";
  return url !== "" ? `url:${url}` : `ext:${job.externalId}`;
}

/** Trimmed, blank entries dropped, case-sensitive duplicates removed, order kept. */
function uniquePhrases(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * A short, human-readable reason. SourceError subclasses carry a stable
 * `kind` ("rate-limited", "auth-failed", ...), which goes first so a person
 * or a later UI can tell a retryable blip from a misconfiguration at a
 * glance. Adapter messages name the board or company and the HTTP status.
 * They never contain credentials (USAJOBS' key travels in a header, not
 * the URL).
 */
function describeError(err: unknown): string {
  if (err instanceof SourceError) return `${err.kind}: ${err.message}`;
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function truncate(text: string): string {
  return text.length <= MAX_ERROR_LENGTH ? text : `${text.slice(0, MAX_ERROR_LENGTH - 1)}…`;
}
