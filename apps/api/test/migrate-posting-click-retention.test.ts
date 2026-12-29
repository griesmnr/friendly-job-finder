import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 579a412's migration,
//   1799100000000_posting-click-retention
// in a throwaway schema. Same harness and gating as
// test/migrate-delete-application-import-link.test.ts: never touches
// `public`, builds its own copy of the schema from this worktree's own
// migrations/ directory, and gates ONLY the rollback on being newest.
//
// FOUR CLAIMS THIS FILE EXISTS TO PROVE, all made in the migration's header
// and none of them provable by reading it:
//
//  1. BEFORE: `posting_url` is nullable and `application_id` is ON DELETE
//     CASCADE -- the exact shape the ticket's own measurement showed
//     breaking DELETE /applications/:id for a NULL-posting_url row once
//     the FK alone is flipped.
//  2. THE BACKFILL: an existing click with no posting_url is backfilled
//     from its application's job_url where one exists, and DELETED where
//     none does -- correct against a database that already has rows, even
//     though none exist in production at the time this was written.
//  3. AFTER: `posting_url` is NOT NULL and the FK is ON DELETE SET NULL --
//     a click survives its application being deleted and still identifies
//     the posting, and a row that would identify nothing cannot be
//     created at all (now via the NOT NULL rather than the CHECK, which
//     is left in place but no longer reachable).
//  4. THE ROUND TRIP: down() restores the pre-migration shape without
//     refusing (there is no loop to reopen, unlike
//     1798300000000_delete-application-import-link.ts's down()).
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799100000000_posting-click-retention.ts"];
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
        AND con.conrelid = ($1 || '.application_posting_clicks')::regclass
        AND att.attname = 'application_id'`,
    [TEMP_SCHEMA],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].on_delete;
}

async function postingUrlIsNotNull(): Promise<boolean> {
  const result = await pool.query<{ is_nullable: string }>(
    `SELECT is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'application_posting_clicks'
        AND column_name = 'posting_url'`,
    [TEMP_SCHEMA],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0].is_nullable === "NO";
}

let seedCounter = 0;

async function seedUser(): Promise<string> {
  seedCounter += 1;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
    [`click-retention-${seedCounter}@example.com`],
  );
  return result.rows[0].id;
}

async function seedApplication(userId: string, jobUrl: string | null): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.applications (user_id, company, role, job_url)
     VALUES ($1, 'Acme', 'Engineer', $2) RETURNING id`,
    [userId, jobUrl],
  );
  return result.rows[0].id;
}

async function insertClick(values: Record<string, unknown>): Promise<string> {
  const columns = Object.keys(values);
  const result = await pool.query<{ id: string }>(
    `INSERT INTO ${s}.application_posting_clicks (${columns.join(", ")})
     VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})
     RETURNING id`,
    columns.map((column) => values[column]),
  );
  return result.rows[0].id;
}

