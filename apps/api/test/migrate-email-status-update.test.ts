import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 904e7bc's migration,
//   1798500000000_add-status-update-to-email-import-messages
// in a throwaway schema. Same harness and gating as
// test/migrate-delete-application-import-link.test.ts: never touches
// `public`, builds its own copy of the schema from this worktree's own
// migrations/ directory, and gates ONLY the rollback on being newest.
//
// FIVE CLAIMS THE MIGRATION'S HEADER MAKES AND CANNOT PROVE BY BEING READ:
//
//  1. EXISTING ROWS ARE UNTOUCHED. A row inserted before `up` reads back
//     byte-identical afterwards, with both new columns NULL -- which is the
//     correct reading for them ("this message has never moved a status").
//  2. `status_update_check` forbids an id without a timestamp, and is a
//     ONE-WAY implication: a timestamp without an id is legal, because that
//     is exactly the shape ON DELETE SET NULL leaves behind.
//  3. `status_exclusive_check` makes Nicole's ownership rule UNSTORABLE
//     rather than merely enforced by code: no row may both create an
//     application and move one.
//  4. ON DELETE SET NULL really is SET NULL, so deleting the application a
//     status email moved leaves the paid-for message row alive -- with
//     `status_applied_at` intact, which is what keeps the next scan from
//     applying the same rejection a second time.
//  5. `down` REFUSES when anything has been applied, and rolls back cleanly
//     when nothing has.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798500000000_add-status-update-to-email-import-messages.ts"];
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
 * migration to land does not have to touch this file. */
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

/** 'c' is CASCADE, 'n' is SET NULL -- pg_constraint.confdeltype. */
async function statusFkOnDelete(): Promise<string> {
  const result = await pool.query<{ on_delete: string }>(
    `SELECT con.confdeltype::text AS on_delete
       FROM pg_constraint con
       JOIN pg_namespace ns ON ns.oid = con.connamespace
       JOIN pg_attribute att
         ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
      WHERE ns.nspname = $1
        AND con.contype = 'f'
        AND con.conrelid = ($1 || '.email_import_messages')::regclass
        AND att.attname = 'status_application_id'`,
    [TEMP_SCHEMA],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].on_delete;
}

async function hasColumn(column: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'email_import_messages'
        AND column_name = $2`,
    [TEMP_SCHEMA, column],
  );
  return result.rows.length > 0;
}

let seedCounter = 0;

async function seedUser(): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`status-update-${seedCounter}@example.com`],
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

async function seedApplication(userId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.applications (user_id, company, role)
     VALUES ($1, 'Dropbox', 'Product Manager') RETURNING id`,
    [userId],
  );
  return result.rows[0].id;
}

/** One classified, never-approved message row -- the shape a status update
 * acts on. */
