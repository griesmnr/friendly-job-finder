import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket a4a782c's migration,
//   1798200000000_allow-unknown-role
// in a throwaway schema. Same harness and gating as
// test/migrate-applications-origin.test.ts: never touches `public`, builds
// its own copy of the schema from this worktree's own migrations/ directory,
// and gates ONLY the rollback on being newest (see that file's header and
// ticket d17115d for why the forward assertions must not be gated).
//
// THREE CLAIMS THIS FILE EXISTS TO PROVE, all of them made in the migration's
// header and none of them provable by reading it:
//
//  1. Dropping NOT NULL changes NOTHING about rows that already exist. A row
//     inserted BEFORE the migration still reads back with its role.
//  2. THE DATA REWRITE IS THE WHOLE POINT. email_import_messages is keyed so
//     a re-scan never re-classifies a message it has already paid for, so
//     Nicole's 42 stored `uncertain/no_role` verdicts would NEVER be revisited
//     by the code change alone. This migration re-decides them -- and
//     re-decides nothing else: low_confidence, no_company, and a company-less
//     no_role row all stay exactly as they are.
//  3. THE DOWN MIGRATION REFUSES rather than destroying. With an unknown-role
//     application present it raises a named error; with none, the round trip
//     is clean and the verdicts go back.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798200000000_allow-unknown-role.ts"];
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
 * migration to land does not have to touch this file. See
 * test/migrate-applications-origin.test.ts, where getting this wrong by
 * counting back from the end turned a forward block red. */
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

async function roleIsNullable(): Promise<boolean> {
  const result = await pool.query<{ is_nullable: string }>(
    `SELECT is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'applications' AND column_name = 'role'`,
    [TEMP_SCHEMA],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].is_nullable === "YES";
}

async function applicationFieldsCheck(): Promise<string> {
  const result = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
       JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1 AND c.conname = 'email_import_messages_application_fields_check'`,
    [TEMP_SCHEMA],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].definition;
}

let seedCounter = 0;

async function seedUser(): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`unknown-role-${seedCounter}@example.com`],
  );
  return result.rows[0].id;
}

async function seedScan(userId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.email_import_scans (user_id, window_start, window_end, lookback_days)
     VALUES ($1, now() - interval '90 days', now(), 90) RETURNING id`,
    [userId],
  );
  return result.rows[0].id;
}

