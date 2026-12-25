import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { HimalayasSource, createHimalayasSourceFromEnv } from "../../src/sources/himalayas.js";
import {
  AuthFailedError,
  ForbiddenError,
  MalformedResponseError,
  RateLimitedError,
  SearchAbortedError,
  TransientSourceError,
  UnexpectedStatusError,
} from "../../src/sources/types.js";

// ---------------------------------------------------------------------------
// Fixture: a real, live-captured Himalayas response (3 records, chosen —
// 2026-12-25 — to cover a fully salaried posting, a posting with no salary
// disclosed at all on a worldwide/no-location-restriction posting, and an
// hourly-paid Contractor posting). See
// __fixtures__/himalayas-real-response.json. Every test below either uses
// this response directly or derives a variant from a deep clone of one of
// its records with specific fields changed — never a hand-invented shape,
// same discipline as usajobs.test.ts/ashby.test.ts (see those files' own
// top-of-file comments for why a hand-built fixture is the one documented
// way this project has lost real adapter coverage before).
// ---------------------------------------------------------------------------

type HimalayasFixture = {
  // biome-ignore lint/suspicious/noExplicitAny: fixture JSON's shape is whatever the real captured response contains; tests below read specific fields off it directly.
  jobs: any[];
};

function loadFixture(name: string): HimalayasFixture {
  const path = fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf-8")) as HimalayasFixture;
}

const real = loadFixture("himalayas-real-response.json");
if (real.jobs.length !== 3) {
  throw new Error(`expected the real fixture to have 3 items, got ${real.jobs.length}`);
}
const [salariedJob, worldwideJob, contractorJob] = real.jobs;

