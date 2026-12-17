import { describe, expect, it } from "vitest";
import {
  MAX_IDENTIFIER_LENGTH,
  PER_RUN_DATABASE_PREFIX,
  REQUIRED_TEST_DATABASE_SUFFIX,
  STALE_DATABASE_AGE_MS,
  assertSafeDatabaseIdentifier,
  derivePerRunDatabaseName,
  isSweepableDatabase,
  parsePerRunDatabaseName,
  toWorktreeToken,
} from "./per-run-test-database.js";
import { assertDisposableTestDatabase } from "./test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket fcfd39a. Everything here is pure -- no Postgres, no vitest
// globalSetup -- because the properties that matter are decisions, not
// effects: does a generated name still satisfy the dc5fe83 guard, can it be
// silently truncated by Postgres, and will the sweeper ever DROP something
// that is not its own. The effects are covered by the suite as a whole:
// every database-touching test file in this directory only passes because
// setup() created and migrated a database for it.
// --------------------------------------------------------------------------

const BASE_OPTIONS = {
  worktreeDirectoryName: "fcfd39a",
  pid: 1234,
  nowMs: 1_797_900_000_000,
  randomToken: "a1b2c3",
};

describe("derivePerRunDatabaseName", () => {
  it("produces a name the dc5fe83 guard accepts, with the guard unmodified", () => {
    const name = derivePerRunDatabaseName(BASE_OPTIONS);
    // Not just "it ends in _test" -- the actual guard, called the actual
    // way, on the environment this name would produce. This is the test
    // that would fail if someone changed the naming scheme in a way that
    // required relaxing the guard, which the ticket puts out of scope.
    expect(() =>
      assertDisposableTestDatabase({ POSTGRES_DB: name, ALLOW_TEST_DB_TRUNCATE: "1" }),
    ).not.toThrow();
  });

  it("keeps the suffix constant in step with the guard's own", () => {
    // The suffix is duplicated rather than imported (see the module
    // header). These two assertions are what makes the duplication safe:
    // the literal the guard actually checks for, and the fact that
    // generated names carry it.
    expect(REQUIRED_TEST_DATABASE_SUFFIX).toBe("_test");
    expect(() =>
      assertDisposableTestDatabase({ POSTGRES_DB: "x_test", ALLOW_TEST_DB_TRUNCATE: "1" }),
    ).not.toThrow();
    expect(() =>
      assertDisposableTestDatabase({ POSTGRES_DB: "x_tests", ALLOW_TEST_DB_TRUNCATE: "1" }),
    ).toThrow();
    expect(derivePerRunDatabaseName(BASE_OPTIONS).endsWith(REQUIRED_TEST_DATABASE_SUFFIX)).toBe(
      true,
    );
  });

  it("carries the worktree, pid and creation time so a stray database identifies itself", () => {
    expect(derivePerRunDatabaseName(BASE_OPTIONS)).toBe("vt_fcfd39a_p1234_tmxxz8mio_ra1b2c3_test");
  });

  it("round-trips through parsePerRunDatabaseName", () => {
    const name = derivePerRunDatabaseName(BASE_OPTIONS);
    expect(parsePerRunDatabaseName(name)).toEqual({
      worktree: "fcfd39a",
      pid: 1234,
      createdAtMs: BASE_OPTIONS.nowMs,
    });
  });

  it("gives two runs in the same worktree, in the same millisecond, different names", () => {
    const a = derivePerRunDatabaseName({ ...BASE_OPTIONS, randomToken: "aaaaaa" });
    const b = derivePerRunDatabaseName({ ...BASE_OPTIONS, randomToken: "bbbbbb" });
    expect(a).not.toBe(b);
  });

  it("stays inside Postgres's identifier limit for a realistically long checkout name", () => {
    const name = derivePerRunDatabaseName({
      ...BASE_OPTIONS,
      worktreeDirectoryName: "a-very-long-worktree-directory-name-someone-might-use",
      pid: 4_194_304,
    });
    expect(name.length).toBeLessThanOrEqual(MAX_IDENTIFIER_LENGTH);
  });

  it("throws rather than letting Postgres silently truncate an over-long name", () => {
    // Reached only if MAX_WORKTREE_TOKEN_LENGTH ever stops bounding things;
    // the point is that the failure is loud. A truncated name is one
    // teardown can no longer recognize, so it would leak a database per run.
    expect(() =>
      derivePerRunDatabaseName({ ...BASE_OPTIONS, randomToken: "f".repeat(80) }),
    ).toThrowError(/identifier limit/);
  });
});

describe("toWorktreeToken", () => {
  it("strips underscores, so a worktree name cannot shift the parsed fields", () => {
    // `my_branch` would otherwise split into two fields and make
    // parsePerRunDatabaseName fail to recognize this harness's own database.
    const name = derivePerRunDatabaseName({ ...BASE_OPTIONS, worktreeDirectoryName: "my_branch" });
    expect(parsePerRunDatabaseName(name)?.worktree).toBe("mybranch");
  });

  it("lowercases and drops punctuation", () => {
    expect(toWorktreeToken("Ticket-ABC.123")).toBe("ticketabc123");
  });

  it("falls back to a placeholder rather than producing an empty field", () => {
    expect(toWorktreeToken("日本語")).toBe("x");
    expect(
      parsePerRunDatabaseName(
        derivePerRunDatabaseName({ ...BASE_OPTIONS, worktreeDirectoryName: "日本語" }),
      ),
    ).not.toBeNull();
  });
});

