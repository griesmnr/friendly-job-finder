import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EXPECTED_CASCADE_FOREIGN_KEYS,
  EXPECTED_SET_NULL_FOREIGN_KEYS,
  ResetUserError,
  type UserDataCounts,
  isEntryPoint,
  parseResetUserArgs,
  resetUser,
} from "../scripts/reset-user.js";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { enqueueApplyJob } from "../src/applybot/jobs.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createAnonymousResumeUpload,
  createApplication,
  createSearchRun,
  createSession,
  createUser,
  deleteGoogleOAuthToken,
  deleteSession,
  deleteVoluntaryDisclosures,
  finishSearchRun,
  linkResumeToUser,
  listResumesForUser,
  recordPostingClick,
  saveJobScore,
  saveResumeAnalysis,
  setSelectedResumesForScoring,
  upsertApplicationPreferences,
  upsertSearchPreferences,
  upsertVoluntaryDisclosures,
} from "../src/db/queries.js";
import {
  approveEmailImportCandidate,
  createEmailImportScan,
  recordEmailImportVerdict,
} from "../src/email/import/store.js";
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
  "application_resume_scores",
  "application_postings",
  "tailored_resumes",
  "resumes",
  "search_preferences",
  "seen_job_titles",
  "search_runs",
  "application_preferences",
  "voluntary_disclosures",
  "applybot_jobs",
  // Ticket a7c7578's ApplyBot plan and question tables, children of
  // applybot_jobs. Listed here for the same reason as the email-import
  // tables below: the cascade into them is exactly as untested as it is
  // unlisted.
  "applybot_job_plans",
  "applybot_job_questions",
  // Ticket 6aff263's saved answers and their per-application usage rows.
  // Listed for the reason the comment below gives: a cascade into a table
  // this snapshot does not name is exactly as untested as it is unlisted.
  //
  // CORRECTED by the `fable` review of 6aff263: this said they were "the
  // only rows in the whole list deliberately scoped ACROSS applications",
  // which is false -- `application_preferences`, `voluntary_disclosures`,
  // `resumes`, `search_preferences`, `sessions` and `google_oauth_tokens`
  // all outlive applications too, and the first two are reused on every
  // one. The true claim, and the one that makes listing these necessary, is
  // narrower: NOTHING ELSE IN THIS LIST CASCADES INTO THEM, so no other
  // table's deletion would take them with it.
  "applybot_saved_answers",
  "applybot_saved_answer_uses",
  // Ticket d558d48's email-import tables. Listed here so the "nothing of
  // this user's is left behind" snapshot covers them too -- the cascade
  // into them is exactly as untested as it is unlisted.
  "email_import_scans",
  "email_import_messages",
  "sessions",
  "google_oauth_tokens",
  // Ticket 2533436's click log -- carries its own user_id, like
  // applybot_jobs, so the cascade into it is direct, not through
  // applications.
  "application_posting_clicks",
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