/** One email_import_messages row, as it exists BEFORE this migration. */
async function seedMessage(
  userId: string,
  scanId: string,
  row: {
    verdict: string;
    uncertainReason: string | null;
    company: string | null;
    role?: string | null;
  },
): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, uncertain_reason, category,
        application_confidence, company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, $4, $5, 'application_confirmation', 100, $6, $7,
             'Careers <careers@acme.example>', 'acme.example', now())
     RETURNING id`,
    [
      userId,
      scanId,
      `gmail-unknown-role-${seedCounter}`,
      row.verdict,
      row.uncertainReason,
      row.company,
      row.role === undefined ? null : row.role,
    ],
  );
  return result.rows[0].id;
}

async function verdictOf(messageId: string): Promise<{ verdict: string; reason: string | null }> {
  const result = await pool.query<{ verdict: string; uncertain_reason: string | null }>(
    `SELECT verdict, uncertain_reason FROM ${s}.email_import_messages WHERE id = $1`,
    [messageId],
  );
  expect(result.rows).toHaveLength(1);
  return { verdict: result.rows[0].verdict, reason: result.rows[0].uncertain_reason };
}

// The four stored shapes the rewrite has to tell apart, seeded before the
// migration runs and read back after it.
let recovered: string;
let recoveredSecond: string;
let lowConfidence: string;
let noCompany: string;
let noRoleNoCompany: string;
let preExistingApplication: string;
let seededUser: string;
let seededScan: string;

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("allow-unknown-role migration, forward (ticket a4a782c)", () => {
  // No skipIf: nothing in this block depends on being the newest migration.
  it("makes applications.role nullable, keeps the company half of the CHECK, and re-decides the stored no_role verdicts", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    // The shape this ticket starts from: role is NOT NULL, and the CHECK
    // demands both fields on an `application` verdict.
    expect(await roleIsNullable()).toBe(false);
    expect(await applicationFieldsCheck()).toContain("role IS NOT NULL");

    seededUser = await seedUser();
    seededScan = await seedScan(seededUser);

    // A row that exists BEFORE the column is widened. Inserting here rather
    // than after is the only way to show the widening leaves it alone.
    const app = await pool.query<{ id: string }>(
      `INSERT INTO ${s}.applications (user_id, company, role, notes)
       VALUES ($1, 'Stripe', 'Backend Engineer', 'pre-existing row') RETURNING id`,
      [seededUser],
    );
    preExistingApplication = app.rows[0].id;

    // THE 42, as four stored shapes. Only the first two may move.
    recovered = await seedMessage(seededUser, seededScan, {
      verdict: "uncertain",
      uncertainReason: "no_role",
      company: "Affirm",
    });
    recoveredSecond = await seedMessage(seededUser, seededScan, {
      verdict: "uncertain",
      uncertainReason: "no_role",
      // The SAME employer as the row above -- eleven of Nicole's 42 share one.
      company: "Affirm",
    });
    lowConfidence = await seedMessage(seededUser, seededScan, {
      verdict: "uncertain",
      uncertainReason: "low_confidence",
      company: null,
    });
    noCompany = await seedMessage(seededUser, seededScan, {
      verdict: "uncertain",
      uncertainReason: "no_company",
      company: null,
      role: "Staff Engineer",
    });
    noRoleNoCompany = await seedMessage(seededUser, seededScan, {
      // Not a shape decideFromReading produces (no_company is checked first),
      // but the rewrite's WHERE clause excludes it explicitly, so it is worth
      // proving the exclusion rather than trusting it.
      verdict: "uncertain",
      uncertainReason: "no_role",
      company: null,
    });

    await migrate("up", { count: 1 });

    // --- claim 1: the widening is catalog-only ---
    expect(await roleIsNullable()).toBe(true);
    const untouched = await pool.query<{ role: string; notes: string }>(
      `SELECT role, notes FROM ${s}.applications WHERE id = $1`,
      [preExistingApplication],
    );
    expect(untouched.rows[0]).toEqual({ role: "Backend Engineer", notes: "pre-existing row" });

    // --- the CHECK keeps the company half and drops the role half ---
    const check = await applicationFieldsCheck();
    expect(check).toContain("company IS NOT NULL");
    expect(check).not.toContain("role IS NOT NULL");
    // Enforced, not merely declared: a company-less `application` row is
    // still refused, which is what keeps `no_company` out of the dashboard.
    await expect(
      seedMessage(seededUser, seededScan, {
        verdict: "application",
        uncertainReason: null,
        company: null,
      }),
    ).rejects.toThrow(/application_fields_check/);
    // ...and a role-less one is now accepted.
    await seedMessage(seededUser, seededScan, {
      verdict: "application",
      uncertainReason: null,
      company: "Databricks",
    });

    // --- claim 2: THE REWRITE, and what it leaves alone ---
    expect(await verdictOf(recovered)).toEqual({ verdict: "application", reason: null });
    expect(await verdictOf(recoveredSecond)).toEqual({ verdict: "application", reason: null });
    // Two rows, not one: the migration re-decides verdicts and never merges.
    expect(recovered).not.toBe(recoveredSecond);
    expect(await verdictOf(lowConfidence)).toEqual({
      verdict: "uncertain",
      reason: "low_confidence",
    });
    expect(await verdictOf(noCompany)).toEqual({ verdict: "uncertain", reason: "no_company" });
    expect(await verdictOf(noRoleNoCompany)).toEqual({ verdict: "uncertain", reason: "no_role" });

    // An unknown-role APPLICATION is now storable, which is what the whole
    // widening is for.
    await pool.query(
      `INSERT INTO ${s}.applications (user_id, company, role, origin)
       VALUES ($1, 'Affirm', NULL, 'email')`,
      [seededUser],
    );
    const nulls = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${s}.applications WHERE role IS NULL`,
    );
    expect(nulls.rows[0].n).toBe(1);
  }, 30_000);
});

describe("allow-unknown-role migration, rollback (ticket a4a782c)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "down() REFUSES while an unknown-role application exists, and round-trips cleanly once there is none -- skipped after a newer migration (see test/migrate.test.ts)",
    async () => {
      // The forward block left TEMP_SCHEMA at head with exactly one
      // unknown-role application in it.
      expect(await roleIsNullable()).toBe(true);

      // --- claim 3a: it refuses, by name, rather than destroying ---
      await expect(migrate("down", { count: 1 })).rejects.toThrow(/a4a782c down/);
      // And nothing moved: the refusal is raised before any of the three
      // statements that would change something.
      expect(await roleIsNullable()).toBe(true);
      expect(await verdictOf(recovered)).toEqual({ verdict: "application", reason: null });

      // --- claim 3b: with the obstruction gone, the round trip is clean ---
      await pool.query(`DELETE FROM ${s}.applications WHERE role IS NULL`);
      await migrate("down", { count: 1 });

      expect(await roleIsNullable()).toBe(false);
      expect(await applicationFieldsCheck()).toContain("role IS NOT NULL");
      // The verdict rewrite is reversed by its exact inverse -- including the
      // one seeded as `application`/role NULL after the migration, which is
      // indistinguishable from a recovered row and correctly treated as one.
      expect(await verdictOf(recovered)).toEqual({ verdict: "uncertain", reason: "no_role" });
      expect(await verdictOf(recoveredSecond)).toEqual({
        verdict: "uncertain",
        reason: "no_role",
      });
      // ...and the rows the rewrite never touched are still untouched.
      expect(await verdictOf(lowConfidence)).toEqual({
        verdict: "uncertain",
        reason: "low_confidence",
      });
      expect(await verdictOf(noCompany)).toEqual({ verdict: "uncertain", reason: "no_company" });
      // No APPLICATION row was harmed in either direction.
      const stillThere = await pool.query(`SELECT role FROM ${s}.applications WHERE id = $1`, [
        preExistingApplication,
      ]);
      expect(stillThere.rows).toEqual([{ role: "Backend Engineer" }]);

      await migrate("up", { count: 1 });

      expect(await roleIsNullable()).toBe(true);
      expect(await verdictOf(recovered)).toEqual({ verdict: "application", reason: null });
    },
    30_000,
  );
});
