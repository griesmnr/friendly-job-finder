/**
 * Local, zero-cost NEARBY-CITY EXPANSION for caller-supplied location
 * phrases -- ticket 2a1594a (epic d62da24), the pure matching engine only.
 *
 * PORTED from the reference app
 * (.reference/llm-job-search-orchestrator/apps/api/src/sources/
 * metroAreas.ts, where it was built by that app's ticket 410e1a2 and
 * replaced by its distance-based redesign, ticket e5e1aa1). The logic below
 * is the reference code unchanged apart from names (`compileMetroAreaMatchers`
 * -> `compileNearbyCityMatchers`) and the log prefix; the doc comments are
 * carried over with their cross-references updated. Ticket numbers, review
 * rounds ("F1", "D8", ...) and the measurements quoted throughout are the
 * REFERENCE app's -- kept because they are where each rule's evidence came
 * from, not because this repo re-ran them.
 *
 * NOT WIRED IN YET. Nothing in this app calls this module today. Hooking it
 * into the deterministic matcher (`filter.ts`'s location rule) behind an
 * opt-in preference flag is ticket 9cdd004; the preference field, the
 * checkbox and the warning display are later children of epic d62da24. The
 * contract that wiring must keep (the reference app's, carried forward):
 * expansion runs only when the user has ticked the box; with it off,
 * `nearLocations` matches byte-identically to today; and the caller's own
 * literal phrase matcher (`makePhraseMatcher`) is always compiled and
 * tested first, unmodified -- this module only ever ADDS matchers.
 *
 * ---------------------------------------------------------------------------
 * THE PROBLEM THIS EXISTS TO SOLVE
 * ---------------------------------------------------------------------------
 *
 * `makePhraseMatcher` (filter.ts, itself ported from the reference app's
 * criteria.ts) is literal, word-boundary-anchored substring matching. It has
 * no idea that a job in Bellevue is, to most Seattle-area job seekers, a
 * Seattle-area job.
 *
 * Measured in the reference app, not assumed. Against its owner's own real
 * scored corpus (`prep/match-results.json` there, written 2026-08-31 --
 * 200 postings that had already passed its default filter and been scored),
 * a strict `nearLocations: ["Seattle"]` search drops **29 of 200** postings
 * that are physically in the Seattle metro area but never say "Seattle":
 *
 *   - 22 single-city Bellevue postings (Databricks "Senior Software Engineer
 *     - Backend", Robinhood "Senior Software Engineer, Kubernetes Compute",
 *     Smartsheet "Senior Software Engineer I (Automation)", ...), written as
 *     "Bellevue, Washington" (12), "Bellevue, WA" (9) and "Bellevue, WA,
 *     USA" (1).
 *   - 7 multi-city postings pairing Bellevue with an out-of-state office:
 *     "Bellevue, WA; Menlo Park, CA" (3), "Bellevue, WA; Menlo Park, CA; New
 *     York, NY" (1), two Okta variants of "Bellevue, Washington; Chicago,
 *     Illinois; New York, New York" (the second adding "; Washington, DC"),
 *     and "Bellevue, Washington; San Francisco, California" (1).
 *
 * The reference app's first delivery (a hand-curated `METRO_AREA_GROUPS`
 * table) only ever covered two metros, so the checkbox silently did nothing
 * for every other city a user typed. A real user typed "Olympia" with the
 * box checked and got no effect, with no indication why. That silent no-op
 * is the bug this design exists to not repeat.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS OPT-IN, AND STAYS OPT-IN
 * ---------------------------------------------------------------------------
 *
 * Nicole raised both sides of it herself: some searchers want "Seattle" to
 * mean the metro area; others would be actively annoyed to be shown a
 * Kirkland commute they specifically did not want. There is no correct
 * default here, only a correct DEFAULT-PLUS-CHOICE: strict stays the
 * default, and this is a checkbox (epic d62da24).
 *
 * ---------------------------------------------------------------------------
 * WHY DISTANCE, NOT A CURATED METRO TABLE (reference ticket e5e1aa1)
 * ---------------------------------------------------------------------------
 *
 * The original design used hand-curated OMB/Census MSA groupings instead of
 * a radius specifically BECAUSE "an MSA is a published, checkable, stable
 * definition; '45 minutes by car' is neither." That reasoning was sound for
 * the two metros it covered, but it does not scale: building a verified MSA
 * entry for every US metro a searcher might type is unbounded hand-curation
 * work, and until it's done for a given city the checkbox for that city is a
 * silent no-op -- exactly the bug Olympia hit.
 *
 * Nicole's ruling (reference e5e1aa1, 2026-10-10): distance-based, 60 miles,
 * computed from a bundled city-coordinate dataset (`cityCoordinates.ts` --
 * see that file for provenance: the US Census Bureau's own Gazetteer place
 * file, the same public, checkable authority class the old table held
 * itself to). This covers every city in the dataset uniformly, rather than
 * only the handful someone has separately verified. The tradeoff it accepts
 * explicitly: straight-line distance is not commute distance ("Tacoma to
 * Everett is ~60 miles end to end, which is why the whole feature is a
 * checkbox") -- a radius just makes that caveat more visible, by computing a
 * number instead of curating a list, so this file says so again below rather
 * than letting the number imply a precision it does not have.
 *
 * ---------------------------------------------------------------------------
 * HOW IT WORKS
 * ---------------------------------------------------------------------------
 *
 * `compileNearbyCityMatchers(phrase)`:
 *
 *  1. Finds every city name `phrase` mentions (`resolveCallerCities`),
 *     disambiguating by a following region ("Everett, MA") where one is
 *     given, and resolving a bare ambiguous name ("Boston") only when the
 *     dataset has exactly one state for it -- see that function's doc
 *     comment for why an ambiguous bare name is left UNRESOLVED rather than
 *     guessed.
 *  2. For each resolved coordinate, scans the full bundled dataset
 *     (`cityCoordinates.ts`) once and collects every place within
 *     `NEARBY_CITY_RADIUS_MILES` miles (`haversineMiles`), grouped by name ->
 *     the set of states a within-radius instance was actually found in.
 *     This always includes the named city itself (distance 0), which is why
 *     a resolved phrase never produces zero matchers -- see
 *     `compileNearbyCityMatchers`'s own comment for what "zero matchers"
 *     therefore means.
 *  3. Builds one matcher per nearby name, using `cityIsInRegions` (the
 *     region guard) to reject a posting that places that name in a region
 *     outside the set just computed -- e.g. a Bellevue found only in WA
 *     within Olympia's radius still rejects a real "Bellevue, NE" posting.
 *
 * A phrase that resolves to NOTHING (no recognizable city, an ambiguous bare
 * name, or a named region the city doesn't actually have) produces zero
 * matchers -- the checkbox then does nothing for it, same as strict
 * matching alone -- but NEVER silently: `compileNearbyCityMatchers` emits a
 * `console.warn` (operator-visible), and `nearbyCityExpansionWarnings`
 * returns the same reasons as data for the caller to surface to the user.
 * Neither ever throws.
 *
 * ---------------------------------------------------------------------------
 * THE SAFETY MODEL: A REGION GUARD, WHOSE ONLY FAILURE IS NOT EXPANDING
 * ---------------------------------------------------------------------------
 *
 * City names are not unique. Everett is in Snohomish County, WA and also in
 * Massachusetts (pop. 49,075, Boston metro). Pasadena is in Los Angeles
 * County and also in Texas -- where it is prominent enough to be a namesake
 * of the Houston-Pasadena-The Woodlands, TX MSA (pop. 149,615). Glendale is
 * in LA County and also in Arizona (pop. 248,325, Phoenix metro). Kirkland
 * is in King County, WA and also in Quebec. A table of bare city names,
 * matched literally, would happily map a Boston-area job into a Seattle
 * search.
 *
 * So every nearby name carries the SPECIFIC region(s) it was found in within
 * radius, and a posting match is rejected when the text names a region
 * OUTSIDE that set immediately after the city. "Everett, MA" does not
 * satisfy a Seattle expansion; "Everett, WA" and "Everett, Washington" do.
 * The same guard runs on the CALLER's phrase (via `regionAfter`), so typing
 * "Pasadena, TX" resolves to Pasadena, TX's OWN nearby cities (a different,
 * real place with its own coordinates in the dataset) rather than quietly
 * selecting Los Angeles -- see `resolveCallerCities`'s doc comment.
 *
 * **Immediately after** is doing real work and is not a simplification of
 * "anywhere in the string". Seven of the 29 real postings above are
 * multi-city ("Bellevue, WA; Menlo Park, CA"), and a whole-string test would
 * see "CA", call the posting foreign, and drop a job that genuinely is in
 * Bellevue. So the guard reads only the comma-delimited field that follows
 * the matched city, cut at the first `;`/`|`/`/` -- i.e. the "WA" in
 * "Bellevue, WA; Menlo Park, CA". (What actually ENFORCES "only the
 * leading text" is `regionOfField`'s leading-words scan, not that cut --
 * the cut is redundant with it; see `regionAfter`'s doc comment.)
 *
 * That field is a region mention when it IS a region name/code ("WA",
 * "Washington") or BEGINS with one at a word boundary with a non-word after
 * it ("MA 02149", "MA (HQ)", "NY - Hybrid", "WA-Remote"). The leading-prefix
 * half is reference review finding F1: whole-field equality alone let
 * "Everett, MA 02149" and "Everett, MA (HQ)" through a Seattle search, and
 * "City, ST (suffix)" is a shape the reference corpus contains ("New York,
 * NY (HQ); San Francisco, CA; Remote (US)"). The non-word requirement is
 * what keeps the two-letter codes that are also English words from firing on
 * prose -- "Bellevue, in office 3 days" is not Indiana. A field that is
 * anything else ("USA", "98004", "Hybrid", nothing at all) is not a region
 * mention.
 *
 * A region mention that is absent is not the same as one that agrees. For
 * most names absence passes ("Seattle" alone is Seattle), but for a name
 * that is genuinely ambiguous NATIONWIDE -- found in more than one state
 * anywhere in the bundled dataset, not just within this search's radius -- a
 * POSTING must name an in-set region positively (`AMBIGUOUS_CITY_NAMES`;
 * see that constant's doc comment for the measured scale). That is what
 * rejects "Irvine, Scotland", "Kirkland, Canada" and "Everett, United
 * States" -- all of which the absence rule accepted, and the last of which
 * is a real shape (the reference app's Airbnb fixture has "Los Angeles,
 * United States").
 *
 * Known residual weaknesses, recorded rather than papered over:
 *  - A bare, region-less ambiguous city name in the CALLER's phrase is left
 *    UNRESOLVED rather than guessed (see `resolveCallerCities`). With 2,732
 *    of 12,827 names in the bundled dataset ambiguous across states
 *    (measured 2026-10-10 -- see `cityCoordinates.ts`), guessing a
 *    coordinate for one would risk computing "nearby" from the wrong place
 *    entirely (a bare "Boston" could mean Boston, MA, GA or IN). The honest
 *    fix given no population data to break the tie is to ask for a state,
 *    not to guess -- see the warning this produces instead.
 *  - The region vocabulary is US + Canada, so a POSTING field naming a
 *    region elsewhere ("Kirkland, Île-de-France") is not recognized as
 *    foreign. `AMBIGUOUS_CITY_NAMES` closes this for every name the dataset
 *    knows is ambiguous; for an unambiguous name paired with an unrecognized
 *    foreign region field, this rule still accepts ("Tacoma, Bogotá").
 *    Canada is included because it is the adjacency that shows up in real
 *    data ("Vancouver, British Columbia", "Toronto, Ontario", "Remote,
 *    Canada") -- the bundled coordinate dataset itself is US-only (see
 *    `cityCoordinates.ts`), so a Canadian CALLER phrase ("Vancouver, BC")
 *    cannot resolve a coordinate even though the region guard recognizes the
 *    region name; it is reported as unresolved, same as any other city
 *    absent from the dataset.
 *  - Free-text between the city and its region ("Bellevue (Hybrid), WA") puts
 *    a non-region field in the guard's window, so no region is found.
 *    Unobserved in real data; for an ambiguous name that means no
 *    expansion, and for the rest it is still a possible false positive.
 *  - A city list whose fields are cities, not regions -- "Seattle, New York,
 *    San Francisco" -- reads "New York" as a state and suppresses the
 *    expansion. One real posting in the reference corpus has this shape. It
 *    costs coverage, never a false positive (the caller's literal matcher
 *    still matches it), which is the direction below.
 *  - A caller-typed phrase cannot resolve a dataset name that itself
 *    contains an internal hyphen or apostrophe ("Winston-Salem",
 *    "Coeur d'Alene") -- `resolveCallerCities`'s word-tokenizer splits on
 *    both ("Renton-upon-Thames" still finds "renton"). 84 of the dataset's
 *    12,827 names (0.7%, measured 2026-10-10) contain one; posting-side
 *    matching is unaffected (it tests the literal city pattern against raw
 *    posting text, which handles a hyphen or apostrophe directly).
 * **The guard can only ever suppress an expansion, never create one**, and
 * that holds for every change above: expansion only ADDS matchers, and the
 * caller's own literal phrase is always compiled and tested first,
 * unmodified. So a posting that matched with the flag off still matches with
 * it on, and every way the guard can be wrong costs coverage this feature
 * would otherwise have added. A user who hits one sees exactly strict
 * behavior.
 */
