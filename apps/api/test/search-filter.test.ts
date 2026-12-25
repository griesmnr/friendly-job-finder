import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type MatchableJob,
  compileJobMatcher,
  isConfirmedRemote,
  makePhraseMatcher,
  passesMinSalary,
} from "../src/search/filter.js";
import { HimalayasSource } from "../src/sources/himalayas.js";

/** The same real, live-captured Himalayas fixture himalayas.test.ts uses --
 * see that file's own top-of-file comment. Loaded here too so this file's
 * end-to-end matcher test runs against real adapter output, not a
 * hand-built MatchableJob, for the one case that most needs it (ticket
 * 865a655's locationType review fix). */
function loadHimalayasFixture(): { jobs: unknown[] } {
  const path = fileURLToPath(
    new URL("./sources/__fixtures__/himalayas-real-response.json", import.meta.url),
  );
  return JSON.parse(readFileSync(path, "utf-8")) as { jobs: unknown[] };
}

// Pure tests of the deterministic live-search filter (ticket 615f83c). No
// database, no adapters. See src/search/filter.ts for the rules being
// pinned here, and test/search-run.test.ts for the filter wired into a
// whole run.

function job(overrides: Partial<MatchableJob> & { title: string }): MatchableJob {
  return { location: undefined, locationType: undefined, ...overrides };
}

function phraseMatches(phrase: string, haystack: string): boolean {
  const matcher = makePhraseMatcher(phrase);
  if (matcher === null) throw new Error(`phrase ${JSON.stringify(phrase)} compiled to null`);
  return matcher(haystack);
}

describe("makePhraseMatcher", () => {
  it("matches a phrase as whole words anywhere in the title, case-insensitively", () => {
    expect(phraseMatches("Software Engineer", "Senior Software Engineer II")).toBe(true);
    expect(phraseMatches("software engineer", "SOFTWARE ENGINEER")).toBe(true);
    expect(phraseMatches("Engineer", "Engineer, Payments")).toBe(true);
    expect(phraseMatches("Product Manager", "Senior Product Manager - Billing")).toBe(true);
  });

  it("TRUE NEGATIVE: 'Engineer' does not match 'Engineering Manager' (the named substring false positive)", () => {
    expect("Engineering Manager".toLowerCase().includes("engineer")).toBe(true); // a raw substring WOULD match
    expect(phraseMatches("Engineer", "Engineering Manager")).toBe(false);
    expect(phraseMatches("Engineer", "Reengineering Lead")).toBe(false);
    expect(phraseMatches("Software Engineer", "Software Engineering Manager")).toBe(false);
    expect(phraseMatches("Data Engineer", "Big Data Engineering Intern")).toBe(false);
  });

  it("TRUE NEGATIVE: a short phrase does not fire inside a longer word", () => {
    expect(phraseMatches("Nurse", "Nursery Teacher")).toBe(false);
    expect(phraseMatches("Analyst", "Psychoanalyst")).toBe(false);
  });

  it("requires the words of a multi-word phrase to be adjacent and in order", () => {
    expect(phraseMatches("Software Engineer", "Engineer, Software Platform")).toBe(false);
    expect(phraseMatches("Software Engineer", "Software Quality Engineer")).toBe(false);
  });

  it("treats any run of whitespace in the phrase or title as one space", () => {
    expect(phraseMatches("  Software   Engineer ", "Software Engineer")).toBe(true);
    expect(phraseMatches("Software Engineer", "Software  Engineer")).toBe(true);
  });

  it("handles phrases that start or end on non-word characters (C++, .NET)", () => {
    expect(phraseMatches("C++", "Senior C++ Engineer")).toBe(true);
    expect(phraseMatches("C++ Developer", "C++ Developer (Games)")).toBe(true);
    expect(phraseMatches(".NET Developer", "Senior .NET Developer")).toBe(true);
    expect(phraseMatches("C++", "Senior C Engineer")).toBe(false);
  });

  it("treats regex metacharacters in the phrase literally", () => {
    expect(phraseMatches("Engineer (Backend)", "Engineer (Backend)")).toBe(true);
    expect(phraseMatches("Engineer (Backend)", "Engineer Backend")).toBe(false);
    expect(phraseMatches("A.B", "AXB")).toBe(false);
  });

  it("documented false negatives: plurals and hyphenation variants do not match", () => {
    expect(phraseMatches("Engineer", "Engineers Wanted")).toBe(false);
    expect(phraseMatches("Frontend Engineer", "Front-End Engineer")).toBe(false);
  });

  it("returns null for a blank phrase, rather than a matcher that matches everything", () => {
    expect(makePhraseMatcher("")).toBeNull();
    expect(makePhraseMatcher("   ")).toBeNull();
  });
});

