import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket c62e5f7's migration,
//   1798600000000_add-dismissed-to-email-import-messages
// in a throwaway schema. Same harness and gating as
// test/migrate-email-status-update.test.ts: never touches `public`, builds
// its own copy of the schema from this worktree's own migrations/ directory,
// and gates ONLY the rollback on being newest.
//
// FIVE CLAIMS THE MIGRATION'S HEADER MAKES AND CANNOT PROVE BY BEING READ:
//
//  1. EXISTING ROWS ARE UNTOUCHED. A row inserted before `up` reads back
//     byte-identical afterwards with `dismissed_at` NULL, which is the right
//     reading for it: "this message has never been set aside".
//  2. `dismissed_check` refuses a dismissal on a row that was never
//     OFFERABLE -- an `uncertain` verdict has no Approve button and so has
//     nothing to defer.
//  3. It refuses "set aside AND decided" in both its shapes: a dismissal on
//     an approved row, and an approval of a dismissed row. That second
//     direction is why approveEmailImportCandidate clears the flag in the
//     same statement it sets `application_id` -- a CHECK is evaluated per
//     STATEMENT, so doing it in two would fail in between.
//  4. A DISMISSED ROW MAY STILL APPLY A STATUS, which the check deliberately
//     permits. She skips an untitled row, later adds that application by
//     hand, and the same email now has an existing application to move;
//     applyEmailImportStatusUpdates runs on every scan step, so forbidding
//     the combination would turn an ordinary scan into a 500.
//  5. `down` REFUSES while anything is set aside, and rolls back cleanly when
//     nothing is.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798600000000_add-dismissed-to-email-import-messages.ts"];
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
    [`dismiss-${seedCounter}@example.com`],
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
     VALUES ($1, 'Affirm', 'Staff Engineer') RETURNING id`,
    [userId],
  );
  return result.rows[0].id;
}

/** One classified, never-approved message row -- exactly the shape a skip
 * acts on, and the only shape it may act on. */
async function seedMessage(
  userId: string,
  scanId: string,
  verdict: "application" | "uncertain" = "application",
): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, uncertain_reason, category,
        application_confidence, company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, 95,
             $7, $8, 'Careers <careers@affirm.example>', 'affirm.example', now())
     RETURNING id`,
    [
      userId,
      scanId,
      `gmail-dismiss-${seedCounter}`,
      verdict,
      verdict === "uncertain" ? "low_confidence" : null,
      verdict === "uncertain" ? "other" : "application_confirmation",
      // The create migration's CHECK requires a company on an `application`
      // verdict and forbids one on an `uncertain` row.
      verdict === "uncertain" ? null : "Affirm",
      verdict === "uncertain" ? null : "Staff Engineer",
    ],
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

