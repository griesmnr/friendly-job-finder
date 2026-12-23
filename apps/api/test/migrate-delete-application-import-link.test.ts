import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 945e806's migration,
//   1798300000000_delete-application-import-link
// in a throwaway schema. Same harness and gating as
// test/migrate-allow-unknown-role.test.ts: never touches `public`, builds its
// own copy of the schema from this worktree's own migrations/ directory, and
// gates ONLY the rollback on being newest.
//
// FOUR CLAIMS THIS FILE EXISTS TO PROVE, all made in the migration's header
// and none of them provable by reading it:
//
//  1. BEFORE: deleting an application DESTROYED the import record. That is the
//     bug, and it is seeded and observed here rather than described, because
//     "the FK used to cascade" is exactly the sort of claim that rots.
//  2. AFTER: the row survives with its verdict intact and `application_id`
//     NULL. The surviving verdict is the thing that cost money; the surviving
//     ROW is what keeps the next scan from re-fetching and re-classifying.
//  3. The new CHECK makes the two impossible shapes unstorable: a deleted-
//     application marker on a row that was never approvable, and one on a row
//     still pointing at a live application.
//  4. THE DOWN MIGRATION REFUSES rather than destroying -- dropping the column
//     would re-open the loop for every message it marked, and the applications
//     themselves are already gone.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798300000000_delete-application-import-link.ts"];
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
async function applicationFkOnDelete(): Promise<string> {
  const result = await pool.query<{ on_delete: string }>(
    `SELECT con.confdeltype::text AS on_delete
       FROM pg_constraint con
       JOIN pg_namespace ns ON ns.oid = con.connamespace
       JOIN pg_attribute att
         ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
      WHERE ns.nspname = $1
        AND con.contype = 'f'
        AND con.conrelid = ($1 || '.email_import_messages')::regclass
        AND att.attname = 'application_id'`,
    [TEMP_SCHEMA],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].on_delete;
}

async function hasDeletedAtColumn(): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'email_import_messages'
        AND column_name = 'application_deleted_at'`,
    [TEMP_SCHEMA],
  );
  return result.rows.length > 0;
}

let seedCounter = 0;

async function seedUser(): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`delete-link-${seedCounter}@example.com`],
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
     VALUES ($1, 'Dropbox', 'Staff Engineer') RETURNING id`,
    [userId],
  );
  return result.rows[0].id;
}

