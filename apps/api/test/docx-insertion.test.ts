import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import { planInsertion, stripClonedPPr } from "../src/resumes/docx-insert.js";
import {
  DOCUMENT_XML_PART,
  extractDocxParagraphs,
  walkDocxParagraphs,
} from "../src/resumes/docx-text.js";
import {
  type RawTailoringChange,
  type TailoringInput,
  maxReplacementChars,
  parseTailoringResponse,
  resolveTailoringSuggestions,
} from "../src/resumes/tailoring.js";
import { buildTestDocxWithBody } from "./helpers/docx-fixture.js";

// --------------------------------------------------------------------------
// PARAGRAPH INSERTION (ticket 63dc09e), the capability the prompt used to
// forbid: a tailoring change may now ADD a bullet, not only reword one.
//
// WHAT THIS FILE IS FOR. Substitution's safety came partly from "no edit may
// add or remove a paragraph" -- every anchor stays valid, so any approved
// subset applies in any order. An insertion adds one, and spike 0641e62
// measured the cost of getting that wrong: three of four insertions landing
// in the wrong place, in a file that opens perfectly. So these tests pin the
// three things that replaced the old invariant -- every anchor resolved
// against the pristine document, the paragraph count checked against what the
// call MEANT to add, and a refusal wherever a placement would be a guess --
// plus the donor-selection rules ticket 8d85c3d measured, which are invisible
// in the XML and very visible in Word.
//
// Every .docx below is built in memory from invented string literals
// (test/helpers/docx-fixture.ts). Nothing is read from docx-samples/real,
// which holds real people's resumes and is gitignored.
// --------------------------------------------------------------------------

/** A bullet's `<w:pPr>`: which list, which level, and its own edge spacing. */
function bulletPPr(options: {
  numId: number;
  ilvl?: number;
  indent?: number;
  before?: number;
  after?: number;
}): string {
  const { numId, ilvl = 0, indent = 720, before = 0, after = 0 } = options;
  const numPr = `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`;
  const spacing = `<w:spacing w:before="${before}" w:after="${after}"/>`;
  const ind = `<w:ind w:left="${indent}" w:hanging="360"/>`;
  return `<w:pPr><w:pStyle w:val="ListParagraph"/>${numPr}${spacing}${ind}</w:pPr>`;
}

