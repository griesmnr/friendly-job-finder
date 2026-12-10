import { APPLICATION_STATUSES, LEVEL_FITS, SALARY_ASKS } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  createUser,
  getApplicationStatusHistory,
} from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// These tests run against a REAL Postgres, migrated with apps/api's
// migrate:up (see scripts/migrate.ts) -- there is no mock/in-memory
// substitute here, deliberately: the thing worth testing is that the
// schema and these queries agree with each other, which a mock can't tell
// you.
//
// Before running `pnpm test` (or `pnpm -r test` from the repo root), you
// need:
//   1. A reachable Postgres -- either the repo's docker-compose `postgres`
//      service (`docker compose up -d postgres`), or any other Postgres
//      you point POSTGRES_HOST/PORT/USER/PASSWORD/DB (see .env.example) at.
//   2. That database migrated: `pnpm --filter @friendly-job-finder/api
//      migrate:up` (or `cd apps/api && pnpm migrate:up`).
// Skipping either step fails every test in this file -- see the
// connectivity check below for what that failure looks like.
// --------------------------------------------------------------------------

// The pool is built lazily (src/db/client.ts), so it has to be asked for.
// Doing that once here, at module scope, is fine in THIS file and not in
// production code: every test below needs Postgres anyway, so there is
// nothing to be gained by deferring it further.
const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM status_events LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `db.test.ts needs a real, migrated Postgres to run against. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: 1) make sure Postgres is running and reachable (e.g. "docker compose up -d postgres"), 2) make sure POSTGRES_HOST/PORT/USER/PASSWORD/DB are set (see .env.example), 3) run migrations against it: "pnpm --filter @friendly-job-finder/api migrate:up".`,
    );
  }
});

// RESTART IDENTITY CASCADE also resets status_events' bigserial id, which
// the ordering tests below rely on starting from a known point. Goes
// through truncateTestTables (test/helpers/test-db-guard.ts), which refuses
// to run unless this is unambiguously a disposable test database -- see
// that file for why (ticket dc5fe83).
beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "status_events"]);
});

afterAll(async () => {
  await closePool();
});

describe("users", () => {
  it("creates a user with a generated id and created_at", async () => {
    const user = await createUser("nicole@example.com");

    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.email).toBe("nicole@example.com");
    expect(user.createdAt).toBeInstanceOf(Date);
  });

  it("rejects a duplicate email (unique constraint)", async () => {
    await createUser("dupe@example.com");
    await expect(createUser("dupe@example.com")).rejects.toThrow();
  });
});

