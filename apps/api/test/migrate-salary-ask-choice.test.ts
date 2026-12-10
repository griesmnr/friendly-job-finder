import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket a2830b9's migration,
//   1797400000000_salary-ask-choice-drop-target-location
// in a throwaway schema. Same approach and reasoning as
// test/migrate-applybot-submit-boundary.test.ts: never touches `public`,
// and skipped once a newer migration exists, because rolling back an
// interior migration breaks node-pg-migrate's order check (see
// test/migrate.test.ts's header for the full story).
//
// What it checks, beyond "the DDL runs": the biconditional CHECK really is
// "required when, and only when, salary_ask is 'fixed_amount'" in every
// combination, and that target_location and accepts_posted_salary_midpoint
// are genuinely gone (not just unused).
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1797400000000_salary-ask-choice-drop-target-location.ts"];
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
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'application_preferences' ORDER BY column_name",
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

describe("salary-ask-choice-drop-target-location migration (ticket a2830b9)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "adds the four-way salary-ask columns and constraints, drops the old columns, rolls back down, and re-applies -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await columnNames()).toEqual(
        expect.arrayContaining(["accepts_posted_salary_midpoint", "target_location"]),
      );

      // An existing row, with real values in both columns this migration
      // retires, to prove they survive the up() (they're dropped, not
      // "happened to be empty already") and that down() recreates empty
      // replacements rather than resurrecting them.
      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('salary-ask@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      await pool.query(
        `INSERT INTO ${s}.application_preferences (user_id, accepts_posted_salary_midpoint, target_location)
         VALUES ($1, true, 'Seattle, WA')`,
        [userId],
      );

      await migrate("up", { count: 1 });
      const columns = await columnNames();
      expect(columns).not.toContain("accepts_posted_salary_midpoint");
      expect(columns).not.toContain("target_location");
      expect(columns).toEqual(expect.arrayContaining(["salary_ask", "fixed_salary_ask_usd"]));

      // The pre-existing row is still there (the column drop didn't drop
      // the row), now with both new columns NULL -- no backfill attempted.
      const migrated = await pool.query(
        `SELECT salary_ask, fixed_salary_ask_usd FROM ${s}.application_preferences WHERE user_id = $1`,
        [userId],
      );
      expect(migrated.rows[0]).toEqual({ salary_ask: null, fixed_salary_ask_usd: null });

      // THE biconditional CHECK, every combination from the migration's
      // header table.
      await expect(
        pool.query(
          `UPDATE ${s}.application_preferences SET fixed_salary_ask_usd = 50000 WHERE user_id = $1`,
          [userId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "application_preferences_fixed_salary_ask_requires_choice",
      });
      await expect(
        pool.query(
          `UPDATE ${s}.application_preferences SET salary_ask = 'range_bottom', fixed_salary_ask_usd = 50000 WHERE user_id = $1`,
          [userId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "application_preferences_fixed_salary_ask_requires_choice",
      });
      await expect(
        pool.query(
          `UPDATE ${s}.application_preferences SET salary_ask = 'fixed_amount' WHERE user_id = $1`,
          [userId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "application_preferences_fixed_salary_ask_requires_choice",
      });
      // Required AND present: passes.
      await pool.query(
        `UPDATE ${s}.application_preferences SET salary_ask = 'fixed_amount', fixed_salary_ask_usd = 140000 WHERE user_id = $1`,
        [userId],
      );
      // Neither chosen: passes (the row this migration left every OTHER
      // existing user in).
      await pool.query(
        `UPDATE ${s}.application_preferences SET salary_ask = NULL, fixed_salary_ask_usd = NULL WHERE user_id = $1`,
        [userId],
      );
      // Every non-fixed choice, with no amount, passes -- including
      // 'range_midpoint' specifically, the one value Nicole's old boolean
      // was actually about (acceptsPostedSalaryMidpoint). Exercising all
      // three, not just one, is what would catch a typo'd literal such as
      // 'range_middle' here rather than only via the API suite running
      // against an already-migrated database.
      for (const salaryAsk of ["range_bottom", "range_midpoint", "range_top"]) {
        await pool.query(
          `UPDATE ${s}.application_preferences SET salary_ask = $2 WHERE user_id = $1`,
          [userId, salaryAsk],
        );
        const stored = await pool.query<{ salary_ask: string }>(
          `SELECT salary_ask FROM ${s}.application_preferences WHERE user_id = $1`,
          [userId],
        );
        expect(stored.rows[0].salary_ask).toBe(salaryAsk);
      }

      // The enum CHECK rejects anything off the frozen list.
      await expect(
        pool.query(
          `UPDATE ${s}.application_preferences SET salary_ask = 'range_average' WHERE user_id = $1`,
          [userId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "application_preferences_salary_ask_check",
      });

      // A negative fixed amount is rejected even when the choice matches.
      await expect(
        pool.query(
          `UPDATE ${s}.application_preferences SET salary_ask = 'fixed_amount', fixed_salary_ask_usd = -1 WHERE user_id = $1`,
          [userId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "application_preferences_fixed_salary_ask_usd_check",
      });

      // min_annual_salary_usd ("Never under") is completely untouched by
      // this migration -- still present, still independently settable.
      await pool.query(
        `UPDATE ${s}.application_preferences SET min_annual_salary_usd = 100000 WHERE user_id = $1`,
        [userId],
      );

      // Down: recreates the old columns, empty -- NOT a backfill, a fresh
      // nullable column. The old true/'Seattle, WA' values do not return.
      await migrate("down", { count: 1 });
      const afterDown = await columnNames();
      expect(afterDown).toEqual(
        expect.arrayContaining(["accepts_posted_salary_midpoint", "target_location"]),
      );
      expect(afterDown).not.toContain("salary_ask");
      expect(afterDown).not.toContain("fixed_salary_ask_usd");
      const recreated = await pool.query(
        `SELECT accepts_posted_salary_midpoint, target_location FROM ${s}.application_preferences WHERE user_id = $1`,
        [userId],
      );
      expect(recreated.rows[0]).toEqual({
        accepts_posted_salary_midpoint: null,
        target_location: null,
      });

      // And back up again.
      await migrate("up", { count: 1 });
      expect(await columnNames()).toEqual(
        expect.arrayContaining(["salary_ask", "fixed_salary_ask_usd"]),
      );
    },
    120_000,
  );
});
