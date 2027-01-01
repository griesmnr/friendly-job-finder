import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import {
  ACTIVE_STATUSES,
  abandonApplyJob,
  beginApplyJobSubmit,
  claimNextApplyJob,
  enqueueApplyJob,
  findActiveApplyBotJobsForApplications,
  findApplyJob,
  findLastApplyBotOutcomesForApplications,
  listApplyJobsNeedingInputForUser,
  markApplyJobFilling,
  markApplyJobSubmitted,
  markApplyJobSucceeded,
  pauseApplyJobForQuestions,
  recordApplyJobError,
} from "../src/applybot/jobs.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createAnonymousResumeUpload,
  createApplication,
  createApplicationFromSearch,
  createSession,
  createUser,
  getApplicationStatusHistory,
  getCurrentApplicationStatus,
  linkResumeToUser,
  listApplicationsForUser,
  listResumeScoresForApplications,
  listResumesForUser,
  saveJobScore,
  setSelectedResumesForScoring,
} from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/db.test.ts and test/auth.test.ts's
// headers. See test/db.test.ts for setup steps if these fail to connect.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM applications LIMIT 0");
    await pool.query("SELECT 1 FROM resumes LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `applications.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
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
    "resumes",
    "application_resume_scores",
    // Ticket 6b20ce5's own tests exercise createApplicationFromSearch,
    // which writes a posting snapshot alongside the application it
    // creates/upgrades.
    "application_postings",
    // Ticket b3235ef's POST /applications/:id/applybot-jobs and
    // GET /applybot/jobs/queue tests write real applybot_jobs rows (and,
    // via pauseApplyJobForQuestions, applybot_job_questions rows -- caught
    // by CASCADE, not listed separately).
    "applybot_jobs",
  ]);
});

afterAll(async () => {
  await closePool();
});

/**
 * Establishes a session for a user directly through the query layer,
 * bypassing the Google sign-in flow -- these tests are about /applications, not
 * sign-in (already covered by test/auth.test.ts), so going straight to a
 * session keeps each test focused on what it's actually checking.
 *
 * ALSO links a resume to the user directly through the query layer, for the
 * same reason: GET /applications is now gated on requireResume as well as
 * requireSession (ticket 95e99a7), and every test below except the
 * dedicated "no resume" describe block is about applications data, not the
 * resume gate -- so they all need a resume-having user to even reach the
 * handler. The "no resume" gate itself is covered on its own below.
 */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  await createAnonymousResumeUpload({
    correlationTokenHash: `test-resume-for-${userId}`,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("test resume bytes"),
  });
  await linkResumeToUser(`test-resume-for-${userId}`, userId);
  return token;
}

/**
 * Checks the resume signInAs linked for scoring, and returns its id --
 * ticket 2b94cb8. Scores are keyed by (application, resume), and the
 * dashboard only surfaces scores for CHECKED resumes (epic 2876bb5
 * decision 3), so a test about scores has to say which resume is checked.
 *
 * Idempotent since ticket 2d37e3f, which checks a user's FIRST resume as
 * it links it: signInAs links exactly one resume, so that resume is
 * already checked by the time this runs, and this re-asserts the same
 * single-resume checked set rather than changing anything. It is kept, and
 * kept explicit at every call site that cares, because "which resume is
 * checked" is the premise those tests rest on -- it should be stated by
 * the test, not inherited from whatever the link path happens to do.
 */
async function checkResumeForScoring(userId: string): Promise<string> {
  const resumes = await listResumesForUser(userId);
  if (resumes.length !== 1) {
    throw new Error(`checkResumeForScoring: expected exactly 1 resume, got ${resumes.length}`);
  }
  const result = await setSelectedResumesForScoring(userId, [resumes[0].id]);
  if (!result.ok) throw new Error(`checkResumeForScoring: ${result.reason}`);
  return resumes[0].id;
}

