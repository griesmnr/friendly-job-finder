import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 7e57bb7's migration,
//   1798400000000_add-thread-id-to-email-import-messages
// in a throwaway schema. Same harness and gating as
// test/migrate-delete-application-import-link.test.ts: never touches
// `public`, builds its own copy of the schema from this worktree's own
// migrations/ directory, and gates ONLY the rollback on being newest.
//
// FIVE CLAIMS THE MIGRATION'S HEADER MAKES AND READING IT CANNOT PROVE:
//
//  1. BEFORE: there is no thread_id at all -- Gmail returned one on every
//     message and the schema threw it away. Observed, not asserted from
//     memory.
//  2. "No refill is automatic, and every existing row is untouched." A row is
//     inserted BEFORE `up` and read back column by column afterwards.
//  3. The column is NULLABLE, because the 396 already-examined messages have
//     no thread id and a placeholder would make every one of them share one
//     pseudo-thread -- a4a782c's merge trap through the back door.
//  4. The CHECK makes that placeholder UNSTORABLE rather than merely
//     discouraged: '' and '   ' are refused.
//  5. count(DISTINCT thread_id) IGNORES NULLS, which is why an un-backfilled
//     employer reports zero threads rather than one. That is a property of
//     SQL this feature's central measurement depends on, so it is pinned here
//     against the real engine rather than assumed from the documentation.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1798400000000_add-thread-id-to-email-import-messages.ts"];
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

async function threadIdColumn(): Promise<{ data_type: string; is_nullable: string } | null> {
  const result = await pool.query<{ data_type: string; is_nullable: string }>(
    `SELECT data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'email_import_messages'
        AND column_name = 'thread_id'`,
    [TEMP_SCHEMA],
  );
  return result.rows.length > 0 ? result.rows[0] : null;
}

/** The partial index's definition, or null -- read from pg_indexes so the
 * WHERE clause is checked rather than only the index's existence. */
async function threadIndexDefinition(): Promise<string | null> {
  const result = await pool.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = $1 AND indexname = 'email_import_messages_user_id_thread_id_idx'`,
    [TEMP_SCHEMA],
  );
  return result.rows.length > 0 ? result.rows[0].indexdef : null;
}

let seedCounter = 0;

async function seedUser(): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`thread-id-${seedCounter}@example.com`],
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

/** One already-examined, untitled, approvable message -- the exact shape of
 * the rows this ticket is about (a4a782c's unknown-role candidates). */
async function seedUntitledMessage(userId: string, scanId: string): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, category, application_confidence,
        company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, 'application', 'application_confirmation', 100,
             'Google', NULL, 'Careers <careers@google.example>', 'google.example', now())
     RETURNING id`,
    [userId, scanId, `gmail-thread-id-${seedCounter}`],
  );
  return result.rows[0].id;
}

/** Every column of one message row, as a comparable snapshot. */
async function messageSnapshot(messageId: string): Promise<Record<string, unknown>> {
  const result = await pool.query(`SELECT * FROM ${s}.email_import_messages WHERE id = $1`, [
    messageId,
  ]);
  expect(result.rows).toHaveLength(1);
  return result.rows[0] as Record<string, unknown>;
}

