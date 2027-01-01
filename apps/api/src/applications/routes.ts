import type {
  ApplicationJobDescriptionResponse,
  ApplicationResponse,
  ApplicationResumeScoreResponse,
  ApplicationStatusEventResponse,
  EnqueueApplyBotJobResponse,
  ListApplicationsResponse,
  PostingClickResponse,
  PostingClickSurface,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { DatabaseError } from "pg";
import {
  enqueueApplyJob,
  findActiveApplyBotJobsForApplications,
  findLastApplyBotOutcomesForApplications,
  isPastSubmitBoundary,
} from "../applybot/jobs.js";
import { requireSession } from "../auth/session.js";
import {
  APPLICATION_SORT_ORDERS,
  type ApplicationSortOrder,
  type RecordPostingClickResult,
  findApplicationIdsWithPostings,
  findTailoringJobDescriptionForUser,
  getApplicationStatusHistory,
  listApplicationsForUser,
  listResumeScoresForApplications,
  markApplicationNotInterested,
  recordPostingClick,
  saveApplicationJobDescriptionForUser,
  toJsonbSafeText,
} from "../db/queries.js";
import type { ApplicationResumeScore } from "../db/types.js";
import { requireResume } from "../resumes/routes.js";
import { deleteApplication } from "./delete.js";

// The response types (ApplicationResponse, ApplicationResumeScoreResponse,
// ApplicationStatusEventResponse, ListApplicationsResponse,
// StatusEventSource) live in packages/shared, not here -- apps/web depends
// only on @friendly-job-finder/shared, not on apps/api, so the wire
// contract has to live where apps/web can actually import it. See that
// package's src/index.ts for the documented shape.
//
// ApplicationResumeScoreResponse used to be declared locally in this file
// (ticket 2b94cb8), deliberately: `packages/shared` was a parallel-agent
// conflict surface owned, for this epic, by child E (7dff538) at the time.
// Ticket 5326e01 (child F, the Bars dashboard card) is the "whoever lands
// first" the original comment here predicted, and moved it into shared --
// see epic 2876bb5's "REQUIREMENT FOR CHILDREN B AND E" comment for the
// same rule applied earlier to ResumeSummaryResponse/ListResumesResponse.
//
// 5326e01 also removed the six flat match-scoring fields
// (matchScore/rationale/levelFit/levelFitNote/strengths/gaps) that used to
// live on ApplicationResponse as a compatibility shim for apps/web's
// pre-Bars dashboard, and the ApplicationWithResumeScoresResponse /
// ListApplicationsWithResumeScoresResponse wrapper types that existed only
// to bolt `resumeScores`/`bestMatchScore` onto that shimmed shape without
// touching packages/shared. Now that those two fields live directly on
// ApplicationResponse (shared), the wrappers added nothing a plain
// ApplicationResponse/ListApplicationsResponse didn't already provide, so
// this file uses shared's types directly rather than re-introducing a
// parallel local hierarchy.

interface ListApplicationsQuery {
  limit?: string;
  offset?: string;
  sort?: string;
}

/**
 * Default and max page size for GET /applications.
 *
 * v1 choice, stated plainly: offset/limit pagination (not cursor-based) with
 * a modest default. A single person's job search is realistically dozens to
 * low hundreds of applications, not the kind of volume offset pagination
 * struggles with (that problem shows up at "page 10,000", not "page 5") --
 * so the simpler scheme is the right one here rather than premature cursor
 * machinery. 20 keeps a first load light; 1000 is a ceiling so a client
 * can't force an unbounded query by passing an absurd limit, while still
 * comfortably covering a real single-person total (raised from 100 after
 * it clipped a real account's 140 applications on the dashboard, which
 * fetches with an explicit high `limit` specifically to get everything in
 * one request -- see apps/web/src/lib/api.ts's listApplications).
 */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 1000;

/**
 * Ceiling for `offset`. Unlike `limit`, there's no useful request this
 * blocks -- nobody has enough applications to legitimately need an offset
 * anywhere near this -- it exists purely so a value Postgres's bigint OFFSET
 * can't represent (e.g. `?offset=1e21`) is clamped in JS before it ever
 * reaches a query, instead of reaching Postgres and 500ing with a raw
 * SQLSTATE error in the response body.
 */
const MAX_OFFSET = 1_000_000;

/** How many of an application's most recent status events ride along in the list response. */
const STATUS_HISTORY_LIMIT = 5;

type ParamResult = { ok: true; value: number } | { ok: false; message: string };

/**
 * `limit`/`offset` validation: malformed input gets an explicit 400 with an
 * error code, not a silent fallback to a default -- a client sending
 * garbage should find out, not quietly get page 1 forever with no signal
 * anything was wrong. (This is now the only route in the codebase that
 * validates query parameters from a client; sign-in's own parameter
 * handling answers a browser mid-redirect, so it redirects with an
 * `?error=` reason instead of a JSON 400 -- see src/auth/routes.ts.)
 *
 * A `limit` that is merely too large is different: that's a ceiling, not an
 * invalid value, so it clamps to MAX_LIMIT instead of erroring. `offset` has
 * no legitimate upper bound to signal to the client about, so it is clamped
 * to MAX_OFFSET rather than 400ing -- see MAX_OFFSET's comment for why that
 * clamp has to exist at all.
 */
function parseLimit(raw: string | undefined): ParamResult {
  if (raw === undefined || raw === "") {
    return { ok: true, value: DEFAULT_LIMIT };
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return { ok: false, message: "limit must be a positive integer." };
  }
  return { ok: true, value: Math.min(parsed, MAX_LIMIT) };
}

function parseOffset(raw: string | undefined): ParamResult {
  if (raw === undefined || raw === "") {
    return { ok: true, value: 0 };
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { ok: false, message: "offset must be a non-negative integer." };
  }
  return { ok: true, value: Math.min(parsed, MAX_OFFSET) };
}

function badRequest(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(400).send({ error, message });
}

/**
 * The closed set of `surface` values POST /applications/:id/posting-clicks
 * accepts (ticket 2533436, Part 1). This is an API-layer validation list,
 * NOT the migration's CHECK constraint -- there isn't one; see that
 * migration's header for why a DB-level value list would be the wrong
 * place for this. Validating here instead still gives a bad value an
 * explicit 400 (same posture as parseSort above) without ever risking a
 * stored click row erroring out of existence over a typo.
 */
const POSTING_CLICK_SURFACES: readonly PostingClickSurface[] = ["dashboard_row"];

function parseSurface(
  raw: unknown,
): { ok: true; value: PostingClickSurface } | { ok: false; message: string } {
  if (typeof raw !== "string") {
    return { ok: false, message: `surface must be one of: ${POSTING_CLICK_SURFACES.join(", ")}.` };
  }
  const match = POSTING_CLICK_SURFACES.find((surface) => surface === raw);
  if (match === undefined) {
    return { ok: false, message: `surface must be one of: ${POSTING_CLICK_SURFACES.join(", ")}.` };
  }
  return { ok: true, value: match };
}

/**
 * `sort` validation (ticket 2b94cb8). Same posture as parseLimit/
 * parseOffset above: an unrecognised value is a client bug and gets an
 * explicit 400 naming the accepted values, not a silent fallback to the
 * default. Omitted means "recent", the ordering this endpoint has always
 * had.
 */
function parseSort(
  raw: string | undefined,
): { ok: true; value: ApplicationSortOrder } | { ok: false; message: string } {
  if (raw === undefined || raw === "") return { ok: true, value: "recent" };
  const match = APPLICATION_SORT_ORDERS.find((order) => order === raw);
  if (match === undefined) {
    return { ok: false, message: `sort must be one of: ${APPLICATION_SORT_ORDERS.join(", ")}.` };
  }
  return { ok: true, value: match };
}

/**
 * The best-scoring entry among a page row's checked resumes, or null when
 * none of them has a score yet -- epic 2876bb5 decision 3's winner.
 *
 * `matchScore !== null`, NEVER a falsy check: 0 is a valid score, so
 * `score.matchScore &&` would silently treat a genuine zero as unscored --
 * the precise distinction ticket 12f2508 established on the web side and
 * BEST_CHECKED_MATCH_SCORE_SQL's `NULLS LAST` expresses in SQL.
 *
 * FIRST ONE WINS on a tie, and the input order is the user's own resume
 * order (newest upload first, see listResumeScoresForApplications), so the
 * winner is stable across requests rather than depending on how Postgres
 * happened to return rows.
 */
function bestScore(scores: readonly ApplicationResumeScore[]): ApplicationResumeScore | null {
  let best: ApplicationResumeScore | null = null;
  for (const score of scores) {
    if (score.matchScore === null) continue;
    if (best === null || score.matchScore > (best.matchScore as number)) best = score;
  }
  return best;
}

function toResumeScoreResponse(score: ApplicationResumeScore): ApplicationResumeScoreResponse {
  return {
    resumeId: score.resumeId,
    resumeName: score.resumeName,
    matchScore: score.matchScore,
    // Ticket 5d0c45f. Carried on the SAME payload the dashboard already
    // fetches, not a second endpoint: the "Why these scores" expander has
    // to open without a round trip, and these are four integers next to a
    // rationale sentence that is already here.
    components: score.components,
    rationale: score.rationale,
    levelFit: score.levelFit,
    levelFitNote: score.levelFitNote,
    strengths: score.strengths,
    gaps: score.gaps,
    scoredAt: score.scoredAt?.toISOString() ?? null,
  };
}

// applications.id is a `uuid` column (see create-applications migration) --
// checked here, before ever reaching Postgres, so a malformed id 400s with
// a clear error instead of Postgres's own "invalid input syntax for type
// uuid" leaking through as a raw, unhandled 500 (the same "never let a raw
// SQLSTATE reach the client" concern parseOffset's MAX_OFFSET clamp above
// exists for).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Hard cap on a stored job description, in UTF-16 code units (plain
 * `.length`, the same metric MAX_ENTRY_LENGTH uses -- see
 * src/validation/constants.ts for why that metric rather than code
 * points).
 *
 * CHOSEN AGAINST TWO REAL NUMBERS rather than picked for roundness:
 *
 *  - The scorer truncates at MAX_JOB_DESCRIPTION_CHARS = 6,000
 *    (src/matching/scoring.ts), so anything past that is already not
 *    reaching the scoring prompt. 50,000 is eight times that, which
 *    leaves generous room for a long posting whose later sections the
 *    TAILORING prompt (which does not truncate) still wants.
 *  - Fastify's default bodyLimit is 1 MiB and this route does not raise
 *    it, so a 50,000-character description JSON-encodes to comfortably
 *    inside it: the cap below is what a too-long paste trips, producing a
 *    clean 400 that names the limit, rather than the body limit's opaque
 *    413.
 *
 * Its job is the one MAX_ENTRY_LENGTH's comment states for the short
 * fields: bound how much one request can force the app to store and hand
 * back on every later read. It is NOT a claim that a real posting is never
 * longer -- a paste that trips it is refused with its own length in the
 * message so the user can see what happened, not silently truncated,
 * because silently storing less text than the user pasted is exactly the
 * "the data reached us and we threw it away" shape this ticket exists to
 * fix.
 */
