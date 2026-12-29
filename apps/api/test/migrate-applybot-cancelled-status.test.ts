import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 5774682's migration,
//   1799200000000_applybot-cancelled-status
// in a throwaway schema. Same approach as test/migrate-applybot-question-
// kind.test.ts: never touches `public`, and skipped once a newer migration
// exists (see test/migrate.test.ts for why).
//
// WHAT THIS CHECKS, beyond "the DDL runs":
//
//  - 'cancelled' is REJECTED before this migration and ACCEPTED after --
//    against a real Postgres, not assumed from reading the CHECK's SQL.
//  - `applybot_jobs_finished_at_matches_status` now requires a
//    `finished_at` for 'cancelled' too, same as the other terminal
//    statuses.
//  - `applybot_jobs_error_explains_status` is DELIBERATELY NOT extended:
//    a 'cancelled' row with a NULL `error` is accepted, unlike 'failed'/
//    'needs_human'. This is the one assertion in this file that exists to
//    catch a well-intentioned "fix" (requiring `error` for consistency)
//    that the migration's own header explains is not wanted.
//  - DOWN refuses while a 'cancelled' row exists, succeeds once it is
//    gone, and UP re-applies cleanly.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799200000000_applybot-cancelled-status.ts"];
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();

function migrationFilesInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.ts$/.test(name))
    .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]));
}

function areTheseTheNewestMigrations(): boolean {
  return (
    JSON.stringify(migrationFilesInOrder().slice(-THIS_TICKETS_MIGRATIONS.length)) ===
    JSON.stringify(THIS_TICKETS_MIGRATIONS)
  );
}

function migrate(direction: "up" | "down", opts: { count?: number } = {}): Promise<unknown> {
  return runner({
    databaseUrl: readPostgresConfig(),
    dir: MIGRATIONS_DIR,
    migrationsTable: "pgmigrations",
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

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("applybot_jobs 'cancelled' status migration (ticket 5774682)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "rejects 'cancelled' before this migration, accepts it after (with the right finished_at/error shape), refuses to roll back with a cancelled row present, and re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('cancelled-status@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const app = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'A', 'r') RETURNING id`,
        [userId],
      );
      const applicationId = app.rows[0].id;

      // BEFORE: 'cancelled' is not a legal status yet.
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_jobs (user_id, application_id, status, started_at, finished_at)
           VALUES ($1, $2, 'cancelled', now(), now())`,
          [userId, applicationId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await migrate("up", { count: 1 });

      // AFTER: 'cancelled' is legal, requires finished_at (same CHECK as
      // succeeded/failed/needs_human)...
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_jobs (user_id, application_id, status)
           VALUES ($1, $2, 'cancelled')`,
          [userId, applicationId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // ...but does NOT require `error` -- deliberately not joining
      // 'failed'/'needs_human' in applybot_jobs_error_explains_status. A
      // NULL error on a cancelled row is accepted.
      const cancelled = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id, status, started_at, finished_at)
         VALUES ($1, $2, 'cancelled', now(), now()) RETURNING id`,
        [userId, applicationId],
      );
      const cancelledId = cancelled.rows[0].id;

      // DOWN refuses while the cancelled row exists -- same posture as
      // 1797300000000's refusal for needs_human.
      await expect(migrate("down", { count: 1 })).rejects.toThrow(/cannot roll back 1799200000000/);

      // Resolve it, then DOWN succeeds and UP re-applies.
      await pool.query(`DELETE FROM ${s}.applybot_jobs WHERE id = $1`, [cancelledId]);
      await migrate("down", { count: 1 });
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_jobs (user_id, application_id, status, started_at, finished_at)
           VALUES ($1, $2, 'cancelled', now(), now())`,
          [userId, applicationId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await migrate("up", { count: 1 });
      await pool.query(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id, status, started_at, finished_at)
         VALUES ($1, $2, 'cancelled', now(), now())`,
        [userId, applicationId],
      );
    },
    120_000,
  );
});
