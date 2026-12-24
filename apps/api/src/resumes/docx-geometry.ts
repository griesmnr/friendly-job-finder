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
 *   b. A DIFFERENCE IS A BETTER CLAIM THAN AN ABSOLUTE ONE -- BUT ONLY
 *      PARTLY, AND THE PART THAT FAILS IS THE PART THAT FIRES. The
 *      estimator below is crude on purpose (see "HOW ACCURATE", lower
 *      down) and on fixture 4's header box it puts the untouched content
 *      at 78.6pt in 79.2pt of inner height -- 0.6pt of slack, which is
 *      noise, not clearance. So the warning is keyed on the DELTA:
 *      `overflows` means the content fit before this edit and does not
 *      after, and a box that was already over-full before anyone touched
 *      it gets its own verdict rather than a warning the user can do
 *      nothing about.
 *
 *      WHY THAT HELPS LESS THAN IT LOOKS. Systematic error cancels for
 *      the paragraphs the edit did not touch -- they are measured
 *      identically on both sides. It does NOT cancel for the CHANGED
 *      paragraph, and the changed paragraph is the whole of the delta.
 *      Measured on this module's own flagship case (the 300-character
 *      headline in apps/api/test/docx-geometry.test.ts): moving
 *      `AVERAGE_ADVANCE_EM` from 0.5 to 0.45 -- a realistic Calibri
 *      lowercase average, not a stress value -- takes that paragraph from
 *      8 wrapped lines to 7, `contentHeightAfterPt` from 103.5 to 92, and
 *      FLIPS THE VERDICT from `overflows` to `fits`. Error in
 *      `addedLines` scales with how much text was added, and `ceil`
 *      quantises it a whole line at a time, so anything within about one
 *      line of the boundary can go either way. That is what `borderline`
 *      on TextBoxFitChange exists to say, and a consumer that renders
 *      `overflows` as categorical without reading it is overstating this
 *      module.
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
 *   d. WHAT THE FILE ACTUALLY SAYS IS NOT ENOUGH TO DECIDE ON, so option 2
 *      cannot be settled by reasoning from the markup.
 *
 *      BE PRECISE ABOUT THE SPEC, because an earlier version of this
 *      comment was not and the error pointed the wrong way. `a:noAutofit`
 *      says NOTHING about clipping: it says the shape does not resize
 *      itself and the text is not scaled. What governs clipping is
 *      `a:bodyPr`'s **`vertOverflow`** attribute -- `overflow` (draw it
 *      anyway), `ellipsis`, or `clip` -- and its default is `overflow`.
 *      Fixture 4's `bodyPr` declares no `vertOverflow` at all, so READ BY
 *      THE SPEC that file predicts the overflowing text is DRAWN PAST THE
 *      SHAPE'S BOUNDS. That is not a contradiction of what Nicole saw; it
 *      is consistent with it, and it is hypothesis (iii) in the notes she
 *      was given -- the one under which growing the box would REMOVE a
 *      collision rather than create one.
 *
 *      So why is empirical evidence still required? Because Word's
 *      `wps` text boxes have historically clipped regardless of
 *      `vertOverflow`, and because nothing in this container can render a
 *      page. The spec tells us what the file ASKS FOR; it does not tell
 *      us what this user's Word DOES, and option 2 turns entirely on
 *      whether a taller shape reflows its neighbours or lands on top of
 *      them. Comment #1 required that be established EMPIRICALLY before
 *      choosing to grow. It still is. `vertOverflow` is now read into
 *      `DocxTextBox` so the question can at least be asked of a file.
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
 * per-paragraph `w:spacing` and `w:ind`, the paragraph's `w:pStyle`
 * resolved through its `w:basedOn` chain, `w:contextualSpacing`, the
 * paragraph mark's own `w:rPr` for an empty paragraph, the document
 * defaults from `w:docDefaults`, and the box's own `bodyPr` insets.
 *
 * It is deliberately better than the spike's version in three ways that
 * each cost a whole line on real markup.
 *
 *   - The spike took ONE font size per box -- the first `w:sz` anywhere
 *     inside it -- so fixture 4's header box measured its 10pt contact
 *     lines at 14pt. This reads the size off each run.
 *   - The spike ignored paragraph spacing entirely, which on that same
 *     box is 6pt after every paragraph from `w:docDefaults`: 24pt across
 *     four paragraphs, in a box with 79.2pt of inner height.
 *   - STYLE INHERITANCE AND INDENTS, added after review. ONLY THE FIRST
 *     of the three below moves a verdict on fixture 4: the other two were
 *     measured on paragraphs that sit OUTSIDE both of its text boxes, or
 *     on no paragraph of fixture 4 at all, and an earlier version of this
 *     comment wrongly claimed all three "cost a whole line on fixture 4".
 *       * Its Strengths paragraph declares nothing but
 *         `<w:pStyle w:val="ListParagraph"/>`, and `ListParagraph`
 *         carries `<w:ind w:left="720"/>` -- 36pt off a 219.6pt inner
 *         width. Ignoring it, that box measured 6 lines / 92.7pt after a
 *         tailoring pass; honouring it, 7 lines / 106.3pt. One full line,
 *         from markup the paragraph never mentions.
 *       * Its `Heading1` paragraphs take their 12pt and their 12pt/3pt
 *         spacing from the style's `<w:rPr><w:sz w:val="24"/>` and
 *         `<w:spacing w:before="240" w:after="60"/>`. Measured at the
 *         document default they came to 12.65pt each; resolved, 29.9pt.
 *         THOSE PARAGRAPHS ARE IN THE BODY, NOT IN EITHER TEXT BOX, so
 *         the 17pt is a real correction to the estimator and moves no
 *         verdict in this module -- it would matter to anything that
 *         measured a body column, which nothing does yet.
 *       * A paragraph with no runs is sized by the PARAGRAPH MARK's own
 *         `<w:pPr><w:rPr><w:sz/>`, which is how a template writes a 2pt
 *         spacer. Fixture 4 has no such paragraph -- its empty ones are
 *         bare -- so that one is covered synthetically, not measured on
 *         any document we hold.
 *   - THE DEFAULT PARAGRAPH STYLE, added after re-review. A paragraph
 *     with no `w:pStyle` is not a paragraph with no style: Word applies
 *     the `w:default="1"` paragraph style to it, so a bare paragraph and
 *     one that says `<w:pStyle w:val="Normal"/>` render identically.
 *     Treating the bare one as unstyled measured the pair at 20.4pt and
 *     11.5pt. Every document this project holds has an empty `Normal`, so
 *     nothing we own showed it; it is fixed anyway, because "no document
 *     we hold trips it" is the argument this module already rejected once
 *     for indents.
 *
 * WHAT IT STILL CANNOT SEE, listed so nobody has to find out twice: real
 * glyph widths (a line of capitals and a line of lowercase measure the
 * same here), bold widening, kerning, hyphenation, East Asian line
 * breaking, font substitution, real tab stops (`w:tabs` and
 * `w:defaultTabStop`; a tab is a flat 36pt here), indents and spacing
 * that come from `w:numPr` via word/numbering.xml rather than from
 * `w:ind`, `w:snapToGrid` and `w:docGrid` line pitch, linked character
 * styles on a run (`w:rStyle`), table-cell and frame geometry, and
 * `w:keepNext`/page breaking of any kind.
 *
 * SO: treat every absolute number it produces as "about". Treat a
 * comparison between two of its own numbers as better than an absolute
 * one but NOT as sound -- see (b) above for the measured case where a
 * plausible change to one constant flips a verdict -- and read
 * `borderline` before rendering a verdict as categorical, remembering
 * that `borderline` is itself a floor and not a bound.
 */