describe("assertSafeDatabaseIdentifier", () => {
  it("rejects anything that could change the meaning of the DDL it is spliced into", () => {
    for (const bad of [
      'x"; DROP DATABASE jobsearch; --',
      "jobsearch test",
      "Jobsearch_test",
      "vt-fcfd39a_test",
      "",
    ]) {
      expect(() => assertSafeDatabaseIdentifier(bad)).toThrowError(/Refusing to use/);
    }
  });

  it("accepts the names this module generates", () => {
    expect(() =>
      assertSafeDatabaseIdentifier(derivePerRunDatabaseName(BASE_OPTIONS)),
    ).not.toThrow();
  });
});

describe("parsePerRunDatabaseName", () => {
  it("does not claim the shared database, nor the hand-made wt<bug>_test ones", () => {
    // These are real names that existed on postgres-test when this ticket
    // was implemented. The sweeper must leave every one of them alone:
    // `jobsearch_test` is the base database it connects THROUGH, and the
    // wt* ones were created by hand by earlier agents.
    for (const name of [
      "jobsearch_test",
      "postgres",
      "template0",
      "template1",
      "wt2d37e3f_test",
      "wtc71be74_test",
    ]) {
      expect(parsePerRunDatabaseName(name)).toBeNull();
    }
  });

  it("rejects names that merely look like ours", () => {
    for (const name of [
      "vt_fcfd39a_p1234_tles6tmqo_ra1b2c3", // no _test suffix
      "vt_fcfd39a_p1234_tles6tmqo_test", // a field short
      "vt_fcfd39a_p1234_tles6tmqo_ra1b2c3_extra_test", // a field long
      // A field long AND ending in a second "test", so every per-field
      // check happens to line up and only the field COUNT rejects it.
      // Found by mutation-testing the count check: with it removed, every
      // other case in this list was still rejected by some other check, so
      // this is the one input that proves the count check does any work.
      "vt_a_p1_t1_r1_test_test",
      "vt_fcfd39a_pnotapid_tles6tmqo_ra1b2c3_test", // pid not numeric
      "vt_fcfd39a_p1234_tLES6TMQO_ra1b2c3_test", // uppercase
      "vt_fcfd39a_p1234_xles6tmqo_ra1b2c3_test", // time field unmarked
      "vt__p1234_tles6tmqo_ra1b2c3_test", // empty worktree field
      "xx_fcfd39a_p1234_tles6tmqo_ra1b2c3_test", // wrong prefix
    ]) {
      expect(parsePerRunDatabaseName(name), name).toBeNull();
    }
  });
});

describe("isSweepableDatabase", () => {
  const stale = derivePerRunDatabaseName({ ...BASE_OPTIONS, nowMs: 0 });
  const nowMs = STALE_DATABASE_AGE_MS * 10;

  it("sweeps an old per-run database nobody is connected to", () => {
    expect(
      isSweepableDatabase({ name: stale, ownName: "other", activeConnectionCount: 0, nowMs }),
    ).toBe(true);
  });

  it("never sweeps a database with a live connection, however old", () => {
    // The sweeper runs at the START of every suite invocation, so this is
    // the check standing between it and dropping a slow run's database out
    // from under it -- which would surface as a wave of "relation does not
    // exist" failures, i.e. a brand-new flavour of the confusing false red
    // this ticket exists to eliminate.
    expect(
      isSweepableDatabase({ name: stale, ownName: "other", activeConnectionCount: 1, nowMs }),
    ).toBe(false);
  });

  it("never sweeps its own database", () => {
    expect(
      isSweepableDatabase({ name: stale, ownName: stale, activeConnectionCount: 0, nowMs }),
    ).toBe(false);
  });

  it("never sweeps a database that is not one of ours", () => {
    for (const name of ["jobsearch_test", "wt2d37e3f_test", "jobsearch"]) {
      expect(
        isSweepableDatabase({ name, ownName: "other", activeConnectionCount: 0, nowMs }),
        name,
      ).toBe(false);
    }
  });

  it("leaves a per-run database alone until it is properly stale", () => {
    const createdAtMs = nowMs - STALE_DATABASE_AGE_MS + 1;
    const young = derivePerRunDatabaseName({ ...BASE_OPTIONS, nowMs: createdAtMs });
    expect(
      isSweepableDatabase({ name: young, ownName: "other", activeConnectionCount: 0, nowMs }),
    ).toBe(false);
    const justStale = derivePerRunDatabaseName({
      ...BASE_OPTIONS,
      nowMs: nowMs - STALE_DATABASE_AGE_MS,
    });
    expect(
      isSweepableDatabase({ name: justStale, ownName: "other", activeConnectionCount: 0, nowMs }),
    ).toBe(true);
  });

  it("leaves alone a database whose embedded time is in the future", () => {
    // A clock that moved backwards, or a name written by a machine running
    // ahead. Reads as "newer than now", which is the safe direction.
    const future = derivePerRunDatabaseName({
      ...BASE_OPTIONS,
      nowMs: nowMs + STALE_DATABASE_AGE_MS,
    });
    expect(
      isSweepableDatabase({ name: future, ownName: "other", activeConnectionCount: 0, nowMs }),
    ).toBe(false);
  });
});

describe("the prefix and suffix the sweeper's LIKE pattern depends on", () => {
  it("is a single trailing underscore, which the SQL escapes", () => {
    // sweepAbandonedDatabases builds `LIKE 'vt\_%'` by escaping exactly one
    // underscore. If the prefix ever gained a second one the pattern would
    // silently stop escaping it, and `_` is a single-character wildcard in
    // LIKE -- it would start matching names this harness does not own.
    // parsePerRunDatabaseName would still refuse to sweep them, but the
    // first line of defence would be gone without anyone noticing.
    expect(PER_RUN_DATABASE_PREFIX).toBe("vt_");
    expect(PER_RUN_DATABASE_PREFIX.split("_").length - 1).toBe(1);
  });
});
