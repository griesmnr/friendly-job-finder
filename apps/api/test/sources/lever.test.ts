import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { LeverSource, createLeverSourceFromEnv } from "../../src/sources/lever.js";
import {
  AuthFailedError,
  ForbiddenError,
  MalformedResponseError,
  RateLimitedError,
  TransientSourceError,
  UnexpectedStatusError,
} from "../../src/sources/types.js";

// ---------------------------------------------------------------------------
// Fixtures: real, live-captured Lever Postings API responses
// (`GET https://api.lever.co/v0/postings/{company}?mode=json`), each trimmed
// down to a handful of real records (fields untouched, including `lists`
// and `additionalPlain` -- nothing stripped out of these records beyond
// which postings were kept) -- see __fixtures__/lever-real-response-outreach.json
// and __fixtures__/lever-real-response-palantir.json, and lever.ts's
// top-of-file comment for how they were captured and what was cross-checked
// before any mapping was written.
//
// Outreach's three were chosen to span `salaryRange` presence (two of three
// have it, one doesn't) and `workplaceType` (`remote` and `hybrid`).
// Palantir's five were chosen to span every real `categories.commitment`
// value observed on Palantir's board specifically: Full-time, Contractor,
// Internship, Fixed-Term, Scholarship -- proving both that the values that
// map cleanly (Full-time, Contractor) do, and that the ones that don't
// (Internship/Fixed-Term/Scholarship) are left undefined rather than
// guessed at. This is NOT a claim that these are the only
// `categories.commitment` values that exist anywhere on Lever -- see
// `mapCommitment`'s doc comment in lever.ts for why that field turned out
// to be a per-company-configurable category, not a fixed enum, and the
// separate handcrafted tests below (search "synthetic, not fixture-derived")
// that exercise the substring-matching rule against values real boards were
// later found to use that neither of these two fixtures happens to contain.
// Palantir's Backend Software Engineer posting (1345438c-...) additionally
// carries real `lists` sections titled "What We Require" and "Technologies
// We Use" -- used below to prove requirements text that exists ONLY in
// `lists`, not in `descriptionPlain`, still ends up in `description` and is
// still found by keyword filtering.
//
// Two more fixtures, added after an adversarial review found real cases
// neither outreach's nor palantir's fixture happened to cover:
//
// __fixtures__/lever-real-response-binance.json -- four real postings.
// 8f870d45-... has `location: "South East Asia"` but `allLocations:
// ["South East Asia", "Taiwan, Taipei", "Hong Kong"]` (a "Taipei" search
// must match it even though "Taipei" never appears in `location` itself);
// 3a2ca7e0-... has 2 allLocations entries; ed0cabf1-... has exactly 1 (the
// ordinary single-location case, unchanged from before this fix). The 4th,
// 909abbaa-... ("Operations Manager - South Africa"), is a real posting
// whose "Responsibilities" list contains literal escaped comparison
// operators in ordinary body text -- "fraud rate (&lt;0.05% target)" and
// "reconciliation (&gt;99.5% match)" -- found specifically to prove
// `lever.ts`'s own call sites into `htmlToPlainText` (not just the shared
// helper's default) pass `doubleEncoded: false` correctly.
//
// __fixtures__/lever-real-response-matchgroup.json -- one real posting
// (dcc0335f-..., Match Group / Tinder) with `descriptionPlain: ""`,
// `additionalPlain: ""`, and `lists: []`, whose only real text lives in the
// HTML `description` field -- proving `buildDescription`'s fallback to
// `htmlToPlainText(item.description)` actually fires and actually recovers
// that text, rather than this record silently landing in `skipped`.
//
// Never hand-build a fixture for the success/skip paths below -- derive
// from these files.
// ---------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: fixture JSON's shape is whatever the real captured response contains; tests below read specific fields off it directly.
type LeverFixture = any[];

function loadFixture(name: string): LeverFixture {
  const path = fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf-8")) as LeverFixture;
}

const outreachFixture = loadFixture("lever-real-response-outreach.json");
const palantirFixture = loadFixture("lever-real-response-palantir.json");
const binanceFixture = loadFixture("lever-real-response-binance.json");
const matchgroupFixture = loadFixture("lever-real-response-matchgroup.json");