describe("applications", () => {
  it("creates an application for a given user", async () => {
    const user = await createUser("applicant@example.com");

    const application = await createApplication({
      userId: user.id,
      company: "Acme Corp",
      role: "Staff Engineer",
      notes: "Referred by a friend",
    });

    expect(application.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(application.userId).toBe(user.id);
    expect(application.company).toBe("Acme Corp");
    expect(application.role).toBe("Staff Engineer");
    expect(application.notes).toBe("Referred by a friend");
    expect(application.createdAt).toBeInstanceOf(Date);
  });

  it("allows notes to be omitted", async () => {
    const user = await createUser("no-notes@example.com");

    const application = await createApplication({
      userId: user.id,
      company: "Beta Inc",
      role: "PM",
    });

    expect(application.notes).toBeNull();
  });
});

describe("status events", () => {
  it("adds a status event for an application", async () => {
    const user = await createUser("events@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Gamma LLC",
      role: "Designer",
    });

    const event = await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      rawNote: "Submitted via careers page",
    });

    expect(event.applicationId).toBe(application.id);
    expect(event.status).toBe("applied");
    expect(event.source).toBe("manual");
    expect(event.rawNote).toBe("Submitted via careers page");
    expect(event.detectedAt).toBeInstanceOf(Date);
  });

  it("rejects a status outside packages/shared's ApplicationStatus values", async () => {
    const user = await createUser("bad-status@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Delta Co",
      role: "Analyst",
    });

    await expect(
      addStatusEvent({
        applicationId: application.id,
        // @ts-expect-error -- deliberately outside ApplicationStatus (a 9th, made-up value) to prove the DB CHECK constraint -- not just TS -- enforces it
        status: "withdrawn",
        source: "manual",
      }),
    ).rejects.toThrow();
  });

  it("accepts every status in APPLICATION_STATUSES (all 9, after the backlog/needs_action/heard_back/closed and not_interested widenings)", async () => {
    const user = await createUser("every-status@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Omega Partners",
      role: "Consultant",
    });

    for (const status of APPLICATION_STATUSES) {
      const event = await addStatusEvent({
        applicationId: application.id,
        status,
        source: "manual",
      });
      expect(event.status).toBe(status);
    }
  });

  it("returns an application's status history ordered by detected_at, oldest first", async () => {
    const user = await createUser("history@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Epsilon GmbH",
      role: "SRE",
    });

    const base = new Date("2026-01-01T00:00:00Z");
    // Inserted deliberately out of chronological order: offer first, then
    // applied, then interviewing -- so a passing test proves the query
    // orders by detected_at rather than by insertion order.
    await addStatusEvent({
      applicationId: application.id,
      status: "offer",
      source: "manual",
      detectedAt: new Date(base.getTime() + 2 * 86_400_000),
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      detectedAt: base,
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "interviewing",
      source: "email",
      detectedAt: new Date(base.getTime() + 1 * 86_400_000),
    });

    const history = await getApplicationStatusHistory(application.id);

    expect(history.map((event) => event.status)).toEqual(["applied", "interviewing", "offer"]);
    // Each entry really is at/after the previous one.
    for (let i = 1; i < history.length; i++) {
      expect(history[i].detectedAt.getTime()).toBeGreaterThanOrEqual(
        history[i - 1].detectedAt.getTime(),
      );
    }
  });

  it("breaks ties on equal detected_at by id ascending, not incidental heap order", async () => {
    const user = await createUser("tiebreak@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Zeta SA",
      role: "QA",
    });

    const sameInstant = new Date("2026-02-01T00:00:00Z");
    const first = await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      detectedAt: sameInstant,
    });
    const second = await addStatusEvent({
      applicationId: application.id,
      status: "interviewing",
      source: "manual",
      detectedAt: sameInstant,
    });

    // UPDATEing the first row rewrites it as a new heap tuple (Postgres's
    // MVCC never updates in place), which -- verified by hand with
    // EXPLAIN/ctid while writing this test -- physically relocates it
    // after the second row on disk.
    //
    // That alone turned out NOT to be enough: `application_id` is indexed
    // (see the migration), so the planner normally answers this query with
    // a Bitmap Index Scan on that index rather than a sequential scan. For
    // duplicate index keys (every row here shares one application_id),
    // that index orders entries by each row's ORIGINAL heap position, and
    // our UPDATE above is a HOT update (no indexed column changed) --
    // HOT updates don't move a row's index-visible anchor position, only
    // its physical heap location. So the indexed path still happened to
    // visit these two rows in their original insertion order even with
    // the physical reorder, silently defeating the UPDATE trick and
    // leaving this test passing (confirmed by hand) even with the
    // `id ASC` tiebreaker removed from the query.
    //
    // Forcing the planner off that index for this one query reproduces
    // the scenario the fix actually guards against: any plan (sequential
    // scan here; equally a different index, a parallel scan, a future
    // Postgres version's planner, VACUUM/ANALYZE changing statistics,
    // etc.) that does NOT happen to preserve insertion order for a tie.
    // `SET` (not `SET LOCAL`) is session-scoped, not transaction-scoped,
    // but node-pg's Pool reuses the same backend connection for sequential
    // awaited queries with no concurrent work in flight (verified by hand
    // via pg_backend_pid() across these calls) -- so it reliably applies
    // to the next query on this pool. RESET afterwards so it doesn't leak
    // into other tests sharing the pool.
    await pool.query("UPDATE status_events SET raw_note = 'touched' WHERE id = $1", [first.id]);
    await pool.query("SET enable_bitmapscan = off");
    await pool.query("SET enable_indexscan = off");
    try {
      const history = await getApplicationStatusHistory(application.id);
      expect(history.map((event) => event.id)).toEqual([first.id, second.id]);
    } finally {
      await pool.query("RESET enable_bitmapscan");
      await pool.query("RESET enable_indexscan");
    }
  });

  it("only returns events for the requested application", async () => {
    const user = await createUser("isolation@example.com");
    const applicationA = await createApplication({
      userId: user.id,
      company: "Eta Ltd",
      role: "Backend",
    });
    const applicationB = await createApplication({
      userId: user.id,
      company: "Theta Ltd",
      role: "Frontend",
    });

    await addStatusEvent({ applicationId: applicationA.id, status: "applied", source: "manual" });
    await addStatusEvent({ applicationId: applicationB.id, status: "rejected", source: "email" });

    const historyA = await getApplicationStatusHistory(applicationA.id);

    expect(historyA).toHaveLength(1);
    expect(historyA[0].status).toBe("applied");
  });
});