describe("isConfirmedRemote", () => {
  it("trusts a structured locationType over the location text", () => {
    expect(isConfirmedRemote({ locationType: "remote", location: "Seattle, WA" })).toBe(true);
    expect(
      isConfirmedRemote({ locationType: "hybrid", location: "Remote-friendly, Seattle" }),
    ).toBe(false);
    expect(isConfirmedRemote({ locationType: "onsite", location: "Remote" })).toBe(false);
  });

  it("falls back to the word 'remote' in the location text when locationType is unset", () => {
    expect(isConfirmedRemote({ location: "Remote - US" })).toBe(true);
    expect(isConfirmedRemote({ location: "US (Remote)" })).toBe(true);
    expect(isConfirmedRemote({ location: "Seattle, WA" })).toBe(false);
    expect(isConfirmedRemote({ location: "Remoteville, OH" })).toBe(false);
    expect(isConfirmedRemote({ location: undefined })).toBe(false);
  });
});

describe("passesMinSalary", () => {
  it("no threshold set (null/undefined) is a no-op, whatever the posting's own salary", () => {
    expect(passesMinSalary({ salaryRange: { min: 1, max: 1, interval: "PA" } }, null)).toBe(true);
    expect(passesMinSalary({ salaryRange: { min: 1, max: 1, interval: "PA" } }, undefined)).toBe(
      true,
    );
    expect(passesMinSalary({ salaryRange: undefined }, null)).toBe(true);
  });

  it("TRUE NEGATIVE: a known annual range entirely below the threshold is excluded", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 60_000, max: 80_000, interval: "1 YEAR" } }, 100_000),
    ).toBe(false);
    expect(
      passesMinSalary({ salaryRange: { min: 60_000, max: 80_000, interval: "PA" } }, 100_000),
    ).toBe(false);
  });

  it("a known annual range that overlaps/exceeds the threshold is NOT excluded (compares against max)", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 90_000, max: 110_000, interval: "1 YEAR" } }, 100_000),
    ).toBe(true);
    expect(
      passesMinSalary({ salaryRange: { min: 150_000, max: 200_000, interval: "PA" } }, 100_000),
    ).toBe(true);
    // exactly at the threshold passes (>=, not >)
    expect(
      passesMinSalary({ salaryRange: { min: 100_000, max: 100_000, interval: "PA" } }, 100_000),
    ).toBe(true);
  });

  it("no salary data at all is NEVER excluded, regardless of threshold", () => {
    expect(passesMinSalary({ salaryRange: undefined }, 100_000)).toBe(true);
    expect(passesMinSalary({ salaryRange: undefined }, 1_000_000)).toBe(true);
  });

  it("MONTHLY (Ashby-style): a monthly figure that would wrongly look 'too low' misread as annual is correctly annualized and NOT excluded", () => {
    // $11,700/month (the real Ramp internship stipend shape, ashby.ts) ==
    // $140,400/year -- well above a $100k threshold, but misreading the
    // raw 11,700 figure as if it were already annual would wrongly
    // exclude this posting.
    expect(
      passesMinSalary({ salaryRange: { min: 11_700, max: 11_700, interval: "1 MONTH" } }, 100_000),
    ).toBe(true);
  });

  it("MONTHLY (Ashby-style): a monthly figure that still annualizes BELOW the threshold is correctly excluded", () => {
    // $3,000/month == $36,000/year -- genuinely below a $100k threshold
    // even after correct annualization (proves this isn't just "never
    // exclude monthly postings").
    expect(
      passesMinSalary({ salaryRange: { min: 3_000, max: 3_000, interval: "1 MONTH" } }, 100_000),
    ).toBe(false);
  });

  it("HOURLY (USAJOBS PH): annualizes via the standard 2,080-hour work year", () => {
    // $100/hour * 2,080 == $208,000/year -- above a $100k threshold.
    expect(passesMinSalary({ salaryRange: { min: 100, max: 100, interval: "PH" } }, 100_000)).toBe(
      true,
    );
    // $20/hour * 2,080 == $41,600/year -- below a $100k threshold.
    expect(passesMinSalary({ salaryRange: { min: 20, max: 20, interval: "PH" } }, 100_000)).toBe(
      false,
    );
  });

  it("UNRECOGNIZED/ambiguous interval is NEVER excluded (safe default), even when the raw max reads as 'too low'", () => {
    // USAJOBS "PD" (Per Day) never reaches a real NormalizedJob in
    // practice (usajobs.ts's mapPayType refuses to map it), but this
    // function must not rely on that invariant: an unknown code must not
    // be treated as annual.
    expect(passesMinSalary({ salaryRange: { min: 50, max: 50, interval: "PD" } }, 100_000)).toBe(
      true,
    );
    // A missing interval is just as ambiguous as an unrecognized one.
    expect(passesMinSalary({ salaryRange: { min: 50, max: 50 } }, 100_000)).toBe(true);
    // Garbage/unparseable text.
    expect(
      passesMinSalary({ salaryRange: { min: 50, max: 50, interval: "whenever" } }, 100_000),
    ).toBe(true);
  });

  it("interval matching is case-insensitive and tolerant of surrounding whitespace", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 50_000, max: 50_000, interval: " pa " } }, 100_000),
    ).toBe(false);
    expect(
      passesMinSalary({ salaryRange: { min: 11_700, max: 11_700, interval: "1 month" } }, 100_000),
    ).toBe(true);
  });

  it("NON-USD currency is NEVER excluded, even when the raw max reads as 'too low' against a USD threshold (real Ashby Ramp fixture: GBP 60,000-82,000 at '1 YEAR')", () => {
    // Real posting from ashby-real-response-ramp.json: GBP 60,000-82,000
    // annually. 82,000 < 90,000 if compared raw against a $90k threshold,
    // but GBP 82,000 is roughly $104k -- well above it. This file has no
    // currency-conversion logic, so an explicitly non-USD currency must
    // be treated like an unrecognized interval (don't guess, don't
    // exclude), not compared straight against the USD threshold.
    expect(
      passesMinSalary(
        { salaryRange: { min: 60_000, max: 82_000, interval: "1 YEAR", currency: "GBP" } },
        90_000,
      ),
    ).toBe(true);
  });

  it("currency is case-insensitive, and an explicit USD currency still compares normally", () => {
    expect(
      passesMinSalary(
        { salaryRange: { min: 60_000, max: 82_000, interval: "1 YEAR", currency: "gbp" } },
        90_000,
      ),
    ).toBe(true);
    expect(
      passesMinSalary(
        { salaryRange: { min: 60_000, max: 80_000, interval: "1 YEAR", currency: "USD" } },
        100_000,
      ),
    ).toBe(false);
  });

  it("MISSING currency counts as USD, not as a different currency (USAJOBS sends no currency field at all)", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 60_000, max: 80_000, interval: "PA" } }, 100_000),
    ).toBe(false);
  });
});

