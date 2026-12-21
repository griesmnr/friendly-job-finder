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
  //
  // Ticket 0022243 renamed the constant (GMAIL_UI_SCAFFOLD_ENABLED ->
  // GMAIL_EMAIL_TOOLS_UI_ENABLED) when it made the import half of that
  // section real -- see that constant's own comment in features.ts for why
  // it was renamed rather than retired. The default this test guards is
  // unchanged: still `false`.
  it("ships with the Gmail email-tools section switched off (ticket bc73c22, renamed by 0022243)", async () => {
    const actual = await vi.importActual<typeof import("@/lib/features")>("@/lib/features");
    expect(actual.GMAIL_EMAIL_TOOLS_UI_ENABLED).toBe(false);
  });
});
