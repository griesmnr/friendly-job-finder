import { describe, expect, it } from "vitest";
import { MAX_RESUME_NAME_LENGTH, validateResumeName } from "../src/resumes/name.js";

// --------------------------------------------------------------------------
// Pure unit tests: no Postgres, no network, no Fastify.
//
// deriveResumeName/resolveResumeName and their ~35 tests USED to live in
// this file (ticket 63b9edb) -- filename-derived default resume names.
// Epic 2876bb5 decision 2 was REVISED (2026-12-09, Nicole, after seeing
// the implementation): "I don't think it should infer... just call it
// resume 1 and make them, or give them the option to rename." There is no
// more filename inference anywhere in this app -- the first (pre-auth)
// upload's default name is the literal "Resume 1", assigned directly in
// src/resumes/routes.ts, not derived from anything. deriveResumeName and
// resolveResumeName were removed as dead code rather than left as a trap
// -- see that module's own doc comment. validateResumeName is UNCHANGED
// and still the real validator for an explicitly-sent name (POST
// /onboarding/resume's optional `name` field, and PATCH /resumes/:id's
// required one, which is where renaming now actually lives -- child E,
// ticket 7dff538) -- its coverage below is untouched by any of this.
// --------------------------------------------------------------------------

describe("validateResumeName", () => {
  it("accepts a normal name, trimmed", () => {
    expect(validateResumeName("  My Resume  ")).toEqual({ ok: true, value: "My Resume" });
  });

  it("rejects a non-string value", () => {
    expect(validateResumeName(123)).toEqual({ ok: false, message: "name must be a string." });
    expect(validateResumeName(null)).toEqual({ ok: false, message: "name must be a string." });
    expect(validateResumeName(undefined)).toEqual({ ok: false, message: "name must be a string." });
  });

  it("rejects an empty string", () => {
    expect(validateResumeName("")).toEqual({ ok: false, message: "name must not be empty." });
  });

  it("rejects a whitespace-only string, naming the field", () => {
    const result = validateResumeName("   ");
    expect(result).toEqual({ ok: false, message: "name must not be empty." });
  });

  it("uses the custom field name in its message", () => {
    const result = validateResumeName("   ", "resumeName");
    expect(result).toEqual({ ok: false, message: "resumeName must not be empty." });
  });

  it("rejects a name longer than MAX_RESUME_NAME_LENGTH", () => {
    const tooLong = "a".repeat(MAX_RESUME_NAME_LENGTH + 1);
    expect(validateResumeName(tooLong)).toEqual({
      ok: false,
      message: `name must be at most ${MAX_RESUME_NAME_LENGTH} characters.`,
    });
  });

  it("accepts a name at exactly MAX_RESUME_NAME_LENGTH", () => {
    const exact = "a".repeat(MAX_RESUME_NAME_LENGTH);
    expect(validateResumeName(exact)).toEqual({ ok: true, value: exact });
  });

  it("rejects a lone UTF-16 surrogate instead of silently accepting it", () => {
    const result = validateResumeName("resume \ud800 name");
    expect(result).toEqual({ ok: false, message: "name must be valid Unicode text." });
  });

  it("rejects control characters", () => {
    const result = validateResumeName("resume\u0007name");
    expect(result).toEqual({ ok: false, message: "name must not contain control characters." });
  });

  it("accepts non-ASCII text", () => {
    expect(validateResumeName("日本語のレジュメ")).toEqual({ ok: true, value: "日本語のレジュメ" });
  });

  it("measures the length cap by Unicode CODE POINT, not UTF-16 code unit -- exactly MAX_RESUME_NAME_LENGTH astral-plane characters (2 units each) must still be accepted", () => {
    const exactlyAtTheLimit = "😀".repeat(MAX_RESUME_NAME_LENGTH);
    expect(exactlyAtTheLimit.length).toBe(MAX_RESUME_NAME_LENGTH * 2);
    expect(validateResumeName(exactlyAtTheLimit)).toEqual({
      ok: true,
      value: exactlyAtTheLimit,
    });
  });

  it("still rejects one MORE astral-plane character than the code-point cap allows", () => {
    const oneOver = "😀".repeat(MAX_RESUME_NAME_LENGTH + 1);
    expect(validateResumeName(oneOver)).toEqual({
      ok: false,
      message: `name must be at most ${MAX_RESUME_NAME_LENGTH} characters.`,
    });
  });
});
