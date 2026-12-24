import {
  type DocxWalk,
  type DocxWalkParagraph,
  type ScannedTag,
  scanDocxTags,
} from "./docx-text.js";

/**
 * Does the text still FIT the box it is in? (ticket 580cff3)
 *
 * ======================================================================
 * WHAT THIS MODULE IS, AND -- SAID FIRST, BECAUSE IT IS THE WHOLE POINT
 * -- WHAT IT IS NOT
 * ======================================================================
 *
 * THIS DOES NOT MAKE THE TEXT BOX BIGGER. It does not resize anything, it
 * does not change a single byte of a shape's geometry, and it does not
 * stop Word cramming a header box that a tailored headline no longer fits
 * in. A box that was going to come back squished still comes back
 * squished. What this adds is that the user is TOLD, with a number,
 * before they accept the change -- which is a different product problem
 * from the same squished box arriving as a surprise, and is not a fix for
 * it. Nothing downstream of this module may describe it as one.
 *
 * ======================================================================
 * THE DECISION, IN THE TICKET'S OWN TERMS
 * ======================================================================
 *
 * Nicole opened a tailored .docx in real Word and found the header text
 * box had crammed the added text: "almost illegible at worst, at best
 * kind of ugly". Her question was the obvious one -- "no way to make that
 * text box bigger? but then its hard i know because it changes how things
 * look overall" -- and the second half of it is the finding. Growing the
 * box is mechanically trivial; the question is WHAT GIVES WAY when it
 * does. The ticket set up two options and said to evaluate the smaller
 * one first:
 *
 *   1. DETECT AND WARN. Leave the geometry alone, predict the overflow,
 *      tell the user before they commit.
 *   2. GROW THE BOX. With the hazard the ticket named explicitly: a
 *      floating shape does not push surrounding text the way inline
 *      content does, so "make it taller" can produce COLLISION rather
 *      than reflow -- worse than cramped, and worse in a way a preview
 *      may not show.
 *
 * THIS MODULE IS OPTION 1. Four measurements decided it, and all four are
 * reproducible from this repo:
 *
 *   a. NO REAL RESUME WE HOLD HAS A TEXT BOX AT ALL. Scanned
 *      word/document.xml in all three documents in docx-samples/real
 *      (Nicole's two and a friend's): `w:txbxContent` 0, `w:drawing` 0,
 *      `w:pict` 0, `wp:anchor` 0, `mc:AlternateContent` 0 -- in 77343,
 *      65647 and 31561 bytes of document part respectively, against a
 *      positive control of 67, 54 and 34 `<w:p` in the same three scans.
 *      Every text box this project has ever
 *      measured is in a fixture the spike generated for itself. Option 2
 *      means shipping shape-resize code -- with its own DrawingML/VML
 *      duplication problem, see (c) -- whose only test subject is a file
 *      we wrote. Option 1's predictor, by contrast, is exercised by any
 *      document that HAS a box and is inert on one that does not.
 *
 *   b. THE AMOUNT IS KNOWN, NOT GUESSED, BUT ONLY AS A DIFFERENCE. The
 *      estimator below is crude on purpose (see "HOW ACCURATE", lower
 *      down) and on fixture 4's header box it puts the untouched content
 *      at 78.6pt in 79.2pt of inner height -- 0.6pt of slack, which is
 *      noise, not clearance. Absolutely it cannot tell you whether a box
 *      is full. What it CAN do is compare the same box before and after
 *      the same edit with the same estimator, where the systematic error
 *      largely cancels: "this edit added about two lines to a box with
 *      about none to spare" is a far stronger claim than "this box
 *      overflows by 24.3pt". So the warning is keyed on the DELTA --
 *      `overflows` means the content fit before this edit and does not
 *      after -- and a box that was already over-full before anyone
 *      touched it gets its own verdict rather than a warning the user can
 *      do nothing about.
 *
 *   c. THE SIZE HAS THE SAME DOUBLE-COPY PROBLEM THE TEXT HAS, and it is
 *      worse. Spike 7506927 found text-box content exists twice --
 *      `mc:Choice` (DrawingML) and `mc:Fallback` (VML) -- and the writer
 *      already keeps both in step. Geometry is stored THREE times and in
 *      TWO unit systems: `wp:extent cx/cy` and `a:ext cx/cy` in EMU under
 *      mc:Choice, and a `width:468.00pt;height:86.40pt` CSS-ish string
 *      inside a `v:shape` `style=` attribute under mc:Fallback.
 *      (Confirmed on docx-samples/4-text-boxes.docx: cy 1097280 EMU =
 *      86.4pt, and `height:86.40pt` in the VML twin, for the same box.)
 *      Growing a box means keeping three numbers in two unit systems
 *      consistent, by byte splicing, inside an attribute value -- for
 *      a shape type we have never once seen in a real user's file.
 *
 *   d. THE FILE DOES NOT RELIABLY SAY WHAT WORD WILL DO, so option 2
 *      cannot be verified by reasoning. Fixture 4's header box carries
 *      `<a:noAutofit/>`, which per ECMA-376 means the shape neither grows
 *      nor shrinks its text -- i.e. CLIP. Nicole's eyes say that same box
 *      in that same fixture CRAMMED. Whatever the mechanism (see
 *      `TextBoxAutofit` below for the one hypothesis worth testing),
 *      the autofit element is not trustworthy evidence of the rendered
 *      result, and option 2 needs exactly that kind of evidence to know
 *      whether growing a box reflows its neighbours or lands on top of
 *      them. The ticket required that be established EMPIRICALLY before
 *      choosing to grow, and nothing in this container can open a .docx.
 *
 * WHAT WOULD CHANGE THE DECISION, stated so the next session does not
 * re-derive it. If Nicole opens the comparison files this ticket leaves
 * in docx-samples/ and reports that a grown box reflows cleanly, option 2
 * becomes answerable -- and the cheapest form of it is NOT computing a
 * size ourselves. It is swapping `<a:noAutofit/>` for `<a:spAutoFit/>`
 * (plus `mso-fit-shape-to-text:t` on the VML twin) and letting Word's own
 * layout engine pick the height, which is strictly better than our
 * estimator at the one thing our estimator is bad at. That is a separate
 * ticket and it is gated on her eyes, not on more code here.
 *
 * ======================================================================
 * HOW ACCURATE, SAID PLAINLY
 * ======================================================================
 *
 * This is an estimator, not a layout engine, and it never will be one --
 * rendering needs font metrics this process does not have. It assumes an
 * average glyph advance of 0.5em and a single-line box of 1.15em, the
 * same constants spike 7506927's layout.mjs used, and it reads real
 * values out of the file for everything else it can: per-run `w:sz`,
 * per-paragraph `w:spacing` (before/after/line/lineRule), the document
 * defaults from word/styles.xml, and the box's own `bodyPr` insets.
 *
 * It is deliberately better than the spike's version in two ways that
 * mattered on real markup. The spike took ONE font size per box -- the
 * first `w:sz` anywhere inside it -- so fixture 4's header box measured
 * its 10pt contact lines at 14pt; this reads the size off each run. And
 * the spike ignored paragraph spacing entirely, which on that same box is
 * 6pt after every paragraph from `w:docDefaults` -- 24pt across four
 * paragraphs, in a box with 79.2pt of inner height. Ignoring it is not a
 * rounding error.
 *
 * What it still cannot see: real glyph widths (a line of capitals and a
 * line of lowercase measure the same here), bold widening, kerning,
 * hyphenation, `w:contextualSpacing`, East Asian line breaking, and any
 * font substitution. Treat every absolute number it produces as "about",
 * and every comparison between two of its own numbers as sound.
 */

