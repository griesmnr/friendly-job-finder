import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  AuthFailedError,
  ForbiddenError,
  MalformedResponseError,
  RateLimitedError,
  SearchAbortedError,
  TransientSourceError,
  UnexpectedStatusError,
} from "../../src/sources/types.js";
import {
  UsajobsNotConfiguredError,
  UsajobsSource,
  createUsajobsSourceFromEnv,
} from "../../src/sources/usajobs.js";

// ---------------------------------------------------------------------------
// Fixture: a real, live-captured USAJOBS response (Fields=Full, HTTP 200,
// 2 records chosen to cover TeleworkEligible true and false). See
// __fixtures__/usajobs-real-response.json. Every test below either uses
// this response directly or derives a variant from a deep clone of one of
// its records with a single field changed — never a hand-invented shape.
// The origin project's own history (see usajobs.ts's top-of-file comment)
// found that a fixture built from memory of the USAJOBS docs, rather than a
// real response, had every mapping subtly wrong (RateIntervalCode values,
// PositionSchedule matching, TeleworkEligible's type) in ways that made the
// adapter map zero real jobs while the suite stayed green. Do not
// reintroduce a hand-built fixture for the success/pagination/skip paths —
// derive from this file.
// ---------------------------------------------------------------------------

type UsajobsFixture = {
  SearchResult: {
    SearchResultCountAll: number;
    // biome-ignore lint/suspicious/noExplicitAny: fixture JSON's shape is whatever the real captured response contains; tests below read specific fields off it directly.
    SearchResultItems: any[];
  };
};

function loadFixture(name: string): UsajobsFixture {
  const path = fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf-8")) as UsajobsFixture;
}

const real = loadFixture("usajobs-real-response.json");
const realItems = real.SearchResult.SearchResultItems;
// Sanity-check the fixture itself hasn't drifted from what these tests
// assume, so a broken fixture fails with a clear message instead of
// confusing downstream assertion failures.
if (realItems.length !== 2) {
  throw new Error(`expected the real fixture to have 2 items, got ${realItems.length}`);
}
const [civilEngineer, engineeringGeneralist] = realItems;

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

function makeSource(fetchImpl: typeof fetch) {
  return new UsajobsSource({
    apiKey: "test-api-key",
    userAgent: "jobsearch@example.com",
    fetchImpl,
  });
}