function paragraph(text: string, pPr = ""): string {
  return `<w:p w:rsidR="00AB12CD">${pPr}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

/**
 * The shape ticket 8d85c3d is about, invented but structurally faithful to
 * what Word writes for a resume: a role heading, then a three-bullet list
 * whose FIRST bullet carries a deliberate `w:spacing w:before` (the gap the
 * author put there to separate the job title from the bullet block) and
 * whose LAST carries a deliberate `w:after` (the gap before the next
 * heading). The bullets in between carry neither.
 *
 *   0 Jordan Avery
 *   1 Senior Platform Engineer, Northwind Systems
 *   2 bullet, before=240            <- first: title-to-bullets separator
 *   3 bullet
 *   4 bullet, after=240             <- last: bullets-to-next-heading separator
 *   5 Skills
 */
const ROLE_BODY = [
  paragraph("Jordan Avery"),
  paragraph("Senior Platform Engineer, Northwind Systems"),
  paragraph("Owned the billing reconciliation service.", bulletPPr({ numId: 3, before: 240 })),
  paragraph("Cut nightly batch time from six hours to forty minutes.", bulletPPr({ numId: 3 })),
  paragraph("Mentored four engineers through promotion.", bulletPPr({ numId: 3, after: 240 })),
  paragraph("Skills"),
].join("");

function documentXmlOf(docx: Buffer): string {
  return strFromU8(unzipSync(new Uint8Array(docx))[DOCUMENT_XML_PART]);
}

/** Every paragraph's raw `<w:p>...</w:p>`, so "nothing else moved" is checkable. */
function rawParagraphs(docx: Buffer): string[] {
  const xml = documentXmlOf(docx);
  const walk = walkDocxParagraphs(xml);
  return walk.paragraphs.map((p) => xml.slice(p.elementStart, p.elementEnd));
}

function texts(docx: Buffer): string[] {
  const result = extractDocxParagraphs(docx);
  if (result.paragraphs === null) throw new Error(`no handles: ${result.failure}`);
  return result.paragraphs.map((p) => p.text);
}

/** The anchor as the writer wants it: our own snapshot of that paragraph. */
function anchorFor(docx: Buffer, paragraphIndex: number) {
  const result = extractDocxParagraphs(docx);
  if (result.paragraphs === null) throw new Error(`no handles: ${result.failure}`);
  const found = result.paragraphs.find((p) => p.paragraphIndex === paragraphIndex);
  if (found === undefined) throw new Error(`no paragraph ${paragraphIndex}`);
  return { part: found.part, paragraphIndex, expectedText: found.text };
}

/**
 * The `<w:p>` that was not there before, as raw XML.
 *
 * Located by its TEXT rather than by the first index at which the two
 * documents diverge, because an insertion can legitimately edit the anchor's
 * own `<w:pPr>` as well (the symmetric case) -- so "first paragraph that
 * changed" can be the anchor rather than the new one.
 */
function insertedParagraphXml(before: Buffer, after: Buffer, insertedText: string): string {
  const was = rawParagraphs(before);
  const xml = documentXmlOf(after);
  const walk = walkDocxParagraphs(xml);
  if (walk.paragraphs.length !== was.length + 1) {
    throw new Error(
      `expected exactly one new paragraph, got ${walk.paragraphs.length - was.length}`,
    );
  }
  const found = walk.paragraphs.filter((p) => p.text === insertedText);
  if (found.length !== 1) {
    throw new Error(`expected one paragraph saying the inserted text, found ${found.length}`);
  }
  return xml.slice(found[0].elementStart, found[0].elementEnd);
}

function tailoringInput(docx: Buffer, lengthConstraint: TailoringInput["lengthConstraint"]) {
  const result = extractDocxParagraphs(docx);
  if (result.paragraphs === null) throw new Error(`no handles: ${result.failure}`);
  return {
    jobDescription: "Invented posting: billing and payments platform engineer.",
    paragraphs: result.paragraphs,
    lengthConstraint,
  } satisfies TailoringInput;
}

describe("an inserted paragraph lands after its anchor and nowhere else", () => {
  it("adds exactly one paragraph, directly after the anchor, leaving every other one byte-identical", () => {
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const before = rawParagraphs(docx);

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: anchorFor(docx, 3),
        insertedText: "Rebuilt the payments ledger reconciliation on Postgres.",
      },
    ]);

    expect(written.failure).toBeNull();
    expect(written.refused).toEqual([]);
    expect(written.applied).toHaveLength(1);
    expect(written.applied[0].operation).toBe("insert_after");
    // The anchor's index, because it is the only index that exists in the
    // document the anchors were resolved against.
    expect(written.applied[0].paragraphIndex).toBe(3);

    const after = texts(written.bytes as Buffer);
    expect(after).toEqual([
      "Jordan Avery",
      "Senior Platform Engineer, Northwind Systems",
      "Owned the billing reconciliation service.",
      "Cut nightly batch time from six hours to forty minutes.",
      "Rebuilt the payments ledger reconciliation on Postgres.",
      "Mentored four engineers through promotion.",
      "Skills",
    ]);

    // Every paragraph that was there before is there, verbatim: the new one
    // is additional rather than a rewrite of anything.
    const nowRaw = rawParagraphs(written.bytes as Buffer);
    expect(nowRaw).toHaveLength(before.length + 1);
    for (const original of before) expect(nowRaw).toContain(original);
  });

  it("changes word/document.xml and no other part of the package", () => {
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: "Added a bullet." },
    ]);
    const was = unzipSync(new Uint8Array(docx));
    const now = unzipSync(new Uint8Array(written.bytes as Buffer));
    expect(Object.keys(now).sort()).toEqual(Object.keys(was).sort());
    for (const name of Object.keys(was)) {
      if (name === DOCUMENT_XML_PART) continue;
      expect(Buffer.from(now[name])).toEqual(Buffer.from(was[name]));
    }
  });

  it("gives the new paragraph its list's own numbering, so it arrives as a bullet", () => {
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: "Added a bullet." },
    ]);
    const added = insertedParagraphXml(docx, written.bytes as Buffer, "Added a bullet.");

    // Same list, same level, same indent -- cloned, not synthesised, so
    // ECMA-376's CT_PPrBase child order is right by construction.
    expect(added).toContain('<w:numId w:val="3"/>');
    expect(added).toContain('<w:ilvl w:val="0"/>');
    expect(added).toContain('<w:ind w:left="720" w:hanging="360"/>');
    expect(added).toContain('<w:pStyle w:val="ListParagraph"/>');
    // The anchor's own open tag is reused, so the new element looks like the
    // rest of the document rather than like a tool's output.
    expect(added.startsWith('<w:p w:rsidR="00AB12CD">')).toBe(true);
  });
});

// --------------------------------------------------------------------------
// DONOR SELECTION (ticket 8d85c3d). The anchor says WHERE; the donor says
// WHAT IT LOOKS LIKE, and re-merging the two reproduces the reported bug.
// --------------------------------------------------------------------------
describe("the inserted bullet wears middle-bullet formatting", () => {
  it("does NOT inherit the first bullet's deliberate space-before when anchored on it", () => {
    // Nicole's reported bug, exactly: a bullet inserted directly after
    // bullet 1 used to clone bullet 1's own pPr, arriving with the gap she
    // put there to separate the job title from the bullet block.
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 2), insertedText: "Added after the first bullet." },
    ]);
    const added = insertedParagraphXml(
      docx,
      written.bytes as Buffer,
      "Added after the first bullet.",
    );

    expect(added).not.toContain('w:before="240"');
    expect(added).toContain('w:before="0"');
    expect(written.applied[0].donorSource).toContain("interior sibling");
    // And the first bullet keeps its own gap: only the new paragraph's
    // formatting was decided, nothing was taken off the anchor.
    expect(rawParagraphs(written.bytes as Buffer)[2]).toContain('w:before="240"');
  });

  it("zeroes space-before EXPLICITLY rather than deleting it, in the two-item degenerate case", () => {
    // A two-bullet list has no interior sibling, so the base shape IS the
    // anchor's -- and then the explicit zero is the only thing standing
    // between the new bullet and the anchor's gap. Deleting the attribute
    // would un-suppress the style chain's own w:before instead of
    // suppressing anything (8d85c3d, first attempt).
    const twoItem = [
      paragraph("Senior Platform Engineer, Northwind Systems"),
      paragraph("Owned the billing reconciliation service.", bulletPPr({ numId: 9, before: 240 })),
      paragraph("Mentored four engineers.", bulletPPr({ numId: 9, after: 240 })),
      paragraph("Skills"),
    ].join("");
    const docx = buildTestDocxWithBody(twoItem);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 1), insertedText: "Added between two bullets." },
    ]);
    const added = insertedParagraphXml(docx, written.bytes as Buffer, "Added between two bullets.");

    expect(written.applied[0].donorSource).toContain("two-item list");
    expect(added).toContain('w:before="0"');
    expect(added).not.toContain('w:before="240"');
    // The attribute is PRESENT and zero, not absent.
    expect(/<w:spacing\b[^>]*w:before="0"/.test(added)).toBe(true);
  });

  it("takes the trailing separator over when it becomes the list's new last item, and demotes the anchor's", () => {
    // THE SYMMETRIC CASE. The anchor was last and is not any more: its own
    // trailing gap would otherwise strand itself in the middle of the list.
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 4), insertedText: "Added as the new last bullet." },
    ]);
    const edited = written.bytes as Buffer;
    const added = insertedParagraphXml(docx, edited, "Added as the new last bullet.");

    expect(added).toContain('w:after="240"');

    const mutation = written.applied[0].anchorPPrMutation;
    expect(mutation).not.toBeNull();
    expect(mutation?.paragraphIndex).toBe(4);
    expect(mutation?.property).toBe("w:spacing/@w:after");
    // Reported with the value needed to put it back, not just done.
    expect(mutation?.from).toBe("240");
    expect(mutation?.to).toBe("0");

    // And the document agrees: the gap is now at the list's real end.
    const now = rawParagraphs(edited);
    expect(now[4]).toContain('w:after="0"');
    expect(now[4]).not.toContain('w:after="240"');
    expect(now[5]).toContain('w:after="240"');
    // The anchor's TEXT is untouched -- only its pPr range was rewritten.
    expect(texts(edited)[4]).toBe("Mentored four engineers through promotion.");
  });

  it("keeps the anchor's own outline level rather than jumping to another level's shape", () => {
    // A single w:numId covers every level of a multi-level list, and each
    // level carries its own w:ind. A donor picked across levels moves the
    // new bullet to the donor's level.
    const multiLevel = [
      paragraph("Senior Platform Engineer, Northwind Systems"),
      paragraph("Owned billing.", bulletPPr({ numId: 5, ilvl: 0, indent: 720 })),
      paragraph("Ledger service.", bulletPPr({ numId: 5, ilvl: 1, indent: 1440 })),
      paragraph("Reconciliation jobs.", bulletPPr({ numId: 5, ilvl: 1, indent: 1440 })),
      paragraph("Settlement files.", bulletPPr({ numId: 5, ilvl: 1, indent: 1440 })),
      paragraph("Mentored engineers.", bulletPPr({ numId: 5, ilvl: 0, indent: 720 })),
      paragraph("Skills"),
    ].join("");
    const docx = buildTestDocxWithBody(multiLevel);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: "Added at the inner level." },
    ]);
    const added = insertedParagraphXml(docx, written.bytes as Buffer, "Added at the inner level.");

    expect(added).toContain('<w:ilvl w:val="1"/>');
    expect(added).toContain('w:left="1440"');
    expect(added).not.toContain('w:left="720"');
    expect(written.applied[0].donorSource).toContain("ilvl=1");
  });

  it("never clones a w:sectPr, even when the donor shape is the one carrying it", () => {
    // Cloning a section break would DUPLICATE THE SECTION -- a different
    // failure from inserting after one, and reachable by a different route:
    // the refusal above protects the ANCHOR, and this protects the DONOR,
    // which is a different paragraph by design (ticket 8d85c3d).
    const sectPr = '<w:sectPr><w:cols w:num="2"/></w:sectPr>';
    const withSectPr = `${bulletPPr({ numId: 13 }).replace("</w:pPr>", "")}${sectPr}</w:pPr>`;
    const body = [
      paragraph("Senior Platform Engineer, Northwind Systems"),
      paragraph("Owned billing.", bulletPPr({ numId: 13, before: 240 })),
      // The modal interior shape, and the one carrying the section break.
      paragraph("Ledger service.", withSectPr),
      paragraph("Reconciliation jobs.", bulletPPr({ numId: 13 })),
      paragraph("Mentored engineers.", bulletPPr({ numId: 13, after: 240 })),
      paragraph("Skills"),
    ].join("");
    const docx = buildTestDocxWithBody(body);
    const sectionsBefore = (documentXmlOf(docx).match(/<w:sectPr/g) ?? []).length;

    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: "Added beside a section break." },
    ]);
    expect(written.refused).toEqual([]);
    const added = insertedParagraphXml(
      docx,
      written.bytes as Buffer,
      "Added beside a section break.",
    );

    // The donor WAS the section-break-bearing bullet, and the clone kept its
    // formatting without its section break.
    expect(added).not.toContain("w:sectPr");
    expect(added).toContain('<w:numId w:val="13"/>');
    expect((documentXmlOf(written.bytes as Buffer).match(/<w:sectPr/g) ?? []).length).toBe(
      sectionsBefore,
    );
  });

  it("strips exactly two children from a cloned pPr, and nothing else", () => {
    // The whole list, stated once: a section break (duplicating the section)
    // and a tracked properties change (attributing a revision to a paragraph
    // that did not exist when it was made). Everything else is formatting the
    // author chose and the new paragraph should wear.
    const kept = '<w:pPr><w:pStyle w:val="ListParagraph"/><w:ind w:left="720"/>';
    const change =
      '<w:pPrChange w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z">' +
      '<w:pPr><w:ind w:left="0"/></w:pPr></w:pPrChange>';
    const section = '<w:sectPr><w:cols w:num="2"/></w:sectPr>';
    const stripped = stripClonedPPr(`${kept}${section}${change}</w:pPr>`);
    expect(stripped.stripped).toEqual(["w:sectPr", "w:pPrChange"]);
    expect(stripped.xml).toBe(`${kept}</w:pPr>`);

    // Nothing to clone is null rather than an empty element.
    expect(stripClonedPPr(null).xml).toBeNull();
    expect(
      stripClonedPPr('<w:pPr><w:sectPr><w:cols w:num="2"/></w:sectPr></w:pPr>').xml,
    ).toBeNull();
  });

  it("clones the paragraph's live properties, not a tracked revision of them (planInsertion, called directly)", () => {
    // A <w:pPrChange> contains a complete <w:pPr> of its own, so the FIRST
    // </w:pPr> after a paragraph's properties open is not necessarily that
    // paragraph's. Counting depth is what keeps a revision out of the clone.
    //
    // CALLS planInsertion DIRECTLY rather than going through
    // applyApprovedTailoring (ticket 5a9f908): a document with a
    // `w:pPrChange` ANYWHERE in it is now refused wholesale by
    // applyApprovedTailoring's document-level hazard check, before any
    // walk or splice -- see the test right after this one, which pins
    // exactly that refusal on this same fixture. `stripClonedPPr`'s own
    // contract (never clone a tracked revision onto a new paragraph) is
    // still correct and worth pinning on its own terms regardless of
    // whether some caller already ruled the document out -- see
    // docx-insert.ts's header, "RECONCILING stripClonedPPr'S w:pPrChange
    // STRIP WITH THE WHOLE-DOCUMENT REFUSAL" -- so this test now exercises
    // the donor-selection/clone machinery directly, at the layer that
    // owns that invariant, rather than through a caller that would now
    // refuse before ever reaching it.
    const tracked =
      '<w:p w:rsidR="00AB12CD"><w:pPr><w:pStyle w:val="ListParagraph"/>' +
      '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="11"/></w:numPr>' +
      '<w:ind w:left="720" w:hanging="360"/>' +
      '<w:pPrChange w:id="1" w:author="Someone" w:date="2026-01-01T00:00:00Z">' +
      '<w:pPr><w:ind w:left="0"/></w:pPr></w:pPrChange>' +
      '</w:pPr><w:r><w:t xml:space="preserve">Owned billing.</w:t></w:r></w:p>';
    const body = [
      paragraph("Senior Platform Engineer, Northwind Systems"),
      tracked,
      paragraph("Mentored engineers.", bulletPPr({ numId: 11 })),
      paragraph("Skills"),
    ].join("");

    const walk = walkDocxParagraphs(documentXmlOf(buildTestDocxWithBody(body)));
    // The OUTER pPr, ending at the outer close -- the nested one did not
    // truncate it, so the w:pPrChange is inside what was recorded.
    expect(walk.paragraphs[1].pPrXml).toContain("<w:pPrChange");
    expect(walk.paragraphs[1].pPrXml?.endsWith("</w:pPr>")).toBe(true);

    const plan = planInsertion(walk.paragraphs, 1, "Added after a tracked paragraph.");

    // The revision is stripped; the live formatting is kept.
    expect(plan.xml).not.toContain("w:pPrChange");
    expect(plan.xml).toContain('<w:numId w:val="11"/>');
    expect(plan.xml).toContain('w:left="720"');
  });

  it("applyApprovedTailoring now REFUSES this same document outright (ticket 5a9f908), rather than reaching the clone above at all", () => {
    // The production-path counterpart to the test above: proves the
    // document-level guard (docx-text.ts's detectDocxContentHazard, wired
    // into docx-edit.ts's applyApprovedTailoring) catches a w:pPrChange
    // even when it is nested three levels deep inside a paragraph that
    // also has ordinary list formatting -- the exact shape that used to
    // reach stripClonedPPr via a full edit before this ticket.
    const tracked =
      '<w:p w:rsidR="00AB12CD"><w:pPr><w:pStyle w:val="ListParagraph"/>' +
      '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="11"/></w:numPr>' +
      '<w:ind w:left="720" w:hanging="360"/>' +
      '<w:pPrChange w:id="1" w:author="Someone" w:date="2026-01-01T00:00:00Z">' +
      '<w:pPr><w:ind w:left="0"/></w:pPr></w:pPrChange>' +
      '</w:pPr><w:r><w:t xml:space="preserve">Owned billing.</w:t></w:r></w:p>';
    const body = [
      paragraph("Senior Platform Engineer, Northwind Systems"),
      tracked,
      paragraph("Mentored engineers.", bulletPPr({ numId: 11 })),
      paragraph("Skills"),
    ].join("");
    const docx = buildTestDocxWithBody(body);

    expect(extractDocxParagraphs(docx)).toEqual({ paragraphs: null, failure: "tracked_changes" });
    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 1,
          expectedText: "Owned billing.",
        },
        insertedText: "Added after a tracked paragraph.",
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
});

// --------------------------------------------------------------------------
// THE REFUSAL PATHS. An insertion that cannot go exactly where asked goes
// NEARBY AND IS FLAGGED (Nicole, 2026-12-17); one that cannot be placed at
// all is refused by name. Neither is ever silent.
// --------------------------------------------------------------------------
describe("a section-ending anchor", () => {
  /** A bullet whose paragraph mark carries the section break. */
  const sectionEnding = (text: string, numId: number): string => {
    const sectPr = '<w:sectPr><w:cols w:num="2"/></w:sectPr>';
    const pPr = `${bulletPPr({ numId, after: 240 }).replace("</w:pPr>", "")}${sectPr}</w:pPr>`;
    return `<w:p w:rsidR="00AB12CD">${pPr}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
  };

  const SECTION_BODY = [
    paragraph("Senior Platform Engineer, Northwind Systems"),
    paragraph("Owned the billing reconciliation service.", bulletPPr({ numId: 4, before: 240 })),
    paragraph("Cut nightly batch time.", bulletPPr({ numId: 4 })),
    sectionEnding("Mentored four engineers through promotion.", 4),
    paragraph("Skills"),
  ].join("");

  it("is read as a section end by the walk", () => {
    const walk = walkDocxParagraphs(documentXmlOf(buildTestDocxWithBody(SECTION_BODY)));
    expect(walk.paragraphs.map((p) => p.endsSection)).toEqual([false, false, false, true, false]);
  });

  it("is MOVED one paragraph earlier by the engine, and flagged as moved", () => {
    // Nicole ruled second-to-last acceptable on her own resume in Word
    // (ccec216 Q2), which is why the engine moves rather than teaching the
    // writer to insert BEFORE the section-ender.
    const docx = buildTestDocxWithBody(SECTION_BODY);
    const input = tailoringInput(docx, { mode: "unbounded" });
    const changes: RawTailoringChange[] = [
      {
        operation: "insert_after",
        part: DOCUMENT_XML_PART,
        paragraphIndex: 3,
        originalText: "Mentored four engineers through promotion.",
        insertedText: "Rebuilt the payments ledger reconciliation on Postgres.",
        reason: "Invented reason, for the test.",
      },
    ];

    const resolved = resolveTailoringSuggestions(changes, input);
    expect(resolved.refusals).toEqual([]);
    expect(resolved.suggestions).toHaveLength(1);
    const suggestion = resolved.suggestions[0];
    expect(suggestion.placement).toBe("relocated");
    // Asked for after 3, placed after 2 -- and BOTH anchors are carried, so
    // a review card can say so without re-deriving anything.
    expect(suggestion.requestedAnchor.paragraphIndex).toBe(3);
    expect(suggestion.actualAnchor.paragraphIndex).toBe(2);
    expect(suggestion.actualAnchor.expectedText).toBe("Cut nightly batch time.");
    expect(suggestion.suggestionId).toBe(`${DOCUMENT_XML_PART}#2`);

    // And the moved suggestion applies cleanly where it was moved to.
    if (suggestion.operation !== "insert_after") throw new Error("expected an insertion");
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: suggestion.actualAnchor, insertedText: suggestion.insertedText },
    ]);
    expect(written.refused).toEqual([]);
    expect(texts(written.bytes as Buffer)[3]).toBe(
      "Rebuilt the payments ledger reconciliation on Postgres.",
    );
  });

  it("is REFUSED by the writer when it arrives unmoved, rather than nudged after approval", () => {
    // By write time nobody is looking at a review card, so moving it here
    // would be the silent move Nicole ruled out. The defence in depth exists
    // because a client can build its own request.
    const docx = buildTestDocxWithBody(SECTION_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: "Would land in the next section." },
    ]);
    expect(written.refused).toEqual([
      { reason: "anchor_ends_section", part: DOCUMENT_XML_PART, paragraphIndex: 3 },
    ]);
    expect(written.applied).toEqual([]);
    // Nothing applied, so the original bytes come back untouched.
    expect(written.bytes).toBe(docx);
  });

  it("is refused outright when there is nowhere earlier to move to", () => {
    const everySectionEnds = [sectionEnding("Only bullet.", 4), paragraph("Skills")].join("");
    const docx = buildTestDocxWithBody(everySectionEnds);
    const input = tailoringInput(docx, { mode: "unbounded" });
    const resolved = resolveTailoringSuggestions(
      [
        {
          operation: "insert_after",
          part: DOCUMENT_XML_PART,
          paragraphIndex: 0,
          originalText: "Only bullet.",
          insertedText: "Nowhere to go.",
          reason: "Invented reason, for the test.",
        },
      ],
      input,
    );
    expect(resolved.suggestions).toEqual([]);
    expect(resolved.refusals).toEqual([
      {
        reason: "no_insertion_site",
        requestedAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 0,
          expectedText: "Only bullet.",
        },
      },
    ]);
  });
});

