import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 6809999's migration,
//   1799400000000_tailored-resume-offered-edits-ceiling
// in a throwaway schema. Same harness and gating as
// test/migrate-posting-click-retention.test.ts: never touches `public`,
// builds its own copy of the schema from this worktree's own migrations/
// directory, and gates ONLY the rollback on being newest (rolling back an
// interior migration breaks node-pg-migrate's order check -- see
// test/migrate.test.ts's header).
//
// WHAT THIS PROVES THAT READING THE MIGRATION CANNOT:
//
//  1. BEFORE: `tailored_resumes` has no `offered_edits_ceiling_score` and
//     `tailored_resume_score_ceilings` does not exist -- so the test is
//     measuring this migration's effect, not a column some earlier one
//     happened to add.
//  2. THE COLUMN IS NULLABLE AND RANGE-CHECKED. NULL is a first-class
//     value (her four existing rows are deliberately not backfilled), 0 and
//     100 insert, 101 and -1 are refused BY NAME.
//  3. `match_score` IS UNTOUCHED BY ALL OF IT -- still present, still
//     nullable, still range-checked. The point of the new column is that it
//     sits BESIDE that one rather than filling it in.
//  4. THE CARRIER CASCADES FROM BOTH PARENTS, in both directions (delete
//     the application; delete the resume), which is what makes
//     scripts/reset-user.ts's two new EXPECTED_CASCADE_FOREIGN_KEYS entries
//     true rather than merely declared.
//  5. THE PAIR IS THE KEY: a second row for the same (application, resume)
//     is a primary-key violation, so an upsert is the only way to write one
//     twice -- and ON CONFLICT DO UPDATE really does replace it in place.
//  6. `ceiling_score` is NOT NULL and range-checked: "no ceiling" is said
//     by the ABSENCE of a row, never by a row holding a null.
//  7. THE ROUND TRIP: down() removes both the table and the column, and
//     up() re-applies cleanly afterwards.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799400000000_tailored-resume-offered-edits-ceiling.ts"];
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();
const s = `"${TEMP_SCHEMA}"`;

function migrationFilesInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.ts$/.test(name))
    .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]));
}

/** How many migrations come before this ticket's -- by POSITION, so the next
 * migration to land does not have to touch this file. */
function migrationsBeforeThisTicket(): number {
  const files = migrationFilesInOrder();
  const index = files.indexOf(THIS_TICKETS_MIGRATIONS[0]);
  if (index < 0) {
    throw new Error(
      `${THIS_TICKETS_MIGRATIONS[0]} is not in migrations/ -- this test cannot position itself.`,
    );
  }
  return index;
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

async function columnIsNullable(table: string, column: string): Promise<boolean | null> {
  const result = await pool.query<{ is_nullable: string }>(
    `SELECT is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    [TEMP_SCHEMA, table, column],
  );
  if (result.rows.length === 0) return null;
  return result.rows[0].is_nullable === "YES";
}

async function tableExists(table: string): Promise<boolean> {
  const result = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = $2
     ) AS exists`,
    [TEMP_SCHEMA, table],
  );
  return result.rows[0].exists;
}

/** 'c' is CASCADE, 'n' is SET NULL -- pg_constraint.confdeltype. */
async function ceilingFkActions(): Promise<Record<string, string>> {
  const result = await pool.query<{ attname: string; on_delete: string }>(
    `SELECT att.attname, con.confdeltype::text AS on_delete
       FROM pg_constraint con
       JOIN pg_namespace ns ON ns.oid = con.connamespace
       JOIN pg_attribute att
         ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
      WHERE ns.nspname = $1
        AND con.contype = 'f'
        AND con.conrelid = ($1 || '.tailored_resume_score_ceilings')::regclass`,
    [TEMP_SCHEMA],
  );
  return Object.fromEntries(result.rows.map((row) => [row.attname, row.on_delete]));
}

let seedCounter = 0;

async function seedPair(): Promise<{ applicationId: string; resumeId: string }> {
  seedCounter += 1;
  const user = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`ceiling-migration-${seedCounter}@example.test`],
  );
  const userId = user.rows[0].id;
  const application = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.applications (user_id, company, role)
     VALUES ($1, 'Northwind Systems', 'Senior Platform Engineer') RETURNING id`,
    [userId],
  );
  // Invented bytes: this file never reads a real resume (see
  // test/tailored-resumes.test.ts's header on docx-samples/real).
  const resume = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.resumes
       (user_id, correlation_token_hash, name, file_name, content_type, file_size, file_bytes)
     VALUES ($1, $2, 'Invented resume', 'invented.docx', 'application/octet-stream', 4, $3)
     RETURNING id`,
    [userId, `ceiling-migration-${seedCounter}`, Buffer.from("fake")],
  );
  return { applicationId: application.rows[0].id, resumeId: resume.rows[0].id };
}

