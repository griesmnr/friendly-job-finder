import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket d558d48's migration,
//   1798100000000_create-email-import-scans
// in a throwaway schema. Same harness and reasoning as
// test/migrate-applications-origin.test.ts: never touches `public`, builds
// its own copy of the schema from this worktree's own migrations/ directory,
// and is SPLIT INTO TWO BLOCKS so that only the rollback is retired the day a
// newer migration lands (d17115d -- the forward assertions do not depend on
// being newest, and fourteen earlier files lost them as collateral).
//
// WHAT THIS FILE EXISTS TO PROVE is the set of constraints the feature leans
// on and that no amount of route testing can demonstrate:
//
//   - `skipped` is not a storable verdict. It is "no call was made", and a row
//     claiming it would make a mailbox nobody read look like one that was read
//     and found wanting.
//   - An `application` verdict cannot be stored without a company AND a role
//     (c7015f7's rule, enforced below the route as well as inside it).
//   - `uncertain` and a reason are a BICONDITIONAL, both directions.
//   - ONE row per (user, message), forever -- the constraint that makes a
//     re-scan free.
//   - Every path out of this data cascades, which is what
//     scripts/reset-user.ts's own guard refuses to run without.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798100000000_create-email-import-scans.ts"];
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
 * How many migrations come before this ticket's -- by POSITION, so the first
 * newer migration does not make this block migrate PAST the tables and then
 * assert they are absent. That is exactly what happened to
 * test/migrate-applications-origin.test.ts when this ticket landed; see the
 * same function there.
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

async function tableExists(table: string): Promise<boolean> {
  const result = await pool.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2",
    [TEMP_SCHEMA, table],
  );
  return result.rows.length === 1;
}

