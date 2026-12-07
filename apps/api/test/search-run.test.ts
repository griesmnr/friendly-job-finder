import { randomBytes } from "node:crypto";
import type { DataSourceId } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  createUser,
  findSearchRun,
  getApplicationStatusHistory,
  toJsonbSafeText,
  upsertSearchPreferences,
} from "../src/db/queries.js";
import {
  SearchRunUserGoneError,
  isPostingDataError,
  isUserGoneError,
  runJobSearch,
  truncate,
} from "../src/search/run.js";
import {
  type JobSource,
  type NormalizedJob,
  RateLimitedError,
  type SearchCriteria,
  type SourceSearchResult,
  TransientSourceError,
} from "../src/sources/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// runJobSearch (ticket 615f83c) end to end against a REAL, disposable test
// Postgres (see test/db.test.ts's header for setup, and
// test/helpers/test-db-guard.ts for the guard every TRUNCATE goes through),
// with HAND-WRITTEN FAKE job sources -- FakeSource below implements the
// same JobSource interface the real adapters do. No module mocking, no
// fetch stubbing, no network: the same discipline resume analysis's tests
// use for ResumeAnalyzer.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  await pool.query("SELECT 1 FROM search_runs LIMIT 0");
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "search_preferences",
    "search_runs",
  ]);
});

afterAll(async () => {
  await closePool();
});

type Responder = (criteria: SearchCriteria) => SourceSearchResult | Promise<SourceSearchResult>;

/** A fake JobSource: records every call, answers with `respond`. */
class FakeSource implements JobSource {
  readonly calls: SearchCriteria[] = [];
  constructor(
    readonly dataSource: NormalizedJob["dataSource"],
    private readonly respond: Responder,
  ) {}
  async search(criteria: SearchCriteria): Promise<SourceSearchResult> {
    this.calls.push(criteria);
    return this.respond(criteria);
  }
}

/** A fake source that returns the same postings for every keyword, the
 * way a board-per-request adapter returns a whole board. */
function staticSource(dataSource: NormalizedJob["dataSource"], jobs: NormalizedJob[]): FakeSource {
  return new FakeSource(dataSource, () => result(jobs));
}

function result(jobs: NormalizedJob[]): SourceSearchResult {
  return { jobs, skipped: [], skipRate: 0 };
}

