import { describe, expect, it } from "vitest";
import { activeKeywords, matchesAnyKeyword } from "../../src/sources/keywords.js";

// The shared adapter-side prefilter (ticket e0a549a). It must keep exactly
// the union of what the old one-keyword-per-call substring check kept.
describe("activeKeywords", () => {
  it("trims, lower-cases, drops blanks and duplicates, keeps order", () => {
    expect(
      activeKeywords({ keywords: [" Software Engineer ", "", "   ", "software engineer", "C++"] }),
    ).toEqual(["software engineer", "c++"]);
  });

  it("absent or empty keywords mean no restriction (empty list), not match-nothing", () => {
    expect(activeKeywords({})).toEqual([]);
    expect(activeKeywords({ keywords: [] })).toEqual([]);
    expect(matchesAnyKeyword([], "anything")).toBe(true);
  });
});

describe("matchesAnyKeyword", () => {
  it("matches when ANY keyword is a case-insensitive substring of ANY haystack (title or description)", () => {
    const keywords = activeKeywords({ keywords: ["Data Engineer", "kafka"] });
    expect(matchesAnyKeyword(keywords, "Senior DATA ENGINEER", "")).toBe(true);
    expect(matchesAnyKeyword(keywords, "Backend Developer", "We run Kafka at scale")).toBe(true);
    expect(matchesAnyKeyword(keywords, "Backend Developer", "We run Postgres")).toBe(false);
  });

  it("is a raw substring (looser than filter.ts's word-boundary rule), so it never hides a posting the real filter would match", () => {
    const keywords = activeKeywords({ keywords: ["engineer"] });
    expect(matchesAnyKeyword(keywords, "Engineering Manager")).toBe(true);
  });
});