// --------------------------------------------------------------------------
// Ticket 379e4da: timeout policy for every `it()` that calls runCli() above.
//
// INVESTIGATION FINDING (not a race or a leak): reproduced the reported
// flake on purpose, rather than guessing. Started ~30-40 `yes > /dev/null &`
// CPU burners (8-core box) to simulate this project's actual workflow --
// several agents each running their own pg_createcluster + vitest at once
// -- then timed a bare `tsx scripts/reset-user.ts` invocation and this
// whole file under that load:
//
//   idle (no artificial load):        ~190-320ms per tsx invocation
//   load average ~20-40 on 8 cores:  ~1.9-2.1s per tsx invocation (~10x)
//
// That 10x is pure process-startup cost (Node boot + tsx's on-the-fly
// TypeScript transform) losing its CPU slice to contention, not this file or
// reset-user.ts doing anything slower. Every case below just adds up how
// many real tsx subprocesses (plus, for the heaviest case, how many full
// seed/truncate/snapshot rounds) one `it()` block pays for serially, and
// that is the whole size of the effect -- nothing scaled worse than
// linearly, nothing hung, and the suite always finished given enough time.
//
// This also explains why the ad-hoc 20_000ms bump from ticket fb67794
// (the "missing/empty/extra args" and "invoked by any spelling" cases)
// only ever showed up as flaky rather than reliably red: under the load
// above, re-running the 10-subprocess "any spelling" case landed at
// 19_456ms, 19_553ms and 21_258ms (timeout) across three back-to-back
// runs -- i.e. that bump was already sitting right on its own deadline,
// not safely inside it.
//
// POLICY: every CLI-subprocess test below gets an explicit timeout (3rd
// arg to `it`/`it.each`) sized from how many tsx subprocesses it spawns,
// instead of relying on vitest's un-annotated 5000ms default, which was
// never sized for a subprocess-spawning test in the first place:
//
//   ~2.5s of budget per tsx spawn (a generous ~1.25x over the ~2s/spawn
//   measured above) + ~5s of fixed budget for that test's own DB seed/
//   truncate/snapshot work under the same contention, giving every case
//   roughly the measured worst case doubled.
//
// Non-CLI tests (parseResetUserArgs, resetUser() called in-process,
// isEntryPoint) are untouched: they never fork a process, so they were
// never a plausible source of this flake and keep vitest's default.
// --------------------------------------------------------------------------
const TSX_SPAWN_BUDGET_MS = 2_500;
const PER_TEST_DB_OVERHEAD_MS = 5_000;
/** Explicit per-test timeout: see the policy comment above runCli(). */
function cliTimeout(subprocessSpawns: number, dbSetupRounds = 1): number {
  return PER_TEST_DB_OVERHEAD_MS * dbSetupRounds + TSX_SPAWN_BUDGET_MS * subprocessSpawns;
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
    // No user_id of its own -- reached through applications, like
    // status_events (ticket 2b94cb8).
    application_resume_scores: `SELECT to_jsonb(ars)::text AS row FROM application_resume_scores ars
                    JOIN applications a ON a.id = ars.application_id
                    WHERE a.user_id = $1 ORDER BY 1`,
    // Also no user_id of its own, also reached through applications
    // (ticket 50c8135).
    application_postings: `SELECT to_jsonb(ap)::text AS row FROM application_postings ap
                    JOIN applications a ON a.id = ap.application_id
                    WHERE a.user_id = $1 ORDER BY 1`,
    // Also no user_id of its own, also reached through applications
    // (ticket 64d0d83).
    tailored_resumes: `SELECT to_jsonb(tr)::text AS row FROM tailored_resumes tr
                    JOIN applications a ON a.id = tr.application_id
                    WHERE a.user_id = $1 ORDER BY 1`,
    resumes: "SELECT to_jsonb(t)::text AS row FROM resumes t WHERE user_id = $1 ORDER BY 1",
    search_preferences:
      "SELECT to_jsonb(t)::text AS row FROM search_preferences t WHERE user_id = $1 ORDER BY 1",
    // Ticket 43b1ee8: seeded indirectly, by seedUser's
    // upsertSearchPreferences(["Engineer"]) call -- every save records the
    // titles it kept here, so a seeded user has a row without this file
    // needing to know about the write path.
    seen_job_titles:
      "SELECT to_jsonb(t)::text AS row FROM seen_job_titles t WHERE user_id = $1 ORDER BY 1",
    search_runs: "SELECT to_jsonb(t)::text AS row FROM search_runs t WHERE user_id = $1 ORDER BY 1",
    application_preferences:
      "SELECT to_jsonb(t)::text AS row FROM application_preferences t WHERE user_id = $1 ORDER BY 1",
    voluntary_disclosures:
      "SELECT to_jsonb(t)::text AS row FROM voluntary_disclosures t WHERE user_id = $1 ORDER BY 1",
    applybot_jobs:
      "SELECT to_jsonb(t)::text AS row FROM applybot_jobs t WHERE user_id = $1 ORDER BY 1",
    // Both carry their own user_id (ticket a7c7578) -- and cannot carry one
    // that disagrees with their job's owner, because (job_id, user_id) is a
    // composite FK to applybot_jobs (id, user_id). So the direct form is
    // not merely convenient here, it is exact.
    applybot_job_plans:
      "SELECT to_jsonb(t)::text AS row FROM applybot_job_plans t WHERE user_id = $1 ORDER BY 1",
    applybot_job_questions:
      "SELECT to_jsonb(t)::text AS row FROM applybot_job_questions t WHERE user_id = $1 ORDER BY 1",
    // Ticket 6aff263. The answer carries its own user_id; its usage rows do
    // not, and are reached through the ANSWER rather than through
    // `applications` -- the same choice `countUserData` makes, for the same
    // reason (a usage row always has its answer; its application may already
    // have been deleted).
    applybot_saved_answers:
      "SELECT to_jsonb(t)::text AS row FROM applybot_saved_answers t WHERE user_id = $1 ORDER BY 1",
    applybot_saved_answer_uses: `SELECT to_jsonb(u)::text AS row FROM applybot_saved_answer_uses u
                    JOIN applybot_saved_answers sa ON sa.id = u.saved_answer_id
                    WHERE sa.user_id = $1 ORDER BY 1`,
    // Both carry their own user_id (ticket d558d48), so neither needs the
    // join-through-a-parent form status_events and the two score tables use.
    email_import_scans:
      "SELECT to_jsonb(t)::text AS row FROM email_import_scans t WHERE user_id = $1 ORDER BY 1",
    email_import_messages:
      "SELECT to_jsonb(t)::text AS row FROM email_import_messages t WHERE user_id = $1 ORDER BY 1",
    sessions: "SELECT to_jsonb(t)::text AS row FROM sessions t WHERE user_id = $1 ORDER BY 1",
    google_oauth_tokens:
      "SELECT to_jsonb(t)::text AS row FROM google_oauth_tokens t WHERE user_id = $1 ORDER BY 1",
    // Carries its own user_id (ticket 2533436), same direct form as
    // applybot_jobs above.
    application_posting_clicks:
      "SELECT to_jsonb(t)::text AS row FROM application_posting_clicks t WHERE user_id = $1 ORDER BY 1",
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
 * events each, a linked resume, search preferences, two live-search runs
 * (one finished, one still in flight), application preferences, voluntary
 * disclosures (real, non-decline answers), two active sessions and a Google
 * grant.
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
    // One posting snapshot per application (ticket 50c8135), so every
    // table in TABLES really has rows for a seeded user -- which the
    // "--confirm deletes everything" test asserts before it deletes.
    // Written directly rather than through createApplicationFromSearch:
    // these applications are seeded as MANUAL ones (createApplication
    // above), and the point here is the cascade, not the write path.
    await pool.query(
      `INSERT INTO application_postings (application_id, description, location)
       VALUES ($1, $2, $3)`,
      [app.id, `Seeded posting for ${email} ${i}.`, "Portland, OR"],
    );
    // One recorded click per application (ticket 2533436), through the
    // REAL write path (recordPostingClick) rather than raw SQL -- unlike
    // application_postings/tailored_resumes above, this table's write
    // path already exists, so there is no reason to bypass it.
    expect((await recordPostingClick(user.id, app.id, "dashboard_row")).ok).toBe(true);
    // One queued ApplyBot job per application (ticket fb67794).
    expect((await enqueueApplyJob(user.id, app.id, "user")).kind).toBe("enqueued");
  }
  // One fill plan and one outstanding question per ApplyBot job (ticket
  // a7c7578), so every table in TABLES really has rows for a seeded user --
  // same reason as application_postings and tailored_resumes below. Written
  // directly rather than through a real write path: the fill step that
  // produces a plan has not landed, and pausing a job would take it out of
  // 'queued', which is not what the other assertions in this file expect of
  // a seeded user. The point here is the cascade, not the write path.
  for (const job of (
    await pool.query<{ id: string }>("SELECT id FROM applybot_jobs WHERE user_id = $1", [user.id])
  ).rows) {
    await pool.query(
      "INSERT INTO applybot_job_plans (job_id, user_id, plan) VALUES ($1, $2, $3::jsonb)",
      [
        job.id,
        user.id,
        JSON.stringify({
          controls: [{ control: "first-name", action: "fill", preferenceKey: "firstName" }],
        }),
      ],
    );
    await pool.query(
      `INSERT INTO applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, kind)
       VALUES ($1, $2, 1, $3, 'text', 'field')`,
      [job.id, user.id, "Why do you want to work here?"],
    );
  }
  // One saved answer, and one application that used it (ticket 6aff263), so
  // those two tables really have rows for a seeded user -- same reason as
  // every other direct insert here, and a sharper one: the counts for both
  // were added to this script for the first time in that ticket, and a
  // count that is always 0 because nothing seeds it is a count nothing
  // tests. Written directly rather than through `answerApplyJobQuestions`,
  // which would need the job paused and answered and would take it out of
  // 'queued'.
  {
    const saved = await pool.query<{ id: string }>(
      `INSERT INTO applybot_saved_answers (user_id, question_text, answer)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [user.id, "What was your major field of study?", JSON.stringify("Invented Studies")],
    );
    const applications = await pool.query<{ id: string }>(
      "SELECT id FROM applications WHERE user_id = $1 ORDER BY id LIMIT 1",
      [user.id],
    );
    if (applications.rows.length > 0) {
      await pool.query(
        `INSERT INTO applybot_saved_answer_uses (saved_answer_id, application_id)
         VALUES ($1, $2)`,
        [saved.rows[0].id, applications.rows[0].id],
      );
    }
  }
  const resumeHash = uniqueHash("resume");
  await createAnonymousResumeUpload({
    correlationTokenHash: resumeHash,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from(`%PDF-1.4 ${email}`),
  });
  expect(await linkResumeToUser(resumeHash, user.id)).toBe(true);
  // One per-resume match score per application (ticket 2b94cb8), so every
  // table in TABLES really has rows for a seeded user -- which the
  // "--confirm deletes everything" test asserts before it deletes.
  const [seededResume] = await listResumesForUser(user.id);
  expect((await setSelectedResumesForScoring(user.id, [seededResume.id])).ok).toBe(true);
  for (const application of (
    await pool.query<{ id: string }>("SELECT id FROM applications WHERE user_id = $1", [user.id])
  ).rows) {
    await saveJobScore(application.id, seededResume.id, {
      matchScore: 55,
      components: {
        skillsMatch: 55,
        experienceDepth: 55,
        domainFit: 55,
        keywordCoverage: 55,
      },
      rationale: "Seeded score.",
      levelFit: "well_matched",
      levelFitNote: "",
      strengths: ["Seeding"],
      gaps: [],
    });
    // One tailored-resume attempt per application (ticket 64d0d83), so
    // every table in TABLES really has rows for a seeded user -- same
    // reason as application_postings above. Written directly rather than
    // through a real write path: none exists yet (no endpoint, no UI, no
    // AI call -- see that ticket's scope), and the point here is the
    // cascade, not the write path. origin = 'uploaded' with
    // approved_changes NULL commits to NOTHING about the
    // substitution-vs-insertion decision still pending (epic 491aaa0) --
    // it only uses columns that migration finalised.
    // file_size derived from the buffer, not hardcoded: the migration
    // records that nothing enforces it against the actual byte length
    // (same caveat as resumes.file_size), so a fixture with a wrong value
    // would sit here inert until someone adds that CHECK and then fail for
    // a reason that looks unrelated to this seeding.
    const tailoredBytes = Buffer.from(`Seeded for ${email}`);
    await pool.query(
      `INSERT INTO tailored_resumes
         (application_id, resume_id, origin, approved_changes, file_name, content_type, file_size, file_bytes)
       VALUES ($1, $2, 'uploaded', NULL, $3, $4, $5, $6)`,
      [
        application.id,
        seededResume.id,
        "tailored.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        tailoredBytes.byteLength,
        tailoredBytes,
      ],
    );
  }
  // One email-import scan and one classified message for it (ticket
  // d558d48), so every table in TABLES really has rows for a seeded user --
  // same reason as application_postings and tailored_resumes above. Written
  // directly rather than through a real scan: a scan needs a mailbox, and
  // the point here is the cascade, not the write path.
  const seededScan = await pool.query<{ id: string }>(
    `INSERT INTO email_import_scans (user_id, window_start, window_end, lookback_days)
     VALUES ($1, now() - interval '90 days', now(), 90) RETURNING id`,
    [user.id],
  );
  await pool.query(
    `INSERT INTO email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, category, application_confidence,
        company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, 'application', 'application_confirmation', 90, $4, 'Engineer',
             $5, 'example.com', now())`,
    [
      user.id,
      seededScan.rows[0].id,
      uniqueHash("gmail-message"),
      `${email} Co 0`,
      `Careers <careers@${encodeURIComponent(email)}.example.com>`,
    ],
  );
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Engineer"],
    nearLocations: ["Portland"],
    remoteOk: true,
    expandNearbyCities: false,
    dataSources: [],
    minAnnualSalaryUsd: null,
  });
  const finishedRun = await createSearchRun(user.id, "manual");
  expect(
    await finishSearchRun(finishedRun.id, {
      sourceResults: {},
      newApplicationCount: 0,
      error: null,
    }),
  ).not.toBeNull();
  await createSearchRun(user.id, "manual"); // left in flight (completed_at NULL)
  await upsertApplicationPreferences(user.id, {
    ...DEFAULT_APPLICATION_PREFERENCES,
    firstName: email,
    skillRatings: { Python: 7 },
  });
  await upsertVoluntaryDisclosures(user.id, {
    race: "asian",
    gender: "female",
    veteranStatus: "not_a_protected_veteran",
    disabilityStatus: "no_disability",
    pronouns: "she_her",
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
  it(
    "dry run: prints the user and exact counts, exits 0, changes nothing",
    async () => {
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
      expect(stdout).toMatch(/application_resume_scores\s+3\n/);
      expect(stdout).toMatch(/resumes\s+1\n/);
      expect(stdout).toMatch(/search_preferences\s+1\n/);
      // seedUser saves one title ("Engineer"), and every save records the
      // titles it kept (ticket 43b1ee8).
      expect(stdout).toMatch(/seen_job_titles\s+1\n/);
      expect(stdout).toMatch(/search_runs\s+2\n/);
      expect(stdout).toMatch(/application_preferences\s+1\n/);
      expect(stdout).toMatch(/voluntary_disclosures\s+1\n/);
      expect(stdout).toMatch(/applybot_jobs\s+3\n/);
      // One fill plan and one outstanding question per job (ticket a7c7578).
      expect(stdout).toMatch(/applybot_job_plans\s+3\n/);
      expect(stdout).toMatch(/applybot_job_questions\s+3\n/);
      // Ticket 6aff263: one saved answer, and one application that used it
      // (seedUser writes both). THESE TWO ASSERTIONS ARE THE ONLY THING
      // PINNING THEIR COUNT SQL -- found by the `fable` review of this
      // ticket, which mutated both counts to `0` and watched all 46 tests
      // pass. The seeded rows are load-bearing for the cascade snapshot, so
      // deleting them fails loudly; the COUNT of them was pinned nowhere,
      // and the uses count in particular is a join-through-the-saved-answer
      // whose shape is argued for at length in `countUserData`'s own
      // comment and was asserted by nothing at all.
      expect(stdout).toMatch(/applybot_saved_answers\s+1\n/);
      expect(stdout).toMatch(/applybot_saved_answer_uses\s+1\n/);
      expect(stdout).toMatch(/sessions\s+2\n/);
      expect(stdout).toMatch(/google_oauth_tokens\s+1\n/);
      // One click per application (ticket 2533436); TARGET is seeded
      // with 3 applications.
      expect(stdout).toMatch(/application_posting_clicks\s+3\n/);
      expect(stdout).toContain("--confirm");

      expect(await snapshotAll()).toEqual(before);
      // One CLI subprocess (see the timeout policy comment above runCli()).
    },
    cliTimeout(1),
  );

  it(
    "--confirm: deletes the target and everything it owns, leaves another user and anonymous uploads untouched",
    async () => {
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
      expect(stdout).toMatch(/application_resume_scores\s+3\n/);
      expect(stdout).toMatch(/resumes\s+1\n/);
      expect(stdout).toMatch(/search_preferences\s+1\n/);
      expect(stdout).toMatch(/search_runs\s+2\n/);
      expect(stdout).toMatch(/application_preferences\s+1\n/);
      expect(stdout).toMatch(/voluntary_disclosures\s+1\n/);
      expect(stdout).toMatch(/applybot_jobs\s+3\n/);
      // One fill plan and one outstanding question per job (ticket a7c7578).
      expect(stdout).toMatch(/applybot_job_plans\s+3\n/);
      expect(stdout).toMatch(/applybot_job_questions\s+3\n/);
      // Ticket 6aff263, same pair as the dry-run test above and for the
      // same reason -- both counts were mutable to `0` with the whole file
      // green until the `fable` review found it.
      expect(stdout).toMatch(/applybot_saved_answers\s+1\n/);
      expect(stdout).toMatch(/applybot_saved_answer_uses\s+1\n/);
      expect(stdout).toMatch(/sessions\s+2\n/);
      expect(stdout).toMatch(/google_oauth_tokens\s+1/);
      expect(stdout).toMatch(/application_posting_clicks\s+3\n/);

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
      const totals = await pool.query<{
        users: number;
        applications: number;
        status_events: number;
      }>(
        `SELECT (SELECT count(*) FROM users)::int AS users,
              (SELECT count(*) FROM applications)::int AS applications,
              (SELECT count(*) FROM status_events)::int AS status_events`,
      );
      expect(totals.rows[0]).toEqual({ users: 1, applications: 2, status_events: 4 });
      // One CLI subprocess (see the timeout policy comment above runCli()).
    },
    cliTimeout(1),
  );

  it(
    "non-existent email: exits non-zero with a clear message, with or without --confirm, changes nothing",
    async () => {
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
      // Two CLI subprocesses (see the timeout policy comment above runCli()).
    },
    cliTimeout(2),
  );

  it(
    "matches exactly: a differently-cased/padded email is refused (with a hint), not normalised and deleted",
    async () => {
      await seedTwoUsersAndAnonymousResume();
      const before = await snapshotAll();

      const { status, stderr } = runCli([" Target@Example.com", "--confirm"]);

      expect(status).toBe(1);
      expect(stderr).toContain('No user has the email " Target@Example.com" (exact match).');
      expect(stderr).toContain(`A user with "${TARGET}" exists`);
      expect(await snapshotAll()).toEqual(before);
      // One CLI subprocess (see the timeout policy comment above runCli()).
    },
    cliTimeout(1),
  );

  it(
    "missing, empty, extra, or misspelled arguments: exits non-zero, changes nothing",
    async () => {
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
      // Six CLI subprocesses (see the timeout policy comment above runCli()).
      // This is the original 20_000ms ad-hoc bump from ticket fb67794 -- the
      // formula above happens to land on the same number, confirming it was
      // already reasonably sized.
    },
    cliTimeout(6),
  );
});

describe("resetUser safety checks", () => {
  it("the expected foreign-key list matches the migrated schema (a dry run passes the check)", async () => {
    await seedUser(TARGET, 1);
    const result = await resetUser(pool, TARGET, { confirm: false });
    expect(result.mode).toBe("dry-run");
    // 29, not 27, as of ticket 6809999: `tailored_resume_score_ceilings`
    // (migration 1799400000000) reaches the user through TWO parents, like
    // `tailored_resumes` and `application_resume_scores`, so both of its
    // keys have to be declared or assertExpectedForeignKeys refuses to run.
    //
    // 32, NOT 29, AS OF TICKET 6aff263 (migration 1800000000000), and the
    // three new entries are worth naming because this guard is the reason
    // they exist at all: `applybot_saved_answers` carries `user_id`
    // directly, and `applybot_saved_answer_uses` reaches the user through
    // TWO parents -- its saved answer and its application. Without all
    // three declared, `assertExpectedForeignKeys` refuses the whole script,
    // which is exactly what the gate run for that ticket found: the CLI
    // stopped working the moment the migration landed, and said so rather
    // than printing counts that silently left two tables out.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toHaveLength(32);
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "tailored_resume_score_ceilings.application_id -> applications",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "tailored_resume_score_ceilings.resume_id -> resumes",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("applybot_saved_answers.user_id -> users");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "applybot_saved_answer_uses.saved_answer_id -> applybot_saved_answers",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "applybot_saved_answer_uses.application_id -> applications",
    );
    // Tickets 945e806, 904e7bc and 579a412: the three foreign keys into user
    // data that deliberately do NOT cascade. The first two are both on
    // email_import_messages, and both for the same reason -- deleting an
    // application must not destroy the row recording what the app already
    // PAID to learn about that email (its classifier verdict, migration
    // 1798300000000) or what that email has already DONE (its status
    // change, migration 1798500000000). The third, added by this ticket, is
    // application_posting_clicks.application_id: a recorded click is
    // evidence that cannot be reconstructed, so it now outlives the
    // application it points at too (migration 1799100000000). All three are
    // still DECLARED -- the guard refuses to run on any key it does not know
    // about, whatever that key's action -- and declared in the list that says
    // which action to expect, so a key that silently stopped cascading is
    // still caught.
    expect([...EXPECTED_SET_NULL_FOREIGN_KEYS].sort()).toEqual([
      "application_posting_clicks.application_id -> applications",
      "email_import_messages.application_id -> applications",
      "email_import_messages.status_application_id -> applications",
    ]);
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).not.toContain(
      "email_import_messages.application_id -> applications",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).not.toContain(
      "email_import_messages.status_application_id -> applications",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "email_import_messages.scan_id -> email_import_scans",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("email_import_messages.user_id -> users");
    // search_runs (ticket 615f83c) is known, so the guard does not refuse
    // with "Unexpected: search_runs.user_id -> users", and its rows are
    // counted.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("search_runs.user_id -> users");
    expect(result.counts.searchRuns).toBe(2);
    // Same for application_preferences and voluntary_disclosures (ticket
    // 048f161).
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("application_preferences.user_id -> users");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("voluntary_disclosures.user_id -> users");
    expect(result.counts.applicationPreferences).toBe(1);
    expect(result.counts.voluntaryDisclosures).toBe(1);
    // And applybot_jobs (ticket fb67794), which references both users and
    // applications.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("applybot_jobs.user_id -> users");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("applybot_jobs.application_id -> applications");
    // Ticket a7c7578's two tables: THREE entries each. The user_id -> users
    // key is the one that makes deleting the user remove them; the two
    // halves of the composite (job_id, user_id) -> applybot_jobs key are
    // what stop either row naming an owner its job does not have, and
    // assertExpectedForeignKeys renders a composite key one line per
    // referencing column, so both halves must be declared.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("applybot_job_plans.user_id -> users");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("applybot_job_plans.job_id -> applybot_jobs");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("applybot_job_plans.user_id -> applybot_jobs");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("applybot_job_questions.user_id -> users");
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "applybot_job_questions.job_id -> applybot_jobs",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "applybot_job_questions.user_id -> applybot_jobs",
    );
    expect(result.counts.applybotJobPlans).toBe(1);
    expect(result.counts.applybotJobQuestions).toBe(1);
    expect(result.counts.applybotJobs).toBe(1);
    // And application_resume_scores (ticket 2b94cb8) -- the one table here
    // with NO user_id, reaching the user through BOTH of its parents, so
    // both FKs have to be declared or the guard refuses to run at all.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "application_resume_scores.application_id -> applications",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "application_resume_scores.resume_id -> resumes",
    );
    expect(result.counts.applicationResumeScores).toBe(1);
    // And application_postings (ticket 50c8135), which has no user_id
    // either and reaches the user through `applications` alone. seedUser
    // writes one per application, so this user (seeded with 1) has 1.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "application_postings.application_id -> applications",
    );
    expect(result.counts.applicationPostings).toBe(1);
    // And application_posting_clicks (ticket 2533436), which carries its
    // own user_id (direct, like applybot_jobs) AND an application_id
    // (redundant route, also like applybot_jobs -- but SET NULL, not
    // CASCADE, since ticket 579a412: see EXPECTED_SET_NULL_FOREIGN_KEYS's
    // own comment). seedUser writes one click per application via the real
    // write path, so this user (seeded with 1) has 1.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("application_posting_clicks.user_id -> users");
    expect(EXPECTED_SET_NULL_FOREIGN_KEYS).toContain(
      "application_posting_clicks.application_id -> applications",
    );
    expect(result.counts.applicationPostingClicks).toBe(1);
    // And seen_job_titles (ticket 43b1ee8), whose rows this user got from
    // seedUser's own preferences save -- every save records the titles it
    // kept.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("seen_job_titles.user_id -> users");
    expect(result.counts.seenJobTitles).toBe(1);
    // And tailored_resumes (ticket 64d0d83), the same two-parent shape as
    // application_resume_scores above. No real write path exists yet (no
    // endpoint, no UI, no AI call -- out of that ticket's scope), so
    // seedUser seeds one attempt per application directly, the same way it
    // seeds application_postings; this user (seeded with 1 application)
    // has 1.
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain(
      "tailored_resumes.application_id -> applications",
    );
    expect(EXPECTED_CASCADE_FOREIGN_KEYS).toContain("tailored_resumes.resume_id -> resumes");
    expect(result.counts.tailoredResumes).toBe(1);
  });

  it.each([
    "search_runs",
    "application_preferences",
    "voluntary_disclosures",
    "applybot_jobs",
    "applybot_job_plans",
    "applybot_job_questions",
    "seen_job_titles",
  ])("%s.user_id is declared ON DELETE CASCADE in the migrated schema", async (table) => {
    const result = await pool.query<{ on_delete: string }>(
      `SELECT con.confdeltype::text AS on_delete
         FROM pg_constraint con
         JOIN pg_class child ON child.oid = con.conrelid
         JOIN pg_class parent ON parent.oid = con.confrelid
         WHERE con.contype = 'f' AND child.relname = $1 AND parent.relname = 'users'`,
      [table],
    );
    expect(result.rows).toEqual([{ on_delete: "c" }]);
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

type Outcome<T> = { ok: true; value: T } | { ok: false; code: string };

/**
 * Starts `run` (normally one of the app's own query functions from
 * src/db/queries.ts, which run on the shared pool, i.e. on a different
 * connection and transaction from the reset's) and reports whether it gets
 * stuck waiting on a row lock: polls pg_stat_activity until some backend in
 * this database shows wait_event_type 'Lock' ("blocked") or `run` finishes
 * first ("not blocked"). `run`'s own outcome is returned so the test can
 * await it after the reset commits.
 *
 * "Some backend in this database" is unambiguous here: vitest runs test
 * files one at a time (vitest.config.ts, fileParallelism: false), the
 * reset itself is idle inside whichever of its three test hooks opened the
 * window (afterCountForTest, afterUserRowLockForTest or
 * betweenEmailImportTableLocksForTest) rather than waiting, and the check
 * below confirms nothing was already waiting before `run` began.
 */
async function startConcurrent<T>(run: () => Promise<T>): Promise<{
  verdict: "blocked" | "not blocked";
  outcome: Promise<Outcome<T>>;
}> {
  const waitingOnLock = async () =>
    (
      await pool.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND pid <> pg_backend_pid()`,
      )
    ).rows.length > 0;
  if (await waitingOnLock()) throw new Error("a backend was already waiting on a lock");

  let settled = false;
  const outcome: Promise<Outcome<T>> = run().then(
    (value) => ({ ok: true as const, value }),
    (e: { code?: string }) => ({ ok: false as const, code: e.code ?? String(e) }),
  );
  outcome.finally(() => {
    settled = true;
  });
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (settled) return { verdict: "not blocked", outcome };
    if (await waitingOnLock()) return { verdict: "blocked", outcome };
    if (Date.now() > deadline) throw new Error("concurrent operation neither blocked nor finished");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function oneId(sql: string, userId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(sql, [userId]);
  expect(result.rows, sql).toHaveLength(1);
  return result.rows[0].id;
}

