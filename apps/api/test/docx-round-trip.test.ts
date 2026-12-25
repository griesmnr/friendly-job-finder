import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import {
  DOCUMENT_XML_PART,
  extractDocxParagraphs,
  walkDocxParagraphs,
} from "../src/resumes/docx-text.js";
import {
  type RawTailoringChange,
  type TailoringInput,
  resolveTailoringSuggestions,
} from "../src/resumes/tailoring.js";
import { buildTestDocxWithBody } from "./helpers/docx-fixture.js";
import { assertWellFormedXml } from "./helpers/strict-xml.js";

// --------------------------------------------------------------------------
// THE SHARED PARAGRAPH-COUNTING CONVENTION (ticket 97f8a46), and the round
// trip built on it: src/resumes/docx-text.ts produces {part, paragraphIndex,
// text} handles, src/resumes/tailoring.ts anchors changes to them, and
// src/resumes/docx-edit.ts writes approved changes back into the file.
//
// WHAT THIS FILE IS FOR. The engine anchors every change to
// {part, paragraphIndex, expectedText} and REFUSES when the index and the
// text disagree. If the producer counted paragraphs even slightly
// differently from the consumer -- a text-box paragraph included or skipped,
// an mc:Fallback duplicate counted once or twice, an empty paragraph
// numbered or not -- then every anchor refuses, the feature produces
// nothing, and no error points at the cause. These tests fail if EITHER
// side's counting changes.
//
// Everything below is an in-memory .docx built from invented string
// literals (test/helpers/docx-fixture.ts), per this suite's fixture-realism
// rule. Nothing is read from docx-samples/real, which holds real people's
// resumes and is gitignored.
// --------------------------------------------------------------------------

/**
 * One document carrying every shape the convention has to rule on, in one
 * walk: a plain heading, the attributed self-closing empty paragraph real
 * Word writes, a sentence split across three differently formatted runs, a
 * tabbed title/date line, two table-cell paragraphs, a paragraph that
 * ENCLOSES a text box (so the enclosing and the enclosed are both
 * paragraphs, ordered by where they open), the text box's verbatim
 * mc:Fallback twin, and a hyperlinked run.
 */
const RESUME_BODY = [
  // 0
  '<w:p><w:r><w:t xml:space="preserve">Jordan Avery</w:t></w:r></w:p>',
  // 1 -- empty, and numbered: a spacer the user put there on purpose.
  '<w:p w14:paraId="11AA22BB" w:rsidR="00AB12CD"/>',
  // 2 -- three runs, two distinct w:rPr: the 32%/14% case spike 7506927
  // measured on genuine Word output.
  "<w:p>" +
    '<w:r><w:t xml:space="preserve">Led </w:t></w:r>' +
    '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">four</w:t></w:r>' +
    '<w:r><w:t xml:space="preserve"> engineers on the billing platform.</w:t></w:r>' +
    "</w:p>",
  // 3 -- a tab stop between role and dates.
  "<w:p>" +
    '<w:r><w:t xml:space="preserve">Staff Engineer</w:t></w:r>' +
    "<w:r><w:tab/></w:r>" +
    '<w:r><w:t xml:space="preserve">2021-2026</w:t></w:r>' +
    "</w:p>",
  // 4, 5 -- table cells, which are ordinary paragraphs.
  "<w:tbl><w:tr>" +
    '<w:tc><w:p><w:r><w:t xml:space="preserve">Skills</w:t></w:r></w:p></w:tc>' +
    '<w:tc><w:p><w:r><w:t xml:space="preserve">TypeScript, Postgres, OOXML</w:t></w:r></w:p></w:tc>' +
    "</w:tr></w:tbl>",
  // 6 -- the enclosing paragraph; 7 -- the text box's own paragraph, which
  // opens INSIDE 6. The mc:Fallback copy after it says the same thing
  // verbatim and is NOT numbered.
  '<w:p><w:r><w:t xml:space="preserve">Profile</w:t></w:r>' +
    "<w:r><mc:AlternateContent>" +
    '<mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent>' +
    '<w:p><w:r><w:t xml:space="preserve">Platform engineer who ships.</w:t></w:r></w:p>' +
    "</w:txbxContent></wps:txbx></w:drawing></mc:Choice>" +
    "<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>" +
    '<w:p><w:r><w:t xml:space="preserve">Platform engineer who ships.</w:t></w:r></w:p>' +
    "</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>" +
    "</mc:AlternateContent></w:r></w:p>",
  // 8 -- a hyperlink, the Google Docs shape.
  "<w:p>" +
    '<w:r><w:t xml:space="preserve">Portfolio: </w:t></w:r>' +
    '<w:hyperlink r:id="rId9"><w:r><w:rPr><w:color w:val="0563C1"/></w:rPr>' +
    '<w:t xml:space="preserve">example.com</w:t></w:r></w:hyperlink>' +
    "</w:p>",
].join("");

