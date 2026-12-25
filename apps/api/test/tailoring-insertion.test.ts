// --------------------------------------------------------------------------
// WHAT HAS TO BE TRUE ABOUT 338136c's FIXTURE FOR ITS MEASUREMENT TO MEAN
// ANYTHING.
//
// The eval beside it (scripts/eval-tailoring-insertion.ts) counts a posting
// requirement as ACTED ON when one of its markers appears in a suggestion's
// text. That is a measurement only if every marker is ABSENT FROM THE RESUME
// and PRESENT IN THE POSTING -- otherwise a reply that changed a comma would
// "close" a requirement by leaving the original wording in place, and a
// requirement the posting never actually asks for would be uncloseable by
// construction. Both halves are pinned here.
//
// THIS IS THE SAME CHECK 35868e6's FIXTURE HAS, scoped tighter: its test
// asserts the resume uses none of the posting's vocabulary at all. This one
// asserts it per requirement, because this fixture's requirements are the
// denominator of the number the ticket reports.
//
// WHAT IS NOT HERE: the originality audit against docx-samples/. That is
// scripts/audit-fixture-originality.ts and it is hand-run on purpose -- the
// directory is gitignored, so it does not exist in a worktree or on a fresh
// clone, and a test that skips itself whenever the thing it audits is absent
// is worse than no test (that script's own header says so).
// --------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { extractDocxParagraphs } from "../src/resumes/docx-text.js";
import { selectTailoringParagraphs } from "../src/resumes/tailoring.js";
import {
  INSERTION_CLOSABLE_REQUIREMENTS,
  INSERTION_JOB_DESCRIPTION,
  INSERTION_MARKERS,
  INSERTION_REQUIREMENTS,
  INSERTION_RESUME_PARAGRAPHS,
  buildInsertionResumeDocx,
  insertionResumeParagraphs,
  insertionResumeText,
} from "./fixtures/tailoring-insertion.js";

/** Paragraph indices the preamble forbids rewriting: the name, the contact
 * line, the section headings, the three job-title lines and the education
 * line. Everything else is a content paragraph. */
const FORBIDDEN_INDICES = [0, 1, 3, 6, 7, 16, 23, 27, 30, 31, 33];

describe("338136c's insertion fixture", () => {
  it("names every requirement in the posting's own words and in none of the resume's", () => {
    const resume = insertionResumeText().toLowerCase();
    const posting = INSERTION_JOB_DESCRIPTION.toLowerCase();

    // THE NUMERATOR'S PRECONDITION. A marker present in the resume would be
    // counted as "the posting's vocabulary arrived" on any reply that left
    // the line alone.
    for (const marker of INSERTION_MARKERS) {
      expect(`${marker} in resume: ${resume.includes(marker)}`).toBe(`${marker} in resume: false`);
    }

    // THE DENOMINATOR'S PRECONDITION. A requirement whose vocabulary is not
    // in the posting is not a requirement this posting asks for. At least one
    // marker per requirement must be there -- not all of them, because the
    // unhyphenated spellings ("double entry", "dead letter") exist to catch a
    // reply that writes it the other way and are not expected in the posting.
    for (const requirement of INSERTION_REQUIREMENTS) {
      const present = requirement.markers.filter((marker) => posting.includes(marker));
      expect(`${requirement.id}: ${present.length > 0}`).toBe(`${requirement.id}: true`);
    }
  });

  it("declares which requirements have evidence, and points each one at real content", () => {
    // The authored split this ticket's metric rests on. 9 closable of 12 is
    // not an incidental number: three requirements with NO evidence are in
    // the posting on purpose, because the prompt is written to list those as
    // gaps and write nothing for them, and a fixture without any of them
    // cannot show that behaviour still working.
    expect(INSERTION_CLOSABLE_REQUIREMENTS).toHaveLength(9);
    expect(INSERTION_REQUIREMENTS).toHaveLength(12);

    for (const requirement of INSERTION_CLOSABLE_REQUIREMENTS) {
      for (const index of requirement.evidence) {
        const text = INSERTION_RESUME_PARAGRAPHS[index];
        expect(`${requirement.id}#${index} exists`).toBe(
          `${requirement.id}#${index} exists${text === undefined ? " NOT" : ""}`,
        );
        // Evidence must be a paragraph a change is ALLOWED to touch or draw
        // from. A requirement whose only evidence is a job title line or a
        // section heading would be unclosable for a reason the metric would
        // silently attribute to the prompt.
        expect(`${requirement.id}#${index} is content`).toBe(
          `${requirement.id}#${index} is content${FORBIDDEN_INDICES.includes(index) ? " NOT" : ""}`,
        );
        expect((text as string).trim()).not.toBe("");
      }
    }
  });

  it("puts two requirements' only evidence on the same paragraph, so one change cannot close both", () => {
    // THE CONSTRUCTED COLLISION -- see the fixture header's point 3. The
    // prompt keeps at most one change per paragraph, so a reply that wants
    // both of these from paragraph 8 has to express the second as a new
    // bullet anchored elsewhere in that role. This is the one-change-per-
    // paragraph constraint biting on purpose rather than by luck, and if a
    // later edit to the fixture breaks it the eval quietly stops testing it.
    const ledger = INSERTION_REQUIREMENTS.find((r) => r.id === "double-entry");
    const scale = INSERTION_REQUIREMENTS.find((r) => r.id === "ownership-scale");
    expect(ledger?.evidence).toContain(8);
    expect(scale?.evidence).toEqual([8]);
  });

  it("is denser than 35868e6's fixture, which is the reason it exists", () => {
    const sent = selectTailoringParagraphs(insertionResumeParagraphs());
    const content = sent.filter(
      (paragraph) => !FORBIDDEN_INDICES.includes(paragraph.paragraphIndex),
    );
    // 35868e6 measured 6 and 5 changes over 14 CONTENT paragraphs. Any
    // before/after comparison here is over 18 of them.
    expect(content).toHaveLength(18);
    // And the bullets carry more than one fact each: a 95-character bullet
    // has one, and the only honest change to it is a rewording.
    const lengths = content.map((paragraph) => paragraph.text.length);
    expect(Math.min(...lengths)).toBeGreaterThan(100);
    expect(Math.max(...lengths)).toBeGreaterThan(200);
  });

  it("reads back through the real .docx reader with the indices the evidence map uses", () => {
    // The eval sends the model paragraphs read out of a .docx, not the string
    // array -- so an off-by-one between the array and the reader would point
    // every evidence index at the wrong line, and nothing else would notice.
    const read = extractDocxParagraphs(buildInsertionResumeDocx());
    expect(read.paragraphs).not.toBeNull();
    const paragraphs = read.paragraphs as NonNullable<typeof read.paragraphs>;
    expect(paragraphs).toHaveLength(INSERTION_RESUME_PARAGRAPHS.length);
    for (const [index, text] of INSERTION_RESUME_PARAGRAPHS.entries()) {
      expect(paragraphs[index].paragraphIndex).toBe(index);
      expect(paragraphs[index].text).toBe(text);
    }
  });
});