// biome-ignore lint/suspicious/noExplicitAny: fixture JSON's shape is whatever the real captured response contains.
function cloneItem(item: any): any {
  return structuredClone(item);
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function makeSource(
  fetchImpl: typeof fetch,
  extra: Partial<ConstructorParameters<typeof HimalayasSource>[0]> = {},
) {
  return new HimalayasSource({ fetchImpl, ...extra });
}

describe("HimalayasSource — mapping against a real captured response", () => {
  it("returns a non-empty jobs array for a real response with a 0 skip rate", async () => {
    // Guardrail: if the mapping functions regress in a way that makes
    // every real record unmappable, this fails loudly instead of quietly
    // returning `jobs: []`.
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    const { jobs, skipped, skipRate } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(3);
    expect(skipped).toEqual([]);
    expect(skipRate).toBe(0);
  });

  it("maps every field of a fully salaried real posting onto NormalizedJob", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [cloneItem(salariedJob)] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toEqual({
      externalId: salariedJob.guid,
      dataSource: "himalayas",
      title: "Professional Engineer Civil",
      description: expect.stringContaining("Greenworks Inspections and Engineering"),
      company: "GreenWorks Inspections & Engineering",
      payType: "salary",
      commitment: "full-time",
      locationType: "remote",
      location: "United States",
      // Real minSalary 75000 / maxSalary 90000 / currency USD / salaryPeriod
      // annual on the raw payload — see the fixture.
      salaryRange: { min: 75000, max: 90000, currency: "USD", interval: "annual" },
      // jobUrl MUST be applicationLink verbatim — the ticket's own ToS
      // requirement, pinned here against the real fixture value, which
      // carries ?utm_source=api that `guid` (the externalId above) does
      // NOT — proof this isn't accidentally reading the same field twice.
      jobUrl: salariedJob.applicationLink,
      postedAt: new Date(salariedJob.pubDate * 1000),
      requiredAttribution: { label: "Himalayas", url: "https://himalayas.app" },
    });
    expect(jobs[0]?.jobUrl).not.toBe(jobs[0]?.externalId);
    expect(jobs[0]?.description).not.toMatch(/<[a-z]/i);
  });

  it("maps a posting with NO salary disclosed and an empty locationRestrictions (worldwide) correctly — payType/salaryRange both undefined, location undefined, commitment 'part-time'", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [cloneItem(worldwideJob)] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["manager"] });

    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    expect(job?.payType).toBeUndefined();
    expect(job?.salaryRange).toBeUndefined();
    expect(job?.commitment).toBe("part-time");
    expect(job?.location).toBeUndefined();
    expect(job?.jobUrl).toBe(worldwideJob.applicationLink);
    // Worldwide (no locationRestrictions) still asserts remote, same as a
    // restricted posting -- see the next describe block.
    expect(job?.locationType).toBe("remote");
  });

  it("maps an hourly-paid Contractor posting correctly — payType 'hourly', commitment 'contract', real min/max/currency/interval", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [cloneItem(contractorJob)] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    expect(job?.payType).toBe("hourly");
    expect(job?.commitment).toBe("contract");
    expect(job?.salaryRange).toEqual({ min: 75, max: 95, currency: "USD", interval: "hourly" });
  });

  it("every mapped job carries requiredAttribution naming Himalayas — the credit a future UI still owes (ticket 865a655)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(3);
    for (const job of jobs) {
      expect(job.requiredAttribution).toEqual({ label: "Himalayas", url: "https://himalayas.app" });
    }
  });

  it("locationType is asserted 'remote' for EVERY posting -- Nicole's 2026-12-25 decision, not a per-record reading (see this adapter's top-of-file comment)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(3);
    for (const job of jobs) {
      expect(job.locationType).toBe("remote");
    }
  });

  it("locationType is 'remote' regardless of locationRestrictions -- a posting with real country restrictions and a worldwide posting (empty/absent locationRestrictions) both come back 'remote'", async () => {
    // salariedJob/contractorJob both carry locationRestrictions:
    // ["United States"]; worldwideJob carries []. All three must read
    // "remote" -- locationType is a source-level claim, not derived from
    // locationRestrictions (which stays a separate, real geographic-
    // eligibility signal -- see `location`/`itemMatchesLocation`, both
    // unchanged by this decision).
    expect(Array.isArray(salariedJob.locationRestrictions)).toBe(true);
    expect(salariedJob.locationRestrictions.length).toBeGreaterThan(0);
    expect(worldwideJob.locationRestrictions).toEqual([]);

    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse({ jobs: [salariedJob, worldwideJob] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(2);
    expect(jobs[0]?.locationType).toBe("remote");
    expect(jobs[1]?.locationType).toBe("remote");
  });

  it("produces a stable externalId (guid) across repeated calls", async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(real));
    const source = makeSource(fetchImpl);

    const first = await source.search({ keywords: ["engineer"] });
    const second = await source.search({ keywords: ["engineer"] });

    expect(first.jobs.map((j) => j.externalId)).toEqual(second.jobs.map((j) => j.externalId));
    expect(first.jobs.map((j) => j.externalId)).toEqual([
      salariedJob.guid,
      worldwideJob.guid,
      contractorJob.guid,
    ]);
  });

  it("sends no Authorization header when no API key is configured, and the real Bearer header when one is", async () => {
    // mockImplementation (not mockResolvedValue): a Response body can only
    // be read once, and this test makes two separate search() calls
    // against the same fetchImpl -- each needs its own fresh Response
    // instance, not the same one replayed.
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(real));
    const unkeyed = makeSource(fetchImpl);
    await unkeyed.search({ keywords: ["engineer"] });
    let headers = (fetchImpl.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();

    fetchImpl.mockClear();
    const keyed = makeSource(fetchImpl, { apiKey: "hml_super_secret" });
    await keyed.search({ keywords: ["engineer"] });
    headers = (fetchImpl.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer hml_super_secret");
    const url = fetchImpl.mock.calls[0]?.[0] as URL;
    expect(url.toString()).not.toContain("hml_super_secret");
  });
});

describe("HimalayasSource — THE TRAP: q, never keyword (ticket 865a655)", () => {
  it("sends the phrase via q, not keyword/keywords/query", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [] }));
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["backend"] });

    const url = fetchImpl.mock.calls[0]?.[0] as URL;
    expect(url.searchParams.get("q")).toBe("backend");
    expect(url.searchParams.has("keyword")).toBe(false);
    expect(url.searchParams.has("keywords")).toBe(false);
    expect(url.searchParams.has("query")).toBe(false);
  });

  it("closes the silently-ignored-parameter trap end to end: a stub that answers ?q=backend with ONE relevant job and anything else (no q, or a wrong param name) with the whole unfiltered feed returns only the ONE job — verified live against the real API (see this file's top-of-file comment): ?keyword=backend+engineer 200s with totalCount 125,409, the full unfiltered feed, while ?q=backend 200s with a real, narrow result set", async () => {
    const unfilteredFeed = {
      jobs: [cloneItem(salariedJob), cloneItem(worldwideJob), cloneItem(contractorJob)],
    };
    const filteredResult = { jobs: [cloneItem(contractorJob)] };

    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input as URL;
      return url.searchParams.get("q") === "backend"
        ? jsonResponse(filteredResult)
        : jsonResponse(unfilteredFeed);
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({ keywords: ["backend"] });

    // If this adapter ever regressed to sending `keyword` instead of `q`
    // (exactly what the published prose docs describe, and exactly what
    // does NOT work against the real API), every call above would fall
    // into the "whole feed" branch and this assertion would catch 3 jobs
    // instead of 1 — the same silent wrong-everything failure mode
    // measured live.
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]?.externalId).toBe(contractorJob.guid);
  });
});