describe("GET /applications", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/applications" });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("rejects a bogus session cookie the same way as no cookie", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: "not-a-real-session-token" },
    });

    expect(response.statusCode).toBe(401);
  });

  it("returns an empty list -- not an error, not a 404 -- for a user with no applications", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("empty@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    });
  });

  it("returns the user's applications with current status and status history", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("has-apps@example.com");
    const token = await signInAs(user.id);

    const application = await createApplication({
      userId: user.id,
      company: "Acme Corp",
      role: "Staff Engineer",
      notes: "Referred by a friend",
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      detectedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "interviewing",
      source: "email",
      detectedAt: new Date("2026-01-05T00:00:00Z"),
      rawNote: "Recruiter screen scheduled",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{
        id: string;
        company: string;
        role: string;
        notes: string | null;
        currentStatus: string | null;
        statusHistory: Array<{ status: string; source: string; rawNote: string | null }>;
      }>;
      pagination: { limit: number; offset: number; total: number };
    };

    expect(body.pagination).toEqual({ limit: 20, offset: 0, total: 1 });
    expect(body.applications).toHaveLength(1);
    const returned = body.applications[0];
    expect(returned.id).toBe(application.id);
    expect(returned.company).toBe("Acme Corp");
    expect(returned.role).toBe("Staff Engineer");
    expect(returned.notes).toBe("Referred by a friend");
    expect(returned.currentStatus).toBe("interviewing");
    expect(returned.statusHistory.map((event) => event.status)).toEqual([
      "applied",
      "interviewing",
    ]);
    expect(returned.statusHistory[1].source).toBe("email");
    expect(returned.statusHistory[1].rawNote).toBe("Recruiter screen scheduled");
  });

  it("returns jobUrl for an application that has one, and null for one that doesn't (ticket f33049c)", async () => {
    // Regression coverage for a real gap this ticket found: the SELECT
    // behind listApplicationsForUser never fetched job_url at all, even
    // though Application/ApplicationRow's types both declared it present --
    // so GET /applications silently returned `jobUrl: undefined` for every
    // application, not `null`, before this ticket's fix.
    const app = buildApp({ logger: false });
    const user = await createUser("has-job-url@example.com");
    const token = await signInAs(user.id);

    const withUrl = await createApplication({
      userId: user.id,
      company: "Acme Corp",
      role: "Staff Engineer",
      jobUrl: "https://jobs.example.com/acme/staff-engineer",
    });
    const withoutUrl = await createApplication({
      userId: user.id,
      company: "Beta Inc",
      role: "PM",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; jobUrl: string | null }>;
    };
    const returnedWithUrl = body.applications.find((a) => a.id === withUrl.id);
    const returnedWithoutUrl = body.applications.find((a) => a.id === withoutUrl.id);
    expect(returnedWithUrl?.jobUrl).toBe("https://jobs.example.com/acme/staff-engineer");
    expect(returnedWithoutUrl?.jobUrl).toBeNull();
  });

  it("returns all six per-resume score fields for a scored application, and all six null for one that hasn't been scored yet (ticket 12f2508; re-keyed to a resume by 2b94cb8; flat shim removed by 5326e01)", async () => {
    // Ticket 12f2508 wired these six fields onto GET /applications, flat
    // on the application itself. Ticket 2b94cb8 moved the underlying
    // storage to application_resume_scores, one row per (application,
    // resume) pair, and kept the six fields flat (derived from the
    // best-scoring CHECKED resume) as a compatibility shim for apps/web.
    // Ticket 5326e01 (child F, the Bars card) removed that shim -- the six
    // fields now live ONLY inside each `resumeScores` entry, never flat on
    // the application. Checks both halves of the "not yet scored" contract
    // there: a genuinely scored resume round-trips every field, and an
    // unscored one comes back with real nulls (never 0, an empty string,
    // or an empty array -- any of which would misreport "pending" as
    // "scored with a zero/empty result").
    const app = buildApp({ logger: false });
    const user = await createUser("scored-apps@example.com");
    const token = await signInAs(user.id);
    const resumeId = await checkResumeForScoring(user.id);

    const scored = await createApplication({
      userId: user.id,
      company: "Scored Co",
      role: "Senior Engineer",
    });
    await saveJobScore(scored.id, resumeId, {
      matchScore: 87,
      components: {
        skillsMatch: 87,
        experienceDepth: 87,
        domainFit: 87,
        keywordCoverage: 87,
      },
      rationale: "Strong backend overlap; missing recent Kubernetes experience.",
      levelFit: "well_matched",
      levelFitNote: "Posting's level matches this candidate's experience.",
      strengths: ["Node.js", "Postgres"],
      gaps: ["Kubernetes"],
    });
    const unscored = await createApplication({
      userId: user.id,
      company: "Unscored Co",
      role: "Staff Engineer",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{
        id: string;
        resumeScores: Array<{
          matchScore: number | null;
          rationale: string | null;
          levelFit: string | null;
          levelFitNote: string | null;
          strengths: string[] | null;
          gaps: string[] | null;
        }>;
      }>;
    };
    const returnedScored = body.applications.find((a) => a.id === scored.id);
    const returnedUnscored = body.applications.find((a) => a.id === unscored.id);
    const scoredEntry = returnedScored?.resumeScores[0];
    const unscoredEntry = returnedUnscored?.resumeScores[0];

    expect(returnedScored?.resumeScores).toHaveLength(1);
    expect(scoredEntry?.matchScore).toBe(87);
    expect(scoredEntry?.rationale).toBe(
      "Strong backend overlap; missing recent Kubernetes experience.",
    );
    expect(scoredEntry?.levelFit).toBe("well_matched");
    expect(scoredEntry?.levelFitNote).toBe("Posting's level matches this candidate's experience.");
    expect(scoredEntry?.strengths).toEqual(["Node.js", "Postgres"]);
    expect(scoredEntry?.gaps).toEqual(["Kubernetes"]);

    expect(returnedUnscored?.resumeScores).toHaveLength(1);
    expect(unscoredEntry?.matchScore).toBeNull();
    expect(unscoredEntry?.rationale).toBeNull();
    expect(unscoredEntry?.levelFit).toBeNull();
    expect(unscoredEntry?.levelFitNote).toBeNull();
    expect(unscoredEntry?.strengths).toBeNull();
    expect(unscoredEntry?.gaps).toBeNull();
  });

  it("does NOT carry the six flat match-scoring fields anywhere on the top-level application (ticket 5326e01 shim removal)", async () => {
    // The entire premise of removing the shim was that dropping it would
    // NOT be a compile error in apps/web (shared's ApplicationResponse
    // type changed along with it) -- TypeScript can't catch a missing
    // reader here, so the absence itself needs a runtime assertion, not
    // just the type change (opus review, "worth taking"). `as unknown`
    // deliberately widens past this test file's own narrower response
    // types elsewhere so `toHaveProperty`/`not.toHaveProperty` can check
    // the REAL wire object, not a shape TypeScript already narrowed away.
    const app = buildApp({ logger: false });
    const user = await createUser("shim-removed@example.com");
    const token = await signInAs(user.id);
    const resumeId = await checkResumeForScoring(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Shim Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, resumeId, {
      matchScore: 87,
      components: {
        skillsMatch: 87,
        experienceDepth: 87,
        domainFit: 87,
        keywordCoverage: 87,
      },
      rationale: "r",
      levelFit: "well_matched",
      levelFitNote: "",
      strengths: [],
      gaps: [],
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { applications: unknown[] };
    const returned = body.applications[0] as Record<string, unknown>;

    expect(returned).toHaveProperty("bestMatchScore");
    expect(returned).toHaveProperty("resumeScores");
    expect(returned).not.toHaveProperty("matchScore");
    expect(returned).not.toHaveProperty("rationale");
    expect(returned).not.toHaveProperty("levelFit");
    expect(returned).not.toHaveProperty("levelFitNote");
    expect(returned).not.toHaveProperty("strengths");
    expect(returned).not.toHaveProperty("gaps");
  });

  it("returns one resumeScores entry per CHECKED resume -- scored and not-yet-scored -- plus bestMatchScore (ticket 2b94cb8)", async () => {
    // The payload child F (the Bars card) renders without a second round
    // trip: the checked set, each resume's display name, and each score.
    const app = buildApp({ logger: false });
    const user = await createUser("resume-scores@example.com");
    const token = await signInAs(user.id);
    const firstResumeId = await checkResumeForScoring(user.id);
    const second = await createAnonymousResumeUpload({
      correlationTokenHash: `second-resume-${user.id}`,
      fileName: "Backend_Resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("second resume bytes"),
      name: "Backend Resume",
    });
    await linkResumeToUser(`second-resume-${user.id}`, user.id);
    const selected = await setSelectedResumesForScoring(user.id, [firstResumeId, second.id]);
    expect(selected.ok).toBe(true);

    const application = await createApplication({
      userId: user.id,
      company: "Two Resumes Co",
      role: "Staff Engineer",
    });
    // Only the SECOND resume is scored; the first stays checked-but-pending.
    await saveJobScore(application.id, second.id, {
      matchScore: 0,
      components: {
        skillsMatch: 0,
        experienceDepth: 0,
        domainFit: 0,
        keywordCoverage: 0,
      },
      rationale: "Nothing in common.",
      levelFit: "underqualified",
      levelFitNote: "Well below the posting's stated level.",
      strengths: [],
      gaps: ["Everything"],
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{
        id: string;
        bestMatchScore: number | null;
        resumeScores: Array<{
          resumeId: string;
          resumeName: string;
          matchScore: number | null;
          rationale: string | null;
          levelFit: string | null;
          levelFitNote: string | null;
          strengths: string[] | null;
          gaps: string[] | null;
          scoredAt: string | null;
        }>;
      }>;
    };
    const returned = body.applications.find((a) => a.id === application.id);
    expect(returned?.resumeScores).toHaveLength(2);

    // Newest upload first, matching listResumesForUser's own order -- a
    // resume's bar must not move from card to card.
    const [newest, oldest] = returned?.resumeScores ?? [];
    expect(newest.resumeId).toBe(second.id);
    expect(newest.resumeName).toBe("Backend Resume");
    // A REAL ZERO, not null: the whole null-vs-zero distinction ticket
    // 12f2508 established. `toBe(0)` fails if 0 were ever collapsed to
    // null (or to undefined by a dropped column).
    expect(newest.matchScore).toBe(0);
    expect(newest.rationale).toBe("Nothing in common.");
    expect(newest.levelFit).toBe("underqualified");
    expect(newest.levelFitNote).toBe("Well below the posting's stated level.");
    expect(newest.strengths).toEqual([]);
    expect(newest.gaps).toEqual(["Everything"]);
    expect(typeof newest.scoredAt).toBe("string");

    // Checked but never scored: every score field null TOGETHER, and the
    // entry is still present so the UI can draw a pending bar for it.
    expect(oldest.resumeId).toBe(firstResumeId);
    expect(oldest.matchScore).toBeNull();
    expect(oldest.rationale).toBeNull();
    expect(oldest.levelFit).toBeNull();
    expect(oldest.levelFitNote).toBeNull();
    expect(oldest.strengths).toBeNull();
    expect(oldest.gaps).toBeNull();
    expect(oldest.scoredAt).toBeNull();

    // The winner is the best REAL score, so a lone 0 wins over a pending
    // resume rather than losing to it.
    expect(returned?.bestMatchScore).toBe(0);
  });

  it("omits scores for a resume the user has UNCHECKED, without deleting them -- re-checking brings them back (ticket 2b94cb8)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("unchecked-resume@example.com");
    const token = await signInAs(user.id);
    const resumeId = await checkResumeForScoring(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Unchecked Co",
      role: "Engineer",
    });
    await saveJobScore(application.id, resumeId, {
      matchScore: 71,
      components: {
        skillsMatch: 71,
        experienceDepth: 71,
        domainFit: 71,
        keywordCoverage: 71,
      },
      rationale: "Decent overlap.",
      levelFit: "well_matched",
      levelFitNote: "",
      strengths: ["TypeScript"],
      gaps: [],
    });

    const read = async (): Promise<{ bestMatchScore: number | null; resumeScores: unknown[] }> => {
      const response = await app.inject({
        method: "GET",
        url: "/applications",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      const body = response.json() as {
        applications: Array<{ bestMatchScore: number | null; resumeScores: unknown[] }>;
      };
      return body.applications[0];
    };

    expect(await read()).toMatchObject({ bestMatchScore: 71 });

    // Uncheck everything: the score is hidden...
    expect((await setSelectedResumesForScoring(user.id, [])).ok).toBe(true);
    expect(await read()).toMatchObject({ bestMatchScore: null, resumeScores: [] });
    // ...but still on disk, which is what makes re-checking non-destructive.
    const stillStored = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM application_resume_scores WHERE application_id = $1",
      [application.id],
    );
    expect(stillStored.rows[0].n).toBe(1);

    expect((await setSelectedResumesForScoring(user.id, [resumeId])).ok).toBe(true);
    expect(await read()).toMatchObject({ bestMatchScore: 71 });
  });

  it("sort=best_match orders by best CHECKED-resume score, sinking unscored BELOW a real zero (epic 2876bb5 decision 3)", async () => {
    // The null-vs-zero rule, in SQL: `DESC NULLS LAST`, not a falsy check.
    // Postgres's default for DESC is NULLS FIRST, so this test fails loudly
    // if that clause is ever dropped -- the unscored application would
    // float to the top instead of sinking below the zero-scored one.
    const app = buildApp({ logger: false });
    const user = await createUser("sort-best-match@example.com");
    const token = await signInAs(user.id);
    const resumeId = await checkResumeForScoring(user.id);

    const zero = await createApplication({ userId: user.id, company: "Zero Co", role: "Eng" });
    const high = await createApplication({ userId: user.id, company: "High Co", role: "Eng" });
    const pending = await createApplication({
      userId: user.id,
      company: "Pending Co",
      role: "Eng",
    });
    const score = (applicationId: string, matchScore: number): Promise<void> =>
      saveJobScore(applicationId, resumeId, {
        matchScore,
        components: {
          skillsMatch: matchScore,
          experienceDepth: matchScore,
          domainFit: matchScore,
          keywordCoverage: matchScore,
        },
        rationale: "r",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      });
    await score(zero.id, 0);
    await score(high.id, 93);

    const ids = async (sort: string): Promise<string[]> => {
      const response = await app.inject({
        method: "GET",
        url: `/applications?sort=${sort}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { applications: Array<{ id: string }> }).applications.map(
        (a) => a.id,
      );
    };

    expect(await ids("best_match")).toEqual([high.id, zero.id, pending.id]);
    // The default is unchanged: newest-created first.
    expect(await ids("recent")).toEqual([pending.id, high.id, zero.id]);
    const defaultOrder = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(
      (defaultOrder.json() as { applications: Array<{ id: string }> }).applications.map(
        (a) => a.id,
      ),
    ).toEqual([pending.id, high.id, zero.id]);
  });

  it("sort=best_match still sinks pending BELOW a real zero once there are SEVERAL scores per application (epic 2876bb5 child D's fan-out)", async () => {
    // 12f2508's null-vs-zero rule, re-proven at the shape the fan-out
    // actually produces: three checked resumes per application, so
    // BEST_CHECKED_MATCH_SCORE_SQL's `max()` has several rows to pick from
    // and "pending" is a mix of present and absent rows rather than simply
    // "no rows". Three applications, three different shapes:
    //   allZero  -- scored by all three resumes, every score a real 0
    //   partial  -- scored by ONE resume (5), the other two still pending,
    //               i.e. exactly the state a shutdown mid-fan-out leaves
    //   pending  -- no resume scored it at all
    // Correct order is partial (5) > allZero (0) > pending (NULL). The two
    // ways to get this wrong both fail here: dropping `NULLS LAST` floats
    // `pending` to the top, and treating a 0 as falsy/absent would let
    // `allZero` fall to the bottom alongside `pending`.
    const app = buildApp({ logger: false });
    const user = await createUser("sort-best-match-fanout@example.com");
    const token = await signInAs(user.id);
    const resumeIds = [await checkResumeForScoring(user.id)];
    for (const label of ["second", "third"]) {
      const hash = `fanout-sort-${label}-${user.id}`;
      const extra = await createAnonymousResumeUpload({
        correlationTokenHash: hash,
        fileName: `${label}.pdf`,
        contentType: "application/pdf",
        fileBytes: Buffer.from(`${label} resume bytes`),
        name: `Resume ${label}`,
      });
      await linkResumeToUser(hash, user.id);
      resumeIds.push(extra.id);
    }
    expect((await setSelectedResumesForScoring(user.id, resumeIds)).ok).toBe(true);

    const allZero = await createApplication({ userId: user.id, company: "Zero Co", role: "Eng" });
    const partial = await createApplication({
      userId: user.id,
      company: "Partial Co",
      role: "Eng",
    });
    const pending = await createApplication({
      userId: user.id,
      company: "Pending Co",
      role: "Eng",
    });
    const fields = {
      // The breakdown is not what these sort tests are about -- a flat 50
      // across all four keeps every row's components valid without
      // pretending to agree with the per-row matchScore spread below (the
      // store does not re-derive: deriveMatchScore runs once, at parse time).
      components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
      rationale: "r",
      levelFit: "well_matched" as const,
      levelFitNote: "",
      strengths: [],
      gaps: [],
    };
    for (const resumeId of resumeIds) {
      await saveJobScore(allZero.id, resumeId, { matchScore: 0, ...fields });
    }
    await saveJobScore(partial.id, resumeIds[0], { matchScore: 5, ...fields });

    const response = await app.inject({
      method: "GET",
      url: "/applications?sort=best_match",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; bestMatchScore: number | null; resumeScores: unknown[] }>;
    };
    expect(body.applications.map((a) => a.id)).toEqual([partial.id, allZero.id, pending.id]);

    // And the per-application payload still reports one entry per CHECKED
    // resume for all three -- including the two pending bars on `partial`
    // and the three on `pending`, which is how a partially scored
    // application is represented rather than hidden.
    const byId = new Map(body.applications.map((a) => [a.id, a]));
    expect(byId.get(allZero.id)).toMatchObject({ bestMatchScore: 0 });
    expect(byId.get(partial.id)).toMatchObject({ bestMatchScore: 5 });
    expect(byId.get(pending.id)).toMatchObject({ bestMatchScore: null });
    for (const application of body.applications) {
      expect(application.resumeScores).toHaveLength(3);
    }
  });

  it("sort=best_match ignores scores for UNCHECKED resumes when ordering (epic 2876bb5 decision 3 says 'across checked resumes')", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("sort-unchecked@example.com");
    const token = await signInAs(user.id);
    const resumeId = await checkResumeForScoring(user.id);
    const unchecked = await createAnonymousResumeUpload({
      correlationTokenHash: `unchecked-resume-${user.id}`,
      fileName: "old.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("old resume bytes"),
      name: "Old Resume",
    });
    await linkResumeToUser(`unchecked-resume-${user.id}`, user.id);
    // Only `resumeId` stays checked; `unchecked` does not.
    expect((await setSelectedResumesForScoring(user.id, [resumeId])).ok).toBe(true);

    const viaChecked = await createApplication({
      userId: user.id,
      company: "Checked Co",
      role: "Eng",
    });
    const viaUnchecked = await createApplication({
      userId: user.id,
      company: "Unchecked Co",
      role: "Eng",
    });
    const fields = {
      // The breakdown is not what these sort tests are about -- a flat 50
      // across all four keeps every row's components valid without
      // pretending to agree with the per-row matchScore spread below (the
      // store does not re-derive: deriveMatchScore runs once, at parse time).
      components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
      rationale: "r",
      levelFit: "well_matched" as const,
      levelFitNote: "",
      strengths: [],
      gaps: [],
    };
    await saveJobScore(viaChecked.id, resumeId, { matchScore: 10, ...fields });
    // A 99 that must NOT count: it belongs to a resume the user unchecked.
    await saveJobScore(viaUnchecked.id, unchecked.id, { matchScore: 99, ...fields });

    const response = await app.inject({
      method: "GET",
      url: "/applications?sort=best_match",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(
      (response.json() as { applications: Array<{ id: string }> }).applications.map((a) => a.id),
    ).toEqual([viaChecked.id, viaUnchecked.id]);
  });

  it("400s on an unrecognised sort rather than silently falling back (ticket 2b94cb8)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-sort@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "GET",
      url: "/applications?sort=bestmatch",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_sort" });
    expect((response.json() as { message: string }).message).toContain("best_match");
  });

  it("never returns another user's resume scores, even for an application id that is not theirs (ticket 2b94cb8)", async () => {
    const userA = await createUser("scores-alice@example.com");
    const userB = await createUser("scores-bob@example.com");
    await signInAs(userA.id);
    await signInAs(userB.id);
    const resumeA = await checkResumeForScoring(userA.id);
    const resumeB = await checkResumeForScoring(userB.id);

    const applicationA = await createApplication({
      userId: userA.id,
      company: "Alice Co",
      role: "Eng",
    });
    const applicationB = await createApplication({
      userId: userB.id,
      company: "Bob Co",
      role: "Eng",
    });
    const fields = {
      // The breakdown is not what these sort tests are about -- a flat 50
      // across all four keeps every row's components valid without
      // pretending to agree with the per-row matchScore spread below (the
      // store does not re-derive: deriveMatchScore runs once, at parse time).
      components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
      rationale: "r",
      levelFit: "well_matched" as const,
      levelFitNote: "",
      strengths: [],
      gaps: [],
    };
    await saveJobScore(applicationA.id, resumeA, { matchScore: 40, ...fields });
    await saveJobScore(applicationB.id, resumeB, { matchScore: 50, ...fields });

    // Bob asks for BOTH application ids, including Alice's.
    const scores = await listResumeScoresForApplications(userB.id, [
      applicationA.id,
      applicationB.id,
    ]);
    expect([...scores.keys()]).toEqual([applicationB.id]);
    expect(scores.get(applicationB.id)?.[0].resumeId).toBe(resumeB);
  });

  it("returns null currentStatus and empty history for an application with no status events yet", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("fresh-app@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Beta Inc", role: "PM" });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const body = response.json() as {
      applications: Array<{ currentStatus: string | null; statusHistory: unknown[] }>;
    };
    expect(body.applications[0].currentStatus).toBeNull();
    expect(body.applications[0].statusHistory).toEqual([]);
  });

  it("never returns another user's applications -- cross-user isolation", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("alice@example.com");
    const userB = await createUser("bob@example.com");
    const tokenA = await signInAs(userA.id);
    const tokenB = await signInAs(userB.id);

    const appA = await createApplication({ userId: userA.id, company: "Alice Co", role: "Eng" });
    const appB = await createApplication({ userId: userB.id, company: "Bob Co", role: "Sales" });
    await addStatusEvent({ applicationId: appA.id, status: "applied", source: "manual" });
    await addStatusEvent({ applicationId: appB.id, status: "offer", source: "manual" });

    const responseA = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: tokenA },
    });
    const responseB = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
    });

    const bodyA = responseA.json() as {
      applications: Array<{ company: string }>;
      pagination: { total: number };
    };
    const bodyB = responseB.json() as {
      applications: Array<{ company: string }>;
      pagination: { total: number };
    };

    expect(bodyA.applications).toHaveLength(1);
    expect(bodyA.applications[0].company).toBe("Alice Co");
    expect(bodyB.applications).toHaveLength(1);
    expect(bodyB.applications[0].company).toBe("Bob Co");

    // Not just the returned rows: the reported total must also be scoped to
    // the requesting user, not a global count across every user's
    // applications. A count query that dropped its WHERE user_id clause
    // would still pass every assertion above (each user has exactly one
    // application) while leaking the global total of 2 here instead of 1.
    expect(bodyA.pagination.total).toBe(1);
    expect(bodyB.pagination.total).toBe(1);

    // Neither response contains the other user's data anywhere in its body.
    expect(JSON.stringify(bodyA)).not.toContain("Bob Co");
    expect(JSON.stringify(bodyB)).not.toContain("Alice Co");
  });

  it("only returns the most recent STATUS_HISTORY_LIMIT events but still reports the true currentStatus", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("long-history@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({ userId: user.id, company: "Gamma", role: "QA" });

    const statuses = [
      "applied",
      "applied",
      "applied",
      "interviewing",
      "interviewing",
      "interviewing",
      "offer",
    ] as const;
    const base = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < statuses.length; i++) {
      await addStatusEvent({
        applicationId: application.id,
        status: statuses[i],
        source: "manual",
        detectedAt: new Date(base.getTime() + i * 86_400_000),
      });
    }

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const body = response.json() as {
      applications: Array<{ currentStatus: string; statusHistory: Array<{ status: string }> }>;
    };
    expect(body.applications[0].currentStatus).toBe("offer");
    // Only the last 5 of the 7 events logged.
    expect(body.applications[0].statusHistory).toHaveLength(5);
    expect(body.applications[0].statusHistory.map((event) => event.status)).toEqual([
      "applied",
      "interviewing",
      "interviewing",
      "interviewing",
      "offer",
    ]);
  });

  it("orders applications newest-created first", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("order@example.com");
    const token = await signInAs(user.id);

    await createApplication({ userId: user.id, company: "First", role: "A" });
    await createApplication({ userId: user.id, company: "Second", role: "B" });
    await createApplication({ userId: user.id, company: "Third", role: "C" });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const body = response.json() as { applications: Array<{ company: string }> };
    expect(body.applications.map((application) => application.company)).toEqual([
      "Third",
      "Second",
      "First",
    ]);
  });

  it("paginates with limit/offset and reports a stable total", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("paged@example.com");
    const token = await signInAs(user.id);

    for (let i = 0; i < 5; i++) {
      await createApplication({ userId: user.id, company: `Company ${i}`, role: "Role" });
    }

    const firstPage = await app.inject({
      method: "GET",
      url: "/applications?limit=2&offset=0",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    const secondPage = await app.inject({
      method: "GET",
      url: "/applications?limit=2&offset=2",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    const firstBody = firstPage.json() as {
      applications: Array<{ company: string }>;
      pagination: { limit: number; offset: number; total: number };
    };
    const secondBody = secondPage.json() as {
      applications: Array<{ company: string }>;
      pagination: { limit: number; offset: number; total: number };
    };

    expect(firstBody.applications).toHaveLength(2);
    expect(firstBody.pagination).toEqual({ limit: 2, offset: 0, total: 5 });
    expect(secondBody.applications).toHaveLength(2);
    expect(secondBody.pagination).toEqual({ limit: 2, offset: 2, total: 5 });
    // No overlap between the two pages.
    const firstCompanies = firstBody.applications.map((application) => application.company);
    const secondCompanies = secondBody.applications.map((application) => application.company);
    for (const company of secondCompanies) {
      expect(firstCompanies).not.toContain(company);
    }
  });

  it("clamps an excessively large limit to MAX_LIMIT instead of erroring", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("big-limit@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Only Co", role: "Role" });

    const response = await app.inject({
      method: "GET",
      url: "/applications?limit=99999",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { pagination: { limit: number } };
    expect(body.pagination.limit).toBe(1000);
  });

  it("400s on a non-integer or negative limit instead of silently falling back", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-limit@example.com");
    const token = await signInAs(user.id);

    for (const limit of ["not-a-number", "-1", "0", "1.5", "NaN"]) {
      const response = await app.inject({
        method: "GET",
        url: `/applications?limit=${encodeURIComponent(limit)}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode, limit).toBe(400);
      expect((response.json() as { error: string }).error, limit).toBe("invalid_limit");
    }
  });

  it("400s on a non-integer or negative offset instead of silently falling back", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-offset@example.com");
    const token = await signInAs(user.id);

    for (const offset of ["not-a-number", "-1", "-5", "1.5", "NaN"]) {
      const response = await app.inject({
        method: "GET",
        url: `/applications?offset=${encodeURIComponent(offset)}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode, offset).toBe(400);
      expect((response.json() as { error: string }).error, offset).toBe("invalid_offset");
    }
  });

  it("clamps an absurdly large offset instead of ever reaching Postgres with it", async () => {
    // These are exactly the values that previously 500ed with a raw
    // Postgres SQLSTATE/error message in the response body: offset values
    // bigger than Postgres's bigint OFFSET can represent. They must now
    // either clamp to a safe value (what this asserts) or 400 -- the one
    // outcome that is never acceptable is a 500 leaking a database error.
    const app = buildApp({ logger: false });
    const user = await createUser("huge-offset@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Only Co", role: "Role" });

    for (const offset of ["1e21", "99999999999999999999", "9223372036854775807"]) {
      const response = await app.inject({
        method: "GET",
        url: `/applications?offset=${encodeURIComponent(offset)}`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(response.statusCode, offset).toBe(200);
      const body = response.json() as { pagination: { offset: number } };
      // Clamped well below the absurd requested value -- and in particular
      // small enough that Postgres never sees the original number.
      expect(body.pagination.offset, offset).toBeLessThanOrEqual(1_000_000);
      // An offset this far past the one application that exists simply
      // yields an empty page, not an error.
      expect((response.json() as { applications: unknown[] }).applications).toEqual([]);
    }
  });

  it("paginates with valid limit/offset together with no invalid-param rejection", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("valid-params@example.com");
    const token = await signInAs(user.id);
    await createApplication({ userId: user.id, company: "Only Co", role: "Role" });

    const response = await app.inject({
      method: "GET",
      url: "/applications?limit=10&offset=0",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(
      (response.json() as { pagination: { limit: number; offset: number } }).pagination,
    ).toEqual({ limit: 10, offset: 0, total: 1 });
  });
});

/**
 * ticket 6b20ce5 (and ed55128, which established the rule this ticket
 * reaffirms): `hasPosting` is the CAPABILITY field (derived from
 * application_postings), `origin` is PROVENANCE -- and reading one to
 * answer the other's question is wrong in BOTH directions. These tests
 * assert both wrong directions against the real wire response, not just
 * the query layer, because that is what the dashboard actually reads.
 */
describe("GET /applications -- hasPosting/origin (ticket 6b20ce5)", () => {
  /** Irrelevant to this ticket; one shape for every createApplicationFromSearch call. */
  const POSTING = {
    description: "Build things.",
    location: "Remote",
    locationType: "remote",
    payType: "salary",
    commitment: "full_time",
  };

  it("is false for a hand-typed application with no posting (origin 'app') -- the FIRST wrong direction ed55128 names", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("hand-typed@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Hand Typed Co",
      role: "Engineer",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; hasPosting: boolean; origin: string }>;
    };
    const returned = body.applications.find((a) => a.id === application.id);
    expect(returned?.origin).toBe("app");
    expect(returned?.hasPosting).toBe(false);
  });

  it("is true for a live-search-created application, which always has a posting snapshot", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("search-created@example.com");
    const token = await signInAs(user.id);
    const created = await createApplicationFromSearch({
      userId: user.id,
      company: "Search Co",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/search-co/engineer",
      rawNote: "Found by live search.",
      posting: POSTING,
    });
    if (created === null) throw new Error("expected createApplicationFromSearch to insert a row");

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; hasPosting: boolean; origin: string }>;
    };
    const returned = body.applications.find((a) => a.id === created.id);
    expect(returned?.origin).toBe("app");
    expect(returned?.hasPosting).toBe(true);
  });

  it("is false for a freshly imported (email) application with no posting, and carries provenance", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("imported@example.com");
    const token = await signInAs(user.id);
    const imported = await createApplication({
      userId: user.id,
      company: "Imported Co",
      role: "Engineer",
      origin: "email",
    });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; hasPosting: boolean; origin: string }>;
    };
    const returned = body.applications.find((a) => a.id === imported.id);
    expect(returned?.origin).toBe("email");
    expect(returned?.hasPosting).toBe(false);
  });

  it("is true for an imported application a later search upgrades in place, while origin stays 'email' forever -- the SECOND wrong direction ed55128 names", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("upgraded@example.com");
    const token = await signInAs(user.id);
    const imported = await createApplication({
      userId: user.id,
      company: "Upgrade Co",
      role: "Staff Engineer",
      origin: "email",
    });
    // ed55128's upgrade path: no job_url, matching (company, role), origin
    // 'email' -- exactly one candidate, so this mutates `imported` in place
    // (writes job_url + the posting snapshot) and returns null rather than
    // inserting a second row.
    const upgradeResult = await createApplicationFromSearch({
      userId: user.id,
      company: "Upgrade Co",
      role: "Staff Engineer",
      jobUrl: "https://jobs.example.com/upgrade-co/staff-engineer",
      rawNote: "Found by live search.",
      posting: POSTING,
    });
    expect(upgradeResult).toBeNull();

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; hasPosting: boolean; origin: string }>;
    };
    expect(body.applications).toHaveLength(1);
    const returned = body.applications[0];
    expect(returned.id).toBe(imported.id);
    expect(returned.origin).toBe("email");
    expect(returned.hasPosting).toBe(true);
  });
});

/**
 * The dashboard's second gate (ticket 95e99a7): a signed-in user still
 * needs a linked resume to get past GET /applications, which is -- per
 * apps/web/src/pages/DashboardPage.tsx's own module comment -- the
 * dashboard's entire auth/onboarding check. Deliberately separate from
 * signInAs above (which links a resume for every OTHER test in this file)
 * so these tests can construct a signed-in-but-resume-less user on purpose.
 */
describe("GET /applications -- the resume gate (requireResume)", () => {
  /** Like signInAs, but WITHOUT linking a resume -- the state this block exists to test. */
  async function signInWithoutResume(userId: string): Promise<string> {
    const token = generateToken();
    await createSession({
      userId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    return token;
  }

  it("blocks a signed-in user with no resume on file: 403 resume_required, not the application data", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-resume@example.com");
    const token = await signInWithoutResume(user.id);
    // Prove there WOULD be data to leak if the gate were missing.
    await createApplication({ userId: user.id, company: "Should Not Be Seen Co", role: "Role" });

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: "resume_required",
      message: "Upload a resume to continue.",
    });
  });

  it("runs requireResume AFTER requireSession: an unauthenticated request still gets 401, not 403", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/applications" });

    // If this were ever 403, requireResume would be running for a request
    // with no request.authUser at all -- a crash waiting to happen (it
    // reads request.authUser.id) that 401-first prevents.
    expect(response.statusCode).toBe(401);
  });

  it("lets the same user through once a resume is linked -- the gate re-checks live state, not a cached flag", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("gains-a-resume@example.com");
    const token = await signInWithoutResume(user.id);

    const before = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(before.statusCode).toBe(403);

    await createAnonymousResumeUpload({
      correlationTokenHash: "gains-a-resume-token-hash",
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    await linkResumeToUser("gains-a-resume-token-hash", user.id);

    const after = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(after.statusCode).toBe(200);
  });
});

/**
 * Ticket f1c6cc0: the app's first user-triggered (not email-inferred, not
 * search-inferred) status change. Restricted to applications CURRENTLY
 * "backlog" or "needs_action" -- see markApplicationNotInterested's own
 * doc comment in src/db/queries.ts for why.
 */
describe("POST /applications/:id/not-interested", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/applications/00000000-0000-0000-0000-000000000000/not-interested",
    });

    expect(response.statusCode).toBe(401);
  });

  it.each(["backlog", "needs_action"] as const)(
    "marks a '%s' application not_interested, recording a manual status_events row",
    async (eligibleStatus) => {
      const app = buildApp({ logger: false });
      const user = await createUser(`eligible-${eligibleStatus}@example.com`);
      const token = await signInAs(user.id);
      const application = await createApplication({
        userId: user.id,
        company: "Acme Corp",
        role: "Staff Engineer",
      });
      await addStatusEvent({
        applicationId: application.id,
        status: eligibleStatus,
        source: "search",
      });

      const response = await app.inject({
        method: "POST",
        url: `/applications/${application.id}/not-interested`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        status: string;
        source: string;
        rawNote: string | null;
      };
      expect(body.status).toBe("not_interested");
      expect(body.source).toBe("manual");
      expect(body.rawNote).toBeNull();

      // The actual status_events history, not just the response body --
      // proves a real row was written, not just echoed back.
      const history = await getApplicationStatusHistory(application.id);
      expect(history.map((event) => event.status)).toEqual([eligibleStatus, "not_interested"]);
      expect(history.at(-1)?.source).toBe("manual");
    },
  );

  it("still reports not_interested -- not a revert to the prior status -- when the latest existing event is future-dated", async () => {
    // Reproduces a real failure mode: an email-derived (or hand-seeded)
    // status_events row can carry a detected_at ahead of real time.
    // getCurrentApplicationStatus/getApplicationStatusHistory both order by
    // detected_at (then id) to find "the latest" -- so if the new
    // not_interested row were stamped with a bare now(), it would sort
    // BEFORE this future row, and the application's reported status would
    // revert to "backlog" (silently, on the very next read) instead of
    // staying "not_interested". See markApplicationNotInterested's
    // GREATEST(now(), ...) fix in src/db/queries.ts.
    const app = buildApp({ logger: false });
    const user = await createUser("future-dated@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Future Co",
      role: "Engineer",
    });
    const farFuture = new Date(Date.now() + 1000 * 60 * 60 * 24 * 365);
    await addStatusEvent({
      applicationId: application.id,
      status: "backlog",
      source: "search",
      detectedAt: farFuture,
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { status: string }).status).toBe("not_interested");

    // The real, durable signal: re-reading history/current-status afterward
    // must still say not_interested, not revert to "backlog" because the
    // new row sorted before the future-dated one.
    const history = await getApplicationStatusHistory(application.id);
    expect(history.at(-1)?.status).toBe("not_interested");
    expect(history.at(-1)?.detectedAt.getTime()).toBeGreaterThanOrEqual(farFuture.getTime());
    expect(await getCurrentApplicationStatus(application.id)).toBe("not_interested");
  });

  it("still reports not_interested -- not a revert -- when the latest existing event's detected_at has sub-millisecond precision that a JS Date round-trip would truncate", async () => {
    // The previous test seeds its future row via addStatusEvent, which passes
    // detected_at through pg's JS Date mapping -- and JS Date is only
    // millisecond-precision, so that seed can never carry the sub-millisecond
    // digits needed to catch the actual bug the reviewer found: the old
    // implementation read the latest event's detected_at back out of Postgres
    // into a JS Date (silently truncating e.g. ...30.413828 to ...30.413) and
    // then passed that truncated value back into GREATEST(now(), $2) as a
    // query parameter. If the real stored value's sub-millisecond digits were
    // nonzero, the truncated value compared as LESS than it, and the new
    // not_interested row sorted BEFORE the existing future row instead of
    // after it -- so this test seeds the future row with raw SQL instead,
    // keeping Postgres's full microsecond precision, matching the reviewer's
    // exact repro: now() + 1 year + 123 microseconds.
    const app = buildApp({ logger: false });
    const user = await createUser("microsecond-future@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Microsecond Co",
      role: "Engineer",
    });
    await pool.query(
      `INSERT INTO status_events (application_id, status, source, detected_at)
       VALUES ($1, 'backlog', 'search', now() + interval '1 year' + interval '123 microseconds')`,
      [application.id],
    );

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    // The function's own return value, per the reviewer's repro: the old,
    // buggy code also returned 200/not_interested here -- the bug was only
    // visible on a later, independent read, never in this response.
    expect(response.statusCode).toBe(200);
    expect((response.json() as { status: string }).status).toBe("not_interested");

    // The real, durable signal: independently re-reading history and current
    // status must still say not_interested, not revert to "backlog" because
    // the new row's GREATEST() comparison used a millisecond-truncated value
    // that sorted below the full-precision future row.
    const history = await getApplicationStatusHistory(application.id);
    expect(history.at(-1)?.status).toBe("not_interested");
    expect(await getCurrentApplicationStatus(application.id)).toBe("not_interested");
  });

  it.each(["applied", "interviewing", "rejected", "closed"] as const)(
    "rejects marking an application not_interested when its current status is '%s', and writes no row",
    async (ineligibleStatus) => {
      const app = buildApp({ logger: false });
      const user = await createUser(`ineligible-${ineligibleStatus}@example.com`);
      const token = await signInAs(user.id);
      const application = await createApplication({
        userId: user.id,
        company: "Beta Inc",
        role: "PM",
      });
      await addStatusEvent({
        applicationId: application.id,
        status: ineligibleStatus,
        source: "manual",
      });

      const response = await app.inject({
        method: "POST",
        url: `/applications/${application.id}/not-interested`,
        cookies: { [SESSION_COOKIE_NAME]: token },
      });

      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: string }).error).toBe("ineligible_status");

      // No new status_events row -- still exactly the one event set up above.
      const history = await getApplicationStatusHistory(application.id);
      expect(history).toHaveLength(1);
      expect(history[0].status).toBe(ineligibleStatus);
    },
  );

  it("rejects an application with no status events at all (null current status), and writes no row", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-status-yet@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({ userId: user.id, company: "Gamma", role: "QA" });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(409);
    const history = await getApplicationStatusHistory(application.id);
    expect(history).toHaveLength(0);
  });

  it("404s for an application id that doesn't exist", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-such-app@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "POST",
      url: "/applications/00000000-0000-0000-0000-000000000000/not-interested",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("application_not_found");
  });

  it("404s -- not 200, not a leak -- for an application that belongs to a different user", async () => {
    const app = buildApp({ logger: false });
    const owner = await createUser("owner@example.com");
    const other = await createUser("other@example.com");
    const otherToken = await signInAs(other.id);
    const application = await createApplication({
      userId: owner.id,
      company: "Owner's Co",
      role: "Role",
    });
    await addStatusEvent({ applicationId: application.id, status: "backlog", source: "search" });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: otherToken },
    });

    expect(response.statusCode).toBe(404);
    // Unaffected: the real owner's application is still backlog, not touched.
    const history = await getApplicationStatusHistory(application.id);
    expect(history).toHaveLength(1);
    expect(history[0].status).toBe("backlog");
  });

  it("400s on a malformed (non-uuid) id instead of ever reaching Postgres with it", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-id@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "POST",
      url: "/applications/not-a-real-id/not-interested",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_id");
  });

  it("requires a linked resume, same as GET /applications (requireResume runs here too)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-resume-dismiss@example.com");
    const token = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const application = await createApplication({ userId: user.id, company: "Delta", role: "X" });
    await addStatusEvent({ applicationId: application.id, status: "backlog", source: "search" });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/not-interested`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(403);
  });
});

describe("POST /applications/:id/applybot-jobs (ticket b3235ef, ApplyBot child #7)", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/applications/00000000-0000-0000-0000-000000000000/applybot-jobs",
    });

    expect(response.statusCode).toBe(401);
  });

  it("enqueues a new job for an eligible application, 201", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("enqueue-happy-path@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Acme Corp",
      role: "Staff Engineer",
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as { status: string; jobId: string };
    expect(body.status).toBe("enqueued");

    // The real row, not just the response body -- a fresh job with status
    // 'queued' now exists for this exact application.
    const job = await findApplyJob(body.jobId);
    expect(job).not.toBeNull();
    expect(job?.applicationId).toBe(application.id);
    expect(job?.userId).toBe(user.id);
    expect(job?.status).toBe("queued");

    // AND THE ROW IS MARKED `origin = 'user'` (ticket `a492791`), read
    // straight out of the column because `ApplyJob` deliberately does not
    // carry it. This is the ONE thing that lets the worker fill this form
    // and press a real employer's submit button: `buildSubmissionDependencies`'s
    // `userPresence` answers `"absent"` for any other value, so a row that
    // came out `'operator'` here would prepare-only and Nicole's press would
    // silently do nothing.
    //
    // WHY HERE, when test/applybot-submit-worker.test.ts already pins the
    // same thing end to end: that test is a 180-second Chromium run against
    // a fixture server, and it was the only thing in the suite that failed
    // when the route's argument was mutated to `"operator"`. This is a
    // one-second SQL assertion that catches the identical mutant through a
    // completely different path -- no browser, no worker, no fixture
    // server. The ticket's second acceptance criterion ("the authenticated
    // route still works exactly as today") is the regression a blunt guard
    // causes, and one pin for it was one too few.
    const origin = await pool.query<{ origin: string }>(
      "SELECT origin FROM applybot_jobs WHERE id = $1",
      [body.jobId],
    );
    expect(origin.rows[0]?.origin).toBe("user");
  });

  it("pressing the button twice does not create a second job -- the SAME jobId comes back, and exactly one row exists", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("double-press@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Beta Inc",
      role: "PM",
    });

    const first = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(first.statusCode).toBe(201);
    const firstBody = first.json() as { status: string; jobId: string };
    expect(firstBody.status).toBe("enqueued");

    const second = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as { status: string; jobId: string };
    expect(secondBody.status).toBe("already-queued");
    // Same job, not a new one -- this is the real guarantee, not UI
    // disabling: the ON CONFLICT inside enqueueApplyJob, asserted here by
    // querying the table directly rather than trusting either response.
    expect(secondBody.jobId).toBe(firstBody.jobId);

    const rows = await pool.query("SELECT id FROM applybot_jobs WHERE application_id = $1", [
      application.id,
    ]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].id).toBe(firstBody.jobId);
  });

  it("a job already RUNNING for this application also comes back as already-queued, not a second row", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("running-already@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Gamma LLC",
      role: "Analyst",
    });
    const enqueued = await enqueueApplyJob(user.id, application.id, "user");
    if (enqueued.kind !== "enqueued") throw new Error(`expected enqueued, got ${enqueued.kind}`);
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== enqueued.job.id) {
      throw new Error("expected to claim the fixture's own job");
    }

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; jobId: string };
    expect(body.status).toBe("already-queued");
    expect(body.jobId).toBe(enqueued.job.id);

    const rows = await pool.query("SELECT id FROM applybot_jobs WHERE application_id = $1", [
      application.id,
    ]);
    expect(rows.rows).toHaveLength(1);
  });

  it("409s with needs_human when a previous job for this application is paused waiting on the user, and creates no second row", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("stuck-needs-human@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Delta Co",
      role: "Designer",
    });
    const enqueued = await enqueueApplyJob(user.id, application.id, "user");
    if (enqueued.kind !== "enqueued") throw new Error(`expected enqueued, got ${enqueued.kind}`);
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== enqueued.job.id) {
      throw new Error("expected to claim the fixture's own job");
    }
    const paused = await pauseApplyJobForQuestions(enqueued.job.id, claimed.leaseId, "stuck", [
      { questionText: "What is your desired salary?", controlKind: "text", kind: "field" },
    ]);
    if (paused !== "paused") throw new Error(`expected to pause, got ${paused}`);

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(409);
    const body = response.json() as { error: string; jobId: string; message: string };
    expect(body.error).toBe("needs_human");
    expect(body.jobId).toBe(enqueued.job.id);
    // This is the PRE-submit-boundary case -- a real pause, genuinely
    // answerable in "Needs your input" (asserted below, not just assumed).
    // Review fix (b3235ef): the OTHER needs_human case (past the submit
    // boundary) must NOT get this same sentence -- see the test right
    // after this one.
    expect(body.message).toMatch(/needs your input/i);
    // Ticket 5774682: this pause can now also be ABANDONED from "Needs your
    // input", not only answered -- the message says so, so the two really
    // offered actions don't drift from what it tells the user.
    expect(body.message).toMatch(/abandon/i);
    expect((await listApplyJobsNeedingInputForUser(user.id)).map((job) => job.id)).toContain(
      enqueued.job.id,
    );

    const rows = await pool.query("SELECT id FROM applybot_jobs WHERE application_id = $1", [
      application.id,
    ]);
    expect(rows.rows).toHaveLength(1);
  });

  it('409s with needs_human for a job stuck PAST the submit boundary too -- but points nowhere near "Needs your input", because that job provably never shows up there', async () => {
    // Review fix (b3235ef, blocking): EnqueueOutcome's "needs-human" kind
    // collapses TWO real situations that are told apart only by
    // `job.phase` -- a pre-submit PAUSE (the test above) and a job that
    // stopped AT OR PAST the submit boundary, where ApplyBot genuinely
    // does not know whether the application was submitted
    // (recordApplyJobError, reached in production by the worker at
    // worker.ts's submit-error handling). listApplyJobsNeedingInputForUser
    // filters to PRE_SUBMIT_PHASES only (see its own comment in jobs.ts),
    // so THIS job can never appear in "Needs your input" -- the route must
    // not tell the user to go look for it there.
    const app = buildApp({ logger: false });
    const user = await createUser("stuck-past-boundary@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Epsilon Co",
      role: "Recruiter",
    });
    const enqueued = await enqueueApplyJob(user.id, application.id, "user");
    if (enqueued.kind !== "enqueued") throw new Error(`expected enqueued, got ${enqueued.kind}`);
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== enqueued.job.id) {
      throw new Error("expected to claim the fixture's own job");
    }
    // The real production path: navigating -> filling -> submitting (the
    // boundary) -> an error recorded while AT that boundary.
    const filling = await markApplyJobFilling(enqueued.job.id, claimed.leaseId);
    if (!filling) throw new Error("expected to advance to filling");
    const submitting = await beginApplyJobSubmit(enqueued.job.id, claimed.leaseId);
    if (!submitting) throw new Error("expected to cross the submit boundary");
    const outcome = await recordApplyJobError(
      enqueued.job.id,
      claimed.leaseId,
      "the click timed out",
    );
    if (outcome !== "needs_human") throw new Error(`expected needs_human, got ${outcome}`);

    // Pin the premise this test exists to check: this job is NOT in
    // "Needs your input", full stop.
    expect((await listApplyJobsNeedingInputForUser(user.id)).map((job) => job.id)).not.toContain(
      enqueued.job.id,
    );

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(409);
    const body = response.json() as { error: string; jobId: string; message: string };
    // SECOND review fix: a DISTINCT code from the pre-submit case's
    // "needs_human" -- a first pass gave this case a different MESSAGE
    // but the SAME code, which left apps/web with no on-the-wire way to
    // tell the two apart (it branched on `error`, which read identically
    // for both), so it fell back to its own hardcoded "Needs your input"
    // sentence here too and the honest message below never reached the
    // screen. See apps/web/src/lib/api.ts's enqueueApplyBotJob and
    // DashboardPage.test.tsx's "renders the honest post-boundary copy"
    // test for the client side of this same fix.
    expect(body.error).toBe("needs_human_unknown_submit");
    expect(body.jobId).toBe(enqueued.job.id);
    // The one thing this fix exists to guarantee: the message must NOT
    // point at a section that cannot possibly contain this job.
    expect(body.message).not.toMatch(/needs your input/i);
    expect(body.message).toMatch(/can't tell|cannot tell|do not know|doesn't know/i);
    // Ticket 5774682: abandon is refused for exactly this case (past the
    // submit boundary), so this message must not start offering it either.
    expect(body.message).not.toMatch(/abandon/i);

    const rows = await pool.query("SELECT id FROM applybot_jobs WHERE application_id = $1", [
      application.id,
    ]);
    expect(rows.rows).toHaveLength(1);
  });

  it("404s -- not 403, not a leak -- for an application that belongs to a different user, and creates no job at all", async () => {
    const app = buildApp({ logger: false });
    const owner = await createUser("applybot-owner@example.com");
    const other = await createUser("applybot-other@example.com");
    const otherToken = await signInAs(other.id);
    const application = await createApplication({
      userId: owner.id,
      company: "Owner's Co",
      role: "Role",
    });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: otherToken },
    });

    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("application_not_found");

    const rows = await pool.query("SELECT id FROM applybot_jobs WHERE application_id = $1", [
      application.id,
    ]);
    expect(rows.rows).toHaveLength(0);
  });

  it("404s for an application id that doesn't exist at all", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("applybot-no-such-app@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "POST",
      url: "/applications/00000000-0000-0000-0000-000000000000/applybot-jobs",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("application_not_found");
  });

  it("400s on a malformed (non-uuid) id instead of ever reaching Postgres with it", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("applybot-bad-id@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "POST",
      url: "/applications/not-a-real-id/applybot-jobs",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_id");
  });

  it("requires a linked resume, same as the other dashboard action routes on this file", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("applybot-no-resume@example.com");
    const token = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const application = await createApplication({ userId: user.id, company: "Echo", role: "X" });

    const response = await app.inject({
      method: "POST",
      url: `/applications/${application.id}/applybot-jobs`,
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(403);
  });
});

