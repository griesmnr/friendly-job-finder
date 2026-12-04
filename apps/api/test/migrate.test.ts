import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips the widen-status-events-status-check migration against a
// real Postgres: up (already applied) -> down -> up. Needs the same real,
// reachable Postgres as test/db.test.ts (see that file's header for setup)
// -- and, for `down` then `up` to be meaningful, that Postgres must already
// be migrated to current HEAD before this test runs (the normal state
// after `migrate:up`).
//
// Targets this ONE migration by name (MIGRATION_NAME, passed as
// node-pg-migrate's `file` option) rather than by `count: 1`. `count: 1`
// means "whichever migration is most recent" -- the moment a newer
// migration is added to this repo, a count-based down here would silently
// start rolling back THAT migration instead of this one, and the
// assertions below would fail confusingly (or, worse, succeed against the
// wrong migration) without anyone understanding why just from reading this
// file. Targeting by name is immune to that: it rolls back/reapplies
// exactly this migration, full stop, regardless of what else exists.
//
// Deliberately does NOT unwind the whole migration history: that would
// drop users/applications/sessions/google_oauth_tokens too, which other
// test files sharing this same database assume exist. vitest.config.ts's
// fileParallelism: false means test files never run concurrently against
// this DB, but this suite still has to leave the schema fully migrated
// when it's done, for whichever suite runs next -- see the try/finally
// below.
// --------------------------------------------------------------------------

const MIGRATION_NAME = "1796343673134_widen-status-events-status-check";

const pool = getPool();

async function statusCheckValues(): Promise<string[]> {
  const result = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition
     FROM pg_constraint
     WHERE conrelid = 'status_events'::regclass
       AND conname = 'status_events_status_check'`,
  );
  expect(result.rows).toHaveLength(1);
  return Array.from(
    result.rows[0].definition.matchAll(/'([^']*)'::text/g),
    (match) => match[1],
  ).sort();
}

function migrateThisOne(direction: "up" | "down"): Promise<unknown> {
  return runner({
    databaseUrl: readPostgresConfig(),
    dir: new URL("../migrations", import.meta.url).pathname,
    migrationsTable: "pgmigrations",
    direction,
    // Scopes this run to exactly MIGRATION_NAME -- see the file header on
    // why this is `file`, not `count`.
    file: MIGRATION_NAME,
    singleTransaction: true,
    verbose: false,
  });
}

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM status_events LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `migrate.test.ts needs a real, migrated Postgres to run against. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: 1) make sure Postgres is running and reachable, 2) make sure POSTGRES_HOST/PORT/USER/PASSWORD/DB are set (see .env.example), 3) run migrations against it: "pnpm --filter @friendly-job-finder/api migrate:up".`,
    );
  }
});

afterAll(async () => {
  await closePool();
});

describe("widen-status-events-status-check migration", () => {
  it("round-trips cleanly: up (already applied) -> down -> up, named by migration file so a later migration can't hijack it", async () => {
    // Sanity check: the suite assumes the DB starts at current HEAD, i.e.
    // this migration already applied and the constraint already widened to
    // all 8 statuses.
    const widened = await statusCheckValues();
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

    // down(): narrows back to the original 4. Safe here because nothing in
    // this test (or the rest of the suite, which never runs concurrently
    // with this file) has written a row using one of the 4 new values.
    await migrateThisOne("down");

    // try/finally from here: if the assertion below throws, the database
    // is sitting narrowed to the old 4-value constraint. Without the
    // finally, every OTHER test file sharing this database (db.test.ts,
    // applications.test.ts, ...) would then fail in confusing,
    // unrelated-looking ways -- a wrong status rejected, a schema-drift
    // test failing -- with no hint that THIS test left things that way.
    // The finally re-widens unconditionally so this suite always hands the
    // database back in the same migrated state it found it in, pass or
    // fail.
    try {
      const narrowed = await statusCheckValues();
      expect(narrowed).toEqual(["applied", "interviewing", "offer", "rejected"].sort());
    } finally {
      // up(): re-widens. If THIS throws, the database is genuinely left
      // narrowed -- there's no further fallback for a broken up() -- but
      // that failure will be loud (this call's own rejection) rather than
      // silent.
      await migrateThisOne("up");
    }

    // Must land back on exactly the same 8-value set as before down() ran
    // -- the whole point of a round-trip test.
    const rewidened = await statusCheckValues();
    expect(rewidened).toEqual(widened);
  });
});
