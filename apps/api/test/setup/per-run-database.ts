// --------------------------------------------------------------------------
// Ticket fcfd39a: vitest `globalSetup` for apps/api. Gives EVERY suite
// invocation its own freshly created, freshly migrated Postgres database on
// the existing `postgres-test` container, and drops it again when the run
// ends.
//
// WHAT WENT WRONG WITHOUT THIS, in two distinct shapes:
//
//   Transient (occurrences 1 and 2 on the ticket). Two agents running
//   `pnpm -r test` at once both TRUNCATE and both INSERT into the same
//   tables in the same database. Symptoms: `deadlock detected` -- 17 of
//   them in one measured run, several INSIDE truncateTestTables() itself --
//   `duplicate key value violates unique constraint "users_email_key"`, FK
//   violations on sessions/applications/search_preferences, and a 120s
//   worker timeout. A clean `main` failed 12 tests this way; one branch
//   measured 55 and then 45 failures across two runs of the same commit.
//   These clear the instant the other run finishes, which is what made them
//   so expensive: the failures are real, reproducible-looking, and belong
//   to somebody else's process.
//
//   Persistent (occurrence 3). An agent ran `migrate:up` from an unmerged
//   worktree against the shared `jobsearch_test` and left a table behind.
//   scripts/reset-user.ts audits the LIVE foreign-key topology rather than
//   a fixture, so that one stray table failed 24 of 40 tests in
//   reset-user.test.ts -- in isolation, on a quiet machine, on a `main`
//   that had measured green an hour earlier and whose source had not
//   changed. No amount of serializing suite runs prevents this: only one
//   agent was migrating. A schema object survives every TRUNCATE, so it
//   survives every attempt to re-measure, too.
//
// WHY A WHOLE DATABASE AND NOT A SCHEMA, A LOCK, OR A CONTAINER:
//
//   A LOCK serializing suite runs is the cheapest to build and fixes only
//   the transient shape. Occurrence 3 happened with one migrator and no
//   concurrency at all, so a lock would not have prevented the worst of
//   the three. It also converts the project's normal 4-6-agents-in-flight
//   mode into a queue, which is the throughput cost the ticket asked to
//   have argued rather than defaulted into.
//
//   A SCHEMA per run isolates both rows and schema objects and needs no
//   CREATE DATABASE privilege, but every connection in the process then has
//   to carry the right `search_path` -- including the pool in
//   src/db/client.ts, node-pg-migrate's own bookkeeping, the detached
//   ApplyBot worker children that tests spawn and SIGKILL, and
//   reset-user.ts's catalog queries, which filter on
//   pg_table_is_visible(). That is production code changed to serve the
//   test harness, with a failure mode (one connection missing the
//   search_path) that looks exactly like the bug being fixed. Rejected on
//   blast radius, not on cost.
//
//   A CONTAINER per run is the strongest isolation and needs a Docker
//   socket inside the `dev` container, which it does not have and should
//   not be given. It also spends ~5s of container boot to buy isolation
//   that a 150ms CREATE DATABASE already provides, since `postgres-test`
//   is already a separate container from the one holding real data -- the
//   boundary a per-run container would add is the one dc5fe83 already
//   built.
//
//   A DATABASE per run isolates rows AND schema, needs no production-code
//   change, and measured at ~0.4s of setup against a ~130s suite (0.3%).
//   The migration runs in-process here, not through `pnpm migrate:up`, and
//   that is the whole reason it is cheap: 31 migrations apply in ~150ms
//   once tsx is already warm, where the same work through a fresh pnpm +
//   tsx startup takes 12.6s.
//
// WHY IT IS MIGRATED FROM SCRATCH RATHER THAN COPIED FROM A TEMPLATE.
// `CREATE DATABASE ... TEMPLATE jobsearch_test` would be faster still
// (measured: 134ms vs ~400ms) and is the obvious optimization. It is also
// precisely wrong for this ticket: copying the shared database copies
// occurrence 3's stray table along with it. Building from this worktree's
// own migrations/ directory means the schema under test is, by
// construction, the schema this branch's migration files describe -- which
// is the property reset-user.test.ts's foreign-key audit is actually
// asserting. Keeping a separately-maintained migrated template would buy
// back 250ms in exchange for a freshness state machine and a new way to be
// subtly stale. Not worth it at this suite size.
//
// THE GUARD IS NOT TOUCHED. apps/api/test/helpers/test-db-guard.ts still
// refuses to TRUNCATE unless POSTGRES_DB ends in `_test` and
// ALLOW_TEST_DB_TRUNCATE is exactly "1". Generated names end in `_test`, so
// both checks apply unchanged -- and, see shouldIsolate() below, this file
// uses the guard as its OWN precondition rather than working around it.
// --------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import { Client } from "pg";
import { logPostgresConnectionError } from "../../src/db/client.js";
import {
  PER_RUN_DATABASE_PREFIX,
  assertSafeDatabaseIdentifier,
  derivePerRunDatabaseName,
  isSweepableDatabase,
} from "../helpers/per-run-test-database.js";
import { assertDisposableTestDatabase } from "../helpers/test-db-guard.js";

