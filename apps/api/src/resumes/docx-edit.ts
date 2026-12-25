import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  type DocxLayoutModel,
  type TextBoxFitChange,
  compareTextBoxFill,
  measureTextBoxFill,
  readLayoutModel,
} from "./docx-geometry.js";
import {
  type AnchorPPrMutation,
  type DonorAdjustment,
  buildInsertedParagraph,
  planInsertion,
  stripClonedPPr,
} from "./docx-insert.js";
import {
  DOCUMENT_XML_PART,
  type DocxContentHazardReason,
  type DocxExtractionFailure,
  type DocxTextPiece,
  type DocxWalk,
  type DocxWalkParagraph,
  MAX_DOCUMENT_XML_INFLATED_BYTES,
  detectDocxContentHazard,
  escapeXmlText,
  looksLikeDocxZip,
  walkDocxParagraphs,
} from "./docx-text.js";
import type { TailoringInsertSuggestion, TailoringReplaceSuggestion } from "./tailoring.js";

/**
 * The writer half of the tailoring round trip (ticket 97f8a46): approved
 * suggestions in, the user's own .docx back out with those paragraphs
 * rewritten and everything else untouched.
 *
 * WHY BYTE SPLICING AND NOT AN XML LIBRARY. Productionised from spike
 * 7506927, whose central finding this module exists to honour: parsing
 * word/document.xml into a DOM and reserializing it is itself a formatting
 * risk, because namespace prefixes, attribute order, self-closing style and
 * whitespace are all things Word wrote on purpose. Splicing bytes into the
 * original string is why the ONLY part of the package this changes is
 * word/document.xml -- styles, theme, numbering, settings, relationships,
 * fonts and media are copied through byte-identical. That was verified
 * structurally on five synthetic layouts (spike 7506927), on three real
 * documents including a stranger's (ticket 6732623 -- 20 outputs, zero
 * invalid files, zero parts changed other than document.xml), and visually
 * by Nicole opening the output in Word on her Mac ("the formatting was
 * preserved in these resumes").
 *
 * WHY RUN SPLITTING MAKES THIS HARDER THAN A STRING REPLACE. Word splits one
 * visible sentence across an arbitrary number of `<w:r>` runs, driven by
 * editing history and spellcheck state rather than by anything semantic, and
 * a split can land mid-word. Spike 7506927 measured 32% of genuine-Word
 * paragraphs split across more than one run and 14% spanning runs with
 * differing `w:rPr`; ticket 6732623 measured 3 of 4 substituted bullets
 * spanning two differently-formatted runs on a real resume. So a
 * replacement has to be mapped back onto the specific `<w:t>` elements the
 * replaced span overlaps -- which is what src/resumes/docx-text.ts's shared
 * walk records the byte offsets for.
 *
 * HOW INTRA-SENTENCE FORMATTING SURVIVES, AND WHEN IT CANNOT (ticket
 * 3047791). A rewritten paragraph used to come back flattened to one
 * formatting -- a bold mid-sentence phrase, an italic label or a hyperlink
 * inside the rewritten span was lost. Two mechanisms now keep it, and they
 * compose:
 *
 *   1. AFFIX TRIMMING (narrowToChangedSpan, below) shrinks the rewritten
 *      span to the part that actually changed, so a differently formatted
 *      LEAD-IN or TRAILING fragment that the replacement leaves alone falls
 *      outside the span and is never touched at all.
 *   2. VERBATIM SPAN PRESERVATION (planPreservedSplices, below) handles what
 *      trimming cannot reach: a differently formatted fragment in the
 *      INTERIOR of the changed span. Where the replacement still contains
 *      the original's differently formatted substrings verbatim and in
 *      order, the replacement is split across the paragraph's existing runs
 *      -- the preserved fragments keep their own `<w:r>` and their own
 *      `w:rPr` with their bytes untouched, and only the runs carrying the
 *      editable formatting are rewritten.
 *
 * Measured population, ticket 3047791, on the three real documents in
 * docx-samples/real: 26 of 99 bullet paragraphs span more than one
 * formatting, but they are concentrated -- 23 of 30 on one document, 2 of 20
 * and 1 of 49 on the other two. On the concentrated one the shapes split 11
 * interior / 6 lead-in / 6 trailing, so trimming alone reaches about half
 * and mechanism 2 is what reaches the rest.
 *
 * WHAT REMAINS OUT OF REACH, stated because it is a product constraint
 * rather than a bug: if the model REWORDS text that was itself bold, there
 * is no mapping from the new words back to the old formatting, and nothing
 * here invents one. Preservation then does not apply, the module falls back
 * to the old single-formatting behaviour, and the application says so
 * (`formattingLostInsideSpan`) rather than pretending otherwise.
 *
 * WHAT USED TO BE THE INVARIANT, AND WHAT REPLACED IT (ticket 63dc09e).
 * This module's rule was once "NO EDIT MAY ADD OR REMOVE A PARAGRAPH", and
 * substitution still honours it exactly: a replace writes only `<w:t>`
 * elements inside runs that already exist, its text is XML-ESCAPED so a
 * `replacementText` literally containing `</w:t></w:p><w:p>` becomes visible
 * characters rather than markup, and its line breaks are flattened to spaces
 * (sanitiseWrittenText) so an embedded newline cannot read back as two
 * paragraphs downstream either.
 *
 * INSERTION ADDS ONE, deliberately and under a decision (Nicole,
 * 2026-12-23: "if the tailoring is going to pull its weight, we have to
 * allow insertion"), so the invariant is now the thing that invariant was
 * protecting: EVERY ANCHOR IS RESOLVED AGAINST THE PRISTINE WALK BEFORE ANY
 * SPLICE IS APPLIED, and nothing here ever re-walks a partially edited part.
 * That is what keeps a set of changes independent of one another, which is
 * the property the feature actually rests on -- the user approves each
 * change on its own and any subset may be applied, so no change may depend
 * on another having been applied first. Spike 0641e62 recorded the failure
 * mode of getting this wrong: re-parsing between insertions and reusing the
 * original handle numbers put three of four insertions in the wrong place,
 * in a file that opened perfectly.
 *
 * It is CHECKED rather than argued, exactly as the old one was: after
 * splicing, the part is re-walked and the paragraph count compared against
 * the count before PLUS the number of paragraphs this call set out to
 * insert. A mismatch throws, because it would mean every other anchor in the
 * set is now wrong and the right thing to do with that file is nothing at
 * all. An approved set with no insertions in it therefore gets exactly the
 * check it got before this ticket.
 *
 * WHY THE NEW `<w:p>` IS CLONED RATHER THAN SYNTHESISED, and why only
 * `w:sectPr` and `w:pPrChange` are stripped from the clone, lives in
 * src/resumes/docx-insert.ts's header -- it is a fact about ECMA-376's
 * `CT_PPrBase` child order, which Word rejects a document for getting wrong,
 * and it is the reason insertion is a port of a measured spike rather than a
 * few lines of string concatenation.
 */

/**
 * An approved REPLACEMENT: the anchor's whole paragraph text becomes
 * `replacementText`.
 *
 * Deliberately a `Pick` of the engine's own suggestion type rather than a
 * parallel shape: a change to the engine's anchor is then a compile error
 * here, not a silent run-time mismatch. `actualAnchor`, never
 * `requestedAnchor` -- the requested one carries the model's index and the
 * model's quotation of the text, both of which may be wrong; the actual one
 * is this app's own snapshot.
 */
export type ApprovedTailoringReplacement = Pick<
  TailoringReplaceSuggestion,
  "actualAnchor" | "replacementText"
>;

/**
 * An approved INSERTION (ticket 63dc09e): a NEW paragraph carrying
 * `insertedText` goes in immediately after the anchor, and THE ANCHOR'S OWN
 * TEXT IS NOT TOUCHED. The anchor still has to say what it expects, for
 * exactly the reason a replacement's does -- "insert after paragraph 7" is
 * just as capable of landing in the wrong place as "rewrite paragraph 7".
 */
export type ApprovedTailoringInsertion = Pick<
  TailoringInsertSuggestion,
  "actualAnchor" | "insertedText"
>;

