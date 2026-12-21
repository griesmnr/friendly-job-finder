import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket ed55128's migration,
//   1798000000000_add-origin-to-applications
// in a throwaway schema. Same harness and reasoning as
// test/migrate-tailored-resumes.test.ts: never touches `public`, builds its
// own copy of the schema from this worktree's own migrations/ directory.
//
// THIS FILE IS SPLIT INTO TWO BLOCKS, AND THAT IS DELIBERATE (ticket
// d17115d). Every other migrate-*.test.ts here wraps its whole body in one
// `it.skipIf(!areTheseTheNewestMigrations())`, so the day a newer migration
// lands the FORWARD assertions -- columns, defaults, constraints, what
// happened to existing rows -- are retired as collateral alongside the
// rollback, even though none of them depend on being newest. d17115d
// records that this has happened fourteen times. Only the rollback needs
// the precondition (node-pg-migrate's checkOrder cannot roll an interior
// migration back and forward while a later one stays applied -- see
// test/migrate.test.ts's header for the full story), so only the rollback
// is gated here.
//
// Whoever adds the next migration: you do NOT need to touch this file. The
// forward block keeps running; the rollback block starts skipping, which is
// what the gate is for. Write yours the same way.
//
// THE CLAIM THIS FILE EXISTS TO PROVE is the one in the migration's header:
// every row that already existed becomes origin = 'app', automatically,
// with no backfill and no operational step. The forward block inserts a row
// BEFORE the migration runs and reads it back after, which is the only way
// to show that rather than assert it.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798000000000_add-origin-to-applications.ts"];
const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
const TEMP_SCHEMA = `migrate_test_${randomUUID().replaceAll("-", "_")}`;

const pool = getPool();
const s = `"${TEMP_SCHEMA}"`;

function migrationFilesInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d+_.+\.ts$/.test(name))
    .sort((a, b) => Number(a.split("_")[0]) - Number(b.split("_")[0]));
}

/**
 * HOW MANY MIGRATIONS COME BEFORE THIS TICKET'S -- by POSITION, not by
 * counting back from the end.
 *
 * Corrected by ticket d558d48, which added the next migration and turned this
 * block red. It read `files.length - THIS_TICKETS_MIGRATIONS.length`, which is
 * "all but the last one" and equals "all before mine" only while mine IS the
 * last one. So the forward block silently depended on being newest after all,
 * in flat contradiction of the comment under it promising the opposite and of
 * d17115d's whole point -- the first newer migration made it migrate PAST the
 * column and then assert the column was absent.
 *
 * Whoever adds the next migration still does not need to touch this file.
 */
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

async function applicationColumns(): Promise<string[]> {
  const result = await pool.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'applications' ORDER BY column_name",
    [TEMP_SCHEMA],
  );
  return result.rows.map((row) => row.column_name);
}

async function originCheckDefinitions(): Promise<string[]> {
  const result = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c
     JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = $1 AND c.conname = 'applications_origin_check'`,
    [TEMP_SCHEMA],
  );
  return result.rows.map((row) => row.definition);
}

/** A user and one application, as they would exist before this migration. */
async function seedApplication(suffix: string): Promise<string> {
  const user = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`origin-${suffix}@example.com`],
  );
  const application = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.applications (user_id, company, role, notes)
     VALUES ($1, 'Stripe', 'Backend Engineer', 'pre-existing row')
     RETURNING id`,
    [user.rows[0].id],
  );
  return application.rows[0].id;
}