/** Names the database this run is using, for anything that wants to report it. */
export const PER_RUN_DATABASE_ENV = "PER_RUN_TEST_DATABASE";

/**
 * Set to "1" to keep the per-run database after the suite finishes, instead
 * of dropping it. For the one real need a shared database used to serve --
 * "the suite failed and I want to look at the rows it left behind" --
 * without reintroducing sharing to get it. The run prints the name, so
 * `psql -d <that name>` is the whole workflow. Kept databases are still
 * swept automatically once they are STALE_DATABASE_AGE_MS old, so this
 * cannot silently accumulate either.
 */
export const KEEP_PER_RUN_DATABASE_ENV = "KEEP_TEST_DATABASE";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

/**
 * The repo checkout this run belongs to. apps/api/test/setup -> apps/api ->
 * apps -> repo root; `/workspace` in the normal case, `fcfd39a` for a
 * ticket worktree under .worktrees/. Derived from this file's own location
 * rather than by shelling out to `git rev-parse --show-toplevel`: it cannot
 * fail, costs nothing, and the only thing the value is used for is a human
 * readable hint inside the database name.
 */
const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../..");

/** Module-scope so teardown() can see what setup() decided. */
let createdDatabaseName: string | null = null;
let baseDatabaseName: string | null = null;

/**
 * True when it is both safe and useful to give this run its own database.
 *
 * This asks the dc5fe83 GUARD, rather than re-deciding the question, and
 * that direction matters. If POSTGRES_DB does not already end in `_test`
 * -- someone ran the suite against `jobsearch`, the exact accident that
 * cost 140 real rows -- then deriving `vt_..._test` from it would create a
 * disposable-looking database ON THE REAL CLUSTER and the guard, seeing a
 * `_test` suffix, would wave the run through. The real data would survive
 * (nothing ever touches the base database itself), but the guard's warning
 * would have been silently converted into a shrug, which is worse than the
 * run failing. So: no isolation unless the run would ALREADY have been
 * allowed to truncate. A misconfigured run fails at exactly the same place,
 * with exactly the same message, as it did before this file existed.
 *
 * The same reasoning covers ALLOW_TEST_DB_TRUNCATE: a run without it is
 * going to fail at the first truncate anyway, so creating and migrating a
 * database for it would be pure waste. And the case that matters most for
 * not breaking today's workflow is POSTGRES_* being unset entirely (`pnpm
 * --filter api test` with no env at all): the guard rejects that, so this
 * returns false, and the ~40 test files that need no Postgres still run
 * exactly as they do today.
 *
 * NARROWED, ticket 1cf0a21: "need no Postgres" shrank by two. GET /health
 * now runs a bounded reachability probe (src/health/db-check.ts), so
 * test/health.test.ts and test/health-git-failure.test.ts -- both of which
 * build the app and hit that route -- now need a reachable database for
 * their own 200-expecting assertions to pass, the same as any other
 * database-touching file. They are unaffected by shouldIsolate() itself
 * (still correctly false with POSTGRES_* unset); they simply fail for a
 * different reason once it is.
 */
function shouldIsolate(env: NodeJS.ProcessEnv): boolean {
  try {
    assertDisposableTestDatabase(env);
    return true;
  } catch {
    return false;
  }
}

function maintenanceClient(database: string): Client {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database,
  });
  // TICKET 0f58abc, the same one-line omission that ticket is about, in the
  // one other place this repo builds a pg emitter by hand. A bare `Client`
  // is an EventEmitter too: pg's `_handleErrorEvent` ends in
  // `this.emit('error', err)` whenever the socket dies with no query in
  // flight, which here is most of this client's life -- it is held open
  // across a CREATE DATABASE, a catalog scan and a sweep of DROPs. With no
  // listener that throws, and because this runs in vitest's `globalSetup`
  // the whole run would die before a single test file loaded, reporting a
  // raw socket error instead of "Postgres went away". Logging and
  // continuing is right for the same reason it is right in src/db/client.ts:
  // there is nothing to clean up, and the caller's own `await` still fails
  // on its own terms.
  client.on("error", logPostgresConnectionError);
  return client;
}

/**
 * Drops per-run databases abandoned by runs that died before teardown.
 *
 * THIS IS THE COMMON CASE, NOT THE RARE ONE, and an earlier version of this
 * comment got that wrong -- it listed only SIGKILL, a container recreate
 * mid-suite, and an OOM. The fable review of fcfd39a signalled the vitest
 * main process mid-suite and measured it: BOTH `kill -INT` (exit 130) and
 * `kill -TERM` (exit 143) skip globalSetup teardown and leak the database.
 * So a plain Ctrl-C leaks one, and so does an agent harness timing out a
 * run and killing it -- which on this project happens routinely, because
 * the suite takes about two minutes and tooling timeouts are shorter.
 * Expect leaks as normal operation and rely on the sweep; do not read a
 * `vt_*_test` database as evidence that something went badly wrong.
 *
 * Without this sweep they accumulate without bound, which the ticket calls
 * out explicitly. Each leak is about 8.6 MB and is collected at the next
 * run once it is STALE_DATABASE_AGE_MS old.
 *
 * Every DROP here is gated on isSweepableDatabase(), which requires the
 * name to parse as one this harness generated, to have nobody connected,
 * and to be at least two hours old. Failures are swallowed per-database:
 * losing a race with another run's teardown is the expected case, not an
 * error, and a sweep must never be able to fail a test run.
 */
