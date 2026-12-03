import { describe, expect, it } from "vitest";
import { redactSensitiveQuery } from "../src/logging/redact.js";

describe("redactSensitiveQuery", () => {
  it("leaves a URL with no query string alone", () => {
    expect(redactSensitiveQuery("/auth/verify")).toBe("/auth/verify");
    expect(redactSensitiveQuery("/health")).toBe("/health");
  });

  it("replaces a token value but keeps the path and the parameter name", () => {
    expect(redactSensitiveQuery("/auth/verify?token=hLq9_secret-value")).toBe(
      "/auth/verify?token=REDACTED",
    );
  });

  it("leaves harmless parameters untouched, including their encoding", () => {
    expect(redactSensitiveQuery("/applications?status=applied&q=staff%20engineer")).toBe(
      "/applications?status=applied&q=staff%20engineer",
    );
  });

  it("redacts only the sensitive parameter when they are mixed", () => {
    expect(redactSensitiveQuery("/auth/verify?next=/dashboard&token=abc&page=2")).toBe(
      "/auth/verify?next=/dashboard&token=REDACTED&page=2",
    );
  });

  it("matches the parameter name case-insensitively and when percent-encoded", () => {
    expect(redactSensitiveQuery("/x?TOKEN=abc")).toBe("/x?TOKEN=REDACTED");
    expect(redactSensitiveQuery("/x?%74oken=abc")).toBe("/x?%74oken=REDACTED");
  });

  it("covers the other credential-shaped parameter names a future route might use", () => {
    expect(redactSensitiveQuery("/oauth/callback?code=xyz&state=ok")).toBe(
      "/oauth/callback?code=REDACTED&state=ok",
    );
    expect(redactSensitiveQuery("/x?access_token=a&refresh_token=b")).toBe(
      "/x?access_token=REDACTED&refresh_token=REDACTED",
    );
  });

  it("redacts a repeated sensitive parameter, not just the first", () => {
    expect(redactSensitiveQuery("/x?token=a&token=b")).toBe("/x?token=REDACTED&token=REDACTED");
  });

  it("handles a valueless or empty sensitive parameter without throwing", () => {
    expect(redactSensitiveQuery("/auth/verify?token")).toBe("/auth/verify?token=REDACTED");
    expect(redactSensitiveQuery("/auth/verify?token=")).toBe("/auth/verify?token=REDACTED");
    expect(redactSensitiveQuery("/auth/verify?")).toBe("/auth/verify?");
  });

  it("does not throw on a malformed percent-encoded name", () => {
    // A log serializer that can throw takes request logging down with it.
    expect(redactSensitiveQuery("/x?%E0%A4%A=1&token=abc")).toBe("/x?%E0%A4%A=1&token=REDACTED");
  });

  it("does not redact a parameter that merely contains a sensitive name", () => {
    expect(redactSensitiveQuery("/x?tokenish=visible&my_token_count=3")).toBe(
      "/x?tokenish=visible&my_token_count=3",
    );
  });
});
