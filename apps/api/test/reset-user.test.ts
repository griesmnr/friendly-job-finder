import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EXPECTED_CASCADE_FOREIGN_KEYS,
  ResetUserError,
  parseResetUserArgs,
  resetUser,
} from "../scripts/reset-user.js";
import { closePool, getPool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";
import {
  addStatusEvent,
  createAnonymousResumeUpload,
  createApplication,
  createSession,
  createUser,
  linkResumeToUser,
  upsertSearchPreferences,
} from "../src/db/queries.js";
import { assertDisposableTestDatabase, truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Tests for scripts/reset-user.ts (ticket 2b61ad8), the operator tool that
// permanently deletes one user and everything they own.
//
// Runs against a REAL, migrated Postgres, like test/db.test.ts. The script
// itself has no "is this a test database" guard on purpose: its real job is
// to delete from the real database when Nicole asks. So THIS FILE checks,
// before anything runs, that the environment is a disposable test database
// (the same POSTGRES_DB=*_test + ALLOW_TEST_DB_TRUNCATE=1 guard every
// truncating suite uses). The CLI subprocesses below inherit the same env,
// so they can only ever reach that same disposable database.
//
// Most cases run the real CLI as a subprocess, so exit codes and printed
// output are what an operator would actually see. "Zero changes" is checked
// by comparing the FULL contents of every user-data table before and after,
// not just row counts.
// --------------------------------------------------------------------------

const API_DIR = fileURLToPath(new URL("..", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const SCRIPT = "scripts/reset-user.ts";

const TABLES = [
  "users",
  "applications",
  "status_events",
  "resumes",
  "search_preferences",
  "sessions",
  "google_oauth_tokens",
] as const;

const pool = getPool();

beforeAll(async () => {
  // Hard stop before any test (and so before any spawned delete) can run
  // against anything but a disposable test database.
  assertDisposableTestDatabase();
  try {
    await pool.query("SELECT 1 FROM resumes LIMIT 0");
  } catch (err) {
    throw new Error(
      `reset-user.test.ts needs a real, migrated Postgres: ${(err as Error).message}. See test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [...TABLES]);
});

afterAll(async () => {
  await closePool();
});

function runCli(
  args: string[],
  script: string = SCRIPT,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [script, ...args], {
    cwd: API_DIR,
    env: process.env,
    encoding: "utf-8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Every row of every user-data table, as JSON, in a stable order. */
async function snapshotAll(): Promise<Record<string, string[]>> {
  const snapshot: Record<string, string[]> = {};
  for (const table of TABLES) {
    const result = await pool.query<{ row: string }>(
      `SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`,
    );
    snapshot[table] = result.rows.map((r) => r.row);
  }
  return snapshot;
}

/** Every row belonging to one user, as JSON, per table. */
async function snapshotUser(userId: string): Promise<Record<string, string[]>> {
  const queries: Record<(typeof TABLES)[number], string> = {
    users: "SELECT to_jsonb(t)::text AS row FROM users t WHERE id = $1 ORDER BY 1",
    applications:
      "SELECT to_jsonb(t)::text AS row FROM applications t WHERE user_id = $1 ORDER BY 1",
    status_events: `SELECT to_jsonb(se)::text AS row FROM status_events se
                    JOIN applications a ON a.id = se.application_id
                    WHERE a.user_id = $1 ORDER BY 1`,
    resumes: "SELECT to_jsonb(t)::text AS row FROM resumes t WHERE user_id = $1 ORDER BY 1",
    search_preferences:
      "SELECT to_jsonb(t)::text AS row FROM search_preferences t WHERE user_id = $1 ORDER BY 1",
    sessions: "SELECT to_jsonb(t)::text AS row FROM sessions t WHERE user_id = $1 ORDER BY 1",
    google_oauth_tokens:
      "SELECT to_jsonb(t)::text AS row FROM google_oauth_tokens t WHERE user_id = $1 ORDER BY 1",
  };
  const snapshot: Record<string, string[]> = {};
  for (const table of TABLES) {
    const result = await pool.query<{ row: string }>(queries[table], [userId]);
    snapshot[table] = result.rows.map((r) => r.row);
  }
  return snapshot;
}

let tokenCounter = 0;
function uniqueHash(prefix: string): string {
  tokenCounter++;
  return `${prefix}-${tokenCounter}-${"0".repeat(40)}`;
}

/**
 * A fully populated user: `applicationCount` applications with two status
 * events each, a linked resume, search preferences, two active sessions and
 * a Google grant.
 */
async function seedUser(email: string, applicationCount: number): Promise<string> {
  const user = await createUser(email);
  for (let i = 0; i < applicationCount; i++) {
    const app = await createApplication({
      userId: user.id,
      company: `${email} Co ${i}`,
      role: "Engineer",
      jobUrl: `https://example.com/${encodeURIComponent(email)}/${i}`,
    });
    await addStatusEvent({ applicationId: app.id, status: "applied", source: "manual" });
    await addStatusEvent({ applicationId: app.id, status: "interviewing", source: "email" });
  }
  const resumeHash = uniqueHash("resume");
  await createAnonymousResumeUpload({
    correlationTokenHash: resumeHash,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from(`%PDF-1.4 ${email}`),
  });
  expect(await linkResumeToUser(resumeHash, user.id)).toBe(true);
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Engineer"],
    nearLocations: ["Portland"],
    remoteOk: true,
    dataSources: [],
  });
  for (let i = 0; i < 2; i++) {
    await createSession({
      userId: user.id,
      tokenHash: uniqueHash("session"),
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
  }
  // Written directly: the encrypted columns are opaque text to the schema,
  // and this avoids needing SECRET_ENCRYPTION_KEY just to seed a row.
  await pool.query(
    `INSERT INTO google_oauth_tokens (user_id, google_subject, access_token_encrypted, scope)
     VALUES ($1, $2, 'v1.fake', 'openid email')`,
    [user.id, `sub-${email}`],
  );
  return user.id;
}

const TARGET = "target@example.com";
const BYSTANDER = "bystander@example.com";

/** Target with 3 applications, a different bystander user with 2, and one unlinked anonymous resume. */
async function seedTwoUsersAndAnonymousResume(): Promise<{
  targetId: string;
  bystanderId: string;
}> {
  const targetId = await seedUser(TARGET, 3);
  const bystanderId = await seedUser(BYSTANDER, 2);
  await createAnonymousResumeUpload({
    correlationTokenHash: uniqueHash("anon"),
    fileName: "anon.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("%PDF-1.4 anon"),
  });
  return { targetId, bystanderId };
}

describe("parseResetUserArgs", () => {
  it("requires an email", () => {
    expect(() => parseResetUserArgs([])).toThrow(ResetUserError);
    expect(() => parseResetUserArgs(["--confirm"])).toThrow(/email address is required/);
    expect(() => parseResetUserArgs(["--"])).toThrow(/email address is required/);
  });

  it("rejects an empty or whitespace-only email", () => {
    expect(() => parseResetUserArgs([""])).toThrow(/must not be empty/);
    expect(() => parseResetUserArgs(["   ", "--confirm"])).toThrow(/must not be empty/);
  });

  it("rejects more than one email instead of picking one", () => {
    expect(() => parseResetUserArgs(["a@example.com", "b@example.com"])).toThrow(
      /exactly one email/,
    );
  });

  it("rejects unknown flags, including near-misses of --confirm", () => {
    for (const flag of ["--confrim", "--Confirm", "--confirm=yes", "-y", "--all"]) {
      expect(() => parseResetUserArgs(["a@example.com", flag])).toThrow(/Unknown option/);
    }
  });

  it("defaults to a dry run, and only exactly --confirm turns it off", () => {
    expect(parseResetUserArgs(["a@example.com"])).toEqual({
      email: "a@example.com",
      confirm: false,
    });
    expect(parseResetUserArgs(["--confirm", "a@example.com"])).toEqual({
      email: "a@example.com",
      confirm: true,
    });
    expect(parseResetUserArgs(["--", "a@example.com", "--confirm"])).toEqual({
      email: "a@example.com",
      confirm: true,
    });
  });

  it("passes the email through untouched (no trimming or lowercasing)", () => {
    expect(parseResetUserArgs([" A@Example.com "]).email).toBe(" A@Example.com ");
  });
});

describe("reset-user CLI against a disposable database", () => {
  it("dry run: prints the user and exact counts, exits 0, changes nothing", async () => {
    const { targetId } = await seedTwoUsersAndAnonymousResume();
    const before = await snapshotAll();

    const { status, stdout, stderr } = runCli([TARGET]);

    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(stdout).toContain("DRY RUN: nothing was changed.");
    expect(stdout).toContain(`User: ${TARGET} (id ${targetId})`);
    expect(stdout).toMatch(/users\s+1\n/);
    expect(stdout).toMatch(/applications\s+3\n/);
    expect(stdout).toMatch(/status_events\s+6\n/);
    expect(stdout).toMatch(/resumes\s+1\n/);
    expect(stdout).toMatch(/search_preferences\s+1\n/);
    expect(stdout).toMatch(/sessions\s+2\n/);
    expect(stdout).toMatch(/google_oauth_tokens\s+1\n/);
    expect(stdout).toContain("--confirm");

    expect(await snapshotAll()).toEqual(before);
  });

  it("--confirm: deletes the target and everything it owns, leaves another user and anonymous uploads untouched", async () => {
    const { targetId, bystanderId } = await seedTwoUsersAndAnonymousResume();
    const bystanderBefore = await snapshotUser(bystanderId);
    const anonBefore = await pool.query(
      "SELECT to_jsonb(t)::text FROM resumes t WHERE user_id IS NULL",
    );
    // Sanity: the target really is fully populated before the run.
    const targetBefore = await snapshotUser(targetId);
    for (const table of TABLES) {
      expect(targetBefore[table].length, `target has ${table} rows before`).toBeGreaterThan(0);
    }

    const { status, stdout, stderr } = runCli([TARGET, "--confirm"]);

    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(stdout).toContain(`DELETED user ${TARGET} (id ${targetId}).`);
    expect(stdout).toMatch(/users\s+1\n/);
    expect(stdout).toMatch(/applications\s+3\n/);
    expect(stdout).toMatch(/status_events\s+6\n/);
    expect(stdout).toMatch(/resumes\s+1\n/);
    expect(stdout).toMatch(/search_preferences\s+1\n/);
    expect(stdout).toMatch(/sessions\s+2\n/);
    expect(stdout).toMatch(/google_oauth_tokens\s+1/);

    // Target: every row in every table is gone.
    const targetAfter = await snapshotUser(targetId);
    for (const table of TABLES) {
      expect(targetAfter[table], `target ${table} after`).toEqual([]);
    }
    // And nothing orphaned is left behind under the old id either.
    const orphanEvents = await pool.query(
      "SELECT 1 FROM status_events se LEFT JOIN applications a ON a.id = se.application_id WHERE a.id IS NULL",
    );
    expect(orphanEvents.rows).toEqual([]);

    // Bystander: byte-for-byte identical.
    expect(await snapshotUser(bystanderId)).toEqual(bystanderBefore);
    // Unlinked anonymous upload: untouched.
    const anonAfter = await pool.query(
      "SELECT to_jsonb(t)::text FROM resumes t WHERE user_id IS NULL",
    );
    expect(anonAfter.rows).toEqual(anonBefore.rows);
    expect(anonAfter.rows).toHaveLength(1);

    // Whole-database totals match exactly "before minus the target's rows".
    const totals = await pool.query<{ users: number; applications: number; status_events: number }>(
      `SELECT (SELECT count(*) FROM users)::int AS users,
              (SELECT count(*) FROM applications)::int AS applications,
              (SELECT count(*) FROM status_events)::int AS status_events`,
    );
    expect(totals.rows[0]).toEqual({ users: 1, applications: 2, status_events: 4 });
  });

  it("non-existent email: exits non-zero with a clear message, with or without --confirm, changes nothing", async () => {
    await seedTwoUsersAndAnonymousResume();
    const before = await snapshotAll();

    for (const args of [["nobody@example.com"], ["nobody@example.com", "--confirm"]]) {
      const { status, stdout, stderr } = runCli(args);
      expect(status).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain('No user has the email "nobody@example.com" (exact match).');
      expect(stderr).toContain("Nothing was changed.");
    }

    expect(await snapshotAll()).toEqual(before);
  });

  it("matches exactly: a differently-cased/padded email is refused (with a hint), not normalised and deleted", async () => {
    await seedTwoUsersAndAnonymousResume();
    const before = await snapshotAll();

    const { status, stderr } = runCli([" Target@Example.com", "--confirm"]);

    expect(status).toBe(1);
    expect(stderr).toContain('No user has the email " Target@Example.com" (exact match).');
    expect(stderr).toContain(`A user with "${TARGET}" exists`);
    expect(await snapshotAll()).toEqual(before);
  });

  it("missing, empty, extra, or misspelled arguments: exits non-zero, changes nothing", async () => {
    await seedTwoUsersAndAnonymousResume();
    const before = await snapshotAll();

    for (const [args, message] of [
      [[], /email address is required/],
      [["--confirm"], /email address is required/],
      [[""], /must not be empty/],
      [["", "--confirm"], /must not be empty/],
      [[TARGET, BYSTANDER, "--confirm"], /exactly one email/],
      [[TARGET, "--confrim"], /Unknown option "--confrim"/],
    ] as const) {
      const { status, stdout, stderr } = runCli([...args]);
      expect(status, `args ${JSON.stringify(args)}`).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toMatch(message);
      expect(stderr).toContain("Usage: tsx scripts/reset-user.ts <email> [--confirm]");
    }

    expect(await snapshotAll()).toEqual(before);
  });
});

describe("resetUser safety checks", () => {
  it("the expected foreign-key list matches the migrated schema (a dry run passes the check)", async () => {
    await seedUser(TARGET, 1);
    const result = await resetUser(pool, TARGET, { confirm: false });
    expect(result.mode).toBe("dry-run");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toHaveLength(6);
  });

  it("refuses (dry run and --confirm) when another table references users, changing nothing", async () => {
    await seedTwoUsersAndAnonymousResume();
    await pool.query(
      "CREATE TABLE reset_user_test_extra (user_id uuid REFERENCES users ON DELETE CASCADE)",
    );
    try {
      const before = await snapshotAll();
      for (const confirm of [false, true]) {
        await expect(resetUser(pool, TARGET, { confirm })).rejects.toThrow(
          /Unexpected: reset_user_test_extra\.user_id -> users/,
        );
      }
      expect(await snapshotAll()).toEqual(before);
    } finally {
      await pool.query("DROP TABLE reset_user_test_extra");
    }
  });

  it("refuses when more than one user has the email, deleting none of them", async () => {
    // users.email is UNIQUE, so the duplicate can only be created with the
    // constraint temporarily dropped -- restored in finally either way.
    await pool.query("ALTER TABLE users DROP CONSTRAINT users_email_key");
    try {
      await seedUser(TARGET, 1);
      await pool.query("INSERT INTO users (email) VALUES ($1)", [TARGET]);
      const before = await snapshotAll();

      for (const confirm of [false, true]) {
        await expect(resetUser(pool, TARGET, { confirm })).rejects.toThrow(
          /2 users have the email "target@example.com".*Refusing to delete any of them/s,
        );
      }
      expect(await snapshotAll()).toEqual(before);
    } finally {
      await truncateTestTables(pool, [...TABLES]);
      await pool.query("ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email)");
    }
  });
});

/**
 * Starts `sql` on its own connection (a separate transaction from the
 * reset's) and reports whether it is stuck waiting on a lock: polls
 * pg_stat_activity until that backend shows wait_event_type 'Lock'
 * ("blocked") or the statement finishes first ("not blocked"). The
 * statement's own outcome is returned so the test can await it later.
 */
async function startConcurrent(
  sql: string,
  params: unknown[],
): Promise<{
  verdict: "blocked" | "not blocked";
  outcome: Promise<{ ok: true; rowCount: number | null } | { ok: false; code: string }>;
  close: () => Promise<void>;
}> {
  const other = new pg.Client(readPostgresConfig());
  await other.connect();
  const pid = (await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  let settled = false;
  const outcome = other.query(sql, params).then(
    (r) => ({ ok: true as const, rowCount: r.rowCount }),
    (e: { code?: string }) => ({ ok: false as const, code: e.code ?? String(e) }),
  );
  outcome.finally(() => {
    settled = true;
  });
  const deadline = Date.now() + 10_000;
  let verdict: "blocked" | "not blocked" | undefined;
  while (verdict === undefined) {
    if (settled) {
      verdict = "not blocked";
      break;
    }
    const waiting = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
      [pid],
    );
    if (waiting.rows.length > 0) verdict = "blocked";
    else if (Date.now() > deadline)
      throw new Error("concurrent statement neither blocked nor finished");
    else await new Promise((r) => setTimeout(r, 25));
  }
  return { verdict, outcome, close: () => other.end() };
}

describe("resetUser --confirm under concurrent writes: printed counts are exactly what was deleted", () => {
  it("a concurrent status_events insert for one of the user's EXISTING applications waits until the reset commits", async () => {
    const targetId = await seedUser(TARGET, 3);
    const bystanderId = await seedUser(BYSTANDER, 2);
    const app = await pool.query<{ id: string }>(
      "SELECT id FROM applications WHERE user_id = $1 LIMIT 1",
      [targetId],
    );

    let concurrent: Awaited<ReturnType<typeof startConcurrent>> | undefined;
    const result = await resetUser(pool, TARGET, {
      confirm: true,
      afterCountForTest: async () => {
        // The reset has counted 6 status_events and not yet deleted. Before
        // the applications rows were locked too, this insert went straight
        // through here, the cascade then deleted 7 rows, and 6 was printed.
        concurrent = await startConcurrent(
          `INSERT INTO status_events (application_id, status, source)
           VALUES ($1, 'offer', 'manual')`,
          [app.rows[0].id],
        );
        expect(concurrent.verdict).toBe("blocked");
      },
    });
    try {
      expect(result.counts.statusEvents).toBe(6);
      expect(result.counts.applications).toBe(3);
      // Released by the reset's COMMIT, the insert finds its application
      // gone and fails its foreign-key check, so nothing slipped past.
      expect(await concurrent?.outcome).toEqual({ ok: false, code: "23503" });
    } finally {
      await concurrent?.close();
    }
    const left = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM status_events");
    expect(left.rows[0].n).toBe(4); // the bystander's 2 applications x 2 events, nothing else
    expect((await snapshotUser(bystanderId)).status_events).toHaveLength(4);
  });

  it("a concurrent logout (DELETE of one of the user's sessions) waits until the reset commits", async () => {
    const targetId = await seedUser(TARGET, 1);
    const session = await pool.query<{ token_hash: string }>(
      "SELECT token_hash FROM sessions WHERE user_id = $1 LIMIT 1",
      [targetId],
    );

    let concurrent: Awaited<ReturnType<typeof startConcurrent>> | undefined;
    const result = await resetUser(pool, TARGET, {
      confirm: true,
      afterCountForTest: async () => {
        // Deleting a child row takes no lock on the users row, so with only
        // that row locked this logout went through here and the reset
        // printed 2 sessions deleted when the cascade removed only 1.
        concurrent = await startConcurrent("DELETE FROM sessions WHERE token_hash = $1", [
          session.rows[0].token_hash,
        ]);
        expect(concurrent.verdict).toBe("blocked");
      },
    });
    try {
      expect(result.counts.sessions).toBe(2);
      // After the reset commits the row is already gone: the logout
      // deletes nothing, so both sessions were removed by the reset.
      expect(await concurrent?.outcome).toEqual({ ok: true, rowCount: 0 });
    } finally {
      await concurrent?.close();
    }
  });
});

describe("reset-user CLI invoked through a symlink", () => {
  it("behaves exactly as via the real path, for a dry run and for --confirm (symlinked file and symlinked directory)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reset-user-symlink-"));
    try {
      const realScript = join(API_DIR, SCRIPT);
      symlinkSync(realScript, join(dir, "linked-file.ts"));
      symlinkSync(join(API_DIR, "scripts"), join(dir, "linked-dir"));
      const variants = {
        realPath: SCRIPT,
        symlinkedFile: join(dir, "linked-file.ts"),
        symlinkedDirectory: join(dir, "linked-dir", "reset-user.ts"),
      };

      const outputs: Record<string, unknown> = {};
      for (const [name, script] of Object.entries(variants)) {
        await truncateTestTables(pool, [...TABLES]);
        const targetId = await seedUser(TARGET, 2);
        const before = await snapshotAll();
        const normalize = (s: string) => s.replaceAll(targetId, "<id>");

        const dry = runCli([TARGET], script);
        expect(dry.stdout, `${name} dry run`).toContain("DRY RUN: nothing was changed.");
        expect(await snapshotAll(), `${name} dry run changed nothing`).toEqual(before);

        const confirm = runCli([TARGET, "--confirm"], script);
        expect(confirm.stdout, `${name} --confirm`).toContain(`DELETED user ${TARGET}`);
        const after = await snapshotUser(targetId);
        for (const table of TABLES) {
          expect(after[table], `${name}: target ${table} after --confirm`).toEqual([]);
        }

        outputs[name] = {
          dry: { status: dry.status, stdout: normalize(dry.stdout), stderr: dry.stderr },
          confirm: {
            status: confirm.status,
            stdout: normalize(confirm.stdout),
            stderr: confirm.stderr,
          },
        };
      }
      expect(outputs.symlinkedFile).toEqual(outputs.realPath);
      expect(outputs.symlinkedDirectory).toEqual(outputs.realPath);
      expect((outputs.realPath as { confirm: { status: number } }).confirm.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
