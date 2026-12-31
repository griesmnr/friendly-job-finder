import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 439cdbb's migration,
//   1799500000000_applybot-question-kind-attestation
// in a throwaway schema. Same approach and reasoning as
// test/migrate-applybot-question-kind.test.ts, whose CHECK this one widens:
// never touches `public`, and skipped once a newer migration exists (see
// test/migrate.test.ts for why).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS":
//
//  - THE BOUNDARY MOVED, in both directions. `'attestation'` is REJECTED
//    before this migration and ACCEPTED after it, asserted against Postgres
//    on the same table in the same run. A test that only checked the
//    "after" half would pass just as happily against a CHECK that had
//    always allowed it, which proves nothing about this migration.
//
//  - `'field'` AND `'structural'` SURVIVE. The `up` drops and re-adds the
//    constraint, so the two values that were already legal are exactly what
//    a fat-fingered replacement would silently lose.
//
//  - THE DOWN REFUSES RATHER THAN REWRITES. Narrowing the CHECK while an
//    `'attestation'` row exists fails outright, deliberately: quietly
//    rewriting those rows to `'field'` on the way down would restore the
//    defect this ticket exists to fix (an attestation rendered as an
//    answerable control with Resume as its primary action) with no trace at
//    all. Asserted as a rejection, then the same `down` is shown to succeed
//    once the row is gone -- so the test distinguishes "refuses because of
//    the row" from "refuses always".
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799500000000_applybot-question-kind-attestation.ts"];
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

describe("applybot_job_questions.kind gains 'attestation' (ticket 439cdbb)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "rejects 'attestation' before the migration and accepts it after, keeps the other two values, and refuses to narrow back while such a row exists -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Migrate up to, but not including, this ticket's migration -- `kind`
      // exists (1798900000000) with its two-value CHECK.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('attestation-kind@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;
      const app = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applications (user_id, company, role) VALUES ($1, 'A', 'r') RETURNING id`,
        [userId],
      );
      const job = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.applybot_jobs (user_id, application_id) VALUES ($1, $2) RETURNING id`,
        [userId, app.rows[0].id],
      );
      const jobId = job.rows[0].id;

      const insert = (ordinal: number, kind: string) =>
        pool.query(
          `INSERT INTO ${s}.applybot_job_questions
             (job_id, user_id, ordinal, question_text, control_kind, kind)
           VALUES ($1, $2, $3, 'I certify that this is accurate.', 'choice', $4)`,
          [jobId, userId, ordinal, kind],
        );

      // BEFORE: the third value does not exist yet.
      await expect(insert(1, "attestation")).rejects.toMatchObject({ code: "23514" });

      await migrate("up", { count: 1 });

      // AFTER: it does, and the two older values still do.
      await insert(2, "attestation");
      await insert(3, "field");
      await insert(4, "structural");
      const kinds = await pool.query<{ kind: string }>(
        `SELECT kind FROM ${s}.applybot_job_questions WHERE job_id = $1 ORDER BY ordinal`,
        [jobId],
      );
      expect(kinds.rows.map((row) => row.kind)).toEqual(["attestation", "field", "structural"]);

      // A value outside all three is still rejected -- the widening did not
      // become a removal.
      await expect(insert(5, "maybe")).rejects.toMatchObject({ code: "23514" });

      // DOWN, WITH AN 'attestation' ROW STILL THERE: refuses.
      await expect(migrate("down", { count: 1 })).rejects.toThrow();
      // ...and refuses because of THAT ROW, not on principle: once it is
      // gone the identical rollback succeeds.
      await pool.query(`DELETE FROM ${s}.applybot_job_questions WHERE kind = 'attestation'`);
      await migrate("down", { count: 1 });
      await expect(insert(6, "attestation")).rejects.toMatchObject({ code: "23514" });

      // UP AGAIN, over rows that already exist.
      await migrate("up", { count: 1 });
      await insert(7, "attestation");
      const after = await pool.query<{ count: string }>(
        `SELECT count(*) FROM ${s}.applybot_job_questions WHERE kind = 'attestation'`,
      );
      expect(after.rows[0].count).toBe("1");
    },
    120_000,
  );
});
