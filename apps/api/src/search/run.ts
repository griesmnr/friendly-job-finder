import type { DataSourceId } from "@friendly-job-finder/shared";
import {
  createApplicationFromSearch,
  createSearchRun,
  findSearchPreferences,
  finishSearchRun,
  saveJobScore,
  userExists,
} from "../db/queries.js";
import type { SearchRunSourceResult, SearchRunTrigger } from "../db/types.js";
import type { ScoreJobFn } from "../matching/scoring.js";
import { type ScoringClaims, ungatedScoringClaims } from "../matching/scoringClaims.js";
import { type JobSource, type NormalizedJob, SourceError } from "../sources/types.js";
import { compileJobMatcher } from "./filter.js";

/**
 * Live job search execution (ticket 615f83c, epic c8d2314): saved
 * preferences -> each selected source's adapter -> deterministic filter
 * (./filter.ts) -> dedup on job_url -> new 'backlog' applications, with one
 * search_runs row recording the outcome.
 *
 * EACH SOURCE WRITES AS SOON AS IT RESOLVES (ticket b9d0e1c). There is no
 * v1 scoring/ranking step that needs every source's complete result set in
 * hand before deciding write order (dashboard order is just each
 * application's own created_at), so a fast source's postings become
 * visible backlog applications the moment THAT source's fetch resolves,
 * not after every source (including a slow one, or one that burns its
 * whole timeout budget) has finished. See runJobSearch's own doc comment
 * for how this is done without disturbing the run's own completion
 * bookkeeping or any of 615f83c/e0a549a's error isolation.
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

/** At most this many per-posting insert failures are DESCRIBED per source
 * (failedCount still counts all of them), so one board full of bad
 * postings cannot bloat the search_runs row. */
const MAX_POSTING_ERRORS = 10;

/** The job URL stored with a posting error is only there to identify the
 * posting, and an over-long URL is itself one of the ways a posting fails
 * (see isPostingDataError). */
const MAX_POSTING_ERROR_URL_LENGTH = 200;

/**
 * ONE (scorer, resume) pair a search run scores every newly created
 * application against -- see JobSearchDeps.scoring below, which takes a
 * list of these (epic 2876bb5 child D, ticket de908d2).
 */
