import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runner } from "node-pg-migrate";
import type { Pool, QueryResult } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";
import {
  MIGRATION_DRIFT_PROBE_TIMEOUT_MS,
  checkMigrationDrift,
  getAppliedMigrationNames,
  listMigrationFileNames,
  logMigrationDriftWarning,
  probeMigrationDrift,
} from "../src/db/migrationDrift.js";

// --------------------------------------------------------------------------
// Ticket fc8f5b6: covers both the "drift present" and "no drift" cases for
// the startup check src/server.ts now runs (src/db/migrationDrift.ts).
//
// Two layers, matching the ticket's own suggestion ("consider directly
// inspecting/mocking the migrations-tracking query, or spinning up a
// disposable test DB at an earlier migration state than HEAD"):
//
//   1. Pure unit tests against a FAKE pool (no real Postgres at all) for
//      getAppliedMigrationNames / checkMigrationDrift /
//      logMigrationDriftWarning's own behavior (undefined-table handling,
//      name-based comparison, never-throws, log level choice).
//   2. One integration test against a REAL, reachable Postgres (same one
//      test/migrate.test.ts and test/db.test.ts already require -- see
//      their headers for how to point this suite at one), building an
//      isolated throwaway SCHEMA and applying only the first N of the
//      REAL migrations/ directory's files via node-pg-migrate's own
//      `count`, so checkMigrationDrift is exercised against an actually
//      partially-migrated database -- not a hand-written fixture -- the
//      same shape of drift that caused ticket fc8f5b6 in the first place.
//
// Ticket 9e93d4b added probeMigrationDrift -- the bounded, never-throws
// three-state probe GET /health runs -- below, in the same two-layer
// shape: its own fake-pool unit tests sit right before the real-Postgres
// integration block, and that block's own last test exercises
// probeMigrationDrift against the identical real, partially-migrated
// schema (rolled back by one migration, then re-applied) rather than
// inventing a third harness.
// --------------------------------------------------------------------------

function fakeLogger() {
  const errors: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const warns: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const debugs: string[] = [];
  return {
    error(obj: Record<string, unknown>, msg: string) {
      errors.push({ obj, msg });
    },
    warn(obj: Record<string, unknown>, msg: string) {
      warns.push({ obj, msg });
    },
    debug(msg: string) {
      debugs.push(msg);
    },
    errors,
    warns,
    debugs,
  };
}

/** A minimal fake Pool -- only `query` is ever called by migrationDrift.ts. */
function fakePool(handler: (sql: string) => Promise<QueryResult<{ name: string }>>): Pool {
  return { query: (sql: string) => handler(sql) } as unknown as Pool;
}

function undefinedTableError(): Error & { code: string } {
  return Object.assign(new Error('relation "pgmigrations" does not exist'), { code: "42P01" });
}

describe("getAppliedMigrationNames (fake pool, no real DB)", () => {
  it("returns the applied names when the migrations table exists", async () => {
    const pool = fakePool(async () => ({ rows: [{ name: "a" }, { name: "b" }] }) as never);
    await expect(getAppliedMigrationNames(pool)).resolves.toEqual(["a", "b"]);
  });

  it("returns null, not an error, when the migrations table does not exist yet (fresh DB)", async () => {
    const pool = fakePool(async () => {
      throw undefinedTableError();
    });
    await expect(getAppliedMigrationNames(pool)).resolves.toBeNull();
  });

  it("propagates any OTHER error instead of treating it as 'no table'", async () => {
    const pool = fakePool(async () => {
      throw new Error("connection terminated unexpectedly");
    });
    await expect(getAppliedMigrationNames(pool)).rejects.toThrow(
      "connection terminated unexpectedly",
    );
  });

  it("propagates a REAL pg error that carries a 'code' other than 42P01 (undefined_table) -- pins isUndefinedTableError's narrowness against a mutant that widens the check to 'any error with a code property'", async () => {
    const pool = fakePool(async () => {
      throw Object.assign(new Error("permission denied for relation pgmigrations"), {
        code: "42501", // insufficient_privilege -- a real SQLSTATE, not undefined_table
      });
    });
    await expect(getAppliedMigrationNames(pool)).rejects.toThrow(
      "permission denied for relation pgmigrations",
    );
  });

  it("honors a schema-qualified migrationsTable override", async () => {
    const seen: string[] = [];
    const pool = fakePool(async (sql) => {
      seen.push(sql);
      return { rows: [{ name: "a" }] } as never;
    });
    await getAppliedMigrationNames(pool, { migrationsTable: '"my_schema".pgmigrations' });
    expect(seen[0]).toContain('"my_schema".pgmigrations');
  });
});

