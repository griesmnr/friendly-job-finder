import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import {
  DOCUMENT_XML_PART,
  type DocxExtractionFailure,
  type DocxTextPiece,
  type DocxWalkParagraph,
  MAX_DOCUMENT_XML_INFLATED_BYTES,
  looksLikeDocxZip,
  walkDocxParagraphs,
} from "./docx-text.js";
import type { TailoringSuggestion } from "./tailoring.js";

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
 * THE INVARIANT THE WHOLE FEATURE RESTS ON: NO EDIT MAY ADD OR REMOVE A
 * PARAGRAPH. ee665fb's review states it explicitly and the engine's shape
 * depends on it: the engine emits no ordering field, and that is sound only
 * because a replace leaves every other paragraph's index valid, so any
 * approved subset can be applied in any order. Three things hold it here:
 *
 *   1. The only bytes ever written are `<w:t>` elements, inside runs that
 *      already exist. Nothing in this module emits a `<w:p>`.
 *   2. Replacement text is XML-ESCAPED, so a `replacementText` that
 *      literally contains `</w:t></w:p><w:p>` -- which a model could
 *      produce, and which is the only way this could actually break --
 *      becomes visible characters rather than markup.
 *   3. Line breaks are flattened to spaces in the text actually WRITTEN
 *      (see sanitiseWrittenText), so a `replacementText` with an embedded
 *      newline cannot read back as two paragraphs downstream either.
 *
 * And it is CHECKED rather than argued: after splicing, the part is re-walked
 * and the paragraph count compared against the count before. A mismatch
 * throws, because it would mean every other anchor in the set is now wrong
 * and the right thing to do with that file is nothing at all.
 */

/**
 * An approved suggestion, as the approval UI (a later ticket) hands it back.
 *
 * Deliberately a `Pick` of the engine's own TailoringSuggestion rather than a
 * parallel shape: a change to the engine's anchor is then a compile error
 * here, not a silent run-time mismatch. `actualAnchor`, never
 * `requestedAnchor` -- the requested one carries the model's index and the
 * model's quotation of the text, both of which may be wrong; the actual one
 * is this app's own snapshot.
 */
export type ApprovedTailoringChange = Pick<TailoringSuggestion, "actualAnchor" | "replacementText">;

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
  paragraphIndex: number;
  /** How many `<w:r>` runs the rewritten span touched. */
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
  failure: DocxExtractionFailure | null;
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
 * Changes are independent by construction (a replace never moves another
 * paragraph), so one refusal never blocks the rest, and the order they
 * arrive in does not matter.
 */
export function applyApprovedTailoring(
  bytes: Buffer,
  approved: readonly ApprovedTailoringChange[],
): DocxEditOutcome {
  const pkg = readDocxPackage(bytes);
  if (pkg.files === null) {
    return { bytes: null, applied: [], refused: [], failure: pkg.failure };
  }

  const originalXml = strFromU8(pkg.files[DOCUMENT_XML_PART]);
  const walk = walkDocxParagraphs(originalXml);
  const applied: DocxEditApplication[] = [];
  const refused: DocxEditRefusal[] = [];
  const splices: Splice[] = [];
  const rewritten = new Set<number>();

  for (const change of approved) {
    const anchor = change.actualAnchor;
    const refuse = (reason: DocxEditRefusalReason): void => {
      refused.push({ reason, part: anchor.part, paragraphIndex: anchor.paragraphIndex });
    };

    if (anchor.part !== DOCUMENT_XML_PART) {
      refuse("unknown_part");
      continue;
    }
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

    if (change.replacementText.trim() === "") {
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
      for (const twin of walk.fallbackParagraphs) {
        // Paired on identical visible text, which is what Word writes: the
        // Fallback copy is verbatim. Pairing by mc:AlternateContent ordinal
        // would be stronger and is not needed for substitution, where the
        // text is identical by definition of being a duplicate.
        if (!twin.inTextBox || twin.text !== paragraph.text) continue;
        const twinPlan = planParagraphSplice(twin, change.replacementText);
        if (twinPlan.refusal !== null) {
          twinCopiesUpdated = -1;
          break;
        }
        twinPlans.push(...twinPlan.splices);
        twinCopiesUpdated++;
      }
    }
    if (twinCopiesUpdated < 0) {
      refuse("twin_unsyncable");
      continue;
    }

    rewritten.add(anchor.paragraphIndex);
    splices.push(...plan.splices, ...twinPlans);
    applied.push({
      part: anchor.part,
      paragraphIndex: anchor.paragraphIndex,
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
    // Nothing to write. Hand back the bytes that came in, unrepackaged.
    return { bytes, applied, refused, failure: null };
  }

  const editedXml = applySplices(originalXml, splices);

  // THE INVARIANT, CHECKED. See this module's header: the engine omits an
  // ordering field because a replace cannot change a paragraph count, so if
  // one just changed, every anchor in this set is now suspect and the file
  // must not be handed to anyone.
  const after = walkDocxParagraphs(editedXml);
  if (
    after.paragraphs.length !== walk.paragraphs.length ||
    after.fallbackParagraphs.length !== walk.fallbackParagraphs.length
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
  };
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
      .replace(/[\u0000-\u001f]/g, ""),
    lineBreaksFlattened,
  };
}

interface Splice {
  start: number;
  end: number;
  text: string;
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
function applySplices(xml: string, splices: Splice[]): string {
  const ordered = [...splices].sort((left, right) => right.start - left.start);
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
 * Escape text for XML content. `&` first, so the escapes this produces are
 * not themselves re-escaped. This is point 2 of the no-new-paragraph
 * invariant: a replacement containing literal OOXML markup becomes visible
 * characters, not structure.
 */
function escapeXmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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
