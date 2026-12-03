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