describe("resetUser --confirm under concurrent writes: printed counts are exactly what was deleted", () => {
  it("a concurrent status_events insert (addStatusEvent) for one of the user's EXISTING applications waits until the reset commits", async () => {
    const targetId = await seedUser(TARGET, 3);
    const bystanderId = await seedUser(BYSTANDER, 2);
    const appId = await oneId(
      "SELECT id FROM applications WHERE user_id = $1 ORDER BY id LIMIT 1",
      targetId,
    );

    let concurrent: Awaited<ReturnType<typeof startConcurrent>> | undefined;
    const result = await resetUser(pool, TARGET, {
      confirm: true,
      afterCountForTest: async () => {
        // The reset has counted 6 status_events and not yet deleted. Before
        // the applications rows were locked too, this insert went straight
        // through here, the cascade then deleted 7 rows, and 6 was printed.
        concurrent = await startConcurrent(() =>
          addStatusEvent({ applicationId: appId, status: "offer", source: "manual" }),
        );
        expect(concurrent.verdict).toBe("blocked");
      },
    });
    expect(result.counts.statusEvents).toBe(6);
    expect(result.counts.applications).toBe(3);
    // Released by the reset's COMMIT, the insert finds its application
    // gone and fails its foreign-key check, so nothing slipped past.
    expect(await concurrent?.outcome).toEqual({ ok: false, code: "23503" });
    const left = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM status_events");
    expect(left.rows[0].n).toBe(4); // the bystander's 2 applications x 2 events, nothing else
    expect((await snapshotUser(bystanderId)).status_events).toHaveLength(4);
  });

  // One case per row lock lockUserData takes on the user's child tables
  // (the applications lock is covered by the insert test above). Each is a
  // write to one of the user's EXISTING rows in that table, started while
  // the reset holds its locks and has printed-to-be counts in hand. Without
  // that table's lock, nothing else the reset holds stops it: deleting or
  // updating a child row takes no lock on its parent. A delete getting
  // through would remove a row the reset already counted, so the printed
  // count would be one more than the cascade actually deleted.
  //
  // Where the app has a real query for the write, that is what runs. The
  // app never deletes a status event, a resume, a search_preferences row or
  // an application_preferences row, so for those the delete is plain SQL; the row-lock conflict it hits is
  // the same one any future delete path would hit.
  const lockCases: {
    name: string;
    table: (typeof TABLES)[number];
    count: keyof UserDataCounts;
    /** Looks up what to touch (before the reset starts), returns the write. */
    prepare: (targetId: string) => Promise<() => Promise<unknown>>;
    /** What the write does once the reset has committed. */
    after: Outcome<unknown>;
  }[] = [
    {
      name: "status_events: DELETE of one of the user's status events",
      table: "status_events",
      count: "statusEvents",
      prepare: async (targetId) => {
        const id = await oneId(
          `SELECT se.id FROM status_events se JOIN applications a ON a.id = se.application_id
           WHERE a.user_id = $1 ORDER BY se.id LIMIT 1`,
          targetId,
        );
        return async () =>
          (await pool.query("DELETE FROM status_events WHERE id = $1", [id])).rowCount;
      },
      after: { ok: true, value: 0 }, // already gone: the reset deleted it
    },
    {
      name: "application_resume_scores: DELETE of one of the user's per-resume match scores",
      table: "application_resume_scores",
      count: "applicationResumeScores",
      prepare: async (targetId) => {
        const id = await oneId(
          `SELECT ars.application_id AS id FROM application_resume_scores ars
           JOIN applications a ON a.id = ars.application_id
           WHERE a.user_id = $1 ORDER BY ars.application_id LIMIT 1`,
          targetId,
        );
        return async () =>
          (
            await pool.query("DELETE FROM application_resume_scores WHERE application_id = $1", [
              id,
            ])
          ).rowCount;
      },
      after: { ok: true, value: 0 }, // already gone: the reset deleted it
    },
    {
      name: "application_postings: DELETE of one of the user's posting snapshots",
      table: "application_postings",
      count: "applicationPostings",
      prepare: async (targetId) => {
        const id = await oneId(
          `SELECT ap.application_id AS id FROM application_postings ap
           JOIN applications a ON a.id = ap.application_id
           WHERE a.user_id = $1 ORDER BY ap.application_id LIMIT 1`,
          targetId,
        );
        return async () =>
          (await pool.query("DELETE FROM application_postings WHERE application_id = $1", [id]))
            .rowCount;
      },
      after: { ok: true, value: 0 }, // already gone: the reset deleted it
    },
    {
      name: "resumes: DELETE of the user's resume",
      table: "resumes",
      count: "resumes",
      prepare: async (targetId) => {
        const id = await oneId("SELECT id FROM resumes WHERE user_id = $1", targetId);
        return async () => (await pool.query("DELETE FROM resumes WHERE id = $1", [id])).rowCount;
      },
      after: { ok: true, value: 0 },
    },
    {
      name: "resumes: saveResumeAnalysis on the user's resume (the app's real resume write)",
      table: "resumes",
      count: "resumes",
      prepare: async (targetId) => {
        const id = await oneId("SELECT id FROM resumes WHERE user_id = $1", targetId);
        return () => saveResumeAnalysis(id, { suggestedTitles: ["Engineer"], summary: "late" });
      },
      after: { ok: true, value: undefined }, // updates 0 rows: the resume is gone
    },
    {
      name: "search_preferences: DELETE of the user's preferences",
      table: "search_preferences",
      count: "searchPreferences",
      prepare: async (targetId) => async () =>
        (await pool.query("DELETE FROM search_preferences WHERE user_id = $1", [targetId]))
          .rowCount,
      after: { ok: true, value: 0 },
    },
    {
      name: "search_preferences: upsertSearchPreferences for the user (the app's real preferences save)",
      table: "search_preferences",
      count: "searchPreferences",
      prepare: async (targetId) => () =>
        upsertSearchPreferences({
          userId: targetId,
          titleInclude: ["Late"],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
          minAnnualSalaryUsd: null,
        }),
      // The row it would update is gone, so it tries to insert a fresh one
      // and that fails its foreign-key check: the user is gone too.
      after: { ok: false, code: "23503" },
    },
    {
      // Ticket 43b1ee8. The app never deletes one of these rows on its own
      // -- every write to this table goes through
      // upsertSearchPreferences, whose own lock case is directly above --
      // so, like status_events and search_preferences, the delete here is
      // plain SQL hitting the same row lock any future delete path would.
      name: "seen_job_titles: DELETE of one of the user's seen/dismissed titles",
      table: "seen_job_titles",
      count: "seenJobTitles",
      prepare: async (targetId) => async () =>
        (await pool.query("DELETE FROM seen_job_titles WHERE user_id = $1", [targetId])).rowCount,
      after: { ok: true, value: 0 },
    },
    {
      name: "search_runs: finishSearchRun closing the user's in-flight run (a live search finishing mid-reset)",
      table: "search_runs",
      count: "searchRuns",
      prepare: async (targetId) => {
        const id = await oneId(
          "SELECT id FROM search_runs WHERE user_id = $1 AND completed_at IS NULL",
          targetId,
        );
        return () =>
          finishSearchRun(id, { sourceResults: {}, newApplicationCount: 0, error: null });
      },
      after: { ok: true, value: null }, // updates 0 rows: the run is gone
    },
    {
      name: "search_runs: DELETE of the user's finished run",
      table: "search_runs",
      count: "searchRuns",
      prepare: async (targetId) => {
        const id = await oneId(
          "SELECT id FROM search_runs WHERE user_id = $1 AND completed_at IS NOT NULL",
          targetId,
        );
        return async () =>
          (await pool.query("DELETE FROM search_runs WHERE id = $1", [id])).rowCount;
      },
      after: { ok: true, value: 0 },
    },
    {
      name: "application_preferences: DELETE of the user's application preferences",
      table: "application_preferences",
      count: "applicationPreferences",
      prepare: async (targetId) => async () =>
        (await pool.query("DELETE FROM application_preferences WHERE user_id = $1", [targetId]))
          .rowCount,
      after: { ok: true, value: 0 },
    },
    {
      name: "application_preferences: upsertApplicationPreferences for the user (the app's real save)",
      table: "application_preferences",
      count: "applicationPreferences",
      prepare: async (targetId) => () =>
        upsertApplicationPreferences(targetId, { ...DEFAULT_APPLICATION_PREFERENCES }),
      // Like upsertSearchPreferences: the row is gone, the fresh insert
      // fails its foreign-key check because the user is gone too.
      after: { ok: false, code: "23503" },
    },
    {
      name: "voluntary_disclosures: deleteVoluntaryDisclosures (the user wiping just their disclosures)",
      table: "voluntary_disclosures",
      count: "voluntaryDisclosures",
      prepare: async (targetId) => () => deleteVoluntaryDisclosures(targetId),
      after: { ok: true, value: false }, // already gone: the reset deleted it
    },
    {
      name: "voluntary_disclosures: upsertVoluntaryDisclosures for the user (the app's real save)",
      table: "voluntary_disclosures",
      count: "voluntaryDisclosures",
      prepare: async (targetId) => () =>
        upsertVoluntaryDisclosures(targetId, {
          race: "decline_to_answer",
          gender: null,
          veteranStatus: null,
          disabilityStatus: null,
          pronouns: null,
        }),
      after: { ok: false, code: "23503" },
    },
    {
      name: "sessions: deleteSession (logout) of one of the user's sessions",
      table: "sessions",
      count: "sessions",
      prepare: async (targetId) => {
        const session = await pool.query<{ token_hash: string }>(
          "SELECT token_hash FROM sessions WHERE user_id = $1 ORDER BY token_hash LIMIT 1",
          [targetId],
        );
        return () => deleteSession(session.rows[0].token_hash);
      },
      after: { ok: true, value: false },
    },
    {
      name: "google_oauth_tokens: deleteGoogleOAuthToken (Google disconnect) for the user",
      table: "google_oauth_tokens",
      count: "googleOAuthTokens",
      prepare: async (targetId) => () => deleteGoogleOAuthToken(targetId),
      after: { ok: true, value: false },
    },
  ];

  it.each(lockCases)("a concurrent $name waits until the reset commits", async (c) => {
    const targetId = await seedUser(TARGET, 1);
    const bystanderId = await seedUser(BYSTANDER, 1);
    const bystanderBefore = await snapshotUser(bystanderId);
    const seeded = (await snapshotUser(targetId))[c.table].length;
    expect(seeded, `target has ${c.table} rows to begin with`).toBeGreaterThan(0);
    const write = await c.prepare(targetId);

    let concurrent: Awaited<ReturnType<typeof startConcurrent>> | undefined;
    const result = await resetUser(pool, TARGET, {
      confirm: true,
      afterCountForTest: async () => {
        concurrent = await startConcurrent(write);
        expect(concurrent.verdict, `${c.table} row lock must make the write wait`).toBe("blocked");
      },
    });

    // The printed count is every row the user had, and the late write
    // removed none of them, so the reset's delete removed exactly that many.
    expect(result.counts[c.count]).toBe(seeded);
    expect(await concurrent?.outcome).toEqual(c.after);
    expect((await snapshotUser(targetId))[c.table]).toEqual([]);
    expect(await snapshotUser(bystanderId)).toEqual(bystanderBefore);
  });
});

