import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  type SearchPostingSnapshotInput,
  createAnonymousResumeUpload,
  createApplicationFromSearch,
  createUser,
  findUnscoredScorePairsForUser,
  linkResumeToUser,
  listResumeScoresForApplications,
  saveJobScore,
  setSelectedResumesForScoring,
  upsertSearchPreferences,
} from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import { AI_FEATURES } from "../src/integrations/anthropic/usage.js";
import {
  createBoundedScoreJob,
  createScoringConcurrencyLimiter,
} from "../src/matching/scoreBatch.js";
import { SCORING_MODEL } from "../src/matching/scoring.js";
import type { ScorableJob, ScoreJobFn, ScoredJobFields } from "../src/matching/scoring.js";
import { type ScoringClaims, createScoringClaims } from "../src/matching/scoringClaims.js";
import {
  MISSING_SCORE_SWEEP_CAP,
  estimateUsdPerScoringCall,
  sweepMissingScores,
} from "../src/search/missingScores.js";
import { type ScoringTarget, runJobSearch } from "../src/search/run.js";
import { createSearchScheduler } from "../src/search/scheduler.js";
import type {
  JobSource,
  NormalizedJob,
  SearchCriteria,
  SourceSearchResult,
} from "../src/sources/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// The re-score pass (ticket 50c8135) against a REAL, disposable test
// Postgres -- same requirements and reasoning as
// test/application-resume-scores.test.ts's header.
//
// NOT ONE ANTHROPIC CALL IS MADE ANYWHERE IN THIS FILE. Every scorer is a
// fake built here; test/setup/no-live-anthropic.ts is the backstop. That
// matters more than usual for this suite: the thing under test is a
// mechanism whose entire purpose is to spend money, so a test that
// accidentally reached the real API would be billed for exactly as many
// calls as the mechanism is designed to make.
//
// WHAT IS COVERED, grouped as the ticket's acceptance criteria are:
//  - a missing pair is found and scored; a pair that already has a row is
//    not re-scored, and a second sweep makes no second call (idempotence);
//  - the cap holds, and a sweep says what it will cost before it starts;
//  - a failing pair neither wedges the sweep nor loses the rest of it;
//  - two CONCURRENT sweeps, and a sweep racing a search run's own
//    dispatch, each score a pair exactly once;
//  - applications with no posting snapshot (everything created before this
//    ticket's migration) are not returned at all.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM application_postings LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `missing-scores.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "application_postings",
    "resumes",
    "application_resume_scores",
    "search_preferences",
    "search_runs",
    "ai_usage_events",
  ]);
});

afterAll(async () => {
  await closePool();
});

const FULL_SCORE: ScoredJobFields = {
  matchScore: 71,
  components: {
    skillsMatch: 71,
    experienceDepth: 71,
    domainFit: 71,
    keywordCoverage: 71,
  },
  rationale: "Covers the core of the posting.",
  levelFit: "well_matched",
  levelFitNote: "",
  strengths: ["TypeScript"],
  gaps: ["Kubernetes"],
};

const UNSCORED_RESULT: ScoredJobFields = {
  matchScore: null,
  components: null,
  rationale: null,
  levelFit: null,
  levelFitNote: null,
  strengths: null,
  gaps: null,
};

/** Far enough in the future that every application this file creates
 * counts as "created before" it -- the default for tests that are not
 * about the createdBefore bound itself. */
const AFTER_EVERYTHING = new Date(Date.now() + 60_000);

/** A linked, checked resume for this user. */
async function checkedResumes(userId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const correlationTokenHash = `missing-scores-${randomUUID()}`;
    const created = await createAnonymousResumeUpload({
      correlationTokenHash,
      fileName: `resume-${i}.pdf`,
      contentType: "application/pdf",
      fileBytes: Buffer.from(`%PDF-1.4 missing scores ${i}`),
      name: `Resume ${i}`,
    });
    expect(await linkResumeToUser(correlationTokenHash, userId)).toBe(true);
    ids.push(created.id);
  }
  expect((await setSelectedResumesForScoring(userId, ids)).ok).toBe(true);
  return ids;
}

let applicationCounter = 0;

/** One application created the way live search creates them -- snapshot
 * included, because createApplicationFromSearch requires one. */
async function searchApplication(
  userId: string,
  posting: Partial<SearchPostingSnapshotInput> = {},
): Promise<string> {
  applicationCounter += 1;
  const created = await createApplicationFromSearch({
    userId,
    company: `Acme ${applicationCounter}`,
    role: `Engineer ${applicationCounter}`,
    jobUrl: `https://jobs.example.com/${applicationCounter}`,
    rawNote: "seeded by missing-scores.test.ts",
    posting: { description: `Description ${applicationCounter}`, ...posting },
  });
  if (created === null) throw new Error("searchApplication: the insert was deduplicated");
  return created.id;
}

/** An application with NO posting snapshot -- i.e. every application this
 * app created before ticket 50c8135's migration, and what the tracker
 * import still creates. */
async function applicationWithoutSnapshot(userId: string): Promise<string> {
  const id = await searchApplication(userId);
  await pool.query("DELETE FROM application_postings WHERE application_id = $1", [id]);
  return id;
}

interface FakeScorer {
  targets: ScoringTarget[];
  /** Every job handed to a scorer, in call order, with its resume. */
  calls: Array<{ resumeId: string; job: ScorableJob }>;
}

/**
 * One ScoringTarget per resume, each recording its calls into one shared
 * list. `respond` decides what each call resolves (or throws) -- the seam
 * every test in this file uses instead of a real Claude call.
 */
function fakeScorers(
  resumeIds: readonly string[],
  respond: (call: { resumeId: string; job: ScorableJob }) => Promise<ScoredJobFields> = async () =>
    FULL_SCORE,
): FakeScorer {
  const calls: FakeScorer["calls"] = [];
  return {
    calls,
    targets: resumeIds.map((resumeId) => ({
      resumeId,
      scoreJob: async (job) => {
        const call = { resumeId, job };
        calls.push(call);
        return respond(call);
      },
    })),
  };
}

let postingCounter = 0;

/** One NormalizedJob off a fake source adapter -- same shape as
 * test/search-scheduler.test.ts's own `posting` helper. */