describe("UsajobsSource — mapping against a real captured response", () => {
  it("returns a non-empty jobs array for a real response with a 0 skip rate", async () => {
    // This is the guardrail: if the mapping functions regress in a way
    // that makes every real record unmappable (e.g. matching a field type
    // or code that doesn't actually appear in USAJOBS' payload), this
    // fails loudly instead of quietly returning `jobs: []`.
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    const { jobs, skipped, skipRate } = await source.search({ keywords: ["engineer"] });

    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs).toHaveLength(2);
    expect(skipped).toEqual([]);
    expect(skipRate).toBe(0);
  });

  it("maps every field of the real response onto NormalizedJob", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });
    const [civil, generalist] = jobs;

    expect(civil).toEqual({
      externalId: "879434300",
      dataSource: "usajobs",
      title: "Civil Engineer (Structural)",
      description: civilEngineer.MatchedObjectDescriptor.UserArea.Details.JobSummary,
      company: "U.S. Army Corps of Engineers",
      payType: "salary",
      commitment: "full-time",
      // RemoteIndicator: false, TeleworkEligible: true
      locationType: "hybrid",
      location: "Walla Walla, Washington",
      // Real PositionRemuneration: MinimumRange "99954", MaximumRange
      // "127443", RateIntervalCode "PA" (numeric strings/code in the raw
      // response — see usajobs-real-response.json). No CurrencyCode field
      // appears anywhere on this fixture, so `currency` is omitted.
      salaryRange: { min: 99954, max: 127443, interval: "PA" },
      jobUrl: "https://www.usajobs.gov:443/job/879434300",
      postedAt: new Date("2026-08-06T00:00:00.0000"),
    });

    expect(generalist).toEqual({
      externalId: "846773600",
      dataSource: "usajobs",
      title: "ENGINEERING",
      description: engineeringGeneralist.MatchedObjectDescriptor.UserArea.Details.JobSummary,
      company: "Air Force Civilian Career Training",
      payType: "salary",
      commitment: "full-time",
      // RemoteIndicator: false, TeleworkEligible: false
      locationType: "onsite",
      location: "Multiple Locations",
      // Real PositionRemuneration: MinimumRange "55486", MaximumRange
      // "99314", RateIntervalCode "PA".
      salaryRange: { min: 55486, max: 99314, interval: "PA" },
      jobUrl: "https://www.usajobs.gov:443/job/846773600",
      postedAt: new Date("2025-09-29T00:00:00.0000"),
    });
  });

  it("produces a stable externalId (MatchedObjectId) across repeated calls", async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(real));
    const source = makeSource(fetchImpl);

    const first = await source.search({ keywords: ["engineer"] });
    const second = await source.search({ keywords: ["engineer"] });

    expect(first.jobs.map((j) => j.externalId)).toEqual(["879434300", "846773600"]);
    expect(first.jobs.map((j) => j.externalId)).toEqual(second.jobs.map((j) => j.externalId));
  });

  it("requests Fields=Full and sends Authorization-Key / User-Agent, never leaking the key into the URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = new UsajobsSource({
      apiKey: "super-secret-key",
      userAgent: "jobsearch@example.com",
      fetchImpl,
    });

    await source.search({ keywords: ["engineer"] });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [URL, RequestInit];
    expect(url.searchParams.get("Fields")).toBe("Full");
    const headers = init.headers as Record<string, string>;
    expect(headers["Authorization-Key"]).toBe("super-secret-key");
    expect(headers["User-Agent"]).toBe("jobsearch@example.com");
    expect(url.toString()).not.toContain("super-secret-key");
  });

  it("sends a keyword via the Keyword parameter, not PositionTitle (this adapter does not port the origin project's PositionTitle retargeting — see usajobs.ts's top-of-file comment)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["engineer"] });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = fetchImpl.mock.calls[0]?.[0] as URL;
    expect(url.searchParams.get("Keyword")).toBe("engineer");
    expect(url.searchParams.has("PositionTitle")).toBe(false);
  });

  it("sends Keyword VERBATIM, unnormalized — a cheap guard against the reference project's PositionTitle-only hyphen/slash/plus/underscore normalization (not ported here; see this file's top-of-file comment) ever leaking into this single-query path, since Keyword=Writer-Editor and Keyword=Writer Editor are a genuinely different query to USAJOBS", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["Writer-Editor"] });

    const url = fetchImpl.mock.calls[0]?.[0] as URL;
    expect(url.searchParams.get("Keyword")).toBe("Writer-Editor");
  });

  it("also sends criteria.location via LocationName", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["engineer"], location: "Seattle" });

    const url = fetchImpl.mock.calls[0]?.[0] as URL;
    expect(url.searchParams.get("LocationName")).toBe("Seattle");
  });
});

