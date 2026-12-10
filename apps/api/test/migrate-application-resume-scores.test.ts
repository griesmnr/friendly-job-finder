import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { LEVEL_FITS } from "@friendly-job-finder/shared";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips migrations/1797200000000_create-application-resume-scores.ts
// in its own throwaway schema -- same approach and reasoning as
// test/migrate-resume-naming.test.ts and test/migrate-match-scoring.test.ts
// (see test/migrate.test.ts's header for the full "why a throwaway schema,
// why skip once superseded" rationale, which applies here unchanged).
//
// THIS MIGRATION IS DESTRUCTIVE -- it drops six columns off `applications`
// -- so this file carries more than the usual "the columns exist" check:
//
//  - the six columns really are GONE after up() (and really are back after
//    down(), since a migration that cannot be rolled back is not reversible
//    just because it declares a down()),
//  - every column on the new table is really NOT NULL, enforced, not merely
//    declared,
//  - both CHECK constraints reject real bad values,
//  - the composite primary key really is one-row-per-pair,
//  - BOTH foreign keys really cascade, in both directions (delete the
//    application, delete the resume).
//
// NO ROW IS SEEDED INTO `applications` WITH SCORES BEFORE up(), on purpose:
// the migration deliberately does not backfill (epic 2876bb5 decision 4),
// and the dev database was verified to hold zero scored applications before
// it was written (see the migration's own header). Seeding one here and
// asserting its scores survive would assert a behaviour the ticket
// explicitly rejects. What IS asserted is that an unscored application row
// survives the move untouched, which is the real-data property that matters.
// --------------------------------------------------------------------------

const MIGRATION_NAME = "1797200000000_create-application-resume-scores";
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();
const s = `"${TEMP_SCHEMA}"`;

const RETIRED_COLUMNS = [
  "gaps",
  "level_fit",
  "level_fit_note",
  "match_score",
  "rationale",
  "strengths",
];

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

async function columnsOf(
  table: string,
): Promise<{ column_name: string; is_nullable: string; data_type: string }[]> {
  const result = await pool.query(
    `SELECT column_name, is_nullable, data_type
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY column_name`,
    [TEMP_SCHEMA, table],
  );
  return result.rows;
}

async function retiredScoringColumns(): Promise<string[]> {
  return (await columnsOf("applications"))
    .map((column) => column.column_name)
    .filter((name) => RETIRED_COLUMNS.includes(name))
    .sort();
}

/** Reads a CHECK constraint's definition from TEMP_SCHEMA, explicitly
 * schema-qualified -- see test/migrate-not-interested.test.ts's
 * statusCheckValues for why that qualification matters. */
async function checkDefinition(table: string, constraint: string): Promise<string> {
  const result = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition
     FROM pg_constraint
     WHERE conrelid = $1::regclass AND conname = $2`,
    [`${TEMP_SCHEMA}.${table}`, constraint],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].definition;
}

/** A user, an application and a resume in TEMP_SCHEMA, ready to be scored. */
async function seedPair(suffix: string): Promise<{ applicationId: string; resumeId: string }> {
  const user = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`migrate-scores-${suffix}@example.com`],
  );
  const application = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'Acme', 'Engineer') RETURNING id`,
    [user.rows[0].id],
  );
  const resume = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.resumes
       (user_id, correlation_token_hash, file_name, content_type, file_size, file_bytes, name)
     VALUES ($1, $2, 'resume.pdf', 'application/pdf', 3, '\\x010203', 'My Resume')
     RETURNING id`,
    [user.rows[0].id, `migrate-scores-${suffix}`],
  );
  return { applicationId: application.rows[0].id, resumeId: resume.rows[0].id };
}

function insertScore(
  applicationId: string,
  resumeId: string,
  overrides: Partial<{ matchScore: number | null; levelFit: string }> = {},
): Promise<unknown> {
  return pool.query(
    `INSERT INTO ${s}.application_resume_scores
       (application_id, resume_id, match_score, rationale, level_fit, level_fit_note, strengths, gaps)
     VALUES ($1, $2, $3, 'Fine.', $4, '', '[]'::jsonb, '[]'::jsonb)`,
    [
      applicationId,
      resumeId,
      overrides.matchScore === undefined ? 70 : overrides.matchScore,
      overrides.levelFit ?? "well_matched",
    ],
  );
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${TEMP_SCHEMA}" CASCADE`);
  await closePool();
});