if (outreachFixture.length !== 3) {
  throw new Error(
    `expected the outreach fixture to have 3 postings, got ${outreachFixture.length}`,
  );
}
if (palantirFixture.length !== 5) {
  throw new Error(
    `expected the palantir fixture to have 5 postings, got ${palantirFixture.length}`,
  );
}
if (binanceFixture.length !== 4) {
  throw new Error(`expected the binance fixture to have 4 postings, got ${binanceFixture.length}`);
}
if (matchgroupFixture.length !== 1) {
  throw new Error(
    `expected the matchgroup fixture to have 1 posting, got ${matchgroupFixture.length}`,
  );
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

/** Maps company slug -> canned Response, so tests can mock a multi-company
 * search() by slug rather than by call order. */
function fetchByCompany(responses: Record<string, () => Response>): typeof fetch {
  // biome-ignore lint/suspicious/noExplicitAny: fetch's own `input` parameter type (RequestInfo | URL) is wider than this stub needs to model.
  return vi.fn(async (input: any) => {
    const url = input instanceof URL ? input : new URL(String(input));
    const match = /\/postings\/([^/]+)/.exec(url.pathname);
    const company = match?.[1];
    const responder = company ? responses[company] : undefined;
    if (!responder) {
      throw new Error(`test fetch stub: no mocked response for URL ${url.toString()}`);
    }
    return responder();
    // biome-ignore lint/suspicious/noExplicitAny: vi.fn()'s inferred mock type doesn't structurally match `typeof fetch`; this stub stands in for the global fetch.
  }) as any;
}

function makeSource(fetchImpl: typeof fetch, companies: string[] = ["outreach"]) {
  return new LeverSource({ companies, fetchImpl });
}

/** A structurally-complete-but-otherwise-blank posting, for tests that need
 * to isolate one field's behavior (a specific `categories` shape, a
 * specific `workplaceType`/`salaryRange`) without a real fixture's
 * unrelated fields getting in the way. Module-scoped so every describe
 * block below can use it. */
function makeMinimalPosting(overrides: Record<string, unknown>) {
  return {
    id: "22222222-2222-2222-2222-222222222222",
    text: "Some Role",
    hostedUrl: "https://jobs.lever.co/acme/22222222-2222-2222-2222-222222222222",
    descriptionPlain: "Do the work.",
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("LeverSource — mapping against real captured responses", () => {
  it("returns a non-empty jobs array for a real response", async () => {
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs } = await source.search({});

    expect(jobs.length).toBeGreaterThan(0);
  });

  it("skipRate is not 1.0 for a real response", async () => {
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { skipRate } = await source.search({});

    expect(skipRate).not.toBe(1);
  });

  it("maps every real record from both fixtures into jobs, none skipped", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse(outreachFixture),
      palantir: () => jsonResponse(palantirFixture),
    });
    const source = makeSource(fetchImpl, ["outreach", "palantir"]);

    const { jobs, skipped, skipRate } = await source.search({});

    expect(skipped).toHaveLength(0);
    expect(skipRate).toBe(0);
    expect(jobs).toHaveLength(8);
  });

  it("honestly reports skipRate 1 (not a silent empty result) for records that are genuinely unmappable, with a reason that names the real cause", async () => {
    // Real Lever records are never structurally broken (verified fact about
    // this API, same as Greenhouse) so there's no real fixture that
    // provokes skipRate 1. What's genuinely unmappable is a structurally
    // broken record: no `id`, and a `createdAt` that isn't a number. Both
    // handcrafted deliberately (not derived from a fixture), because real
    // Lever responses never look like this.
    const brokenPostings = [
      { text: "Broken A", hostedUrl: "https://x/1", descriptionPlain: "hi" }, // no id
      {
        id: "abc-123",
        text: "Broken B",
        hostedUrl: "https://x/2",
        descriptionPlain: "hi",
        createdAt: "not-a-number",
      },
    ];
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse(brokenPostings),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped, skipRate } = await source.search({});

    expect(jobs).toHaveLength(0);
    expect(skipped).toHaveLength(2);
    expect(skipRate).toBe(1);
    expect(skipped[0]?.reason).toMatch(/missing id/);
    expect(skipped[1]?.reason).toMatch(/missing or non-numeric createdAt/);
  });

  it("sets company to the configured slug, since Lever's postings carry no company name field", async () => {
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs } = await source.search({});

    expect(jobs).toHaveLength(3);
    for (const job of jobs) {
      expect(job.company).toBe("outreach");
    }
  });

  it("folds descriptionPlain + lists + additionalPlain into description (not just the intro, and not the raw HTML description), so real requirements text survives", async () => {
    // The assertions below fail on a descriptionPlain-only implementation:
    // "At least two years of..." is real text from this exact posting's
    // "Our Vision of You:" list (__fixtures__/lever-real-response-outreach.json),
    // not present anywhere in descriptionPlain.
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs } = await source.search({});

    const job = jobs.find((j) => j.externalId === "9a24e6ad-3af2-4db0-a606-672946284b40");
    expect(job).toBeDefined();
    // Intro narrative, from descriptionPlain.
    expect(job?.description).toContain("Outreach, founded in 2014");
    // Requirements bullet, real text that exists ONLY inside this posting's
    // `lists[1].content` ("Our Vision of You:") -- proves `lists` actually
    // got folded in, not just descriptionPlain.
    expect(job?.description).toContain(
      "At least two years of sales lifecycle management, account management, or customer success experience",
    );
    // Closing/benefits text, real text from `additionalPlain`.
    expect(job?.description).toContain("Flexible time off");
    // The real fixture's HTML `description`/`lists[].content` for this
    // posting contain markup; the assembled result must not, since
    // `lists[].content` is HTML-stripped via the shared htmlToPlainText.
    expect(job?.description).not.toContain("<div>");
    expect(job?.description).not.toContain("<strong");
    expect(job?.description).not.toContain("<ul");
    expect(job?.description).not.toContain("<li");
  });

  it("falls back to the HTML description field when descriptionPlain, lists, and additionalPlain are all empty, instead of skipping the record", async () => {
    // Real Match Group / Tinder posting dcc0335f-... has descriptionPlain:
    // "", additionalPlain: "", lists: [] -- every plain-text field this
    // adapter would otherwise read is empty -- but a fully populated HTML
    // `description` field with the real posting text.
    const fetchImpl = fetchByCompany({ matchgroup: () => jsonResponse(matchgroupFixture) });
    const source = makeSource(fetchImpl, ["matchgroup"]);

    const { jobs, skipped } = await source.search({});

    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    // Real text recovered only via htmlToPlainText(item.description).
    expect(job?.description).toContain(
      "Design, build, and maintain scalable machine learning (ML) infrastructure",
    );
    expect(job?.description).toContain("Kafka");
    // HTML-stripped, like every other description-producing path here.
    expect(job?.description).not.toContain("<div>");
    expect(job?.description).not.toContain("<p ");
    expect(job?.description).not.toContain("<span");
  });

  it("maps commitment from categories.commitment where it unambiguously matches NormalizedJob's enum, case-insensitively", async () => {
    const fetchImpl = fetchByCompany({ palantir: () => jsonResponse(palantirFixture) });
    const source = makeSource(fetchImpl, ["palantir"]);

    const { jobs, skipped } = await source.search({});
    expect(skipped).toHaveLength(0);

    const byId = new Map(jobs.map((j) => [j.externalId, j]));
    // "Full-time" (Palantir's casing, lowercase t) -> "full-time"
    expect(byId.get("1345438c-ebfc-4fa5-b545-30c1414f317c")?.commitment).toBe("full-time");
    // "Contractor" -> "contract"
    expect(byId.get("fdcbb8ff-2a38-467f-9fdf-b80e1563d863")?.commitment).toBe("contract");
    // "Internship", "Fixed-Term", "Scholarship" have no unambiguous mapping
    // onto NormalizedJob's 3-value enum and must NOT be forced into the
    // nearest guess -- they stay undefined.
    expect(byId.get("774cf5c9-bf6a-4d77-bf60-d50ef1beb1a0")?.commitment).toBeUndefined(); // Internship
    expect(byId.get("e6be4159-c8d1-481d-ad15-13274861b795")?.commitment).toBeUndefined(); // Fixed-Term
    expect(byId.get("0ccbe620-a3ef-41d1-a5c4-68e56b3c91d0")?.commitment).toBeUndefined(); // Scholarship
  });

  it("maps commitment from Outreach's 'Full-Time' casing too (case-insensitive match)", async () => {
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs } = await source.search({});
    for (const job of jobs) {
      expect(job.commitment).toBe("full-time");
    }
  });

  it("maps locationType directly from workplaceType (remote/onsite/hybrid)", async () => {
    const fetchImpl = fetchByCompany({ palantir: () => jsonResponse(palantirFixture) });
    const source = makeSource(fetchImpl, ["palantir"]);

    const { jobs } = await source.search({});
    const byId = new Map(jobs.map((j) => [j.externalId, j]));

    expect(byId.get("1345438c-ebfc-4fa5-b545-30c1414f317c")?.locationType).toBe("onsite");
    expect(byId.get("fdcbb8ff-2a38-467f-9fdf-b80e1563d863")?.locationType).toBe("hybrid");
    expect(byId.get("0ccbe620-a3ef-41d1-a5c4-68e56b3c91d0")?.locationType).toBe("remote");
  });

  it("maps payType from salaryRange.interval when present, and leaves it undefined when salaryRange is absent", async () => {
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs } = await source.search({});
    const byId = new Map(jobs.map((j) => [j.externalId, j]));

    // Both have salaryRange.interval === "per-year-salary" in the real fixture.
    expect(byId.get("9a24e6ad-3af2-4db0-a606-672946284b40")?.payType).toBe("salary");
    expect(byId.get("3c27d8b2-bdef-4a0c-8507-092ef90fab33")?.payType).toBe("salary");
    // This one has no salaryRange at all in the real fixture.
    expect(byId.get("dc29c7f1-d7ef-431f-a35a-173dac2a4138")?.payType).toBeUndefined();
  });

  it("maps salaryRange from the same real min/max/currency/interval salaryRange object payType is derived from, and leaves it undefined when absent (ticket 6b5cc39)", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse(outreachFixture),
      acme: () => jsonResponse(matchgroupFixture),
    });
    const source = makeSource(fetchImpl, ["outreach", "acme"]);

    const { jobs, skipped } = await source.search({});
    expect(skipped).toHaveLength(0);
    const byId = new Map(jobs.map((j) => [j.externalId, j]));

    // Real Outreach fixture values.
    expect(byId.get("9a24e6ad-3af2-4db0-a606-672946284b40")?.salaryRange).toEqual({
      min: 120000,
      max: 165000,
      currency: "USD",
      interval: "per-year-salary",
    });
    expect(byId.get("3c27d8b2-bdef-4a0c-8507-092ef90fab33")?.salaryRange).toEqual({
      min: 210000,
      max: 260004,
      currency: "USD",
      interval: "per-year-salary",
    });
    // No salaryRange at all in the real fixture -- not fabricated.
    expect(byId.get("dc29c7f1-d7ef-431f-a35a-173dac2a4138")?.salaryRange).toBeUndefined();
    // Real Match Group fixture value (its own posting's only real text lives
    // in the HTML description fallback, but salaryRange is unrelated to that
    // -- still a real, present value).
    expect(byId.get("dcc0335f-d4bf-4919-bfab-490e8b3913f5")?.salaryRange).toEqual({
      min: 190000,
      max: 246000,
      currency: "USD",
      interval: "per-year-salary",
    });
  });

  it("never reintroduces enum-based skipping: a record with no commitment/workplaceType/salaryRange signal at all is still returned as a job, not skipped", async () => {
    // This is the regression this adapter most needs protecting against: if
    // someone re-adds a check like "skip when payType/commitment/
    // locationType is undefined", this test catches it. The record below is
    // otherwise perfectly well-formed (valid id, text, hostedUrl,
    // descriptionPlain, createdAt) and carries no categories/workplaceType/
    // salaryRange that could map to any of the three enums.
    const minimalPosting = {
      id: "11111111-1111-1111-1111-111111111111",
      text: "Some Role",
      hostedUrl: "https://jobs.lever.co/acme/11111111-1111-1111-1111-111111111111",
      descriptionPlain: "Do the work.",
      createdAt: 1_700_000_000_000,
      // deliberately no categories, no workplaceType, no salaryRange
    };
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse([minimalPosting]),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped, skipRate } = await source.search({});

    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(1);
    expect(skipRate).toBe(0);
    expect(jobs[0]?.payType).toBeUndefined();
    expect(jobs[0]?.commitment).toBeUndefined();
    expect(jobs[0]?.locationType).toBeUndefined();
    expect(jobs[0]?.salaryRange).toBeUndefined();
  });

  it("maps a per-hour salaryRange to salaryRange with that interval too (companion to the per-hour payType test below)", async () => {
    const posting = {
      id: "22222222-2222-2222-2222-222222222222",
      text: "Hourly Role",
      hostedUrl: "https://jobs.lever.co/acme/22222222-2222-2222-2222-222222222222",
      descriptionPlain: "Do the work.",
      createdAt: 1_700_000_000_000,
      salaryRange: { min: 20, max: 30, currency: "USD", interval: "per-hour" },
    };
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse([posting]) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped } = await source.search({});
    expect(skipped).toHaveLength(0);
    expect(jobs[0]?.payType).toBe("hourly");
    expect(jobs[0]?.salaryRange).toEqual({
      min: 20,
      max: 30,
      currency: "USD",
      interval: "per-hour",
    });
  });

  it("returns salaryRange undefined when min/max are missing/non-numeric even if currency/interval are present, never fabricating a partial range", async () => {
    const posting = {
      id: "33333333-3333-3333-3333-333333333333",
      text: "Partial Range Role",
      hostedUrl: "https://jobs.lever.co/acme/33333333-3333-3333-3333-333333333333",
      descriptionPlain: "Do the work.",
      createdAt: 1_700_000_000_000,
      salaryRange: { currency: "USD", interval: "per-year-salary" },
    };
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse([posting]) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped } = await source.search({});
    expect(skipped).toHaveLength(0);
    expect(jobs[0]?.salaryRange).toBeUndefined();
  });

  it("produces a stable externalId (Lever's posting id) across repeated calls, in the same order", async () => {
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const first = await source.search({});
    const second = await source.search({});

    const idsFirst = [...first.jobs, ...first.skipped].map((j) => j.externalId);
    const idsSecond = [...second.jobs, ...second.skipped].map((j) => j.externalId);
    expect(idsFirst).toEqual([
      "9a24e6ad-3af2-4db0-a606-672946284b40",
      "3c27d8b2-bdef-4a0c-8507-092ef90fab33",
      "dc29c7f1-d7ef-431f-a35a-173dac2a4138",
    ]);
    expect(idsFirst).toEqual(idsSecond);
  });

  it("requests mode=json for every configured company slug, with no credentials required", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse(outreachFixture),
      palantir: () => jsonResponse(palantirFixture),
    });
    const source = makeSource(fetchImpl, ["outreach", "palantir"]);

    await source.search({});

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const calls = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls as [URL, RequestInit][];
    const urls = calls.map(([url]) => url);
    expect(urls.some((u) => u.pathname.includes("/postings/outreach"))).toBe(true);
    expect(urls.some((u) => u.pathname.includes("/postings/palantir"))).toBe(true);
    for (const url of urls) {
      expect(url.searchParams.get("mode")).toBe("json");
    }
  });
});

