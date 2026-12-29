import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DataSourceId } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createAnonymousResumeUpload,
  createApplication,
  createUser,
  findSearchRun,
  getApplicationStatusHistory,
  linkResumeToUser,
  saveJobScore,
  toJsonbSafeText,
  upsertSearchPreferences,
} from "../src/db/queries.js";
import {
  type ScorableJob,
  type ScoreJobFn,
  type ScoredJobFields,
  UNSCORED,
} from "../src/matching/scoring.js";
import {
  DEFAULT_SOURCE_TIMEOUT_MS,
  SearchRunUserGoneError,
  isPostingDataError,
  isUserGoneError,
  runJobSearch,
  truncate,
} from "../src/search/run.js";
import { SmartRecruitersSource } from "../src/sources/smartrecruiters.js";
import {
  type JobSource,
  type NormalizedJob,
  RateLimitedError,
  type SearchCriteria,
  type SearchOptions,
  type SourceSearchResult,
  TransientSourceError,
} from "../src/sources/types.js";
import { UsajobsSource } from "../src/sources/usajobs.js";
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
    "resumes",
    "application_resume_scores",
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
    expandNearbyCities: boolean;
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
    expandNearbyCities: false,
    dataSources: ["greenhouse", "lever"],
    minAnnualSalaryUsd: null,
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

    // ONE adapter call per source per run, carrying every title phrase
    // (ticket e0a549a).
    expect(greenhouse.calls).toEqual([{ keywords: ["Software Engineer", "Technical Writer"] }]);
    expect(lever.calls).toEqual([{ keywords: ["Software Engineer", "Technical Writer"] }]);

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

  it("a source that fails partway (partialFailure) keeps what it already fetched, records the failure, and is called only once", async () => {
    const user = await userWithPreferences({
      titleInclude: ["Software Engineer", "Technical Writer", "Data Analyst"],
      dataSources: ["greenhouse"],
    });
    // What a per-phrase adapter (USAJOBS) returns when its first phrase
    // succeeded and a later one failed: the real postings so far, plus the
    // failure that stopped it.
    const greenhouse = new FakeSource("greenhouse", () => ({
      ...result([
        posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/ok" }),
      ]),
      partialFailure: new TransientSourceError("Greenhouse server error (HTTP 503)"),
    }));

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(greenhouse.calls).toHaveLength(1);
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

  it("the same posting from two sources in one run is created once, credited to whichever source's pipeline resolves (and writes) first", async () => {
    // NOTE on this test's title (ticket b9d0e1c): before this ticket,
    // "first" meant the user's own source list order -- writes across
    // sources were strictly sequential in that order, regardless of fetch
    // speed. Now each source's whole pipeline (fetch, filter, write) runs
    // independently and concurrently, so which source's INSERT reaches
    // the database's ON CONFLICT first is a genuine race, not a list-order
    // guarantee. With both fakes here resolving synchronously (no real
    // I/O delay), lever -- first in dataSources -- happens to still win in
    // practice, because its pipeline is kicked off first in the same
    // microtask turn; that's an implementation detail of this test's
    // fakes, not a contract. The dedicated test below ("a source later in
    // the user's list order can still win the race...") proves the
    // credit genuinely follows resolution order, not list position, by
    // deliberately delaying the first-listed source.
    const user = await userWithPreferences({ dataSources: ["lever", "greenhouse"] });
    const shared = "https://careers.example.com/shared-posting";
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: shared }),
    ]);
    const lever = staticSource("lever", [
      posting("lever", { title: "Software Engineer", jobUrl: shared }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse, lever } });

    // Exactly one of the two sources is credited -- the dedup still holds
    // -- but (see note above) WHICH one is no longer an architectural
    // guarantee of list order.
    expect(outcome.sources.lever.newCount + outcome.sources.greenhouse.newCount).toBe(1);
    expect(await applicationsFor(user.id)).toHaveLength(1);
  });

  it("a source later in the user's list order can still win the ON CONFLICT race if its pipeline resolves first (ticket b9d0e1c: credit follows resolution order, not list order)", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever"] });
    const shared = "https://careers.example.com/race-posting";
    // greenhouse is listed FIRST but is made to fetch slower than lever,
    // so lever's pipeline (fetch + write) finishes first and wins the
    // dedup race despite being listed second -- proof that credit now
    // tracks which source's write actually reaches the database first,
    // not the user's source order (the old, now-removed guarantee).
    const greenhouse = new FakeSource("greenhouse", async () => {
      await sleep(30);
      return result([posting("greenhouse", { title: "Software Engineer", jobUrl: shared })]);
    });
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

  it("acceptance criterion: a fast source's applications are visible in the database, via a real query, before a concurrently-running slow source resolves -- and the run row is still open at that point", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });
    const fast = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/fast-1" }),
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/fast-2" }),
    ]);

    // The slow source's fetch is held open by this test, not a timer, so
    // there is no race against a clock: the assertions below run only
    // while the slow source is PROVABLY still unresolved.
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slow = new FakeSource("usajobs", async () => {
      await slowGate;
      return result([
        posting("usajobs", { title: "Software Engineer", jobUrl: "https://usa.example/slow" }),
      ]);
    });

    const runPromise = runJobSearch(user.id, { sources: { greenhouse: fast, usajobs: slow } });

    // Poll the real database (not an in-memory collection) until the fast
    // source's postings land, bounded so a genuine regression fails fast
    // rather than hanging.
    const deadline = Date.now() + 5_000;
    let fastApps: { job_url: string }[] = [];
    while (Date.now() < deadline) {
      fastApps = await pool
        .query<{ job_url: string }>("SELECT job_url FROM applications WHERE user_id = $1", [
          user.id,
        ])
        .then((r) => r.rows);
      if (fastApps.length >= 2) break;
      await sleep(5);
    }

    // The core acceptance criterion: both of the fast source's postings
    // are already real rows, while the slow source has demonstrably not
    // resolved yet (we are holding its promise open ourselves).
    expect(fastApps.map((a) => a.job_url).sort()).toEqual([
      "https://gh.example/fast-1",
      "https://gh.example/fast-2",
    ]);
    // The run's own bookkeeping has NOT been finalized yet, even though
    // the fast source's applications already exist -- only the
    // application INSERTs moved earlier, not the run's completion
    // semantics (ticket b9d0e1c's scope boundary).
    const openRun = await pool.query<{ completed_at: Date | null }>(
      "SELECT completed_at FROM search_runs WHERE user_id = $1",
      [user.id],
    );
    expect(openRun.rows).toHaveLength(1);
    expect(openRun.rows[0].completed_at).toBeNull();

    // Only now let the slow source finish, and let the run complete.
    releaseSlow();
    const outcome = await runPromise;

    expect(outcome.newApplicationCount).toBe(3);
    const run = await findSearchRun(outcome.runId);
    expect(run?.completedAt).toBeInstanceOf(Date);
    expect(run?.sourceResults.usajobs.newCount).toBe(1);
    expect((await applicationsFor(user.id)).map((a) => a.job_url)).toEqual([
      "https://gh.example/fast-1",
      "https://gh.example/fast-2",
      "https://usa.example/slow",
    ]);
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

  it("dedups the same posting returned twice in one adapter result (e.g. under two phrases), so foundCount counts it once", async () => {
    const user = await userWithPreferences({
      titleInclude: ["Software Engineer", "Backend Engineer"],
      dataSources: ["greenhouse"],
    });
    const both = {
      title: "Software Engineer, Backend Engineer Track",
      jobUrl: "https://gh.example/both-phrases",
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", both),
      posting("greenhouse", both),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });

    expect(greenhouse.calls).toHaveLength(1);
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

  it("a failure that is not about the posting's data is still run-level: closes the run with an error and rethrows, every source's counts recorded -- and, since b9d0e1c, an unrelated source's own valid write is unaffected", async () => {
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
    // BEHAVIOR SHIFT (ticket b9d0e1c), intentional: before this ticket,
    // every source wrote sequentially in the user's list order, so
    // greenhouse (listed first) throwing mid-write meant lever's loop
    // never even started -- newApplicationCount was 1 and lever's own,
    // perfectly valid posting was silently never attempted. Now each
    // source's pipeline runs independently to completion (that
    // independence is the whole point of this ticket), so a bug confined
    // to one specific posting's value in greenhouse no longer costs
    // lever its own unrelated, valid write: lever's posting IS created,
    // and the run still closes with the run-level error and still
    // rethrows it.
    expect(run?.newApplicationCount).toBe(2);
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
        newCount: 1,
        failedCount: 0,
        postingErrors: [],
        error: null,
      },
    });
    expect((await applicationsFor(user.id)).map((app) => app.job_url)).toEqual([
      "https://gh.example/good",
      "https://lever.example/l1",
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

  it("reviewer's repro, multi-source (b9d0e1c review fix): the user deleted mid-run stops a SECOND, still-fetching source too -- each source attempts at most one insert, and nothing is left behind", async () => {
    // Single-source coverage above (the previous test) cannot show the
    // thing the per-source Promise.allSettled architecture actually needs
    // to prove: that when ONE source's pipeline discovers the user is gone,
    // a DIFFERENT source's pipeline that is still mid-fetch at that exact
    // moment does not go on to write anything either -- the foreign key
    // constraint on applications.user_id blocks its insert attempt too,
    // it does not retry, and the run still closes with ONE
    // SearchRunUserGoneError and nothing left behind. This is the gap the
    // opus review found.
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });

    // Records which labelled posting's insert was actually ATTEMPTED (the
    // driver serializes `company` only when it genuinely tries the write),
    // per source, so "at most one insert attempt" is checked directly
    // rather than inferred from counts.
    const attempted: Record<string, string[]> = { greenhouse: [], usajobs: [] };
    const company = (sourceId: string, label: string) =>
      ({
        toPostgres() {
          attempted[sourceId].push(label);
          return label;
        },
      }) as unknown as string;

    // greenhouse is the source whose pipeline notices the user is gone:
    // it deletes the user (as scripts/reset-user.ts would, mid-run) as
    // soon as its fetch runs, then returns postings to write.
    const greenhouse = new FakeSource("greenhouse", async () => {
      await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      return result([
        posting("greenhouse", {
          title: "Software Engineer",
          company: company("greenhouse", "gh-1"),
        }),
        posting("greenhouse", {
          title: "Software Engineer",
          company: company("greenhouse", "gh-2"),
        }),
      ]);
    });

    // usajobs is the OTHER, concurrently-running source: held open by this
    // test, not a timer, so its pipeline is PROVABLY still fetching (not
    // even at its own insert yet) at the moment greenhouse's pipeline hits
    // the FK violation. Only after that is confirmed below do we release
    // it, to prove its own insert attempt is ALSO blocked -- by the FK
    // constraint, the user genuinely being gone by then -- not merely that
    // it never got a chance to race.
    let releaseUsajobs: () => void = () => {};
    const usajobsGate = new Promise<void>((resolve) => {
      releaseUsajobs = resolve;
    });
    const usajobs = new FakeSource("usajobs", async () => {
      await usajobsGate;
      return result([
        posting("usajobs", { title: "Software Engineer", company: company("usajobs", "usa-1") }),
        posting("usajobs", { title: "Software Engineer", company: company("usajobs", "usa-2") }),
      ]);
    });

    const runPromise = runJobSearch(user.id, { sources: { greenhouse, usajobs } });

    // Wait for greenhouse's pipeline to have made (and failed) its one
    // insert attempt. Bounded so a genuine regression (e.g. a hang) fails
    // fast rather than timing out the whole suite.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && attempted.greenhouse.length === 0) {
      await sleep(5);
    }
    expect(attempted.greenhouse).toEqual(["gh-1"]);
    // usajobs has made no attempt yet -- it is still gated, i.e. genuinely
    // concurrent with greenhouse's failure, not finished before or after it.
    expect(attempted.usajobs).toEqual([]);

    // NOW let usajobs's own fetch resolve and reach its own insert.
    releaseUsajobs();
    const failure = await runPromise.catch((e) => e);

    expect(failure).toBeInstanceOf(SearchRunUserGoneError);
    expect(failure.message).toMatch(/no longer exists/);

    // Each source made AT MOST ONE insert attempt -- the FK violation
    // stopped that source's own loop at once, it was not retried, and the
    // source never got to its second posting.
    expect(attempted.greenhouse).toEqual(["gh-1"]);
    expect(attempted.usajobs).toEqual(["usa-1"]);

    // Nothing left behind, queried directly against the database (not the
    // in-memory return value): 0 applications, 0 status_events, 0
    // search_runs rows survive.
    expect((await pool.query("SELECT 1 FROM search_runs")).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM applications")).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM status_events")).rowCount).toBe(0);
  });

  it("ticket 01b6a85: a user deleted BEFORE any source attempts an insert (every source finds zero matches) still surfaces as SearchRunUserGoneError, not a generic 'no longer open' error", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    // Returns a posting that does NOT match the saved title phrase
    // ("Software Engineer"), so matched.length is 0 and runOneSource's
    // insert loop (createApplicationFromSearch) never runs at all -- this
    // is what makes this scenario different from the existing mid-run
    // tests above, where the FIRST insert attempt is what discovers the
    // user is gone (23503). Here, nothing ever attempts an insert; the
    // user being gone is only discovered at runJobSearch's own final
    // finishSearchRun close, after every source's pipeline has already
    // settled cleanly.
    const greenhouse = new FakeSource("greenhouse", async () => {
      // Deleted before this source's fetch even returns, i.e. strictly
      // before any insert could possibly be attempted by any source.
      await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      return result([posting("greenhouse", { title: "Non-Matching Role Entirely" })]);
    });

    const failure = await runJobSearch(user.id, { sources: { greenhouse } }).catch((e) => e);

    expect(failure).toBeInstanceOf(SearchRunUserGoneError);
    expect(failure.message).toMatch(
      new RegExp(
        `^user ${user.id} no longer exists \\(deleted while search run [0-9a-f-]{36} was in progress\\); run stopped$`,
      ),
    );
    // Confirms no insert was ever attempted: nothing created, nothing
    // orphaned, and the run's own row went with its user (ON DELETE
    // CASCADE), exactly like the after-first-insert case.
    expect((await pool.query("SELECT 1 FROM search_runs")).rows).toEqual([]);
    expect((await pool.query("SELECT 1 FROM applications")).rows).toEqual([]);
  });

  it("opus review follow-up (ticket 01b6a85): a run row closed by something OTHER than the user being deleted -- e.g. an out-of-band operator UPDATE or a future stale-run sweeper -- while the user still exists, is NOT misclassified as SearchRunUserGoneError", async () => {
    // This is the exact gap the opus review found in the first fix for
    // this ticket: that fix inferred "the user is gone" purely from
    // finishSearchRun's own final close finding no open row, reasoning
    // that ON DELETE CASCADE makes user deletion the only way a row can
    // disappear out from under a still-in-flight run. That inference holds
    // for every CURRENT code path, but it is not a logical guarantee --
    // the search-runs migration's own comment explicitly floats treating
    // "a very old NULL completed_at" as a cleanup heuristic, which is an
    // open invitation for an operator's manual UPDATE/DELETE, or a future
    // stale-run sweeper, to close this exact row for a reason that has
    // nothing to do with the user. This test simulates that: something
    // else closes the row directly, while the user row is left completely
    // untouched.
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    const greenhouse = new FakeSource("greenhouse", async () => {
      // The out-of-band close, simulated with a direct UPDATE (standing in
      // for an operator's manual fix-up or a sweeper), racing this run's
      // own in-flight completion. completed_at is now NOT NULL by the time
      // runJobSearch gets to its own final finishSearchRun call below, so
      // that call finds no open row to close -- the EXACT SAME SYMPTOM a
      // user deletion leaves (null | completedAt === null), but for a
      // wholly unrelated reason, with the user very much still here.
      await pool.query("UPDATE search_runs SET completed_at = now() WHERE user_id = $1", [user.id]);
      return result([]); // no postings: nothing for runOneSource to insert either way
    });

    const failure = await runJobSearch(user.id, { sources: { greenhouse } }).catch((e) => e);

    // NOT SearchRunUserGoneError: inferring that from the symptom alone,
    // without checking, would have mislabeled this as "expected, user no
    // longer exists" when the user is in fact still here and something
    // else entirely went wrong -- the exact failure mode the review found.
    expect(failure).not.toBeInstanceOf(SearchRunUserGoneError);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/was no longer open when it finished/);

    // Confirmed directly, not inferred: the user row is untouched.
    const userRow = await pool.query("SELECT 1 FROM users WHERE id = $1", [user.id]);
    expect(userRow.rowCount).toBe(1);
  });

  it("ticket 2a1b1d2: a user deleted BEFORE the search was even triggered (not mid-run) fails at createSearchRun's own INSERT and is still classified SearchRunUserGoneError, not a generic failure", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse"] });
    // Deleted before runJobSearch is ever called -- unlike every other
    // SearchRunUserGoneError test above, which deletes the user WHILE the
    // fake source's own search() is running (i.e. after createSearchRun
    // already succeeded). Here there is no search_runs row at all: the
    // very first database call runJobSearch makes, createSearchRun's own
    // INSERT, already violates the FK constraint on search_runs.user_id.
    await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
    const greenhouse = new FakeSource("greenhouse", () => {
      throw new Error("must never be called: the run should fail before any source is reached");
    });

    const failure = await runJobSearch(user.id, { sources: { greenhouse } }).catch((e) => e);

    expect(failure).toBeInstanceOf(SearchRunUserGoneError);
    expect(failure.runId).toBeNull();
    expect(failure.message).toBe(
      `user ${user.id} no longer exists (deleted before search run could be created); run never started`,
    );
    // No source was ever reached, and nothing was left behind: not even a
    // search_runs row exists, since createSearchRun's own INSERT is what
    // failed.
    expect(greenhouse.calls).toHaveLength(0);
    expect((await pool.query("SELECT 1 FROM search_runs")).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM applications")).rowCount).toBe(0);
  });

  // ------------------------------------------------------------------------
  // Ticket 77d1205: a run-level error in one source's pipeline now signals
  // every OTHER still-fetching source to abort early (via the same
  // AbortSignal plumbing f62d62a wired into every adapter), instead of
  // leaving them to run to their own per-source timeout budget.
  // ------------------------------------------------------------------------

  it("ticket 77d1205: when one source hits a run-level error (user deleted mid-run), a concurrently-running sibling source is aborted at once, not left running until its own timeout budget", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });

    const greenhouse = new FakeSource("greenhouse", async () => {
      // Deleted while the run is fetching, as scripts/reset-user.ts would.
      await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      return result([posting("greenhouse", { title: "Software Engineer" })]);
    });

    // usajobs's search() has NO timer of its own anywhere in it -- the
    // ONLY way this promise ever settles is its own signal firing. If
    // runJobSearch does not thread greenhouse's run-level failure into
    // usajobs's combined signal (AbortSignal.any in fetchFromSource),
    // this hangs until usajobs's OWN per-source timeout budget
    // (BUDGET_MS, deliberately generous below) aborts the LOCAL
    // controller instead -- which would make `elapsed` land near
    // BUDGET_MS, not near-instant. That's the gate this test uses in
    // place of a timer, same discipline as the existing multi-source
    // user-deleted test's `usajobsGate` above.
    let sawSignal: AbortSignal | undefined;
    const usajobs: JobSource = {
      dataSource: "usajobs",
      search: (_criteria, options) =>
        new Promise((resolve) => {
          sawSignal = options?.signal;
          options?.signal?.addEventListener("abort", () =>
            resolve({
              jobs: [],
              skipped: [],
              skipRate: 0,
              partialFailure: new Error("aborted by a sibling source's run-level error"),
            }),
          );
        }),
    };

    const BUDGET_MS = 20_000; // usajobs's own per-source budget: deliberately long
    const started = Date.now();
    const failure = await runJobSearch(user.id, {
      sources: { greenhouse, usajobs },
      sourceTimeoutMs: BUDGET_MS,
    }).catch((e) => e);
    const elapsed = Date.now() - started;

    expect(failure).toBeInstanceOf(SearchRunUserGoneError);
    expect(sawSignal).toBeInstanceOf(AbortSignal);
    expect(sawSignal?.aborted).toBe(true);
    // Aborted almost immediately after greenhouse's failure -- nowhere
    // near usajobs's own 20s per-source budget. Before this ticket, this
    // elapsed time would have been ~BUDGET_MS (usajobs's own timeout is
    // the only thing that would ever abort it).
    expect(elapsed).toBeLessThan(2_000);
  }, 10_000);

  it("ticket dec34d8: a run-level failure that is NOT user-gone (the generic rethrow branch: a driver error with no SQLSTATE) also aborts a concurrently-running sibling's signal", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });

    // Same driver-level trigger shape as the "driver-level failure" test
    // above: node-postgres calls toPostgres() while building the query, so
    // this throws a plain Error with no `code` at all (a pool-checkout
    // timeout looks the same). That makes it neither a user-gone error
    // (isUserGoneError: needs 23503) nor a posting-data error
    // (isPostingDataError: needs a 22/23/54 SQLSTATE), so it can only reach
    // the GENERIC `throw err` branch in runOneSource -- the branch whose
    // abort call this test exists to pin down.
    const poolCheckoutTimeout = {
      toPostgres() {
        throw new Error("connection pool checkout timed out");
      },
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: poolCheckoutTimeout as unknown as string,
      }),
    ]);

    // Same gate as the user-gone abort test above: usajobs's search() has no
    // timer, so it only settles when its own signal fires. If greenhouse's
    // generic failure does not reach usajobs's signal, this hangs until
    // usajobs's own (deliberately long) budget and `elapsed` lands near
    // BUDGET_MS instead of near-instant.
    let sawSignal: AbortSignal | undefined;
    const usajobs: JobSource = {
      dataSource: "usajobs",
      search: (_criteria, options) =>
        new Promise((resolve) => {
          sawSignal = options?.signal;
          options?.signal?.addEventListener("abort", () =>
            resolve({
              jobs: [],
              skipped: [],
              skipRate: 0,
              partialFailure: new Error("aborted by a sibling source's run-level error"),
            }),
          );
        }),
    };

    const BUDGET_MS = 20_000;
    const started = Date.now();
    const failure = await runJobSearch(user.id, {
      sources: { greenhouse, usajobs },
      sourceTimeoutMs: BUDGET_MS,
    }).catch((e) => e);
    const elapsed = Date.now() - started;

    // Confirm it really is the generic path and not the user-gone one: the
    // original error is rethrown as-is, not wrapped as SearchRunUserGoneError,
    // and the user still exists.
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SearchRunUserGoneError);
    expect((failure as Error).message).toBe("connection pool checkout timed out");
    const userRows = await pool.query("SELECT 1 FROM users WHERE id = $1", [user.id]);
    expect(userRows.rows).toHaveLength(1);

    const runs = await pool.query<{ id: string }>("SELECT id FROM search_runs WHERE user_id = $1", [
      user.id,
    ]);
    const run = await findSearchRun(runs.rows[0].id);
    expect(run?.error).toBe("run failed: connection pool checkout timed out");

    expect(sawSignal).toBeInstanceOf(AbortSignal);
    expect(sawSignal?.aborted).toBe(true);
    expect(elapsed).toBeLessThan(2_000);
  }, 10_000);

  it("ticket 77d1205: a per-posting data error does NOT trigger cross-source abort -- a concurrently-running sibling's signal is untouched", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });

    // greenhouse: one posting fails as a POSTING-DATA error (NOT NULL
    // violation on company, SQLSTATE 23502) -- isolated to this source's
    // own loop (isPostingDataError catches it), never rethrown, so it can
    // never reach runAbortController.abort() at all.
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", company: null as unknown as string }),
    ]);

    // usajobs: the sibling under test, held open by this test (not a
    // timer) so it is provably still mid-fetch when greenhouse's posting
    // failure resolves, with its own signal captured so the test can
    // assert it was never touched.
    let sawSignal: AbortSignal | undefined;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const usajobs: JobSource = {
      dataSource: "usajobs",
      search: async (_criteria, options) => {
        sawSignal = options?.signal;
        await gate;
        return result([]);
      },
    };

    // Long enough that usajobs's OWN per-source timeout cannot fire during
    // this test's short check window below -- isolates the proof to
    // "greenhouse's posting failure did not abort it", not "it happened
    // not to have timed out yet for some other reason".
    const runPromise = runJobSearch(user.id, {
      sources: { greenhouse, usajobs },
      sourceTimeoutMs: 10_000,
    });

    // greenhouse is a synchronous fake (no network): its posting failure
    // has already resolved well within this. usajobs is still gated open.
    await sleep(200);
    expect(sawSignal).toBeInstanceOf(AbortSignal);
    expect(sawSignal?.aborted).toBe(false);

    release();
    const outcome = await runPromise;

    expect(outcome.sources.greenhouse).toMatchObject({ failedCount: 1, error: null });
    expect(outcome.sources.usajobs).toEqual({
      foundCount: 0,
      matchedCount: 0,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
    // No run-level failure occurred: the run itself completes cleanly.
    expect((await findSearchRun(outcome.runId))?.error).toBeNull();
  }, 10_000);

  it("ticket 77d1205: a per-source timeout does NOT trigger cross-source abort -- a sibling that already finished keeps its own un-aborted signal", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever"] });

    // greenhouse resolves immediately, well before lever's own per-source
    // timeout fires.
    let sawSignal: AbortSignal | undefined;
    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      search: async (_criteria, options) => {
        sawSignal = options?.signal;
        return result([posting("greenhouse", { title: "Software Engineer" })]);
      },
    };

    // lever never answers at all -- recorded as ITS OWN per-source timeout
    // once BUDGET_MS elapses, never rethrown (fetchFromSource never
    // throws), so it can never reach runAbortController.abort() either.
    const lever = new FakeSource("lever", () => new Promise(() => {}));

    const BUDGET_MS = 200;
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse, lever },
      sourceTimeoutMs: BUDGET_MS,
    });

    expect(outcome.sources.lever.error).toBe(`timed out after ${BUDGET_MS}ms`);
    expect(outcome.sources.greenhouse).toMatchObject({ newCount: 1, error: null });
    // greenhouse's combined signal, captured when IT was called (long
    // before lever's own timeout later fired), must still show no abort
    // at all: lever's per-source timeout controller is local to lever's
    // own pipeline only, and the run itself never hit a run-level error.
    expect(sawSignal).toBeInstanceOf(AbortSignal);
    expect(sawSignal?.aborted).toBe(false);
  });

  // --------------------------------------------------------------------------
  // Ticket 79ac115: 77d1205's run-level abort above only ever sped up a
  // SIBLING whose adapter reads `SearchOptions.signal` (USAJOBS,
  // SmartRecruiters, Rippling -- f62d62a). Ashby, Greenhouse, Lever,
  // Recruitee and Workable's `search(criteria)` methods don't even accept a
  // second parameter (see FakeSource above, whose `search(criteria)` is
  // deliberately shaped the identical way), so a sibling's run-level
  // failure used to do nothing for them at all: fetchFromSource kept
  // waiting on `after(timeoutMs - grace)`, the FULL per-source budget,
  // exactly as if nothing had happened.
  //
  // Fixed at the engine level (run.ts's fetchFromSource), not by touching
  // any of those five adapter files -- see fetchFromSource's own doc
  // comment for the full Approach A (thread the signal through all five)
  // vs. Approach B (stop WAITING on the promise, engine-side) reasoning,
  // and why B was chosen. Because the fix lives entirely in
  // fetchFromSource and does not care which adapter is on the other end,
  // one representative non-cooperating adapter (`lever` below, shaped
  // exactly like the real Lever/Ashby/Greenhouse/Recruitee/Workable
  // adapters' `search(criteria)` signature) exercises the shared mechanism
  // once, rather than repeating this same proof five times for five
  // adapters that cannot behave differently from each other here -- this
  // fix has no adapter-specific code path to miss.
  // --------------------------------------------------------------------------

  it("ticket 79ac115: a sibling's run-level abort now also stops the run from waiting on an adapter that never reads SearchOptions.signal at all (Lever's real shape, and Ashby/Greenhouse/Recruitee/Workable's), not just a cooperating one", async () => {
    const user = await userWithPreferences({ dataSources: ["greenhouse", "lever"] });

    // A non-posting-data, driver-level failure (same mechanism the
    // b9d0e1c-era "a failure that is not about the posting's data" test
    // above uses) -- deliberately NOT user deletion, unlike the 77d1205
    // test above. User deletion cascade-deletes (ON DELETE CASCADE on
    // search_runs.user_id) the very row createSearchRun already created
    // for this run, before runJobSearch's own catch block gets to
    // finishSearchRun with lever's recorded result -- that write is then
    // silently swallowed (`.catch(() => {})`), so nothing is left in
    // search_runs to read back and this test could only ever check
    // `failure` and `elapsed`, never what was actually RECORDED for
    // lever. This driver-level failure is just as run-level (it is not a
    // posting-data error, so runOneSource still calls
    // runAbortController.abort() and rethrows, same as user-gone does) but
    // leaves the row intact, so the assertion below is possible.
    const explodingCompany = {
      toPostgres() {
        throw new Error("driver-level failure");
      },
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: explodingCompany as unknown as string,
      }),
    ]);

    // `lever` here is a stand-in for any of the 5 real adapters whose
    // `search()` signature has no `options` parameter at all (see
    // ashby.ts/greenhouse.ts/lever.ts/recruitee.ts/workable.ts) -- it is
    // structurally incapable of reacting to an AbortSignal, cooperating or
    // not, because it is never even HANDED one. Its promise never settles
    // on its own, so the ONLY way this test's run can ever finish well
    // under `BUDGET_MS` is run.ts itself giving up on waiting for it --
    // never lever "cooperating" (impossible by construction) and never
    // lever's own per-source timeout (BUDGET_MS is deliberately the app's
    // real production default, used verbatim so this proves the fix at
    // the budget actually used in production, not a shrunk test-only one).
    const lever = new FakeSource("lever", () => new Promise(() => {}));

    const BUDGET_MS = DEFAULT_SOURCE_TIMEOUT_MS;
    const started = Date.now();
    const failure = await runJobSearch(user.id, {
      sources: { greenhouse, lever },
      sourceTimeoutMs: BUDGET_MS,
    }).catch((e) => e);
    const elapsed = Date.now() - started;

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/driver-level failure/);

    // What was actually RECORDED for lever, not just that SOME error
    // happened in under 15s: genuinely abandoned without ever having
    // spoken for itself (impossible by construction -- its promise never
    // settles), so it is the generic sibling-abort message, with zero
    // jobs, not lever's own (nonexistent) partialFailure report.
    const runs = await pool.query<{ id: string }>("SELECT id FROM search_runs WHERE user_id = $1", [
      user.id,
    ]);
    expect(runs.rows).toHaveLength(1);
    const run = await findSearchRun(runs.rows[0].id);
    expect(run?.sourceResults.lever).toEqual({
      foundCount: 0,
      matchedCount: 0,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: "stopped early: a sibling source's pipeline hit a run-level error",
    });

    // Nowhere near lever's full 180s budget: before this ticket, a
    // non-cooperating adapter's fetchFromSource call could only ever
    // return via its OWN timeout, so this would have taken ~BUDGET_MS (and
    // this test's own 20s vitest timeout below would have failed outright
    // trying to prove it). After this ticket, it returns within one grace
    // period (MAX_ABORT_GRACE_MS, capped at 5s) of the run-level abort --
    // this function's own "stop waiting, reuse the abandon mechanism"
    // design, not a cancelled network call (lever's hung promise is simply
    // never awaited again; see fetchFromSource's own doc comment on that
    // tradeoff). 15s leaves generous headroom above that 5s cap for CI
    // jitter while remaining a small fraction of the 180s budget it is
    // genuinely no longer waiting out.
    expect(elapsed).toBeLessThan(15_000);
  }, 20_000);

  it("ticket 79ac115 regression: a COOPERATING sibling that answers within the grace window gets to report its OWN partialFailure message, not the generic run-abort one", async () => {
    // Opus review of this ticket's first (uncommitted) attempt: the new
    // `runAborted` race arm is a plain synchronous event listener, so it
    // ALWAYS wins the first race against `settled` -- even for a
    // cooperating adapter (USAJOBS/SmartRecruiters/Rippling) that is about
    // to resolve on the very same tick, because `settled` needs the
    // adapter's own promise chain to unwind through at least one more
    // microtask than a synchronous listener does. Before this fix, landing
    // in the `runAbortedEarly` branch via `runAborted` unconditionally
    // meant the GENERIC "stopped early: a sibling source's pipeline hit a
    // run-level error" message, even once the second race (`settled` vs.
    // `after(grace)`) showed the adapter itself had answered with its OWN
    // partialFailure -- overwriting a cooperating adapter's specific,
    // already-reviewed report (77d1205) with a less informative one. This
    // test proves the fix: the adapter's own message wins.
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });

    // Same non-posting-data, row-preserving trigger as the lever test
    // above (not user deletion -- see that test's comment for why).
    const explodingCompany = {
      toPostgres() {
        throw new Error("driver-level failure");
      },
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: explodingCompany as unknown as string,
      }),
    ]);

    // usajobs: a COOPERATING adapter, shaped exactly like the 77d1205
    // test's own usajobs fake above -- it reacts to the combined signal's
    // "abort" event by resolving right away with its OWN partialFailure,
    // well within the grace window, rather than never answering at all
    // (lever's shape, above). This is the one difference from the lever
    // test that this test exists to exercise.
    const usajobs: JobSource = {
      dataSource: "usajobs",
      search: (_criteria, options) =>
        new Promise((resolve) => {
          options?.signal?.addEventListener("abort", () =>
            resolve({
              jobs: [],
              skipped: [],
              skipRate: 0,
              partialFailure: new Error("usajobs stopped early, 0 results kept"),
            }),
          );
        }),
    };

    const failure = await runJobSearch(user.id, {
      sources: { greenhouse, usajobs },
    }).catch((e) => e);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/driver-level failure/);

    const runs = await pool.query<{ id: string }>("SELECT id FROM search_runs WHERE user_id = $1", [
      user.id,
    ]);
    expect(runs.rows).toHaveLength(1);
    const run = await findSearchRun(runs.rows[0].id);
    // The SPECIFIC message usajobs itself reported, not the generic
    // sibling-abort one -- this is the regression this test guards.
    expect(run?.sourceResults.usajobs).toEqual({
      foundCount: 0,
      matchedCount: 0,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: "usajobs stopped early, 0 results kept",
    });
  });

  it("ticket 79ac115 second opus review: a COOPERATING sibling that REJECTS (throws) within the grace window gets to report its OWN rejection message, not the generic run-abort one", async () => {
    // Second opus review of 7922d03 (the fix for the regression test just
    // above): that fix made `outcome === "done"` (the adapter's own
    // promise RESOLVED within the grace window) defer to the adapter's own
    // message, but treated `outcome !== "done"` as "never responded at
    // all" -- lumping a REJECTION in with a true non-response. A rejection
    // is just as much an answer as a resolution is. This is not
    // hypothetical: the real USAJOBS adapter (apps/api/src/sources/
    // usajobs.ts, `if (pagesFetched === 0) throw failure;`) does exactly
    // this -- throws a SearchAbortedError when its signal is aborted
    // before its first page completes, which is the common case when a
    // SIBLING's run-level abort fires early. This test proves the fix:
    // the rejecting adapter's own message wins over the generic one.
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });

    // Same non-posting-data, row-preserving trigger as the two tests
    // above (not user deletion -- see the first of those for why).
    const explodingCompany = {
      toPostgres() {
        throw new Error("driver-level failure");
      },
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: explodingCompany as unknown as string,
      }),
    ]);

    // usajobs: a COOPERATING adapter that reacts to the combined signal's
    // "abort" event by REJECTING (not resolving) right away, well within
    // the grace window -- the real USAJOBS adapter's actual shape when
    // `pagesFetched === 0` at abort time, unlike the regression test
    // above (which exercises its OTHER branch: resolving with a
    // partialFailure once at least one page has already landed).
    const usajobs: JobSource = {
      dataSource: "usajobs",
      search: (_criteria, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new Error("USAJOBS search stopped by the caller after 0 page(s)")),
          );
        }),
    };

    const failure = await runJobSearch(user.id, {
      sources: { greenhouse, usajobs },
    }).catch((e) => e);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/driver-level failure/);

    const runs = await pool.query<{ id: string }>("SELECT id FROM search_runs WHERE user_id = $1", [
      user.id,
    ]);
    expect(runs.rows).toHaveLength(1);
    const run = await findSearchRun(runs.rows[0].id);
    // The SPECIFIC rejection message usajobs itself reported, not the
    // generic sibling-abort one -- this is the regression this test
    // guards against.
    expect(run?.sourceResults.usajobs).toEqual({
      foundCount: 0,
      matchedCount: 0,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: "USAJOBS search stopped by the caller after 0 page(s)",
    });
  });

  it("ticket 79ac115 second opus review: a COOPERATING sibling that resolves CLEANLY (no partialFailure) within the grace window records error: null, not the generic run-abort one", async () => {
    // The reviewer verified this case already works correctly today (via
    // a manual probe) but noted nothing in the test suite actually guards
    // it: `outcome === "done"` with no `partialFailure` falls through to
    // `return { jobs, error: null }` in the `runAbortedEarly` branch, same
    // as a genuine success. This test adds that missing coverage.
    const user = await userWithPreferences({ dataSources: ["greenhouse", "usajobs"] });

    const explodingCompany = {
      toPostgres() {
        throw new Error("driver-level failure");
      },
    };
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: explodingCompany as unknown as string,
      }),
    ]);

    // usajobs: a COOPERATING adapter that reacts to the combined signal's
    // "abort" event by resolving CLEANLY -- no `partialFailure` key at
    // all, same shape a genuinely successful call would have -- well
    // within the grace window.
    const usajobs: JobSource = {
      dataSource: "usajobs",
      search: (_criteria, options) =>
        new Promise((resolve) => {
          options?.signal?.addEventListener("abort", () =>
            resolve({ jobs: [], skipped: [], skipRate: 0 }),
          );
        }),
    };

    const failure = await runJobSearch(user.id, {
      sources: { greenhouse, usajobs },
    }).catch((e) => e);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/driver-level failure/);

    const runs = await pool.query<{ id: string }>("SELECT id FROM search_runs WHERE user_id = $1", [
      user.id,
    ]);
    expect(runs.rows).toHaveLength(1);
    const run = await findSearchRun(runs.rows[0].id);
    // A clean success, exactly as if the run-abort race arm had never
    // preempted `settled` -- not the generic sibling-abort message.
    expect(run?.sourceResults.usajobs).toEqual({
      foundCount: 0,
      matchedCount: 0,
      newCount: 0,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
  });
});