describe("UsajobsSource — pagination", () => {
  it("follows pages until SearchResultCountAll is reached", async () => {
    const page1 = {
      SearchResult: { SearchResultCountAll: 2, SearchResultItems: [cloneItem(civilEngineer)] },
    };
    const page2 = {
      SearchResult: {
        SearchResultCountAll: 2,
        SearchResultItems: [cloneItem(engineeringGeneralist)],
      },
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"] });

    expect(skipped).toEqual([]);
    expect(jobs.map((j) => j.externalId)).toEqual(["879434300", "846773600"]);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const firstUrl = fetchImpl.mock.calls[0]?.[0] as URL;
    const secondUrl = fetchImpl.mock.calls[1]?.[0] as URL;
    expect(firstUrl.searchParams.get("Page")).toBe("1");
    expect(secondUrl.searchParams.get("Page")).toBe("2");
    expect(firstUrl.searchParams.get("Fields")).toBe("Full");
    expect(secondUrl.searchParams.get("Fields")).toBe("Full");
  });

  it("stops after one page when the first page already covers SearchResultCountAll", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["engineer"] });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("stops if a page comes back with zero items even though the count implies more", async () => {
    const page1 = {
      SearchResult: { SearchResultCountAll: 2, SearchResultItems: [cloneItem(civilEngineer)] },
    };
    const emptyPage2 = { SearchResult: { SearchResultCountAll: 2, SearchResultItems: [] } };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(emptyPage2));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("stops at maxPages rather than looping forever against a count it can never catch up to", async () => {
    const page = {
      SearchResult: {
        SearchResultCountAll: 1_000_000,
        SearchResultItems: [cloneItem(civilEngineer)],
      },
    };
    // mockImplementation (not mockResolvedValue): a Response body can only
    // be read once, so every call needs its own fresh Response instance,
    // not the same one replayed.
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(page));
    const source = new UsajobsSource({
      apiKey: "test-api-key",
      userAgent: "jobsearch@example.com",
      fetchImpl,
      maxPages: 3,
    });

    await source.search({ keywords: ["engineer"] });

    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe("UsajobsSource — surfaces unmappable fields instead of guessing", () => {
  it("skips records whose payType/commitment/locationType cannot be determined, with reasons, and reports skipRate", async () => {
    const good = cloneItem(civilEngineer);

    const badPayType = cloneItem(civilEngineer);
    badPayType.MatchedObjectId = "900000002";
    badPayType.MatchedObjectDescriptor.PositionRemuneration = [
      { MinimumRange: "10", MaximumRange: "20", RateIntervalCode: "PD", Description: "Per Day" },
    ];

    const badCommitment = cloneItem(civilEngineer);
    badCommitment.MatchedObjectId = "900000003";
    badCommitment.MatchedObjectDescriptor.PositionSchedule = [{ Name: "", Code: "4" }];

    const badLocationType = cloneItem(civilEngineer);
    badLocationType.MatchedObjectId = "900000004";
    badLocationType.MatchedObjectDescriptor.UserArea.Details.RemoteIndicator = undefined;

    const response = {
      SearchResult: {
        SearchResultCountAll: 4,
        SearchResultItems: [good, badPayType, badCommitment, badLocationType],
      },
    };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(response));
    const source = makeSource(fetchImpl);

    const { jobs, skipped, skipRate } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.externalId).toBe("879434300");

    expect(skipped).toHaveLength(3);
    const byId = new Map(skipped.map((s) => [s.externalId, s.reason]));
    expect(byId.get("900000002")).toMatch(/payType/);
    expect(byId.get("900000002")).toMatch(/PD/);
    expect(byId.get("900000003")).toMatch(/commitment/);
    expect(byId.get("900000003")).toMatch(/"4"/);
    expect(byId.get("900000004")).toMatch(/locationType/);

    expect(skipRate).toBe(0.75);
  });

  it("reports a skipRate of 1 (not a silent empty result) when every record fails to map", async () => {
    const allBad = cloneItem(civilEngineer);
    allBad.MatchedObjectDescriptor.UserArea.Details.RemoteIndicator = undefined;
    allBad.MatchedObjectDescriptor.UserArea.Details.TeleworkEligible = undefined;

    const response = {
      SearchResult: { SearchResultCountAll: 1, SearchResultItems: [allBad] },
    };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(response));
    const source = makeSource(fetchImpl);

    const { jobs, skipped, skipRate } = await source.search({ keywords: ["engineer"] });

    expect(jobs).toHaveLength(0);
    expect(skipped).toHaveLength(1);
    expect(skipRate).toBe(1);
  });

  it("reports skipRate 0, not NaN, when the source genuinely matched nothing", async () => {
    const response = { SearchResult: { SearchResultCountAll: 0, SearchResultItems: [] } };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(response));
    const source = makeSource(fetchImpl);

    const { jobs, skipped, skipRate } = await source.search({
      keywords: ["a search with no matches"],
    });

    expect(jobs).toHaveLength(0);
    expect(skipped).toHaveLength(0);
    expect(skipRate).toBe(0);
  });
});

