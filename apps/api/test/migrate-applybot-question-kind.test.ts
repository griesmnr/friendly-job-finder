import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket fa0a422's migration,
//   1798900000000_applybot-question-kind
// in a throwaway schema. Same approach and reasoning as
// test/migrate-applybot-pause-resume.test.ts: never touches `public`, and
// skipped once a newer migration exists (see test/migrate.test.ts for why).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS", and why each of these is here rather
// than in test/applybot-questions-ui.test.ts (which exercises the same
// constraints against the LIVE schema, where `kind` already exists on every
// row because the migration has already run):
//
//  - THE BACKFILL. The migration adds `kind` with a default, re-derives the
//    STRUCTURAL subset from the exact pre-migration convention
//    (`control_kind = 'choice' AND options = '[]'::jsonb`), then drops the
//    default. A test against the live schema cannot exercise this at all --
//    the column already exists there with no rows to backfill. This test
//    creates rows under the OLD schema (before this migration runs) in each
//    of the three shapes the old convention had to distinguish, migrates,
//    and checks each one landed on the right side.
//
//  - THE DEFAULT COMES OFF. A row inserted after the migration with no
//    `kind` at all must be rejected (NOT NULL, no default) -- proving the
//    default used for the backfill does not silently survive as a writer
//    convenience.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798900000000_applybot-question-kind.ts"];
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

async function columnNames(table: string): Promise<string[]> {
  const result = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 ORDER BY column_name`,
    [TEMP_SCHEMA, table],
  );
  return result.rows.map((row) => row.column_name);
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("applybot_job_questions.kind migration (ticket fa0a422)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "adds kind NOT NULL with its CHECK, backfills from the old options-emptiness convention, rejects a bad value, rolls back, and re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Migrate up to, but not including, this ticket's migration -- the
      // questions table exists (1798700000000) with no `kind` column yet.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await columnNames("applybot_job_questions")).not.toContain("kind");

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('question-kind@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const app = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'A', 'r') RETURNING id`,
        [userId],
      );
      const applicationId = app.rows[0].id;
      const job = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2) RETURNING id`,
        [userId, applicationId],
      );
      const jobId = job.rows[0].id;

      // THE THREE PRE-EXISTING SHAPES THE OLD CONVENTION HAD TO TELL APART,
      // all written under the PRE-migration schema (no `kind` column
      // exists yet to write to).
      //
      //  1. A plain yes/no FIELD question: `choice`, options absent (NULL).
      //  2. A real choice FIELD question: `choice`, options non-empty.
      //  3. A STRUCTURAL notice: `choice`, options a PRESENT, EMPTY array
      //     -- the exact old sentinel this migration's backfill re-derives.
      const booleanField = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind)
         VALUES ($1, $2, 1, 'Willing to relocate?', 'choice') RETURNING id`,
        [jobId, userId],
      );
      const realChoiceField = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, options)
         VALUES ($1, $2, 2, 'How did you hear about us?', 'choice', '[{"value":"a","label":"A"}]'::jsonb)
         RETURNING id`,
        [jobId, userId],
      );
      const structuralNotice = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, options)
         VALUES ($1, $2, 3, 'This application has more than one page.', 'choice', '[]'::jsonb)
         RETURNING id`,
        [jobId, userId],
      );

      await migrate("up", { count: 1 });

      expect(await columnNames("applybot_job_questions")).toContain("kind");

      const rows = await pool.query<{ id: string; kind: string }>(
        `SELECT id, kind FROM ${s}.applybot_job_questions WHERE job_id = $1`,
        [jobId],
      );
      const kindById = new Map(rows.rows.map((row) => [row.id, row.kind]));
      // THE BACKFILL: only the row matching the exact old sentinel
      // (choice, options = '[]') is reclassified as structural. Everything
      // else -- including a boolean question with NULL options, and a
      // real choice question with real options -- is 'field'.
      expect(kindById.get(booleanField.rows[0].id)).toBe("field");
      expect(kindById.get(realChoiceField.rows[0].id)).toBe("field");
      expect(kindById.get(structuralNotice.rows[0].id)).toBe("structural");

      // THE DEFAULT COMES OFF: a fresh insert with no `kind` at all is
      // rejected -- the backfill default did not survive as a writer
      // convenience.
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind)
           VALUES ($1, $2, 4, 'No kind given', 'text')`,
          [jobId, userId],
        ),
      ).rejects.toMatchObject({ code: "23502" });

      // THE CHECK: exactly two legal values. Assert the rejection, don't
      // assume it.
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, kind)
           VALUES ($1, $2, 5, 'A third kind', 'text', 'maybe')`,
          [jobId, userId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      // Both legal values are still accepted, directly against the DB.
      await pool.query(
        `INSERT INTO ${s}.applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, kind)
         VALUES ($1, $2, 6, 'Still a field question', 'text', 'field'),
                ($1, $2, 7, 'Still a structural notice', 'choice', 'structural')`,
        [jobId, userId],
      );

      // DOWN. The column drops; the table and every other column survive
      // (this migration owns only `kind`).
      await migrate("down", { count: 1 });
      expect(await columnNames("applybot_job_questions")).not.toContain("kind");
      const afterDown = await pool.query(
        `SELECT control_kind FROM ${s}.applybot_job_questions WHERE id = $1`,
        [structuralNotice.rows[0].id],
      );
      expect(afterDown.rows[0].control_kind).toBe("choice");

      // UP AGAIN. The backfill runs a second time over the same rows,
      // which is where a non-idempotent-in-shape `up` would show it.
      await migrate("up", { count: 1 });
      expect(await columnNames("applybot_job_questions")).toContain("kind");
      const rebackfilled = await pool.query<{ kind: string }>(
        `SELECT kind FROM ${s}.applybot_job_questions WHERE id = $1`,
        [structuralNotice.rows[0].id],
      );
      expect(rebackfilled.rows[0].kind).toBe("structural");
    },
    120_000,
  );
});
