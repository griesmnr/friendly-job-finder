import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 13990ad's migration,
//   1798800000000_add-salary-range-to-application-postings
// in a throwaway schema. Same approach as test/migrate-application-postings.test.ts:
// never touches `public`, and skipped once a newer migration exists (see
// test/migrate.test.ts's header for why rolling back an interior migration
// does not work with node-pg-migrate's order check).
//
// What it checks beyond "the DDL runs": the three new columns round-trip a
// real value (including a non-USD currency and a decimal min/max, which an
// `integer` column would have rejected or truncated), the four CHECK
// constraints (pairing, order, non-negative, currency-requires-range) each
// reject the row they exist to reject, and down() removes exactly the
// three columns it added -- leaving the rest of the table, and its rows,
// untouched.
//
// The long-lived half -- that the live table's columns still match what the
// query layer reads, after newer migrations have landed and this file has
// stopped running -- is in test/missing-scores.test.ts's "schema drift
// guards" describe block, extended for this ticket the same way 50c8135
// extended it originally.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798800000000_add-salary-range-to-application-postings.ts"];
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
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'application_postings' ORDER BY column_name",
    [TEMP_SCHEMA],
  );
  return result.rows.map((row) => row.column_name);
}

/** A user and an application in the throwaway schema, to hang snapshots off. */
async function seedApplication(): Promise<string> {
  const user = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`salary-range-${randomUUID()}@example.com`],
  );
  const application = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'Acme', 'Engineer') RETURNING id`,
    [user.rows[0].id],
  );
  return application.rows[0].id;
}

async function insertSnapshot(
  applicationId: string,
  values: Record<string, unknown> = {},
): Promise<void> {
  const row: Record<string, unknown> = {
    application_id: applicationId,
    description: "A description.",
    ...values,
  };
  const columns = Object.keys(row);
  await pool.query(
    `INSERT INTO ${s}.application_postings (${columns.join(", ")}) VALUES (${columns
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

describe("add-salary-range-to-application-postings migration (ticket 13990ad)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "adds salary_range_min/max/currency with round-trippable values, enforces all four CHECKs, and rolls back down -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      const before = await columnNames();
      expect(before).not.toContain("salary_range_min");
      expect(before).not.toContain("salary_range_max");
      expect(before).not.toContain("salary_range_currency");

      await migrate("up", { count: 1 });
      expect(await columnNames()).toEqual(
        [
          "application_id",
          "captured_at",
          "commitment",
          "description",
          "location",
          "location_type",
          "pay_type",
          "salary_range_currency",
          "salary_range_max",
          "salary_range_min",
        ].sort(),
      );

      // A real round trip: a non-USD currency and a decimal min/max (an
      // hourly rate), which an `integer` column would have truncated or
      // rejected -- proving the column is `numeric`, not just present.
      const usd = await seedApplication();
      await insertSnapshot(usd, {
        salary_range_min: "120000.50",
        salary_range_max: "150000.25",
        salary_range_currency: "USD",
      });
      const gbp = await seedApplication();
      await insertSnapshot(gbp, {
        salary_range_min: "60000",
        salary_range_max: "82000",
        salary_range_currency: "GBP",
      });
      const stored = await pool.query<{
        application_id: string;
        salary_range_min: string;
        salary_range_max: string;
        salary_range_currency: string;
      }>(
        `SELECT application_id, salary_range_min, salary_range_max, salary_range_currency
           FROM ${s}.application_postings
          WHERE application_id = ANY($1::uuid[])
          ORDER BY salary_range_currency`,
        [[usd, gbp]],
      );
      expect(stored.rows).toEqual([
        {
          application_id: gbp,
          salary_range_min: "60000",
          salary_range_max: "82000",
          salary_range_currency: "GBP",
        },
        {
          application_id: usd,
          salary_range_min: "120000.50",
          salary_range_max: "150000.25",
          salary_range_currency: "USD",
        },
      ]);

      // A snapshot with no salary data at all is still a valid row -- the
      // common case (most sources state no range), and the ORIGINAL
      // acceptance criterion this table was built for (50c8135's
      // description-for-rescoring) must not start requiring a salary.
      const none = await seedApplication();
      await insertSnapshot(none);

      // PAIR CHECK: min and max are NULL together or NOT NULL together.
      const lonelyMin = await seedApplication();
      await expect(insertSnapshot(lonelyMin, { salary_range_min: "100000" })).rejects.toThrow(
        /salary_range_pair_check/,
      );
      const lonelyMax = await seedApplication();
      await expect(insertSnapshot(lonelyMax, { salary_range_max: "100000" })).rejects.toThrow(
        /salary_range_pair_check/,
      );

      // ORDER CHECK: min must not exceed max.
      const backwards = await seedApplication();
      await expect(
        insertSnapshot(backwards, { salary_range_min: "200000", salary_range_max: "100000" }),
      ).rejects.toThrow(/salary_range_order_check/);

      // NONNEG CHECK: neither bound may be negative.
      const negative = await seedApplication();
      await expect(
        insertSnapshot(negative, { salary_range_min: "-1", salary_range_max: "100000" }),
      ).rejects.toThrow(/salary_range_nonneg_check/);

      // CURRENCY CHECK: a currency with no range is not a value any
      // adapter can produce from NormalizedJob.salaryRange.
      const strayCurrency = await seedApplication();
      await expect(insertSnapshot(strayCurrency, { salary_range_currency: "USD" })).rejects.toThrow(
        /salary_range_currency_check/,
      );

      await migrate("down", { count: 1 });
      const after = await columnNames();
      expect(after).not.toContain("salary_range_min");
      expect(after).not.toContain("salary_range_max");
      expect(after).not.toContain("salary_range_currency");
      // down() removes exactly the three columns it added -- the rest of
      // the table, and the rows already written to it, are untouched.
      expect(after).toEqual(
        [
          "application_id",
          "captured_at",
          "commitment",
          "description",
          "location",
          "location_type",
          "pay_type",
        ].sort(),
      );
      const survivingRows = await pool.query<{ count: string }>(
        `SELECT count(*) AS count FROM ${s}.application_postings`,
      );
      // usd, gbp, none, lonelyMin (its own insert failed so it has no
      // posting row), lonelyMax, backwards, negative, strayCurrency: the
      // ones whose insertSnapshot succeeded are usd, gbp, none -- 3 rows.
      expect(Number(survivingRows.rows[0].count)).toBe(3);
    },
    30_000,
  );
});
