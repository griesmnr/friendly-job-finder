import { describe, expect, it } from "vitest";
import {
  MAX_TOKEN_LIFETIME_SECONDS,
  clampExpiresInSeconds,
} from "../src/integrations/google/token-lifetime.js";

describe("clampExpiresInSeconds", () => {
  it("clamps a large expires_in to MAX_TOKEN_LIFETIME_SECONDS", () => {
    expect(clampExpiresInSeconds(10_000_000)).toBe(MAX_TOKEN_LIFETIME_SECONDS);
    expect(clampExpiresInSeconds(1_000_000_000)).toBe(MAX_TOKEN_LIFETIME_SECONDS);
    expect(clampExpiresInSeconds(8.64e12)).toBe(MAX_TOKEN_LIFETIME_SECONDS);
  });

  it("clamps a negative expires_in to 0", () => {
    expect(clampExpiresInSeconds(-1)).toBe(0);
    expect(clampExpiresInSeconds(-3600)).toBe(0);
    expect(clampExpiresInSeconds(-8.64e12)).toBe(0);
  });

  it("preserves legitimate values between 0 and MAX_TOKEN_LIFETIME_SECONDS", () => {
    expect(clampExpiresInSeconds(1)).toBe(1);
    expect(clampExpiresInSeconds(300)).toBe(300);
    expect(clampExpiresInSeconds(3599)).toBe(3599);
    expect(clampExpiresInSeconds(3600)).toBe(3600);
  });

  it("preserves non-finite values so callers can handle them", () => {
    expect(clampExpiresInSeconds(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(clampExpiresInSeconds(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
    expect(Number.isNaN(clampExpiresInSeconds(Number.NaN))).toBe(true);
  });

  it("produces valid timestamps when used with Date constructor", () => {
    // These should not produce Invalid Date
    const now = Date.now();
    const largeClampedMs = now + clampExpiresInSeconds(10_000_000) * 1000;
    expect(new Date(largeClampedMs).getTime()).toBe(largeClampedMs);

    const negativeClampedMs = now + clampExpiresInSeconds(-1) * 1000;
    expect(new Date(negativeClampedMs).getTime()).toBe(negativeClampedMs);
  });
});
