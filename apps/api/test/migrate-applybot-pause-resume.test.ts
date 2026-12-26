import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket a7c7578's migration,
//   1798700000000_applybot-pause-resume
// in a throwaway schema. Same approach and reasoning as
// test/migrate-applybot-submit-boundary.test.ts: never touches `public`, and
// skipped once a newer migration exists, because rolling back an interior
// migration breaks node-pg-migrate's order check (see test/migrate.test.ts's
// header for the full story).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS", and why each of these is here rather
// than in test/applybot-pause-resume.test.ts (which exercises the same
// constraints against the LIVE schema through the application):
//
//  - THE BACKFILL. §11.3 item 4 requires an unconditional UPDATE before
//    CHECK #2 is added, because ADD CONSTRAINT validates existing rows and a
//    row already in phase 'submitting' would fail it with the column NULL.
//    That statement affects zero rows on every machine today -- no submission
//    code exists -- so the only way to know it works is to put such a row
//    there first and migrate over it. A test against the live schema cannot
//    do that: the constraint is already in place there.
//
//  - THE ROLLBACK. Ticket d17115d records that every new migration retires
//    about 90% of the previous one's test and only one rollback test is ever
//    live, so this is that one until the next migration lands.
//
//  - THE WRITE-ONCE TRIGGER'S EXISTENCE AND REMOVAL. The down migration has
//    to drop the trigger before the function and the function before the
//    column; getting that order wrong fails only on a rollback, which is
//    exactly what nothing else runs.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798700000000_applybot-pause-resume.ts"];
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