/** One approved email_import_messages row. */
async function seedApprovedMessage(
  userId: string,
  scanId: string,
  applicationId: string | null,
): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, category, application_confidence,
        company, role, sender, sender_domain, received_at, application_id)
     VALUES ($1, $2, $3, 'application', 'application_confirmation', 95,
             'Dropbox', 'Staff Engineer', 'Careers <careers@dropbox.example>',
             'dropbox.example', now(), $4)
     RETURNING id`,
    [userId, scanId, `gmail-delete-link-${seedCounter}`, applicationId],
  );
  return result.rows[0].id;
}

async function messageExists(messageId: string): Promise<boolean> {
  const result = await pool.query(`SELECT 1 FROM ${s}.email_import_messages WHERE id = $1`, [
    messageId,
  ]);
  return result.rows.length > 0;
}

// Seeded before the migration runs, read back after it.
let survivingUser: string;
let survivingScan: string;
let survivingMessage: string;
let survivingApplication: string;

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("delete-application-import-link migration, forward (ticket 945e806)", () => {
  // No skipIf: nothing in this block depends on being the newest migration.
  it("replaces the cascading application_id key with SET NULL and adds application_deleted_at", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    // THE SHAPE THIS TICKET STARTS FROM, observed rather than asserted from
    // memory: cascading, and no column to mark a deletion with.
    expect(await applicationFkOnDelete()).toBe("c");
    expect(await hasDeletedAtColumn()).toBe(false);

    // ...and what cascading MEANT. One approved message, one delete, and the
    // verdict that cost money is gone with it.
    const doomedUser = await seedUser();
    const doomedScan = await seedScan(doomedUser);
    const doomedApplication = await seedApplication(doomedUser);
    const doomedMessage = await seedApprovedMessage(doomedUser, doomedScan, doomedApplication);
    expect(await messageExists(doomedMessage)).toBe(true);
    await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [doomedApplication]);
    expect(await messageExists(doomedMessage)).toBe(false);

    // A row that exists BEFORE the key is swapped -- inserting here rather
    // than after is the only way to show the swap leaves existing rows alone.
    survivingUser = await seedUser();
    survivingScan = await seedScan(survivingUser);
    survivingApplication = await seedApplication(survivingUser);
    survivingMessage = await seedApprovedMessage(
      survivingUser,
      survivingScan,
      survivingApplication,
    );

    await migrate("up", { count: 1 });

    expect(await applicationFkOnDelete()).toBe("n");
    expect(await hasDeletedAtColumn()).toBe(true);

    // The pre-existing row is untouched by the migration itself: still
    // approved, still pointing at its application, not marked as deleted.
    const unchanged = await pool.query<{
      verdict: string;
      application_id: string | null;
      application_deleted_at: Date | null;
    }>(
      `SELECT verdict, application_id::text AS application_id, application_deleted_at
         FROM ${s}.email_import_messages WHERE id = $1`,
      [survivingMessage],
    );
    expect(unchanged.rows[0].verdict).toBe("application");
    expect(unchanged.rows[0].application_id).toBe(survivingApplication);
    expect(unchanged.rows[0].application_deleted_at).toBeNull();
  }, 30_000);

  it("keeps the row and its verdict when the application is deleted, and nulls only the link", async () => {
    // Follows the block above: the migration is applied and
    // `survivingApplication` still exists with its message pointing at it.
    await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [survivingApplication]);

    const row = await pool.query<{
      verdict: string;
      category: string;
      application_confidence: number;
      gmail_message_id: string;
      application_id: string | null;
      application_deleted_at: Date | null;
    }>(
      `SELECT verdict, category, application_confidence, gmail_message_id,
              application_id::text AS application_id, application_deleted_at
         FROM ${s}.email_import_messages WHERE id = $1`,
      [survivingMessage],
    );

    // THE ROW SURVIVED, which is claim 2 and the reason a re-scan costs
    // nothing: claimExaminedMessages matches on gmail_message_id, and it is
    // still here.
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].verdict).toBe("application");
    expect(row.rows[0].category).toBe("application_confirmation");
    expect(row.rows[0].application_confidence).toBe(95);
    expect(row.rows[0].gmail_message_id).toBeTruthy();
    // The FK's SET NULL cleared the link, and the SCHEMA did that -- no
    // application code had to remember to.
    expect(row.rows[0].application_id).toBeNull();
    // The DELETE here was raw SQL, not src/applications/delete.ts, so nothing
    // marked it. That is the gap the column exists to fill and the reason the
    // FK action alone is not the fix: this row currently reads exactly like a
    // never-approved candidate.
    expect(row.rows[0].application_deleted_at).toBeNull();
  }, 30_000);

  it("refuses the two impossible shapes of a deleted-application marker", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const applicationId = await seedApplication(userId);

    // (a) A marker on a row that was never approvable at all.
    await expect(
      pool.query(
        `INSERT INTO ${s}.email_import_messages
           (user_id, scan_id, gmail_message_id, verdict, uncertain_reason, category,
            application_confidence, company, role, sender, received_at, application_deleted_at)
         VALUES ($1, $2, 'gmail-impossible-a', 'uncertain', 'low_confidence',
                 'other', 40, NULL, NULL, 'x@example.com', now(), now())`,
        [userId, scanId],
      ),
    ).rejects.toThrow(/application_deleted_check/);

    // (b) A marker on a row still pointing at a live application -- the delete
    // is FINAL, so recording one while holding the other is a contradiction.
    await expect(
      pool.query(
        `INSERT INTO ${s}.email_import_messages
           (user_id, scan_id, gmail_message_id, verdict, category, application_confidence,
            company, role, sender, received_at, application_id, application_deleted_at)
         VALUES ($1, $2, 'gmail-impossible-b', 'application', 'application_confirmation', 95,
                 'Dropbox', 'Staff Engineer', 'x@example.com', now(), $3, now())`,
        [userId, scanId, applicationId],
      ),
    ).rejects.toThrow(/application_deleted_check/);

    // The legal shape: approved, application since deleted.
    const legal = await pool.query<{ id: string }>(
      `INSERT INTO ${s}.email_import_messages
         (user_id, scan_id, gmail_message_id, verdict, category, application_confidence,
          company, role, sender, received_at, application_id, application_deleted_at)
       VALUES ($1, $2, 'gmail-legal', 'application', 'application_confirmation', 95,
               'Dropbox', 'Staff Engineer', 'x@example.com', now(), NULL, now())
       RETURNING id`,
      [userId, scanId],
    );
    expect(legal.rows).toHaveLength(1);

    // Clean up, so the rollback block below sees no marked rows except the
    // one it seeds itself.
    await pool.query(`DELETE FROM ${s}.email_import_messages WHERE id = $1`, [legal.rows[0].id]);
  }, 30_000);
});

describe("delete-application-import-link migration, rollback (ticket 945e806)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "down() refuses while any application deletion is recorded, and round-trips cleanly once none is -- skipped once a newer migration exists",
    async () => {
      expect(await hasDeletedAtColumn()).toBe(true);

      const userId = await seedUser();
      const scanId = await seedScan(userId);
      const marked = await seedApprovedMessage(userId, scanId, null);
      await pool.query(
        `UPDATE ${s}.email_import_messages SET application_deleted_at = now() WHERE id = $1`,
        [marked],
      );

      // THE REFUSAL. Dropping the column would make the next scan offer this
      // message again, and the application it created is already gone.
      await expect(migrate("down", { count: 1 })).rejects.toThrow(/945e806 down/);
      expect(await hasDeletedAtColumn()).toBe(true);
      expect(await applicationFkOnDelete()).toBe("n");

      // With the marker cleared -- an operator who has decided those messages
      // may be re-offered -- the round trip is clean and the key goes back.
      await pool.query(
        `UPDATE ${s}.email_import_messages SET application_deleted_at = NULL WHERE id = $1`,
        [marked],
      );

      await migrate("down", { count: 1 });

      expect(await hasDeletedAtColumn()).toBe(false);
      expect(await applicationFkOnDelete()).toBe("c");
      // Neither direction touches the message rows themselves.
      expect(await messageExists(marked)).toBe(true);

      await migrate("up", { count: 1 });

      expect(await hasDeletedAtColumn()).toBe(true);
      expect(await applicationFkOnDelete()).toBe("n");
    },
    30_000,
  );
});
