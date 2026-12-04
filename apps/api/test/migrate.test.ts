import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips the MOST RECENT migration (widen-status-events-status-check)
// against a real Postgres: up -> down -> up. Needs the same real, reachable
// Postgres as test/db.test.ts (see that file's header for setup) -- and, for
// `down` then `up` to be meaningful, that Postgres must already be migrated
// to current HEAD before this test runs (the normal state after
// `migrate:up`).
//
// Rolls back/reapplies with count: 1 rather than the whole migration
// history on purpose: unwinding every migration would drop users/
// applications/sessions/google_oauth_tokens too, which other test files
// sharing this same database assume exist. vitest.config.ts's
// fileParallelism: false means test files never run concurrently against
// this DB, but this suite still has to leave the schema fully migrated
// when it's done, for whichever suite runs next.
// --------------------------------------------------------------------------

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

function migrate(direction: "up" | "down"): Promise<void> {
  return runner({
    databaseUrl: readPostgresConfig(),
    dir: new URL("../migrations", import.meta.url).pathname,
    migrationsTable: "pgmigrations",
    direction,
    count: 1,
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
  it("round-trips cleanly: up (already applied) -> down -> up", async () => {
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
    await migrate("down");
    const narrowed = await statusCheckValues();
    expect(narrowed).toEqual(["applied", "interviewing", "offer", "rejected"].sort());

    // up(): re-widens. Must land back on exactly the same 8-value set as
    // before down() ran -- the whole point of a round-trip test.
    await migrate("up");
    const rewidened = await statusCheckValues();
    expect(rewidened).toEqual(widened);
  });
});
