import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACTIVE_STATUSES } from "../src/applybot/jobs.js";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket `a492791`'s migration,
//   1799700000000_applybot-job-origin
// in a throwaway schema. Same approach and reasoning as
// test/migrate-add-applybot-to-status-events-source.test.ts: never touches
// `public`, and skipped once a newer migration exists (see test/migrate.test.ts
// for why).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS", and every item is a decision the
// migration's header argues for rather than a property of `addColumn`:
//
//  - THE COLUMN'S DEFAULT IS WRITTEN TWICE, AND THE TWO WRITES DISAGREE ON
//    PURPOSE. Rows that existed BEFORE the migration come out `'user'` -- not
//    changing behaviour for a queue that already has jobs on it, Nicole's
//    included -- while rows inserted AFTER it without naming the column come
//    out `'operator'`, the value that cannot reach the fill phase. Collapsing
//    the two steps into one default silently picks one of those and loses the
//    other, and NOTHING ELSE IN THE SUITE WOULD NOTICE: every INSERT in
//    src/ names the column explicitly.
//
//  - THE CHECK REALLY CONSTRAINS. A third value is rejected, so a typo'd
//    origin fails loudly instead of being read as "not 'user'" and quietly
//    refusing to fill.
//
//  - THE DOWN REFUSES WHILE AN ACTIVE OPERATOR ROW EXISTS, and refuses
//    BECAUSE OF THAT ROW rather than always -- asserted as a rejection, then
//    the identical rollback is shown to succeed once the row is terminal.
//    That is the safety-relevant direction: dropping the column turns a row
//    that provably cannot submit into one that can.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799700000000_applybot-job-origin.ts"];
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

describe("applybot_jobs.origin (ticket a492791)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "backfills existing rows as 'user' but defaults new ones to 'operator', constrains the value, and refuses to roll back under an active operator row -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Migrate up to, but not including, this ticket's migration.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('applybot-origin@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const makeApplication = async (company: string): Promise<string> => {
        const app = await pool.query<{ id: string }>(
          `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, $2, 'r') RETURNING id`,
          [userId, company],
        );
        return app.rows[0].id;
      };
      const pressed = await makeApplication("Pressed Co");

      // BEFORE: the column does not exist at all.
      await expect(
        pool.query(`SELECT origin FROM ${s}.applybot_jobs LIMIT 0`),
      ).rejects.toMatchObject({ code: "42703" });

      // A row that exists BEFORE the migration -- Nicole's live queue, in
      // miniature. Inserted the way enqueueApplyJob inserted before this
      // ticket: user and application only.
      const existing = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2) RETURNING id`,
        [userId, pressed],
      );
      const existingId = existing.rows[0].id;

      await migrate("up", { count: 1 });

      // STEP 1 OF THE DOUBLE DEFAULT: the row that already existed is
      // 'user', so a queue mid-flight keeps behaving exactly as it did.
      const backfilled = await pool.query<{ origin: string }>(
        `SELECT origin FROM ${s}.applybot_jobs WHERE id = $1`,
        [existingId],
      );
      expect(backfilled.rows[0].origin).toBe("user");

      // STEP 2, AND IT IS THE OPPOSITE VALUE: an INSERT that does not name
      // the column -- the second script somebody writes, or raw SQL -- gets
      // the one that cannot fill.
      const unspecifiedApp = await makeApplication("Forgot To Say Co");
      const unspecified = await pool.query<{ origin: string }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2) RETURNING origin`,
        [userId, unspecifiedApp],
      );
      expect(unspecified.rows[0].origin).toBe("operator");

      // Both named values are insertable...
      const namedUserApp = await makeApplication("Named User Co");
      await pool.query(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id, origin) VALUES ($1, $2, 'user')`,
        [userId, namedUserApp],
      );
      // ...and a third one is not. A typo is a loud failure, not a silent
      // "well, it isn't 'user'".
      const typoApp = await makeApplication("Typo Co");
      await expect(
        pool.query(
          `INSERT INTO ${s}.applybot_jobs (user_id, application_id, origin) VALUES ($1, $2, 'oprator')`,
          [userId, typoApp],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // DOWN, WITH AN ACTIVE OPERATOR ROW STILL THERE: refuses. Rolling back
      // would make `unspecifiedApp`'s job -- which currently cannot reach
      // the fill phase -- submittable on this user's behalf.
      //
      // ASSERTED ONCE PER STATUS IN `ACTIVE_STATUSES`, not once for
      // whichever status the fixture happened to be in. The `down` guard
      // hard-codes the list `('queued', 'running', 'needs_human')`, and a
      // fixture that is only ever `queued` pins only the first entry --
      // measured, not assumed: this test's review mutated `'needs_human'`
      // out of that list and the test stayed green. Driving the loop from
      // the real exported constant means a status added to
      // `ACTIVE_STATUSES` later fails here until the migration's list is
      // widened too, which is the direction that matters: a status missing
      // from the guard is a live operator row the rollback would silently
      // make submittable.
      for (const status of ACTIVE_STATUSES) {
        await pool.query(
          `UPDATE ${s}.applybot_jobs
              SET status = $1,
                  phase = 'queued',
                  started_at = CASE WHEN $1 = 'queued' THEN NULL ELSE now() END,
                  finished_at = CASE WHEN $1 = 'needs_human' THEN now() ELSE NULL END,
                  lease_id = CASE WHEN $1 = 'running' THEN gen_random_uuid() ELSE NULL END,
                  error = CASE WHEN $1 = 'needs_human' THEN 'fixture pause' ELSE NULL END
            WHERE origin = 'operator'`,
          [status],
        );
        await expect(migrate("down", { count: 1 }), status).rejects.toThrow();
      }

      // ...and refuses because of THAT ROW, not on principle. Finishing it
      // (terminal, so it can never be claimed again) lets the identical
      // rollback through, even though the row and its 'operator' value are
      // both still in the table.
      await pool.query(
        `UPDATE ${s}.applybot_jobs
            SET status = 'succeeded', phase = 'navigating',
                started_at = now(), finished_at = now()
          WHERE origin = 'operator'`,
      );
      await migrate("down", { count: 1 });
      await expect(
        pool.query(`SELECT origin FROM ${s}.applybot_jobs LIMIT 0`),
      ).rejects.toMatchObject({ code: "42703" });

      // UP AGAIN, over rows that already exist: everything still there is
      // backfilled 'user' by step 1, including the operator row whose label
      // the rollback dropped. That is the cost of a rollback and the reason
      // the down refuses while such a row is still live.
      await migrate("up", { count: 1 });
      const after = await pool.query<{ origin: string; count: string }>(
        `SELECT origin, count(*)::text AS count FROM ${s}.applybot_jobs GROUP BY origin`,
      );
      expect(after.rows).toEqual([{ origin: "user", count: "3" }]);
    },
    120_000,
  );
});