/** Exactly what the convention says this document's handles are. */
const EXPECTED_HANDLES = [
  { paragraphIndex: 0, text: "Jordan Avery" },
  { paragraphIndex: 1, text: "" },
  { paragraphIndex: 2, text: "Led four engineers on the billing platform." },
  { paragraphIndex: 3, text: "Staff Engineer\t2021-2026" },
  { paragraphIndex: 4, text: "Skills" },
  { paragraphIndex: 5, text: "TypeScript, Postgres, OOXML" },
  { paragraphIndex: 6, text: "Profile" },
  { paragraphIndex: 7, text: "Platform engineer who ships." },
  { paragraphIndex: 8, text: "Portfolio: example.com" },
];

/**
 * A replacement for each non-blank paragraph, shaped like a real tailoring
 * edit (a swapped word or an added clause, not a whole-sentence rewrite).
 * Paragraph 3 keeps its "<tab>2021-2026" suffix, so the rewritten span is
 * narrowed to the role title and never crosses the tab.
 */
const REPLACEMENTS = new Map<number, string>([
  [0, "Jordan Avery, CFA"],
  [2, "Led four engineers on the payments and billing platform."],
  [3, "Principal Engineer\t2021-2026"],
  [4, "Core skills"],
  [5, "TypeScript, Postgres, OOXML, Terraform"],
  [6, "Profile summary"],
  [7, "Platform engineer who ships payments infrastructure."],
  [8, "Portfolio and case studies: example.com"],
]);

function documentXmlOf(docx: Buffer): string {
  return strFromU8(unzipSync(new Uint8Array(docx))[DOCUMENT_XML_PART]);
}

/**
 * A text box with BOTH physical copies: `mc:Choice` (DrawingML) and
 * `mc:Fallback` (VML), both saying `text`, inside one `mc:AlternateContent`
 * -- the ordinary, symmetric shape Word writes. Used by gap C's tests
 * (ticket 10d38bc).
 */
function symmetricTextBox(text: string): string {
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
}

/**
 * A text box with ONLY an `mc:Choice` copy -- `mc:Fallback` is legally
 * optional on `mc:AlternateContent` (ECMA-376 §O.1), and Word omits it for
 * a feature every reader it cares about already supports. No twin exists
 * for this box at all. Used to pin `twinGroup` against a mutant that
 * collapses every box to the same group (ticket 10d38bc, gap C / M4).
 */
function choiceOnlyTextBox(text: string): string {
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice></mc:AlternateContent></w:r>`;
}

/**
 * A text box whose Choice has TWO paragraphs but whose Fallback has only
 * ONE -- a legal "simplified rendering" (ECMA-376 Part 3, Annex O: a
 * `mc:Fallback` need not mirror its `mc:Choice` paragraph for paragraph).
 * Used by ticket ec7a8e4's gap A: editing the Choice's FIRST paragraph
 * finds this Fallback's only paragraph by ordinal, but that paragraph's
 * text is the two Choice lines run together, not a match for either one
 * alone.
 */
function asymmetricChoice2Fallback1TextBox(line1: string, line2: string): string {
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${line1}</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">${line2}</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${line1} ${line2}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
}

/**
 * The mirror image: Choice has ONE paragraph, Fallback has TWO. Editing the
 * Choice's only paragraph finds the Fallback's FIRST paragraph by ordinal,
 * which is not a match for the combined Choice text either.
 */
function asymmetricFallback2Choice1TextBox(combined: string, line1: string, line2: string): string {
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${combined}</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${line1}</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">${line2}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
}

/**
 * A GROUPED shape's `mc:AlternateContent` (outer, ordinal 0) wrapping a
 * SECOND, nested `mc:AlternateContent` (inner, ordinal 1) for one member of
 * the group -- the real shape docx-text.ts's `alternateContentStack`
 * comment names. The inner Choice/Fallback pair say `caption`; the OUTER
 * Fallback -- the flattened VML rendering of the whole group, which
 * legally duplicates the inner shape's own text -- also says `caption`,
 * verbatim, by construction (ticket ec7a8e4, gap B).
 */
function nestedAlternateContent(caption: string): string {
  return `<w:r><mc:AlternateContent><mc:Choice Requires="wpg"><w:drawing><wpg:wgp><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${caption}</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${caption}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></wpg:wgp></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${caption}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
}

function readHandles(docx: Buffer): { paragraphIndex: number; text: string }[] {
  const result = extractDocxParagraphs(docx);
  if (result.paragraphs === null) throw new Error(`no handles: ${result.failure}`);
  return result.paragraphs.map((paragraph) => ({
    paragraphIndex: paragraph.paragraphIndex,
    text: paragraph.text,
  }));
}

