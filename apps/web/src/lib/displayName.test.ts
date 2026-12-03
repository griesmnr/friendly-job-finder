import { describe, expect, it } from "vitest";
import { deriveDisplayName } from "./displayName.ts";

describe("deriveDisplayName", () => {
  it("capitalizes a bare local-part", () => {
    expect(deriveDisplayName("nicole@griesmeyer.org")).toBe("Nicole");
  });

  it("splits a dot-separated local-part into capitalized words", () => {
    expect(deriveDisplayName("first.last@example.com")).toBe("First Last");
  });

  it("splits an underscore-separated local-part into capitalized words", () => {
    expect(deriveDisplayName("first_last@example.com")).toBe("First Last");
  });

  it("splits a hyphen-separated local-part into capitalized words", () => {
    expect(deriveDisplayName("first-last@example.com")).toBe("First Last");
  });

  it("falls back to capitalizing the whole local-part when there is a numeric suffix with no separator", () => {
    expect(deriveDisplayName("nicole123@example.com")).toBe("Nicole123");
  });

  it("works generically for any user's email, not just a hardcoded one", () => {
    expect(deriveDisplayName("jordan.smith@anycompany.io")).toBe("Jordan Smith");
  });
});
