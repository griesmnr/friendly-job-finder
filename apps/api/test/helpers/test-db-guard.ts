import type { Pool } from "pg";

// --------------------------------------------------------------------------
// Ticket dc5fe83: every file in this suite that TRUNCATEs shares Postgres
// connection info (POSTGRES_HOST/PORT/USER/PASSWORD/DB) with the real app
// and with apps/api/scripts/migrate.ts -- there is nothing in process.env
// that distinguishes "this points at a disposable test database" from
// "this points at the database holding Nicole's real, imported job-
// application data". On 2026-12-04 that ambiguity cost 140 real rows
// (recovered only because the import was idempotent and the source export
// file still existed -- see the ticket).
//
// This module is the fix: every TRUNCATE in this suite goes through
// truncateTestTables() below, which refuses to run unless the CURRENT
// environment is unambiguously a disposable test target. One central
// function, not five copy-pasted checks, so a future test file that needs
// to truncate can't simply forget to add one.
//
// THE MECHANISM, and why it's two independent checks ANDed together rather
// than one:
//
//   1. POSTGRES_DB must end in "_test". This is a property of WHICH
//      database you're even connected to, checked against the live config
//      at the moment of truncation -- not a one-time setup step that can
//      go stale. A database actually named "jobsearch_test" (as opposed to
//      "jobsearch") is a strong, visible signal to a human reading their
//      own shell history or a docker-compose service list that this is not
//      the real thing.
//
//   2. ALLOW_TEST_DB_TRUNCATE must be exactly "1". This is a property of
//      the INVOCATION, not the database -- it exists because check #1 alone
//      is only as strong as the discipline of never naming a real database
//      with a "_test" suffix, and because a name convention can't prove
//      intent. Deliberately NOT documented as something to add to .env
//      (which apps/api/*, migrate.ts and docker-compose's `dev` service all
//      load automatically) -- the moment it lived in .env it would be "1"
//      on every single command for the rest of the project's life,
//      including `pnpm dev`, and would stop meaning anything. It is meant
//      to be set inline, once, on the specific command line that runs the
//      test suite (see .env.example and README.md for the exact
//      invocation) -- an action a developer takes consciously, not a
//      standing config value they forget is there.
//
// Either check alone is defeated by a single plausible accident (a real
// database that happens to be named with a "_test" suffix by convention
// mistake; an env var that leaked into a persistent shell profile or .env
// file by habit). Both together require two independent, differently-
// shaped mistakes at the same moment, which is the point.
// --------------------------------------------------------------------------

export const ALLOW_TEST_DB_TRUNCATE_ENV = "ALLOW_TEST_DB_TRUNCATE";
const TEST_DATABASE_NAME_SUFFIX = "_test";

/**
 * Throws, naming exactly what's missing and how to fix it, unless the
 * current environment is unambiguously a disposable test database. Reads
 * `env` (defaults to the real `process.env`) rather than calling
 * `readPostgresConfig()` directly -- that function throws its own error the
 * moment POSTGRES_USER/PASSWORD/DB are unset, which would hide this guard's
 * much more specific message behind a generic "not configured" one.
 */
export function assertDisposableTestDatabase(
  env: Record<string, string | undefined> = process.env,
): void {
  const problems: string[] = [];

  const database = env.POSTGRES_DB;
  if (!database || !database.toLowerCase().endsWith(TEST_DATABASE_NAME_SUFFIX)) {
    problems.push(
      `POSTGRES_DB is ${JSON.stringify(database ?? null)}, which does not end in "${TEST_DATABASE_NAME_SUFFIX}". Point it at a disposable database whose name says so, e.g. "jobsearch_test" -- see docker-compose.yml's postgres-test service.`,
    );
  }

  const allowFlag = env[ALLOW_TEST_DB_TRUNCATE_ENV];
  if (allowFlag !== "1") {
    problems.push(
      `${ALLOW_TEST_DB_TRUNCATE_ENV} is not set to "1" (got ${JSON.stringify(allowFlag ?? null)}). Set it inline on the command that runs the tests -- do NOT add it to .env, which would make it permanently "1" for every command, including "pnpm dev". See .env.example's "Postgres (tests)" section for the exact invocation.`,
    );
  }

  if (problems.length > 0) {
    throw new Error(
      [
        "REFUSING to truncate: this does not look like a disposable test database.",
        ...problems.map((p) => `  - ${p}`),
        "This check exists because of ticket dc5fe83: running the test suite against a shared " +
          "dev/demo database silently wiped 140 real rows. See apps/api/test/helpers/" +
          "test-db-guard.ts for the full reasoning.",
      ].join("\n"),
    );
  }
}

/**
 * The ONLY way any test file in this suite should TRUNCATE. Asserts the
 * current environment is a disposable test database (see
 * assertDisposableTestDatabase above) and, only if that passes, truncates
 * exactly the given tables.
 *
 * RESTART IDENTITY CASCADE is baked in here, not left to each call site:
 * every current caller wants both (ordering tests rely on predictable
 * bigserial ids restarting at 1; CASCADE is required because these tables
 * have FK relationships to each other). A future caller that genuinely
 * needs different TRUNCATE options is a signal to review this function
 * again, not to go around it with a raw pool.query.
 */
export async function truncateTestTables(pool: Pool, tables: readonly string[]): Promise<void> {
  assertDisposableTestDatabase();
  await pool.query(`TRUNCATE ${tables.join(", ")} RESTART IDENTITY CASCADE`);
}