describe("LeverSource — mapCommitment/mapLocationType/mapPayType edge cases (synthetic, not fixture-derived)", () => {
  // These postings are handcrafted, not pulled from any fixture -- same
  // discipline as greenhouse.test.ts's handcrafted broken records. They
  // exist specifically to pin down matching rules for real raw values that
  // don't happen to appear in either committed fixture: compound
  // `categories.commitment` strings a later cross-board check found (see
  // lever.ts's mapCommitment doc comment for exactly which real boards and
  // postings each of these came from), and the "on-site"/"per-hour"
  // spellings that Lever's own README documents but neither outreach's nor
  // palantir's real postings happened to use. Uses the module-scoped
  // `makeMinimalPosting` helper defined above.

  it.each([
    // [raw categories.commitment value, expected commitment, real source]
    ["Full-Time - Remote", "full-time", "Anchorage"],
    ["Full-Time - Hybrid", "full-time", "Anchorage"],
    ["Full Time Permanent", "full-time", "Anchorage"],
    [
      "Full Time Contractor",
      "contract",
      "cross-board review (contract wins over the full-time token)",
    ],
    ["Contract", "contract", "cross-board review"],
    ["Permanent", undefined, "cross-board review (permanence axis, not full/part/contract)"],
    ["Short Term", undefined, "cross-board review (permanence axis)"],
    [
      "Fixed Term",
      undefined,
      "cross-board review (space, not hyphen -- distinct raw string from 'Fixed-Term')",
    ],
    ["Apprenticeship", undefined, "cross-board review (distinct employment relationship)"],
  ] as const)("categories.commitment %j -> commitment %j (%s)", async (raw, expected, _source) => {
    const fetchImpl = fetchByCompany({
      outreach: () =>
        jsonResponse([makeMinimalPosting({ categories: { commitment: raw, location: "Remote" } })]),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped } = await source.search({});
    expect(skipped).toHaveLength(0);
    expect(jobs[0]?.commitment).toBe(expected);
  });

  it.each([
    ["on-site", "onsite"],
    ["on site", "onsite"],
    ["onsite", "onsite"],
  ] as const)("workplaceType %j -> locationType %j", async (raw, expected) => {
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse([makeMinimalPosting({ workplaceType: raw })]),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped } = await source.search({});
    expect(skipped).toHaveLength(0);
    expect(jobs[0]?.locationType).toBe(expected);
  });

  it("maps a per-hour salaryRange.interval to payType 'hourly' (never observed on a real posting, but the branch is real code, not dead code)", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () =>
        jsonResponse([
          makeMinimalPosting({
            salaryRange: { min: 20, max: 30, currency: "USD", interval: "per-hour" },
          }),
        ]),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped } = await source.search({});
    expect(skipped).toHaveLength(0);
    expect(jobs[0]?.payType).toBe("hourly");
  });
});

