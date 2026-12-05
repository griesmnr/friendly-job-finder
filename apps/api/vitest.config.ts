import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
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
    // The alternatives are worse for now: a schema or database per worker
    // means teaching the pool and the migration runner about it, and
    // avoiding TRUNCATE in favour of per-test unique data makes every
    // suite's setup more elaborate to buy back a few hundred milliseconds
    // on a suite this size. Revisit when the suite is slow enough that
    // anyone notices.
    fileParallelism: false,
  },
});