/** DrawingML's unit: 914400 per inch, so 12700 per point. */
export const EMU_PER_POINT = 12700;

/** `w:spacing`, `w:tcW` and friends are in twentieths of a point. */
const TWIPS_PER_POINT = 20;

/**
 * How a paragraph's line height is decided, AS ONE DECISION.
 *
 * `w:line` and `w:lineRule` are a single attribute pair on a single
 * `<w:spacing>` element, and modelling them as two independent fields --
 * a `lineMultiple` and an `exactLinePt` -- is how this module got
 * precedence wrong until the re-review of ticket 580cff3 found it. With
 * two fields, a paragraph's own `w:line="240" w:lineRule="auto"` filled
 * only the multiple, left the exact value null, and so FELL BACK to a
 * style's `exact`: the paragraph measured 40pt where Word renders 11.5.
 * The same crossed over in a `w:basedOn` chain, where a nearer style's
 * `auto` lost to a farther style's `exact`.
 *
 * A union makes that unrepresentable: whichever source declares `w:line`
 * decides the rule and the value together, and a nearer source that
 * declares it replaces the farther source's answer whole.
 */
export type DocxLineSpacing =
  /** `w:lineRule="auto"`: a multiple of single spacing. */
  | { rule: "auto"; multiple: number }
  /** `w:lineRule="exact"` or `"atLeast"`: the height, in points. */
  | { rule: "exact"; heightPt: number };

/**
 * How much of the estimator's own width assumption to treat as uncertain,
 * as a fraction. 0.1 because `AVERAGE_ADVANCE_EM` is 0.5 and 0.45 is a
 * realistic alternative for the same font -- a 10% excursion -- and that
 * excursion is the one measured to flip verdicts (module header, (b)).
 *
 * NOT A PROVEN ERROR BOUND. See `TextBoxFitChange.borderline`.
 */