// --------------------------------------------------------------------------
// TICKET 0539b7f: the approve/reset wait-for CYCLE, between two TABLES.
//
// Not the same defect as f4cfe8d's and not fixed by anything f4cfe8d did.
// Both halves order their ROWS identically (`email_import_messages ... ORDER
// BY id`), and the cycle was still real:
//
//   approveEmailImportCandidate  locks the thread's email_import_messages
//                                rows FOR UPDATE, then INSERTs into
//                                `applications` -- whose FK check wants
//                                FOR KEY SHARE on the user's `users` row.
//   resetUser (--confirm)        locks that `users` row FOR UPDATE first,
//                                and reaches email_import_messages late in
//                                lockUserData's table loop.
//
// Approve holds messages and wants users; the reset holds users and wants
// messages. Measured as 40P01. The fix is at the approve site: it now takes
// `users FOR KEY SHARE` -- the lock its own insert was always going to need
// -- BEFORE the thread lock, so it waits holding nothing and the cycle has no
// second edge.
//
// WHY THE SECOND TEST HOOK EXISTS. afterCountForTest runs when the reset
// already holds every row it will touch, so a concurrent transaction can only
// BLOCK on it -- it can never be the other half of a cycle.
// afterUserRowLockForTest stops the reset in the one window that matters:
// users locked, email_import_messages not yet. Both halves of the
// reproduction are therefore the REAL production code paths, not statements
// copied into the test; a hand-written copy of reset's two statements would
// check the test's own premise rather than this repo's.
//
// WHAT MAKES IT DETERMINISTIC (and it is not a sleep). The only wait is
// startConcurrent's poll of pg_stat_activity for an actual lock wait -- a
// condition, not a duration. Its "not blocked" verdict is unreachable here:
// approve must touch the users row on every path (via the FK check before the
// fix, via the explicit lock after it) and the reset is holding that row FOR
// UPDATE, so approve cannot finish while the hook is open. Load can only make
// the poll take more iterations; it cannot let the hook return before approve
// is committed to its position. There are no retries and no threshold-tuned
// timeouts, and the Postgres deadlock detector's own 1s deadlock_timeout
// fires regardless of load -- which side it picks as the victim does not
// matter, because both sides' outcomes are asserted.
// --------------------------------------------------------------------------
describe("approve + reset-user take the users row in the same order (ticket 0539b7f)", () => {
  const CANDIDATE_COMPANY = "Deadlock Probe Industries";
  const CANDIDATE_ROLE = "Staff Platform Engineer";

  /**
   * One more email-import candidate for `userId`, on its own Gmail thread,
   * naming a company and role that match NOTHING seedUser created.
   *
   * Both of those matter. A company/role pair matching an existing
   * application would make approve answer `duplicate` from ed55128's dedup
   * and ROLL BACK before the INSERT INTO applications -- the exact statement
   * whose FK check is one edge of the cycle -- so the test would stop
   * exercising the thing it is named for. seedUser's own message row is
   * deliberately NOT reused for this reason: its company is
   * `${email} Co 0`, which is one of the applications it seeds.
   *
   * A non-null thread_id is also deliberate: it selects approve's
   * thread-wide `WHERE user_id = $1 AND thread_id = $2 ORDER BY id ASC FOR
   * UPDATE` (ticket 7e57bb7), which is the lock shape the ticket is about,
   * rather than the single-row fallback a NULL thread id takes.
   */
  async function seedApprovableCandidate(userId: string): Promise<string> {
    const scan = await pool.query<{ id: string }>(
      "SELECT id FROM email_import_scans WHERE user_id = $1 ORDER BY id LIMIT 1",
      [userId],
    );
    expect(scan.rows).toHaveLength(1);
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO email_import_messages
         (user_id, scan_id, gmail_message_id, thread_id, verdict, category,
          application_confidence, company, role, sender, sender_domain, received_at)
       VALUES ($1, $2, $3, $4, 'application', 'application_confirmation', 93, $5, $6,
               'Careers <careers@deadlock-probe.example.com>', 'deadlock-probe.example.com',
               now())
       RETURNING id::text AS id`,
      [
        userId,
        scan.rows[0].id,
        uniqueHash("gmail-message"),
        `thread-0539b7f-${uniqueHash("thread")}`,
        CANDIDATE_COMPANY,
        CANDIDATE_ROLE,
      ],
    );
    return inserted.rows[0].id;
  }

  function approve(userId: string, messageRowId: string) {
    return approveEmailImportCandidate({
      userId,
      messageRowId,
      company: CANDIDATE_COMPANY,
      role: CANDIDATE_ROLE,
      status: "applied",
      rawNote: "Imported from email (application_confirmation)",
    });
  }

  it("an approve that lands while the reset holds the users row WAITS instead of deadlocking", async () => {
    const targetId = await seedUser(TARGET, 1);
    const bystanderId = await seedUser(BYSTANDER, 1);
    const bystanderBefore = await snapshotUser(bystanderId);
    const messageRowId = await seedApprovableCandidate(targetId);

    let pendingApprove: Awaited<ReturnType<typeof startConcurrent>> | undefined;
    const result = await resetUser(pool, TARGET, {
      confirm: true,
      afterUserRowLockForTest: async () => {
        // The reset holds `users FOR UPDATE` and NOTHING else yet. Before
        // the fix, approve got past its thread lock here and then stalled on
        // the users row with those message rows held -- so the reset's own
        // email_import_messages lock, taken moments later, closed the cycle
        // and Postgres aborted one of them with 40P01.
        pendingApprove = await startConcurrent(() => approve(targetId, messageRowId));
        // True before AND after the fix, so this is NOT the discriminator --
        // only the position changes (the FK check inside the INSERT before,
        // the explicit `users FOR KEY SHARE` before the thread lock after).
        // It is asserted because it is the precondition for the rest: if
        // approve had returned early instead of waiting, nothing below would
        // be measuring a lock interaction at all.
        expect(pendingApprove.verdict).toBe("blocked");
      },
    });

    // THE DISCRIMINATOR, and it is two assertions because either side can be
    // the deadlock's victim. Before the fix one of them carries 40P01: the
    // reset rolling back (resetUser rejects, failing this await) or approve
    // rolling back ({ ok: false, code: "40P01" } below). Nicole sees the
    // second one as a 500 on her click with the candidate still unapproved.
    expect(result.mode).toBe("deleted");
    // `not_found`, not `created`: the reset committed while approve waited,
    // so the users row and the cascade-deleted candidate are both gone by
    // the time approve looks. That is the intended outcome of this race --
    // the account was deleted -- and the route turns it into a 404. The
    // point of the ticket is that it is a clean answer rather than an abort.
    expect(await pendingApprove?.outcome).toEqual({
      ok: true,
      value: { outcome: "not_found" },
    });

    // Nothing of the approve leaked past the reset, and no other account was
    // touched.
    const targetAfter = await snapshotUser(targetId);
    for (const table of TABLES) {
      expect(targetAfter[table], `target ${table} after`).toEqual([]);
    }
    expect(await snapshotUser(bystanderId)).toEqual(bystanderBefore);
  });

  it("the same candidate really does reach the INSERT when no reset is in flight", async () => {
    // KEEPS THE TEST ABOVE HONEST. Its `blocked` verdict is satisfied by
    // approve waiting at EITHER position, and after the fix approve waits on
    // the users row before it has evaluated dedup at all -- so a fixture
    // that silently stopped reaching `INSERT INTO applications` (a company
    // that started matching a seeded application, say) would leave that test
    // green while it no longer reproduced anything. This one pins the
    // fixture: the same candidate, approved with nothing contending,
    // actually creates the application whose FK check is one edge of the
    // cycle.
    const targetId = await seedUser(TARGET, 1);
    const messageRowId = await seedApprovableCandidate(targetId);

    const outcome = await approve(targetId, messageRowId);
    expect(outcome.outcome).toBe("created");
    const created = await pool.query<{ company: string; role: string | null }>(
      "SELECT company, role FROM applications WHERE user_id = $1 AND origin = 'email'",
      [targetId],
    );
    expect(created.rows).toEqual([{ company: CANDIDATE_COMPANY, role: CANDIDATE_ROLE }]);
  });
});

// --------------------------------------------------------------------------
// THE SECOND MEASURED DEADLOCK (ticket d09a192), and it is 0539b7f's mirror
// image rather than a repeat of it.
//
// recordEmailImportVerdict's ON CONFLICT DO UPDATE SET scan_id locks the
// EXISTING email_import_messages row and then, at end of statement, its
// foreign-key check wants FOR KEY SHARE on the NEW email_import_scans row:
// CHILD then PARENT, in one autocommit statement. This script used to lock
// email_import_scans before email_import_messages -- parent then child,
// because "parents first" is the conventional discipline and is what every
// other pair in lockUserData follows. Following it on this pair is precisely
// what INVERTED it against the application, so the reset held the scan row
// and wanted the message row while the upsert held the message row and
// wanted the scan row. Measured as 40P01.
//
// The fix is in lockUserData: the two email-import tables are now locked
// CHILD FIRST. See EMAIL_IMPORT_TABLES in scripts/reset-user.ts for why that
// end of the pair was chosen (it also fixes claimExaminedMessages, which has
// the identical shape and is reached far more often) and for why parents-first
// was buying nothing here in the first place.
//
// WHY A THIRD TEST HOOK. afterCountForTest runs when the reset already holds
// every row, so a concurrent transaction can only block on it and can never
// close a cycle. afterUserRowLockForTest runs when only the `users` row is
// held -- and this upsert does not re-check the users foreign key at all
// (user_id is unchanged, so Postgres skips that RI check), so it sails past a
// held users row without contending. The window is strictly between the two
// email-import locks, and betweenEmailImportTableLocksForTest is the only way
// to stop the script inside it. Both halves of the reproduction are therefore
// the REAL production code paths, not statements copied into the test.
//
// WHAT MAKES IT DETERMINISTIC. The only wait is startConcurrent's poll of
// pg_stat_activity for an actual lock wait -- a condition, not a duration.
// "Not blocked" is unreachable: before the fix the upsert must take FOR KEY
// SHARE on a scan row the reset holds FOR UPDATE, and after the fix it must
// take a tuple lock on a message row the reset holds FOR UPDATE, so on both
// sides of the fix it cannot finish while the hook is open. Load only adds
// poll iterations. Postgres's own 1s deadlock_timeout fires regardless of
// load, and which side it picks as victim does not matter because both sides'
// outcomes are asserted.
// --------------------------------------------------------------------------
describe("a re-scan's verdict upsert and reset-user agree on email-import table order (ticket d09a192)", () => {
  /** seedUser's one stored message, and the scan it currently belongs to. */
  async function storedMessage(
    userId: string,
  ): Promise<{ gmailMessageId: string; scanId: string }> {
    const result = await pool.query<{ gmail_message_id: string; scan_id: string }>(
      "SELECT gmail_message_id, scan_id::text AS scan_id FROM email_import_messages WHERE user_id = $1",
      [userId],
    );
    expect(result.rows).toHaveLength(1);
    return { gmailMessageId: result.rows[0].gmail_message_id, scanId: result.rows[0].scan_id };
  }

  /**
   * A SECOND scan for the same user, through the real createEmailImportScan.
   * A second scan is the whole premise: the upsert only re-points `scan_id`,
   * and so only takes the parent's FOR KEY SHARE, when the new scan differs
   * from the stored one -- Postgres skips an RI check whose key did not
   * change, so a re-scan under the SAME scan id contends with nothing.
   */
  async function secondScan(userId: string) {
    return createEmailImportScan({
      userId,
      windowStart: new Date(Date.now() - 90 * 24 * 3600 * 1000),
      windowEnd: new Date(),
      lookbackDays: 90,
    });
  }

  function reScanVerdict(userId: string, scanId: string, gmailMessageId: string) {
    return recordEmailImportVerdict({
      userId,
      scanId,
      gmailMessageId,
      threadId: `thread-d09a192-${gmailMessageId}`,
      // Deliberately DISAGREEING with the stored verdict ('application', 90).
      // The ON CONFLICT branch keeps what it had, so a row that still reads
      // 'application' afterwards proves the DO UPDATE path ran rather than a
      // plain insert -- which is what the second test below checks.
      verdict: "not_application",
      uncertainReason: null,
      category: "other",
      applicationConfidence: 3,
      company: null,
      role: null,
      sender: "Careers <careers@d09a192.example.com>",
      senderDomain: "d09a192.example.com",
      receivedAt: new Date(),
    });
  }

  it("a verdict upsert re-pointing a stored message at a second scan WAITS instead of deadlocking", async () => {
    const targetId = await seedUser(TARGET, 1);
    const bystanderId = await seedUser(BYSTANDER, 1);
    const bystanderBefore = await snapshotUser(bystanderId);
    const { gmailMessageId, scanId: firstScanId } = await storedMessage(targetId);
    const second = await secondScan(targetId);
    expect(second.id).not.toBe(firstScanId);

    let pendingUpsert: Awaited<ReturnType<typeof startConcurrent>> | undefined;
    const result = await resetUser(pool, TARGET, {
      confirm: true,
      betweenEmailImportTableLocksForTest: async () => {
        // Before the fix the reset holds email_import_scans and NOT
        // email_import_messages here, so the upsert got its tuple lock on the
        // message row and then stalled on the second scan's row -- and the
        // reset's own email_import_messages lock, taken moments later, closed
        // the cycle. After the fix the two are the other way round and the
        // upsert stalls on the message row while the reset needs nothing it
        // holds.
        pendingUpsert = await startConcurrent(() =>
          reScanVerdict(targetId, second.id, gmailMessageId),
        );
        // True on BOTH sides of the fix, so this is NOT the discriminator --
        // only which row the upsert waits on changes. It is asserted because
        // it is the precondition for everything below: an upsert that
        // returned instead of waiting would not be measuring a lock
        // interaction at all.
        expect(pendingUpsert.verdict).toBe("blocked");
      },
    });

    // THE DISCRIMINATOR, and it is two assertions because either side can be
    // the deadlock's victim. Before the fix one of them carries 40P01: the
    // reset rolling back (resetUser rejects, failing this await) or the
    // upsert rolling back (code '40P01' instead of '23503' below).
    expect(result.mode).toBe("deleted");
    // 23503, not success and not 40P01. The reset committed while the upsert
    // waited, so by the time it retries, the message row, the scan row and
    // the users row are all gone and its insert violates a foreign key. THAT
    // IS THE HONEST OUTCOME, not a consolation prize: the account was deleted
    // mid-scan, so there is nowhere for the verdict to go. What the fix buys
    // is that the failure is a deterministic foreign-key violation naming the
    // real cause, on the side that genuinely lost its data -- instead of a
    // deadlock abort that could equally well have been the reset Nicole
    // asked for.
    expect(await pendingUpsert?.outcome).toEqual({ ok: false, code: "23503" });

    // Nothing of the upsert leaked past the reset, and no other account was
    // touched.
    const targetAfter = await snapshotUser(targetId);
    for (const table of TABLES) {
      expect(targetAfter[table], `target ${table} after`).toEqual([]);
    }
    expect(await snapshotUser(bystanderId)).toEqual(bystanderBefore);
  });

  it("the same upsert really does take the ON CONFLICT path when no reset is in flight", async () => {
    // KEEPS THE TEST ABOVE HONEST. Its `blocked` verdict is satisfied by the
    // upsert waiting anywhere, and a fixture that stopped hitting ON CONFLICT
    // -- a mistyped gmail_message_id, say -- would become a plain INSERT,
    // which blocks on the users row the reset has held since its first
    // statement and then fails 23503 just the same. That test would stay
    // green while reproducing nothing. This one pins the fixture: the same
    // call, uncontended, re-points the EXISTING row and keeps its verdict.
    const targetId = await seedUser(TARGET, 1);
    const { gmailMessageId, scanId: firstScanId } = await storedMessage(targetId);
    const second = await secondScan(targetId);

    const row = await reScanVerdict(targetId, second.id, gmailMessageId);
    expect(row.scanId).toBe(second.id);
    // The verdict handed in was 'not_application'; the stored one wins. Only
    // the DO UPDATE branch can produce that, so this is proof the statement
    // took the conflict path and not the insert path.
    expect(row.verdict).toBe("application");
    const rows = await pool.query<{ scan_id: string }>(
      "SELECT scan_id::text AS scan_id FROM email_import_messages WHERE user_id = $1",
      [targetId],
    );
    expect(rows.rows).toEqual([{ scan_id: second.id }]);
    expect(second.id).not.toBe(firstScanId);
  });
});

describe("isEntryPoint", () => {
  const self = fileURLToPath(new URL("../scripts/reset-user.ts", import.meta.url));

  it("trusts import.meta.main whenever Node sets it, whatever argv[1] says", () => {
    expect(isEntryPoint(true, "/no/such/reset-user", self)).toBe(true);
    expect(isEntryPoint(true, join(API_DIR, "scripts/reset-user.js"), self)).toBe(true);
    expect(isEntryPoint(false, self, self)).toBe(false);
  });

  it("without import.meta.main (older Node, and vitest): compares real paths", () => {
    expect(isEntryPoint(undefined, self, self)).toBe(true);
    expect(isEntryPoint(undefined, TSX, self)).toBe(false);
    expect(isEntryPoint(undefined, undefined, self)).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "reset-user-entry-"));
    try {
      symlinkSync(self, join(dir, "linked.ts"));
      expect(isEntryPoint(undefined, join(dir, "linked.ts"), self)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without import.meta.main, refuses loudly instead of guessing when argv[1] is not a file", () => {
    for (const spelling of ["scripts/reset-user", "scripts/reset-user.js"]) {
      expect(() => isEntryPoint(undefined, join(API_DIR, spelling), self)).toThrow(ResetUserError);
      expect(() => isEntryPoint(undefined, join(API_DIR, spelling), self)).toThrow(
        /Could not tell whether reset-user is being run as a script.*Nothing was changed/s,
      );
    }
  });
});

describe("reset-user CLI invoked by any spelling tsx runs as this script", () => {
  it(
    "behaves exactly as via the real path, for a dry run and for --confirm (symlinks, no extension, .js extension)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "reset-user-symlink-"));
      try {
        const realScript = join(API_DIR, SCRIPT);
        symlinkSync(realScript, join(dir, "linked-file.ts"));
        symlinkSync(join(API_DIR, "scripts"), join(dir, "linked-dir"));
        const variants = {
          realPath: SCRIPT,
          symlinkedFile: join(dir, "linked-file.ts"),
          symlinkedDirectory: join(dir, "linked-dir", "reset-user.ts"),
          // Neither of these names an existing file: only tsx's resolver
          // maps them to reset-user.ts. Both used to exit 0 having done
          // nothing at all.
          noExtension: "scripts/reset-user",
          jsExtension: "scripts/reset-user.js",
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
        for (const name of Object.keys(variants)) {
          expect(outputs[name], `${name} output`).toEqual(outputs.realPath);
        }
        expect(outputs.realPath).toMatchObject({
          dry: { status: 0, stderr: "" },
          confirm: { status: 0, stderr: "" },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // Ten CLI subprocesses (five spellings x dry run + --confirm) PLUS five
      // full truncate/seedUser/snapshotAll/snapshotUser rounds, one per
      // spelling (see the timeout policy comment above runCli()).
      //
      // This is the case ticket 379e4da's own reproduction actually caught
      // failing: the original 20_000ms ad-hoc bump from ticket fb67794 was
      // NOT enough margin -- three back-to-back runs under artificial load
      // landed at 19_456ms, 19_553ms and 21_258ms (the last one timing out),
      // i.e. that bump was sitting right on its own deadline. The formula
      // above (dbSetupRounds=5) gives this case roughly double the worst
      // measured time instead.
    },
    cliTimeout(10, 5),
  );
});