describe("GET /applybot/jobs/queue (ticket b3235ef, ApplyBot child #7)", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/applybot/jobs/queue" });

    expect(response.statusCode).toBe(401);
  });

  it("reports zero/zero for a user with no jobs", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("queue-empty@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "GET",
      url: "/applybot/jobs/queue",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ queuedCount: 0, runningCount: 0, applicationIds: [] });
  });

  it("counts queued and running separately, and never counts another user's jobs or a needs_human job", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("queue-mixed@example.com");
    const token = await signInAs(user.id);

    // Only one job can be 'running' per user at a time (the one-running-
    // per-user unique index), so to end up with queued + running +
    // needs_human simultaneously for the SAME user, each must be claimed
    // while it is the only queued candidate -- claimNextApplyJob always
    // takes the OLDEST queued job for a user with none running, so
    // creating all three applications up front and claiming out of order
    // (as a first draft of this test did) claims whichever is oldest, not
    // whichever this test names.
    //
    // 1. toStick: enqueue, claim, pause -- frees the per-user running slot
    //    again once it leaves 'running' for 'needs_human'.
    const toStick = await createApplication({ userId: user.id, company: "C", role: "3" });
    const stuckEnqueued = await enqueueApplyJob(user.id, toStick.id, "user");
    if (stuckEnqueued.kind !== "enqueued") throw new Error("expected enqueued");
    const claimedStuck = await claimNextApplyJob();
    if (claimedStuck === null || claimedStuck.id !== stuckEnqueued.job.id) {
      throw new Error("expected to claim toStick's job");
    }
    const paused = await pauseApplyJobForQuestions(
      stuckEnqueued.job.id,
      claimedStuck.leaseId,
      "stuck",
      [{ questionText: "Q", controlKind: "text", kind: "field" }],
    );
    if (paused !== "paused") throw new Error(`expected to pause, got ${paused}`);

    // 2. toRun: enqueue, claim -- it's the only queued job for this user
    //    right now, so this is the one that ends up 'running'.
    const toRun = await createApplication({ userId: user.id, company: "B", role: "2" });
    const runEnqueued = await enqueueApplyJob(user.id, toRun.id, "user");
    if (runEnqueued.kind !== "enqueued") throw new Error("expected enqueued");
    const claimedToRun = await claimNextApplyJob();
    if (claimedToRun === null || claimedToRun.id !== runEnqueued.job.id) {
      throw new Error("expected to claim toRun's job");
    }

    // 3. queuedOnly: enqueue only, never claimed -- created last so no
    //    claim call above could ever have picked it up instead.
    const queuedOnly = await createApplication({ userId: user.id, company: "A", role: "1" });
    await enqueueApplyJob(user.id, queuedOnly.id, "user");

    // Another user's own queued job must never be counted here.
    const other = await createUser("queue-other-user@example.com");
    const otherApp = await createApplication({ userId: other.id, company: "D", role: "4" });
    await enqueueApplyJob(other.id, otherApp.id, "user");

    const response = await app.inject({
      method: "GET",
      url: "/applybot/jobs/queue",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    // One queued (queuedOnly), one running (toRun) -- toStick is
    // needs_human and must NOT be counted as either, and the other user's
    // queued job must not leak in.
    const body = response.json() as {
      queuedCount: number;
      runningCount: number;
      applicationIds: string[];
    };
    expect(body.queuedCount).toBe(1);
    expect(body.runningCount).toBe(1);
    // Ticket c7b29e1: the per-application id set backing the "already
    // queued" button state -- queuedOnly and toRun both present (order-
    // independent), toStick (needs_human) and the other user's own
    // application both absent.
    expect(body.applicationIds.sort()).toEqual([queuedOnly.id, toRun.id].sort());
    expect(body.applicationIds).not.toContain(toStick.id);
    expect(body.applicationIds).not.toContain(otherApp.id);
  });

  it("reports zero/zero for a user whose ONLY job is needs_human -- the fixture that actually pins the exclusion", async () => {
    // Review fix (b3235ef, FIX 2): the test above has a REAL 'running'
    // row present alongside its needs_human one, so mutating the route's
    // SQL to `status IN ('queued', 'running', 'needs_human')` survives it
    // -- the needs_human row's count (1) just overwrites `runningCount`
    // with the SAME value (1) the real running row already set. This
    // fixture has NOTHING running, so that same mutant would report
    // `runningCount: 1` here instead of `0` -- the one case that actually
    // distinguishes "needs_human is excluded" from "needs_human is
    // miscounted as running by coincidence".
    const app = buildApp({ logger: false });
    const user = await createUser("queue-needs-human-only@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({ userId: user.id, company: "Z", role: "9" });

    const enqueued = await enqueueApplyJob(user.id, application.id, "user");
    if (enqueued.kind !== "enqueued") throw new Error("expected enqueued");
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== enqueued.job.id) {
      throw new Error("expected to claim the fixture's own job");
    }
    const paused = await pauseApplyJobForQuestions(enqueued.job.id, claimed.leaseId, "stuck", [
      { questionText: "Q", controlKind: "text", kind: "field" },
    ]);
    if (paused !== "paused") throw new Error(`expected to pause, got ${paused}`);

    const response = await app.inject({
      method: "GET",
      url: "/applybot/jobs/queue",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ queuedCount: 0, runningCount: 0, applicationIds: [] });
  });
});

