import type { PoolConfig } from "pg";

/**
 * Builds a pg connection config from the POSTGRES_* env vars defined in
 * .env.example. HOST/PORT fall back to .env.example's own host-side
 * defaults (localhost:5432) since those are not secrets. USER/PASSWORD/DB
 * are NOT defaulted here -- unlike HOST/PORT they aren't safe placeholder
 * values, and a misconfigured environment should fail loudly (pg will
 * reject the connection) rather than silently connect as some fallback
 * role.
 */
export function readPostgresConfig(): PoolConfig {
  const { POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB } =
    process.env;

  return {
    host: POSTGRES_HOST ?? "localhost",
    port: Number(POSTGRES_PORT ?? 5432),
    user: POSTGRES_USER,
    password: POSTGRES_PASSWORD,
    database: POSTGRES_DB,
  };
}
