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
 *
 * On the error shape: a QUERY that hits `query_timeout` rejects with a
 * plain `Error` ("Query read timeout") whose stack names this file's own
 * calling line -- diagnosable, but not a pg `DatabaseError` and carries no
 * SQLSTATE. A CONNECT that hits `connectionTimeoutMillis` rejects with no
 * userland stack frame at all, only `pg/lib/client.js` and timer
 * internals -- diagnosable by its message and by which bound fired, not by
 * a line in this file. Measured by `opus`'s review of this ticket's first
 * pass, which also found the review-fix's own comments overclaiming "a
 * named pg error" for both paths; corrected here.
 *
 * On the SIZE of the query bound, and on what quantity it actually bounds
 * (corrected twice by `opus`'s review of this ticket -- read this before
 * touching either admin query constant again): `query_timeout` is a
 * CLIENT-LOCAL `setTimeout` (pg's `lib/client.js:706`), so it measures
 * CLIENT-OBSERVED elapsed time, not server-side query latency. Those are
 * NOT the same quantity: a DROP costing the server only 62ms, issued with
 * `query_timeout: 3000` and then followed by 6s of synchronous event-loop
 * blocking on the SAME process, still rejects at 6,000ms with "Query read
 * timeout" -- the bound fires on the client's own starvation, not on the
 * server being slow. So the right mental model for this bound is "server
 * latency PLUS however long this vitest worker's event loop was starved
 * before it got to check", not "how slow can the DROP itself be".
 *
 * The first review pass measured 96 samples under 12-way concurrent
 * create+migrate+drop churn and found `DROP DATABASE ... WITH (FORCE)`'s
 * worst SERVER-side cost at 6,641ms (driven by checkpoint/fsync pressure,
 * not lock waiting -- ruled out directly: FORCE-drop against an idle held
 * connection took 114ms, a busy one 145ms, none 15ms), and set this bound
 * to 25_000 as "~3.8x" that figure. **That margin was computed over the
 * wrong quantity.** A second review pass's full-suite run hit the 25s
 * bound on a plain, uncontended-at-launch run -- one red in four branch
 * runs, `Query read timeout` at this file's own DROP line, every other
 * test green -- which falsifies 6,641ms as a usable worst case: on this
 * machine, event-loop starvation from OTHER agents' concurrent `apps/api`
 * suites adds client-observed time this bound must also cover, and there
 * is no known ceiling on that addend.
 *
 * What pins the NUMBER, then, is not "comfortable margin over a measured
 * worst case" (no such worst case is known to exist) but a comparison
 * against what `main` already tolerates: `main`'s DROP has NO
 * `query_timeout` at all, so its only bound is the `afterAll` hook's own
 * 30_000ms -- an effective ~30s tolerance today. Any `query_timeout` value
 * below that number makes this branch strictly WORSE than `main` on the
 * one step that empirically blows up, which cannot be justified by "it
 * fails with a better message" -- a tighter red is still a new red `main`
 * does not have. `ADMIN_CLIENT_DROP_QUERY_TIMEOUT_MS` is therefore set
 * ABOVE `main`'s effective tolerance, not at a multiple of a server-only
 * measurement; see that constant's own comment for the value and margin.
 * `ADMIN_CLIENT_DROP_QUERY_TIMEOUT_MS` is deliberately separate from the
 * CREATE bound (whose own measured worst, 517ms, needed no change) so
 * raising it does not also loosen `beforeAll`'s worst-case sum (see that
 * hook's own comment for the arithmetic).
 *
 * This does NOT make the red rare -- no finite bound can, for the same
 * reason the margin above cannot be computed from a worst case: any
 * bound still fails on some amount of event-loop starvation, same as
 * `main`'s unbounded hook still fails at 30s. Making a slow-but-correct
 * DROP stop being a suite-failing red at all (log and swallow it, relying
 * on `9e93d4b`'s sweeper to collect the throwaway database within two
 * hours either way) is ticket 73ab98b, deliberately out of scope here.
 * This ticket's job is only to stop being tighter than `main`.
 */
const ADMIN_CLIENT_CONNECT_TIMEOUT_MS = 10_000;
/** Bounds the `CREATE DATABASE` query in `beforeAll`. Measured worst
 * SERVER-side case under 12-way DDL churn: 517ms (19x margin at this
 * bound even before accounting for event-loop starvation, which the
 * `DROP` constant's own comment explains is the quantity that actually
 * matters) -- kept tight deliberately, see `beforeAll`'s own comment for
 * why its worst-case SUM needs every constituent bound to stay small. */
const ADMIN_CLIENT_CREATE_QUERY_TIMEOUT_MS = 10_000;
/** Bounds the `DROP DATABASE ... WITH (FORCE)` query in `afterAll`. Raised
 * from 10_000 to 25_000 by the first `opus` review of this ticket, then to
 * 35_000 by the second, after 25_000 reddened a real full-suite run (one
 * of four) with zero measured server-side cause -- see the doc comment
 * above for why "margin over a server-latency measurement" was the wrong
 * basis for this number. 35_000 is chosen to clear `main`'s own effective
 * ~30s tolerance (an unbounded DROP inside `main`'s 30_000ms hook) with
 * 5s to spare, which is the property this bound actually needs: not a
 * multiple of a worst case that keeps moving, but strictly more
 * forgiving than what it replaces. Sits inside `afterAll`'s own (also
 * widened) hook timeout -- see that hook's comment for the sum. */
const ADMIN_CLIENT_DROP_QUERY_TIMEOUT_MS = 35_000;
/** Bounds `runner()`'s own internal `Client`'s `connect()` -- same
 * reasoning and same value as `ADMIN_CLIENT_CONNECT_TIMEOUT_MS`, kept as a
 * separate constant because the two clients serve different purposes and
 * ticket b07880c's review asked for "the same" bound, not the same
 * constant reused by coincidence. */
const MIGRATION_CLIENT_CONNECT_TIMEOUT_MS = 10_000;
/** Bounds each individual migration statement `runner()` issues. Wider
 * than the admin query bounds because a migration can run a real
 * DDL/backfill statement, not just CREATE/DROP DATABASE -- but this is
 * still a PER-QUERY bound (pg's `query_timeout` resets on every query, it
 * does not accumulate): A SINGLE hanging query rejects the whole
 * `runner()` call at this bound, it does not wait for this bound 51 times
 * over. Measured worst case for the ENTIRE 51-migration run completing
 * LEGITIMATELY under 12-way churn: 2,252ms, so a run that finishes
 * (rather than hangs on one query) leaves this bound more than 9x of
 * margin.
 *
 * **This bound does NOT cap the migration phase as a whole.** The second
 * `opus` review patched `Client.prototype.query` and found `runner()`
 * actually issues 231 query calls for this migration set, not 51 and not
 * 1 -- so the phase's true worst case, if queries hung one after another
 * rather than all succeeding, is 231 x this bound (~4,620s), not this
 * bound once. The `beforeAll`/`it` comments below that cite this constant
 * are computing "worst case for a SINGLE hung query", which is the
 * failure mode this ticket is actually about (one stuck statement), not a
 * bound on the phase's total duration. Only a total deadline or pg's
 * `statement_timeout` could bound the whole phase, and this ticket
 * deliberately does not add either -- that is a different change. */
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

  // Hook timeout, widened from 30_000 by `opus`'s review of this ticket.
  // WORST CASE FOR A SINGLE HUNG QUERY if every bounded step below
  // independently hung to its own limit before finally resolving (the
  // failure-mode arithmetic the review asked for, not the happy-path
  // runtime): admin connect (ADMIN_CLIENT_CONNECT_TIMEOUT_MS, 10s) +
  // admin CREATE query (ADMIN_CLIENT_CREATE_QUERY_TIMEOUT_MS, 10s) +
  // runner connect (MIGRATION_CLIENT_CONNECT_TIMEOUT_MS, 10s) + ONE
  // hanging migration query (MIGRATION_CLIENT_QUERY_TIMEOUT_MS, 20s) =
  // 50s. At the OLD 30_000 hook timeout that sum exceeds the hook itself,
  // so a genuine worst-case hang could still surface as a bare "Hook
  // timed out in 30000ms" with no named error underneath it -- the exact
  // failure mode this ticket exists to remove, reintroduced by an
  // unchecked sum. 60_000 sits 10s above the 50s worst case.
  //
  // NOT covered by this sum, or by any bound in this file (`opus`'s second
  // review, by patching `Client.prototype.query`): `runner()` actually
  // issues 231 query calls for this migration set, not the "51
  // migrations" this file's other comments count in files -- so if
  // queries hung one after another rather than all succeeding, the
  // phase's true ceiling is 231 x 20s, far past this hook. This sum is a
  // single-hung-query bound, not a phase-total bound; only a total
  // deadline or `statement_timeout` could give the phase one, and this
  // ticket deliberately does not add either.
  beforeAll(async () => {
    expect(appliedCount).toBeGreaterThan(0);

    // Connects to the already-configured per-run test database (an
    // existing, reachable database is required to issue CREATE DATABASE
    // at all) purely as an admin connection -- nothing is read or written
    // in it. Bounded on both connect AND query (see the constants' own
    // doc comments above): a query timeout is a plain Error whose stack
    // names this file's calling line; a connect timeout has no userland
    // frame at all. Either way it surfaces well before vitest's own hook
    // timeout, instead of hanging silently. `connect()` is inside the
    // `try` (ticket b07880c review nit) so a connect failure still reaches
    // `finally` -- `admin.end()` is safe to call on a client that never
    // connected.
    const admin = new Client({
      ...readPostgresConfig(),
      connectionTimeoutMillis: ADMIN_CLIENT_CONNECT_TIMEOUT_MS,
      query_timeout: ADMIN_CLIENT_CREATE_QUERY_TIMEOUT_MS,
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
    // file (51 migrations), with a fast, named error (query path names
    // the line; connect path does not) well inside the hook timeout
    // rather than exhausting it silently.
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
  }, 60_000);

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

  // Hook timeout, widened from 30_000, then from 40_000, across TWO
  // `opus` review passes on this ticket. WORST CASE FOR A SINGLE HUNG
  // QUERY: admin connect (ADMIN_CLIENT_CONNECT_TIMEOUT_MS, 10s) + the
  // DROP query (ADMIN_CLIENT_DROP_QUERY_TIMEOUT_MS, 35s) = 45s. 50_000
  // sits 5s above that sum -- the same margin the previous pass used,
  // kept rather than widened further because nothing about this hook's
  // OWN nesting changed; only the query bound it contains did (see that
  // constant's comment for why).
  afterAll(async () => {
    const admin = new Client({
      ...readPostgresConfig(),
      connectionTimeoutMillis: ADMIN_CLIENT_CONNECT_TIMEOUT_MS,
      query_timeout: ADMIN_CLIENT_DROP_QUERY_TIMEOUT_MS,
    });
    try {
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS "${THROWAWAY_DB}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 50_000);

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

  it("falls silent -- [] -- once the same real database is brought fully current", async () => {
    // Ticket b07880c: this runner() call previously ran under vitest's
    // DEFAULT 5s test timeout, not the 30s hook timeout used above --
    // `it`'s own 3rd-arg timeout is what actually applies here, unlike
    // `vi.setConfig`, which `35b79cd`'s sibling measured to be a no-op
    // once collection has already fixed a test's timeout.
    //
    // WORST CASE FOR A SINGLE HUNG QUERY, for the 3rd-arg timeout below
    // (`opus`'s first review): runner connect
    // (MIGRATION_CLIENT_CONNECT_TIMEOUT_MS, 10s) + ONE hanging migration
    // query (MIGRATION_CLIENT_QUERY_TIMEOUT_MS, 20s) = 30s, consumed
    // before `buildApp`/`app.inject` even run. The original 30_000 left
    // zero room for them in that case; 40_000 leaves 10s -- confirmed
    // sound by the second review (both route probes race explicit 2s
    // timers, so `inject` is itself bounded at ~4s).
    //
    // This is a single-hung-query bound, not a bound on the migration
    // phase as a whole -- `opus`'s second review found `runner()` issues
    // 231 query calls here, not 1, so if queries hung one after another
    // the true ceiling is 231x this bound. See
    // MIGRATION_CLIENT_QUERY_TIMEOUT_MS's own comment; this ticket
    // deliberately does not add a phase-total deadline.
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
  }, 40_000);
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
