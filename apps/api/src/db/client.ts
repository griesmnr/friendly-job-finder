import { Pool } from "pg";
import { readPostgresConfig } from "./config.js";

// Single pool for the whole process, matching apps/api's other
// singleton-ish setup (buildApp() is the only Fastify instance per
// process). Query functions in ./queries.ts all go through this pool.
export const pool = new Pool(readPostgresConfig());

/** Closes the pool's connections. Call from test teardown so vitest can exit cleanly. */
export async function closePool(): Promise<void> {
  await pool.end();
}
