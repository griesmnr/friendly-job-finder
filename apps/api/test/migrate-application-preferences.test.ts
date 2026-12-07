import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 048f161's two migrations, in order:
//   1796800000004_create-application-preferences
//   1796800000005_create-voluntary-disclosures
// in a throwaway schema. Same approach and reasoning as
// test/migrate-search-runs.test.ts: never touches `public`, and skipped once
// a newer migration exists, because rolling back an interior migration
// breaks node-pg-migrate's order check.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = [
  "1796800000004_create-application-preferences.ts",
  "1796800000005_create-voluntary-disclosures.ts",
];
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

async function tableExists(table: string): Promise<boolean> {
  const result = await pool.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2",
    [TEMP_SCHEMA, table],
  );
  return (result.rowCount ?? 0) > 0;
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("application preferences migrations (ticket 048f161)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "apply cleanly up with their defaults and constraints, roll back down, and re-apply -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists("application_preferences")).toBe(false);
      expect(await tableExists("voluntary_disclosures")).toBe(false);

      // An existing user, from before these tables existed.
      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('m@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;

      await migrate("up", { count: THIS_TICKETS_MIGRATIONS.length });
      expect(await tableExists("application_preferences")).toBe(true);
      expect(await tableExists("voluntary_disclosures")).toBe(true);

      // A bare row gets the documented defaults.
      const prefs = await pool.query(
        `INSERT INTO ${s}.application_preferences (user_id) VALUES ($1)
         RETURNING authorized_to_work_in_us, opt_in_sms, resume_upload_consent,
                   skill_ratings, ai_tools_used, submission_mode`,
        [userId],
      );
      expect(prefs.rows[0]).toEqual({
        authorized_to_work_in_us: null,
        opt_in_sms: false,
        resume_upload_consent: false,
        skill_ratings: {},
        ai_tools_used: [],
        submission_mode: "prep_only",
      });
      const disclosures = await pool.query(
        `INSERT INTO ${s}.voluntary_disclosures (user_id, race) VALUES ($1, 'asian')
         RETURNING race, gender`,
        [userId],
      );
      expect(disclosures.rows[0]).toEqual({ race: "asian", gender: null });
      await expect(
        pool.query(`UPDATE ${s}.application_preferences SET submission_mode = 'yolo'`),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "application_preferences_submission_mode_check",
      });
      await expect(
        pool.query(`UPDATE ${s}.application_preferences SET skill_ratings = '{"Python": [7]}'`),
      ).rejects.toMatchObject({ code: "23514", constraint: "application_preferences_chck_2" });
      await expect(
        pool.query(`UPDATE ${s}.voluntary_disclosures SET gender = 'decline'`),
      ).rejects.toMatchObject({ code: "23514", constraint: "voluntary_disclosures_gender_check" });

      // Down, one at a time, newest first; each drops only its own table.
      await migrate("down", { count: 1 });
      expect(await tableExists("voluntary_disclosures")).toBe(false);
      expect(await tableExists("application_preferences")).toBe(true);
      await migrate("down", { count: 1 });
      expect(await tableExists("application_preferences")).toBe(false);

      // And back up again.
      await migrate("up", { count: THIS_TICKETS_MIGRATIONS.length });
      expect(await tableExists("application_preferences")).toBe(true);
      expect(await tableExists("voluntary_disclosures")).toBe(true);
    },
  );
});