describe("UsajobsSource — salaryRange (ticket 83612b4)", () => {
  it("parses real numeric-string MinimumRange/MaximumRange into salaryRange.min/max", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(real));
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer"] });

    // Real fixture values — see usajobs-real-response.json. Both carry
    // RateIntervalCode "PA" (per annum).
    expect(jobs.find((j) => j.externalId === "879434300")?.salaryRange).toEqual({
      min: 99954,
      max: 127443,
      interval: "PA",
    });
    expect(jobs.find((j) => j.externalId === "846773600")?.salaryRange).toEqual({
      min: 55486,
      max: 99314,
      interval: "PA",
    });
  });

  it("leaves salaryRange undefined (not a crash, not a fabricated number) when MinimumRange/MaximumRange are absent but payType still maps fine", async () => {
    const noRange = cloneItem(civilEngineer);
    noRange.MatchedObjectId = "900000007";
    // RateIntervalCode alone is enough for mapPayType; MinimumRange/
    // MaximumRange are genuinely absent, not just blank.
    noRange.MatchedObjectDescriptor.PositionRemuneration = [
      { RateIntervalCode: "PA", Description: "Per Year" },
    ];

    const response = {
      SearchResult: { SearchResultCountAll: 1, SearchResultItems: [noRange] },
    };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(response));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"] });

    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payType).toBe("salary");
    expect(jobs[0]?.salaryRange).toBeUndefined();
  });

  it("leaves salaryRange undefined (not a crash) when PositionRemuneration itself is entirely absent", async () => {
    const noRemuneration = cloneItem(civilEngineer);
    noRemuneration.MatchedObjectDescriptor.PositionRemuneration = undefined;

    const response = {
      SearchResult: { SearchResultCountAll: 1, SearchResultItems: [noRemuneration] },
    };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(response));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"] });

    // PositionRemuneration absent also means payType can't be determined
    // (mapPayType's own contract), so this record is skipped — but the
    // point stands: no salaryRange is fabricated, and nothing throws.
    expect(skipped).toHaveLength(1);
    expect(jobs).toHaveLength(0);
  });

  it("leaves salaryRange undefined when MinimumRange/MaximumRange are blank strings, not a fabricated 0", async () => {
    const blankRange = cloneItem(civilEngineer);
    blankRange.MatchedObjectId = "900000005";
    blankRange.MatchedObjectDescriptor.PositionRemuneration = [
      { MinimumRange: "", MaximumRange: "", RateIntervalCode: "PA", Description: "Per Year" },
    ];

    const response = {
      SearchResult: { SearchResultCountAll: 1, SearchResultItems: [blankRange] },
    };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(response));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"] });

    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(1);
    // payType still maps fine from RateIntervalCode "PA" — only the numeric
    // range is affected.
    expect(jobs[0]?.payType).toBe("salary");
    expect(jobs[0]?.salaryRange).toBeUndefined();
  });

  it("leaves salaryRange undefined when only one side of the range is present, rather than a partial/guessed range", async () => {
    const partialRange = cloneItem(civilEngineer);
    partialRange.MatchedObjectId = "900000006";
    partialRange.MatchedObjectDescriptor.PositionRemuneration = [
      { MinimumRange: "50000", RateIntervalCode: "PA", Description: "Per Year" },
    ];

    const response = {
      SearchResult: { SearchResultCountAll: 1, SearchResultItems: [partialRange] },
    };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(response));
    const source = makeSource(fetchImpl);

    const { jobs, skipped } = await source.search({ keywords: ["engineer"] });

    expect(skipped).toHaveLength(0);
    expect(jobs[0]?.salaryRange).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Multiple keywords (ticket e0a549a). The engine now calls search() ONCE per
// source per run with every saved title phrase in `keywords`. USAJOBS'
// `Keyword` parameter has no OR operator (verified live by the origin
// project, see usajobs.ts's top-of-file comment), so the adapter runs one
// fully-paginated Keyword search PER PHRASE inside that one call. These
// tests route the stubbed fetch on the Keyword actually sent, so each
// phrase gets its own answer, as it would from the real API.
// ---------------------------------------------------------------------------

function page(items: unknown[], total = items.length) {
  return { SearchResult: { SearchResultCountAll: total, SearchResultItems: items } };
}

/** A fetch stub that answers by the request's Keyword (and Page). A
 * function value lets a test throw, or return a non-200, for one phrase. */
function routedFetch(routes: Record<string, (pageNumber: number) => Response | Promise<Response>>) {
  return vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const url = input as URL;
    const keyword = url.searchParams.get("Keyword") ?? "(none)";
    const route = routes[keyword];
    if (route === undefined) throw new Error(`test: no route for Keyword=${keyword}`);
    return route(Number(url.searchParams.get("Page")));
  });
}

