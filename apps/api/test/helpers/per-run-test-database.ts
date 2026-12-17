// --------------------------------------------------------------------------
// Ticket fcfd39a: the naming and identity half of per-run test databases.
// The side-effecting half (CREATE / migrate / DROP / sweep) lives in
// test/setup/per-run-database.ts, which is wired in as vitest's
// `globalSetup`. This module is deliberately pure so the parts that are
// easy to get subtly wrong -- the `_test` suffix the dc5fe83 guard depends
// on, the 63-byte identifier limit, the "is this name one of ours" decision
// the sweeper makes before it DROPs anything -- can be unit-tested without
// a Postgres (see per-run-test-database.test.ts).
//
// WHY A DATABASE PER RUN AT ALL. Until this ticket every `pnpm -r test`
// invocation pointed at the single shared `jobsearch_test`, so two agents
// running suites at once interleaved their TRUNCATEs (deadlocks, FK
// violations, duplicate keys) and -- worse, because it is persistent
// rather than transient -- one agent running `migrate:up` from an unmerged
// worktree left a table behind that reset-user.ts's live foreign-key audit
// then read as drift, reddening `main` for every later run. Isolating ROWS
// would only have fixed the first. Isolating the whole DATABASE, created
// empty and migrated from THIS worktree's own migrations/ directory, fixes
// both: no other run can see it, and its schema is exactly what this
// branch's migration files say it should be, no matter what anyone else
// has done to `jobsearch_test`.
//
// WHY THE NAME IS STRUCTURED RATHER THAN RANDOM. Every field in it is
// there to answer a question someone will actually ask:
//
//   vt_fcfd39a_p1234_tk3j9x2a_r7f3a91_test
//   ^^ ^^^^^^^ ^^^^^ ^^^^^^^^ ^^^^^^^ ^^^^
//   |  |       |     |        |       '--- the dc5fe83 guard's suffix
//   |  |       |     |        '----------- random: two runs, same worktree,
//   |  |       |     |                     same second, still distinct
//   |  |       |     '-------------------- base36 creation time, so the
//   |  |       |                           sweeper can tell "in flight"
//   |  |       |                           from "crashed hours ago"
//   |  |       '-------------------------- pid, so a human can match a
//   |  |                                   stray database to a live `ps`
//   |  '---------------------------------- worktree directory name: WHICH
//   |                                      checkout made this
//   '------------------------------------- prefix: this harness owns it
//                                           and may DROP it
// --------------------------------------------------------------------------

/**
 * Prefix on every database this harness creates. The sweeper will DROP a
 * database only if it carries this prefix AND the `_test` suffix AND parses
 * as one of ours -- three independent conditions, because "automatically
 * DROP DATABASE" is the single most destructive thing in this repo and a
 * bare prefix match is one typo away from matching something it shouldn't.
 */
export const PER_RUN_DATABASE_PREFIX = "vt_";

/**
 * Suffix required by apps/api/test/helpers/test-db-guard.ts. Duplicated as
 * a literal here on purpose rather than imported: this module's job is to
 * GENERATE names the guard will accept, and the guard's job is to REJECT
 * names it shouldn't. Importing the constant from the guard would make a
 * single edit silently satisfy both sides of that check at once, which is
 * exactly the kind of mutual agreement a guard is supposed to be immune to.
 * per-run-test-database.test.ts asserts the two stay equal.
 */
export const REQUIRED_TEST_DATABASE_SUFFIX = "_test";

/** Postgres's hard limit on an identifier (NAMEDATALEN - 1). */
export const MAX_IDENTIFIER_LENGTH = 63;

/**
 * Longest worktree token kept in a generated name. Worktree directories in
 * this repo are short bug ids (`fcfd39a`) or `workspace`, but nothing stops
 * someone checking the repo out as a long path, and the resulting name has
 * to stay inside MAX_IDENTIFIER_LENGTH with every other field attached.
 */
const MAX_WORKTREE_TOKEN_LENGTH = 16;

/** Only characters that need no quoting and cannot break the field split. */
const SAFE_NAME_PATTERN = /^[a-z0-9_]+$/;

export interface PerRunDatabaseIdentity {
  /** The worktree (checkout) directory name this run came from. */
  worktree: string;
  /** PID of the vitest process that created it. */
  pid: number;
  /** When it was created, as epoch milliseconds. */
  createdAtMs: number;
}

/**
 * Reduces an arbitrary directory name to something safe to splice into an
 * identifier. Underscores are STRIPPED, not kept: the name is parsed by
 * splitting on underscores, so a worktree called `my_branch` would otherwise
 * shift every later field by one and make parsePerRunDatabaseName
 * misidentify its own databases.
 */
export function toWorktreeToken(directoryName: string): string {
  const token = directoryName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (token === "") {
    // Not an error: a directory named entirely in non-ASCII still deserves
    // a working test run. It just loses the "which checkout" hint.
    return "x";
  }
  return token.slice(0, MAX_WORKTREE_TOKEN_LENGTH);
}

export interface DeriveOptions {
  /** Directory name of the repo checkout, e.g. "fcfd39a" or "workspace". */
  worktreeDirectoryName: string;
  pid: number;
  nowMs: number;
  /** Injected for determinism in tests; 6 chars of [a-z0-9] in production. */
  randomToken: string;
}

/**
 * Builds this run's database name. Always ends in `_test`, so
 * assertDisposableTestDatabase() applies to it completely unmodified --
 * that was the hard constraint on this ticket and the reason the name is
 * assembled here rather than left to a caller to remember.
 */