export interface ScoringTarget {
  /** Scores one job against THIS resume. Expected to already be bounded by
   * the shared concurrency limiter -- see JobSearchDeps.scoring. */
  scoreJob: ScoreJobFn;
  /** The resume `scoreJob` was built from; half of the (application,
   * resume) key the result is stored under. */
  resumeId: string;
}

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
  /**
   * Match-scoring trigger (ticket bde55f3, epic 9e55f38), THE RESUMES IT
   * SCORES AGAINST (ticket 2b94cb8), and -- as of epic 2876bb5 child D,
   * ticket de908d2 -- A LIST OF THEM rather than one.
   *
   * ONE ENTRY PER RESUME THE USER HAS CHECKED FOR SCORING (at most
   * MAX_SELECTED_RESUMES_FOR_SCORING = 3, epic decision 1 -- see
   * findSelectedResumeFilesForUser in src/db/queries.ts, which is where
   * the cap is actually applied). For each newly created application,
   * runOneSource below dispatches ONE independent scoring task PER ENTRY,
   * with the NormalizedJob already in memory, never re-fetched. `resumeId`
   * is the resume whose bytes that entry's scorer was built from (see
   * buildScoringTargets in ./scheduler.ts) and is half the key the result
   * is stored under: scores live in application_resume_scores, keyed by
   * (application_id, resume_id), so a score with no resume has nowhere to
   * go.
   *
   * SCORER AND RESUME ID TRAVEL TOGETHER, one object per pair, deliberately
   * -- not two parallel arrays, and not a single scorer plus a list of ids.
   * Both of those rejected shapes make "a scorer with no resume" (which
   * would spend a real Anthropic call and then have nothing to attribute
   * the answer to) or "a resume paired with the wrong resume's bytes"
   * (which would store a real score under the wrong resume) representable.
   * This shape makes both unrepresentable, which is the property ticket
   * 2b94cb8 established for the single-resume case and this ticket had to
   * preserve while turning it into a list.
   *
   * EMPTY OR OMITTED MEANS NO SCORING AT ALL, and both spellings are
   * supported on purpose. Omitting it is the "feature present but nothing
   * configured yet" default `sources` (default `{}`) and
   * src/resumes/analysis.ts's disabledResumeAnalyzer already use, which is
   * what every caller that does not think about scoring wants. An EMPTY
   * ARRAY is the shape production actually produces for a real, configured
   * scorer and a user with ZERO checked resumes -- every brand-new user
   * before their first resume is linked, and anyone who unchecks
   * everything. Both must dispatch nothing, make no API call, and not
   * error: see the `scoring` fallback in runJobSearch below, which
   * collapses the two into one empty list so there is no second code path
   * to get wrong.
   *
   * NEVER AWAITED by runOneSource below (see dispatchScoring): a real
   * Claude-backed scorer (dc340aa), or ef3d963's bounded-concurrency batch
   * runner wrapping it, can take real wall-clock time without the search
   * HTTP response waiting on it even a millisecond longer than it does
   * today. That holds per ENTRY as well as per application: the fan-out
   * dispatches 3 tasks where it used to dispatch 1 and awaits none of them.
   *
   * CONCURRENCY IS NOT THIS FILE'S JOB, and the fan-out does not change
   * that. Each entry's `scoreJob` is expected to already be wrapped in
   * ef3d963's shared, process-wide limiter (createBoundedScoreJob, see
   * ./scheduler.ts) -- the fan-out multiplies the number of calls queued
   * behind that ONE limiter by up to 3, which is exactly why they must all
   * draw from the same one and why this file must not add a second.
   */
  scoring?: readonly ScoringTarget[];
  /**
   * Shutdown-drain hook (ticket ecb327a). Called synchronously, once per
   * dispatchScoring() call below -- i.e. once per newly-created
   * application, same cadence as `scoreJob` above -- with THAT call's own
   * promise, covering BOTH steps dispatchScoring does (the `scoreJob(job)`
   * call itself and the `saveJobScore` write that follows it), so a
   * caller that wants to know when a scoring call has truly finished
   * (write included, not merely "the scorer answered") can observe that
   * without runOneSource ever awaiting it itself.
   *
   * Still fire-and-forget from THIS function's point of view: registering
   * the promise with this callback is a synchronous call, not an `await`,
   * so it changes nothing about dispatchScoring's existing "never slows
   * the search response down" guarantee. Optional, and unused by every
   * existing caller/test (default: nobody is told) -- only
   * src/search/scheduler.ts's createSearchScheduler passes one, to feed
   * app.close()'s onClose hook (see that file for why the hook needs this
   * at all: scoring outlives the search run that dispatched it, so
   * draining the run itself, which already happened before this ticket,
   * is not enough).
   */
  onScoringDispatched?: (task: Promise<void>) => void;
  /**
   * Pair-level duplicate-spend guard (ticket 50c8135). Optional, and
   * defaulted to ungatedScoringClaims (grant everything) because a search
   * run on its own cannot double-dispatch: it only ever scores an
   * application createApplicationFromSearch JUST created, which nothing
   * else can hold a claim on.
   *
   * It matters because something else DOES dispatch scoring now. The
   * re-score sweep (src/search/missingScores.ts) finds pairs with no score
   * row -- and a pair this run dispatched is exactly that until its own
   * write lands, which is routinely tens of seconds later, behind the
   * shared concurrency limiter, after this run has already finished. The
   * ONE shared ScoringClaims instance (src/search/scheduler.ts builds it
   * next to the limiter, for the same per-process reasons) is what makes
   * those two dispatchers mutually exclusive per pair. See
   * src/matching/scoringClaims.ts's header for the timeline.
   */
  scoringClaims?: ScoringClaims;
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
 *  3. Runs one independent PIPELINE PER SOURCE, all started together
 *     (ticket b9d0e1c; see runOneSource): fetch (exactly ONCE per source
 *     per run, with all of the user's title phrases -- ticket e0a549a; see
 *     fetchFromSource), filter, then create applications for that
 *     source's own matches -- all the way through -- as soon as THAT
 *     source's fetch resolves, instead of waiting for every source to
 *     fetch first (the old Phase 1/Phase 2 split: fetch everything, THEN
 *     write everything). A fast source's postings are visible backlog
 *     applications well before a slow source (or one that burns its whole
 *     timeout budget) finishes.
 *     - Still sequential WITHIN one source's own postings, in the order
 *       its adapter returned them.
 *     - An adapter that throws or exceeds its time budget becomes that
 *       source's `error`; the other sources' pipelines carry on
 *       regardless (epic decision: one flaky board never blocks the run).
 *       See fetchFromSource.
 *     - A posting with no job_url (missing, empty or whitespace) is skipped.
 *       KNOWN V1 LIMITATION: without a URL there is no dedup key. Creating it
 *       anyway would add a duplicate row on every re-run. Every current
 *       adapter already drops postings without a URL, so in practice this
 *       guards against future or misbehaving adapters.
 *     - NUL characters (U+0000) are stripped from company, role and job_url
 *       before the insert. See stripNul.
 *     - A posting whose exact job_url this user already has is skipped by the
 *       database itself (createApplicationFromSearch's ON CONFLICT on the
 *       unique per-user job_url index). That includes rows the user tracked
 *       by hand or imported, and rows created earlier in this same run --
 *       INCLUDING one just created by a different source's pipeline that
 *       happened to resolve first. Before this ticket, a posting two
 *       sources both returned always went to whichever source the user had
 *       selected first (write order was fixed, independent of fetch
 *       speed); now that each source writes the moment IT resolves, which
 *       source wins is a genuine race, broken by this same ON CONFLICT,
 *       not by list order. Exact URL equality only; fuzzy/cross-board
 *       dedup is deferred (epic c8d2314).
 *     - A posting the database REJECTS AS DATA (see isPostingDataError) is
 *       that posting's problem only: it is counted in its source's
 *       failedCount, described in postingErrors, and that source's
 *       pipeline carries on with its next posting. Epic c8d2314's promise
 *       is that one bad source never blocks the rest of a run, and a
 *       single bad posting must not do what a whole bad source cannot.
 *  4. Waits for EVERY source's pipeline to settle (Promise.allSettled, not
 *     Promise.all) before doing anything else, even if one of them threw a
 *     run-level error (see below) -- so no source's sourceResults entry is
 *     ever read half-written, and nothing is still writing to the
 *     database in the background after this function has returned to its
 *     caller.
 *  5. Closes the run row with the per-source results and the total.
 *     finishSearchRun sanitizes every string on the way into jsonb (see
 *     toJsonbSafeText in src/db/queries.ts), so no text an adapter or the
 *     database handed us can make this last write fail and leave the run
 *     "in flight" forever.
 *
 * A failure that is NOT one posting's or one source's problem (the
 * database going away mid-run, a bug in our own SQL, the user being deleted
 * mid-run: see SearchRunUserGoneError) stops THAT source's own pipeline at
 * once (rethrown out of runOneSource, same as before this ticket), but,
 * because every pipeline runs independently, does not reach into any OTHER
 * source's pipeline's RESULTS OR WRITES: a bug specific to one posting's
 * value in one source no longer costs a different, unrelated source its
 * own perfectly good postings (ticket b9d0e1c; before this ticket it
 * could, purely as a side effect of writes being sequential across
 * sources in list order -- see the "driver-level failure" test for the
 * before/after).
 *
 * It DOES now reach into every other still-running pipeline's FETCH, but
 * only as an early-ABORT signal (ticket 77d1205): see runAbortController
 * where the per-source pipelines are set up below, and fetchFromSource's
 * own doc comment. A sibling source whose adapter already honors
 * SearchOptions.signal stops fetching at once instead of running on to its
 * own timeout budget. For the user-deleted case this is well-founded: the
 * user row is gone, so every sibling's next insert fails the same FK
 * violation, and there is nothing left for it to usefully fetch. For any
 * OTHER run-level error the abort is only an optimization that stops wasted
 * fetch time sooner: nothing guarantees a sibling's own insert would fail
 * the same way (a one-off error on one source need not repeat for another),
 * and the abort never stops a sibling from writing postings it has already
 * fetched. This changes WHEN a sibling's
 * fetch stops, never WHAT is credited to it: a sibling that had already
 * finished fetching (or finishes fast enough to race ahead of the abort)
 * keeps its own results and writes exactly as before -- e.g. the
 * "driver-level failure" test's lever posting is still created, because
 * lever's one-shot fake fetch resolves before greenhouse's throw has
 * anything to abort.
 *
 * Once every pipeline has settled, if any of them threw, one such error
 * (the first in the user's own source order, for determinism if more than
 * one source hit the same outage, e.g. the database really going away)
 * closes the run row with a run-level `error` and is rethrown: when the
 * database cannot take writes, carrying on would only record the same
 * failure against every remaining posting. Applications created before it
 * stay (whether by the same source, earlier in its own loop, or by another
 * source's pipeline that had already finished or was running
 * concurrently); each one was committed together with its status event,
 * and a re-run will not duplicate them. If even closing the row fails, the
 * row stays in flight (see the migration).
 *
 * SOURCE_RESULTS REPORTING FOR AN ABORTED SIBLING (ticket 77d1205,
 * decision call -- see the ticket for the alternatives considered): a
 * sibling cut short this way gets NO new category of its own in
 * `sourceResults`. It is recorded exactly the way fetchFromSource already
 * reports any cut-short fetch -- as that source's own `error` (a
 * SearchAbortedError/partialFailure description from an adapter that
 * returned partial results when told to stop, or nothing different at all
 * from an adapter that does not look at the signal at all). CORRECTION
 * (ticket 79ac115): that last case used to mean "abandoned once ITS OWN
 * timeout, unaffected by the abort, elapses" -- true when this paragraph
 * was written, but no longer: a non-cooperating adapter (Ashby, Greenhouse,
 * Lever, Recruitee, Workable) is now abandoned within one grace period of
 * the sibling's abort via fetchFromSource's own `runAborted` race arm, not
 * necessarily waiting out its full per-source timeout. The reporting
 * decision this paragraph describes is unaffected either way: a cut-short
 * fetch, however it was cut short, is still just that source's own `error`,
 * with no new category. No new
 * "cancelled-due-to-run-abort" field was added, for two reasons: (1) the
 * run row this closes with already carries the real, authoritative reason
 * the WHOLE run failed in its own top-level `error` (e.g.
 * SearchRunUserGoneError's message) -- a person reading search_runs learns
 * why the run failed from that field, not from puzzling over one more
 * failed-looking source among several; (2) threading a synthetic
 * distinction through FetchOutcome/SearchRunSourceResult would cost real
 * plumbing for a run that is, in every case that reaches this path,
 * already being reported as failed. If a later ticket needs the dashboard
 * to say "cancelled" instead of "timed out" for a specific sibling, that is
 * new, separately-scoped UI/reporting work, not implied by this one.
 */
export async function runJobSearch(userId: string, deps: JobSearchDeps): Promise<SearchRunResult> {
  const triggeredBy = deps.triggeredBy ?? "manual";
  const timeoutMs = deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
  // Omitted and empty collapse to the same thing -- one empty list, no
  // second "is scoring configured" code path. See JobSearchDeps.scoring.
  const scoring = deps.scoring ?? [];
  const onScoringDispatched = deps.onScoringDispatched;
  // Ticket 50c8135. Omitted means "nothing else dispatches scoring in this
  // process", which is true of every caller but src/search/scheduler.ts --
  // see JobSearchDeps.scoringClaims and ungatedScoringClaims.
  const scoringClaims = deps.scoringClaims ?? ungatedScoringClaims;
  let run: Awaited<ReturnType<typeof createSearchRun>>;
  try {
    run = await createSearchRun(userId, triggeredBy);
  } catch (err) {
    // ticket 2a1b1d2: a THIRD discovery point for "the user is gone" (see
    // SearchRunUserGoneError's own doc comment below), earlier than either
    // of the other two -- triggered for a user who was ALREADY deleted
    // before this call, as opposed to deleted mid-run. The INSERT itself
    // violates search_runs.user_id's FK constraint (23503, same SQLSTATE
    // isUserGoneError already classifies for the later posting-insert
    // case), so this never even gets a run row to record anything on:
    // nothing is open yet for the catch block below (or anything else in
    // this function) to close. Classified here, before any source is ever
    // reached, so this gets the same "expected, log at info, free the slot
    // cleanly" treatment as every other user-gone variant, instead of
    // falling through to the generic warn-level catch-all.
    if (isUserGoneError(err)) {
      throw new SearchRunUserGoneError(userId, null);
    }
    throw err;
  }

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
        expandNearbyCities: preferences.expandNearbyCities,
        // ticket 4b7070d, epic 550f649: null (the column's default) is a
        // no-op in compileJobMatcher, same as every other optional field
        // here.
        minAnnualSalaryUsd: preferences.minAnnualSalaryUsd,
      });

      // One pipeline per source (ticket b9d0e1c): fetch, filter, then
      // create applications for THIS source's own matches, start to
      // finish, independently of every other source's pipeline. See the
      // runJobSearch doc comment above for why Promise.allSettled, not
      // Promise.all: every pipeline is left to run to completion even if
      // another one throws, so sourceResults is never read while a
      // pipeline is still mid-flight, and nothing keeps writing to the
      // database in the background after this function has returned.
      // Shared across every source's pipeline (ticket 77d1205): aborted the
      // moment ANY pipeline hits a RUN-LEVEL error (see the two throw sites
      // below), so every OTHER still-fetching source's adapter call gets
      // told to give up at once instead of running to its own per-source
      // timeout budget (up to DEFAULT_SOURCE_TIMEOUT_MS). Each source's own
      // combined signal (see fetchFromSource) is this signal ANDed with
      // that source's own per-source timeout controller, via
      // AbortSignal.any -- the same pattern each adapter already uses
      // (f62d62a) to merge the engine's timeout signal with its own
      // internal per-request one. A per-posting or per-source-isolated
      // failure (a bad posting, an adapter throwing, an adapter timing out)
      // NEVER reaches this controller: fetchFromSource never throws (every
      // adapter failure becomes that source's own `error`), so the only
      // code that can call .abort() here is the run-level rethrow below.
      const runAbortController = new AbortController();

      const runOneSource = async (id: string): Promise<void> => {
        const source = deps.sources[id as DataSourceId];
        const { jobs, error } =
          source === undefined
            ? ({ jobs: [], error: `no adapter configured for data source "${id}"` } as FetchOutcome)
            : await fetchFromSource(source, titlePhrases, timeoutMs, runAbortController.signal);

        const matched = jobs.filter((job) => matches(job));
        const result: SearchRunSourceResult = {
          foundCount: jobs.length,
          matchedCount: matched.length,
          newCount: 0,
          failedCount: 0,
          postingErrors: [],
          error,
        };
        // Set as soon as this source's own fetch+filter is done, before
        // any write: a later run-level failure in a DIFFERENT source's
        // pipeline must still find this source's fetch outcome on record
        // (same guarantee Phase 1 used to give, now per-pipeline).
        sourceResults[id] = result;

        for (const job of matched) {
          const jobUrl = typeof job.jobUrl === "string" ? stripNul(job.jobUrl).trim() : "";
          if (jobUrl === "") continue;

          let created: Awaited<ReturnType<typeof createApplicationFromSearch>>;
          try {
            created = await createApplicationFromSearch({
              userId,
              company: typeof job.company === "string" ? stripNul(job.company) : job.company,
              role: typeof job.title === "string" ? stripNul(job.title) : job.title,
              jobUrl,
              rawNote: `Found by live search (${id}, search run ${run.id}).`,
              // Ticket 50c8135: the posting's scoring inputs, kept so this
              // application can be re-scored later against a resume the
              // user checks after today. Handed over as the adapter
              // produced them -- createApplicationFromSearch sanitizes
              // them itself (nullableSnapshotText), unlike company/role
              // above, whose stripNul is applied here because `role` and
              // `company` are also the values the application row shows
              // the user.
              posting: {
                description: job.description,
                location: job.location,
                locationType: job.locationType,
                payType: job.payType,
                commitment: job.commitment,
                // Ticket 13990ad: the one field that was being dropped on
                // the floor here, silently making ApplyBot's §4.4
                // posting-relative salary answers unreachable. Handed
                // over as the adapter produced it -- createApplicationFromSearch
                // (via insertPostingSnapshot) stores min/max/currency and
                // leaves `interval` alone, same as every other field above.
                salaryRange: job.salaryRange,
              },
            });
          } catch (err) {
            if (isUserGoneError(err)) {
              // Run-level: every other source's pipeline is about to try
              // (and fail) the exact same insert the moment it gets there,
              // so there is no reason to let any of them keep fetching
              // first. See runAbortController's own comment above for why
              // this is the only place (besides the rethrow just below)
              // that ever calls .abort() on it.
              runAbortController.abort(
                new Error(
                  `search run ${run.id}: a sibling source's pipeline hit a run-level error`,
                ),
              );
              throw new SearchRunUserGoneError(userId, run.id);
            }
            if (!isPostingDataError(err)) {
              // Also run-level (e.g. the database connection itself is
              // gone, or a bug in our own SQL). Unlike the user-gone case
              // above, nothing guarantees that a sibling's own insert would
              // fail with this same error, so this abort is an optimization
              // only: it stops siblings still FETCHING early, saving their
              // wasted adapter time, and the run is failed and rethrown
              // either way. It does not stop a sibling's pipeline from
              // writing postings it has already fetched.
              runAbortController.abort(
                new Error(
                  `search run ${run.id}: a sibling source's pipeline hit a run-level error`,
                ),
              );
              throw err;
            }
            result.failedCount += 1;
            if (result.postingErrors.length < MAX_POSTING_ERRORS) {
              result.postingErrors.push({
                jobUrl: truncate(jobUrl, MAX_POSTING_ERROR_URL_LENGTH),
                error: truncate(describeError(err)),
              });
            }
            continue;
          }
          if (created !== null) {
            result.newCount += 1;
            newApplicationIds.push(created.id);
            // Ticket bde55f3: fire scoring for this application using the
            // `job` object already in memory -- NOT re-fetched -- the
            // moment it exists. Never awaited: see dispatchScoring's own
            // doc comment for why this can never slow down the response
            // this function eventually returns. `onScoringDispatched` is
            // handed the same promise synchronously (ticket ecb327a) --
            // that is a plain function call, not an `await`, so it changes
            // nothing about the "never awaited" guarantee above; it only
            // lets a caller (src/search/scheduler.ts) know this call
            // exists, to drain it on shutdown.
            //
            // ONE INDEPENDENT TASK PER CHECKED RESUME (epic 2876bb5
            // child D): the fan-out this ticket exists for. Nothing is
            // dispatched at all when `scoring` is empty -- omitted deps,
            // or a real scorer for a user with zero checked resumes
            // (ticket 2b94cb8: with no resume to score against there is no
            // pair to store a score under, so calling a scorer could only
            // spend a real API call and throw the answer away).
            //
            // PER PAIR, NOT PER APPLICATION, and that is the choice that
            // makes both of this ticket's hard requirements work. Each
            // pair gets its own dispatchScoring promise, so (a) each is
            // registered with `onScoringDispatched` individually and is
            // therefore individually drained by the shutdown hook in
            // ./scheduler.ts -- a SIGTERM cannot abandon resume 2 and 3
            // while believing it drained "the application" -- and (b) all
            // three queue against the SAME shared limiter independently,
            // so one slow resume never holds the other two back and one
            // failing resume never costs its siblings their scores. The
            // alternative (one task looping over the resumes) would
            // serialise the fan-out behind its own slowest member and make
            // partial completion invisible to the drain.
            for (const target of scoring) {
              const scoringTask = dispatchScoring(
                created.id,
                target.resumeId,
                job,
                target.scoreJob,
                scoringClaims,
              );
              onScoringDispatched?.(scoringTask);
            }
          }
        }
      };

      const settled = await Promise.allSettled(dataSources.map((id) => runOneSource(id)));
      // The first rejection in the user's own source order (not
      // chronological order), so the reported/rethrown error is
      // deterministic even if more than one source's pipeline hit the
      // same run-level failure (e.g. the database really going away).
      const failure = settled.find(
        (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
      );
      if (failure !== undefined) throw failure.reason;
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
    // finishSearchRun's UPDATE found no open row to close. `run` got a
    // fresh id above with completed_at NULL, and this call and the one in
    // the catch block above are the only two closes anywhere in this
    // function, on two mutually exclusive paths (this one only runs when
    // that `try` did NOT throw) -- so the row was not simply already
    // closed by this same function. Something else closed it, or deleted
    // it, out from under this still-in-flight run.
    //
    // UNDER TODAY'S SCHEMA, the only thing that does that is the user
    // being deleted (search_runs.user_id is ON DELETE CASCADE, and nothing
    // else references search_runs or writes to completed_at -- see
    // SearchRunUserGoneError's own doc comment below for the two
    // discovery points this covers). But that is a fact about today's
    // code, not a logical guarantee this function can rely on forever: the
    // search-runs migration's own comment explicitly floats treating "a
    // very old NULL completed_at" as a cleanup heuristic, which invites a
    // future operator UPDATE/DELETE or a stale-run sweeper that closes a
    // merely-slow run (sources have a 180s timeout budget) for a reason
    // that has nothing to do with the user. Inferring "the user is gone"
    // from this symptom alone would silently mislabel that case too (opus
    // review, ticket 01b6a85 follow-up fix).
    //
    // So this VERIFIES it instead of inferring it: a direct, current-state
    // query (userExists), not a deduction from a side effect. Only when
    // the user is confirmed actually gone is this SearchRunUserGoneError
    // (which the scheduler already special-cases: log at info, never a
    // crash, free the per-user slot -- no scheduler.ts change needed). If
    // the user still exists, this is an unexpected condition worth
    // investigating -- something else closed or removed the row -- so it
    // stays the old generic error, logged at warn like any other
    // unclassified run-level failure.
    if (!(await userExists(userId))) {
      throw new SearchRunUserGoneError(userId, run.id);
    }
    throw new Error(`search run ${run.id} was no longer open when it finished`);
  }

  return {
    runId: run.id,
    triggeredBy,
    startedAt: run.startedAt,
    completedAt: finished.completedAt,
    // What was actually stored (sanitized), not the in-memory draft.
    sources: finished.sourceResults,
    newApplicationCount: newApplicationIds.length,
    newApplicationIds,
  };
}