/**
 * One approved change, as the approval UI hands it back.
 *
 * THE DISCRIMINATOR IS THE TEXT FIELD, NOT AN `operation` STRING, and that
 * is a safety decision rather than a style one. An `operation` field can be
 * absent -- from an older client, a hand-rolled request, a mapping function
 * that forgot it -- and whatever an absent operation defaults to, one of the
 * two outcomes is DESTRUCTIVE: a defaulted "replace" turns a request to ADD
 * a bullet into a request to OVERWRITE the paragraph the user wanted it
 * after. A missing text field cannot default to anything; it is a compile
 * error in TypeScript and a named refusal at run time. The engine, the route
 * and the stored row all still carry an explicit `operation`, because a
 * human reading a record needs to see what was done -- but nothing here
 * decides what to WRITE from a string.
 */
export type ApprovedTailoringChange = ApprovedTailoringReplacement | ApprovedTailoringInsertion;

/** Which of the two an approved change is. See ApprovedTailoringChange. */
function isInsertion(change: ApprovedTailoringChange): change is ApprovedTailoringInsertion {
  return "insertedText" in change;
}

/**
 * Why one approved change could not be written. Fixed codes, safe to log,
 * same posture as TailoringRefusalReason.
 *
 * A refusal here is never silent and never a guess: the suggestion is
 * reported back unapplied and the rest of the set still goes in, which is
 * only safe because no edit changes any other paragraph's index.
 */
export type DocxEditRefusalReason =
  /** The anchor names a part this module does not write. See convention (e). */
  | "unknown_part"
  /** No paragraph has that index in this document -- a stale handle. */
  | "no_such_paragraph"
  /**
   * A paragraph IS there but does not say what the anchor expects. THE
   * CENTRAL SAFETY CHECK: spike 7506927's finding 4(c) was a job heading
   * rewritten that nobody approved, in a file that opened perfectly, because
   * the engine searched for text; ticket 6732623 then found that addressing
   * purely by index turns a stale handle into a SILENT WRONG EDIT. Index and
   * text together make a stale handle fail loudly, and this is that failure.
   */
  | "text_mismatch"
  /** An earlier change in the same set already rewrote that paragraph. */
  | "duplicate_anchor"
  /** The replacement is empty, which would delete the paragraph's text. */
  | "empty_replacement"
  /** An insertion with nothing in it, which would add a blank paragraph. */
  | "empty_insertion"
  /**
   * INSERTION ONLY: the anchor's paragraph mark carries a `<w:sectPr>`, so
   * it is the last paragraph of a section and anything spliced in after it
   * lands in the NEXT section -- under that section's column count, page
   * size and margins (spike 0641e62).
   *
   * THE ENGINE IS SUPPOSED TO HAVE MOVED THE ANCHOR ALREADY, one paragraph
   * earlier, and flagged the suggestion `relocated` -- Nicole ruled that
   * remedy acceptable after opening the result on her own resume in Word
   * (ccec216 Q2), so this engine deliberately never learned to insert BEFORE
   * a section-ending paragraph instead. Reaching this refusal means the
   * anchor arrived here unmoved: a client that built its own request, or a
   * resume replaced between approving and generating. Refused rather than
   * nudged, because moving an approved change at WRITE time is the one thing
   * Nicole's "never moved silently" rule forbids -- by then nobody is
   * looking at a review card.
   */
  | "anchor_ends_section"
  /**
   * The span to rewrite crosses a `<w:tab/>`, `<w:br/>` or `<w:cr/>`.
   * Splicing over one destroys a layout character the user never approved
   * changing -- a tabbed "Role<tab>2020-2024" line would lose its tab stop
   * and collapse. Refused rather than guessed.
   */
  | "crosses_layout_atom"
  /** The paragraph's visible text comes from no `<w:t>` element at all. */
  | "no_text_element"
  /**
   * A text box's mc:Fallback twin could not be rewritten the same way.
   * Refused WHOLE rather than applied to one copy: Word 2010+ renders the
   * mc:Choice branch, but older Word, several third-party readers and some
   * ATS text extractors read the Fallback copy, so a half-applied edit is a
   * document that disagrees with itself about what it says (spike 7506927
   * finding 4(a)).
   */
  | "twin_unsyncable";

export interface DocxEditRefusal {
  reason: DocxEditRefusalReason;
  part: string;
  paragraphIndex: number;
}

/** One change that WAS written, with what it cost. */
export interface DocxEditApplication {
  part: string;
  /**
   * The ANCHOR's index. For a replacement that is the paragraph rewritten;
   * for an insertion it is the paragraph the new one went in AFTER, which is
   * the only index that exists in the document the anchors were resolved
   * against -- the new paragraph's own index does not exist until the splice
   * lands, and every index after it has shifted by then.
   */
  paragraphIndex: number;
  /** Which kind of edit this was. */
  operation: "replace" | "insert_after";
  /**
   * INSERTION ONLY (null for a replacement): whose `<w:pPr>` the new
   * paragraph's formatting was cloned from, in words. Reported rather than
   * assumed because picking the wrong donor is invisible in the XML and very
   * visible in Word -- it is the whole of ticket 8d85c3d.
   */
  donorSource: string | null;
  /** INSERTION ONLY: properties adjusted on the cloned shape, and why. */
  donorAdjustments: DonorAdjustment[];
  /**
   * INSERTION ONLY: the edit made to the ANCHOR's own `<w:pPr>` because it
   * stopped being its list's last item, with the value needed to put it
   * back. Null when no such edit was needed.
   *
   * REPORTED, NOT JUST DONE. The first attempt at ticket 8d85c3d recorded
   * this mutation only as English in a log, which meant a user who approved
   * an insertion and then deleted the new bullet in Word could never get the
   * demoted paragraph's separator back: nothing anywhere held the original
   * value.
   */
  anchorPPrMutation: AnchorPPrMutation | null;
  /**
   * How many `<w:r>` runs the rewritten span touched. Zero for an insertion,
   * which rewrites no span at all -- as are `distinctRunFormats`,
   * `preservedFormattedSpans` and `formattingLostInsideSpan` below, for the
   * same reason. `twinCopiesUpdated` and `lineBreaksFlattened` are real for
   * both.
   */
  runsSpanned: number;
  /** How many DISTINCT `w:rPr` those runs carried (normalised). */
  distinctRunFormats: number;
  /**
   * Differently formatted fragments inside the rewritten span that were
   * carried through VERBATIM, keeping their own run and their own `w:rPr`
   * (ticket 3047791). Zero when the span was all one formatting, and zero
   * when preservation could not be aligned.
   */
  preservedFormattedSpans: number;
  /**
   * True when the rewritten span crossed more than one formatting -- a
   * different `w:rPr` OR a `<w:hyperlink>` boundary -- AND preservation
   * could not be aligned, so intra-sentence formatting inside the span is
   * gone. The paragraph's own formatting is unaffected.
   *
   * NOT simply `distinctRunFormats > 1`: a span can cross a hyperlink
   * boundary between two runs whose `w:rPr` are identical (the link lives on
   * the enclosing `<w:hyperlink>`, not on the run), which that count cannot
   * see, and a span that crossed three formattings and kept all of them is
   * no loss at all.
   */
  formattingLostInsideSpan: boolean;
  /**
   * New text was WRITTEN into a run inside `<w:hyperlink>`, so those words
   * are now part of the link. False when the span merely contained a link
   * that preservation or affix trimming kept out of the rewrite.
   */
  intoHyperlink: boolean;
  /** mc:Fallback copies of a text box updated alongside the visible one. */
  twinCopiesUpdated: number;
  /** Line breaks flattened out of the replacement (see the invariant, 3). */
  lineBreaksFlattened: number;
}