describe("create-application-resume-scores migration", () => {
  it.skipIf(!isThisMigrationCurrentlyNewest())(
    "creates application_resume_scores (all columns NOT NULL, pair-keyed, both FKs cascading, both CHECKs enforced), drops the six scoring columns off applications, and down() puts them back -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Everything up to, but not including, this migration: the state the
      // live `jobsearch` database was actually in when this was written.
      await migrate("up", { count: migrationFilesInOrder().length - 1 });
      expect(await retiredScoringColumns()).toEqual(RETIRED_COLUMNS);
      expect(await columnsOf("application_resume_scores")).toEqual([]);

      // An application that exists BEFORE the move and is not scored --
      // the only kind the no-backfill decision has to protect.
      const before = await seedPair("survivor");

      await migrate("up", { count: 1 });

      // ---- the six columns are really gone ----
      expect(await retiredScoringColumns()).toEqual([]);
      // ...and the application row itself survived untouched.
      const survivor = await pool.query<{ company: string }>(
        `SELECT company FROM ${s}.applications WHERE id = $1`,
        [before.applicationId],
      );
      expect(survivor.rows).toEqual([{ company: "Acme" }]);

      // ---- the new table's shape ----
      expect(await columnsOf("application_resume_scores")).toEqual([
        { column_name: "application_id", is_nullable: "NO", data_type: "uuid" },
        { column_name: "gaps", is_nullable: "NO", data_type: "jsonb" },
        { column_name: "level_fit", is_nullable: "NO", data_type: "text" },
        { column_name: "level_fit_note", is_nullable: "NO", data_type: "text" },
        { column_name: "match_score", is_nullable: "NO", data_type: "integer" },
        { column_name: "rationale", is_nullable: "NO", data_type: "text" },
        { column_name: "resume_id", is_nullable: "NO", data_type: "uuid" },
        {
          column_name: "scored_at",
          is_nullable: "NO",
          data_type: "timestamp with time zone",
        },
        { column_name: "strengths", is_nullable: "NO", data_type: "jsonb" },
      ]);

      // NOT NULL is a real constraint here, not just metadata claiming one.
      await expect(
        insertScore(before.applicationId, before.resumeId, { matchScore: null }),
      ).rejects.toThrow(/null value in column "match_score"/);

      // scored_at defaults to now() without being named.
      await insertScore(before.applicationId, before.resumeId);
      const stored = await pool.query<{ scored_at: Date }>(
        `SELECT scored_at FROM ${s}.application_resume_scores WHERE application_id = $1`,
        [before.applicationId],
      );
      expect(stored.rows[0].scored_at).toBeInstanceOf(Date);

      // ---- the pair is unique: one score per (application, resume) ----
      await expect(insertScore(before.applicationId, before.resumeId)).rejects.toThrow(
        /duplicate key value|application_resume_scores_pkey/,
      );

      // ---- level_fit's CHECK: the frozen literal, and it really bites ----
      // The migration freezes the list rather than importing LEVEL_FITS
      // (see its header). This asserts the frozen list is still the SAME
      // set packages/shared has today -- if LEVEL_FITS ever changes, this
      // fails here and the fix is a NEW migration, never an edit to this
      // applied one.
      const levelFitDefinition = await checkDefinition(
        "application_resume_scores",
        "application_resume_scores_level_fit_check",
      );
      expect(
        Array.from(levelFitDefinition.matchAll(/'([^']*)'::text/g), (match) => match[1]).sort(),
      ).toEqual([...LEVEL_FITS].sort());
      await expect(
        insertScore(before.applicationId, before.resumeId, { levelFit: "amazing_fit" }),
      ).rejects.toThrow(/application_resume_scores_level_fit_check/);

      // ---- match_score's range CHECK: 0 and 100 are legal, outside is not ----
      const range = await seedPair("range");
      for (const value of [0, 50, 100]) {
        await pool.query(`DELETE FROM ${s}.application_resume_scores WHERE application_id = $1`, [
          range.applicationId,
        ]);
        await insertScore(range.applicationId, range.resumeId, { matchScore: value });
      }
      await pool.query(`DELETE FROM ${s}.application_resume_scores WHERE application_id = $1`, [
        range.applicationId,
      ]);
      for (const value of [-1, 101]) {
        await expect(
          insertScore(range.applicationId, range.resumeId, { matchScore: value }),
        ).rejects.toThrow(/application_resume_scores_match_score_check/);
      }

      // ---- both FKs cascade ----
      const viaApplication = await seedPair("cascade-application");
      await insertScore(viaApplication.applicationId, viaApplication.resumeId);
      await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [
        viaApplication.applicationId,
      ]);
      expect(
        (
          await pool.query(
            `SELECT 1 FROM ${s}.application_resume_scores WHERE application_id = $1`,
            [viaApplication.applicationId],
          )
        ).rows,
      ).toEqual([]);

      const viaResume = await seedPair("cascade-resume");
      await insertScore(viaResume.applicationId, viaResume.resumeId);
      await pool.query(`DELETE FROM ${s}.resumes WHERE id = $1`, [viaResume.resumeId]);
      expect(
        (
          await pool.query(`SELECT 1 FROM ${s}.application_resume_scores WHERE resume_id = $1`, [
            viaResume.resumeId,
          ])
        ).rows,
      ).toEqual([]);
      // Deleting the resume did NOT take the application with it: a score
      // is derived data about a pair, the application is not.
      expect(
        (
          await pool.query(`SELECT 1 FROM ${s}.applications WHERE id = $1`, [
            viaResume.applicationId,
          ])
        ).rows,
      ).toHaveLength(1);

      // ---- down() restores the old shape, nullable and backfill-free ----
      await migrate("down", { count: 1 });
      expect(await columnsOf("application_resume_scores")).toEqual([]);
      const restored = await columnsOf("applications");
      expect(
        restored
          .filter((column) => RETIRED_COLUMNS.includes(column.column_name))
          .map((column) => ({ column_name: column.column_name, is_nullable: column.is_nullable })),
      ).toEqual(RETIRED_COLUMNS.map((column_name) => ({ column_name, is_nullable: "YES" })));
      // Both original CHECK names come back too, with their original
      // "NULL means not scored" escape hatch.
      expect(await checkDefinition("applications", "applications_match_score_check")).toContain(
        "match_score IS NULL",
      );
      await checkDefinition("applications", "applications_level_fit_check");
      // Every surviving application is simply unscored again -- down() does
      // not invent scores any more than up() preserves them.
      const afterDown = await pool.query<{ match_score: number | null }>(
        `SELECT match_score FROM ${s}.applications WHERE id = $1`,
        [before.applicationId],
      );
      expect(afterDown.rows).toEqual([{ match_score: null }]);

      // ---- and up() re-applies cleanly (rollback-then-reapply, not one-shot) ----
      await migrate("up", { count: 1 });
      expect(await retiredScoringColumns()).toEqual([]);
      expect(await columnsOf("application_resume_scores")).toHaveLength(9);
    },
  );
});