describe("add-dismissed-to-email-import-messages, forward (ticket c62e5f7)", () => {
  it("leaves every existing row untouched, with dismissed_at NULL", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    survivingUser = await seedUser();
    survivingScan = await seedScan(survivingUser);
    survivingMessage = await seedMessage(survivingUser, survivingScan);

    const before = await pool.query(`SELECT * FROM ${s}.email_import_messages WHERE id = $1`, [
      survivingMessage,
    ]);
    expect(before.rows).toHaveLength(1);
    expect(await hasColumn("dismissed_at")).toBe(false);

    await migrate("up");

    expect(await hasColumn("dismissed_at")).toBe(true);

    const after = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ${s}.email_import_messages WHERE id = $1`,
      [survivingMessage],
    );
    expect(after.rows).toHaveLength(1);
    // NULL is the right reading for an existing row: "never set aside".
    expect(after.rows[0].dismissed_at).toBeNull();
    // Every column that existed before reads back identically -- the claim
    // "catalog-only, no row rewrite" asserted rather than described.
    for (const [column, value] of Object.entries(before.rows[0] as Record<string, unknown>)) {
      expect(after.rows[0][column], `column ${column} changed across the migration`).toEqual(value);
    }
  });

  it("accepts a dismissal on an undecided candidate -- the only row shape that has one to make", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const messageId = await seedMessage(userId, scanId);

    await expect(
      pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = now() WHERE id = $1`, [
        messageId,
      ]),
    ).resolves.toBeDefined();

    // And clearing it again is always legal -- the un-dismiss half of the
    // Reject toggle cannot be refused by the schema.
    await expect(
      pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = NULL WHERE id = $1`, [
        messageId,
      ]),
    ).resolves.toBeDefined();
  });

  it("refuses to set aside a row that was never offerable", async () => {
    // An `uncertain` message is COUNTED, never shown with an Approve button,
    // so there is nothing about it to defer. Same first clause, same reason,
    // as 945e806's application_deleted_check.
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const messageId = await seedMessage(userId, scanId, "uncertain");

    await expect(
      pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = now() WHERE id = $1`, [
        messageId,
      ]),
    ).rejects.toThrow(/dismissed_check/);
  });

  it("makes 'set aside AND decided' unstorable, from both directions", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const applicationId = await seedApplication(userId);

    // 1. An approved row cannot then be set aside: her approval WAS the
    //    decision the skip would have deferred.
    const approved = await seedMessage(userId, scanId);
    await pool.query(`UPDATE ${s}.email_import_messages SET application_id = $2 WHERE id = $1`, [
      approved,
      applicationId,
    ]);
    await expect(
      pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = now() WHERE id = $1`, [
        approved,
      ]),
    ).rejects.toThrow(/dismissed_check/);

    // 2. AND THE DIRECTION THAT SHAPED THE CODE: a dismissed row cannot be
    //    given an application_id while the flag is still set. Approving a
    //    skipped row is an ordinary path (the Approve button stays live on a
    //    skipped row), so the approve transaction has to clear the flag in
    //    the SAME statement -- two statements fail right here.
    const skipped = await seedMessage(userId, scanId);
    await pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = now() WHERE id = $1`, [
      skipped,
    ]);
    await expect(
      pool.query(`UPDATE ${s}.email_import_messages SET application_id = $2 WHERE id = $1`, [
        skipped,
        applicationId,
      ]),
    ).rejects.toThrow(/dismissed_check/);
    // One statement doing both is accepted -- which is exactly what
    // approveEmailImportCandidate issues.
    await expect(
      pool.query(
        `UPDATE ${s}.email_import_messages
         SET application_id = $2, dismissed_at = NULL WHERE id = $1`,
        [skipped, applicationId],
      ),
    ).resolves.toBeDefined();
  });

  it("refuses to set aside a row whose application she deleted -- that row is already retired", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const messageId = await seedMessage(userId, scanId);
    // The state 945e806's delete leaves behind: marked, with the link gone.
    await pool.query(
      `UPDATE ${s}.email_import_messages
       SET application_deleted_at = now(), application_id = NULL WHERE id = $1`,
      [messageId],
    );

    await expect(
      pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = now() WHERE id = $1`, [
        messageId,
      ]),
    ).rejects.toThrow(/dismissed_check/);
  });

  it("STILL ALLOWS a dismissed row to apply a status, which is the one combination deliberately left legal", async () => {
    // She skips an untitled row, then adds that application by hand, and the
    // same email now has an existing application to move.
    // applyEmailImportStatusUpdates runs on every scan step, so a constraint
    // that forbade this would turn an ordinary scan into a 500.
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const applicationId = await seedApplication(userId);
    const messageId = await seedMessage(userId, scanId);
    await pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = now() WHERE id = $1`, [
      messageId,
    ]);

    await expect(
      pool.query(
        `UPDATE ${s}.email_import_messages
         SET status_application_id = $2, status_applied_at = now() WHERE id = $1`,
        [messageId, applicationId],
      ),
    ).resolves.toBeDefined();

    // Both facts survive together, because both are true: she deferred the
    // row this email would have created, and the email later moved an
    // existing application instead.
    const row = await pool.query(
      `SELECT 1 FROM ${s}.email_import_messages
        WHERE id = $1 AND dismissed_at IS NOT NULL AND status_applied_at IS NOT NULL`,
      [messageId],
    );
    expect(row.rows).toHaveLength(1);
  });
});

describe("add-dismissed-to-email-import-messages, rollback (ticket c62e5f7)", () => {
  // GATED ON BEING NEWEST, exactly as the sibling migration tests are: a
  // later migration in the directory would be rolled back first by
  // `count: 1`, and this file has no business undoing someone else's.
  const canRollBack = areTheseTheNewestMigrations();

  it.skipIf(!canRollBack)("refuses to drop the column while any row is set aside", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const messageId = await seedMessage(userId, scanId);
    await pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = now() WHERE id = $1`, [
      messageId,
    ]);

    await expect(migrate("down", { count: 1 })).rejects.toThrow(/c62e5f7 down/);

    // And it refused without destroying anything.
    expect(await hasColumn("dismissed_at")).toBe(true);
  });

  it.skipIf(!canRollBack)(
    "rolls back cleanly once nothing is set aside -- there is then nothing to destroy",
    async () => {
      await pool.query(`UPDATE ${s}.email_import_messages SET dismissed_at = NULL`);

      await migrate("down", { count: 1 });

      expect(await hasColumn("dismissed_at")).toBe(false);
      // The table itself is intact.
      const rows = await pool.query(`SELECT 1 FROM ${s}.email_import_messages`);
      expect(rows.rows.length).toBeGreaterThan(0);

      // Put it back, so a later test file sharing this schema is unaffected
      // and so the forward migration is proven re-runnable.
      await migrate("up");
      expect(await hasColumn("dismissed_at")).toBe(true);
    },
  );
});
