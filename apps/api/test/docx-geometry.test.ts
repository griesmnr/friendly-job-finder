import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import {
  DEFAULT_LAYOUT_DEFAULTS,
  type DocxLayoutDefaults,
  type TextBoxFill,
  compareTextBoxFill,
  estimateParagraphFill,
  findTextBoxes,
  measureTextBoxFill,
  readLayoutDefaults,
} from "../src/resumes/docx-geometry.js";
import { walkDocxParagraphs } from "../src/resumes/docx-text.js";
import { buildTestDocx, buildTestDocxWithBody } from "./helpers/docx-fixture.js";

// --------------------------------------------------------------------------
// DOES THE TEXT STILL FIT THE BOX? (ticket 580cff3)
//
// WHAT IS AND IS NOT UNDER TEST HERE. src/resumes/docx-geometry.ts PREDICTS
// an overflow; it does not fix one, and no test below asserts that a box got
// bigger, because nothing makes a box bigger. The acceptance criterion the
// ticket actually cares about -- "renders legibly in real Word" -- cannot be
// tested in this container at all: there is no Word and no LibreOffice here,
// and the files for Nicole to open are left in docx-samples/ instead.
//
// What CAN be pinned, and is: the geometry read out of the markup (extents,
// insets, autofit, both of a text box's two physical copies), the estimator's
// arithmetic, and the before/after verdict the engine reports.
//
// Everything below is an in-memory .docx built from invented string literals
// (test/helpers/docx-fixture.ts), per this suite's fixture-realism rule.
// Nothing is read from docx-samples/, which holds real people's resumes and
// is gitignored. The `wps:`/`wp:`/`a:`/`v:` prefixes below are not declared
// in the fixture's root element, exactly as `w14:` is not in
// test/docx-round-trip.test.ts: the walk and the geometry scan are byte
// scanners over the part, so a prefix is a name to them and nothing resolves
// it. A real Word package declares them all.
// --------------------------------------------------------------------------

/** 2540000 EMU = 200pt; 1270000 EMU = 100pt. */
const EXTENT_200_BY_100 = '<wp:extent cx="2540000" cy="1270000"/>';

/** Insets zeroed so inner size equals outer size and the sums stay legible. */
const NO_INSETS = 'lIns="0" tIns="0" rIns="0" bIns="0"';

