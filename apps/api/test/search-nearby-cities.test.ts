import { describe, expect, it, vi } from "vitest";
import { CITY_COORDINATES } from "../src/search/cityCoordinates.js";
import {
  NEARBY_CITY_RADIUS_MILES,
  compileNearbyCityMatchers,
  haversineMiles,
  nearbyCityExpansionWarnings,
  nearbySiblingCitiesFor,
} from "../src/search/nearbyCities.js";

/**
 * Pure tests for the "include nearby cities" matching engine (ticket
 * 2a1594a, epic d62da24). No database, no filter wiring -- that is ticket
 * 9cdd004, and the end-to-end "strict stays strict, the flag widens" tests
 * belong with it.
 *
 * PORTED from the reference app's metroAreas.test.ts
 * (.reference/llm-job-search-orchestrator/apps/api/src/sources/), which
 * pins regressions that app actually hit: every describe/it below through
 * "Juneau is correctly ambiguous" is carried over with only the import
 * paths and the function name (`compileMetroAreaMatchers` ->
 * `compileNearbyCityMatchers`) changed. Ticket numbers and review rounds
 * cited in them are the reference app's. The blocks after that are new
 * here, added for this ticket's acceptance criteria: the user-facing
 * warning function (which the reference tested only through its API
 * layer), "never throws", and the region-field rule pinned against more
 * than one separator and against a contains-anywhere check.
 */

/**
 * Dataset invariants (ticket e5e1aa1 review round 2, Required 3/D5). The
 * deleted hand-curated table had a test asserting exactly this CLASS of
 * thing for its own 20 strings ("every city is lowercase plain words, which
 * is what makes a bare \\b anchor correct") -- it was removed along with the
 * table instead of being re-pointed at the new, much larger dataset, which
 * left this module with LESS data-shape protection than when the data was
 * 20 hand-written literals. A test asserting all 51 state codes are present
 * would have caught the Hawaii gap (review round 2, D1) immediately, offline,
 * instead of needing a live report; a name-shape assertion would have
 * caught Juneau resolving to Wisconsin (D2) the same way.
 */