/**
 * Searches one source ONCE with every title phrase, and returns what it found.
 * NEVER rejects: every failure becomes the returned `error`.
 *
 * ONE CALL PER SOURCE PER RUN (ticket e0a549a). All phrases go to the
 * adapter together as `keywords` ("ANY of these"), and each adapter decides
 * how to honor that (see SearchCriteria.keywords in sources/types.ts).
 * Board-per-request sources (Greenhouse, Lever, Ashby, Recruitee, Workable)
 * fetch each board once, and detail-fan-out sources (SmartRecruiters,
 * Rippling) fetch each posting's detail once, instead of once per phrase:
 * before this, N phrases meant N identical full fan-outs against ONE time
 * budget, so SmartRecruiters timed out for anyone with 2+ saved titles.
 * USAJOBS, which can only search one phrase per request, loops over the
 * phrases inside its own call. The keywords are only a narrowing hint:
 * adapters apply them loosely (any phrase as a substring of the title OR
 * description), and the local filter makes the actual match decision.
 *
 * PARTIAL RESULTS. An adapter that gets part of the way and then fails can
 * return its postings with a `partialFailure` (USAJOBS does this when a
 * later page or phrase fails, or when it is aborted; see TIMEOUT). Those postings are kept, since they are real, and the
 * failure becomes this source's `error`, so a source that did not finish
 * still shows as failed.
 *
 * Postings are deduplicated by job URL (falling back to the source's own
 * externalId for URL-less ones), so a posting an adapter returns twice
 * counts once in foundCount.
 *
 * TIMEOUT: ONE BUDGET, SHARED WITH THE ADAPTER (review fix, ticket
 * e0a549a). The call gets `timeoutMs` in total, in two parts:
 *
 *  1. At `timeoutMs - grace` (grace = abortGraceMs(timeoutMs)) the call's
 *     AbortSignal (SearchOptions.signal) fires. An adapter that honors it
 *     (USAJOBS) stops making requests at once and returns what it already
 *     fetched, with a `partialFailure`.
 *  2. The engine waits for that return until `timeoutMs`. If it arrives,
 *     its postings are KEPT and the source's error is "timed out after
 *     {timeoutMs}ms (partial results kept)", so a source that did not
 *     finish still shows as failed. Before this fix the whole call was
 *     abandoned at the timeout and `collected` stayed empty, discarding
 *     every phrase USAJOBS had already fetched (the old one-call-per-phrase
 *     engine kept them, because each phrase was its own call).
 *
 * The adapter's deadline is derived from the engine's, not a second
 * independent timeout, so the two cannot disagree, and the source still
 * never takes longer than `timeoutMs`.
 *
 * An adapter that ignores the signal (or does not return by `timeoutMs`)
 * is abandoned, as before: `abandoned` makes sure nothing it returns
 * afterwards is merged into this run, its eventual rejection is swallowed
 * rather than surfacing as an unhandled rejection, and it contributes no
 * postings.
 *
 * RUN-LEVEL ABORT (ticket 77d1205). `runSignal` is runJobSearch's shared
 * controller's signal, aborted the instant any OTHER source's pipeline hits
 * a run-level error (SearchRunUserGoneError, or a rethrown non-posting-data
 * error -- see runOneSource). The signal actually handed to the adapter is
 * `AbortSignal.any([runSignal, controller.signal])`, so an adapter that
 * already honors SearchOptions.signal (USAJOBS, SmartRecruiters, Rippling)
 * reacts to EITHER this source's own timeout or a sibling's run-level
 * failure the same way, with no adapter-side change needed. If `runSignal`
 * fires well before this source's own timeout would have, this returns
 * well short of `timeoutMs` for a COOPERATING adapter.
 *
 * CORRECTION (ticket 79ac115, opus review of 77d1205, re-corrected after a
 * second opus review of this ticket's own first attempt): the previous
 * version of this paragraph said the race below "resolves via `settled`"
 * for a cooperating adapter reacting to a sibling's abort. That stopped
 * being accurate the moment the three-way race (below) added `runAborted`
 * as a race arm settled directly off `runSignal`: a plain synchronous event
 * listener always wins a race against `settled` (which needs the adapter's
 * own promise chain to unwind through at least one more microtask), even
 * when the adapter is about to resolve on that very same tick. So for a
 * cooperating adapter too, the FIRST race now resolves via `runAborted`,
 * not `settled` -- it is `settled` that this function then races a SECOND
 * time, against `after(grace)`, to give that adapter's own promise a
 * chance to catch up within the grace window. Whether it does determines
 * which message gets reported (see the `runAbortedEarly` branch below): a
 * cooperating adapter that settles within that window gets to speak for
 * itself (its own result, its own partialFailure message, or its own
 * rejection message) rather than
 * being overwritten by the generic sibling-abort message, which is
 * reserved for a source that never responds within the grace window at
 * all. That paragraph's last sentence used to end "An adapter that does NOT
 * look at the signal is
 * unaffected either way, exactly as before: it is abandoned at its own
 * timeout, same as if no sibling had failed." That was true when written,
 * but 77d1205's own ticket text had WRONGLY assumed every adapter already
 * read `SearchOptions.signal` (f62d62a actually only wired USAJOBS,
 * SmartRecruiters and Rippling -- see f62d62a/e0a549a). Ashby, Greenhouse,
 * Lever, Recruitee and Workable's `search(criteria)` methods don't even
 * HAVE a second parameter, so for those five a sibling's run-level abort
 * did nothing at all: this function kept waiting on `after(timeoutMs -
 * grace)`, the full per-source budget, exactly as if no sibling had failed.
 *
 * `runAborted` below closes that gap WITHOUT touching any adapter: it's a
 * third arm in the race, settled directly off `runSignal` (not the
 * adapter's own promise), so this function stops WAITING on a
 * non-cooperating adapter's call the instant a sibling fails, reusing the
 * exact same grace-then-abandon mechanism `after(timeoutMs - grace)`
 * already uses at its own timeout (see the two-stage race in the body
 * below) -- the same mechanism the ticket's own reviewer suggested as the
 * cheaper alternative to threading AbortSignal.any through five separate
 * adapter files.
 *
 * APPROACH CHOSEN: engine-level ("stop waiting"), not adapter-level
 * ("thread the signal through all five"). Adapter-level cancellation would
 * also cancel the five adapters' underlying HTTP requests at the network
 * level, which this approach does NOT do -- a non-cooperating adapter's
 * `fetch` call, if one is in flight, keeps running in the background after
 * this function has already returned, wasting that one connection until it
 * resolves or its own request-level timeout fires inside the adapter. That
 * is a real, deliberately accepted cost, not an oversight: it is a wasted
 * socket, never a wasted USER-FACING WAIT, because `abandoned` (below)
 * already guarantees nothing that stray request eventually returns is ever
 * merged into this run, and `work.catch(() => {})` already swallows its
 * eventual settlement so it can never surface as an unhandled rejection --
 * exactly the same two guarantees this function already relies on for an
 * adapter abandoned at its OWN timeout, which has the identical
 * keep-running-in-the-background property today and always has. Weighed
 * against that one-line cost: adapter-level cancellation would have meant
 * five separate, repetitive edits (one per adapter file, each already
 * hundreds of lines) to the exact same `AbortSignal.any([...])`-at-every-
 * request pattern f62d62a established, five times the surface for a
 * mistake, and five times the adversarial-review burden, to fix a problem
 * that is entirely about the ENGINE's own wait loop, not about any
 * adapter's request logic. Given the choice the ticket asks for, this is
 * the lower-risk one: one function changed, no adapter touched, the exact
 * mechanism already proven correct (and already reviewed) for the
 * own-timeout case reused verbatim for the run-level case.
 */
