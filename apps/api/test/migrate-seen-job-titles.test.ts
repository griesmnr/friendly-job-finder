import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 43b1ee8's migration,
//   1797500000000_create-seen-job-titles
// in a throwaway schema. Same approach and reasoning as
// test/migrate-applybot-jobs.test.ts and test/migrate-search-runs.test.ts:
// never touches `public`, and skipped once a newer migration exists,
// because rolling back an interior migration breaks node-pg-migrate's order
// check.
//
// This test exists because `pnpm build` does NOT typecheck or run the
// migrations directory at all (ticket 9ca9c30) -- without a test like this
// one, a migration can only fail for the first person to run migrate:up.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1797500000000_create-seen-job-titles.ts"];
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

describe("seen_job_titles migration (ticket 43b1ee8)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "applies cleanly, enforces its key and cascade, rolls back down, and re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists("seen_job_titles")).toBe(false);
      await migrate("up", { count: 1 });
      expect(await tableExists("seen_job_titles")).toBe(true);

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('seen@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const other = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('other@example.com') RETURNING id`,
      );

      // Defaults: seen, not dismissed, first_seen_at filled in by the
      // database rather than the caller.
      const inserted = await pool.query<{ dismissed_at: Date | null; first_seen_at: Date }>(
        `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title)
         VALUES ($1, 'project manager', 'Project Manager')
         RETURNING dismissed_at, first_seen_at`,
        [userId],
      );
      expect(inserted.rows[0].dismissed_at).toBeNull();
      expect(inserted.rows[0].first_seen_at).toBeInstanceOf(Date);

      // THE KEY IS (user_id, title_key), NOT (user_id, title): a second
      // spelling of the same title is the SAME row, which is the whole
      // point of keying on jobTitleKey -- see the migration's header.
      await expect(
        pool.query(
          `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title)
           VALUES ($1, 'project manager', 'project manager.')`,
          [userId],
        ),
      ).rejects.toMatchObject({ code: "23505" });
      // ...and the key really is per-user: the same key for a DIFFERENT
      // user is a different row, not a conflict.
      await pool.query(
        `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title)
         VALUES ($1, 'project manager', 'Project Manager')`,
        [other.rows[0].id],
      );
      // A different key, same user: an ordinary second row.
      await pool.query(
        `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title)
         VALUES ($1, 'software engineer', 'Software Engineer')`,
        [userId],
      );

      // Every column but dismissed_at is required, and user_id must be a
      // real user.
      await expect(
        pool.query(
          `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title) VALUES (NULL, 'nurse', 'Nurse')`,
        ),
      ).rejects.toMatchObject({ code: "23502" });
      await expect(
        pool.query(
          `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title) VALUES ($1, 'nurse', 'Nurse')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "23503" });
      await expect(
        pool.query(
          `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title) VALUES ($1, NULL, 'Nurse')`,
          [userId],
        ),
      ).rejects.toMatchObject({ code: "23502" });
      await expect(
        pool.query(
          `INSERT INTO ${s}.seen_job_titles (user_id, title_key, title) VALUES ($1, 'nurse', NULL)`,
          [userId],
        ),
      ).rejects.toMatchObject({ code: "23502" });

      // Deleting the user takes their seen titles with them (ON DELETE
      // CASCADE), and leaves the other user's alone -- the property
      // scripts/reset-user.ts depends on.
      await pool.query(`DELETE FROM ${s}.users WHERE id = $1`, [userId]);
      const left = await pool.query<{ user_id: string }>(
        `SELECT user_id::text AS user_id FROM ${s}.seen_job_titles`,
      );
      expect(left.rows.map((row) => row.user_id)).toEqual([other.rows[0].id]);

      await migrate("down", { count: 1 });
      expect(await tableExists("seen_job_titles")).toBe(false);
      await migrate("up", { count: 1 });
      expect(await tableExists("seen_job_titles")).toBe(true);
    },
  );
});