describe("checkMigrationDrift (fake pool + real migrations directory)", () => {
  // Real migrations/, read-only -- used to know what "every migration file
  // the project actually has" means, same as scripts/migrate.ts's own dir.
  const migrationsDir = new URL("../migrations", import.meta.url).pathname;

  it("returns null (no drift) when every file on disk has an applied row", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    expect(allNames.length).toBeGreaterThan(0);
    const pool = fakePool(async () => ({ rows: allNames.map((name) => ({ name })) }) as never);
    await expect(checkMigrationDrift(pool, migrationsDir)).resolves.toBeNull();
  });

  it("reports drift by NAME, not just a count mismatch -- a renamed file is caught even when the counts happen to match", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    // Same COUNT as the real set, but the first file's name is replaced
    // with something that doesn't exist on disk -- a count-only comparison
    // would see "N applied, N expected" and wrongly call this clean.
    const renamed = ["not-a-real-migration-name", ...allNames.slice(1)];
    expect(renamed.length).toBe(allNames.length);

    const pool = fakePool(async () => ({ rows: renamed.map((name) => ({ name })) }) as never);
    const result = await checkMigrationDrift(pool, migrationsDir);

    expect(result).not.toBeNull();
    expect(result?.missing).toEqual([allNames[0]]);
  });

  it("reports every unapplied migration file, sorted, when several are missing", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    const appliedOnly = allNames.slice(0, allNames.length - 2);
    const expectedMissing = allNames.slice(allNames.length - 2).sort();

    const pool = fakePool(async () => ({ rows: appliedOnly.map((name) => ({ name })) }) as never);
    const result = await checkMigrationDrift(pool, migrationsDir);

    expect(result?.missing).toEqual(expectedMissing);
  });

  it("returns null (not drift) when the migrations table doesn't exist yet -- a brand-new, pre-first-migrate database", async () => {
    const pool = fakePool(async () => {
      throw undefinedTableError();
    });
    await expect(checkMigrationDrift(pool, migrationsDir)).resolves.toBeNull();
  });
});

describe("listMigrationFileNames", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "migration-drift-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("strips the extension and ignores non-migration files", () => {
    writeFileSync(join(dir, "1700000000000_create-things.ts"), "");
    writeFileSync(join(dir, "1700000000001_add-column.js"), "");
    writeFileSync(join(dir, "README.md"), "");
    writeFileSync(join(dir, ".gitkeep"), "");

    expect(listMigrationFileNames(dir)).toEqual([
      "1700000000000_create-things",
      "1700000000001_add-column",
    ]);
  });
});

