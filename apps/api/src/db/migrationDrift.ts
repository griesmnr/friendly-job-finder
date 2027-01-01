import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

// --------------------------------------------------------------------------
// Ticket fc8f5b6: the real dev database silently sat 6 migrations behind
// for as long as it took someone to notice a 500 in production-like use
// (every disposable test cluster had them applied, via migrate:up in each
// ticket's own test setup, but nobody had an explicit trigger to run
// migrate:up against the ONE database Nicole actually uses after a
// migration-adding ticket merged). This module makes that drift visible at
// startup without being able to take the server down over it: see
// src/server.ts for how it's wired in, and that file's own comment for why
// the "loud-log-and-continue, never hard-refuse" decision (recorded on the
// ticket, agreed with Nicole 2026-12-08) is the right call here -- a hard
// refuse would turn "forgot to run migrate:up" into an outage instead of a
// visible, actionable warning.
//
// Reuses the SAME bookkeeping scripts/migrate.ts already relies on
// (node-pg-migrate's own `pgmigrations` tracking table, one row per applied
// migration, keyed by file name minus extension) rather than inventing a
// second way to decide what "applied" means.
// --------------------------------------------------------------------------

/** Matches the migration file naming scripts/migrate.ts's directory uses: a numeric timestamp, an underscore, then a name. */
const MIGRATION_FILE_PATTERN = /^\d+_.+\.(ts|js)$/;

/** Same default node-pg-migrate itself uses, and the one scripts/migrate.ts passes explicitly. */
export const DEFAULT_MIGRATIONS_TABLE = "pgmigrations";

/**
 * The real apps/api/migrations/ directory, computed once here (relative to
 * THIS file's own location: src/db/migrationDrift.ts -> ../../migrations)
 * so every caller that needs "the migrations directory this running process
 * ships with" -- src/server.ts's startup check and src/app.ts's GET /health
 * check (ticket 9e93d4b) -- uses the identical path instead of each
 * computing its own relative URL and risking the two silently diverging if
 * this file or either caller ever moves.
 */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

/** Postgres error code for "relation does not exist" (undefined_table). */
const UNDEFINED_TABLE_ERROR_CODE = "42P01";

export interface MigrationDriftResult {
  /** Migration file names (no extension), sorted, that have no corresponding applied row. */
  missing: string[];
}

export interface MigrationDriftOptions {
  /**
   * Overrides the migrations-tracking table name/qualification used in the
   * query, e.g. a schema-qualified `"some_schema".pgmigrations` for a test
   * that runs migrations into an isolated schema (see test/migrate.test.ts
   * for the same pattern). Defaults to the same unqualified name
   * scripts/migrate.ts uses against the real database's default schema.
   */
  migrationsTable?: string;
}

/**
 * Reads the migration file names (without extension) present in
 * `migrationsDir`, in the same lenient pattern test/db.test.ts's
 * `isWidenMigrationCurrentlyNewest` already uses to scan this same
 * directory -- not reinvented here, just reused inline since it's two
 * lines.
 */
export function listMigrationFileNames(migrationsDir: string): string[] {
  return readdirSync(migrationsDir)
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .map((name) => name.replace(/\.(ts|js)$/, ""))
    .sort();
}

/**
 * Returns the `name` of every row in the migrations-tracking table, i.e.
 * every migration node-pg-migrate recorded as actually applied to this
 * database/schema.
 *
 * Returns `null` -- not an error -- when the table itself does not exist
 * yet (Postgres 42P01, undefined_table). That is the expected, unremarkable
 * state of a brand-new database that has never run its first `migrate:up`,
 * and must not be treated as drift or allowed to throw out of this check
 * (see checkMigrationDrift's own doc comment). Any OTHER failure (a real
 * connectivity problem, a permissions error, ...) propagates instead of
 * being swallowed into the same "no table" bucket, since that would hide a
 * genuine problem behind a misleading "nothing to report."
 */
export async function getAppliedMigrationNames(
  pool: Pool,
  options: MigrationDriftOptions = {},
): Promise<string[] | null> {
  const table = options.migrationsTable ?? DEFAULT_MIGRATIONS_TABLE;
  try {
    const result = await pool.query<{ name: string }>(`SELECT name FROM ${table}`);
    return result.rows.map((row) => row.name);
  } catch (err) {
    if (isUndefinedTableError(err)) {
      return null;
    }
    throw err;
  }
}