describe("GET /applybot/jobs/queue applicationIds (ticket c7b29e1)", () => {
  it("names the specific application whose button should read 'Added to ApplyBot queue.' -- a second application for the same user is NOT in the set", async () => {
    // The narrow case `applicationIds` exists for: the counts alone
    // (`queuedCount`/`runningCount`) cannot tell a dashboard row whether
    // IT is the one already queued, only how many are queued/running
    // somewhere. This pins that the set is scoped per-application, not
    // just per-user.
    const app = buildApp({ logger: false });
    const user = await createUser("queue-ids-scoped@example.com");
    const token = await signInAs(user.id);
    const queued = await createApplication({ userId: user.id, company: "Queued Co", role: "1" });
    const untouched = await createApplication({
      userId: user.id,
      company: "Untouched Co",
      role: "2",
    });
    await enqueueApplyJob(user.id, queued.id, "user");

    const response = await app.inject({
      method: "GET",
      url: "/applybot/jobs/queue",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { applicationIds: string[] };
    expect(body.applicationIds).toEqual([queued.id]);
    expect(body.applicationIds).not.toContain(untouched.id);
  });

  it("sums queuedCount across MULTIPLE queued applications, not just one -- the fixture gap that let `queuedCount += count` regress to `queuedCount = count` unnoticed", async () => {
    // Review finding on this ticket: switching the route's SQL from
    // `GROUP BY status` to `GROUP BY status, application_id` (needed so
    // each row can carry its own application_id) means the per-status
    // total is no longer a single row -- it is now one row PER
    // (status, application_id) pair, and has to be SUMMED across them.
    // Every other test in this file queues at most one application at a
    // time, so `queuedCount = count` (last-group-wins, i.e. always 1 once
    // any job exists) passed every one of them -- mutating `+=` back to
    // `=` left the whole suite green. This fixture is deliberately THREE
    // queued applications for the SAME user, none claimed, so a
    // last-write-wins bug reports 1 instead of 3 and this is the only
    // place that would catch it.
    const app = buildApp({ logger: false });
    const user = await createUser("queue-count-sums@example.com");
    const token = await signInAs(user.id);
    const first = await createApplication({ userId: user.id, company: "A", role: "1" });
    const second = await createApplication({ userId: user.id, company: "B", role: "2" });
    const third = await createApplication({ userId: user.id, company: "C", role: "3" });
    await enqueueApplyJob(user.id, first.id, "user");
    await enqueueApplyJob(user.id, second.id, "user");
    await enqueueApplyJob(user.id, third.id, "user");

    const response = await app.inject({
      method: "GET",
      url: "/applybot/jobs/queue",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      queuedCount: number;
      runningCount: number;
      applicationIds: string[];
    };
    expect(body.queuedCount).toBe(3);
    expect(body.runningCount).toBe(0);
    expect(body.applicationIds.sort()).toEqual([first.id, second.id, third.id].sort());
  });
});

/**
 * GET /applications' `activeApplyBotJob` (ticket 3aa8f47).
 *
 * Nicole, dogfooding with three jobs queued: "the other 3 are still allowing
 * me to apply with apply bot... those should be disabled whenever any of them
 * are involved in the apply bot." The row could not know -- the list response
 * carried nothing at all about ApplyBot -- so the button was enabled and the
 * press could only answer 409.
 *
 * Every fixture here builds its job through the REAL state transitions
 * (enqueue -> claim -> fill -> submit -> error), not by writing
 * `applybot_jobs` rows by hand: a hand-written row can hold a combination
 * the schema's CHECK constraints forbid, and then this file would be pinning
 * a state production cannot reach.
 *
 * Company/role strings here are invented. Nicole's own rows carry real
 * employers and are never touched by a test.
 */
describe("GET /applications -- activeApplyBotJob (ticket 3aa8f47)", () => {
  /** The one row this user has, straight off the wire. */
  async function readOnlyApplication(
    app: ReturnType<typeof buildApp>,
    token: string,
    applicationId: string,
  ): Promise<{
    id: string;
    activeApplyBotJob: { status: string; pastSubmitBoundary: boolean } | null;
  }> {
    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{
        id: string;
        activeApplyBotJob: { status: string; pastSubmitBoundary: boolean } | null;
      }>;
    };
    const found = body.applications.find((a) => a.id === applicationId);
    if (found === undefined) throw new Error("expected the fixture's application in the response");
    return found;
  }

  /** enqueue -> `queued`. */
  async function queueFor(userId: string, applicationId: string): Promise<string> {
    const enqueued = await enqueueApplyJob(userId, applicationId, "user");
    if (enqueued.kind !== "enqueued") throw new Error(`expected enqueued, got ${enqueued.kind}`);
    return enqueued.job.id;
  }

  /** enqueue -> claim -> `running`, returning the worker's lease. */
  async function runFor(
    userId: string,
    applicationId: string,
  ): Promise<{ id: string; leaseId: string }> {
    const jobId = await queueFor(userId, applicationId);
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== jobId) {
      throw new Error("expected to claim the fixture's own job");
    }
    return { id: jobId, leaseId: claimed.leaseId };
  }

  it("is QUEUED for an application with a job waiting its turn -- Nicole's own case", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-queued@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Queued Fixture Co",
      role: "Engineer",
    });
    await queueFor(user.id, application.id);

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toEqual({
      status: "queued",
      pastSubmitBoundary: false,
    });
  });

  it("is RUNNING for an application a worker has claimed", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-running@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Running Fixture Co",
      role: "Designer",
    });
    await runFor(user.id, application.id);

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toEqual({
      status: "running",
      pastSubmitBoundary: false,
    });
  });

  it("is RUNNING with pastSubmitBoundary TRUE mid-submission -- the flag is about PHASE, and is only meaningful next to the status", async () => {
    // Added by this ticket's third review, which measured a documented
    // invariant and found it false. Both this field's doc comments used to
    // say "always false for `queued` and `running`", citing
    // applybot_jobs_queued_is_pre_submit -- but that CHECK is
    // `status <> 'queued' OR phase = 'queued'`, so it constrains `queued`
    // and NOTHING else. A worker that has crossed beginApplyJobSubmit is
    // still `running`, with phase 'submitting', and isPastSubmitBoundary
    // says true of that phase.
    //
    // The RUNNING fixture above cannot catch this: claimNextApplyJob leaves
    // the job at 'navigating', so it only ever exercises the false case.
    // This one advances through the real transitions to the boundary and
    // stops there, without recording an error -- which is exactly the state
    // a worker occupies while the submit click is in flight.
    //
    // No copy depends on this today (DashboardPage's switch answers on
    // `running` before it reads the flag, pinned in DashboardPage.test.tsx),
    // and the flag is deliberately NOT zeroed for non-needs_human statuses:
    // it is true information about a real state. This test exists so the
    // comment cannot quietly go back to claiming otherwise.
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-mid-submit@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Mid Submit Fixture Co",
      role: "Engineer",
    });
    const job = await runFor(user.id, application.id);
    const filling = await markApplyJobFilling(job.id, job.leaseId);
    if (!filling) throw new Error("expected to advance to filling");
    const submitting = await beginApplyJobSubmit(job.id, job.leaseId);
    if (!submitting) throw new Error("expected to cross the submit boundary");

    // The premise, read off the row rather than assumed: still running, and
    // past the boundary by phase.
    const row = await findApplyJob(job.id);
    expect(row?.status).toBe("running");
    expect(row?.phase).toBe("submitting");

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toEqual({
      status: "running",
      pastSubmitBoundary: true,
    });
  });

  it("is NEEDS_HUMAN with pastSubmitBoundary FALSE for a pre-submit pause -- the answerable kind", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-paused@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Paused Fixture Co",
      role: "Analyst",
    });
    const job = await runFor(user.id, application.id);
    const paused = await pauseApplyJobForQuestions(job.id, job.leaseId, "stuck", [
      { questionText: "Why do you want this role?", controlKind: "text", kind: "field" },
    ]);
    if (paused !== "paused") throw new Error(`expected to pause, got ${paused}`);

    // The premise, asserted rather than assumed: this one IS answerable in
    // "Needs your input", which is what makes it the pre-submit kind.
    expect((await listApplyJobsNeedingInputForUser(user.id)).map((j) => j.id)).toContain(job.id);

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toEqual({
      status: "needs_human",
      pastSubmitBoundary: false,
    });
  });

  it("is NEEDS_HUMAN with pastSubmitBoundary TRUE for a job stopped at the submit boundary -- told apart from the pause above, not collapsed into it", async () => {
    // The distinction this field exists to preserve. These two states are
    // the SAME `status` and differ only in `phase`; b3235ef's review caught
    // the enqueue route collapsing them into one error code, after which
    // apps/web showed a "see Needs your input" sentence for a job that
    // provably never appears there. A single boolean on the row is what
    // stops the dashboard repeating that -- and ticket 8d6db9b, which owns
    // what this state should SAY and offer, needs it too.
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-past-boundary@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Boundary Fixture Co",
      role: "Recruiter",
    });
    const job = await runFor(user.id, application.id);
    const filling = await markApplyJobFilling(job.id, job.leaseId);
    if (!filling) throw new Error("expected to advance to filling");
    const submitting = await beginApplyJobSubmit(job.id, job.leaseId);
    if (!submitting) throw new Error("expected to cross the submit boundary");
    const outcome = await recordApplyJobError(job.id, job.leaseId, "the click timed out");
    if (outcome !== "needs_human") throw new Error(`expected needs_human, got ${outcome}`);

    // The other half of the same premise: this one is in no list anywhere.
    expect((await listApplyJobsNeedingInputForUser(user.id)).map((j) => j.id)).not.toContain(
      job.id,
    );

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toEqual({
      status: "needs_human",
      pastSubmitBoundary: true,
    });
  });

  it("is NULL for an application ApplyBot has never touched -- the regression a naive gate would cause", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-none@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Untouched Fixture Co",
      role: "Engineer",
    });

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toBeNull();
    const rows = await pool.query("SELECT id FROM applybot_jobs WHERE application_id = $1", [
      application.id,
    ]);
    expect(rows.rows).toHaveLength(0);
  });

  it("is NULL for an application whose only job FAILED -- it is outside the index and genuinely re-enqueueable", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-failed@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Failed Fixture Co",
      role: "PM",
    });
    const job = await runFor(user.id, application.id);
    // Pre-submit, so recordApplyJobError's own CASE writes 'failed'.
    const outcome = await recordApplyJobError(job.id, job.leaseId, "the posting 404ed");
    if (outcome !== "failed") throw new Error(`expected failed, got ${outcome}`);
    expect((await findApplyJob(job.id))?.status).toBe("failed");

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toBeNull();

    // Not merely "reported as free": actually free. A second job really can
    // be created, which is what makes the enabled button honest.
    const again = await enqueueApplyJob(user.id, application.id, "user");
    expect(again.kind).toBe("enqueued");
  });

  it("is NULL for an application whose only job was CANCELLED by the user", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-cancelled@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Cancelled Fixture Co",
      role: "Writer",
    });
    const job = await runFor(user.id, application.id);
    const paused = await pauseApplyJobForQuestions(job.id, job.leaseId, "stuck", [
      { questionText: "Upload a portfolio", controlKind: "text", kind: "field" },
    ]);
    if (paused !== "paused") throw new Error(`expected to pause, got ${paused}`);
    const abandoned = await abandonApplyJob(user.id, job.id);
    if (abandoned.kind !== "abandoned") {
      throw new Error(`expected abandoned, got ${abandoned.kind}`);
    }
    expect((await findApplyJob(job.id))?.status).toBe("cancelled");

    expect((await readOnlyApplication(app, token, application.id)).activeApplyBotJob).toBeNull();
    const again = await enqueueApplyJob(user.id, application.id, "user");
    expect(again.kind).toBe("enqueued");
  });

  it("reports ONLY the caller's own jobs: another user's active job on their own application never appears here", async () => {
    const app = buildApp({ logger: false });
    const mine = await createUser("active-job-mine@example.com");
    const theirs = await createUser("active-job-theirs@example.com");
    const myToken = await signInAs(mine.id);
    await signInAs(theirs.id);
    const myApplication = await createApplication({
      userId: mine.id,
      company: "My Fixture Co",
      role: "Engineer",
    });
    const theirApplication = await createApplication({
      userId: theirs.id,
      company: "Their Fixture Co",
      role: "Engineer",
    });
    await queueFor(theirs.id, theirApplication.id);

    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: myToken },
    });
    const body = response.json() as {
      applications: Array<{ id: string; activeApplyBotJob: unknown }>;
    };
    expect(body.applications.map((a) => a.id)).toEqual([myApplication.id]);
    expect(body.applications[0].activeApplyBotJob).toBeNull();
  });

  it("NO N+1: the applybot_jobs reads are a FIXED number of queries whether the page has one row or many", async () => {
    // The hard constraint on this ticket. The dashboard fetches this list
    // with ?limit=1000 (apps/web's listApplications), so a per-row read
    // would be up to a thousand round trips -- which is exactly the defect
    // ticket de88709 exists to undo for the tailored-resume pill, and the
    // reason this field rides the list response instead of a new endpoint.
    //
    // Counted by SQL text rather than by timing: the assertion is that the
    // count does not SCALE with rows, so it is measured at two different
    // row counts and compared, not just checked against a constant once.
    //
    // THE CONSTANT WAS 1 UNTIL TICKET 843d8d9, which added a SECOND batched
    // read of the same table (findLastApplyBotOutcomesForApplications, for
    // `lastApplyBotOutcome`). Both halves of the guard are unchanged in
    // strength: this is still an EXACT count, not a bound, so a per-row
    // read added later still fails here -- and the scaling comparison
    // below, which is the property the title names, never depended on the
    // number at all.
    //
    // WHY IT IS TWO QUERIES AND NOT ONE. The two reads answer different
    // questions of the same table and cannot be merged without one of them
    // losing the property it depends on:
    // findActiveApplyBotJobsForApplications is scoped to ACTIVE_STATUSES --
    // the one-active-per-application index's own predicate -- and returns
    // AT MOST ONE row per application BECAUSE of that index, which is what
    // makes it safe to report as "what an enqueue would be refused for".
    // The 843d8d9 read is deliberately NOT scoped that way (it reports the
    // LATEST job whatever its status, then asks what it was), so folding
    // them into one statement would mean up to two rows per application and
    // a status-dependent reading of each -- entangling a field whose
    // correctness is defined by matching that index exactly with one whose
    // correctness requires not matching it.
    const APPLYBOT_BATCHED_READS_PER_PAGE = 2;
    const app = buildApp({ logger: false });
    const user = await createUser("active-job-no-n-plus-one@example.com");
    const token = await signInAs(user.id);

    const one = await createApplication({ userId: user.id, company: "N1 Co", role: "1" });
    await queueFor(user.id, one.id);

    /**
     * Counts pool.query calls whose SQL mentions `applybot_jobs` while the
     * returned handle is open, passing every call straight through to the
     * real pool (the spy wraps, it does not replace -- a stubbed query
     * would make this test pass without the route ever reading anything).
     */
    function countApplybotQueries(): { stop: () => number } {
      const passThrough = pool.query.bind(pool) as (...args: unknown[]) => unknown;
      let count = 0;
      const spy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
        const sql = typeof args[0] === "string" ? args[0] : "";
        if (sql.includes("applybot_jobs")) count += 1;
        return passThrough(...args);
      }) as never);
      return {
        stop: () => {
          spy.mockRestore();
          return count;
        },
      };
    }

    const single = countApplybotQueries();
    const firstResponse = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    const queriesForOneRow = single.stop();
    expect(firstResponse.statusCode).toBe(200);
    expect(queriesForOneRow).toBe(APPLYBOT_BATCHED_READS_PER_PAGE);

    // Four more applications, three of them with their own active job.
    const extras = [];
    for (const label of ["2", "3", "4", "5"]) {
      extras.push(
        await createApplication({ userId: user.id, company: `N${label} Co`, role: label }),
      );
    }
    await queueFor(user.id, extras[0].id);
    await queueFor(user.id, extras[1].id);
    await queueFor(user.id, extras[2].id);

    const many = countApplybotQueries();
    const secondResponse = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    const queriesForFiveRows = many.stop();
    expect(secondResponse.statusCode).toBe(200);
    expect((secondResponse.json() as { applications: unknown[] }).applications).toHaveLength(5);
    expect(queriesForFiveRows).toBe(queriesForOneRow);
    expect(queriesForFiveRows).toBe(APPLYBOT_BATCHED_READS_PER_PAGE);
  });

  it("the ownership clause is load-bearing, not decoration: a foreign application id passed straight to the query comes back empty", async () => {
    // Raised by this ticket's adversarial review, which mutated `user_id =
    // $1` out of the batched read and watched every test still pass. The
    // route-level test above cannot catch that: it only ever passes the
    // CALLER'S OWN ids, so `application_id = ANY(...)` already excludes the
    // other user's row and the ownership clause never gets a chance to
    // matter. The claim in findActiveApplyBotJobsForApplications' own
    // comment -- that the clause is defence in depth -- is only worth
    // making if something can tell when it is gone, so this calls the query
    // DIRECTLY with an id the function must refuse: a real, really-active
    // job, on a real application, belonging to someone else.
    const mine = await createUser("active-job-ownership-mine@example.com");
    const theirs = await createUser("active-job-ownership-theirs@example.com");
    const theirApplication = await createApplication({
      userId: theirs.id,
      company: "Ownership Fixture Co",
      role: "Engineer",
    });
    const enqueued = await enqueueApplyJob(theirs.id, theirApplication.id, "user");
    if (enqueued.kind !== "enqueued") throw new Error(`expected enqueued, got ${enqueued.kind}`);

    // The control: for its real owner the SAME id and the SAME row do come
    // back, so an empty result below is the ownership clause and not a
    // query that cannot find anything at all.
    const asOwner = await findActiveApplyBotJobsForApplications(theirs.id, [theirApplication.id]);
    expect(asOwner.get(theirApplication.id)?.status).toBe("queued");

    const asStranger = await findActiveApplyBotJobsForApplications(mine.id, [theirApplication.id]);
    expect(asStranger.size).toBe(0);
  });

  it("THE INDEX SAYS SO, not this file: the live one_active_per_application predicate is exactly ACTIVE_STATUSES, and excludes every terminal status", async () => {
    // The acceptance criterion said to verify the terminal-status cases
    // against the index definition rather than assume them. This reads the
    // predicate out of the live catalog -- whatever the migrations actually
    // produced, including a wrong version -- and compares it against the one
    // constant the server scopes both the enqueue and the dashboard read to.
    const definition = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'applybot_jobs_one_active_per_application'",
    );
    expect(definition.rows).toHaveLength(1);
    const indexdef = definition.rows[0].indexdef;

    // Unique: a second ACTIVE job for one application is what it refuses.
    expect(indexdef).toMatch(/CREATE UNIQUE INDEX/);

    const quoted = (status: string) => new RegExp(`'${status}'::text`);
    for (const status of ACTIVE_STATUSES) {
      expect(indexdef).toMatch(quoted(status));
    }
    // And the terminal ones are NOT in it -- which is the whole reason a
    // failed or cancelled job leaves the button enabled.
    for (const status of ["succeeded", "failed", "cancelled"]) {
      expect(indexdef).not.toMatch(quoted(status));
    }
  });
});