async function insertAttempt(
  applicationId: string,
  resumeId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const row: Record<string, unknown> = {
    application_id: applicationId,
    resume_id: resumeId,
    origin: "generated",
    approved_changes: JSON.stringify([]),
    file_name: "invented-tailored.docx",
    content_type: "application/octet-stream",
    file_size: 4,
    file_bytes: Buffer.from("fake"),
    // `is_current` DEFAULTs true, and `tailored_resumes_one_current_per_
    // application` is a partial unique index -- so several attempts for one
    // application can only coexist if all but one are non-current (that
    // index is 1797800000000's own property and is pinned by
    // test/migrate-tailored-resumes.test.ts, not re-tested here). This file
    // inserts several attempts per pair purely to exercise the new column's
    // CHECK, so none of them claims to be current.
    is_current: false,
    ...overrides,
  };
  const columns = Object.keys(row);
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.tailored_resumes (${columns.join(", ")})
     VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})
     RETURNING id`,
    columns.map((column) => row[column]),
  );
  return result.rows[0].id;
}

async function insertCeiling(
  applicationId: string,
  resumeId: string,
  ceilingScore: number | null,
  offered: unknown = ["a".repeat(64)],
): Promise<void> {
  await pool.query(
    `INSERT INTO ${s}.tailored_resume_score_ceilings
       (application_id, resume_id, ceiling_score, offered_suggestions)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [applicationId, resumeId, ceilingScore, JSON.stringify(offered)],
  );
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("the offered-edits ceiling migration, forward (ticket 6809999)", () => {
  it("adds a nullable, range-checked column beside match_score and a two-parent carrier table", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    // ---- BEFORE: neither thing exists ----
    expect(await columnIsNullable("tailored_resumes", "offered_edits_ceiling_score")).toBeNull();
    expect(await tableExists("tailored_resume_score_ceilings")).toBe(false);
    // ...and match_score already does, which is the column this ticket
    // must NOT repurpose.
    expect(await columnIsNullable("tailored_resumes", "match_score")).toBe(true);

    await migrate("up");

    // ---- AFTER ----
    expect(await columnIsNullable("tailored_resumes", "offered_edits_ceiling_score")).toBe(true);
    expect(await tableExists("tailored_resume_score_ceilings")).toBe(true);
    // match_score is untouched: still there, still nullable. A migration
    // that "simplified" by dropping or tightening it would fail here.
    expect(await columnIsNullable("tailored_resumes", "match_score")).toBe(true);

    const pair = await seedPair();

    // ---- NULL is a first-class value: not backfilled, not defaulted ----
    const unscored = await insertAttempt(pair.applicationId, pair.resumeId);
    const unscoredRow = await pool.query<{ offered_edits_ceiling_score: number | null }>(
      `SELECT offered_edits_ceiling_score FROM ${s}.tailored_resumes WHERE id = $1`,
      [unscored],
    );
    expect(unscoredRow.rows[0].offered_edits_ceiling_score).toBeNull();

    // ---- the range CHECK, by name ----
    for (const value of [0, 100, 50]) {
      await expect(
        insertAttempt(pair.applicationId, pair.resumeId, {
          offered_edits_ceiling_score: value,
        }),
      ).resolves.toBeTruthy();
    }
    for (const value of [-1, 101]) {
      await expect(
        insertAttempt(pair.applicationId, pair.resumeId, {
          offered_edits_ceiling_score: value,
        }),
      ).rejects.toThrow(/tailored_resumes_offered_edits_ceiling_score_check/);
    }
  });

  it("keys the carrier on the pair, refuses a null or out-of-range score, and cascades from both parents", async () => {
    const pair = await seedPair();

    // ---- NOT NULL: "no ceiling" is said by having no row ----
    await expect(insertCeiling(pair.applicationId, pair.resumeId, null)).rejects.toThrow(
      /ceiling_score/,
    );
    await expect(insertCeiling(pair.applicationId, pair.resumeId, 101)).rejects.toThrow(
      /tailored_resume_score_ceilings_ceiling_score_check/,
    );

    await insertCeiling(pair.applicationId, pair.resumeId, 78);

    // ---- THE PAIR IS THE KEY: a second row for it is a PK violation ----
    await expect(insertCeiling(pair.applicationId, pair.resumeId, 84)).rejects.toThrow(
      /duplicate key|pkey/,
    );
    // ...so replacing a measurement means an upsert, which works in place.
    await pool.query(
      `INSERT INTO ${s}.tailored_resume_score_ceilings
         (application_id, resume_id, ceiling_score, offered_suggestions)
       VALUES ($1, $2, 84, '[]'::jsonb)
       ON CONFLICT (application_id, resume_id) DO UPDATE
          SET ceiling_score = EXCLUDED.ceiling_score`,
      [pair.applicationId, pair.resumeId],
    );
    const replaced = await pool.query<{ ceiling_score: number; count: string }>(
      `SELECT ceiling_score, count(*) OVER () AS count
         FROM ${s}.tailored_resume_score_ceilings
        WHERE application_id = $1 AND resume_id = $2`,
      [pair.applicationId, pair.resumeId],
    );
    expect(replaced.rows).toHaveLength(1);
    expect(replaced.rows[0].ceiling_score).toBe(84);

    // ---- BOTH foreign keys cascade ----
    expect(await ceilingFkActions()).toEqual({ application_id: "c", resume_id: "c" });

    // ...and really do, in both directions.
    await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [pair.applicationId]);
    expect(
      (await pool.query(`SELECT 1 FROM ${s}.tailored_resume_score_ceilings`)).rows,
    ).toHaveLength(0);

    const second = await seedPair();
    await insertCeiling(second.applicationId, second.resumeId, 66);
    await pool.query(`DELETE FROM ${s}.resumes WHERE id = $1`, [second.resumeId]);
    expect(
      (await pool.query(`SELECT 1 FROM ${s}.tailored_resume_score_ceilings`)).rows,
    ).toHaveLength(0);
  });

  it.skipIf(!areTheseTheNewestMigrations())(
    "rolls back both halves and re-applies cleanly",
    async () => {
      await migrate("down", { count: 1 });
      expect(await tableExists("tailored_resume_score_ceilings")).toBe(false);
      expect(await columnIsNullable("tailored_resumes", "offered_edits_ceiling_score")).toBeNull();
      // The table it added a column TO survives the rollback, with
      // match_score still on it -- down() drops a column, not the table.
      expect(await tableExists("tailored_resumes")).toBe(true);
      expect(await columnIsNullable("tailored_resumes", "match_score")).toBe(true);

      await migrate("up");
      expect(await tableExists("tailored_resume_score_ceilings")).toBe(true);
      expect(await columnIsNullable("tailored_resumes", "offered_edits_ceiling_score")).toBe(true);
    },
  );
});