export interface DocxEditOutcome {
  /**
   * The new file. The ORIGINAL buffer when nothing applied -- approving
   * nothing, or having every change refused, is a no-op rather than a
   * gratuitous repackage. `null` only when the input could not be read at
   * all, in which case `failure` says why.
   */
  bytes: Buffer | null;
  applied: DocxEditApplication[];
  refused: DocxEditRefusal[];
  /**
   * `DocxContentHazardReason` ("tracked_changes" | "content_control") is
   * ticket 5a9f908: the package read fine, but the document carries a
   * construct this engine refuses to edit at all, checked BEFORE the walk
   * -- see applyApprovedTailoring's own comment for why this is the EDIT
   * boundary the ticket requires regardless of whatever an upload-time
   * check also does.
   */
  failure: DocxExtractionFailure | DocxContentHazardReason | null;
  /**
   * WHETHER THE TEXT STILL FITS THE TEXT BOXES IT WENT INTO (ticket
   * 580cff3), one entry per text box this edit changed the contents of.
   *
   * THIS IS A REPORT, NOT A REMEDY. Nothing here resizes a shape: a box
   * that was going to come back squished still comes back squished, and
   * the only thing that changes is that the caller can say so before the
   * user commits. A caller that renders `overflows` as if the engine had
   * handled it is lying to the user -- see src/resumes/docx-geometry.ts's
   * header for the decision and for what would change it.
   *
   * AND IT IS AN ESTIMATE. READ `borderline` BEFORE PUTTING A VERDICT IN
   * FRONT OF ANYONE. It is true when the content height lands nearer the
   * box's inner height than
   *
   *     max(tallestLinePt before, tallestLinePt after)
   *       + 0.1 * |contentHeightAfterPt - contentHeightBeforePt|
   *
   * -- a whole line for the `ceil` every paragraph's wrap is rounded up
   * by, plus a tenth of however far this edit moved the content, because
   * the width assumption (`AVERAGE_ADVANCE_EM`, 0.5, against a realistic
   * 0.45 for the same font) carries about 10% of slop and that slop grows
   * with the amount of text added. A `borderline: true` means "this may
   * not fit"; it never licenses "this will not fit".
   *
   * `borderline: false` IS A FLOOR, NOT A BOUND, AND MUST NOT BE READ AS
   * "RIGHT". There is no proof behind it: no font metrics, no renderer,
   * and the 10% is one measured excursion of one constant rather than an
   * error analysis. It means only "not near the boundary by the two kinds
   * of error we can name". Both kinds have already been demonstrated to
   * flip a verdict -- see src/resumes/docx-geometry.ts's header, point
   * (b), for the 0.5 -> 0.45 case, and `TextBoxFitChange.borderline` for
   * the longer one that defeated an earlier one-line-only threshold.
   *
   * EMPTY IS THE NORMAL CASE, and cheaply so: the walk already knows
   * whether any paragraph sits in a text box, so a document without one
   * (which is all three real resumes in docx-samples/real) costs no extra
   * scan at all. Empty also when nothing applied.
   */
  textBoxFit: TextBoxFitChange[];
}

/**
 * Thrown when the no-new-paragraph invariant above did not hold. Not a
 * refusal: a refusal is one change we declined to write, this is "the file
 * we just produced cannot be trusted and neither can any other anchor in
 * the set".
 */
export class DocxEditError extends Error {
  constructor(readonly reason: "paragraph_count_changed" | "overlapping_splices") {
    super(reason);
    this.name = "DocxEditError";
  }
}

/**
 * Upper bound on the whole package's declared inflated size, checked off the
 * zip's central directory before anything is decompressed. The reader
 * (docx-text.ts) only ever inflates one part and caps it; the writer has to
 * inflate every part in order to write them all back, so it needs its own
 * ceiling. 64 MiB is far above any real resume (the three real documents in
 * docx-samples/real are 325-390 KB on disk, with embedded fonts) and far
 * below the ~400 MB of RSS b16765a's reviewer demonstrated an uncapped
 * inflate can cost.
 */
export const MAX_PACKAGE_INFLATED_BYTES = 64 * 1024 * 1024;

/**
 * A fixed zip timestamp, so the same input and the same approvals produce
 * the same bytes. Word reads no meaning from zip entry dates, and
 * determinism is worth more here than a real one: it makes "only
 * word/document.xml changed" checkable by comparing part bytes.
 */
const ZIP_ENTRY_MTIME = new Date("2026-01-01T00:00:00.000Z");

/**
 * Write every approved change into `bytes` and return the new file.
 *
 * Changes are independent by construction -- every anchor is resolved
 * against the pristine walk before a single splice is applied -- so one
 * refusal never blocks the rest, and the order they arrive in does not
 * matter. That holds for an insertion exactly as it does for a replacement,
 * and it is the property the whole approve-any-subset review rests on; see
 * this module's header.
 *
 * REFUSES THE WHOLE EDIT when the document carries a tracked change or a
 * content control (ticket 5a9f908), checked right after the package reads
 * and BEFORE the pristine walk -- no anchor is even resolved, let alone
 * spliced. THIS IS THE CORRECTNESS BOUNDARY the ticket requires regardless
 * of any upload-time check: a document uploaded before this ticket shipped
 * reaches this function exactly like a new one, and this is the one place
 * that cannot be bypassed by skipping some earlier door. See docx-text.ts's
 * "TRACKED CHANGES AND CONTENT CONTROLS MUST BE REFUSED" section for what
 * is detected and why, and this module's own header for why
 * docx-insert.ts's `stripClonedPPr` still exists alongside this refusal
 * rather than being replaced by it.
 */