// Ticket 1d9d78b: annualMultiplierForInterval only recognized "pa"/"ph" and
// Ashby's "<count> <unit>" shape, so Lever's "per-year-salary", Rippling's
// "YEAR" and Recruitee's "month"/"year" all fell through to null -- treated
// as ambiguous, never excluding, even though they are perfectly clear
// annual/monthly intervals. Each case below is the REAL literal an adapter
// emits (grepped off the adapter source and, where noted, a committed
// real-response fixture), not a synthetic stand-in, so a future adapter
// change that stops emitting this literal surfaces here rather than in the
// existing synthetic "unrecognized interval" test (which pins the opposite
// behavior and must keep passing unmodified).
describe("passesMinSalary: real per-adapter interval literals (ticket 1d9d78b)", () => {
  it("Lever's real 'per-year-salary' (lever.ts mapSalaryRange) annualizes and excludes a sub-threshold range", () => {
    // The exact posting committed in
    // __fixtures__/lever-real-response-outreach.json (cited at
    // lever.ts:763): {min: 120000, max: 165000, currency: "USD",
    // interval: "per-year-salary"}. At a $200,000 threshold, 165,000 is
    // below it -- this must now be excluded.
    expect(
      passesMinSalary(
        {
          salaryRange: { min: 120_000, max: 165_000, currency: "USD", interval: "per-year-salary" },
        },
        200_000,
      ),
    ).toBe(false);
  });

  it("Lever's real 'per-year-salary' does NOT exclude when the range clears the threshold", () => {
    expect(
      passesMinSalary(
        {
          salaryRange: { min: 190_000, max: 246_000, currency: "USD", interval: "per-year-salary" },
        },
        200_000,
      ),
    ).toBe(true);
  });

  it("Rippling's real 'YEAR' (rippling.ts mapSalaryRange, every numeric payRangeDetails entry observed) annualizes and excludes a sub-threshold range", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 60_000, max: 80_000, interval: "YEAR" } }, 100_000),
    ).toBe(false);
  });

  it("Rippling's real 'YEAR' does NOT exclude when the range clears the threshold", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 91_800, max: 180_000, interval: "YEAR" } }, 100_000),
    ).toBe(true);
  });

  it("Recruitee's real 'month' (recruitee.ts mapSalaryRange; real bunq/channable/nmbrs fixtures) annualizes and excludes a sub-threshold range", () => {
    // $3,000/month == $36,000/year -- below a $100k threshold.
    expect(
      passesMinSalary({ salaryRange: { min: 3_000, max: 3_000, interval: "month" } }, 100_000),
    ).toBe(false);
  });

  it("Recruitee's real 'month' does NOT exclude when the range clears the threshold (ticket 1d9d78b review F4 -- monthly is where a mis-annualization is most visible, at 12x)", () => {
    // $10,000/month == $120,000/year -- above a $100k threshold. If this
    // were ever wrongly compared as if $10,000 were already annual, it
    // would be wrongly excluded; annualizing correctly keeps it shown.
    expect(
      passesMinSalary({ salaryRange: { min: 10_000, max: 10_000, interval: "month" } }, 100_000),
    ).toBe(true);
  });

  it("Recruitee's real 'year' (recruitee.ts mapSalaryRange; real topicsoftwaredevelopment fixture) annualizes and excludes a sub-threshold range", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 60_000, max: 80_000, interval: "year" } }, 100_000),
    ).toBe(false);
  });

  it("Recruitee's real 'year' does NOT exclude when the range clears the threshold", () => {
    expect(
      passesMinSalary({ salaryRange: { min: 90_000, max: 150_000, interval: "year" } }, 100_000),
    ).toBe(true);
  });

  it("a bare unit with no count is the SAME shape for every unit, not just year/month actually seen (annualizes 'week' and 'hour' too)", () => {
    // No real adapter has sent a bare "week"/"hour" yet, but the fix is
    // "any bare unit name", not "year and month specifically" -- pin that
    // the generalization actually holds for all four units.
    expect(
      passesMinSalary({ salaryRange: { min: 1_000, max: 1_000, interval: "week" } }, 100_000),
    ).toBe(false); // $1,000/week * 52 == $52,000/year
    expect(passesMinSalary({ salaryRange: { min: 20, max: 20, interval: "hour" } }, 100_000)).toBe(
      false,
    ); // $20/hour * 2,080 == $41,600/year
  });

  it("Ashby's real 'NONE' sentinel (ticket 1d9d78b review F3) is UNRECOGNIZED and does not exclude, even at a threshold the raw max would read as 'too low'", () => {
    // Real literal, not synthetic: ashby-real-response-ramp.json carries
    // "interval": "NONE" on its EquityPercentage compensation components
    // (e.g. the fixture's feaef96f-... component) -- the one place in the
    // whole corpus where an adapter's raw response actually contains a
    // non-numeric sentinel for this field, rather than a plain unit name.
    // ashby.ts's own mapSalaryRange only ever reads a "Salary"-typed
    // component (never "EquityPercentage"), so "NONE" doesn't reach a real
    // NormalizedJob.salaryRange.interval through that adapter today -- but
    // annualMultiplierForInterval must not rely on that routing holding
    // forever, any more than it relies on usajobs.ts's own "PD" filtering
    // (see that interval's own comment above). This is exactly the real
    // adapter sentinel ticket 1d9d78b's own complaint named: the ambiguity
    // side was pinned only with synthetic strings ("PD", "whenever"), never
    // a real one.
    expect(passesMinSalary({ salaryRange: { min: 50, max: 50, interval: "NONE" } }, 100_000)).toBe(
      true,
    );
  });

  it("Lever's 'per-<unit>-salary' family extends beyond the one real literal seen, as an EXACT match against the closed set of four periods (not mapPayType's looser substring match -- see LEVER_STYLE_INTERVAL's own comment)", () => {
    // "per-month-salary"/"per-week-salary"/"per-hour-salary" have no real
    // fixture yet (only "per-year-salary" has been observed on any board
    // checked), but the parser is deliberately generic across the unit.
    expect(
      passesMinSalary(
        { salaryRange: { min: 3_000, max: 3_000, interval: "per-month-salary" } },
        100_000,
      ),
    ).toBe(false); // $3,000/month == $36,000/year
    expect(
      passesMinSalary(
        { salaryRange: { min: 10_000, max: 10_000, interval: "per-month-salary" } },
        100_000,
      ),
    ).toBe(true); // $10,000/month == $120,000/year
  });
});

