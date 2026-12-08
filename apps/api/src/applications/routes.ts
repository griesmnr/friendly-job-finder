import type {
  ApplicationResponse,
  ApplicationStatusEventResponse,
  ListApplicationsResponse,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import {
  getApplicationStatusHistory,
  listApplicationsForUser,
  markApplicationNotInterested,
} from "../db/queries.js";
import { requireResume } from "../resumes/routes.js";

// The response types (ApplicationResponse, ApplicationStatusEventResponse,
// ListApplicationsResponse, StatusEventSource) live in packages/shared, not
// here -- apps/web depends only on @friendly-job-finder/shared, not on
// apps/api, so the wire contract has to live where apps/web can actually
// import it. See that package's src/index.ts for the documented shape.

interface ListApplicationsQuery {
  limit?: string;
  offset?: string;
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

// applications.id is a `uuid` column (see create-applications migration) --
// checked here, before ever reaching Postgres, so a malformed id 400s with
// a clear error instead of Postgres's own "invalid input syntax for type
// uuid" leaking through as a raw, unhandled 500 (the same "never let a raw
// SQLSTATE reach the client" concern parseOffset's MAX_OFFSET clamp above
// exists for).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerApplicationRoutes(app: FastifyInstance): void {
  /**
   * The authenticated user's applications, newest-created first, each with
   * its current status and a short recent history. Requires a valid
   * session -- requireSession answers 401 before this handler ever runs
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
      const limit = limitResult.value;
      const offset = offsetResult.value;

      const { applications, total } = await listApplicationsForUser(user.id, { limit, offset });

      // One getApplicationStatusHistory call per application. Fine at this
      // scale (bounded by `limit`, at most MAX_LIMIT per page) -- a single
      // batched query joining status_events for every application on the
      // page would save round trips but is not worth the complexity until a
      // real page-load latency problem shows up.
      const applicationResponses = await Promise.all(
        applications.map(async (application): Promise<ApplicationResponse> => {
          const fullHistory = await getApplicationStatusHistory(application.id);
          const latest = fullHistory.at(-1) ?? null;
          return {
            id: application.id,
            company: application.company,
            role: application.role,
            notes: application.notes,
            jobUrl: application.jobUrl,
            createdAt: application.createdAt.toISOString(),
            currentStatus: latest?.status ?? null,
            // Match-scoring fields (ticket 12f2508, epic 9e55f38 child 4 of
            // 5) -- passed straight through from the Application the query
            // layer already loaded; see Application's own doc comment in
            // src/db/types.ts for the all-six-null-together contract.
            matchScore: application.matchScore,
            rationale: application.rationale,
            levelFit: application.levelFit,
            levelFitNote: application.levelFitNote,
            strengths: application.strengths,
            gaps: application.gaps,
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
}