export function applyApprovedTailoring(
  bytes: Buffer,
  approved: readonly ApprovedTailoringChange[],
): DocxEditOutcome {
  const pkg = readDocxPackage(bytes);
  if (pkg.files === null) {
    return { bytes: null, applied: [], refused: [], failure: pkg.failure, textBoxFit: [] };
  }

  const originalXml = strFromU8(pkg.files[DOCUMENT_XML_PART]);
  const hazard = detectDocxContentHazard(originalXml);
  if (hazard !== null) {
    return { bytes: null, applied: [], refused: [], failure: hazard, textBoxFit: [] };
  }
  const walk = walkDocxParagraphs(originalXml);
  const applied: DocxEditApplication[] = [];
  const refused: DocxEditRefusal[] = [];
  const splices: OrderedSplice[] = [];
  const rewritten = new Set<number>();
  let seq = 0;
  /** `<w:p>` elements this call will add, counted per list so the
   * paragraph-count check below knows what to expect. */
  let insertedCounted = 0;
  let insertedFallback = 0;
  const collect = (planned: readonly Splice[]): void => {
    for (const splice of planned) splices.push({ ...splice, seq: seq++ });
  };

  for (const change of approved) {
    const anchor = change.actualAnchor;
    const refuse = (reason: DocxEditRefusalReason): void => {
      refused.push({ reason, part: anchor.part, paragraphIndex: anchor.paragraphIndex });
    };

    if (anchor.part !== DOCUMENT_XML_PART) {
      refuse("unknown_part");
      continue;
    }
    // ONE CHANGE PER PARAGRAPH, WHICHEVER KIND IT IS. The engine refuses a
    // second suggestion on a paragraph because two changes to one paragraph
    // cannot both be approved independently, and that rule is deliberately
    // not relaxed for "rewrite this bullet AND add one after it": the
    // suggestion id is `part#paragraphIndex`, so two changes on one
    // paragraph could not be told apart by an approval coming back from the
    // UI, nor by a refusal going out to it. The cost is real and named --
    // the model must anchor a second addition on a neighbouring paragraph --
    // and lifting it means changing the id scheme and the refusal shape
    // together, not loosening this line.
    if (rewritten.has(anchor.paragraphIndex)) {
      refuse("duplicate_anchor");
      continue;
    }
    // Position IS the index: the shared walk numbers counted paragraphs
    // 0-based and consecutively (convention (b)), so this is a lookup
    // rather than a search -- and a search is exactly what the anchoring
    // rule forbids.
    const paragraph = walk.paragraphs[anchor.paragraphIndex];
    if (paragraph === undefined || paragraph.paragraphIndex !== anchor.paragraphIndex) {
      refuse("no_such_paragraph");
      continue;
    }
    if (!sameParagraphText(anchor.expectedText, paragraph.text)) {
      refuse("text_mismatch");
      continue;
    }

    if (isInsertion(change)) {
      // Sanitised HERE, by the same function a replacement's text goes
      // through, so the two writers cannot disagree about what may sit
      // inside a `<w:t>` -- and sanitised BEFORE the emptiness check for
      // the same reason gap B of ticket 10d38bc moved the replacement
      // guard off the raw text (ticket ec7a8e4, gap C). `.trim()` on the
      // RAW `insertedText` does not consider most C0 controls whitespace,
      // so an `insertedText` of a lone U+0001 used to pass this guard
      // non-empty, sanitise to the empty string, and splice in an empty
      // `<w:p>` with no refusal at all -- an insertion is additive, so
      // nothing existing was destroyed, but a blank paragraph still
      // landed in the user's document unasked.
      const sanitised = sanitiseWrittenText(change.insertedText);
      if (sanitised.text.trim() === "") {
        refuse("empty_insertion");
        continue;
      }
      // See `anchor_ends_section`: the engine moves this anchor one
      // paragraph earlier and flags it, so by the time a request reaches
      // here unmoved the only honest answer is to decline it.
      if (paragraph.endsSection) {
        refuse("anchor_ends_section");
        continue;
      }

      const plan = planInsertion(walk.paragraphs, anchor.paragraphIndex, sanitised.text);

      // THE TEXT-BOX TWIN. The same visible paragraph physically exists
      // twice -- once under mc:Choice (what Word 2010+ draws) and once under
      // mc:Fallback (what older Word, several third-party readers and some
      // ATS text extractors read). A bullet added to only one copy means the
      // document disagrees with itself: the reader sees five bullets, the
      // ATS sees four.
      //
      // KNOWN, DELIBERATE DIVERGENCE, carried over from the spike rather
      // than quietly fixed: the twin's new paragraph clones its own twin
      // anchor's `pPr` directly, so it gets NEITHER donor selection NOR the
      // symmetric-case edit. A twin cannot get a donor pass, because donor
      // selection walks the COUNTED paragraphs and the twin is not one of
      // them -- it would need a second, fallback-scoped sibling walk. The
      // consequence is latent and acknowledged: inside a text box whose
      // content is a bullet list, the twin's new bullet can carry edge
      // spacing the visible copy does not. Neither real document staged for
      // the spike has a bullet list inside a text box, so it is unmeasured
      // on real input -- and it is invisible in Word either way, since Word
      // renders the mc:Choice copy.
      const twinSplices: Splice[] = [];
      let twinCopiesUpdated = 0;
      if (paragraph.inTextBox) {
        const twin = findTwinParagraph(walk, paragraph);
        if (twin !== null) {
          // ORDINAL FINDS IT, TEXT CONFIRMS IT (ticket ec7a8e4, gap A --
          // see the replacement path's identical check below for the full
          // argument). Ordinal position alone does not prove `twin` is
          // this paragraph's actual Fallback copy: Word legally renders a
          // multi-paragraph `mc:Choice` against a shorter, simplified
          // `mc:Fallback`, so the Nth Choice paragraph in a group need not
          // correspond to the Nth Fallback one. Confirming the text lines
          // up before inserting after `twin` is what stops the new
          // paragraph landing after the WRONG Fallback paragraph in that
          // shape -- refused, not guessed, exactly like a replacement
          // whose twin cannot be confirmed.
          if (!sameParagraphText(twin.text, paragraph.text)) {
            refuse("twin_unsyncable");
            continue;
          }
          const twinBuilt = buildInsertedParagraph(
            twin,
            sanitised.text,
            stripClonedPPr(twin.pPrXml).xml,
          );
          twinSplices.push({ start: twin.elementEnd, end: twin.elementEnd, text: twinBuilt.xml });
          twinCopiesUpdated = 1;
        }
      }

      rewritten.add(anchor.paragraphIndex);
      collect([{ start: plan.at, end: plan.at, text: plan.xml }]);
      if (plan.anchorPPrMutation !== null) {
        collect([
          {
            start: plan.anchorPPrMutation.start,
            end: plan.anchorPPrMutation.end,
            text: plan.anchorPPrMutation.xml,
          },
        ]);
      }
      collect(twinSplices);
      insertedCounted += 1;
      insertedFallback += twinCopiesUpdated;
      applied.push({
        part: anchor.part,
        paragraphIndex: anchor.paragraphIndex,
        operation: "insert_after",
        donorSource: plan.donorSource,
        donorAdjustments: plan.donorAdjustments,
        anchorPPrMutation: plan.anchorPPrMutation,
        // A new paragraph rewrites no existing span, so every
        // span-formatting metric is zero or false by definition rather than
        // by measurement. `intoHyperlink` is false for the same reason: the
        // new run is a sibling of the anchor's runs, never inside its
        // `<w:hyperlink>`.
        runsSpanned: 0,
        distinctRunFormats: 0,
        preservedFormattedSpans: 0,
        formattingLostInsideSpan: false,
        intoHyperlink: false,
        twinCopiesUpdated,
        lineBreaksFlattened: sanitised.lineBreaksFlattened,
      });
      continue;
    }

    // Tested on the SANITISED text, not the raw replacement (ticket
    // 10d38bc, gap B). A replacement made only of C0 control characters --
    // say, a lone U+0001 -- is non-empty by `.trim()`'s own rules (JS
    // whitespace does not include most C0 controls), so the RAW check used
    // to let it through, sanitiseWrittenText then dropped the controls
    // entirely, and an empty `<w:t>` got written with no refusal: the
    // paragraph's text was silently deleted. Sanitising here and testing
    // THAT is cheap -- spliceForPiece below sanitises again, per piece, with
    // the surrounding prefix/suffix in scope, which this call does not have
    // and must not try to reuse.
    if (sanitiseWrittenText(change.replacementText).text.trim() === "") {
      refuse("empty_replacement");
      continue;
    }

    // The model's text goes into the span calculation VERBATIM -- tabs and
    // line breaks included. Sanitising it first would break affix trimming
    // against a paragraph that contains the same characters: a replacement
    // faithfully quoting a tabbed "Role<tab>2020-2026" shares that whole
    // suffix with the original and so never touches the `<w:tab/>`, but
    // only if the tab is still there to match. What gets WRITTEN is
    // sanitised instead -- see sanitiseWrittenText.
    const plan = planParagraphSplice(paragraph, change.replacementText);
    if (plan.refusal !== null) {
      refuse(plan.refusal);
      continue;
    }

    // The twin, if this paragraph is one of a text box's two copies. Planned
    // BEFORE anything is committed, so a twin that cannot be rewritten
    // refuses the whole change rather than half-applying it.
    const twinPlans: Splice[] = [];
    let twinCopiesUpdated = 0;
    if (paragraph.inTextBox) {
      // Paired by `mc:AlternateContent` ordinal, not by text (ticket
      // 10d38bc, gap C) -- see findTwinParagraph's own comment for why
      // text equality collides whenever two different text boxes repeat
      // the same string.
      const twin = findTwinParagraph(walk, paragraph);
      if (twin !== null) {
        // ORDINAL FINDS THE TWIN; TEXT CONFIRMS IT (ticket ec7a8e4, gap
        // A). Text equality used to be self-validating -- it only ever
        // wrote into a fallback whose text it had just confirmed
        // matched. Ordinal pairing writes into whatever paragraph sits
        // at that position, with no such check, and Word itself allows
        // `mc:Fallback` to be a SIMPLIFIED rendering of `mc:Choice`
        // (ECMA-376 Part 3, Annex O) -- a legal document can pair a
        // two-paragraph Choice with a one-paragraph Fallback, or vice
        // versa. Measured on invented fixtures: Choice-2/Fallback-1
        // clobbers the fallback's second paragraph's text while still
        // reporting `twinCopiesUpdated: 1`; Fallback-2/Choice-1 rewrites
        // the WRONG one of the fallback's two paragraphs and leaves the
        // right one stale -- both worse than the text-equality pairing
        // this replaced. Confirming the twin's un-rewritten text still
        // equals this paragraph's own (the same check the anchor itself
        // was validated with) is what text equality gave for free, and
        // is cheap to re-add: ordinal finds the candidate, text confirms
        // it really is the twin before any splice into it is planned.
        // A mismatch refuses the WHOLE change (`twin_unsyncable`) rather
        // than applying to one copy, same posture as a twin whose own
        // splice refuses, below.
        if (!sameParagraphText(twin.text, paragraph.text)) {
          twinCopiesUpdated = -1;
        } else {
          const twinPlan = planParagraphSplice(twin, change.replacementText);
          if (twinPlan.refusal !== null) {
            twinCopiesUpdated = -1;
          } else {
            twinPlans.push(...twinPlan.splices);
            twinCopiesUpdated = 1;
          }
        }
      }
    }
    if (twinCopiesUpdated < 0) {
      refuse("twin_unsyncable");
      continue;
    }

    rewritten.add(anchor.paragraphIndex);
    collect(plan.splices);
    collect(twinPlans);
    applied.push({
      part: anchor.part,
      paragraphIndex: anchor.paragraphIndex,
      operation: "replace",
      // A replacement clones nothing and demotes nobody.
      donorSource: null,
      donorAdjustments: [],
      anchorPPrMutation: null,
      runsSpanned: plan.runsSpanned,
      distinctRunFormats: plan.distinctRunFormats,
      preservedFormattedSpans: plan.preservedFormattedSpans,
      formattingLostInsideSpan: plan.formattingLostInsideSpan,
      intoHyperlink: plan.intoHyperlink,
      twinCopiesUpdated,
      lineBreaksFlattened: plan.lineBreaksFlattened,
    });
  }

  if (applied.length === 0) {
    // Nothing to write. Hand back the bytes that came in, unrepackaged --
    // and with no fit report, because an edit that changed nothing cannot
    // have changed how much text is in a box.
    return { bytes, applied, refused, failure: null, textBoxFit: [] };
  }

  const editedXml = applySplices(originalXml, splices);

  // THE PARAGRAPH COUNT, CHECKED AGAINST WHAT THIS CALL MEANT TO DO. See
  // this module's header: a replace must change no count at all and an
  // insertion must change it by exactly one per paragraph inserted, so any
  // other number means a splice landed somewhere nobody planned -- and then
  // every anchor in this set is suspect and the file must not be handed to
  // anyone. An approved set with no insertions in it gets exactly the check
  // it got before insertion existed, because both addends are then zero.
  const after = walkDocxParagraphs(editedXml);
  if (
    after.paragraphs.length !== walk.paragraphs.length + insertedCounted ||
    after.fallbackParagraphs.length !== walk.fallbackParagraphs.length + insertedFallback
  ) {
    throw new DocxEditError("paragraph_count_changed");
  }

  const files: Record<string, Uint8Array> = {
    ...pkg.files,
    [DOCUMENT_XML_PART]: strToU8(editedXml),
  };
  return {
    bytes: Buffer.from(zipSync(files, { level: 6, mtime: ZIP_ENTRY_MTIME })),
    applied,
    refused,
    failure: null,
    textBoxFit: reportTextBoxFit(pkg.files, originalXml, walk, editedXml, after),
  };
}

