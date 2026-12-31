import { describe, expect, it, vi } from "vitest";

describe("features", () => {
  it("ships with ApplyBot's UI switched on (ticket e5e0f10, reversing 028607b)", async () => {
    const actual = await vi.importActual<typeof import("@/lib/features")>("@/lib/features");
    expect(actual.APPLYBOT_UI_ENABLED).toBe(true);
  });
});
