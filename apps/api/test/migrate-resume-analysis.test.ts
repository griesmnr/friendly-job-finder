import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips migrations/1796700000000_add-resume-analysis-columns.ts in its
// own throwaway schema (same approach and reasoning as test/migrate.test.ts:
// never touches `public` or any table another suite uses), and proves the
// ticket's "no backfill" claim: a resumes row that exists BEFORE the
// migration runs survives it, with both new columns null.
// --------------------------------------------------------------------------

const MIGRATION_NAME = "1796700000000_add-resume-analysis-columns";
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();

function migrationFilesInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.ts$/.test(name))
    .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]));
}

function isThisMigrationNewest(): boolean {
  return migrationFilesInOrder().at(-1) === `${MIGRATION_NAME}.ts`;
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

async function analysisColumns(): Promise<
  { column_name: string; is_nullable: string; data_type: string }[]
> {
  const result = await pool.query(
    `SELECT column_name, is_nullable, data_type
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'resumes'
       AND column_name IN ('suggested_titles', 'parsed_summary')
     ORDER BY column_name`,
    [TEMP_SCHEMA],
  );
  return result.rows;
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${TEMP_SCHEMA}" CASCADE`);
  await closePool();
});

describe("add-resume-analysis-columns migration", () => {
  it.skipIf(!isThisMigrationNewest())(
    "adds two nullable columns without touching existing rows, and down() removes them -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Everything up to, but not including, this migration.
      await migrate("up", { count: migrationFilesInOrder().length - 1 });
      expect(await analysisColumns()).toEqual([]);

      await pool.query(
        `INSERT INTO "${TEMP_SCHEMA}".resumes (correlation_token_hash, file_name, content_type, file_size, file_bytes)
         VALUES ('pre-existing', 'old.pdf', 'application/pdf', 3, '\\x010203')`,
      );

      await migrate("up", { count: 1 });
      expect(await analysisColumns()).toEqual([
        { column_name: "parsed_summary", is_nullable: "YES", data_type: "text" },
        { column_name: "suggested_titles", is_nullable: "YES", data_type: "jsonb" },
      ]);
      const existing = await pool.query(
        `SELECT file_name, suggested_titles, parsed_summary FROM "${TEMP_SCHEMA}".resumes`,
      );
      expect(existing.rows).toEqual([
        { file_name: "old.pdf", suggested_titles: null, parsed_summary: null },
      ]);

      await migrate("down", { count: 1 });
      expect(await analysisColumns()).toEqual([]);
      const afterDown = await pool.query(`SELECT file_name FROM "${TEMP_SCHEMA}".resumes`);
      expect(afterDown.rows).toEqual([{ file_name: "old.pdf" }]);
    },
  );
});