describe("schema drift guards", () => {
  it("keeps status_events' status CHECK constraint in sync with packages/shared's APPLICATION_STATUSES", async () => {
    // See the long comment in the create-status-events migration: the
    // CHECK constraint's allowed values are generated from
    // APPLICATION_STATUSES at the time that migration was WRITTEN, and
    // node-pg-migrate keys applied migrations by filename -- so editing
    // that file after it's been applied anywhere is a silent no-op there,
    // not an update. If APPLICATION_STATUSES ever changes without a new
    // migration to match, this test is what catches it (instead of a
    // fresh DB passing by accident and an existing DB only finding out at
    // runtime, via a rejected INSERT). Most recently widened by
    // add-not-interested-to-status-events-status.ts (ticket f1c6cc0),
    // the third time this exact constraint has been widened this way --
    // see that migration and widen-status-events-status-check.ts.
    const result = await pool.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conrelid = 'status_events'::regclass
         AND conname = 'status_events_status_check'`,
    );

    expect(result.rows).toHaveLength(1);

    const allowedInDb = Array.from(
      result.rows[0].definition.matchAll(/'([^']*)'::text/g),
      (match) => match[1],
    ).sort();

    expect(allowedInDb).toEqual([...APPLICATION_STATUSES].sort());
  });

  it("keeps application_resume_scores' level_fit CHECK constraint in sync with packages/shared's LEVEL_FITS", async () => {
    // Same reasoning as the status_events test above. This guard was
    // written for applications_level_fit_check (ticket bde55f3, epic
    // 9e55f38); ticket 2b94cb8 dropped that column and re-created the
    // constraint on application_resume_scores, so the guard follows it
    // there -- the risk it exists for is unchanged and, if anything,
    // sharper now: the new migration FREEZES the allowed list as a literal
    // (rather than interpolating packages/shared's LEVEL_FITS the way
    // 1796800000006 actually did, against its own stated intent), so this
    // test is the only thing that would notice the frozen literal and the
    // shared constant drifting apart. If LEVEL_FITS ever changes, the fix
    // is a NEW migration that drops and re-adds this CHECK, never an edit
    // to an applied one.
    const result = await pool.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conrelid = 'application_resume_scores'::regclass
         AND conname = 'application_resume_scores_level_fit_check'`,
    );

    expect(result.rows).toHaveLength(1);

    const allowedInDb = Array.from(
      result.rows[0].definition.matchAll(/'([^']*)'::text/g),
      (match) => match[1],
    ).sort();

    expect(allowedInDb).toEqual([...LEVEL_FITS].sort());
  });

  it("keeps application_preferences' salary_ask CHECK constraint in sync with packages/shared's SALARY_ASKS", async () => {
    // Same reasoning as the two guards above. Migration 1797400000000
    // freezes the allowed list as a literal rather than importing
    // SALARY_ASKS (see that migration's header), so this test is the only
    // thing that would notice the frozen literal and the shared constant
    // drifting apart. Without it: add a fifth value to SALARY_ASKS with no
    // new migration, and PUT /application-preferences accepts it at the
    // route (isSalaryAsk says yes) but the database's CHECK rejects the
    // INSERT/UPDATE, surfacing as a 500 database_error instead of a 400 --
    // and nothing in the suite would say why. If SALARY_ASKS ever changes,
    // the fix is a NEW migration that drops and re-adds this CHECK, never
    // an edit to an applied one.
    const result = await pool.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conrelid = 'application_preferences'::regclass
         AND conname = 'application_preferences_salary_ask_check'`,
    );

    expect(result.rows).toHaveLength(1);

    const allowedInDb = Array.from(
      result.rows[0].definition.matchAll(/'([^']*)'::text/g),
      (match) => match[1],
    ).sort();

    expect(allowedInDb).toEqual([...SALARY_ASKS].sort());
  });
});

describe("email normalization", () => {
  it("treats email as case-insensitive: a second signup with different case collides", async () => {
    await createUser("Nicole@Example.com");

    await expect(createUser("nicole@example.com")).rejects.toThrow();
  });

  it("stores email lowercased", async () => {
    const user = await createUser("Mixed.Case@Example.COM");

    expect(user.email).toBe("mixed.case@example.com");
  });

  it("rejects an empty email", async () => {
    await expect(createUser("")).rejects.toThrow();
  });

  it("rejects a whitespace-only email", async () => {
    await expect(createUser("   ")).rejects.toThrow();
  });
});