// Seeded before the migration runs, read back after it.
let survivingUser: string;
let survivingScan: string;
let survivingMessage: string;
let snapshotBefore: Record<string, unknown>;

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("add-thread-id migration, forward (ticket 7e57bb7)", () => {
  // No skipIf: nothing in this block depends on being the newest migration.
  it("adds a nullable, non-blank thread_id and leaves every existing row untouched", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    // 1. THE SHAPE THIS TICKET STARTS FROM.
    expect(await threadIdColumn()).toBeNull();
    expect(await threadIndexDefinition()).toBeNull();

    // 2. A row that exists BEFORE the column does -- which is the whole
    // population this migration has to not disturb: 396 messages whose
    // verdicts were paid for and whose thread ids were never kept.
    survivingUser = await seedUser();
    survivingScan = await seedScan(survivingUser);
    survivingMessage = await seedUntitledMessage(survivingUser, survivingScan);
    snapshotBefore = await messageSnapshot(survivingMessage);

    await migrate("up", { count: 1 });

    // 3. NULLABLE, and text.
    expect(await threadIdColumn()).toEqual({ data_type: "text", is_nullable: "YES" });

    // 2 again: catalog-only. Every pre-existing column reads back identical,
    // and the new one is NULL -- "nothing is automatic" is a measurement here,
    // not a claim in a header.
    const after = await messageSnapshot(survivingMessage);
    expect(after.thread_id).toBeNull();
    for (const column of Object.keys(snapshotBefore)) {
      expect(JSON.stringify(after[column]), `column ${column}`).toBe(
        JSON.stringify(snapshotBefore[column]),
      );
    }

    // 4. THE PLACEHOLDER IS UNSTORABLE. An empty or whitespace thread id would
    // be equal to itself, so every row carrying it would read as one
    // conversation -- the silent merge a4a782c exists to prevent, arriving
    // through a column default instead of through the match key.
    // '' and spaces. NOT a tab: one-argument btrim strips spaces only, so a
    // tab-only value passes -- exactly as it does for gmail_message_id, whose
    // check this one is spelled identically to. Asserted BOTH ways so the
    // limit is recorded rather than rediscovered.
    for (const blank of ["", "   "]) {
      await expect(
        pool.query(`UPDATE ${s}.email_import_messages SET thread_id = $2 WHERE id = $1`, [
          survivingMessage,
          blank,
        ]),
        JSON.stringify(blank),
      ).rejects.toThrow(/thread_id_check/);
    }
    await pool.query(`UPDATE ${s}.email_import_messages SET thread_id = E'\t' WHERE id = $1`, [
      survivingMessage,
    ]);

    // A real Gmail thread id is fine, and so is going back to NULL.
    await pool.query(`UPDATE ${s}.email_import_messages SET thread_id = 'thread-x' WHERE id = $1`, [
      survivingMessage,
    ]);
    await pool.query(`UPDATE ${s}.email_import_messages SET thread_id = NULL WHERE id = $1`, [
      survivingMessage,
    ]);

    // The partial index, with its predicate read back rather than assumed.
    const indexdef = await threadIndexDefinition();
    expect(indexdef).not.toBeNull();
    expect(indexdef).toContain("user_id");
    expect(indexdef).toContain("thread_id");
    expect(indexdef).toMatch(/WHERE \(?thread_id IS NOT NULL\)?/);
  }, 30_000);

  /**
   * 5. THE SQL FACT THE WHOLE MEASUREMENT RESTS ON.
   *
   * `summariseEmailImportThreadsByCompany` reports an employer's distinct
   * thread count with `count(DISTINCT thread_id)`, and the question it
   * answers -- "do these seven untitled messages share a thread?" -- is read
   * directly off that number. So it matters exactly what the engine does with
   * NULLs: it must IGNORE them, giving 0 for an un-backfilled employer, and
   * must never fold them together into a single "unknown" group, which would
   * read as 1 and look precisely like the answer "yes, one thread".
   */
  it("counts NULL thread ids as no thread at all, never as one shared thread", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const a = await seedUntitledMessage(userId, scanId);
    const b = await seedUntitledMessage(userId, scanId);
    const c = await seedUntitledMessage(userId, scanId);

    const counts = async () => {
      const result = await pool.query<{ threads: string; unknown: string }>(
        `SELECT count(DISTINCT thread_id) AS threads,
                count(*) FILTER (WHERE thread_id IS NULL) AS unknown
           FROM ${s}.email_import_messages WHERE user_id = $1`,
        [userId],
      );
      return { threads: Number(result.rows[0].threads), unknown: Number(result.rows[0].unknown) };
    };

    // Nothing backfilled: zero threads, three unknowns. NOT one thread.
    expect(await counts()).toEqual({ threads: 0, unknown: 3 });

    // Two of the three share a conversation; the third is not asked yet.
    await pool.query(
      `UPDATE ${s}.email_import_messages SET thread_id = 'thread-recruiter' WHERE id = ANY ($1)`,
      [[a, b]],
    );
    expect(await counts()).toEqual({ threads: 1, unknown: 1 });

    await pool.query(
      `UPDATE ${s}.email_import_messages SET thread_id = 'thread-ats' WHERE id = $1`,
      [c],
    );
    expect(await counts()).toEqual({ threads: 2, unknown: 0 });
  }, 30_000);
});

describe("add-thread-id migration, rollback (ticket 7e57bb7)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "down() drops the column, check and index, and up() re-applies cleanly -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      expect(await threadIdColumn()).not.toBeNull();

      // A stored thread id does NOT make the rollback refuse, unlike
      // 1798200000000 and 1798300000000. Deliberate, and the reason is in
      // this migration's header: a thread id is a value Gmail hands back
      // verbatim for a free API call, so the backfill restores every one of
      // them with no classification and no spend. There is no unrecoverable
      // fact here to protect, and a refusal would be ceremony.
      const userId = await seedUser();
      const scanId = await seedScan(userId);
      const message = await seedUntitledMessage(userId, scanId);
      await pool.query(
        `UPDATE ${s}.email_import_messages SET thread_id = 'thread-recruiter' WHERE id = $1`,
        [message],
      );

      await migrate("down", { count: 1 });

      expect(await threadIdColumn()).toBeNull();
      expect(await threadIndexDefinition()).toBeNull();
      // The rollback touches no message row: the verdict that cost money
      // survives, which is the only thing here that could not be recovered.
      const afterDown = await messageSnapshot(message);
      expect(afterDown.verdict).toBe("application");
      expect(afterDown.company).toBe("Google");
      expect(afterDown.role).toBeNull();

      await migrate("up", { count: 1 });

      expect(await threadIdColumn()).toEqual({ data_type: "text", is_nullable: "YES" });
      expect(await threadIndexDefinition()).not.toBeNull();
      // And the re-applied column is NULL, not the value it held before --
      // which is exactly why `down` is only acceptable because re-running the
      // backfill is free.
      expect((await messageSnapshot(message)).thread_id).toBeNull();
    },
    30_000,
  );
});