const ADVANCE_UNCERTAINTY = 0.1;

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
 * NONE OF THESE FOUR SAYS WHETHER OVERFLOWING TEXT IS DRAWN. That is
 * `vertOverflow`'s job (see `TextBoxVertOverflow`), and fixture 4 declares
 * none, i.e. asks for `"overflow"` -- text drawn past the shape's bounds,
 * down over whatever is beneath it. Which is consistent with Nicole seeing
 * "crammed and illegible" rather than a tidy truncation, and means the
 * collision this ticket is afraid of may ALREADY be happening in today's
 * output. If so, growing the box REMOVES a collision instead of causing
 * one, and option 2 gets much more attractive.
 *
 * It is still only a reading of the file. Word's `wps` text boxes have
 * historically clipped regardless of `vertOverflow`, nothing here has seen
 * a rendered page, and that is exactly why the artifacts this ticket
 * leaves for Nicole to open exist -- and why this module does not act on
 * a guess about it.
 */
export type TextBoxAutofit = "none" | "shape" | "text" | "unspecified";

/**
 * `a:bodyPr`'s `vertOverflow`. THE ATTRIBUTE THAT ACTUALLY DECIDES whether
 * text past the bottom of a shape is drawn -- which `a:noAutofit` does
 * not, however much it reads as though it should. Schema default
 * `"overflow"`.
 */
export type TextBoxVertOverflow = "overflow" | "ellipsis" | "clip";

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
   * `a:bodyPr`'s `vertOverflow`, which is what ACTUALLY governs whether
   * overflowing text is drawn: `"overflow"` draws it past the shape's
   * bounds, `"clip"` does not draw it, `"ellipsis"` truncates with one.
   * The schema default is `"overflow"`, and this reports `"overflow"`
   * when the attribute is absent because that is what the file is asking
   * for -- see the header's point (d), and the warning there that Word's
   * `wps` boxes have historically clipped whatever the file asks.
   *
   * NOT used to decide a verdict. It is read so the question "what does
   * this file actually say" has an answer in the data rather than in a
   * comment that turned out to be wrong.
   */
  vertOverflow: TextBoxVertOverflow;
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
  /** `w:docDefaults`'s own line spacing. Single when it declares none. */
  line: DocxLineSpacing;
}

export const DEFAULT_LAYOUT_DEFAULTS: DocxLayoutDefaults = {
  fontHalfPoints: FALLBACK_FONT_HALF_POINTS,
  spaceBeforeTwips: 0,
  spaceAfterTwips: 0,
  line: { rule: "auto", multiple: 1 },
};

/**
 * One paragraph style's layout-relevant properties, with its `w:basedOn`
 * chain already collapsed into it. Every field is nullable because "this
 * style says nothing about it" and "this style says zero" are different
 * answers -- a `w:spacing w:after="0"` must beat the document default,
 * where a style that is silent must not.
 */
export interface DocxParagraphStyle {
  fontHalfPoints: number | null;
  spaceBeforeTwips: number | null;
  spaceAfterTwips: number | null;
  line: DocxLineSpacing | null;
  indentLeftTwips: number | null;
  indentRightTwips: number | null;
  /** Positive for `w:firstLine`, negative for `w:hanging`. */
  indentFirstLineTwips: number | null;
  contextualSpacing: boolean | null;
}

/**
 * Everything word/styles.xml contributes to a measurement: the document
 * defaults, and the paragraph styles a `w:pStyle` can name.
 *
 * WHY THE STYLE TABLE EXISTS AT ALL (added after the fable review of this
 * ticket). Fixture 4's Strengths paragraph declares nothing but
 * `<w:pStyle w:val="ListParagraph"/>`; the 36pt left indent that decides
 * how it wraps lives in the style. Measuring it at full width gave 5 lines
 * / 74.3pt where the truth is 6 lines / 87.9pt -- one whole line of error
 * on a paragraph whose own markup is a single element. The same gap sized
 * an empty spacer paragraph and a styled heading at the document default
 * rather than at the size their style sets.
 */
export interface DocxLayoutModel {
  defaults: DocxLayoutDefaults;
  /** styleId -> resolved style. `w:basedOn` chains are already collapsed. */
  styles: Map<string, DocxParagraphStyle>;
  /**
   * The resolved style Word applies to a paragraph that names none: the
   * `<w:style w:type="paragraph" w:default="1">`, usually `Normal`.
   * Undefined when the part declares no default paragraph style.
   *
   * WHY IT IS A FIELD AND NOT JUST ANOTHER MAP ENTRY. A paragraph with no
   * `w:pStyle` has no id to look up, so without this the whole style
   * layer simply does not apply to it -- and MOST paragraphs in most
   * documents name no style. It is also where an UNRESOLVABLE `w:pStyle`
   * lands: Word falls back to the default style for a name that is not in
   * the part, rather than to nothing.
   */
  defaultStyle: DocxParagraphStyle | undefined;
}

