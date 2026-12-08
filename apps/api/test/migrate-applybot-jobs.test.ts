import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket fb67794's migration,
//   1797000000000_create-applybot-jobs
// in a throwaway schema. Same approach and reasoning as
// test/migrate-search-runs.test.ts: never touches `public`, and skipped once
// a newer migration exists, because rolling back an interior migration
// breaks node-pg-migrate's order check.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1797000000000_create-applybot-jobs.ts"];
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

async function tableExists(table: string): Promise<boolean> {
  const result = await pool.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2",
    [TEMP_SCHEMA, table],
  );
  return (result.rowCount ?? 0) > 0;
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("applybot_jobs migration (ticket fb67794)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "applies cleanly with its constraints, rolls back down, and re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists("applybot_jobs")).toBe(false);
      await migrate("up", { count: 1 });
      expect(await tableExists("applybot_jobs")).toBe(true);

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('m@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const apps = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role)
         VALUES ($1, 'A', 'r'), ($1, 'B', 'r') RETURNING id`,
        [userId],
      );
      const [app1, app2] = apps.rows.map((row) => row.id);

      const job = await pool.query(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2)
         RETURNING status, started_at, finished_at`,
        [userId, app1],
      );
      expect(job.rows[0]).toEqual({ status: "queued", started_at: null, finished_at: null });

      // One queued-or-running job per application.
      await expect(
        pool.query(`INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2)`, [
          userId,
          app1,
        ]),
      ).rejects.toMatchObject({ code: "23505" });
      // One running job per user.
      await pool.query(`INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2)`, [
        userId,
        app2,
      ]);
      await pool.query(
        `UPDATE ${s}.applybot_jobs SET status = 'running', started_at = now() WHERE application_id = $1`,
        [app1],
      );
      await expect(
        pool.query(
          `UPDATE ${s}.applybot_jobs SET status = 'running', started_at = now() WHERE application_id = $1`,
          [app2],
        ),
      ).rejects.toMatchObject({ code: "23505" });
      // Status and timestamps must agree.
      await expect(
        pool.query(`UPDATE ${s}.applybot_jobs SET status = 'failed' WHERE application_id = $1`, [
          app1,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(`UPDATE ${s}.applybot_jobs SET status = 'bogus' WHERE application_id = $1`, [
          app1,
        ]),
      ).rejects.toMatchObject({ code: "23514" });

      await migrate("down", { count: 1 });
      expect(await tableExists("applybot_jobs")).toBe(false);
      await migrate("up", { count: 1 });
      expect(await tableExists("applybot_jobs")).toBe(true);
    },
  );
});