function freshPosting(): NormalizedJob {
  postingCounter += 1;
  return {
    externalId: `ext-${postingCounter}`,
    dataSource: "greenhouse",
    title: "Engineer",
    description: `Fresh posting ${postingCounter}.`,
    company: "Fresh Co",
    jobUrl: `https://jobs.example.com/fresh/${postingCounter}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

/** The JSON body the fake Anthropic client replies with -- the six fields
 * parseScoringResponse validates. */
const SCORING_REPLY = {
  components: {
    skillsMatch: 64,
    experienceDepth: 64,
    domainFit: 64,
    keywordCoverage: 64,
  },
  rationale: "Reasonable overlap.",
  levelFit: "well_matched",
  levelFitNote: "",
  strengths: ["Testing"],
  gaps: [],
};

/**
 * A fake AnthropicMessagesClient that answers every scoring call with a
 * valid structured reply, recording the prompt text it was sent.
 *
 * NOT A NETWORK CALL, AND IT CANNOT BECOME ONE: nothing here constructs
 * the real SDK, and test/setup/no-live-anthropic.ts both clears the
 * credentials and makes any request to an anthropic.com host throw. Same
 * hand-written fake shape as test/scoring.test.ts's fakeClient -- used
 * here (rather than a fake ScoreJobFn) by the tests that go through the
 * REAL scheduler wiring, which builds its own scorers from a client.
 */
function fakeAnthropic(prompts: string[]): AnthropicMessagesClient {
  return {
    beta: {
      messages: {
        async create(params) {
          const blocks = params.messages[0].content;
          prompts.push(
            Array.isArray(blocks)
              ? blocks
                  .map((block) =>
                    "text" in block && typeof block.text === "string" ? block.text : "",
                  )
                  .join("")
              : String(blocks),
          );
          return {
            id: "msg_test",
            type: "message",
            role: "assistant",
            model: SCORING_MODEL,
            content: [{ type: "text", text: JSON.stringify(SCORING_REPLY), citations: null }],
            stop_reason: "end_turn",
            stop_sequence: null,
            stop_details: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          } as unknown as Anthropic.Beta.Messages.BetaMessage;
        },
      },
    },
  };
}

/** Polls until `predicate` holds -- for the one thing in this file that is
 * genuinely fire-and-forget: the scheduler's post-run sweep, which is
 * deliberately NOT awaited by the run (see scheduler.ts's sweep()). */
async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A Fastify instance whose log lines this test can read back. */
function loggingApp(lines: string[]): FastifyInstance {
  return Fastify({
    logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
  });
}

function logEntries(lines: string[]): Array<Record<string, unknown>> {
  return lines
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function scoredPairs(): Promise<Array<{ application_id: string; resume_id: string }>> {
  const result = await pool.query<{ application_id: string; resume_id: string }>(
    "SELECT application_id, resume_id FROM application_resume_scores ORDER BY application_id, resume_id",
  );
  return result.rows;
}

/** One recorded match_scoring call, so the cost estimate has something to
 * average. Written straight to the table rather than through the usage
 * decorator: this file is about the sweep, not about the recorder. */
async function recordUsage(
  overrides: Partial<{
    feature: string;
    model: string;
    outcome: string;
    inputTokens: number;
    outputTokens: number;
    cacheCreation: number;
    cacheRead: number;
  }> = {},
): Promise<void> {
  const row = {
    feature: "match_scoring",
    model: "claude-sonnet-5-5",
    outcome: "ok",
    inputTokens: 1000,
    outputTokens: 500,
    cacheCreation: 0,
    cacheRead: 2000,
    ...overrides,
  };
  await pool.query(
    `INSERT INTO ai_usage_events
       (feature, model, outcome, input_tokens, output_tokens,
        cache_creation_input_tokens, cache_read_input_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      row.feature,
      row.model,
      row.outcome,
      row.inputTokens,
      row.outputTokens,
      row.cacheCreation,
      row.cacheRead,
    ],
  );
}

describe("createScoringClaims", () => {
  // The claim set is in-process and tiny, but it is the ONLY thing
  // standing between two dispatchers and a double-charged pair, so its
  // three properties are asserted directly rather than only through the
  // sweep that uses it.
  it("grants a pair once, refuses it until released, and grants it again after", () => {
    const claims = createScoringClaims();

    const first = claims.claim("app-1", "resume-1");
    expect(first).not.toBeNull();
    expect(claims.claim("app-1", "resume-1")).toBeNull();
    // A DIFFERENT pair is unaffected -- the claim is per pair, not per
    // application and not global.
    expect(claims.claim("app-1", "resume-2")).not.toBeNull();
    expect(claims.claim("app-2", "resume-1")).not.toBeNull();

    first?.();
    expect(claims.claim("app-1", "resume-1")).not.toBeNull();
  });

  it("ignores a second release, so a stale one cannot drop a LATER holder's claim", () => {
    const claims = createScoringClaims();
    const release = claims.claim("app-1", "resume-1");
    release?.();

    // A new holder takes the pair...
    const second = claims.claim("app-1", "resume-1");
    expect(second).not.toBeNull();
    // ...and the first holder's release, called again (a `finally` plus an
    // error path, say), must NOT free what the second holder is holding --
    // which would let a third caller in and double-charge the pair.
    release?.();
    expect(claims.claim("app-1", "resume-1")).toBeNull();
  });
});