import { CITY_COORDINATES } from "./cityCoordinates.js";

/**
 * How far "nearby" reaches, in miles, as the great-circle (straight-line)
 * distance between two places' Census-published internal points -- NOT a
 * commute or driving distance. See this file's header for why straight-line
 * is the deliberate choice (no routing-data dependency) and why that is a
 * real cost, not a rounding error, stated again right here rather than left
 * to be discovered:
 *
 * STRAIGHT-LINE IS NOT DRIVING. Bremerton is computed at ~35-39 miles from
 * Olympia (depending on which two points are measured -- see below), but the
 * real trip goes around Puget Sound or by ferry. A curated metro table could
 * at least claim "these are the cities this MSA's own definition names";
 * a radius computes a precise-LOOKING number from two points on a map, which
 * makes the straight-line-vs-driving gap MORE likely to be mistaken for
 * precision, not less -- so it is written down here, not left to be
 * discovered.
 *
 * WHY 60, NOT 50 (Nicole's first instinct) -- measured 2026-10-10, real
 * great-circle distances between Census internal points, requested by
 * Nicole while reviewing this ticket:
 *
 *   from Olympia:  Seattle 47.4   Tacoma 26.1   Lacey 3.7   Bremerton 38.7
 *                  Bellevue 51.3  Everett 72.7
 *   from Seattle:  Bellevue 6.1   Bremerton 14.3  Tacoma 25.0  Everett 26.5
 *                  Lacey 45.7     Olympia 47.4
 *
 * A 50-mile radius already covers everything ticket 410e1a2's hand-built
 * Seattle-Tacoma-Bellevue group contained, PLUS Olympia and Bremerton -- a
 * radius is strictly more generous than that curated table, for every city
 * rather than two. But at 50, Olympia's own numbers produce a visibly
 * absurd result: Seattle is IN (47.4) and Bellevue -- six miles further out
 * than Seattle, and a city nobody would call farther from Olympia than
 * Seattle is -- is OUT (51.3). A user who knows the area would read that as
 * a bug, correctly. 60 admits Bellevue and still excludes Everett (72.7),
 * which is the actual Tacoma-to-Everett-scale distance the old table's own
 * doc comment already called a stretch ("~60 miles end to end, which is why
 * the whole feature is a checkbox"). Nicole chose 60 when shown the 50-mile
 * Bellevue gap.
 *
 * Re-measured against the bundled dataset's own points (`cityCoordinates.ts`,
 * `haversineMiles`) rather than assumed identical to the numbers above:
 * Olympia -> Seattle 47.4, Tacoma 25.1, Lacey 4.6, Bremerton 35.5, Bellevue
 * 51.8, Everett 71.9; Seattle -> Bellevue 9.2, Bremerton 17.9, Tacoma 25.9,
 * Everett 25.1, Lacey 45.0. Every accept/reject decision above still holds
 * (Bellevue still just past 50 and comfortably under 60; Everett still well
 * past 60) even though the individual numbers differ by a few miles from
 * Nicole's own measurement -- expected, not a bug: her numbers and this
 * file's come from different reference points within each city (e.g.
 * downtown vs. the Census internal point used here), which is exactly the
 * straight-line-is-not-one-true-number caveat above restated as data rather
 * than prose.
 */
export const NEARBY_CITY_RADIUS_MILES = 60;

/**
 * Great-circle distance between two lat/lon points, in miles (the haversine
 * formula). Exported for tests and for `compileNearbyCityMatchers`'s own
 * radius scan.
 *
 * Earth radius 3,958.7613 mi (the WGS-84 mean radius used by NOAA/NASA
 * references) -- a sphere, not the actual oblate ellipsoid, which is correct
 * for this use: the two never differ enough at these distances (tens of
 * miles) to move a 60-mile-radius accept/reject decision, and a sphere is
 * what every other number quoted in this file (Nicole's own measurements,
 * the Census internal points) is implicitly assuming too.
 */
export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const EARTH_RADIUS_MILES = 3958.7613;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.sqrt(a));
}

/**
 * Every bundled coordinate, grouped by lowercase name -- built once at
 * module load from `CITY_COORDINATES` (19,670 rows; see `cityCoordinates.ts`
 * for provenance). A name maps to MORE than one entry either because it is
 * genuinely ambiguous across states (11 different "bellevue"s) or because
 * normalization produced the same (state, name) pair twice for two distinct
 * real places (21 such pairs, e.g. two "Oakwood"s in OH, or Hawaii's own
 * "Kailua" and "Waimea" CDPs, each real on different islands -- see
 * `cityCoordinates.ts`'s own doc comment); either way, every entry is kept
 * and `resolveCallerCities`/the radius scan consider all of them.
 */
const CITY_COORDINATES_BY_NAME: ReadonlyMap<
  string,
  readonly {
    readonly state: string;
    readonly lat: number;
    readonly lon: number;
    readonly alandSqMi: number;
  }[]
> = (() => {
  const map = new Map<string, { state: string; lat: number; lon: number; alandSqMi: number }[]>();
  for (const { state, name, lat, lon, alandSqMi } of CITY_COORDINATES) {
    const existing = map.get(name);
    if (existing) existing.push({ state, lat, lon, alandSqMi });
    else map.set(name, [{ state, lat, lon, alandSqMi }]);
  }
  return map;
})();

