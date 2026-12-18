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
 * WHAT IT CANNOT DO, stated because it is a product constraint rather than a
 * bug: intra-sentence character formatting INSIDE a replaced span is lost (a
 * bold number or an italic product name in the middle of a rewritten
 * sentence comes back unbold). This is unavoidable in principle -- the new
 * wording is not the old wording, so "which characters were bold" has no
 * answer -- and affix trimming below is the measured mitigation, not a fix.
 * Every application reports whether it happened, so the UI can say so.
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
   * True when `distinctRunFormats > 1`: intra-sentence formatting inside the
   * rewritten span is gone. The paragraph's own formatting is unaffected.
   */
  formattingLostInsideSpan: boolean;
  /** The span included a run inside `<w:hyperlink>`; the new text inherits it. */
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
      formattingLostInsideSpan: plan.distinctRunFormats > 1,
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
  intoHyperlink: boolean;
  lineBreaksFlattened: number;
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

  const written = overlapping.map((piece, position) =>
    spliceForPiece(piece, position, overlapping.length, paragraph.text, narrowed, start, end),
  );

  return {
    refusal: null,
    splices: written.map((entry) => entry.splice),
    runsSpanned: runs.length,
    distinctRunFormats,
    intoHyperlink: runs.some((run) => run?.inHyperlink === true),
    lineBreaksFlattened: written.reduce((sum, entry) => sum + entry.lineBreaksFlattened, 0),
  };
}

/**
 * One `<w:t>` element, rewritten. The whole element is replaced (attributes
 * included) with an `xml:space="preserve"` one, because the text now in it
 * may begin or end with a space that Word would otherwise collapse.
 *
 * The replacement text all goes into the FIRST overlapped element and the
 * others keep only whatever of their own text fell outside the rewritten
 * span -- so a span crossing three runs ends up with its new wording in the
 * first run's formatting and the other two emptied. That is the lossy half
 * of the formatting story in this module's header, and the measured
 * alternative (refuse whenever the span crosses differently formatted runs)
 * refused 8 of 13 perfectly ordinary edits in spike 7506927, including every
 * edit on its Google Docs export -- not shippable.
 */
function spliceForPiece(
  piece: DocxTextPiece,
  position: number,
  pieceCount: number,
  paragraphText: string,
  narrowed: { replace: string },
  start: number,
  end: number,
): { splice: Splice; lineBreaksFlattened: number } {
  const prefix = paragraphText.slice(piece.textStart, Math.max(piece.textStart, start));
  const suffix = paragraphText.slice(Math.min(piece.textEnd, end), piece.textEnd);
  const raw =
    position === 0
      ? prefix + narrowed.replace + (pieceCount === 1 ? suffix : "")
      : position === pieceCount - 1
        ? suffix
        : "";
  const body = sanitiseWrittenText(raw);
  return {
    splice: {
      start: piece.elementStart,
      end: piece.elementEnd,
      text:
        body.text === "" ? "<w:t/>" : `<w:t xml:space="preserve">${escapeXmlText(body.text)}</w:t>`,
    },
    lineBreaksFlattened: body.lineBreaksFlattened,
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