describe("HimalayasSource — jobUrl is applicationLink, verbatim (ticket 865a655)", () => {
  it("never constructs jobUrl, even when guid is itself a plausible URL that differs from applicationLink", async () => {
    const item = cloneItem(salariedJob);
    item.guid = "https://himalayas.app/companies/acme/jobs/totally-different-guid-url";
    item.applicationLink =
      "https://himalayas.app/companies/acme/jobs/real-apply-link?utm_source=api";
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [item] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs[0]?.jobUrl).toBe(
      "https://himalayas.app/companies/acme/jobs/real-apply-link?utm_source=api",
    );
    expect(jobs[0]?.externalId).toBe(
      "https://himalayas.app/companies/acme/jobs/totally-different-guid-url",
    );
  });

  it("skips a record with no applicationLink rather than falling back to guid", async () => {
    const item = cloneItem(salariedJob);
    item.applicationLink = undefined;
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [item] }));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toEqual([]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toMatch(/applicationLink/);
  });
});

describe("HimalayasSource — payType/salaryRange are gated on real minSalary/maxSalary numbers, not on salaryPeriod's mere presence", () => {
  it("leaves payType and salaryRange BOTH undefined when minSalary/maxSalary are null, even though salaryPeriod is still set (the schema's own 'defaults to annual for legacy data' trap)", async () => {
    const item = cloneItem(worldwideJob);
    // Real shape, confirmed live: salaryPeriod stays "annual" even with no
    // salary at all — see this file's and himalayas.ts's own comments.
    expect(item.minSalary).toBeNull();
    expect(item.maxSalary).toBeNull();
    expect(item.salaryPeriod).toBe("annual");

    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [item] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["manager"] });

    expect(jobs[0]?.payType).toBeUndefined();
    expect(jobs[0]?.salaryRange).toBeUndefined();
  });

  it("leaves both undefined (not a fabricated/partial range) when only ONE of minSalary/maxSalary is a real number", async () => {
    const item = cloneItem(salariedJob);
    item.maxSalary = null;
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [item] }));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"] });

    expect(skipped).toEqual([]);
    expect(jobs[0]?.payType).toBeUndefined();
    expect(jobs[0]?.salaryRange).toBeUndefined();
  });

  it("maps both when both are real numbers, even for an unusual salaryPeriod (weekly/fortnightly)", async () => {
    const item = cloneItem(salariedJob);
    item.salaryPeriod = "fortnightly";
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [item] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs[0]?.payType).toBe("salary");
    expect(jobs[0]?.salaryRange?.interval).toBe("fortnightly");
  });
});

describe("HimalayasSource — commitment mapping (employmentType)", () => {
  it.each([
    ["Full Time", "full-time"],
    ["Part Time", "part-time"],
    ["Contractor", "contract"],
    ["Temporary", undefined],
    ["Intern", undefined],
    ["Volunteer", undefined],
    ["Other", undefined],
  ])("maps employmentType %s to commitment %s", async (employmentType, expected) => {
    const item = cloneItem(salariedJob);
    item.employmentType = employmentType;
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [item] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs[0]?.commitment).toBe(expected);
  });
});