describe("LeverSource — merging across configured companies", () => {
  it("fetches every configured company and merges the results", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse(outreachFixture),
      palantir: () => jsonResponse(palantirFixture),
    });
    const source = makeSource(fetchImpl, ["outreach", "palantir"]);

    const { jobs, skipped } = await source.search({});

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(8);
  });

  it("filters client-side by keyword (Lever's postings endpoint has no server-side search)", async () => {
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse(outreachFixture) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped } = await source.search({ keywords: ["Product Management"] });

    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.externalId).toBe("3c27d8b2-bdef-4a0c-8507-092ef90fab33");
  });

  it("keyword filtering searches the full assembled description, not just descriptionPlain, so a skill named only in a requirements list still matches", async () => {
    // "Kafka" appears in Palantir's real Backend Software Engineer posting
    // (1345438c-...) ONLY inside its "Technologies We Use" `lists` section
    // -- verified absent from that same posting's descriptionPlain and
    // absent from every other record in this fixture. If keyword filtering
    // only searched descriptionPlain, this would return zero jobs instead
    // of one.
    const fetchImpl = fetchByCompany({ palantir: () => jsonResponse(palantirFixture) });
    const source = makeSource(fetchImpl, ["palantir"]);

    const { jobs, skipped } = await source.search({ keywords: ["Kafka"] });

    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.externalId).toBe("1345438c-ebfc-4fa5-b545-30c1414f317c");
  });

  it("filters client-side by location", async () => {
    const fetchImpl = fetchByCompany({ palantir: () => jsonResponse(palantirFixture) });
    const source = makeSource(fetchImpl, ["palantir"]);

    const { jobs, skipped } = await source.search({ location: "Paris" });

    expect(skipped).toHaveLength(0);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.externalId).toBe("774cf5c9-bf6a-4d77-bf60-d50ef1beb1a0");
  });

  it("location filtering matches against categories.allLocations, not just the single categories.location, so a city that appears only in allLocations still matches", async () => {
    // Real Binance posting 8f870d45-... has categories.location =
    // "South East Asia" (no "Taipei" substring anywhere in it) but
    // categories.allLocations = ["South East Asia", "Taiwan, Taipei",
    // "Hong Kong"]. A location-only search would find zero results here --
    // this is the exact under-match an adversarial review measured at 86%
    // on Binance's real board. 3a2ca7e0-... also has "Taiwan, Taipei" in its
    // allLocations (alongside "Asia"), so both match; ed0cabf1-... only
    // lists "Asia" and must not match.
    const fetchImpl = fetchByCompany({ binance: () => jsonResponse(binanceFixture) });
    const source = makeSource(fetchImpl, ["binance"]);

    const { jobs, skipped } = await source.search({ location: "Taipei" });

    expect(skipped).toHaveLength(0);
    expect(jobs.map((j) => j.externalId).sort()).toEqual(
      ["8f870d45-fa09-4ea6-b90f-fa5906412692", "3a2ca7e0-e2c9-4248-b8fe-0de5d05dee1c"].sort(),
    );
  });

  it("stores every entry from categories.allLocations on job.location, not just the one representative categories.location entry", async () => {
    const fetchImpl = fetchByCompany({ binance: () => jsonResponse(binanceFixture) });
    const source = makeSource(fetchImpl, ["binance"]);

    const { jobs } = await source.search({});
    const byId = new Map(jobs.map((j) => [j.externalId, j]));

    // Real allLocations: ["South East Asia", "Taiwan, Taipei", "Hong Kong"].
    // "Taiwan, Taipei" itself contains a comma, which is exactly why these
    // are joined with "; " rather than ", " -- a plain comma-join would be
    // indistinguishable from a 4th, 5th entry.
    expect(byId.get("8f870d45-fa09-4ea6-b90f-fa5906412692")?.location).toBe(
      "South East Asia; Taiwan, Taipei; Hong Kong",
    );
    // Ordinary single-location posting (allLocations has exactly 1 entry,
    // identical to categories.location) -- behavior unchanged from before
    // this fix, no semicolon, just the one location.
    expect(byId.get("ed0cabf1-90a5-4127-bcbd-54f2207a9a95")?.location).toBe("Asia");
  });

  it("returns the UNION of categories.location and categories.allLocations, not allLocations alone, when location isn't a member of allLocations (synthetic, not fixture-derived -- no real posting checked here happens to have this shape, but Lever's schema gives no guarantee location is ever a member of allLocations)", async () => {
    // A prior version of itemLocations preferred allLocations exclusively
    // whenever it was non-empty. Every one of this adapter's 12 committed
    // fixture postings happens to have `location` duplicated inside
    // `allLocations`, so that bug passed every existing test. This shape --
    // a `location` that names a real, distinct place `allLocations` doesn't
    // mention at all -- is exactly what an adversarial review found: it
    // would have made `job.location` become "Taiwan, Taipei; Hong Kong"
    // (silently dropping Portland) and a "Portland" search return zero
    // results, a regression against the pre-fix code, which always read
    // `location` and always matched.
    const posting = makeMinimalPosting({
      categories: {
        location: "Portland, OR",
        allLocations: ["Taiwan, Taipei", "Hong Kong"],
      },
    });
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse([posting]) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const all = await source.search({});
    expect(all.skipped).toHaveLength(0);
    expect(all.jobs[0]?.location).toBe("Portland, OR; Taiwan, Taipei; Hong Kong");

    const portland = await source.search({ location: "Portland" });
    expect(portland.jobs).toHaveLength(1);

    const taipei = await source.search({ location: "Taipei" });
    expect(taipei.jobs).toHaveLength(1);
  });

  it("filters out non-string entries in categories.allLocations instead of throwing (the raw API response is an unvalidated cast, so a malformed entry isn't ruled out at the type level)", async () => {
    const posting = makeMinimalPosting({
      categories: {
        location: "Remote",
        // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed to prove itemLocations tolerates a non-conforming raw API response.
        allLocations: ["Berlin", 42, null, "Paris"] as any,
      },
    });
    const fetchImpl = fetchByCompany({ outreach: () => jsonResponse([posting]) });
    const source = makeSource(fetchImpl, ["outreach"]);

    const { jobs, skipped } = await source.search({});

    expect(skipped).toHaveLength(0);
    expect(jobs[0]?.location).toBe("Remote; Berlin; Paris");
  });

  it("decodes a literal escaped '<'/'>' in real body text correctly end-to-end through LeverSource (not just through htmlToPlainText called directly), proving lever.ts's own call sites pass doubleEncoded: false", async () => {
    // Real Binance posting 909abbaa-...'s "Responsibilities" list contains
    // "fraud rate (&lt;0.05% target)" and "reconciliation (&gt;99.5%
    // match)" as ordinary prose, not markup. Under the correct (default,
    // single-encoded) pipeline these decode to literal "<"/">" with
    // nothing else disturbed; under the wrong (double-encoded) pipeline,
    // decoding "&lt;"/"&gt;" before stripping tags turns them into stray
    // "<"/">" characters that the tag-stripper then treats as real tag
    // delimiters, silently eating text between them and the next real
    // "<li>"/"</li>" boundary.
    const fetchImpl = fetchByCompany({ binance: () => jsonResponse(binanceFixture) });
    const source = makeSource(fetchImpl, ["binance"]);

    const { jobs, skipped } = await source.search({});
    const job = jobs.find((j) => j.externalId === "909abbaa-aa23-4607-960f-3fcaf8634ff0");

    expect(skipped).toHaveLength(0);
    expect(job).toBeDefined();
    expect(job?.description).toContain("reconciliation (>99.5% match)");
    expect(job?.description).toContain("fraud rate (<0.05% target)");
    // Nothing between the operator and the surrounding text was eaten --
    // the exact corruption the wrong pipeline produces.
    expect(job?.description).toContain(
      "Monitor fraud KPIs: fraud rate (<0.05% target), chargeback ratio",
    );
    expect(job?.description).not.toContain("&lt;");
    expect(job?.description).not.toContain("&gt;");
  });

  it("a 404 on one company is recorded as a SkippedRecord (that company's board doesn't exist) without discarding results from healthy companies", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse(outreachFixture),
      "does-not-exist": () =>
        new Response(JSON.stringify({ ok: false, error: "Document not found" }), { status: 404 }),
    });
    const source = makeSource(fetchImpl, ["does-not-exist", "outreach"]);

    const { jobs, skipped } = await source.search({});

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // A 404'd company must be recorded, not silently dropped (a bare
    // `continue`) -- otherwise it is indistinguishable from that employer
    // having zero open postings.
    expect(skipped).toEqual([
      {
        externalId: undefined,
        reason: 'Lever company "does-not-exist" has no board (HTTP 404) — check the company slug',
      },
    ]);
    expect(jobs).toHaveLength(3);
  });

  it("reports a nonzero skipRate, not 0, when every configured company 404s (nothing at all was fetched, but that fact is now visible)", async () => {
    const fetchImpl = fetchByCompany({
      "gone-1": () => new Response("Not Found", { status: 404 }),
      "gone-2": () => new Response("Not Found", { status: 404 }),
    });
    const source = makeSource(fetchImpl, ["gone-1", "gone-2"]);

    const { jobs, skipped, skipRate } = await source.search({});

    expect(jobs).toHaveLength(0);
    // Both 404s are recorded -- without this, a search covering only dead
    // Lever companies would look identical to a search that found nothing
    // at all (skipRate 0, skipped: []).
    expect(skipped).toEqual([
      {
        externalId: undefined,
        reason: 'Lever company "gone-1" has no board (HTTP 404) — check the company slug',
      },
      {
        externalId: undefined,
        reason: 'Lever company "gone-2" has no board (HTTP 404) — check the company slug',
      },
    ]);
    // skipped.length / (jobs.length + skipped.length) = 2 / 2 = 1, not 0 --
    // skipRate is not silently masking a fully-dead configuration.
    expect(skipRate).toBe(1);
  });

  it("a company with a real, legitimate empty board (HTTP 200, `[]`) contributes zero jobs without being treated as an error", async () => {
    // Real observed behavior: plaid, clari, highspot, and lever's own board
    // all 200'd with an empty array at the time this adapter was written --
    // a company that uses Lever but currently has no open postings, not a
    // 404 and not a malformed response.
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse(outreachFixture),
      plaid: () => jsonResponse([]),
    });
    const source = makeSource(fetchImpl, ["outreach", "plaid"]);

    const { jobs, skipped, skipRate } = await source.search({});

    expect(jobs).toHaveLength(3);
    expect(skipped).toHaveLength(0);
    expect(skipRate).toBe(0);
  });
});