function tailoringInput(docx: Buffer): TailoringInput {
  const result = extractDocxParagraphs(docx);
  if (result.paragraphs === null) throw new Error(`no handles: ${result.failure}`);
  return {
    jobDescription: "Payments platform engineer. Invented posting, used only as input.",
    paragraphs: result.paragraphs,
    lengthConstraint: { mode: "unbounded" },
  };
}

describe("the shared paragraph-counting convention", () => {
  it("numbers every <w:p> where it OPENS -- blanks included, mc:Fallback twins excluded", () => {
    // Pins all five rules at once. (a) the text box's own paragraph is 7,
    // after its enclosing paragraph 6, because that is where it opens, not
    // where it closes. (b)+(c) the attributed self-closing empty paragraph
    // holds index 1 and does not swallow what follows it. (d) the
    // mc:Fallback twin of paragraph 7 says the same thing verbatim and gets
    // no index at all, so nine paragraphs are numbered, not ten. (e) every
    // handle names word/document.xml.
    const handles = readHandles(buildTestDocxWithBody(RESUME_BODY));
    expect(handles).toEqual(EXPECTED_HANDLES);

    const result = extractDocxParagraphs(buildTestDocxWithBody(RESUME_BODY));
    expect(result.paragraphs?.every((p) => p.part === DOCUMENT_XML_PART)).toBe(true);
    // Same failure codes as the joined-text reader, for the same inputs.
    expect(extractDocxParagraphs(Buffer.from("definitely not a docx")).failure).toBe("not_a_docx");
  });

  it("agrees with the engine: every handle anchors as_requested, and the writer rewrites THAT paragraph", () => {
    // ***THE TEST THIS TICKET EXISTS FOR.*** It runs the whole seam --
    // reader -> engine -> writer -> reader -- and it fails if either side's
    // counting changes: renumber the reader and the engine refuses
    // (unresolvable_anchor) or relocates; renumber the writer and it refuses
    // text_mismatch or rewrites a paragraph the assertions below catch.
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const input = tailoringInput(docx);

    const changes: RawTailoringChange[] = [...REPLACEMENTS].map(([index, replacementText]) => ({
      operation: "replace" as const,
      part: DOCUMENT_XML_PART,
      paragraphIndex: index,
      // The model quotes the paragraph back; here it quotes it exactly.
      originalText: EXPECTED_HANDLES[index].text,
      replacementText,
      reason: "Invented reason, for the test.",
    }));

    const resolved = resolveTailoringSuggestions(changes, input);
    expect(resolved.refusals).toEqual([]);
    expect(resolved.suggestions.map((suggestion) => suggestion.suggestionId)).toEqual(
      [...REPLACEMENTS.keys()].map((index) => `${DOCUMENT_XML_PART}#${index}`),
    );
    expect(resolved.suggestions.every((s) => s.placement === "as_requested")).toBe(true);
    // The engine's own snapshot, not the model's quotation, is what the
    // writer will verify against.
    for (const suggestion of resolved.suggestions) {
      expect(suggestion.actualAnchor.expectedText).toBe(
        EXPECTED_HANDLES[suggestion.actualAnchor.paragraphIndex].text,
      );
    }

    const written = applyApprovedTailoring(docx, resolved.suggestions);
    expect(written.refused).toEqual([]);
    expect(written.applied.map((application) => application.paragraphIndex)).toEqual([
      ...REPLACEMENTS.keys(),
    ]);
    expect(written.bytes).not.toBeNull();

    // Read it back: every paragraph says what it should, in the same
    // numbering, including the blank one and the text box.
    expect(readHandles(written.bytes as Buffer)).toEqual(
      EXPECTED_HANDLES.map((handle) => ({
        paragraphIndex: handle.paragraphIndex,
        text: REPLACEMENTS.get(handle.paragraphIndex) ?? handle.text,
      })),
    );

    // The text box's mc:Fallback twin moved with it -- the one paragraph the
    // convention does not number, and the one whose going stale makes the
    // document disagree with itself (spike 7506927, finding 4(a)).
    const textBoxEdit = written.applied.find((application) => application.paragraphIndex === 7);
    expect(textBoxEdit?.twinCopiesUpdated).toBe(1);
    const editedXml = strFromU8(unzipSync(written.bytes as Buffer)[DOCUMENT_XML_PART]);
    expect(editedXml).not.toContain("Platform engineer who ships.<");
    expect(editedXml.match(/Platform engineer who ships payments infrastructure\./g)).toHaveLength(
      2,
    );

    // The run-splitting case reports what it cost, so a UI can say so:
    // paragraph 2's rewritten span is narrowed to the differing middle, and
    // the unchanged bold "four" keeps its own run.
    const splitRunEdit = written.applied.find((application) => application.paragraphIndex === 2);
    expect(splitRunEdit?.runsSpanned).toBe(1);
    expect(splitRunEdit?.formattingLostInsideSpan).toBe(false);
    expect(editedXml).toContain('<w:rPr><w:b/></w:rPr><w:t xml:space="preserve">four</w:t>');

    // Paragraph 8's link: narrowing the span to the words that changed keeps
    // the splice OUT of the <w:hyperlink> run, so the link text and its
    // relationship survive untouched. Spike 7506927's finding 5 was an edit
    // whose inserted words absorbed a hyperlink; this is the case where that
    // cannot happen, and the flag says so.
    expect(
      written.applied.find((application) => application.paragraphIndex === 8)?.intoHyperlink,
    ).toBe(false);
    expect(editedXml).toContain(
      '<w:hyperlink r:id="rId9"><w:r><w:rPr><w:color w:val="0563C1"/></w:rPr>' +
        '<w:t xml:space="preserve">example.com</w:t></w:r></w:hyperlink>',
    );
  });

  it("fails LOUDLY on an off-by-one index instead of rewriting the wrong paragraph", () => {
    // The negative control for the test above, and the defect ticket 6732623
    // found recurring on all three real documents: a stale handle resolves
    // to a real paragraph, so index alone would rewrite it silently. Index
    // AND text means it refuses instead.
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const anchor = { part: DOCUMENT_XML_PART, paragraphIndex: 4, expectedText: "Skills" };

    const written = applyApprovedTailoring(docx, [
      { actualAnchor: { ...anchor, paragraphIndex: 5 }, replacementText: "Core skills" },
      // A handle from a part this pair does not cover, and one past the end.
      { actualAnchor: { ...anchor, part: "word/header1.xml" }, replacementText: "Core skills" },
      { actualAnchor: { ...anchor, paragraphIndex: 99 }, replacementText: "Core skills" },
      // Two changes to one paragraph: the second cannot be independently
      // approvable, so it is refused rather than layered on.
      { actualAnchor: anchor, replacementText: "Core skills" },
      { actualAnchor: anchor, replacementText: "Key skills" },
      // A replacement that would delete the paragraph's text.
      {
        actualAnchor: { part: DOCUMENT_XML_PART, paragraphIndex: 6, expectedText: "Profile" },
        replacementText: "   ",
      },
    ]);

    expect(written.refused).toEqual([
      { reason: "text_mismatch", part: DOCUMENT_XML_PART, paragraphIndex: 5 },
      { reason: "unknown_part", part: "word/header1.xml", paragraphIndex: 4 },
      { reason: "no_such_paragraph", part: DOCUMENT_XML_PART, paragraphIndex: 99 },
      { reason: "duplicate_anchor", part: DOCUMENT_XML_PART, paragraphIndex: 4 },
      { reason: "empty_replacement", part: DOCUMENT_XML_PART, paragraphIndex: 6 },
    ]);
    // The one well-formed change still went in -- a refusal never blocks the
    // rest, because no edit moves any other paragraph.
    expect(written.applied.map((application) => application.paragraphIndex)).toEqual([4]);
    expect(readHandles(written.bytes as Buffer)[5].text).toBe("TypeScript, Postgres, OOXML");
  });

  it("refuses a span that crosses a tab rather than collapsing the tab stop", () => {
    // Paragraph 3 is "Staff Engineer<tab>2021-2026". Rewriting both sides of
    // the tab leaves no shared affix to trim, so the span crosses the
    // <w:tab/> -- splicing over it would destroy a layout character nobody
    // approved changing.
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 3,
          expectedText: "Staff Engineer\t2021-2026",
        },
        replacementText: "Principal Engineer\t2020-2026",
      },
    ]);

    expect(written.refused).toEqual([
      { reason: "crosses_layout_atom", part: DOCUMENT_XML_PART, paragraphIndex: 3 },
    ]);
    expect(written.applied).toEqual([]);
    // Nothing applied, so the original bytes come back untouched.
    expect(written.bytes).toBe(docx);
  });
});