/**
 * The part the document's default font size and paragraph spacing live
 * in, and the paragraph styles a `w:pStyle` names. Optional in principle;
 * present in every package Word writes, and absent from the in-memory
 * test fixtures, which is why its absence is handled rather than
 * asserted -- a resume whose styles part is missing is measured against
 * Word's own defaults rather than refused.
 */
const STYLES_XML_PART = "word/styles.xml";

/**
 * Did this edit push a text box's content past the box? (ticket 580cff3)
 *
 * TWO FILTERS, both deliberate:
 *
 *  1. BOXES WHOSE FILL ACTUALLY CHANGED. A document can hold a text box
 *     this edit never went near -- fixture 4 has two, and an edit to one
 *     says nothing about the other. Reporting every box in the file would
 *     put a layout warning next to a box nobody touched.
 *  2. THE RENDERED BRANCH ONLY. A text box's content exists twice and so
 *     does its geometry, so the geometry module measures both copies on
 *     purpose -- but Word 2010+ draws the `mc:Choice` copy, and surfacing
 *     the `mc:Fallback` twin's identical verdict would show the user two
 *     warnings for one box. The twin is still MEASURED, which is how a
 *     test can check the two copies agree.
 *
 * Nothing here is reached at all unless some paragraph in the document
 * sits in a text box, which the walk already knows. That is what keeps
 * this free on the documents we actually have: all three real resumes in
 * docx-samples/real contain zero text boxes.
 */
function reportTextBoxFit(
  files: Record<string, Uint8Array>,
  originalXml: string,
  before: DocxWalk,
  editedXml: string,
  after: DocxWalk,
): TextBoxFitChange[] {
  const hasTextBox =
    before.paragraphs.some((paragraph) => paragraph.inTextBox) ||
    before.fallbackParagraphs.length > 0;
  if (!hasTextBox) return [];

  const stylesPart = files[STYLES_XML_PART];
  const model: DocxLayoutModel = readLayoutModel(
    stylesPart === undefined ? null : strFromU8(stylesPart),
  );
  const changes = compareTextBoxFill(
    measureTextBoxFill(originalXml, before, model),
    measureTextBoxFill(editedXml, after, model),
  );
  return changes.filter(
    (change) =>
      change.branch !== "fallback" &&
      (change.addedLines !== 0 || change.contentHeightAfterPt !== change.contentHeightBeforePt),
  );
}

/**
 * Whether the live paragraph says what the anchor expects.
 *
 * DELIBERATELY THE SAME RULE AS THE ENGINE'S `sameText` -- exact, or equal
 * after trimming -- and that is a decision, not an accident. Loosening it
 * here alone would make the writer accept an anchor the engine would have
 * refused, which reintroduces precisely the divergence this ticket exists to
 * prevent; loosening it in both places is a product decision about
 * typography (ee665fb's review, non-blocking finding 1: a model that
 * normalises a curly quote, en-dash or NBSP while quoting the original gets
 * refused even with a correct index, and Word resumes are full of those
 * characters). Measured on the three real documents in docx-samples/real
 * before leaving it alone -- see this ticket's git-bug comment for the
 * numbers. It fails SAFE: the change is reported unapplied, never applied
 * to the wrong paragraph.
 */
function sameParagraphText(expected: string, actual: string): boolean {
  return expected === actual || expected.trim() === actual.trim();
}

/**
 * The `mc:Fallback` twin of a text-box paragraph, or null when it has none.
 *
 * PAIRED BY `mc:AlternateContent` ORDINAL, NOT BY TEXT (ticket 10d38bc, gap
 * C). The previous rule matched any fallback paragraph whose text equalled
 * `paragraph`'s, which collides whenever two DIFFERENT text boxes happen to
 * repeat the same string: editing one rewrote both twins
 * (`twinCopiesUpdated: 2`, the untouched box left disagreeing with its own
 * Fallback), and editing both threw `twin_unsyncable` and killed the whole
 * apply, because the second box's splice collided with the first's.
 *
 * `twinGroup` is the ordinal of the enclosing `<mc:AlternateContent>`,
 * which a Choice paragraph and its Fallback twin always share (Word writes
 * both copies inside the SAME element). Within one group, a box's
 * paragraphs are paired by POSITION -- the Nth counted paragraph in the
 * group to the Nth fallback paragraph in it -- because a multi-line text
 * box duplicates more than one paragraph per twin and text alone cannot
 * tell them apart either.
 *
 * THIS FUNCTION RETURNS A CANDIDATE, NOT A PROVEN TWIN (ticket ec7a8e4,
 * gap A). Position within the group does not guarantee `paragraph` and
 * the result actually correspond -- Word allows `mc:Fallback` to be a
 * shorter, simplified rendering of `mc:Choice`, so the groups can be
 * asymmetric. Both call sites confirm the candidate's text against
 * `paragraph.text` (`sameParagraphText`) before planning any splice into
 * it, and refuse the whole change rather than writing into an
 * unconfirmed position.
 *
 * NESTING IS ALSO OUT OF THIS FUNCTION'S REACH (ticket ec7a8e4, gap B).
 * `twinGroup` names only the INNERMOST enclosing `<mc:AlternateContent>`
 * (see the walk's `alternateContentStack`), so a paragraph inside a
 * nested one has no key back to an OUTER `mc:AlternateContent` it also
 * sits inside. Syncing such a paragraph's inner twin, which this function
 * does, says nothing about the outer Fallback, which this function
 * cannot see at all.
 */