let postingCounter = 0;
function posting(
  dataSource: NormalizedJob["dataSource"],
  overrides: Partial<NormalizedJob> & { title: string },
): NormalizedJob {
  postingCounter += 1;
  return {
    externalId: `ext-${postingCounter}`,
    dataSource,
    description: "",
    company: "Acme",
    jobUrl: `https://jobs.example.com/${dataSource}/${postingCounter}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

async function userWithPreferences(
  preferences: Partial<{
    titleInclude: string[];
    nearLocations: string[];
    remoteOk: boolean;
    dataSources: DataSourceId[];
  }> = {},
  email = "searcher@example.com",
) {
  const user = await createUser(email);
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Software Engineer"],
    nearLocations: [],
    remoteOk: false,
    dataSources: ["greenhouse", "lever"],
    ...preferences,
  });
  return user;
}

async function applicationsFor(userId: string) {
  const rows = await pool.query<{ id: string; company: string; role: string; job_url: string }>(
    "SELECT id, company, role, job_url FROM applications WHERE user_id = $1 ORDER BY job_url",
    [userId],
  );
  return rows.rows;
}

describe("runJobSearch", () => {
  it("clean run: creates an application + backlog/search status event for each new match across sources, and records the run", async () => {
    const user = await userWithPreferences({
      titleInclude: ["Software Engineer", "Technical Writer"],
    });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Senior Software Engineer",
        company: "Stripe",
        jobUrl: "https://gh.example/1",
      }),
      posting("greenhouse", {
        title: "Technical Writer",
        company: "Figma",
        jobUrl: "https://gh.example/2",
      }),
      posting("greenhouse", {
        title: "Account Executive",
        company: "Stripe",
        jobUrl: "https://gh.example/3",
      }),
    ]);
    const lever = staticSource("lever", [
      posting("lever", {
        title: "Software Engineer II",
        company: "Netflix",
        jobUrl: "https://lever.example/1",
      }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    expect(outcome.newApplicationCount).toBe(3);
    expect(outcome.newApplicationIds).toHaveLength(3);
    expect(outcome.triggeredBy).toBe("manual");
    expect(outcome.sources).toEqual({
      greenhouse: {
        foundCount: 3,
        matchedCount: 2,
        newCount: 2,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
      lever: {
        foundCount: 1,
        matchedCount: 1,
        newCount: 1,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
    });

    // One adapter call per title phrase, keyword = the phrase.
    expect(greenhouse.calls).toEqual([
      { keyword: "Software Engineer" },
      { keyword: "Technical Writer" },
    ]);
    expect(lever.calls).toHaveLength(2);

    expect(await applicationsFor(user.id)).toEqual([
      expect.objectContaining({
        company: "Stripe",
        role: "Senior Software Engineer",
        job_url: "https://gh.example/1",
      }),
      expect.objectContaining({
        company: "Figma",
        role: "Technical Writer",
        job_url: "https://gh.example/2",
      }),
      expect.objectContaining({
        company: "Netflix",
        role: "Software Engineer II",
        job_url: "https://lever.example/1",
      }),
    ]);

    for (const applicationId of outcome.newApplicationIds) {
      const history = await getApplicationStatusHistory(applicationId);
      expect(history).toHaveLength(1);
      expect(history[0].status).toBe("backlog");
      expect(history[0].source).toBe("search");
      expect(history[0].rawNote).toContain(outcome.runId);
    }

    const run = await findSearchRun(outcome.runId);
    expect(run).toMatchObject({
      userId: user.id,
      triggeredBy: "manual",
      newApplicationCount: 3,
      error: null,
      sourceResults: outcome.sources,
    });
    expect(run?.completedAt).toBeInstanceOf(Date);
    expect(run?.completedAt?.getTime()).toBeGreaterThanOrEqual(run?.startedAt.getTime() ?? 0);
  });

  it("one source throwing does not stop the others; the failure is recorded on that source only", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever", "ashby"] });
    const greenhouse = new FakeSource("greenhouse", () => {
      throw new RateLimitedError("Greenhouse rate limit exceeded (HTTP 429)");
    });
    const lever = staticSource("lever", [
      posting("lever", { title: "Software Engineer", jobUrl: "https://lever.example/a" }),
    ]);
    // A non-async search that throws synchronously, not a rejected promise.
    const ashby: JobSource = {
      dataSource: "ashby",
      search() {
        throw new Error("ashby exploded synchronously");
      },
    };

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever, ashby } });

    expect(outcome.sources).toEqual({
      greenhouse: {
        foundCount: 0,
        matchedCount: 0,
        newCount: 0,
        failedCount: 0,
        postingErrors: [],
        error: "rate-limited: Greenhouse rate limit exceeded (HTTP 429)",
      },
      lever: {
        foundCount: 1,
        matchedCount: 1,
        newCount: 1,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
      ashby: {
        foundCount: 0,
        matchedCount: 0,
        newCount: 0,
        failedCount: 0,
        postingErrors: [],
        error: "ashby exploded synchronously",
      },
    });
    expect(outcome.newApplicationCount).toBe(1);
    expect(await applicationsFor(user.id)).toHaveLength(1);

    const run = await findSearchRun(outcome.runId);
    expect(run?.error).toBeNull();
    expect(run?.completedAt).not.toBeNull();
    expect(run?.sourceResults).toEqual(outcome.sources);
  });

  it("a source failing on a later phrase keeps what it already fetched, and is not called again", async () => {
    const user = await userWithPreferences({
      titleInclude: ["Software Engineer", "Technical Writer", "Data Analyst"],
      dataSources: ["greenhouse"],
    });
    const greenhouse = new FakeSource("greenhouse", (criteria) => {
      if (criteria.keyword === "Software Engineer") {
        return result([
          posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/ok" }),
        ]);
      }
      throw new TransientSourceError("Greenhouse server error (HTTP 503)");
    });

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(greenhouse.calls).toHaveLength(2);
    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 1,
      matchedCount: 1,
      newCount: 1,
      failedCount: 0,
      postingErrors: [],
      error: "transient: Greenhouse server error (HTTP 503)",
    });
    expect(await applicationsFor(user.id)).toHaveLength(1);
  });

  it("a source that never answers times out without holding up the others", async () => {
    const user = await userWithPreferences();
    const greenhouse = new FakeSource("greenhouse", () => new Promise(() => {}));
    const lever = staticSource("lever", [
      posting("lever", { title: "Software Engineer", jobUrl: "https://lever.example/t" }),
    ]);

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse, lever },
      sourceTimeoutMs: 50,
    });

    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 0,
      matchedCount: 0,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: "timed out after 50ms",
    });
    expect(outcome.sources.lever.newCount).toBe(1);
    expect((await findSearchRun(outcome.runId))?.error).toBeNull();
  });

  it("a selected source with no configured adapter is recorded as failed, not silently skipped", async () => {
    const user = await userWithPreferences({ dataSources: ["usajobs", "lever"] });
    const lever = staticSource("lever", []);

    const outcome = await runJobSearch(user.id, { sources: { lever } });

    expect(outcome.sources.usajobs).toEqual({
      foundCount: 0,
      matchedCount: 0,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: 'no adapter configured for data source "usajobs"',
    });
    expect(outcome.sources.lever.error).toBeNull();
  });

  it("only searches the sources the user selected", async () => {
    const user = await userWithPreferences({ dataSources: ["lever"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer" }),
    ]);
    const lever = staticSource("lever", []);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    expect(greenhouse.calls).toHaveLength(0);
    expect(Object.keys(outcome.sources)).toEqual(["lever"]);
    expect(outcome.newApplicationCount).toBe(0);
  });

  it("skips a match whose job_url this user already tracks -- no duplicate, not counted as new, existing history untouched", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const existing = await createApplication({
      userId: user.id,
      company: "Stripe",
      role: "Software Engineer",
      jobUrl: "https://gh.example/already",
    });
    await addStatusEvent({ applicationId: existing.id, status: "applied", source: "manual" });

    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/already" }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/fresh" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 2,
      matchedCount: 2,
      newCount: 1,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
    expect(outcome.newApplicationCount).toBe(1);
    expect((await findSearchRun(outcome.runId))?.newApplicationCount).toBe(1);

    const apps = await applicationsFor(user.id);
    expect(apps.map((app) => app.job_url)).toEqual([
      "https://gh.example/already",
      "https://gh.example/fresh",
    ]);
    const history = await getApplicationStatusHistory(existing.id);
    expect(history.map((event) => [event.status, event.source])).toEqual([["applied", "manual"]]);
  });

  it("re-running the same search creates nothing the second time", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/r1" }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/r2" }),
    ]);

    const first = await runJobSearch(user.id, { sources: { greenhouse } });
    const second = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(first.newApplicationCount).toBe(2);
    expect(second.newApplicationCount).toBe(0);
    expect(second.sources.greenhouse).toEqual({
      foundCount: 2,
      matchedCount: 2,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
    expect(await applicationsFor(user.id)).toHaveLength(2);
    const events = await pool.query("SELECT 1 FROM status_events");
    expect(events.rowCount).toBe(2);
  });

  it("two overlapping runs for one user still create each posting exactly once (dedup is the unique index, not a pre-check)", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const jobs = Array.from({ length: 10 }, (_, i) =>
      posting("greenhouse", { title: "Software Engineer", jobUrl: `https://gh.example/race/${i}` }),
    );
    const greenhouse = staticSource("greenhouse", jobs);

    const [a, b] = await Promise.all([
      runJobSearch(user.id, { sources: { greenhouse } }),
      runJobSearch(user.id, { sources: { greenhouse } }),
    ]);

    expect(a.newApplicationCount + b.newApplicationCount).toBe(10);
    expect(await applicationsFor(user.id)).toHaveLength(10);
    const events = await pool.query("SELECT 1 FROM status_events");
    expect(events.rowCount).toBe(10);
  });

  it("the same posting from two sources in one run is created once, credited to the first selected source", async () => {
    const user = await userWithPreferences({ dataSources: ["lever", "greenhouse"] });
    const shared = "https://careers.example.com/shared-posting";
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: shared }),
    ]);
    const lever = staticSource("lever", [
      posting("lever", { title: "Software Engineer", jobUrl: shared }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    expect(outcome.sources.lever.newCount).toBe(1);
    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 1,
      matchedCount: 1,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
    expect(await applicationsFor(user.id)).toHaveLength(1);
  });

  it("dedup is per user: another user's application with the same job_url does not block this one", async () => {
    const other = await createUser("other@example.com");
    await createApplication({
      userId: other.id,
      company: "Acme",
      role: "Software Engineer",
      jobUrl: "https://gh.example/both",
    });
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/both" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(outcome.newApplicationCount).toBe(1);
    expect(await applicationsFor(other.id)).toHaveLength(1);
  });

  it("skips a matching posting with no job_url (v1 limitation): matched, but never created", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "" }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "   " }),
      posting("greenhouse", {
        title: "Software Engineer",
        jobUrl: undefined as unknown as string,
      }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/has-url" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 4,
      matchedCount: 4,
      newCount: 1,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
    const apps = await applicationsFor(user.id);
    expect(apps.map((app) => app.job_url)).toEqual(["https://gh.example/has-url"]);
  });

  it("stores the job_url trimmed, and treats a padded copy of a tracked URL as already tracked", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    await createApplication({
      userId: user.id,
      company: "Acme",
      role: "Software Engineer",
      jobUrl: "https://gh.example/padded",
    });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        jobUrl: "  https://gh.example/padded  ",
      }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: " https://gh.example/new\n" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(outcome.newApplicationCount).toBe(1);
    expect((await applicationsFor(user.id)).map((app) => app.job_url)).toEqual([
      "https://gh.example/new",
      "https://gh.example/padded",
    ]);
  });

  it("zero matches across all sources: no applications, but a completed run row is still recorded", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Engineering Manager" }),
      posting("greenhouse", { title: "Director of Engineering" }),
    ]);
    const lever = staticSource("lever", [posting("lever", { title: "Recruiter" })]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    expect(outcome.newApplicationCount).toBe(0);
    expect(outcome.sources).toEqual({
      greenhouse: {
        foundCount: 2,
        matchedCount: 0,
        newCount: 0,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
      lever: {
        foundCount: 1,
        matchedCount: 0,
        newCount: 0,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
    });
    expect(await applicationsFor(user.id)).toEqual([]);

    const run = await findSearchRun(outcome.runId);
    expect(run).toMatchObject({ newApplicationCount: 0, error: null });
    expect(run?.completedAt).toBeInstanceOf(Date);
  });

  it("applies the location + remote filter inside a real run", async () => {
    const user = await userWithPreferences({
      nearLocations: ["Seattle"],
      remoteOk: true,
      dataSources: ["greenhouse"],
    });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        location: "Seattle, WA",
        jobUrl: "https://gh.example/sea",
      }),
      posting("greenhouse", {
        title: "Software Engineer",
        location: "Austin, TX",
        locationType: "remote",
        jobUrl: "https://gh.example/remote",
      }),
      posting("greenhouse", {
        title: "Software Engineer",
        location: "Austin, TX",
        locationType: "onsite",
        jobUrl: "https://gh.example/austin",
      }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(outcome.sources.greenhouse.matchedCount).toBe(2);
    expect((await applicationsFor(user.id)).map((app) => app.job_url)).toEqual([
      "https://gh.example/remote",
      "https://gh.example/sea",
    ]);
  });

  it("dedups the same posting returned for two different phrases, so foundCount counts it once", async () => {
    const user = await userWithPreferences({
      titleInclude: ["Software Engineer", "Backend Engineer"],
      dataSources: ["greenhouse"],
    });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer, Backend Engineer Track",
        jobUrl: "https://gh.example/both-phrases",
      }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(greenhouse.calls).toHaveLength(2);
    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 1,
      matchedCount: 1,
      newCount: 1,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
  });

  it.each([
    ["no saved preferences at all", null],
    ["no title phrases", { titleInclude: [] as string[] }],
    ["only blank title phrases", { titleInclude: ["  "] }],
    ["no selected sources", { dataSources: [] as DataSourceId[] }],
  ])(
    "nothing to search for (%s): no adapter is called, the run still completes",
    async (_label, prefs) => {
      const user =
        prefs === null
          ? await createUser("no-prefs@example.com")
          : await userWithPreferences(prefs);
      const greenhouse = staticSource("greenhouse", [
        posting("greenhouse", { title: "Software Engineer" }),
      ]);
      const lever = staticSource("lever", []);

      const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

      expect(greenhouse.calls).toHaveLength(0);
      expect(lever.calls).toHaveLength(0);
      expect(outcome.sources).toEqual({});
      expect(outcome.newApplicationCount).toBe(0);
      const run = await findSearchRun(outcome.runId);
      expect(run).toMatchObject({ sourceResults: {}, newApplicationCount: 0, error: null });
      expect(run?.completedAt).toBeInstanceOf(Date);
    },
  );

  it("records the trigger it was given", async () => {
    const user = await userWithPreferences();
    const outcome = await runJobSearch(user.id, { sources: {}, triggeredBy: "scheduled" });
    expect((await findSearchRun(outcome.runId))?.triggeredBy).toBe("scheduled");
  });

  // ------------------------------------------------------------------------
  // Insert-time failures (615f83c review round 1, required fix 1). Before
  // the fix, ANY error from createApplicationFromSearch aborted the whole
  // run: one bad posting cost every later posting, including other sources'
  // perfectly valid ones, which then did not even appear in source_results.
  // ------------------------------------------------------------------------

  it("reviewer's repro: a NUL byte in one source's posting title does not cost another source its valid posting", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer\u0000",
        company: "Nul\u0000Corp",
        jobUrl: "https://gh.example/nul\u0000-posting",
      }),
    ]);
    const lever = staticSource("lever", [
      posting("lever", { title: "Software Engineer", jobUrl: "https://lever.example/valid" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    expect(outcome.sources).toEqual({
      greenhouse: {
        foundCount: 1,
        matchedCount: 1,
        newCount: 1,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
      lever: {
        foundCount: 1,
        matchedCount: 1,
        newCount: 1,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
    });
    // Both created: the NUL is stripped, so the real posting is not lost.
    expect(await applicationsFor(user.id)).toEqual([
      expect.objectContaining({
        company: "NulCorp",
        role: "Software Engineer",
        job_url: "https://gh.example/nul-posting",
      }),
      expect.objectContaining({ job_url: "https://lever.example/valid" }),
    ]);
    const run = await findSearchRun(outcome.runId);
    expect(run).toMatchObject({ error: null, newApplicationCount: 2 });
    expect(run?.completedAt).toBeInstanceOf(Date);
  });

  it("a posting the database rejects (job_url too long for the unique index) fails alone: rest of its source and other sources still created, run completes", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever"] });
    // Random hex does not compress, so the index entry really is too large
    // (SQLSTATE 54000). stripNul cannot fix this one: only isolation helps.
    const hugeUrl = `https://gh.example/huge/${randomBytes(8000).toString("hex")}`;
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/before" }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: hugeUrl }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/after" }),
    ]);
    const lever = staticSource("lever", [
      posting("lever", { title: "Software Engineer", jobUrl: "https://lever.example/valid" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    expect(outcome.newApplicationCount).toBe(3);
    expect(outcome.sources.lever).toEqual({
      foundCount: 1,
      matchedCount: 1,
      newCount: 1,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
    const gh = outcome.sources.greenhouse;
    expect(gh).toMatchObject({
      foundCount: 3,
      matchedCount: 3,
      newCount: 2,
      failedCount: 1,
      error: null,
    });
    expect(gh.postingErrors).toHaveLength(1);
    expect(gh.postingErrors[0].jobUrl.startsWith("https://gh.example/huge/")).toBe(true);
    expect(gh.postingErrors[0].jobUrl.length).toBeLessThanOrEqual(200);
    expect(gh.postingErrors[0].error).toMatch(/index row/);

    expect((await applicationsFor(user.id)).map((app) => app.job_url)).toEqual([
      "https://gh.example/after",
      "https://gh.example/before",
      "https://lever.example/valid",
    ]);
    const run = await findSearchRun(outcome.runId);
    expect(run).toMatchObject({
      error: null,
      newApplicationCount: 3,
      sourceResults: outcome.sources,
    });
    expect(run?.completedAt).toBeInstanceOf(Date);
  });

  it("a NOT NULL violation from a misbehaving adapter is that posting's failure only, and leaves no orphan application", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/good" }),
      // company is NOT NULL in the schema (SQLSTATE 23502).
      posting("greenhouse", {
        title: "Software Engineer",
        company: null as unknown as string,
        jobUrl: "https://gh.example/bad",
      }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/good2" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 3,
      matchedCount: 3,
      newCount: 2,
      failedCount: 1,
      postingErrors: [
        { jobUrl: "https://gh.example/bad", error: expect.stringMatching(/not-null constraint/) },
      ],
      error: null,
    });
    expect((await applicationsFor(user.id)).map((app) => app.job_url)).toEqual([
      "https://gh.example/good",
      "https://gh.example/good2",
    ]);
    const orphans = await pool.query(
      `SELECT a.id FROM applications a
       LEFT JOIN status_events s ON s.application_id = a.id
       WHERE s.id IS NULL`,
    );
    expect(orphans.rowCount).toBe(0);
    expect((await findSearchRun(outcome.runId))?.error).toBeNull();
  });

  it("describes at most 10 posting failures per source, but counts them all", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const jobs = Array.from({ length: 12 }, (_, i) =>
      posting("greenhouse", {
        title: "Software Engineer",
        company: null as unknown as string,
        jobUrl: `https://gh.example/bad/${i}`,
      }),
    );
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse: staticSource("greenhouse", jobs) },
    });

    expect(outcome.sources.greenhouse.failedCount).toBe(12);
    expect(outcome.sources.greenhouse.postingErrors).toHaveLength(10);
    expect((await findSearchRun(outcome.runId))?.error).toBeNull();
  });

  it("a failure that is not about the posting's data is still run-level: closes the run with an error and rethrows, every source's counts recorded", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever"] });
    // node-postgres calls toPostgres() while building the query, so this
    // throws a plain Error with no SQLSTATE: the same shape as a lost
    // connection, which must not be swallowed as one posting's problem.
    const explodingCompany = {
      toPostgres() {
        throw new Error("driver-level failure");
      },
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/good" }),
      posting("greenhouse", {
        title: "Software Engineer",
        company: explodingCompany as unknown as string,
        jobUrl: "https://gh.example/boom",
      }),
    ]);
    const lever = staticSource("lever", [
      posting("lever", { title: "Software Engineer", jobUrl: "https://lever.example/l1" }),
    ]);

    await expect(runJobSearch(user.id, { sources: { greenhouse, lever } })).rejects.toThrow(
      "driver-level failure",
    );

    const runs = await pool.query<{ id: string }>("SELECT id FROM search_runs WHERE user_id = $1", [
      user.id,
    ]);
    expect(runs.rows).toHaveLength(1);
    const run = await findSearchRun(runs.rows[0].id);
    expect(run?.completedAt).toBeInstanceOf(Date);
    expect(run?.error).toBe("run failed: driver-level failure");
    expect(run?.newApplicationCount).toBe(1);
    // Lever was never reached, but its fetch outcome is still on record.
    expect(run?.sourceResults).toEqual({
      greenhouse: {
        foundCount: 2,
        matchedCount: 2,
        newCount: 1,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
      lever: {
        foundCount: 1,
        matchedCount: 1,
        newCount: 0,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
    });
    expect((await applicationsFor(user.id)).map((app) => app.job_url)).toEqual([
      "https://gh.example/good",
    ]);
  });

  it("reviewer's repro: truncating a failed posting's job_url never splits an emoji, so the final save succeeds and the run completes", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    // 198 code units of ASCII, then an emoji (a surrogate pair at code
    // units 198-199), then enough random hex to fail the unique index
    // (54000). A naive slice(0, 199) of this ends on the emoji's lone high
    // surrogate, which jsonb rejects.
    const prefix = `https://gh.example/emoji/${"a".repeat(198 - "https://gh.example/emoji/".length)}`;
    expect(prefix).toHaveLength(198);
    const hugeUrl = `${prefix}\u{1F600}${randomBytes(8000).toString("hex")}`;
    expect(hugeUrl.slice(0, 199).charCodeAt(198)).toBe(0xd83d); // the naive cut WOULD split it
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: hugeUrl }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/ok" }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    const gh = outcome.sources.greenhouse;
    expect(gh).toMatchObject({ newCount: 1, failedCount: 1, error: null });
    // The emoji is dropped whole, not cut in half.
    expect(gh.postingErrors[0].jobUrl).toBe(`${prefix}…`);
    expect(gh.postingErrors[0].jobUrl).not.toMatch(/[\uD800-\uDFFF]/);
    const run = await findSearchRun(outcome.runId);
    expect(run?.completedAt).toBeInstanceOf(Date);
    expect(run).toMatchObject({
      error: null,
      newApplicationCount: 1,
      sourceResults: outcome.sources,
    });
  });

  it("reviewer's repro: a NUL (and a lone surrogate) in a source's fetch-error message is stripped before the jsonb save, and the run completes", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever"] });
    const greenhouse = new FakeSource("greenhouse", () => {
      throw new Error("upstream said \u0000bad\u0000 things");
    });
    const lever = new FakeSource("lever", () => {
      throw new Error("broken \uD83D surrogate");
    });

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    const run = await findSearchRun(outcome.runId);
    expect(run?.completedAt).toBeInstanceOf(Date);
    expect(run?.error).toBeNull();
    expect(run?.sourceResults.greenhouse.error).toBe("upstream said bad things");
    expect(run?.sourceResults.lever.error).toBe("broken � surrogate");
    // The result returned to the caller is what was stored.
    expect(outcome.sources).toEqual(run?.sourceResults);
  });

  it("a NUL in a run-level error message does not stop the run row from being closed", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const explodingCompany = {
      toPostgres() {
        throw new Error("driver\u0000failure");
      },
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: explodingCompany as unknown as string,
      }),
    ]);

    await expect(runJobSearch(user.id, { sources: { greenhouse } })).rejects.toThrow(
      "driver\u0000failure",
    );

    const runs = await pool.query<{ id: string }>("SELECT id FROM search_runs WHERE user_id = $1", [
      user.id,
    ]);
    const run = await findSearchRun(runs.rows[0].id);
    expect(run?.completedAt).toBeInstanceOf(Date);
    expect(run?.error).toBe("run failed: driverfailure");
  });

  it("reviewer's repro: the user deleted mid-run stops the run at the first insert with a clear run-level error, not one 'failed' posting per match", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    // Each posting's company records when the driver serializes it, i.e.
    // when an insert for that posting is actually attempted.
    const attempted: string[] = [];
    const company = (label: string) =>
      ({
        toPostgres() {
          attempted.push(label);
          return label;
        },
      }) as unknown as string;
    const greenhouse = new FakeSource("greenhouse", async () => {
      // Deleted while the run is fetching, as scripts/reset-user.ts would.
      await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      return result([
        posting("greenhouse", { title: "Software Engineer", company: company("first") }),
        posting("greenhouse", { title: "Software Engineer", company: company("second") }),
        posting("greenhouse", { title: "Software Engineer", company: company("third") }),
      ]);
    });

    const failure = await runJobSearch(user.id, { sources: { greenhouse } }).catch((e) => e);

    expect(failure).toBeInstanceOf(SearchRunUserGoneError);
    expect(failure.message).toMatch(
      new RegExp(
        `^user ${user.id} no longer exists \\(deleted while search run [0-9a-f-]{36} was in progress\\); run stopped$`,
      ),
    );
    // Stopped at the first posting; the other two were never attempted.
    expect(attempted).toEqual(["first"]);
    // The run's row went with its user (ON DELETE CASCADE); nothing orphaned.
    expect((await pool.query("SELECT 1 FROM search_runs")).rows).toEqual([]);
    expect((await pool.query("SELECT 1 FROM applications")).rows).toEqual([]);
  });
});

