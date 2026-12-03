// Thin wrapper around node-pg-migrate's programmatic runner so `up`/`down`
// read connection info from the same POSTGRES_* env vars (.env.example) as
// the rest of apps/api, instead of node-pg-migrate's default DATABASE_URL.
//
// Usage: tsx scripts/migrate.ts up|down [count]
import { runner } from "node-pg-migrate";
import { readPostgresConfig } from "../src/db/config.js";

const direction = process.argv[2];
if (direction !== "up" && direction !== "down") {
  console.error("Usage: migrate.ts <up|down> [count]");
  process.exit(1);
}

const countArg = process.argv[3];
const count = countArg === undefined ? undefined : Number(countArg);

await runner({
  databaseUrl: readPostgresConfig(),
  dir: new URL("../migrations", import.meta.url).pathname,
  migrationsTable: "pgmigrations",
  direction,
  count,
  singleTransaction: true,
  verbose: false,
});
