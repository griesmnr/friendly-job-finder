import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips the widen-status-events-status-check migration: up (the full
// history, from scratch) -> down (just this one) -> up, entirely inside a
// throwaway Postgres schema -- never against `public`, the schema every
// other test file in this suite (db.test.ts, applications.test.ts, ...)
// reads and writes. Needs the same real, reachable Postgres as
// test/db.test.ts (see that file's header for setup); `public` does NOT
// need to already be migrated for this file to run, since it builds its
// own copy of the schema from scratch.
//
// Two things an earlier version of this file got wrong, both now fixed:
//
// 1. It ran this round-trip against the SHARED `public` schema. Rolling an
//    OLDER migration's `down` back while a NEWER one stays applied (which
//    is exactly what happens here, since this migration was not the most
//    recent one at every point in this repo's history, and won't be again
//    the moment the next migration lands) leaves a GAP in node-pg-migrate's
//    recorded run order. Any subsequent `up` -- including this test's own
//    follow-up `up`, and every real `migrate:up` afterward -- then fails
//    checkOrder: "Not run migration ... is preceding already run migration
//    ...". Turning checkOrder off doesn't help: the migration would just
//    get re-recorded out of order, and the NEXT ordinary migrate:up would
//    hit the same error from a different angle. There is no safe way to
//    roll an interior migration back and forward again while a later one
//    stays applied. Running entirely inside a disposable schema (built via
//    node-pg-migrate's own `schema`/`createSchema` options) means this can
//    never happen to the real database no matter what goes wrong in here --
//    worth doing on its own, independent of point 2, since a destructive
//    migration round-trip is risky to run against a schema other suites
//    depend on, regardless of ordering bugs.
// 2. Even inside an isolated schema, the SAME checkOrder problem recurs the
//    moment a migration newer than this one exists in apps/api/migrations/
//    -- building the isolated schema from the full, current migration
//    history would apply that newer migration too, and this migration
//    would once again not be the newest thing applied when `down` runs.
//    So this file checks, from the migrations directory itself (not from
//    any database state), whether this migration is CURRENTLY the newest
//    one that exists. If it isn't, the round-trip is skipped outright with
//    a clear reason, rather than silently doing nothing useful or
//    (im)plausibly corrupting its own throwaway schema. Whoever adds the
//    next migration should either accept that this test now skips, or move
//    this coverage to a new migrate.test.ts of their own that targets
//    their migration instead.
// --------------------------------------------------------------------------

const MIGRATION_NAME = "1796343673134_widen-status-events-status-check";
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

// A fresh, disposable schema per test run. Randomized (not just a fixed
// name like "migrate_test") so a previous run that crashed before its
// afterAll cleanup ran can never collide with this one -- worst case, it
// leaves an orphaned `migrate_test_...` schema behind, harmless and
// identifiable, instead of a confusing conflict.
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();

function isWidenMigrationCurrentlyNewest(): boolean {
  const migrationFileNames = readdirSync(MIGRATIONS_DIR).filter((name) =>
    /^\d+_.+\.ts$/.test(name),
  );
  const sortedByTimestamp = [...migrationFileNames].sort((a, b) => {
    const timestampOf = (name: string) => Number(name.split("_")[0]);
    return timestampOf(a) - timestampOf(b);
  });
  const newest = sortedByTimestamp.at(-1);
  return newest === `${MIGRATION_NAME}.ts`;
}

/**
 * Reads status_events' CHECK constraint definition from the given schema,
 * explicitly schema-qualified -- `pool` is a plain shared connection with
 * no particular `search_path`, so an unqualified `'status_events'::regclass`
 * would resolve against whatever schema its session defaults to (normally
 * `public`), not TEMP_SCHEMA. Qualifying by hand is what actually keeps
 * this test's queries inside its own throwaway schema.
 */
async function statusCheckValues(schema: string): Promise<string[]> {
  const result = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition
     FROM pg_constraint
     WHERE conrelid = $1::regclass
       AND conname = 'status_events_status_check'`,
    [`"${schema}".status_events`],
  );
  expect(result.rows).toHaveLength(1);
  return Array.from(
    result.rows[0].definition.matchAll(/'([^']*)'::text/g),
    (match) => match[1],
  ).sort();
}

function migrate(direction: "up" | "down", opts: { file?: string } = {}): Promise<unknown> {
  return runner({
    databaseUrl: readPostgresConfig(),
    dir: MIGRATIONS_DIR,
    migrationsTable: "pgmigrations",
    // Confines every table/constraint this creates, and every migration
    // this runs, to TEMP_SCHEMA -- node-pg-migrate SETs search_path to it
    // for the duration of the run, and creates the migrations-tracking
    // table there too (migrationsSchema defaults to `schema`).
    schema: TEMP_SCHEMA,
    createSchema: true,
    direction,
    singleTransaction: true,
    verbose: false,
    ...opts,
  });
}

beforeAll(async () => {
  try {
    await pool.query("SELECT 1");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `migrate.test.ts needs a real, reachable Postgres to run against (it builds its own throwaway schema, so Postgres itself just needs to be up). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: make sure Postgres is running and reachable, and POSTGRES_HOST/PORT/USER/PASSWORD/DB are set (see .env.example).`,
    );
  }
});

afterAll(async () => {
  // Unconditional cleanup of the throwaway schema, regardless of whether
  // the test above passed, failed, or never ran (skipped). CASCADE since
  // it may contain a full copy of every table every migration creates.
  await pool.query(`DROP SCHEMA IF EXISTS "${TEMP_SCHEMA}" CASCADE`);
  await closePool();
});

describe("widen-status-events-status-check migration", () => {
  it.skipIf(!isWidenMigrationCurrentlyNewest())(
    "round-trips cleanly in an isolated schema: up (full history, from scratch) -> down (just this one) -> up -- skipped once a newer migration exists, since rolling an interior migration back while a later one stays applied violates node-pg-migrate's run-order invariant",
    async () => {
      // Builds the FULL migration history, not just status_events in
      // isolation: this migration ALTERs a table an earlier migration
      // creates, so testing it alone would mean hand-reconstructing that
      // table here and silently drifting from create-status-events.ts over
      // time. Running the real, current migration directory end-to-end is
      // also what proves this migration works against the actual sequence
      // a real database goes through, not an approximation of it.
      await migrate("up");

      const widened = await statusCheckValues(TEMP_SCHEMA);
      expect(widened).toEqual(
        [
          "applied",
          "backlog",
          "closed",
          "heard_back",
          "interviewing",
          "needs_action",
          "offer",
          "rejected",
        ].sort(),
      );

      // down(): narrows back to the original 4. Scoped to exactly this
      // migration via `file` (not `count`, which means "whichever
      // migration is most recent" and would silently target the wrong one
      // the moment a newer migration exists -- though the skip above means
      // that scenario never reaches this line in the first place; `file`
      // is kept anyway as the correct, explicit way to say "this one").
      await migrate("down", { file: MIGRATION_NAME });

      // try/finally from here: if the assertion below throws, this
      // throwaway schema -- NOT any schema another test file depends on --
      // is sitting narrowed to the old 4-value constraint. The finally
      // re-widens unconditionally so a mid-test assertion failure can't
      // even leave THIS schema stuck; afterAll drops the whole schema
      // regardless as a second line of defense either way.
      try {
        const narrowed = await statusCheckValues(TEMP_SCHEMA);
        expect(narrowed).toEqual(["applied", "interviewing", "offer", "rejected"].sort());
      } finally {
        // up(): re-widens. Safe to target by `file` alone (no ordering
        // hazard): this migration is confirmed newest-in-the-directory by
        // the skip guard above, and nothing newer was ever applied in THIS
        // schema, so there is no later migration to create a run-order gap
        // against.
        await migrate("up", { file: MIGRATION_NAME });
      }

      // Must land back on exactly the same 8-value set as before down()
      // ran -- the whole point of a round-trip test.
      const rewidened = await statusCheckValues(TEMP_SCHEMA);
      expect(rewidened).toEqual(widened);
    },
  );
});