describe("an insertion the engine cannot anchor is discarded, never relocated by guesswork", () => {
  const docx = buildTestDocxWithBody(ROLE_BODY);
  const input = tailoringInput(docx, { mode: "unbounded" });
  const insertAfter = (
    paragraphIndex: number,
    originalText: string,
    insertedText = "Rebuilt the payments ledger on Postgres.",
  ): RawTailoringChange => ({
    operation: "insert_after",
    part: DOCUMENT_XML_PART,
    paragraphIndex,
    originalText,
    insertedText,
    reason: "Invented reason, for the test.",
  });

  it("refuses an original text no paragraph says, and an unknown part", () => {
    const resolved = resolveTailoringSuggestions(
      [
        insertAfter(3, "Text this resume has never contained."),
        {
          ...insertAfter(3, "Cut nightly batch time from six hours to forty minutes."),
          part: "word/header1.xml",
        },
      ],
      input,
    );
    expect(resolved.suggestions).toEqual([]);
    expect(resolved.refusals.map((refusal) => refusal.reason)).toEqual([
      "unresolvable_anchor",
      "unknown_part",
    ]);
  });

  it("RELOCATES an insertion whose index is stale but whose quoted anchor is unique, and flags it", () => {
    const resolved = resolveTailoringSuggestions(
      [insertAfter(99, "Cut nightly batch time from six hours to forty minutes.")],
      input,
    );
    expect(resolved.refusals).toEqual([]);
    expect(resolved.suggestions[0].placement).toBe("relocated");
    expect(resolved.suggestions[0].actualAnchor.paragraphIndex).toBe(3);
  });

  it("refuses an empty insertion, a duplicate of its own anchor, and a second change on one paragraph", () => {
    const resolved = resolveTailoringSuggestions(
      [
        insertAfter(3, "Cut nightly batch time from six hours to forty minutes.", "   "),
        insertAfter(
          2,
          "Owned the billing reconciliation service.",
          "Owned the billing reconciliation service.",
        ),
        insertAfter(4, "Mentored four engineers through promotion."),
        // Same paragraph again, as the other operation: still one change per
        // paragraph, because the suggestion id does not name the operation.
        {
          operation: "replace",
          part: DOCUMENT_XML_PART,
          paragraphIndex: 4,
          originalText: "Mentored four engineers through promotion.",
          replacementText: "Mentored four platform engineers through promotion.",
          reason: "Invented reason, for the test.",
        },
      ],
      input,
    );
    expect(resolved.refusals.map((refusal) => refusal.reason)).toEqual([
      "empty_insertion",
      "no_change",
      "duplicate_anchor",
    ]);
    expect(resolved.suggestions).toHaveLength(1);
    expect(resolved.suggestions[0].operation).toBe("insert_after");
  });

  it("holds a new bullet to its anchor's own length budget", () => {
    const constraint = { mode: "within_percent", percent: 5 } as const;
    const bounded = tailoringInput(docx, constraint);
    const anchorText = "Cut nightly batch time from six hours to forty minutes.";
    // TAILORING_LENGTH_FLOOR_CHARS (ticket 76375b3) is the larger term here
    // -- this anchor is short enough that it, not +5%, sets the ceiling --
    // so the boundary has to come from the real function, not a bare
    // percentage calculation, or "one over" is no longer one over.
    const ceiling = maxReplacementChars(anchorText.length, constraint) as number;
    const resolved = resolveTailoringSuggestions(
      [
        insertAfter(3, anchorText, "x".repeat(ceiling + 1)),
        insertAfter(2, "Owned the billing reconciliation service.", "Owned settlement too."),
      ],
      bounded,
    );
    expect(resolved.refusals.map((refusal) => refusal.reason)).toEqual(["too_long"]);
    expect(resolved.suggestions).toHaveLength(1);
  });
});