export function derivePerRunDatabaseName(options: DeriveOptions): string {
  const { worktreeDirectoryName, pid, nowMs, randomToken } = options;
  const name = [
    PER_RUN_DATABASE_PREFIX.replace(/_$/, ""),
    toWorktreeToken(worktreeDirectoryName),
    `p${pid}`,
    `t${nowMs.toString(36)}`,
    `r${randomToken.toLowerCase().replace(/[^a-z0-9]/g, "")}`,
    REQUIRED_TEST_DATABASE_SUFFIX.replace(/^_/, ""),
  ].join("_");

  // Both of these are "cannot happen" rather than "might happen", which is
  // why they throw instead of being silently corrected: a name that is too
  // long or carries an unexpected character would either be rejected by
  // Postgres or -- the real worry -- be SILENTLY TRUNCATED by it to 63
  // bytes, and a truncated name is one that teardown and the sweeper would
  // then fail to recognize as their own, leaking a database every run.
  if (name.length > MAX_IDENTIFIER_LENGTH) {
    throw new Error(
      `Derived test database name is ${name.length} bytes, over Postgres's ${MAX_IDENTIFIER_LENGTH}-byte identifier limit: ${name}. Postgres would truncate it silently, after which teardown could no longer recognize or drop it.`,
    );
  }
  assertSafeDatabaseIdentifier(name);
  return name;
}

/**
 * Throws unless `name` is safe to interpolate into `CREATE DATABASE` /
 * `DROP DATABASE`, which cannot take a bound parameter for the database
 * name. The only values that reach it are generated by this module or read
 * back out of `pg_database`, but "the only values that reach it" is a
 * property of today's call sites, not of the function, and the cost of
 * being wrong here is DDL assembled from a directory name.
 */
export function assertSafeDatabaseIdentifier(name: string): void {
  if (!SAFE_NAME_PATTERN.test(name)) {
    throw new Error(
      `Refusing to use ${JSON.stringify(name)} as a database identifier: only lowercase letters, digits and underscores are allowed, and this name is spliced into DDL that cannot be parameterized.`,
    );
  }
}

/**
 * Returns the identity encoded in `name` if it is a database THIS harness
 * created, or null for anything else -- including `jobsearch_test` itself,
 * the ad-hoc `wt<bug>_test` databases agents made by hand before this
 * ticket, and any future name that merely starts with the right letters.
 *
 * The sweeper calls this to decide what it is allowed to DROP, so "null"
 * has to mean "leave it alone", and every field has to actually parse --
 * a name shaped like ours but with a garbage timestamp is NOT ours.
 */
export function parsePerRunDatabaseName(name: string): PerRunDatabaseIdentity | null {
  if (!name.startsWith(PER_RUN_DATABASE_PREFIX)) {
    return null;
  }
  if (!name.endsWith(REQUIRED_TEST_DATABASE_SUFFIX)) {
    return null;
  }
  if (!SAFE_NAME_PATTERN.test(name)) {
    return null;
  }

  const fields = name.split("_");
  if (fields.length !== 6) {
    return null;
  }
  const [prefix, worktree, pidField, timeField, randomField, suffix] = fields;
  if (prefix !== "vt" || suffix !== "test") {
    return null;
  }
  if (worktree === "" || randomField === "" || !randomField.startsWith("r")) {
    return null;
  }

  if (!/^p\d+$/.test(pidField)) {
    return null;
  }
  if (!/^t[0-9a-z]+$/.test(timeField)) {
    return null;
  }
  const pid = Number(pidField.slice(1));
  const createdAtMs = Number.parseInt(timeField.slice(1), 36);
  if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(createdAtMs)) {
    return null;
  }

  return { worktree, pid, createdAtMs };
}

/**
 * How long a per-run database must have been around, with nobody connected
 * to it, before the sweeper treats it as abandoned.
 *
 * Two hours, not two minutes: the only thing that leaves one of these
 * behind is a run that died before `globalSetup`'s teardown -- SIGKILL, a
 * container recreate mid-suite, an OOM. A live suite takes ~130s today, so
 * two hours is roughly fifty times the longest legitimate lifetime, which
 * means the sweeper can never race a run that is merely slow. The cost of
 * being generous is a handful of empty databases sitting on a disposable
 * container until the next run; the cost of being aggressive is dropping
 * the database out from under a live suite and reporting it as a test
 * failure, which is the exact class of confusing false red this whole
 * ticket exists to stop producing.
 */
export const STALE_DATABASE_AGE_MS = 2 * 60 * 60 * 1000;

/**
 * Decides whether the sweeper may DROP `name`. Pure, so the policy can be
 * tested without creating databases to abandon.
 *
 * `activeConnectionCount` is deliberately a required argument rather than
 * something this function could look up: "nobody is connected" is the
 * check that makes age-based sweeping safe, and making it impossible to
 * call this without supplying it means a future caller cannot accidentally
 * sweep on age alone.
 */
export function isSweepableDatabase(options: {
  name: string;
  ownName: string;
  activeConnectionCount: number;
  nowMs: number;
}): boolean {
  const { name, ownName, activeConnectionCount, nowMs } = options;
  if (name === ownName) {
    return false;
  }
  const identity = parsePerRunDatabaseName(name);
  if (identity === null) {
    return false;
  }
  if (activeConnectionCount > 0) {
    return false;
  }
  // A clock that jumped backwards (or a name from a machine whose clock is
  // ahead) yields a negative age; that reads as "newer than now", which is
  // the safe direction -- leave it.
  return nowMs - identity.createdAtMs >= STALE_DATABASE_AGE_MS;
}
