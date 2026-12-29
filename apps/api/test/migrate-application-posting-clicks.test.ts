import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 2533436 Part 1's migration,
//   1799000000000_create-application-posting-clicks
// in a throwaway schema. Same approach and reasoning as
// test/migrate-application-postings.test.ts: never touches `public`, and
// skipped once a newer migration exists, because rolling back an interior
// migration breaks node-pg-migrate's order check (see test/migrate.test.ts's
// header for the full story).
//
// TICKET c8c199b narrowed this file's scope. It used to also carry the
// column set, both CHECK constraints and both parents' cascade behaviour --
// 16 assertions in one `it.skipIf`. Those are properties of the CURRENT
// schema, not of "this migration is newest", so landing
// 1799100000000_posting-click-retention.ts (which already happened, ticket
// 579a412) retired them along with the genuinely rollback-only half,
// silently. They now live permanently in
// test/application-posting-clicks-schema.test.ts (column set,
// `surface_not_blank`), test/reset-user.test.ts (both parents' ON DELETE
// actions, via its catalog-driven foreign-key check) and
// test/delete-application.test.ts (the `application_id` SET NULL behaviour,
// end to end against the real route). `identifies_something_check` is not
// re-homed anywhere: 1799100000000 made `posting_url` NOT NULL, which now
// always satisfies that CHECK's own OR clause first, so it can no longer
// fail via ordinary INSERT -- see that migration's header, point 1. See
// test/application-posting-clicks-schema.test.ts's own header for the full,
// exhaustive accounting of where every one of the original 16 assertions
// (not just these four) lives now -- this paragraph is a summary, not the
// ledger.
//
// What THIS file still checks, and only this: up() creates a usable table
// and down() really removes it -- which can only ever be exercised while
// this migration is the newest thing applied, so it is the one half of the
// original 16 assertions this test was always the right home for.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799000000000_create-application-posting-clicks.ts"];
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

async function tableExists(): Promise<boolean> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*) AS count FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'application_posting_clicks'",
    [TEMP_SCHEMA],
  );
  return Number(result.rows[0].count) === 1;
}

/** A user, with an application hanging off them, in the throwaway schema. */
async function seedUserAndApplication(): Promise<{ userId: string; applicationId: string }> {
  const user = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`clicks-${randomUUID()}@example.com`],
  );
  const application = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.applications (user_id, company, role, job_url) VALUES ($1, 'Acme', 'Engineer', 'https://example.com/job') RETURNING id`,
    [user.rows[0].id],
  );
  return { userId: user.rows[0].id, applicationId: application.rows[0].id };
}

async function insertClick(values: Record<string, unknown>): Promise<void> {
  const columns = Object.keys(values);
  await pool.query(
    `INSERT INTO ${s}.application_posting_clicks (${columns.join(", ")}) VALUES (${columns
      .map((_, index) => `$${index + 1}`)
      .join(", ")})`,
    columns.map((column) => values[column]),
  );
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("create-application-posting-clicks migration (ticket 2533436, Part 1)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "up() creates a usable application_posting_clicks, down() really removes it -- skipped once a newer migration exists (see test/migrate.test.ts for why; see c8c199b for why the schema assertions this test used to also carry live elsewhere now)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists()).toBe(false);

      await migrate("up", { count: 1 });
      expect(await tableExists()).toBe(true);

      // A minimal smoke insert -- just enough to show up() produced a
      // table that actually accepts the row shape the app writes, not just
      // one that exists. The schema's forever-true properties (column set,
      // CHECKs, cascades) are asserted elsewhere; see this file's header.
      const { userId, applicationId } = await seedUserAndApplication();
      await insertClick({
        user_id: userId,
        application_id: applicationId,
        posting_url: "https://example.com/job",
        surface: "dashboard_row",
      });
      const stored = await pool.query(
        `SELECT 1 FROM ${s}.application_posting_clicks WHERE user_id = $1`,
        [userId],
      );
      expect(stored.rows).toHaveLength(1);

      await migrate("down", { count: 1 });
      expect(await tableExists()).toBe(false);
    },
    30_000,
  );
});
