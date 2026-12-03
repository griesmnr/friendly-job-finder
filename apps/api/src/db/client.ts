import { Pool } from "pg";
import { readPostgresConfig } from "./config.js";

// Single pool for the whole process, matching apps/api's other
// singleton-ish setup (buildApp() is the only Fastify instance per
// process). Query functions in ./queries.ts all go through this pool.
//
// Constructed on FIRST USE, not at module load. readPostgresConfig()
// deliberately throws when POSTGRES_USER/PASSWORD/DB are missing, so
// building the pool eagerly here would make merely *importing* this module
// -- and therefore ./queries.ts, and therefore ../app.ts, and therefore any
// test that builds the app -- require a configured Postgres. That is how
// test/health.test.ts (a route that touches no database at all) ended up
// unable to run with POSTGRES_* unset.
//
// Same discipline as the email provider (src/email/sender.ts): a missing
// piece of configuration should fail when something actually needs it, with
// a message naming the variable, not at import time for everything.
let cachedPool: Pool | null = null;

/**
 * The process-wide connection pool, created on the first call.
 *
 * Call this at query time rather than caching the result in a module-level
 * `const` in production code -- a top-level `const pool = getPool()`
 * reintroduces exactly the import-time requirement this exists to remove.
 * (Test files that genuinely cannot run without Postgres may do so; they
 * fail on the connection either way.)
 */
export function getPool(): Pool {
  if (cachedPool === null) {
    cachedPool = new Pool(readPostgresConfig());
  }
  return cachedPool;
}

/**
 * Closes the pool's connections. Call from test teardown so vitest can exit
 * cleanly. A no-op when nothing ever opened a pool, and it clears the cache
 * so a later getPool() builds a fresh, usable one instead of handing back an
 * ended pool.
 */
export async function closePool(): Promise<void> {
  if (cachedPool === null) {
    return;
  }
  const pool = cachedPool;
  cachedPool = null;
  await pool.end();
}
