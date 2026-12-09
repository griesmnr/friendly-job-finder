import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips migrations/1797100000000_add-name-and-selection-to-resumes.ts
// in its own throwaway schema -- same approach, and the same reasoning, as
// test/migrate-resume-analysis.test.ts (which this migration supersedes as
// "the newest migration in the directory" the moment it lands; see
// test/migrate.test.ts's header for the full "why a throwaway schema, why
// skip once superseded" rationale, which applies here unchanged).
//
// UNLIKE migrate-resume-analysis.test.ts's two nullable columns, this
// migration adds a NOT NULL `name` with NO DEFAULT -- only viable because
// the table has zero rows at the moment it runs (ticket 63b9edb verified
// this against the real `jobsearch` database; see the migration's own
// header comment). So this test does NOT insert a pre-existing row before
// running `up()` the way migrate-resume-analysis.test.ts does -- doing so
// would make the migration fail here for the exact same reason it would
// fail against a real, non-empty `resumes` table, which is the point being
// protected, not a case being exercised.
// --------------------------------------------------------------------------

const MIGRATION_NAME = "1797100000000_add-name-and-selection-to-resumes";
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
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

async function resumeNamingColumns(): Promise<
  { column_name: string; is_nullable: string; data_type: string; column_default: string | null }[]
> {
  const result = await pool.query(
    `SELECT column_name, is_nullable, data_type, column_default
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'resumes'
       AND column_name IN ('name', 'selected_for_scoring')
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

describe("add-name-and-selection-to-resumes migration", () => {
  it.skipIf(!isThisMigrationCurrentlyNewest())(
    "adds a required `name` (no default) and a defaulted `selected_for_scoring`; both are enforced for real, not just declared; down() removes both and up() re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Everything up to, but not including, this migration -- the real
      // state Nicole's `jobsearch` database was actually in (freshly
      // migrated, zero resumes rows -- verified, not assumed, per the
      // ticket) immediately before this migration lands.
      await migrate("up", { count: migrationFilesInOrder().length - 1 });
      expect(await resumeNamingColumns()).toEqual([]);

      await migrate("up", { count: 1 });

      const columns = await resumeNamingColumns();
      expect(columns).toEqual([
        { column_name: "name", is_nullable: "NO", data_type: "text", column_default: null },
        {
          column_name: "selected_for_scoring",
          is_nullable: "NO",
          data_type: "boolean",
          column_default: "false",
        },
      ]);

      // The NOT NULL on `name` is a real constraint, not just metadata
      // claiming one: an insert that omits it is rejected outright.
      await expect(
        pool.query(
          `INSERT INTO "${TEMP_SCHEMA}".resumes (correlation_token_hash, file_name, content_type, file_size, file_bytes)
           VALUES ('no-name-test', 'resume.pdf', 'application/pdf', 3, '\\x010203')`,
        ),
      ).rejects.toThrow(/null value in column "name"/);

      // A real insert WITH a name succeeds, and selected_for_scoring
      // defaults to false without being named explicitly.
      const inserted = await pool.query<{ selected_for_scoring: boolean }>(
        `INSERT INTO "${TEMP_SCHEMA}".resumes
           (correlation_token_hash, file_name, content_type, file_size, file_bytes, name)
         VALUES ('with-name-test', 'resume.pdf', 'application/pdf', 3, '\\x010203', 'My Resume')
         RETURNING selected_for_scoring`,
      );
      expect(inserted.rows[0].selected_for_scoring).toBe(false);

      // down() removes both columns cleanly.
      await migrate("down", { count: 1 });
      expect(await resumeNamingColumns()).toEqual([]);

      // up() re-applies cleanly afterward (a rollback-then-reapply cycle
      // must work, not just a one-shot) -- but only once the row the first
      // pass inserted is gone, since down() dropping the columns does not
      // delete the ROW, and this NOT-NULL-no-default migration is only
      // viable against an empty table, same as the very first up() above.
      await pool.query(`DELETE FROM "${TEMP_SCHEMA}".resumes`);
      await migrate("up", { count: 1 });
      expect(await resumeNamingColumns()).toEqual(columns);
    },
  );
});