/**
 * Narrow on purpose: must match the SPECIFIC undefined_table SQLSTATE, not
 * merely "has a code property" -- a real pg DatabaseError always carries a
 * code (42501 insufficient_privilege, 53300 too_many_connections, 57P01
 * admin_shutdown, 08006 connection_failure, ...), and any of those getting
 * swallowed into the same bucket as "no table yet" would misreport a real
 * outage as a brand-new, never-migrated database. See this file's own
 * tests (migration-drift.test.ts) for a coded-but-not-42P01 error pinning
 * this exact narrowness.
 */
function isUndefinedTableError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === UNDEFINED_TABLE_ERROR_CODE
  );
}

/**
 * Compares the full set of migration files on disk against what has
 * actually been applied, matching by NAME -- never just comparing counts.
 * A renamed or reordered file could make a count-only comparison match
 * while a real mismatch (the wrong migrations applied) hides behind it; see
 * ticket fc8f5b6's acceptance criteria.
 *
 * Returns `null` when there is nothing worth reporting: either every
 * migration file has a corresponding applied row, or the migrations table
 * doesn't exist yet at all (a brand-new database about to run its first
 * `migrate:up` -- not drift; see getAppliedMigrationNames above).
 */
export async function checkMigrationDrift(
  pool: Pool,
  migrationsDir: string,
  options: MigrationDriftOptions = {},
): Promise<MigrationDriftResult | null> {
  const applied = await getAppliedMigrationNames(pool, options);
  if (applied === null) {
    return null;
  }
  const appliedNames = new Set(applied);
  const expected = listMigrationFileNames(migrationsDir);
  const missing = expected.filter((name) => !appliedNames.has(name));
  return missing.length > 0 ? { missing } : null;
}