// Ticket 865a655 review fix: Himalayas' real `salaryPeriod` enum
// ("annual"/"hourly"/"monthly"/"weekly"/"fortnightly") matched NONE of
// "pa"/"ph", ASHBY_STYLE_INTERVAL ("year"/"month"/"week"/"hour", no
// "-ly"), or LEVER_STYLE_INTERVAL -- so annualMultiplierForInterval
// returned null for every Himalayas posting and passesMinSalary admitted
// it regardless of the threshold, PERMISSIVELY: a $200,000 floor let
// through a real $75,000-$90,000/"annual" posting and a real
// $75-$95/"hourly" one (measured by running the adapter's own real
// fixture, test/sources/__fixtures__/himalayas-real-response.json,
// through compileJobMatcher). The two cases below are exactly those two
// real fixture postings' numbers, not synthetic stand-ins.
describe("passesMinSalary: Himalayas' real interval literals (ticket 865a655 review fix)", () => {
  // Second review round: the lookup added above was an UNGUARDED index into
  // a `Record<string, number>`, and it is the only one in this file reading
  // arbitrary upstream text. `constructor` and `__proto__` reached the
  // prototype chain and returned a function/object that is `!== undefined`,
  // so `max * multiplier` became NaN and `NaN >= floor` is false -- the
  // posting was WRONGLY EXCLUDED, contradicting the documented contract that
  // an unrecognized interval means "don't know", never "treat as zero".
  // Only these two keys reach it: `trimmed` is already lower-cased, so every
  // other prototype member arrives mixed-case and is correctly absent.
  it.each(["constructor", "__proto__"])(
    "treats the prototype-chain key %j as an UNRECOGNIZED interval (kept, not excluded) -- it must not resolve to a multiplier",
    (hostileInterval) => {
      expect(
        passesMinSalary(
          { salaryRange: { min: 500, max: 1_000, currency: "USD", interval: hostileInterval } },
          100_000,
        ),
      ).toBe(true);
    },
  );

  it("still treats a genuinely unknown period as 'don't know' (kept), so the guard did not become a blanket exclude", () => {
    expect(
      passesMinSalary(
        { salaryRange: { min: 500, max: 1_000, currency: "USD", interval: "biweekly" } },
        100_000,
      ),
    ).toBe(true);
  });

  it("Himalayas' real 'annual' (the Professional Engineer Civil fixture posting: $75,000-$90,000) is excluded by a $200,000 floor -- unrecognized before this fix, which silently admitted it", () => {
    expect(
      passesMinSalary(
        { salaryRange: { min: 75_000, max: 90_000, currency: "USD", interval: "annual" } },
        200_000,
      ),
    ).toBe(false);
  });

  it("Himalayas' real 'hourly' (the Principal Software Systems Engineer fixture posting: $75-$95/hr) is excluded by a $200,000 floor -- unrecognized before this fix, which silently admitted it", () => {
    // $95/hour * 2,080 == $197,600/year -- still below $200,000.
    expect(
      passesMinSalary(
        { salaryRange: { min: 75, max: 95, currency: "USD", interval: "hourly" } },
        200_000,
      ),
    ).toBe(false);
  });

  it("Himalayas' 'annual'/'hourly'/'monthly'/'weekly'/'fortnightly' all annualize correctly in BOTH directions, not just toward exclusion", () => {
    // annual: at the threshold passes, one dollar under fails.
    expect(
      passesMinSalary({ salaryRange: { min: 100_000, max: 100_000, interval: "annual" } }, 100_000),
    ).toBe(true);
    expect(
      passesMinSalary({ salaryRange: { min: 99_999, max: 99_999, interval: "annual" } }, 100_000),
    ).toBe(false);

    // hourly: $50/hour * 2,080 == $104,000/year.
    expect(
      passesMinSalary({ salaryRange: { min: 50, max: 50, interval: "hourly" } }, 100_000),
    ).toBe(true);
    expect(
      passesMinSalary({ salaryRange: { min: 40, max: 40, interval: "hourly" } }, 100_000),
    ).toBe(false);

    // monthly: $10,000/month * 12 == $120,000/year.
    expect(
      passesMinSalary({ salaryRange: { min: 10_000, max: 10_000, interval: "monthly" } }, 100_000),
    ).toBe(true);
    expect(
      passesMinSalary({ salaryRange: { min: 3_000, max: 3_000, interval: "monthly" } }, 100_000),
    ).toBe(false);

    // weekly: $2,500/week * 52 == $130,000/year.
    expect(
      passesMinSalary({ salaryRange: { min: 2_500, max: 2_500, interval: "weekly" } }, 100_000),
    ).toBe(true);
    expect(
      passesMinSalary({ salaryRange: { min: 1_000, max: 1_000, interval: "weekly" } }, 100_000),
    ).toBe(false);

    // fortnightly: $5,000/fortnight * 26 == $130,000/year.
    expect(
      passesMinSalary(
        { salaryRange: { min: 5_000, max: 5_000, interval: "fortnightly" } },
        100_000,
      ),
    ).toBe(true);
    expect(
      passesMinSalary(
        { salaryRange: { min: 2_000, max: 2_000, interval: "fortnightly" } },
        100_000,
      ),
    ).toBe(false);
  });

  it("is case-insensitive and tolerant of surrounding whitespace, same as every other recognized interval", () => {
    // $50/hour * 2,080 == $104,000/year -- above the $100,000 threshold.
    // If case/whitespace handling broke (interval fell through to
    // unrecognized), this would ALSO read true, but for the wrong
    // ("don't know, don't exclude") reason -- see the next assertion,
    // which only passes if "Hourly" was actually recognized and annualized.
    expect(
      passesMinSalary({ salaryRange: { min: 50, max: 50, interval: " Hourly " } }, 100_000),
    ).toBe(true);
    expect(
      passesMinSalary({ salaryRange: { min: 40, max: 40, interval: " Hourly " } }, 100_000),
    ).toBe(false);
  });
});