describe("CITY_COORDINATES -- dataset invariants", () => {
  it("has all 51 state codes (50 states + DC) -- would have caught the Hawaii gap", () => {
    const VALID_STATES = new Set([
      "AL",
      "AK",
      "AZ",
      "AR",
      "CA",
      "CO",
      "CT",
      "DE",
      "DC",
      "FL",
      "GA",
      "HI",
      "ID",
      "IL",
      "IN",
      "IA",
      "KS",
      "KY",
      "LA",
      "ME",
      "MD",
      "MA",
      "MI",
      "MN",
      "MS",
      "MO",
      "MT",
      "NE",
      "NV",
      "NH",
      "NJ",
      "NM",
      "NY",
      "NC",
      "ND",
      "OH",
      "OK",
      "OR",
      "PA",
      "RI",
      "SC",
      "SD",
      "TN",
      "TX",
      "UT",
      "VT",
      "VA",
      "WA",
      "WV",
      "WI",
      "WY",
    ]);
    const present = new Set(CITY_COORDINATES.map((r) => r.state));
    expect(present.size).toBe(51);
    for (const state of present) expect(VALID_STATES.has(state), state).toBe(true);
    for (const state of VALID_STATES) expect(present.has(state), state).toBe(true);
  });

  it("row count matches the header's documented count (19,670)", () => {
    // A row count drifting out of sync with the header's own claimed count
    // is a sign something was regenerated without the doc comment being
    // updated to match -- exactly what happened across this ticket's own
    // review rounds, caught here so it can't happen silently again.
    expect(CITY_COORDINATES.length).toBe(19670);
  });

  it("every name is lowercase letters/apostrophes/hyphens/spaces only, with no leftover stripped-suffix residue", () => {
    for (const { state, name } of CITY_COORDINATES) {
      expect(name, `${state}: "${name}"`).toMatch(/^[a-z][a-z' -]*$/);
      // The specific shape a BROKEN multi-word LSAD-suffix stripper leaves
      // behind ("Juneau city and borough" -> only "borough" stripped ->
      // "juneau city and") -- a trailing dangling function word is never a
      // real place name's own ending.
      expect(name, `${state}: "${name}"`).not.toMatch(/ (and|of|the|a|in|to|on)$/);
    }
  });

  it("every coordinate is finite and within the real US geographic range", () => {
    for (const { state, name, lat, lon, alandSqMi } of CITY_COORDINATES) {
      const label = `${state}: "${name}"`;
      expect(Number.isFinite(lat), label).toBe(true);
      expect(Number.isFinite(lon), label).toBe(true);
      expect(Number.isFinite(alandSqMi), label).toBe(true);
      // The 50 states + DC span roughly 17N (southern tip of the Big
      // Island, HI) to 72N (Point Barrow, AK), and 180W to 65W (the
      // Aleutians to the western edge of Maine) -- generous bounds, not a
      // tight bounding box, since the point is catching a wrong-hemisphere
      // or swapped-lat/lon bug, not validating precise geography.
      expect(lat, label).toBeGreaterThan(17);
      expect(lat, label).toBeLessThan(72);
      expect(lon, label).toBeGreaterThan(-180);
      expect(lon, label).toBeLessThan(-65);
      expect(alandSqMi, label).toBeGreaterThanOrEqual(0);
    }
  });

  it("MUTATION CHECK: the name-shape assertion actually catches the Juneau-class bug", () => {
    // Confirms the dangling-function-word check above is not vacuous: the
    // EXACT residue a broken multi-word stripper left behind for Juneau
    // ("Juneau city and borough" with only "borough" removed) is a string
    // that passes the plain charset check (it's all lowercase letters and
    // spaces) but must be caught by the trailing-function-word check, which
    // is the one that's actually load-bearing here.
    const brokenJuneau = "juneau city and";
    expect(brokenJuneau).toMatch(/^[a-z][a-z' -]*$/);
    expect(brokenJuneau).toMatch(/ (and|of|the|a|in|to|on)$/);
    expect(CITY_COORDINATES.some((r) => r.name === brokenJuneau)).toBe(false);
  });
});

function coordinateFor(name: string, state: string): { lat: number; lon: number } {
  const found = CITY_COORDINATES.find((c) => c.name === name && c.state === state);
  if (found === undefined) throw new Error(`test fixture problem: no ${name}, ${state} in dataset`);
  return found;
}

describe("haversineMiles", () => {
  it("is zero for the same point and symmetric for two different ones", () => {
    const seattle = coordinateFor("seattle", "WA");
    expect(haversineMiles(seattle.lat, seattle.lon, seattle.lat, seattle.lon)).toBe(0);
    const olympia = coordinateFor("olympia", "WA");
    const a = haversineMiles(seattle.lat, seattle.lon, olympia.lat, olympia.lon);
    const b = haversineMiles(olympia.lat, olympia.lon, seattle.lat, seattle.lon);
    expect(a).toBeCloseTo(b, 10);
  });

  it("matches Nicole's real measured Olympia/Seattle distances to within a few miles", () => {
    // Nicole's own great-circle measurements (git-bug e5e1aa1, 2026-10-10)
    // used different reference points per city than this dataset's Census
    // "internal point" (see nearbyCities.ts's NEARBY_CITY_RADIUS_MILES doc
    // comment) -- so these are NOT expected to match exactly, only to be
    // close enough that every accept/reject decision the ticket cites comes
    // out the same way. Her numbers: Olympia->Seattle 47.4, ->Bellevue 51.3,
    // ->Everett 72.7.
    const olympia = coordinateFor("olympia", "WA");
    const seattle = coordinateFor("seattle", "WA");
    const bellevue = coordinateFor("bellevue", "WA");
    const everett = coordinateFor("everett", "WA");

    const toSeattle = haversineMiles(olympia.lat, olympia.lon, seattle.lat, seattle.lon);
    const toBellevue = haversineMiles(olympia.lat, olympia.lon, bellevue.lat, bellevue.lon);
    const toEverett = haversineMiles(olympia.lat, olympia.lon, everett.lat, everett.lon);

    expect(toSeattle).toBeGreaterThan(40);
    expect(toSeattle).toBeLessThan(55);
    // The load-bearing fact behind "60, not 50": Bellevue is JUST past 50
    // miles from Olympia, not comfortably inside it.
    expect(toBellevue).toBeGreaterThan(50);
    expect(toBellevue).toBeLessThan(55);
    // And Everett is nowhere close to either radius.
    expect(toEverett).toBeGreaterThan(65);
  });
});

describe("the 60-mile radius (NEARBY_CITY_RADIUS_MILES)", () => {
  it("is 60, not 50 -- Bellevue is the reason", () => {
    expect(NEARBY_CITY_RADIUS_MILES).toBe(60);
    const olympia = coordinateFor("olympia", "WA");
    const bellevue = coordinateFor("bellevue", "WA");
    const everett = coordinateFor("everett", "WA");
    const toBellevue = haversineMiles(olympia.lat, olympia.lon, bellevue.lat, bellevue.lon);
    const toEverett = haversineMiles(olympia.lat, olympia.lon, everett.lat, everett.lon);
    // At 50 miles, Bellevue (just past 50) would be excluded while Seattle
    // (well under 50) is included -- the "visibly absurd" result the ticket
    // cites as the reason to go to 60 instead.
    expect(toBellevue).toBeGreaterThan(50);
    // 60 admits Bellevue...
    expect(toBellevue).toBeLessThanOrEqual(NEARBY_CITY_RADIUS_MILES);
    // ...and still excludes Everett.
    expect(toEverett).toBeGreaterThan(NEARBY_CITY_RADIUS_MILES);
  });

  it("the 60-mile boundary is a knife-edge, not a wide margin -- pins it tightly, not just directionally", () => {
    // Bellevue (51.8mi) and Everett (71.9mi) above survive almost ANY
    // threshold from 52 to 71 -- they don't exercise the actual boundary at
    // 60, they only prove the radius is "roughly 60-ish". Sixteen real WA
    // places sit within [57, 63] miles of Olympia (measured 2026-10-10
    // against this bundled dataset); the closest EXCLUDED one is Bothell at
    // 60.061 miles -- excluded by 1/16th of a mile -- and the closest
    // INCLUDED one near that edge is Brier at 59.519. This is the tightest
    // real pair available, and it's still not a coincidence to rely on for
    // an EXACT `<=` vs `<` mutation (no real place in this dataset sits at
    // precisely 60.000000 miles -- see this file's header for why a
    // different reference point moves a distance "by a few miles", which
    // means Bothell's specific 60.061 is itself an artifact of using the
    // Census internal point rather than, say, downtown Bothell; a few
    // dozen feet of difference in START point could flip which side of 60
    // it lands on). What this test DOES pin tightly: the acceptable
    // threshold window for a passing mutant shrinks from the ~19-mile gap
    // above to well under one mile.
    const olympia = coordinateFor("olympia", "WA");
    const brier = coordinateFor("brier", "WA");
    const bothell = coordinateFor("bothell", "WA");
    const toBrier = haversineMiles(olympia.lat, olympia.lon, brier.lat, brier.lon);
    const toBothell = haversineMiles(olympia.lat, olympia.lon, bothell.lat, bothell.lon);
    expect(toBrier).toBeLessThan(60);
    expect(toBothell).toBeGreaterThan(60);
    const siblings = nearbySiblingCitiesFor("Olympia");
    expect(siblings, "brier (59.5mi) must be IN").toContain("brier");
    expect(siblings, "bothell (60.06mi) must be OUT").not.toContain("bothell");
  });
});

describe("nearbySiblingCitiesFor -- Olympia's real acceptance-criteria case", () => {
  it("expands Olympia to Seattle, Tacoma, Lacey and Bellevue, and not Everett", () => {
    const siblings = nearbySiblingCitiesFor("Olympia");
    expect(siblings).toContain("seattle");
    expect(siblings).toContain("tacoma");
    expect(siblings).toContain("lacey");
    expect(siblings).toContain("bellevue");
    expect(siblings).not.toContain("everett");
  });

  it("is a strict superset of what the old hand-curated Seattle group contained, for Seattle itself", () => {
    // Ticket e5e1aa1: "a 50-mile radius already covers everything the
    // hand-built Seattle-Tacoma-Bellevue group contains... A radius is
    // strictly more generous than the curated table, for every city rather
    // than two." Pinning that the deleted table's own city list is still
    // fully covered at 60 miles.
    const siblings = nearbySiblingCitiesFor("Seattle");
    for (const city of ["bellevue", "kirkland", "redmond", "renton", "everett", "tacoma"]) {
      expect(siblings, city).toContain(city);
    }
  });

  it("never mixes Seattle and Los Angeles", () => {
    expect(nearbySiblingCitiesFor("Seattle")).not.toContain("los angeles");
    expect(nearbySiblingCitiesFor("Los Angeles")).not.toContain("seattle");
  });

  it("drops every city the phrase already names, so a two-city phrase expands to the remainder", () => {
    // "Bellevue" alone is deliberately not used here -- it is ambiguous
    // nationwide (11 states; see AMBIGUOUS_CITY_NAMES's doc comment) and so
    // does not resolve bare, a real, disclosed behavior change from ticket
    // 410e1a2's table. Tacoma is unambiguous and genuinely a Seattle
    // sibling, so it exercises the same "two named cities" path cleanly.
    const expanded = nearbySiblingCitiesFor("Seattle or Tacoma");
    expect(expanded).not.toContain("seattle");
    expect(expanded).not.toContain("tacoma");
    expect(expanded).toContain("kirkland");
  });

  it("is symmetric -- a (region-qualified) Bellevue search reaches Seattle", () => {
    // Bare "Bellevue" does not resolve (see the test above) -- qualified
    // with its region, same as any other nationally-ambiguous name, it
    // resolves normally and reaches its real siblings.
    expect(nearbySiblingCitiesFor("Bellevue, WA")).toContain("seattle");
  });
});

describe("compileNearbyCityMatchers -- the region guard, per posting", () => {
  function matchesAny(phrase: string, location: string): boolean {
    return compileNearbyCityMatchers(phrase).some((m) => m(location));
  }

  it("Olympia's expansion matches real Seattle/Tacoma/Lacey/Bellevue location shapes and rejects Everett", () => {
    for (const location of [
      "Seattle, WA",
      "Seattle, Washington",
      "Tacoma, WA",
      "Lacey, WA",
      "Bellevue, WA",
      "Bellevue, Washington",
    ]) {
      expect(matchesAny("Olympia", location), location).toBe(true);
    }
    expect(matchesAny("Olympia", "Everett, WA")).toBe(false);
    expect(matchesAny("Olympia", "Everett, Washington")).toBe(false);
  });

  it("matches the sibling-city location shapes that appear in this app's real data", () => {
    // Every one of these strings is copied from the owner's real scored
    // corpus (prep/match-results.json, written 2026-08-31) -- 29 of its 200
    // postings are Seattle-metro-but-not-Seattle, and these are the exact
    // spellings they use.
    for (const location of [
      "Bellevue, WA",
      "Bellevue, Washington",
      "Bellevue, WA, USA",
      "Bellevue, WA; Menlo Park, CA",
      "Bellevue, WA; Menlo Park, CA; New York, NY",
      "Bellevue, Washington; Chicago, Illinois; New York, New York",
      "Bellevue, Washington; San Francisco, California",
    ]) {
      expect(matchesAny("Seattle", location), location).toBe(true);
    }
  });

  it("a multi-city posting is judged on the field after ITS OWN city, not on the whole string", () => {
    // The concrete reason the guard is per-occurrence. A whole-string "does
    // this mention a foreign region" test would see "CA" and throw away a
    // job that really is in Bellevue -- 5 of the 29 real postings above.
    expect(matchesAny("Seattle", "Bellevue, WA; Menlo Park, CA")).toBe(true);
    // And the reverse: the Menlo Park half does not make it an LA job.
    expect(matchesAny("Los Angeles", "Bellevue, WA; Menlo Park, CA")).toBe(false);
  });

  it("rejects a same-named city in another region", () => {
    expect(matchesAny("Seattle", "Everett, MA")).toBe(false);
    expect(matchesAny("Seattle", "Everett, Massachusetts")).toBe(false);
    expect(matchesAny("Seattle", "Kirkland, Quebec, Canada")).toBe(false);
    expect(matchesAny("Los Angeles", "Pasadena, TX")).toBe(false);
    expect(matchesAny("Los Angeles", "Glendale, Arizona")).toBe(false);
    // Same cities, right region: still matched.
    expect(matchesAny("Seattle", "Everett, WA")).toBe(true);
    expect(matchesAny("Los Angeles", "Pasadena, California")).toBe(true);
  });

  it("rejects a same-named city whose trailing text hides the region (review finding F1, ticket 410e1a2)", () => {
    // The whole point of F1: whole-field equality required the field to BE
    // the region, so anything trailing it in the same field defeated the
    // guard entirely. Every one of these matched a Seattle/LA search before
    // the fix. "City, ST (suffix)" is not hypothetical -- the owner's real
    // corpus (prep/match-results.json) contains "New York, NY (HQ); San
    // Francisco, CA; Remote (US)".
    for (const location of ["Everett, MA 02149", "Everett, MA (HQ)", "Everett, MA (Hybrid)"]) {
      expect(matchesAny("Seattle", location), location).toBe(false);
    }
    expect(matchesAny("Seattle", "Redmond, OR 97756")).toBe(false);
    expect(matchesAny("Seattle", "Bellevue, NE 68005")).toBe(false);
    expect(matchesAny("Los Angeles", "Pasadena, TX 77501")).toBe(false);
    expect(matchesAny("Los Angeles", "Pasadena, TX (Hybrid)")).toBe(false);
    expect(matchesAny("Los Angeles", "Long Beach, NY - Hybrid")).toBe(false);
    // The original claimed-safe cases, re-pinned: no trailing text, and
    // still correctly rejected.
    expect(matchesAny("Seattle", "Redmond, Oregon")).toBe(false);
    expect(matchesAny("Seattle", "Bellevue, Nebraska")).toBe(false);
    // ...and the right region with the same trailing shapes still matches,
    // including a bare hyphen with no space before it -- "WA" is not one of
    // the ambiguous English-word codes, so it keeps resolving through a
    // hyphen exactly like it does through a space (fable review round 3).
    expect(matchesAny("Seattle", "Bellevue, WA (HQ)")).toBe(true);
    expect(matchesAny("Seattle", "Bellevue, WA 98004")).toBe(true);
    expect(matchesAny("Seattle", "Bellevue, WA-Remote")).toBe(true);
  });

  it("does not read a two-letter code that is also an English word out of prose", () => {
    expect(matchesAny("Seattle", "Bellevue, WA; in office 3 days")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, in office")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, or remote")).toBe(true);
  });

  it("does not read a hyphen-joined ambiguous word as a region code either", () => {
    expect(matchesAny("Seattle", "Tacoma, on-site")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, in-office")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, in-person")).toBe(true);
  });

  it("still resolves a non-ambiguous code through a bare hyphen", () => {
    expect(matchesAny("Los Angeles", "Burbank, IL-Hybrid")).toBe(false);
    expect(matchesAny("Los Angeles", "Burbank, Illinois-Hybrid")).toBe(false);
    expect(matchesAny("Los Angeles", "Burbank, CA-Hybrid")).toBe(true);
  });

  it("does not misread a lowercase hyphenated word as a region code either", () => {
    expect(matchesAny("Seattle", "Tacoma, co-located")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, co-working space")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, Co-op")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, hi-tech campus")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, CO-Hybrid")).toBe(false);
  });

  it("accepts the symmetric cost: a non-ambiguous code shouted in caps as prose (fable review round 5, ticket 410e1a2)", () => {
    // Restored (ticket e5e1aa1 review round 2, Required 7): dropped when
    // this file was rewritten for the distance-based redesign even though
    // `cityIsInRegions`/`regionOfField` -- the region guard itself -- were
    // not touched by that rewrite, so the behavior this test pins is
    // unchanged and it passes as-is. The all-caps discriminator can't tell
    // "real code written in caps" from "ordinary word shouted in caps for
    // emphasis" for a code that ISN'T on the ambiguous list -- there is no
    // version of this rule that closes both directions for the same token.
    // Pinned here (its own original comment's words) "so a future change
    // that flips it is a visible, deliberate decision."
    expect(matchesAny("Seattle", "Tacoma, CO-OP")).toBe(false);
    expect(matchesAny("Seattle", "Tacoma, WI-FI")).toBe(false);
    expect(matchesAny("Seattle", "Tacoma, HI-TECH")).toBe(false);
  });

  it("requires a nationally-ambiguous city to name its region positively (review finding F4, ticket 410e1a2)", () => {
    // "bellevue"/"everett"/"irvine" etc. are ambiguous across states in the
    // bundled dataset (AMBIGUOUS_CITY_NAMES -- ticket e5e1aa1's
    // generalization of the old table's hand-picked REGION_REQUIRED_CITIES,
    // which these same nine names came from), so a bare mention on the
    // POSTING side is not enough. Each of these matched before F4's fix.
    // Measured cost on the owner's real corpus: zero -- all 29 real
    // Bellevue postings spell WA/Washington out.
    expect(matchesAny("Los Angeles", "Santa Ana, Costa Rica")).toBe(false);
    expect(matchesAny("Los Angeles", "Irvine, Scotland")).toBe(false);
    expect(matchesAny("Los Angeles", "Irvine, United Kingdom")).toBe(false);
    expect(matchesAny("Los Angeles", "Glendale, Phoenix, AZ")).toBe(false);
    expect(matchesAny("Los Angeles", "Glendale, United States")).toBe(false);
    expect(matchesAny("Seattle", "Kirkland, Canada")).toBe(false);
    expect(matchesAny("Seattle", "Everett, Middlesex County")).toBe(false);
    expect(matchesAny("Seattle", "Everett, United States")).toBe(false);
    // Cost, stated rather than hidden: a genuinely in-metro posting naming
    // no region is missed -- exactly strict behavior.
    expect(matchesAny("Seattle", "Bellevue")).toBe(false);
    expect(matchesAny("Seattle", "Bellevue, USA")).toBe(false);
    expect(matchesAny("Seattle", "Redmond (Hybrid)")).toBe(false);
    // Unambiguous names (one state nationwide) keep the absence-passes rule.
    expect(matchesAny("Los Angeles", "Los Angeles, United States")).toBe(true);
    expect(matchesAny("Los Angeles", "West Hollywood")).toBe(true);
    expect(matchesAny("Seattle", "Tacoma, 98402")).toBe(true);
    expect(matchesAny("Seattle", "Seattle")).toBe(true);
  });

  it("gives the caller's OWN city the same lenient matching as its siblings (review finding F2, ticket 410e1a2)", () => {
    // The bug: the named city was skipped, so it got only criteria.ts's
    // literal matcher while every sibling got the region-guarded one. A
    // "Seattle, WA" search therefore matched "Bellevue, Washington" but not
    // "Seattle, Washington" -- its own city, differently punctuated. On the
    // owner's real corpus that cost 25 real Seattle-named postings. Ticket
    // e5e1aa1 preserves this by construction (see
    // `compileNearbyCityMatchers`'s own doc comment): the named city is
    // always within its own 60-mile radius, so it always gets the same
    // matcher its siblings do.
    expect(matchesAny("Seattle, WA", "Seattle, Washington")).toBe(true);
    expect(matchesAny("Seattle, WA", "Seattle, Washington, United States")).toBe(true);
    expect(matchesAny("Seattle, WA", "Seattle")).toBe(true);
    expect(matchesAny("Bellevue, WA", "Bellevue, Washington")).toBe(true);
    // Additive, not a replacement: the F1 guard still applies to the named
    // city, so trailing text does not defeat it either way.
    expect(matchesAny("Seattle, WA", "Seattle, WA (HQ)")).toBe(true);
    expect(matchesAny("Los Angeles, CA", "Los Angeles, California")).toBe(true);
    // And it does not become a way into another metro.
    expect(matchesAny("Seattle, WA", "Denver, CO")).toBe(false);
  });

  it("resolves a region-qualified ambiguous name to ITS OWN place, not to a different metro entirely", () => {
    // Deliberate behavior change from the old table: "Pasadena, TX" used to
    // select nothing (no group had it); now it resolves to the real
    // Pasadena, TX and expands to ITS OWN nearby cities, which do not
    // include Los Angeles.
    expect(matchesAny("Pasadena, TX", "Los Angeles, CA")).toBe(false);
    expect(matchesAny("Pasadena, TX", "Pasadena, Texas")).toBe(true);
  });

  it("returns no matchers for a phrase naming no city at all -- the flag is then a no-op", () => {
    expect(compileNearbyCityMatchers("Remote")).toEqual([]);
    expect(compileNearbyCityMatchers("EMEA")).toEqual([]);
    expect(compileNearbyCityMatchers("")).toEqual([]);
    expect(compileNearbyCityMatchers("  ")).toEqual([]);
  });

  it("compiled matchers are reusable -- a cached RegExp's lastIndex cannot leak between jobs", () => {
    const matchers = compileNearbyCityMatchers("Seattle");
    const run = () => matchers.some((m) => m("Bellevue, WA"));
    expect(run()).toBe(true);
    expect(run()).toBe(true);
    expect(run()).toBe(true);
  });
});

