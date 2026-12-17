import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 64d0d83's migration,
//   1797800000000_create-tailored-resumes
// in a throwaway schema. Same approach and reasoning as
// test/migrate-ai-usage-events.test.ts and test/migrate-application-postings
// .test.ts: never touches `public`, and skipped once a newer migration
// exists, because rolling back an interior migration breaks
// node-pg-migrate's order check (see test/migrate.test.ts's header for the
// full story).
//
// What it checks beyond "the DDL runs":
//  - both FKs (application_id, resume_id) really cascade, in both
//    directions (delete the application, delete the resume);
//  - origin is a real closed set in SQL;
//  - approved_changes is NOT NULL exactly when origin = 'generated', and
//    is otherwise free to hold ANY jsonb shape -- an object shaped like a
//    substitution change and one shaped like an insertion change both
//    insert cleanly, which is the "does not foreclose either" property
//    the ticket asked for;
//  - match_score's range CHECK, and that NULL (unscored) is allowed;
//  - the one-current-per-application partial unique index really enforces
//    at most one is_current row per application, while allowing more than
//    one NON-current row for the same application (repeat-tailoring is
//    not foreclosed);
//  - down() really removes the table, and up() re-applies cleanly after.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1797800000000_create-tailored-resumes.ts"];
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();
const s = `"${TEMP_SCHEMA}"`;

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

async function columnNames(): Promise<string[]> {
  const result = await pool.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'tailored_resumes' ORDER BY column_name",
    [TEMP_SCHEMA],
  );
  return result.rows.map((row) => row.column_name);
}

async function tableExists(): Promise<boolean> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*) AS count FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'tailored_resumes'",
    [TEMP_SCHEMA],
  );
  return Number(result.rows[0].count) === 1;
}

/** A user, an application and a resume in TEMP_SCHEMA, ready to be tailored. */
async function seedPair(suffix: string): Promise<{ applicationId: string; resumeId: string }> {
  const user = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`tailored-${suffix}@example.com`],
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
    [user.rows[0].id, `tailored-${suffix}`],
  );
  return { applicationId: application.rows[0].id, resumeId: resume.rows[0].id };
}