/** What a package with no word/styles.xml contributes: Word's own values. */
export const EMPTY_LAYOUT_MODEL: DocxLayoutModel = {
  defaults: DEFAULT_LAYOUT_DEFAULTS,
  styles: new Map(),
  defaultStyle: undefined,
};

/**
 * How far a `w:basedOn` chain is followed before giving up.
 *
 * A cycle in `w:basedOn` is invalid and Word rejects it, but this module
 * reads files it did not write, and an unbounded walk over a cycle does
 * not return. Ten is far past any real chain (Word's own deepest built-in
 * chain is three) and the cap is a guard, not a policy.
 */
const MAX_STYLE_CHAIN = 10;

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
  /**
   * The tallest single line in the box, in points. Carried because it is
   * the unit the estimator's error comes in: `ceil` quantises every
   * paragraph's wrap to a whole line, so a verdict decided by less than
   * this much is a verdict that a plausible change to one constant would
   * reverse. See `TextBoxFitChange.borderline`. Zero for an empty box.
   */
  tallestLinePt: number;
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
   * THE VERDICT IS CLOSE ENOUGH TO THE BOUNDARY THAT IT MUST NOT BE
   * RENDERED AS CATEGORICAL. True when the content height lands nearer
   * the inner height than this box's own uncertainty: one whole line,
   * PLUS a tenth of however much this edit moved the content.
   *
   * WHY BOTH TERMS. The line is the quantisation -- `wrapCount` rounds
   * every paragraph up, so nothing finer than a line is meaningful. The
   * scaled term is the width assumption: `AVERAGE_ADVANCE_EM` is 0.5 and
   * 0.45 is a realistic alternative for the same font, so a paragraph's
   * measured advance carries about 10% of slop, and that slop grows with
   * the amount of text the edit added. An earlier version used the line
   * alone and the re-review of ticket 580cff3 broke it in one try: a
   * 300 -> 442-character paragraph in a 220x136pt box read `overflows`
   * 15.8pt over with `borderline: false` at 0.5em, and `fits` at 0.45em.
   * One line was not enough to cover that; one line plus 10% of the delta
   * is.
   *
   * IT IS STILL A FLOOR, NOT A BOUND, AND NOBODY SHOULD TREAT IT AS ONE.
   * There is no proof here -- no font metrics, no renderer, and the 10%
   * is one measured excursion of one constant, not an error analysis. A
   * `borderline: false` means "not near the boundary by the two kinds of
   * error we can name", which is weaker than "right". A consumer should
   * read a true as "this may not fit" and must never turn a false into
   * "this will not fit".
   *
   * False for `grows_to_fit` and `unknown`, where there is no boundary.
   */
  borderline: boolean;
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
    line: spacing.line ?? { rule: "auto", multiple: 1 },
  };
}

/**
 * Read word/styles.xml into everything a measurement needs from it.
 *
 * ONE LEVEL WOULD NOT HAVE BEEN ENOUGH. `ListParagraph` is
 * `w:basedOn="Normal"`, and a template's own list style is routinely
 * based on `ListParagraph` in turn, so a one-level lookup finds the
 * indent on a Word-generated file and misses it on a real template. The
 * chain is followed to `MAX_STYLE_CHAIN`, nearer wins, and the result is
 * cached per style id so a document with fifty bullets resolves the chain
 * once.
 */
export function readLayoutModel(stylesXml: string | null): DocxLayoutModel {
  if (stylesXml === null) return EMPTY_LAYOUT_MODEL;
  const defaults = readLayoutDefaults(stylesXml);

  /** Raw `<w:style>` bodies by id, before any chain is followed. */
  const raw = new Map<string, { body: string; basedOn: string | null }>();
  /** The id of the `w:default="1"` paragraph style, if the part has one. */
  let defaultId: string | null = null;
  for (const match of stylesXml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    // `w:type="paragraph"` is the default when the attribute is absent,
    // and a character or table style cannot be named by `w:pStyle`
    // anyway, so an id collision between the two kinds is not possible.
    const type = /\bw:type="(\w+)"/.exec(attrs)?.[1] ?? "paragraph";
    if (type !== "paragraph") continue;
    const id = /\bw:styleId="([^"]*)"/.exec(attrs)?.[1];
    if (id === undefined) continue;
    // `w:default="1"` marks the style Word applies to a paragraph that
    // names none. At most one paragraph style carries it; if a malformed
    // part carries several, the first wins, which is as good an answer as
    // any and better than throwing over a file we did not write.
    if (defaultId === null && /\bw:default="(?:1|true)"/.test(attrs)) defaultId = id;
    raw.set(id, { body, basedOn: /<w:basedOn w:val="([^"]*)"\s*\/?>/.exec(body)?.[1] ?? null });
  }

  const resolved = new Map<string, DocxParagraphStyle>();
  for (const id of raw.keys()) {
    resolved.set(id, resolveStyleChain(id, raw));
  }
  return {
    defaults,
    styles: resolved,
    defaultStyle: defaultId === null ? undefined : resolved.get(defaultId),
  };
}

