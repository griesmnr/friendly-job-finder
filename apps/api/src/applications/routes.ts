import type { ApplicationStatus } from "@friendly-job-finder/shared";
import type { FastifyInstance } from "fastify";
import { requireSession } from "../auth/session.js";
import { getApplicationStatusHistory, listApplicationsForUser } from "../db/queries.js";
import type { StatusEventSource } from "../db/types.js";

/**
 * GET /applications's response shape.
 *
 * `currentStatus` is the most recently detected status (null for an
 * application with no status events logged yet -- e.g. just created).
 * `statusHistory` is intentionally short: the most recent
 * STATUS_HISTORY_LIMIT events only, oldest-first, so the dashboard list can
 * render a timeline without pulling an application's entire history for
 * every row. A future "show full history" affordance can always call
 * GET /applications/:id/history (not built yet) for the rest.
 */
export interface ApplicationStatusEventResponse {
  id: string;
  status: ApplicationStatus;
  detectedAt: string;
  source: StatusEventSource;
  rawNote: string | null;
}

export interface ApplicationResponse {
  id: string;
  company: string;
  role: string;
  notes: string | null;
  createdAt: string;
  currentStatus: ApplicationStatus | null;
  statusHistory: ApplicationStatusEventResponse[];
}

export interface ListApplicationsResponse {
  applications: ApplicationResponse[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
  };
}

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
 * machinery. 20 keeps a first load light; 100 is a ceiling so a client can't
 * force an unbounded query by passing an absurd limit.
 */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/** How many of an application's most recent status events ride along in the list response. */
const STATUS_HISTORY_LIMIT = 5;

function parseLimit(raw: string | undefined): number {
  if (raw === undefined || raw === "") {
    return DEFAULT_LIMIT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_LIMIT;
  }
  return Math.min(parsed, MAX_LIMIT);
}

function parseOffset(raw: string | undefined): number {
  if (raw === undefined || raw === "") {
    return 0;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return 0;
  }
  return parsed;
}

export function registerApplicationRoutes(app: FastifyInstance): void {
  /**
   * The authenticated user's applications, newest-created first, each with
   * its current status and a short recent history. Requires a valid
   * session -- requireSession answers 401 before this handler ever runs
   * for an unauthenticated request.
   */
  app.get<{ Querystring: ListApplicationsQuery }>(
    "/applications",
    { preHandler: requireSession },
    async (request): Promise<ListApplicationsResponse> => {
      // Sound: requireSession either populated this or already replied 401,
      // in which case this handler does not run.
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const limit = parseLimit(request.query.limit);
      const offset = parseOffset(request.query.offset);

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
            createdAt: application.createdAt.toISOString(),
            currentStatus: latest?.status ?? null,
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
      };
    },
  );
}
