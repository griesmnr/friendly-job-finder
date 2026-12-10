import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket c71be74's migration,
//   1797300000000_applybot-submit-boundary
// in a throwaway schema. Same approach and reasoning as
// test/migrate-applybot-jobs.test.ts: never touches `public`, and skipped
// once a newer migration exists, because rolling back an interior migration
// breaks node-pg-migrate's order check (see test/migrate.test.ts's header
// for the full story).
//
// What it checks, beyond "the DDL runs": the constraints this migration
// adds ARE the submit boundary. The claim query in src/applybot/jobs.ts
// filters on phase, and test/applybot-crash-retry.test.ts proves that
// filter is load-bearing on its own -- but the constraint below is what
// makes the row needing that filter unwritable in the first place, so it is
// checked here against a real Postgres rather than taken on trust.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1797300000000_applybot-submit-boundary.ts"];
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

async function columnNames(): Promise<string[]> {
  const result = await pool.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'applybot_jobs' ORDER BY column_name",
    [TEMP_SCHEMA],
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

describe("applybot submit-boundary migration (ticket c71be74)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "adds the boundary columns and constraints, rolls back down, and re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await columnNames()).not.toContain("phase");

      // A job already RUNNING when the migration lands, to exercise the
      // backfill rather than only the empty-table path.
      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('boundary@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const apps = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role)
         VALUES ($1, 'A', 'r'), ($1, 'B', 'r') RETURNING id`,
        [userId],
      );
      const [app1, app2] = apps.rows.map((row) => row.id);
      const legacy = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id, status, started_at)
         VALUES ($1, $2, 'running', now()) RETURNING id`,
        [userId, app1],
      );
      const legacyId = legacy.rows[0].id;

      await migrate("up", { count: 1 });
      expect(await columnNames()).toEqual(
        expect.arrayContaining(["phase", "lease_id", "heartbeat_at", "attempts"]),
      );

      // The pre-existing running row is now a well-formed pre-submit
      // attempt with a lease it never saw, so its own worker (which knows
      // nothing about leases) cannot write to it and the recovery sweep
      // will retry it.
      const backfilled = await pool.query(
        `SELECT phase, attempts, lease_id IS NOT NULL AS has_lease, heartbeat_at IS NOT NULL AS has_beat
         FROM ${s}.applybot_jobs WHERE id = $1`,
        [legacyId],
      );
      expect(backfilled.rows[0]).toEqual({
        phase: "navigating",
        attempts: 1,
        has_lease: true,
        has_beat: true,
      });

      const fresh = await pool.query(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2)
         RETURNING status, phase, attempts, lease_id, heartbeat_at`,
        [userId, app2],
      );
      expect(fresh.rows[0]).toEqual({
        status: "queued",
        phase: "queued",
        attempts: 0,
        lease_id: null,
        heartbeat_at: null,
      });

      // THE boundary constraint: a claimable row can never be past submit.
      await expect(
        pool.query(`UPDATE ${s}.applybot_jobs SET phase = 'submitting' WHERE application_id = $1`, [
          app2,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
      // And an unknown phase is refused outright, so the claim query's
      // allowlist can never be fed something it has not been taught about.
      await expect(
        pool.query(`UPDATE ${s}.applybot_jobs SET phase = 'bogus' WHERE application_id = $1`, [
          app2,
        ]),
      ).rejects.toMatchObject({ code: "23514" });

      // needs_human is a real status now, terminal, and it needs a reason.
      await expect(
        pool.query(
          `UPDATE ${s}.applybot_jobs SET status = 'needs_human', finished_at = now(), lease_id = NULL
           WHERE id = $1`,
          [legacyId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await pool.query(
        `UPDATE ${s}.applybot_jobs SET status = 'needs_human', phase = 'submitting',
           finished_at = now(), lease_id = NULL, heartbeat_at = NULL, error = 'unknown'
         WHERE id = $1`,
        [legacyId],
      );

      // one-active-per-application now counts needs_human: the user cannot
      // queue that application again while its outcome is unknown.
      await expect(
        pool.query(`INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2)`, [
          userId,
          app1,
        ]),
      ).rejects.toMatchObject({ code: "23505" });

      // ... but it holds no worker slot, so another of this user's jobs may
      // still run.
      await pool.query(
        `UPDATE ${s}.applybot_jobs SET status = 'running', phase = 'navigating',
           started_at = now(), heartbeat_at = now(), lease_id = gen_random_uuid(), attempts = 1
         WHERE application_id = $1`,
        [app2],
      );

      // A running job must hold a lease, and only a running job may.
      await expect(
        pool.query(`UPDATE ${s}.applybot_jobs SET lease_id = NULL WHERE application_id = $1`, [
          app2,
        ]),
      ).rejects.toMatchObject({ code: "23514" });

      // Down refuses while a needs_human row exists, because the previous
      // schema has nowhere to put it and nobody but the user may decide
      // whether it submitted.
      await expect(migrate("down", { count: 1 })).rejects.toThrow(/needs_human/);

      await pool.query(
        `UPDATE ${s}.applybot_jobs SET status = 'failed', error = 'resolved by hand' WHERE id = $1`,
        [legacyId],
      );
      await migrate("down", { count: 1 });
      expect(await columnNames()).not.toContain("phase");
      await migrate("up", { count: 1 });
      expect(await columnNames()).toContain("phase");
    },
    120_000,
  );
});
