import { describe, expect, it } from "vitest";
import { jobTitleKey } from "../src/validation/jobTitleKey.js";

// --------------------------------------------------------------------------
// Ticket 43b1ee8. No database: jobTitleKey is a pure function, and this file
// is the unit-level half of the HTTP tests in test/preferences.test.ts's
// "a dismissed title stays dismissed however it is spelled" block -- same
// variants, asserted directly on the fold rather than through two routes.
//
// EVERY EQUIVALENCE BELOW IS ONE THE FABLE REVIEW OF THIS TICKET ACTUALLY
// RESURRECTED against the first version, which keyed seen_job_titles on the
// exact title text: it dismissed one spelling, had a second resume suggest
// another, and the title came back.
// --------------------------------------------------------------------------

/** Pairs that MUST key the same, named as the variant they represent. */
const SAME: Array<[name: string, a: string, b: string]> = [
  // The one that is not hypothetical: mergeTitleSuggestions dedupes
  // case-insensitively only WITHIN one resume, so two resumes really do
  // store these two forms (src/resumes/analysis.ts).
  ["case", "Software Engineer", "software engineer"],
  ["trailing period", "Software Engineer", "Software Engineer."],
  ["trailing period and space", "Software Engineer", "Software Engineer. "],
  ["curly vs straight apostrophe", "Developer’s Advocate", "Developer's Advocate"],
  ["modifier-letter apostrophe", "Developerʼs Advocate", "Developer's Advocate"],
  ["accent", "Café Manager", "Cafe Manager"],
  // Same visible string, two encodings: e + U+0301 versus the precomposed
  // U+00E9. Byte-different, so an exact match treats them as two titles.
  ["NFC vs NFD", "Caf\u00e9 Manager", "Cafe\u0301 Manager"],
  ["internal double space", "Software  Engineer", "Software Engineer"],
  ["internal no-break space", "Software\u00a0Engineer", "Software Engineer"],
  ["leading and trailing whitespace", "  Software Engineer  ", "Software Engineer"],
  ["full-width letters (NFKC)", "Ｓoftware Engineer", "Software Engineer"],
];

/** Pairs that MUST NOT key the same: folding must not become merging. */
const DIFFERENT: Array<[name: string, a: string, b: string]> = [
  ["a seniority prefix is a different title", "Software Engineer", "Senior Software Engineer"],
  ["a different word is a different title", "Software Engineer", "Software Architect"],
  ["an internal period is kept", "R.N. Supervisor", "RN Supervisor"],
  ["leading punctuation is kept", ".Net Developer", "Net Developer"],
  // Devanagari vowel signs are combining marks but are not decoration --
  // they change the word. This is why the mark strip is scoped to Latin
  // bases instead of being a bare \p{M} strip: folding here would merge
  // two genuinely different titles, and merging is suppression.
  ["Devanagari vowel signs survive", "शिक्षक", "शक्षक"],
  // Degenerate all-punctuation titles (PUT /preferences accepts them as
  // non-empty strings) must not all collapse onto one empty key.
  ["all-punctuation titles stay distinct", ".", ".."],
];

describe("jobTitleKey", () => {
  it.each(SAME)("folds %s", (_name, a, b) => {
    expect(jobTitleKey(a)).toBe(jobTitleKey(b));
  });

  it.each(DIFFERENT)("keeps %s", (_name, a, b) => {
    expect(jobTitleKey(a)).not.toBe(jobTitleKey(b));
  });

  it("is idempotent: keying a key changes nothing", () => {
    for (const [, a] of [...SAME, ...DIFFERENT]) {
      expect(jobTitleKey(jobTitleKey(a))).toBe(jobTitleKey(a));
    }
  });

  it("never answers the empty string for a title PUT /preferences would accept", () => {
    for (const title of ["Software Engineer", ".", "...", " .", "श"]) {
      expect(jobTitleKey(title)).not.toBe("");
    }
  });

  it("is a MATCHING key, not a display or storage value: it is allowed to look nothing like the title", () => {
    expect(jobTitleKey("  Café  Manager. ")).toBe("cafe manager");
  });
});