function sentKeywords(fetchImpl: ReturnType<typeof vi.fn>): (string | null)[] {
  return fetchImpl.mock.calls.map((call) => (call[0] as URL).searchParams.get("Keyword"));
}

describe("UsajobsSource — multiple keywords in one search() call (ticket e0a549a)", () => {
  it("runs one Keyword search per phrase, never a joined query, and returns the union of their postings, each once", async () => {
    const fetchImpl = routedFetch({
      "civil engineer": () => jsonResponse(page([cloneItem(civilEngineer)])),
      engineering: () => jsonResponse(page([cloneItem(engineeringGeneralist)])),
      // Overlaps both of the above: must not produce duplicates.
      engineer: () =>
        jsonResponse(page([cloneItem(civilEngineer), cloneItem(engineeringGeneralist)])),
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({
      keywords: ["civil engineer", "engineering", "engineer"],
      location: "Washington",
    });

    // One request per phrase, in the caller's order, each carrying exactly
    // ONE phrase (a joined "a b c" Keyword would be an AND query to USAJOBS).
    expect(sentKeywords(fetchImpl)).toEqual(["civil engineer", "engineering", "engineer"]);
    for (const call of fetchImpl.mock.calls) {
      const url = call[0] as URL;
      expect(url.searchParams.getAll("Keyword")).toHaveLength(1);
      expect(url.searchParams.get("LocationName")).toBe("Washington");
    }
    expect(result.jobs.map((job) => job.externalId)).toEqual(["879434300", "846773600"]);
    expect(result.jobs.map((job) => job.title)).toEqual([
      "Civil Engineer (Structural)",
      "ENGINEERING",
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.skipRate).toBe(0);
    expect(result.partialFailure).toBeUndefined();
  });

  it("paginates each phrase independently: every phrase starts again at Page 1", async () => {
    const fetchImpl = routedFetch({
      engineer: (pageNumber) =>
        jsonResponse(
          page([cloneItem(pageNumber === 1 ? civilEngineer : engineeringGeneralist)], 2),
        ),
      architect: () => jsonResponse(page([])),
    });
    const source = makeSource(fetchImpl);

    const { jobs } = await source.search({ keywords: ["engineer", "architect"] });

    expect(
      fetchImpl.mock.calls.map((call) => {
        const url = call[0] as URL;
        return [url.searchParams.get("Keyword"), url.searchParams.get("Page")];
      }),
    ).toEqual([
      ["engineer", "1"],
      ["engineer", "2"],
      ["architect", "1"],
    ]);
    expect(jobs.map((job) => job.externalId)).toEqual(["879434300", "846773600"]);
  });

  it("drops blank and exactly-duplicated phrases before searching; no usable phrase at all means one unkeyworded search, as before", async () => {
    const fetchImpl = routedFetch({
      engineer: () => jsonResponse(real),
      "(none)": () => jsonResponse(real),
    });
    const source = makeSource(fetchImpl);

    await source.search({ keywords: ["engineer", "  engineer  ", "", "   "] });
    expect(sentKeywords(fetchImpl)).toEqual(["engineer"]);

    fetchImpl.mockClear();
    await source.search({ keywords: [] });
    await source.search({});
    expect(sentKeywords(fetchImpl)).toEqual([null, null]);
  });

  it("a failure on a LATER phrase keeps the earlier phrases' postings, reports it as partialFailure, and searches no further phrases", async () => {
    const fetchImpl = routedFetch({
      "civil engineer": () => jsonResponse(page([cloneItem(civilEngineer)])),
      engineering: () => new Response("slow down", { status: 429 }),
      engineer: () => jsonResponse(real),
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({ keywords: ["civil engineer", "engineering", "engineer"] });

    expect(sentKeywords(fetchImpl)).toEqual(["civil engineer", "engineering"]);
    expect(result.jobs.map((job) => job.externalId)).toEqual(["879434300"]);
    expect(result.partialFailure).toBeInstanceOf(RateLimitedError);
  });

  it("a failure on the FIRST phrase throws, as a single-phrase search always did, and searches no further phrases", async () => {
    const fetchImpl = routedFetch({
      "civil engineer": () => new Response("{}", { status: 401 }),
      engineering: () => jsonResponse(real),
    });
    const source = makeSource(fetchImpl);

    await expect(source.search({ keywords: ["civil engineer", "engineering"] })).rejects.toThrow(
      AuthFailedError,
    );
    expect(sentKeywords(fetchImpl)).toEqual(["civil engineer"]);
  });

  it("reports a record that two phrases both failed to map ONCE, so skipRate is not inflated by phrase count", async () => {
    const unmappable = cloneItem(civilEngineer);
    unmappable.MatchedObjectDescriptor.PositionRemuneration[0].RateIntervalCode = "PD";
    unmappable.MatchedObjectDescriptor.PositionRemuneration[0].Description = "Per Day";
    const fetchImpl = routedFetch({
      engineer: () => jsonResponse(page([cloneItem(unmappable), cloneItem(engineeringGeneralist)])),
      civil: () => jsonResponse(page([cloneItem(unmappable)])),
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({ keywords: ["engineer", "civil"] });

    expect(result.jobs.map((job) => job.externalId)).toEqual(["846773600"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.externalId).toBe("879434300");
    expect(result.skipRate).toBe(0.5);
  });
});

/** A distinct, mappable posting per phrase (and page), so a test can tell
 * exactly which phrases' results came back. */
function itemFor(id: string) {
  const item = cloneItem(civilEngineer);
  item.MatchedObjectId = id;
  item.MatchedObjectDescriptor.ApplyURI = [`https://www.usajobs.gov:443/job/${id}`];
  return item;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A fetch that takes `latencyMs` per request and, like the real fetch,
 * rejects with an AbortError the moment its `signal` aborts. Answers each
 * Keyword with `pagesPerPhrase` pages of one posting each.
 */
function slowFetch(latencyMs: number, pagesPerPhrase = 1) {
  return vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input as URL;
    const keyword = url.searchParams.get("Keyword") ?? "(none)";
    const pageNumber = Number(url.searchParams.get("Page"));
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
    return jsonResponse(page([itemFor(`${keyword}#${pageNumber}`)], pagesPerPhrase));
  });
}

describe("UsajobsSource — caller abort (review fix for ticket e0a549a)", () => {
  const SIX = ["p1", "p2", "p3", "p4", "p5", "p6"];

  it("fable's scenario: 6 phrases at 100ms each, aborted at 350ms, returns the 3 finished phrases as a partial result and makes NO request after the abort", async () => {
    const fetchImpl = slowFetch(100);
    const source = makeSource(fetchImpl);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 350);

    const started = Date.now();
    const result = await source.search({ keywords: SIX }, { signal: controller.signal });
    const elapsed = Date.now() - started;

    // Kept, not discarded: the three phrases that finished before the abort.
    expect(result.jobs.map((job) => job.externalId)).toEqual(["p1#1", "p2#1", "p3#1"]);
    expect(result.partialFailure).toBeInstanceOf(SearchAbortedError);
    // Returned promptly at the abort: the in-flight 4th request was cancelled,
    // not waited out.
    expect(elapsed).toBeLessThan(400);
    // p4 was in flight when the abort fired (and was cancelled); p5 and p6
    // were never requested.
    expect(sentKeywords(fetchImpl)).toEqual(["p1", "p2", "p3", "p4"]);
    const requestsAtReturn = fetchImpl.mock.calls.length;
    await sleep(400); // long enough for p5..p6 if anything were still looping
    expect(fetchImpl.mock.calls.length).toBe(requestsAtReturn);
  });

  it("aborting mid-pagination keeps the pages already fetched and requests no further page", async () => {
    const fetchImpl = slowFetch(100, 10); // one phrase, 10 pages of 1 posting
    const source = makeSource(fetchImpl);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 350); // mid page 4, 50ms clear either side

    const result = await source.search({ keywords: ["p1"] }, { signal: controller.signal });

    expect(result.jobs.map((job) => job.externalId)).toEqual(["p1#1", "p1#2", "p1#3"]);
    expect(result.partialFailure).toBeInstanceOf(SearchAbortedError);
    const requestsAtReturn = fetchImpl.mock.calls.length;
    expect(requestsAtReturn).toBe(4); // pages 1-3 done, page 4 cancelled
    await sleep(300);
    expect(fetchImpl.mock.calls.length).toBe(requestsAtReturn);
  });

  it("still stops at the next request boundary when the in-flight fetch ignores the signal", async () => {
    // A fetch that cannot be cancelled: the abort lands mid-request, the
    // request completes, and its page is kept, but nothing further is asked.
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      await sleep(100);
      const keyword = (input as URL).searchParams.get("Keyword");
      return jsonResponse(page([itemFor(`${keyword}#1`)]));
    });
    const source = makeSource(fetchImpl);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);

    const result = await source.search({ keywords: SIX }, { signal: controller.signal });

    expect(sentKeywords(fetchImpl)).toEqual(["p1", "p2"]);
    expect(result.jobs.map((job) => job.externalId)).toEqual(["p1#1", "p2#1"]);
    expect(result.partialFailure).toBeInstanceOf(SearchAbortedError);
    await sleep(250);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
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

    expect(result.jobs.map((job) => job.externalId)).toEqual(["p1#1", "p2#1"]);
    expect(result.partialFailure).toBeUndefined();
  });
});

describe("UsajobsSource — a failure mid-pagination keeps the pages before it", () => {
  it("a 429 on page 3 of the FIRST phrase returns pages 1-2 with the error as partialFailure, instead of throwing them away", async () => {
    const fetchImpl = routedFetch({
      p1: (pageNumber) =>
        pageNumber === 3
          ? new Response("slow down", { status: 429 })
          : jsonResponse(page([itemFor(`p1#${pageNumber}`)], 5)),
      p2: () => jsonResponse(page([itemFor("p2#1")])),
    });
    const source = makeSource(fetchImpl);

    const result = await source.search({ keywords: ["p1", "p2"] });

    expect(result.jobs.map((job) => job.externalId)).toEqual(["p1#1", "p1#2"]);
    expect(result.partialFailure).toBeInstanceOf(RateLimitedError);
    // Stopped at the failure: no page 4, and the next phrase was not tried.
    expect(sentKeywords(fetchImpl)).toEqual(["p1", "p1", "p1"]);
  });
});

describe("UsajobsSource — error classification", () => {
  it("classifies HTTP 401 as AuthFailedError (not retryable)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("Unauthorized", { status: 401 }));
    const source = makeSource(fetchImpl);

    await expect(source.search({})).rejects.toThrow(AuthFailedError);

    let err: unknown;
    try {
      await source.search({});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AuthFailedError);
    expect((err as AuthFailedError).kind).toBe("auth-failed");
    expect((err as AuthFailedError).retryable).toBe(false);
  });

  it("classifies HTTP 403 as ForbiddenError, distinct from AuthFailedError, and retryable", async () => {
    // USAJOBS sits behind Akamai; a 403 there is a WAF block (e.g. bad
    // User-Agent format), not the API itself rejecting our key.
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response("<html>Access Denied</html>", { status: 403 }));
    const source = makeSource(fetchImpl);

    let err: unknown;
    try {
      await source.search({});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err).not.toBeInstanceOf(AuthFailedError);
    expect((err as ForbiddenError).kind).toBe("forbidden");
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
    expect((err as RateLimitedError).kind).toBe("rate-limited");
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

  it("classifies a socket-drop/connection-terminated error during response.json() as TransientSourceError, not MalformedResponseError", async () => {
    // The exact shape undici raises when the connection is terminated
    // mid-body (observed live during the origin project's own verification
    // runs): a `TypeError` with message "terminated" whose `.cause.code` is
    // `UND_ERR_SOCKET`. This is a transient network condition, not
    // malformed data -- the same request retried has every reason to
    // succeed.
    const socketDropErr = new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } });
    const fetchImpl = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: () => Promise.reject(socketDropErr),
    } as unknown as Response);
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientSourceError);
    expect(err).not.toBeInstanceOf(MalformedResponseError);
    expect((err as TransientSourceError).retryable).toBe(true);
    expect((err as TransientSourceError).cause).toBe(socketDropErr);
  });

  it("still classifies a same-message-shaped but unrelated TypeError as MalformedResponseError (the detection isn't overly broad)", async () => {
    // Guards against a detection so loose it swallows a genuine
    // malformed-response bug as "just retry it" -- a TypeError with an
    // unrelated message and no UND_ERR_SOCKET cause must still be treated
    // as non-retryable malformed data.
    const unrelatedErr = new TypeError("Cannot read properties of undefined");
    const fetchImpl = vi.fn().mockResolvedValue({
      status: 200,
      ok: true,
      headers: { get: () => null },
      json: () => Promise.reject(unrelatedErr),
    } as unknown as Response);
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

  it("classifies an unmapped 4xx status as UnexpectedStatusError (not retryable)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("Bad Request", { status: 400 }));
    const source = makeSource(fetchImpl);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnexpectedStatusError);
    expect((err as UnexpectedStatusError).status).toBe(400);
    expect((err as UnexpectedStatusError).retryable).toBe(false);
  });
});