/** DrawingML's unit: 914400 per inch, so 12700 per point. */
export const EMU_PER_POINT = 12700;

/** `w:spacing`, `w:tcW` and friends are in twentieths of a point. */
const TWIPS_PER_POINT = 20;

/**
 * Average glyph advance, as a fraction of the font's point size. Carried
 * over unchanged from spike 7506927's layout.mjs, where it is described as
 * "measured-ish for Calibri at body sizes". It is the single largest
 * source of error in this module and it is why no absolute number here
 * may be reported as exact.
 */
const AVERAGE_ADVANCE_EM = 0.5;

/**
 * Height of one single-spaced line, as a multiple of the font's point
 * size. Also from the spike. Real values are font-specific (roughly
 * 1.15-1.22 for the fonts Word ships) and this module has no way to know
 * which font is in use.
 */
const SINGLE_LINE_BOX_EM = 1.15;

/**
 * `w:line` is expressed relative to 240 twips when `w:lineRule="auto"`, so
 * `w:line="259"` is 259/240 = 1.079 line spacing. (Word's UI calls that
 * "Multiple 1.08".)
 */
const AUTO_LINE_BASE_TWIPS = 240;

/**
 * A `<w:tab/>` inside a text box, in points. Real tab stops come from
 * `w:tabs` in the paragraph's or style's properties and from the section's
 * `w:defaultTabStop`; resolving them properly is a layout problem this
 * module does not solve. Half an inch is Word's default stop, and a tab
 * inside a text box is rare enough that being wrong here costs little.
 */
const NOMINAL_TAB_PT = 36;

/** Word's default `bodyPr` insets, in EMU (0.1in sides, 0.05in ends). */
const DEFAULT_INSET_LEFT_EMU = 91440;
const DEFAULT_INSET_RIGHT_EMU = 91440;
const DEFAULT_INSET_TOP_EMU = 45720;
const DEFAULT_INSET_BOTTOM_EMU = 45720;

/** Word's default VML text-box inset, matching the EMU defaults above. */
const DEFAULT_VML_INSET = "0.1in,0.05in,0.1in,0.05in";

/** `w:sz` is in half-points; 22 half-points (11pt) is Word's own default. */
const FALLBACK_FONT_HALF_POINTS = 22;