// Ticket 865a655, locationType review fix (Nicole's 2026-12-25 decision --
// see himalayas.ts's top-of-file comment and normalizeItem). The exact
// end-to-end scenario the opus reviewer measured BEFORE this decision:
// running this adapter's real fixture through the real compileJobMatcher
// with a location filled in (as the preferences UI actively encourages)
// plus remoteOk true matched 0 of 3 postings, because locationType was
// undefined on every Himalayas job and none of the fixture's titles/
// locations contain "Seattle". That is the single most likely way this
// feature would have read as broken to a real user. Asserting
// `locationType: "remote"` at the source level is what fixes it -- this
// test runs the REAL adapter, not a hand-built MatchableJob, so it
// exercises the actual fix, not a restatement of it.
describe("compileJobMatcher + HimalayasSource end to end (ticket 865a655, locationType review fix)", () => {
  it("nearLocations + remoteOk:true now matches every Himalayas posting via isConfirmedRemote, where it matched ZERO before locationType was asserted 'remote'", async () => {
    const fixture = loadHimalayasFixture();
    const source = new HimalayasSource({
      fetchImpl: async () =>
        new Response(JSON.stringify({ jobs: fixture.jobs }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const { jobs } = await source.search({ keywords: ["engineer"] });
    expect(jobs).toHaveLength(3);

    const matches = compileJobMatcher({
      // "Engineer" alone covers 2 of the 3 fixture titles; "Manager"
      // covers the third ("Manager, Resource Planning & Management
      // Division") -- both phrases together so rule 1 (TITLE) passes for
      // all three and rule 2 (LOCATION) is what's actually under test.
      titleInclude: ["Engineer", "Manager"],
      nearLocations: ["Seattle"],
      remoteOk: true,
    });

    // None of these three real postings' titles/locations mention
    // "Seattle" -- the ONLY reason any of them can match a "Seattle"
    // nearLocations filter is isConfirmedRemote admitting a
    // locationType: "remote" posting, same shared-matcher semantics every
    // other source already relies on.
    const matchCount = jobs.filter((job) => matches(job)).length;
    expect(matchCount).toBeGreaterThan(0);
    expect(jobs.every((job) => job.locationType === "remote")).toBe(true);
    for (const job of jobs) {
      expect(matches(job)).toBe(true);
    }
  });

  it("the same scenario with remoteOk:false still does not match on location alone (isConfirmedRemote is additive, not a location override) -- the shared matcher's own semantics for every other source are untouched", async () => {
    const fixture = loadHimalayasFixture();
    const source = new HimalayasSource({
      fetchImpl: async () =>
        new Response(JSON.stringify({ jobs: fixture.jobs }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const { jobs } = await source.search({ keywords: ["engineer"] });

    const matches = compileJobMatcher({
      titleInclude: ["Engineer", "Manager"],
      nearLocations: ["Seattle"],
      remoteOk: false,
    });

    for (const job of jobs) {
      expect(matches(job)).toBe(false);
    }
  });
});

describe("compileJobMatcher", () => {
  it("TRUE POSITIVES: a title matching any of several phrases passes", () => {
    const matches = compileJobMatcher({
      titleInclude: ["Software Engineer", "Technical Writer"],
      nearLocations: [],
      remoteOk: false,
    });
    expect(matches(job({ title: "Senior Software Engineer" }))).toBe(true);
    expect(matches(job({ title: "Technical Writer II" }))).toBe(true);
  });

  it("TRUE NEGATIVES: near-miss titles do not pass", () => {
    const matches = compileJobMatcher({
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: false,
    });
    expect(matches(job({ title: "Engineering Manager" }))).toBe(false);
    expect(matches(job({ title: "Director of Engineering" }))).toBe(false);
    expect(matches(job({ title: "Account Executive" }))).toBe(false);
  });

  it("an empty titleInclude matches nothing, even with no location restriction", () => {
    const matches = compileJobMatcher({ titleInclude: [], nearLocations: [], remoteOk: true });
    expect(matches(job({ title: "Software Engineer", locationType: "remote" }))).toBe(false);
  });

  it("blank title phrases are ignored rather than matching everything", () => {
    const matches = compileJobMatcher({ titleInclude: ["  "], nearLocations: [], remoteOk: false });
    expect(matches(job({ title: "Anything At All" }))).toBe(false);
  });

  it("with no nearLocations, location does not restrict at all (onsite anywhere passes)", () => {
    const matches = compileJobMatcher({
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
    });
    expect(
      matches(job({ title: "Software Engineer", location: "Tokyo", locationType: "onsite" })),
    ).toBe(true);
    expect(matches(job({ title: "Software Engineer", location: undefined }))).toBe(true);
  });

  describe("location + remote combinations (nearLocations non-empty)", () => {
    const remoteOk = compileJobMatcher({
      titleInclude: ["Software Engineer"],
      nearLocations: ["Seattle", "Portland, OR"],
      remoteOk: true,
    });
    const remoteNotOk = compileJobMatcher({
      titleInclude: ["Software Engineer"],
      nearLocations: ["Seattle", "Portland, OR"],
      remoteOk: false,
    });

    it("a posting in a listed location passes, whatever the work arrangement", () => {
      for (const matches of [remoteOk, remoteNotOk]) {
        expect(matches(job({ title: "Software Engineer", location: "Seattle, WA" }))).toBe(true);
        expect(
          matches(
            job({ title: "Software Engineer", location: "Portland, OR", locationType: "hybrid" }),
          ),
        ).toBe(true);
      }
    });

    it("TRUE NEGATIVE: a non-remote posting in an unlisted location fails despite a matching title", () => {
      for (const matches of [remoteOk, remoteNotOk]) {
        expect(
          matches(
            job({ title: "Software Engineer", location: "Austin, TX", locationType: "onsite" }),
          ),
        ).toBe(false);
        expect(matches(job({ title: "Software Engineer", location: "Austin, TX" }))).toBe(false);
        expect(matches(job({ title: "Software Engineer", location: undefined }))).toBe(false);
      }
    });

    it("a remote posting anywhere passes when remoteOk is true, regardless of nearLocations", () => {
      expect(
        remoteOk(
          job({ title: "Software Engineer", location: "Austin, TX", locationType: "remote" }),
        ),
      ).toBe(true);
      expect(remoteOk(job({ title: "Software Engineer", location: "Remote - US" }))).toBe(true);
    });

    it("the same remote posting fails when remoteOk is false", () => {
      expect(
        remoteNotOk(
          job({ title: "Software Engineer", location: "Austin, TX", locationType: "remote" }),
        ),
      ).toBe(false);
      expect(remoteNotOk(job({ title: "Software Engineer", location: "Remote - US" }))).toBe(false);
    });

    it("TRUE NEGATIVE: a hybrid posting outside the listed locations fails even with remoteOk", () => {
      expect(
        remoteOk(
          job({ title: "Software Engineer", location: "Remote / Austin", locationType: "hybrid" }),
        ),
      ).toBe(false);
    });

    it("TRUE NEGATIVE: a remote posting with a non-matching title still fails", () => {
      expect(
        remoteOk(job({ title: "Engineering Manager", location: "Remote", locationType: "remote" })),
      ).toBe(false);
    });

    it("location phrases use the same whole-word rule (no 'Portland, OR' inside 'Portland, ORE')", () => {
      expect(remoteNotOk(job({ title: "Software Engineer", location: "Portland, ORE" }))).toBe(
        false,
      );
      expect(remoteNotOk(job({ title: "Software Engineer", location: "Portland, Maine" }))).toBe(
        false,
      );
    });
  });

  // --------------------------------------------------------------------------
  // "include nearby cities" (ticket 9cdd004, epic d62da24): wiring
  // nearbyCities.ts's distance-based matcher into the real filter, behind
  // the opt-in expandNearbyCities flag. Pure unit tests only -- no
  // database, no preferences route. See test/preferences.test.ts for the
  // flag's persistence and test/search-nearby-cities.test.ts for the
  // matching engine's own exhaustive unit tests (region collisions, radius
  // edges, warnings); this block only proves the engine is wired through
  // compileJobMatcher correctly and that the flag off path is untouched.
  // --------------------------------------------------------------------------
  describe("expandNearbyCities (nearby-city expansion, opt-in)", () => {
    it("OFF BY DEFAULT: a phrase that WOULD expand with the flag on changes nothing when it is omitted or false", () => {
      // "Bellevue, WA" never literally says "Seattle" -- with the flag off
      // (the default), nearLocations: ["Seattle"] must not match it, exactly
      // as it never has.
      const flagOmitted = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Seattle"],
        remoteOk: false,
      });
      const flagFalse = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Seattle"],
        remoteOk: false,
        expandNearbyCities: false,
      });
      const flagTrue = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Seattle"],
        remoteOk: false,
        expandNearbyCities: true,
      });
      const bellevuePosting = job({ title: "Software Engineer", location: "Bellevue, WA" });

      expect(flagOmitted(bellevuePosting)).toBe(false);
      expect(flagFalse(bellevuePosting)).toBe(false);
      // Proves this phrase genuinely WOULD have expanded -- the flag, not
      // the phrase or the posting, is what made the difference above.
      expect(flagTrue(bellevuePosting)).toBe(true);
    });

    it('ON: a real-data-shaped Seattle-metro posting that never says "Seattle" now matches (reference app\'s own validation: 29 of 200 real postings had this shape)', () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Seattle"],
        remoteOk: false,
        expandNearbyCities: true,
      });

      // Real shapes from the reference corpus (see nearbyCities.ts's header
      // for the exact counts and company examples): single-city Bellevue
      // postings in a few different real punctuation/suffix styles, plus a
      // multi-city posting pairing Bellevue with an out-of-state office.
      expect(
        matches(job({ title: "Senior Software Engineer", location: "Bellevue, Washington" })),
      ).toBe(true);
      expect(matches(job({ title: "Software Engineer I", location: "Bellevue, WA" }))).toBe(true);
      expect(matches(job({ title: "Software Engineer", location: "Bellevue, WA, USA" }))).toBe(
        true,
      );
      expect(
        matches(
          job({
            title: "Senior Software Engineer",
            location: "Bellevue, WA; Menlo Park, CA",
          }),
        ),
      ).toBe(true);

      // A genuinely out-of-radius posting still does not match -- expansion
      // is additive, not "accept anything".
      expect(matches(job({ title: "Software Engineer", location: "Austin, TX" }))).toBe(false);
    });

    it("the caller's own literal phrase still matches first, unmodified, even with the flag on", () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Austin, TX"],
        remoteOk: false,
        expandNearbyCities: true,
      });
      expect(matches(job({ title: "Software Engineer", location: "Austin, TX" }))).toBe(true);
    });

    it('REGION COLLISION, WIRED THROUGH THE REAL FILTER: Everett, WA (in Seattle\'s radius) matches; Everett, MA (a different real place) does not, even though both are named "Everett"', () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Seattle"],
        remoteOk: false,
        expandNearbyCities: true,
      });

      expect(matches(job({ title: "Software Engineer", location: "Everett, WA" }))).toBe(true);
      expect(matches(job({ title: "Software Engineer", location: "Everett, MA" }))).toBe(false);
      // The region-collision guard survives even when both show up in the
      // same multi-city posting string (a real posting shape -- see
      // nearbyCities.ts's header).
      expect(
        matches(job({ title: "Software Engineer", location: "Everett, MA; Everett, WA" })),
      ).toBe(true);
      expect(
        matches(job({ title: "Software Engineer", location: "Everett, MA; Menlo Park, CA" })),
      ).toBe(false);
    });

    it("an empty nearLocations is still no restriction at all, flag on or off", () => {
      const flagOn = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: true,
      });
      expect(flagOn(job({ title: "Software Engineer", location: "Tokyo" }))).toBe(true);
      expect(flagOn(job({ title: "Software Engineer", location: undefined }))).toBe(true);
    });

    it("a phrase the matcher cannot expand (no coordinate data) still falls back to strict literal matching only", () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Remote"],
        remoteOk: false,
        expandNearbyCities: true,
      });
      expect(matches(job({ title: "Software Engineer", location: "Remote" }))).toBe(true);
      expect(matches(job({ title: "Software Engineer", location: "Bellevue, WA" }))).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // Minimum-salary threshold (ticket 4b7070d, epic 550f649's child 2): proves
  // `minAnnualSalaryUsd` is wired through the real filter correctly, on top
  // of title/location. `passesMinSalary`'s own describe block above already
  // exhaustively covers the annualization/ambiguous-interval rules; this
  // block only proves the wiring and that the salary rule combines with
  // title/location as an independent AND, not a replacement for either.
  // --------------------------------------------------------------------------
  describe("minAnnualSalaryUsd (minimum-salary threshold)", () => {
    it("omitted/null is a no-op: a title-matching posting with no salary data still passes", () => {
      const noThreshold = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
      });
      const explicitNull = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
        minAnnualSalaryUsd: null,
      });
      for (const matches of [noThreshold, explicitNull]) {
        expect(matches(job({ title: "Software Engineer" }))).toBe(true);
        expect(
          matches(
            job({
              title: "Software Engineer",
              salaryRange: { min: 10_000, max: 10_000, interval: "PA" },
            }),
          ),
        ).toBe(true);
      }
    });

    it("TRUE NEGATIVE: a title-matching posting with a known salary range entirely below the threshold is excluded", () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
        minAnnualSalaryUsd: 100_000,
      });
      expect(
        matches(
          job({
            title: "Senior Software Engineer",
            salaryRange: { min: 70_000, max: 85_000, interval: "1 YEAR" },
          }),
        ),
      ).toBe(false);
    });

    it("a posting whose range overlaps/exceeds the threshold still passes", () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
        minAnnualSalaryUsd: 100_000,
      });
      expect(
        matches(
          job({
            title: "Senior Software Engineer",
            salaryRange: { min: 95_000, max: 130_000, interval: "1 YEAR" },
          }),
        ),
      ).toBe(true);
    });

    it("a posting with no salary data at all is NEVER excluded, even with a high threshold", () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
        minAnnualSalaryUsd: 500_000,
      });
      expect(matches(job({ title: "Software Engineer", salaryRange: undefined }))).toBe(true);
    });

    it("still ANDs with title and location: a below-threshold posting with a matching title but unlisted location still fails on location, and a non-matching title always fails regardless of salary", () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: ["Seattle"],
        remoteOk: false,
        minAnnualSalaryUsd: 100_000,
      });
      // Salary alone would pass (above threshold), title matches, but
      // location is unlisted and not remote -- still excluded.
      expect(
        matches(
          job({
            title: "Software Engineer",
            location: "Austin, TX",
            salaryRange: { min: 150_000, max: 180_000, interval: "1 YEAR" },
          }),
        ),
      ).toBe(false);
      // Title doesn't match at all -- excluded regardless of a
      // comfortably-above-threshold salary.
      expect(
        matches(
          job({
            title: "Account Executive",
            location: "Seattle, WA",
            salaryRange: { min: 150_000, max: 180_000, interval: "1 YEAR" },
          }),
        ),
      ).toBe(false);
    });

    it("an unrecognized/ambiguous interval is NOT excluded even with a high threshold (safe default wired through)", () => {
      const matches = compileJobMatcher({
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
        minAnnualSalaryUsd: 500_000,
      });
      expect(
        matches(
          job({
            title: "Software Engineer",
            salaryRange: { min: 50, max: 50, interval: "PD" },
          }),
        ),
      ).toBe(true);
    });
  });
});