function resolveStyleChain(
  startId: string,
  raw: ReadonlyMap<string, { body: string; basedOn: string | null }>,
): DocxParagraphStyle {
  const merged: DocxParagraphStyle = {
    fontHalfPoints: null,
    spaceBeforeTwips: null,
    spaceAfterTwips: null,
    line: null,
    indentLeftTwips: null,
    indentRightTwips: null,
    indentFirstLineTwips: null,
    contextualSpacing: null,
  };
  const seen = new Set<string>();
  let id: string | null = startId;
  for (let depth = 0; id !== null && depth < MAX_STYLE_CHAIN; depth++) {
    if (seen.has(id)) break;
    seen.add(id);
    const entry: { body: string; basedOn: string | null } | undefined = raw.get(id);
    if (entry === undefined) break;
    // NEARER WINS: only fill a field the nearer style left unset, so the
    // walk outward never overwrites something already decided.
    const level = readStyleProperties(entry.body);
    for (const key of Object.keys(merged) as (keyof DocxParagraphStyle)[]) {
      if (merged[key] === null && level[key] !== null) {
        // biome-ignore lint/suspicious/noExplicitAny: a key-wise merge of one homogeneous shape; the keyof above is the type safety.
        (merged as any)[key] = level[key];
      }
    }
    id = entry.basedOn;
  }
  return merged;
}

/** One style's own contribution, before its `w:basedOn` is consulted. */
function readStyleProperties(body: string): DocxParagraphStyle {
  // A style's `<w:pPr>` and its `<w:rPr>` are siblings, and the `<w:rPr>`
  // is where a paragraph style's font size lives (Heading1's 12pt in
  // fixture 4 is `<w:rPr><w:sz w:val="24"/></w:rPr>`).
  const pPr = /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(body)?.[1] ?? "";
  const rPr = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(body)?.[1] ?? "";
  const spacing = readSpacing(pPr);
  const indent = readIndent(pPr);
  return {
    fontHalfPoints: readHalfPoints(rPr),
    spaceBeforeTwips: spacing.beforeTwips,
    spaceAfterTwips: spacing.afterTwips,
    line: spacing.line,
    indentLeftTwips: indent.leftTwips,
    indentRightTwips: indent.rightTwips,
    indentFirstLineTwips: indent.firstLineTwips,
    contextualSpacing: /<w:contextualSpacing(?:\s[^>]*)?\/?>/.test(pPr)
      ? !/<w:contextualSpacing[^>]*w:val="(?:0|false)"/.test(pPr)
      : null,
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
        // VML keeps its insets on the text box, not on the shape -- AND
        // this is where Word actually writes fit-to-text:
        // `<v:textbox style="mso-fit-shape-to-text:t">`, not in the
        // enclosing `v:shape`'s own `style=`. Reading only the shape (as
        // this did until review) made a real Word fallback twin with
        // fit-to-text report `"unspecified"`. Both places are read now,
        // because either is expressible and neither costs anything.
        const shape = shapes[shapes.length - 1];
        if (shape !== undefined && shape.kind === "vml" && tag.kind !== "close") {
          shape.insets = readVmlInsets(tag.attrs);
          if (hasVmlFitToText(/\bstyle="([^"]*)"/.exec(tag.attrs)?.[1] ?? "")) {
            shape.vmlFitToText = true;
          }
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
          shape.vertOverflow = readVertOverflow(tag.attrs);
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
              vertOverflow: "overflow",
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
  model: DocxLayoutModel,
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
    tallestLinePt: 0,
    paragraphIndexes: [],
  }));

  // GROUPED BY BOX FIRST, measured second, because `w:contextualSpacing`
  // needs to know what sits either side of a paragraph and the walk hands
  // them over in document order across the whole part. Grouping is also
  // what makes "either side" mean "inside the same box", which is the
  // right reading: a paragraph outside the box is not its neighbour for
  // spacing purposes any more than it is for wrapping.
  const members = new Map<number, DocxWalkParagraph[]>();
  for (const paragraph of [...walk.paragraphs, ...walk.fallbackParagraphs]) {
    const index = innermostBoxFor(boxes, paragraph.elementStart);
    if (index === null) continue;
    const list = members.get(index);
    if (list === undefined) members.set(index, [paragraph]);
    else list.push(paragraph);
  }

  for (const [index, paragraphs] of members) {
    const box = boxes[index];
    const fill = fills[index];
    if (box === undefined || fill === undefined) continue;
    // Document order within the box, which the two source lists do not
    // preserve between them (the fallback copies come after every counted
    // paragraph) even though each is ordered on its own.
    paragraphs.sort((a, b) => a.elementStart - b.elementStart);
    // THROUGH `paragraphStyleId`, WHICH CUTS AT `<w:pPrChange>`, exactly as
    // the paragraph's own read does. Reading the raw `pPrXml` here instead
    // let a NEIGHBOUR whose only `w:pStyle` sits inside a tracked
    // properties change leak that deleted style into the comparison and
    // suppress spacing that Word renders: measured at 33pt against 43pt.
    // One cut, used by both, or the two disagree about what a paragraph's
    // style is.
    const styleIds = paragraphs.map((paragraph) => paragraphStyleId(paragraph.pPrXml));
    for (let i = 0; i < paragraphs.length; i++) {
      const paragraph = paragraphs[i];
      if (paragraph === undefined) continue;
      const estimate = estimateParagraphFill(paragraph, box.innerWidthPt, model, {
        previous: i === 0 ? null : { styleId: styleIds[i - 1] ?? null },
        next: i === paragraphs.length - 1 ? null : { styleId: styleIds[i + 1] ?? null },
      });
      fill.lines += estimate.lines;
      fill.contentHeightPt += estimate.heightPt;
      fill.tallestLinePt = Math.max(fill.tallestLinePt, estimate.lineHeightPt);
      if (paragraph.paragraphIndex >= 0) fill.paragraphIndexes.push(paragraph.paragraphIndex);
    }
  }

  for (const fill of fills) {
    fill.contentHeightPt = roundTenth(fill.contentHeightPt);
    fill.tallestLinePt = roundTenth(fill.tallestLinePt);
  }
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
      borderline: isBorderline(verdict, innerHeightPt, then, now),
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

