import type { Pool } from "pg";
import { logPostgresConnectionError } from "../db/client.js";

// --------------------------------------------------------------------------
// Ticket 1cf0a21: GET /health never called getPool() and never touched
// Postgres, so Railway (or anyone else) would call a database-less deploy
// healthy while every real request 500s. This module is the bounded
// reachability probe /health now runs.
//
// Deliberately separate from src/db/migrationDrift.ts's drift check, which
// stays non-fatal by design (ticket fc8f5b6): a database that is reachable
// but behind on migrations is a different condition from one that cannot be
// reached at all, and conflating them would make every mid-deploy moment
// (new code, old schema, migration about to run) look like an outage.
// --------------------------------------------------------------------------

/**
 * Bound for the /health database-reachability probe.
 *
 * Deliberately much shorter than src/db/client.ts's
 * POSTGRES_QUERY_TIMEOUT_MS (30s): that budget is sized for a real query
 * doing real work. A health check exists to answer FAST, so a host's
 * liveness/readiness probe gets a clean, honest answer instead of waiting
 * behind the same budget a real request would.
 */
export const HEALTH_CHECK_TIMEOUT_MS = 2_000;

export type DatabaseHealth = "ok" | "unreachable";

/**
 * Pings `pool` with a bounded `SELECT 1`.
 *
 * The bound is enforced by racing the probe against an explicit timer, NOT
 * by configuring `query_timeout`/`connectionTimeoutMillis` on the pool and
 * trusting pg to enforce it. Those help, but neither is guaranteed to cover
 * every way a probe can stall -- e.g. a connection attempt to an address
 * that is silently dropped rather than refused can sit outside either
 * timer's own mechanism. Racing the WHOLE probe against our own timer means
 * the bound holds no matter which part is slow: connecting, or reading.
 *
 * Never throws: an unreachable or slow database is exactly the condition
 * this reports, not escalates. Mirrors the shape of
 * src/db/migrationDrift.ts's logMigrationDriftWarning, which never lets a
 * diagnostic check become a startup precondition.
 */
export async function checkDatabaseHealth(
  pool: Pool,
  timeoutMs: number = HEALTH_CHECK_TIMEOUT_MS,
): Promise<DatabaseHealth> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  // Never rejects: a connection or query failure is caught and logged right
  // here, so a slow-settling rejection after the race has already timed out
  // can never become an unhandled rejection.
  const probed: Promise<"ok" | "error"> = pool
    .query("SELECT 1")
    .then(() => "ok" as const)
    .catch((err: unknown) => {
      logPostgresConnectionError(err);
      return "error" as const;
    });

  try {
    const outcome = await Promise.race([probed, timedOut]);
    return outcome === "ok" ? "ok" : "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves the pool and checks it, the way /health actually calls this.
 *
 * Takes a `getPool` GETTER, not an already-resolved `Pool`, for the same
 * reason src/db/migrationDrift.ts's logMigrationDriftWarning does:
 * `getPool()` (src/db/client.ts) throws SYNCHRONOUSLY when
 * POSTGRES_USER/PASSWORD/DB are unset -- which is exactly the
 * `POSTGRES_* entirely unset` case this ticket exists to stop reporting as
 * healthy. Calling the getter in here, inside this function's own try,
 * keeps that failure on the same never-throws path as every other
 * reachability failure instead of crashing the route handler.
 */
export async function probeHealthDatabase(
  getPool: () => Pool,
  timeoutMs: number = HEALTH_CHECK_TIMEOUT_MS,
): Promise<DatabaseHealth> {
  let pool: Pool;
  try {
    pool = getPool();
  } catch (err) {
    logPostgresConnectionError(err);
    return "unreachable";
  }
  return checkDatabaseHealth(pool, timeoutMs);
}
