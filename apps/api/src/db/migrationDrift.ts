import { readdirSync } from "node:fs";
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