// --------------------------------------------------------------------------
// TRACKED CHANGES AND CONTENT CONTROLS MUST BE REFUSED (ticket 5a9f908).
// Spike 7506927 named this a required constraint and nothing on `main`
// implemented it -- docx-insert.ts only stripped w:pPrChange from a CLONED
// paragraph, which never refused anything. applyApprovedTailoring now
// refuses the WHOLE edit, before the pristine walk and before any anchor is
// even resolved, which is what these tests pin: a perfectly well-formed,
// otherwise-approvable change is still refused outright because the
// DOCUMENT -- not the targeted paragraph -- carries the hazard.
// --------------------------------------------------------------------------
describe("tracked changes and content controls (ticket 5a9f908)", () => {
  it("refuses the whole edit when the document has tracked changes, even though the approved change targets an untouched, hazard-free paragraph", () => {
    const body =
      '<w:p><w:r><w:t xml:space="preserve">Jordan Avery</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t xml:space="preserve">Skills</w:t></w:r></w:p>' +
      // Paragraph 2: an unrelated deletion elsewhere in the file -- the
      // approved change below never anchors here.
      '<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>Old title</w:delText></w:r></w:del></w:p>';
    const docx = buildTestDocxWithBody(body);

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: { part: DOCUMENT_XML_PART, paragraphIndex: 1, expectedText: "Skills" },
        replacementText: "Core skills",
      },
    ]);

    expect(written).toEqual({
      bytes: null,
      applied: [],
      refused: [],
      failure: "tracked_changes",
      textBoxFit: [],
    });
  });

  it("refuses the whole edit when the document has a content control", () => {
    const body =
      "<w:sdt><w:sdtContent>" +
      '<w:p><w:r><w:t xml:space="preserve">Dropdown value</w:t></w:r></w:p>' +
      "</w:sdtContent></w:sdt>" +
      '<w:p><w:r><w:t xml:space="preserve">Skills</w:t></w:r></w:p>';
    const docx = buildTestDocxWithBody(body);

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: { part: DOCUMENT_XML_PART, paragraphIndex: 1, expectedText: "Skills" },
        replacementText: "Core skills",
      },
    ]);

    expect(written.failure).toBe("content_control");
    expect(written.bytes).toBeNull();
    expect(written.applied).toEqual([]);
    expect(written.refused).toEqual([]);
  });

  it("still applies changes when neither hazard is present (negative control)", () => {
    const body =
      '<w:p><w:r><w:t xml:space="preserve">Jordan Avery</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t xml:space="preserve">Skills</w:t></w:r></w:p>';
    const docx = buildTestDocxWithBody(body);

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: { part: DOCUMENT_XML_PART, paragraphIndex: 1, expectedText: "Skills" },
        replacementText: "Core skills",
      },
    ]);

    expect(written.failure).toBeNull();
    expect(written.applied.map((application) => application.paragraphIndex)).toEqual([1]);
  });
});

