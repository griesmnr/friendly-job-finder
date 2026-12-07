import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips migrations/1796800000003_add-not-interested-to-status-events-status.ts
// in its own throwaway schema -- same approach, and the same reasoning, as
// test/migrate.test.ts (which this migration supersedes as "the newest
// migration in the directory" the moment it lands; see that file's header
// comment for the full "why a throwaway schema, why skip once superseded"
// rationale, which applies here unchanged).
//
// Three things this proves, beyond what the plain widen/narrow pattern in
// migrate.test.ts already demonstrates for the ORIGINAL 4-status check:
//
//   1. up() widens status_events_status_check to the full, current
//      9-value set (APPLICATION_STATUSES), 'not_interested' included.
//   2. down() is a LOSSY narrow -- same documented policy as
//      widen-status-events-status-check.ts's down() and
//      add-search-to-status-events-source.ts's down() -- and REFUSES
//      outright, atomically (no partial damage: the dropConstraint +
//      addConstraint pair is one DDL sequence inside a single
//      transaction), while any row already has status 'not_interested'.
//   3. Once that row is gone, down() succeeds and narrows back to exactly
//      the 8-value set this migration started from, and up() re-applies
//      cleanly afterward (a rollback-then-reapply cycle must work, not
//      just a one-shot).
// --------------------------------------------------------------------------

const MIGRATION_NAME = "1796800000003_add-not-interested-to-status-events-status";
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;

// A fresh, disposable schema per test run -- same randomized-name reasoning
// as migrate.test.ts: a crashed previous run can only ever leave an
// orphaned, identifiable `migrate_test_...` schema behind, never collide.
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();

function migrationFilesInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.ts$/.test(name))
    .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]));
}

function isThisMigrationCurrentlyNewest(): boolean {
  return migrationFilesInOrder().at(-1) === `${MIGRATION_NAME}.ts`;
}

function migrate(
  direction: "up" | "down",
  opts: { file?: string; count?: number } = {},
): Promise<unknown> {
  return runner({
    databaseUrl: readPostgresConfig(),
    dir: MIGRATIONS_DIR,
    migrationsTable: "pgmigrations",
    // Confines every table/constraint this creates, and every migration
    // this runs, to TEMP_SCHEMA -- node-pg-migrate SETs search_path to it
    // for the duration of the run (migrationsSchema defaults to `schema`).
    schema: TEMP_SCHEMA,
    createSchema: true,
    direction,
    singleTransaction: true,
    verbose: false,
    log: () => {},
    ...opts,
  });
}

const s = `"${TEMP_SCHEMA}"`;

/**
 * Reads status_events' CHECK constraint definition from TEMP_SCHEMA,
 * explicitly schema-qualified -- `pool` is a plain shared connection with
 * no particular `search_path`, so an unqualified `'status_events'::regclass`
 * would resolve against whatever schema its session defaults to (normally
 * `public`), not TEMP_SCHEMA.
 */
async function statusCheckValues(): Promise<string[]> {
  const result = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition
     FROM pg_constraint
     WHERE conrelid = $1::regclass
       AND conname = 'status_events_status_check'`,
    [`${TEMP_SCHEMA}.status_events`],
  );
  expect(result.rows).toHaveLength(1);
  return Array.from(
    result.rows[0].definition.matchAll(/'([^']*)'::text/g),
    (match) => match[1],
  ).sort();
}

beforeAll(async () => {
  try {
    await pool.query("SELECT 1");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `migrate-not-interested.test.ts needs a real, reachable Postgres to run against (it builds its own throwaway schema, so Postgres itself just needs to be up). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: make sure Postgres is running and reachable, and POSTGRES_HOST/PORT/USER/PASSWORD/DB are set (see .env.example).`,
    );
  }
});

afterAll(async () => {
  // Unconditional cleanup of the throwaway schema, regardless of whether
  // the test above passed, failed, or never ran (skipped).
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("add-not-interested-to-status-events-status migration", () => {
  it.skipIf(!isThisMigrationCurrentlyNewest())(
    "up() widens to the 9-value set; down() refuses atomically while a not_interested row exists, then narrows back to the original 8 once it's gone; up() re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Full history, from scratch, through this migration -- the real
      // sequence a live database goes through, not a hand-reconstructed
      // approximation of status_events' shape.
      await migrate("up");

      const widened = await statusCheckValues();
      expect(widened).toEqual(
        [
          "applied",
          "backlog",
          "closed",
          "heard_back",
          "interviewing",
          "needs_action",
          "not_interested",
          "offer",
          "rejected",
        ].sort(),
      );

      // Real data, not a hypothetical: a user, an application, and a
      // status_events row that actually has status = 'not_interested',
      // so down()'s refusal below is against a genuine blocking row.
      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('m@example.com') RETURNING id`,
      );
      const application = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'Acme', 'Engineer') RETURNING id`,
        [user.rows[0].id],
      );
      await pool.query(
        `INSERT INTO ${s}.status_events (application_id, status, source) VALUES ($1, 'not_interested', 'manual')`,
        [application.rows[0].id],
      );

      // down(): refuses outright while that row exists. Postgres validates
      // every existing row against a newly ADDed CHECK by default, so the
      // dropConstraint+addConstraint pair inside down() fails as a whole --
      // same documented lossy-narrow policy as
      // widen-status-events-status-check.ts's and
      // add-search-to-status-events-source.ts's down().
      await expect(migrate("down", { file: MIGRATION_NAME })).rejects.toThrow();

      // Atomic, no partial damage: the constraint is still exactly the
      // widened 9-value set, not left half-dropped or silently narrowed --
      // the whole point of singleTransaction.
      expect(await statusCheckValues()).toEqual(widened);
      // And the blocking row itself survived untouched.
      const stillThere = await pool.query(
        `SELECT status FROM ${s}.status_events WHERE application_id = $1`,
        [application.rows[0].id],
      );
      expect(stillThere.rows).toEqual([{ status: "not_interested" }]);

      // Clear the blocking row -- down() now succeeds, narrowing back to
      // exactly the original 8-value set this migration started from.
      await pool.query(`DELETE FROM ${s}.status_events WHERE application_id = $1`, [
        application.rows[0].id,
      ]);
      await migrate("down", { file: MIGRATION_NAME });

      const narrowed = await statusCheckValues();
      expect(narrowed).toEqual(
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
      // 'not_interested' is really rejected again post-narrow, not just
      // absent from the introspected definition by coincidence.
      await expect(
        pool.query(
          `INSERT INTO ${s}.status_events (application_id, status, source) VALUES ($1, 'not_interested', 'manual')`,
          [application.rows[0].id],
        ),
      ).rejects.toThrow(/status_events_status_check/);

      // up() re-applies cleanly after the narrow: this migration is not a
      // one-shot -- a later rollback-then-reapply cycle (e.g. a bad deploy
      // rolled back then fixed forward) must work too.
      await migrate("up", { file: MIGRATION_NAME });
      expect(await statusCheckValues()).toEqual(widened);
      await pool.query(
        `INSERT INTO ${s}.status_events (application_id, status, source) VALUES ($1, 'not_interested', 'manual')`,
        [application.rows[0].id],
      );
    },
  );
});
