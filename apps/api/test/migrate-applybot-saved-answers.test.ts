import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 6aff263's migration,
//   1800000000000_applybot-saved-answers
// in a throwaway schema. Same approach as
// test/migrate-application-preferences-resume-choice-consent.test.ts: never
// touches `public`, and skipped once a newer migration exists (see
// test/migrate.test.ts for why).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS":
//
//  - NEITHER TABLE EXISTS BEFORE, BOTH DO AFTER, AND BOTH START EMPTY. There
//    is no backfill and there is nothing to back-fill: the save flag reached
//    the server before this ticket and was discarded, so no historical
//    consent exists anywhere to recover.
//  - THE UNIQUE KEY IS (user_id, question_text), not question_text alone --
//    two users may save an answer to the same question.
//  - THE CHECK ON question_text, all three conjuncts: trimmed, non-empty,
//    and within the byte bound. The bound is the one the unique index's
//    btree limit requires; see the migration header and
//    test/applybot-saved-answers.test.ts for the measurement.
//  - USAGE IS KEYED (saved_answer_id, application_id), so a second use of
//    one answer on one application is a conflict rather than a second row.
//    That is the "once per application, not once per planning pass"
//    criterion expressed in the schema rather than in code.
//  - THE DOWN. Both tables disappear, and re-running `up` restores them.
//
// PRIVACY: every fixture here is invented.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1800000000000_applybot-saved-answers.ts"];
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

describe("applybot_saved_answers and applybot_saved_answer_uses (ticket 6aff263)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "creates both tables with their key and check constraints, starts empty, and the down removes both -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Up to, but not including, this ticket's migration.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });

      // BEFORE: neither table exists.
      await expect(pool.query(`SELECT 1 FROM ${s}.applybot_saved_answers`)).rejects.toThrow();
      await expect(pool.query(`SELECT 1 FROM ${s}.applybot_saved_answer_uses`)).rejects.toThrow();

      await migrate("up", { count: 1 });

      // AFTER: both exist and both are empty. No backfill, and nothing that
      // could have been back-filled.
      expect((await pool.query(`SELECT 1 FROM ${s}.applybot_saved_answers`)).rowCount).toBe(0);
      expect((await pool.query(`SELECT 1 FROM ${s}.applybot_saved_answer_uses`)).rowCount).toBe(0);

      const userA = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('invented-saved-a@example.invalid') RETURNING id`,
      );
      const userB = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('invented-saved-b@example.invalid') RETURNING id`,
      );
      const application = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role)
         VALUES ($1, 'Thornquist Robotics', 'Invented Role') RETURNING id`,
        [userA.rows[0].id],
      );
      const question = "What was your major field of study?";

      const insertSaved = (userId: string, text: string) =>
        pool.query<{ id: string }>(
          `INSERT INTO ${s}.applybot_saved_answers (user_id, question_text, answer)
           VALUES ($1, $2, $3) RETURNING id`,
          [userId, text, JSON.stringify("Invented Studies")],
        );

      const saved = await insertSaved(userA.rows[0].id, question);
      expect(saved.rows[0].id).toMatch(/^[0-9a-f-]{36}$/);

      // UNIQUE (user_id, question_text): the same question twice for one
      // user is a conflict...
      await expect(insertSaved(userA.rows[0].id, question)).rejects.toThrow(
        /applybot_saved_answers_one_per_question/,
      );
      // ...and is perfectly legal for a different user, which is what makes
      // the key a pair rather than the question alone.
      await expect(insertSaved(userB.rows[0].id, question)).resolves.toBeTruthy();

      // THE CHECK, all three conjuncts.
      await expect(insertSaved(userA.rows[0].id, ` ${question}`)).rejects.toThrow(
        /applybot_saved_answers_question_text_is_a_key/,
      );
      await expect(insertSaved(userA.rows[0].id, "")).rejects.toThrow(
        /applybot_saved_answers_question_text_is_a_key/,
      );
      await expect(insertSaved(userA.rows[0].id, "q".repeat(2001))).rejects.toThrow(
        /applybot_saved_answers_question_text_is_a_key/,
      );
      // And the bound's own boundary: 2,000 is accepted, so the rejection
      // above is the bound and not a rejection of long text generally.
      await expect(insertSaved(userA.rows[0].id, "q".repeat(2000))).resolves.toBeTruthy();

      // USAGE: once per (answer, application).
      const insertUse = () =>
        pool.query(
          `INSERT INTO ${s}.applybot_saved_answer_uses (saved_answer_id, application_id)
           VALUES ($1, $2)`,
          [saved.rows[0].id, application.rows[0].id],
        );
      await expect(insertUse()).resolves.toBeTruthy();
      await expect(insertUse()).rejects.toThrow(/applybot_saved_answer_uses_pkey/);

      // THE DOWN: both tables go, in an order the foreign key permits.
      await migrate("down", { count: 1 });
      await expect(pool.query(`SELECT 1 FROM ${s}.applybot_saved_answers`)).rejects.toThrow();
      await expect(pool.query(`SELECT 1 FROM ${s}.applybot_saved_answer_uses`)).rejects.toThrow();
      // The user and the application it all hung off are untouched by the
      // rollback -- this migration created no column on either.
      expect((await pool.query(`SELECT 1 FROM ${s}.applications`)).rowCount).toBe(1);

      // And up again, over rows that already exist.
      await migrate("up", { count: 1 });
      expect((await pool.query(`SELECT 1 FROM ${s}.applybot_saved_answers`)).rowCount).toBe(0);
    },
    120_000,
  );
});