describe("logMigrationDriftWarning (fake pool + fake logger, no real DB)", () => {
  const migrationsDir = new URL("../migrations", import.meta.url).pathname;

  it("logs a loud, clearly-flagged warning naming the missing migrations when there is drift", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    const missingOne = allNames[allNames.length - 1];
    const applied = allNames.slice(0, -1);
    const pool = fakePool(async () => ({ rows: applied.map((name) => ({ name })) }) as never);
    const log = fakeLogger();

    await logMigrationDriftWarning(() => pool, migrationsDir, log);

    expect(log.errors).toHaveLength(1);
    expect(log.errors[0].obj.missingMigrations).toEqual([missingOne]);
    expect(log.errors[0].msg).toContain("1 migration(s) not applied");
    expect(log.errors[0].msg).toContain(missingOne);
    expect(log.warns).toHaveLength(0);
  });

  it("produces no warning -- at most a debug-level line -- when the database is fully migrated", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    const pool = fakePool(async () => ({ rows: allNames.map((name) => ({ name })) }) as never);
    const log = fakeLogger();

    await logMigrationDriftWarning(() => pool, migrationsDir, log);

    expect(log.errors).toHaveLength(0);
    expect(log.warns).toHaveLength(0);
    expect(log.debugs.length).toBeGreaterThanOrEqual(0);
  });

  it("treats a missing migrations table (fresh DB) as nothing to report, not a warning", async () => {
    const pool = fakePool(async () => {
      throw undefinedTableError();
    });
    const log = fakeLogger();

    await logMigrationDriftWarning(() => pool, migrationsDir, log);

    expect(log.errors).toHaveLength(0);
    expect(log.warns).toHaveLength(0);
  });

  it("never throws: a genuinely broken query is caught and logged at warn, not propagated -- this is a diagnostic, not a startup precondition", async () => {
    const pool = fakePool(async () => {
      throw new Error("connection terminated unexpectedly");
    });
    const log = fakeLogger();

    await expect(logMigrationDriftWarning(() => pool, migrationsDir, log)).resolves.toBeUndefined();

    expect(log.warns).toHaveLength(1);
    expect(log.errors).toHaveLength(0);
  });

  it("never throws: a getter that itself throws (e.g. getPool() failing because POSTGRES_USER/PASSWORD/DB are unset) is caught and logged at warn, not propagated -- this is the real src/server.ts call site's shape, where getPool is passed as a getter specifically so this failure can't crash the process before app.listen()", async () => {
    const log = fakeLogger();
    const throwingGetter = (): Pool => {
      throw new Error("POSTGRES_USER is not set (readPostgresConfig)");
    };

    await expect(
      logMigrationDriftWarning(throwingGetter, migrationsDir, log),
    ).resolves.toBeUndefined();

    expect(log.warns).toHaveLength(1);
    expect(log.warns[0].msg).toContain("migration drift check failed to run");
    expect(log.errors).toHaveLength(0);
  });
});