function findTwinParagraph(walk: DocxWalk, paragraph: DocxWalkParagraph): DocxWalkParagraph | null {
  if (paragraph.twinGroup === null) return null;
  const siblings = walk.paragraphs.filter((p) => p.twinGroup === paragraph.twinGroup);
  const position = siblings.indexOf(paragraph);
  if (position === -1) return null;
  const fallbackSiblings = walk.fallbackParagraphs.filter(
    (p) => p.twinGroup === paragraph.twinGroup,
  );
  return fallbackSiblings[position] ?? null;
}

/**
 * Make the text about to be written into one `<w:t>` safe to put there: no
 * line breaks, no characters XML cannot carry.
 *
 * Applied to the SPLICED BODY, not to the replacement as it arrives -- see
 * the call site for why the span calculation needs the model's text
 * verbatim. Text that ends up inside the shared affix is never written and
 * so is never touched here; only what actually changes is sanitised.
 *
 * Line breaks become single spaces. A `replacementText` CAN contain a
 * newline -- the engine accepts one, and a model asked to rewrite a bullet
 * may well return one -- and writing it raw would not create a `<w:p>` (see
 * the invariant, points 1 and 2), but inside `xml:space="preserve"` it would
 * read back as a line break in the paragraph's visible text, which every
 * downstream text consumer in this app (the joined-text reader, the scorer,
 * the next tailoring pass) sees as a paragraph boundary. Flattening keeps
 * "one paragraph in, one paragraph out" true in the only sense that
 * matters. A `<w:br/>` would preserve the break, but substitution-only v1
 * (Nicole, 2026-12-17) does not add layout the user did not approve.
 *
 * C0 control characters are dropped: XML 1.0 cannot represent them at all,
 * escaped or not, so writing one would produce a file Word
 * refuses to open -- the one failure mode spike 7506927 never managed to
 * provoke, and it is not going to start here.
 *
 * U+FFFE and U+FFFF are dropped alongside them for the same reason: XML
 * 1.0 section 2.2 excludes both noncharacters from the `Char` production
 * just as it excludes the C0 controls, so either one written raw produces
 * a word/document.xml a real parser rejects as an invalid token -- a
 * corrupt .docx, not merely an ugly one (ticket 10d38bc, gap A).
 */
function sanitiseWrittenText(text: string): { text: string; lineBreaksFlattened: number } {
  const lineBreaksFlattened = text.match(/\r\n|\r|\n/g)?.length ?? 0;
  return {
    text: text
      .replace(/\r\n|\r|\n/g, " ")
      // A literal tab inside `<w:t>` is preserved whitespace, not a tab
      // STOP (that is `<w:tab/>`, which this module never writes), so it
      // would render as a stretch of nothing mid-sentence.
      .replace(/\t/g, " ")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: dropping exactly the characters XML 1.0 cannot carry is the point of this line.
      .replace(/[\u0000-\u001f\uFFFE\uFFFF]/g, ""),
    lineBreaksFlattened,
  };
}

interface Splice {
  start: number;
  end: number;
  text: string;
}

/**
 * A splice with the tie-break the apply step needs.
 *
 * Separate from `Splice` so the per-paragraph planners below never have to
 * know the order of the whole call: they describe byte ranges, and
 * applyApprovedTailoring numbers them as it collects them.
 */
interface OrderedSplice extends Splice {
  /**
   * Monotonic across one call, and only ever read to break a tie between two
   * splices at the SAME offset -- which only an insertion can produce, since
   * a replace's range is a paragraph's own `<w:t>` element.
   *
   * Inserting at a fixed offset PREPENDS, so applying request 0 then request
   * 1 right-to-left would leave them in the document as 1, 0. Descending
   * `seq` puts the last-requested in first, landing them in the order the
   * caller asked for. Today the engine allows at most ONE change per
   * paragraph, so two insertions cannot share an anchor and this tie cannot
   * arise from a real suggestion set; it is kept because the spike measured
   * what happens without it (ticket 8d85c3d's review: anchor text destroyed,
   * `<w:r>` balance 5/6, Word rejects the file, both insertions still
   * reporting success) and a one-line ordering rule is cheaper than
   * rediscovering that.
   */
  seq: number;
}

interface SplicePlan {
  refusal: DocxEditRefusalReason | null;
  splices: Splice[];
  runsSpanned: number;
  distinctRunFormats: number;
  preservedFormattedSpans: number;
  formattingLostInsideSpan: boolean;
  intoHyperlink: boolean;
  lineBreaksFlattened: number;
}

/** One `<w:t>` element rewritten, and what rewriting it cost. */
interface WrittenSplice {
  splice: Splice;
  lineBreaksFlattened: number;
  /** The run this text went into sits inside a `<w:hyperlink>`. */
  intoHyperlink: boolean;
}

/**
 * A maximal stretch of the rewritten span whose text all carries ONE
 * formatting identity -- the same normalised `w:rPr` and the same answer to
 * "is this inside a `<w:hyperlink>`".
 *
 * Hyperlink membership is part of the identity because the link lives on the
 * enclosing `<w:hyperlink>` element rather than on the run, so two runs with
 * byte-identical `w:rPr` can still be "linked text" and "not linked text" --
 * a difference a reader sees and `distinctRunFormats` cannot.
 */
interface FormatSegment {
  key: string;
  inHyperlink: boolean;
  /** The `<w:t>` pieces making it up, in document order. */
  pieces: DocxTextPiece[];
  /** Where the segment starts and ends WITHIN the rewritten span. */
  start: number;
  end: number;
  /** The segment's visible text within the rewritten span. */
  text: string;
}

/**
 * Work out the byte splices that turn one paragraph's text into
 * `replacement`, touching as few runs as possible.
 */
function planParagraphSplice(paragraph: DocxWalkParagraph, replacement: string): SplicePlan {
  const refuse = (refusal: DocxEditRefusalReason): SplicePlan => ({
    refusal,
    splices: [],
    runsSpanned: 0,
    distinctRunFormats: 0,
    preservedFormattedSpans: 0,
    formattingLostInsideSpan: false,
    intoHyperlink: false,
    lineBreaksFlattened: 0,
  });

  if (!paragraph.pieces.some((piece) => piece.kind === "text")) {
    return refuse("no_text_element");
  }

  const narrowed = narrowToChangedSpan(paragraph.text, replacement);
  const start = narrowed.offset;
  const end = narrowed.offset + narrowed.find.length;
  const overlapping = paragraph.pieces.filter(
    (piece) => piece.textEnd > start && piece.textStart < end,
  );

  if (overlapping.some((piece) => piece.kind === "atom")) {
    return refuse("crosses_layout_atom");
  }
  if (overlapping.length === 0) {
    // Only reachable if the paragraph's visible text came entirely from
    // atoms, which the atom check above would already have caught, or from
    // a zero-width `<w:t/>`. Nothing to write into either way.
    return refuse("no_text_element");
  }

  const runs = [...new Set(overlapping.map((piece) => piece.run))];
  const distinctRunFormats = new Set(runs.map((run) => normaliseRunProperties(run?.rPr ?? null)))
    .size;

  // The span's formatting, as the reader sees it. One segment means there is
  // nothing to preserve and nothing to lose: the old path is already exact.
  const segments = buildFormatSegments(overlapping, paragraph.text, start, end);
  const preserved =
    segments.length > 1 ? planPreservedSplices(segments, paragraph.text, narrowed.replace) : null;

  const written =
    preserved?.written ??
    overlapping.map((piece, position) =>
      spliceForPiece(piece, position, paragraph.text, narrowed.replace, start, end),
    );

  return {
    refusal: null,
    splices: written.map((entry) => entry.splice),
    runsSpanned: runs.length,
    distinctRunFormats,
    preservedFormattedSpans: preserved?.preservedSpans ?? 0,
    formattingLostInsideSpan: segments.length > 1 && preserved === null,
    intoHyperlink: written.some((entry) => entry.intoHyperlink),
    lineBreaksFlattened: written.reduce((sum, entry) => sum + entry.lineBreaksFlattened, 0),
  };
}

/**
 * Cut the rewritten span into maximal stretches of one formatting.
 *
 * A zero-width `<w:t/>` carries no visible formatting of its own, so it
 * neither starts a segment nor breaks one: it joins whatever stretch it sits
 * in. Letting it split a segment would invent a formatting boundary where
 * the reader sees none, and could make preservation refuse an edit it can
 * perfectly well do.
 */
