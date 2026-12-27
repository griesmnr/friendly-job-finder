import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    // Ticket fcfd39a: creates a freshly-migrated Postgres database for THIS
    // invocation, points POSTGRES_DB at it, and drops it afterwards, so two
    // suites running at once cannot see each other's rows OR each other's
    // schema. See that file's header for the measurements and for why a
    // database per run beat a schema per run, a container per run and a
    // serializing lock. No-ops (leaving POSTGRES_DB exactly as given) when
    // the run would not have been allowed to truncate anyway, which keeps
    // "POSTGRES_* unset" working as the way to run the non-database files.
    //
    // NARROWED, ticket 1cf0a21: "the non-database files" no longer includes
    // every file that merely builds the app without issuing a query of its
    // own. test/health.test.ts and test/health-git-failure.test.ts both
    // build the app and hit GET /health, which now runs a bounded
    // reachability probe (src/health/db-check.ts) -- so with POSTGRES_*
    // unset those two now get a real 503/"degraded", not the 200 their own
    // assertions expect. "POSTGRES_* unset" still runs the files that never
    // exercise a route touching Postgres at all; it is just a smaller set
    // than this comment originally described.
    globalSetup: ["test/setup/per-run-database.ts"],
    // Makes a live Anthropic API call from any test impossible (ticket
    // c025609) -- see the file's own header.
    setupFiles: ["test/setup/no-live-anthropic.ts"],
    // Test FILES run one after another instead of in parallel workers.
    //
    // Several suites here talk to one real Postgres (see test/db.test.ts's
    // header) and each starts by TRUNCATEing the shared tables, so running
    // two of them at once means one suite deleting the other's rows
    // mid-test. That failure is also the worst kind: it depends on timing,
    // so it shows up as an occasional unexplained failure rather than a
    // reproducible one.
    //
    // fcfd39a's per-run database does NOT make this safe to turn on. It
    // isolates one INVOCATION from another; inside a single invocation
    // every file still shares that one database, so parallel files would
    // still interleave their TRUNCATEs -- the same bug, just moved inside
    // the process boundary. Fixing that means giving each worker its own
    // database (globalSetup cannot: it runs once per invocation, not once
    // per worker) or dropping TRUNCATE in favour of per-test unique data,
    // which the ticket puts explicitly out of scope. Revisit when the suite
    // is slow enough that anyone notices.
    fileParallelism: false,
  },
});