describe("schema drift guards (ticket 9758507's pattern, extended to application_postings by 50c8135)", () => {
  // The long-lived half of the migration's coverage: the migration test
  // (test/migrate-application-postings.test.ts) stops running the moment a
  // newer migration lands, and this does not. Hand-written rather than
  // imported from the query layer, for the same reason
  // test/application-resume-scores.test.ts gives: importing the column
  // list the SELECT uses would make the check tautological.
  it("keeps the application_postings table's real columns in sync with what the re-score queries assume", async () => {
    const result = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'application_postings'`,
    );
    expect(result.rows.map((row) => row.column_name).sort()).toEqual(
      [
        "application_id",
        "description",
        "location",
        "location_type",
        "pay_type",
        "commitment",
        "captured_at",
        // Added by ticket 13990ad (migration 1798800000000) for ApplyBot's
        // §4.4 posting-relative salary answers -- the re-score queries
        // this describe block guards do not read these three, but the
        // guard is over the table's real columns, not over what one
        // reader happens to use.
        "salary_range_min",
        "salary_range_max",
        "salary_range_currency",
      ].sort(),
    );
  });

  it("keeps application_id as the primary key and its cascade from applications", async () => {
    const constraints = await pool.query<{ contype: string; cols: string[]; confdeltype: string }>(
      `SELECT con.contype::text AS contype,
              array_agg(att.attname::text ORDER BY att.attname) AS cols,
              con.confdeltype::text AS confdeltype
         FROM pg_constraint con
         JOIN pg_class child ON child.oid = con.conrelid
         JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
        WHERE child.relname = 'application_postings'
          AND con.contype IN ('p', 'f')
        GROUP BY con.oid, con.contype, con.confdeltype
        ORDER BY 1`,
    );
    expect(constraints.rows).toEqual([
      // The foreign key, ON DELETE CASCADE ('c')...
      { contype: "f", cols: ["application_id"], confdeltype: "c" },
      // ...and the primary key, on the same single column: one snapshot
      // per application. (confdeltype is a space for a non-foreign-key
      // constraint, not an empty string -- it is a char, not nullable.)
      { contype: "p", cols: ["application_id"], confdeltype: " " },
    ]);
  });
});

describe("findUnscoredScorePairsForUser", () => {
  it("returns every (application, checked resume) pair with no score row, and nothing that has one", async () => {
    const user = await createUser("pairs@example.com");
    const [resumeA, resumeB] = await checkedResumes(user.id, 2);
    const appA = await searchApplication(user.id);
    const appB = await searchApplication(user.id);
    // One of the four pairs is already scored.
    await saveJobScore(appA, resumeA, FULL_SCORE);

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });

    expect(found.totalPairs).toBe(3);
    expect(found.pairs.map((p) => `${p.applicationId}:${p.resumeId}`).sort()).toEqual(
      [`${appA}:${resumeB}`, `${appB}:${resumeA}`, `${appB}:${resumeB}`].sort(),
    );
  });

  /**
   * THE RESCORE ROUTE, VERIFIED RATHER THAN ASSUMED (ticket 5d0c45f).
   *
   * That ticket changes the stored shape of every score, so every existing
   * row has to be re-measured, and its stated mechanism is "clear
   * application_resume_scores and let the sweep refill it" -- with an
   * explicit instruction to verify that before relying on it. Its
   * migration does exactly that DELETE (see
   * 1797900000000_add-score-components-to-application-resume-scores.ts),
   * so what has to be true is that an emptied table puts the pair back
   * into this query's result.
   *
   * It does, because this query selects on `NOT EXISTS (SELECT 1 FROM
   * application_resume_scores ...)` -- it asks about the ABSENCE of a row,
   * which is the same question whether the row never existed or was
   * deleted. This test is what keeps that true: a future rewrite of the
   * query that tracked "has been scored" on the application instead (a
   * boolean, a scored_at on `applications`) would still pass every other
   * test in this describe and would silently make a clear-and-resweep
   * impossible.
   */
  it("puts a pair back in the sweep's set once its score row is deleted -- the clear-and-rescore route 5d0c45f's migration takes", async () => {
    const user = await createUser("rescore-route@example.com");
    const [resume] = await checkedResumes(user.id, 1);
    const applicationId = await searchApplication(user.id);
    await saveJobScore(applicationId, resume, FULL_SCORE);

    const whileScored = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(whileScored.totalPairs).toBe(0);

    // Exactly what the migration does -- every row, no WHERE clause.
    await pool.query("DELETE FROM application_resume_scores");

    const afterClearing = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(afterClearing.totalPairs).toBe(1);
    expect(afterClearing.pairs.map((pair) => `${pair.applicationId}:${pair.resumeId}`)).toEqual([
      `${applicationId}:${resume}`,
    ]);
    // And the posting snapshot the re-score needs is still there -- the
    // DELETE touches scores only, so the sweep has something to score
    // against rather than finding the pair and skipping it.
    expect(afterClearing.pairs[0].posting.description).not.toBe("");
  });

  it("carries the posting's own scoring fields, assembled from the application row and its snapshot", async () => {
    const user = await createUser("snapshot@example.com");
    const [resume] = await checkedResumes(user.id, 1);
    const applicationId = await searchApplication(user.id, {
      description: "Build the thing.",
      location: "Portland, OR",
      locationType: "hybrid",
      payType: "salary",
      commitment: "full-time",
    });

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });

    expect(found.pairs).toHaveLength(1);
    expect(found.pairs[0]).toEqual({
      applicationId,
      resumeId: resume,
      posting: {
        // From `applications` -- the same two values live search wrote
        // there from the NormalizedJob's title/company.
        title: expect.stringMatching(/^Engineer /) as unknown as string,
        company: expect.stringMatching(/^Acme /) as unknown as string,
        description: "Build the thing.",
        location: "Portland, OR",
        locationType: "hybrid",
        payType: "salary",
        commitment: "full-time",
      },
    });
  });

  it("omits the optional posting fields the source never stated, rather than returning empty strings", async () => {
    const user = await createUser("sparse@example.com");
    await checkedResumes(user.id, 1);
    await searchApplication(user.id, { description: "", location: "" });

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });

    expect(found.pairs[0].posting.description).toBe("");
    expect(found.pairs[0].posting).not.toHaveProperty("location");
    expect(found.pairs[0].posting).not.toHaveProperty("locationType");
    expect(found.pairs[0].posting).not.toHaveProperty("payType");
    expect(found.pairs[0].posting).not.toHaveProperty("commitment");
  });

  it("returns NOTHING for an application with no posting snapshot -- the pre-50c8135 rows that can never be re-scored", async () => {
    const user = await createUser("legacy@example.com");
    await checkedResumes(user.id, 1);
    const legacy = await applicationWithoutSnapshot(user.id);
    const modern = await searchApplication(user.id);

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });

    expect(found.pairs.map((p) => p.applicationId)).toEqual([modern]);
    expect(found.pairs.map((p) => p.applicationId)).not.toContain(legacy);
  });

  it("ignores resumes that are not checked, and caps the checked set at three the way the search run does", async () => {
    const user = await createUser("checked@example.com");
    const checked = await checkedResumes(user.id, 3);
    // A fourth, linked but NOT checked.
    const unchecked = (await checkedResumes(user.id, 1))[0];
    // checkedResumes replaced the selection with just the fourth, so put
    // the original three back -- which is also the cap's edge.
    expect((await setSelectedResumesForScoring(user.id, checked)).ok).toBe(true);
    await searchApplication(user.id);

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });

    expect(found.totalPairs).toBe(3);
    expect(found.pairs.map((p) => p.resumeId).sort()).toEqual([...checked].sort());
    expect(found.pairs.map((p) => p.resumeId)).not.toContain(unchecked);
  });

  it("excludes applications created at or after `createdBefore`, which is what stops a sweep re-scoring its own run's work", async () => {
    const user = await createUser("window@example.com");
    await checkedResumes(user.id, 1);
    const older = await searchApplication(user.id);
    const cutoff = (await pool.query<{ now: Date }>("SELECT now() AS now")).rows[0].now;
    const newer = await searchApplication(user.id);

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: cutoff,
      limit: 100,
    });

    expect(found.pairs.map((p) => p.applicationId)).toEqual([older]);
    expect(found.pairs.map((p) => p.applicationId)).not.toContain(newer);
  });

  it("never returns another user's pairs", async () => {
    const mine = await createUser("mine@example.com");
    const theirs = await createUser("theirs@example.com");
    const [myResume] = await checkedResumes(mine.id, 1);
    await checkedResumes(theirs.id, 1);
    const myApp = await searchApplication(mine.id);
    await searchApplication(theirs.id);

    const found = await findUnscoredScorePairsForUser(mine.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });

    expect(found.pairs).toEqual([
      { applicationId: myApp, resumeId: myResume, posting: expect.anything() },
    ]);
  });

  it("reports the FULL backlog size even when the limit truncates it, newest application first", async () => {
    const user = await createUser("backlog@example.com");
    await checkedResumes(user.id, 2);
    const first = await searchApplication(user.id);
    const second = await searchApplication(user.id);

    const found = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 2,
    });

    // Four pairs match; two were returned -- and they are the newer
    // application's, because the cap must heal what the user is looking at
    // first.
    expect(found.totalPairs).toBe(4);
    expect(found.pairs).toHaveLength(2);
    expect(found.pairs.every((p) => p.applicationId === second)).toBe(true);
    expect(found.pairs.some((p) => p.applicationId === first)).toBe(false);
  });
});

describe("createApplicationFromSearch's posting snapshot", () => {
  it("writes one snapshot row per created application, in the same transaction", async () => {
    const user = await createUser("write@example.com");
    const applicationId = await searchApplication(user.id, {
      description: "Snapshot me.",
      locationType: "remote",
    });

    const rows = await pool.query<{
      application_id: string;
      description: string;
      location: string | null;
      location_type: string | null;
      pay_type: string | null;
      commitment: string | null;
    }>("SELECT * FROM application_postings");
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      application_id: applicationId,
      description: "Snapshot me.",
      location: null,
      location_type: "remote",
      pay_type: null,
      commitment: null,
    });
  });

  it("writes no snapshot when the application was deduplicated away", async () => {
    const user = await createUser("dedup@example.com");
    const first = await createApplicationFromSearch({
      userId: user.id,
      company: "Acme",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/same",
      rawNote: "first",
      posting: { description: "First description." },
    });
    expect(first).not.toBeNull();
    const second = await createApplicationFromSearch({
      userId: user.id,
      company: "Acme",
      role: "Engineer",
      jobUrl: "https://jobs.example.com/same",
      rawNote: "second",
      posting: { description: "Second description -- must not land." },
    });

    expect(second).toBeNull();
    const rows = await pool.query<{ description: string }>(
      "SELECT description FROM application_postings",
    );
    expect(rows.rows).toEqual([{ description: "First description." }]);
  });

  it("strips a NUL byte out of the posting text instead of failing the application insert", async () => {
    const user = await createUser("nul@example.com");
    // A real hazard, not a hypothetical: a JSON "\\u0000" escape in a
    // source's response decodes to this, and Postgres text rejects it.
    const applicationId = await searchApplication(user.id, {
      description: "before\u0000after",
      location: "Port\u0000land",
    });

    const rows = await pool.query<{ description: string; location: string }>(
      "SELECT description, location FROM application_postings WHERE application_id = $1",
      [applicationId],
    );
    expect(rows.rows[0]).toEqual({ description: "beforeafter", location: "Portland" });
  });

  it("stores an empty description as the empty string, and an empty optional field as NULL", async () => {
    const user = await createUser("empty@example.com");
    const applicationId = await searchApplication(user.id, {
      description: "",
      location: "",
      commitment: null,
    });

    const rows = await pool.query<{ description: string; location: string | null }>(
      "SELECT description, location FROM application_postings WHERE application_id = $1",
      [applicationId],
    );
    expect(rows.rows[0]).toEqual({ description: "", location: null });
  });
});

describe("sweepMissingScores", () => {
  it("scores a missing pair, and does not re-score a pair that already has a row", async () => {
    const lines: string[] = [];
    const app = loggingApp(lines);
    const user = await createUser("sweep@example.com");
    const [resumeA, resumeB] = await checkedResumes(user.id, 2);
    const applicationId = await searchApplication(user.id);
    await saveJobScore(applicationId, resumeA, { ...FULL_SCORE, matchScore: 12 });
    const scorer = fakeScorers([resumeA, resumeB]);

    const outcome = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    expect(outcome.totalMissingPairs).toBe(1);
    expect(outcome.attempted).toBe(1);
    expect(outcome.scored).toBe(1);
    expect(outcome.failed).toBe(0);
    // ONE call, for the pair that had no row -- the already-scored pair's
    // resume was never handed a job.
    expect(scorer.calls).toHaveLength(1);
    expect(scorer.calls[0].resumeId).toBe(resumeB);
    // Sorted by resume id, which is a uuid, so compare as a set.
    expect((await scoredPairs()).map((row) => row.resume_id).sort()).toEqual(
      [resumeA, resumeB].sort(),
    );
    expect((await scoredPairs()).every((row) => row.application_id === applicationId)).toBe(true);
    // And the existing row still holds its OWN score, not the fake's.
    const existing = await pool.query<{ match_score: number }>(
      "SELECT match_score FROM application_resume_scores WHERE resume_id = $1",
      [resumeA],
    );
    expect(existing.rows[0].match_score).toBe(12);

    // THE USER-VISIBLE POINT OF THE WHOLE TICKET: the dashboard's own read
    // -- one entry per CHECKED resume, scored or not -- now has a real
    // score where it had a permanently pending bar.
    const forDashboard = await listResumeScoresForApplications(user.id, [applicationId]);
    expect(forDashboard.get(applicationId)?.map((entry) => entry.matchScore)).toEqual([71, 12]);
    await app.close();
  });

  it("is idempotent: a second sweep right after the first makes no call and writes no row", async () => {
    const app = loggingApp([]);
    const user = await createUser("idempotent@example.com");
    const resumes = await checkedResumes(user.id, 2);
    await searchApplication(user.id);
    await searchApplication(user.id);
    const scorer = fakeScorers(resumes);
    const claims = createScoringClaims();
    const deps = {
      scoring: scorer.targets,
      claims,
      createdBefore: AFTER_EVERYTHING,
    };

    const first = await sweepMissingScores(app, user.id, deps);
    const callsAfterFirst = scorer.calls.length;
    const second = await sweepMissingScores(app, user.id, deps);

    expect(first.scored).toBe(4);
    expect(callsAfterFirst).toBe(4);
    expect(second).toMatchObject({ totalMissingPairs: 0, attempted: 0, scored: 0 });
    expect(scorer.calls).toHaveLength(4);
    expect(await scoredPairs()).toHaveLength(4);
    await app.close();
  });

  it("stops at the cap, leaving the rest for the next sweep, and says how big the whole backlog is", async () => {
    const lines: string[] = [];
    const app = loggingApp(lines);
    const user = await createUser("cap@example.com");
    const resumes = await checkedResumes(user.id, 3);
    await searchApplication(user.id);
    await searchApplication(user.id);
    const scorer = fakeScorers(resumes);

    const outcome = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
      cap: 2,
    });

    // Six pairs are missing; the cap allows two calls, and no more.
    expect(outcome.totalMissingPairs).toBe(6);
    expect(outcome.attempted).toBe(2);
    expect(outcome.scored).toBe(2);
    expect(scorer.calls).toHaveLength(2);
    expect(await scoredPairs()).toHaveLength(2);

    // The remaining four are still there to be found.
    const left = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(left.totalPairs).toBe(4);
    await app.close();
  });

  it("refuses a cap that is not a positive integer rather than treating it as unbounded", async () => {
    const lines: string[] = [];
    const app = loggingApp(lines);
    const user = await createUser("badcap@example.com");
    const resumes = await checkedResumes(user.id, 1);
    await searchApplication(user.id);
    const scorer = fakeScorers(resumes);

    for (const cap of [0, -1, 1.5, Number.NaN]) {
      const outcome = await sweepMissingScores(app, user.id, {
        scoring: scorer.targets,
        claims: createScoringClaims(),
        createdBefore: AFTER_EVERYTHING,
        cap,
      });
      expect(outcome.attempted).toBe(0);
    }

    expect(scorer.calls).toHaveLength(0);
    expect(
      logEntries(lines).filter((e) => String(e.msg).includes("cap must be a positive integer")),
    ).toHaveLength(4);
    await app.close();
  });

  it("reports what the sweep will cost BEFORE the first call, from the recorded usage", async () => {
    const lines: string[] = [];
    const app = loggingApp(lines);
    const user = await createUser("estimate@example.com");
    const resumes = await checkedResumes(user.id, 1);
    await searchApplication(user.id);
    await searchApplication(user.id);
    await searchApplication(user.id);
    // Two recorded calls: $0.002 + $0.0002 input/cache-read, $0.005 output
    // each at claude-sonnet-5-5's published rates (pricing.ts).
    await recordUsage();
    await recordUsage();
    const expectedPerCall = (1000 * 2.0 + 500 * 10.0 + 2000 * 0.1) / 1_000_000;
    const scorer = fakeScorers(resumes);

    const outcome = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
      cap: 2,
    });

    const announcement = logEntries(lines).find((e) =>
      String(e.msg).startsWith("re-scoring (application, resume) pairs"),
    );
    expect(announcement).toBeDefined();
    expect(announcement).toMatchObject({
      missingPairs: 3,
      scoring: 2,
      cap: 2,
      usdPerCall: expectedPerCall,
      estimatedUsd: expectedPerCall * 2,
      estimatedBacklogUsd: expectedPerCall * 3,
    });
    // The announcement is logged before any scoring call resolves, which
    // is the property that makes it useful when a process dies mid-sweep:
    // it is ordered ahead of the "finished" line.
    const order = logEntries(lines).map((e) => String(e.msg));
    expect(order.indexOf("re-scoring (application, resume) pairs with no score row")).toBeLessThan(
      order.indexOf("re-score sweep finished"),
    );
    expect(outcome.estimatedUsd).toBeCloseTo(expectedPerCall * 2, 12);
    expect(outcome.estimatedBacklogUsd).toBeCloseTo(expectedPerCall * 3, 12);
    await app.close();
  });

  it("reports no estimate at all -- never zero -- when nothing has been recorded or a model has no published price", async () => {
    const app = loggingApp([]);
    const user = await createUser("noestimate@example.com");
    const resumes = await checkedResumes(user.id, 1);
    await searchApplication(user.id);
    const scorer = fakeScorers(resumes);

    const withNothingRecorded = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });
    expect(withNothingRecorded.estimatedUsd).toBeNull();
    expect(withNothingRecorded.scored).toBe(1);

    // An unpriced model in the sample makes the average unanswerable
    // rather than merely low.
    await recordUsage();
    await recordUsage({ model: "claude-some-future-model-nobody-priced" });
    expect(await estimateUsdPerScoringCall(app)).toBeNull();
    await app.close();
  });

  it("ignores recorded calls from other features and failed calls when estimating", async () => {
    const app = loggingApp([]);
    await recordUsage({ feature: "resume_analysis", model: "claude-opus-5-5" });
    await recordUsage({
      outcome: "error",
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
    });
    await recordUsage();

    const perCall = await estimateUsdPerScoringCall(app);

    // Exactly the one successful match_scoring call -- not averaged with
    // the zero-token error row (which would halve it) or the opus
    // resume-analysis row (which is a different feature at different
    // prices).
    expect(perCall).toBeCloseTo((1000 * 2.0 + 500 * 10.0 + 2000 * 0.1) / 1_000_000, 12);
    expect(AI_FEATURES).toContain("match_scoring");
    await app.close();
  });

  it("does not query or score at all when the user has no checked resumes", async () => {
    const lines: string[] = [];
    const app = loggingApp(lines);
    const user = await createUser("noresumes@example.com");
    await searchApplication(user.id);

    const outcome = await sweepMissingScores(app, user.id, {
      scoring: [],
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    expect(outcome).toMatchObject({ totalMissingPairs: 0, attempted: 0, estimatedUsd: null });
    expect(logEntries(lines)).toHaveLength(0);
    await app.close();
  });

  it("keeps going when one pair's scorer rejects: the rest are scored, and the failed pair stays available", async () => {
    const lines: string[] = [];
    const app = loggingApp(lines);
    const user = await createUser("failure@example.com");
    const resumes = await checkedResumes(user.id, 3);
    const applicationId = await searchApplication(user.id);
    const doomedResume = resumes[1];
    const scorer = fakeScorers(resumes, async ({ resumeId }) => {
      if (resumeId === doomedResume) throw new Error("simulated scorer outage");
      return FULL_SCORE;
    });

    const outcome = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    expect(outcome.attempted).toBe(3);
    expect(outcome.scored).toBe(2);
    expect(outcome.failed).toBe(1);
    expect(await scoredPairs()).toHaveLength(2);
    // The failure is the pair's own, not the sweep's: the remaining work
    // landed, and the failed pair is exactly what the next sweep looks
    // for.
    const left = await findUnscoredScorePairsForUser(user.id, {
      createdBefore: AFTER_EVERYTHING,
      limit: 100,
    });
    expect(left.pairs).toEqual([
      { applicationId, resumeId: doomedResume, posting: expect.anything() },
    ]);
    const finished = logEntries(lines).find((e) => e.msg === "re-score sweep finished");
    expect(finished).toMatchObject({ failed: 1, scored: 2, failures: { Error: 1 } });
    await app.close();
  });

  it("counts a scorer that gave up (all-null) as unscored rather than scored, and stores no row", async () => {
    const app = loggingApp([]);
    const user = await createUser("gaveup@example.com");
    const resumes = await checkedResumes(user.id, 1);
    await searchApplication(user.id);
    const scorer = fakeScorers(resumes, async () => UNSCORED_RESULT);

    const outcome = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    expect(outcome).toMatchObject({ attempted: 1, scored: 0, unscored: 1, failed: 0 });
    expect(await scoredPairs()).toEqual([]);
    await app.close();
  });

  it("skips a pair whose resume is not in the scorer list, without spending anything on it", async () => {
    const app = loggingApp([]);
    const user = await createUser("stale@example.com");
    const [resumeA, resumeB] = await checkedResumes(user.id, 2);
    await searchApplication(user.id);
    // The run's scorer list was built BEFORE the user checked resumeB --
    // the window this counter exists for.
    const scorer = fakeScorers([resumeA]);

    const outcome = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    expect(outcome.skippedUnknownResume).toBe(1);
    expect(outcome.scored).toBe(1);
    expect(scorer.calls.map((c) => c.resumeId)).toEqual([resumeA]);
    expect((await scoredPairs()).map((r) => r.resume_id)).toEqual([resumeA]);
    expect(resumeB).toBeDefined();
    await app.close();
  });

  it("passes the stored posting through as the prompt's own fields, and downgrades an unrecognized enum to 'not stated'", async () => {
    const app = loggingApp([]);
    const user = await createUser("enums@example.com");
    const resumes = await checkedResumes(user.id, 1);
    const applicationId = await searchApplication(user.id, {
      description: "Very specific description.",
      location: "Remote (US)",
      locationType: "remote",
    });
    // Something no NormalizedJob enum has ever had -- a widened source
    // adapter, or hand-edited data. The column has no CHECK, deliberately
    // (see the migration), so the read side is what has to cope.
    await pool.query(
      "UPDATE application_postings SET pay_type = $1, commitment = $2 WHERE application_id = $3",
      ["equity-only", "toString", applicationId],
    );
    const scorer = fakeScorers(resumes);

    await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    expect(scorer.calls).toHaveLength(1);
    expect(scorer.calls[0].job).toEqual({
      title: expect.stringMatching(/^Engineer /) as unknown as string,
      company: expect.stringMatching(/^Acme /) as unknown as string,
      description: "Very specific description.",
      location: "Remote (US)",
      locationType: "remote",
      // "equity-only" is not a payType and "toString" is not a commitment
      // -- and "toString" specifically would pass a naive `in` check
      // against the allowed-values object.
      payType: undefined,
      commitment: undefined,
    });
    await app.close();
  });

  it("registers every dispatched pair with onScoringDispatched, one promise per pair, so the shutdown drain can wait on them", async () => {
    const app = loggingApp([]);
    const user = await createUser("drain@example.com");
    const resumes = await checkedResumes(user.id, 2);
    await searchApplication(user.id);
    const scorer = fakeScorers(resumes);
    const dispatched: Array<Promise<void>> = [];

    await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
      onScoringDispatched: (task) => dispatched.push(task),
    });

    expect(dispatched).toHaveLength(2);
    await expect(Promise.all(dispatched)).resolves.toEqual([undefined, undefined]);
    await app.close();
  });
});

describe("sweepMissingScores concurrency: a pair is never scored twice", () => {
  it("two sweeps running AT THE SAME TIME over the same pairs make exactly one call per pair", async () => {
    const app = loggingApp([]);
    const user = await createUser("twosweeps@example.com");
    const resumes = await checkedResumes(user.id, 3);
    await searchApplication(user.id);
    const expectedPairs = 3;

    // THE GATE IS WHAT MAKES THIS A REAL RACE RATHER THAN TWO SEQUENTIAL
    // SWEEPS. Every scoring call blocks until BOTH sweeps have attempted
    // every claim (2 x 3 attempts), so no score row can possibly exist at
    // the moment either sweep reads or claims -- the exact interleaving
    // the claim registry has to survive. It cannot deadlock: the second
    // sweep's claim attempts are synchronous and need nothing from the
    // first.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let attempts = 0;
    const shared = createScoringClaims();
    const claims: ScoringClaims = {
      claim: (applicationId, resumeId) => {
        attempts += 1;
        const release = shared.claim(applicationId, resumeId);
        if (attempts >= expectedPairs * 2) openGate();
        return release;
      },
    };
    const gatedRespond = async () => {
      await gate;
      return FULL_SCORE;
    };
    const first = fakeScorers(resumes, gatedRespond);
    const second = fakeScorers(resumes, gatedRespond);

    const [a, b] = await Promise.all([
      sweepMissingScores(app, user.id, {
        scoring: first.targets,
        claims,
        createdBefore: AFTER_EVERYTHING,
      }),
      sweepMissingScores(app, user.id, {
        scoring: second.targets,
        claims,
        createdBefore: AFTER_EVERYTHING,
      }),
    ]);

    // Both sweeps saw all three pairs as missing (so this really was the
    // race), and between them they made three calls, not six.
    expect(a.totalMissingPairs).toBe(expectedPairs);
    expect(b.totalMissingPairs).toBe(expectedPairs);
    expect(attempts).toBe(expectedPairs * 2);
    expect(first.calls.length + second.calls.length).toBe(expectedPairs);
    expect(a.scored + b.scored).toBe(expectedPairs);
    expect(a.skippedClaimed + b.skippedClaimed).toBe(expectedPairs);
    expect(await scoredPairs()).toHaveLength(expectedPairs);
    await app.close();
  });

  it("skips a pair a search run has already dispatched but not yet written, then scores it once the run's claim is gone", async () => {
    const app = loggingApp([]);
    const user = await createUser("vsrun@example.com");
    const [resume] = await checkedResumes(user.id, 1);
    const applicationId = await searchApplication(user.id);
    const claims = createScoringClaims();
    const scorer = fakeScorers([resume]);

    // Exactly what dispatchScoring (src/search/run.ts) holds while its own
    // Anthropic call is in flight: the pair has no score row yet, so the
    // sweep's query finds it, and only the claim stops it being paid for
    // twice.
    const runsClaim = claims.claim(applicationId, resume);
    expect(runsClaim).not.toBeNull();

    const during = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims,
      createdBefore: AFTER_EVERYTHING,
    });

    expect(during).toMatchObject({ totalMissingPairs: 1, attempted: 1, skippedClaimed: 1 });
    expect(scorer.calls).toHaveLength(0);
    expect(await scoredPairs()).toEqual([]);

    // The run's call finished and wrote nothing (it failed, say). With the
    // claim released, the next sweep is free to heal it.
    runsClaim?.();
    const after = await sweepMissingScores(app, user.id, {
      scoring: scorer.targets,
      claims,
      createdBefore: AFTER_EVERYTHING,
    });

    expect(after.scored).toBe(1);
    expect(scorer.calls).toHaveLength(1);
    await app.close();
  });

  it("holds the claim until the WRITE lands, not just until the scorer answers -- a second sweep in that window is still refused", async () => {
    // THE PROPERTY THIS EXISTS FOR, and the one mutation the adversarial
    // review of this ticket found uncovered: scoreOnePair releases its
    // claim in a `finally` AFTER `saveJobScore`, and both
    // src/matching/scoringClaims.ts and src/search/run.ts assert in prose
    // that releasing it right after the SCORER instead "would reopen the
    // race". Nothing tested that, and moving the release earlier made no
    // test fail.
    //
    // The window is real and not microscopic: between a scorer answering
    // and its row being committed there is a database round trip, and the
    // row does not exist for a reader until it commits. A sweep that
    // queried in that window would see the pair as missing and -- with the
    // claim already released -- pay for it a second time.
    //
    // HOW THE WINDOW IS HELD OPEN, with no mocking: another transaction
    // takes FOR UPDATE on the parent `applications` row. saveJobScore's
    // INSERT has to take FOR KEY SHARE on that same row for its foreign
    // key, which conflicts, so the write WAITS -- the same lock mechanism
    // scripts/reset-user.ts's own LOCKING comment describes, used here to
    // stretch one write long enough to race against.
    const app = loggingApp([]);
    const user = await createUser("writewindow@example.com");
    const [resume] = await checkedResumes(user.id, 1);
    const applicationId = await searchApplication(user.id);
    const claims = createScoringClaims();
    const first = fakeScorers([resume]);
    // The SECOND sweep's scorer answers all-null, so that if it is
    // wrongly granted the claim it records its call and returns without
    // writing (saveJobScore stores nothing for an empty score) -- it
    // cannot block on the same lock, so this test fails with an
    // assertion rather than a timeout under the mutation.
    const second = fakeScorers([resume], async () => UNSCORED_RESULT);

    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT 1 FROM applications WHERE id = $1 FOR UPDATE", [applicationId]);

      // Sweep A: its scorer answers at once, then its write blocks on the
      // lock above. NOT awaited -- that is the point.
      const sweepA = sweepMissingScores(app, user.id, {
        scoring: first.targets,
        claims,
        createdBefore: AFTER_EVERYTHING,
      });
      await waitUntil(() => first.calls.length === 1);
      // Give the write a moment to be attempted (and, under the mutation,
      // the claim a moment to be wrongly released).
      await new Promise((resolve) => setTimeout(resolve, 25));
      // The window is genuinely open: the scorer has answered and there is
      // still no row for any reader to find.
      expect(await scoredPairs()).toEqual([]);

      const sweptB = await sweepMissingScores(app, user.id, {
        scoring: second.targets,
        claims,
        createdBefore: AFTER_EVERYTHING,
      });

      // Sweep B found the pair missing -- it IS missing, the row is not
      // written yet -- and was refused the claim, so it spent nothing.
      expect(sweptB.totalMissingPairs).toBe(1);
      expect(sweptB.attempted).toBe(1);
      expect(sweptB.skippedClaimed).toBe(1);
      expect(second.calls).toHaveLength(0);

      // Let A's write through.
      await locker.query("ROLLBACK");
      const sweptA = await sweepA;
      expect(sweptA.scored).toBe(1);
      expect(first.calls).toHaveLength(1);
      expect(await scoredPairs()).toHaveLength(1);
    } finally {
      // Never leave the lock behind: every later test in this file writes
      // to `applications`, and a stray FOR UPDATE would hang them all
      // rather than fail them.
      await locker.query("ROLLBACK").catch(() => {});
      locker.release();
      await app.close();
    }
  });

  it("REAL race: a sweep running while a just-finished run's scoring is still in flight scores the old pair and skips the run's", async () => {
    const lines: string[] = [];
    const app = loggingApp(lines);
    const user = await createUser("realrace@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      // Required by UpsertSearchPreferencesInput (ticket 1796900000003's
      // column); null means "no salary floor saved".
      minAnnualSalaryUsd: null,
    });
    const [resume] = await checkedResumes(user.id, 1);
    // The pair the sweep is meant to heal: an application that already
    // existed and was never scored.
    const existing = await searchApplication(user.id);

    // THE TIMELINE FROM src/matching/scoringClaims.ts's HEADER, for real:
    // the run creates an application and dispatches its scoring, which is
    // still waiting on its (gated) Anthropic call when runJobSearch
    // RESOLVES -- scoring deliberately outlives its run. A sweep that
    // starts in that window sees the run's pair as having no score row,
    // because it does not yet.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const claims = createScoringClaims();
    // See the `calls` note below: ScorableJob.title is nullable as of b42b56b,
    // though this search-path scorer never actually receives a null one.
    const runCalls: Array<string | null> = [];
    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      async search(): Promise<SourceSearchResult> {
        return { jobs: [freshPosting()], skipped: [], skipRate: 0 };
      },
    };
    const dispatched: Array<Promise<void>> = [];

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [
        {
          resumeId: resume,
          scoreJob: async (job) => {
            runCalls.push(job.title);
            await gate;
            return FULL_SCORE;
          },
        },
      ],
      scoringClaims: claims,
      onScoringDispatched: (task) => dispatched.push(task),
    });
    expect(outcome.newApplicationCount).toBe(1);
    const freshId = outcome.newApplicationIds[0];
    // The run's call has started and is holding its claim.
    await waitUntil(() => runCalls.length === 1);
    expect((await scoredPairs()).length).toBe(0);

    // A sweep with NO cutoff protection (createdBefore after everything),
    // so the only thing that can stop it paying for the run's pair a
    // second time is the claim.
    const sweeper = fakeScorers([resume]);
    const swept = await sweepMissingScores(app, user.id, {
      scoring: sweeper.targets,
      claims,
      createdBefore: AFTER_EVERYTHING,
    });

    expect(swept.totalMissingPairs).toBe(2);
    expect(swept.attempted).toBe(2);
    expect(swept.scored).toBe(1);
    expect(swept.skippedClaimed).toBe(1);
    expect(sweeper.calls.map((c) => c.resumeId)).toEqual([resume]);

    openGate();
    await Promise.all(dispatched);

    // Two pairs, two rows, and exactly two scoring calls between the two
    // dispatchers -- the fresh one paid for by the run, the old one by the
    // sweep.
    expect(runCalls).toHaveLength(1);
    expect(sweeper.calls).toHaveLength(1);
    const rows = await scoredPairs();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.application_id).sort()).toEqual([existing, freshId].sort());
    await app.close();
  });

  it("a search run does not score a pair a sweep is already holding", async () => {
    const user = await createUser("runvssweep@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      // Required by UpsertSearchPreferencesInput (ticket 1796900000003's
      // column); null means "no salary floor saved".
      minAnnualSalaryUsd: null,
    });
    const [resume] = await checkedResumes(user.id, 1);
    const claims = createScoringClaims();
    // `string | null`, not `string`: ScorableJob.title is nullable as of
    // b42b56b (the sweep reads `applications.role`, which can be NULL). This
    // is the SEARCH path, where a source adapter always knows the title, so
    // nothing here ever sees null -- the type just no longer promises it.
    const calls: Array<string | null> = [];

    // A source that returns one posting, so the run creates one
    // application -- whose id is not known until it exists. The claim is
    // taken by the SWEEP side of the race, which here is simulated by
    // claiming every pair the moment the run asks for it.
    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      async search(_criteria: SearchCriteria): Promise<SourceSearchResult> {
        return { jobs: [freshPosting()], skipped: [], skipRate: 0 };
      },
    };

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [
        {
          resumeId: resume,
          scoreJob: async (job) => {
            calls.push(job.title);
            return FULL_SCORE;
          },
        },
      ],
      scoringClaims: {
        // Refuses everything, which is what the real registry does for a
        // pair another dispatcher holds.
        claim: () => null,
      },
      onScoringDispatched: (task) => {
        void task;
      },
    });

    expect(outcome.newApplicationCount).toBe(1);
    expect(calls).toEqual([]);
    expect(await scoredPairs()).toEqual([]);
    expect(claims).toBeDefined();
  });
});

describe("sweepMissingScores: bounded concurrency under the shared limiter (ticket 50c8135)", () => {
  it("acceptance criterion: six missing pairs dispatched at once never exceed the shared limiter's cap of 2 in-flight calls", async () => {
    // Every other sweep test in this file wraps its scorer in a plain
    // un-limited fake (fakeScorers above) -- that proves the sweep's
    // RESULTS are correct, but proves nothing about concurrency, because
    // nothing in those fakes can ever be exceeded. This test uses the
    // REAL createBoundedScoreJob + createScoringConcurrencyLimiter pair
    // (src/matching/scoreBatch.ts) -- the same thing
    // MissingScoreSweepDeps.scoring's own doc comment says every
    // production ScoringTarget is already wrapped in -- so a regression
    // that let the sweep bypass the limiter (e.g. by calling the
    // underlying scorer directly, or building its own per-pair limiter)
    // would show up here as `maxActive` exceeding the cap.
    const app = loggingApp([]);
    const user = await createUser("bounded-sweep@example.com");
    const [resumeId] = await checkedResumes(user.id, 1);
    const total = 6;
    for (let i = 0; i < total; i += 1) {
      await searchApplication(user.id);
    }

    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const fakeScoreJob: ScoreJobFn = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return FULL_SCORE;
    };

    const concurrency = 2;
    const limiter = createScoringConcurrencyLimiter(concurrency);
    const bounded = createBoundedScoreJob(fakeScoreJob, limiter);
    const targets: ScoringTarget[] = [{ resumeId, scoreJob: bounded }];

    const outcomePromise = sweepMissingScores(app, user.id, {
      scoring: targets,
      claims: createScoringClaims(),
      createdBefore: AFTER_EVERYTHING,
    });

    // All six pairs are dispatched together (sweepMissingScores's own
    // dispatch loop never awaits one pair before starting the next), so
    // only `concurrency` of them should ever be inside the fake scorer at
    // once, however many are queued behind the limiter.
    await waitUntil(() => active === concurrency);
    expect(active).toBe(concurrency);
    expect(maxActive).toBe(concurrency);

    // Release the in-flight calls one at a time, exactly like
    // scoreBatch.test.ts's own limiter proof: each release frees one slot,
    // which the semaphore immediately hands to the next queued pair, so
    // `active` dips by one and climbs straight back to `concurrency`
    // (never above it) until the queue runs out.
    let released = 0;
    while (released < total) {
      const release = releases.shift();
      expect(release).toBeDefined();
      release?.();
      released += 1;
      const remaining = total - released;
      const expectedActive = Math.min(concurrency, remaining);
      await waitUntil(() => active === expectedActive);
      expect(active).toBeLessThanOrEqual(concurrency);
    }

    const outcome = await outcomePromise;
    expect(outcome.attempted).toBe(total);
    expect(outcome.scored).toBe(total);
    expect(maxActive).toBe(concurrency);
    expect(await scoredPairs()).toHaveLength(total);
    await app.close();
  });
});

describe("createSearchScheduler's post-run sweep (the trigger)", () => {
  it("heals a pre-existing missing pair after a run, without re-scoring the applications that run just created", async () => {
    const lines: string[] = [];
    const instance = loggingApp(lines);
    const user = await createUser("scheduled@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      // Required by UpsertSearchPreferencesInput (ticket 1796900000003's
      // column); null means "no salary floor saved".
      minAnnualSalaryUsd: null,
    });
    const [resume] = await checkedResumes(user.id, 1);
    // An application that already exists and has never been scored: the
    // ticket's case 3 (a resume checked after a search run).
    const existing = await searchApplication(user.id);

    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      async search(): Promise<SourceSearchResult> {
        return { jobs: [freshPosting()], skipped: [], skipRate: 0 };
      },
    };
    // A real scheduler, with the real wiring, but a fake "Anthropic
    // client" that every scorer is built from -- see fakeAnthropic below
    // for why this cannot reach the network.
    const scored: string[] = [];
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fakeAnthropic(scored),
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    // close() drains the run AND every scoring call it or its sweep
    // dispatched (the onClose hook), so by the time this resolves the
    // sweep has been started; the sweep itself is fire-and-forget, so wait
    // for its own log line.
    await instance.close();
    await waitUntil(() => lines.some((l) => l.includes("re-score sweep finished")));

    const rows = await pool.query<{ application_id: string }>(
      "SELECT application_id FROM application_resume_scores",
    );
    // Both the pre-existing application (healed by the sweep) and the new
    // one (scored by the run) have exactly one row -- and the new one was
    // NOT scored twice, which is what the createdBefore bound and the
    // claim registry are each separately responsible for.
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.map((r) => r.application_id)).toContain(existing);
    expect(scored).toHaveLength(2);
    const finished = logEntries(lines).find((e) => e.msg === "re-score sweep finished");
    expect(finished).toMatchObject({ userId: user.id, scored: 1, skippedClaimed: 0 });
  });

  it("does nothing when scoring is not configured on this server", async () => {
    const lines: string[] = [];
    const instance = loggingApp(lines);
    const user = await createUser("noscoring@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      // Required by UpsertSearchPreferencesInput (ticket 1796900000003's
      // column); null means "no salary floor saved".
      minAnnualSalaryUsd: null,
    });
    await checkedResumes(user.id, 1);
    await searchApplication(user.id);
    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      async search(): Promise<SourceSearchResult> {
        return { jobs: [], skipped: [], skipRate: 0 };
      },
    };
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await instance.close();

    expect(lines.some((l) => l.includes("re-score"))).toBe(false);
    expect(await scoredPairs()).toEqual([]);
  });

  it("the cap it passes through is the one place the sweep's size is set", async () => {
    const lines: string[] = [];
    const instance = loggingApp(lines);
    const user = await createUser("cappedrun@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      // Required by UpsertSearchPreferencesInput (ticket 1796900000003's
      // column); null means "no salary floor saved".
      minAnnualSalaryUsd: null,
    });
    await checkedResumes(user.id, 1);
    await searchApplication(user.id);
    await searchApplication(user.id);
    await searchApplication(user.id);
    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      async search(): Promise<SourceSearchResult> {
        return { jobs: [], skipped: [], skipRate: 0 };
      },
    };
    const scored: string[] = [];
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fakeAnthropic(scored),
      missingScoreSweepCap: 1,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await instance.close();
    await waitUntil(() => lines.some((l) => l.includes("re-score sweep finished")));

    // The announcement carries the cap that was actually in force; the
    // finished line carries what it did with it.
    const announcement = logEntries(lines).find((e) =>
      String(e.msg).startsWith("re-scoring (application, resume) pairs"),
    );
    expect(announcement).toMatchObject({ cap: 1, missingPairs: 3, scoring: 1 });
    const finished = logEntries(lines).find((e) => e.msg === "re-score sweep finished");
    expect(finished).toMatchObject({ totalMissingPairs: 3, attempted: 1, scored: 1 });
    expect(scored).toHaveLength(1);
    // And the production default, which this test deliberately overrode,
    // is bigger than the 1 it used.
    expect(MISSING_SCORE_SWEEP_CAP).toBeGreaterThan(1);
  });
});