/**
 * Names that ARE unambiguous within the bundled (US-only) dataset but
 * collide with a real place OUTSIDE it, carried forward from ticket
 * 410e1a2's hand-picked `REGION_REQUIRED_CITIES` rather than silently
 * dropped when that set was replaced by the computed one below. The
 * dataset-driven set below can only ever see a collision between two US
 * states -- it has no way to know "Santa Ana" is also a real city in Costa
 * Rica and El Salvador, because neither is in a US Census file. Checked
 * 2026-10-10 against the full old hand-picked list: of its nine names,
 * `irvine` (CA, KY) and `kirkland` (IL, WA) turn out to ALSO be ambiguous
 * within the 50 states for an unrelated domestic reason and need no special
 * case; `santa ana` (CA only, domestically) does not, and is the one name
 * in this list. Not an attempt to enumerate every US/non-US name collision
 * nationwide -- that would need a non-US gazetteer this file doesn't have --
 * just the one this project already verified matters, so that verification
 * isn't silently lost.
 */
const FOREIGN_NAMESAKE_COLLISIONS: readonly string[] = ["santa ana"];

/**
 * Names found in MORE than one state anywhere in the bundled dataset --
 * ticket e5e1aa1's generalization of ticket 410e1a2's hand-picked
 * `REGION_REQUIRED_CITIES` (nine names, chosen by inspection: "everett",
 * "glendale", "pasadena", "long beach", "kirkland", "redmond", "bellevue",
 * "santa ana", "irvine"). That hand-picked set could never scale past the
 * two curated metros it protected; this computes the SAME property --
 * "is a bare mention of this name trustworthy on its own, or does it need a
 * region to mean anything" -- from the full nationwide dataset instead.
 *
 * Measured 2026-10-10 (recomputed after review round 2's Hawaii/Juneau
 * fixes to `cityCoordinates.ts`): 2,732 of 12,827 unique names (21.3%) are
 * ambiguous by this definition, including some a human would not expect --
 * "Boston" (GA, IN, MA), "Austin" (AR, IN, MN, PA, TX), "Denver" (CO, IA,
 * IN, MO, PA) and "Portland" (AR, IN, ME, MI, ND, OR, PA, TN, TX) are all,
 * technically, multi-state names, even though common usage treats each as
 * having one obvious referent. This file has no population data to break
 * that kind of tie (the Gazetteer place file carries land AREA, not
 * population) -- and land area was tried and rejected as a substitute,
 * measured, not assumed: picking the largest-land-area candidate resolves
 * the colloquial referent correctly for Boston/Austin/Denver/Portland and
 * Bellevue, but gets it WRONG for "pasadena" (picks TX over the far more
 * famous Pasadena, CA), "nashville" (AR over TN), "lexington" (NC over KY),
 * "rochester" (MN over NY) and "albany" (GA over NY) -- 5 of 23 probed
 * names (2026-10-10), including the exact Pasadena/CA-vs-TX collision this
 * file's own `FOREIGN_NAMESAKE_COLLISIONS`-adjacent reasoning already uses
 * as its worked example of why a human-obvious answer isn't always the
 * measurable one. So resolution does not try ANY tie-break: a POSTING
 * naming one of these bare, with no state, is treated exactly like a
 * posting naming "Bellevue" bare -- not expanded into, on the theory that
 * an unresolved-but-honest miss is better than a resolved-but-wrong guess.
 * (Land area IS used elsewhere, but only to word a WARNING's example text,
 * where a wrong guess costs nothing worse than a slightly-off hint -- see
 * `resolveCallerCities`.) The real motivating names for this ticket --
 * Seattle, Olympia, Tacoma, Lacey, Los Angeles -- are each in exactly ONE
 * state and are unaffected.
 *
 * Same asymmetry as the old `REGION_REQUIRED_CITIES`: this set is consulted
 * for POSTINGS only (`cityIsInRegions`'s `side` parameter). A CALLER typing
 * one of these names bare is handled by `resolveCallerCities`, which has its
 * own (stricter, by necessity -- a coordinate, not just a region check, is
 * needed) decision about when a bare ambiguous name can resolve at all.
 */
const AMBIGUOUS_CITY_NAMES: ReadonlySet<string> = (() => {
  const set = new Set<string>();
  for (const [name, candidates] of CITY_COORDINATES_BY_NAME) {
    const states = new Set(candidates.map((c) => c.state));
    if (states.size > 1) set.add(name);
  }
  for (const name of FOREIGN_NAMESAKE_COLLISIONS) set.add(name);
  return set;
})();

/**
 * US states + DC + Canadian provinces, by the forms that actually appear in
 * a location field: full name and postal code. Lowercase keys.
 *
 * The lookup is EXACT against one comma-delimited field, not a substring
 * scan, which is what keeps two-letter codes that are also English words
 * ("IN", "OR", "OK", "ON", "ME") from firing on ordinary text: "Bellevue
 * (remote ok)" yields the field "(remote ok)", which is not a key here.
 */
const REGION_CODE_BY_NAME: ReadonlyMap<string, string> = new Map(
  Object.entries({
    alabama: "AL",
    alaska: "AK",
    arizona: "AZ",
    arkansas: "AR",
    california: "CA",
    colorado: "CO",
    connecticut: "CT",
    delaware: "DE",
    "district of columbia": "DC",
    "d.c.": "DC",
    florida: "FL",
    georgia: "GA",
    hawaii: "HI",
    idaho: "ID",
    illinois: "IL",
    indiana: "IN",
    iowa: "IA",
    kansas: "KS",
    kentucky: "KY",
    louisiana: "LA",
    maine: "ME",
    maryland: "MD",
    massachusetts: "MA",
    michigan: "MI",
    minnesota: "MN",
    mississippi: "MS",
    missouri: "MO",
    montana: "MT",
    nebraska: "NE",
    nevada: "NV",
    "new hampshire": "NH",
    "new jersey": "NJ",
    "new mexico": "NM",
    "new york": "NY",
    "north carolina": "NC",
    "north dakota": "ND",
    ohio: "OH",
    oklahoma: "OK",
    oregon: "OR",
    pennsylvania: "PA",
    "rhode island": "RI",
    "south carolina": "SC",
    "south dakota": "SD",
    tennessee: "TN",
    texas: "TX",
    utah: "UT",
    vermont: "VT",
    virginia: "VA",
    washington: "WA",
    "west virginia": "WV",
    wisconsin: "WI",
    wyoming: "WY",
    alberta: "AB",
    "british columbia": "BC",
    manitoba: "MB",
    "new brunswick": "NB",
    "newfoundland and labrador": "NL",
    "nova scotia": "NS",
    ontario: "ON",
    "prince edward island": "PE",
    quebec: "QC",
    saskatchewan: "SK",
    // Postal codes. Listed explicitly rather than derived from the values
    // above so the map stays a plain, greppable data table, and so a code
    // with no matching full-name spelling can be added if one ever needs to
    // be.
    al: "AL",
    ak: "AK",
    az: "AZ",
    ar: "AR",
    ca: "CA",
    co: "CO",
    ct: "CT",
    de: "DE",
    dc: "DC",
    fl: "FL",
    ga: "GA",
    hi: "HI",
    id: "ID",
    il: "IL",
    in: "IN",
    ia: "IA",
    ks: "KS",
    ky: "KY",
    la: "LA",
    me: "ME",
    md: "MD",
    ma: "MA",
    mi: "MI",
    mn: "MN",
    ms: "MS",
    mo: "MO",
    mt: "MT",
    ne: "NE",
    nv: "NV",
    nh: "NH",
    nj: "NJ",
    nm: "NM",
    ny: "NY",
    nc: "NC",
    nd: "ND",
    oh: "OH",
    ok: "OK",
    or: "OR",
    pa: "PA",
    ri: "RI",
    sc: "SC",
    sd: "SD",
    tn: "TN",
    tx: "TX",
    ut: "UT",
    vt: "VT",
    va: "VA",
    wa: "WA",
    wv: "WV",
    wi: "WI",
    wy: "WY",
    ab: "AB",
    bc: "BC",
    mb: "MB",
    nb: "NB",
    nl: "NL",
    ns: "NS",
    on: "ON",
    pe: "PE",
    qc: "QC",
    sk: "SK",
  }),
);

/**
 * The two-letter region codes worth protecting from a hyphen-joined suffix
 * reading as a word boundary EVEN WHEN WRITTEN IN ALL CAPS -- "ON-SITE",
 * "IN-OFFICE" are common shouted-emphasis styling in real postings, and
 * `regionOfField`'s all-caps discriminator (below) would otherwise read
 * "ON"/"IN" as real region codes there. This list does not need to be
 * exhaustive against ordinary English words the way an earlier version of
 * it tried to be -- see `regionOfField`'s doc comment for why a hand-curated
 * word list was the wrong tool for the lowercase case (ticket 410e1a2 review
 * round 4 found "co-located" misread as Colorado, the same bug this list
 * was meant to close, because the list simply didn't have "co" on it).
 */
const AMBIGUOUS_WORD_CODES: ReadonlySet<string> = new Set([
  "in",
  "or",
  "on",
  "ok",
  "me",
  "de",
  "la",
]);

/**
 * One region token -> its code, or `undefined`. A trailing period is common
 * on abbreviations ("Pasadena, Tx.") and is never part of a region name here
 * except in "d.c.", which the first lookup catches before the strip.
 */