/** One paragraph's estimated contribution to the box it sits in. */
export interface ParagraphFill {
  lines: number;
  /** One line of this paragraph, which is what "about one line" means. */
  lineHeightPt: number;
  heightPt: number;
}

/**
 * What sits either side of a paragraph, which is all
 * `w:contextualSpacing` needs to know -- it suppresses space only BETWEEN
 * paragraphs of the SAME style, so an isolated paragraph keeps its
 * spacing whatever it declares.
 *
 * TWO DIFFERENT ABSENCES, AND CONFLATING THEM WAS A BUG. "There is no
 * paragraph on that side" and "there is one and it names no style" are
 * not the same thing, and a single nullable string cannot tell them
 * apart: with `previousStyleId: null` meaning "no sibling", a
 * `pStyle`-less paragraph compared `null === null`, matched itself
 * against nothing, and had its spacing suppressed at the edge of the box.
 * Measured by the re-review of ticket 580cff3: a lone paragraph with
 * `<w:spacing w:before="240" w:after="240"/><w:contextualSpacing/>`
 * measured 11.5pt where it should be 35.5pt -- both gaps wrongly
 * suppressed, and the doc comment here asserted the opposite of what the
 * code did.
 *
 * So the outer null means NO SIBLING, and `{ styleId: null }` means a
 * sibling with no `w:pStyle`. Two bare paragraphs side by side DO match
 * each other -- both are the default paragraph style, and Word suppresses
 * between them -- which only the nested shape can express.
 */
export interface ParagraphNeighbours {
  previous: { styleId: string | null } | null;
  next: { styleId: string | null } | null;
}