/**
 * What the shape does when its text no longer fits.
 *
 *  - `"none"`: `<a:noAutofit/>`. Per ECMA-376 the shape keeps its size and
 *    the text keeps its size, i.e. the overflow is simply not drawn.
 *  - `"shape"`: `<a:spAutoFit/>`. The SHAPE grows. Nothing to warn about:
 *    the author already told Word to make the box bigger, which is what
 *    this ticket was asked to do by hand.
 *  - `"text"`: `<a:normAutofit/>`. The TEXT shrinks -- Word's "shrink text
 *    on overflow". This is the squish, by name.
 *  - `"unspecified"`: no autofit child in `bodyPr` at all. Schema-wise
 *    that is the same as `"none"`, but it is reported separately because
 *    it means the author never made the choice, and a box the author
 *    never sized on purpose is a better candidate for growing later than
 *    one they did.
 *
 * READ THE CAVEAT BEFORE TRUSTING ANY OF THAT. Fixture 4's header box is
 * `"none"` and Nicole saw it CRAM, not clip. The hypothesis worth testing
 * -- and it is only a hypothesis, nothing here has seen a rendered page --
 * is that Word draws a `noAutofit` shape's overflowing text OUTSIDE the
 * shape's bounds: the box's fill stops at 86.4pt while the text carries on
 * down over whatever is beneath it, which would read as "crammed and
 * illegible" and would also mean the collision the ticket is afraid of has
 * ALREADY happened in today's output. If that is what she is seeing, then
 * growing the box REMOVES a collision instead of causing one, and option 2
 * gets much more attractive. That is precisely why the artifacts this
 * ticket leaves for her to open exist, and precisely why this module does
 * not act on a guess about it.
 */
export type TextBoxAutofit = "none" | "shape" | "text" | "unspecified";

/** Which of a text box's two physical copies a measurement came from. */
export type TextBoxBranch =
  /** The `mc:Choice` DrawingML copy -- what Word 2010 and later draws. */
  | "choice"
  /** The `mc:Fallback` VML copy -- older Word, some readers, some ATS. */
  | "fallback"
  /** A `w:pict`/`wps:wsp` shape that is in no `mc:AlternateContent`. */
  | "only";

/** One text box found in a part, with whatever geometry it declares. */
export interface DocxTextBox {
  /**
   * Position in document order over text boxes in THIS part, counted where
   * `<w:txbxContent>` opens, every branch included. Stable across an edit
   * because no edit this engine makes adds or removes a shape -- which is
   * what lets a before/after comparison pair boxes up by index.
   */
  boxIndex: number;
  branch: TextBoxBranch;
  /** Offset just past `<w:txbxContent>`. */
  contentStart: number;
  /** Offset of `</w:txbxContent>`. */
  contentEnd: number;
  autofit: TextBoxAutofit;
  /**
   * `<a:normAutofit fontScale="62500"/>` -> 62.5. Null when there is no
   * scale. NOT a prediction: Word WRITES this value when it has already
   * shrunk the text, so a value here is evidence that this box was
   * over-full the last time Word laid the document out -- before we
   * touched it.
   */
  fontScalePercent: number | null;
  /** Usable width in points, insets removed. Null when undeclared. */
  innerWidthPt: number | null;
  /** Usable height in points, insets removed. Null when undeclared. */
  innerHeightPt: number | null;
}

/** Document-wide defaults a paragraph inherits when it says nothing. */
export interface DocxLayoutDefaults {
  fontHalfPoints: number;
  spaceBeforeTwips: number;
  spaceAfterTwips: number;
  /** `w:line` with `w:lineRule="auto"`, as a multiple of single spacing. */
  lineMultiple: number;
}

export const DEFAULT_LAYOUT_DEFAULTS: DocxLayoutDefaults = {
  fontHalfPoints: FALLBACK_FONT_HALF_POINTS,
  spaceBeforeTwips: 0,
  spaceAfterTwips: 0,
  lineMultiple: 1,
};

/** The estimated fill of one text box at one moment. */
export interface TextBoxFill {
  boxIndex: number;
  branch: TextBoxBranch;
  autofit: TextBoxAutofit;
  fontScalePercent: number | null;
  innerWidthPt: number | null;
  innerHeightPt: number | null;
  /** Estimated wrapped lines across every paragraph in the box. */
  lines: number;
  /** Estimated total height of that content, paragraph spacing included. */
  contentHeightPt: number;
  /** Counted paragraph indices in this box; empty for a fallback copy. */
  paragraphIndexes: number[];
}

/**
 * What an edit did to one box's fill.
 *
 *  - `"fits"`: the content still fits the declared inner height.
 *  - `"overflows"`: IT FIT BEFORE AND DOES NOT NOW. The only verdict that
 *    is this edit's fault, and the only one worth putting in front of a
 *    user as a consequence of the change they are approving.
 *  - `"already_overflowing"`: over the inner height before the edit too.
 *    Reported, never dressed up as a warning about the edit -- the user's
 *    own untouched document is already in that state and un-approving this
 *    change will not get them out of it.
 *  - `"grows_to_fit"`: `<a:spAutoFit/>`. The box resizes itself.
 *  - `"unknown"`: the shape declares no height we could read, so there is
 *    nothing to compare against. Never guessed at.
 */
export type TextBoxFitVerdict =
  | "fits"
  | "overflows"
  | "already_overflowing"
  | "grows_to_fit"
  | "unknown";

/**
 * One box's before/after comparison.
 *
 * EVERY POINT FIGURE HERE IS AN ESTIMATE and the module header says by how
 * much. `overflowPt` and `addedLines` are differences between two runs of
 * the same estimator over the same box and are the numbers worth quoting;
 * `contentHeightAfterPt` on its own is not.
 */