function lookupRegion(token: string): string | undefined {
  const key = token.trim().toLowerCase();
  if (key.length === 0) return undefined;
  return REGION_CODE_BY_NAME.get(key) ?? REGION_CODE_BY_NAME.get(key.replace(/\.$/, ""));
}

/** Longest region name in words: "district of columbia", "newfoundland and
 * labrador", "prince edward island". Nothing in the table is longer, so a
 * fourth word can never be part of a region name. */
const MAX_REGION_WORDS = 3;

/**
 * The region a single comma-delimited field names, or `undefined`.
 *
 * The whole field is tried first -- "WA", "Washington", "New York" -- and
 * that is the shape the overwhelming majority of real location strings use.
 * Failing that, the field's LEADING words are tried, longest prefix first, so
 * that a region with something trailing it in the same field is still seen:
 * "MA 02149", "MA (HQ)", "NY - Hybrid", "WA-Remote". Whole-field equality
 * alone (this function's original shape, ticket 410e1a2 review finding F1)
 * missed every one of those and let "Everett, MA 02149" pass a Seattle
 * expansion.
 *
 * Two constraints keep the prefix scan from firing on ordinary text:
 *
 *  - A prefix is only considered at a word boundary, and only for the first
 *    three words, because no region name is longer.
 *  - A prefix only counts as a region mention when what FOLLOWS it is not
 *    another word -- a digit, a bracket, a dash-then-space, or nothing at
 *    all. For a token longer than two letters (a full name like
 *    "Washington", or a multi-word name like "New York") that boundary is
 *    always any non-letter, so "MA 02149", "MA (HQ)", "NY - Hybrid",
 *    "Oregon-based", and "New York-Hybrid" all resolve their region
 *    regardless of what trails it -- a full name is never at risk of being
 *    misread as ordinary hyphenated prose, so it never needs a stricter rule.
 *
 *    A two-letter token is different, because that length is shared by
 *    postal codes AND short English words/prefixes ("on", "in", "co", "hi").
 *    For these, a real "City, ST-suffix" code is written in caps
 *    ("WA-Remote", "IL-Hybrid"); a hyphenated English word essentially never
 *    is ("co-located", "on-site", "Co-op"). This is an ASSUMPTION about the
 *    shape of real data, not a measurement -- checked once (2026-09-24)
 *    against every posting the reference app's fixtures/corpus carried: the only
 *    hyphen-joined two-letter token in any real `location` field is
 *    "US-Remote" (2 of the 200 postings in `prep/match-results.json`), and
 *    "us" is not a key in `REGION_CODE_BY_NAME` -- so no region-code-shaped
 *    token of this kind appears at all. The caps-vs-prose rule and every
 *    example below (including "ON-SITE"/"IN-OFFICE" as caps styling real
 *    postings are ASSUMED to also shout as emphasis) are informed guesses
 *    about postings neither app has seen yet, not confirmed patterns.
 *    Revisit if a real posting ever contradicts one.
 *
 *    So: an exact two-letter ALL-CAPS token is read as a code even across a
 *    bare hyphen, UNLESS it's one of `AMBIGUOUS_WORD_CODES` -- "in", "or",
 *    "on", "ok", "me", "de", "la" -- which are assumed capable of being
 *    shouted in caps as prose too ("ON-SITE", "IN-OFFICE") and therefore
 *    still need the hyphen read as a continuation regardless of case.
 *    Because `lookupRegion` itself is case-insensitive, this makes the
 *    function case-SENSITIVE in exactly one place it wasn't before: a
 *    two-letter code joined by a bare hyphen only resolves when written in
 *    consistent caps. "Bellevue, WA-Remote" resolves; "Bellevue,
 *    wa-remote" and "Bellevue, Wa-Remote" do not (a coverage loss on a
 *    region-required city), and "Burbank, il-hybrid" no longer rejects
 *    either (a false positive on a non-region-required one) -- both
 *    unobserved shapes, accepted for the same reason as the rest of this
 *    list.
 *
 *    Three review rounds (ticket 410e1a2) got this rule to its current
 *    shape, each closing a hole the previous one opened in the other
 *    direction: round 2 found the original any-non-letter-is-a-boundary
 *    rule misread "Tacoma, on-site" as the region "ON" (Ontario) and
 *    wrongly rejected a real posting -- a coverage loss (prose misread as a
 *    code, wrong rejection). Widening the hyphen-continuation rule to every
 *    code fixed that but (round 3) broke "Burbank, IL-Hybrid" -- Burbank is
 *    real in both the LA metro and Chicago's, and the widened rule stopped
 *    seeing "IL" as a region at all -- a false positive (a real code
 *    hidden, wrong acceptance). Narrowing the exception to a curated word
 *    list (`AMBIGUOUS_WORD_CODES`) fixed that, but (round 4) the list
 *    itself was incomplete -- it didn't include "co", so "Tacoma,
 *    co-located" still misread as Colorado, ANOTHER coverage loss in the
 *    same direction as round 2's, not the false-positive direction round 3
 *    fixed. The all-caps discriminator replaces "did we enumerate every
 *    English word this could collide with" with a property of the DATA:
 *    real codes in this shape are assumed written in caps, ordinary words
 *    aren't. `AMBIGUOUS_WORD_CODES` still exists only for the narrower case
 *    of a code ALSO plausibly written in caps as prose.
 *
 *    Residual weaknesses, accepted rather than chased further:
 *     - For the seven ambiguous codes, "Tacoma, OR-Hybrid" does not resolve
 *       "OR" as a region even though it's written in caps, because
 *       `AMBIGUOUS_WORD_CODES` can't tell "real Oregon code" from "shouted
 *       'or'" apart. For a NON-region-required city like Tacoma this is a
 *       false positive (the hidden real code means a foreign posting is
 *       wrongly accepted); for an ambiguous-nationally city it would be a
 *       coverage loss instead (the positive-region rule needs a positively-
 *       named region, and this rule hides the one that was there, so a
 *       genuine match is wrongly rejected) -- the SAME hidden-code
 *       mechanism, but which direction it fails in depends on the city.
 *     - Symmetrically, a NON-ambiguous code shouted in caps as emphasis is
 *       misread as real -- "Tacoma, CO-OP", "Tacoma, WI-FI", and "Tacoma,
 *       HI-TECH" all reject as Colorado/Wisconsin/Hawaii, a coverage loss
 *       (prose misread as a code, a real Tacoma posting wrongly rejected).
 *       Adding "co"/"wi"/"hi" to `AMBIGUOUS_WORD_CODES` would only recreate
 *       the OR-Hybrid residual for those three codes instead -- there is no
 *       version of this rule that closes both directions for the same
 *       token, only a choice of which one to accept.
 *
 * Direction of error: the prefix scan finds a strict superset of what
 * whole-field equality finds (whole-field is always tried first, and
 * returned immediately if it matches). A region the scan finds beyond
 * whole-field equality has two possible effects, not one: for most cities,
 * finding an out-of-set region REJECTS an expansion that absence-passes
 * would otherwise have allowed (closing a false positive, e.g. "Everett, MA
 * 02149"); for an ambiguous-nationally city, finding an IN-set region
 * instead CREATES an acceptance that whole-field equality would have denied
 * (adding a true positive, e.g. "Bellevue, WA (HQ)"). Neither is a
 * coverage-only or safety-only guarantee, which is why earlier versions of
 * this paragraph claiming a one-directional invariant were each wrong: this
 * function's failure modes are symmetric too -- a code misread out of prose
 * is a wrong rejection (coverage loss, "on-site" round 2, "co-located"
 * round 4, "CO-OP" above), and a real code hidden by the hyphen rule is a
 * failure to reject (false positive, "IL-Hybrid" round 3, "OR-Hybrid" above
 * on a non-ambiguous city).
 */
function regionOfField(field: string): string | undefined {
  const whole = lookupRegion(field);
  if (whole !== undefined) return whole;

  // Leading word-prefixes of the field, shortest first, each with the text
  // that follows it: "MA 02149" -> [{ text: "MA", rest: " 02149" }].
  const prefixes: { text: string; rest: string }[] = [];
  let cursor = 0;
  while (prefixes.length < MAX_REGION_WORDS) {
    const word = /^\s*[A-Za-z]+\.?/.exec(field.slice(cursor));
    if (word === null) break;
    cursor += word[0].length;
    prefixes.push({ text: field.slice(0, cursor).trim(), rest: field.slice(cursor) });
  }

  // Longest first: a two-word region ("New York") must win over its own
  // first word. None of the one-word prefixes of a multi-word region is
  // itself a region today ("new", "north", "rhode", "prince", "british", …),
  // so the order is belt-and-braces rather than load-bearing -- but it stays
  // correct if the table ever grows one that is.
  for (let i = prefixes.length - 1; i >= 0; i--) {
    const { text, rest } = prefixes[i];
    // The hyphen-vs-word-boundary ambiguity only ever arises for a TWO-LETTER
    // token -- that's the length postal codes and short English words/
    // prefixes ("on", "in", "co", "hi") both happen to share. Every longer
    // token (a full name like "Washington", or a multi-word name like "New
    // York") is never at risk of being misread as hyphenated prose, so it
    // keeps the plain any-non-letter boundary unconditionally.
    //
    // For a two-letter token, a real "City, ST-suffix" code is written in
    // caps ("WA-Remote", "IL-Hybrid"); a hyphenated English word essentially
    // never is ("co-located", "on-site", "Co-op"). So an exact two-letter
    // ALL-CAPS token is treated as a code even across a bare hyphen --
    // unless it's one of the seven codes assumed to also be shouted in caps
    // as prose emphasis ("ON-SITE", "IN-OFFICE" -- see the doc comment
    // above for why this is an assumption, not a measurement), which still
    // need the hyphen read as a continuation regardless of case.
    const isTwoLetterToken = text.length === 2;
    const looksLikeShoutedCode = isTwoLetterToken && /^[A-Z]{2}$/.test(text);
    const treatHyphenAsContinuation =
      isTwoLetterToken && (!looksLikeShoutedCode || AMBIGUOUS_WORD_CODES.has(text.toLowerCase()));
    const boundary = treatHyphenAsContinuation ? /^(\s*|-)[A-Za-z]/ : /^\s*[A-Za-z]/;
    if (boundary.test(rest)) continue;
    const region = lookupRegion(text);
    if (region !== undefined) return region;
  }
  return undefined;
}