export const MAX_JOB_DESCRIPTION_LENGTH = 50_000;

/**
 * Reads and validates PUT /applications/:id/job-description's body.
 *
 * SANITIZED FIRST, THEN TRIMMED, THEN CHECKED -- and that order is the
 * whole point. `toJsonbSafeText` runs here, before `trim()` and before the
 * emptiness check, rather than only at the write boundary in
 * src/db/queries.ts. The earlier shape (trim here, sanitize there) had a
 * real hole, found by `b42b56b`'s adversarial review and pinned by a test:
 * NUL IS NOT WHITESPACE, so a body of nothing but NUL survived `trim()`,
 * passed the emptiness check as a "two-character description", and was then
 * emptied by the sanitizer AFTER the check had already approved it. The
 * result was a 200 that promoted the row to scorable with a stored
 * description of `""` -- precisely the "on the strength of nothing" state
 * the route's own doc comment says it refuses, and then an Anthropic call
 * per checked resume spent against an empty string. Sanitizing first closes
 * it: the check now sees exactly the text the database will hold.
 *
 * It also means the returned `description` is what was STORED, which is
 * what the route echoes back and what the editor prefills from. The old
 * order echoed the unsanitized text, so the response could disagree with
 * the row by the characters Postgres had just refused.
 *
 * `trim()`ed before anything else is DECIDED about it, so a paste that
 * picked up surrounding whitespace saves the same text as a clean one, and
 * so a box containing only spaces or newlines is the empty box it looks
 * like rather than a one-character description.
 *
 * LENGTH is measured on the sanitized, trimmed text for the same reason:
 * the limit is a statement about what we store, so a paste that is only
 * over the line because of characters we are about to drop is not over the
 * line. Sanitizing never lengthens a string (NUL is removed, a lone
 * surrogate becomes one U+FFFD), so this can only ever accept slightly
 * more than the old order, never store more than the limit.
 *
 * CONTROL CHARACTERS ARE NOT REJECTED HERE, deliberately, and this is the
 * one place this route's validation differs from every short free-text
 * field in this app (CONTROL_CHARACTER_PATTERN, src/validation/
 * constants.ts). A job description is MULTI-LINE by nature: `\n`, `\r` and
 * `\t` are U+0000-U+001F control characters, and a pasted posting is full
 * of them. Rejecting the set would refuse essentially every real paste.
 * The one character that genuinely cannot be stored -- NUL -- is stripped
 * by toJsonbSafeText, the same function every other posting-text field in
 * src/db/queries.ts goes through (and which still runs again at the write
 * boundary; it is idempotent, and that layer must stay safe for callers
 * that do not come through here). So there is no path from here to the
 * raw-Postgres-encoding-error 500 that motivated the pattern in the first
 * place.
 */