describe("LeverSource — error classification", () => {
  it("classifies HTTP 401 as AuthFailedError (not retryable)", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => new Response("Unauthorized", { status: 401 }),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthFailedError);
    expect((err as AuthFailedError).kind).toBe("auth-failed");
    expect((err as AuthFailedError).retryable).toBe(false);
  });

  it("classifies HTTP 403 as ForbiddenError, distinct from AuthFailedError, and retryable", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => new Response("<html>blocked</html>", { status: 403 }),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err).not.toBeInstanceOf(AuthFailedError);
    expect((err as ForbiddenError).retryable).toBe(true);
  });

  it("classifies HTTP 429 as RateLimitedError (retryable) and reads Retry-After", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () =>
        new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "12" } }),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryable).toBe(true);
    expect((err as RateLimitedError).retryAfterMs).toBe(12_000);
  });

  it("classifies HTTP 500/503 as TransientSourceError (retryable)", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => new Response("Service Unavailable", { status: 503 }),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientSourceError);
    expect((err as TransientSourceError).retryable).toBe(true);
  });

  it("classifies a network failure (fetch rejects) as TransientSourceError", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: vi.fn()'s inferred mock type doesn't structurally match `typeof fetch`; this stub stands in for the global fetch.
    const fetchImpl = vi.fn().mockRejectedValue(new Error("ECONNRESET")) as any;
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientSourceError);
    expect((err as TransientSourceError).cause).toBeInstanceOf(Error);
  });

  it("classifies invalid JSON as MalformedResponseError (not retryable)", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => new Response("not json{{{", { status: 200 }),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MalformedResponseError);
    expect((err as MalformedResponseError).retryable).toBe(false);
  });

  it("classifies well-formed JSON with an unexpected shape (not an array) as MalformedResponseError", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => jsonResponse({ notWhatWeExpected: true }),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MalformedResponseError);
  });

  it("a lone 404'd company resolves to a recorded-skip (not thrown) result", async () => {
    // 404 is classified as UnexpectedStatusError (same as any other
    // unmapped 4xx -- see the 400 test below), but search() specifically
    // catches status 404 at the orchestration layer and treats it as "this
    // company has no board, move on" rather than rethrowing -- see the doc
    // comment in LeverSource#search. So even with only one (bad) company
    // configured, search() resolves normally instead of rejecting -- and
    // records why via a SkippedRecord rather than resolving to a result
    // indistinguishable from a legitimately empty search.
    const fetchImpl = fetchByCompany({
      "does-not-exist": () => new Response("Not Found", { status: 404 }),
    });
    const source = makeSource(fetchImpl, ["does-not-exist"]);

    const result = await source.search({});
    expect(result).toEqual({
      jobs: [],
      skipped: [
        {
          externalId: undefined,
          reason: 'Lever company "does-not-exist" has no board (HTTP 404) — check the company slug',
        },
      ],
      skipRate: 1,
    });
  });

  it("classifies an unmapped 4xx status (400) as UnexpectedStatusError (not retryable)", async () => {
    const fetchImpl = fetchByCompany({
      outreach: () => new Response("Bad Request", { status: 400 }),
    });
    const source = makeSource(fetchImpl, ["outreach"]);

    const err = await source.search({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnexpectedStatusError);
    expect((err as UnexpectedStatusError).status).toBe(400);
    expect((err as UnexpectedStatusError).retryable).toBe(false);
  });
});

describe("LeverSource construction", () => {
  it("throws when constructed with an empty companies list", () => {
    expect(() => new LeverSource({ companies: [] })).toThrow(/at least one company slug/);
  });
});

describe("createLeverSourceFromEnv", () => {
  it("throws when LEVER_COMPANIES is missing", () => {
    expect(() => createLeverSourceFromEnv({})).toThrow(/LEVER_COMPANIES/);
  });

  it("throws when LEVER_COMPANIES is empty/whitespace", () => {
    expect(() => createLeverSourceFromEnv({ LEVER_COMPANIES: "  , ," })).toThrow(/LEVER_COMPANIES/);
  });

  it("parses a comma-separated list, trimming whitespace", () => {
    const source = createLeverSourceFromEnv({
      LEVER_COMPANIES: " outreach, palantir ,wealthfront",
    });
    expect(source.dataSource).toBe("lever");
  });
});