export interface TextBoxFitChange {
  boxIndex: number;
  branch: TextBoxBranch;
  autofit: TextBoxAutofit;
  verdict: TextBoxFitVerdict;
  innerHeightPt: number | null;
  contentHeightBeforePt: number;
  contentHeightAfterPt: number;
  linesBefore: number;
  linesAfter: number;
  /** `linesAfter - linesBefore`. Negative when the edit shortened it. */
  addedLines: number;
  /**
   * How far past the inner height the content now reaches, in points.
   * Positive only, and zero for every verdict but `overflows` and
   * `already_overflowing` -- a box that grows itself is not over anything,
   * and nor is one whose height we could not read.
   */
  overflowPt: number;
  /**
   * The counted paragraphs in this box AS THEY WERE NUMBERED BEFORE THE
   * EDIT, so a caller can map the warning back to the review cards the
   * user is looking at -- the suggestion id is `part#paragraphIndex`.
   *
   * BEFORE, NOT AFTER, AND THAT IS THE WHOLE POINT. An insertion adds a
   * `<w:p>`, so every index after it shifts by one in the edited part. The
   * numbers the user approved against are the pristine ones; quoting the
   * post-edit numbers would point the warning at a neighbouring card.
   */
  paragraphIndexes: number[];
}

/**
 * Read the document defaults a text-box paragraph inherits.
 *
 * SCOPED TO `<w:docDefaults>` ON PURPOSE. The first `<w:sz>` in
 * word/styles.xml belongs to whichever style happens to be written first,
 * which is not the default for anything; the first `<w:spacing>` likewise.
 * A null `stylesXml` (the test fixtures build a package without one, and a
 * real package could in principle omit it) yields Word's own fallbacks
 * rather than an error -- this is an estimator and a missing part is not a
 * reason to refuse an edit.
 */
export function readLayoutDefaults(stylesXml: string | null): DocxLayoutDefaults {
  if (stylesXml === null) return DEFAULT_LAYOUT_DEFAULTS;
  const block = /<w:docDefaults>([\s\S]*?)<\/w:docDefaults>/.exec(stylesXml);
  if (block === null) return DEFAULT_LAYOUT_DEFAULTS;
  const defaults = block[1] ?? "";
  const runBlock = /<w:rPrDefault>([\s\S]*?)<\/w:rPrDefault>/.exec(defaults)?.[1] ?? "";
  const paragraphBlock = /<w:pPrDefault>([\s\S]*?)<\/w:pPrDefault>/.exec(defaults)?.[1] ?? "";
  const spacing = readSpacing(paragraphBlock);
  return {
    fontHalfPoints: readHalfPoints(runBlock) ?? FALLBACK_FONT_HALF_POINTS,
    spaceBeforeTwips: spacing.beforeTwips ?? 0,
    spaceAfterTwips: spacing.afterTwips ?? 0,
    lineMultiple: spacing.lineMultiple ?? 1,
  };
}

/**
 * Every text box in `xml`, in the order their content opens.
 *
 * WHY A TAG SCAN AND NOT A REGEX OVER `<wps:txbx>`. The spike's layout.mjs
 * paired each text-box body with "the nearest preceding `wp:extent`", which
 * works on a file with one shape per anchor and breaks on a grouped shape,
 * where several `a:xfrm/a:ext` sit between an anchor's `wp:extent` and the
 * box that belongs to the innermost of them. Scanning tags with a shape
 * STACK gets the containment right for free, and it reuses
 * src/resumes/docx-text.ts's scanner -- the one that already knows an
 * attribute value may contain a `>`, which a naive `/<[^>]*>/` does not.
 *
 * WHY GEOMETRY IS RESOLVED WHEN THE SHAPE CLOSES AND NOT WHEN THE BOX OPENS.
 * Word writes the autofit setting AFTER the text: the order in a real
 * `wps:wsp` is `<wps:txbx><w:txbxContent>...</w:txbxContent></wps:txbx>`
 * and only then `<wps:bodyPr ...><a:noAutofit/></wps:bodyPr>`. Reading the
 * shape's state at `<w:txbxContent>` therefore sees NO autofit at all --
 * measured on docx-samples/4-text-boxes.docx, where doing it that way
 * reported "unspecified" for a box that says `<a:noAutofit/>` and for its
 * neighbour that says `<a:spAutoFit/>`, i.e. it could not tell a box that
 * clips from a box that grows itself. Both are resolved from the frame's
 * FINAL state instead.
 */