// --------------------------------------------------------------------------
// THE REPLY SHAPE. The operation is READ, never inferred -- a defaulted one
// would turn "add a bullet after paragraph 7" into "overwrite paragraph 7".
// --------------------------------------------------------------------------
describe("parsing a reply that names an operation", () => {
  const reply = (changes: unknown[]) =>
    ({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ positioning: "Backend", changes }) }],
      // biome-ignore lint/suspicious/noExplicitAny: a hand-built reply body, same posture as test/resume-tailoring.test.ts.
    }) as any;

  const anchorFields = {
    part: DOCUMENT_XML_PART,
    paragraphIndex: 3,
    originalText: "Cut nightly batch time.",
    reason: "Invented reason, for the test.",
  };

  it("keeps an insertion's text in its own field", () => {
    const parsed = parseTailoringResponse(
      reply([{ ...anchorFields, operation: "insert_after", insertedText: "A new bullet." }]),
    );
    expect(parsed.changes).toEqual([
      { ...anchorFields, operation: "insert_after", insertedText: "A new bullet." },
    ]);
  });

  it("derives the operation from the text field when the reply omits the label", () => {
    // STRICT ABOUT CONTRADICTION, LENIENT ABOUT ABSENCE. The overwrite is
    // only ever reachable through `replacementText`, so a change carrying
    // `insertedText` cannot become one however it is labelled -- and a reply
    // that simply forgot the label still says unambiguously what it meant.
    expect(
      parseTailoringResponse(reply([{ ...anchorFields, replacementText: "Reworded." }])).changes,
    ).toEqual([{ ...anchorFields, operation: "replace", replacementText: "Reworded." }]);
    expect(
      parseTailoringResponse(reply([{ ...anchorFields, insertedText: "A new bullet." }])).changes,
    ).toEqual([{ ...anchorFields, operation: "insert_after", insertedText: "A new bullet." }]);
  });

  it("rejects an unknown operation, a label that disagrees with its text, and both texts at once", () => {
    expect(() =>
      parseTailoringResponse(
        reply([{ ...anchorFields, operation: "delete", replacementText: "Reworded." }]),
      ),
    ).toThrow(/operation is not a known operation/);
    // Named one operation, carried the other's field: it has not said which
    // it meant, and guessing between them is the overwrite this must never
    // make.
    expect(() =>
      parseTailoringResponse(
        reply([{ ...anchorFields, operation: "insert_after", replacementText: "A new bullet." }]),
      ),
    ).toThrow(/insert_after carries the other operation's text/);
    expect(() =>
      parseTailoringResponse(
        reply([
          { ...anchorFields, operation: "replace", replacementText: "R.", insertedText: "I." },
        ]),
      ),
    ).toThrow(/carries both replacementText and insertedText/);
    // Neither field at all: the message this case has always had.
    expect(() => parseTailoringResponse(reply([{ ...anchorFields }]))).toThrow(
      /replacementText is not a string/,
    );
  });
});

