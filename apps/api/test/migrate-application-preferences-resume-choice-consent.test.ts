import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { runner } from "node-pg-migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Round-trips ticket 17cb833's migration,
//   1799900000000_application-preferences-resume-choice-consent
// in a throwaway schema. Same approach as
// test/migrate-applybot-question-multiline.test.ts: never touches `public`,
// and skipped once a newer migration exists (see test/migrate.test.ts for
// why).
//
// WHAT IT CHECKS BEYOND "THE DDL RUNS":
//
//  - THE COLUMN EXISTS AFTER, NOT BEFORE. `resume_choice_consent` is
//    rejected as an unknown column before the migration and accepted after.
//  - THE DEFAULT IS `false`, AND THAT DEFAULT IS THE PRODUCT DECISION. A row
//    written under the OLD schema -- i.e. every row that exists in any real
//    database -- reads back `false` after the migration, which means ASK,
//    which is exactly the behaviour it had before. The acceptance criterion
//    is "an existing user keeps not-consented"; this is the check of it.
//  - NOT NULL. A write that names the column explicitly as NULL is rejected
//    (23502), so the column cannot become a third, ambiguous state.
//  - IT IS INDEPENDENT OF `resume_upload_consent`. All FOUR combinations are
//    legal, because they are two different gates: one decides whether a
//    resume is attached at all, the other who picks which file. A CHECK
//    coupling them would be a product mistake, so its absence is pinned.
//  - THE DOWN. The column disappears; re-running `up` restores it with the
//    same default over rows that already exist.
//
// PRIVACY: every fixture here is invented.
// --------------------------------------------------------------------------

const THIS_TICKETS_MIGRATIONS = ["1799900000000_application-preferences-resume-choice-consent.ts"];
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

describe("application_preferences gains resume_choice_consent (ticket 17cb833)", () => {
  it.skipIf(!areTheseTheNewestMigrations())(
    "rejects the column before the migration, defaults an existing row to false (= ask) after, stays independent of resume_upload_consent, and the down removes it cleanly -- skipped once a newer migration exists (see test/migrate.test.ts for why)",
    async () => {
      // Up to, but not including, this ticket's migration.
      await migrate("up", {
        count: migrationFilesInOrder().length - THIS_TICKETS_MIGRATIONS.length,
      });

      const user = await pool.query<{ id: string }>(
        `INSERT INTO ${s}.users (email) VALUES ('resume-choice-consent@example.com') RETURNING id`,
      );
      const userId = user.rows[0].id;

      // A row written under the OLD schema, the way every real writer before
      // this ticket did -- the column not named at all. It DOES grant the
      // upload consent, so that the independence check below is not
      // confounded by both being false.
      await pool.query(
        `INSERT INTO ${s}.application_preferences (user_id, resume_upload_consent)
         VALUES ($1, true)`,
        [userId],
      );

      // BEFORE: the column does not exist yet.
      await expect(
        pool.query(`SELECT resume_choice_consent FROM ${s}.application_preferences`),
      ).rejects.toThrow();

      await migrate("up", { count: 1 });

      // AFTER: the pre-existing row reads `false` -- ASK, which is what it
      // already did. This is the acceptance criterion "an existing user keeps
      // not-consented", and it is the whole reason the default is not `true`.
      const existing = await pool.query<{
        resume_choice_consent: boolean;
        resume_upload_consent: boolean;
      }>(
        `SELECT resume_choice_consent, resume_upload_consent
           FROM ${s}.application_preferences WHERE user_id = $1`,
        [userId],
      );
      expect(existing.rows[0]).toEqual({
        resume_choice_consent: false,
        resume_upload_consent: true,
      });

      // NOT NULL: there is no third state. A client that tried to store
      // "unknown" is rejected rather than quietly recorded.
      await expect(
        pool.query(
          `UPDATE ${s}.application_preferences SET resume_choice_consent = NULL WHERE user_id = $1`,
          [userId],
        ),
      ).rejects.toMatchObject({ code: "23502" });

      // ALL FOUR COMBINATIONS ARE LEGAL, because these are two separate
      // gates. In particular (upload=false, choice=true) -- "don't attach
      // anything, and don't ask me which thing you aren't attaching" -- must
      // not be rejected by a CHECK that assumes one implies the other.
      for (const [upload, choice] of [
        [false, false],
        [false, true],
        [true, false],
        [true, true],
      ] as const) {
        const other = await pool.query<{ id: string }>(
          `INSERT INTO ${s}.users (email) VALUES ($1) RETURNING id`,
          [`resume-choice-consent-${upload}-${choice}@example.com`],
        );
        await pool.query(
          `INSERT INTO ${s}.application_preferences
             (user_id, resume_upload_consent, resume_choice_consent)
           VALUES ($1, $2, $3)`,
          [other.rows[0].id, upload, choice],
        );
      }
      const combos = await pool.query<{ count: string }>(
        `SELECT count(*) FROM ${s}.application_preferences WHERE resume_choice_consent`,
      );
      // Two of the four inserted rows consented, and the original row did not.
      expect(combos.rows[0].count).toBe("2");

      // DOWN: the column is gone.
      await migrate("down", { count: 1 });
      await expect(
        pool.query(`SELECT resume_choice_consent FROM ${s}.application_preferences`),
      ).rejects.toThrow();

      // UP AGAIN, over rows that already exist -- including the ones that had
      // consented before the down. Their consent is NOT restored (the down
      // discarded it, as that function's own comment says), which is the safe
      // direction and is asserted rather than assumed.
      await migrate("up", { count: 1 });
      const afterRoundTrip = await pool.query<{ count: string }>(
        `SELECT count(*) FROM ${s}.application_preferences WHERE resume_choice_consent`,
      );
      expect(afterRoundTrip.rows[0].count).toBe("0");
    },
    120_000,
  );
});