describe("the round trip", () => {
  it("changes the target paragraph and leaves every other paragraph and every other part identical", () => {
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const before = readHandles(docx);

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 2,
          expectedText: "Led four engineers on the billing platform.",
        },
        replacementText: "Led four engineers on the payments and billing platform.",
      },
    ]);
    expect(written.applied).toHaveLength(1);

    const after = readHandles(written.bytes as Buffer);
    expect(after).toHaveLength(before.length);
    for (const handle of before) {
      const edited = after[handle.paragraphIndex];
      expect(edited.paragraphIndex).toBe(handle.paragraphIndex);
      if (handle.paragraphIndex === 2) {
        expect(edited.text).toBe("Led four engineers on the payments and billing platform.");
      } else {
        expect(edited.text).toBe(handle.text);
      }
    }

    // Only word/document.xml differs: styles, theme, numbering, settings,
    // relationships, fonts and media are copied through byte-identical,
    // which is the reason this module splices bytes instead of
    // reserializing XML.
    const originalParts = unzipSync(docx);
    const editedParts = unzipSync(written.bytes as Buffer);
    expect(Object.keys(editedParts)).toEqual(Object.keys(originalParts));
    for (const name of Object.keys(originalParts)) {
      if (name === DOCUMENT_XML_PART) {
        expect(Buffer.from(editedParts[name])).not.toEqual(Buffer.from(originalParts[name]));
      } else {
        expect(Buffer.from(editedParts[name])).toEqual(Buffer.from(originalParts[name]));
      }
    }
  });
});

describe("the no-new-paragraph invariant", () => {
  // The whole feature rests on this: the engine emits no ordering field
  // BECAUSE a replace cannot change a paragraph count, so any approved
  // subset stays valid in any order (ee665fb's review).

  it("writes a replacement containing a newline as ONE paragraph", () => {
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 5,
          expectedText: "TypeScript, Postgres, OOXML",
        },
        replacementText: "TypeScript, Postgres,\nOOXML, Terraform",
      },
    ]);

    expect(written.applied[0].lineBreaksFlattened).toBe(1);
    const after = readHandles(written.bytes as Buffer);
    expect(after).toHaveLength(EXPECTED_HANDLES.length);
    expect(after[5].text).toBe("TypeScript, Postgres, OOXML, Terraform");
    // Not merely "no new <w:p>": no new LINE either, because every text
    // consumer downstream reads a newline in a paragraph as a boundary.
    expect(after[5].text).not.toContain("\n");
  });

  it("writes OOXML markup in a replacement as visible characters, not structure", () => {
    // The only way a replacement could actually add a paragraph: a model
    // that emits literal markup. Escaping is what stops it, and the
    // post-splice paragraph-count check is what would catch it if escaping
    // ever stopped happening.
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const injection = 'Skills</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Injected';
    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 4,
          expectedText: "Skills",
        },
        replacementText: injection,
      },
    ]);

    const after = readHandles(written.bytes as Buffer);
    expect(after).toHaveLength(EXPECTED_HANDLES.length);
    expect(after[4].text).toBe(injection);
    expect(after[5].text).toBe("TypeScript, Postgres, OOXML");
  });
});