/**
 * GET /applications' `lastApplyBotOutcome` (ticket 843d8d9).
 *
 * THE DEFECT THIS PINS. A `failed` job's `error` was rendered nowhere in the
 * app, because it is in none of the three populations anything read:
 * `/applybot/jobs/needs-input` filters to paused PRE_SUBMIT_PHASES jobs,
 * `/applybot/jobs/queue` counts only `queued`/`running`, and
 * `activeApplyBotJob` (the describe above) is scoped to ACTIVE_STATUSES.
 * `applybot_jobs_error_explains_status` guarantees every `failed` row HAS a
 * sentence, and the sentence had no reader. Nicole lost two evenings to it.
 *
 * SAME FIXTURE DISCIPLINE AS THE DESCRIBE ABOVE, and for the same reason:
 * every job here is driven through the REAL transitions (enqueue -> claim ->
 * fill -> submit -> succeed/error), never by writing an `applybot_jobs` row
 * by hand. That matters more here than anywhere, because the distinction
 * this field draws is `submit_attempted_at IS NULL` -- a write-once column
 * CHECK-tied to the phase. A hand-written row could hold a combination the
 * schema forbids, and this file would then be pinning a state production
 * cannot reach.
 *
 * Company/role strings and error sentences are invented. Nicole's own rows
 * carry real employers and are never touched by a test.
 */