// --------------------------------------------------------------------------
// WHAT INSERTION MUST NOT COST. The capability is additive: substitution's
// guarantees, including ticket 3047791's intra-sentence formatting
// preservation, hold exactly as they did.
// --------------------------------------------------------------------------
/** A bold "label" run, and the differently formatted content run after it. */
const LABEL_RUN = '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Tools: </w:t></w:r>';
const CONTENT_RUN =
  '<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">SQL, Python, Tableau and dbt</w:t></w:r>';

describe("insertion alongside substitution", () => {
  it("applies any subset of a mixed set, each change independent of the others", () => {
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const before = rawParagraphs(docx);
    const replacement = {
      actualAnchor: anchorFor(docx, 2),
      replacementText: "Owned the payments reconciliation service end to end.",
    };
    const insertion = {
      actualAnchor: anchorFor(docx, 3),
      insertedText: "Rebuilt the ledger on Postgres.",
    };

    for (const subset of [[], [replacement], [insertion], [replacement, insertion]]) {
      const written = applyApprovedTailoring(docx, subset);
      expect(written.failure).toBeNull();
      expect(written.refused).toEqual([]);
      const nowRaw = rawParagraphs(written.bytes as Buffer);
      const inserted = subset.includes(insertion) ? 1 : 0;
      expect(nowRaw).toHaveLength(before.length + inserted);
      const after = texts(written.bytes as Buffer);
      expect(after.includes("Rebuilt the ledger on Postgres.")).toBe(inserted === 1);
      expect(after.includes("Owned the payments reconciliation service end to end.")).toBe(
        subset.includes(replacement),
      );
      // The paragraph neither change touches is identical in every subset.
      expect(nowRaw[0]).toBe(before[0]);
    }
  });

  it("does not disturb a preserved bold span in a neighbouring rewritten paragraph", () => {
    // Ticket 3047791's property, re-checked with an insertion in the same
    // set: a bold mid-sentence phrase keeps its own run and its own w:rPr.
    const body = [
      "<w:p>" +
        '<w:r><w:t xml:space="preserve">Led </w:t></w:r>' +
        '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">four engineers</w:t></w:r>' +
        '<w:r><w:t xml:space="preserve"> on the billing platform.</w:t></w:r>' +
        "</w:p>",
      paragraph("Cut nightly batch time.", bulletPPr({ numId: 6 })),
      paragraph("Mentored engineers.", bulletPPr({ numId: 6 })),
    ].join("");
    const docx = buildTestDocxWithBody(body);

    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: anchorFor(docx, 0),
        replacementText: "Led four engineers on the payments and billing platform.",
      },
      { actualAnchor: anchorFor(docx, 1), insertedText: "Rebuilt the ledger on Postgres." },
    ]);

    expect(written.refused).toEqual([]);
    const edited = documentXmlOf(written.bytes as Buffer);
    expect(edited).toContain(
      '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">four engineers</w:t></w:r>',
    );
    const substitution = written.applied.find((a) => a.operation === "replace");
    // The bold phrase fell OUTSIDE the rewritten span (affix trimming, the
    // first of ticket 3047791's two mechanisms), so nothing needed preserving
    // inside it -- and nothing was lost. The insertion in the same set
    // changed neither of those.
    expect(substitution?.formattingLostInsideSpan).toBe(false);
    expect(substitution?.preservedFormattedSpans).toBe(0);
  });

  it("gives the new run the anchor's DOMINANT formatting, not its first run's", () => {
    // A bullet reading "[bold label][plain content]" would hand a new line
    // the label's look if the first run decided it.
    const body = [
      `<w:p w:rsidR="00AB12CD">${bulletPPr({ numId: 8 })}${LABEL_RUN}${CONTENT_RUN}</w:p>`,
      paragraph("Mentored engineers.", bulletPPr({ numId: 8 })),
    ].join("");
    const docx = buildTestDocxWithBody(body);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 0), insertedText: "Also Terraform and Airflow." },
    ]);
    const added = insertedParagraphXml(
      docx,
      written.bytes as Buffer,
      "Also Terraform and Airflow.",
    );
    expect(added).toContain("<w:rPr><w:i/></w:rPr>");
    expect(added).not.toContain("<w:rPr><w:b/></w:rPr>");
    expect(written.applied[0].intoHyperlink).toBe(false);
  });
});

