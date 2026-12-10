import type {
  ApplicationResponse,
  ApplicationStatusEventResponse,
  LevelFit,
  ListApplicationsResponse,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import {
  APPLICATION_SORT_ORDERS,
  type ApplicationSortOrder,
  getApplicationStatusHistory,
  listApplicationsForUser,
  listResumeScoresForApplications,
  markApplicationNotInterested,
} from "../db/queries.js";
import type { ApplicationResumeScore } from "../db/types.js";
import { requireResume } from "../resumes/routes.js";

// The response types (ApplicationResponse, ApplicationStatusEventResponse,
// ListApplicationsResponse, StatusEventSource) live in packages/shared, not
// here -- apps/web depends only on @friendly-job-finder/shared, not on
// apps/api, so the wire contract has to live where apps/web can actually
// import it. See that package's src/index.ts for the documented shape.
//
// THE TWO TYPES THIS TICKET (2b94cb8) ADDS ARE DECLARED LOCALLY, BELOW,
// rather than in packages/shared, for exactly the reason ticket 63b9edb
// declared ResumeSummaryResponse/ListResumesResponse locally and the epic
// then blessed: `packages/shared` is a parallel-agent conflict surface and
// is owned, for this epic, by child E (7dff538). The moment a web caller
// needs these shapes -- child F, the Bars card -- whoever lands first
// MOVES them into packages/shared and imports them back here, rather than
// re-declaring them on the web side. See epic 2876bb5's "REQUIREMENT FOR
// CHILDREN B AND E" comment for the same rule applied to the resume types;
// the field set below is the one child F should move verbatim.

interface ListApplicationsQuery {
  limit?: string;
  offset?: string;
  sort?: string;
}

/**
 * One checked resume's score for one application, on the wire (ticket
 * 2b94cb8, epic 2876bb5). Mirrors ApplicationResumeScore in
 * src/db/types.ts field for field, with Date serialised as an ISO string
 * like every other timestamp in this response.
 *
 * ONE ENTRY PER RESUME THE USER HAS CHECKED FOR SCORING, scored or not --
 * see `resumeScores` on ApplicationWithResumeScoresResponse below for the
 * contract and why it is shaped for child F's Bars layout.
 */
export interface ApplicationResumeScoreResponse {
  resumeId: string;
  /** The user's own label for the resume (resumes.name). May need truncating to fit a bar -- epic decision 11. */
  resumeName: string;
  /** 0-100, or null when this resume has not scored this job yet. NEVER read as falsy: 0 is a real score. */
  matchScore: number | null;
  rationale: string | null;
  levelFit: LevelFit | null;
  levelFitNote: string | null;
  strengths: string[] | null;
  gaps: string[] | null;
  /** ISO 8601, or null when this pair is not scored yet. */
  scoredAt: string | null;
}

/**
 * GET /applications's per-application shape as of ticket 2b94cb8: shared's
 * ApplicationResponse plus the per-resume scores.
 *
 * `extends ApplicationResponse` rather than replacing it, which deserves
 * its reasons stated, because a reader will ask why the six flat
 * match-scoring fields are still here when the columns behind them are
 * gone:
 *
 *  1. They are still on the wire, with the SAME meaning they always had at
 *     this level -- "this job's match score" -- now DERIVED from the best
 *     score across the user's checked resumes (epic decision 3: a job
 *     ranks by its strongest resume match). All six come from the SAME
 *     winning resume, so ApplicationResponse's documented "null iff
 *     matchScore is null" contract still holds exactly.
 *  2. apps/web's DashboardPage.tsx reads `matchScore`/`rationale` today
 *     and is owned by child F, not by this ticket. Dropping the fields
 *     here would not even be a COMPILE error over there (shared's type is
 *     unchanged); it would be a silent runtime change, with
 *     `matchScore === null` -- the check ticket 12f2508 was careful to
 *     write as `!== null` -- becoming `undefined !== null`, i.e. every
 *     application rendering as scored with an `undefined% match` badge.
 *     Keeping them populated is what makes this ticket's wire change
 *     purely ADDITIVE for the existing dashboard.
 *
 * Child F should read `resumeScores` and can then retire the flat six.
 */
interface ApplicationWithResumeScoresResponse extends ApplicationResponse {
  /**
   * EXACTLY the resumes the user currently has checked for scoring
   * (resumes.selected_for_scoring, at most 3 -- epic decision 1), newest
   * upload first, each with this job's score against it or nulls if that
   * pair has not been scored yet.
   *
   * No second round trip is needed to render the Bars card: the checked
   * set, each resume's display name, and each score all arrive here. An
   * empty array means the user has nothing checked -- which, until ticket
   * 2d37e3f auto-selects a new user's first resume, is what a brand-new
   * account looks like.
   *
   * A score for a resume the user has since UNCHECKED is not included
   * (and not deleted -- re-checking brings it back). See
   * listResumeScoresForApplications in src/db/queries.ts.
   */
  resumeScores: ApplicationResumeScoreResponse[];
  /**
   * The highest matchScore among `resumeScores`, or null if none of them
   * is scored -- epic decision 3's sort key, and the score the flat
   * `matchScore` field above also carries. Provided so a client does not
   * have to re-derive "which bar wins" (epic decision 12: the winning
   * resume's bar is the one that brightens to gold).
   */
  bestMatchScore: number | null;
}

interface ListApplicationsWithResumeScoresResponse
  extends Omit<ListApplicationsResponse, "applications"> {
  applications: ApplicationWithResumeScoresResponse[];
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

export function registerApplicationRoutes(app: FastifyInstance): void {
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

      // One getApplicationStatusHistory call per application. Fine at this
      // scale (bounded by `limit`, at most MAX_LIMIT per page) -- a single
      // batched query joining status_events for every application on the
      // page would save round trips but is not worth the complexity until a
      // real page-load latency problem shows up.
      const applicationResponses = await Promise.all(
        applications.map(async (application): Promise<ApplicationWithResumeScoresResponse> => {
          const fullHistory = await getApplicationStatusHistory(application.id);
          const latest = fullHistory.at(-1) ?? null;
          const resumeScores = scoresByApplication.get(application.id) ?? [];
          // Epic decision 3: a job's headline score IS its strongest
          // checked-resume match. All six flat fields come from that one
          // winning resume, never mixed across resumes, which is what
          // keeps shared ApplicationResponse's "null iff matchScore is
          // null" contract true -- see
          // ApplicationWithResumeScoresResponse's own doc comment for why
          // the flat six are still here at all.
          const winner = bestScore(resumeScores);
          return {
            id: application.id,
            company: application.company,
            role: application.role,
            notes: application.notes,
            jobUrl: application.jobUrl,
            createdAt: application.createdAt.toISOString(),
            currentStatus: latest?.status ?? null,
            matchScore: winner?.matchScore ?? null,
            rationale: winner?.rationale ?? null,
            levelFit: winner?.levelFit ?? null,
            levelFitNote: winner?.levelFitNote ?? null,
            strengths: winner?.strengths ?? null,
            gaps: winner?.gaps ?? null,
            bestMatchScore: winner?.matchScore ?? null,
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
      } satisfies ListApplicationsWithResumeScoresResponse;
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
}