async function fetchFromSource(
  source: JobSource,
  phrases: readonly string[],
  timeoutMs: number,
  runSignal: AbortSignal,
): Promise<FetchOutcome> {
  const collected = new Map<string, NormalizedJob>();
  let partialFailure: unknown;
  let abandoned = false;
  const controller = new AbortController();
  const signal = AbortSignal.any([runSignal, controller.signal]);

  const work = (async () => {
    const result = await source.search({ keywords: [...phrases] }, { signal });
    if (abandoned) return;
    if (result === null || typeof result !== "object" || !Array.isArray(result.jobs)) {
      throw new Error("adapter returned a result with no jobs array");
    }
    for (const job of result.jobs) {
      const key = dedupKey(job);
      if (!collected.has(key)) collected.set(key, job);
    }
    partialFailure = result.partialFailure;
  })();
  work.catch(() => {});

  const grace = abortGraceMs(timeoutMs);
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number) =>
    new Promise<"timeout">((resolve) => {
      timers.push(setTimeout(() => resolve("timeout"), ms));
    });
  // Settles when the work does, either way; never rejects.
  const settled = work.then(
    () => "done" as const,
    () => "failed" as const,
  );

  // ticket 79ac115: a third race arm, settled directly off `runSignal`
  // itself (never off the adapter's own promise), so this stops WAITING
  // the instant a SIBLING source's pipeline hits a run-level error --
  // regardless of whether THIS source's adapter reads `SearchOptions.signal`
  // at all. See fetchFromSource's own doc comment above for why this,
  // and not threading the signal through Ashby/Greenhouse/Lever/
  // Recruitee/Workable individually, was chosen.
  //
  // A plain event listener, not a timer: it settles on the same tick
  // `runSignal` fires (or synchronously-already, via the `.aborted` check
  // below, for a sibling that failed before this source's own call even
  // started racing) -- never later than that, so it can only ever make
  // this function return SOONER than it otherwise would, never later.
  // Removed in the `finally` below once this function is done with it,
  // since `runSignal` outlives any single source's own fetchFromSource
  // call (it's shared across the whole run) and must not accumulate one
  // leaked listener per source call.
  let onRunAbort: (() => void) | undefined;
  const runAborted = new Promise<"run-aborted">((resolve) => {
    if (runSignal.aborted) {
      resolve("run-aborted");
      return;
    }
    onRunAbort = () => resolve("run-aborted");
    runSignal.addEventListener("abort", onRunAbort, { once: true });
  });

  try {
    let outcome = await Promise.race([settled, after(timeoutMs - grace), runAborted]);
    let timedOut = false;
    // ticket 79ac115: `runAbortedEarly` is set ONLY on the run-abort path
    // (a sibling's run-level abort). This source's own timeout sets the
    // separate `timedOut` flag above instead, so these are two distinct
    // booleans, never one flag that is true for either reason. Both paths
    // reuse the identical grace-then-abandon shape below; the reported
    // `error` (further down) is what distinguishes them.
    let runAbortedEarly = false;
    if (outcome === "run-aborted") {
      runAbortedEarly = true;
      // Also tells a COOPERATING adapter's own per-request controller to
      // give up (redundant with `signal` already including `runSignal`
      // via AbortSignal.any, but harmless) -- a non-cooperating adapter
      // simply never looks at this, which is exactly the case this fix
      // exists for; see the doc comment above on what that costs (a
      // wasted background request, never a wasted wait).
      controller.abort(new Error("a sibling source's pipeline hit a run-level error"));
      outcome = await Promise.race([settled, after(grace)]);
    } else if (outcome === "timeout") {
      timedOut = true;
      controller.abort(new Error(`source time budget of ${timeoutMs}ms is nearly spent`));
      outcome = await Promise.race([settled, after(grace)]);
    }
    abandoned = true;
    const jobs = [...collected.values()];

    if (runAbortedEarly) {
      if (outcome === "failed") {
        // Settled within the grace window by REJECTING, not resolving --
        // still an answer, not a non-response. A cooperating adapter
        // (USAJOBS is the real case: `if (pagesFetched === 0) throw
        // failure;` when its own signal is aborted before the first page
        // completes, which is the common shape when a SIBLING's run-level
        // abort fires early) gets to report ITS OWN failure here, exactly
        // like the plain (non-abort) fallthrough further below already
        // does for `outcome === "failed"` -- per 77d1205's reporting
        // decision, same as the `outcome === "done"` case just below.
        // Must come before the `outcome !== "done"` check: a rejection is
        // not "done", but it is just as much a response as a resolve is,
        // and must not be lumped in with "never responded at all".
        return { jobs, error: truncate(describeError(await work.catch((err: unknown) => err))) };
      }
      if (outcome !== "done") {
        // Genuinely never responded within the grace window -- the only
        // case the generic message is for. A cooperating adapter that DID
        // respond, by resolving (below) or by rejecting (above), gets to
        // speak for itself instead.
        return {
          jobs: [],
          error: "stopped early: a sibling source's pipeline hit a run-level error",
        };
      }
      // Settled inside the grace window after all -- e.g. a cooperating
      // adapter (USAJOBS/SmartRecruiters/Rippling) that reacted to the
      // same signal. `runAborted` (a synchronous event listener) always
      // wins the first race against `settled` (which needs the adapter's
      // own promise chain to unwind), even for a cooperating adapter that
      // is about to resolve on the very same tick -- so landing here is
      // the common case for a cooperating adapter, not a rare one. Defer
      // to whatever the adapter itself already reports, exactly as if this
      // ticket's `runAborted` race arm had never preempted `settled`:
      // a clean success when there's no partialFailure, or the adapter's
      // OWN partialFailure message otherwise (same as the plain fallthrough
      // further below uses) -- per 77d1205's own reporting decision, which
      // this run-abort arm must not contradict by overwriting a cooperating
      // adapter's specific message with the generic sibling-abort one.
      if (partialFailure === undefined || partialFailure === null) return { jobs, error: null };
      return { jobs, error: truncate(describeError(partialFailure)) };
    }
    if (timedOut) {
      if (outcome !== "done") return { jobs: [], error: `timed out after ${timeoutMs}ms` };
      // Returned a COMPLETE result inside the grace window, i.e. within
      // timeoutMs after all: a success like any other.
      if (partialFailure === undefined || partialFailure === null) return { jobs, error: null };
      // Returned what it had after the abort: keep it. Not finishing in
      // time is still this source's error.
      return {
        jobs,
        error:
          jobs.length > 0
            ? `timed out after ${timeoutMs}ms (partial results kept)`
            : `timed out after ${timeoutMs}ms`,
      };
    }
    if (outcome === "failed") {
      return { jobs, error: truncate(describeError(await work.catch((err: unknown) => err))) };
    }
    if (partialFailure !== undefined && partialFailure !== null) {
      return { jobs, error: truncate(describeError(partialFailure)) };
    }
    return { jobs, error: null };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    // ticket 79ac115: `runSignal` is shared across every source's pipeline
    // for the whole run (see runAbortController in runJobSearch above),
    // not scoped to this one call -- an attached-but-never-fired listener
    // left behind here would accumulate one per source call for the rest
    // of the run's lifetime. `{ once: true }` already detaches it once
    // fired; this detaches it in the (far more common) case it never does.
    if (onRunAbort !== undefined) runSignal.removeEventListener("abort", onRunAbort);
  }
}