function insertAttempt(
  applicationId: string,
  resumeId: string,
  overrides: Record<string, unknown> = {},
): Promise<unknown> {
  const row: Record<string, unknown> = {
    application_id: applicationId,
    resume_id: resumeId,
    origin: "generated",
    approved_changes: JSON.stringify([{ kind: "substitution", before: "a", after: "b" }]),
    file_name: "tailored.docx",
    content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    file_size: 4,
    file_bytes: Buffer.from("test-bytes"),
    ...overrides,
  };
  const columns = Object.keys(row);
  return pool.query(
    `INSERT INTO ${s}.tailored_resumes (${columns.join(", ")}) VALUES (${columns
      .map((_, index) => `$${index + 1}`)
      .join(", ")})`,
    columns.map((column) => row[column]),
  );
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("create-tailored-resumes migration (ticket 64d0d83)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "creates tailored_resumes keyed through two cascading parents, enforces its CHECKs and the one-current-per-application invariant without foreclosing either change shape, and rolls back down -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists()).toBe(false);

      await migrate("up", { count: 1 });
      expect(await columnNames()).toEqual([
        "application_id",
        "approved_changes",
        "content_type",
        "created_at",
        "file_bytes",
        "file_name",
        "file_size",
        "id",
        "is_current",
        "match_score",
        "origin",
        "resume_id",
      ]);

      const pair = await seedPair("basic");

      // A plain, well-formed generated attempt.
      await insertAttempt(pair.applicationId, pair.resumeId);
      const stored = await pool.query<{
        application_id: string;
        resume_id: string;
        origin: string;
        approved_changes: unknown;
        file_name: string;
        is_current: boolean;
        match_score: number | null;
        created_at: Date;
      }>(`SELECT * FROM ${s}.tailored_resumes`);
      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]).toMatchObject({
        application_id: pair.applicationId,
        resume_id: pair.resumeId,
        origin: "generated",
        file_name: "tailored.docx",
        // DEFAULT true: a freshly written attempt is current by default.
        is_current: true,
        // NULL = not yet (re-)scored.
        match_score: null,
      });
      expect(stored.rows[0].created_at).toBeInstanceOf(Date);

      // ---- origin is a real closed set in SQL ----
      const closedSetPair = await seedPair("closed-set");
      await expect(
        insertAttempt(closedSetPair.applicationId, closedSetPair.resumeId, {
          origin: "fabricated",
        }),
      ).rejects.toThrow(/tailored_resumes_origin_check/);

      // ---- approved_changes: NOT NULL exactly when origin = 'generated' ----
      await expect(
        insertAttempt(closedSetPair.applicationId, closedSetPair.resumeId, {
          approved_changes: null,
        }),
      ).rejects.toThrow(/tailored_resumes_generated_requires_changes/);
      // An uploaded replacement may have none.
      await insertAttempt(closedSetPair.applicationId, closedSetPair.resumeId, {
        origin: "uploaded",
        approved_changes: null,
        is_current: false,
      });

      // ---- approved_changes does not foreclose either change shape ----
      const shapesPair = await seedPair("shapes");
      await insertAttempt(shapesPair.applicationId, shapesPair.resumeId, {
        approved_changes: JSON.stringify([
          { kind: "substitution", before: "Led a team", after: "Led a team of 5 engineers" },
        ]),
        is_current: false,
      });
      const substitutionRow = await pool.query<{ approved_changes: unknown }>(
        `SELECT approved_changes FROM ${s}.tailored_resumes WHERE application_id = $1 AND is_current = false ORDER BY created_at DESC LIMIT 1`,
        [shapesPair.applicationId],
      );
      expect(substitutionRow.rows[0].approved_changes).toEqual([
        { kind: "substitution", before: "Led a team", after: "Led a team of 5 engineers" },
      ]);

      const insertionPair = await seedPair("insertion-shape");
      await insertAttempt(insertionPair.applicationId, insertionPair.resumeId, {
        approved_changes: JSON.stringify([
          { kind: "insertion", anchor: "end-of-bullet-3", text: ", reducing latency by 40%" },
        ]),
      });
      const insertionRow = await pool.query<{ approved_changes: unknown }>(
        `SELECT approved_changes FROM ${s}.tailored_resumes WHERE application_id = $1`,
        [insertionPair.applicationId],
      );
      expect(insertionRow.rows[0].approved_changes).toEqual([
        { kind: "insertion", anchor: "end-of-bullet-3", text: ", reducing latency by 40%" },
      ]);

      // ---- match_score's range CHECK: 0 and 100 are legal, outside is not ----
      const rangePair = await seedPair("range");
      for (const value of [0, 50, 100]) {
        await pool.query(`DELETE FROM ${s}.tailored_resumes WHERE application_id = $1`, [
          rangePair.applicationId,
        ]);
        await insertAttempt(rangePair.applicationId, rangePair.resumeId, { match_score: value });
      }
      await pool.query(`DELETE FROM ${s}.tailored_resumes WHERE application_id = $1`, [
        rangePair.applicationId,
      ]);
      for (const value of [-1, 101]) {
        await expect(
          insertAttempt(rangePair.applicationId, rangePair.resumeId, { match_score: value }),
        ).rejects.toThrow(/tailored_resumes_match_score_check/);
      }

      // ---- one current attempt per application, enforced, while a second
      // NON-current attempt for the SAME application is allowed (repeat
      // -tailoring is not foreclosed) ----
      const currentPair = await seedPair("current");
      await insertAttempt(currentPair.applicationId, currentPair.resumeId);
      await expect(insertAttempt(currentPair.applicationId, currentPair.resumeId)).rejects.toThrow(
        /tailored_resumes_one_current_per_application/,
      );
      // A second, explicitly non-current attempt for the same application
      // inserts fine.
      await insertAttempt(currentPair.applicationId, currentPair.resumeId, {
        is_current: false,
      });
      const currentCount = await pool.query<{ count: string }>(
        `SELECT count(*) AS count FROM ${s}.tailored_resumes WHERE application_id = $1`,
        [currentPair.applicationId],
      );
      expect(Number(currentCount.rows[0].count)).toBe(2);

      // ---- both FKs cascade, in both directions ----
      const viaApplication = await seedPair("cascade-application");
      await insertAttempt(viaApplication.applicationId, viaApplication.resumeId);
      await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [
        viaApplication.applicationId,
      ]);
      expect(
        (
          await pool.query(`SELECT 1 FROM ${s}.tailored_resumes WHERE application_id = $1`, [
            viaApplication.applicationId,
          ])
        ).rows,
      ).toEqual([]);

      const viaResume = await seedPair("cascade-resume");
      await insertAttempt(viaResume.applicationId, viaResume.resumeId);
      await pool.query(`DELETE FROM ${s}.resumes WHERE id = $1`, [viaResume.resumeId]);
      expect(
        (
          await pool.query(`SELECT 1 FROM ${s}.tailored_resumes WHERE resume_id = $1`, [
            viaResume.resumeId,
          ])
        ).rows,
      ).toEqual([]);
      // Deleting the resume did NOT take the application with it.
      expect(
        (
          await pool.query(`SELECT 1 FROM ${s}.applications WHERE id = $1`, [
            viaResume.applicationId,
          ])
        ).rows,
      ).toHaveLength(1);

      // ---- down() removes the table entirely ----
      await migrate("down", { count: 1 });
      expect(await tableExists()).toBe(false);

      // ---- and up() re-applies cleanly (rollback-then-reapply, not one-shot) ----
      await migrate("up", { count: 1 });
      expect(await tableExists()).toBe(true);
      expect(await columnNames()).toHaveLength(12);
    },
    30_000,
  );
});
