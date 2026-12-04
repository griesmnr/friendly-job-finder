import {
  DATA_SOURCE_IDS,
  type DataSourceId,
  type SearchPreferencesResponse,
  isDataSourceId,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import { findSearchPreferences, upsertSearchPreferences } from "../db/queries.js";

// GET/PUT /preferences: the "search helper" half of onboarding step 3
// (ticket 6fd665c). Pure preference capture -- no search execution, no
// adapters run from here. NO salary field anywhere in this file: min_salary
// was in the ticket's original body but was removed from scope in a
// follow-up comment before any of this was built (git-bug 6fd665c, comment
// #1) -- it is not a TODO, it is a field that does not exist here on
// purpose.

/** A save request's raw JSON body, before any of it is trusted. */
interface SavePreferencesBody {
  titleInclude?: unknown;
  nearLocations?: unknown;
  remoteOk?: unknown;
  dataSources?: unknown;
}

/** What GET /preferences answers for a user who has never saved anything yet. */
const DEFAULT_PREFERENCES: SearchPreferencesResponse = {
  titleInclude: [],
  nearLocations: [],
  remoteOk: false,
  dataSources: [],
};

type FieldResult<T> = { ok: true; value: T } | { ok: false; message: string };

function badRequest(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(400).send({ error, message });
}

/**
 * Validates `titleInclude`/`nearLocations`: both are a plain array of
 * non-empty strings, or omitted entirely (treated as "no restriction",
 * same as an empty array). Entries are trimmed -- a chip the web UI
 * collected via "type, then press Enter" can easily carry leading/trailing
 * whitespace, and storing it verbatim would make an otherwise-matching
 * phrase fail a future exact/trim-sensitive comparison for no reason the
 * user could see on screen.
 *
 * Rejects (400), rather than silently dropping, anything that isn't a
 * string or is empty after trimming -- same "a client sending garbage
 * should find out" rule applicable elsewhere in this app (see
 * src/applications/routes.ts's parseLimit/parseOffset).
 */
function parseStringList(raw: unknown, fieldName: string): FieldResult<string[]> {
  if (raw === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: `${fieldName} must be an array of strings.` };
  }

  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return { ok: false, message: `${fieldName} must be an array of strings.` };
    }
    const trimmed = entry.trim();
    if (trimmed === "") {
      return { ok: false, message: `${fieldName} entries must not be empty.` };
    }
    values.push(trimmed);
  }
  return { ok: true, value: values };
}

/** Validates `remoteOk`: a real boolean, or omitted (defaults to false). */
function parseRemoteOk(raw: unknown): FieldResult<boolean> {
  if (raw === undefined) {
    return { ok: true, value: false };
  }
  if (typeof raw !== "boolean") {
    return { ok: false, message: "remoteOk must be a boolean." };
  }
  return { ok: true, value: raw };
}

/**
 * Validates `dataSources`: an array of known adapter ids (DATA_SOURCE_IDS),
 * or omitted (defaults to none selected). An EMPTY array is explicitly
 * valid -- per the ticket's acceptance criteria, "selecting zero sources"
 * must not crash or be rejected; what zero sources means downstream is
 * deferred to whoever builds search execution. An UNKNOWN id, by contrast,
 * is rejected outright: silently dropping it would make a typo'd/stale
 * client-side id look like it saved successfully when it didn't.
 */
function parseDataSources(raw: unknown): FieldResult<DataSourceId[]> {
  if (raw === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "dataSources must be an array." };
  }

  const values: DataSourceId[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !isDataSourceId(entry)) {
      return {
        ok: false,
        message: `dataSources entries must be one of: ${DATA_SOURCE_IDS.join(", ")}.`,
      };
    }
    values.push(entry);
  }
  return { ok: true, value: values };
}

function toResponse(preferences: {
  titleInclude: string[];
  nearLocations: string[];
  remoteOk: boolean;
  dataSources: string[];
}): SearchPreferencesResponse {
  return {
    titleInclude: preferences.titleInclude,
    nearLocations: preferences.nearLocations,
    remoteOk: preferences.remoteOk,
    // Cast, not re-validated: every value that reaches a stored row either
    // came from parseDataSources above (this same request) or from an
    // earlier save that itself went through parseDataSources, so it is
    // already known-good. See SearchPreferences.dataSources's comment in
    // db/types.ts for the one way this invariant could in principle be
    // violated (a row written outside this module).
    dataSources: preferences.dataSources as DataSourceId[],
  };
}

export function registerPreferencesRoutes(app: FastifyInstance): void {
  /**
   * The signed-in user's current search preferences, or the all-empty
   * defaults if they have never saved any -- GET /preferences never 404s
   * for "no row yet", since "nothing configured" is a normal, expected
   * state for a brand-new user (see DEFAULT_PREFERENCES's comment).
   */
  app.get("/preferences", { preHandler: requireSession }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;

    const preferences = await findSearchPreferences(user.id);
    return preferences === null ? DEFAULT_PREFERENCES : toResponse(preferences);
  });

  /**
   * Saves the signed-in user's search preferences, overwriting whatever
   * was there before in full -- this is a "current state" row, not
   * history (see upsertSearchPreferences in db/queries.ts), so saving
   * twice with different values is expected to replace, not merge or
   * append.
   */
  app.put<{ Body: SavePreferencesBody }>(
    "/preferences",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const body = request.body ?? {};

      const titleIncludeResult = parseStringList(body.titleInclude, "titleInclude");
      if (!titleIncludeResult.ok) {
        return badRequest(reply, "invalid_title_include", titleIncludeResult.message);
      }
      const nearLocationsResult = parseStringList(body.nearLocations, "nearLocations");
      if (!nearLocationsResult.ok) {
        return badRequest(reply, "invalid_near_locations", nearLocationsResult.message);
      }
      const remoteOkResult = parseRemoteOk(body.remoteOk);
      if (!remoteOkResult.ok) {
        return badRequest(reply, "invalid_remote_ok", remoteOkResult.message);
      }
      const dataSourcesResult = parseDataSources(body.dataSources);
      if (!dataSourcesResult.ok) {
        return badRequest(reply, "invalid_data_sources", dataSourcesResult.message);
      }

      const saved = await upsertSearchPreferences({
        userId: user.id,
        titleInclude: titleIncludeResult.value,
        nearLocations: nearLocationsResult.value,
        remoteOk: remoteOkResult.value,
        dataSources: dataSourcesResult.value,
      });

      return toResponse(saved);
    },
  );
}