// --------------------------------------------------------------------------
// THREE HARDENING GAPS (ticket 10d38bc), each found by the fable reviewer
// of 97f8a46 while attacking the writer with twelve hostile replacement
// strings. None is reachable from a well-behaved model -- which is why none
// blocked that merge -- but each is cheap to close and gap B silently
// destroys the user's own text, which the other two do not.
// --------------------------------------------------------------------------
describe("hostile replacement strings (ticket 10d38bc)", () => {
  it("gap A: a replacement containing U+FFFE or U+FFFF still produces well-formed XML", () => {
    // Verified by PARSING the output (test/helpers/strict-xml.ts), not by
    // inspecting it for the two specific codepoints the fix drops -- see
    // that helper's own header for why no pure-JS library in this
    // workspace actually rejects them, and why checking for their absence
    // here would just be the sanitiser's own regex checking itself.
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const hostile = `Core skills: TypeScript${String.fromCharCode(0xfffe)}, Postgres${String.fromCharCode(0xffff)}, OOXML`;
    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 5,
          expectedText: "TypeScript, Postgres, OOXML",
        },
        replacementText: hostile,
      },
    ]);

    expect(written.refused).toEqual([]);
    const xml = documentXmlOf(written.bytes as Buffer);
    expect(() => assertWellFormedXml(xml)).not.toThrow();
    // The noncharacters are gone from what was WRITTEN, not merely harmless
    // where they are.
    const after = readHandles(written.bytes as Buffer);
    expect(after[5].text).toBe("Core skills: TypeScript, Postgres, OOXML");
  });

  it("gap B: a replacement of only C0 control characters is REFUSED, not silently emptied", () => {
    // The defect was a MISSING REFUSAL, not an emptied paragraph that
    // happens to look wrong -- so this asserts the refusal itself, not just
    // that the paragraph survived. A fix that wrote the original text back
    // instead of refusing would pass a weaker assertion and still be wrong.
    const docx = buildTestDocxWithBody(RESUME_BODY);
    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 6,
          expectedText: "Profile",
        },
        replacementText: String.fromCharCode(0x01),
      },
    ]);

    expect(written.refused).toEqual([
      { reason: "empty_replacement", part: DOCUMENT_XML_PART, paragraphIndex: 6 },
    ]);
    expect(written.applied).toEqual([]);
    // Untouched: the paragraph's own text survived, because nothing was
    // ever written, not because something was written back.
    expect(readHandles(written.bytes as Buffer)[6].text).toBe("Profile");
  });

  it("gap C: editing the FIRST of two text boxes with identical text", () => {
    // Paired by mc:AlternateContent ordinal (src/resumes/docx-text.ts's
    // `twinGroup`), not by text -- pairing by text, as this writer used to,
    // matches EVERY fallback paragraph that happens to say the same thing,
    // which collides the moment two different text boxes repeat a string.
    const body =
      `<w:p><w:r><w:t xml:space="preserve">Header A</w:t></w:r>${symmetricTextBox("Shared caption")}</w:p>` +
      `<w:p><w:r><w:t xml:space="preserve">Header B</w:t></w:r>${symmetricTextBox("Shared caption")}</w:p>`;
    const docx = buildTestDocxWithBody(body);
    // paragraphs: 0 "Header A", 1 box 1's own paragraph, 2 "Header B", 3
    // box 2's own paragraph -- both text boxes' Choice copies say the same
    // thing, by construction.

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 1,
          expectedText: "Shared caption",
        },
        replacementText: "First box rewritten",
      },
    ]);

    expect(written.refused).toEqual([]);
    expect(written.applied).toHaveLength(1);
    // Exactly one fallback updated -- the pre-fix bug matched both and
    // reported 2 here.
    expect(written.applied[0].twinCopiesUpdated).toBe(1);

    const xml = documentXmlOf(written.bytes as Buffer);
    const walk = walkDocxParagraphs(xml);
    expect(walk.paragraphs.map((p) => p.text)).toEqual([
      "Header A",
      "First box rewritten",
      "Header B",
      "Shared caption",
    ]);
    // Box 2's OWN twin is untouched -- the pre-fix bug rewrote it too,
    // leaving its Fallback disagreeing with its still-unedited Choice.
    expect(walk.fallbackParagraphs.map((p) => p.text)).toEqual([
      "First box rewritten",
      "Shared caption",
    ]);
  });

  it("gap C: editing the SECOND of two text boxes with identical text", () => {
    // The companion to the test above, and not redundant with it: a
    // mutant that pairs by TEXT and takes the FIRST match (rather than
    // reverting all the way to the pre-fix "match every twin" loop) kills
    // the test above for free, because box 1's own first-match IS box 1's
    // own twin -- the bug only shows editing the paragraph whose twin is
    // NOT the first text match in document order, which is box 2's. Under
    // that mutant this edit lands on box 1's fallback (wrong) and box 2's
    // own fallback is left stale (also wrong) -- gap C exactly, and the
    // test above alone does not catch it (the reviewer of this ticket's
    // first round confirmed it survives, 38/38 green).
    const body =
      `<w:p><w:r><w:t xml:space="preserve">Header A</w:t></w:r>${symmetricTextBox("Shared caption")}</w:p>` +
      `<w:p><w:r><w:t xml:space="preserve">Header B</w:t></w:r>${symmetricTextBox("Shared caption")}</w:p>`;
    const docx = buildTestDocxWithBody(body);

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 3,
          expectedText: "Shared caption",
        },
        replacementText: "Second box rewritten",
      },
    ]);

    expect(written.refused).toEqual([]);
    expect(written.applied).toHaveLength(1);
    expect(written.applied[0].twinCopiesUpdated).toBe(1);

    const xml = documentXmlOf(written.bytes as Buffer);
    const walk = walkDocxParagraphs(xml);
    expect(walk.paragraphs.map((p) => p.text)).toEqual([
      "Header A",
      "Shared caption",
      "Header B",
      "Second box rewritten",
    ]);
    // Box 2's OWN fallback changed -- a text-equality-first-match mutant
    // changes box 1's instead and leaves this one stale.
    expect(walk.fallbackParagraphs.map((p) => p.text)).toEqual([
      "Shared caption",
      "Second box rewritten",
    ]);
  });

  it("gap C: a box with no mc:Fallback of its own does not borrow another box's twin", () => {
    // `mc:Fallback` is legally optional (ECMA-376 Sec O.1); Word omits it
    // when every reader it targets already supports the Choice. Box 1 here
    // has no twin AT ALL. Pins that `twinGroup` carries real per-box
    // information: a mutant that sets it to the same constant for every
    // paragraph survives every OTHER test in this file, 67/67, because
    // document-order position pairing is equivalent to per-group position
    // pairing whenever every group is symmetric (every prior fixture here
    // is). It only diverges on an ASYMMETRIC document like this one, where
    // collapsing all boxes into one group lets box 1's edit land on box 2's
    // lone fallback by coincidence of position.
    const body =
      `<w:p><w:r><w:t xml:space="preserve">Header A</w:t></w:r>${choiceOnlyTextBox("Box one text")}</w:p>` +
      `<w:p><w:r><w:t xml:space="preserve">Header B</w:t></w:r>${symmetricTextBox("Box two text")}</w:p>`;
    const docx = buildTestDocxWithBody(body);
    // paragraphs: 0 "Header A", 1 box 1 (Choice only, no twin), 2
    // "Header B", 3 box 2 (Choice + Fallback).

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 1,
          expectedText: "Box one text",
        },
        replacementText: "Box one rewritten",
      },
    ]);

    expect(written.refused).toEqual([]);
    expect(written.applied).toHaveLength(1);
    // Box 1 has no twin, so nothing to update -- a constant-twinGroup
    // mutant reports 1 here instead, having found box 2's fallback.
    expect(written.applied[0].twinCopiesUpdated).toBe(0);

    const xml = documentXmlOf(written.bytes as Buffer);
    const walk = walkDocxParagraphs(xml);
    expect(walk.paragraphs.map((p) => p.text)).toEqual([
      "Header A",
      "Box one rewritten",
      "Header B",
      "Box two text",
    ]);
    // Box 2's own fallback is box 1's edit's business.
    expect(walk.fallbackParagraphs.map((p) => p.text)).toEqual(["Box two text"]);
  });
});

