import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * search_runs: one row per execution of the live job search (ticket
 * 615f83c, epic c8d2314), written by runJobSearch (src/search/run.ts).
 * It backs the "last search: manual at [time] -- found X new, these sources
 * failed" line the epic's button UX calls for (tickets 395fabc/8d8d3d1).
 * Rows are history, not current state: every run appends one.
 *
 * COLUMNS, and why each has the shape it has:
 *
 *  - id: uuid with gen_random_uuid(), like users/applications. Unlike
 *    status_events nothing orders runs by id; started_at does that.
 *
 *  - user_id: FK to users, ON DELETE CASCADE. A run means nothing without
 *    its user, same as search_preferences.
 *
 *  - triggered_by: text, CHECK 'manual' | 'scheduled'. Only 'manual' is
 *    reachable today (the "Run search now" button). 'scheduled' exists so
 *    the later automatic-runs preference the epic describes needs no schema
 *    change. A CHECK on text rather than a Postgres enum, matching
 *    status_events.status/source: a CHECK is replaced with a plain
 *    drop/add in one transaction, while removing an enum value cannot be
 *    done at all.
 *
 *  - started_at: NOT NULL, default now(). Set by the INSERT that opens the
 *    run, before any adapter is called.
 *
 *  - completed_at: NULLABLE. NULL means the run is still in flight, which
 *    is what lets ticket 395fabc report "running" from the database alone.
 *    A row left NULL forever means the process died mid-run (runJobSearch
 *    closes the row in every path where it is still alive); this table
 *    does not try to detect or repair that, and a reader should treat a
 *    very old NULL as abandoned rather than running.
 *
 *  - source_results: jsonb, NOT NULL, default '{}'. Keyed by data source
 *    id: `{ [dataSourceId]: { foundCount, matchedCount, newCount,
 *    failedCount, postingErrors: [{ jobUrl, error }], error } }`
 *    (SearchRunSourceResult in src/db/types.ts documents each field:
 *    failedCount counts postings the database rejected as data,
 *    postingErrors describes the first few of them, and error is the
 *    source's fetch failure, or null). Every string in it is sanitized for
 *    jsonb on the way in (finishSearchRun, src/db/queries.ts).
 *    jsonb rather than a child table because it is written once per run as
 *    a whole, read back as a whole for one status line, and never queried
 *    per source across runs. If that last part changes (e.g. "which source
 *    fails most often"), a child table is the upgrade, not more jsonb
 *    operators. An empty object is a real state: a run that had nothing to
 *    search (no saved titles, no selected sources) called no adapters.
 *
 *  - new_application_count: integer, NOT NULL, default 0, CHECK >= 0. The
 *    total across sources, stored rather than summed from source_results
 *    so the one number the UI shows never depends on parsing jsonb.
 *
 *  - error: text, NULLABLE. A RUN-level failure (the database went away
 *    mid-run), as opposed to one source failing, which lives in that
 *    source's own `error` inside source_results and does NOT fail the run
 *    (epic decision: one flaky job board never blocks the rest). A run is:
 *    in flight (completed_at NULL), failed (completed, error set), or
 *    completed (completed, error NULL). The CHECK below rules out the
 *    fourth combination, "failed but still in flight".
 *
 * Index on (user_id, started_at DESC): the only read this table has is
 * "this user's most recent run(s)".
 */
const TRIGGERS = ["manual", "scheduled"] as const;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(
    "search_runs",
    {
      id: {
        type: "uuid",
        primaryKey: true,
        default: pgm.func("gen_random_uuid()"),
      },
      user_id: {
        type: "uuid",
        notNull: true,
        references: "users",
        onDelete: "CASCADE",
      },
      triggered_by: {
        type: "text",
        notNull: true,
        check: `triggered_by IN (${TRIGGERS.map((trigger) => `'${trigger}'`).join(", ")})`,
      },
      started_at: {
        type: "timestamptz",
        notNull: true,
        default: pgm.func("now()"),
      },
      completed_at: {
        type: "timestamptz",
      },
      source_results: {
        type: "jsonb",
        notNull: true,
        default: pgm.func("'{}'::jsonb"),
      },
      new_application_count: {
        type: "integer",
        notNull: true,
        default: 0,
        check: "new_application_count >= 0",
      },
      error: {
        type: "text",
      },
    },
    {
      constraints: {
        check: "error IS NULL OR completed_at IS NOT NULL",
      },
    },
  );

  pgm.createIndex("search_runs", ["user_id", { name: "started_at", sort: "DESC" }]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("search_runs");
}
