import { readdirSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { parsePerRunDatabaseName } from "./helpers/per-run-test-database.js";
import { assertDisposableTestDatabase } from "./helpers/test-db-guard.js";
import { KEEP_PER_RUN_DATABASE_ENV, PER_RUN_DATABASE_ENV } from "./setup/per-run-database.js";

// --------------------------------------------------------------------------
// Ticket fcfd39a. per-run-test-database.test.ts covers the naming and
// sweeping DECISIONS without a Postgres; this file covers the one thing
// those cannot, which is whether the isolation actually took EFFECT.
//
// It exists because of a specific hole found by mutation-testing this
// change. Delete the `process.env.POSTGRES_DB = name` line from
// test/setup/per-run-database.ts and the harness still creates a database,
// still migrates it, still drops it, and reports every bit of that
// correctly -- while all 2000 tests quietly run against the shared
// `jobsearch_test` exactly as they did before the ticket. Nothing in the
// suite failed. The whole fix would have been inert and every signal would
// have said it was working, which is the same shape of lie the ticket is
// about: a suite that passes without proving what it claims to prove.
//
// So these assert the effect from inside a test worker -- the only place
// that can see where the tests are really connected.
//
// WHAT GATES THE SKIP, AND WHY IT IS NOT "did we get a per-run database".
// `pnpm --filter @friendly-job-finder/api test` with no POSTGRES_* at all is
// a supported way to run the ~40 files that need no Postgres, and
// globalSetup deliberately does nothing in that case, so these have to skip
// somewhere. The obvious gate -- skip unless PER_RUN_TEST_DATABASE is set --
// is a trap, and mutation testing found it: make shouldIsolate() return
// false unconditionally and the feature becomes a complete no-op, every
// assertion here skips because its own gate is unset, and the suite reports
// green while running against the shared database exactly as it did before
// this ticket. A test that disables itself using the thing it is testing
// cannot fail.
//
// So the gate is computed independently, from the SAME condition
// globalSetup uses: if the dc5fe83 guard would accept this environment,
// then isolation was supposed to happen, and its absence is a failure
// rather than a reason to skip.
// --------------------------------------------------------------------------

/** True when globalSetup was obliged to give this run its own database. */
const shouldBeIsolated = (() => {
  try {
    assertDisposableTestDatabase(process.env);
    return true;
  } catch {
    return false;
  }
})();

const perRunDatabase = process.env[PER_RUN_DATABASE_ENV];

describe("per-run test database", () => {
  afterAll(async () => {
    await closePool();
  });

  it.skipIf(!shouldBeIsolated)("exists at all when the guard would allow a truncate", () => {
    // The assertion that makes every skip below honest.
    expect(
      perRunDatabase,
      `${PER_RUN_DATABASE_ENV} is unset even though POSTGRES_DB is ${process.env.POSTGRES_DB} -- globalSetup did not isolate this run`,
    ).toBeTruthy();
  });

  it.skipIf(!shouldBeIsolated)("is what POSTGRES_DB points the whole process at", () => {
    expect(process.env.POSTGRES_DB).toBe(perRunDatabase);
  });

  it.skipIf(!shouldBeIsolated)("is a name this harness generated, not one it found", () => {
    // Guards against a future "optimization" that reuses a shared or
    // hand-made database and keeps the rest of the machinery: the sweeper
    // identifies its own property by this same parse, so a name that fails
    // it is also a name nothing will ever clean up.
    expect(parsePerRunDatabaseName(perRunDatabase as string)).not.toBeNull();
    expect(perRunDatabase).toMatch(/_test$/);
  });

  it.skipIf(!shouldBeIsolated)(
    "is the database this process's queries actually reach",
    async () => {
      // The assertion that would have caught the inert-fix mutant. Reading
      // the server's own answer, through the same pool src/db/queries.ts
      // uses -- not re-deriving the name from the environment it was just
      // read out of.
      const result = await getPool().query<{ current_database: string }>(
        "SELECT current_database()",
      );
      expect(result.rows[0]?.current_database).toBe(perRunDatabase);
      expect(result.rows[0]?.current_database).not.toBe("jobsearch_test");
      expect(result.rows[0]?.current_database).not.toBe("jobsearch");
    },
  );

  it.skipIf(!shouldBeIsolated)("was migrated, not merely created", async () => {
    // The c0f9f3f reviewer's prediction, asserted rather than assumed:
    // isolation without migration just trades deadlocks for "relation
    // does not exist" on every fresh database. Without this, forgetting to
    // migrate would surface as hundreds of unrelated-looking failures in
    // other files instead of one sentence naming the cause.
    const migrationFiles = readdirSync(new URL("../migrations", import.meta.url).pathname)
      .filter((name) => /^\d+_.+\.ts$/.test(name))
      .map((name) => name.replace(/\.ts$/, ""))
      .sort();
    const applied = await getPool().query<{ name: string }>("SELECT name FROM pgmigrations");
    expect([...applied.rows.map((row) => row.name)].sort()).toEqual(migrationFiles);
  });

  it("names the keep-it-around escape hatch README.md documents", () => {
    // Deliberately not conditional: this pins a documented name, and the
    // README's housekeeping snippet is wrong the moment it changes.
    // Teardown's own DROP is not asserted here -- a test file cannot
    // observe its own run's teardown -- it is verified by the absence of
    // leftover `vt_*_test` databases after a run.
    expect(KEEP_PER_RUN_DATABASE_ENV).toBe("KEEP_TEST_DATABASE");
  });
});
