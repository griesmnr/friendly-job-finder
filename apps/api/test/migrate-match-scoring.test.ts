import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips
// migrations/1796800000006_add-match-scoring-columns-to-applications.ts
// (ticket bde55f3, epic 9e55f38) in its own throwaway schema -- same
// approach and reasoning as test/migrate-resume-analysis.test.ts, which
// this most closely mirrors: six new NULLABLE columns, no backfill, plus
// (new relative to that migration) a CHECK constraint on one of them,
// proved the same way test/migrate-not-interested.test.ts proves
// status_events_status_check.
// --------------------------------------------------------------------------

const MIGRATION_NAME = "1796800000006_add-match-scoring-columns-to-applications";
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();
const s = `"${TEMP_SCHEMA}"`;

function migrationFilesInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.ts$/.test(name))
    .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]));
}

function isThisMigrationNewest(): boolean {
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
    schema: TEMP_SCHEMA,
    createSchema: true,
    direction,
    singleTransaction: true,
    verbose: false,
    log: () => {},
    ...opts,
  });
}

async function scoringColumns(): Promise<
  { column_name: string; is_nullable: string; data_type: string }[]
> {
  const result = await pool.query(
    `SELECT column_name, is_nullable, data_type
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'applications'
       AND column_name IN ('match_score', 'rationale', 'level_fit', 'level_fit_note', 'strengths', 'gaps')
     ORDER BY column_name`,
    [TEMP_SCHEMA],
  );
  return result.rows;
}

/** Reads applications_level_fit_check's definition from TEMP_SCHEMA,
 * explicitly schema-qualified -- see
 * test/migrate-not-interested.test.ts's statusCheckValues for why. */
async function levelFitCheckValues(): Promise<string[]> {
  const result = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition
     FROM pg_constraint
     WHERE conrelid = $1::regclass
       AND conname = 'applications_level_fit_check'`,
    [`${TEMP_SCHEMA}.applications`],
  );
  expect(result.rows).toHaveLength(1);
  return Array.from(
    result.rows[0].definition.matchAll(/'([^']*)'::text/g),
    (match) => match[1],
  ).sort();
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("add-match-scoring-columns-to-applications migration", () => {
  it.skipIf(!isThisMigrationNewest())(
    "adds six nullable columns (plus level_fit/match_score CHECKs) without touching existing rows, and down() removes them -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Everything up to, but not including, this migration.
      await migrate("up", { count: migrationFilesInOrder().length - 1 });
      expect(await scoringColumns()).toEqual([]);

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('pre-existing@example.com') RETURNING id`,
      );
      const application = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'Acme', 'Engineer') RETURNING id`,
        [user.rows[0].id],
      );

      await migrate("up", { count: 1 });
      expect(await scoringColumns()).toEqual([
        { column_name: "gaps", is_nullable: "YES", data_type: "jsonb" },
        { column_name: "level_fit", is_nullable: "YES", data_type: "text" },
        { column_name: "level_fit_note", is_nullable: "YES", data_type: "text" },
        { column_name: "match_score", is_nullable: "YES", data_type: "integer" },
        { column_name: "rationale", is_nullable: "YES", data_type: "text" },
        { column_name: "strengths", is_nullable: "YES", data_type: "jsonb" },
      ]);

      // The pre-existing row survives with every new column null -- same
      // "not yet scored" posture as resumes.suggested_titles before
      // analysis (test/migrate-resume-analysis.test.ts).
      const existing = await pool.query(
        `SELECT match_score, rationale, level_fit, level_fit_note, strengths, gaps
         FROM ${s}.applications WHERE id = $1`,
        [application.rows[0].id],
      );
      expect(existing.rows).toEqual([
        {
          match_score: null,
          rationale: null,
          level_fit: null,
          level_fit_note: null,
          strengths: null,
          gaps: null,
        },
      ]);

      // The CHECK constraint: the real 3-value LEVEL_FITS set.
      expect(await levelFitCheckValues()).toEqual(
        ["underqualified", "well_matched", "overqualified"].sort(),
      );

      // level_fit is nullable (the "not yet scored" state)...
      await pool.query(`UPDATE ${s}.applications SET level_fit = NULL WHERE id = $1`, [
        application.rows[0].id,
      ]);
      // ...accepts every value the CHECK allows...
      for (const value of ["underqualified", "well_matched", "overqualified"]) {
        await pool.query(`UPDATE ${s}.applications SET level_fit = $2 WHERE id = $1`, [
          application.rows[0].id,
          value,
        ]);
      }
      // ...and rejects anything else, same as a made-up ApplicationStatus
      // does against status_events_status_check (test/db.test.ts).
      await expect(
        pool.query(`UPDATE ${s}.applications SET level_fit = 'amazing_fit' WHERE id = $1`, [
          application.rows[0].id,
        ]),
      ).rejects.toThrow();

      // match_score's own range CHECK (review finding on this ticket):
      // null, and the full 0-100 range including both edges, are fine...
      await pool.query(`UPDATE ${s}.applications SET match_score = NULL WHERE id = $1`, [
        application.rows[0].id,
      ]);
      for (const value of [0, 50, 100]) {
        await pool.query(`UPDATE ${s}.applications SET match_score = $2 WHERE id = $1`, [
          application.rows[0].id,
          value,
        ]);
      }
      // ...but anything outside it is rejected, same as an out-of-range
      // level_fit value is above.
      await expect(
        pool.query(`UPDATE ${s}.applications SET match_score = -1 WHERE id = $1`, [
          application.rows[0].id,
        ]),
      ).rejects.toThrow();
      await expect(
        pool.query(`UPDATE ${s}.applications SET match_score = 101 WHERE id = $1`, [
          application.rows[0].id,
        ]),
      ).rejects.toThrow();

      await migrate("down", { count: 1 });
      expect(await scoringColumns()).toEqual([]);
      const afterDown = await pool.query(`SELECT company FROM ${s}.applications WHERE id = $1`, [
        application.rows[0].id,
      ]);
      expect(afterDown.rows).toEqual([{ company: "Acme" }]);
    },
  );
});