describe("truncate", () => {
  it("leaves short text alone and caps long text at max code units, ellipsis included", () => {
    expect(truncate("abc", 5)).toBe("abc");
    expect(truncate("abcdef", 5)).toBe("abcd…");
    expect(truncate("abcdef", 5)).toHaveLength(5);
  });

  it("drops a surrogate pair whole rather than cutting it in half", () => {
    // "ab" + emoji (2 code units) + "cd": a cut after 3 code units would split the emoji.
    expect(truncate("ab\u{1F600}cd", 4)).toBe("ab…");
    // A cut just after the pair keeps it.
    expect(truncate("ab\u{1F600}cd", 5)).toBe("ab\u{1F600}…");
  });
});

describe("toJsonbSafeText", () => {
  it("strips NUL and replaces lone surrogates with U+FFFD, leaving valid pairs alone", () => {
    expect(toJsonbSafeText("a\u0000b\u0000")).toBe("ab");
    expect(toJsonbSafeText("x\uD83Dy")).toBe("x�y");
    expect(toJsonbSafeText("x\uDE00y")).toBe("x�y");
    expect(toJsonbSafeText("x\uD83D")).toBe("x�");
    expect(toJsonbSafeText("ok \u{1F600}")).toBe("ok \u{1F600}");
  });
});