// --------------------------------------------------------------------------
// Ticket e0a549a: each source's adapter is called exactly ONCE per run with
// every saved title phrase, instead of once per phrase. The counts below are
// actual invocations of search() (FakeSource.calls, or a counting wrapper
// around a real adapter), not inferred from results.
// --------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: fixture JSON is whatever the real captured response contains.
function sourceFixture(name: string): any {
  const path = fileURLToPath(new URL(`./sources/__fixtures__/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf-8"));
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Wraps a real adapter, counting search() calls and recording criteria. */
class CountingSource implements JobSource {
  readonly calls: SearchCriteria[] = [];
  readonly dataSource: NormalizedJob["dataSource"];
  constructor(private readonly inner: JobSource) {
    this.dataSource = inner.dataSource;
  }
  search(criteria: SearchCriteria, options?: SearchOptions): Promise<SourceSearchResult> {
    this.calls.push(criteria);
    return this.inner.search(criteria, options);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One application_resume_scores row, read raw (ticket 2b94cb8 moved these
 * six values off `applications` and into their own table, keyed by
 * (application_id, resume_id)).
 */
interface ScoringRow {
  resume_id: string;
  match_score: number;
  rationale: string;
  level_fit: string;
  level_fit_note: string;
  strengths: unknown;
  gaps: unknown;
}

/**
 * This application's stored score, or NULL when it has none.
 *
 * "Not scored" is now the ABSENCE OF A ROW, not a row of six nulls -- the
 * table's columns are all NOT NULL (see the
 * create-application-resume-scores migration). So every assertion below
 * that used to read `{ match_score: null, ... }` reads `toBeNull()`
 * instead, and it is a STRONGER check: a row of nulls could not even be
 * written now, whereas before this ticket "all six null" was
 * indistinguishable from "saveJobScore wrote nulls over nulls".
 *
 * This also retires the dedicated "writes a TRUE SQL NULL for
 * strengths/gaps, not a stored jsonb null" test (adversarial review
 * finding on bde55f3): the hazard it guarded -- `JSON.stringify(null)`
 * producing the string "null", stored as a real jsonb null that
 * `strengths IS NULL` does not match -- cannot occur against NOT NULL
 * columns that saveJobScore only ever writes real arrays into. The
 * "UNSCORED stores nothing at all" test below is its replacement.
 *
 * Asserts there is at most one row: every test that uses THIS helper
 * passes exactly one (scorer, resume) pair, so more than one row would
 * mean scores are accumulating per scoring attempt instead of being
 * upserted per pair. The fan-out tests further down deliberately expect
 * several rows per application and read them through
 * scoreRowsByResumeFor instead.
 */
async function scoringColumnsFor(applicationId: string): Promise<ScoringRow | null> {
  const result = await pool.query<ScoringRow>(
    `SELECT resume_id, match_score, rationale, level_fit, level_fit_note, strengths, gaps
     FROM application_resume_scores WHERE application_id = $1`,
    [applicationId],
  );
  expect(result.rows.length).toBeLessThanOrEqual(1);
  return result.rows[0] ?? null;
}

/**
 * A linked resume for `userId`, returning its id -- what a score is keyed
 * by. Scoring is not even dispatched without one (JobSearchDeps.scoring),
 * so every scoring test needs this.
 */
let resumeCounter = 0;
async function linkedResumeFor(userId: string): Promise<string> {
  resumeCounter++;
  const correlationTokenHash = `search-run-resume-${resumeCounter}-${userId}`;
  const resume = await createAnonymousResumeUpload({
    correlationTokenHash,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("%PDF-1.4 search-run test resume"),
  });
  expect(await linkResumeToUser(correlationTokenHash, userId)).toBe(true);
  return resume.id;
}

describe("match-scoring trigger (ticket bde55f3, epic 9e55f38)", () => {
  it("a new application has NO score row at all when scoring is not configured (no `scoring` in deps)", async () => {
    const user = await userWithPreferences();
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-1",
      }),
    ]);

    // No `scoring` in deps -- nothing is dispatched at all (ticket
    // 2b94cb8: with no resume there is no pair to store a score under, so
    // calling a scorer could only spend an API call and discard the
    // answer).
    const outcome = await runJobSearch(user.id, { sources: { greenhouse } });
    expect(outcome.newApplicationIds).toHaveLength(1);

    expect(await scoringColumnsFor(outcome.newApplicationIds[0])).toBeNull();
  });

  it("stores NOTHING when scoreJob resolves with UNSCORED -- 'not scored' is the absence of a row (ticket 2b94cb8)", async () => {
    // Replaces bde55f3's "writes a TRUE SQL NULL for strengths/gaps, not a
    // stored jsonb null" test, whose hazard no longer exists: the score
    // columns are NOT NULL and saveJobScore only ever writes real arrays
    // into them (see scoringColumnsFor's own comment). What needs proving
    // now is the opposite shape -- that an all-null ScoredJobFields (what
    // disabledScoreJob, and a real scorer that gave up, both resolve with)
    // leaves no row behind rather than inserting a meaningless one.
    //
    // RACE-PROOFING, same technique and same reason as the test it
    // replaces: "no row exists" is also true BEFORE scoring runs at all,
    // so simply checking it right after the run would pass whether or not
    // saveJobScore was ever reached. A sentinel row is written first,
    // while scoreJob's promise is provably still pending, and the
    // assertion is that the sentinel SURVIVES -- which can only be true if
    // saveJobScore ran and deliberately wrote nothing. (A version of
    // saveJobScore that upserted a row of nulls would have failed its NOT
    // NULL columns, and one that upserted zeros would have replaced the
    // sentinel: both fail here.)
    const user = await userWithPreferences();
    const resumeId = await linkedResumeFor(user.id);
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Software Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-sql-null",
      }),
    ]);

    let releaseScore: (() => void) | undefined;
    const scoreJob: ScoreJobFn = () =>
      new Promise((resolve) => {
        releaseScore = () => resolve(UNSCORED);
      });

    const dispatched: Array<Promise<void>> = [];
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [{ scoreJob, resumeId }],
      onScoringDispatched: (task) => dispatched.push(task),
    });
    const applicationId = outcome.newApplicationIds[0];
    expect(dispatched).toHaveLength(1);

    await pool.query(
      `INSERT INTO application_resume_scores
         (application_id, resume_id, match_score, component_scores, rationale, level_fit, level_fit_note, strengths, gaps)
       VALUES ($1, $2, 7, '{"skillsMatch":7,"experienceDepth":7,"domainFit":7,"keywordCoverage":7}'::jsonb, 'sentinel', 'well_matched', '', '["sentinel"]'::jsonb, '[]'::jsonb)`,
      [applicationId, resumeId],
    );

    releaseScore?.();
    await dispatched[0];

    expect(await scoringColumnsFor(applicationId)).toMatchObject({
      match_score: 7,
      rationale: "sentinel",
    });
  });

  it("dispatches a scoring task for every newly created application, using the NormalizedJob already in memory -- not re-fetched", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Backend Engineer",
        company: "Acme",
        description: "Build APIs.",
        jobUrl: "https://gh.example/scoring-2a",
      }),
      posting("greenhouse", {
        title: "Frontend Engineer",
        company: "Acme",
        description: "Build UIs.",
        jobUrl: "https://gh.example/scoring-2b",
      }),
    ]);

    // ScorableJob, not NormalizedJob: a ScoreJobFn is handed only the
    // fields the scoring prompt reads (ticket 50c8135). The assertions
    // below are about title/description/company/location, all of which
    // are in that set.
    const scoredJobs: ScorableJob[] = [];
    const scoreJob: ScoreJobFn = async (job) => {
      scoredJobs.push(job);
      return UNSCORED;
    };

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [{ scoreJob, resumeId: await linkedResumeFor(user.id) }],
    });
    expect(outcome.newApplicationIds).toHaveLength(2);

    // Dispatched for every new application -- fire-and-forget, so give its
    // microtasks a turn before counting.
    await vi.waitFor(() => expect(scoredJobs).toHaveLength(2));
    expect(scoredJobs.map((job) => job.title).sort()).toEqual([
      "Backend Engineer",
      "Frontend Engineer",
    ]);
    // The posting already in memory, not a re-fetched one: the
    // description this run scores against is the one the adapter just
    // returned, with no second read of any kind between the two. (Since
    // ticket 50c8135 the same text is ALSO persisted, in
    // application_postings, so that a pair missed here can be re-scored
    // later -- but `applications` itself still has no description column,
    // and this path does not read the snapshot back.)
    expect(scoredJobs.map((job) => job.description).sort()).toEqual(["Build APIs.", "Build UIs."]);
  });

  it("persists whatever scoreJob resolves with, once its detached task settles", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Staff Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-3",
      }),
    ]);

    const scored: ScoredJobFields = {
      matchScore: 82,
      components: {
        skillsMatch: 82,
        experienceDepth: 82,
        domainFit: 82,
        keywordCoverage: 82,
      },
      rationale: "Strong backend overlap; leveling is a stretch.",
      levelFit: "underqualified",
      levelFitNote: "This posting is written for more years than the resume shows.",
      strengths: ["Node.js", "Postgres"],
      gaps: ["Kubernetes"],
    };
    const scoreJob: ScoreJobFn = async () => scored;

    const resumeId = await linkedResumeFor(user.id);
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [{ scoreJob, resumeId }],
    });
    const applicationId = outcome.newApplicationIds[0];

    await vi.waitFor(async () => {
      expect(await scoringColumnsFor(applicationId)).toEqual({
        resume_id: resumeId,
        match_score: 82,
        rationale: "Strong backend overlap; leveling is a stretch.",
        level_fit: "underqualified",
        level_fit_note: "This posting is written for more years than the resume shows.",
        strengths: ["Node.js", "Postgres"],
        gaps: ["Kubernetes"],
      });
    });
  });

  it("a scoreJob that rejects leaves the application's scoring columns null, and never rejects/throws out of runJobSearch", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Data Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-4",
      }),
    ]);
    const scoreJob: ScoreJobFn = async () => {
      throw new Error("simulated scorer outage");
    };

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [{ scoreJob, resumeId: await linkedResumeFor(user.id) }],
    });
    const applicationId = outcome.newApplicationIds[0];

    // Give the detached, rejecting task a turn to settle (and to prove it
    // does NOT surface as an unhandled rejection that would fail this
    // test/process).
    await sleep(20);
    expect(await scoringColumnsFor(applicationId)).toBeNull();
  });

  it("one application's scoreJob rejecting does not block or affect a sibling application's own scoring, in the same run (non-blocking review follow-up, bde55f3)", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Failing Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-sibling-fail",
      }),
      posting("greenhouse", {
        title: "Succeeding Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-sibling-ok",
      }),
    ]);

    const succeeded: ScoredJobFields = {
      matchScore: 91,
      components: {
        skillsMatch: 91,
        experienceDepth: 91,
        domainFit: 91,
        keywordCoverage: 91,
      },
      rationale: "Great overlap.",
      levelFit: "well_matched",
      levelFitNote: "",
      strengths: ["TypeScript"],
      gaps: [],
    };
    // Each application gets ITS OWN dispatchScoring call (src/search/
    // run.ts) -- this scoreJob behaves differently per job, to prove one
    // call's rejection cannot reach into the other's.
    const scoreJob: ScoreJobFn = async (job) => {
      if (job.title === "Failing Engineer") {
        throw new Error("simulated scorer outage for this one posting");
      }
      return succeeded;
    };

    const resumeId = await linkedResumeFor(user.id);
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [{ scoreJob, resumeId }],
    });
    expect(outcome.newApplicationIds).toHaveLength(2);

    const rows = await pool.query<{ id: string; role: string }>(
      "SELECT id, role FROM applications WHERE id = ANY($1)",
      [outcome.newApplicationIds],
    );
    const failingId = rows.rows.find((row) => row.role === "Failing Engineer")?.id;
    const succeedingId = rows.rows.find((row) => row.role === "Succeeding Engineer")?.id;
    expect(failingId).toBeDefined();
    expect(succeedingId).toBeDefined();

    // The succeeding sibling's score lands, completely unaffected by the
    // other one's rejection...
    await vi.waitFor(async () => {
      expect(await scoringColumnsFor(succeedingId as string)).toEqual({
        resume_id: resumeId,
        match_score: 91,
        rationale: "Great overlap.",
        level_fit: "well_matched",
        level_fit_note: "",
        strengths: ["TypeScript"],
        gaps: [],
      });
    });
    // ...and the failing one simply has no score row, same as the
    // single-application rejection case above -- not left in some
    // different, partially-written state by virtue of a sibling existing.
    expect(await scoringColumnsFor(failingId as string)).toBeNull();
  });

  it("the search response never waits on scoring: runJobSearch resolves while scoreJob's promise is still pending", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Platform Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-5",
      }),
    ]);

    let releaseScore: (() => void) | undefined;
    const scoreJob: ScoreJobFn = () =>
      new Promise((resolve) => {
        releaseScore = () => resolve(UNSCORED);
      });

    // If runJobSearch (or anything it awaits) ever awaited scoreJob's
    // result directly, this would hang until the test's own timeout --
    // releaseScore is deliberately never called before this await.
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [{ scoreJob, resumeId: await linkedResumeFor(user.id) }],
    });

    expect(outcome.newApplicationIds).toHaveLength(1);
    expect(releaseScore).toBeDefined();

    // Clean up the still-pending promise so it cannot leak into another test.
    releaseScore?.();
  });

  it("ticket ecb327a: onScoringDispatched is handed a promise that settles only once dispatchScoring's OWN write has actually landed -- not merely once scoreJob itself answers", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Platform Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/scoring-dispatch-1",
      }),
    ]);

    // Same controllable-promise technique as the "never waits on scoring"
    // test above, but used here to prove the OPPOSITE property: that the
    // promise handed to onScoringDispatched does NOT settle just because
    // scoreJob has -- it must also wait for saveJobScore's own write.
    let releaseScore: (() => void) | undefined;
    const scored: ScoredJobFields = {
      matchScore: 61,
      components: {
        skillsMatch: 61,
        experienceDepth: 61,
        domainFit: 61,
        keywordCoverage: 61,
      },
      rationale: "Reasonable overlap.",
      levelFit: "well_matched",
      levelFitNote: "",
      strengths: ["Node.js"],
      gaps: [],
    };
    const scoreJob: ScoreJobFn = () =>
      new Promise((resolve) => {
        releaseScore = () => resolve(scored);
      });

    const dispatched: Array<Promise<void>> = [];
    const resumeId = await linkedResumeFor(user.id);
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [{ scoreJob, resumeId }],
      onScoringDispatched: (task) => dispatched.push(task),
    });

    expect(dispatched).toHaveLength(1);
    const applicationId = outcome.newApplicationIds[0];
    let settled = false;
    dispatched[0]?.then(() => {
      settled = true;
    });

    // scoreJob is still provably unresolved (releaseScore not called yet),
    // so the dispatched task must not have settled either, and nothing is
    // written yet.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect(await scoringColumnsFor(applicationId)).toBeNull();

    releaseScore?.();

    // NOW it settles -- and by the time it does, the write is already
    // visible. This is the exact property src/search/scheduler.ts's
    // onClose hook relies on to safely stop waiting the moment every
    // dispatched promise has settled (ticket ecb327a): if this promise
    // could settle BEFORE the write landed, draining it would not be
    // enough to protect the write from a shutdown racing right behind it.
    await vi.waitFor(() => {
      expect(settled).toBe(true);
    });
    expect(await scoringColumnsFor(applicationId)).toEqual({
      resume_id: resumeId,
      match_score: 61,
      rationale: "Reasonable overlap.",
      level_fit: "well_matched",
      level_fit_note: "",
      strengths: ["Node.js"],
      gaps: [],
    });
  });
});

// --------------------------------------------------------------------------
// THE FAN-OUT (epic 2876bb5 child D, ticket de908d2): JobSearchDeps.scoring
// is a LIST of (scorer, resume) pairs, and every newly created application
// is scored against every entry in it. These tests drive runJobSearch
// directly with hand-built pairs -- WHICH resumes end up in that list (the
// user's checked set, capped at 3) is buildScoringTargets' job and is
// tested through the real scheduler in test/search-scheduler.test.ts.
// --------------------------------------------------------------------------

/** Every stored score row for an application, keyed by resume id -- the
 * fan-out's unit of output, where scoringColumnsFor above (deliberately)
 * asserts there is at most one row. */
async function scoreRowsByResumeFor(applicationId: string): Promise<Map<string, ScoringRow>> {
  const result = await pool.query<ScoringRow>(
    `SELECT resume_id, match_score, rationale, level_fit, level_fit_note, strengths, gaps
     FROM application_resume_scores WHERE application_id = $1`,
    [applicationId],
  );
  return new Map(result.rows.map((row) => [row.resume_id, row]));
}

function scoreWith(matchScore: number, rationale: string): ScoredJobFields {
  return {
    matchScore,
    // Four equal components derive to exactly that component (the weights
    // sum to 100), so a fixture built this way has a breakdown that agrees
    // with the total it asserts -- see deriveMatchScore in packages/shared.
    components: {
      skillsMatch: matchScore,
      experienceDepth: matchScore,
      domainFit: matchScore,
      keywordCoverage: matchScore,
    },
    rationale,
    levelFit: "well_matched",
    levelFitNote: "",
    strengths: ["TypeScript"],
    gaps: [],
  };
}

describe("match-scoring fan-out over the checked resumes (epic 2876bb5 child D)", () => {
  it("writes ONE row per (application, resume) pair: 2 new applications x 3 checked resumes = 6 rows, each under its own resume", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const resumeIds = [
      await linkedResumeFor(user.id),
      await linkedResumeFor(user.id),
      await linkedResumeFor(user.id),
    ];
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Backend Engineer",
        company: "Acme",
        description: "Build APIs.",
        jobUrl: "https://gh.example/fanout-a",
      }),
      posting("greenhouse", {
        title: "Frontend Engineer",
        company: "Acme",
        description: "Build UIs.",
        jobUrl: "https://gh.example/fanout-b",
      }),
    ]);

    // One scorer per resume, each answering with a score that NAMES its own
    // resume -- so a crossed wire (resume 1's scorer's answer stored under
    // resume 2) fails here rather than looking like a success.
    // Title is `string | null` on ScorableJob as of b42b56b -- see
    // test/missing-scores.test.ts's note on the same widening. This is the
    // search path, so every value collected here is in fact a real title.
    const scoredJobsByResume = new Map<string, Array<string | null>>();
    const dispatched: Array<Promise<void>> = [];
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: resumeIds.map((resumeId, index) => ({
        resumeId,
        scoreJob: async (job: ScorableJob) => {
          const seen = scoredJobsByResume.get(resumeId) ?? [];
          seen.push(job.title);
          scoredJobsByResume.set(resumeId, seen);
          return scoreWith(10 + index, `scored against resume ${index}`);
        },
      })),
      onScoringDispatched: (task) => dispatched.push(task),
    });

    expect(outcome.newApplicationIds).toHaveLength(2);
    // One dispatched task per PAIR, not per application -- what makes the
    // shutdown drain in src/search/scheduler.ts able to wait for all three
    // of an application's resumes rather than just the first.
    expect(dispatched).toHaveLength(6);
    await Promise.all(dispatched);

    for (const applicationId of outcome.newApplicationIds) {
      const rows = await scoreRowsByResumeFor(applicationId);
      expect([...rows.keys()].sort()).toEqual([...resumeIds].sort());
      resumeIds.forEach((resumeId, index) => {
        expect(rows.get(resumeId)).toMatchObject({
          match_score: 10 + index,
          rationale: `scored against resume ${index}`,
        });
      });
    }

    // Every resume saw every job -- 3 x 2 = 6 scoring calls, no resume
    // skipped and none scored twice.
    for (const resumeId of resumeIds) {
      expect((scoredJobsByResume.get(resumeId) ?? []).sort()).toEqual([
        "Backend Engineer",
        "Frontend Engineer",
      ]);
    }
  });

  it("ZERO checked resumes (an EMPTY list, not an absent one) dispatches nothing, calls no scorer, writes no row, and does not fail the run", async () => {
    // The state every brand-new user is in before the OAuth callback links
    // and auto-checks their first resume (ticket 2d37e3f), and the state
    // any user who unchecks everything in preferences returns to. A real,
    // configured production scorer still exists in that case -- what is
    // empty is the resume list -- so "no scoring" has to come out of the
    // list being empty, not out of `scoring` being undefined.
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Platform Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/fanout-none",
      }),
    ]);

    const dispatched: Array<Promise<void>> = [];
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [],
      onScoringDispatched: (task) => dispatched.push(task),
    });

    expect(outcome.newApplicationIds).toHaveLength(1);
    expect(outcome.sources.greenhouse).toMatchObject({ newCount: 1, failedCount: 0 });
    expect(dispatched).toHaveLength(0);
    // Not merely "no rows yet": nothing was ever dispatched above, so there
    // is no pending write that could still arrive.
    expect(await scoreRowsByResumeFor(outcome.newApplicationIds[0])).toEqual(new Map());
  });

  it("one resume's scorer failing costs exactly that pair: the other two resumes' rows land, and the missing row IS how a partially scored application is represented", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const goodResumeA = await linkedResumeFor(user.id);
    const failingResume = await linkedResumeFor(user.id);
    const goodResumeB = await linkedResumeFor(user.id);
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Staff Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/fanout-partial",
      }),
    ]);

    const dispatched: Array<Promise<void>> = [];
    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring: [
        { resumeId: goodResumeA, scoreJob: async () => scoreWith(70, "A fits") },
        {
          resumeId: failingResume,
          scoreJob: async () => {
            throw new Error("simulated scorer outage for this resume only");
          },
        },
        { resumeId: goodResumeB, scoreJob: async () => scoreWith(0, "B does not fit at all") },
      ],
      onScoringDispatched: (task) => dispatched.push(task),
    });

    expect(dispatched).toHaveLength(3);
    // All three settle (dispatchScoring never rejects), including the
    // failing one -- a rejection escaping here would be an unhandled
    // rejection in production, where nothing is left to catch it.
    await Promise.all(dispatched);

    const rows = await scoreRowsByResumeFor(outcome.newApplicationIds[0]);
    expect(rows.get(goodResumeA)).toMatchObject({ match_score: 70 });
    // A real 0 is stored as a row, same as any other score -- the
    // null-vs-zero distinction ticket 12f2508 established.
    expect(rows.get(goodResumeB)).toMatchObject({ match_score: 0 });
    expect(rows.has(failingResume)).toBe(false);
    expect(rows.size).toBe(2);
  });

  it("IDEMPOTENT: re-running the same search scores nothing a second time -- no duplicate rows and no second API call, because only NEWLY created applications are dispatched for", async () => {
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const resumeIds = [await linkedResumeFor(user.id), await linkedResumeFor(user.id)];
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", {
        title: "Reliability Engineer",
        company: "Acme",
        jobUrl: "https://gh.example/fanout-idempotent",
      }),
    ]);

    let scoringCalls = 0;
    const scoring = resumeIds.map((resumeId) => ({
      resumeId,
      scoreJob: async () => {
        scoringCalls += 1;
        return scoreWith(55, "first pass");
      },
    }));

    const first: Array<Promise<void>> = [];
    const firstOutcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring,
      onScoringDispatched: (task) => first.push(task),
    });
    await Promise.all(first);
    expect(scoringCalls).toBe(2);
    const applicationId = firstOutcome.newApplicationIds[0];
    expect((await scoreRowsByResumeFor(applicationId)).size).toBe(2);

    // The SAME posting again: the application already exists, so
    // createApplicationFromSearch creates nothing and nothing is
    // dispatched. This is where "no duplicate API spend" actually comes
    // from -- the upsert key only protects the rows.
    const second: Array<Promise<void>> = [];
    const secondOutcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      scoring,
      onScoringDispatched: (task) => second.push(task),
    });
    await Promise.all(second);

    expect(secondOutcome.newApplicationIds).toHaveLength(0);
    expect(second).toHaveLength(0);
    expect(scoringCalls).toBe(2);
    const rows = await pool.query<{ count: string }>(
      "SELECT count(*) FROM application_resume_scores WHERE application_id = $1",
      [applicationId],
    );
    expect(Number(rows.rows[0].count)).toBe(2);
    const stillFirstPass = await scoreRowsByResumeFor(applicationId);
    for (const resumeId of resumeIds) {
      expect(stillFirstPass.get(resumeId)).toMatchObject({ rationale: "first pass" });
    }
  });

  it("re-scoring the SAME pair replaces its row rather than adding one, so a repeated score for a pair cannot duplicate it", async () => {
    // The other half of idempotency: saveJobScore's ON CONFLICT
    // (application_id, resume_id). The row written through the real
    // fan-out dispatch path above is then re-scored the way any future
    // retry/rescore ticket would have to -- a second write for a pair that
    // already has a row -- and the assertion is that the pair still has
    // exactly ONE row, now carrying the newer answer. (Direct
    // saveJobScore upsert semantics are also covered in
    // test/application-resume-scores.test.ts; what is new here is that the
    // row the fan-out itself wrote is the one being replaced.)
    const user = await userWithPreferences({ titleInclude: ["Engineer"] });
    const resumeId = await linkedResumeFor(user.id);
    const applicationId = (
      await runJobSearch(user.id, {
        sources: {
          greenhouse: staticSource("greenhouse", [
            posting("greenhouse", {
              title: "Network Engineer",
              company: "Acme",
              jobUrl: "https://gh.example/fanout-upsert",
            }),
          ]),
        },
        scoring: [{ resumeId, scoreJob: async () => scoreWith(40, "first answer") }],
      })
    ).newApplicationIds[0];

    await vi.waitFor(async () => {
      expect((await scoreRowsByResumeFor(applicationId)).get(resumeId)).toMatchObject({
        match_score: 40,
      });
    });

    // A second, direct dispatch for the same pair -- the shape a retry
    // ticket, or a rescore, would take.
    await saveJobScore(applicationId, resumeId, scoreWith(90, "second answer"));

    const rows = await scoreRowsByResumeFor(applicationId);
    expect(rows.size).toBe(1);
    expect(rows.get(resumeId)).toMatchObject({ match_score: 90, rationale: "second answer" });
  });
});

describe("runJobSearch -- one adapter call per source per run (ticket e0a549a)", () => {
  it("a user with 4 saved title phrases triggers exactly ONE search() call per selected source, carrying all 4 phrases", async () => {
    const phrases = ["Software Engineer", "Technical Writer", "Data Analyst", "Product Designer"];
    const user = await userWithPreferences({
      titleInclude: phrases,
      dataSources: ["greenhouse", "smartrecruiters", "rippling", "usajobs"],
    });
    const greenhouse = staticSource("greenhouse", [
      posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/p1" }),
      posting("greenhouse", { title: "Senior Product Designer", jobUrl: "https://gh.example/p4" }),
      posting("greenhouse", { title: "Account Executive", jobUrl: "https://gh.example/none" }),
    ]);
    const smartrecruiters = staticSource("smartrecruiters", [
      posting("smartrecruiters", { title: "Data Analyst II", jobUrl: "https://sr.example/p3" }),
    ]);
    const rippling = staticSource("rippling", []);
    const usajobs = staticSource("usajobs", [
      posting("usajobs", { title: "Technical Writer", jobUrl: "https://usa.example/p2" }),
    ]);

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse, smartrecruiters, rippling, usajobs },
    });

    for (const source of [greenhouse, smartrecruiters, rippling, usajobs]) {
      expect(source.calls).toEqual([{ keywords: phrases }]);
    }
    // The local filter still decides, against every phrase, in one pass.
    expect(outcome.sources.greenhouse).toMatchObject({ foundCount: 3, matchedCount: 2 });
    expect(outcome.sources.smartrecruiters).toMatchObject({ foundCount: 1, matchedCount: 1 });
    expect(outcome.sources.usajobs).toMatchObject({ foundCount: 1, matchedCount: 1 });
    expect(outcome.newApplicationCount).toBe(4);
  });

  it("a full-fetch source whose ONE call costs a fixed time regardless of phrase count finishes inside a budget that one-call-per-phrase would have blown", async () => {
    // A SmartRecruiters/Rippling-shaped fake: every call fetches the whole
    // board (a fixed cost, whatever the keywords) and returns all of it.
    const COST_MS = 150;
    const BUDGET_MS = 400;
    const phrases = ["Software Engineer", "Technical Writer", "Data Analyst", "Designer", "SRE"];
    // The premise: the old engine's sequential per-phrase calls would have
    // needed 5 x 150 = 750ms against a 400ms budget, timing out after the
    // 2nd phrase and never searching phrases 3-5.
    expect(COST_MS * phrases.length).toBeGreaterThan(BUDGET_MS);
    expect(COST_MS).toBeLessThan(BUDGET_MS);

    const user = await userWithPreferences({
      titleInclude: phrases,
      dataSources: ["smartrecruiters"],
    });
    const board = phrases.map((phrase, i) =>
      posting("smartrecruiters", {
        title: `Senior ${phrase}`,
        jobUrl: `https://sr.example/budget/${i}`,
      }),
    );
    const smartrecruiters = new FakeSource("smartrecruiters", async () => {
      await sleep(COST_MS);
      return result(board);
    });

    const outcome = await runJobSearch(user.id, {
      sources: { smartrecruiters },
      sourceTimeoutMs: BUDGET_MS,
    });

    expect(smartrecruiters.calls).toHaveLength(1);
    expect(outcome.sources.smartrecruiters).toEqual({
      foundCount: 5,
      // Including the postings for phrases 3-5, which the old per-phrase
      // loop would never have reached.
      matchedCount: 5,
      newCount: 5,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
  });

  it("the REAL SmartRecruitersSource does one detail fan-out for all phrases and finishes inside a budget that a fan-out per phrase would have blown", async () => {
    const page1 = sourceFixture("smartrecruiters-real-response-bosch-postings-page1.json");
    const details: Record<string, unknown> = {};
    for (const name of [
      "ai-research-scientist",
      "communications-assistant",
      "contract",
      "parttime-hybrid",
      "remote",
    ]) {
      const detail = sourceFixture(`smartrecruiters-real-response-bosch-detail-${name}.json`);
      details[detail.id] = detail;
    }
    const DETAIL_MS = 40;
    const BUDGET_MS = 600;
    const postingCount = page1.content.length; // 5
    const phrases = [
      "Research Scientist",
      "Communications Assistant",
      "Project Coordinator",
      "Customer Care Agent",
    ];
    // Premise: at detailConcurrency 1, one full fan-out is >= 5 x 40 = 200ms,
    // so four (the old engine, one per phrase) is >= 800ms > 600ms.
    expect(DETAIL_MS * postingCount * phrases.length).toBeGreaterThan(BUDGET_MS);

    let listRequests = 0;
    let detailRequests = 0;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof URL ? input : new URL(String(input));
      const detailMatch = /\/postings\/([^/?]+)$/.exec(url.pathname);
      if (detailMatch) {
        detailRequests += 1;
        await sleep(DETAIL_MS);
        return jsonResponse(details[detailMatch[1] as string]);
      }
      listRequests += 1;
      return jsonResponse({ ...page1, totalFound: postingCount });
    }) as typeof fetch;
    const smartrecruiters = new CountingSource(
      new SmartRecruitersSource({ companies: ["BoschGroup"], fetchImpl, detailConcurrency: 1 }),
    );
    const user = await userWithPreferences({
      titleInclude: phrases,
      dataSources: ["smartrecruiters"],
    });

    const outcome = await runJobSearch(user.id, {
      sources: { smartrecruiters },
      sourceTimeoutMs: BUDGET_MS,
    });

    expect(smartrecruiters.calls).toEqual([{ keywords: phrases }]);
    expect(listRequests).toBe(1);
    expect(detailRequests).toBe(postingCount);
    expect(outcome.sources.smartrecruiters.error).toBeNull();
    // Every phrase was searched: each of the four titled postings matched.
    expect(outcome.sources.smartrecruiters.matchedCount).toBe(4);
    expect(outcome.sources.smartrecruiters.newCount).toBe(4);
  });

  it("the REAL UsajobsSource returns correct results for several saved phrases: one engine call, one Keyword search per phrase inside it, merged, and filtered locally", async () => {
    const real = sourceFixture("usajobs-real-response.json");
    const [civilEngineer, engineering] = real.SearchResult.SearchResultItems;
    // A posting USAJOBS' full-text Keyword search returns but whose TITLE
    // matches no saved phrase: fetched, then rejected by the local filter.
    const budgetAnalyst = structuredClone(engineering);
    budgetAnalyst.MatchedObjectId = "999000001";
    budgetAnalyst.MatchedObjectDescriptor.PositionTitle = "Budget Analyst";
    budgetAnalyst.MatchedObjectDescriptor.ApplyURI = ["https://www.usajobs.gov:443/job/999000001"];
    const page = (items: unknown[]) => ({
      SearchResult: { SearchResultCountAll: items.length, SearchResultItems: items },
    });
    const byKeyword: Record<string, unknown[]> = {
      "Civil Engineer": [civilEngineer],
      // Overlaps the first phrase's result: deduplicated, counted once.
      Engineering: [civilEngineer, engineering],
      "Park Ranger": [budgetAnalyst],
    };
    const sent: (string | null)[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const keyword = (input as URL).searchParams.get("Keyword");
      sent.push(keyword);
      return jsonResponse(page(byKeyword[keyword ?? ""] ?? []));
    }) as typeof fetch;
    const usajobs = new CountingSource(
      new UsajobsSource({ apiKey: "k", userAgent: "ua@example.com", fetchImpl }),
    );
    const phrases = ["Civil Engineer", "Engineering", "Park Ranger"];
    const user = await userWithPreferences({ titleInclude: phrases, dataSources: ["usajobs"] });

    const outcome = await runJobSearch(user.id, { sources: { usajobs } });

    expect(usajobs.calls).toEqual([{ keywords: phrases }]);
    expect(sent).toEqual(phrases);
    expect(outcome.sources.usajobs).toEqual({
      foundCount: 3,
      matchedCount: 2,
      newCount: 2,
      failedCount: 0,
      postingErrors: [],
      error: null,
    });
    expect((await applicationsFor(user.id)).map((app) => app.role).sort()).toEqual([
      "Civil Engineer (Structural)",
      "ENGINEERING",
    ]);
  });

  // ------------------------------------------------------------------------
  // Review fix (ticket e0a549a): the source's time budget is shared with the
  // adapter through an AbortSignal, and what it fetched before the budget ran
  // out is KEPT, not discarded.
  // ------------------------------------------------------------------------

  it("fable's scenario through the engine: REAL UsajobsSource, 6 phrases at 100ms each, a budget that runs out during the 4th -> the 3 finished phrases are kept and recorded as a partial failure, and no request is made after the run records the timeout", async () => {
    const REQUEST_MS = 100;
    // Fable's reproduction used a 350ms budget, where the old engine simply
    // gave up at 350ms. The adapter is now told to stop `grace` earlier
    // (abortGraceMs: a tenth of the budget), so 390ms puts that abort at
    // 351ms: in the middle of the 4th request, 50ms clear of the 3rd
    // finishing (300ms) and of the 4th finishing (400ms), so the outcome
    // does not depend on timer jitter. Same shape as fable's: 3 of 6
    // phrases finished, the 4th in flight, when the budget runs out.
    const BUDGET_MS = 390;
    const phrases = [
      "Civil Engineer",
      "Park Ranger",
      "Budget Analyst",
      "Data Scientist",
      "Nurse",
      "Economist",
    ];
    const template = sourceFixture("usajobs-real-response.json").SearchResult.SearchResultItems[0];
    let requests = 0;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests += 1;
      const keyword = (input as URL).searchParams.get("Keyword") ?? "";
      // Like the real fetch: takes its time, and rejects at once on abort.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, REQUEST_MS);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("This operation was aborted", "AbortError"));
        });
      });
      const item = structuredClone(template);
      item.MatchedObjectId = `id-${keyword}`;
      item.MatchedObjectDescriptor.PositionTitle = keyword;
      item.MatchedObjectDescriptor.ApplyURI = [
        `https://www.usajobs.gov/job/${encodeURIComponent(keyword)}`,
      ];
      return jsonResponse({ SearchResult: { SearchResultCountAll: 1, SearchResultItems: [item] } });
    }) as typeof fetch;
    const usajobs = new CountingSource(
      new UsajobsSource({ apiKey: "k", userAgent: "ua@example.com", fetchImpl }),
    );
    const user = await userWithPreferences({ titleInclude: phrases, dataSources: ["usajobs"] });

    const started = Date.now();
    const outcome = await runJobSearch(user.id, {
      sources: { usajobs },
      sourceTimeoutMs: BUDGET_MS,
    });
    const elapsed = Date.now() - started;

    expect(usajobs.calls).toEqual([{ keywords: phrases }]);
    // Before the fix: foundCount 0, matchedCount 0, newCount 0.
    expect(outcome.sources.usajobs).toEqual({
      foundCount: 3,
      matchedCount: 3,
      newCount: 3,
      failedCount: 0,
      postingErrors: [],
      error: `timed out after ${BUDGET_MS}ms (partial results kept)`,
    });
    expect((await applicationsFor(user.id)).map((app) => app.role).sort()).toEqual([
      "Budget Analyst",
      "Civil Engineer",
      "Park Ranger",
    ]);
    // The source still did not take longer than its budget (plus DB work).
    expect(elapsed).toBeLessThan(BUDGET_MS + 1_000);
    // Phrases 1-3 done, phrase 4 in flight and cancelled, 5-6 never asked.
    expect(requests).toBe(4);
    // Before the fix the abandoned call went on requesting phrases 4-6 in
    // the background. Wait long enough for them: nothing more arrives.
    await sleep(3 * REQUEST_MS + 100);
    expect(requests).toBe(4);
  });

  it("engine side, with a fake: an adapter that returns its partial result when aborted has those postings kept and the source marked as timed out", async () => {
    const BUDGET_MS = 200;
    const user = await userWithPreferences({ titleInclude: ["Software Engineer"] });
    let sawSignal: AbortSignal | undefined;
    const greenhouse: JobSource = {
      dataSource: "greenhouse",
      search: (_criteria, options) =>
        new Promise((resolve) => {
          sawSignal = options?.signal;
          // Has fetched something, then is waiting on more when the budget runs out.
          options?.signal?.addEventListener("abort", () =>
            resolve({
              ...result([
                posting("greenhouse", {
                  title: "Software Engineer",
                  jobUrl: "https://gh.example/partial",
                }),
              ]),
              partialFailure: new Error("stopped"),
            }),
          );
        }),
    };

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      sourceTimeoutMs: BUDGET_MS,
    });

    expect(sawSignal).toBeInstanceOf(AbortSignal);
    expect(sawSignal?.aborted).toBe(true);
    expect(outcome.sources.greenhouse).toEqual({
      foundCount: 1,
      matchedCount: 1,
      newCount: 1,
      failedCount: 0,
      postingErrors: [],
      error: `timed out after ${BUDGET_MS}ms (partial results kept)`,
    });
  });

  it("engine side: an adapter that ignores the abort and answers after the budget is still abandoned with nothing kept (a late answer is never merged)", async () => {
    const BUDGET_MS = 100;
    const user = await userWithPreferences({ titleInclude: ["Software Engineer"] });
    const greenhouse = new FakeSource("greenhouse", async () => {
      await sleep(BUDGET_MS + 100);
      return result([
        posting("greenhouse", { title: "Software Engineer", jobUrl: "https://gh.example/late" }),
      ]);
    });

    const outcome = await runJobSearch(user.id, {
      sources: { greenhouse },
      sourceTimeoutMs: BUDGET_MS,
    });

    expect(outcome.sources.greenhouse).toMatchObject({
      foundCount: 0,
      newCount: 0,
      error: `timed out after ${BUDGET_MS}ms`,
    });
    await sleep(150);
    expect(await applicationsFor(user.id)).toHaveLength(0);
  });

  it("engine side: a source's signal is not aborted when it finishes inside its budget", async () => {
    const user = await userWithPreferences();
    let sawSignal: AbortSignal | undefined;
    const lever: JobSource = {
      dataSource: "lever",
      search: async (_criteria, options) => {
        sawSignal = options?.signal;
        return result([]);
      },
    };

    const outcome = await runJobSearch(user.id, { sources: { lever }, sourceTimeoutMs: 1_000 });

    expect(outcome.sources.lever.error).toBeNull();
    expect(sawSignal?.aborted).toBe(false);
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