// --------------------------------------------------------------------------
// THREE GAPS DEFERRED FROM TICKET 10d38bc'S OWN REVIEW (ticket ec7a8e4), all
// confirmed non-blocking on re-review: every text-box document in
// docx-samples/ is symmetric with no nesting, and the three real resumes
// there contain no mc:AlternateContent at all. This is hardening against an
// invented shape, not a fix for anything Nicole's own documents have hit.
// --------------------------------------------------------------------------
describe("asymmetric Choice/Fallback text boxes (ticket ec7a8e4, gap A)", () => {
  it("refuses rather than clobbers when Choice has two paragraphs and Fallback has one", () => {
    // Pre-fix: ordinal pairing found the Fallback's single paragraph at
    // position 0 regardless of its text, overwrote it with the
    // replacement for just the FIRST Choice line, and reported a clean
    // twinCopiesUpdated: 1 -- silently losing "Line two" from the
    // Fallback's rendering, which text-equality pairing never did because
    // it only ever wrote into a fallback it had confirmed said the same
    // thing.
    const body = `<w:p><w:r><w:t xml:space="preserve">Header</w:t></w:r>${asymmetricChoice2Fallback1TextBox(
      "Line one",
      "Line two",
    )}</w:p>`;
    const docx = buildTestDocxWithBody(body);
    // paragraphs: 0 "Header", 1 "Line one", 2 "Line two".
    // fallbackParagraphs: 0 "Line one Line two".

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: { part: DOCUMENT_XML_PART, paragraphIndex: 1, expectedText: "Line one" },
        replacementText: "Line one revised",
      },
    ]);

    expect(written.refused).toEqual([
      { reason: "twin_unsyncable", part: DOCUMENT_XML_PART, paragraphIndex: 1 },
    ]);
    expect(written.applied).toEqual([]);
    // Untouched -- including the Fallback, which the pre-fix code
    // clobbered even though this change was refused on the Choice side.
    expect(written.bytes).toBe(docx);
  });

  it("refuses rather than mis-targets when Fallback has two paragraphs and Choice has one", () => {
    // Pre-fix: ordinal pairing found the Fallback's FIRST paragraph
    // ("Line one") for the Choice's only paragraph ("Combined caption"),
    // rewrote that one, and left the Fallback's second paragraph
    // ("Line two") stale -- the wrong half of the Fallback changed, the
    // right half never touched, both invisible from `twinCopiesUpdated`.
    const body = `<w:p><w:r><w:t xml:space="preserve">Header</w:t></w:r>${asymmetricFallback2Choice1TextBox(
      "Combined caption",
      "Line one",
      "Line two",
    )}</w:p>`;
    const docx = buildTestDocxWithBody(body);
    // paragraphs: 0 "Header", 1 "Combined caption".
    // fallbackParagraphs: 0 "Line one", 1 "Line two".

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 1,
          expectedText: "Combined caption",
        },
        replacementText: "Combined caption revised",
      },
    ]);

    expect(written.refused).toEqual([
      { reason: "twin_unsyncable", part: DOCUMENT_XML_PART, paragraphIndex: 1 },
    ]);
    expect(written.applied).toEqual([]);
    expect(written.bytes).toBe(docx);
  });
});

