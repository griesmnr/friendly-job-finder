// Thin wrapper around node-pg-migrate's programmatic runner so `up`/`down`
// read connection info from the same POSTGRES_* env vars (.env.example) as
// the rest of apps/api, instead of node-pg-migrate's default DATABASE_URL.
//
// Usage: tsx scripts/migrate.ts up|down [count]
//
// `count` is passed straight through to node-pg-migrate. Note its default
// (when omitted) is NOT symmetric between directions: `up` with no count
// runs ALL pending migrations, but `down` with no count rolls back only
// ONE. `pnpm migrate:down` (apps/api/package.json) therefore undoes a
// single migration, not the whole schema -- pass an explicit count
// (`pnpm migrate:down -- 3`) to roll back more than one.
import { runner } from "node-pg-migrate";
import { readPostgresConfig } from "../src/db/config.js";

const direction = process.argv[2];
if (direction !== "up" && direction !== "down") {
  console.error("Usage: migrate.ts <up|down> [count]");
  process.exit(1);
}

const countArg = process.argv[3];
let count: number | undefined;
if (countArg !== undefined) {
  count = Number(countArg);
  if (!Number.isInteger(count)) {
    console.error(`Usage: migrate.ts <up|down> [count] -- "${countArg}" is not an integer`);
    process.exit(1);
  }
}

await runner({
  databaseUrl: readPostgresConfig(),
  dir: new URL("../migrations", import.meta.url).pathname,
  migrationsTable: "pgmigrations",
  direction,
  count,
  singleTransaction: true,
  verbose: false,
});
