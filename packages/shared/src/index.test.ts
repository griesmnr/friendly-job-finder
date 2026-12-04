import { describe, expect, it } from "vitest";
import { APPLICATION_STATUSES, isApplicationStatus } from "./index.js";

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
  it("is exactly the 8-stage funnel, in funnel order -- not just the right set", () => {
    // Deliberately NOT a sorted-set comparison: APPLICATION_STATUSES is
    // typed `readonly ApplicationStatus[]`, an array, not a Set -- so a
    // value could be silently dropped (if something else elsewhere still
    // happens to cover it) or reordered without TypeScript catching it.
    // Order matters here: it's a funnel, and the dashboard/future UI may
    // render stages in this sequence, so this asserts the exact ordered
    // array, not merely "these 8 values are present".
    expect(APPLICATION_STATUSES).toEqual([
      "backlog",
      "needs_action",
      "applied",
      "heard_back",
      "interviewing",
      "offer",
      "rejected",
      "closed",
    ]);
  });
});