describe("nested mc:AlternateContent (ticket ec7a8e4, gap B)", () => {
  it("syncs the inner Fallback twin and leaves the outer Fallback stale -- documents the known limit, not a fix", () => {
    // `twinGroup` names only the INNERMOST enclosing mc:AlternateContent
    // (docx-text.ts's alternateContentStack comment explains why), so a
    // paragraph nested two mc:AlternateContent deep has no key back to the
    // OUTER one at all. This test pins that behaviour rather than
    // asserting a fix: the chosen resolution for gap B was correcting the
    // comment that overstated what the stack achieves, not adding a
    // second, outer-scoped pairing mechanism -- see docx-text.ts and
    // docx-edit.ts's findTwinParagraph for the corrected text. Text
    // equality, which this replaced, used to sync both copies because it
    // searched by content rather than by group.
    const body = `<w:p><w:r><w:t xml:space="preserve">Header</w:t></w:r>${nestedAlternateContent(
      "Caption",
    )}</w:p>`;
    const docx = buildTestDocxWithBody(body);
    // paragraphs: 0 "Header", 1 "Caption" (the inner Choice, twinGroup 1).
    // fallbackParagraphs: 0 "Caption" (inner Fallback, twinGroup 1),
    //                     1 "Caption" (OUTER Fallback, twinGroup 0).

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: { part: DOCUMENT_XML_PART, paragraphIndex: 1, expectedText: "Caption" },
        replacementText: "Caption revised",
      },
    ]);

    expect(written.refused).toEqual([]);
    expect(written.applied).toHaveLength(1);
    // The inner twin synced...
    expect(written.applied[0].twinCopiesUpdated).toBe(1);

    const xml = documentXmlOf(written.bytes as Buffer);
    const walk = walkDocxParagraphs(xml);
    expect(walk.paragraphs.map((p) => p.text)).toEqual(["Header", "Caption revised"]);
    // ...but the OUTER Fallback -- index 1 here -- is left showing the OLD
    // text. This is the gap, documented rather than silently left for the
    // next reader to rediscover.
    expect(walk.fallbackParagraphs.map((p) => p.text)).toEqual(["Caption revised", "Caption"]);
  });
});