export function findTextBoxes(xml: string): DocxTextBox[] {
  /** Every box found, paired with the shape frame that will size it. */
  const pending: { box: DocxTextBox; shape: MutableShape | null }[] = [];
  /** Open shapes, innermost last. A grouped shape nests. */
  const shapes: MutableShape[] = [];
  let fallbackDepth = 0;
  let alternateDepth = 0;
  /**
   * The most recent `<wp:extent>`. It sits in the `wp:anchor`/`wp:inline`
   * ABOVE the `wps:wsp` that owns the box, so it cannot be collected into
   * the shape frame the way `a:ext` is -- the frame does not exist yet.
   */
  let lastAnchorExtent: { cxEmu: number; cyEmu: number } | null = null;

  for (const tag of scanDocxTags(xml)) {
    switch (tag.name) {
      case "mc:AlternateContent":
        if (tag.kind === "open") alternateDepth++;
        else if (tag.kind === "close" && alternateDepth > 0) alternateDepth--;
        continue;
      case "mc:Fallback":
        if (tag.kind === "open") fallbackDepth++;
        else if (tag.kind === "close" && fallbackDepth > 0) fallbackDepth--;
        continue;
      case "wp:extent":
      case "wp:inline":
      case "wp:anchor": {
        const extent = readEmuExtent(tag.attrs);
        if (extent !== null) lastAnchorExtent = extent;
        continue;
      }
      case "wps:wsp":
      case "pic:pic":
        if (tag.kind === "open") {
          shapes.push({ kind: "dml", extent: lastAnchorExtent, insets: null, autofit: null });
        } else if (tag.kind === "close") {
          shapes.pop();
        }
        continue;
      case "v:shape":
      case "v:rect":
      case "v:roundrect":
        // `v:shapetype` is deliberately NOT here: it is the template a
        // `v:shape` points at with `type="#_x0000_t202"` and carries no
        // size of its own.
        if (tag.kind === "open") {
          shapes.push({ kind: "vml", ...readVmlShape(tag.attrs) });
        } else if (tag.kind === "close") {
          shapes.pop();
        }
        continue;
      case "v:textbox": {
        // VML keeps its insets on the text box, not on the shape.
        const shape = shapes[shapes.length - 1];
        if (shape !== undefined && shape.kind === "vml" && tag.kind !== "close") {
          shape.insets = readVmlInsets(tag.attrs);
        }
        continue;
      }
      case "a:ext": {
        // The shape's own extent, which beats the anchor's when both are
        // present -- and only the FIRST one inside a frame, so a child
        // shape's `a:xfrm` cannot overwrite its parent's.
        const shape = shapes[shapes.length - 1];
        if (shape !== undefined && shape.kind === "dml" && shape.extentFromShape !== true) {
          const extent = readEmuExtent(tag.attrs);
          if (extent !== null) {
            shape.extent = extent;
            shape.extentFromShape = true;
          }
        }
        continue;
      }
      case "wps:bodyPr":
      case "a:bodyPr": {
        // CLOSE TAGS EXCLUDED, and that is not pedantry: `</wps:bodyPr>`
        // carries no attributes, so letting it through re-read the insets as
        // Word's defaults and silently discarded whatever the open tag
        // declared. It cost nothing on docx-samples/4-text-boxes.docx, whose
        // box happens to declare exactly the default insets, and 14.4pt of
        // width on a box that declares `lIns="0"`.
        const shape = shapes[shapes.length - 1];
        if (shape !== undefined && shape.kind === "dml" && tag.kind !== "close") {
          shape.insets = readEmuInsets(tag.attrs);
          // The self-closing form declares no autofit at all, which is a
          // real and different state from `<a:noAutofit/>`.
          if (tag.kind === "void") shape.autofit = { autofit: "unspecified", scale: null };
        }
        continue;
      }
      case "a:noAutofit":
      case "a:spAutoFit":
      case "a:normAutofit": {
        const shape = shapes[shapes.length - 1];
        if (shape !== undefined && shape.kind === "dml") {
          shape.autofit = readAutofit(tag);
        }
        continue;
      }
      case "w:txbxContent": {
        if (tag.kind === "open") {
          pending.push({
            box: {
              boxIndex: pending.length,
              branch: branchOf(fallbackDepth, alternateDepth),
              contentStart: tag.end,
              contentEnd: -1,
              autofit: "unspecified",
              fontScalePercent: null,
              innerWidthPt: null,
              innerHeightPt: null,
            },
            shape: shapes[shapes.length - 1] ?? null,
          });
        } else if (tag.kind === "close") {
          // Innermost still-open box: nesting a text box inside a text box
          // is legal OOXML, if deranged in a resume.
          for (let i = pending.length - 1; i >= 0; i--) {
            const entry = pending[i];
            if (entry !== undefined && entry.box.contentEnd < 0) {
              entry.box.contentEnd = tag.start;
              break;
            }
          }
        }
        continue;
      }
      default:
        continue;
    }
  }

  // An unterminated `<w:txbxContent>` -- malformed XML, or a part truncated
  // by something upstream. Close it at the end of the part rather than
  // leaving a sentinel in the output, for the same reason the walk in
  // docx-text.ts tolerates malformed input: this is a read-only estimate
  // and refusing here would turn a layout hint into a failed edit.
  for (const { box, shape } of pending) {
    if (box.contentEnd < 0) box.contentEnd = xml.length;
    applyShapeGeometry(box, shape);
  }
  return pending.map((entry) => entry.box);
}

/**
 * Estimate how full each text box in a part is.
 *
 * Paragraphs are attached to the INNERMOST box whose content range
 * contains them, so a nested box's paragraphs are not also counted in its
 * parent. Both the counted paragraphs and the `mc:Fallback` duplicates are
 * measured, because the whole point of keeping the twin in step is that
 * something out there reads it.
 */