/** Minimal shape of the logger this needs -- matches FastifyInstance["log"] without importing fastify here. */
export interface MigrationDriftLogger {
  error(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  debug(msg: string): void;
}

/**
 * Runs checkMigrationDrift and logs the result -- the one function
 * src/server.ts actually calls at startup.
 *
 * Takes a `getPool` GETTER, not a `Pool` -- never call `getPool()` (from
 * src/db/client.ts) at a module's top level/call site and hand in the
 * already-resolved Pool. That evaluates synchronously, outside this
 * function's try/catch, so a missing POSTGRES_USER/PASSWORD/DB (which
 * makes getPool() throw -- see its own doc comment) would crash the
 * process before app.listen() ever runs: exactly the hard-refuse-to-start
 * this ticket exists to avoid. Taking a getter and calling it IN HERE,
 * inside the try below, keeps that failure inside the same
 * never-throws/log-at-warn path as every other failure this function
 * guards against.
 *
 * Never throws and never blocks startup: this is a diagnostic, not a
 * precondition, per the ticket's decision (loud-log-and-continue, not
 * hard-refuse -- see this module's header comment). Any failure of the
 * check itself (not the same thing as drift being found -- that's the
 * normal "found something to report" path, logged at `error`) is caught
 * and logged at `warn` instead of propagating, so a database that is
 * merely slow to accept a connection at the moment this runs -- or, now,
 * simply unconfigured -- can never crash or hang the server over what is
 * meant to be a convenience check.
 */
export async function logMigrationDriftWarning(
  getPool: () => Pool,
  migrationsDir: string,
  log: MigrationDriftLogger,
  options: MigrationDriftOptions = {},
): Promise<void> {
  try {
    const pool = getPool();
    const result = await checkMigrationDrift(pool, migrationsDir, options);
    if (result === null) {
      log.debug(
        "migration drift check: database is fully migrated (or has no migrations table yet)",
      );
      return;
    }
    log.error(
      { missingMigrations: result.missing },
      `${result.missing.length} migration(s) not applied to this database: ${result.missing.join(", ")}. Run "pnpm --filter @friendly-job-finder/api migrate:up" against it.`,
    );
  } catch (err) {
    log.warn(
      { err },
      "migration drift check failed to run (ignored -- this is a diagnostic, not a startup precondition)",
    );
  }
}

/**
 * Bound for the GET /health migration-drift probe below. Deliberately the
 * same magnitude as src/health/db-check.ts's HEALTH_CHECK_TIMEOUT_MS --
 * not imported from there, to avoid a health/ -> db/ dependency pointing
 * the wrong way -- for the identical reason: a health route must answer
 * fast, not sit behind a 30s query-timeout budget sized for real work.
 */
export const MIGRATION_DRIFT_PROBE_TIMEOUT_MS = 2_000;

/**
 * Three-state result for GET /health (ticket 9e93d4b, "nothing tells you
 * the dev database is behind"):
 *
 *   - `null`   -- COULD NOT DETERMINE. The pool was unreachable, the
 *                 getter threw, the query failed for a reason other than
 *                 "no migrations table yet", the migrations directory
 *                 couldn't be read, or the probe did not finish within
 *                 `timeoutMs`. Must never be read as "current" -- that is
 *                 exactly the silent-false-negative this ticket exists to
 *                 avoid, see this function's own tests.
 *   - `[]`     -- CHECKED, and every migration file on disk has an applied
 *                 row.
 *   - `[...]`  -- CHECKED, and these migration file names have no applied
 *                 row. Named, not just counted. This INCLUDES the case
 *                 where the migrations table doesn't exist at all: that is
 *                 every file on disk, named, not `[]`. A missing table with
 *                 real migration files present is real, maximal drift --
 *                 exactly the state a fresh clone or a dropped Postgres
 *                 volume reaches with no PM in the loop, and exactly the
 *                 state in which every feature this app has 500s with
 *                 `relation ... does not exist` (this ticket's own
 *                 incident). checkMigrationDrift collapses that case into
 *                 the same "nothing to report" bucket it uses for a
 *                 genuinely current database, which is the right call for
 *                 logMigrationDriftWarning's startup log (silence there is
 *                 cheap) but WRONG for this field, which README.md
 *                 documents as the authoritative "is this database
 *                 current" signal -- so this function calls
 *                 getAppliedMigrationNames directly instead of reusing
 *                 checkMigrationDrift, and never maps "no table" to `[]`.
 *
 * Never throws, and bounded the same way src/health/db-check.ts's
 * checkDatabaseHealth is: raced against an explicit timer rather than
 * trusted to the pool's own query_timeout, so a probe stuck on a stalled
 * connection can't turn a liveness route into a second way to hang.
 *
 * Deliberately a SEPARATE probe from checkMigrationDrift's startup caller
 * (logMigrationDriftWarning) rather than the same call reused: a /health
 * request can arrive at any moment, including mid-deploy, and must get its
 * own short-lived attempt every time -- it cannot reuse a value computed
 * once at boot, which would silently go stale the next time a migration
 * lands.
 */
export async function probeMigrationDrift(
  getPool: () => Pool,
  migrationsDir: string,
  timeoutMs: number = MIGRATION_DRIFT_PROBE_TIMEOUT_MS,
  options: MigrationDriftOptions = {},
): Promise<string[] | null> {
  let pool: Pool;
  try {
    pool = getPool();
  } catch {
    return null;
  }

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  // Never rejects: any failure of the check itself (not "drift found",
  // which is a normal result) resolves to `null` ("could not determine")
  // instead of propagating into the Promise.race below.
  //
  // Calls getAppliedMigrationNames directly rather than checkMigrationDrift
  // -- see this function's own doc comment above for why: checkMigrationDrift
  // treats "no pgmigrations table" as nothing-to-report, which would
  // silently collapse real, maximal drift into `[]`, the value README.md
  // defines as "current".
  const probed: Promise<string[] | null> = getAppliedMigrationNames(pool, options)
    .then((applied) => {
      const expected = listMigrationFileNames(migrationsDir);
      if (applied === null) {
        // No migrations table at all: nothing has ever been applied, so
        // every file on disk is pending. Named explicitly, not `[]` --
        // see the doc comment above.
        return expected;
      }
      const appliedNames = new Set(applied);
      return expected.filter((name) => !appliedNames.has(name));
    })
    .catch(() => null);

  try {
    const outcome = await Promise.race([probed, timedOut]);
    return outcome === "timeout" ? null : outcome;
  } finally {
    clearTimeout(timer);
  }
}