/** One 10pt run. 0.5em average advance makes that 5pt per character. */
function run(text: string): string {
  return `<w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
}

function paragraph(text: string): string {
  return `<w:p>${run(text)}</w:p>`;
}

/**
 * A DrawingML text box: extent, content, then `bodyPr`. THE ORDER MATTERS
 * and is Word's own -- the autofit setting is written AFTER the text it
 * governs, which is the whole reason findTextBoxes resolves a shape's
 * geometry when the shape closes rather than when its content opens.
 */
function drawingBox(options: {
  extent?: string;
  xfrm?: string;
  insets?: string;
  autofit: string;
  content: string;
}): string {
  return `<w:drawing><wp:anchor>${options.extent ?? EXTENT_200_BY_100}<wps:wsp>${options.xfrm ?? ""}<wps:txbx><w:txbxContent>${options.content}</w:txbxContent></wps:txbx><wps:bodyPr ${options.insets ?? NO_INSETS}>${options.autofit}</wps:bodyPr></wps:wsp></wp:anchor></w:drawing>`;
}

/** The VML twin Word writes under mc:Fallback, sized in its `style=`. */
function vmlBox(options: { style: string; inset?: string; content: string }): string {
  const inset = options.inset === undefined ? "" : ` inset="${options.inset}"`;
  return `<w:pict><v:shape id="Header Box" style="${options.style}"><v:textbox${inset}><w:txbxContent>${options.content}</w:txbxContent></v:textbox></v:shape></w:pict>`;
}

const TEN_PT_LINE_HEIGHT_PT = 11.5; // 10pt * 1.15 line box, single spaced.

describe("findTextBoxes: geometry read out of the markup", () => {
  it("reads the autofit setting Word writes AFTER the box's content", () => {
    // The bug this pins cost a measurement: resolving the shape at
    // `<w:txbxContent>` reported "unspecified" for every box in
    // docx-samples/4-text-boxes.docx, so a box that clips and a box that
    // grows itself were indistinguishable.
    const boxes = findTextBoxes(
      drawingBox({ autofit: "<a:noAutofit/>", content: paragraph("Delivery lead") }),
    );
    expect(boxes).toHaveLength(1);
    expect(boxes[0]?.autofit).toBe("none");
  });

  it("distinguishes the three autofit settings and reads normAutofit's scale", () => {
    const read = (autofit: string) =>
      findTextBoxes(drawingBox({ autofit, content: paragraph("x") }))[0];
    expect(read("<a:spAutoFit/>")?.autofit).toBe("shape");
    expect(read("<a:noAutofit/>")?.autofit).toBe("none");

    // fontScale is in thousandths of a percent, and Word WRITES it once it
    // has already shrunk the text -- evidence the box was over-full before
    // this app touched it.
    const shrunk = read('<a:normAutofit fontScale="62500" lnSpcReduction="10000"/>');
    expect(shrunk?.autofit).toBe("text");
    expect(shrunk?.fontScalePercent).toBe(62.5);
  });

  it("reports a bodyPr with no autofit child as unspecified, not as none", () => {
    const xml = `<w:drawing><wp:anchor>${EXTENT_200_BY_100}<wps:wsp><wps:txbx><w:txbxContent>${paragraph("x")}</w:txbxContent></wps:txbx><wps:bodyPr ${NO_INSETS}/></wps:wsp></wp:anchor></w:drawing>`;
    expect(findTextBoxes(xml)[0]?.autofit).toBe("unspecified");
  });

  it("subtracts the bodyPr insets, defaulting to Word's own when absent", () => {
    const zeroed = findTextBoxes(
      drawingBox({ autofit: "<a:noAutofit/>", content: paragraph("x") }),
    )[0];
    expect(zeroed?.innerWidthPt).toBe(200);
    expect(zeroed?.innerHeightPt).toBe(100);

    // Word's defaults are 0.1in left/right and 0.05in top/bottom, i.e. 7.2pt
    // and 3.6pt a side -- 14.4pt off the width and 7.2pt off the height.
    const defaulted = findTextBoxes(
      drawingBox({ insets: 'anchor="t"', autofit: "<a:noAutofit/>", content: paragraph("x") }),
    )[0];
    expect(defaulted?.innerWidthPt).toBe(185.6);
    expect(defaulted?.innerHeightPt).toBe(92.8);
  });

  it("prefers the shape's own a:ext over the anchor's wp:extent", () => {
    // A grouped shape puts several `a:xfrm/a:ext` between the anchor's
    // `wp:extent` and the box. The spike's "nearest preceding wp:extent"
    // pairing could not get this right; a shape stack does. 1270000 EMU is
    // 100pt and 635000 is 50pt, against the anchor's 200x100.
    const box = findTextBoxes(
      drawingBox({
        xfrm: '<a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm>',
        autofit: "<a:noAutofit/>",
        content: paragraph("x"),
      }),
    )[0];
    expect(box?.innerWidthPt).toBe(100);
    expect(box?.innerHeightPt).toBe(50);
  });

  it("keeps the shape's own size when its CONTENT declares an extent too", () => {
    // A group of shapes inside a text box carries its own
    // `<wpg:grpSpPr><a:xfrm><a:ext/>`, and `wpg:wgp` opens no frame of its
    // own here -- so without a first-one-wins rule the group's size would
    // overwrite the box's and a 200x100 header would measure 20x10. Real,
    // not contrived: this is what a logo-plus-caption group looks like.
    const nested =
      '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wpg"><w:drawing><wp:inline>' +
      '<wp:extent cx="254000" cy="127000"/><a:graphic><a:graphicData><wpg:wgp>' +
      '<wpg:grpSpPr><a:xfrm><a:ext cx="254000" cy="127000"/></a:xfrm></wpg:grpSpPr>' +
      "</wpg:wgp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>" +
      "</mc:AlternateContent></w:r></w:p>";
    const box = findTextBoxes(
      drawingBox({
        xfrm: '<a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="1270000"/></a:xfrm>',
        autofit: "<a:noAutofit/>",
        content: paragraph("Delivery lead") + nested,
      }),
    )[0];
    expect(box?.innerWidthPt).toBe(200);
    expect(box?.innerHeightPt).toBe(100);
  });

  it("reads the VML twin's size out of its style attribute", () => {
    const box = findTextBoxes(
      vmlBox({
        style: "position:absolute;margin-left:0.00pt;width:150pt;height:60pt;z-index:251659266",
        inset: "0,0,0,0",
        content: paragraph("x"),
      }),
    )[0];
    expect(box?.innerWidthPt).toBe(150);
    expect(box?.innerHeightPt).toBe(60);
    expect(box?.autofit).toBe("unspecified");
  });

  it("treats VML's mso-fit-shape-to-text as the VML spelling of spAutoFit", () => {
    const box = findTextBoxes(
      vmlBox({
        style: "position:absolute;width:150pt;height:60pt;mso-fit-shape-to-text:t",
        inset: "0,0,0,0",
        content: paragraph("x"),
      }),
    )[0];
    expect(box?.autofit).toBe("shape");
  });

  it("applies VML's default inset when the textbox declares none", () => {
    const box = findTextBoxes(
      vmlBox({ style: "width:150pt;height:60pt", content: paragraph("x") }),
    )[0];
    expect(box?.innerWidthPt).toBe(135.6);
    expect(box?.innerHeightPt).toBe(52.8);
  });

  it("labels which of the two physical copies each box is", () => {
    const content = paragraph("Delivery lead");
    const both = `<mc:AlternateContent><mc:Choice Requires="wps">${drawingBox({ autofit: "<a:noAutofit/>", content })}</mc:Choice><mc:Fallback>${vmlBox({ style: "width:200pt;height:100pt", inset: "0,0,0,0", content })}</mc:Fallback></mc:AlternateContent>`;
    expect(findTextBoxes(both).map((box) => box.branch)).toEqual(["choice", "fallback"]);

    // A shape in no mc:AlternateContent at all is the rendered one, and
    // saying "fallback" about it would get it filtered out of the warning.
    expect(
      findTextBoxes(vmlBox({ style: "width:200pt;height:100pt", content })).map((b) => b.branch),
    ).toEqual(["only"]);
  });

  it("closes an unterminated txbxContent at the end of the part", () => {
    // Malformed input is a read-only estimate's problem to tolerate, not to
    // refuse: the same posture as the paragraph walk's.
    const xml = `<w:body><wps:wsp><wps:txbx><w:txbxContent>${paragraph("x")}`;
    const box = findTextBoxes(xml)[0];
    expect(box?.contentEnd).toBe(xml.length);
  });
});

describe("readLayoutDefaults", () => {
  it("reads the document defaults and not the first style that mentions them", () => {
    // THE DECOY STYLE COMES FIRST ON PURPOSE, which is not the order Word
    // writes. Word puts `w:docDefaults` at the top, so a scan that ignores
    // the scoping still happens to find the right values first and the test
    // proves nothing. Putting a 28pt heading style ahead of an 11pt default
    // is what makes this test able to tell the two apart.
    const styles =
      "<w:styles>" +
      '<w:style w:styleId="Heading1"><w:pPr><w:spacing w:before="400" w:after="400"/></w:pPr>' +
      '<w:rPr><w:sz w:val="56"/></w:rPr></w:style>' +
      "<w:docDefaults><w:rPrDefault><w:rPr>" +
      '<w:sz w:val="22"/></w:rPr></w:rPrDefault>' +
      '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="259" w:lineRule="auto"/>' +
      "</w:pPr></w:pPrDefault></w:docDefaults></w:styles>";
    expect(readLayoutDefaults(styles)).toEqual({
      fontHalfPoints: 22,
      spaceBeforeTwips: 0,
      spaceAfterTwips: 120,
      lineMultiple: 259 / 240,
    });
  });

  it("falls back to Word's own defaults when there is no styles part", () => {
    // The in-memory fixtures build a package without word/styles.xml, and a
    // missing part must not be a reason to refuse an edit.
    expect(readLayoutDefaults(null)).toEqual(DEFAULT_LAYOUT_DEFAULTS);
    expect(readLayoutDefaults("<w:styles/>")).toEqual(DEFAULT_LAYOUT_DEFAULTS);
  });
});

describe("estimateParagraphFill", () => {
  const defaults: DocxLayoutDefaults = {
    fontHalfPoints: 22,
    spaceBeforeTwips: 0,
    spaceAfterTwips: 0,
    lineMultiple: 1,
  };

  const only = (bodyXml: string) => {
    const walk = walkDocxParagraphs(bodyXml);
    const found = walk.paragraphs[0];
    if (found === undefined) throw new Error("fixture has no paragraph");
    return found;
  };

  it("sizes a line by the paragraph's own font, not by the document default", () => {
    // THE DEFAULT IS A FALLBACK, NEVER A FLOOR. Seeding the running maximum
    // with the 11pt document default measured these 10pt runs at 11pt, which
    // on fixture 4's header box moved 78.6pt of content to 82.3pt against
    // 79.2pt of inner height -- flipping an untouched box to "overflows".
    const fill = estimateParagraphFill(only(paragraph("Delivery lead")), 200, defaults);
    expect(fill.lines).toBe(1);
    expect(fill.heightPt).toBeCloseTo(TEN_PT_LINE_HEIGHT_PT, 6);
  });

  it("takes the tallest run in the paragraph as its line height", () => {
    const mixed =
      "<w:p>" +
      '<w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>small</w:t></w:r>' +
      '<w:r><w:rPr><w:sz w:val="28"/></w:rPr><w:t>big</w:t></w:r>' +
      "</w:p>";
    expect(estimateParagraphFill(only(mixed), 400, defaults).heightPt).toBeCloseTo(14 * 1.15, 6);
  });

  it("wraps on the advance of each run, so mixed sizes do not all count as one", () => {
    // 40 characters at 10pt is 200pt of advance: exactly one line at width
    // 200, two lines at width 100.
    const forty = paragraph("0123456789012345678901234567890123456789");
    expect(estimateParagraphFill(only(forty), 200, defaults).lines).toBe(1);
    expect(estimateParagraphFill(only(forty), 100, defaults).lines).toBe(2);
  });

  it("reads w:spacing from the paragraph properties, not from a character w:spacing", () => {
    // `<w:rPr><w:spacing w:val=".."/>` inside `<w:pPr>` is CHARACTER spacing
    // and carries only `w:val`. Reading the first `<w:spacing>` in the pPr
    // would pick it up and silently lose the paragraph's real before/after.
    const spaced = `<w:p><w:pPr><w:rPr><w:spacing w:val="20"/></w:rPr><w:spacing w:before="40" w:after="80"/></w:pPr>${run("Delivery lead")}</w:p>`;
    const fill = estimateParagraphFill(only(spaced), 200, defaults);
    expect(fill.heightPt).toBeCloseTo(2 + TEN_PT_LINE_HEIGHT_PT + 4, 6);
  });

  it("honours an exact line rule instead of multiplying the font size", () => {
    const exact = `<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr>${run("Delivery lead")}</w:p>`;
    expect(estimateParagraphFill(only(exact), 200, defaults).heightPt).toBeCloseTo(20, 6);
  });

  it("starts a new line at a w:br but merely advances at a w:tab", () => {
    const twenty = "01234567890123456789"; // 100pt of advance at 10pt.
    const withBreak = `<w:p>${run(twenty)}<w:r><w:br/></w:r>${run(twenty)}</w:p>`;
    const withTab = `<w:p>${run(twenty)}<w:r><w:tab/></w:r>${run(twenty)}</w:p>`;
    // 100 + 36 (nominal tab) + 100 = 236pt, which still fits one 400pt line.
    expect(estimateParagraphFill(only(withBreak), 400, defaults).lines).toBe(2);
    expect(estimateParagraphFill(only(withTab), 400, defaults).lines).toBe(1);
  });

  it("gives an empty paragraph one line at the default size", () => {
    expect(estimateParagraphFill(only("<w:p/>"), 200, defaults)).toEqual({
      lines: 1,
      heightPt: 11 * 1.15,
    });
  });

  it("counts one line per hard-broken segment when the width is unknown", () => {
    // No declared width means nothing to wrap against, so the honest answer
    // is an under-estimate rather than a guessed one.
    const long = paragraph("0".repeat(400));
    expect(estimateParagraphFill(only(long), null, defaults).lines).toBe(1);
  });
});

describe("compareTextBoxFill", () => {
  const fill = (over: Partial<TextBoxFill>): TextBoxFill => ({
    boxIndex: 0,
    branch: "choice",
    autofit: "none",
    fontScalePercent: null,
    innerWidthPt: 200,
    innerHeightPt: 100,
    lines: 4,
    contentHeightPt: 46,
    paragraphIndexes: [1, 2],
    ...over,
  });

  it("calls it `overflows` only when the edit is what pushed it over", () => {
    const [change] = compareTextBoxFill(
      [fill({ contentHeightPt: 46, lines: 4 })],
      [fill({ contentHeightPt: 115, lines: 10 })],
    );
    expect(change?.verdict).toBe("overflows");
    expect(change?.addedLines).toBe(6);
    expect(change?.overflowPt).toBe(15);
  });

  it("separates a box that was ALREADY over-full from one this edit broke", () => {
    // The user cannot un-approve their way out of this one: their untouched
    // document is already in that state. Dressing it up as a consequence of
    // the change would be a warning about the wrong thing.
    const [change] = compareTextBoxFill(
      [fill({ contentHeightPt: 110, lines: 9 })],
      [fill({ contentHeightPt: 121, lines: 10 })],
    );
    expect(change?.verdict).toBe("already_overflowing");
    expect(change?.overflowPt).toBe(21);
  });

  it("never warns about a box that grows itself", () => {
    const [change] = compareTextBoxFill(
      [fill({ autofit: "shape" })],
      [fill({ autofit: "shape", contentHeightPt: 300, lines: 24 })],
    );
    expect(change?.verdict).toBe("grows_to_fit");
    expect(change?.overflowPt).toBe(0);
  });

  it("says `unknown` rather than guessing when the shape declares no height", () => {
    const [change] = compareTextBoxFill(
      [fill({ innerHeightPt: null })],
      [fill({ innerHeightPt: null, contentHeightPt: 999, lines: 90 })],
    );
    expect(change?.verdict).toBe("unknown");
    expect(change?.overflowPt).toBe(0);
  });

  it("calls it `fits` when the content still fits", () => {
    expect(
      compareTextBoxFill([fill({})], [fill({ contentHeightPt: 57.5, lines: 5 })])[0]?.verdict,
    ).toBe("fits");
  });

  it("reports the paragraph numbers as they were BEFORE the edit", () => {
    // An insertion shifts every index after it, and the numbers the user
    // approved against are the pristine ones -- quoting the post-edit
    // numbering would point the warning at a neighbouring review card.
    const [change] = compareTextBoxFill(
      [fill({ paragraphIndexes: [1, 2] })],
      [fill({ paragraphIndexes: [1, 2, 3], lines: 5, contentHeightPt: 57.5 })],
    );
    expect(change?.paragraphIndexes).toEqual([1, 2]);
  });

  it("drops a box that appears in only one of the two measurements", () => {
    expect(compareTextBoxFill([], [fill({})])).toEqual([]);
  });
});

// --------------------------------------------------------------------------
// End to end, through the engine the route actually calls.
// --------------------------------------------------------------------------

/** Invented, like every other string in this suite. */
const NAME = "Priya Okonkwo-Vasquez";
const ROLE = "Delivery lead";

/**
 * 300 characters, so at 10pt -- 5pt of advance per character under the
 * estimator's 0.5em assumption -- it is 1500pt of advance and wraps to
 * exactly 8 lines in a 200pt-wide box. The length is ASSERTED below rather
 * than trusted, because every expected number in these tests is derived from
 * it and a one-word edit to the sentence would otherwise move them all.
 */
const LONG_HEADLINE =
  "Senior delivery lead for hardware platform programmes, vendor and supplier management, " +
  "executive risk reporting, multi-site launch readiness, and qualification gate ownership " +
  "across three consecutive product generations shipped on schedule and inside the approved " +
  "capital envelope, every single time.";

function buildTextBoxResume(options: { autofit: string }): Buffer {
  const content = `${paragraph(NAME)}${paragraph(ROLE)}`;
  return buildTestDocxWithBody(
    `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps">${drawingBox({ autofit: options.autofit, content })}</mc:Choice><mc:Fallback>${vmlBox({ style: "position:absolute;width:200pt;height:100pt", inset: "0,0,0,0", content })}</mc:Fallback></mc:AlternateContent></w:r></w:p>${paragraph("Experience")}`,
  );
}

