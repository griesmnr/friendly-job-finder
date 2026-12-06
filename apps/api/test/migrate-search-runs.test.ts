import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 615f83c's three migrations, in order:
//   1796800000000_make-applications-job-url-unique
//   1796800000001_add-search-to-status-events-source
//   1796800000002_create-search-runs
// in a throwaway schema, same approach and reasoning as test/migrate.test.ts
// (never touches `public`; skipped once a newer migration exists, because
// rolling back an interior migration breaks node-pg-migrate's order check).
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = [
  "1796800000000_make-applications-job-url-unique.ts",
  "1796800000001_add-search-to-status-events-source.ts",
  "1796800000002_create-search-runs.ts",
];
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

async function jobUrlIndexIsUnique(): Promise<boolean | null> {
  const result = await pool.query<{ indisunique: boolean }>(
    `SELECT i.indisunique
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = 'applications_user_id_job_url_idx'`,
    [TEMP_SCHEMA],
  );
  return result.rows.length > 0 ? result.rows[0].indisunique : null;
}

async function searchRunsExists(): Promise<boolean> {
  const result = await pool.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = 'search_runs'",
    [TEMP_SCHEMA],
  );
  return (result.rowCount ?? 0) > 0;
}

async function insertStatusEvent(applicationId: string, source: string): Promise<void> {
  await pool.query(
    `INSERT INTO ${s}.status_events (application_id, status, source) VALUES ($1, 'backlog', $2)`,
    [applicationId, source],
  );
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("live-search migrations (ticket 615f83c)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "apply cleanly up, refuse to make job_url unique over existing duplicates, and roll back down -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Everything before this ticket.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await jobUrlIndexIsUnique()).toBe(false);
      expect(await searchRunsExists()).toBe(false);

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('m@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const insertApp = (url: string | null) =>
        pool.query<{ id: string }>(
          `INSERT INTO ${s}.applications (user_id, company, role, job_url) VALUES ($1, 'Acme', 'Engineer', $2) RETURNING id`,
          [userId, url],
        );

      // A pre-existing duplicate makes the unique-index migration fail
      // outright, and its transaction leaves nothing half-applied.
      const first = await insertApp("https://dup.example/1");
      const dup = await insertApp("https://dup.example/1");
      await expect(migrate("up", { count: 1 })).rejects.toThrow();
      expect(await jobUrlIndexIsUnique()).toBe(false);
      await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [dup.rows[0].id]);

      // Pre-existing rows survive: two URL-less applications, and status
      // events with both original sources.
      await insertApp(null);
      await insertApp(null);
      await insertStatusEvent(first.rows[0].id, "manual");
      await insertStatusEvent(first.rows[0].id, "email");
      await expect(insertStatusEvent(first.rows[0].id, "search")).rejects.toThrow(
        /status_events_source_check/,
      );

      await migrate("up", { count: THIS_TICKETS_MIGRATIONS.length });

      // 1. job_url is unique per user (NULLs still exempt).
      expect(await jobUrlIndexIsUnique()).toBe(true);
      await expect(insertApp("https://dup.example/1")).rejects.toThrow(
        /applications_user_id_job_url_idx/,
      );
      await insertApp(null);
      const conflict = await pool.query(
        `INSERT INTO ${s}.applications (user_id, company, role, job_url)
         VALUES ($1, 'Acme', 'Engineer', 'https://dup.example/1')
         ON CONFLICT (user_id, job_url) WHERE job_url IS NOT NULL DO NOTHING
         RETURNING id`,
        [userId],
      );
      expect(conflict.rowCount).toBe(0);

      // 2. 'search' is now an allowed source; nonsense still is not.
      await insertStatusEvent(first.rows[0].id, "search");
      await expect(insertStatusEvent(first.rows[0].id, "robot")).rejects.toThrow();

      // 3. search_runs exists with its defaults and constraints.
      const run = await pool.query(
        `INSERT INTO ${s}.search_runs (user_id, triggered_by) VALUES ($1, 'manual')
         RETURNING triggered_by, started_at, completed_at, source_results, new_application_count, error`,
        [userId],
      );
      expect(run.rows[0]).toMatchObject({
        triggered_by: "manual",
        completed_at: null,
        source_results: {},
        new_application_count: 0,
        error: null,
      });
      expect(run.rows[0].started_at).toBeInstanceOf(Date);
      await pool.query(
        `INSERT INTO ${s}.search_runs (user_id, triggered_by) VALUES ($1, 'scheduled')`,
        [userId],
      );
      await expect(
        pool.query(`INSERT INTO ${s}.search_runs (user_id, triggered_by) VALUES ($1, 'cron')`, [
          userId,
        ]),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${s}.search_runs (user_id, triggered_by, new_application_count) VALUES ($1, 'manual', -1)`,
          [userId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO ${s}.search_runs (user_id, triggered_by, error) VALUES ($1, 'manual', 'boom')`,
          [userId],
        ),
      ).rejects.toThrow();
      await pool.query(
        `INSERT INTO ${s}.search_runs (user_id, triggered_by, completed_at, error) VALUES ($1, 'manual', now(), 'boom')`,
        [userId],
      );

      // down() of the source widening refuses while 'search' rows exist
      // (documented lossy narrow) -- roll back search_runs first, check
      // the refusal, then clear the row and roll back the rest.
      await migrate("down", { count: 1 });
      expect(await searchRunsExists()).toBe(false);
      await expect(migrate("down", { count: 1 })).rejects.toThrow();
      await pool.query(`DELETE FROM ${s}.status_events WHERE source = 'search'`);
      await migrate("down", { count: 2 });

      expect(await jobUrlIndexIsUnique()).toBe(false);
      await expect(insertStatusEvent(first.rows[0].id, "search")).rejects.toThrow(
        /status_events_source_check/,
      );
      // Non-unique again: a duplicate is accepted, exactly as before this ticket.
      await insertApp("https://dup.example/1");

      const sources = await pool.query(`SELECT source FROM ${s}.status_events ORDER BY id`);
      expect(sources.rows.map((row) => row.source)).toEqual(["manual", "email"]);
    },
  );
});