/** Longest the engine waits, after aborting a source's call, for it to
 * return its partial results. Comes out of the source's budget, it is not
 * added to it. */
const MAX_ABORT_GRACE_MS = 5_000;

/** The grace period for a given budget: a tenth of it, capped at
 * MAX_ABORT_GRACE_MS (5s of the default 180s budget; 35ms of a 350ms one).
 * Honoring the abort only means not starting the next request and
 * returning what is in memory (the in-flight request is cancelled too), so
 * this is generous. */
function abortGraceMs(timeoutMs: number): number {
  return Math.min(MAX_ABORT_GRACE_MS, Math.floor(timeoutMs / 10));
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

/**
 * Caps `text` at `max` UTF-16 code units, ellipsis included. Never cuts a
 * surrogate pair (an emoji or any other character outside the BMP) in
 * half: if the cut would leave a lone high surrogate at the end, that
 * whole character is dropped too. A lone surrogate is not valid Unicode,
 * and Postgres jsonb rejects the "\ud83d" escape JSON.stringify writes for
 * it ("invalid input syntax for type json"), which used to fail the run's
 * final save (finishSearchRun also repairs any lone surrogate that arrives
 * some other way; this keeps a truncated string from carrying a U+FFFD).
 */
export function truncate(text: string, max = MAX_ERROR_LENGTH): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * Strips NUL (U+0000), the one character Postgres `text` cannot store
 * (SQLSTATE 22021, "invalid byte sequence for encoding UTF8: 0x00").
 * Upstream JSON can carry it raw (a JSON "\u0000" escape decodes to it, and
 * no HTML decoding step runs on titles that would drop it).
 *
 * WHY SANITIZE AS WELL AS ISOLATE. Isolation alone (isPostingDataError)
 * would keep the run alive but still LOSE the posting, and the posting is
 * real: a stray invisible byte is no reason to never show it to the user.
 * Removing NUL changes nothing a person can see. Only NUL is stripped: every
 * other control character is storable, and the preferences route's
 * stricter CONTROL_CHARACTER_PATTERN rejects USER input, which is a
 * different job from accepting someone else's postings.
 *
 * WHY HERE AND NOT IN EACH ADAPTER. This is the one place every adapter's
 * output passes on its way into the database, so a future adapter cannot
 * forget it. Applied before the job_url trim, so the stored URL and the
 * dedup key are the same string.
 */
function stripNul(text: string): string {
  return text.includes("\u0000") ? text.replaceAll("\u0000", "") : text;
}

/**
 * Fires scoring for ONE (just-created application, checked resume) PAIR
 * (ticket bde55f3, epic 9e55f38; one call per pair rather than per
 * application since epic 2876bb5 child D) and persists whatever `scoreJob`
 * resolves with. Called fire-and-forget (never `await`ed) from runOneSource
 * above -- its returned promise is, at most, handed synchronously to
 * `onScoringDispatched` (ticket ecb327a) for shutdown-draining purposes
 * only, never awaited there either -- the ONE deliberate choice bde55f3
 * made so that a real, Claude-backed `scoreJob` (dc340aa) wrapped in
 * ef3d963's bounded-concurrency batch runner can take real wall-clock time
 * without the search HTTP response waiting on it even a millisecond longer
 * than it does today. `job` is the NormalizedJob already in memory at the
 * call site -- never re-fetched from the database or a source adapter, and
 * shared by all of an application's pairs rather than re-read per resume.
 *
 * NEVER THROWS, NEVER REJECTS: this runs detached from the request that
 * triggered it, with no caller left to catch anything by the time it
 * settles, so an unhandled rejection here would otherwise crash the
 * process. `scoreJob` is also untrusted injected code (today,
 * disabledScoreJob; later, a real implementation) that this function does
 * not assume is well-behaved. A failure -- scoreJob rejecting, or the
 * write itself failing (e.g. the application or the resume was deleted in
 * the meantime, which is now a foreign-key violation rather than an UPDATE
 * matching no rows) -- just leaves this (application, resume) pair with no
 * score row, exactly as if no scoring had been attempted. There is no
 * logger threaded this deep into run.ts to report the failure to (same as
 * fetchFromSource's `work.catch(() => {})` above); a later ticket that
 * wants that visibility can add it alongside whatever logging context it
 * brings.
 *
 * `resumeId` (ticket 2b94cb8) is the resume `scoreJob` was built from.
 * saveJobScore stores the result under the (application, resume) PAIR, so
 * this is not optional plumbing: it is half the key.
 *
 * ONE PAIR'S FAILURE IS ONE PAIR'S FAILURE (epic 2876bb5 child D). With
 * the fan-out, an application has up to three of these calls in flight at
 * once, each with its own try/catch and its own write. A rejection, a
 * refusal, an unreadable resume, or a torn-down pool leaves exactly THAT
 * pair with no row while its siblings' rows land normally -- which is also
 * precisely how a partially scored application is represented: present
 * rows for the pairs that finished, ABSENT rows for the ones that did not.
 * listResumeScoresForApplications (src/db/queries.ts) drives its LEFT JOIN
 * from the user's checked resumes, not from the score rows, so a missing
 * pair comes back with null score fields and the dashboard draws it as
 * pending rather than hiding it. There is deliberately no partial-write
 * shape to worry about underneath that: saveJobScore writes a whole row or
 * nothing (and throws on a partially-null ScoredJobFields rather than
 * half-writing one), so "half a pair" does not exist -- only "some pairs
 * of this application".
 *
 * IDEMPOTENT BY KEY, NOT BY GUARD -- NO DATABASE GUARD, THAT IS.
 * saveJobScore upserts on (application_id, resume_id), so running this
 * twice for the same pair replaces that pair's row instead of appending a
 * second one. This function therefore makes no "has this pair already been
 * scored?" QUERY, and deliberately does not: it is only ever called for an
 * application createApplicationFromSearch JUST created (see the call site
 * in runOneSource), which cannot already carry a score row, so such a
 * check would be one extra query per pair that can only ever answer "no".
 * Within a search run, duplicate API SPEND is prevented upstream of here
 * by that same "newly created applications only" rule -- re-running a
 * search re-scores nothing, because an application that already exists is
 * not created again.
 *
 * WHAT IT DOES TAKE (ticket 50c8135) IS AN IN-PROCESS CLAIM, which is a
 * different guarantee from the two above and exists for a different
 * caller. The re-score sweep (src/search/missingScores.ts) dispatches for
 * pairs that have NO score row, and a pair this function is part-way
 * through is precisely that -- the row does not exist until the
 * `saveJobScore` below returns. `claims.claim()` is what tells the sweep
 * to leave this pair alone until then; releasing in the `finally`, AFTER
 * the write rather than after the scorer, is what makes the handover
 * seamless (by the time the claim is gone, the row the sweep's query reads
 * is there). A claim that is REFUSED means some other dispatcher is
 * already scoring this exact pair, so this call returns having spent
 * nothing -- the one case where this function deliberately does not score
 * a pair it was asked to.
 */
async function dispatchScoring(
  applicationId: string,
  resumeId: string,
  job: NormalizedJob,
  scoreJob: ScoreJobFn,
  claims: ScoringClaims,
): Promise<void> {
  const release = claims.claim(applicationId, resumeId);
  if (release === null) return;
  try {
    const score = await scoreJob(job);
    await saveJobScore(applicationId, resumeId, score);
  } catch {
    // Swallowed deliberately -- see this function's own doc comment.
  } finally {
    release();
  }
}

/**
 * The run's user was deleted (e.g. by scripts/reset-user.ts). Thrown from
 * THREE places in runJobSearch, covering the three different points at
 * which this can be discovered:
 *
 *  1. The common case: some source's pipeline attempts an insert, which
 *     fails with 23503 (see isUserGoneError). Every remaining insert would
 *     fail the same way, so this stops the run at the first one instead of
 *     recording the same failure against each posting as if each posting
 *     were at fault.
 *  2. Ticket 01b6a85: the user is deleted before ANY source's pipeline
 *     ever attempts an insert (e.g. every source returns zero matching
 *     postings) -- so (1) never happens -- and is instead discovered when
 *     runJobSearch's own final finishSearchRun call finds no open row left
 *     to close. Unlike (1), that symptom alone does not PROVE the user is
 *     gone (see that call site's comment for why, and for the opus review
 *     follow-up that added a direct userExists check): this error is only
 *     thrown there once that check confirms it.
 *  3. Ticket 2a1b1d2: the user was ALREADY deleted before the run was even
 *     triggered (as opposed to deleted mid-run, cases 1 and 2 above), so
 *     createSearchRun's own INSERT is what hits the FK violation (23503,
 *     the same SQLSTATE as case 1, just on search_runs.user_id instead of
 *     applications.user_id) -- before any run row exists at all. `runId` is
 *     `null` here, not a real id: unlike cases 1 and 2, there never was a
 *     run to name.
 *
 * NOTE: search_runs.user_id is ON DELETE CASCADE, so by the time this is
 * thrown for case 1 or 2 the run's own row is normally gone too and there
 * is nothing left to record the error ON; runJobSearch's attempt to close
 * the row (case 1) or the close itself (case 2) is then a no-op/not-found.
 * Case 3 never had a row to begin with. This error, thrown to the caller,
 * is the record.
 */
export class SearchRunUserGoneError extends Error {
  constructor(
    readonly userId: string,
    readonly runId: string | null,
  ) {
    super(
      runId === null
        ? `user ${userId} no longer exists (deleted before search run could be created); run never started`
        : `user ${userId} no longer exists (deleted while search run ${runId} was in progress); run stopped`,
    );
    this.name = "SearchRunUserGoneError";
  }
}

/**
 * 23503 foreign_key_violation from createApplicationFromSearch. Posting
 * data supplies no foreign key: the only ones that insert checks are
 * applications.user_id (the run's user) and status_events.application_id
 * (the row the same transaction just inserted). So a 23503 here means the
 * user is gone, which is run-level, not this posting's fault. Checked
 * BEFORE isPostingDataError, which would otherwise file it under class 23.
 *
 * (Not to be confused with the (user_id, job_url) ON CONFLICT DO NOTHING:
 * a duplicate URL is a silent no-op and never raises at all.)
 */
export function isUserGoneError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  return (err as { code?: unknown }).code === "23503";
}