/**
 * The region named immediately after `index` in `text`, or `undefined` if the
 * text names none there.
 *
 * Reads exactly one field: skip any leading separator/whitespace, then take
 * characters up to the next `,`, `;`, `|`, `/` or end of string, and resolve
 * the result with `regionOfField`. "…, WA; Menlo Park, CA" -> "WA". "…,
 * Washington, United States" -> "WA". "…, MA 02149" -> "MA". ", USA" /
 * " (Hybrid)" / ", in office 3 days" / "" -> undefined.
 *
 * THE CUT AT `,`/`;`/`|`/`/` IS REDUNDANT, NOT LOAD-BEARING (found in this
 * port's review, ticket 2a1594a; inherited unchanged from the reference).
 * Letting the field run to end of string returns the same region for every
 * input, because `regionOfField` already reads only the field's LEADING
 * words: (1) its whole-field lookup can never succeed on text that still
 * contains a separator, since no region key contains one; (2) its
 * word-prefix regex (`[A-Za-z]+\.?`) cannot step across a separator, so
 * the prefixes it tries are identical with or without the cut; and (3) the
 * boundary check after each prefix only looks at the first non-space
 * character, which is a separator or end of string either way, and neither
 * is a letter. Checked: a mutation removing the cut passes every test in
 * test/search-nearby-cities.test.ts, and 2,000,000 random inputs built from
 * region names, codes, separators and suffixes (2026-12-07) showed no
 * difference between the two versions. Kept as defense-in-depth: it bounds
 * what `regionOfField` sees if its prefix scan is ever loosened. A change
 * to `regionOfField` that relies on the cut must add a test that fails
 * without it, because no such test exists today.
 */
function regionAfter(text: string, index: number): string | undefined {
  const match = /^[\s,]*([^,;|/]*)/.exec(text.slice(index));
  if (match === null) return undefined;
  return regionOfField(match[1].trim());
}

/**
 * Like `regionAfter`, but the field it reads additionally stops before a
 * standalone "and"/"or" connector word, not just at `,`/`;`/`|`/`/` --
 * ticket 0ccf9be. Used by `resolveCallerCities`'s own city+region
 * resolution AND by `splitPhraseIntoSegments`'s comma-attachment check
 * (both are CALLER-phrase-side only). Never used by the posting-side guard
 * (`cityIsInRegions`), which keeps calling plain `regionAfter` unchanged --
 * see below for why that split matters.
 *
 * NOT A COSMETIC-ONLY CHANGE -- IT CHANGES WHICH POSTINGS A SEARCH PULLS IN.
 * `resolveCallerCities` is not just warning-generation plumbing: its
 * `resolved` map is what `compileNearbyCityMatchers` expands into real
 * search matchers. Before this function existed, a caller phrase whose
 * region field ran into "and"/"or" ("Salem, OR and X") failed to detect the
 * region at all and fell through to the ambiguous-bare-name branch --
 * zero matchers, zero nearby cities, even though "OR" was right there.
 * Fixing the region-field read so it DOES see "OR" means "Salem, OR and X"
 * now resolves to the real Salem, OR and expands to its real nearby cities
 * (measured: 0 -> 95 on the bundled dataset) -- a genuine matching
 * correctness improvement, not a wording change. (A second, separate effect
 * of this ticket's fixes -- `regionTokenSpan` below, for the full-state-name
 * case -- changes expansion counts further still; see that function's own
 * doc comment.) What stays unaffected is specifically the POSTING side:
 * `cityIsInRegions`/`regionAfter`/`regionOfField`, which decide whether a
 * given JOB POSTING'S location string satisfies an already-resolved
 * matcher, are untouched by this file, so a posting that matched before
 * still matches, byte-identically, after.
 *
 * Why a separate function rather than teaching `regionAfter`/`regionOfField`
 * this cut generally: those two also back that POSTING-side guard, and
 * widening what a POSTING's region field resolves to was never part of what
 * this ticket measured or the reviewer approved -- confining the "and"/"or"
 * cut to this caller-phrase-only copy keeps posting-side behavior exactly
 * as it was.
 *
 * The bug this fixes: a caller phrase like "Salem, OR and X" read its whole
 * trailing text ("OR and X") as one field, which is not a region-table key,
 * so plain `regionAfter` returns `undefined` for a region that is actually
 * right there. Salem is genuinely ambiguous nationwide (16 states,
 * including OR), so an undetected region left it reported as ambiguous
 * instead of resolved to Oregon. Cutting before "and"/"or" first gives
 * `regionOfField` just "OR", which it already resolves via its ordinary
 * whole-field lookup -- no change needed inside that function.
 */
function regionAfterForCallerPhrase(phrase: string, index: number): string | undefined {
  const rest = phrase.slice(index).replace(/^[\s,]*/, "");
  const cut = /[,;|/]|\s+(?:and|or)\b/i.exec(rest);
  const field = cut === null ? rest : rest.slice(0, cut.index);
  return regionOfField(field.trim());
}

/** `\b city \b`, case-insensitive, global (the caller walks occurrences).
 * Dataset names are lowercase letters, spaces, hyphens and apostrophes only
 * (`cityCoordinates.ts`'s own filtering guarantees it), none of which are
 * regex metacharacters, so no escaping is needed and a bare `\b` anchor on
 * each end is always correct -- both pinned by `test/search-nearby-cities.test.ts`.
 * Internal spaces are relaxed to `\s+` so "culver city" also matches
 * "Culver  City" across a line break. */
function cityPattern(city: string): RegExp {
  return new RegExp(`\\b${city.replace(/ +/g, "\\s+")}\\b`, "gi");
}

/**
 * Lazily-built, indefinitely-cached `cityPattern` results. The old table
 * precompiled a pattern for every one of its ~20 cities eagerly at module
 * load; that doesn't scale to this dataset's 12,827 unique names, almost
 * none of which are ever looked up in a given process's lifetime. Building
 * on first use and caching forever keeps the steady-state cost identical to
 * the old table's (one compiled `RegExp` per name actually matched against,
 * reused for every job after that) without paying to compile the other
 * ~12,000+ up front.
 */
const cityPatternCache = new Map<string, RegExp>();
function getCityPattern(city: string): RegExp {
  let pattern = cityPatternCache.get(city);
  if (pattern === undefined) {
    pattern = cityPattern(city);
    cityPatternCache.set(city, pattern);
  }
  return pattern;
}

/**
 * Which side of the match `text` is: the caller's search phrase, or a
 * posting's location string. Only `AMBIGUOUS_CITY_NAMES` treats the two
 * differently -- see its doc comment.
 */
type MatchSide = "phrase" | "posting";

/**
 * Does `text` place `city` inside `regions`?
 *
 * True when at least one occurrence of the city is followed by one of
 * `regions` ("Bellevue, WA"), or -- for a city whose bare name is not
 * ambiguous -- by no region at all ("Seattle", "Tacoma, 98402"). False when
 * every occurrence is followed by a region outside the set ("Everett, MA"),
 * false for an ambiguous city with no region on the posting side (see
 * `AMBIGUOUS_CITY_NAMES`), and false, of course, when the city does not
 * occur.
 *
 * Per-occurrence rather than per-string on purpose: "Bellevue, WA; Menlo
 * Park, CA" is a real posting shape in the reference app's data and is genuinely
 * in Bellevue.
 */
function cityIsInRegions(
  city: string,
  text: string,
  regions: readonly string[],
  side: MatchSide,
): boolean {
  const pattern = getCityPattern(city);
  const regionRequired = side === "posting" && AMBIGUOUS_CITY_NAMES.has(city);
  // Shared, cached RegExp objects carry `lastIndex` between calls, so reset
  // before every walk. (A fresh RegExp per call would be correct too, and
  // measurably more allocation on the per-job path.)
  pattern.lastIndex = 0;
  // An explicit exec loop rather than the reference's `while ((match =
  // ...))`, which Biome's noAssignInExpressions rejects; same iteration.
  for (;;) {
    const match = pattern.exec(text);
    if (match === null) break;
    const region = regionAfter(text, match.index + match[0].length);
    if (region === undefined) {
      if (!regionRequired) return true;
    } else if (regions.includes(region)) {
      return true;
    }
    // Zero-length matches are impossible here (every city is non-empty), so
    // exec's lastIndex always advances and this loop always terminates.
  }
  return false;
}

/** Longest dataset name in words ("village of grosse pointe shores", "the
 * village of indian hill" -- both 5 words, measured 2026-10-10 against
 * `cityCoordinates.ts`). Bounds the n-gram scan in `resolveCallerCities`. */