/** The default: an isolated paragraph, which suppresses nothing. */
const NO_NEIGHBOURS: ParagraphNeighbours = { previous: null, next: null };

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
  model: DocxLayoutModel,
  neighbours: ParagraphNeighbours = NO_NEIGHBOURS,
): ParagraphFill {
  const defaults = model.defaults;
  // THE PARAGRAPH'S OWN `<w:pPr>`, CUT AT `<w:pPrChange>`. A tracked
  // properties change carries a NESTED `<w:pPr>` holding what the
  // properties USED to be, and every regex below takes its first match --
  // so without this cut a paragraph whose live properties are silent
  // would be measured with the values someone deleted.
  const pPrXml = livePPr(paragraph.pPrXml);
  const styleId = paragraphStyleId(paragraph.pPrXml);
  // NO `w:pStyle` IS NOT "NO STYLE". Word applies the document's default
  // paragraph style -- the one with `w:default="1"` -- to every paragraph
  // that does not name one, so a bare paragraph and a paragraph that
  // explicitly says `<w:pStyle w:val="Normal"/>` render identically.
  // Treating the bare one as having no style at all measured the two at
  // 20.4pt and 11.5pt (re-review of ticket 580cff3). Every document this
  // project holds happens to have an empty `Normal`, so nothing we own
  // showed it -- which is not a reason for the module to be wrong.
  const style =
    styleId === null ? model.defaultStyle : (model.styles.get(styleId) ?? model.defaultStyle);

  const spacing = readSpacing(pPrXml);
  const indent = readIndent(pPrXml);
  const beforeTwips = spacing.beforeTwips ?? style?.spaceBeforeTwips ?? defaults.spaceBeforeTwips;
  const afterTwips = spacing.afterTwips ?? style?.spaceAfterTwips ?? defaults.spaceAfterTwips;

  // `w:contextualSpacing` is "don't add space BETWEEN paragraphs of the
  // same style", so it needs the neighbours and suppresses only the side
  // that faces one. Word's own `ListParagraph` carries it, which is why a
  // bulleted list in a text box is not 6pt-per-bullet taller than it looks.
  const contextual = readContextualSpacing(pPrXml) ?? style?.contextualSpacing ?? false;
  const sameStyle = (sibling: { styleId: string | null } | null): boolean =>
    sibling !== null && sibling.styleId === styleId;
  const beforePt =
    (contextual && sameStyle(neighbours.previous) ? 0 : beforeTwips) / TWIPS_PER_POINT;
  const afterPt = (contextual && sameStyle(neighbours.next) ? 0 : afterTwips) / TWIPS_PER_POINT;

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
  const inheritedHalfPoints = style?.fontHalfPoints ?? defaults.fontHalfPoints;
  for (const piece of paragraph.pieces) {
    const fontPt = (readHalfPoints(piece.run?.rPr ?? "") ?? inheritedHalfPoints) / 2;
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

  // AN EMPTY PARAGRAPH STILL OCCUPIES A LINE, and its height comes from
  // the PARAGRAPH MARK's own `w:rPr` -- `<w:pPr><w:rPr><w:sz w:val="4"/>`
  // is how a template writes a 2pt spacer, and measuring that at the 11pt
  // document default overstates it by more than five times.
  const lineFontPt =
    maxFontPt ?? (readHalfPoints(paragraphMarkRPr(pPrXml)) ?? inheritedHalfPoints) / 2;
  // NEAREST SOURCE THAT DECLARES `w:line` WINS, rule and value together.
  const line = spacing.line ?? style?.line ?? defaults.line;
  const lineHeightPt =
    line.rule === "exact" ? line.heightPt : lineFontPt * SINGLE_LINE_BOX_EM * line.multiple;

  // INDENTS NARROW THE LINE, and `w:firstLine`/`w:hanging` narrow only the
  // first one -- a hanging indent makes line 1 WIDER than the rest, which
  // is why the two widths are tracked separately rather than averaged.
  const leftPt = (indent.leftTwips ?? style?.indentLeftTwips ?? 0) / TWIPS_PER_POINT;
  const rightPt = (indent.rightTwips ?? style?.indentRightTwips ?? 0) / TWIPS_PER_POINT;
  const firstPt = (indent.firstLineTwips ?? style?.indentFirstLineTwips ?? 0) / TWIPS_PER_POINT;
  const bodyWidthPt = innerWidthPt === null ? null : innerWidthPt - leftPt - rightPt;
  const firstWidthPt = bodyWidthPt === null ? null : bodyWidthPt - firstPt;

  let lines = 0;
  for (const advance of segments) {
    lines += wrapCount(advance, firstWidthPt, bodyWidthPt);
  }

  return { lines, lineHeightPt, heightPt: beforePt + lines * lineHeightPt + afterPt };
}

/**
 * How many lines an advance of `advancePt` takes when the first line is
 * `firstWidthPt` wide and every line after it is `bodyWidthPt`.
 *
 * A null or non-positive width means there is nothing to wrap against --
 * a shape with no declared size, or an indent wider than the box -- and
 * the honest answer there is one line rather than a guessed one or a
 * division by zero.
 */
function wrapCount(
  advancePt: number,
  firstWidthPt: number | null,
  bodyWidthPt: number | null,
): number {
  if (firstWidthPt === null || bodyWidthPt === null) return 1;
  if (firstWidthPt <= 0 || bodyWidthPt <= 0) return 1;
  if (advancePt <= firstWidthPt) return 1;
  return 1 + Math.ceil((advancePt - firstWidthPt) / bodyWidthPt);
}

/**
 * A paragraph's `w:pStyle`, read from its LIVE properties only.
 *
 * Shared by estimateParagraphFill and by measureTextBoxFill's neighbour
 * scan so the two cannot disagree -- they did, and the neighbour scan was
 * the one reading values a tracked change had deleted.
 */
function paragraphStyleId(pPrXml: string | null): string | null {
  return /<w:pStyle w:val="([^"]*)"\s*\/?>/.exec(livePPr(pPrXml))?.[1] ?? null;
}

