import { describe, expect, it } from "vitest";
import {
  APPLICATION_STATUSES,
  DATA_SOURCE_IDS,
  LEVEL_FITS,
  isApplicationStatus,
  isDataSourceId,
  isLevelFit,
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
  it("is exactly the 8 adapter ids from the reference repo's registry, no more and no fewer", () => {
    expect(DATA_SOURCE_IDS).toEqual([
      "usajobs",
      "greenhouse",
      "lever",
      "ashby",
      "smartrecruiters",
      "workable",
      "recruitee",
      "rippling",
    ]);
  });
});