describe("fails closed AND visibly -- the actual bug this ticket fixes", () => {
  it("warns, rather than staying silent, when a typed city has no coordinate data", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const matchers = compileNearbyCityMatchers("Timbuktu");
    expect(matchers).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Timbuktu");
    warn.mockRestore();
  });

  it("warns with the candidate states when a bare name is ambiguous nationwide, rather than guessing one", () => {
    // "Boston" exists in GA, IN and MA -- this file has no population data
    // to break that tie, so it is reported, not guessed.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(compileNearbyCityMatchers("Boston")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0][0] as string;
    expect(message).toContain("boston");
    expect(message).toContain("MA");
    warn.mockRestore();

    // ...while adding the state resolves it normally.
    expect(compileNearbyCityMatchers("Boston, MA").length).toBeGreaterThan(0);
  });

  it("warns when a named region does not match any dataset entry for that city", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // "Seattle" has no entry outside WA in the dataset.
    expect(compileNearbyCityMatchers("Seattle, TX")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("does not warn for a blank phrase -- nothing was attempted", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    compileNearbyCityMatchers("");
    compileNearbyCityMatchers("   ");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("MUTATION CHECK: a phrase that DOES resolve never warns", () => {
    // Guards the warning condition itself -- if `matchers.length === 0` were
    // accidentally replaced with a condition that's also true for a
    // resolved phrase, this would catch it going red.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const matchers = compileNearbyCityMatchers("Olympia");
    expect(matchers.length).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("Hawaii is reachable at all (review round 2, D1) -- Honolulu resolves and expands", () => {
    // Before the fix, Hawaii's CDP-only data meant EVERY Hawaiian city,
    // Honolulu included, was absent from the dataset outright -- no state
    // suffix could rescue it, which is a worse version of this ticket's own
    // bug (a checkbox that LOOKS like a real option but silently does
    // nothing for a top-50-by-population US city).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const matchers = compileNearbyCityMatchers("Honolulu");
    expect(matchers.length).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    // Nearby Oahu cities should be pulled in; Hilo (on a different island,
    // the Big Island) should not be -- Oahu's longest axis is well under 60
    // miles, Hilo is roughly 200 miles away across open ocean.
    const siblings = nearbySiblingCitiesFor("Honolulu");
    expect(siblings).toContain("aiea");
    expect(siblings).not.toContain("hilo");
  });

  it("Juneau is correctly ambiguous (review round 2, D2) -- a bare mention does not silently pick Wisconsin", () => {
    // The actual bug this test guards: a broken LSAD-suffix stripper that
    // only removed the trailing word turned "Juneau city and borough" (AK)
    // into "juneau city and" -- not a key in the dataset at all -- which
    // left "juneau" looking like it had exactly one state (WI) when it
    // really has two (AK, WI). That false unambiguity meant a Juneau,
    // Alaska searcher who ticked the box would have silently gotten 200+
    // Wisconsin cities pulled in instead of an honest "add a state" report.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(compileNearbyCityMatchers("Juneau")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0][0] as string;
    expect(message).toContain("juneau");
    expect(message).toContain("AK");
    expect(message).toContain("WI");
    warn.mockRestore();
    // Qualified with its real state, it resolves to the real Alaska capital
    // -- never to Wisconsin.
    expect(compileNearbyCityMatchers("Juneau, AK").length).toBeGreaterThan(0);
    const alaskaSiblings = nearbySiblingCitiesFor("Juneau, AK");
    expect(alaskaSiblings).not.toContain("madison");
    expect(alaskaSiblings).not.toContain("watertown");
  });
});

describe("the region field is read immediately after the matched city, not anywhere in the string", () => {
  function matchesAny(phrase: string, location: string): boolean {
    return compileNearbyCityMatchers(phrase).some((m) => m(location));
  }

  it("each city in a real multi-city posting is judged on its OWN following field", () => {
    // Real reference-corpus strings (see nearbyCities.ts's header). A
    // contains-anywhere check would see "CA"/"NY"/"Illinois" and reject
    // these, or see "WA" and accept the foreign half; neither happens.
    expect(matchesAny("Seattle", "Bellevue, WA; Menlo Park, CA; New York, NY")).toBe(true);
    expect(
      matchesAny("Seattle", "Bellevue, Washington; Chicago, Illinois; New York, New York"),
    ).toBe(true);
    expect(matchesAny("Los Angeles", "Bellevue, WA; Menlo Park, CA; New York, NY")).toBe(false);
  });

  it("an in-set region elsewhere in the string does not rescue an out-of-set city", () => {
    // "WA" appears in the string, but not after Everett -- the field after
    // Everett is "MA", so that mention is foreign. Menlo Park is nowhere near
    // Seattle. Nothing should match.
    expect(matchesAny("Seattle", "Everett, MA; Menlo Park, CA; Remote, WA")).toBe(false);
    expect(matchesAny("Los Angeles", "Pasadena, TX; Remote, CA")).toBe(false);
    expect(matchesAny("Los Angeles", "Glendale, AZ; Remote (California)")).toBe(false);
  });

  it("an out-of-set region elsewhere in the string does not sink an in-set city", () => {
    expect(matchesAny("Seattle", "Everett, MA; Everett, WA")).toBe(true);
    expect(matchesAny("Seattle", "Kirkland, Quebec; Kirkland, WA")).toBe(true);
    expect(matchesAny("Los Angeles", "Pasadena, TX; Glendale, CA")).toBe(true);
  });

  it("a region in the NEXT ';' / '|' / '/' segment is never borrowed by the city before it", () => {
    // What this pins is the OUTCOME of "read only the text right after the
    // city", across the separator shapes real postings use. It does NOT
    // prove that regionAfter's cut at those characters is what produces it:
    // regionOfField's leading-words scan already stops at any separator, so
    // removing the cut passes this test too (shown in this port's review,
    // and in regionAfter's doc comment, which explains why). The
    // contains-anywhere mutation IS caught, by the test above and by the
    // "Everett / WA" cases here.
    expect(matchesAny("Seattle", "Bellevue, WA | Menlo Park, CA")).toBe(true);
    expect(matchesAny("Seattle", "Bellevue, WA / Menlo Park, CA")).toBe(true);
    expect(matchesAny("Seattle", "Everett, MA | Menlo Park, CA")).toBe(false);
    // The field after "Everett" here starts with a separator, so it names no
    // region; a nationally-ambiguous name then has no positive region and is
    // not expanded into, even though "WA" follows in the next segment.
    expect(matchesAny("Seattle", "Everett / WA")).toBe(false);
    expect(matchesAny("Seattle", "Everett | WA")).toBe(false);
    expect(matchesAny("Seattle", "Everett; WA")).toBe(false);
  });

  it("the remaining named collisions, right region vs. wrong region", () => {
    expect(matchesAny("Los Angeles", "Glendale, CA")).toBe(true);
    expect(matchesAny("Los Angeles", "Glendale, AZ")).toBe(false);
    expect(matchesAny("Seattle", "Kirkland, WA")).toBe(true);
    expect(matchesAny("Seattle", "Kirkland, Washington")).toBe(true);
    expect(matchesAny("Seattle", "Kirkland, QC")).toBe(false);
    expect(matchesAny("Los Angeles", "Pasadena, CA")).toBe(true);
    expect(matchesAny("Los Angeles", "Pasadena, Texas")).toBe(false);
  });
});

describe("nearbyCityExpansionWarnings -- the caller-facing, never-silent half", () => {
  it("returns a warning, alongside zero matchers, for a phrase naming no known city", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const phrase of ["Timbuktu", "Remote", "EMEA"]) {
      expect(compileNearbyCityMatchers(phrase), phrase).toEqual([]);
      const warnings = nearbyCityExpansionWarnings(phrase);
      expect(warnings.length, phrase).toBeGreaterThan(0);
      expect(warnings.join(" "), phrase).toContain(phrase);
    }
    // A Canadian phrase: the region guard knows "BC", the US-only dataset has
    // only Vancouver, WA -- so it reports the wrong-region reason, not a guess.
    expect(compileNearbyCityMatchers("Vancouver, BC")).toEqual([]);
    const canadian = nearbyCityExpansionWarnings("Vancouver, BC");
    expect(canadian).toHaveLength(1);
    expect(canadian[0]).toContain("vancouver");
    expect(canadian[0]).toContain("BC");
    warn.mockRestore();
  });

  it("names the candidate states for an ambiguous bare name instead of guessing", () => {
    const warnings = nearbyCityExpansionWarnings("Boston");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("boston");
    for (const state of ["GA", "IN", "MA"]) expect(warnings[0]).toContain(state);
  });

  it("names the region when the city does not exist there", () => {
    const warnings = nearbyCityExpansionWarnings("Seattle, TX");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("seattle");
    expect(warnings[0]).toContain("TX");
  });

  it("uses the same wording as compileNearbyCityMatchers' console.warn (one shared source)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    compileNearbyCityMatchers("Juneau");
    const logged = warn.mock.calls.map((c) => c[0] as string);
    warn.mockRestore();
    const returned = nearbyCityExpansionWarnings("Juneau");
    expect(returned.length).toBeGreaterThan(0);
    expect(logged).toHaveLength(returned.length);
    returned.forEach((message, i) => expect(logged[i]).toContain(message));
  });

  it("returns nothing for a resolved phrase or a blank one", () => {
    expect(nearbyCityExpansionWarnings("Olympia")).toEqual([]);
    expect(nearbyCityExpansionWarnings("Boston, MA")).toEqual([]);
    expect(nearbyCityExpansionWarnings("Pasadena, TX")).toEqual([]);
    expect(nearbyCityExpansionWarnings("")).toEqual([]);
    expect(nearbyCityExpansionWarnings("   ")).toEqual([]);
  });

  it("PARTIAL FAILURE, NOT JUST TOTAL FAILURE (ticket 9cdd004 fix): a multi-city phrase that resolves one city and leaves another ambiguous still warns about the unresolved one", () => {
    // The actual bug flagged in 2a1594a's review: "Seattle; Boston" expands
    // "Seattle" fine (so the phrase is NOT a total failure -- matchers is
    // non-empty), but "Boston" is ambiguous nationwide (GA, IN, MA) and used
    // to be dropped with no warning at all, because the old warning
    // condition only fired when the WHOLE phrase resolved to zero matchers.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const matchers = compileNearbyCityMatchers("Seattle; Boston");
    // Seattle half still expands normally -- the fix must not cost the part
    // that DID resolve.
    expect(matchers.length).toBeGreaterThan(0);
    expect(matchers.some((m) => m("Bellevue, WA"))).toBe(true);
    // ...but the Boston half must still surface a warning, not silence.
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls[0][0] as string;
    expect(logged).toContain("boston");
    for (const state of ["GA", "IN", "MA"]) expect(logged).toContain(state);
    warn.mockRestore();

    const warnings = nearbyCityExpansionWarnings("Seattle; Boston");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("boston");
    for (const state of ["GA", "IN", "MA"]) expect(warnings[0]).toContain(state);
  });

  it("PARTIAL FAILURE: a resolved city plus a wrong-region segment still warns about the wrong-region one", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // "Olympia" (unambiguous nationwide) resolves; "Seattle, TX" names a
    // region with no matching dataset entry for Seattle, so that second
    // mention is the unresolved segment here.
    const warnings = nearbyCityExpansionWarnings("Olympia; Seattle, TX");
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join(" ")).toContain("seattle");
    expect(warnings.join(" ")).toContain("TX");
    const matchers = compileNearbyCityMatchers("Olympia; Seattle, TX");
    expect(matchers.length).toBeGreaterThan(0);
    expect(warn.mock.calls.length).toBeGreaterThan(0);
    warn.mockRestore();
  });

  it("MUTATION CHECK: a phrase resolving every segment cleanly still warns about nothing, even with multiple cities", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(nearbyCityExpansionWarnings("Seattle; Olympia")).toEqual([]);
    expect(compileNearbyCityMatchers("Seattle; Olympia").length).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("PARTIAL FAILURE, UNRECOGNIZED TEXT (ticket 9cdd004 review round 2): a multi-city phrase with one real city and one unrecognized/typo'd segment still warns about the unrecognized one -- the original 'Olympia' bug, in multi-city form", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // "Olympai" is a typo -- not in the dataset under any spelling, unlike
    // "Boston"/"Juneau" above, which ARE known names, just ambiguous. The
    // old per-segment fix only caught known-but-ambiguous/wrong-region
    // names; a totally unrecognized segment still vanished the moment
    // "Seattle" resolved, because the main token scan just steps past an
    // unmatched word without recording anything.
    const matchers = compileNearbyCityMatchers("Seattle; Olympai");
    // Seattle half still expands normally.
    expect(matchers.length).toBeGreaterThan(0);
    expect(matchers.some((m) => m("Bellevue, WA"))).toBe(true);
    // The typo half must still surface a warning, not silence.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Olympai");
    warn.mockRestore();

    const warnings = nearbyCityExpansionWarnings("Seattle; Olympai");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Olympai");
  });

  it("standalone, a typo still warns exactly as before (regression guard for the fix above)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(compileNearbyCityMatchers("Olympai")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Olympai");
    warn.mockRestore();
    expect(nearbyCityExpansionWarnings("Olympai")).toHaveLength(1);
  });

  it("an unrecognized segment joined by 'or'/'and', not just ';', still warns", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(nearbyCityExpansionWarnings("Seattle or Notacity").join(" ")).toContain("Notacity");
    expect(nearbyCityExpansionWarnings("Seattle and Notacity").join(" ")).toContain("Notacity");
    expect(nearbyCityExpansionWarnings("Seattle / Notacity").join(" ")).toContain("Notacity");
    warn.mockRestore();
  });

  it("a comma that attaches a real region is NOT treated as a segment boundary -- no new false warning for 'City, ST'", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const phrase of ["Boston, MA", "Pasadena, TX", "Seattle, WA", "Vancouver, BC"]) {
      nearbyCityExpansionWarnings(phrase);
    }
    // Each of these already has its own expected warning behavior pinned
    // elsewhere in this file (clean for the first three, wrong-region for
    // the last) -- this test only pins that the segmenter's comma handling
    // doesn't ADD a spurious extra warning calling "MA"/"TX"/"WA"/"BC"
    // themselves unrecognized text.
    expect(nearbyCityExpansionWarnings("Boston, MA")).toEqual([]);
    expect(nearbyCityExpansionWarnings("Pasadena, TX")).toEqual([]);
    expect(nearbyCityExpansionWarnings("Seattle, WA")).toEqual([]);
    expect(nearbyCityExpansionWarnings("Vancouver, BC")).toHaveLength(1);
    warn.mockRestore();
  });

  it("a comma used as a genuine list separator between two bare city names still splits (no region follows it)", () => {
    // "Seattle, Portland": the field after the comma is "Portland", not a
    // region name, so this comma is a list separator -- both halves are
    // real, known cities (Portland just happens to be ambiguous
    // nationwide), so this must warn about Portland's ambiguity, not
    // "Portland" being unrecognized text.
    const warnings = nearbyCityExpansionWarnings("Seattle, Portland");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("portland");
  });

  it("never throws, on any input shape", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const phrase of [
      "",
      ",,,;;;|||///",
      "(((",
      "\\b.*[",
      "Seattle, ",
      ", WA",
      "Seattle, WA, WA, WA",
      "ÎLE-DE-FRANCE",
      "x".repeat(5000),
    ]) {
      expect(() => compileNearbyCityMatchers(phrase), phrase).not.toThrow();
      expect(() => nearbyCityExpansionWarnings(phrase), phrase).not.toThrow();
      expect(() => nearbySiblingCitiesFor(phrase), phrase).not.toThrow();
    }
    const matchers = compileNearbyCityMatchers("Seattle");
    for (const location of ["", "(((", "Bellevue, ", ",,,", "Bellevue, WA; ".repeat(1000)]) {
      expect(() => matchers.some((m) => m(location)), location).not.toThrow();
    }
    warn.mockRestore();
  });
});