export function measureTextBoxFill(
  xml: string,
  walk: DocxWalk,
  defaults: DocxLayoutDefaults,
): TextBoxFill[] {
  const boxes = findTextBoxes(xml);
  if (boxes.length === 0) return [];

  const fills: TextBoxFill[] = boxes.map((box) => ({
    boxIndex: box.boxIndex,
    branch: box.branch,
    autofit: box.autofit,
    fontScalePercent: box.fontScalePercent,
    innerWidthPt: box.innerWidthPt,
    innerHeightPt: box.innerHeightPt,
    lines: 0,
    contentHeightPt: 0,
    paragraphIndexes: [],
  }));

  const attach = (paragraph: DocxWalkParagraph): void => {
    const index = innermostBoxFor(boxes, paragraph.elementStart);
    if (index === null) return;
    const box = boxes[index];
    const fill = fills[index];
    if (box === undefined || fill === undefined) return;
    const estimate = estimateParagraphFill(paragraph, box.innerWidthPt, defaults);
    fill.lines += estimate.lines;
    fill.contentHeightPt += estimate.heightPt;
    if (paragraph.paragraphIndex >= 0) fill.paragraphIndexes.push(paragraph.paragraphIndex);
  };

  for (const paragraph of walk.paragraphs) attach(paragraph);
  for (const paragraph of walk.fallbackParagraphs) attach(paragraph);

  for (const fill of fills) fill.contentHeightPt = roundTenth(fill.contentHeightPt);
  return fills;
}

/**
 * Pair two measurements of the same part and say what changed.
 *
 * Boxes are paired by `boxIndex`, which is sound exactly because this
 * engine never adds or removes a shape -- an insertion adds a `<w:p>`
 * INSIDE an existing `<w:txbxContent>`, and a replacement rewrites `<w:t>`
 * content. A box that appears in only one of the two lists is dropped
 * rather than reported against nothing.
 */
export function compareTextBoxFill(
  before: readonly TextBoxFill[],
  after: readonly TextBoxFill[],
): TextBoxFitChange[] {
  const changes: TextBoxFitChange[] = [];
  for (const now of after) {
    const then = before.find((candidate) => candidate.boxIndex === now.boxIndex);
    if (then === undefined) continue;
    const innerHeightPt = now.innerHeightPt;
    const verdict = fitVerdict(
      now.autofit,
      innerHeightPt,
      then.contentHeightPt,
      now.contentHeightPt,
    );
    changes.push({
      boxIndex: now.boxIndex,
      branch: now.branch,
      autofit: now.autofit,
      verdict,
      innerHeightPt,
      contentHeightBeforePt: then.contentHeightPt,
      contentHeightAfterPt: now.contentHeightPt,
      linesBefore: then.lines,
      linesAfter: now.lines,
      addedLines: now.lines - then.lines,
      // Reported only where it means something. A box that grows itself has
      // no overflow however tall its content gets, and a box with no
      // declared height has nothing to be over.
      overflowPt:
        (verdict === "overflows" || verdict === "already_overflowing") && innerHeightPt !== null
          ? roundTenth(now.contentHeightPt - innerHeightPt)
          : 0,
      paragraphIndexes: then.paragraphIndexes,
    });
  }
  return changes;
}

/**
 * Estimate one paragraph's wrapped line count and height.
 *
 * Exported for its own tests: it is where every assumption in this module
 * lives, so it is where mutating an assumption has to fail something.
 *
 * `innerWidthPt` of null (a shape with no declared size) yields one line
 * per hard-broken segment -- an under-estimate, and the honest one, since
 * with no width there is nothing to wrap against.
 */
export function estimateParagraphFill(
  paragraph: DocxWalkParagraph,
  innerWidthPt: number | null,
  defaults: DocxLayoutDefaults,
): { lines: number; heightPt: number } {
  const spacing = readSpacing(paragraph.pPrXml ?? "");
  const beforePt = (spacing.beforeTwips ?? defaults.spaceBeforeTwips) / TWIPS_PER_POINT;
  const afterPt = (spacing.afterTwips ?? defaults.spaceAfterTwips) / TWIPS_PER_POINT;

  // Segments: a `<w:br/>` or `<w:cr/>` ends a line whatever the width is,
  // so each segment wraps independently and contributes at least one line.
  // The walk records an atom as ONE visible character -- "\t" for a tab and
  // "\n" for a break or carriage return -- so the paragraph's own text at
  // the piece's offset is what tells the two apart, with no second scan of
  // the part and no change to the shared walk.
  const segments: number[] = [0];
  /**
   * The tallest font in the paragraph, which sets its line height. STARTS
   * UNSET rather than at the document default, and that distinction is not
   * cosmetic: seeding it with the default makes the default a FLOOR, so a
   * paragraph of 10pt runs in a document whose default is 11pt measures as
   * 11pt. On fixture 4's header box -- three 10pt contact lines under a
   * 14pt name, in an 11pt-default document -- that alone put the content at
   * 82.3pt instead of 78.6pt against 79.2pt of inner height, i.e. it
   * flipped the verdict on an untouched box from "fits" to "overflows".
   */
  let maxFontPt: number | null = null;
  for (const piece of paragraph.pieces) {
    const fontPt = (readHalfPoints(piece.run?.rPr ?? "") ?? defaults.fontHalfPoints) / 2;
    const visible = piece.textEnd - piece.textStart;
    if (piece.kind === "atom") {
      if (paragraph.text[piece.textStart] === "\n") {
        segments.push(0);
      } else {
        addAdvance(segments, NOMINAL_TAB_PT);
      }
      continue;
    }
    if (visible > 0) maxFontPt = Math.max(maxFontPt ?? 0, fontPt);
    addAdvance(segments, visible * fontPt * AVERAGE_ADVANCE_EM);
  }

  // An empty paragraph still occupies one line, at the default size.
  const lineFontPt = maxFontPt ?? defaults.fontHalfPoints / 2;
  const lineHeightPt =
    spacing.exactLinePt ??
    lineFontPt * SINGLE_LINE_BOX_EM * (spacing.lineMultiple ?? defaults.lineMultiple);

  let lines = 0;
  for (const advance of segments) {
    if (innerWidthPt === null || innerWidthPt <= 0) {
      lines += 1;
      continue;
    }
    lines += Math.max(1, Math.ceil(advance / innerWidthPt));
  }

  return { lines, heightPt: beforePt + lines * lineHeightPt + afterPt };
}