function buildFormatSegments(
  overlapping: readonly DocxTextPiece[],
  paragraphText: string,
  start: number,
  end: number,
): FormatSegment[] {
  const segments: FormatSegment[] = [];
  for (const piece of overlapping) {
    const inHyperlink = piece.run?.inHyperlink === true;
    const key = `${normaliseRunProperties(piece.run?.rPr ?? null)} link=${inHyperlink}`;
    const pieceStart = Math.max(piece.textStart, start);
    const pieceEnd = Math.min(piece.textEnd, end);
    const last = segments.at(-1);
    if (last !== undefined && (pieceEnd <= pieceStart || last.key === key)) {
      last.pieces.push(piece);
      last.end = Math.max(last.end, pieceEnd);
      last.text = paragraphText.slice(last.start, last.end);
      continue;
    }
    segments.push({
      key,
      inHyperlink,
      pieces: [piece],
      start: pieceStart,
      end: pieceEnd,
      text: paragraphText.slice(pieceStart, pieceEnd),
    });
  }
  return segments;
}

/**
 * TREAT A DIFFERENTLY FORMATTED FRAGMENT AS IMMUTABLE (ticket 3047791).
 *
 * The problem this solves: a bullet reading "<bold label> delivered X" or
 * "shipped <bold product name> to 40k users" used to come back with the
 * whole paragraph in one formatting, because every overlapped `<w:t>` but
 * the first was emptied and all the new text went into the first run. On the
 * repo owner's own technical resume that is 23 of its 30 bullets.
 *
 * The bet, and why it is a good one: in a resume the bold and linked
 * fragments are usually EXACTLY what you would not want reworded anyway -- a
 * role label, an employer name, a metric, a portfolio link. So a tailoring
 * pass that rewrites the prose around them leaves them standing verbatim,
 * and when it does, they can be carried through with their own runs intact
 * at no cost to the rewrite.
 *
 * So: pick one formatting to be EDITABLE and require every other segment's
 * text to appear in the replacement verbatim and in order. If it does, the
 * replacement is split across the paragraph's existing runs -- preserved
 * segments are not written at all (their bytes, and so their `w:rPr`, their
 * `<w:hyperlink>` and its relationship id, stay exactly as Word wrote them)
 * and each editable segment takes the chunk of new text that belongs at its
 * position. If it does not, this returns null and the caller falls back to
 * the old single-formatting behaviour, which is what the honest report of
 * `formattingLostInsideSpan` then describes.
 *
 * WHICH FORMATTING IS EDITABLE is decided by trying candidates in
 * preference order -- non-hyperlink before hyperlink, then most characters
 * first -- and keeping the first that ALIGNS. Alignment is the real judge,
 * and it is the right one: it is a fact about what the model actually left
 * alone rather than a guess about what it meant.
 *
 * The hyperlink half of that ordering is NOT a backstop for a case that
 * cannot occur -- it is reachable, and ticket 3047791's mutation run pins
 * it: removing the `inHyperlink` tie-break and leaving character count alone
 * to decide makes an invented fixture fail (see
 * "pins the hyperlink-preference guard" in docx-run-formatting.test.ts).
 * An earlier version of this comment argued the ordering could never
 * matter, on the theory that a leading immutable fragment matching at
 * position 0 of the replacement implies the span's first *word* is
 * unchanged, which it claimed `narrowToChangedSpan` already rules out. That
 * reasoning is wrong: segments are cut at RUN boundaries, not word
 * boundaries, and a run boundary can fall mid-word. `narrowToChangedSpan`
 * backs its word-boundary backoff off to the nearest preceding
 * WHITESPACE -- if the text between that whitespace and the actual change
 * is one unbroken run of non-space characters (a hyperlink's URL text, with
 * no spaces in it, followed immediately by a changed trailing fragment like
 * `)`, `,` or `.`), the backoff lands INSIDE the hyperlink rather than at
 * its far edge. The narrowed span then starts partway through the link, and
 * both "the link is editable" and "the trailing fragment is editable" align
 * against the replacement. Character count alone would elect the link
 * whenever it is the longer of the two, and the new wording would be
 * written inside the user's hyperlink. The `inHyperlink` tie-break is what
 * stops that.
 *
 * WHAT THIS CANNOT GET WRONG, and it is worth being precise because the
 * failure would be in someone's own resume. Preserved segments are never
 * written, so their formatting cannot change. The written chunks are
 * reassembled and compared against the replacement before any splice is
 * accepted, so the visible words and their order are exactly the
 * replacement. The only thing a mis-chosen match (a one-character immutable
 * fragment that occurs twice, say) can do is move a formatting boundary by a
 * word -- never drop, duplicate or reorder a word.
 */
function planPreservedSplices(
  segments: readonly FormatSegment[],
  paragraphText: string,
  replace: string,
): { written: WrittenSplice[]; preservedSpans: number } | null {
  for (const editableKey of editableFormatCandidates(segments)) {
    const chunks = alignReplacement(segments, replace, editableKey);
    if (chunks === null) continue;

    const written: WrittenSplice[] = [];
    let preservedSpans = 0;
    for (const [index, segment] of segments.entries()) {
      const chunk = chunks.get(index);
      if (chunk === undefined) {
        // Preserved: no splice at all. The in-span text is written back
        // identically and the out-of-span text never moved, so every byte of
        // this segment's elements is already what it should be.
        if (segment.text !== "") preservedSpans++;
        continue;
      }
      for (const [position, piece] of segment.pieces.entries()) {
        written.push(
          spliceForPiece(piece, position, paragraphText, chunk, segment.start, segment.end),
        );
      }
    }
    return { written, preservedSpans };
  }
  return null;
}

/** Formattings that could be the editable one, best candidate first. */
function editableFormatCandidates(segments: readonly FormatSegment[]): string[] {
  const stats = new Map<string, { chars: number; inHyperlink: boolean }>();
  for (const segment of segments) {
    const entry = stats.get(segment.key) ?? { chars: 0, inHyperlink: segment.inHyperlink };
    entry.chars += segment.text.length;
    stats.set(segment.key, entry);
  }
  return [...stats.entries()]
    .sort(
      ([, left], [, right]) =>
        Number(left.inHyperlink) - Number(right.inHyperlink) || right.chars - left.chars,
    )
    .map(([key]) => key);
}

/**
 * Split `replace` across the segments, with every non-editable segment's
 * text required verbatim and in order. Returns the new text for each
 * editable segment by index, or null if the replacement does not contain the
 * immutable fragments where it would have to.
 *
 * A segment following an editable one is SEARCHED for (the editable chunk
 * before it has an unknown new length); a segment following another
 * immutable one must sit exactly where that one ended, because the two are
 * adjacent in the original and nothing may be inserted between them.
 */
function alignReplacement(
  segments: readonly FormatSegment[],
  replace: string,
  editableKey: string,
): Map<number, string> | null {
  const chunks = new Map<number, string>();
  let cursor = 0;
  let pendingEditable: number | null = null;

  for (const [index, segment] of segments.entries()) {
    if (segment.key === editableKey) {
      // Two editable segments with nothing matchable between them: there is
      // no way to say which of them a chunk of new text belongs to. Adjacent
      // segments never share a formatting, so this needs an immutable
      // segment with no text between them -- which buildFormatSegments's
      // zero-width rule prevents, making this unreachable today and unpinned
      // by any test (ticket 3047791's mutation run). Kept because the two
      // rules live in different functions.
      if (pendingEditable !== null) return null;
      pendingEditable = index;
      continue;
    }
    if (segment.text === "") continue;

    let at: number;
    if (pendingEditable !== null) {
      at = replace.indexOf(segment.text, cursor);
      if (at === -1) return null;
      chunks.set(pendingEditable, replace.slice(cursor, at));
      pendingEditable = null;
    } else {
      if (!replace.startsWith(segment.text, cursor)) return null;
      at = cursor;
    }
    cursor = at + segment.text.length;
  }

  if (pendingEditable !== null) chunks.set(pendingEditable, replace.slice(cursor));
  // Text left over past the last immutable fragment has no editable segment
  // to go in; writing it into the immutable one would reformat it.
  else if (cursor !== replace.length) return null;
  if (chunks.size === 0) return null;

  // THE BACKSTOP: what will be written, in order, has to be exactly the
  // replacement. A preserved segment contributes its own text because it is
  // left alone.
  //
  // Stated honestly, per ticket 3047791's mutation run: with the matching
  // above as written this can never fail, and removing it fails no test on
  // its own. Remove it TOGETHER with either guard above and tests do fail --
  // searching for an adjacent fragment instead of matching it positionally,
  // or dropping the end-of-replacement check, each produce an assignment
  // this catches and nothing else would. It is the cheap, total statement of
  // the property the other two guards each protect a corner of, in a
  // function whose whole job is index arithmetic over someone's own resume.
  let rebuilt = "";
  for (const [index, segment] of segments.entries()) {
    rebuilt += chunks.get(index) ?? segment.text;
  }
  return rebuilt === replace ? chunks : null;
}