// --------------------------------------------------------------------------
// THE TEXT-BOX TWIN. Word writes a text box's content twice; a bullet added
// to only one copy means the reader sees five bullets and the ATS sees four.
// --------------------------------------------------------------------------
describe("a text box's mc:Fallback copy", () => {
  const TEXT_BOX_BODY =
    '<w:p><w:r><w:t xml:space="preserve">Profile</w:t></w:r>' +
    "<w:r><mc:AlternateContent>" +
    '<mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent>' +
    '<w:p w:rsidR="00AB12CD"><w:r><w:t xml:space="preserve">Platform engineer who ships.</w:t></w:r></w:p>' +
    "</w:txbxContent></wps:txbx></w:drawing></mc:Choice>" +
    "<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>" +
    '<w:p w:rsidR="00AB12CD"><w:r><w:t xml:space="preserve">Platform engineer who ships.</w:t></w:r></w:p>' +
    "</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>" +
    "</mc:AlternateContent></w:r></w:p>";

  it("gets the new paragraph too, so the two copies still say the same thing", () => {
    const docx = buildTestDocxWithBody(TEXT_BOX_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 1), insertedText: "Owns payments infrastructure." },
    ]);

    expect(written.refused).toEqual([]);
    expect(written.applied[0].twinCopiesUpdated).toBe(1);

    const walk = walkDocxParagraphs(documentXmlOf(written.bytes as Buffer));
    expect(walk.paragraphs.map((p) => p.text)).toEqual([
      "Profile",
      "Platform engineer who ships.",
      "Owns payments infrastructure.",
    ]);
    // The unnumbered copy gained the same line, not a different one.
    expect(walk.fallbackParagraphs.map((p) => p.text)).toEqual([
      "Platform engineer who ships.",
      "Owns payments infrastructure.",
    ]);
  });

  // ------------------------------------------------------------------------
  // ASYMMETRIC Choice/Fallback (ticket ec7a8e4, gap A). Word legally treats
  // `mc:Fallback` as a SIMPLIFIED rendering of `mc:Choice` (ECMA-376 Part 3,
  // Annex O), so a two-paragraph Choice can legitimately pair with a
  // one-paragraph Fallback. Ordinal position alone cannot tell "this really
  // is the twin" from "this just happens to sit at the same index" --
  // confirming the twin's text before using it is what the replacement path
  // does too; see docx-edit.ts's findTwinParagraph for the shared argument.
  // ------------------------------------------------------------------------
  const ASYMMETRIC_BODY =
    '<w:p><w:r><w:t xml:space="preserve">Profile</w:t></w:r>' +
    "<w:r><mc:AlternateContent>" +
    '<mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent>' +
    '<w:p w:rsidR="00AB12CD"><w:r><w:t xml:space="preserve">Line one</w:t></w:r></w:p>' +
    '<w:p w:rsidR="00AB12CD"><w:r><w:t xml:space="preserve">Line two</w:t></w:r></w:p>' +
    "</w:txbxContent></wps:txbx></w:drawing></mc:Choice>" +
    // The Fallback simplifies the two Choice paragraphs into one.
    "<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>" +
    '<w:p w:rsidR="00AB12CD"><w:r><w:t xml:space="preserve">Line one Line two</w:t></w:r></w:p>' +
    "</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>" +
    "</mc:AlternateContent></w:r></w:p>";

  it("refuses to insert after a Choice paragraph whose ordinal-matched Fallback says something else", () => {
    const docx = buildTestDocxWithBody(ASYMMETRIC_BODY);
    // Paragraph 1 ("Line one") is the FIRST of the box's two Choice
    // paragraphs, so findTwinParagraph's ordinal lookup lands on the
    // Fallback's only paragraph -- "Line one Line two" -- which is not
    // this paragraph's own text. Before this fix nothing checked that: the
    // new paragraph was spliced in after the Fallback's single paragraph
    // regardless, misplacing it relative to what the Fallback actually says.
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 1), insertedText: "Owns payments infrastructure." },
    ]);

    expect(written.refused).toEqual([
      { reason: "twin_unsyncable", part: DOCUMENT_XML_PART, paragraphIndex: 1 },
    ]);
    expect(written.applied).toEqual([]);
    // Refused WHOLE: no paragraph added to either copy, not even the
    // Choice side on its own.
    expect(written.bytes).toBe(docx);
  });
});