describe("GET /applications -- lastApplyBotOutcome (ticket 843d8d9)", () => {
  type WireOutcome = {
    kind: string;
    error: string | null;
    finishedAt: string | null;
  } | null;

  async function readOutcome(
    app: ReturnType<typeof buildApp>,
    token: string,
    applicationId: string,
  ): Promise<{ lastApplyBotOutcome: WireOutcome; activeApplyBotJob: unknown }> {
    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{
        id: string;
        lastApplyBotOutcome: WireOutcome;
        activeApplyBotJob: unknown;
      }>;
    };
    const found = body.applications.find((a) => a.id === applicationId);
    if (found === undefined) throw new Error("expected the fixture's application in the response");
    return found;
  }

  /** enqueue -> claim -> `running`, returning the worker's lease. */
  async function runFor(
    userId: string,
    applicationId: string,
  ): Promise<{ id: string; leaseId: string }> {
    const enqueued = await enqueueApplyJob(userId, applicationId, "user");
    if (enqueued.kind !== "enqueued") throw new Error(`expected enqueued, got ${enqueued.kind}`);
    const claimed = await claimNextApplyJob();
    if (claimed === null || claimed.id !== enqueued.job.id) {
      throw new Error("expected to claim the fixture's own job");
    }
    return { id: enqueued.job.id, leaseId: claimed.leaseId };
  }

  const NAVIGATED = { finalUrl: "https://example.test/apply", pageTitle: "Apply", httpStatus: 200 };

  /**
   * THE SENTENCE THE WHOLE TICKET IS ABOUT, in the shape ApplyBot really
   * writes one: a read-back mismatch that names the field and says it
   * stopped short of submitting. Invented, and deliberately long enough
   * that a truncating or summarising response would fail the equality
   * assertion rather than a substring one.
   */
  const FAILED_SENTENCE =
    "ApplyBot checked what it typed and found something different in Preferred pronouns: " +
    "the box holds 4 character(s) and ApplyBot typed 11. It stopped before submitting.";

  it("FAILED: the row carries the job's own sentence, byte for byte", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-failed@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Northwind Logistics",
      role: "Platform Engineer",
    });
    const job = await runFor(user.id, application.id);
    // Pre-submit, so recordApplyJobError's own CASE writes `failed` rather
    // than `needs_human` -- which is also why a `failed` row provably never
    // crossed the submit boundary.
    await recordApplyJobError(job.id, job.leaseId, FAILED_SENTENCE);

    const row = await readOutcome(app, token, application.id);
    expect(row.lastApplyBotOutcome?.kind).toBe("failed");
    // EQUALITY, not containment: the acceptance criterion is that the
    // sentence arrives intact, and a response that truncated, summarised or
    // replaced it would pass a substring check.
    expect(row.lastApplyBotOutcome?.error).toBe(FAILED_SENTENCE);
    expect(row.lastApplyBotOutcome?.finishedAt).toEqual(expect.any(String));

    // And the row is still re-enqueueable: `failed` is outside
    // applybot_jobs_one_active_per_application, so nothing here resurrects
    // the row as blocked. The notice is information, not a job state.
    expect(row.activeApplyBotJob).toBeNull();
  });

  it("SUCCEEDED WITHOUT SUBMITTING: reported as its own kind, with no error", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-prepared@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Cascade Analytics",
      role: "Data Engineer",
    });
    const job = await runFor(user.id, application.id);
    // The `prep_only` shape: the job runs to completion having never
    // reached beginApplyJobSubmit, so `submit_attempted_at` stays NULL and
    // the phase stays pre-submit. This is the one Nicole hit most recently
    // -- a form read, nothing typed, reported as success.
    if (!(await markApplyJobSucceeded(job.id, job.leaseId, NAVIGATED))) {
      throw new Error("expected to mark the fixture's job succeeded");
    }

    const row = await readOutcome(app, token, application.id);
    expect(row.lastApplyBotOutcome?.kind).toBe("succeeded-without-submitting");
    expect(row.lastApplyBotOutcome?.error).toBeNull();

    // THE SIGNAL, asserted at the source rather than inferred from the wire:
    // the row really does carry a NULL submit_attempted_at, which is what
    // makes "nothing was sent to the employer" a database fact rather than
    // a guess about what the worker did.
    const stored = await findApplyJob(job.id);
    expect(stored?.submitAttemptedAt).toBeNull();
  });

  it("SUCCEEDED HAVING SUBMITTED: reports nothing, because there is nothing to correct", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-submitted@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Ridgeline Robotics",
      role: "Controls Engineer",
    });
    const job = await runFor(user.id, application.id);
    if (!(await markApplyJobFilling(job.id, job.leaseId))) {
      throw new Error("expected to mark filling");
    }
    if (!(await beginApplyJobSubmit(job.id, job.leaseId))) {
      throw new Error("expected to cross the submit boundary");
    }
    if (!(await markApplyJobSubmitted(job.id, job.leaseId))) {
      throw new Error("expected to mark submitted");
    }
    if (!(await markApplyJobSucceeded(job.id, job.leaseId, NAVIGATED))) {
      throw new Error("expected to mark succeeded");
    }

    // THE DISCRIMINATOR. Same status as the test above -- `succeeded` --
    // and the opposite answer, because this one crossed the boundary. If
    // this and the previous test ever agree, the field has stopped telling
    // a submitted application apart from one that was never sent, which is
    // the entire second half of the confusion.
    const row = await readOutcome(app, token, application.id);
    expect(row.lastApplyBotOutcome).toBeNull();
    const stored = await findApplyJob(job.id);
    expect(stored?.submitAttemptedAt).toEqual(expect.any(Date));
  });

  it("STOPPED AT THE SUBMIT BOUNDARY: reports nothing -- 8d6db9b's state is untouched", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-boundary@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Harbor Point Systems",
      role: "Reliability Engineer",
    });
    const job = await runFor(user.id, application.id);
    if (!(await markApplyJobFilling(job.id, job.leaseId))) {
      throw new Error("expected to mark filling");
    }
    if (!(await beginApplyJobSubmit(job.id, job.leaseId))) {
      throw new Error("expected to cross the submit boundary");
    }
    await recordApplyJobError(job.id, job.leaseId, "chromium crashed mid-submit");

    // Past the boundary, recordApplyJobError writes `needs_human`, NOT
    // `failed` -- so this field excludes it by its status filter alone.
    // That exclusion is Nicole's decision, not an oversight: she left a
    // post-submit-boundary row offering nothing, because "nobody may decide
    // on the user's behalf whether a job that may have submitted becomes
    // requeueable", and the one thing this surface says -- that nothing was
    // sent -- is precisely what that state cannot honestly claim.
    const row = await readOutcome(app, token, application.id);
    expect(row.lastApplyBotOutcome).toBeNull();
    // And the row still reports the state it already reported, so this
    // ticket has neither hidden nor duplicated 8d6db9b's subject.
    expect(row.activeApplyBotJob).toEqual({ status: "needs_human", pastSubmitBoundary: true });
  });

  it("PAUSED PRE-SUBMIT: reports nothing -- that job has a card of its own", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-paused@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Meridian Foods",
      role: "Supply Analyst",
    });
    const job = await runFor(user.id, application.id);
    const paused = await pauseApplyJobForQuestions(job.id, job.leaseId, "stuck", [
      { questionText: "What is your desired salary?", controlKind: "text", kind: "field" },
    ]);
    if (paused !== "paused") throw new Error(`expected to pause, got ${paused}`);

    // A pause is answerable and already has its own card in "Needs your
    // input". Reporting it here too would be a second, actionless copy of
    // something the user can actually resolve.
    const row = await readOutcome(app, token, application.id);
    expect(row.lastApplyBotOutcome).toBeNull();
  });

  it("QUEUED and RUNNING: report nothing, because the run has not finished", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-active@example.com");
    const token = await signInAs(user.id);
    const queued = await createApplication({
      userId: user.id,
      company: "Atlas Freight",
      role: "Backend Engineer",
    });
    const running = await createApplication({
      userId: user.id,
      company: "Beacon Health",
      role: "Integrations Engineer",
    });
    // Claim first, so the remaining enqueue is the one left `queued`.
    await runFor(user.id, running.id);
    const stillQueued = await enqueueApplyJob(user.id, queued.id, "user");
    if (stillQueued.kind !== "enqueued") throw new Error("expected enqueued");

    expect((await readOutcome(app, token, queued.id)).lastApplyBotOutcome).toBeNull();
    expect((await readOutcome(app, token, running.id)).lastApplyBotOutcome).toBeNull();
  });

  it("CANCELLED: reports nothing -- the user stopped it themselves", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-cancelled@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Solstice Media",
      role: "Frontend Engineer",
    });
    const job = await runFor(user.id, application.id);
    const paused = await pauseApplyJobForQuestions(job.id, job.leaseId, "stuck", [
      { questionText: "Q", controlKind: "text", kind: "field" },
    ]);
    if (paused !== "paused") throw new Error(`expected to pause, got ${paused}`);
    const abandoned = await abandonApplyJob(user.id, job.id);
    if (abandoned.kind !== "abandoned") {
      throw new Error(`expected abandoned, got ${abandoned.kind}`);
    }

    // The user's own decision to stop needs no explanation read back to
    // them. `cancelled` is also not required to carry an `error` at all
    // (migration 1799200000000 left applybot_jobs_error_explains_status
    // alone on purpose), so there may be no sentence to show.
    const row = await readOutcome(app, token, application.id);
    expect(row.lastApplyBotOutcome).toBeNull();
  });

  it("THE LATEST RUN ONLY: a new attempt clears the previous failure", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-latest@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Lakeside Instruments",
      role: "Firmware Engineer",
    });
    const failed = await runFor(user.id, application.id);
    await recordApplyJobError(failed.id, failed.leaseId, FAILED_SENTENCE);

    // Proven to be reported first, so the clearing below is a real
    // transition and not a test that never saw the sentence at all.
    expect((await readOutcome(app, token, application.id)).lastApplyBotOutcome?.error).toBe(
      FAILED_SENTENCE,
    );

    // `failed` is terminal and outside the one-active-per-application
    // index, so the user can press the button again -- and the moment they
    // do, the stale explanation is no longer this application's news. This
    // self-clearing is why the notice needs no dismiss control.
    const again = await enqueueApplyJob(user.id, application.id, "user");
    if (again.kind !== "enqueued") throw new Error(`expected enqueued, got ${again.kind}`);

    const row = await readOutcome(app, token, application.id);
    expect(row.lastApplyBotOutcome).toBeNull();
    expect(row.activeApplyBotJob).toEqual({ status: "queued", pastSubmitBoundary: false });
  });

  it("NO JOB AT ALL: reports nothing", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-none@example.com");
    const token = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Periwinkle Press",
      role: "Editor",
    });

    expect((await readOutcome(app, token, application.id)).lastApplyBotOutcome).toBeNull();
  });

  it("is scoped to the owner: a stranger cannot read another user's failure sentence", async () => {
    const mine = await createUser("last-outcome-mine@example.com");
    const theirs = await createUser("last-outcome-theirs@example.com");
    const theirApplication = await createApplication({
      userId: theirs.id,
      company: "Someone Else Co",
      role: "Engineer",
    });
    const job = await runFor(theirs.id, theirApplication.id);
    await recordApplyJobError(job.id, job.leaseId, FAILED_SENTENCE);

    // Same defence-in-depth posture the sibling read is pinned for: the
    // error sentence can name a form field and an employer, so reading it
    // for someone else's application must come back empty rather than
    // merely be filtered out one layer up.
    const asOwner = await findLastApplyBotOutcomesForApplications(theirs.id, [theirApplication.id]);
    expect(asOwner.get(theirApplication.id)?.error).toBe(FAILED_SENTENCE);

    const asStranger = await findLastApplyBotOutcomesForApplications(mine.id, [
      theirApplication.id,
    ]);
    expect(asStranger.size).toBe(0);
  });

  /**
   * FIX 1 FROM THIS TICKET'S `fable` REVIEW -- THE PER-APPLICATION KEYING,
   * which nothing pinned and the reviewer exploited twice.
   *
   * TWO MUTANTS SURVIVED EVERY TEST IN THIS FILE, the full apps/api suite
   * included:
   *
   *   MX  routes.ts's `lastApplyBotOutcomes.get(application.id) ?? null`
   *       -> `[...lastApplyBotOutcomes.values()][0] ?? null`. EVERY ROW ON
   *       THE PAGE SHOWS THE FIRST APPLICATION'S SENTENCE -- the wrong
   *       employer's failure, on every row, which is a worse defect than
   *       the invisibility this ticket set out to fix.
   *   MY  `DISTINCT ON (application_id)` -> `DISTINCT ON (user_id)`: one
   *       outcome per USER, every other application's silently gone.
   *
   * WHY THEY SURVIVED, and it is a fixture shape rather than a missing
   * assertion: every other test in this describe gives its user exactly ONE
   * application, so `get(id)`, "the first value" and "the only value" are
   * indistinguishable. The two-application test that does exist
   * (apps/web's "lands on ITS OWN row") is FIXTURE-FED -- it hands the
   * component a response it wrote itself, so it cannot see how the server
   * keyed anything.
   *
   * THIS TEST IS THE ONE SHAPE THAT SEPARATES THEM: one user, THREE
   * applications, and three DIFFERENT expected answers read through the
   * real endpoint. Both kinds are present, so MX lands a `failed` sentence
   * on a row whose own job succeeded (and vice versa depending on which
   * value is first), and MY blanks at least two of the three -- neither can
   * be satisfied by any single answer, whatever order the rows come back
   * in. That last property is deliberate: an earlier draft used
   * failed-plus-null, which MY can survive whenever the surviving row
   * happens to be the reporting one.
   */
  it("KEYS EVERY ROW TO ITS OWN JOB: three applications, three different answers", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("last-outcome-keying@example.com");
    const token = await signInAs(user.id);

    const stopped = await createApplication({
      userId: user.id,
      company: "Northwind Logistics",
      role: "Platform Engineer",
    });
    const preparedOnly = await createApplication({
      userId: user.id,
      company: "Cascade Analytics",
      role: "Data Engineer",
    });
    const untouched = await createApplication({
      userId: user.id,
      company: "Periwinkle Press",
      role: "Editor",
    });

    // Sequential, not concurrent: one running job per user (jobs.ts's claim
    // predicate), so the first job is driven to a terminal state before the
    // second is enqueued. That also makes `preparedOnly`'s job the NEWEST
    // of the two, which is what MY would latch onto.
    const failedJob = await runFor(user.id, stopped.id);
    await recordApplyJobError(failedJob.id, failedJob.leaseId, FAILED_SENTENCE);

    const succeededJob = await runFor(user.id, preparedOnly.id);
    if (!(await markApplyJobSucceeded(succeededJob.id, succeededJob.leaseId, NAVIGATED))) {
      throw new Error("expected to mark the fixture's job succeeded");
    }

    // Read the WHOLE page once, the way the dashboard does, rather than
    // three single-row reads: MX is a property of assembling a page of
    // rows, and a test that fetched one row at a time would never see it.
    const response = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      applications: Array<{ id: string; lastApplyBotOutcome: WireOutcome }>;
    };
    expect(body.applications).toHaveLength(3);

    const byId = new Map(body.applications.map((a) => [a.id, a.lastApplyBotOutcome]));

    // 1. The stopped one carries ITS OWN sentence.
    expect(byId.get(stopped.id)?.kind).toBe("failed");
    expect(byId.get(stopped.id)?.error).toBe(FAILED_SENTENCE);

    // 2. The prepared-only one carries ITS OWN, DIFFERENT answer -- not the
    //    other application's failure, which is precisely what MX serves it.
    expect(byId.get(preparedOnly.id)?.kind).toBe("succeeded-without-submitting");
    expect(byId.get(preparedOnly.id)?.error).toBeNull();

    // 3. And the one ApplyBot never touched says nothing at all, so "every
    //    row got an answer" cannot pass either.
    expect(byId.get(untouched.id)).toBeNull();

    // The sentence appears EXACTLY ONCE across the page. Asserted
    // separately from the per-row checks above because it is the
    // user-visible form of the defect -- one employer's failure printed
    // against another employer's row -- and it holds even if a future
    // mutant keeps row 1 correct while duplicating it onto the others.
    const carryingTheSentence = body.applications.filter(
      (a) => a.lastApplyBotOutcome?.error === FAILED_SENTENCE,
    );
    expect(carryingTheSentence.map((a) => a.id)).toEqual([stopped.id]);
  });

  it("asks for nothing when given no applications", async () => {
    // The early return that keeps a page with zero rows from issuing a
    // query with an empty array -- same shape as the sibling read's.
    const user = await createUser("last-outcome-empty@example.com");
    expect((await findLastApplyBotOutcomesForApplications(user.id, [])).size).toBe(0);
  });
});

