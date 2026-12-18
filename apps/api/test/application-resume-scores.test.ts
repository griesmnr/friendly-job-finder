import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createApplication,
  createUser,
  linkResumeToUser,
  listResumeScoresForApplications,
  saveJobScore,
  setSelectedResumesForScoring,
} from "../src/db/queries.js";
import type { Resume } from "../src/db/types.js";
import { UNSCORED } from "../src/matching/scoring.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// application_resume_scores (ticket 2b94cb8, epic 2876bb5 child C) through
// the query layer, against a REAL Postgres -- same requirements and
// reasoning as test/applications.test.ts's header.
//
// The MIGRATION's own round trip (constraints, cascades, down()) lives in
// test/migrate-application-resume-scores.test.ts. This file covers what
// outlives that one: the schema-drift guards, which must keep running after
// a newer migration lands (the migration test is gated on being newest and
// stops running then -- the gap ticket 63b9edb's review flagged), and
// saveJobScore / listResumeScoresForApplications's real behaviour.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM application_resume_scores LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `application-resume-scores.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "resumes", "application_resume_scores"]);
});

afterAll(async () => {
  await closePool();
});

/** A linked, named resume for this user. */
async function linkedResume(userId: string, name: string): Promise<Resume> {
  const correlationTokenHash = `scores-test-${randomUUID()}`;
  const created = await createAnonymousResumeUpload({
    correlationTokenHash,
    fileName: `${name}.pdf`,
    contentType: "application/pdf",
    fileBytes: Buffer.from("%PDF-1.4 scores test"),
    name,
  });
  expect(await linkResumeToUser(correlationTokenHash, userId)).toBe(true);
  return created;
}

const FULL_SCORE = {
  matchScore: 76,
  // Four DIFFERENT values, deliberately: the drift guard below asserts
  // this object comes back whole, and four identical numbers would still
  // pass if the read mapped (say) skillsMatch into all four slots. They
  // weight out to exactly 76 ((40*80 + 25*75 + 15*70 + 20*75) / 100 =
  // 76.25), so this fixture's breakdown agrees with its own total.
  components: {
    skillsMatch: 80,
    experienceDepth: 75,
    domainFit: 70,
    keywordCoverage: 75,
  },
  rationale: "Strong overlap on the core stack.",
  levelFit: "overqualified" as const,
  levelFitNote: "Above the posting's stated level.",
  strengths: ["TypeScript", "Postgres"],
  gaps: ["Kubernetes"],
};