const ROLE_ANCHOR = {
  part: "word/document.xml",
  paragraphIndex: 2,
  expectedText: ROLE,
} as const;

describe("applyApprovedTailoring: the fit report on the outcome", () => {
  it("the arithmetic these expectations rest on", () => {
    expect(LONG_HEADLINE).toHaveLength(300);
  });

  it("reports a fixed-height box the edit pushed over, with the numbers", () => {
    const outcome = applyApprovedTailoring(buildTextBoxResume({ autofit: "<a:noAutofit/>" }), [
      { actualAnchor: ROLE_ANCHOR, replacementText: LONG_HEADLINE },
    ]);
    expect(outcome.refused).toEqual([]);
    expect(outcome.applied).toHaveLength(1);
    expect(outcome.textBoxFit).toEqual([
      {
        boxIndex: 0,
        branch: "choice",
        autofit: "none",
        verdict: "overflows",
        innerHeightPt: 100,
        // Two one-line paragraphs at 10pt before; the second becomes eight
        // lines, so nine lines of 11.5pt against 100pt of inner height.
        contentHeightBeforePt: 23,
        contentHeightAfterPt: 103.5,
        linesBefore: 2,
        linesAfter: 9,
        addedLines: 7,
        overflowPt: 3.5,
        paragraphIndexes: [1, 2],
      },
    ]);
  });

  it("does not warn when the box is set to grow itself", () => {
    const outcome = applyApprovedTailoring(buildTextBoxResume({ autofit: "<a:spAutoFit/>" }), [
      { actualAnchor: ROLE_ANCHOR, replacementText: LONG_HEADLINE },
    ]);
    expect(outcome.textBoxFit.map((change) => change.verdict)).toEqual(["grows_to_fit"]);
    expect(outcome.textBoxFit[0]?.overflowPt).toBe(0);
  });

  it("reports the rendered copy ONCE, not once per physical copy", () => {
    // The mc:Fallback twin holds the same text and the same 100pt height, so
    // it reaches the identical verdict. Surfacing both would show the user
    // two warnings for one box; the twin is still measured, next test.
    const outcome = applyApprovedTailoring(buildTextBoxResume({ autofit: "<a:noAutofit/>" }), [
      { actualAnchor: ROLE_ANCHOR, replacementText: LONG_HEADLINE },
    ]);
    expect(outcome.applied[0]?.twinCopiesUpdated).toBe(1);
    expect(outcome.textBoxFit).toHaveLength(1);
    expect(outcome.textBoxFit.every((change) => change.branch !== "fallback")).toBe(true);
  });

  it("measures both copies, and they agree -- which is what keeping them in step means", () => {
    const bytes = buildTextBoxResume({ autofit: "<a:noAutofit/>" });
    const outcome = applyApprovedTailoring(bytes, [
      { actualAnchor: ROLE_ANCHOR, replacementText: LONG_HEADLINE },
    ]);
    const editedXml = readDocumentXml(outcome.bytes);
    const fills = measureTextBoxFill(
      editedXml,
      walkDocxParagraphs(editedXml),
      DEFAULT_LAYOUT_DEFAULTS,
    );
    expect(fills.map((f) => f.branch)).toEqual(["choice", "fallback"]);
    expect(fills[0]?.contentHeightPt).toBe(fills[1]?.contentHeightPt);
    expect(fills[0]?.innerHeightPt).toBe(fills[1]?.innerHeightPt);
  });

  it("numbers an insertion's box by the PRE-EDIT paragraph indices", () => {
    const outcome = applyApprovedTailoring(buildTextBoxResume({ autofit: "<a:noAutofit/>" }), [
      {
        actualAnchor: { ...ROLE_ANCHOR, paragraphIndex: 1, expectedText: NAME },
        insertedText: ROLE,
      },
    ]);
    expect(outcome.refused).toEqual([]);
    expect(outcome.textBoxFit[0]?.paragraphIndexes).toEqual([1, 2]);
    expect(outcome.textBoxFit[0]?.linesBefore).toBe(2);
    expect(outcome.textBoxFit[0]?.linesAfter).toBe(3);
  });

  it("is empty for a document with no text box in it at all", () => {
    // All three real resumes in docx-samples/real are this case: zero
    // w:txbxContent, zero w:drawing, zero w:pict.
    const outcome = applyApprovedTailoring(buildTestDocx([NAME, ROLE]), [
      {
        actualAnchor: { part: "word/document.xml", paragraphIndex: 1, expectedText: ROLE },
        replacementText: LONG_HEADLINE,
      },
    ]);
    expect(outcome.applied).toHaveLength(1);
    expect(outcome.textBoxFit).toEqual([]);
  });

  it("is empty when nothing applied", () => {
    const outcome = applyApprovedTailoring(buildTextBoxResume({ autofit: "<a:noAutofit/>" }), [
      {
        actualAnchor: { ...ROLE_ANCHOR, expectedText: "not what paragraph 2 says" },
        replacementText: LONG_HEADLINE,
      },
    ]);
    expect(outcome.refused.map((refusal) => refusal.reason)).toEqual(["text_mismatch"]);
    expect(outcome.textBoxFit).toEqual([]);
  });

  it("stays silent about a box whose content this edit did not change", () => {
    // Fixture 4 has two boxes and an edit to one says nothing about the
    // other; a warning next to an untouched box is noise.
    const content = `${paragraph(NAME)}${paragraph(ROLE)}`;
    const untouched = drawingBox({
      autofit: "<a:noAutofit/>",
      content: paragraph("Core strengths"),
    });
    const bytes = buildTestDocxWithBody(
      `<w:p><w:r>${drawingBox({ autofit: "<a:noAutofit/>", content })}</w:r></w:p>` +
        `<w:p><w:r>${untouched}</w:r></w:p>`,
    );
    const outcome = applyApprovedTailoring(bytes, [
      { actualAnchor: ROLE_ANCHOR, replacementText: LONG_HEADLINE },
    ]);
    expect(outcome.refused).toEqual([]);
    expect(outcome.textBoxFit.map((change) => change.boxIndex)).toEqual([0]);
  });
});

function readDocumentXml(bytes: Buffer | null): string {
  if (bytes === null) throw new Error("the engine produced no file");
  // Deliberately the same two calls docx-edit.ts makes, so this reads the
  // part the engine actually wrote rather than a re-derivation of it.
  const part = unzipSync(new Uint8Array(bytes))["word/document.xml"];
  if (part === undefined) throw new Error("no word/document.xml in the output");
  return strFromU8(part);
}