async function clickRow(
  id: string,
): Promise<{ application_id: string | null; posting_url: string | null } | null> {
  const result = await pool.query<{ application_id: string | null; posting_url: string | null }>(
    `SELECT application_id::text AS application_id, posting_url
       FROM ${s}.application_posting_clicks WHERE id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

// Seeded before the migration runs, read back after it.
let backfilledApplication: string;
let backfilledClick: string; // posting_url NULL, application's job_url set -- must be backfilled.
let unrecoverableClick: string; // posting_url NULL, application's job_url ALSO NULL -- must be deleted.
let untouchedClick: string; // posting_url already set -- must be left alone.
let noApplicationClick: string; // application_id NULL, posting_url set (future-surface shape) -- must be left alone.

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("posting-click-retention migration, forward (ticket 579a412)", () => {
  it("starts nullable/CASCADE, backfills or deletes NULL posting_url rows, then becomes NOT NULL/SET NULL", async () => {
    await migrate("up", { count: migrationsBeforeThisTicket() });

    // THE SHAPE THIS TICKET STARTS FROM.
    expect(await applicationFkOnDelete()).toBe("c");
    expect(await postingUrlIsNotNull()).toBe(false);

    const user = await seedUser();
    const withUrl = await seedApplication(user, "https://example.com/job-with-url");
    const withoutUrl = await seedApplication(user, null);
    backfilledApplication = withUrl;

    // A pre-existing row with no posting_url, whose application DOES have
    // a job_url -- the ordinary "identifies via application_id alone"
    // shape ticket 2533436 always allowed. Must be backfilled, not deleted.
    backfilledClick = await insertClick({
      user_id: user,
      application_id: withUrl,
      posting_url: null,
      surface: "dashboard_row",
    });

    // A pre-existing row with no posting_url, whose application has NO
    // job_url either -- nothing to backfill from. Must be deleted: this is
    // exactly the shape recordPostingClick now refuses to create going
    // forward (see src/db/queries.ts), applied retroactively.
    unrecoverableClick = await insertClick({
      user_id: user,
      application_id: withoutUrl,
      posting_url: null,
      surface: "dashboard_row",
    });

    // A pre-existing row that already has a posting_url -- untouched by
    // the backfill, since its WHERE clause only matches NULL rows.
    untouchedClick = await insertClick({
      user_id: user,
      application_id: withUrl,
      posting_url: "https://example.com/already-had-one",
      surface: "dashboard_row",
    });

    // The "future surface" shape the original migration's header names:
    // posting_url set, no application_id at all. Untouched either way --
    // it was never NULL on posting_url, so the backfill's WHERE clause
    // never matches it.
    noApplicationClick = await insertClick({
      user_id: user,
      application_id: null,
      posting_url: "https://example.com/no-application-yet",
      surface: "dashboard_row",
    });

    await migrate("up", { count: 1 });

    expect(await applicationFkOnDelete()).toBe("n");
    expect(await postingUrlIsNotNull()).toBe(true);

    // BACKFILLED: posting_url now equals the application's job_url at the
    // time of the migration.
    const backfilled = await clickRow(backfilledClick);
    expect(backfilled).not.toBeNull();
    expect(backfilled?.posting_url).toBe("https://example.com/job-with-url");
    expect(backfilled?.application_id).toBe(withUrl);

    // DELETED: nothing to backfill from, and the row is gone rather than
    // left in a shape the new NOT NULL couldn't have tolerated anyway.
    expect(await clickRow(unrecoverableClick)).toBeNull();

    // UNTOUCHED: already had a posting_url, so the backfill's WHERE clause
    // never matched it -- still exactly what it was.
    const untouched = await clickRow(untouchedClick);
    expect(untouched).not.toBeNull();
    expect(untouched?.posting_url).toBe("https://example.com/already-had-one");

    // UNTOUCHED, the other shape: no application_id, a posting_url it
    // already had.
    const noApplication = await clickRow(noApplicationClick);
    expect(noApplication).not.toBeNull();
    expect(noApplication?.application_id).toBeNull();
    expect(noApplication?.posting_url).toBe("https://example.com/no-application-yet");
  }, 30_000);

  it("a click survives its application being deleted, and still identifies the posting", async () => {
    // Follows the block above: posting_url is NOT NULL and the FK is SET
    // NULL. THE WHOLE POINT of this ticket, demonstrated directly: delete
    // the application the backfilled click pointed at, and the row must
    // survive with its link cleared and its posting_url intact.
    await pool.query(`DELETE FROM ${s}.applications WHERE id = $1`, [backfilledApplication]);

    const row = await clickRow(backfilledClick);
    expect(row).not.toBeNull();
    expect(row?.application_id).toBeNull();
    expect(row?.posting_url).toBe("https://example.com/job-with-url");
  }, 30_000);

  it("a row that identifies nothing cannot be created, even though the CHECK is no longer what stops it", async () => {
    const user = await seedUser();

    // Neither application_id nor posting_url: rejected by the NOT NULL on
    // posting_url before the CHECK is ever reached. Either constraint
    // firing would be a correct refusal; this asserts the refusal, not
    // which one's name appears in the error.
    await expect(
      insertClick({ user_id: user, application_id: null, posting_url: null, surface: "x" }),
    ).rejects.toThrow(/null value in column "posting_url"/);

    // The CHECK itself is still declared and still enforced -- it is just
    // unreachable for a NULL posting_url now that the column itself
    // refuses NULL first. A non-null, non-empty posting_url with no
    // application_id is legal, same as before this ticket.
    const legalId = await insertClick({
      user_id: user,
      application_id: null,
      posting_url: "https://example.com/still-legal",
      surface: "dashboard_row",
    });
    expect(await clickRow(legalId)).not.toBeNull();
  }, 30_000);
});

describe("posting-click-retention migration, rollback (ticket 579a412)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "down() restores nullable posting_url and a CASCADE foreign key, with no refusal -- skipped once a newer migration exists",
    async () => {
      expect(await postingUrlIsNotNull()).toBe(true);
      expect(await applicationFkOnDelete()).toBe("n");

      await migrate("down", { count: 1 });

      expect(await postingUrlIsNotNull()).toBe(false);
      expect(await applicationFkOnDelete()).toBe("c");

      // Rows the forward pass left behind are untouched by the rollback --
      // it only changes the schema, not the data (the backfilled/deleted
      // rows from the forward migration are not restored to their
      // pre-migration shape, which is expected: that happened once, when
      // up() ran, and down() can't undo a DELETE any more than any other
      // migration in this schema can).
      const survived = await clickRow(backfilledClick);
      expect(survived).not.toBeNull();
      expect(survived?.application_id).toBeNull();

      await migrate("up", { count: 1 });

      expect(await postingUrlIsNotNull()).toBe(true);
      expect(await applicationFkOnDelete()).toBe("n");
    },
    30_000,
  );
});