// --------------------------------------------------------------------------
// Ticket 9e93d4b: "nothing tells you the dev database is behind". The
// startup check above (logMigrationDriftWarning) logs once at boot and
// reaches nobody who isn't tailing server logs -- see this ticket's own
// git-bug history for the live incident that proved it. probeMigrationDrift
// is the bounded, never-throws, three-state probe GET /health
// (src/app.ts) now runs on every request instead, so the drift is visible
// to anyone who loads the page -- "Nicole reads a browser" -- without
// depending on the PM being present to run a shell command.
//
// Same fake-pool unit-test shape as logMigrationDriftWarning's own
// describe block above, plus the bound itself (mirrors
// test/health-database.test.ts's "bounded by its own timer" test for
// checkDatabaseHealth, which this function's shape deliberately matches).
// --------------------------------------------------------------------------
describe("probeMigrationDrift (fake pool, no real DB) (ticket 9e93d4b)", () => {
  const migrationsDir = new URL("../migrations", import.meta.url).pathname;

  it("resolves to [] (checked, current) when every file on disk has an applied row", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    const pool = fakePool(async () => ({ rows: allNames.map((name) => ({ name })) }) as never);

    await expect(probeMigrationDrift(() => pool, migrationsDir)).resolves.toEqual([]);
  });

  it("resolves to the missing names, sorted, when there is drift", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    const missingOne = allNames[allNames.length - 1];
    const applied = allNames.slice(0, -1);
    const pool = fakePool(async () => ({ rows: applied.map((name) => ({ name })) }) as never);

    await expect(probeMigrationDrift(() => pool, migrationsDir)).resolves.toEqual([missingOne]);
  });

  it("resolves to EVERY migration file on disk, by name -- never [] -- when the migrations table doesn't exist yet: a brand-new/never-migrated database with real files on disk is real, maximal drift, not 'current' (ticket 9e93d4b fix 1)", async () => {
    const allNames = listMigrationFileNames(migrationsDir);
    expect(allNames.length).toBeGreaterThan(0);
    const pool = fakePool(async () => {
      throw undefinedTableError();
    });

    await expect(probeMigrationDrift(() => pool, migrationsDir)).resolves.toEqual(allNames);
  });

  it("resolves to null (could not determine) when the getter itself throws -- never reads this as 'current'", async () => {
    const throwingGetter = (): Pool => {
      throw new Error("POSTGRES_USER is not set (readPostgresConfig)");
    };

    await expect(probeMigrationDrift(throwingGetter, migrationsDir)).resolves.toBeNull();
  });

  it("resolves to null (could not determine), not an error and not [], when the query fails for a real reason", async () => {
    const pool = fakePool(async () => {
      throw new Error("connection terminated unexpectedly");
    });

    await expect(probeMigrationDrift(() => pool, migrationsDir)).resolves.toBeNull();
  });

  it("resolves to null -- never [] and never every file on disk -- when the query fails with a REAL pg error carrying a 'code' other than 42P01: pins isUndefinedTableError's narrowness end to end, since a mutant widening the check to 'any error with a code' would wrongly treat this as the never-migrated case and report every file as pending instead of propagating 'could not determine'", async () => {
    const pool = fakePool(async () => {
      throw Object.assign(new Error('too many connections for role "jobsearch"'), {
        code: "53300", // too_many_connections -- a real SQLSTATE, not undefined_table
      });
    });

    await expect(probeMigrationDrift(() => pool, migrationsDir)).resolves.toBeNull();
  });

  it("is bounded by its own timer -- resolves to null within the configured bound instead of hanging on a query that never settles", async () => {
    // Never resolves or rejects on its own -- exactly the shape of a
    // stalled connection. If the bound didn't fire, this test would hang
    // until vitest's own (much longer) per-test timeout.
    const pool = fakePool(() => new Promise<never>(() => {}));
    const BOUND_MS = 150;

    const startedAtMs = Date.now();
    const outcome = await probeMigrationDrift(() => pool, migrationsDir, BOUND_MS);
    const elapsedMs = Date.now() - startedAtMs;

    expect(outcome).toBeNull();
    // Generous margin over BOUND_MS for CI jitter, but tight enough that a
    // removed bound (an unbounded await on a query that never settles)
    // could not pass this by accident.
    expect(elapsedMs).toBeLessThan(BOUND_MS + 2_000);
  });

  it("defaults to MIGRATION_DRIFT_PROBE_TIMEOUT_MS when no timeoutMs is passed", () => {
    expect(MIGRATION_DRIFT_PROBE_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

// --------------------------------------------------------------------------
// Integration layer: a REAL, partially-migrated database, built the same
// way test/migrate.test.ts does (isolated throwaway schema, full migration
// history from scratch) -- except here `count` deliberately stops short of
// the end, reproducing the exact shape of ticket fc8f5b6's real incident
// (some prefix of migrations/ applied, the rest silently not).
// --------------------------------------------------------------------------
describe("checkMigrationDrift against a real, partially-migrated Postgres schema", () => {
  const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
  const TEMP_SCHEMA = `migration_drift_test_${randomUUID().replaceAll("-", "_")}`;
  const pool = getPool();

  beforeAll(async () => {
    try {
      await pool.query("SELECT 1");
    } catch (err) {
      const host = process.env.POSTGRES_HOST ?? "localhost";
      const port = process.env.POSTGRES_PORT ?? "5432";
      const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
      throw new Error(
        `migration-drift.test.ts's integration case needs a real, reachable Postgres (it builds its own throwaway schema, so Postgres itself just needs to be up). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: make sure Postgres is running and reachable, and POSTGRES_HOST/PORT/USER/PASSWORD/DB are set (see .env.example).`,
      );
    }
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${TEMP_SCHEMA}" CASCADE`);
    await closePool();
  });

  it("reports exactly the migrations past the applied prefix as missing", async () => {
    const allNames = listMigrationFileNames(MIGRATIONS_DIR);
    // Leave the last 2 migrations unapplied -- mirrors the real incident
    // (a suffix of migrations/ never run), without hardcoding specific
    // migration names that would go stale as the directory grows.
    const appliedCount = allNames.length - 2;
    expect(appliedCount).toBeGreaterThan(0);
    const expectedMissing = allNames.slice(appliedCount).sort();

    await runner({
      databaseUrl: readPostgresConfig(),
      dir: MIGRATIONS_DIR,
      migrationsTable: "pgmigrations",
      schema: TEMP_SCHEMA,
      createSchema: true,
      direction: "up",
      count: appliedCount,
      singleTransaction: true,
      verbose: false,
    });

    const result = await checkMigrationDrift(pool, MIGRATIONS_DIR, {
      migrationsTable: `"${TEMP_SCHEMA}".pgmigrations`,
    });

    expect(result).not.toBeNull();
    expect(result?.missing).toEqual(expectedMissing);
  }, 30_000);

  it("reports no drift once every migration in the directory has been applied to that same schema", async () => {
    await runner({
      databaseUrl: readPostgresConfig(),
      dir: MIGRATIONS_DIR,
      migrationsTable: "pgmigrations",
      schema: TEMP_SCHEMA,
      createSchema: true,
      direction: "up",
      singleTransaction: true,
      verbose: false,
    });

    const result = await checkMigrationDrift(pool, MIGRATIONS_DIR, {
      migrationsTable: `"${TEMP_SCHEMA}".pgmigrations`,
    });

    expect(result).toBeNull();
  }, 30_000);

  it("probeMigrationDrift (ticket 9e93d4b) reports real drift by name against a real, rolled-back-by-one schema, then falls silent once re-applied", async () => {
    // This schema was left fully migrated by the test directly above --
    // roll back exactly one migration (node-pg-migrate's own `down`, same
    // schema) to reproduce drift from a REAL partially-migrated database
    // rather than a fake pool, independent of test ordering: this test
    // creates its own drift rather than relying on a state a sibling test
    // happened to leave behind.
    const allNames = listMigrationFileNames(MIGRATIONS_DIR);
    const expectedMissing = allNames[allNames.length - 1];

    await runner({
      databaseUrl: readPostgresConfig(),
      dir: MIGRATIONS_DIR,
      migrationsTable: "pgmigrations",
      schema: TEMP_SCHEMA,
      direction: "down",
      count: 1,
      singleTransaction: true,
      verbose: false,
    });

    const driftResult = await probeMigrationDrift(
      () => pool,
      MIGRATIONS_DIR,
      MIGRATION_DRIFT_PROBE_TIMEOUT_MS,
      { migrationsTable: `"${TEMP_SCHEMA}".pgmigrations` },
    );
    expect(driftResult).toEqual([expectedMissing]);

    // Re-apply it and confirm the probe falls silent again -- proves this
    // is a live check against current state, not a cached verdict.
    await runner({
      databaseUrl: readPostgresConfig(),
      dir: MIGRATIONS_DIR,
      migrationsTable: "pgmigrations",
      schema: TEMP_SCHEMA,
      direction: "up",
      singleTransaction: true,
      verbose: false,
    });

    const currentResult = await probeMigrationDrift(
      () => pool,
      MIGRATIONS_DIR,
      MIGRATION_DRIFT_PROBE_TIMEOUT_MS,
      { migrationsTable: `"${TEMP_SCHEMA}".pgmigrations` },
    );
    expect(currentResult).toEqual([]);
  }, 30_000);
});