describe("createUsajobsSourceFromEnv — lazy-fail contract", () => {
  // Acceptance criterion for this ticket: the factory must fail lazily and
  // clearly (not at import/module-load time) when USAJOBS_API_KEY/
  // USAJOBS_USER_AGENT are unset, same pattern as this app's established
  // lazy-configuration convention (apps/api/src/integrations/google/
  // config.ts's readGoogleOAuthConfig).

  it("importing this module never throws, even though no USAJOBS credentials exist anywhere in this test run's environment — proven by every other test in this file having already run via the top-of-file import above, with nothing here having set USAJOBS_API_KEY/USAJOBS_USER_AGENT globally", () => {
    // If createUsajobsSourceFromEnv (or anything else in usajobs.ts) read
    // process.env or constructed a UsajobsSource at module scope, importing
    // this file would already have thrown before a single `it` block ran.
    // It didn't -- so the only way this module can fail over missing
    // credentials is by actually calling the factory function below, at
    // request/use time, not at import time.
    expect(typeof UsajobsSource).toBe("function");
    expect(typeof createUsajobsSourceFromEnv).toBe("function");
  });

  it("throws naming BOTH variables when neither is set", () => {
    expect(() => createUsajobsSourceFromEnv({})).toThrow(UsajobsNotConfiguredError);
    expect(() => createUsajobsSourceFromEnv({})).toThrow(/USAJOBS_API_KEY/);
    expect(() => createUsajobsSourceFromEnv({})).toThrow(/USAJOBS_USER_AGENT/);
  });

  it("when only USAJOBS_USER_AGENT is set, names USAJOBS_API_KEY and ONLY USAJOBS_API_KEY -- proves the message reports the actually-missing variable, not both unconditionally", () => {
    let message = "";
    try {
      createUsajobsSourceFromEnv({ USAJOBS_USER_AGENT: "jobsearch@example.com" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/USAJOBS_API_KEY/);
    expect(message).not.toMatch(/USAJOBS_USER_AGENT/);
  });

  it("when only USAJOBS_API_KEY is set, names USAJOBS_USER_AGENT and ONLY USAJOBS_USER_AGENT -- the mirror image of the case above, so a regression that always names both (or always names the wrong one) fails one of these two", () => {
    let message = "";
    try {
      createUsajobsSourceFromEnv({ USAJOBS_API_KEY: "abc123" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/USAJOBS_USER_AGENT/);
    expect(message).not.toMatch(/USAJOBS_API_KEY/);
  });

  it("fails the same way on every call -- not a one-time import-time side effect that only throws once", () => {
    expect(() => createUsajobsSourceFromEnv({})).toThrow();
    expect(() => createUsajobsSourceFromEnv({})).toThrow();
    expect(() => createUsajobsSourceFromEnv({})).toThrow();
  });

  it("constructs a source when both are present", () => {
    const source = createUsajobsSourceFromEnv({
      USAJOBS_API_KEY: "abc123",
      USAJOBS_USER_AGENT: "jobsearch@example.com",
    });
    expect(source.dataSource).toBe("usajobs");
  });

  it("never exposes the credentials via JSON.stringify or enumeration", () => {
    const source = createUsajobsSourceFromEnv({
      USAJOBS_API_KEY: "super-secret-key",
      USAJOBS_USER_AGENT: "jobsearch@example.com",
    });
    expect(JSON.stringify(source)).not.toContain("super-secret-key");
    expect(Object.keys(source)).not.toContain("apiKey");
  });
});
