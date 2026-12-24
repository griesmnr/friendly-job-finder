import { describe, expect, it } from "vitest";
import run2 from "../scripts/artifacts/35868e6-attribution-run2.json" with { type: "json" };
import run1 from "../scripts/artifacts/35868e6-attribution.json" with { type: "json" };
import { type ApprovedTailoringChange, applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import { extractDocxParagraphs, extractDocxText } from "../src/resumes/docx-text.js";
import { selectTailoringParagraphs } from "../src/resumes/tailoring.js";
import {
  ATTRIBUTION_JOB,
  ATTRIBUTION_JOB_DESCRIPTION,
  ATTRIBUTION_RESUME_PARAGRAPHS,
  buildAttributionResumeDocx,
} from "./fixtures/tailoring-attribution.js";

// --------------------------------------------------------------------------
// TICKET 35868e6's CHEAP HYPOTHESIS, PINNED.
//
// The measurement this ticket exists for compares a score for the original
// resume against a score for the tailored one. That comparison means nothing
// unless the document the scorer reads IS the tailored one -- so before any
// money was spent on scoring calls, the eval checked that the bytes
// applyApprovedTailoring produces carry every approved change and lose
// nothing else, as extractDocxText (exactly what createClaudeScoreJob calls
// on a .docx) sees them. It came back clean, which is why the attribution
// was worth paying for at all.
//
// THIS FILE IS WHY THAT ANSWER DOES NOT HAVE TO BE RE-ESTABLISHED BY HAND,
// and it is deliberately not a second copy of test/docx-round-trip.ts. That
// file proves the counting convention against hand-built XML shapes; this
// one replays the two REAL, recorded suggestion sets in
// scripts/artifacts/35868e6-attribution*.json over the real fixture. A
// change to the writer or the extractor that silently dropped a line would
// pass a synthetic round trip and fail here, because what is replayed is
// what a live Opus call actually produced.
//
// NO SCORE IS ASSERTED. The recorded component scores are a measurement of
// a model on one day, not an invariant, and asserting them would turn an
// honest re-measurement into a red suite. What is asserted is everything
// around them that IS deterministic: the fixture's shape, the anchors
// resolving, and the scorer's view of the tailored document.
//
// Nothing here is derived from the gitignored docx-samples/ -- see
// test/fixtures/tailoring-attribution.ts.
// --------------------------------------------------------------------------

/** The two recorded live runs, replayed by the same checks. */
const RECORDED_RUNS = [
  { label: "run 1", artifact: run1 },
  { label: "run 2", artifact: run2 },
];

/** The artifacts are JSON, so their suggestions arrive structurally typed;
 * this is the one narrowing the writer needs, and it is deliberately the
 * same discriminator the writer itself uses (the TEXT field, never an
 * `operation` string -- see ApprovedTailoringChange's own doc comment). */
function toWriterChange(suggestion: {
  actualAnchor: { part: string; paragraphIndex: number; expectedText: string };
  replacementText?: string;
  insertedText?: string;
}): ApprovedTailoringChange {
  return suggestion.insertedText === undefined
    ? {
        actualAnchor: suggestion.actualAnchor,
        replacementText: suggestion.replacementText as string,
      }
    : { actualAnchor: suggestion.actualAnchor, insertedText: suggestion.insertedText };
}

function newTextOf(suggestion: { replacementText?: string; insertedText?: string }): string {
  return (suggestion.insertedText ?? suggestion.replacementText) as string;
}

describe("35868e6 fixture", () => {
  it("reads as a .docx with the paragraph count the measurement was taken over", () => {
    const read = extractDocxParagraphs(buildAttributionResumeDocx());
    expect(read.failure).toBeNull();
    // Every paragraph, blanks included -- the writer addresses by this
    // index, so a change to the fixture that renumbers it invalidates every
    // recorded anchor below, and this is where that is caught.
    expect(read.paragraphs).toHaveLength(ATTRIBUTION_RESUME_PARAGRAPHS.length);
  });

  it("is large enough for the suggestion cap to be the model's choice and not the resume's", () => {
    const read = extractDocxParagraphs(buildAttributionResumeDocx());
    // 25 tailorable paragraphs against MAX_TAILORING_SUGGESTIONS of 20: the
    // recorded runs returned five and six, and this assertion is what makes
    // that a statement about the MODEL rather than about a resume too short
    // to suggest more. scripts/eval-tailoring-suggestions.ts's ten-paragraph
    // resume cannot support that claim.
    expect(selectTailoringParagraphs(read.paragraphs ?? []).length).toBeGreaterThanOrEqual(20);
  });

  it("builds byte-identical bytes on every call, which is what lets a recorded set be replayed", () => {
    expect(buildAttributionResumeDocx().equals(buildAttributionResumeDocx())).toBe(true);
  });

  it("pairs a posting whose own vocabulary the resume does not use", () => {
    // The fixture's whole point is a candidate who can do the work and does
    // not SAY it the posting's way -- which is what makes keywordCoverage
    // the dimension with room to move. A fixture that already used these
    // words could not show that.
    const resume = (extractDocxText(buildAttributionResumeDocx()) ?? "").toLowerCase();
    for (const term of ["hl7", "fhir", "hipaa", "21 cfr", "snowflake", "dbt", "idempotent"]) {
      expect(ATTRIBUTION_JOB_DESCRIPTION.toLowerCase()).toContain(term);
      expect(resume).not.toContain(term);
    }
    // And the scorer is handed the whole posting, not a trimmed one.
    expect(ATTRIBUTION_JOB.description).toBe(ATTRIBUTION_JOB_DESCRIPTION);
  });
});

describe.each(RECORDED_RUNS)("35868e6 cheap hypothesis, replayed over $label", ({ artifact }) => {
  const original = buildAttributionResumeDocx();
  const suggestions = artifact.suggestions;
  const changes = suggestions.map(toWriterChange);

  it("recorded every suggestion it scored", () => {
    expect(suggestions.length).toBeGreaterThan(0);
    // The artifact's own cheap-hypothesis block has to agree with what this
    // file recomputes; a recorded run that reported a problem is a run whose
    // attribution should never have been quoted.
    expect(artifact.cheapHypothesis.wrote).toBe(true);
    expect(artifact.cheapHypothesis.refused).toBe(0);
    expect(artifact.cheapHypothesis.missingFromScoredText).toEqual([]);
    expect(artifact.cheapHypothesis.collateralChanges).toEqual([]);
  });

  it("still resolves every recorded anchor against a freshly built fixture", () => {
    const written = applyApprovedTailoring(original, changes);
    expect(written.failure).toBeNull();
    expect(written.refused).toEqual([]);
    expect(written.applied).toHaveLength(changes.length);
  });

  it("puts every new wording into the text the scorer actually reads", () => {
    const written = applyApprovedTailoring(original, changes);
    const scored = extractDocxText(written.bytes as Buffer) ?? "";
    for (const suggestion of suggestions) {
      expect(scored).toContain(newTextOf(suggestion).trim());
    }
  });

  it("leaves every paragraph nobody approved a change for exactly as it was", () => {
    const written = applyApprovedTailoring(original, changes);
    const scored = extractDocxText(written.bytes as Buffer) ?? "";
    const touched = new Set(suggestions.map((s) => s.actualAnchor.paragraphIndex));
    const before = extractDocxParagraphs(original).paragraphs ?? [];
    for (const paragraph of before) {
      if (touched.has(paragraph.paragraphIndex)) continue;
      if (paragraph.text.trim() === "") continue;
      expect(scored).toContain(paragraph.text);
    }
  });

  it("scores a DIFFERENT document after tailoring than before -- not the original upload", () => {
    // The apples-to-oranges failure this whole check exists to rule out: if
    // the projection scored a cached parse or the stored upload, the two
    // scored strings would be identical and every delta in the artifact
    // would be pure model noise.
    const written = applyApprovedTailoring(original, changes);
    const beforeText = extractDocxText(original) ?? "";
    const afterText = extractDocxText(written.bytes as Buffer) ?? "";
    expect(afterText).not.toBe(beforeText);
    expect(afterText.length).toBe(artifact.cheapHypothesis.tailoredScoredChars);
    expect(beforeText.length).toBe(artifact.cheapHypothesis.originalScoredChars);
  });

  it("applies each change alone without disturbing the others, which is what the attribution assumes", () => {
    // Every per-suggestion row in the artifact was measured on a document
    // with exactly ONE change in it. If a single-change apply also moved
    // something else, each row would be attributing a neighbour's effect.
    for (const suggestion of suggestions) {
      const one = applyApprovedTailoring(original, [toWriterChange(suggestion)]);
      expect(one.refused).toEqual([]);
      expect(one.applied).toHaveLength(1);
      const scored = extractDocxText(one.bytes as Buffer) ?? "";
      expect(scored).toContain(newTextOf(suggestion).trim());
      for (const other of suggestions) {
        if (other.suggestionId === suggestion.suggestionId) continue;
        expect(scored).not.toContain(newTextOf(other).trim());
        // ...and the paragraph the other change WOULD have touched still
        // says what it said originally.
        expect(scored).toContain(other.actualAnchor.expectedText);
      }
    }
  });
});