async function columnsOf(table: string): Promise<string[]> {
  const result = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 ORDER BY column_name`,
    [TEMP_SCHEMA, table],
  );
  return result.rows.map((row) => row.column_name);
}

/** Every foreign key out of a table, as "column -> parent (on-delete)". */
async function foreignKeysOf(table: string): Promise<string[]> {
  const result = await pool.query<{ fk: string }>(
    `SELECT format('%s -> %s (%s)', att.attname, parent.relname, con.confdeltype::text) AS fk
     FROM pg_constraint con
     JOIN pg_class child ON child.oid = con.conrelid
     JOIN pg_class parent ON parent.oid = con.confrelid
     JOIN pg_namespace n ON n.oid = con.connamespace
     JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
     WHERE con.contype = 'f' AND n.nspname = $1 AND child.relname = $2
     ORDER BY 1`,
    [TEMP_SCHEMA, table],
  );
  return result.rows.map((row) => row.fk);
}

let seedCounter = 0;

async function seedUser(): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`email-import-${seedCounter}@example.com`],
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

interface MessageOverrides {
  verdict?: string;
  uncertainReason?: string | null;
  company?: string | null;
  role?: string | null;
  gmailMessageId?: string;
  applicationId?: string | null;
}

function insertMessage(
  userId: string,
  scanId: string,
  overrides: MessageOverrides = {},
): Promise<{ rows: Array<{ id: string }> }> {
  seedCounter += 1;
  const verdict = overrides.verdict ?? "application";
  return pool.query<{ id: string }>(
    `INSERT INTO ${s}.email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, uncertain_reason, category,
        application_confidence, company, role, sender, sender_domain, received_at, application_id)
     VALUES ($1, $2, $3, $4, $5, 'application_confirmation', 90, $6, $7,
             'Careers <careers@acme.example>', 'acme.example', now(), $8)
     RETURNING id`,
    [
      userId,
      scanId,
      overrides.gmailMessageId ?? `gmail-${seedCounter}`,
      verdict,
      overrides.uncertainReason ?? null,
      overrides.company === undefined ? "Acme" : overrides.company,
      overrides.role === undefined ? "Backend Engineer" : overrides.role,
      overrides.applicationId ?? null,
    ],
  );
}

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("create-email-import-scans migration, forward (ticket d558d48)", () => {
  // No skipIf: nothing in this block depends on being the newest migration.
  it("creates both tables with the columns, constraints and cascades the feature leans on", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    expect(await tableExists("email_import_scans")).toBe(false);
    expect(await tableExists("email_import_messages")).toBe(false);

    await migrate("up", { count: 1 });

    expect(await columnsOf("email_import_scans")).toEqual([
      "capped",
      "created_at",
      "id",
      "lookback_days",
      "next_page_token",
      "out_of_window_count",
      "pages_fetched",
      "pending_message_ids",
      "skipped_count",
      "updated_at",
      "user_id",
      "window_end",
      "window_start",
    ]);
    expect(await columnsOf("email_import_messages")).toEqual([
      "application_confidence",
      "application_id",
      "category",
      "company",
      "created_at",
      "gmail_message_id",
      "id",
      "received_at",
      "role",
      "scan_id",
      "sender",
      "sender_domain",
      "uncertain_reason",
      "updated_at",
      "user_id",
      "verdict",
    ]);

    // 'c' is CASCADE. All four, which is what scripts/reset-user.ts's
    // assertExpectedForeignKeys refuses to run without.
    expect(await foreignKeysOf("email_import_scans")).toEqual(["user_id -> users (c)"]);
    expect(await foreignKeysOf("email_import_messages")).toEqual([
      "application_id -> applications (c)",
      "scan_id -> email_import_scans (c)",
      "user_id -> users (c)",
    ]);

    const userId = await seedUser();
    const scanId = await seedScan(userId);

    // The empty-array default, so a scan row can be created without the
    // caller having to state "nothing queued yet".
    const fresh = await pool.query<{
      pending_message_ids: string[];
      next_page_token: string | null;
      capped: boolean;
      skipped_count: number;
      out_of_window_count: number;
      pages_fetched: number;
    }>(
      `SELECT pending_message_ids, next_page_token, capped, skipped_count,
              out_of_window_count, pages_fetched
       FROM ${s}.email_import_scans WHERE id = $1`,
      [scanId],
    );
    expect(fresh.rows[0]).toEqual({
      pending_message_ids: [],
      next_page_token: null,
      capped: false,
      skipped_count: 0,
      out_of_window_count: 0,
      pages_fetched: 0,
    });

    // A window that is not a window.
    await expect(
      pool.query(
        `INSERT INTO ${s}.email_import_scans (user_id, window_start, window_end, lookback_days)
         VALUES ($1, now(), now() - interval '1 day', 90)`,
        [userId],
      ),
    ).rejects.toThrow(/window_order_check/);
    await expect(
      pool.query(
        `INSERT INTO ${s}.email_import_scans (user_id, window_start, window_end, lookback_days)
         VALUES ($1, now() - interval '1 day', now(), 0)`,
        [userId],
      ),
    ).rejects.toThrow(/lookback_days_check/);

    // THE THREE STORABLE VERDICTS, AND THE ONE THAT IS NOT. `skipped` means
    // no call was made; a row claiming it would make a mailbox nobody read
    // look like one that was read and found wanting.
    await expect(
      insertMessage(userId, scanId, { verdict: "skipped", company: null, role: null }),
    ).rejects.toThrow(/verdict_check/);
    await expect(insertMessage(userId, scanId, { verdict: "" })).rejects.toThrow(/verdict_check/);

    // c7015f7's rule, in SQL: no confident application row without both names.
    await expect(insertMessage(userId, scanId, { company: null })).rejects.toThrow(
      /application_fields_check/,
    );
    await expect(insertMessage(userId, scanId, { role: null })).rejects.toThrow(
      /application_fields_check/,
    );

    // The uncertain/reason biconditional, both directions.
    await expect(
      insertMessage(userId, scanId, {
        verdict: "uncertain",
        company: null,
        role: null,
        uncertainReason: null,
      }),
    ).rejects.toThrow(/uncertain_reason_check/);
    await expect(
      insertMessage(userId, scanId, { uncertainReason: "low_confidence" }),
    ).rejects.toThrow(/uncertain_reason_check/);
    await expect(
      insertMessage(userId, scanId, {
        verdict: "uncertain",
        company: null,
        role: null,
        uncertainReason: "because-i-said-so",
      }),
    ).rejects.toThrow(/uncertain_reason_check/);
    // ...and the three real reasons are accepted, with no company or role,
    // which is exactly the shape decideFromReading produces.
    for (const reason of ["low_confidence", "no_company", "no_role"]) {
      await insertMessage(userId, scanId, {
        verdict: "uncertain",
        company: null,
        role: null,
        uncertainReason: reason,
      });
    }

    await expect(
      insertMessage(userId, scanId, { verdict: "application", company: "Acme", role: "Eng" }).then(
        () => pool.query(`UPDATE ${s}.email_import_messages SET application_confidence = 101`),
      ),
    ).rejects.toThrow(/application_confidence/);

    // ONE ROW PER (USER, MESSAGE). The constraint that makes a re-scan free.
    await insertMessage(userId, scanId, { gmailMessageId: "shared-id" });
    await expect(insertMessage(userId, scanId, { gmailMessageId: "shared-id" })).rejects.toThrow(
      /gmail_message_id_key/,
    );
    // Scoped PER USER: two mailboxes may legitimately hold the same id.
    const otherUser = await seedUser();
    const otherScan = await seedScan(otherUser);
    await insertMessage(otherUser, otherScan, { gmailMessageId: "shared-id" });

    // An approved row must be an approvable one.
    const application = await pool.query<{ id: string }>(
      `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'Acme', 'Eng')
       RETURNING id`,
      [userId],
    );
    await expect(
      insertMessage(userId, scanId, {
        verdict: "not_application",
        company: null,
        role: null,
        applicationId: application.rows[0].id,
      }),
    ).rejects.toThrow(/application_id_check/);
    const approved = await insertMessage(userId, scanId, {
      applicationId: application.rows[0].id,
    });

    // Deleting the application takes its import record with it -- stated in
    // the migration header, proven here, and the reason the FK is CASCADE
    // rather than SET NULL (the repo-wide rule reset-user.ts enforces).
    await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [application.rows[0].id]);
    const gone = await pool.query(`SELECT 1 FROM ${s}.email_import_messages WHERE id = $1`, [
      approved.rows[0].id,
    ]);
    expect(gone.rows).toHaveLength(0);

    // Deleting the user takes everything.
    await pool.query(`DELETE FROM ${s}.users WHERE id = $1`, [userId]);
    const scans = await pool.query(`SELECT 1 FROM ${s}.email_import_scans WHERE user_id = $1`, [
      userId,
    ]);
    const messages = await pool.query(
      `SELECT 1 FROM ${s}.email_import_messages WHERE user_id = $1`,
      [userId],
    );
    expect(scans.rows).toHaveLength(0);
    expect(messages.rows).toHaveLength(0);
    // The other user's row, with the same Gmail id, is untouched.
    const survivor = await pool.query(
      `SELECT 1 FROM ${s}.email_import_messages WHERE user_id = $1`,
      [otherUser],
    );
    expect(survivor.rows).toHaveLength(1);
  }, 30_000);
});

describe("create-email-import-scans migration, rollback (ticket d558d48)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "down() drops both tables and up() re-applies cleanly -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      expect(await tableExists("email_import_messages")).toBe(true);

      await migrate("down", { count: 1 });

      expect(await tableExists("email_import_messages")).toBe(false);
      expect(await tableExists("email_import_scans")).toBe(false);
      // applications and users are not touched by either direction.
      expect(await tableExists("applications")).toBe(true);

      await migrate("up", { count: 1 });

      expect(await tableExists("email_import_scans")).toBe(true);
      expect(await tableExists("email_import_messages")).toBe(true);
      expect(await foreignKeysOf("email_import_messages")).toHaveLength(3);
    },
    30_000,
  );
});
