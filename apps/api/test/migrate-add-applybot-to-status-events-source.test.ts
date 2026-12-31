import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 483bb56's migration,
//   1799600000000_add-applybot-to-status-events-source
// in a throwaway schema. Same approach and reasoning as
// test/migrate-search-runs.test.ts, whose source-widening this one repeats
// one value later: never touches `public`, and skipped once a newer
// migration exists (see test/migrate.test.ts for why).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS":
//
//  - THE BOUNDARY MOVED, in both directions. `'applybot'` is REJECTED before
//    this migration and ACCEPTED after it, asserted against Postgres on the
//    same table in the same run.
//
//  - `'manual'`, `'email'` AND `'search'` SURVIVE. The `up` drops and
//    re-adds the constraint, so the three values that were already legal
//    are exactly what a fat-fingered replacement would silently lose.
//
//  - THE DOWN REFUSES RATHER THAN REWRITES, while an `'applybot'` row
//    exists -- same policy as the 'search' widening this one is modeled
//    on, and the same reason: silently relabelling those rows is a product
//    decision a rollback script must not make unasked. Asserted as a
//    rejection, then the same `down` is shown to succeed once the row is
//    gone, so the test distinguishes "refuses because of the row" from
//    "refuses always".
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799600000000_add-applybot-to-status-events-source.ts"];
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

beforeAll(async () => {
  await pool.query("SELECT 1");
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await closePool();
});

describe("status_events.source gains 'applybot' (ticket 483bb56)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "rejects 'applybot' before the migration and accepts it after, keeps the other three values, and refuses to narrow back while such a row exists -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Migrate up to, but not including, this ticket's migration.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('applybot-source@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const app = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'A', 'r') RETURNING id`,
        [userId],
      );
      const applicationId = app.rows[0].id;

      const insert = (source: string) =>
        pool.query(
          `INSERT INTO ${s}.status_events (application_id, status, source) VALUES ($1, 'needs_action', $2)`,
          [applicationId, source],
        );

      // BEFORE: the fourth value does not exist yet.
      await expect(insert("applybot")).rejects.toMatchObject({ code: "23514" });

      await migrate("up", { count: 1 });

      // AFTER: it does, and the three older values still do.
      await insert("applybot");
      await insert("manual");
      await insert("email");
      await insert("search");
      const sources = await pool.query<{ source: string }>(
        `SELECT source FROM ${s}.status_events WHERE application_id = $1 ORDER BY id`,
        [applicationId],
      );
      expect(sources.rows.map((row) => row.source)).toEqual([
        "applybot",
        "manual",
        "email",
        "search",
      ]);

      // A value outside all four is still rejected -- the widening did not
      // become a removal.
      await expect(insert("robot")).rejects.toMatchObject({ code: "23514" });

      // DOWN, WITH AN 'applybot' ROW STILL THERE: refuses.
      await expect(migrate("down", { count: 1 })).rejects.toThrow();
      // ...and refuses because of THAT ROW, not on principle: once every
      // 'applybot' row is gone the identical rollback succeeds.
      await pool.query(`DELETE FROM ${s}.status_events WHERE source = 'applybot'`);
      await migrate("down", { count: 1 });
      await expect(insert("applybot")).rejects.toMatchObject({ code: "23514" });

      // UP AGAIN, over rows that already exist.
      await migrate("up", { count: 1 });
      await insert("applybot");
      const after = await pool.query<{ count: string }>(
        `SELECT count(*) FROM ${s}.status_events WHERE source = 'applybot'`,
      );
      expect(after.rows[0].count).toBe("1");
    },
    120_000,
  );
});
