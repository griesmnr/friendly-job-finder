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
// What it checks beyond "the DDL runs": user_id cascades from `users`,
// application_id cascades from `applications` and is NULLABLE, the
// "identifies something" CHECK rejects a row with neither application_id
// nor posting_url, the "surface not blank" CHECK rejects an empty/blank
// surface while leaving the value SET unrestricted (same posture as
// ai_usage_events.feature -- see the migration's header), and down()
// really removes the table.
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

async function columnNames(): Promise<string[]> {
  const result = await pool.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'application_posting_clicks' ORDER BY column_name",
    [TEMP_SCHEMA],
  );
  return result.rows.map((row) => row.column_name);
}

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
    "creates application_posting_clicks with both CHECKs enforced, cascades from both parents, leaves `surface` unrestricted, and rolls back down -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists()).toBe(false);

      await migrate("up", { count: 1 });
      expect(await columnNames()).toEqual([
        "application_id",
        "clicked_at",
        "id",
        "posting_url",
        "surface",
        "user_id",
      ]);

      const { userId, applicationId } = await seedUserAndApplication();
      await insertClick({
        user_id: userId,
        application_id: applicationId,
        posting_url: "https://example.com/job",
        surface: "dashboard_row",
      });
      const stored = await pool.query<{
        id: string;
        user_id: string;
        application_id: string;
        posting_url: string | null;
        surface: string;
        clicked_at: Date;
      }>(`SELECT * FROM ${s}.application_posting_clicks`);
      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]).toMatchObject({
        user_id: userId,
        application_id: applicationId,
        posting_url: "https://example.com/job",
        surface: "dashboard_row",
      });
      // clicked_at defaults, so a writer that omits it still produces a
      // usable row rather than a 23502.
      expect(stored.rows[0].clicked_at).toBeInstanceOf(Date);
      // bigserial id, returned as a numeric-looking string by pg.
      expect(typeof stored.rows[0].id).toBe("string");

      // A SECOND click on the same application is NOT a conflict -- two
      // independent click events, append-only, both recorded.
      await insertClick({
        user_id: userId,
        application_id: applicationId,
        posting_url: "https://example.com/job",
        surface: "dashboard_row",
      });
      const afterSecond = await pool.query(
        `SELECT 1 FROM ${s}.application_posting_clicks WHERE application_id = $1`,
        [applicationId],
      );
      expect(afterSecond.rows).toHaveLength(2);

      // THE "IDENTIFIES SOMETHING" CHECK: a row with neither
      // application_id nor posting_url says nothing about what was
      // clicked, and is rejected.
      await expect(
        insertClick({
          user_id: userId,
          application_id: null,
          posting_url: null,
          surface: "dashboard_row",
        }),
      ).rejects.toThrow(/application_posting_clicks_identifies_something_check/);
      // ...but EITHER ALONE is enough: posting_url with no application_id
      // (the shape a future posting-with-no-application-yet surface would
      // use)...
      await insertClick({
        user_id: userId,
        application_id: null,
        posting_url: "https://example.com/some-other-posting",
        surface: "dashboard_row",
      });
      // ...and application_id with no posting_url (an application that
      // happens to have no job_url stored).
      await insertClick({
        user_id: userId,
        application_id: applicationId,
        posting_url: null,
        surface: "dashboard_row",
      });

      // THE "SURFACE NOT BLANK" CHECK...
      await expect(
        insertClick({ user_id: userId, application_id: applicationId, surface: "" }),
      ).rejects.toThrow(/application_posting_clicks_surface_not_blank_check/);
      await expect(
        insertClick({ user_id: userId, application_id: applicationId, surface: "   " }),
      ).rejects.toThrow(/application_posting_clicks_surface_not_blank_check/);
      // surface is NOT NULL either.
      await expect(
        insertClick({ user_id: userId, application_id: applicationId, surface: null }),
      ).rejects.toThrow(/surface/);

      // ...BUT THE VALUE SET IS DELIBERATELY UNRESTRICTED -- same posture
      // as ai_usage_events.feature, see the migration's header for why a
      // DB-level value list would be the wrong place for this.
      await insertClick({
        user_id: userId,
        application_id: applicationId,
        surface: "a_surface_nobody_has_shipped_yet",
      });

      // user_id cascades from `users`.
      const secondUser = await seedUserAndApplication();
      await insertClick({
        user_id: secondUser.userId,
        application_id: secondUser.applicationId,
        surface: "dashboard_row",
      });
      await pool.query(`DELETE FROM ${s}.users WHERE id = $1`, [secondUser.userId]);
      const afterUserDelete = await pool.query(
        `SELECT 1 FROM ${s}.application_posting_clicks WHERE user_id = $1`,
        [secondUser.userId],
      );
      expect(afterUserDelete.rows).toHaveLength(0);

      // application_id cascades from `applications` too (CASCADE, not SET
      // NULL -- see the migration's header for why this one really does
      // cascade, unlike email_import_messages.application_id).
      const thirdUser = await seedUserAndApplication();
      await insertClick({
        user_id: thirdUser.userId,
        application_id: thirdUser.applicationId,
        surface: "dashboard_row",
      });
      await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [thirdUser.applicationId]);
      const afterApplicationDelete = await pool.query(
        `SELECT 1 FROM ${s}.application_posting_clicks WHERE application_id = $1`,
        [thirdUser.applicationId],
      );
      expect(afterApplicationDelete.rows).toHaveLength(0);

      // ...and a click for an application that does not exist cannot be
      // created at all.
      await expect(
        insertClick({ user_id: userId, application_id: randomUUID(), surface: "dashboard_row" }),
      ).rejects.toThrow(/foreign key/i);
      // Same for a user that does not exist.
      await expect(
        insertClick({
          user_id: randomUUID(),
          application_id: applicationId,
          surface: "dashboard_row",
        }),
      ).rejects.toThrow(/foreign key/i);

      await migrate("down", { count: 1 });
      expect(await tableExists()).toBe(false);
    },
    30_000,
  );
});
