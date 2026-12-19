import { describe, expect, it, vi } from "vitest";

describe("features", () => {
  it("ships with ApplyBot's UI switched off (ticket 028607b)", async () => {
    const actual = await vi.importActual<typeof import("@/lib/features")>("@/lib/features");
    expect(actual.APPLYBOT_UI_ENABLED).toBe(false);
  });

  // The load-bearing fact for ticket bc73c22, and it had no test until the
  // review mutated the real constant to `true` and watched all 670 pass.
  //
  // App.test.tsx `vi.mock`s this module, so it proves the ROUTE gates on the
  // flag -- it cannot prove the flag SHIPS false. Those are different claims
  // and only this one keeps a fake "we found your applications in your inbox"
  // screen out of production. The ApplyBot case above already established the
  // pattern; the new flag just was not added to it.
  it("ships with the Gmail UX scaffolding switched off (ticket bc73c22)", async () => {
    const actual = await vi.importActual<typeof import("@/lib/features")>("@/lib/features");
    expect(actual.GMAIL_UI_SCAFFOLD_ENABLED).toBe(false);
  });
});