const MAX_CITY_NAME_WORDS = 5;

/** `text`'s letter-runs, lowercased, each with the `[start, end)` character
 * span it occupies in `text` -- punctuation, digits, hyphens and apostrophes
 * all act as separators, matching `cityPattern`'s own `\b` treatment of a
 * hyphen as a boundary (ticket 410e1a2's "Renton-upon-Thames still finds
 * 'renton'" case, carried forward). This is also the source of the
 * documented coverage gap for the 84 dataset names (re-measured 2026-12-07;
 * the reference comment said 87, its own header 84) that contain an internal
 * hyphen or apostrophe (this file's header) -- a caller phrase can never
 * reconstruct one of those names from separately-tokenized words, though a
 * POSTING naming one is matched fine (that path uses `cityPattern` against
 * raw text directly, never this tokenizer). */
function wordTokensWithOffsets(text: string): { word: string; start: number; end: number }[] {
  const tokens: { word: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(/[A-Za-z]+/g)) {
    tokens.push({
      word: match[0].toLowerCase(),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

/**
 * Every city name `phrase` names, resolved to a coordinate where possible --
 * the caller-phrase half of ticket e5e1aa1's redesign, replacing ticket
 * 410e1a2's `metroGroupsFor`.
 *
 * Scans `phrase` for the longest dataset name starting at each word (so
 * "los angeles" wins over "los" at the same position, and a multi-word match
 * consumes all of its words before scanning continues), then, for each
 * found name:
 *
 *  - If a region immediately follows ("Everett, MA"), resolve to exactly the
 *    dataset entries for that name IN that region -- which may be a
 *    DIFFERENT real place than any other group previously keyed on the same
 *    name (e.g. "Pasadena, TX" resolves to Pasadena, TX's own coordinates,
 *    not "nothing", a deliberate behavior change from ticket 410e1a2's
 *    table -- see this file's header). A region that matches no dataset
 *    entry for the name is reported as unresolved ("wrong region"), not
 *    silently ignored.
 *  - Otherwise, if the name is unambiguous nationwide (exactly one state in
 *    `CITY_COORDINATES_BY_NAME`), resolve to it directly -- "absence passes"
 *    for a bare name, same spirit as ticket 410e1a2's caller-side exemption.
 *  - Otherwise (ambiguous, no region given) the name is reported as
 *    unresolved ("ambiguous") rather than guessed -- see
 *    `AMBIGUOUS_CITY_NAMES`'s doc comment for why.
 *
 * A phrase can name more than one city ("Seattle or Bellevue"), which is
 * unusual but not wrong -- every resolved name's coordinates are returned,
 * not just the first.
 *
 * COVERAGE CHECK, SEPARATE FROM THE SCAN ABOVE (fix for ticket 9cdd004
 * review round 2): the token scan above only ever reports a KNOWN dataset
 * name that failed to resolve (ambiguous, wrong region). It has no way to
 * notice text that never matched any dataset name at all, because it just
 * steps past an unmatched word (`i += 1`) without recording anything --
 * fine for a phrase that is ENTIRELY unrecognized text (the zero-matchers
 * case `compileNearbyCityMatchers` already warns about), but silent for a
 * MULTI-CITY phrase where at least one OTHER part resolved: "Seattle;
 * Olympai" (a typo) scanned "Seattle" fine, then stepped past "Olympai"
 * one word at a time finding nothing, and reported nothing -- the exact
 * "Olympia" bug (the one that motivated this whole distance-based
 * rewrite) recurring in multi-city form, because `unresolvedMessages`
 * above only grows for a name the dataset KNOWS is ambiguous or
 * region-mismatched, never for text the dataset has simply never heard
 * of.
 *
 * `splitPhraseIntoSegments`/`segmentNamesAnyKnownCity` below close this:
 * every list-separated segment of the phrase is checked for containing
 * ANY recognized dataset name anywhere in it (ambiguous or not -- that
 * distinction is exactly what the scan above already handles); a segment
 * with NONE gets its own unresolved message, in addition to whatever the
 * scan above already found.
 */
type CityCoordinateCandidate = {
  state: string;
  lat: number;
  lon: number;
  alandSqMi: number;
};

/**
 * Splits `phrase` into location-list segments on the separators that
 * unambiguously join DIFFERENT city mentions -- `;`, `|`, `/`, and the
 * connector words " or "/" and " (whole-word, case-insensitive) -- plus a
 * comma, but ONLY at a comma where what immediately follows is NOT a
 * region mention for the city just before it. That last condition is what
 * keeps "Seattle, WA" one segment (the comma attaches a region to
 * Seattle) while still splitting "Seattle, Portland" into two (no region
 * follows that comma, so it is a plain list separator) -- reusing
 * `regionAfterForCallerPhrase` at the comma's own position rather than
 * re-deriving a second, possibly-drifting notion of "is this a region"
 * (see that function's doc comment for the one rule the CALLER-phrase side
 * of this file applies everywhere a region is read).
 *
 * `regionAfterForCallerPhrase`, NOT PLAIN `regionAfter` (ticket 0ccf9be
 * review round 1 fix): using plain `regionAfter` here left this function
 * only ACCIDENTALLY correct for "Salem, OR and X" -- "OR" happens to also
 * be one of this function's own separator words (`\bor\b`), so it was
 * split off into its own segment regardless of whether the comma-check
 * recognized it as a region. Any OTHER state exposed the real bug: "Salem,
 * MA and X", "Seattle, WA and Portland, OR", "Austin, Texas and Remote" all
 * warned about the REGION text ("MA"/"WA"/"Texas") as if it were an
 * unrecognized city, because plain `regionAfter`'s field read ran into
 * "and" before finding the region (see `regionAfterForCallerPhrase`'s own
 * doc comment) and the comma was treated as a genuine list separator.
 * Using the "and"/"or"-aware variant here instead fixes all of these the
 * same way it fixes the main token scan's own version of this bug.
 *
 * Exists only to feed the coverage check in `resolveCallerCities`'s own
 * doc comment above -- not a general-purpose location parser, and not
 * used by the main token scan, which still runs over the whole,
 * unsegmented phrase (a dataset name can legitimately span what looks
 * like a separator-free run across segment boundaries only in the sense
 * that each segment is itself scanned for names independently here; no
 * real dataset name contains `;`/`|`/`/`/" or "/" and " internally).
 *
 * `|` ADDED HERE, TICKET 0ccf9be: `regionAfter` already cuts a region
 * field at `|` (this file's header), but this function's own separator set
 * did not, so "Seattle | Olympai" fell into the single, unsplit segment
 * "Seattle | Olympai" -- which DOES contain a known city ("seattle"), so
 * `segmentNamesAnyKnownCity` reported it as fully covered and the typo
 * "Olympai" vanished silently, unlike the equivalent "Seattle; Olympai"
 * (which already warned correctly, because `;` was already in this set).
 */
function splitPhraseIntoSegments(phrase: string): string[] {
  const separator = /;|\||\/|\bor\b|\band\b|,/gi;
  const segments: string[] = [];
  let start = 0;
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: a `for` loop here would need the same assignment in its condition anyway.
  while ((match = separator.exec(phrase)) !== null) {
    if (match[0] === ",") {
      // A comma immediately followed by a region mention attaches that
      // region to the city before it ("Seattle, WA") -- not a separator
      // between two different mentions, so this comma stays inside the
      // current segment.
      if (regionAfterForCallerPhrase(phrase, match.index) !== undefined) continue;
    }
    segments.push(phrase.slice(start, match.index));
    start = match.index + match[0].length;
  }
  segments.push(phrase.slice(start));
  return segments;
}

/**
 * Does `segment` contain ANY dataset city name anywhere in it, ambiguous
 * or not, resolved or not? Presence only -- the same longest-match n-gram
 * scan `resolveCallerCities` runs over the whole phrase, but asking only
 * "is there a name here at all", never region/ambiguity resolution (the
 * main scan already owns that). Used by `resolveCallerCities`'s coverage
 * check to tell "a real but ambiguous/wrong-region city" (already
 * reported by the main scan) apart from "no recognizable city at all" (a
 * typo or free text, reported here instead).
 */
function segmentNamesAnyKnownCity(segment: string): boolean {
  const tokens = wordTokensWithOffsets(segment);
  for (let i = 0; i < tokens.length; i++) {
    const maxLen = Math.min(MAX_CITY_NAME_WORDS, tokens.length - i);
    for (let len = maxLen; len >= 1; len--) {
      const name = tokens
        .slice(i, i + len)
        .map((t) => t.word)
        .join(" ");
      if (CITY_COORDINATES_BY_NAME.has(name)) return true;
    }
  }
  return false;
}

/**
 * Country names/phrases that name no city at all -- ticket 0ccf9be.
 * Recognized so a segment like "USA" in "Seattle, USA" does not earn the
 * coverage check's "no coordinate data for X" message, which implies X
 * might have been a real, unsupported CITY when it is plainly not a city
 * name of any kind. Matching is unaffected either way (the dataset has
 * never had a "usa" entry to match against); this only changes whether
 * the warning fires. Compared exact, case-insensitive, against the whole
 * SEGMENT `splitPhraseIntoSegments` produced -- not a substring scan.
 */
const NON_CITY_COUNTRY_NAMES: ReadonlySet<string> = new Set([
  "usa",
  "us",
  "u.s.",
  "u.s.a.",
  "united states",
  "united states of america",
]);

/**
 * Is `segment` a traditional, pre-ZIP-code US state abbreviation written
 * with a trailing period ("Wash.", "Calif.", "Mass.") -- ticket 0ccf9be --
 * rather than the two-letter postal code `REGION_CODE_BY_NAME` already
 * recognizes ("WA", "CA", "MA")? Recognized only here, in the coverage
 * check's "is this even a plausible city name" question, so a segment like
 * "Wash." in "Seattle, Wash." does not earn the misleading "no coordinate
 * data for Wash." message. Deliberately NOT added to `REGION_CODE_BY_NAME`
 * itself or to `regionOfField`'s lookup: doing so would let "Wash." start
 * resolving as a REGION on the POSTING side too, which would change which
 * postings match through a path this ticket never measured or reviewed --
 * unlike `regionAfterForCallerPhrase`/`regionTokenSpan` elsewhere in this
 * file, whose matching-behavior changes ARE deliberate, measured and
 * reviewed (see their own doc comments). This item (1) stays warning-text
 * only, on purpose: it is the one item of the three where a matching
 * change was never needed to fix the misleading message.
 *
 * A segment qualifies when it ends with a period and, with that period
 * stripped, is a case-insensitive PREFIX (at least 2 letters) of EXACTLY
 * ONE full US state/province name in `REGION_CODE_BY_NAME` -- "wash" of
 * "washington", "calif" of "california". Checked against every full name
 * already in that table rather than a second, separately hand-picked
 * abbreviation list, so it needs no separate upkeep if the region table
 * ever grows.
 */
function isTraditionalRegionAbbreviation(segment: string): boolean {
  if (!segment.endsWith(".")) return false;
  const stem = segment.slice(0, -1).toLowerCase();
  if (stem.length < 2) return false;
  let matchCount = 0;
  for (const name of REGION_CODE_BY_NAME.keys()) {
    if (name.length <= 2 || name.includes(".")) continue; // skip postal codes and "d.c."
    if (name.startsWith(stem)) matchCount++;
    if (matchCount > 1) return false;
  }
  return matchCount === 1;
}

/**
 * Is `segment` a non-city token the coverage check should never flag as an
 * "unresolved segment", even though `segmentNamesAnyKnownCity` correctly
 * says it names no dataset city (it isn't a city at all) -- ticket 0ccf9be,
 * items 1. See `NON_CITY_COUNTRY_NAMES` and `isTraditionalRegionAbbreviation`
 * for the two recognized shapes.
 */
function isNonCityToken(segment: string): boolean {
  return (
    NON_CITY_COUNTRY_NAMES.has(segment.toLowerCase()) || isTraditionalRegionAbbreviation(segment)
  );
}

/**
 * How many CONSECUTIVE word tokens, starting at `tokenIndex` in `tokens`,
 * spell out the SAME region `regionAfterForCallerPhrase` just resolved
 * immediately after a city -- ticket 0ccf9be, item 3. Used to skip those
 * tokens in `resolveCallerCities`'s own scan so they are never
 * independently re-scanned as an unrelated city name of their own: "Seattle,
 * Washington" resolves "Seattle" with region "WA", and without this skip
 * the very next token, "washington", is ALSO a real (and nationally
 * ambiguous) dataset city name in its own right -- "Washington" is a real
 * town in 16 states -- so the scan would go on to report it as ambiguous,
 * even though it was just consumed as Seattle's region, not named as a
 * second, separate city.
 *
 * NOT A COSMETIC-ONLY CHANGE -- IT CHANGES WHICH POSTINGS A SEARCH PULLS IN,
 * sometimes by shrinking a wrongly-inflated result rather than growing it.
 * "Indiana" (the region text after "Indianapolis,") is ALSO, in its own
 * right, a real, UNAMBIGUOUS dataset city name -- Indiana, PA (one state,
 * so it resolves bare with no region needed). Before this skip, a phrase
 * like "Columbus, Ohio or Indianapolis, Indiana" resolved "Indiana" as that
 * second, wholly unrelated city, adding every nearby-Pittsburgh-metro
 * matcher to the set even though the phrase never named Pittsburgh --
 * measured on the bundled dataset: 779 matchers before this fix, 398 after.
 * The reviewer who found this (ticket 0ccf9be review round 1) judged the
 * drop a correctness fix, not a regression: Pittsburgh postings were never
 * something a Columbus-or-Indianapolis search should have pulled in, and
 * the earlier, inflated count was the actual bug, hiding inside what looked
 * like a region string. See `test/search-nearby-cities.test.ts`'s own
 * "changes real matching, not just warning text" block for this pinned as
 * a test, and `regionAfterForCallerPhrase`'s doc comment for the parallel
 * effect on phrases like "Salem, OR and X" (0 -> 95 matchers).
 *
 * Longest key first (a full region name can be more than one word, e.g.
 * "new hampshire"), bounded by the same `MAX_REGION_WORDS` the region table
 * itself is bounded by.
 */
function regionTokenSpan(
  tokens: readonly { word: string }[],
  tokenIndex: number,
  region: string,
): number {
  const maxLen = Math.min(MAX_REGION_WORDS, tokens.length - tokenIndex);
  for (let len = maxLen; len >= 1; len--) {
    const key = tokens
      .slice(tokenIndex, tokenIndex + len)
      .map((t) => t.word)
      .join(" ");
    if (REGION_CODE_BY_NAME.get(key) === region) return len;
  }
  return 0;
}

function resolveCallerCities(phrase: string): {
  resolved: Map<string, CityCoordinateCandidate[]>;
  unresolvedMessages: string[];
} {
  const resolved = new Map<string, CityCoordinateCandidate[]>();
  const unresolvedMessages: string[] = [];
  const tokens = wordTokensWithOffsets(phrase);

  let i = 0;
  while (i < tokens.length) {
    let matchedLen = 0;
    let candidateName = "";
    let candidates: readonly CityCoordinateCandidate[] | undefined;
    const maxLen = Math.min(MAX_CITY_NAME_WORDS, tokens.length - i);
    for (let len = maxLen; len >= 1; len--) {
      const name = tokens
        .slice(i, i + len)
        .map((t) => t.word)
        .join(" ");
      const found = CITY_COORDINATES_BY_NAME.get(name);
      if (found !== undefined) {
        matchedLen = len;
        candidateName = name;
        candidates = found;
        break;
      }
    }
    if (candidates === undefined) {
      i += 1;
      continue;
    }

    const matchEnd = tokens[i + matchedLen - 1].end;
    const region = regionAfterForCallerPhrase(phrase, matchEnd);
    if (region !== undefined) {
      const inRegion = candidates.filter((c) => c.state === region);
      if (inRegion.length > 0) {
        resolved.set(candidateName, [...(resolved.get(candidateName) ?? []), ...inRegion]);
      } else {
        unresolvedMessages.push(
          `"${candidateName}" was named with region "${region}", but the bundled dataset has no such place there`,
        );
      }
      // Skip the region tokens just consumed (ticket 0ccf9be, item 3) so
      // they are never re-scanned below as an unrelated city name of their
      // own -- see `regionTokenSpan`'s doc comment ("Seattle, Washington").
      i += matchedLen + regionTokenSpan(tokens, i + matchedLen, region);
    } else {
      const states = [...new Set(candidates.map((c) => c.state))].sort();
      if (states.length === 1) {
        resolved.set(candidateName, [...(resolved.get(candidateName) ?? []), ...candidates]);
      } else {
        // The example state named in the warning (NOT the resolution logic
        // above, which never guesses) is picked by largest land area --
        // measured, not assumed, to be a reasonable HINT even though it is
        // not a reliable RESOLUTION heuristic (see `AMBIGUOUS_CITY_NAMES`'s
        // doc comment for the measurement showing it gets Pasadena,
        // Nashville, Lexington, Rochester and Albany wrong as a resolution
        // rule). A wrong example state in a hint costs nothing worse than a
        // slightly-off suggestion; a wrong example in the ACTUAL resolution
        // would silently compute "nearby" from the wrong place entirely,
        // which is exactly what this file refuses to do.
        const suggestedState = [...candidates].sort((a, b) => b.alandSqMi - a.alandSqMi)[0].state;
        unresolvedMessages.push(
          `"${candidateName}" exists in multiple states (${states.join(", ")}) -- add one ` +
            `(e.g. "${candidateName}, ${suggestedState}") to use "include nearby cities" for it`,
        );
      }
      i += matchedLen;
    }
  }

  // Coverage check (fix for ticket 9cdd004 review round 2): the scan above
  // only ever reports a KNOWN name that failed to resolve. A segment with
  // NO recognizable city name at all -- a typo, free text -- otherwise
  // vanishes the moment some OTHER segment in the same phrase resolves.
  // See this function's own doc comment, "COVERAGE CHECK, SEPARATE FROM
  // THE SCAN ABOVE", for the full case ("Seattle; Olympai").
  for (const segment of splitPhraseIntoSegments(phrase)) {
    const trimmedSegment = segment.trim();
    if (trimmedSegment.length === 0) continue;
    if (segmentNamesAnyKnownCity(trimmedSegment)) continue;
    // ticket 0ccf9be, item 1: a segment that is a country name ("USA") or a
    // traditional, period-abbreviated state name ("Wash.") names no city at
    // all, so it should not be reported as if it were an unrecognized CITY
    // name -- see `isNonCityToken`'s doc comment.
    if (isNonCityToken(trimmedSegment)) continue;
    unresolvedMessages.push(
      `no coordinate data for "${trimmedSegment}" in the bundled dataset -- "include nearby cities" has no effect for this location`,
    );
  }

  return { resolved, unresolvedMessages };
}

/**
 * The default "no coordinate data at all" message, or `unresolvedMessages`
 * verbatim when `resolveCallerCities` already has something more specific to
 * say (ambiguous / wrong region). Factored out so `compileNearbyCityMatchers`'s
 * `console.warn` (operator-visible) and `nearbyCityExpansionWarnings` (the
 * caller-facing one surfaced through the API -- ticket e5e1aa1 review round
 * 2, D8) can never drift out of sync in wording -- they call this with the
 * SAME `unresolvedMessages` array `resolveCallerCities` already computed,
 * not two independent re-derivations of it.
 */
function unresolvedReasonMessages(phrase: string, unresolvedMessages: string[]): string[] {
  if (unresolvedMessages.length > 0) return unresolvedMessages;
  return [
    `no coordinate data for "${phrase.trim()}" in the bundled dataset -- "include nearby cities" has no effect for this location`,
  ];
}

/**
 * The reasons `phrase` could not be expanded when "include nearby cities" is
 * on -- the caller-facing half of the fix for reference ticket e5e1aa1's central acceptance
 * criterion ("a city with no coordinate data is reported to the user rather
 * than silently matching nothing"), which `compileNearbyCityMatchers`'s
 * `console.warn` alone did not satisfy (review round 2, D8: a server log
 * line is visible to an operator, not to the user filling in the checkbox).
 *
 * In the reference app the filter called this once per `nearLocations`
 * phrase, the API returned the result, and the search form rendered it next
 * to the checkbox. Here, surfacing it is wired through GET/PUT /preferences
 * (ticket 9cdd004; apps/api/src/preferences/routes.ts's `nearbyCityWarnings`)
 * -- the preferences UI that renders it next to the checkbox is a later
 * child of epic d62da24. `[]` for a phrase that resolved EVERY city it named
 * (nothing to report) or that is blank -- a non-blank phrase that names no
 * recognizable city at all ("Remote", "EMEA", a typo) still reports, same as
 * `compileNearbyCityMatchers`'s own console.warn and for the same reason:
 * this function cannot tell "unsupported real city" apart from "not a city"
 * either, and over-reporting a harmless case costs far less than silently
 * swallowing a real one again.
 *
 * PER-SEGMENT, NOT WHOLE-PHRASE (fix for ticket 9cdd004, comment #1, flagged
 * in 2a1594a's review): a phrase can name MORE than one city
 * (`resolveCallerCities`'s own doc comment -- "Seattle or Bellevue" is a
 * real, supported shape), and `resolveCallerCities` already collects a
 * separate `unresolvedMessages` entry for every segment that failed to
 * resolve, independently of whether some OTHER segment in the same phrase
 * resolved fine. The bug this fixes: an earlier version of this function
 * returned `[]` whenever `resolved.size > 0`, which threw those
 * per-segment messages away the moment ANY part of the phrase resolved --
 * so "Seattle; Boston" (a real multi-city phrase shape, see this file's
 * header) expanded "Seattle" fine and silently dropped the ambiguous
 * "Boston" with no warning at all, the exact "NEVER SILENT" violation
 * (epic d62da24) this whole module exists to avoid. Returning
 * `unresolvedMessages` whenever it is non-empty -- regardless of whether
 * `resolved` is ALSO non-empty -- means a phrase that is PARTLY resolved
 * still reports the part that is not. Only a phrase that resolves
 * completely clean (`unresolvedMessages` empty) and names at least one city
 * (`resolved` non-empty) returns `[]`; a phrase resolving nothing at all
 * still gets the generic "no coordinate data" message via
 * `unresolvedReasonMessages`, exactly as before.
 */
export function nearbyCityExpansionWarnings(phrase: string): string[] {
  if (phrase.trim().length === 0) return [];
  const { resolved, unresolvedMessages } = resolveCallerCities(phrase);
  if (resolved.size > 0 && unresolvedMessages.length === 0) return [];
  return unresolvedReasonMessages(phrase, unresolvedMessages);
}

/**
 * The extra location matchers one `nearLocations` phrase earns when
 * "include nearby cities" is on. Empty for a phrase that resolves to no
 * coordinate at all -- see below for what that means and what this function
 * does about it instead of staying silent.
 *
 * Each matcher is "this posting names that city, and does not place it in a
 * region the within-radius scan didn't find it in" (`cityIsInRegions`). The
 * caller's own literal matcher is NOT included here: the filter must always
 * compile and test that one itself (`makePhraseMatcher`, filter.ts), unmodified, which is what makes
 * expansion purely additive.
 *
 * EVERY city within radius gets a matcher, INCLUDING the one the caller
 * typed -- it is always within its own radius (distance 0), so it is always
 * among `nearby`'s keys for a resolved phrase. This is why a SUCCESSFULLY
 * RESOLVED phrase can never produce zero matchers (ticket 410e1a2 review
 * finding F2's fix, preserved by construction rather than by special-casing
 * the named city the way the old table had to).
 *
 * That invariant is what makes `matchers.length === 0` an unambiguous signal
 * that resolution failed -- not "resolved to a city with nothing nearby",
 * which cannot happen. THIS IS THE FIX FOR THE ACTUAL BUG (ticket e5e1aa1):
 * a city absent from the dataset, named with the wrong region, or ambiguous
 * with no region given, now produces a `console.warn` naming the phrase and
 * the reason, rather than the silent no-op a real user hit typing "Olympia" under
 * the old table. The warning fires for ANY non-blank phrase that resolves to
 * nothing -- including a phrase that was never meant as a city at all
 * ("Remote", "EMEA") -- because this function has no principled way to tell
 * "an unsupported real city" apart from "not a city", and the cost of a
 * same-session developer/operator log line for the latter is far smaller
 * than the cost of silently swallowing the former again. A blank phrase
 * ("", "  ") produces neither a matcher nor a warning: it names no attempt
 * at a location, same as today.
 *
 * PER-SEGMENT, NOT WHOLE-PHRASE (fix for ticket 9cdd004, comment #1): the
 * warning condition used to be `matchers.length === 0`, i.e. "the WHOLE
 * phrase resolved to nothing" -- which missed a phrase that names more than
 * one city where only SOME of them resolve ("Seattle; Boston": matchers is
 * non-empty because Seattle resolved, so the old condition never fired, and
 * the ambiguous "Boston" half was dropped with no warning at all). The
 * condition now ALSO fires whenever `unresolvedMessages` is non-empty,
 * which `resolveCallerCities` populates per-segment regardless of whether
 * some other segment in the same phrase resolved -- see
 * `nearbyCityExpansionWarnings`'s doc comment for the full case. The
 * original `matchers.length === 0` arm stays, unchanged, for a phrase that
 * names no recognizable city at all ("Remote", "EMEA"), where
 * `unresolvedMessages` is empty too and only the generic message applies.
 */
export function compileNearbyCityMatchers(phrase: string): ((location: string) => boolean)[] {
  const { resolved, unresolvedMessages } = resolveCallerCities(phrase);
  const nearby = new Map<string, Set<string>>();
  for (const coordinates of resolved.values()) {
    for (const { lat, lon } of coordinates) {
      for (const candidate of CITY_COORDINATES) {
        if (haversineMiles(lat, lon, candidate.lat, candidate.lon) <= NEARBY_CITY_RADIUS_MILES) {
          let states = nearby.get(candidate.name);
          if (states === undefined) {
            states = new Set();
            nearby.set(candidate.name, states);
          }
          states.add(candidate.state);
        }
      }
    }
  }

  const matchers = [...nearby.entries()].map(([name, states]) => {
    const regions = [...states];
    return (location: string) => cityIsInRegions(name, location, regions, "posting");
  });

  if (phrase.trim().length > 0 && (matchers.length === 0 || unresolvedMessages.length > 0)) {
    for (const message of unresolvedReasonMessages(phrase, unresolvedMessages)) {
      console.warn(`[nearbyCities] "include nearby cities" could not expand: ${message}`);
    }
  }

  return matchers;
}

/**
 * The city names a phrase expands to within `NEARBY_CITY_RADIUS_MILES`
 * miles, EXCLUDING the names the phrase itself resolved to -- "what will
 * this checkbox pull in, beyond what I typed". Exported for tests and for a
 * future UI surface (e.g. a dynamic version of the checkbox's own label
 * text, which the reference app deliberately left static and generic);
 * `compileNearbyCityMatchers` is what the filter
 * itself uses, and it deliberately covers the named city too (see its own
 * doc comment for why that is not the same list).
 */
export function nearbySiblingCitiesFor(phrase: string): string[] {
  const { resolved } = resolveCallerCities(phrase);
  const named = new Set(resolved.keys());
  const siblings = new Set<string>();
  for (const coordinates of resolved.values()) {
    for (const { lat, lon } of coordinates) {
      for (const candidate of CITY_COORDINATES) {
        if (
          !named.has(candidate.name) &&
          haversineMiles(lat, lon, candidate.lat, candidate.lon) <= NEARBY_CITY_RADIUS_MILES
        ) {
          siblings.add(candidate.name);
        }
      }
    }
  }
  return [...siblings];
}