// --------------------------------------------------------------------------
// Internals
// --------------------------------------------------------------------------

interface MutableShape {
  kind: "dml" | "vml";
  extent: { cxEmu: number; cyEmu: number } | null;
  extentFromShape?: boolean;
  insets: { leftPt: number; rightPt: number; topPt: number; bottomPt: number } | null;
  autofit: { autofit: TextBoxAutofit; scale: number | null } | null;
  /** VML stores its size in the `style` attribute, already in points. */
  sizePt?: { widthPt: number; heightPt: number } | null;
  /** VML's `mso-fit-shape-to-text:t`, the VML spelling of `spAutoFit`. */
  vmlFitToText?: boolean;
}

function branchOf(fallbackDepth: number, alternateDepth: number): TextBoxBranch {
  if (fallbackDepth > 0) return "fallback";
  return alternateDepth > 0 ? "choice" : "only";
}

function applyShapeGeometry(box: DocxTextBox, shape: MutableShape | null): void {
  const insets = shape?.insets ?? {
    leftPt: DEFAULT_INSET_LEFT_EMU / EMU_PER_POINT,
    rightPt: DEFAULT_INSET_RIGHT_EMU / EMU_PER_POINT,
    topPt: DEFAULT_INSET_TOP_EMU / EMU_PER_POINT,
    bottomPt: DEFAULT_INSET_BOTTOM_EMU / EMU_PER_POINT,
  };
  const widthPt =
    shape?.sizePt?.widthPt ?? (shape?.extent != null ? shape.extent.cxEmu / EMU_PER_POINT : null);
  const heightPt =
    shape?.sizePt?.heightPt ?? (shape?.extent != null ? shape.extent.cyEmu / EMU_PER_POINT : null);
  box.autofit = shape?.vmlFitToText === true ? "shape" : (shape?.autofit?.autofit ?? "unspecified");
  box.fontScalePercent = shape?.autofit?.scale ?? null;
  box.innerWidthPt = widthPt === null ? null : roundTenth(widthPt - insets.leftPt - insets.rightPt);
  box.innerHeightPt =
    heightPt === null ? null : roundTenth(heightPt - insets.topPt - insets.bottomPt);
}

function innermostBoxFor(boxes: readonly DocxTextBox[], offset: number): number | null {
  let best: number | null = null;
  let bestStart = -1;
  for (let i = 0; i < boxes.length; i++) {
    const box = boxes[i];
    if (box === undefined) continue;
    if (offset < box.contentStart || offset >= box.contentEnd) continue;
    if (box.contentStart > bestStart) {
      best = i;
      bestStart = box.contentStart;
    }
  }
  return best;
}

function fitVerdict(
  autofit: TextBoxAutofit,
  innerHeightPt: number | null,
  beforePt: number,
  afterPt: number,
): TextBoxFitVerdict {
  if (autofit === "shape") return "grows_to_fit";
  if (innerHeightPt === null) return "unknown";
  if (afterPt <= innerHeightPt) return "fits";
  return beforePt > innerHeightPt ? "already_overflowing" : "overflows";
}

function readAutofit(tag: ScannedTag): { autofit: TextBoxAutofit; scale: number | null } {
  if (tag.name === "a:spAutoFit") return { autofit: "shape", scale: null };
  if (tag.name === "a:noAutofit") return { autofit: "none", scale: null };
  const scale = /\bfontScale="(\d+)"/.exec(tag.attrs)?.[1];
  // `fontScale` is in thousandths of a percent: 62500 is 62.5%.
  return { autofit: "text", scale: scale === undefined ? null : Number(scale) / 1000 };
}

function readEmuExtent(attrs: string): { cxEmu: number; cyEmu: number } | null {
  const cx = /\bcx="(\d+)"/.exec(attrs)?.[1];
  const cy = /\bcy="(\d+)"/.exec(attrs)?.[1];
  if (cx === undefined || cy === undefined) return null;
  return { cxEmu: Number(cx), cyEmu: Number(cy) };
}

