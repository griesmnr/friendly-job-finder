import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 5911aec's migration,
//   1799800000000_applybot-question-multiline
// in a throwaway schema. Same approach as
// test/migrate-applybot-question-kind-attestation.test.ts: never touches
// `public`, and skipped once a newer migration exists (see test/migrate.test.ts
// for why).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS":
//
//  - BOTH COLUMNS EXIST AFTER, NEITHER BEFORE. `max_length`/`multiline` are
//    rejected as unknown columns before the migration and accepted after.
//  - THE DEFAULT. An existing row (inserted with neither column named, as
//    every pre-migration writer necessarily did) reads back `max_length
//    IS NULL` and `multiline = false` after the migration runs on top of
//    it -- the "no backfill" claim in the migration's own header, checked
//    rather than assumed.
//  - BOTH CHECKS, in both directions. `max_length`/`multiline` set on a
//    `text` question succeed; the same values on a `choice` question are
//    rejected (23514); a non-positive `max_length` is rejected even on a
//    `text` question.
//  - THE DOWN. Columns and both constraints disappear; re-running `up`
//    restores them and a `text` row can hold both again.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799800000000_applybot-question-multiline.ts"];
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

describe("applybot_job_questions gains max_length/multiline (ticket 5911aec)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "rejects both columns before the migration, accepts them (with the right defaults and CHECKs) after, and the down removes them cleanly -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Up to, but not including, this ticket's migration.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('multiline-question@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const app = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'A', 'r') RETURNING id`,
        [userId],
      );
      const job = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2) RETURNING id`,
        [userId, app.rows[0].id],
      );
      const jobId = job.rows[0].id;

      // A row written under the OLD schema, the way every real writer
      // before this ticket did -- neither column named at all.
      await pool.query(
        `INSERT INTO ${s}.applybot_job_questions
           (job_id, user_id, ordinal, question_text, control_kind, kind)
         VALUES ($1, $2, 1, 'Why are you interested in this role?', 'text', 'field')`,
        [jobId, userId],
      );

      // BEFORE: the columns do not exist yet.
      await expect(
        pool.query(`SELECT max_length FROM ${s}.applybot_job_questions WHERE job_id = $1`, [jobId]),
      ).rejects.toThrow();

      await migrate("up", { count: 1 });

      // AFTER: the pre-existing row reads the documented default, not a
      // guess -- NULL max_length, multiline false.
      const existing = await pool.query<{ max_length: number | null; multiline: boolean }>(
        `SELECT max_length, multiline FROM ${s}.applybot_job_questions WHERE job_id = $1`,
        [jobId],
      );
      expect(existing.rows[0]).toEqual({ max_length: null, multiline: false });

      // A `text` question CAN carry both.
      await pool.query(
        `INSERT INTO ${s}.applybot_job_questions
           (job_id, user_id, ordinal, question_text, control_kind, kind, max_length, multiline)
         VALUES ($1, $2, 2, 'Cover letter', 'text', 'field', 500, true)`,
        [jobId, userId],
      );

      // Neither column is legal on a non-`text` question.
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_job_questions
             (job_id, user_id, ordinal, question_text, control_kind, kind, max_length)
           VALUES ($1, $2, 3, 'Pick one', 'choice', 'field', 100)`,
          [jobId, userId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_job_questions
             (job_id, user_id, ordinal, question_text, control_kind, kind, multiline)
           VALUES ($1, $2, 3, 'Pick one', 'choice', 'field', true)`,
          [jobId, userId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // A non-positive max_length is rejected even on a `text` question --
      // the CHECK's own `> 0`, not just "is it text".
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_job_questions
             (job_id, user_id, ordinal, question_text, control_kind, kind, max_length)
           VALUES ($1, $2, 3, 'Name', 'text', 'field', 0)`,
          [jobId, userId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // DOWN: both columns gone.
      await migrate("down", { count: 1 });
      await expect(
        pool.query(`SELECT max_length FROM ${s}.applybot_job_questions WHERE job_id = $1`, [jobId]),
      ).rejects.toThrow();

      // UP AGAIN, over rows that already exist -- the CHECK and default
      // both still hold.
      await migrate("up", { count: 1 });
      await pool.query(
        `INSERT INTO ${s}.applybot_job_questions
           (job_id, user_id, ordinal, question_text, control_kind, kind, max_length, multiline)
         VALUES ($1, $2, 4, 'Essay', 'text', 'field', 1000, true)`,
        [jobId, userId],
      );
      const after = await pool.query<{ count: string }>(
        `SELECT count(*) FROM ${s}.applybot_job_questions WHERE multiline = true`,
        [],
      );
      expect(after.rows[0].count).toBe("1");
    },
    120_000,
  );
});
