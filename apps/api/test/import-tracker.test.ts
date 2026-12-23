import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type TrackerExport,
  type TrackerExportEntry,
  buildNotes,
  importTrackerData,
  mapTrackerStatus,
} from "../scripts/import-tracker.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  createUser,
  getApplicationStatusHistory,
} from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/db.test.ts and test/applications.test.ts's
// headers. See test/db.test.ts for setup steps if these fail to connect.
//
// Fixtures below are entirely synthetic, hand-built in the tracker export's
// general shape (see tracker-export-README.md, gitignored, not committed)
// rather than any copy of a real export: a real export is personal job-
// search data and never gets committed, so a test that depended on one being
// present would fail on any clean checkout/CI. The "Larkbridge" fixture
// further down exists to exercise one shape the field guide calls out: two
// entries for the same company, both missing job_url, with DIFFERENT role
// strings -- one an ordinary posting title, the other a referral note (not
// a posting at all) -- so they do NOT collide under (company, role)
// fallback matching. The genuine-collision test further down instead
// constructs a same-company-same-role pair by hand, to prove the "skip as
// ambiguous" path actually works for that case too.
// --------------------------------------------------------------------------

const OWNER_EMAIL = "nicole@griesmeyer.org";

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM applications LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `import-tracker.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "google_oauth_tokens",
    "sessions",
  ]);
});

afterAll(async () => {
  await closePool();
});

/** Fills in every optional field as absent, so each fixture only states what it cares about. */
function entry(
  overrides: Partial<TrackerExportEntry> & Pick<TrackerExportEntry, "co" | "role" | "status">,
): TrackerExportEntry {
  return { job_url: "NO_URL", ...overrides };
}

function exportOf(apps: TrackerExportEntry[]): TrackerExport {
  return { exported_at: "2026-12-03T00:00:00Z", stage_values: [], apps };
}

async function countRows(table: "applications" | "status_events"): Promise<number> {
  const result = await pool.query<{ count: string }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(result.rows[0].count);
}

describe("mapTrackerStatus", () => {
  it("maps every known Claude Duet code to the right ApplicationStatus, merging short into backlog", () => {
    const entryStub = { co: "Acme", role: "Eng" };
    expect(mapTrackerStatus("backlog", entryStub)).toBe("backlog");
    expect(mapTrackerStatus("short", entryStub)).toBe("backlog");
    expect(mapTrackerStatus("need", entryStub)).toBe("needs_action");
    expect(mapTrackerStatus("sent", entryStub)).toBe("applied");
    expect(mapTrackerStatus("heard", entryStub)).toBe("heard_back");
    expect(mapTrackerStatus("interview", entryStub)).toBe("interviewing");
    expect(mapTrackerStatus("offer", entryStub)).toBe("offer");
    expect(mapTrackerStatus("rejected", entryStub)).toBe("rejected");
    expect(mapTrackerStatus("closed", entryStub)).toBe("closed");
  });

  it("throws, naming the exact unrecognized value and the entry, rather than guessing", () => {
    expect(() => mapTrackerStatus("withdrawn", { co: "Globex", role: "Sales" })).toThrow(
      /Unrecognized tracker status "withdrawn" on entry "Globex \/ Sales"/,
    );
  });
});

describe("buildNotes", () => {
  it("includes every sparse field that's present, labeled, without inventing a column per field", () => {
    const notes = buildNotes(
      entry({
        co: "Larkbridge",
        role: "SDE",
        status: "need",
        need: "Wait for referral",
        fit: "Strong backend match",
        where: "Remote USA",
        pay: "See posting",
        source: "Referral",
        resume: "Impact",
        firstReply: "2026-12-01",
        age: "Posted Dec 1",
        rank: 2,
        by: "you",
        pin: true,
        date: "2026-12-01",
      }),
    );

    expect(notes).toContain("Need: Wait for referral");
    expect(notes).toContain("Fit: Strong backend match");
    expect(notes).toContain("Where: Remote USA");
    expect(notes).toContain("Pay: See posting");
    expect(notes).toContain("Source: Referral");
    expect(notes).toContain("Resume: Impact");
    expect(notes).toContain("First reply: 2026-12-01");
    expect(notes).toContain("Age: Posted Dec 1");
    expect(notes).toContain("Rank: 2");
    expect(notes).toContain("Submitted by: you");
    expect(notes).toContain("Pinned: true");
    // "need" status -> date means "prepared date", not "applied"/"found".
    expect(notes).toContain("Prepared date: 2026-12-01");
  });

  it("returns null rather than an empty string when every optional field is absent", () => {
    expect(
      buildNotes(entry({ co: "Acme", role: "Eng", status: "sent", job_url: "https://x" })),
    ).toBeNull();
  });
});

describe("importTrackerData", () => {
  it("errors loudly before writing anything when any entry has an unrecognized status", async () => {
    await createUser(OWNER_EMAIL);
    const data = exportOf([
      entry({ co: "Acme", role: "Eng", status: "sent", job_url: "https://acme.example/job/1" }),
      entry({ co: "Globex", role: "Sales", status: "withdrawn" }),
    ]);

    await expect(importTrackerData(data, OWNER_EMAIL)).rejects.toThrow(
      /Unrecognized tracker status "withdrawn" on entry "Globex \/ Sales"/,
    );

    // The FIRST entry (a recognized "sent") never got written either --
    // validation runs over the whole file before any database write, so a
    // bad entry anywhere aborts the entire import, not just itself.
    expect(await countRows("applications")).toBe(0);
    expect(await countRows("status_events")).toBe(0);
  });

  it("throws when the owner email has no existing user, rather than creating one", async () => {
    const data = exportOf([entry({ co: "Acme", role: "Eng", status: "backlog" })]);

    await expect(importTrackerData(data, OWNER_EMAIL)).rejects.toThrow(/No existing user found/);
    expect(await countRows("applications")).toBe(0);
  });

  it("creates a new application + initial status_event for an unmatched job_url entry", async () => {
    const user = await createUser(OWNER_EMAIL);
    const data = exportOf([
      entry({
        co: "Northstar",
        role: "Senior Backend Engineer",
        status: "sent",
        job_url: "https://job-boards.greenhouse.io/northstar/jobs/1234567890",
      }),
    ]);

    const summary = await importTrackerData(data, OWNER_EMAIL);

    expect(summary).toMatchObject({ created: 1, updated: [], unchanged: 0, skippedAmbiguous: [] });
    const rows = await pool.query<{ company: string; role: string; job_url: string | null }>(
      "SELECT company, role, job_url FROM applications WHERE user_id = $1",
      [user.id],
    );
    expect(rows.rows).toEqual([
      {
        company: "Northstar",
        role: "Senior Backend Engineer",
        job_url: "https://job-boards.greenhouse.io/northstar/jobs/1234567890",
      },
    ]);
  });

  it("matches the job_url-missing fallback path on (company, role), case/whitespace-tolerant", async () => {
    const user = await createUser(OWNER_EMAIL);
    // Pre-existing application created with slightly different casing and
    // surrounding whitespace to the incoming entry -- the fallback match
    // must still find it.
    const existing = await createApplication({
      userId: user.id,
      company: "  meridian ",
      role: "SENIOR MACHINE LEARNING ENGINEER, GROWTH TEAM",
    });

    const data = exportOf([
      entry({
        co: "Meridian",
        role: "Senior Machine Learning Engineer, Growth Team",
        status: "sent", // was never given a status event yet -> treated as changed
        job_url: "NO_URL",
      }),
    ]);

    const summary = await importTrackerData(data, OWNER_EMAIL);

    expect(summary.created).toBe(0);
    expect(summary.updated).toEqual([
      {
        company: "Meridian",
        role: "Senior Machine Learning Engineer, Growth Team",
        from: null,
        to: "applied",
      },
    ]);
    const history = await getApplicationStatusHistory(existing.id);
    expect(history.map((e) => e.status)).toEqual(["applied"]);
  });

  it("resolves the Larkbridge-style case correctly: two distinct NO_URL entries for the same company " +
    "but DIFFERENT roles never collide, each gets its own application", async () => {
    await createUser(OWNER_EMAIL);
    const data = exportOf([
      entry({
        co: "Larkbridge",
        role: "Senior Software Engineer - Recommendations Team",
        status: "need",
        job_url: "NO_URL",
      }),
      entry({
        co: "Larkbridge",
        role: "Warm intro from Jordan",
        status: "heard",
        job_url: "NO_URL",
      }),
    ]);

    const summary = await importTrackerData(data, OWNER_EMAIL);

    expect(summary.created).toBe(2);
    expect(summary.skippedAmbiguous).toEqual([]);
    expect(await countRows("applications")).toBe(2);
  });

  it("treats a GENUINE (company, role) collision among existing applications as ambiguous and " +
    "skips it, reporting it in the summary, rather than guessing which one to update", async () => {
    const user = await createUser(OWNER_EMAIL);
    // Two existing applications that really do share the same normalized
    // company+role (e.g. two separate manual entries, or two different
    // postings for an identical title) -- exactly the same-company-same-role
    // collision shape the field guide warns about, constructed by hand since
    // a same-company-different-role fixture like the one above doesn't
    // happen to exercise it.
    await createApplication({ userId: user.id, company: "Acme Corp", role: "Backend Engineer" });
    await createApplication({ userId: user.id, company: "Acme Corp", role: "Backend Engineer" });

    const data = exportOf([
      entry({ co: "Acme Corp", role: "Backend Engineer", status: "sent", job_url: "NO_URL" }),
    ]);

    const summary = await importTrackerData(data, OWNER_EMAIL);

    expect(summary.created).toBe(0);
    expect(summary.updated).toEqual([]);
    expect(summary.unchanged).toBe(0);
    expect(summary.skippedAmbiguous).toHaveLength(1);
    expect(summary.skippedAmbiguous[0]).toMatchObject({
      company: "Acme Corp",
      role: "Backend Engineer",
    });
    expect(summary.skippedAmbiguous[0].reason).toMatch(/2 existing applications match/);
    // Neither existing row was touched.
    expect(await countRows("status_events")).toBe(0);
  });

  it("no-ops (zero writes) when matched and the mapped status is unchanged", async () => {
    const user = await createUser(OWNER_EMAIL);
    const application = await createApplication({
      userId: user.id,
      company: "Acme",
      role: "Eng",
      jobUrl: "https://acme.example/job/1",
    });
    await addStatusEvent({ applicationId: application.id, status: "applied", source: "manual" });

    const data = exportOf([
      entry({ co: "Acme", role: "Eng", status: "sent", job_url: "https://acme.example/job/1" }),
    ]);

    const before = await countRows("status_events");
    const summary = await importTrackerData(data, OWNER_EMAIL);
    const after = await countRows("status_events");

    expect(summary).toMatchObject({ created: 0, updated: [], unchanged: 1, skippedAmbiguous: [] });
    expect(after).toBe(before);
  });

  it("adds a new status_event (preserving history) rather than overwriting on a real status change", async () => {
    const user = await createUser(OWNER_EMAIL);
    const application = await createApplication({
      userId: user.id,
      company: "Acme",
      role: "Eng",
      jobUrl: "https://acme.example/job/1",
    });
    await addStatusEvent({ applicationId: application.id, status: "applied", source: "manual" });

    const data = exportOf([
      entry({
        co: "Acme",
        role: "Eng",
        status: "interview",
        job_url: "https://acme.example/job/1",
      }),
    ]);

    const summary = await importTrackerData(data, OWNER_EMAIL);

    expect(summary.updated).toEqual([
      { company: "Acme", role: "Eng", from: "applied", to: "interviewing" },
    ]);
    const history = await getApplicationStatusHistory(application.id);
    // Both events present, oldest first -- the old one was not overwritten.
    expect(history.map((e) => e.status)).toEqual(["applied", "interviewing"]);
  });

  it("running the same export TWICE produces zero new applications/status_events the second " +
    "time (idempotency), across a mix of job_url and NO_URL entries", async () => {
    await createUser(OWNER_EMAIL);
    const data = exportOf([
      entry({
        co: "Northstar",
        role: "Backend Engineer",
        status: "sent",
        job_url: "https://northstar.example/1",
      }),
      entry({
        co: "Forgeworks",
        role: "Platform Engineer",
        status: "backlog",
        job_url: "https://forgeworks.example/2",
      }),
      entry({ co: "Meridian", role: "AI Engineer", status: "short", job_url: "NO_URL" }),
      entry({ co: "Datavane", role: "SDE II", status: "closed", job_url: "NO_URL" }),
      entry({
        co: "Civitas Inc",
        role: "SWE 1",
        status: "rejected",
        job_url: "https://civitas.example/3",
      }),
      entry({ co: "Larkbridge", role: "Senior SDE - Big Data", status: "need", job_url: "NO_URL" }),
      entry({
        co: "Larkbridge",
        role: "Warm intro from Jordan",
        status: "heard",
        job_url: "NO_URL",
      }),
    ]);

    const first = await importTrackerData(data, OWNER_EMAIL);
    expect(first.created).toBe(7);
    expect(first.skippedAmbiguous).toEqual([]);

    const applicationsAfterFirst = await countRows("applications");
    const eventsAfterFirst = await countRows("status_events");
    expect(applicationsAfterFirst).toBe(7);
    expect(eventsAfterFirst).toBe(7);

    const second = await importTrackerData(data, OWNER_EMAIL);

    expect(second).toMatchObject({ created: 0, updated: [], unchanged: 7, skippedAmbiguous: [] });
    expect(await countRows("applications")).toBe(applicationsAfterFirst);
    expect(await countRows("status_events")).toBe(eventsAfterFirst);
  });

  // Review fixes (round 2) -----------------------------------------------

  it("review fix #1: two NO_URL entries WITHIN THE SAME EXPORT that share a normalized " +
    "(company, role) are both skipped as ambiguous -- not silently merged into one " +
    "application -- and stay skipped (not flip-flopping) on a second identical run", async () => {
    await createUser(OWNER_EMAIL);
    const data = exportOf([
      // Same normalized key ("reviewdupco" + "eng") under different
      // casing/whitespace, different statuses -- exactly the shape the
      // reviewer reproduced: these must NOT merge into a single row.
      entry({ co: "ReviewDupCo", role: "Eng", status: "need", job_url: "NO_URL" }),
      entry({ co: "reviewdupco ", role: " eng", status: "heard", job_url: "NO_URL" }),
    ]);

    const first = await importTrackerData(data, OWNER_EMAIL);

    expect(first.created).toBe(0);
    expect(first.updated).toEqual([]);
    expect(first.unchanged).toBe(0);
    expect(first.skippedAmbiguous).toHaveLength(2);
    for (const skipped of first.skippedAmbiguous) {
      expect(skipped.company).toMatch(/reviewdupco/i);
      expect(skipped.reason).toMatch(/entries in THIS export share company\+role/);
    }
    expect(await countRows("applications")).toBe(0);
    expect(await countRows("status_events")).toBe(0);

    // Re-running the identical export must keep skipping both -- not
    // flip an application's status back and forth between "need" and
    // "heard" the way a false merge would.
    const second = await importTrackerData(data, OWNER_EMAIL);
    expect(second.created).toBe(0);
    expect(second.updated).toEqual([]);
    expect(second.skippedAmbiguous).toHaveLength(2);
    expect(await countRows("applications")).toBe(0);
    expect(await countRows("status_events")).toBe(0);
  });

  it("review fix #1 (round 3): a MIXED batch -- one job_url entry and one NO_URL entry for " +
    "the same (company, role) -- does not silently merge via the NO_URL entry's fallback " +
    "match finding the job_url entry's row; the NO_URL entry is skipped+reported, and the " +
    "skip stays stable (no status flip-flopping, no growing event count) across repeated runs", async () => {
    await createUser(OWNER_EMAIL);
    // Exactly the reviewer's repro shape: a URL'd posting entry plus a
    // separate no-URL "heard back" record for the same role -- the
    // scenario tracker-export-README.md's posting-vs-referral warning describes.
    const data = exportOf([
      entry({ co: "MixCo", role: "Eng", status: "heard", job_url: "NO_URL" }),
      entry({ co: "MixCo", role: "Eng", status: "sent", job_url: "https://mixco.example/1" }),
    ]);

    const first = await importTrackerData(data, OWNER_EMAIL);

    // Only the unambiguous job_url entry gets written; the NO_URL
    // entry is skipped rather than guessed into the same row.
    expect(first.created).toBe(1);
    expect(first.updated).toEqual([]);
    expect(first.skippedAmbiguous).toHaveLength(1);
    expect(first.skippedAmbiguous[0]).toMatchObject({ company: "MixCo", role: "Eng" });
    expect(await countRows("applications")).toBe(1);
    expect(await countRows("status_events")).toBe(1);

    // Re-running the identical export must be a stable no-op: the
    // job_url entry settles into "unchanged" and the NO_URL entry keeps
    // being skipped -- NOT a flip-flop between "applied" and
    // "heard_back" creating new status_events every run.
    for (let i = 0; i < 2; i++) {
      const rerun = await importTrackerData(data, OWNER_EMAIL);
      expect(rerun.created).toBe(0);
      expect(rerun.updated).toEqual([]);
      expect(rerun.unchanged).toBe(1);
      expect(rerun.skippedAmbiguous).toHaveLength(1);
      expect(await countRows("applications")).toBe(1);
      expect(await countRows("status_events")).toBe(1);
    }
  });

  it("review fix #1 (round 4, mixC): a job_url-backfill candidate is NOT silently claimed " +
    "when ANOTHER entry in the same batch also contends for that (company, role) -- the " +
    "takeover is skipped+reported instead, and stays stable (no flip-flop, no permanent " +
    "silent skip) across repeated runs", async () => {
    await createUser(OWNER_EMAIL);

    // An earlier export already created a no-URL application (e.g. a
    // "heard from a referral" record with no link).
    const earlierExport = exportOf([
      entry({ co: "LarkbridgeC", role: "Eng", status: "heard", job_url: "NO_URL" }),
    ]);
    const earlier = await importTrackerData(earlierExport, OWNER_EMAIL);
    expect(earlier.created).toBe(1);
    expect(await countRows("applications")).toBe(1);

    // A LATER export re-states that same no-URL entry AND, in the SAME
    // batch, adds a brand-new job_url entry for the identical
    // company+role. The job_url entry's direct lookup misses (it's a
    // new URL), so it would otherwise fall back to backfilling the
    // existing no-URL application -- exactly the ambiguous collision
    // the field guide's posting-vs-referral warning describes, just surfacing a
    // batch later than it would for two brand-new entries.
    const laterExport = exportOf([
      entry({ co: "LarkbridgeC", role: "Eng", status: "heard", job_url: "NO_URL" }),
      entry({
        co: "LarkbridgeC",
        role: "Eng",
        status: "sent",
        job_url: "https://larkbridgec.example/1",
      }),
    ]);

    for (let i = 0; i < 3; i++) {
      const result = await importTrackerData(laterExport, OWNER_EMAIL);

      // Neither entry is allowed to touch the existing application: no
      // creation, no update/takeover, no silent "unchanged" either --
      // both are reported as ambiguous every single time.
      expect(result.created).toBe(0);
      expect(result.updated).toEqual([]);
      expect(result.unchanged).toBe(0);
      expect(result.skippedAmbiguous).toHaveLength(2);
      for (const skipped of result.skippedAmbiguous) {
        expect(skipped).toMatchObject({ company: "LarkbridgeC", role: "Eng" });
      }

      // The pre-existing no-URL application's history is untouched:
      // still exactly one application, still at its original status,
      // still with no job_url -- never silently taken over.
      expect(await countRows("applications")).toBe(1);
      const rows = await pool.query<{ job_url: string | null }>("SELECT job_url FROM applications");
      expect(rows.rows).toEqual([{ job_url: null }]);
      const history = await getApplicationStatusHistory(
        (await pool.query<{ id: string }>("SELECT id FROM applications")).rows[0].id,
      );
      expect(history.map((e) => e.status)).toEqual(["heard_back"]);
    }
  });

  it("review fix #2: a status-change import preserves pre-existing notes (e.g. a manual " +
    "edit) instead of erasing them", async () => {
    const user = await createUser(OWNER_EMAIL);
    const application = await createApplication({
      userId: user.id,
      company: "Acme",
      role: "Eng",
      jobUrl: "https://acme.example/job/1",
      notes: "Original sync notes.\n\nMANUAL EDIT: called the recruiter on Dec 2.",
    });
    await addStatusEvent({ applicationId: application.id, status: "applied", source: "manual" });

    const data = exportOf([
      entry({
        co: "Acme",
        role: "Eng",
        status: "interview",
        job_url: "https://acme.example/job/1",
        need: "Prep for interview",
      }),
    ]);

    await importTrackerData(data, OWNER_EMAIL);

    const row = await pool.query<{ notes: string | null }>(
      "SELECT notes FROM applications WHERE id = $1",
      [application.id],
    );
    const notes = row.rows[0].notes;
    expect(notes).not.toBeNull();
    // The old content survived verbatim...
    expect(notes).toContain("MANUAL EDIT: called the recruiter on Dec 2.");
    // ...and the new entry's content was added, not substituted in place of it.
    expect(notes).toContain("Need: Prep for interview");
  });

  it("review fix #3: an entry that used to be NO_URL and now has a real job_url backfills " +
    "the existing no-URL application's job_url instead of creating a duplicate", async () => {
    const user = await createUser(OWNER_EMAIL);
    // First export: Forgeworks/Platform Engineer has no link yet.
    const firstExport = exportOf([
      entry({ co: "Forgeworks", role: "Platform Engineer", status: "backlog", job_url: "NO_URL" }),
    ]);
    const first = await importTrackerData(firstExport, OWNER_EMAIL);
    expect(first.created).toBe(1);
    expect(await countRows("applications")).toBe(1);

    // Second export (a later day): same job, now with a real URL, and the
    // status has moved on to "sent".
    const secondExport = exportOf([
      entry({
        co: "Forgeworks",
        role: "Platform Engineer",
        status: "sent",
        job_url: "https://forgeworks.example/platform-engineer",
      }),
    ]);
    const second = await importTrackerData(secondExport, OWNER_EMAIL);

    // Still exactly one application -- the URL was backfilled onto the
    // existing row, not used to justify creating a second one.
    expect(await countRows("applications")).toBe(1);
    expect(second.created).toBe(0);
    expect(second.updated).toEqual([
      { company: "Forgeworks", role: "Platform Engineer", from: "backlog", to: "applied" },
    ]);

    const applications = await pool.query<{ job_url: string | null }>(
      "SELECT job_url FROM applications WHERE user_id = $1",
      [user.id],
    );
    expect(applications.rows).toEqual([
      { job_url: "https://forgeworks.example/platform-engineer" },
    ]);

    // A third run of the SAME (second) export must now be a true no-op:
    // the direct job_url lookup finds it this time, so idempotency holds.
    const third = await importTrackerData(secondExport, OWNER_EMAIL);
    expect(third).toMatchObject({ created: 0, updated: [], unchanged: 1, skippedAmbiguous: [] });
    expect(await countRows("applications")).toBe(1);
  });
});