async function tableNames(): Promise<string[]> {
  const result = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 ORDER BY table_name`,
    [TEMP_SCHEMA],
  );
  return result.rows.map((row) => row.table_name);
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("applybot pause-and-resume migration (ticket a7c7578)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "adds the column, both CHECKs, the write-once trigger and the two tables, backfills an already-submitting row, rolls back down, and re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await columnNames("applybot_jobs")).not.toContain("submit_attempted_at");
      expect(await tableNames()).not.toContain("applybot_job_plans");
      expect(await tableNames()).not.toContain("applybot_job_questions");

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('pause-resume@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const apps = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role)
         VALUES ($1, 'A', 'r'), ($1, 'B', 'r'), ($1, 'C', 'r') RETURNING id`,
        [userId],
      );
      const [app1, app2, app3] = apps.rows.map((row) => row.id);

      // THE ROW THE BACKFILL EXISTS FOR, and the only place it can be
      // created: a job already at the submit boundary before the column
      // existed. Legal under the pre-migration schema (needs_human is
      // terminal, so applybot_jobs_queued_is_pre_submit says nothing about
      // its phase) and fatal to ADD CONSTRAINT without the UPDATE, because
      // the new column would be NULL on a row whose phase says it may have
      // submitted.
      const finishedAt = new Date("2026-12-01T10:00:00.000Z");
      const alreadySubmitting = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs
           (user_id, application_id, status, phase, started_at, finished_at, error, attempts)
         VALUES ($1, $2, 'needs_human', 'submitting', $3, $4, 'pre-existing', 1)
         RETURNING id`,
        [userId, app1, new Date("2026-12-01T09:00:00.000Z"), finishedAt],
      );
      const legacyId = alreadySubmitting.rows[0].id;
      // A second one with no finished_at, so the coalesce chain's second arm
      // is exercised too rather than only its first.
      const startedAt = new Date("2026-12-01T11:00:00.000Z");
      const noFinish = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs
           (user_id, application_id, status, phase, started_at, heartbeat_at, lease_id, attempts)
         VALUES ($1, $2, 'running', 'submitted', $3, $3, gen_random_uuid(), 1)
         RETURNING id`,
        [userId, app2, startedAt],
      );
      const noFinishId = noFinish.rows[0].id;

      await migrate("up", { count: 1 });

      expect(await columnNames("applybot_jobs")).toContain("submit_attempted_at");
      expect(await tableNames()).toEqual(
        expect.arrayContaining(["applybot_job_plans", "applybot_job_questions"]),
      );

      // THE BACKFILL, both arms. finished_at wins where there is one;
      // started_at is the fallback. (now() is the third arm and is
      // unreachable here, since applybot_jobs_chck_1 makes started_at NOT
      // NULL on every non-queued row -- it is in the statement for the row
      // shape a future schema change might allow.)
      const backfilled = await pool.query<{ id: string; submit_attempted_at: Date }>(
        `SELECT id, submit_attempted_at FROM ${s}.applybot_jobs WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [[legacyId, noFinishId]],
      );
      const byId = new Map(backfilled.rows.map((row) => [row.id, row.submit_attempted_at]));
      expect(byId.get(legacyId)).toEqual(finishedAt);
      expect(byId.get(noFinishId)).toEqual(startedAt);

      // A fresh job is untouched by any of it: NULL column, pre-submit.
      const fresh = await pool.query<{ id: string; submit_attempted_at: Date | null }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2)
         RETURNING id, submit_attempted_at`,
        [userId, app3],
      );
      expect(fresh.rows[0].submit_attempted_at).toBeNull();
      const freshId = fresh.rows[0].id;

      // CHECK #1: a row that has attempted a submit can never be queued.
      // Asserted on the backfilled row, which is the only one in this
      // schema that HAS a timestamp.
      await expect(
        pool.query(
          `UPDATE ${s}.applybot_jobs SET status = 'queued', phase = 'queued', finished_at = NULL,
             error = NULL, started_at = NULL WHERE id = $1`,
          [legacyId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // CHECK #2, both directions, including the NULL case that an `=`
      // spelling would pass vacuously.
      await expect(
        pool.query(`UPDATE ${s}.applybot_jobs SET phase = 'submitting' WHERE id = $1`, [freshId]),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(`UPDATE ${s}.applybot_jobs SET submit_attempted_at = NULL WHERE id = $1`, [
          legacyId,
        ]),
      ).rejects.toThrow(/write-once/);

      // THE WRITE-ONCE TRIGGER. Installed, and it is what refuses the
      // statement that satisfies both CHECKs: all three columns moved
      // together, leaving a clean queued row with no record of the submit.
      const trigger = await pool.query<{ name: string }>(
        `SELECT tgname AS name FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = 'applybot_jobs' AND NOT t.tgisinternal`,
        [TEMP_SCHEMA],
      );
      expect(trigger.rows.map((row) => row.name)).toContain(
        "applybot_jobs_submit_attempt_write_once",
      );
      await expect(
        pool.query(
          `UPDATE ${s}.applybot_jobs
             SET status = 'queued', phase = 'queued', submit_attempted_at = NULL,
                 finished_at = NULL, error = NULL, started_at = NULL
           WHERE id = $1`,
          [legacyId],
        ),
      ).rejects.toThrow(/write-once/);

      // The composite owner key: a plan or a question cannot name an owner
      // its job does not have.
      const stranger = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('stranger@example.com') RETURNING id`,
      );
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_job_plans (job_id, user_id, plan) VALUES ($1, $2, '{}')`,
          [legacyId, stranger.rows[0].id],
        ),
      ).rejects.toMatchObject({ code: "23503" });
      await pool.query(
        `INSERT INTO ${s}.applybot_job_plans (job_id, user_id, plan) VALUES ($1, $2, '{}')`,
        [legacyId, userId],
      );
      await pool.query(
        `INSERT INTO ${s}.applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind)
         VALUES ($1, $2, 1, 'Anything else?', 'text')`,
        [legacyId, userId],
      );

      // DOWN. No refusal clause, unlike 1797300000000's: dropping the column
      // loses nothing the previous schema cannot express, because `phase`
      // still says 'submitting'. The two tables go with it, questions
      // before plans before the constraint before the trigger before the
      // function before the column -- all of which only ever runs here.
      await migrate("down", { count: 1 });
      expect(await columnNames("applybot_jobs")).not.toContain("submit_attempted_at");
      expect(await tableNames()).not.toContain("applybot_job_plans");
      expect(await tableNames()).not.toContain("applybot_job_questions");
      const afterDown = await pool.query<{ phase: string; status: string }>(
        `SELECT phase, status FROM ${s}.applybot_jobs WHERE id = $1`,
        [legacyId],
      );
      expect(afterDown.rows[0]).toEqual({ phase: "submitting", status: "needs_human" });
      // The function is gone too, not merely detached from its trigger: a
      // down that dropped only the trigger would leave a function the next
      // `up` cannot CREATE.
      const leftoverFunction = await pool.query(
        `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = 'applybot_jobs_submit_attempt_write_once'`,
        [TEMP_SCHEMA],
      );
      expect(leftoverFunction.rowCount).toBe(0);

      // UP AGAIN. The backfill runs a second time over the same row, which
      // is where an `up` that is not idempotent in shape would show it.
      await migrate("up", { count: 1 });
      expect(await columnNames("applybot_jobs")).toContain("submit_attempted_at");
      const rebackfilled = await pool.query<{ submit_attempted_at: Date }>(
        `SELECT submit_attempted_at FROM ${s}.applybot_jobs WHERE id = $1`,
        [legacyId],
      );
      expect(rebackfilled.rows[0].submit_attempted_at).toEqual(finishedAt);
    },
    120_000,
  );
});