/**
 * One `<w:t>` element, rewritten. The whole element is replaced (attributes
 * included) with an `xml:space="preserve"` one, because the text now in it
 * may begin or end with a space that Word would otherwise collapse.
 *
 * `text` all goes into the FIRST of the elements this is called across and
 * the others keep only whatever of their own text fell outside
 * [`start`, `end`) -- so three elements covered by one chunk of new wording
 * end up with that wording in the first one's formatting and the other two
 * emptied.
 *
 * WHAT [`start`, `end`) IS depends on the caller, and that is the whole
 * mechanism of ticket 3047791. Called over every overlapped element with the
 * whole rewritten span, it is the old lossy behaviour -- one formatting for
 * the lot. Called once per EDITABLE formatting segment with that segment's
 * own bounds and its own chunk of the replacement, the same function writes
 * each chunk into the run it belongs to and never touches the preserved
 * ones. The measured alternative to both (refuse whenever the span crosses
 * differently formatted runs) refused 8 of 13 perfectly ordinary edits in
 * spike 7506927, including every edit on its Google Docs export -- not
 * shippable.
 *
 * A piece's own prefix and suffix are computed from the bounds rather than
 * from its position, so an empty `<w:t/>` sitting at either end of the range
 * cannot displace text that belongs to a real element next to it. Only
 * "which element takes the new text" depends on position.
 */
function spliceForPiece(
  piece: DocxTextPiece,
  position: number,
  paragraphText: string,
  text: string,
  start: number,
  end: number,
): WrittenSplice {
  const prefix = paragraphText.slice(piece.textStart, Math.max(piece.textStart, start));
  const suffix = paragraphText.slice(Math.min(piece.textEnd, end), piece.textEnd);
  const raw = prefix + (position === 0 ? text : "") + suffix;
  const body = sanitiseWrittenText(raw);
  return {
    splice: {
      start: piece.elementStart,
      end: piece.elementEnd,
      text:
        body.text === "" ? "<w:t/>" : `<w:t xml:space="preserve">${escapeXmlText(body.text)}</w:t>`,
    },
    lineBreaksFlattened: body.lineBreaksFlattened,
    intoHyperlink: position === 0 && text !== "" && piece.run?.inHyperlink === true,
  };
}

/**
 * Narrow the rewritten span to the part that actually CHANGED, by trimming
 * the shared prefix and suffix back to a word boundary.
 *
 * THE HIGHEST-LEVERAGE THING THIS MODULE DOES, measured: over spike
 * 7506927's 13 edits, trimming took the number of edits whose span crossed
 * differently-formatted runs from 8 of 13 to 3 of 13, and the average runs
 * spanned from 3.85 to 1.69. A tailoring edit rarely rewrites a whole
 * sentence -- it swaps a verb or adds a clause -- so the differing middle is
 * usually small even when the engine hands over a whole paragraph.
 *
 * Backing off to a word boundary matters: without it the splice can start
 * inside a word, and the first overlapped run then has to carry a fragment,
 * which is both harder to read in the file and more likely to split a word
 * across formatting.
 *
 * FALLS BACK TO THE WHOLE PARAGRAPH if trimming ever leaves nothing to
 * replace. An empty span overlaps no `<w:t>` element at all, so the edit
 * would silently apply nothing -- the worst available outcome. As written
 * this cannot happen: the suffix loop's bound is STRICT
 * (`suffix < original.length - prefix`), so prefix and suffix can never
 * between them cover the whole paragraph and at least one character always
 * survives. The guard stays because that bound is a subtle thing to preserve
 * and the failure it prevents is a silent one.
 */
function narrowToChangedSpan(
  original: string,
  replacement: string,
): { find: string; replace: string; offset: number } {
  let prefix = 0;
  while (
    prefix < original.length &&
    prefix < replacement.length &&
    original[prefix] === replacement[prefix]
  ) {
    prefix++;
  }
  while (prefix > 0 && !/\s/.test(original[prefix - 1])) prefix--;

  let suffix = 0;
  while (
    suffix < original.length - prefix &&
    suffix < replacement.length - prefix &&
    original[original.length - 1 - suffix] === replacement[replacement.length - 1 - suffix]
  ) {
    suffix++;
  }
  while (suffix > 0 && !/\s/.test(original[original.length - suffix])) suffix--;

  const find = original.slice(prefix, original.length - suffix);
  if (find === "") return { find: original, replace: replacement, offset: 0 };
  return { find, replace: replacement.slice(prefix, replacement.length - suffix), offset: prefix };
}

/**
 * Compare `w:rPr` blocks by their meaning, not their bytes. Google Docs
 * writes a separately-serialised but identical-looking `w:rPr` on every run,
 * so a raw string comparison over-reports formatting differences (spike
 * 7506927, finding 5) and would make every Google-exported paragraph look
 * like a formatting loss it is not.
 */
function normaliseRunProperties(rPr: string | null): string {
  if (rPr === null) return "";
  return rPr.replace(/\s+/g, " ").replace(/>\s+</g, "><").trim();
}

/** Apply splices right-to-left, so earlier offsets stay valid. */
function applySplices(xml: string, splices: OrderedSplice[]): string {
  const ordered = [...splices].sort(
    (left, right) => right.start - left.start || right.seq - left.seq,
  );
  let out = xml;
  let previousStart = Number.POSITIVE_INFINITY;
  for (const splice of ordered) {
    // Paragraphs are disjoint and a paragraph is edited at most once, so
    // overlapping splices cannot happen -- checked anyway, because the
    // failure mode if they ever did would be corrupted XML in a user's own
    // file rather than anything visible here.
    if (splice.end > previousStart) throw new DocxEditError("overlapping_splices");
    previousStart = splice.start;
    out = out.slice(0, splice.start) + splice.text + out.slice(splice.end);
  }
  return out;
}

/**
 * Read every part of the package, with the same size posture as the reader:
 * nothing is inflated until the zip's own central directory says the sizes
 * are sane. The writer needs every part (it writes them all back), so it
 * caps the package as well as document.xml.
 */
function readDocxPackage(
  bytes: Buffer,
):
  | { files: Record<string, Uint8Array>; failure: null }
  | { files: null; failure: DocxExtractionFailure } {
  if (!looksLikeDocxZip(bytes)) return { files: null, failure: "not_a_docx" };

  let documentXmlSize = -1;
  let packageSize = 0;
  try {
    unzipSync(bytes, {
      filter: (file) => {
        packageSize += file.originalSize;
        if (file.name === DOCUMENT_XML_PART) documentXmlSize = file.originalSize;
        // Declared sizes come off the central directory; nothing is
        // decompressed to read them.
        return false;
      },
    });
  } catch {
    return { files: null, failure: "not_a_docx" };
  }

  if (documentXmlSize < 0) return { files: null, failure: "not_a_docx" };
  if (
    documentXmlSize > MAX_DOCUMENT_XML_INFLATED_BYTES ||
    packageSize > MAX_PACKAGE_INFLATED_BYTES
  ) {
    return { files: null, failure: "docx_too_large" };
  }

  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch {
    return { files: null, failure: "not_a_docx" };
  }
  if (files[DOCUMENT_XML_PART] === undefined) return { files: null, failure: "not_a_docx" };
  return { files, failure: null };
}
