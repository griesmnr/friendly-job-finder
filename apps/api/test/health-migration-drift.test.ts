import { randomUUID } from "node:crypto";
import { runner } from "node-pg-migrate";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { closePool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";
import { listMigrationFileNames } from "../src/db/migrationDrift.js";
import { derivePerRunDatabaseName } from "./helpers/per-run-test-database.js";

// --------------------------------------------------------------------------
// Ticket 9e93d4b: "nothing tells you the dev database is behind" -- a
// migration can merge, every gate can pass, and the running app is still
// broken, because nothing ever told anyone the database needed it. The
// startup log (src/db/migrationDrift.ts's logMigrationDriftWarning, ticket
// fc8f5b6) already existed and, per this ticket's own git-bug history,
// "reached nobody" the one time it mattered live.
//
// This file proves the chosen mechanism -- GET /health reporting a new
// `migrationDrift` field -- end to end, through the REAL route
// (src/app.ts), against REAL Postgres databases, never a stub:
//
//   1. The database this whole suite already runs against (the per-run
//      database test/setup/per-run-database.ts built and fully migrated
//      for this run) -- proves the SILENT case: current, no alarm.
//   2. A throwaway database THIS FILE creates and migrates to exactly one
//      short of the newest file -- proves the NAMING case: drift present,
//      reported by name, without ever touching the shared per-run
//      database's own bookkeeping (see test/migration-drift.test.ts's
//      integration layer for why a throwaway SCHEMA is the established
//      pattern for "real but isolated"; this uses a throwaway DATABASE
//      instead because GET /health always queries the unqualified
//      `pgmigrations` in whatever database POSTGRES_DB names, with no
//      schema-override seam -- and must not have one, since adding one
//      would be a route neither the dev server nor a human ever has a
//      reason to call without the real default schema).
//   3. A real closed port (test/health-database.test.ts's own pattern) --
//      proves the UNREACHABLE case: migrationDrift is null, never [],
//      because reporting "[]" there would be reporting "current" about a
//      database this process never managed to look at.
//
// Dropped (not just truncated) in afterAll, and never the real `jobsearch`
// database at any point -- this file only ever touches `postgres-test` /
// the per-run `..._test` database already required by test-db-guard.ts.
// --------------------------------------------------------------------------

const POSTGRES_ENV_KEYS = [
  "POSTGRES_HOST",
  "POSTGRES_PORT",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DB",
] as const;

/** Snapshot at module load -- after globalSetup has pointed POSTGRES_* at this run's own disposable database. Restoring to THIS (not .env.example's defaults) is what keeps this file's env mutations from leaking into whatever test file runs next -- same pattern as test/health-database.test.ts. */
const ORIGINAL_POSTGRES_ENV: Record<string, string | undefined> = Object.fromEntries(
  POSTGRES_ENV_KEYS.map((key) => [key, process.env[key]]),
);

function restorePostgresEnv(): void {
  for (const key of POSTGRES_ENV_KEYS) {
    const value = ORIGINAL_POSTGRES_ENV[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

/**
 * `readPostgresConfig()` sets neither `connectionTimeoutMillis` nor
 * `query_timeout` -- unlike src/db/client.ts's `getPool()`, which sets
 * both. This file's two admin `Client`s (below) use `readPostgresConfig()`
 * directly, so without an explicit override their `connect()` has NO
 * bound at all and is at the mercy of whatever vitest hook timeout happens
 * to be wrapping it. Measured under eight concurrent vitest processes on
 * this machine: the `afterAll` hook (DROP DATABASE) timed out at 30000ms
 * with no pg error at all -- a hang, not a failure -- while the identical
 * file in isolation passed in under two seconds. Bounding the connect
 * phase turns that silent hang into a clear, fast pg connection error
 * instead, well inside vitest's own hook timeout. Deliberately a SEPARATE,
 * shorter bound from `getPool()`'s own `POSTGRES_CONNECT_TIMEOUT_MS`
 * (src/db/client.ts) -- this is a disposable-admin-connection-for-a-test
 * concern, not the application's real connection pool, and does not need
 * that constant's production-sized budget.
 *
 * Ticket b07880c: bounding `connect()` alone was incomplete. The admin
 * `query()` calls (CREATE DATABASE / DROP DATABASE ... WITH FORCE) had no
 * `query_timeout`, so a connect that succeeds and then blocks on a
 * saturated cluster is a DIFFERENT hang than a connect that never
 * completes -- and node-pg-migrate's `runner()` builds its OWN `Client`
 * from the plain object handed to `databaseUrl` (see dist/bundle's
 * `db()`: `new pg.Client(connection)`), so it was exactly as unbounded as
 * the admin clients were before this ticket, on the single longest step
 * in the file (51 migrations). `query_timeout` is a per-query bound, not
 * a total-runtime one, so `MIGRATION_CLIENT_QUERY_TIMEOUT_MS` only needs
 * to cover one migration statement at a time, not all 51 together.
 */
const ADMIN_CLIENT_CONNECT_TIMEOUT_MS = 10_000;
/** Bounds the admin `query()` calls themselves (CREATE/DROP DATABASE) --
 * see the ticket b07880c note above: a connect can succeed and the query
 * still hang on a saturated cluster, and `connectionTimeoutMillis` alone
 * does not cover that. */
const ADMIN_CLIENT_QUERY_TIMEOUT_MS = 10_000;
/** Bounds `runner()`'s own internal `Client`'s `connect()` -- same
 * reasoning and same value as `ADMIN_CLIENT_CONNECT_TIMEOUT_MS`, kept as a
 * separate constant because the two clients serve different purposes and
 * ticket b07880c's review asked for "the same" bound, not the same
 * constant reused by coincidence. */
const MIGRATION_CLIENT_CONNECT_TIMEOUT_MS = 10_000;
/** Bounds each individual migration statement `runner()` issues. Wider
 * than `ADMIN_CLIENT_QUERY_TIMEOUT_MS` because a migration can run a real
 * DDL/backfill statement, not just CREATE/DROP DATABASE -- but this is
 * still a PER-QUERY bound (pg's `query_timeout` resets on every query, it
 * does not accumulate across the 51 migrations applied in one
 * `singleTransaction` run), so it does not need to cover the whole phase
 * at once the way the `beforeAll` hook timeout below does. */
const MIGRATION_CLIENT_QUERY_TIMEOUT_MS = 20_000;

describe("GET /health migrationDrift against the suite's own (fully current) database (ticket 9e93d4b)", () => {
  it("reports [] -- checked, nothing to name -- when the database is fully migrated", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ok", database: "ok", migrationDrift: [] });
    await app.close();
  });
});

describe("GET /health migrationDrift against a real database left one migration short (ticket 9e93d4b)", () => {
  const MIGRATIONS_DIR = new URL("../migrations", import.meta.url).pathname;
  // Named in the SAME shape test/setup/per-run-database.ts's own per-run
  // databases use (vt_<worktree>_p<pid>_t<time36>_r<random>_test), derived
  // through that module's own naming helper rather than hand-rolled, so
  // this throwaway is automatically collected by the existing sweeper
  // (parsePerRunDatabaseName/isSweepableDatabase, both keyed on this exact
  // shape) if an interrupted run skips this file's own afterAll DROP --
  // which the sweeper's own doc comment calls the common case, not the
  // rare one. The old `migration_drift_http_<uuid>` name matched none of
  // that: the sweeper's LIKE 'vt\_%' never selected it as a candidate, so
  // an abandoned one leaked forever instead of being swept after two hours
  // (see per-run-test-database.ts and this file's own git-bug history).
  const THROWAWAY_DB = derivePerRunDatabaseName({
    worktreeDirectoryName: "9e93d4bhttp",
    pid: process.pid,
    nowMs: Date.now(),
    randomToken: randomUUID().replaceAll("-", "").slice(0, 6),
  });
  const allNames = listMigrationFileNames(MIGRATIONS_DIR);
  const appliedCount = allNames.length - 1;
  const expectedMissing = allNames[allNames.length - 1];

  beforeAll(async () => {
    expect(appliedCount).toBeGreaterThan(0);

    // Connects to the already-configured per-run test database (an
    // existing, reachable database is required to issue CREATE DATABASE
    // at all) purely as an admin connection -- nothing is read or written
    // in it. Bounded on both connect AND query (see the constants' own
    // doc comments above) so a contended machine produces a fast, named
    // pg error instead of hanging until vitest's own hook timeout fires.
    // `connect()` is inside the `try` (ticket b07880c review nit) so a
    // connect failure still reaches `finally` -- `admin.end()` is safe to
    // call on a client that never connected.
    const admin = new Client({
      ...readPostgresConfig(),
      connectionTimeoutMillis: ADMIN_CLIENT_CONNECT_TIMEOUT_MS,
      query_timeout: ADMIN_CLIENT_QUERY_TIMEOUT_MS,
    });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${THROWAWAY_DB}"`);
    } finally {
      await admin.end();
    }

    // node-pg-migrate builds its OWN Client from this object (ticket
    // b07880c) -- bounded the same way as the admin client above, so an
    // unroutable/saturated cluster fails this, the longest step in the
    // file (51 migrations), with a named pg error well inside the 30s
    // hook timeout rather than exhausting it silently.
    await runner({
      databaseUrl: {
        ...readPostgresConfig(),
        database: THROWAWAY_DB,
        connectionTimeoutMillis: MIGRATION_CLIENT_CONNECT_TIMEOUT_MS,
        query_timeout: MIGRATION_CLIENT_QUERY_TIMEOUT_MS,
      },
      dir: MIGRATIONS_DIR,
      migrationsTable: "pgmigrations",
      direction: "up",
      count: appliedCount,
      singleTransaction: true,
      verbose: false,
    });
  }, 30_000);

  beforeEach(async () => {
    // getPool() (src/db/client.ts) caches its Pool process-wide, built
    // from whatever POSTGRES_* env was ambient on its FIRST call --
    // including one left over from a completely different describe block
    // that built an app and injected a request before this file ever
    // touched POSTGRES_DB. Closing it here, before each test in this
    // describe sets POSTGRES_DB to THROWAWAY_DB, guarantees the next
    // getPool() call rebuilds against the env this test actually set,
    // instead of silently reusing a stale connection to the wrong
    // database -- which is exactly what happened the first time this test
    // was written without this hook (migrationDrift came back [] against
    // the suite's ALREADY-current per-run database, not this throwaway
    // one).
    await closePool();
  });

  afterEach(async () => {
    await closePool();
    restorePostgresEnv();
  });

  afterAll(async () => {
    const admin = new Client({
      ...readPostgresConfig(),
      connectionTimeoutMillis: ADMIN_CLIENT_CONNECT_TIMEOUT_MS,
      query_timeout: ADMIN_CLIENT_QUERY_TIMEOUT_MS,
    });
    try {
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS "${THROWAWAY_DB}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 30_000);

  it("names the one migration this real database is missing", async () => {
    process.env.POSTGRES_DB = THROWAWAY_DB;
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/health" });

    // Still 200/"ok" -- drift must never flip status/503 (see this
    // ticket's own comment in src/app.ts's HealthResponse and
    // src/health/db-check.ts's header for why reachability and drift stay
    // separate conditions).
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ok",
      database: "ok",
      migrationDrift: [expectedMissing],
    });
    await app.close();
  });

  it(
    "falls silent -- [] -- once the same real database is brought fully current",
    async () => {
      // Ticket b07880c: this runner() call previously ran under vitest's
      // DEFAULT 5s test timeout, not the 30s hook timeout used above --
      // `it`'s own 3rd-arg timeout is what actually applies here, unlike
      // `vi.setConfig`, which `35b79cd`'s sibling measured to be a no-op
      // once collection has already fixed a test's timeout.
      await runner({
        databaseUrl: {
          ...readPostgresConfig(),
          database: THROWAWAY_DB,
          connectionTimeoutMillis: MIGRATION_CLIENT_CONNECT_TIMEOUT_MS,
          query_timeout: MIGRATION_CLIENT_QUERY_TIMEOUT_MS,
        },
        dir: MIGRATIONS_DIR,
        migrationsTable: "pgmigrations",
        direction: "up",
        singleTransaction: true,
        verbose: false,
      });

      process.env.POSTGRES_DB = THROWAWAY_DB;
      const app = buildApp({ logger: false });

      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: "ok", database: "ok", migrationDrift: [] });
      await app.close();
    },
    30_000,
  );
});

describe("GET /health migrationDrift when the database cannot be reached at all (ticket 9e93d4b)", () => {
  afterEach(async () => {
    await closePool();
    restorePostgresEnv();
  });

  it("reports null -- could not determine -- never [], against a real closed port", async () => {
    // Same "allocate and immediately close" dead-port technique as
    // test/health-database.test.ts's own unreachable-database tests: a
    // real ECONNREFUSED, not a stub.
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const deadPort = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    process.env.POSTGRES_HOST = "127.0.0.1";
    process.env.POSTGRES_PORT = String(deadPort);
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: "degraded",
      database: "unreachable",
      migrationDrift: null,
    });
    await app.close();
  });

  it("reports null -- never [] -- with POSTGRES_* entirely unset, and does not hard-refuse to start", async () => {
    for (const key of POSTGRES_ENV_KEYS) {
      delete process.env[key];
    }

    // buildApp() / app.inject() completing at all (not throwing, not
    // hanging) IS the "must not become a hard startup failure" assertion:
    // src/db/client.ts's getPool() throws synchronously with POSTGRES_*
    // unset, and both probeHealthDatabase and probeMigrationDrift must
    // catch that rather than letting it escape the route handler.
    const app = buildApp({ logger: false });
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: "degraded",
      database: "unreachable",
      migrationDrift: null,
    });
    await app.close();
  });
});