async function sweepAbandonedDatabases(client: Client, ownName: string): Promise<string[]> {
  const nowMs = Date.now();
  const candidates = await client.query<{ datname: string; connections: string }>(
    `SELECT d.datname,
            (SELECT count(*) FROM pg_stat_activity a WHERE a.datname = d.datname) AS connections
     FROM pg_database d
     WHERE d.datname LIKE $1 AND NOT d.datistemplate`,
    [`${PER_RUN_DATABASE_PREFIX.replace("_", "\\_")}%`],
  );

  const dropped: string[] = [];
  for (const row of candidates.rows) {
    const sweepable = isSweepableDatabase({
      name: row.datname,
      ownName,
      activeConnectionCount: Number(row.connections),
      nowMs,
    });
    if (!sweepable) {
      continue;
    }
    try {
      assertSafeDatabaseIdentifier(row.datname);
      await client.query(`DROP DATABASE IF EXISTS ${row.datname} WITH (FORCE)`);
      dropped.push(row.datname);
    } catch {
      // Another run's teardown got there first, or something reconnected
      // between the count above and this DROP. Either way: not our problem
      // and not worth reporting as one.
    }
  }
  return dropped;
}

export async function setup(): Promise<void> {
  if (!shouldIsolate(process.env)) {
    // Silent on purpose. The two reasons to land here are "no Postgres
    // configured at all", which is a perfectly normal way to run the
    // non-database test files, and "misconfigured", which the guard is
    // about to report far better than this file could.
    //
    // "The non-database test files" is narrower since ticket 1cf0a21 than
    // it was when this was written -- see shouldIsolate()'s own doc comment
    // above for which two files moved out of that set and why.
    return;
  }

  const base = process.env.POSTGRES_DB as string;
  const name = derivePerRunDatabaseName({
    worktreeDirectoryName: basename(REPO_ROOT),
    pid: process.pid,
    nowMs: Date.now(),
    randomToken: randomBytes(4).toString("hex").slice(0, 6),
  });

  const client = maintenanceClient(base);
  await client.connect();
  try {
    // CREATE/DROP DATABASE cannot take the database name as a bound
    // parameter, hence the interpolation -- which is why the name is
    // re-validated here rather than trusted because derive() just made it.
    assertSafeDatabaseIdentifier(name);
    await client.query(`CREATE DATABASE ${name}`);
    createdDatabaseName = name;
    baseDatabaseName = base;

    const swept = await sweepAbandonedDatabases(client, name);
    if (swept.length > 0) {
      console.log(
        `[test-db] swept ${swept.length} abandoned per-run database(s): ${swept.join(", ")}`,
      );
    }
  } finally {
    await client.end();
  }

  // Set BEFORE migrating so the migration, the pool in src/db/client.ts and
  // every child process a test spawns all read the same value out of the
  // environment. Mutating process.env in globalSetup is propagated to the
  // test workers by vitest (verified against vitest 2.1.9 with the forks
  // pool before this was relied on), which is what makes this work without
  // every test file having to opt in.
  process.env.POSTGRES_DB = name;
  process.env[PER_RUN_DATABASE_ENV] = name;

  await runner({
    databaseUrl: {
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      database: name,
    },
    dir: MIGRATIONS_DIR,
    migrationsTable: "pgmigrations",
    direction: "up",
    singleTransaction: true,
    verbose: false,
    // node-pg-migrate logs one line per migration to the console by
    // default, which is 62 lines of noise per run. Errors still throw.
    log: () => {},
  });

  console.log(`[test-db] this run has its own database: ${name} (migrated from migrations/)`);
}

export async function teardown(): Promise<void> {
  const name = createdDatabaseName;
  const base = baseDatabaseName;
  if (name === null || base === null) {
    return;
  }
  createdDatabaseName = null;

  if (process.env[KEEP_PER_RUN_DATABASE_ENV] === "1") {
    console.log(
      `[test-db] keeping ${name} (${KEEP_PER_RUN_DATABASE_ENV}=1); it is swept automatically once stale`,
    );
    return;
  }

  const client = maintenanceClient(base);
  await client.connect();
  try {
    assertSafeDatabaseIdentifier(name);
    // WITH (FORCE) terminates anything still connected. A test that leaks
    // a pool should not be able to leak a database as well -- and if it
    // somehow still does, the sweeper collects it later.
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await client.end();
  }
}