describe("HimalayasSource — criteria.location is applied client-side, never sent upstream as country", () => {
  it("never sends a country/location query parameter", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [] }));
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["engineer"], location: "Seattle" });

    const url = fetchImpl.mock.calls[0]?.[0] as URL;
    expect(url.searchParams.has("country")).toBe(false);
    expect(url.searchParams.has("location")).toBe(false);
  });

  it("keeps a worldwide posting (empty locationRestrictions) regardless of the requested location", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [cloneItem(worldwideJob)] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["manager"], location: "Antarctica" });

    expect(jobs).toHaveLength(1);
  });

  it("keeps a posting whose locationRestrictions substring-matches the requested location, case-insensitively", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [cloneItem(salariedJob)] }));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"], location: "united states" });

    expect(jobs).toHaveLength(1);
  });

  it("drops a posting whose locationRestrictions does not match the requested location", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ jobs: [cloneItem(salariedJob)] }));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"], location: "Germany" });

    expect(jobs).toEqual([]);
    // Filtered out before normalization, same as every other adapter's own
    // client-side location filter — not a mapping failure, so not skipped
    // either.
    expect(skipped).toEqual([]);
  });

  it("no location requested at all keeps every posting", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Pagination (the documented contract: "keep requesting until a page
// returns no jobs" — this endpoint has no totalCount-based stop condition
// and no cursor; see himalayas.ts's top-of-file comment).
// ---------------------------------------------------------------------------

function page(items: unknown[]) {
  return { jobs: items };
}

describe("HimalayasSource — pagination", () => {
  it("follows pages, 1-based, until a page returns zero jobs", async () => {
    const page1 = page([itemFor("p#1")]);
    const page2 = page([itemFor("p#2")]);
    const page3 = page([]);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2))
      .mockResolvedValueOnce(jsonResponse(page3));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs.map((j) => j.externalId)).toEqual([
      "https://himalayas.app/companies/acme/jobs/p#1",
      "https://himalayas.app/companies/acme/jobs/p#2",
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const pages = fetchImpl.mock.calls.map((call) => (call[0] as URL).searchParams.get("page"));
    expect(pages).toEqual(["1", "2", "3"]);
  });

  it("stops after one page when the first page is already empty", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(page([])));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("stops at maxPages rather than looping forever against an endpoint that never returns an empty page", async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(page([itemFor("p#x")])));
    const source = new HimalayasSource({ fetchImpl, maxPages: 3 });

    await source.search({ keywords: ["engineer"] });

    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

/** A distinct, mappable posting per id, so a test can tell exactly which
 * page/phrase's results came back. Derived from the real salaried fixture
 * so every structural field it needs is already present and real. */
function itemFor(id: string) {
  const item = cloneItem(salariedJob);
  item.guid = `https://himalayas.app/companies/acme/jobs/${id}`;
  item.applicationLink = `https://himalayas.app/companies/acme/jobs/${id}?utm_source=api`;
  return item;
}

// ---------------------------------------------------------------------------
// Multiple keywords in one search() call — "ANY of these phrases" (ticket
// e0a549a's own contract, same shape as usajobs.ts's own test suite).
// ---------------------------------------------------------------------------

/** A fetch stub that answers by the request's `q` (or "(none)" when
 * absent) and `page`. A function value lets a test throw, or return a
 * non-200, for one phrase. */
function routedFetch(routes: Record<string, (pageNumber: number) => Response | Promise<Response>>) {
  return vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = input as URL;
    const q = url.searchParams.get("q") ?? "(none)";
    const route = routes[q];
    if (route === undefined) throw new Error(`test: no route for q=${q}`);
    return route(Number(url.searchParams.get("page")));
  });
}

function sentQueries(fetchImpl: ReturnType<typeof vi.fn>): (string | null)[] {
  return fetchImpl.mock.calls.map((call) => (call[0] as URL).searchParams.get("q"));
}

describe("HimalayasSource — multiple keywords in one search() call (ticket e0a549a's contract, applied to this new adapter)", () => {
  it("runs one q search per phrase, never a joined query, and returns the union of their postings, each once (deduplicated on guid)", async () => {
    const fetchImpl = routedFetch({
      backend: (p) => (p === 1 ? jsonResponse(page([itemFor("a")])) : jsonResponse(page([]))),
      frontend: (p) => (p === 1 ? jsonResponse(page([itemFor("b")])) : jsonResponse(page([]))),
      // Overlaps both: must not produce a duplicate.
      engineer: (p) =>
        p === 1 ? jsonResponse(page([itemFor("a"), itemFor("b")])) : jsonResponse(page([])),
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({ keywords: ["backend", "frontend", "engineer"] });

    expect(sentQueries(fetchImpl)).toEqual([
      "backend",
      "backend",
      "frontend",
      "frontend",
      "engineer",
      "engineer",
    ]);
    expect(result.jobs.map((j) => j.externalId).sort()).toEqual([
      "https://himalayas.app/companies/acme/jobs/a",
      "https://himalayas.app/companies/acme/jobs/b",
    ]);
    expect(result.skipRate).toBe(0);
    expect(result.partialFailure).toBeUndefined();
  });

  it("paginates each phrase independently: every phrase starts again at page 1", async () => {
    const fetchImpl = routedFetch({
      backend: (p) =>
        p <= 2 ? jsonResponse(page([itemFor(`backend#${p}`)])) : jsonResponse(page([])),
      architect: () => jsonResponse(page([])),
    });
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["backend", "architect"] });

    expect(
      fetchImpl.mock.calls.map((call) => {
        const url = call[0] as URL;
        return [url.searchParams.get("q"), url.searchParams.get("page")];
      }),
    ).toEqual([
      ["backend", "1"],
      ["backend", "2"],
      ["backend", "3"],
      ["architect", "1"],
    ]);
  });

  it("drops blank and exactly-duplicated phrases; no usable phrase means one unkeyworded search", async () => {
    const fetchImpl = routedFetch({
      backend: () => jsonResponse(page([])),
      "(none)": () => jsonResponse(page([])),
    });
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["backend", "  backend  ", "", "   "] });
    expect(sentQueries(fetchImpl)).toEqual(["backend"]);

    fetchImpl.mockClear();
    await source.search({ keywords: [] });
    await source.search({});
    expect(sentQueries(fetchImpl)).toEqual([null, null]);
  });

  it("a failure on a LATER phrase keeps the earlier phrases' postings, reports it as partialFailure, and searches no further phrases", async () => {
    const fetchImpl = routedFetch({
      backend: (p) => (p === 1 ? jsonResponse(page([itemFor("a")])) : jsonResponse(page([]))),
      frontend: () => new Response("slow down", { status: 429 }),
      engineer: (p) => (p === 1 ? jsonResponse(page([itemFor("c")])) : jsonResponse(page([]))),
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({ keywords: ["backend", "frontend", "engineer"] });

    expect(sentQueries(fetchImpl)).toEqual(["backend", "backend", "frontend"]);
    expect(result.jobs.map((j) => j.externalId)).toEqual([
      "https://himalayas.app/companies/acme/jobs/a",
    ]);
    expect(result.partialFailure).toBeInstanceOf(RateLimitedError);
  });

  it("a failure on the FIRST phrase throws, as a single-phrase search always did", async () => {
    const fetchImpl = routedFetch({
      backend: () => new Response("{}", { status: 401 }),
      frontend: () => jsonResponse(page([])),
    });
    const source = makeSource(fetchImpl);

    await expect(source.search({ keywords: ["backend", "frontend"] })).rejects.toThrow(
      AuthFailedError,
    );
    expect(sentQueries(fetchImpl)).toEqual(["backend"]);
  });
});

// ---------------------------------------------------------------------------
// Caller abort — same contract as usajobs.ts's own suite.
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function slowFetch(latencyMs: number, pagesPerPhrase = 1) {
  return vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input as URL;
    const q = url.searchParams.get("q") ?? "(none)";
    const pageNumber = Number(url.searchParams.get("page"));
    await new Promise<void>((resolve, reject) => {
      const signal = init?.signal;
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException("This operation was aborted", "AbortError"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, latencyMs);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
    // Pages are 1-based (this adapter's real contract). `pagesPerPhrase`
    // real pages of content, then one empty page to terminate.
    return pageNumber <= pagesPerPhrase
      ? jsonResponse(page([itemFor(`${q}#${pageNumber}`)]))
      : jsonResponse(page([]));
  });
}

describe("HimalayasSource — caller abort", () => {
  const SIX = ["p1", "p2", "p3", "p4", "p5", "p6"];

  it("6 phrases at 100ms each, aborted at 350ms, returns the finished phrases as a partial result and makes NO request after the abort", async () => {
    const fetchImpl = slowFetch(100, 2);
    const source = makeSource(fetchImpl);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 350);

    const result = await source.search({ keywords: SIX }, { signal: controller.signal });

    expect(result.partialFailure).toBeInstanceOf(SearchAbortedError);
    const requestsAtReturn = fetchImpl.mock.calls.length;
    await sleep(400);
    expect(fetchImpl.mock.calls.length).toBe(requestsAtReturn);
  });

  it("an already-aborted signal makes no request at all and throws (nothing to keep)", async () => {
    const fetchImpl = slowFetch(10);
    const source = makeSource(fetchImpl);

    await expect(source.search({ keywords: SIX }, { signal: AbortSignal.abort() })).rejects.toThrow(
      SearchAbortedError,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("an unaborted signal changes nothing: every phrase is searched and there is no partialFailure", async () => {
    const fetchImpl = slowFetch(1);
    const source = makeSource(fetchImpl);

    const result = await source.search(
      { keywords: ["p1", "p2"] },
      { signal: new AbortController().signal },
    );

    expect(result.jobs).toHaveLength(2);
    expect(result.partialFailure).toBeUndefined();
  });
});

describe("HimalayasSource — a failure mid-pagination keeps the pages before it", () => {
  it("a 429 on page 3 returns pages 1-2 with the error as partialFailure, instead of throwing them away", async () => {
    let call = 0;
    const fetchImpl = vi.fn().mockImplementation(async () => {
      call += 1;
      if (call === 3) return new Response("slow down", { status: 429 });
      return jsonResponse(page([itemFor(`p#${call}`)]));
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({ keywords: ["engineer"] });

    expect(result.jobs.map((j) => j.externalId)).toEqual([
      "https://himalayas.app/companies/acme/jobs/p#1",
      "https://himalayas.app/companies/acme/jobs/p#2",
    ]);
    expect(result.partialFailure).toBeInstanceOf(RateLimitedError);
  });
});

describe("HimalayasSource — error classification", () => {
  it("classifies HTTP 401 as AuthFailedError (not retryable)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("Unauthorized", { status: 401 }));
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthFailedError);
    expect((err as AuthFailedError).kind).toBe("auth-failed");
    expect((err as AuthFailedError).retryable).toBe(false);
  });

  it("classifies HTTP 403 as ForbiddenError, distinct from AuthFailedError, and retryable", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("blocked", { status: 403 }));
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err).not.toBeInstanceOf(AuthFailedError);
    expect((err as ForbiddenError).retryable).toBe(true);
  });

  it("classifies HTTP 429 as RateLimitedError (retryable) and reads Retry-After", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "30" } }),
      );
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryable).toBe(true);
    expect((err as RateLimitedError).retryAfterMs).toBe(30_000);
  });

  it("classifies HTTP 500/503 as TransientSourceError (retryable)", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response("Service Unavailable", { status: 503 }));
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientSourceError);
    expect((err as TransientSourceError).retryable).toBe(true);
  });

  it("classifies a network failure (fetch rejects) as TransientSourceError", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientSourceError);
    expect((err as TransientSourceError).cause).toBeInstanceOf(Error);
  });

  it("classifies invalid JSON as MalformedResponseError (not retryable)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("not json{{{", { status: 200 }));
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MalformedResponseError);
    expect((err as MalformedResponseError).retryable).toBe(false);
  });

  it("classifies well-formed JSON with an unexpected shape as MalformedResponseError", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ notWhatWeExpected: true }));
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MalformedResponseError);
  });

  it("classifies HTTP 400 (Himalayas' own 'Invalid explicit filter value' response) as UnexpectedStatusError (not retryable)", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: false, errors: "Invalid country" }), { status: 400 }),
      );
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnexpectedStatusError);
    expect((err as UnexpectedStatusError).status).toBe(400);
    expect((err as UnexpectedStatusError).retryable).toBe(false);
  });
});

describe("createHimalayasSourceFromEnv — never throws (ticket 865a655's registration decision)", () => {
  it("constructs a source with completely empty env — unlike every other adapter's createXSourceFromEnv, there is no required variable to be missing", () => {
    const source = createHimalayasSourceFromEnv({});
    expect(source.dataSource).toBe("himalayas");
  });

  it("constructs a source whether or not HIMALAYAS_API_KEY is set", () => {
    expect(createHimalayasSourceFromEnv({ HIMALAYAS_API_KEY: "hml_abc123" }).dataSource).toBe(
      "himalayas",
    );
    expect(createHimalayasSourceFromEnv({}).dataSource).toBe("himalayas");
    expect(createHimalayasSourceFromEnv({ HIMALAYAS_API_KEY: "" }).dataSource).toBe("himalayas");
  });

  it("never exposes the key via JSON.stringify or enumeration", () => {
    const source = createHimalayasSourceFromEnv({ HIMALAYAS_API_KEY: "hml_super_secret" });
    expect(JSON.stringify(source)).not.toContain("hml_super_secret");
    expect(Object.keys(source)).not.toContain("apiKey");
  });
});
