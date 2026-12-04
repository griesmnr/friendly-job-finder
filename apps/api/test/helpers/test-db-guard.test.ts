import { describe, expect, it, vi } from "vitest";
import {
  ALLOW_TEST_DB_TRUNCATE_ENV,
  assertDisposableTestDatabase,
  truncateTestTables,
} from "./test-db-guard.js";

// --------------------------------------------------------------------------
// Unit tests for the guard itself (ticket dc5fe83). These deliberately do
// NOT touch a real Postgres -- assertDisposableTestDatabase takes an `env`
// override so it can be tested against made-up environments, and
// truncateTestTables is exercised against a fake Pool (a vi.fn() standing
// in for `pg`'s Pool#query) so this file can prove, in code, that a missing
// marker blocks the TRUNCATE itself -- not just that the design intends to.
// --------------------------------------------------------------------------

function fakePool() {
  return { query: vi.fn().mockResolvedValue(undefined) } as unknown as {
    query: ReturnType<typeof vi.fn>;
  };
}

describe("assertDisposableTestDatabase", () => {
  it("throws naming BOTH problems when POSTGRES_DB and the allow-flag are both missing", () => {
    expect(() => assertDisposableTestDatabase({})).toThrowError(
      /POSTGRES_DB.*ALLOW_TEST_DB_TRUNCATE|ALLOW_TEST_DB_TRUNCATE.*POSTGRES_DB/s,
    );
  });

  it("throws naming POSTGRES_DB specifically when it doesn't end in _test, even with the flag set", () => {
    expect(() =>
      assertDisposableTestDatabase({
        POSTGRES_DB: "jobsearch",
        [ALLOW_TEST_DB_TRUNCATE_ENV]: "1",
      }),
    ).toThrowError(/POSTGRES_DB is "jobsearch".*does not end in "_test"/s);
  });

  it("throws naming the allow-flag specifically when POSTGRES_DB is a test db but the flag is unset", () => {
    expect(() => assertDisposableTestDatabase({ POSTGRES_DB: "jobsearch_test" })).toThrowError(
      /ALLOW_TEST_DB_TRUNCATE is not set to "1"/,
    );
  });

  it('throws when the allow-flag is set to something other than the literal string "1"', () => {
    expect(() =>
      assertDisposableTestDatabase({
        POSTGRES_DB: "jobsearch_test",
        [ALLOW_TEST_DB_TRUNCATE_ENV]: "true",
      }),
    ).toThrowError(/ALLOW_TEST_DB_TRUNCATE is not set to "1"/);
  });

  it("rejects a database name that merely CONTAINS _test but doesn't end with it", () => {
    expect(() =>
      assertDisposableTestDatabase({
        POSTGRES_DB: "jobsearch_test_backup_prod",
        [ALLOW_TEST_DB_TRUNCATE_ENV]: "1",
      }),
    ).toThrowError(/does not end in "_test"/);
  });

  it('does not throw when POSTGRES_DB ends in _test AND the allow-flag is exactly "1"', () => {
    expect(() =>
      assertDisposableTestDatabase({
        POSTGRES_DB: "jobsearch_test",
        [ALLOW_TEST_DB_TRUNCATE_ENV]: "1",
      }),
    ).not.toThrow();
  });

  it("accepts a POSTGRES_DB suffix check case-insensitively", () => {
    expect(() =>
      assertDisposableTestDatabase({
        POSTGRES_DB: "JOBSEARCH_TEST",
        [ALLOW_TEST_DB_TRUNCATE_ENV]: "1",
      }),
    ).not.toThrow();
  });
});

describe("truncateTestTables", () => {
  it("blocks the TRUNCATE entirely -- never calls pool.query -- when the marker is absent", async () => {
    const pool = fakePool();

    const originalEnv = { ...process.env };
    // Assigning undefined instead of deleting would coerce to the string
    // "undefined" (process.env stringifies every value), not actually
    // unset it -- the opposite of what this test needs.
    // biome-ignore lint/performance/noDelete: see comment above
    delete process.env.POSTGRES_DB;
    delete process.env[ALLOW_TEST_DB_TRUNCATE_ENV];
    try {
      await expect(truncateTestTables(pool as never, ["users"])).rejects.toThrow(
        /REFUSING to truncate/,
      );
    } finally {
      process.env = originalEnv;
    }

    // The whole point: the guard runs BEFORE the query, so an unconfigured
    // environment never even reaches pool.query -- proving this blocks the
    // destructive action itself, not merely that it logs a warning first.
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("blocks the TRUNCATE when POSTGRES_DB points at a real-looking (non-_test) database, even with the flag set", async () => {
    const pool = fakePool();

    const originalEnv = { ...process.env };
    process.env.POSTGRES_DB = "jobsearch";
    process.env[ALLOW_TEST_DB_TRUNCATE_ENV] = "1";
    try {
      await expect(truncateTestTables(pool as never, ["users", "applications"])).rejects.toThrow(
        /does not end in "_test"/,
      );
    } finally {
      process.env = originalEnv;
    }

    expect(pool.query).not.toHaveBeenCalled();
  });

  it("runs the TRUNCATE with the requested tables once the environment is a valid disposable test database", async () => {
    const pool = fakePool();

    const originalEnv = { ...process.env };
    process.env.POSTGRES_DB = "jobsearch_test";
    process.env[ALLOW_TEST_DB_TRUNCATE_ENV] = "1";
    try {
      await truncateTestTables(pool as never, ["users", "applications"]);
    } finally {
      process.env = originalEnv;
    }

    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query).toHaveBeenCalledWith(
      "TRUNCATE users, applications RESTART IDENTITY CASCADE",
    );
  });
});