/**
 * Whether an insert failure means "the database rejected THIS POSTING'S
 * DATA", as opposed to "the database could not do the write at all".
 *
 * Decided by the SQLSTATE node-postgres puts on the error's `code`. A
 * posting-level failure is one of these classes, and only these:
 *  - 22 data_exception: a value Postgres cannot store or parse, e.g.
 *    22021 for a NUL byte (stripNul removes the known case; this catches
 *    the next one nobody has thought of yet).
 *  - 23 integrity_constraint_violation: e.g. 23502, an adapter handing over
 *    a null company or title for a NOT NULL column. EXCEPT 23503, a foreign
 *    key violation, which runJobSearch checks first (isUserGoneError) and
 *    treats as run-level; it is excluded here too so this function alone
 *    never calls it a posting's problem.
 *  - 54 program_limit_exceeded: e.g. 54000, a job_url too long to fit in
 *    the unique (user_id, job_url) index entry.
 * Each of those is about the row that was sent. The same database will take
 * the next, different row.
 *
 * EVERYTHING ELSE stays a run-level failure, deliberately: connection
 * errors from the driver (ECONNREFUSED, "Connection terminated
 * unexpectedly", pool connect timeouts, which carry no SQLSTATE at all),
 * class 08 connection_exception, 57 operator_intervention (server
 * shutdown, statement cancelled), 53 insufficient_resources, 58/XX system
 * and internal errors, and 42 (a bug in our own SQL, which would fail
 * identically for every posting). Recording those against each posting in
 * turn would hide an outage behind a "completed" run.
 */
export function isPostingDataError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code !== "23503" && /^(22|23|54)[0-9A-Z]{3}$/.test(code);
}