function parseJobDescriptionBody(
  body: unknown,
): { ok: true; description: string } | { ok: false; message: string } {
  const raw =
    typeof body === "object" && body !== null && "description" in body
      ? (body as { description: unknown }).description
      : undefined;

  if (typeof raw !== "string") {
    return { ok: false, message: "description must be a string." };
  }

  // Sanitize BEFORE trimming and before the emptiness check -- see this
  // function's doc comment. NUL is not whitespace, so doing this at the
  // write boundary alone let a NUL-only body pass the check and then be
  // emptied behind it.
  const description = toJsonbSafeText(raw).trim();
  if (description === "") {
    // See the route's doc comment: an empty box from a human is an
    // accident, not the "the source stated no description" that live
    // search legitimately stores as "". A box holding only characters
    // Postgres cannot store is the same accident.
    return { ok: false, message: "description must not be empty." };
  }
  if (description.length > MAX_JOB_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      message: `description must be at most ${MAX_JOB_DESCRIPTION_LENGTH} characters (got ${description.length}).`,
    };
  }
  return { ok: true, description };
}

/**
 * What this module needs from outside it. One entry today (ticket
 * 8c8a3f8).
 */
export interface ApplicationRoutesDeps {
  /**
   * Starts scoring for ONE application's missing (application, checked
   * resume) pairs and returns immediately -- src/search/scheduler.ts's
   * SearchScheduler.scoreApplicationOnSave, which is where the contract
   * (void, never throws, at most one call per checked resume, cannot reach
   * another application) is documented. Called by PUT
   * /applications/:id/job-description after a successful save.
   *
   * REQUIRED, NOT OPTIONAL, AND WITH NO DEFAULT. A no-op default would
   * make "nothing schedules the scoring" -- the exact defect 8c8a3f8
   * exists to fix -- the quiet behaviour of any caller that forgot to wire
   * it, which is how this feature was unreachable the first time. src/app.ts
   * is the one caller and it passes the real scheduler's method.
   */
  scoreApplicationOnSave: (userId: string, applicationId: string) => void;
}