/**
 * The paragraph's LIVE properties: everything before `<w:pPrChange>`.
 * See estimateParagraphFill's use of it for why the cut is needed.
 */
function livePPr(pPrXml: string | null): string {
  if (pPrXml === null) return "";
  const change = pPrXml.indexOf("<w:pPrChange");
  return change === -1 ? pPrXml : pPrXml.slice(0, change);
}

/**
 * The PARAGRAPH MARK's run properties -- `<w:pPr><w:rPr>...</w:rPr>` --
 * which is a different thing from any run's `<w:rPr>` and is the only
 * thing that sizes a paragraph with no runs in it at all.
 */
function paragraphMarkRPr(pPrXml: string): string {
  return /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(pPrXml)?.[1] ?? "";
}

/** `<w:ind>` in twips. `w:start`/`w:end` are the strict-namespace spellings. */
function readIndent(xml: string): {
  leftTwips: number | null;
  rightTwips: number | null;
  firstLineTwips: number | null;
} {
  const tag = /<w:ind\b[^>]*\/?>/.exec(xml)?.[0] ?? "";
  const read = (...names: string[]): number | null => {
    for (const name of names) {
      const raw = new RegExp(`\\bw:${name}="(-?\\d+)"`).exec(tag)?.[1];
      if (raw !== undefined) return Number(raw);
    }
    return null;
  };
  const firstLine = read("firstLine");
  const hanging = read("hanging");
  return {
    leftTwips: read("left", "start"),
    rightTwips: read("right", "end"),
    // A hanging indent pulls the FIRST line left, i.e. gives it more
    // width, so it is the negative of a first-line indent. Word ignores
    // `w:firstLine` when `w:hanging` is present, and so does this.
    firstLineTwips: hanging !== null ? -hanging : firstLine,
  };
}

/** `<w:contextualSpacing/>`, with its `w:val="0"` off-switch honoured. */
function readContextualSpacing(xml: string): boolean | null {
  const tag = /<w:contextualSpacing\b[^>]*\/?>/.exec(xml)?.[0];
  if (tag === undefined) return null;
  return !/w:val="(?:0|false)"/.test(tag);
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
  vertOverflow?: TextBoxVertOverflow | null;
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
  // Absent means the schema default, which is "overflow" -- NOT "clip".
  box.vertOverflow = shape?.vertOverflow ?? "overflow";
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

/**
 * Is this verdict close enough to the boundary to be unsafe to state
 * flatly? See `TextBoxFitChange.borderline` for the two error terms and
 * for why this is a floor rather than a bound.
 */
function isBorderline(
  verdict: TextBoxFitVerdict,
  innerHeightPt: number | null,
  before: TextBoxFill,
  after: TextBoxFill,
): boolean {
  if (verdict === "grows_to_fit" || verdict === "unknown") return false;
  if (innerHeightPt === null) return false;
  const quantisation = Math.max(before.tallestLinePt, after.tallestLinePt);
  if (quantisation <= 0) return false;
  const movedPt = Math.abs(after.contentHeightPt - before.contentHeightPt);
  const tolerancePt = quantisation + ADVANCE_UNCERTAINTY * movedPt;
  return Math.abs(after.contentHeightPt - innerHeightPt) < tolerancePt;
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

function readVertOverflow(attrs: string): TextBoxVertOverflow {
  const raw = /\bvertOverflow="(\w+)"/.exec(attrs)?.[1];
  return raw === "clip" || raw === "ellipsis" ? raw : "overflow";
}

/** VML's spelling of `<a:spAutoFit/>`, wherever the style string came from. */
function hasVmlFitToText(style: string): boolean {
  return /(^|;)\s*mso-fit-shape-to-text\s*:\s*t\b/.test(style);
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
    vmlFitToText: hasVmlFitToText(style),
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
  line: DocxLineSpacing | null;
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
    // ONE ANSWER, decided by this `<w:spacing>` and nothing else. See
    // DocxLineSpacing for why the pair cannot be split into two fields.
    line:
      line === null
        ? null
        : rule === "auto"
          ? { rule: "auto", multiple: line / AUTO_LINE_BASE_TWIPS }
          : // `exact` and `atLeast` both give the height directly;
            // `atLeast` is treated as exact, which under-estimates a line
            // whose own font is taller than the floor.
            { rule: "exact", heightPt: line / TWIPS_PER_POINT },
  };
}

function addAdvance(segments: number[], advancePt: number): void {
  const last = segments.length - 1;
  segments[last] = (segments[last] ?? 0) + advancePt;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}
