import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import {
  DEFAULT_LAYOUT_DEFAULTS,
  type DocxLayoutModel,
  EMPTY_LAYOUT_MODEL,
  type TextBoxFill,
  compareTextBoxFill,
  estimateParagraphFill,
  findTextBoxes,
  measureTextBoxFill,
  readLayoutDefaults,
  readLayoutModel,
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

  it("reads mso-fit-shape-to-text off v:textbox, which is where Word writes it", () => {
    // THE LOCATION IS THE POINT. Word writes fit-to-text as
    // `<v:textbox style="mso-fit-shape-to-text:t">`, not in the enclosing
    // `v:shape`'s own `style=`. Reading only the shape (as this did until
    // the fable review) made a real Word fallback twin with fit-to-text
    // report "unspecified" -- the opposite verdict.
    const xml = `<w:pict><v:shape id="Header Box" style="position:absolute;width:150pt;height:60pt"><v:textbox style="mso-fit-shape-to-text:t" inset="0,0,0,0"><w:txbxContent>${paragraph("x")}</w:txbxContent></v:textbox></v:shape></w:pict>`;
    expect(findTextBoxes(xml)[0]?.autofit).toBe("shape");
  });

  it("also accepts mso-fit-shape-to-text on the v:shape, which is expressible", () => {
    const box = findTextBoxes(
      vmlBox({
        style: "position:absolute;width:150pt;height:60pt;mso-fit-shape-to-text:t",
        inset: "0,0,0,0",
        content: paragraph("x"),
      }),
    )[0];
    expect(box?.autofit).toBe("shape");
  });

  it("reads vertOverflow, and defaults it to `overflow` rather than to `clip`", () => {
    // THE CORRECTION THIS TICKET'S REVIEW FORCED. `a:noAutofit` says
    // nothing about clipping; `vertOverflow` does, and its schema default
    // is "overflow" -- text DRAWN PAST the shape's bounds. An earlier
    // version of this module's header argued from "noAutofit means clip",
    // which is not what the spec says and pointed the opposite way.
    const read = (bodyPrAttrs: string) =>
      findTextBoxes(
        drawingBox({
          insets: `${NO_INSETS} ${bodyPrAttrs}`,
          autofit: "<a:noAutofit/>",
          content: paragraph("x"),
        }),
      )[0];
    expect(read("")?.vertOverflow).toBe("overflow");
    expect(read('vertOverflow="clip"')?.vertOverflow).toBe("clip");
    expect(read('vertOverflow="ellipsis"')?.vertOverflow).toBe("ellipsis");
    // An unknown value is not a licence to invent a third behaviour.
    expect(read('vertOverflow="nonsense"')?.vertOverflow).toBe("overflow");

    // AND WHERE THERE IS NO `a:bodyPr` AT ALL. This is the case the
    // default actually exists for -- every `drawingBox` above has a
    // bodyPr, so none of them exercises it -- and a VML twin never has
    // one. Defaulting to "clip" here would have the module assert that
    // every old-reader copy in every document hides its overflow.
    expect(
      findTextBoxes(vmlBox({ style: "width:150pt;height:60pt", content: paragraph("x") }))[0]
        ?.vertOverflow,
    ).toBe("overflow");
  });

  it("attaches a nested box's paragraphs to the INNERMOST box, not the outer", () => {
    // Claimed in the code's own comments and covered by nothing until the
    // fable review mutated innermost->outermost and watched it survive.
    // Nesting a text box inside a text box is legal OOXML (Word's UI will
    // not do it; the markup expresses it), and getting it backwards would
    // charge the inner box's text to the outer one and leave the inner
    // reading empty -- two wrong answers from one mistake.
    const inner = drawingBox({
      extent: '<wp:extent cx="1270000" cy="635000"/>',
      autofit: "<a:noAutofit/>",
      content: paragraph("Inner"),
    });
    const outer = drawingBox({
      autofit: "<a:noAutofit/>",
      content: `${paragraph("Outer")}<w:p><w:r>${inner}</w:r></w:p>`,
    });
    const walk = walkDocxParagraphs(outer);
    const fills = measureTextBoxFill(outer, walk, EMPTY_LAYOUT_MODEL);
    const byBox = Object.fromEntries(fills.map((f) => [f.boxIndex, f.paragraphIndexes]));
    // Paragraph 0 is "Outer"; 1 is the one that CONTAINS the inner shape
    // and so belongs to the outer box; 2 is "Inner".
    expect(byBox[0]).toEqual([0, 1]);
    expect(byBox[1]).toEqual([2]);
    expect(fills[1]?.innerHeightPt).toBe(50);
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
      line: { rule: "auto", multiple: 259 / 240 },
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
  /** No styles part, no doc-default spacing: 11pt, single spaced, no gaps. */
  const model: DocxLayoutModel = {
    defaults: {
      fontHalfPoints: 22,
      spaceBeforeTwips: 0,
      spaceAfterTwips: 0,
      line: { rule: "auto", multiple: 1 },
    },
    styles: new Map(),
    defaultStyle: undefined,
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
    const fill = estimateParagraphFill(only(paragraph("Delivery lead")), 200, model);
    expect(fill.lines).toBe(1);
    expect(fill.heightPt).toBeCloseTo(TEN_PT_LINE_HEIGHT_PT, 6);
  });

  it("ignores a ZERO-WIDTH run when taking the tallest font", () => {
    // `<w:t/>` is a real element the writer can splice into and it carries
    // no characters. Letting its run's `w:sz` into the line-height maximum
    // would size a 10pt paragraph by a 28pt run that draws nothing -- and
    // the writer leaves exactly these behind when a replacement collapses
    // an intermediate piece (src/resumes/docx-edit.ts's splice planner).
    const withEmpty =
      "<w:p>" +
      '<w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>small</w:t></w:r>' +
      '<w:r><w:rPr><w:sz w:val="56"/></w:rPr><w:t/></w:r>' +
      "</w:p>";
    expect(estimateParagraphFill(only(withEmpty), 400, model).lineHeightPt).toBeCloseTo(
      TEN_PT_LINE_HEIGHT_PT,
      6,
    );
  });

  it("suppresses contextual spacing only BETWEEN paragraphs of the same style", () => {
    // Word's own ListParagraph carries `<w:contextualSpacing/>`, which is
    // why a bulleted list is not one space-after taller per bullet. It is
    // not a blanket "no spacing": a bullet next to a heading keeps the gap
    // on that side, so both neighbours have to be consulted separately.
    const bullet = `<w:p><w:pPr><w:pStyle w:val="Bullet"/><w:spacing w:before="200" w:after="200"/><w:contextualSpacing/></w:pPr>${run("Delivery lead")}</w:p>`;
    const line = TEN_PT_LINE_HEIGHT_PT;

    // Both sides are the same style: both 10pt gaps suppressed.
    expect(
      estimateParagraphFill(only(bullet), 200, model, {
        previous: { styleId: "Bullet" },
        next: { styleId: "Bullet" },
      }).heightPt,
    ).toBeCloseTo(line, 6);

    // A different style above: that gap survives, the one below does not.
    expect(
      estimateParagraphFill(only(bullet), 200, model, {
        previous: { styleId: "Heading1" },
        next: { styleId: "Bullet" },
      }).heightPt,
    ).toBeCloseTo(10 + line, 6);

    // No neighbours at all -- the default -- suppresses nothing.
    expect(estimateParagraphFill(only(bullet), 200, model).heightPt).toBeCloseTo(10 + line + 10, 6);
  });

  it("does not suppress an UNSTYLED paragraph's spacing against NO neighbour", () => {
    // THE `null === null` BUG. With one nullable string per side, "there is
    // no paragraph that side" and "there is one with no w:pStyle" were the
    // same value, so a pStyle-less paragraph matched itself against nothing
    // and lost both gaps at the edges of its box: 11.5pt where Word gives
    // 12 + 11.5 + 12. The doc comment asserted the opposite of the code.
    const bare =
      '<w:p><w:pPr><w:spacing w:before="240" w:after="240"/><w:contextualSpacing/></w:pPr>' +
      `${run("Delivery lead")}</w:p>`;
    expect(estimateParagraphFill(only(bare), 200, model).heightPt).toBeCloseTo(
      12 + TEN_PT_LINE_HEIGHT_PT + 12,
      6,
    );
  });

  it("DOES suppress between two bare paragraphs, which share the default style", () => {
    // The other half of the same distinction, and why the fix is a nested
    // shape rather than a non-null check: two paragraphs with no w:pStyle
    // ARE the same style -- both the default -- so Word suppresses between
    // them. A fix that simply refused to match nulls would break this.
    const bare =
      '<w:p><w:pPr><w:spacing w:before="240" w:after="240"/><w:contextualSpacing/></w:pPr>' +
      `${run("Delivery lead")}</w:p>`;
    expect(
      estimateParagraphFill(only(bare), 200, model, {
        previous: { styleId: null },
        next: { styleId: null },
      }).heightPt,
    ).toBeCloseTo(TEN_PT_LINE_HEIGHT_PT, 6);
  });

  it("takes w:line and w:lineRule from ONE source, never mixing two", () => {
    // `w:line` and `w:lineRule` are one attribute pair on one element.
    // Modelled as two independent fields, a paragraph's own
    // `w:line="240" w:lineRule="auto"` filled only the multiple and FELL
    // BACK to the style's `exact`: 40pt where Word renders 11.5.
    const styles =
      '<w:styles><w:style w:styleId="Fixed"><w:pPr>' +
      '<w:spacing w:line="800" w:lineRule="exact"/></w:pPr></w:style></w:styles>';
    const resolved = readLayoutModel(styles);
    expect(resolved.styles.get("Fixed")?.line).toEqual({ rule: "exact", heightPt: 40 });

    // The style alone: 800 twips = 40pt.
    const styled = `<w:p><w:pPr><w:pStyle w:val="Fixed"/></w:pPr>${run("Delivery lead")}</w:p>`;
    expect(estimateParagraphFill(only(styled), 200, resolved).heightPt).toBeCloseTo(40, 6);

    // The paragraph overriding it back to single spacing must WIN, not
    // have its "auto" ignored in favour of the style's "exact".
    const overridden =
      '<w:p><w:pPr><w:pStyle w:val="Fixed"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr>' +
      `${run("Delivery lead")}</w:p>`;
    expect(estimateParagraphFill(only(overridden), 200, resolved).heightPt).toBeCloseTo(
      TEN_PT_LINE_HEIGHT_PT,
      6,
    );
  });

  it("lets a NEARER style's auto line rule beat a farther style's exact", () => {
    // The same crossing, one link up the w:basedOn chain.
    const styles =
      "<w:styles>" +
      '<w:style w:styleId="Fixed"><w:pPr><w:spacing w:line="800" w:lineRule="exact"/></w:pPr></w:style>' +
      '<w:style w:styleId="Loose"><w:basedOn w:val="Fixed"/>' +
      '<w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr></w:style>' +
      "</w:styles>";
    expect(readLayoutModel(styles).styles.get("Loose")?.line).toEqual({
      rule: "auto",
      multiple: 1,
    });
  });

  it("applies the w:default paragraph style to a paragraph that names none", () => {
    // Word applies `<w:style w:default="1">` to every paragraph without a
    // w:pStyle, so a bare paragraph and one that explicitly says Normal
    // render identically. Measured at 20.4pt against 11.5pt before this.
    const styles =
      '<w:styles><w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:pPr><w:spacing w:before="180" w:after="180"/></w:pPr>' +
      '<w:rPr><w:sz w:val="20"/></w:rPr></w:style></w:styles>';
    const resolved = readLayoutModel(styles);
    expect(resolved.defaultStyle).toMatchObject({ fontHalfPoints: 20, spaceBeforeTwips: 180 });

    const bare = `<w:p>${'<w:r><w:t xml:space="preserve">Delivery lead</w:t></w:r>'}</w:p>`;
    const explicit =
      `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr>` +
      '<w:r><w:t xml:space="preserve">Delivery lead</w:t></w:r></w:p>';
    const expected = 9 + TEN_PT_LINE_HEIGHT_PT + 9;
    expect(estimateParagraphFill(only(bare), 200, resolved).heightPt).toBeCloseTo(expected, 6);
    expect(estimateParagraphFill(only(explicit), 200, resolved).heightPt).toBeCloseTo(expected, 6);
  });

  it("falls back to the default style for a w:pStyle the part does not define", () => {
    // Word does the same: an unresolvable style name lands on the default,
    // not on nothing at all.
    const styles =
      '<w:styles><w:style w:type="paragraph" w:default="1" w:styleId="Normal">' +
      '<w:rPr><w:sz w:val="20"/></w:rPr></w:style></w:styles>';
    const resolved = readLayoutModel(styles);
    const missing =
      '<w:p><w:pPr><w:pStyle w:val="NoSuchStyle"/></w:pPr>' +
      '<w:r><w:t xml:space="preserve">Delivery lead</w:t></w:r></w:p>';
    expect(estimateParagraphFill(only(missing), 200, resolved).lineHeightPt).toBeCloseTo(
      TEN_PT_LINE_HEIGHT_PT,
      6,
    );
  });

  it("carries a style's spaceBefore and spaceAfter into the measurement", () => {
    // Fixture 4's Heading1 takes 12pt before and 3pt after from its style
    // and nothing from the paragraph -- 12.65pt measured against 29.9pt
    // resolved. That 17pt had no test until the re-review said so.
    const styles =
      '<w:styles><w:style w:styleId="Heading1"><w:pPr>' +
      '<w:spacing w:before="240" w:after="60"/></w:pPr>' +
      '<w:rPr><w:sz w:val="24"/></w:rPr></w:style></w:styles>';
    const resolved = readLayoutModel(styles);
    const heading =
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' +
      '<w:r><w:t xml:space="preserve">Experience</w:t></w:r></w:p>';
    const fill = estimateParagraphFill(only(heading), 504, resolved);
    // 12pt before + one 12pt line at 1.15 + 3pt after.
    expect(fill.lineHeightPt).toBeCloseTo(12 * 1.15, 6);
    expect(fill.heightPt).toBeCloseTo(12 + 12 * 1.15 + 3, 6);
  });

  it("carries a style's RIGHT indent, not only its left", () => {
    const styles =
      '<w:styles><w:style w:styleId="Narrow"><w:pPr>' +
      '<w:ind w:right="720"/></w:pPr></w:style></w:styles>';
    const resolved = readLayoutModel(styles);
    expect(resolved.styles.get("Narrow")?.indentRightTwips).toBe(720);
    // 40 characters at 10pt is 200pt, against 200 - 36 = 164.
    const styled =
      '<w:p><w:pPr><w:pStyle w:val="Narrow"/></w:pPr>' +
      '<w:r><w:rPr><w:sz w:val="20"/></w:rPr>' +
      '<w:t xml:space="preserve">0123456789012345678901234567890123456789</w:t></w:r></w:p>';
    expect(estimateParagraphFill(only(styled), 200, resolved).lines).toBe(2);
  });

  it("takes the tallest run in the paragraph as its line height", () => {
    const mixed =
      "<w:p>" +
      '<w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>small</w:t></w:r>' +
      '<w:r><w:rPr><w:sz w:val="28"/></w:rPr><w:t>big</w:t></w:r>' +
      "</w:p>";
    expect(estimateParagraphFill(only(mixed), 400, model).heightPt).toBeCloseTo(14 * 1.15, 6);
  });

  it("wraps on the advance of each run, so mixed sizes do not all count as one", () => {
    // 40 characters at 10pt is 200pt of advance: exactly one line at width
    // 200, two lines at width 100.
    const forty = paragraph("0123456789012345678901234567890123456789");
    expect(estimateParagraphFill(only(forty), 200, model).lines).toBe(1);
    expect(estimateParagraphFill(only(forty), 100, model).lines).toBe(2);
  });

  it("reads w:spacing from the paragraph properties, not from a character w:spacing", () => {
    // `<w:rPr><w:spacing w:val=".."/>` inside `<w:pPr>` is CHARACTER spacing
    // and carries only `w:val`. Reading the first `<w:spacing>` in the pPr
    // would pick it up and silently lose the paragraph's real before/after.
    const spaced = `<w:p><w:pPr><w:rPr><w:spacing w:val="20"/></w:rPr><w:spacing w:before="40" w:after="80"/></w:pPr>${run("Delivery lead")}</w:p>`;
    const fill = estimateParagraphFill(only(spaced), 200, model);
    expect(fill.heightPt).toBeCloseTo(2 + TEN_PT_LINE_HEIGHT_PT + 4, 6);
  });

  it("honours an exact line rule instead of multiplying the font size", () => {
    const exact = `<w:p><w:pPr><w:spacing w:line="400" w:lineRule="exact"/></w:pPr>${run("Delivery lead")}</w:p>`;
    expect(estimateParagraphFill(only(exact), 200, model).heightPt).toBeCloseTo(20, 6);
  });

  it("starts a new line at a w:br but merely advances at a w:tab", () => {
    const twenty = "01234567890123456789"; // 100pt of advance at 10pt.
    const withBreak = `<w:p>${run(twenty)}<w:r><w:br/></w:r>${run(twenty)}</w:p>`;
    const withTab = `<w:p>${run(twenty)}<w:r><w:tab/></w:r>${run(twenty)}</w:p>`;
    // 100 + 36 (nominal tab) + 100 = 236pt, which still fits one 400pt line.
    expect(estimateParagraphFill(only(withBreak), 400, model).lines).toBe(2);
    expect(estimateParagraphFill(only(withTab), 400, model).lines).toBe(1);
  });

  it("gives an empty paragraph one line at the default size", () => {
    expect(estimateParagraphFill(only("<w:p/>"), 200, model)).toEqual({
      lines: 1,
      lineHeightPt: 11 * 1.15,
      heightPt: 11 * 1.15,
    });
  });

  it("narrows the line by a direct w:ind, left and right", () => {
    // 40 characters at 10pt is 200pt of advance: one line at width 200,
    // two once 36pt of indent (720 twips, Word's one-tab bullet indent)
    // takes the usable width to 164.
    const body = run("0123456789012345678901234567890123456789");
    const plain = `<w:p>${body}</w:p>`;
    const indented = `<w:p><w:pPr><w:ind w:left="720"/></w:pPr>${body}</w:p>`;
    expect(estimateParagraphFill(only(plain), 200, model).lines).toBe(1);
    expect(estimateParagraphFill(only(indented), 200, model).lines).toBe(2);

    // w:right counts too, and w:start/w:end are the strict-namespace
    // spellings of the same two attributes.
    const right = `<w:p><w:pPr><w:ind w:right="720"/></w:pPr>${body}</w:p>`;
    const strict = `<w:p><w:pPr><w:ind w:start="720"/></w:pPr>${body}</w:p>`;
    expect(estimateParagraphFill(only(right), 200, model).lines).toBe(2);
    expect(estimateParagraphFill(only(strict), 200, model).lines).toBe(2);
  });

  it("gives a hanging indent a WIDER first line, not a narrower one", () => {
    // A hanging indent is how every bullet is laid out: the glyph hangs
    // left of the text block, so line 1 is wider than the rest. Treating
    // it as a first-line indent would make bullets measure too tall.
    const body = run("0".repeat(52)); // 260pt of advance at 10pt.
    const hanging = `<w:p><w:pPr><w:ind w:left="1440" w:hanging="720"/></w:pPr>${body}</w:p>`;
    const firstLine = `<w:p><w:pPr><w:ind w:left="1440" w:firstLine="720"/></w:pPr>${body}</w:p>`;
    // left 72pt takes the body width to 128pt. A 36pt HANGING indent gives
    // line 1 164pt, so 260pt is 1 + ceil(96/128) = 2 lines...
    expect(estimateParagraphFill(only(hanging), 200, model).lines).toBe(2);
    // ...where a 36pt FIRST-LINE indent gives line 1 only 92pt, and the
    // same text needs 1 + ceil(168/128) = 3.
    expect(estimateParagraphFill(only(firstLine), 200, model).lines).toBe(3);
  });

  it("resolves w:ind and w:sz through w:pStyle and its w:basedOn chain", () => {
    // ONE LEVEL WOULD NOT DO. A template's own list style is routinely
    // based on ListParagraph, which is based on Normal, and the indent
    // sits two links out. Fixture 4's Strengths paragraph declares
    // nothing but its pStyle; the 36pt indent is entirely inherited.
    const styles =
      "<w:styles>" +
      '<w:style w:styleId="Normal"><w:rPr><w:sz w:val="20"/></w:rPr></w:style>' +
      '<w:style w:styleId="ListParagraph"><w:basedOn w:val="Normal"/>' +
      '<w:pPr><w:ind w:left="720"/></w:pPr></w:style>' +
      '<w:style w:styleId="Bullet"><w:basedOn w:val="ListParagraph"/></w:style>' +
      "</w:styles>";
    const resolved = readLayoutModel(styles);
    expect(resolved.styles.get("Bullet")).toMatchObject({
      indentLeftTwips: 720,
      fontHalfPoints: 20,
    });

    // A run with NO `w:sz` of its own, so its size can only come from the
    // style two links up the chain.
    const body =
      '<w:r><w:t xml:space="preserve">0123456789012345678901234567890123456789</w:t></w:r>';
    const styled = `<w:p><w:pPr><w:pStyle w:val="Bullet"/></w:pPr>${body}</w:p>`;
    const fill = estimateParagraphFill(only(styled), 200, resolved);
    // 40 chars at the inherited 10pt is 200pt, against 200 - 36 = 164.
    expect(fill.lines).toBe(2);
    // AND the line is 10pt tall, not the 11pt document default -- which
    // is the half of the inheritance the wrap count cannot see.
    expect(fill.lineHeightPt).toBeCloseTo(TEN_PT_LINE_HEIGHT_PT, 6);
  });

  it("lets the NEARER style in a w:basedOn chain win", () => {
    // Collapsing a chain is only correct if it collapses in the right
    // direction. Every property below is set at BOTH ends of the chain,
    // so a merge that let the base overwrite the derived style would
    // return the base's values and look exactly like a working one.
    const styles =
      "<w:styles>" +
      '<w:style w:styleId="Base"><w:pPr><w:ind w:left="1440"/>' +
      '<w:spacing w:before="400" w:after="400"/></w:pPr>' +
      '<w:rPr><w:sz w:val="56"/></w:rPr></w:style>' +
      '<w:style w:styleId="Derived"><w:basedOn w:val="Base"/>' +
      '<w:pPr><w:ind w:left="720"/><w:spacing w:before="0" w:after="0"/></w:pPr>' +
      '<w:rPr><w:sz w:val="20"/></w:rPr></w:style>' +
      "</w:styles>";
    expect(readLayoutModel(styles).styles.get("Derived")).toMatchObject({
      indentLeftTwips: 720,
      spaceBeforeTwips: 0,
      spaceAfterTwips: 0,
      fontHalfPoints: 20,
    });
    // The base is untouched by any of that.
    expect(readLayoutModel(styles).styles.get("Base")).toMatchObject({
      indentLeftTwips: 1440,
      fontHalfPoints: 56,
    });
  });

  it("lets the paragraph's own properties beat the style's", () => {
    const styles =
      '<w:styles><w:style w:styleId="Spaced"><w:pPr>' +
      '<w:spacing w:before="400" w:after="400"/></w:pPr></w:style></w:styles>';
    const resolved = readLayoutModel(styles);
    // A style that says 20pt before/after, overridden to zero on the
    // paragraph. `w:after="0"` must WIN, not read as "says nothing".
    const overridden = `<w:p><w:pPr><w:pStyle w:val="Spaced"/><w:spacing w:before="0" w:after="0"/></w:pPr>${run("Delivery lead")}</w:p>`;
    expect(estimateParagraphFill(only(overridden), 200, resolved).heightPt).toBeCloseTo(
      TEN_PT_LINE_HEIGHT_PT,
      6,
    );
  });

  it("sizes an empty paragraph by the paragraph MARK's own rPr", () => {
    // `<w:pPr><w:rPr><w:sz w:val="4"/></w:rPr></w:pPr>` on an empty
    // paragraph is how a template writes a 2pt spacer. Measuring it at the
    // 11pt document default overstates it more than fivefold, and a header
    // box full of spacers is exactly where that compounds.
    const spacer = '<w:p><w:pPr><w:rPr><w:sz w:val="4"/></w:rPr></w:pPr></w:p>';
    expect(estimateParagraphFill(only(spacer), 200, model).heightPt).toBeCloseTo(2 * 1.15, 6);
  });

  it("ignores properties a w:pPrChange says the paragraph USED to have", () => {
    // A tracked properties change nests a whole `<w:pPr>` holding the OLD
    // values. Every lookup here takes its first match, so without cutting
    // at `<w:pPrChange>` a paragraph whose live properties are silent is
    // measured with the values somebody deleted.
    const tracked = `<w:p><w:pPr><w:pPrChange w:id="1" w:author="A"><w:pPr><w:ind w:left="2880"/><w:spacing w:before="400"/></w:pPr></w:pPrChange></w:pPr>${run("0123456789012345678901234567890123456789")}</w:p>`;
    const fill = estimateParagraphFill(only(tracked), 200, model);
    expect(fill.lines).toBe(1);
    expect(fill.heightPt).toBeCloseTo(TEN_PT_LINE_HEIGHT_PT, 6);
  });

  it("counts one line per hard-broken segment when the width is unknown", () => {
    // No declared width means nothing to wrap against, so the honest answer
    // is an under-estimate rather than a guessed one.
    const long = paragraph("0".repeat(400));
    expect(estimateParagraphFill(only(long), null, model).lines).toBe(1);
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
    tallestLinePt: 11.5,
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

  it("fits at EXACT equality, rather than calling a flush box an overflow", () => {
    // The boundary is `<=`, and a reviewer's mutant moved it to `<`. At
    // 100pt of content in 100pt of box the honest answer is that it fits:
    // nothing has overflowed, and an estimator with a whole-line
    // granularity has no business claiming otherwise at zero.
    const [change] = compareTextBoxFill([fill({})], [fill({ contentHeightPt: 100, lines: 9 })]);
    expect(change?.verdict).toBe("fits");
    expect(change?.overflowPt).toBe(0);
  });

  it("marks a verdict decided by less than one line as borderline", () => {
    // 103.5pt in a 100pt box is 3.5pt over, against an 11.5pt line: the
    // estimator cannot tell that apart from fitting, and the measured
    // 0.45em flip in the module header is this exact case.
    const near = compareTextBoxFill([fill({})], [fill({ contentHeightPt: 103.5, lines: 9 })])[0];
    expect(near?.verdict).toBe("overflows");
    expect(near?.borderline).toBe(true);

    // A whole line clear of the boundary is not borderline, in either
    // direction -- under as well as over.
    const wellOver = compareTextBoxFill([fill({})], [fill({ contentHeightPt: 130, lines: 12 })])[0];
    expect(wellOver?.borderline).toBe(false);
    const wellUnder = compareTextBoxFill([fill({})], [fill({ contentHeightPt: 80, lines: 7 })])[0];
    expect(wellUnder?.verdict).toBe("fits");
    expect(wellUnder?.borderline).toBe(false);
  });

  it("is never borderline where there is no boundary to be near", () => {
    const grows = compareTextBoxFill(
      [fill({ autofit: "shape" })],
      [fill({ autofit: "shape", contentHeightPt: 100.5, lines: 9 })],
    )[0];
    expect(grows?.borderline).toBe(false);
    const unknown = compareTextBoxFill(
      [fill({ innerHeightPt: null })],
      [fill({ innerHeightPt: null, contentHeightPt: 100.5, lines: 9 })],
    )[0];
    expect(unknown?.borderline).toBe(false);
  });

  it("drops a box that appears in only one of the two measurements", () => {
    expect(compareTextBoxFill([], [fill({})])).toEqual([]);
  });
});

describe("measureTextBoxFill: what it hands each paragraph", () => {
  const model: DocxLayoutModel = {
    defaults: {
      fontHalfPoints: 22,
      spaceBeforeTwips: 0,
      spaceAfterTwips: 0,
      line: { rule: "auto", multiple: 1 },
    },
    styles: new Map(),
    defaultStyle: undefined,
  };

  it("reads a NEIGHBOUR's style through the same w:pPrChange cut as its own", () => {
    // The livePPr fix covered the paragraph's own properties and missed
    // the neighbour scan beside it, so a sibling whose only w:pStyle sits
    // inside a tracked properties change leaked that DELETED style into
    // the comparison and suppressed spacing Word renders: 33pt where the
    // answer is 43pt. One cut, used by both, or the two disagree about
    // what a paragraph's style is.
    const spaced =
      '<w:p><w:pPr><w:pStyle w:val="Bullet"/>' +
      '<w:spacing w:before="200" w:after="200"/><w:contextualSpacing/></w:pPr>' +
      `${run("Delivery lead")}</w:p>`;
    const neighbourWithDeletedStyle =
      "<w:p><w:pPr>" +
      '<w:pPrChange w:id="1" w:author="A"><w:pPr><w:pStyle w:val="Bullet"/></w:pPr></w:pPrChange>' +
      `</w:pPr>${run("Delivery lead")}</w:p>`;
    const xml = drawingBox({
      autofit: "<a:noAutofit/>",
      content: spaced + neighbourWithDeletedStyle,
    });
    const fill = measureTextBoxFill(xml, walkDocxParagraphs(xml), model)[0];
    // 10pt before (first in the box, never suppressed) + 11.5 + 10pt after
    // (the neighbour is NOT a Bullet) + the neighbour's own 11.5.
    expect(fill?.contentHeightPt).toBeCloseTo(10 + 11.5 + 10 + 11.5, 6);
  });

  it("takes tallestLinePt as the MAXIMUM line in the box, not the last one", () => {
    // It is the unit `borderline` is measured in, so reading the last
    // paragraph's line instead of the tallest would quietly shrink the
    // hedge on exactly the boxes that need it -- a 14pt name above 10pt
    // contact lines is the shape of every header box we have seen.
    const xml = drawingBox({
      autofit: "<a:noAutofit/>",
      content:
        "<w:p><w:r><w:rPr><w:sz w:val=\"28\"/></w:rPr><w:t>Priya</w:t></w:r></w:p>" +
        paragraph("Delivery lead"),
    });
    const fill = measureTextBoxFill(xml, walkDocxParagraphs(xml), model)[0];
    expect(fill?.tallestLinePt).toBeCloseTo(14 * 1.15, 1);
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

/**
 * 442 characters: the re-review's counterexample to a one-line hedge.
 * Asserted below rather than trusted, like LONG_HEADLINE above.
 */
const MUCH_LONGER_HEADLINE =
  "Senior delivery lead for hardware platform programmes, vendor and supplier management, " +
  "executive risk reporting, multi-site launch readiness, and qualification gate ownership " +
  "across three consecutive product generations shipped on schedule and inside the approved " +
  "capital envelope, every single time, plus programme governance, supplier qualification " +
  "audits, cross-site readiness reviews, and the quarterly executive steering committee pack.";

function buildTextBoxResume(options: {
  autofit: string;
  /** Defaults to the 200x100pt box every other test here uses. */
  extent?: string;
  vmlStyle?: string;
  content?: string;
}): Buffer {
  const content = options.content ?? `${paragraph(NAME)}${paragraph(ROLE)}`;
  const vmlStyle = options.vmlStyle ?? "position:absolute;width:200pt;height:100pt";
  const choice = drawingBox({ autofit: options.autofit, extent: options.extent, content });
  const fallback = vmlBox({ style: vmlStyle, inset: "0,0,0,0", content });
  return buildTestDocxWithBody(
    `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent></w:r></w:p>${paragraph("Experience")}`,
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
    expect(MUCH_LONGER_HEADLINE).toHaveLength(441);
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
        // 3.5pt over, against an 11.5pt line: inside the estimator's own
        // granularity, so the verdict is reported as too close to call.
        borderline: true,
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

  it("does NOT assume the two copies agree about autofit, because Word's do not", () => {
    // ON docx-samples/4-text-boxes.docx, written the way Word writes one:
    // the mc:Choice copy of the Strengths box says `<a:spAutoFit/>` while
    // its mc:Fallback twin carries a FIXED `height:108.00pt` and no
    // fit-to-text at all. So the twins genuinely disagree about whether
    // the box grows, and the next test's "they agree" is about SIZE and
    // CONTENT only. Anything that read the fallback's verdict as the
    // box's would report `fits` where the rendered copy says
    // `grows_to_fit` -- which is why reportTextBoxFit filters the twin out
    // rather than averaging the two.
    const content = paragraph(NAME);
    const xml = `<mc:AlternateContent><mc:Choice Requires="wps">${drawingBox({ autofit: "<a:spAutoFit/>", content })}</mc:Choice><mc:Fallback>${vmlBox({ style: "width:200pt;height:100pt", inset: "0,0,0,0", content })}</mc:Fallback></mc:AlternateContent>`;
    const boxes = findTextBoxes(xml);
    expect(boxes.map((box) => [box.branch, box.autofit])).toEqual([
      ["choice", "shape"],
      ["fallback", "unspecified"],
    ]);
    expect(boxes[0]?.innerHeightPt).toBe(boxes[1]?.innerHeightPt);
  });

  it("measures both copies, and they agree on SIZE and CONTENT -- what keeping them in step means", () => {
    const bytes = buildTextBoxResume({ autofit: "<a:noAutofit/>" });
    const outcome = applyApprovedTailoring(bytes, [
      { actualAnchor: ROLE_ANCHOR, replacementText: LONG_HEADLINE },
    ]);
    const editedXml = readDocumentXml(outcome.bytes);
    const fills = measureTextBoxFill(editedXml, walkDocxParagraphs(editedXml), EMPTY_LAYOUT_MODEL);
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

  it("hedges a verdict the one-line rule would have called certain", () => {
    // THE RE-REVIEW'S COUNTEREXAMPLE, reproduced end to end. A 300 -> 442
    // character paragraph in a 220x136pt box overflows by 15.8pt -- more
    // than one 12.65pt line, so the old one-line threshold called it
    // certain -- and the same case reads `fits` at AVERAGE_ADVANCE_EM
    // 0.45. Error grows with the amount of text added, so the threshold
    // has to as well.
    //
    // 2794000 EMU = 220pt, 1727200 = 136pt. At the 11pt default each
    // character is 5.5pt of advance: 300 chars is 8 wrapped lines of
    // 12.65pt (101.2pt) and 442 chars is 12 (151.8pt), against 136pt.
    const bytes = buildTextBoxResume({
      autofit: "<a:noAutofit/>",
      extent: '<wp:extent cx="2794000" cy="1727200"/>',
      vmlStyle: "position:absolute;width:220pt;height:136pt",
      content: `<w:p><w:r><w:t xml:space="preserve">${LONG_HEADLINE}</w:t></w:r></w:p>`,
    });
    const outcome = applyApprovedTailoring(bytes, [
      {
        actualAnchor: { part: "word/document.xml", paragraphIndex: 1, expectedText: LONG_HEADLINE },
        replacementText: MUCH_LONGER_HEADLINE,
      },
    ]);
    expect(outcome.refused).toEqual([]);
    const change = outcome.textBoxFit[0];
    expect(change?.verdict).toBe("overflows");
    expect(change?.contentHeightBeforePt).toBeCloseTo(101.2, 1);
    expect(change?.contentHeightAfterPt).toBeCloseTo(151.8, 1);
    expect(change?.overflowPt).toBeCloseTo(15.8, 1);
    // 15.8pt over is MORE than the 12.65pt line, so one line alone would
    // have reported this as a settled answer. The content moved 50.6pt, so
    // the tolerance is 12.65 + 5.06 = 17.7pt, and 15.8 is inside it.
    expect(change?.borderline).toBe(true);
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