export function registerApplicationRoutes(app: FastifyInstance, deps: ApplicationRoutesDeps): void {
  /**
   * The authenticated user's applications, newest-created first (or
   * best-match first with `?sort=best_match` -- epic 2876bb5 decision 3,
   * ticket 2b94cb8), each with its current status, a short recent history,
   * and one score entry per resume the user has checked for scoring.
   * Requires a valid session -- requireSession answers 401 before this handler ever runs
   * for an unauthenticated request -- AND a linked resume: requireResume
   * (src/resumes/routes.ts) answers 403 `resume_required` for a signed-in
   * user who has none.
   *
   * This is also, today, the dashboard's ENTIRE auth/onboarding gate: per
   * DashboardPage.tsx's own module comment, the page's only check is this
   * exact call's response -- a 401 or a 403 `resume_required` both send the
   * visitor back to "/" (see apps/web/src/lib/api.ts and DashboardPage.tsx).
   * requireResume runs a real "does this user have a resume" query on every
   * request rather than trusting a flag set once at sign-in, per ticket
   * 95e99a7's acceptance criteria -- a user who later lost their only
   * linked resume (not possible today; no delete route exists) would be
   * re-gated the next time this runs, not waved through on stale state.
   */
  app.get<{ Querystring: ListApplicationsQuery }>(
    "/applications",
    { preHandler: [requireSession, requireResume] },
    async (request, reply) => {
      // Sound: requireSession either populated this or already replied 401,
      // in which case this handler does not run.
      const user = request.authUser as NonNullable<typeof request.authUser>;

      const limitResult = parseLimit(request.query.limit);
      if (!limitResult.ok) {
        return badRequest(reply, "invalid_limit", limitResult.message);
      }
      const offsetResult = parseOffset(request.query.offset);
      if (!offsetResult.ok) {
        return badRequest(reply, "invalid_offset", offsetResult.message);
      }
      const sortResult = parseSort(request.query.sort);
      if (!sortResult.ok) {
        return badRequest(reply, "invalid_sort", sortResult.message);
      }
      const limit = limitResult.value;
      const offset = offsetResult.value;
      const sort = sortResult.value;

      const { applications, total } = await listApplicationsForUser(user.id, {
        limit,
        offset,
        sort,
      });

      // ONE query for every per-resume score on this page (ticket
      // 2b94cb8), not one per application: see
      // listResumeScoresForApplications. Deliberately not folded into the
      // page query itself -- joining the checked resumes there would
      // multiply the row set by the number of checked resumes and make
      // LIMIT/OFFSET mean something other than "applications".
      const scoresByApplication = await listResumeScoresForApplications(
        user.id,
        applications.map((application) => application.id),
      );

      // ONE query for the whole page's `hasPosting` capability field
      // (ticket 6b20ce5), same "batch it, don't N+1 it" posture as
      // scoresByApplication just above. See
      // findApplicationIdsWithPostings's own doc comment for why this is
      // the capability check itself -- `origin` below is a SEPARATE field,
      // read straight off `application`, and must never be used to answer
      // "can this be scored or tailored?"
      const applicationIdsWithPostings = await findApplicationIdsWithPostings(
        user.id,
        applications.map((application) => application.id),
      );

      // ONE query for the whole page's ApplyBot state (ticket 3aa8f47),
      // same "batch it, don't N+1 it" posture as the two reads above --
      // and the reason this is on the LIST response at all rather than a
      // per-row fetch: see ApplicationResponse.activeApplyBotJob's own doc
      // comment in packages/shared, and
      // findActiveApplyBotJobsForApplications for why the existing queue
      // endpoint's `applicationIds` cannot answer this question.
      //
      // DO NOT "optimise" this away when the page has no ApplyBot UI: the
      // field is part of the wire contract, and a response that omits it
      // for some requests would make a row's enabled button mean "no job"
      // on one page load and "we didn't look" on another.
      const activeApplyBotJobs = await findActiveApplyBotJobsForApplications(
        user.id,
        applications.map((application) => application.id),
      );

      // ONE query for the whole page's "what did ApplyBot's last run do"
      // state (ticket 843d8d9), fourth in the same batched-read posture as
      // the three above -- see findLastApplyBotOutcomesForApplications for
      // why this cannot be folded into activeApplyBotJobs (that read is
      // scoped to ACTIVE_STATUSES, and both shapes this one reports are
      // TERMINAL, hence outside it) and for why the latest-job filter runs
      // in TypeScript rather than in the WHERE clause.
      //
      // THE SAME "DO NOT OPTIMISE THIS AWAY" APPLIES as to the read above:
      // a response that carried this field for some requests and not others
      // would make a row's silence mean "ApplyBot has nothing to report" on
      // one page load and "we didn't look" on another -- which is precisely
      // the invisibility this ticket exists to remove.
      const lastApplyBotOutcomes = await findLastApplyBotOutcomesForApplications(
        user.id,
        applications.map((application) => application.id),
      );

      // One getApplicationStatusHistory call per application. Fine at this
      // scale (bounded by `limit`, at most MAX_LIMIT per page) -- a single
      // batched query joining status_events for every application on the
      // page would save round trips but is not worth the complexity until a
      // real page-load latency problem shows up.
      const applicationResponses = await Promise.all(
        applications.map(async (application): Promise<ApplicationResponse> => {
          const fullHistory = await getApplicationStatusHistory(application.id);
          const latest = fullHistory.at(-1) ?? null;
          const resumeScores = scoresByApplication.get(application.id) ?? [];
          // Epic decision 3: a job's headline score IS its strongest
          // checked-resume match -- bestMatchScore below, which is also
          // this endpoint's `sort=best_match` key (see BEST_CHECKED_MATCH_SCORE_SQL
          // in src/db/queries.ts). `winner` is used ONLY for that one
          // number; apps/web (ticket 5326e01) reads each resume's own
          // rationale/levelFit/etc. straight off `resumeScores`, not off a
          // single derived "winning" set of those fields -- there is no
          // flat matchScore/rationale/levelFit/levelFitNote/strengths/gaps
          // on this response any more (removed by 5326e01; see
          // ApplicationResponse's own doc comment in packages/shared for
          // why they existed at all and why they're gone).
          const winner = bestScore(resumeScores);
          const activeApplyBotJob = activeApplyBotJobs.get(application.id) ?? null;
          const lastApplyBotOutcome = lastApplyBotOutcomes.get(application.id) ?? null;
          return {
            id: application.id,
            company: application.company,
            role: application.role,
            notes: application.notes,
            jobUrl: application.jobUrl,
            createdAt: application.createdAt.toISOString(),
            currentStatus: latest?.status ?? null,
            bestMatchScore: winner?.matchScore ?? null,
            // Ticket 6b20ce5. hasPosting is the CAPABILITY field (from the
            // batched join above); origin is PROVENANCE (straight off the
            // row) -- see ApplicationResponse's own doc comments in
            // packages/shared for why these must stay two separate fields.
            hasPosting: applicationIdsWithPostings.has(application.id),
            origin: application.origin,
            // Ticket 3aa8f47: null when nothing blocks an enqueue, which
            // includes an application whose only jobs are terminal
            // (succeeded/failed/cancelled) -- those are outside the
            // one-active-per-application index and the application really
            // is re-enqueueable. The batched read above filters to exactly
            // that index's predicate, so this cannot disagree with what
            // POST /applications/:id/applybot-jobs would do.
            // Mapped field by field rather than spread: the summary also
            // carries `applicationId`, which is not part of the wire type
            // (the row it belongs to already is the application).
            activeApplyBotJob:
              activeApplyBotJob === null
                ? null
                : {
                    status: activeApplyBotJob.status,
                    pastSubmitBoundary: activeApplyBotJob.pastSubmitBoundary,
                  },
            // Ticket 843d8d9: the sentence a `failed` job already wrote,
            // carried to the row it belongs to -- plus the `succeeded`-but-
            // sent-nothing shape, which is the same confusion with a
            // different status. Null for every other case, and the
            // dashboard renders nothing at all for null.
            //
            // Mapped field by field for the same reason as
            // activeApplyBotJob above (the summary carries an
            // `applicationId` the wire type has no use for), and
            // `finishedAt` is stringified here rather than in the query so
            // the Date stays a Date for every other server-side reader.
            //
            // `error` IS PASSED THROUGH UNTOUCHED -- no truncation, no
            // rewording, no fallback sentence. The whole ticket is that
            // this sentence is already written and already honest; the only
            // thing wrong with it was that nobody could read it.
            lastApplyBotOutcome:
              lastApplyBotOutcome === null
                ? null
                : {
                    kind: lastApplyBotOutcome.kind,
                    error: lastApplyBotOutcome.error,
                    finishedAt: lastApplyBotOutcome.finishedAt?.toISOString() ?? null,
                  },
            resumeScores: resumeScores.map(toResumeScoreResponse),
            statusHistory: fullHistory.slice(-STATUS_HISTORY_LIMIT).map((event) => ({
              id: event.id,
              status: event.status,
              detectedAt: event.detectedAt.toISOString(),
              source: event.source,
              rawNote: event.rawNote,
            })),
          };
        }),
      );

      return {
        applications: applicationResponses,
        pagination: { limit, offset, total },
      } satisfies ListApplicationsResponse;
    },
  );

  /**
   * Marks one of the signed-in user's applications 'not_interested'
   * (ticket f1c6cc0) -- the dashboard's "Not interested" button
   * (ApplicationRow in DashboardPage.tsx) calls this for an application
   * currently "backlog" or "needs_action", the two pre-apply stages this
   * action is meant to cover. Any other current status 409s: this is not
   * a withdraw-an-application-you've-already-applied-to feature (that is
   * a distinct, harder question, explicitly out of this ticket's scope --
   * see the ApplicationStatus doc comment in packages/shared).
   *
   * POST, not PATCH/PUT: this creates a new status_events row (an
   * immutable fact -- "the user dismissed this on such-and-such date"),
   * it does not edit an existing resource in place, which is exactly what
   * every OTHER status change in this app already does (addStatusEvent
   * from search/email never UPDATEs a row either) -- a dedicated,
   * narrowly-named action route matches that append-only model more
   * honestly than a generic PATCH /applications/:id that looks like it
   * edits the application itself.
   *
   * Same preHandler chain as GET /applications above (requireSession then
   * requireResume) for the same reason: this is still dashboard-only
   * surface, gated the same way the rest of it is.
   */
  app.post<{ Params: { id: string } }>(
    "/applications/:id/not-interested",
    { preHandler: [requireSession, requireResume] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }

      const result = await markApplicationNotInterested(user.id, request.params.id);

      if (!result.ok) {
        if (result.reason === "not_found") {
          // Deliberately the same response whether the id simply doesn't
          // exist or belongs to a different user -- never a signal this
          // endpoint exists under someone else's account (same posture as
          // every other per-user lookup in this codebase).
          return reply.code(404).send({
            error: "application_not_found",
            message: "No application with that id exists for this account.",
          });
        }
        const statusDescription =
          result.currentStatus === null ? "has no status yet" : `is '${result.currentStatus}'`;
        return reply.code(409).send({
          error: "ineligible_status",
          message: `This application ${statusDescription}, not 'backlog' or 'needs_action', so it can't be marked not interested.`,
        });
      }

      return {
        id: result.event.id,
        status: result.event.status,
        detectedAt: result.event.detectedAt.toISOString(),
        source: result.event.source,
        rawNote: result.event.rawNote,
      } satisfies ApplicationStatusEventResponse;
    },
  );

  /**
   * The button: "Apply with ApplyBot" / "Add to ApplyBot queue" (ticket
   * b3235ef, child #7 of epic 7dfa30b). Enqueues one ApplyBot job for one
   * application, for the calling user -- the route enqueueApplyJob
   * (src/applybot/jobs.ts) had zero non-test callers before this ticket.
   *
   * Ownership is COMPOSITE, same as everywhere else on this file, but the
   * check itself lives inside enqueueApplyJob's own INSERT ... SELECT
   * (`WHERE id = $2 AND user_id = $1`) rather than being re-done here: an
   * application that exists but belongs to someone else inserts nothing
   * and comes back `"not-found"`, indistinguishable from an id that does
   * not exist at all -- which this route then answers with the SAME 404
   * shape and wording as markApplicationNotInterested/deleteApplication
   * above (`application_not_found`), not `job_not_found` the way
   * src/applybot/routes.ts's job-scoped routes do: the thing being
   * authorised here is the APPLICATION, not a job id.
   *
   * THREE OTHER OUTCOMES, all 200-ish rather than errors, because none of
   * them is the caller doing anything wrong:
   *
   *   "enqueued"       a new job was created. 201 -- a row now exists that
   *                     didn't before.
   *   "already-queued" this application already has a queued or running
   *                     job (status === "queued" or "running"); that
   *                     existing job's id comes back instead of a second
   *                     row ever being created. This is the real guarantee
   *                     behind "pressing the button twice doesn't create
   *                     two jobs" -- the ON CONFLICT inside enqueueApplyJob,
   *                     not any disabling of the button client-side. 200,
   *                     not 409: a repeat press is not an error, it is the
   *                     same intent the user already expressed once.
   *   "needs-human"     a previous job for this application is parked in
   *                     `needs_human` (see ACTIVE_STATUSES's comment in
   *                     jobs.ts for why that blocks re-enqueueing THIS
   *                     application rather than being silently
   *                     superseded). 409, but NOT one fixed `error` code
   *                     or message -- review of this ticket found
   *                     `needs_human` means two different things
   *                     (EnqueueOutcome's own doc comment in jobs.ts),
   *                     and only ONE of them is answerable in "Needs your
   *                     input" (child #6): `listApplyJobsNeedingInputFor-
   *                     User` filters to PRE_SUBMIT_PHASES only, so a job
   *                     parked post-submit-boundary (phase 'submitting'/
   *                     'submitted' -- ApplyBot doesn't know whether it
   *                     went through) never appears there at all.
   *                     Pointing a user at a section that provably does
   *                     not contain their job is worse than saying
   *                     nothing, so this branches on `job.phase` via
   *                     isPastSubmitBoundary before naming "Needs your
   *                     input" -- see the handler below.
   *
   *                     SECOND review fix: a first pass gave the two
   *                     cases different MESSAGES but the SAME `error`
   *                     code, which meant apps/web had no on-the-wire way
   *                     to tell them apart and silently fell back to its
   *                     own hardcoded "Needs your input" sentence for
   *                     both -- the honest message never actually reached
   *                     the screen. The two cases now carry DIFFERENT
   *                     `error` codes -- `"needs_human"` (pre-submit,
   *                     pause) and `"needs_human_unknown_submit"`
   *                     (post-boundary) -- so the client can branch on
   *                     the code itself rather than trusting a `message`
   *                     string to carry a distinction the wire contract
   *                     doesn't otherwise make. Same fix shape as the
   *                     first review round, one layer up: a single value
   *                     collapsing two situations, at the HTTP contract
   *                     this time instead of the SQL query.
   *
   * Same preHandler chain as every other route on this file (requireSession
   * then requireResume): dashboard-only surface, gated exactly the way the
   * rest of it is.
   */
  app.post<{ Params: { id: string } }>(
    "/applications/:id/applybot-jobs",
    { preHandler: [requireSession, requireResume] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }

      // `"user"` -- THE ONLY PLACE IN THIS CODEBASE THAT PASSES IT (ticket
      // `a492791`). It asserts that a signed-in human pressed "Apply with
      // ApplyBot" on their own application, and that assertion is what lets
      // the claimed row reach the fill phase and press a real employer's
      // submit button (src/applybot/submission/index.ts's `userPresence`).
      // Only a request carrying a session can honestly make it: `user.id`
      // here is `request.authUser`, established by the `requireSession`
      // preHandler above, not a string somebody typed. Anything that is not
      // a request -- a script, a backfill, a scheduler -- is `"operator"`.
      const outcome = await enqueueApplyJob(user.id, request.params.id, "user");

      if (outcome.kind === "not-found") {
        // Deliberately the same response whether the id simply doesn't exist
        // or belongs to a different user -- never a signal this endpoint
        // exists under someone else's account. Identical posture, and
        // identical wording, to the not-interested/delete routes above.
        return reply.code(404).send({
          error: "application_not_found",
          message: "No application with that id exists for this account.",
        });
      }

      if (outcome.kind === "needs-human") {
        // Review fix (b3235ef): `needs_human` covers two different real
        // situations (see EnqueueOutcome's doc comment in jobs.ts), and
        // only the pre-submit one is answerable in "Needs your input" --
        // listApplyJobsNeedingInputForUser filters to PRE_SUBMIT_PHASES,
        // so a post-submit-boundary job NEVER shows up there. Naming that
        // section for a job it provably does not contain would be a dead
        // end with no way out dressed up as an instruction to go do
        // something -- and that is still true even though the abandon
        // route (ticket 5774682) now exists: its own predicate
        // DELIBERATELY REFUSES a post-submit-boundary job (abandonApplyJob
        // in jobs.ts), on purpose, so there is still no dashboard
        // resolution for this case. See the `isPastSubmitBoundary` branch
        // right below, which is exactly where that refusal's message is
        // written.
        //
        // SECOND review fix, same ticket: the first pass gave the two
        // cases different MESSAGES but the same `error` CODE
        // ("needs_human" for both) -- so apps/web had no way to tell them
        // apart even though the server did, and the copy never reached
        // the screen: EnqueueApplyBotJobResult's own type has no
        // `message` field (only `error`), so DashboardPage's click
        // handler read `error === "needs_human"` and substituted its OWN
        // hardcoded "Needs your input" sentence for BOTH cases regardless
        // of which this response actually was. Same shape of bug as the
        // SQL-layer finding this ticket started with -- a single value
        // collapsing two situations -- just one layer up, at the HTTP
        // contract instead of the database query. Fixed the same way:
        // give the two cases their own codes, so the distinction survives
        // the trip across the wire instead of relying on a `message`
        // string the client would have to display verbatim (and trust)
        // rather than reason about.
        if (isPastSubmitBoundary(outcome.job.phase)) {
          // Ticket 5774682 added an abandon route, but it is refused for
          // exactly this case -- any post-submit-boundary job -- by its own
          // predicate (see abandonApplyJob in jobs.ts): the whole point is
          // that nobody may decide on the user's behalf whether a job that
          // may have submitted gets requeued, which abandoning this job
          // would otherwise let happen once it became enqueueable again.
          // So this message still says what it said before 5774682 landed:
          // "isn't possible from the dashboard yet" remains true.
          return reply.code(409).send({
            error: "needs_human_unknown_submit",
            message:
              "A previous ApplyBot attempt for this application may or may not have gone through, and ApplyBot can't tell -- this application can't be queued again until that's resolved, which isn't possible from the dashboard yet.",
            jobId: outcome.job.id,
          });
        }
        // Ticket 5774682: "Needs your input" now offers a second way to
        // resolve a pre-submit pause besides answering it -- abandoning it
        // outright, which is the only real bound on a STRUCTURAL pause
        // (one with no question Resume could ever get past). Updated from
        // "answer it ... before queuing again" so this message does not
        // describe only one of the two paths available at that same
        // destination; the destination itself (`"Needs your input"`)
        // still genuinely contains this job, so that part is unchanged.
        return reply.code(409).send({
          error: "needs_human",
          message:
            'A previous ApplyBot job for this application is waiting on your input -- resolve it (answer it, or abandon it) in "Needs your input" before queuing again.',
          jobId: outcome.job.id,
        });
      }

      const response: EnqueueApplyBotJobResponse = {
        status: outcome.kind === "enqueued" ? "enqueued" : "already-queued",
        jobId: outcome.job.id,
      };
      return reply.code(outcome.kind === "enqueued" ? 201 : 200).send(response);
    },
  );

  /**
   * Records one click on an application's posting link -- ticket 2533436,
   * Part 1 of "did the user apply through us?". The dashboard's "Open job
   * page" link (DashboardPage.tsx) fires this from an `onClick` alongside
   * its real navigation, NOT instead of it -- see that component's own
   * comment for why this has to be fire-and-forget rather than a redirect.
   *
   * Nothing here can block or alter navigation, by construction: this is a
   * plain POST the client does not await, and losing a click to a failed
   * request (network failure, this route 404ing, a 500) is accepted
   * (ticket's own acceptance criteria) rather than retried or queued --
   * see application_posting_clicks's migration header for why that is the
   * right tradeoff for a signal this cheap to lose and this cheap to
   * capture.
   *
   * Same preHandler chain as every other route on this file (requireSession
   * then requireResume): the one surface that calls this today is
   * dashboard-only, gated exactly the way the rest of it is.
   *
   * 404 (application_not_found), not 403, for an id that does not exist OR
   * belongs to another account -- deliberately indistinguishable, same
   * posture and same wording as markApplicationNotInterested/
   * deleteApplication above. recordPostingClick itself refuses to record
   * for anyone but the id's real owner; this route adds no separate
   * ownership check of its own.
   *
   * 409 (no_posting_url), DIFFERENT from the 404 above, when the
   * application IS this user's but has no `job_url` to capture (ticket
   * 579a412: `posting_url` became mandatory, so there is nothing
   * self-describing such a click could ever be -- see recordPostingClick's
   * own comment for why this is "not recordable" rather than recorded with
   * some other identifier). The application existing is not in question
   * here, which is why this isn't folded into the 404.
   *
   * THE SAME 404 ALSO COVERS A RACE recordPostingClick's own comment now
   * documents: the application existing when its INSERT ... SELECT reads
   * it and being deleted before that statement's foreign-key check runs.
   * That raises 23503 on application_posting_clicks_application_id_fkey
   * rather than returning zero rows, so it has to be caught here, not
   * answered by the ordinary `!result.ok` branch below -- and it is caught
   * HERE, not inside recordPostingClick, because turning it into the
   * Known Trap this codebase already names (a pg DatabaseError's `.name`
   * is literally the string "error", so logging only that makes a
   * deadlock/FK-violation/CHECK-violation indistinguishable) needs
   * `request.log`, which nothing in src/db/queries.ts has. Same shape as
   * src/email/import/routes.ts's `failure()`.
   */
  app.post<{ Params: { id: string }; Body: unknown }>(
    "/applications/:id/posting-clicks",
    { preHandler: [requireSession, requireResume] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }

      const body = request.body;
      const rawSurface =
        typeof body === "object" && body !== null && "surface" in body
          ? (body as { surface: unknown }).surface
          : undefined;
      const surfaceResult = parseSurface(rawSurface);
      if (!surfaceResult.ok) {
        return badRequest(reply, "invalid_surface", surfaceResult.message);
      }

      const applicationNotFound = (): FastifyReply =>
        reply.code(404).send({
          error: "application_not_found",
          message: "No application with that id exists for this account.",
        });

      let result: RecordPostingClickResult;
      try {
        result = await recordPostingClick(user.id, request.params.id, surfaceResult.value);
      } catch (err) {
        if (err instanceof DatabaseError && err.code === "23503") {
          request.log.info(
            { code: err.code, constraint: err.constraint },
            "posting click: application was deleted concurrently, answering application_not_found",
          );
          return applicationNotFound();
        }
        throw err;
      }

      if (!result.ok) {
        if (result.reason === "no_posting_url") {
          return reply.code(409).send({
            error: "no_posting_url",
            message:
              "This application has no stored job URL, so there is nothing to record a click against.",
          });
        }
        return applicationNotFound();
      }

      return reply.code(201).send({
        id: result.click.id,
        applicationId: result.click.applicationId,
        postingUrl: result.click.postingUrl,
        surface: result.click.surface,
        clickedAt: result.click.clickedAt.toISOString(),
      } satisfies PostingClickResponse);
    },
  );

  /**
   * THE JOB DESCRIPTION STORED FOR ONE APPLICATION (ticket b42b56b) --
   * read it, so the editor can be prefilled with whatever is already
   * there.
   *
   * ITS OWN ENDPOINT, NOT A FIELD ON GET /applications, and that is a size
   * decision rather than a taste one: the dashboard asks for up to
   * MAX_LIMIT applications in one request and renders no description text
   * at all (Nicole, 2026-12-29: "the regular apps dont show JDs, so these
   * ones dont need to either"), so carrying kilobytes of posting text per
   * row on the list response would multiply the one request that has to be
   * fast by the one thing nothing on the page displays.
   *
   * 404, never 403, for an id that does not exist OR belongs to another
   * account -- same deliberate indistinguishability as every other
   * per-application route in this file.
   *
   * `description: null` is NOT an error and NOT a 404. It is the honest
   * answer for an application with no `application_postings` row, which is
   * every email-imported row and every hand-typed one -- precisely the
   * state the PUT below exists to let a user leave. `hasPosting` reports
   * the same fact under the same name GET /applications already uses for
   * it.
   */
  app.get<{ Params: { id: string } }>(
    "/applications/:id/job-description",
    { preHandler: [requireSession, requireResume] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }

      const found = await findTailoringJobDescriptionForUser(user.id, request.params.id);
      if (found === null) {
        return reply.code(404).send({
          error: "application_not_found",
          message: "No application with that id exists for this account.",
        });
      }

      return reply.code(200).send({
        applicationId: found.applicationId,
        hasPosting: found.jobDescription !== null,
        description: found.jobDescription,
      } satisfies ApplicationJobDescriptionResponse);
    },
  );

  /**
   * SAVES (OR REPLACES) THE JOB DESCRIPTION ON ONE OF THE SIGNED-IN USER'S
   * APPLICATIONS -- ticket b42b56b, the manual half of "the data reached us
   * and we threw it away".
   *
   * WHAT THIS IS ACTUALLY FOR, because "edit a text field" undersells it.
   * An email-imported application has no posting snapshot, and that absence
   * is exactly what makes it unscorable and untailorable (epic c7015f7's
   * two-tier split; see saveApplicationJobDescriptionForUser's own comment
   * for the three queries that gate on it). On Nicole's own account the
   * split is about 130 imported rows against 14 from search, so roughly
   * nine in ten of her applications sit in the tier that cannot use the two
   * most valuable features in the product. One successful call to this
   * route moves one of them across -- `hasPosting` flips true, the tailoring
   * route stops 409ing, and the pairs get SCORED (ticket 8c8a3f8).
   *
   * THAT LAST CLAUSE USED TO READ "the re-score sweep starts seeing its
   * pairs", and the passive voice was the bug. Seeing them is all that
   * happened: the sweep's only caller was the end of a search run, so a
   * save made the row eligible and scheduled nothing. Nicole pasted a
   * recruiter-sent description onto a row whose account had not run a
   * search for a week, waited, and said "I think it might have hung" --
   * nothing had hung and nothing had started. The save now calls
   * `deps.scoreApplicationOnSave` (src/search/scheduler.ts) at the bottom of
   * this handler: fire-and-forget, after the write has succeeded, never
   * awaited, and incapable of changing this route's status code.
   *
   * PUT, NOT PATCH, and not POST. The body carries the COMPLETE new value
   * of a single named sub-resource and the operation is idempotent --
   * sending the same description twice leaves the same state -- which is
   * PUT's exact contract. PATCH would imply a partial merge into a
   * document with other fields; there are none here. POST would imply a
   * new resource each time, which is what the editor must NOT do.
   *
   * WHY AN EMPTY DESCRIPTION IS REFUSED (400 `invalid_description`), even
   * though the column itself permits the empty string. `""` is what live
   * search writes when a source stated no description, and it means "we
   * looked and there was nothing" -- a legitimate state that is still
   * scorable (migration 1797700000000's header makes that explicit). A
   * HUMAN sending an empty box means something different and much more
   * likely to be an accident: a mis-click, a failed paste, or a clipboard
   * that was empty. Accepting it would promote the row to scorable on the
   * strength of nothing, and then spend an Anthropic call per checked
   * resume scoring a resume against an empty posting. Refusing it costs
   * the user one sentence and nothing else. The consequence, stated rather
   * than hidden: this route can create and replace a description but it
   * cannot REMOVE one, and nothing in this ticket can -- removing a
   * posting is "un-promote this application", a different operation with
   * different consequences (it would strand existing score rows), and it
   * is not something anyone has asked for.
   *
   * THE LENGTH CAP IS A STORE-SIZE CAP, not a judgement about postings.
   * See MAX_JOB_DESCRIPTION_LENGTH.
   *
   * NOTHING HERE LOGS THE TEXT. A job description that arrived by email is
   * third-party content, and the message it arrived in carries a
   * recruiter's name, address and signature (this ticket's own PRIVACY
   * note). The one log line records the application id and the character
   * count -- enough to answer "did the save land and roughly how big was
   * it", nothing that reproduces the content. `err.code`/`err.constraint`
   * on a database failure, for the reason this codebase's Known Traps name
   * (a pg DatabaseError's `.name` is literally the string "error").
   */
  app.put<{ Params: { id: string }; Body: unknown }>(
    "/applications/:id/job-description",
    { preHandler: [requireSession, requireResume] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }

      const parsed = parseJobDescriptionBody(request.body);
      if (!parsed.ok) {
        return badRequest(reply, "invalid_description", parsed.message);
      }

      const applicationNotFound = (): FastifyReply =>
        reply.code(404).send({
          error: "application_not_found",
          message: "No application with that id exists for this account.",
        });

      let result: Awaited<ReturnType<typeof saveApplicationJobDescriptionForUser>>;
      try {
        result = await saveApplicationJobDescriptionForUser(
          user.id,
          request.params.id,
          parsed.description,
        );
      } catch (err) {
        // The same delete-concurrently race POST /posting-clicks documents:
        // the application exists when the INSERT ... SELECT reads it and is
        // gone before the foreign-key check runs, which raises 23503 rather
        // than returning zero rows.
        if (err instanceof DatabaseError && err.code === "23503") {
          request.log.info(
            { code: err.code, constraint: err.constraint },
            "job description: application was deleted concurrently, answering application_not_found",
          );
          return applicationNotFound();
        }
        throw err;
      }

      if (!result.ok) return applicationNotFound();

      // The id and a length. Never the text -- see this route's doc comment.
      request.log.info(
        { applicationId: request.params.id, descriptionChars: parsed.description.length },
        "job description saved",
      );

      // SCORE IT (ticket 8c8a3f8). Synchronous call, void return, nothing
      // awaited and nothing to catch: the scheduler's own
      // scoreApplicationOnSave documents why, and src/search/scheduler.ts's
      // sweep() documents the underlying discipline. The two properties
      // that matter at THIS call site:
      //  - the `reply.code(200)` below is reached without waiting for any
      //    part of scoring, because there is no `await` between here and
      //    it; and
      //  - a scorer that fails, or a scheduler that throws synchronously,
      //    must not turn a save that already succeeded into a 500. The
      //    try/catch is that second property, and it is not theatre: this
      //    is the last statement before the response, so an exception here
      //    would be reported to the user as a failed save of a description
      //    that is, in fact, saved.
      try {
        deps.scoreApplicationOnSave(user.id, request.params.id);
      } catch (err) {
        request.log.warn(
          { applicationId: request.params.id, errorName: (err as Error)?.name },
          "job description saved, but scheduling its scoring threw",
        );
      }

      return reply.code(200).send({
        applicationId: request.params.id,
        // Always true on a successful save: the row this just wrote IS the
        // capability (see ApplicationResponse.hasPosting in shared).
        hasPosting: true,
        description: parsed.description,
      } satisfies ApplicationJobDescriptionResponse);
    },
  );

  /**
   * Deletes one of the signed-in user's applications, FINALLY (ticket
   * 945e806). The dashboard's "Delete" button, behind a confirmation that
   * names the company and the role, is its only caller.
   *
   * Nothing in this app could remove an application before this route
   * existed, which made a standing justification across three merged tickets
   * only half true: ed55128 errs toward creating a duplicate rather than
   * merging because "a wrong duplicate is visible and deletable while a
   * wrong merge silently loses a real application". The first half was true;
   * the second is what this route makes true.
   *
   * DELETE, not POST: unlike "not interested" just above -- which APPENDS an
   * immutable status event and so is honestly a creation -- this removes a
   * resource and nothing else. 204 with no body for the same reason; there
   * is no post-delete state of this application to report, and a `{deleted:
   * true}` body would only invite a client to believe there might be one.
   *
   * Same preHandler chain as the two routes above (requireSession then
   * requireResume): this is dashboard surface, gated exactly the way the
   * rest of it is.
   *
   * WHAT GOES WITH IT, and this is a decision rather than an accident of the
   * schema -- see src/applications/delete.ts's header and
   * test/delete-application.test.ts, which pins the list.
   */
  app.delete<{ Params: { id: string } }>(
    "/applications/:id",
    { preHandler: [requireSession, requireResume] },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid application id.");
      }

      const result = await deleteApplication(user.id, request.params.id);

      if (!result.ok) {
        // Deliberately the same response whether the id simply doesn't exist
        // or belongs to a different user -- never a signal this endpoint
        // exists under someone else's account. Identical posture, and
        // identical wording, to the not-interested route above.
        return reply.code(404).send({
          error: "application_not_found",
          message: "No application with that id exists for this account.",
        });
      }

      // The id and a count, never the company or the role: an application's
      // employer and job title are the user's own data and this log line is
      // not the place for them. `importMessagesMarked` is the one thing
      // worth having here -- it says whether the delete also closed an
      // email-import candidate off, which is the part most likely to be
      // asked about if a deleted row ever appears to come back.
      request.log.info(
        { applicationId: request.params.id, importMessagesMarked: result.importMessagesMarked },
        "application deleted",
      );

      return reply.code(204).send();
    },
  );
}