async function seedMessage(userId: string, scanId: string): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, category, application_confidence,
        company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, 'application', 'application_rejection', 95,
             'Dropbox', 'Product Manager', 'Careers <careers@dropbox.example>',
             'dropbox.example', now())
     RETURNING id`,
    [userId, scanId, `gmail-status-update-${seedCounter}`],
  );
  return result.rows[0].id;
}

// Seeded before the migration runs, read back after it.
let survivingUser: string;
let survivingScan: string;
let survivingMessage: string;

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("add-status-update-to-email-import-messages, forward (ticket 904e7bc)", () => {
  it("leaves every existing row untouched, with both new columns NULL", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    survivingUser = await seedUser();
    survivingScan = await seedScan(survivingUser);
    survivingMessage = await seedMessage(survivingUser, survivingScan);

    const before = await pool.query(
      `SELECT * FROM ${s}.email_import_messages WHERE id = $1`,
      [survivingMessage],
    );
    expect(before.rows).toHaveLength(1);
    expect(await hasColumn("status_applied_at")).toBe(false);

    await migrate("up");

    expect(await hasColumn("status_application_id")).toBe(true);
    expect(await hasColumn("status_applied_at")).toBe(true);

    const after = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ${s}.email_import_messages WHERE id = $1`,
      [survivingMessage],
    );
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0].status_application_id).toBeNull();
    expect(after.rows[0].status_applied_at).toBeNull();
    // Every column that existed before reads back identically -- the claim
    // "catalog-only, no row rewrite" asserted rather than described.
    for (const [column, value] of Object.entries(before.rows[0] as Record<string, unknown>)) {
      expect(after.rows[0][column], `column ${column} changed across the migration`).toEqual(value);
    }
  });

  it("uses ON DELETE SET NULL, so the paid-for message row outlives the application it moved", async () => {
    expect(await statusFkOnDelete()).toBe("n");

    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const applicationId = await seedApplication(userId);
    const messageId = await seedMessage(userId, scanId);
    await pool.query(
      `UPDATE ${s}.email_import_messages
       SET status_application_id = $2, status_applied_at = now() WHERE id = $1`,
      [messageId, applicationId],
    );

    await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [applicationId]);

    const row = await pool.query<{ status_application_id: string | null; verdict: string }>(
      `SELECT status_application_id::text AS status_application_id, verdict
       FROM ${s}.email_import_messages WHERE id = $1`,
      [messageId],
    );
    // The row survives, with its verdict, and the reference is cleared...
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].verdict).toBe("application");
    expect(row.rows[0].status_application_id).toBeNull();
    // ...while the "this email has had its say" flag REMAINS, which is the
    // half that keeps the next scan from applying the same rejection again.
    const flag = await pool.query(
      `SELECT 1 FROM ${s}.email_import_messages
        WHERE id = $1 AND status_applied_at IS NOT NULL`,
      [messageId],
    );
    expect(flag.rows).toHaveLength(1);
  });

  it("refuses an application id with no applied timestamp, and allows the reverse", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const applicationId = await seedApplication(userId);
    const messageId = await seedMessage(userId, scanId);

    await expect(
      pool.query(
        `UPDATE ${s}.email_import_messages SET status_application_id = $2 WHERE id = $1`,
        [messageId, applicationId],
      ),
    ).rejects.toThrow(/status_update_check/);

    // A timestamp with no id is LEGAL and must stay legal -- it is exactly
    // what ON DELETE SET NULL leaves behind, so a symmetric
    // `(a IS NULL) = (b IS NULL)` constraint would make a delete fail.
    await expect(
      pool.query(
        `UPDATE ${s}.email_import_messages SET status_applied_at = now() WHERE id = $1`,
        [messageId],
      ),
    ).resolves.toBeDefined();
  });

  it("makes 'no email is eligible for both' unstorable: a row cannot create an application and move one", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const applicationId = await seedApplication(userId);
    const otherApplicationId = await seedApplication(userId);

    const approved = await seedMessage(userId, scanId);
    await pool.query(`UPDATE ${s}.email_import_messages SET application_id = $2 WHERE id = $1`, [
      approved,
      applicationId,
    ]);
    await expect(
      pool.query(
        `UPDATE ${s}.email_import_messages
         SET status_application_id = $2, status_applied_at = now() WHERE id = $1`,
        [approved, otherApplicationId],
      ),
    ).rejects.toThrow(/status_exclusive_check/);

    // And the same from the other direction: a message that has moved a
    // status may not then be recorded as having created an application.
    const moved = await seedMessage(userId, scanId);
    await pool.query(
      `UPDATE ${s}.email_import_messages
       SET status_application_id = $2, status_applied_at = now() WHERE id = $1`,
      [moved, applicationId],
    );
    await expect(
      pool.query(`UPDATE ${s}.email_import_messages SET application_id = $2 WHERE id = $1`, [
        moved,
        otherApplicationId,
      ]),
    ).rejects.toThrow(/status_exclusive_check/);
  });
});

describe("add-status-update-to-email-import-messages, rollback (ticket 904e7bc)", () => {
  // GATED ON BEING NEWEST, exactly as the sibling migration tests are: a
  // later migration in the directory would be rolled back first by
  // `count: 1`, and this file has no business undoing someone else's.
  const canRollBack = areTheseTheNewestMigrations();

  it.skipIf(!canRollBack)(
    "refuses to drop the columns while any message has already applied a status",
    async () => {
      const userId = await seedUser();
      const scanId = await seedScan(userId);
      const applicationId = await seedApplication(userId);
      const messageId = await seedMessage(userId, scanId);
      await pool.query(
        `UPDATE ${s}.email_import_messages
         SET status_application_id = $2, status_applied_at = now() WHERE id = $1`,
        [messageId, applicationId],
      );

      await expect(migrate("down", { count: 1 })).rejects.toThrow(/904e7bc down/);

      // And it refused without destroying anything.
      expect(await hasColumn("status_applied_at")).toBe(true);
    },
  );

  it.skipIf(!canRollBack)(
    "rolls back cleanly once nothing has applied a status -- there is then nothing to destroy",
    async () => {
      await pool.query(
        `UPDATE ${s}.email_import_messages
         SET status_application_id = NULL, status_applied_at = NULL`,
      );

      await migrate("down", { count: 1 });

      expect(await hasColumn("status_application_id")).toBe(false);
      expect(await hasColumn("status_applied_at")).toBe(false);
      // The table itself is intact.
      const rows = await pool.query(`SELECT 1 FROM ${s}.email_import_messages`);
      expect(rows.rows.length).toBeGreaterThan(0);

      // Put it back, so a later test file sharing this schema is unaffected
      // and so the forward migration is proven re-runnable.
      await migrate("up");
      expect(await hasColumn("status_applied_at")).toBe(true);
    },
  );
});
