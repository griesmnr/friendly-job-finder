import type { PoolConfig } from "pg";

/**
 * Builds a pg connection config from the POSTGRES_* env vars defined in
 * .env.example. HOST/PORT fall back to .env.example's own host-side
 * defaults (localhost:5432) since those are not secrets.
 *
 * USER/PASSWORD/DB are NOT defaulted -- unlike HOST/PORT they aren't safe
 * placeholder values. They ALSO can't just be left `undefined` and passed
 * through to `pg`: passing `undefined` for any of these doesn't fail, it
 * makes `pg` silently fall back to ITS OWN defaults (the `PGUSER`/
 * `PGPASSWORD`/`PGDATABASE` env vars, or the OS user as a last resort) --
 * so a misconfigured environment could silently connect as the wrong role
 * to the wrong database instead of failing. We check each one explicitly
 * and throw, naming the specific missing variable, so this actually fails
 * loudly instead of only claiming to.
 */
export function readPostgresConfig(): PoolConfig {
  const { POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB } =
    process.env;

  for (const [name, value] of [
    ["POSTGRES_USER", POSTGRES_USER],
    ["POSTGRES_PASSWORD", POSTGRES_PASSWORD],
    ["POSTGRES_DB", POSTGRES_DB],
  ] as const) {
    if (!value) {
      throw new Error(
        `${name} is not set. Set it (see .env.example) before connecting to Postgres -- leaving it unset would silently fall back to pg's own PGUSER/PGPASSWORD/PGDATABASE env vars or the OS user, not fail the way you'd expect.`,
      );
    }
  }

  return {
    host: POSTGRES_HOST ?? "localhost",
    port: Number(POSTGRES_PORT ?? 5432),
    user: POSTGRES_USER,
    password: POSTGRES_PASSWORD,
    database: POSTGRES_DB,
  };
}
