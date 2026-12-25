import { describe, expect, it } from "vitest";
import {
  APPLICATION_STATUSES,
  DATA_SOURCE_IDS,
  LEVEL_FITS,
  MATCH_SCORE_COMPONENT_KEYS,
  MATCH_SCORE_COMPONENT_WEIGHTS,
  type MatchScoreComponents,
  SCORE_NOISE_FLOOR,
  compareMatchScores,
  deriveMatchScore,
  isApplicationStatus,
  isDataSourceId,
  isLevelFit,
  isMatchScoreComponents,
  measurablyMovedMatchScoreComponents,
} from "./index.js";

describe("isApplicationStatus", () => {
  it("accepts every known status", () => {
    for (const status of APPLICATION_STATUSES) {
      expect(isApplicationStatus(status)).toBe(true);
    }
  });

  it("rejects an unknown status", () => {
    expect(isApplicationStatus("withdrawn")).toBe(false);
  });
});

describe("APPLICATION_STATUSES", () => {
  it("is exactly the 9-stage funnel, in funnel order -- not just the right set", () => {
    // Deliberately NOT a sorted-set comparison: APPLICATION_STATUSES is
    // typed `readonly ApplicationStatus[]`, an array, not a Set -- so a
    // value could be silently dropped (if something else elsewhere still
    // happens to cover it) or reordered without TypeScript catching it.
    // Order matters here: it's a funnel, and the dashboard/future UI may
    // render stages in this sequence, so this asserts the exact ordered
    // array, not merely "these 9 values are present".
    expect(APPLICATION_STATUSES).toEqual([
      "backlog",
      "needs_action",
      "applied",
      "heard_back",
      "interviewing",
      "offer",
      "rejected",
      "closed",
      "not_interested",
    ]);
  });
});

describe("isLevelFit", () => {
  it("accepts every known level fit", () => {
    for (const levelFit of LEVEL_FITS) {
      expect(isLevelFit(levelFit)).toBe(true);
    }
  });

  it("rejects an unknown value", () => {
    expect(isLevelFit("overqualified ")).toBe(false);
  });
});

describe("LEVEL_FITS", () => {
  it("is exactly the 3-value set the scoring call's levelFit schema field uses", () => {
    expect(LEVEL_FITS).toEqual(["underqualified", "well_matched", "overqualified"]);
  });
});

describe("isDataSourceId", () => {
  it("accepts every known data source id", () => {
    for (const id of DATA_SOURCE_IDS) {
      expect(isDataSourceId(id)).toBe(true);
    }
  });

  it("rejects an unknown id", () => {
    expect(isDataSourceId("linkedin")).toBe(false);
  });

  it("rejects a min_salary-shaped value -- that field was removed from scope (git-bug 6fd665c)", () => {
    expect(isDataSourceId("min_salary")).toBe(false);
  });
});

