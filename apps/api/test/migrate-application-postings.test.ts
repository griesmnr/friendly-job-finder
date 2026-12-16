import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 50c8135's migration,
//   1797700000000_create-application-postings
// in a throwaway schema. Same approach and reasoning as
// test/migrate-ai-usage-events.test.ts: never touches `public`, and skipped
// once a newer migration exists, because rolling back an interior migration
// breaks node-pg-migrate's order check (see test/migrate.test.ts's header
// for the full story).
//
// What it checks beyond "the DDL runs": the primary key really is
// application_id alone (one snapshot per application, so a second INSERT
// for the same application conflicts rather than appending), the cascade
// from `applications` really deletes snapshots, description is NOT NULL but
// may be empty, the three enum columns are deliberately NOT restricted to a
// value list, and down() really removes the table.
//
// The long-lived half -- that the live table's columns still match what the
// query layer reads, after newer migrations have landed and this file has
// stopped running -- is in test/missing-scores.test.ts's "schema drift
// guards" describe block, the same split test/application-resume-scores.test.ts
// uses.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1797700000000_create-application-postings.ts"];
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

async function tableExists(): Promise<boolean> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*) AS count FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'application_postings'",
    [TEMP_SCHEMA],
  );
  return Number(result.rows[0].count) === 1;
}

/** A user and an application in the throwaway schema, to hang snapshots off. */
async function seedApplication(): Promise<string> {
  const user = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`postings-${randomUUID()}@example.com`],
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

describe("create-application-postings migration (ticket 50c8135)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "creates application_postings keyed one-per-application, cascades from applications, leaves the enum columns unrestricted, and rolls back down -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });
      expect(await tableExists()).toBe(false);

      await migrate("up", { count: 1 });
      expect(await columnNames()).toEqual([
        "application_id",
        "captured_at",
        "commitment",
        "description",
        "location",
        "location_type",
        "pay_type",
      ]);

      const applicationId = await seedApplication();
      await insertSnapshot(applicationId, {
        location: "Portland, OR",
        location_type: "hybrid",
        pay_type: "salary",
        commitment: "full-time",
      });
      const stored = await pool.query<{
        application_id: string;
        description: string;
        location: string | null;
        location_type: string | null;
        pay_type: string | null;
        commitment: string | null;
        captured_at: Date;
      }>(`SELECT * FROM ${s}.application_postings`);
      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]).toMatchObject({
        application_id: applicationId,
        description: "A description.",
        location: "Portland, OR",
        location_type: "hybrid",
        pay_type: "salary",
        commitment: "full-time",
      });
      // captured_at defaults, so a writer that omits it still produces a
      // usable row rather than a 23502.
      expect(stored.rows[0].captured_at).toBeInstanceOf(Date);

      // ONE SNAPSHOT PER APPLICATION: application_id is the primary key,
      // not merely a foreign key, so a second insert for the same
      // application is a unique violation rather than a second row that
      // would make "the snapshot for this application" ambiguous.
      await expect(insertSnapshot(applicationId)).rejects.toThrow(/application_postings_pkey/);

      // description is NOT NULL...
      const second = await seedApplication();
      await expect(insertSnapshot(second, { description: null })).rejects.toThrow(/description/);
      // ...but MAY be empty: some sources state no description, and a
      // blank one is still scorable.
      await insertSnapshot(second, { description: "" });

      // THE THREE ENUM COLUMNS ARE DELIBERATELY NOT RESTRICTED to a value
      // list -- a CHECK here would be a second copy of a TypeScript union
      // that an applied migration can never update, and the day a new
      // source adapter reported a new value the INSERT would raise 23514
      // inside createApplicationFromSearch's transaction and take the
      // APPLICATION with it. The read side downgrades an unrecognized
      // value to "not stated" instead (see src/search/missingScores.ts).
      const third = await seedApplication();
      await insertSnapshot(third, {
        location_type: "underwater",
        pay_type: "equity-only",
        commitment: "seasonal",
      });

      // The FK is ON DELETE CASCADE, like every other child of
      // `applications` -- a deleted application leaves no orphan snapshot.
      await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [third]);
      const left = await pool.query<{ application_id: string }>(
        `SELECT application_id FROM ${s}.application_postings WHERE application_id = $1`,
        [third],
      );
      expect(left.rows).toHaveLength(0);

      // ...and a snapshot for an application that does not exist cannot be
      // created at all.
      await expect(insertSnapshot(randomUUID())).rejects.toThrow(/foreign key/i);

      await migrate("down", { count: 1 });
      expect(await tableExists()).toBe(false);
    },
    30_000,
  );
});