/**
 * Ticket 0ccf9be: three accuracy gaps in the user-visible WARNING, found
 * during opus review of 9cdd004/eb99ac9 and deferred as out of scope there.
 *
 * NOT MATCHING-NEUTRAL, DESPITE THE "WARNING TEXT" FRAMING ABOVE -- review
 * round 1 of this ticket itself found that items 2-3's fixes change
 * `resolveCallerCities`'s resolution, and that map feeds
 * `compileNearbyCityMatchers` directly, so a caller phrase can expand to a
 * genuinely different (and, on inspection, more correct) set of real
 * matchers than before -- see "changes real matching, not just warning
 * text" below for the measured cases, and `regionAfterForCallerPhrase`'s /
 * `regionTokenSpan`'s own doc comments in nearbyCities.ts for the mechanism.
 * The POSTING-side guard (`cityIsInRegions`/`regionAfter`/`regionOfField`)
 * is untouched, so this file's own "fails closed AND visibly" and "the
 * region field is read..." blocks above still describe byte-identical
 * behavior for a given, already-resolved matcher against a posting.
 */
describe("warning-text accuracy (ticket 0ccf9be)", () => {
  it("item 1: a country name or traditional state abbreviation is not flagged as an unrecognized city", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(nearbyCityExpansionWarnings("Seattle, USA")).toEqual([]);
    expect(nearbyCityExpansionWarnings("Seattle, Wash.")).toEqual([]);
    expect(compileNearbyCityMatchers("Seattle, USA").length).toBeGreaterThan(0);
    expect(compileNearbyCityMatchers("Seattle, Wash.").length).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    // Matching itself is unaffected either way -- still resolves and
    // expands exactly like the plain "Seattle" case.
    expect(compileNearbyCityMatchers("Seattle, USA").some((m) => m("Bellevue, WA"))).toBe(true);
  });

  it("item 2: '|' is a phrase separator, same as ';' -- 'Seattle | Olympai' warns about Olympai", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const matchers = compileNearbyCityMatchers("Seattle | Olympai");
    // Seattle half still expands normally.
    expect(matchers.length).toBeGreaterThan(0);
    expect(matchers.some((m) => m("Bellevue, WA"))).toBe(true);
    // The typo half still surfaces a warning, matching "Seattle; Olympai".
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Olympai");
    warn.mockRestore();

    const warnings = nearbyCityExpansionWarnings("Seattle | Olympai");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Olympai");
  });

  it("item 3: a region cut short by 'and'/'or' is still recognized -- 'Salem, OR and X' does not flag Salem as ambiguous", () => {
    const warnings = nearbyCityExpansionWarnings("Salem, OR and X").join(" ");
    expect(warnings).not.toContain("multiple states");
    expect(warnings).not.toMatch(/"salem"/i);
    // Salem itself resolves to the real Salem, OR and expands normally.
    expect(compileNearbyCityMatchers("Salem, OR and X").length).toBeGreaterThan(0);
  });

  it("item 3, review round 1 fix: the 'and'/'or' region-field fix applies to splitPhraseIntoSegments's OWN comma check too, not just the main scan -- any OTHER state, not just 'OR', must not warn about the region text", () => {
    // "Salem, OR and X" above passed even before this fix, but only by
    // accident: "or" is ALSO one of splitPhraseIntoSegments's own separator
    // words, so "OR" never formed its own segment to begin with, regardless
    // of whether the comma-attachment check recognized it as a region. Any
    // other state exposes the real bug: the comma-check used plain
    // `regionAfter` (whose field read runs into "and"/"or" and gives up),
    // so the comma was treated as a genuine list separator and the region
    // text itself ("MA"/"WA"/"Texas") became its own segment, which then
    // failed `segmentNamesAnyKnownCity` and was misreported as an
    // unrecognized CITY name.
    expect(nearbyCityExpansionWarnings("Salem, MA and X").join(" ")).not.toMatch(/"MA"/);
    expect(nearbyCityExpansionWarnings("Seattle, WA and Portland, OR").join(" ")).not.toMatch(
      /"WA"|"OR"/,
    );
    expect(nearbyCityExpansionWarnings("Austin, Texas and Remote").join(" ")).not.toMatch(
      /"Texas"/,
    );
    // Each still resolves and expands its real city/cities normally.
    expect(compileNearbyCityMatchers("Salem, MA and X").length).toBeGreaterThan(0);
    expect(compileNearbyCityMatchers("Seattle, WA and Portland, OR").length).toBeGreaterThan(0);
    expect(compileNearbyCityMatchers("Austin, Texas and Remote").length).toBeGreaterThan(0);
    // "Seattle, WA and Portland, OR" resolves BOTH named cities -- not just
    // the first -- so it expands to both metros' siblings.
    expect(
      compileNearbyCityMatchers("Seattle, WA and Portland, OR").some((m) => m("Bellevue, WA")),
    ).toBe(true);
    expect(
      compileNearbyCityMatchers("Seattle, WA and Portland, OR").some((m) => m("Beaverton, OR")),
    ).toBe(true);
  });

  it("item 3: a full state NAME is recognized as region text, not re-scanned as its own (ambiguous) city", () => {
    for (const phrase of ["Seattle, Washington", "Salem, Oregon"]) {
      expect(nearbyCityExpansionWarnings(phrase), phrase).toEqual([]);
      expect(compileNearbyCityMatchers(phrase).length, phrase).toBeGreaterThan(0);
    }
    // Seattle, Washington still expands like plain "Seattle".
    expect(compileNearbyCityMatchers("Seattle, Washington").some((m) => m("Bellevue, WA"))).toBe(
      true,
    );
  });

  it("regression: genuine ambiguity/wrong-region cases still warn exactly as before", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(compileNearbyCityMatchers("Everett")).toEqual([]);
    expect(compileNearbyCityMatchers("Pasadena")).toEqual([]);
    warn.mockRestore();

    expect(nearbyCityExpansionWarnings("Everett").join(" ")).toMatch(/wa/i);
    expect(nearbyCityExpansionWarnings("Everett").join(" ")).toMatch(/ma/i);
    expect(nearbyCityExpansionWarnings("Pasadena").join(" ")).toMatch(/ca/i);
    expect(nearbyCityExpansionWarnings("Pasadena").join(" ")).toMatch(/tx/i);
    expect(nearbyCityExpansionWarnings("Seattle; Boston").join(" ")).toContain("boston");
    expect(nearbyCityExpansionWarnings("Seattle; Olympai").join(" ")).toContain("Olympai");
  });
});