async function originOf(applicationId: string): Promise<string> {
  const result = await pool.query<{ origin: string }>(
    `SELECT origin FROM ${s}.applications WHERE id = $1`,
    [applicationId],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].origin;
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("add-origin-to-applications migration, forward (ticket ed55128)", () => {
  // No skipIf: nothing in this block depends on being the newest migration.
  it("adds origin as NOT NULL DEFAULT 'app', labels every pre-existing row 'app' with no backfill, and constrains the value set", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    // The seven-column shape this ticket starts from.
    expect(await applicationColumns()).toEqual([
      "company",
      "created_at",
      "id",
      "job_url",
      "notes",
      "role",
      "user_id",
    ]);
    expect(await originCheckDefinitions()).toEqual([]);

    // A row that exists BEFORE the column does. This is the whole point
    // of inserting here rather than after: the migration header claims
    // existing rows come out correct automatically, and a row created
    // after the migration would prove nothing about that.
    const preExisting = await seedApplication("pre");

    await migrate("up", { count: 1 });

    expect(await applicationColumns()).toEqual([
      "company",
      "created_at",
      "id",
      "job_url",
      "notes",
      "origin",
      "role",
      "user_id",
    ]);

    // THE CLAIM, PROVEN: the pre-existing row is labelled, and nothing
    // else about it moved.
    expect(await originOf(preExisting)).toBe("app");
    const untouched = await pool.query<{ notes: string; job_url: string | null }>(
      `SELECT notes, job_url FROM ${s}.applications WHERE id = $1`,
      [preExisting],
    );
    expect(untouched.rows[0]).toEqual({ notes: "pre-existing row", job_url: null });

    // NOT NULL and the default, read off the live catalog rather than
    // inferred from the insert above.
    const columnFacts = await pool.query<{ is_nullable: string; column_default: string | null }>(
      `SELECT is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'applications' AND column_name = 'origin'`,
      [TEMP_SCHEMA],
    );
    expect(columnFacts.rows[0].is_nullable).toBe("NO");
    expect(columnFacts.rows[0].column_default).toContain("'app'");

    // A new row with no origin named still lands on 'app', which is what
    // keeps every pre-ed55128 INSERT working unchanged.
    const defaulted = await seedApplication("defaulted");
    expect(await originOf(defaulted)).toBe("app");

    // The closed set is enforced in SQL -- safe here, unlike
    // application_postings' enum columns, because our own code is the
    // only writer. See the migration header's CHECK section.
    expect(await originCheckDefinitions()).toHaveLength(1);
    await expect(
      pool.query(`UPDATE ${s}.applications SET origin = 'search' WHERE id = $1`, [preExisting]),
    ).rejects.toThrow(/applications_origin_check/);
    await expect(
      pool.query(`UPDATE ${s}.applications SET origin = '' WHERE id = $1`, [preExisting]),
    ).rejects.toThrow(/applications_origin_check/);
    await expect(
      pool.query(`UPDATE ${s}.applications SET origin = NULL WHERE id = $1`, [preExisting]),
    ).rejects.toThrow(/null value/);

    // And 'email' -- the value this whole epic exists to make
    // expressible -- is accepted.
    await pool.query(`UPDATE ${s}.applications SET origin = 'email' WHERE id = $1`, [preExisting]);
    expect(await originOf(preExisting)).toBe("email");
  }, 30_000);
});

describe("add-origin-to-applications migration, rollback (ticket ed55128)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "down() removes the column and its CHECK, and up() re-applies cleanly -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // The forward block above left TEMP_SCHEMA fully migrated; this one
      // runs after it in the same file, so the schema is already at head.
      expect(await applicationColumns()).toContain("origin");

      const survivor = await seedApplication("rollback");
      await pool.query(`UPDATE ${s}.applications SET origin = 'email' WHERE id = $1`, [survivor]);
      expect(await originOf(survivor)).toBe("email");

      await migrate("down", { count: 1 });

      expect(await applicationColumns()).not.toContain("origin");
      // dropColumns takes the CHECK with the column -- asserted rather than
      // assumed, since a constraint left behind on a dropped column would
      // break the re-apply below in a confusing way.
      expect(await originCheckDefinitions()).toEqual([]);
      // The APPLICATION rows are not touched by either direction.
      const stillThere = await pool.query(`SELECT 1 FROM ${s}.applications WHERE id = $1`, [
        survivor,
      ]);
      expect(stillThere.rows).toHaveLength(1);

      await migrate("up", { count: 1 });

      expect(await applicationColumns()).toContain("origin");
      expect(await originCheckDefinitions()).toHaveLength(1);
      // The honest consequence stated in the migration header: after a
      // down-then-up every row reads 'app' again, including any the
      // importer had marked 'email'. Nothing else about them is lost.
      expect(await originOf(survivor)).toBe("app");
    },
    30_000,
  );
});