describe("schema drift guards (ticket 9758507's pattern, extended to application_resume_scores by 2b94cb8)", () => {
  // Two halves, the same pair test/applications.test.ts and
  // test/resume-management.test.ts already carry for their own tables:
  //
  //  1. The live table's REAL columns match what the query layer assumes.
  //     APPLICATION_RESUME_SCORE_COLUMNS (src/db/queries.ts) ties the
  //     hand-written SELECT list to ApplicationResumeScoreRow at COMPILE
  //     time (`satisfies Record<keyof ..., string>`), which closes the
  //     "added to the Row type, forgot the SELECT" direction -- but says
  //     NOTHING about whether the real table has those columns. That is
  //     the half ticket 63b9edb's review insisted on covering at RUNTIME,
  //     against information_schema, rather than with a `satisfies` type
  //     guard alone: a `satisfies` check compares the SELECT list to a
  //     TYPE, and a migration can drift from both without the compiler
  //     noticing.
  //  2. Every field really comes back with its real value through the real
  //     query function -- a column silently dropped from the SELECT reads
  //     back as `undefined`, which a concrete expected value catches.
  //
  // IMPORTANT: if a field is ever added to (or removed from)
  // ApplicationResumeScoreRow / ApplicationResumeScore, update BOTH.

  it("keeps the application_resume_scores table's real columns in sync with what the score queries assume", async () => {
    const result = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'application_resume_scores'`,
    );
    const actualColumns = result.rows.map((row) => row.column_name).sort();

    // Mirrors APPLICATION_RESUME_SCORE_COLUMNS in src/db/queries.ts -- NOT
    // imported from there on purpose (same reasoning as the identical note
    // in test/applications.test.ts): importing the constant would make
    // this tautological and would catch nothing if the shared constant
    // itself fell out of sync with the real schema. This independent,
    // hand-written list is the actual check.
    expect(actualColumns).toEqual(
      [
        "application_id",
        "resume_id",
        "match_score",
        "component_scores",
        "rationale",
        "level_fit",
        "level_fit_note",
        "strengths",
        "gaps",
        "scored_at",
      ].sort(),
    );
  });

  it("returns every score field with its real value through listResumeScoresForApplications -- not a silently-undefined one (mutation-tested: fails if any column is dropped from the SELECT)", async () => {
    const user = await createUser("score-drift-guard@example.com");
    const resume = await linkedResume(user.id, "Drift Guard Resume");
    expect((await setSelectedResumesForScoring(user.id, [resume.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Drift Guard Co",
      role: "Staff Engineer",
    });
    // A real, non-default value for EVERY field -- including a non-empty
    // level_fit_note and a non-"well_matched" level_fit, so a dropped
    // column reads back `undefined` and fails a concrete assertion rather
    // than coincidentally matching a default.
    await saveJobScore(application.id, resume.id, FULL_SCORE);

    const scores = await listResumeScoresForApplications(user.id, [application.id]);
    const entry = scores.get(application.id)?.[0];

    expect(entry).toEqual({
      resumeId: resume.id,
      resumeName: "Drift Guard Resume",
      matchScore: 76,
      components: {
        skillsMatch: 80,
        experienceDepth: 75,
        domainFit: 70,
        keywordCoverage: 75,
      },
      rationale: "Strong overlap on the core stack.",
      levelFit: "overqualified",
      levelFitNote: "Above the posting's stated level.",
      strengths: ["TypeScript", "Postgres"],
      gaps: ["Kubernetes"],
      scoredAt: entry?.scoredAt,
    });
    expect(entry?.scoredAt).toBeInstanceOf(Date);
  });
});

describe("saveJobScore (ticket 2b94cb8)", () => {
  it("upserts one row per (application, resume) pair -- re-scoring replaces in place and refreshes scored_at, it does not append", async () => {
    const user = await createUser("upsert@example.com");
    const resume = await linkedResume(user.id, "Only Resume");
    const application = await createApplication({
      userId: user.id,
      company: "Upsert Co",
      role: "Engineer",
    });

    await saveJobScore(application.id, resume.id, { ...FULL_SCORE, matchScore: 40 });
    const first = await pool.query<{ scored_at: Date }>(
      "SELECT scored_at FROM application_resume_scores WHERE application_id = $1",
      [application.id],
    );
    expect(first.rows).toHaveLength(1);

    await saveJobScore(application.id, resume.id, { ...FULL_SCORE, matchScore: 90 });
    const second = await pool.query<{ match_score: number; scored_at: Date }>(
      "SELECT match_score, scored_at FROM application_resume_scores WHERE application_id = $1",
      [application.id],
    );
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0].match_score).toBe(90);
    expect(second.rows[0].scored_at.getTime()).toBeGreaterThanOrEqual(
      first.rows[0].scored_at.getTime(),
    );
  });

  it("stores one row PER RESUME for the same application -- the whole point of the table", async () => {
    const user = await createUser("two-resumes@example.com");
    const a = await linkedResume(user.id, "Frontend Resume");
    const b = await linkedResume(user.id, "Backend Resume");
    const application = await createApplication({
      userId: user.id,
      company: "Both Co",
      role: "Engineer",
    });

    await saveJobScore(application.id, a.id, { ...FULL_SCORE, matchScore: 30 });
    await saveJobScore(application.id, b.id, { ...FULL_SCORE, matchScore: 80 });

    const rows = await pool.query<{ resume_id: string; match_score: number }>(
      "SELECT resume_id, match_score FROM application_resume_scores WHERE application_id = $1 ORDER BY match_score",
      [application.id],
    );
    expect(rows.rows).toEqual([
      { resume_id: a.id, match_score: 30 },
      { resume_id: b.id, match_score: 80 },
    ]);
  });

  it("writes NOTHING for UNSCORED (every field null) -- 'not scored' is the absence of a row", async () => {
    const user = await createUser("unscored@example.com");
    const resume = await linkedResume(user.id, "Only Resume");
    const application = await createApplication({
      userId: user.id,
      company: "Unscored Co",
      role: "Engineer",
    });

    await saveJobScore(application.id, resume.id, UNSCORED);

    const rows = await pool.query(
      "SELECT 1 FROM application_resume_scores WHERE application_id = $1",
      [application.id],
    );
    expect(rows.rows).toEqual([]);
  });

  it("never overwrites an existing real score with UNSCORED -- a later failed scoring attempt cannot erase a good result", async () => {
    const user = await createUser("no-erase@example.com");
    const resume = await linkedResume(user.id, "Only Resume");
    const application = await createApplication({
      userId: user.id,
      company: "No Erase Co",
      role: "Engineer",
    });

    await saveJobScore(application.id, resume.id, FULL_SCORE);
    await saveJobScore(application.id, resume.id, UNSCORED);

    const rows = await pool.query<{ match_score: number }>(
      "SELECT match_score FROM application_resume_scores WHERE application_id = $1",
      [application.id],
    );
    expect(rows.rows).toEqual([{ match_score: 76 }]);
  });

  it("throws on a PARTIALLY populated score rather than half-writing it or dropping it silently", async () => {
    const user = await createUser("partial@example.com");
    const resume = await linkedResume(user.id, "Only Resume");
    const application = await createApplication({
      userId: user.id,
      company: "Partial Co",
      role: "Engineer",
    });

    await expect(
      saveJobScore(application.id, resume.id, { ...FULL_SCORE, levelFitNote: null }),
    ).rejects.toThrow(/partial score/);
    expect(
      (
        await pool.query("SELECT 1 FROM application_resume_scores WHERE application_id = $1", [
          application.id,
        ])
      ).rows,
    ).toEqual([]);
  });

  it("rejects a score for a resume that does not exist (foreign key, not a silent no-op)", async () => {
    const user = await createUser("bad-resume@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Bad Resume Co",
      role: "Engineer",
    });
    await expect(saveJobScore(application.id, randomUUID(), FULL_SCORE)).rejects.toMatchObject({
      code: "23503",
    });
  });
});

describe("listResumeScoresForApplications (ticket 2b94cb8)", () => {
  it("returns one entry per CHECKED resume, pending ones included, and nothing for unchecked ones", async () => {
    const user = await createUser("checked-set@example.com");
    const checkedScored = await linkedResume(user.id, "Checked Scored");
    const checkedPending = await linkedResume(user.id, "Checked Pending");
    const unchecked = await linkedResume(user.id, "Unchecked");
    expect(
      (await setSelectedResumesForScoring(user.id, [checkedScored.id, checkedPending.id])).ok,
    ).toBe(true);

    const application = await createApplication({
      userId: user.id,
      company: "Checked Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, checkedScored.id, FULL_SCORE);
    // Scored, but its resume is NOT checked -- must not appear.
    await saveJobScore(application.id, unchecked.id, { ...FULL_SCORE, matchScore: 100 });

    const entries = (await listResumeScoresForApplications(user.id, [application.id])).get(
      application.id,
    );
    expect(entries?.map((entry) => [entry.resumeName, entry.matchScore])).toEqual([
      // Newest upload first (listResumesForUser's order), NOT score order.
      ["Checked Pending", null],
      ["Checked Scored", 76],
    ]);
  });

  it("returns an empty map for no application ids, and omits applications with no checked resumes rather than inventing entries", async () => {
    const user = await createUser("empty-cases@example.com");
    await linkedResume(user.id, "Never Checked");
    // Unchecked EXPLICITLY (ticket 2d37e3f): linking a user's first resume
    // now checks it, so "has resumes, none checked" is no longer the state
    // a fresh link leaves behind -- it is the state a user reaches by
    // unchecking everything in preferences. That is the state this case is
    // about, so it is now set up deliberately instead of relied on as the
    // default.
    expect((await setSelectedResumesForScoring(user.id, [])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Nothing Checked Co",
      role: "Engineer",
    });

    expect(await listResumeScoresForApplications(user.id, [])).toEqual(new Map());
    expect(await listResumeScoresForApplications(user.id, [application.id])).toEqual(new Map());
  });

  it("covers several applications in one call, keyed by application id", async () => {
    const user = await createUser("batch@example.com");
    const resume = await linkedResume(user.id, "Only Resume");
    expect((await setSelectedResumesForScoring(user.id, [resume.id])).ok).toBe(true);
    const first = await createApplication({ userId: user.id, company: "One", role: "Engineer" });
    const second = await createApplication({ userId: user.id, company: "Two", role: "Engineer" });
    await saveJobScore(first.id, resume.id, { ...FULL_SCORE, matchScore: 11 });
    await saveJobScore(second.id, resume.id, { ...FULL_SCORE, matchScore: 22 });

    const scores = await listResumeScoresForApplications(user.id, [first.id, second.id]);
    expect(scores.get(first.id)?.[0].matchScore).toBe(11);
    expect(scores.get(second.id)?.[0].matchScore).toBe(22);
  });

  it("never mixes users: one user's checked resume cannot appear on another user's application", async () => {
    const alice = await createUser("alice-scores@example.com");
    const bob = await createUser("bob-scores@example.com");
    const aliceResume = await linkedResume(alice.id, "Alice Resume");
    const bobResume = await linkedResume(bob.id, "Bob Resume");
    expect((await setSelectedResumesForScoring(alice.id, [aliceResume.id])).ok).toBe(true);
    expect((await setSelectedResumesForScoring(bob.id, [bobResume.id])).ok).toBe(true);

    const aliceApplication = await createApplication({
      userId: alice.id,
      company: "Alice Co",
      role: "Engineer",
    });
    await saveJobScore(aliceApplication.id, aliceResume.id, FULL_SCORE);

    const forAlice = await listResumeScoresForApplications(alice.id, [aliceApplication.id]);
    expect(forAlice.get(aliceApplication.id)?.map((entry) => entry.resumeName)).toEqual([
      "Alice Resume",
    ]);
    // Bob asking about Alice's application gets nothing at all -- not even
    // his own resume names attached to it.
    expect(await listResumeScoresForApplications(bob.id, [aliceApplication.id])).toEqual(new Map());
  });

  it("drops a pair's score when its resume is deleted, leaving the application and its other scores alone (ON DELETE CASCADE)", async () => {
    const user = await createUser("cascade@example.com");
    const doomed = await linkedResume(user.id, "Doomed Resume");
    const survivor = await linkedResume(user.id, "Surviving Resume");
    expect((await setSelectedResumesForScoring(user.id, [doomed.id, survivor.id])).ok).toBe(true);
    const application = await createApplication({
      userId: user.id,
      company: "Cascade Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, doomed.id, { ...FULL_SCORE, matchScore: 10 });
    await saveJobScore(application.id, survivor.id, { ...FULL_SCORE, matchScore: 20 });

    await pool.query("DELETE FROM resumes WHERE id = $1", [doomed.id]);

    const entries = (await listResumeScoresForApplications(user.id, [application.id])).get(
      application.id,
    );
    expect(entries?.map((entry) => [entry.resumeName, entry.matchScore])).toEqual([
      ["Surviving Resume", 20],
    ]);
  });
});