function readEmuInsets(attrs: string): {
  leftPt: number;
  rightPt: number;
  topPt: number;
  bottomPt: number;
} {
  const read = (name: string, fallbackEmu: number): number => {
    const raw = new RegExp(`\\b${name}="(-?\\d+)"`).exec(attrs)?.[1];
    return (raw === undefined ? fallbackEmu : Number(raw)) / EMU_PER_POINT;
  };
  return {
    leftPt: read("lIns", DEFAULT_INSET_LEFT_EMU),
    rightPt: read("rIns", DEFAULT_INSET_RIGHT_EMU),
    topPt: read("tIns", DEFAULT_INSET_TOP_EMU),
    bottomPt: read("bIns", DEFAULT_INSET_BOTTOM_EMU),
  };
}

/**
 * Pull size and fit-to-text out of a `v:shape` `style=` attribute --
 * `position:absolute;margin-left:0.00pt;width:468.00pt;height:86.40pt;...`
 * -- which is where VML, and therefore every `mc:Fallback` text-box twin,
 * keeps the number that `wp:extent` keeps in EMU.
 */
function readVmlShape(
  attrs: string,
): Pick<MutableShape, "extent" | "insets" | "autofit" | "sizePt" | "vmlFitToText"> {
  const style = /\bstyle="([^"]*)"/.exec(attrs)?.[1] ?? "";
  const widthPt = readVmlLength(style, "width");
  const heightPt = readVmlLength(style, "height");
  return {
    extent: null,
    insets: readVmlInsets(""),
    autofit: null,
    sizePt: widthPt === null || heightPt === null ? null : { widthPt, heightPt },
    vmlFitToText: /(^|;)\s*mso-fit-shape-to-text\s*:\s*t\b/.test(style),
  };
}

function readVmlInsets(attrs: string): {
  leftPt: number;
  rightPt: number;
  topPt: number;
  bottomPt: number;
} {
  const raw = /\binset="([^"]*)"/.exec(attrs)?.[1] ?? DEFAULT_VML_INSET;
  const parts = raw.split(",").map((part) => part.trim());
  const fallback = DEFAULT_VML_INSET.split(",");
  const at = (index: number): number =>
    parseVmlLength(
      parts[index] === undefined || parts[index] === "" ? fallback[index] : parts[index],
    ) ?? 0;
  return { leftPt: at(0), topPt: at(1), rightPt: at(2), bottomPt: at(3) };
}

function readVmlLength(style: string, property: string): number | null {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(style);
  return parseVmlLength(match?.[1]);
}

/** VML lengths carry their unit: `86.40pt`, `1.2in`, `30mm`, `96px`. */
function parseVmlLength(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const match = /^\s*(-?\d*\.?\d+)\s*(pt|in|cm|mm|px|pc)?\s*$/.exec(raw);
  if (match === null) return null;
  const value = Number(match[1]);
  switch (match[2]) {
    case "in":
      return value * 72;
    case "cm":
      return (value * 72) / 2.54;
    case "mm":
      return (value * 72) / 25.4;
    case "px":
      // VML pixels are CSS pixels: 96 per inch.
      return (value * 72) / 96;
    case "pc":
      return value * 12;
    default:
      return value;
  }
}

/**
 * `<w:sz w:val="28"/>` -> 28 half-points. `w:szCs` (complex script) is
 * deliberately ignored: it sizes right-to-left and East Asian runs, which
 * this estimator has no glyph model for anyway.
 */
function readHalfPoints(xml: string): number | null {
  const raw = /<w:sz w:val="(\d+)"\s*\/?>/.exec(xml)?.[1];
  return raw === undefined ? null : Number(raw);
}

/**
 * `<w:spacing w:before=".." w:after=".." w:line=".." w:lineRule=".."/>`.
 *
 * SAFE TO RUN OVER A WHOLE `<w:pPr>` even though `<w:rPr>` has a
 * `<w:spacing>` of its own: the character-spacing element carries only
 * `w:val`, so reading `w:before`/`w:after`/`w:line` by name cannot pick it
 * up. A paragraph whose `pPr` holds an `rPr` is the normal case, not an
 * exotic one, so this mattered.
 */
function readSpacing(xml: string): {
  beforeTwips: number | null;
  afterTwips: number | null;
  lineMultiple: number | null;
  exactLinePt: number | null;
} {
  const tag = /<w:spacing\b[^>]*\bw:(?:before|after|line)="[^"]*"[^>]*\/?>/.exec(xml)?.[0] ?? "";
  const read = (name: string): number | null => {
    const raw = new RegExp(`\\bw:${name}="(-?\\d+)"`).exec(tag)?.[1];
    return raw === undefined ? null : Number(raw);
  };
  const line = read("line");
  const rule = /\bw:lineRule="(\w+)"/.exec(tag)?.[1] ?? "auto";
  return {
    beforeTwips: read("before"),
    afterTwips: read("after"),
    // `exact` and `atLeast` give the line height directly in twips;
    // `atLeast` is treated as exact, which under-estimates a line whose
    // own font is taller than the floor.
    lineMultiple: line !== null && rule === "auto" ? line / AUTO_LINE_BASE_TWIPS : null,
    exactLinePt: line !== null && rule !== "auto" ? line / TWIPS_PER_POINT : null,
  };
}

function addAdvance(segments: number[], advancePt: number): void {
  const last = segments.length - 1;
  segments[last] = (segments[last] ?? 0) + advancePt;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}