describe("schema drift guards (ticket 9758507, following f33049c's job_url finding)", () => {
  // f33049c's review found that listApplicationsForUser's hand-written
  // SELECT never listed job_url, even though ApplicationRow declared it
  // and mapApplicationRow read it -- so every application's jobUrl came
  // back `undefined` forever, and nothing noticed because
  // `pool.query<ApplicationRow>()`'s generic is just a cast; pg never
  // checks it against the real SQL. ticket 9758507 fixed the column list
  // itself to come from one shared constant (APPLICATION_COLUMNS /
  // APPLICATION_SELECT in src/db/queries.ts, `satisfies`-checked against
  // ApplicationRow) so that direction can no longer compile silently.
  // These two tests are the runtime backstop for what the compiler can't
  // see: whether the actual, live database agrees.
  //
  // IMPORTANT: if a field is ever added to (or removed from)
  // ApplicationRow/Application, update BOTH of these tests' expected
  // column lists and the fixture below -- that is the maintenance cost of
  // a hand-maintained guard, traded deliberately for not needing a bigger
  // framework for this table (8 columns as of ticket ed55128; 7 as of ticket 2b94cb8, which moved
  // the six match-scoring columns out to their own table -- guarded the
  // same way in test/application-resume-scores.test.ts).

  it("keeps the applications table's real columns in sync with what the application queries assume", async () => {
    const result = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'applications'`,
    );
    const actualColumns = result.rows.map((row) => row.column_name).sort();

    // Mirrors APPLICATION_COLUMNS in src/db/queries.ts -- not imported
    // from there on purpose: importing it would make this test tautological
    // (it would always match itself) and catch nothing if the SHARED
    // constant itself silently fell out of sync with the real schema (e.g.
    // a migration renames or drops a column but nobody touches
    // queries.ts). This independent, hand-written list is the actual check.
    //
    // match_score/rationale/level_fit/level_fit_note/strengths/gaps
    // (ticket bde55f3, epic 9e55f38) WERE real columns here, and are NOT
    // any more: ticket 2b94cb8 dropped all six and moved scoring into
    // application_resume_scores, keyed by (application_id, resume_id). This
    // list is the independent, hand-written assertion that they really are
    // gone from the live table -- `toEqual` (not a subset check) means a
    // migration that left one behind fails here.
    const expectedColumns = [
      "id",
      "user_id",
      "company",
      "role",
      "notes",
      "job_url",
      // Ticket ed55128 (migration 1798000000000): provenance, not
      // capability -- see ApplicationOrigin in src/db/types.ts.
      "origin",
      "created_at",
    ].sort();

    expect(actualColumns).toEqual(expectedColumns);
  });

  it("returns every ApplicationRow field with its real value through listApplicationsForUser -- not a silently-undefined one (mutation-tested: this fails if job_url, or any other column, is dropped from the generated SELECT)", async () => {
    const user = await createUser("drift-guard@example.com");
    const created = await createApplication({
      userId: user.id,
      company: "Drift Guard Co",
      role: "Staff Engineer",
      notes: "some notes",
      // A real, non-null, non-default value for every nullable field, so a
      // query that silently drops a column reads back `undefined` --
      // which fails a `toBe(...)` assertion against a concrete expected
      // value, unlike a bare `toBeDefined()` which `undefined` would also
      // dodge for the wrong reason (it would fail, which is fine), but
      // unlike a loose check this also proves the RIGHT value made the
      // round trip, not merely *a* value.
      jobUrl: "https://example.com/drift-guard-job",
    });

    const page = await listApplicationsForUser(user.id, { limit: 10, offset: 0 });

    expect(page.applications).toHaveLength(1);
    const application = page.applications[0];
    expect(application.id).toBe(created.id);
    expect(application.userId).toBe(user.id);
    expect(application.company).toBe("Drift Guard Co");
    expect(application.role).toBe("Staff Engineer");
    expect(application.notes).toBe("some notes");
    expect(application.jobUrl).toBe("https://example.com/drift-guard-job");
    // createApplication was called without an `origin`, so this is also the
    // assertion that its default really is 'app' (ticket ed55128) rather
    // than reading back undefined from a SELECT that forgot the column.
    expect(application.origin).toBe("app");
    expect(application.createdAt).toBeInstanceOf(Date);
    // And nothing else: an Application is EXACTLY these eight fields as of
    // ticket ed55128 (seven as of 2b94cb8, plus origin). `toEqual` on the
    // whole object is what would catch a stale match-scoring field left on
    // the type and quietly read back as `undefined` from a table that no
    // longer has the column.
    expect(application).toEqual({
      id: created.id,
      userId: user.id,
      company: "Drift Guard Co",
      role: "Staff Engineer",
      notes: "some notes",
      jobUrl: "https://example.com/drift-guard-job",
      origin: "app",
      createdAt: application.createdAt,
    });
  });
});