/**
 * Ticket 0ccf9be, review round 1: this ticket's fixes are NOT limited to
 * warning text -- `resolveCallerCities`'s resolution feeds
 * `compileNearbyCityMatchers` directly, so fixing how it reads a region
 * field changes the real matcher set a search expands to. Pinned here,
 * explicitly, rather than left implicit in the warning-text tests above.
 * All of these are correctness fixes, not regressions: in each case the OLD
 * behavior was silently resolving (or failing to resolve) a city based on a
 * misread region field.
 */
describe("changes real matching, not just warning text (ticket 0ccf9be, review round 1)", () => {
  it("'Columbus, Ohio or Indianapolis, Indiana' no longer pulls in the Pittsburgh metro", () => {
    // Root cause: "Indiana" (the region text naming Indianapolis's own
    // state) is ALSO, completely separately, a real, UNAMBIGUOUS dataset
    // city name -- Indiana, PA. Before `regionTokenSpan` (this ticket),
    // the main scan resolved "Indianapolis" with region "IN", then walked
    // straight into the next token and resolved "indiana" a SECOND time as
    // its own, unrelated city, pulling every Indiana-PA/Pittsburgh-area
    // matcher into a search that never named Pittsburgh.
    const matchers = compileNearbyCityMatchers("Columbus, Ohio or Indianapolis, Indiana");
    // Exact count pinned so a future change to this behavior is visible,
    // not silent -- measured against the bundled dataset (2026-12-08).
    expect(matchers.length).toBe(398);
    expect(matchers.some((m) => m("Pittsburgh, PA"))).toBe(false);
    // The two cities actually named still resolve and expand normally.
    expect(matchers.some((m) => m("Indianapolis, IN"))).toBe(true);
    expect(matchers.some((m) => m("Columbus, OH"))).toBe(true);
  });

  it("'Salem, OR and X' goes from zero matchers to a real Oregon expansion", () => {
    // Before `regionAfterForCallerPhrase`: the region field read
    // "OR and X" as one piece, found no region, and Salem -- genuinely
    // ambiguous nationwide -- resolved to nothing at all.
    const matchers = compileNearbyCityMatchers("Salem, OR and X");
    expect(matchers.length).toBeGreaterThan(0);
    expect(matchers.some((m) => m("Portland, OR"))).toBe(true);
    expect(matchers.some((m) => m("Boston, MA"))).toBe(false);
  });

  it("'Seattle, Indiana' no longer silently expands to Indiana, PA's own metro", () => {
    // A region-field misread in the OTHER direction: before this fix,
    // "Indiana" resolved as the real, unambiguous city "Indiana, PA" (a
    // bare, single-state name), and "Seattle, Indiana" was read as two
    // separate cities rather than one ("Seattle" with a WRONG region named
    // after it). The fix correctly reads "Indiana" as Seattle's own
    // (mismatched) region field instead, so the phrase now resolves to
    // NOTHING (and warns) rather than silently expanding into Pennsylvania.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const matchers = compileNearbyCityMatchers("Seattle, Indiana");
    expect(matchers).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(nearbyCityExpansionWarnings("Seattle, Indiana").join(" ")).toContain("seattle");
    expect(nearbyCityExpansionWarnings("Seattle, Indiana").join(" ")).toContain("IN");
  });
});
