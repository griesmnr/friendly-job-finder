import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * search_preferences: one row per user, the "search helper" half of the
 * onboarding-step-3 ticket (6fd665c) -- a user's current job-search
 * preferences, overwritten in place on every save rather than kept as
 * history (see upsertSearchPreferences in src/db/queries.ts).
 *
 * user_id is the PRIMARY KEY, not a separate uuid id column + a unique
 * index on user_id -- this table is defined as "one row per user" from the
 * start, so the natural key IS the primary key, and it also makes the
 * upsert in src/db/queries.ts a plain `ON CONFLICT (user_id)`.
 *
 * Column shape deliberately mirrors the reference repo's SearchCriteria
 * type (llm-job-search-orchestrator, packages/shared/src/index.ts) for
 * titleInclude/nearLocations/remoteOk -- see the ticket body for the exact
 * fields reused and the fields explicitly left out (titleExclude,
 * expandMetroAreas, commitmentIn, frequency/scheduling). NO min_salary
 * column: that field was in the ticket's original body but removed from
 * scope in a follow-up comment (see git-bug 6fd665c, comment #1) before
 * any of this was built -- it gets its own migration in its own future
 * ticket, not a column added here preemptively.
 *
 * All four columns default to "nothing selected yet" (empty array / false)
 * rather than being nullable: a user who has saved preferences with, say,
 * zero data sources selected (explicitly allowed per the ticket's
 * acceptance criteria) and a user who has never saved anything at all are
 * different states today only in whether a row exists -- GET /preferences
 * treats "no row" the same as "a row with every field at its empty
 * default" (see findSearchPreferences's caller in
 * src/preferences/routes.ts), so nothing here needs NULL to mean anything.
 *
 * data_sources stores adapter ids as plain text, not a Postgres enum or a
 * CHECK constraint -- validation that a submitted id is one of the 8 known
 * adapters happens at the API layer (src/preferences/routes.ts), matching
 * this app's existing convention of validating request input in the route
 * rather than the schema (see parseLimit/parseOffset in
 * src/applications/routes.ts). That keeps adding a 9th adapter later a
 * one-file change (the shared DATA_SOURCE_IDS list) instead of also
 * requiring a migration.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("search_preferences", {
    user_id: {
      type: "uuid",
      primaryKey: true,
      references: "users",
      onDelete: "CASCADE",
    },
    title_include: {
      type: "text[]",
      notNull: true,
      default: pgm.func("'{}'::text[]"),
    },
    near_locations: {
      type: "text[]",
      notNull: true,
      default: pgm.func("'{}'::text[]"),
    },
    remote_ok: {
      type: "boolean",
      notNull: true,
      default: false,
    },
    data_sources: {
      type: "text[]",
      notNull: true,
      default: pgm.func("'{}'::text[]"),
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    updated_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("search_preferences");
}