describe("isUserGoneError", () => {
  it("is 23503 (foreign key violation) only", () => {
    expect(isUserGoneError({ code: "23503" })).toBe(true);
    for (const err of [{ code: "23505" }, { code: "23502" }, new Error("x"), null, "23503"]) {
      expect(isUserGoneError(err)).toBe(false);
    }
  });
});

describe("isPostingDataError", () => {
  it.each([
    ["22021 bad encoding (NUL byte)", { code: "22021" }],
    ["22001 string too long", { code: "22001" }],
    ["23502 not null", { code: "23502" }],
    ["23514 check constraint", { code: "23514" }],
    ["54000 index row too large", { code: "54000" }],
  ])("treats %s as one posting's problem", (_label, err) => {
    expect(isPostingDataError(Object.assign(new Error("x"), err))).toBe(true);
  });

  it.each([
    [
      "no code (Connection terminated unexpectedly)",
      new Error("Connection terminated unexpectedly"),
    ],
    ["ECONNREFUSED", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
    ["08006 connection failure", { code: "08006" }],
    ["57P01 admin shutdown", { code: "57P01" }],
    ["53300 too many connections", { code: "53300" }],
    ["42P01 undefined table (our own bug)", { code: "42P01" }],
    ["XX000 internal error", { code: "XX000" }],
    ["23503 foreign key violation (the run's user is gone)", { code: "23503" }],
    ["null", null],
    ["a string", "22021"],
  ])("treats %s as run-level", (_label, err) => {
    expect(isPostingDataError(err)).toBe(false);
  });
});