// --------------------------------------------------------------------------
// WHAT CANNOT BE SMUGGLED IN. The inserted text is escaped and sanitised by
// the same rules a replacement's is.
// --------------------------------------------------------------------------
describe("the inserted text is text, whatever it looks like", () => {
  it("cannot become markup, and cannot become two paragraphs", () => {
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const injection = '</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Injected heading';
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: injection },
    ]);

    expect(written.refused).toEqual([]);
    // Exactly one paragraph added -- the invariant check would have thrown
    // rather than hand back a file whose anchors had all shifted twice.
    expect(texts(written.bytes as Buffer)).toHaveLength(7);
    expect(texts(written.bytes as Buffer)[4]).toBe(injection);
    expect(documentXmlOf(written.bytes as Buffer)).toContain("&lt;/w:t&gt;");
  });

  it("flattens a line break in the new paragraph, and says it did", () => {
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const written = applyApprovedTailoring(docx, [
      {
        actualAnchor: anchorFor(docx, 3),
        insertedText: "Rebuilt the ledger\non Postgres.",
      },
    ]);
    expect(written.applied[0].lineBreaksFlattened).toBe(1);
    expect(texts(written.bytes as Buffer)[4]).toBe("Rebuilt the ledger on Postgres.");
  });

  it("refuses an insertion with nothing in it", () => {
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: "   " },
    ]);
    expect(written.refused).toEqual([
      { reason: "empty_insertion", part: DOCUMENT_XML_PART, paragraphIndex: 3 },
    ]);
    expect(written.bytes).toBe(docx);
  });

  it("refuses an insertion made only of control characters, which sanitise to nothing (ticket ec7a8e4, gap C)", () => {
    // The sibling of ticket 10d38bc's gap B, forty-odd lines above it in the
    // same function: `.trim()` on the RAW insertedText does not treat most
    // C0 controls as whitespace, so a lone U+0001 used to pass the
    // `empty_insertion` guard non-empty, sanitise to the empty string, and
    // splice in a blank `<w:p>` with no refusal at all.
    //
    // Asserts the REFUSAL itself, not merely that nothing visible came out
    // non-empty -- a fix that wrote a single space back, say, would satisfy
    // a weaker assertion and still not be the required behaviour.
    const docx = buildTestDocxWithBody(ROLE_BODY);
    const written = applyApprovedTailoring(docx, [
      { actualAnchor: anchorFor(docx, 3), insertedText: String.fromCharCode(0x01) },
    ]);
    expect(written.refused).toEqual([
      { reason: "empty_insertion", part: DOCUMENT_XML_PART, paragraphIndex: 3 },
    ]);
    expect(written.applied).toEqual([]);
    // No new paragraph at all -- not an empty one, not one carrying a
    // leftover control character.
    expect(texts(written.bytes as Buffer)).toEqual(texts(docx));
    expect(written.bytes).toBe(docx);
  });
});
