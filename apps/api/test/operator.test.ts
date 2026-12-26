import { describe, expect, it } from "vitest";
import { isOperatorEmail, readOperatorEmail } from "../src/admin/operator.js";

// --------------------------------------------------------------------------
// Pure unit tests for the operator gate (ticket 18aefc8, epic cc203ca) --
// no database, no Fastify app. admin-ai-spend.test.ts covers the gate
// wired into the real route; this file pins the comparison logic itself.
// --------------------------------------------------------------------------

function env(value: string | undefined): NodeJS.ProcessEnv {
  return value === undefined ? {} : { OPERATOR_EMAIL: value };
}

describe("readOperatorEmail", () => {
  it("is null when OPERATOR_EMAIL is unset", () => {
    expect(readOperatorEmail(env(undefined))).toBeNull();
  });

  it("is null when OPERATOR_EMAIL is blank or whitespace-only", () => {
    expect(readOperatorEmail(env(""))).toBeNull();
    expect(readOperatorEmail(env("   "))).toBeNull();
  });

  it("normalizes to trimmed lowercase, same as users.email", () => {
    expect(readOperatorEmail(env("  Nicole@Example.com  "))).toBe("nicole@example.com");
  });
});

describe("isOperatorEmail", () => {
  it("is false when no operator is configured, for any email", () => {
    expect(isOperatorEmail("nicole@example.com", env(undefined))).toBe(false);
  });

  it("is true only for the exact configured identity, case/whitespace-insensitive", () => {
    const configured = env("nicole@example.com");
    expect(isOperatorEmail("nicole@example.com", configured)).toBe(true);
    expect(isOperatorEmail("  Nicole@Example.Com  ", configured)).toBe(true);
    expect(isOperatorEmail("nicole@example.com.evil.com", configured)).toBe(false);
    expect(isOperatorEmail("friend@example.com", configured)).toBe(false);
  });

  it("does not treat a prefix or substring match as a match", () => {
    const configured = env("nic@example.com");
    expect(isOperatorEmail("nicole@example.com", configured)).toBe(false);
  });
});