describe("DATA_SOURCE_IDS", () => {
  it("is exactly the 8 adapter ids from the reference repo's registry, plus himalayas (ticket 865a655), no more and no fewer", () => {
    expect(DATA_SOURCE_IDS).toEqual([
      "usajobs",
      "greenhouse",
      "lever",
      "ashby",
      "smartrecruiters",
      "workable",
      "recruitee",
      "rippling",
      "himalayas",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Match-score components (ticket 5d0c45f)
// ---------------------------------------------------------------------------

function components(overrides: Partial<MatchScoreComponents> = {}): MatchScoreComponents {
  return { skillsMatch: 80, experienceDepth: 80, domainFit: 80, keywordCoverage: 80, ...overrides };
}

describe("MATCH_SCORE_COMPONENT_WEIGHTS", () => {
  it("sums to exactly 100 across exactly the four keys, so a weighted mean of 0-100 inputs is a 0-100 output", () => {
    // Load-bearing, not a tautology: deriveMatchScore divides by 100 and
    // does not normalise. Weights summing to 95 would make every score
    // silently 5% low, and weights summing to 110 would push a perfect
    // candidate to 110, through the 0-100 CHECK on match_score and into a
    // raw Postgres error on write.
    const total = MATCH_SCORE_COMPONENT_KEYS.reduce(
      (sum, key) => sum + MATCH_SCORE_COMPONENT_WEIGHTS[key],
      0,
    );
    expect(total).toBe(100);
    expect(Object.keys(MATCH_SCORE_COMPONENT_WEIGHTS).sort()).toEqual(
      [...MATCH_SCORE_COMPONENT_KEYS].sort(),
    );
  });
});

describe("deriveMatchScore", () => {
  it("weights the four components rather than averaging them", () => {
    // 40*100 + 25*0 + 15*0 + 20*0 = 4000 -> 40. A plain mean would say 25.
    expect(
      deriveMatchScore(
        components({ skillsMatch: 100, experienceDepth: 0, domainFit: 0, keywordCoverage: 0 }),
      ),
    ).toBe(40);
    // ...and the same 100 in the lightest dimension is worth 15, not 25.
    expect(
      deriveMatchScore(
        components({ skillsMatch: 0, experienceDepth: 0, domainFit: 100, keywordCoverage: 0 }),
      ),
    ).toBe(15);
  });

  it("lands on totals that are NOT multiples of five -- the whole reason the schema changed", () => {
    // THE DEFECT THIS TICKET EXISTS FOR. A model asked for one bare 0-100
    // integer answers on multiples of five, so Nicole's 80% -> 80% could
    // not have shown a real 3-point gain even if there was one. Four
    // components weighted 40/25/15/20 put the total anywhere: these four
    // are each multiples of five and the total is 81.
    expect(
      deriveMatchScore({
        skillsMatch: 90,
        experienceDepth: 75,
        domainFit: 70,
        keywordCoverage: 80,
      }),
    ).toBe(81);
    // One component moving by five moves the total by one, which is the
    // granularity a 3-point gain needs to be visible at all.
    expect(
      deriveMatchScore({
        skillsMatch: 90,
        experienceDepth: 75,
        domainFit: 70,
        keywordCoverage: 85,
      }),
    ).toBe(82);
  });

  it("returns the component value itself when all four agree", () => {
    expect(
      deriveMatchScore(
        components({ skillsMatch: 63, experienceDepth: 63, domainFit: 63, keywordCoverage: 63 }),
      ),
    ).toBe(63);
  });

  it("stays inside 0-100 at both extremes", () => {
    expect(
      deriveMatchScore(
        components({ skillsMatch: 0, experienceDepth: 0, domainFit: 0, keywordCoverage: 0 }),
      ),
    ).toBe(0);
    expect(
      deriveMatchScore(
        components({
          skillsMatch: 100,
          experienceDepth: 100,
          domainFit: 100,
          keywordCoverage: 100,
        }),
      ),
    ).toBe(100);
  });

  it("rounds rather than truncating", () => {
    // 40*85 + 25*80 + 15*84 + 20*80 = 8260 -> 82.6. Math.floor would say
    // 82; a score rounded the wrong way on every row is the kind of drift
    // nobody notices and nobody can explain later.
    expect(
      deriveMatchScore({
        skillsMatch: 85,
        experienceDepth: 80,
        domainFit: 84,
        keywordCoverage: 80,
      }),
    ).toBe(83);
  });
});

describe("isMatchScoreComponents", () => {
  it("accepts a complete set of in-range integers", () => {
    expect(isMatchScoreComponents(components())).toBe(true);
    expect(isMatchScoreComponents(components({ skillsMatch: 0, keywordCoverage: 100 }))).toBe(true);
  });

  it.each([
    ["null", null],
    ["an array", [80, 80, 80, 80]],
    ["a number", 80],
    ["a missing dimension", { skillsMatch: 80, experienceDepth: 80, domainFit: 80 }],
    ["a non-integer", { ...components(), domainFit: 80.5 }],
    ["an over-range value", { ...components(), skillsMatch: 101 }],
    ["a negative value", { ...components(), keywordCoverage: -1 }],
    ["a numeric string", { ...components(), experienceDepth: "80" }],
  ])("rejects %s", (_label, value) => {
    expect(isMatchScoreComponents(value)).toBe(false);
  });

  it("accepts a set carrying extra keys -- this is a shape check on the four, not a whitelist", () => {
    // Deliberate, and worth pinning: the model's own reply is schema-
    // constrained with additionalProperties:false, and the jsonb column
    // only ever receives what this app wrote. Rejecting extras here would
    // turn a future fifth dimension's rollout into every old row reading
    // as unscored.
    expect(isMatchScoreComponents({ ...components(), cultureFit: 50 })).toBe(true);
  });
});

describe("SCORE_NOISE_FLOOR", () => {
  it("is the per-component null RANGE measured by 35868e6, not a multiple of a standard deviation", () => {
    // Recomputable from apps/api/scripts/artifacts/35868e6-attribution.json
    // and -run2.json: fifteen `variant: "baseline"` samples over
    // byte-identical bytes, whose per-component observed ranges are
    // skills 68-72, depth 72-78, domain 22-30, keyword 38-42.
    //
    // PINNED AS LITERALS ON PURPOSE. A symbolic assertion against a
    // derived figure would let someone "simplify" these to one shared
    // number -- which is precisely the mistake the constant's own comment
    // argues against, since domainFit's span is twice skillsMatch's.
    expect(SCORE_NOISE_FLOOR.components).toEqual({
      skillsMatch: 4,
      experienceDepth: 6,
      domainFit: 8,
      keywordCoverage: 4,
    });
    // 61.2 - 56.1 = 5.1, rounded DOWN, so that a reportable total move is
    // 6 points -- the first magnitude none of the 210 null pairings
    // reached.
    expect(SCORE_NOISE_FLOOR.total).toBe(5);
  });

  it("covers exactly the four components, so a fifth dimension cannot be silently unbanded", () => {
    // A new component with no entry here would read `undefined` in
    // measurablyMovedMatchScoreComponents, and `Math.abs(x) > undefined`
    // is false -- so that dimension would never be reported as moving at
    // all. Silent, and in the safe-looking direction.
    expect(Object.keys(SCORE_NOISE_FLOOR.components).sort()).toEqual(
      [...MATCH_SCORE_COMPONENT_KEYS].sort(),
    );
  });
});

describe("compareMatchScores", () => {
  it("calls a difference inside the measured noise floor no difference at all", () => {
    // 27% of the 210 pairings of an UNCHANGED document showed a drop of 3
    // or more, so a 3-point move cannot be attributed to the user's edits.
    expect(compareMatchScores(71, 68)).toBe("within_noise");
    expect(compareMatchScores(68, 71)).toBe("within_noise");
    expect(compareMatchScores(71, 71)).toBe("within_noise");
  });

  it("treats the floor itself as noise, and the next point as movement", () => {
    // STRICTLY GREATER, not >=: 5 IS an observed null move (61.2 - 56.1),
    // and 6 is the first magnitude none of the 210 pairings produced.
    expect(compareMatchScores(60, 65)).toBe("within_noise");
    expect(compareMatchScores(60, 66)).toBe("improved");
    expect(compareMatchScores(65, 60)).toBe("within_noise");
    expect(compareMatchScores(66, 60)).toBe("worsened");
  });

  it("is symmetric -- a drop is suppressed and reported on exactly the same threshold as a rise", () => {
    // Deliberately NOT an asymmetric band. Reporting improvements sooner
    // than regressions would make the product structurally optimistic
    // about its own suggestions, which is a worse failure than the one
    // this band fixes.
    for (let delta = 0; delta <= 12; delta += 1) {
      const up = compareMatchScores(50, 50 + delta);
      const down = compareMatchScores(50, 50 - delta);
      expect(up === "within_noise").toBe(down === "within_noise");
    }
  });

  it("would have called Nicole's 2026-12-24 run a real drop, not noise -- the band is not retrofitted to it", () => {
    // 71 -> 65 is -6, which clears the floor. The band is derived from the
    // measurement, not chosen to explain away the report that prompted it;
    // what changed her case is that both numbers are now measured in one
    // request. Stated as a test so nobody later "fixes" the band by
    // widening it until her headline disappears.
    //
    // REDUNDANT AS A GUARD, AND KEPT ANYWAY. A `total: 6` mutation already
    // fails three tests above, this one included, so nothing here is the
    // only thing holding the band. Its job is to say WHEN this line may
    // legitimately change -- a tripwire, not a tombstone:
    //
    //   LEGITIMATE: a RE-MEASUREMENT over more documents and more draws
    //   finds a wider null range, SCORE_NOISE_FLOOR.total rises, and -6
    //   genuinely stops being resolvable. Update this expectation and say
    //   in the commit which measurement moved the floor.
    //
    //   NOT LEGITIMATE: widening the floor because this headline is
    //   embarrassing, or because a user reported a drop. That is choosing
    //   the instrument to get the reading.
    expect(compareMatchScores(71, 65)).toBe("worsened");
  });
});

describe("measurablyMovedMatchScoreComponents", () => {
  it("returns ONLY the dimensions that moved, with their before and after", () => {
    // The hard UI constraint Nicole set: a table of rows reading "no
    // change" is the clutter she objected to.
    const moved = measurablyMovedMatchScoreComponents(
      components({ keywordCoverage: 55 }),
      components({ keywordCoverage: 80 }),
    );
    expect(moved).toEqual([
      { key: "keywordCoverage", label: "Keyword coverage", before: 55, after: 80 },
    ]);
  });

  it("returns an empty array when nothing moved", () => {
    expect(measurablyMovedMatchScoreComponents(components(), components())).toEqual([]);
  });

  it("reports a DROP as well as a rise", () => {
    // A tailoring run that made a dimension worse must be visible, not
    // filtered out as "not an improvement".
    const moved = measurablyMovedMatchScoreComponents(
      components({ domainFit: 70 }),
      components({ domainFit: 50 }),
    );
    expect(moved).toEqual([{ key: "domainFit", label: "Domain fit", before: 70, after: 50 }]);
  });

  it("orders rows by MATCH_SCORE_COMPONENT_KEYS, not by how much each moved", () => {
    const moved = measurablyMovedMatchScoreComponents(
      components(),
      components({ keywordCoverage: 95, skillsMatch: 90 }),
    );
    expect(moved.map((entry) => entry.key)).toEqual(["skillsMatch", "keywordCoverage"]);
  });

  it("filters a move that does not clear that component's OWN noise span (ticket ff3402d)", () => {
    // This is the behaviour change. The old `!==` rule listed every one of
    // these as a finding; each is inside the range a single unchanged
    // document produced over fifteen scorings.
    expect(
      measurablyMovedMatchScoreComponents(components(), components({ skillsMatch: 84 })),
    ).toEqual([]);
    expect(
      measurablyMovedMatchScoreComponents(components(), components({ experienceDepth: 86 })),
    ).toEqual([]);
    expect(
      measurablyMovedMatchScoreComponents(components(), components({ domainFit: 88 })),
    ).toEqual([]);
    expect(
      measurablyMovedMatchScoreComponents(components(), components({ keywordCoverage: 76 })),
    ).toEqual([]);
  });

  it("uses each component's own span, not one shared threshold", () => {
    // Exactly 7 points of movement on every dimension at once. domainFit's
    // span is 8, so it alone is still noise; the other three clear theirs.
    // A single shared threshold -- whatever value it took -- could not
    // produce this split, which is what makes this test load-bearing
    // rather than a restatement of the constant.
    const moved = measurablyMovedMatchScoreComponents(
      components(),
      components({ skillsMatch: 87, experienceDepth: 87, domainFit: 87, keywordCoverage: 87 }),
    );
    expect(moved.map((entry) => entry.key)).toEqual([
      "skillsMatch",
      "experienceDepth",
      "keywordCoverage",
    ]);
  });

  it("lists a component that cleared its span even when the TOTAL did not clear its own", () => {
    // skillsMatch weighted 40: +10 there is +4 on the total, inside the
    // total floor of 5. Not a contradiction -- it is ticket 5d0c45f's
    // whole case ("a flat total with a moved keywordCoverage") stated in
    // reverse, and the dialog renders both statements together.
    const before = components();
    const after = components({ skillsMatch: 90 });
    expect(compareMatchScores(deriveMatchScore(before), deriveMatchScore(after))).toBe(
      "within_noise",
    );
    expect(measurablyMovedMatchScoreComponents(before, after).map((entry) => entry.key)).toEqual([
      "skillsMatch",
    ]);
  });
});
