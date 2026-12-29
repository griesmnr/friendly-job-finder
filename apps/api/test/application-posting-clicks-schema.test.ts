import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket c8c199b: schema invariants for `application_posting_clicks` that
// should hold FOREVER, as opposed to test/migrate-application-posting-
// clicks.test.ts's `it.skipIf(...)`, which self-retires (correctly, by this
// project's convention) the moment a newer migration lands -- which already
// happened, on 2026-12-27, when 1799100000000_posting-click-retention.ts
// (ticket 579a412) became the newest migration. That retirement took the
// table's column set and its `surface_not_blank` CHECK down with it, even
// though neither is specific to being "the newest migration" -- they are
// properties of the CURRENT schema, true regardless of which migration is
// newest. This file is their permanent home, so landing migration N+1 can
// never again silently stop exercising them.
//
// NOT re-covered here -- the full list, not a sample, because this ticket
// exists precisely because an earlier "not re-covered" accounting turned
// out to be wrong by omission. Every one of the retired test's original 16
// assertions beyond the rollback is accounted for below, either restored
// in THIS file or already pinned, behaviourally, somewhere else:
//
//   - `application_posting_clicks_identifies_something_check`. Since
//     1799100000000 made `posting_url` NOT NULL, this CHECK's own OR clause
//     ("application_id IS NOT NULL OR posting_url IS NOT NULL") can never
//     fail via ordinary INSERT any more -- posting_url's own NOT NULL
//     constraint is stricter and fires first. It's effectively dead code
//     now (see that migration's header, point 1), so there is nothing live
//     left here to pin. THAT NOT NULL ITSELF IS PINNED, not merely assumed:
//     test/delete-application.test.ts's "a click row that would identify
//     nothing cannot be created, even bypassing the API" asserts the
//     rejection against the live schema this file also uses. If `posting_url`
//     NOT NULL is ever relaxed, that test goes red in the same commit, and
//     `identifies_something_check` becomes reachable again -- at which
//     point IT needs rescuing back into a live test, the same way this
//     ticket just did for `surface_not_blank`.
//   - Both parents' cascade behaviour. `user_id -> users` ON DELETE CASCADE
//     is pinned by test/reset-user.test.ts's catalog-driven foreign-key
//     check (EXPECTED_CASCADE_FOREIGN_KEYS); `application_id -> applications`
//     ON DELETE SET NULL is pinned by the SAME catalog check
//     (EXPECTED_SET_NULL_FOREIGN_KEYS) and exercised end-to-end against the
//     real DELETE route by test/delete-application.test.ts's "posting
//     clicks outlive the application (ticket 579a412)" describe block.
//     Neither of those is a self-retiring migration test, so neither needed
//     rescuing. ONE CAVEAT, worth being honest about rather than presenting
//     as equivalent: reset-user.test.ts's check reads the DECLARED ON
//     DELETE action out of pg_catalog, where the retired test observed an
//     ACTUAL DELETE removing rows. Postgres guarantees the declaration
//     implies the behaviour, and a mutation that broke the declared action
//     was caught loudly when this was checked -- but it is a trade of a
//     live catalog read for a live DELETE, not a strictly stronger
//     replacement.
//   - `clicked_at`'s default, the bigserial `id`'s type, and the
//     stored-row round-trip (what you insert is what comes back) are all
//     asserted together by test/posting-clicks.test.ts's "records a click,
//     capturing the application's job_url ... and answers 201", which
//     checks `body.clickedAt` is a real date, `typeof body.id === "string"`,
//     and the stored row matches exactly.
//   - APPEND-ONLY -- a second click on the same application is a second
//     row, not a conflict -- is pinned by that same file's "APPEND-ONLY:
//     two clicks on the same application are two independent rows, not a
//     conflict".
//   - `application_id`'s nullability (the column accepts NULL and the row
//     survives) is pinned by test/delete-application.test.ts's "posting
//     clicks outlive the application (ticket 579a412)" block, which reads
//     the row back with `application_id` NULL after the SET NULL fires.
//
// Runs against the already-migrated per-run test database, same as
// test/posting-clicks.test.ts and test/db.test.ts -- no throwaway schema,
// no migration replay. The point here is the CURRENT shape, not a
// round-trip.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM application_posting_clicks LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `application-posting-clicks-schema.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "application_posting_clicks"]);
});

afterAll(async () => {
  await closePool();
});

/** A user with one application, in the real (migrated) schema this run uses. */
async function seedUserAndApplication(): Promise<{ userId: string; applicationId: string }> {
  const user = await createUser(`clicks-schema-${randomUUID()}@example.com`);
  const application = await createApplication({
    userId: user.id,
    company: "Acme",
    role: "Engineer",
    jobUrl: "https://example.com/job",
  });
  return { userId: user.id, applicationId: application.id };
}

/**
 * Inserts directly against the table, bypassing PostingClickSurface's
 * closed TypeScript union -- the app can never construct a blank/whitespace
 * `surface` through recordPostingClick, so hitting the DB's own CHECK
 * requires going around it, the same way the now-retired migration test
 * did.
 */
async function insertClick(values: Record<string, unknown>): Promise<void> {
  const columns = Object.keys(values);
  await pool.query(
    `INSERT INTO application_posting_clicks (${columns.join(", ")}) VALUES (${columns
      .map((_, index) => `$${index + 1}`)
      .join(", ")})`,
    columns.map((column) => values[column]),
  );
}

describe("application_posting_clicks column set (forever, not tied to any one migration)", () => {
  it("has exactly these six columns", async () => {
    const result = await pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'application_posting_clicks' ORDER BY column_name",
    );
    expect(result.rows.map((row) => row.column_name)).toEqual([
      "application_id",
      "clicked_at",
      "id",
      "posting_url",
      "surface",
      "user_id",
    ]);
  });
});

describe("application_posting_clicks_surface_not_blank_check (forever, not tied to any one migration)", () => {
  it("rejects an empty surface", async () => {
    const { userId, applicationId } = await seedUserAndApplication();
    await expect(
      insertClick({
        user_id: userId,
        application_id: applicationId,
        posting_url: "https://example.com/job",
        surface: "",
      }),
    ).rejects.toThrow(/application_posting_clicks_surface_not_blank_check/);
  });

  it("rejects a whitespace-only surface", async () => {
    const { userId, applicationId } = await seedUserAndApplication();
    await expect(
      insertClick({
        user_id: userId,
        application_id: applicationId,
        posting_url: "https://example.com/job",
        surface: "   ",
      }),
    ).rejects.toThrow(/application_posting_clicks_surface_not_blank_check/);
  });

  it("rejects a null surface (NOT NULL, a separate rule from the CHECK)", async () => {
    const { userId, applicationId } = await seedUserAndApplication();
    await expect(
      insertClick({
        user_id: userId,
        application_id: applicationId,
        posting_url: "https://example.com/job",
        surface: null,
      }),
    ).rejects.toThrow(/surface/);
  });

  it("accepts any non-blank value -- deliberately unrestricted, see the migration header", async () => {
    const { userId, applicationId } = await seedUserAndApplication();
    await insertClick({
      user_id: userId,
      application_id: applicationId,
      posting_url: "https://example.com/job",
      surface: "a_surface_nobody_has_shipped_yet",
    });
    const stored = await pool.query<{ surface: string }>(
      "SELECT surface FROM application_posting_clicks WHERE user_id = $1",
      [userId],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].surface).toBe("a_surface_nobody_has_shipped_yet");
  });
});
