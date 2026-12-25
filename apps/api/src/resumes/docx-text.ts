import { strFromU8, unzipSync } from "fflate";
import type { ResumeParagraph } from "./tailoring.js";

/**
 * Read-only .docx -> plain text extraction (ticket b16765a).
 *
 * WHY TEXT EXTRACTION, NOT SERVER-SIDE PDF CONVERSION (the ticket's "decide
 * and record how"). Claude's `document` content block only accepts
 * `application/pdf` -- see src/resumes/analysis.ts's buildPdfDocumentBlock
 * and src/matching/scoring.ts's identical use of it. A .docx therefore
 * needs either (a) converting to PDF on the server before sending it, or
 * (b) extracting its text and sending that as a plain `text` block instead
 * of a `document` block. This module does (b), for three reasons:
 *
 *  1. (a) needs a PDF-rendering engine in the deployment (LibreOffice
 *     headless is the only real option the sibling .docx-EDIT spike found --
 *     see spikes/7506927-docx/README.md's "WHAT TO BUILD ON" section --  and
 *     that spike explicitly RULED IT OUT for editing because it reflows the
 *     document; for one-shot rendering it would work, but it is a heavy
 *     process to install and run on Railway (this app's host, see
 *     CLAUDE.md) for every resume upload, and a new attack surface for
 *     arbitrary user files.
 *  2. Analysis and scoring (this ticket's whole job) only need the words on
 *     the page, not their layout -- suggested_titles/summary (analysis.ts)
 *     and matchScore/rationale/strengths/gaps (scoring.ts) are all read off
 *     prose, never off visual position. Losing layout costs nothing here,
 *     unlike the EDIT engine (a different ticket), which has to preserve it.
 *  3. It is what the sibling spike already measured on THIS exact file
 *     format (ticket 7506927): no existing document stack in this repo,
 *     fflate (MIT, zero deps) already chosen there for reading the .docx
 *     zip, and the shape of word/document.xml already characterised. Using
 *     the same library keeps the dependency stack from growing twice for
 *     one file format.
 *
 * NOT REUSED FROM THE SPIKE: this module is new code, not lifted from
 * spikes/7506927-docx/*.mjs. That spike's docx-io.mjs/ooxml-model.mjs solve
 * a harder problem this ticket does not have -- EDITING text in place
 * without disturbing run-level formatting, which requires tracking exact
 * byte offsets per `<w:t>` run so a splice can target one run without
 * touching its neighbours. Extraction has no such constraint: concatenating
 * every `<w:t>` run's text IN DOCUMENT ORDER reproduces the paragraph's
 * visible text exactly, spacing included, because Word already distributes
 * spacing INSIDE each run's own text (`xml:space="preserve"`) -- there is
 * no need to know where one run ends and the next begins, only that they
 * are read in order. That is what makes extraction simple where editing
 * is not. (Fixes 3 and 4 below, from the b16765a adversarial review, DO
 * need a little more care about nesting than that paragraph suggests --
 * see extractBodyText and stripMcFallback.)
 *
 * WHAT THIS DELIBERATELY DOES NOT DO:
 *  - Headers, footers, footnotes, endnotes. A resume's contact details
 *    sometimes live in a header, but analysis/scoring need career history
 *    and skills, not contact info (src/resumes/analysis.ts's SYSTEM_PROMPT
 *    already tells the model not to echo contact details back). Limiting
 *    this to word/document.xml keeps the extractor to the one part every
 *    .docx has, with no header/footer relationship parsing.
 *  - Tables, text boxes: their paragraphs ARE read (a `<w:p>` inside a
 *    `<w:tbl>` cell is still a `<w:p>`), just without regard to the layout
 *    they sit in -- exactly the "don't need layout" case above.
 *  - mc:Fallback (the VML fallback copy of a text box Word writes
 *    alongside the DrawingML original -- spike finding 4(a)): stripped
 *    before extraction, specifically to avoid reading every text box's
 *    content TWICE and duplicating it in the prompt.
 *
 * SIZE LIMITS (review fix 1, 2026-12-15 -- blocking, denial-of-service).
 * Before this fix, extractDocxText called `unzipSync(bytes)` with no
 * filter, so EVERY entry in the zip was eagerly inflated into memory,
 * including the ~99% of a .docx this module never reads (media, fonts,
 * embedded objects). The reviewer measured a 409 KB upload (one tiny
 * document.xml, one padded word/media/pad.bin) costing +403 MB RSS and
 * ~1s of BLOCKED EVENT LOOP -- at MAX_RESUME_SIZE_BYTES (10 MB,
 * src/resumes/config.ts) that extrapolates to an OOM of the whole API
 * process, i.e. denial of service for every user, not just the one
 * uploading. Separately, a 150 KB upload with a 44 MB document.xml
 * produced tens of millions of characters of extracted text, sent
 * verbatim to Anthropic in a text block, once per job in a scoring batch.
 * This is exactly the hazard this module's own header above cites to
 * justify rejecting LibreOffice ("a new attack surface for arbitrary user
 * files") -- it just hadn't been applied to itself.
 *
 * Two independent caps now exist, both BEFORE the expensive step they
 * guard:
 *  - MAX_DOCUMENT_XML_INFLATED_BYTES, checked via fflate's `filter` using
 *    the zip entry's declared (pre-inflation) `originalSize`, so an
 *    oversized or non-document.xml entry is never decompressed at all --
 *    this is what fixes the RSS/event-loop hazard.
 *  - MAX_EXTRACTED_TEXT_CHARS, checked on the decoded text BEFORE the
 *    final trim/empty check, so an adversarial document.xml that is
 *    almost entirely one giant `<w:t>` run (and so stays under the first
 *    cap while still producing an enormous string) can't reach the
 *    Anthropic call either.
 * Both limits are generous relative to a real resume and nowhere near the
 * sizes that caused the measured damage -- see each constant's own
 * comment for the specific numbers.
 */

/** The content type a browser/OS sends for a modern Word document. */
export const DOCX_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * The one part this module reads and the one part src/resumes/docx-edit.ts
 * writes. Exported for the writer, which must cover exactly the same ground
 * the reader numbers -- see the paragraph-counting convention below,
 * point (e).
 */
export const DOCUMENT_XML_PART = "word/document.xml";

/**
 * Upper bound on word/document.xml's INFLATED (uncompressed) size, checked
 * against the zip entry's declared `originalSize` before fflate inflates
 * anything (see this module's header comment, "SIZE LIMITS").
 *
 * 5 MiB. A real resume's document.xml -- even a multi-page one with tables,
 * headers and heavy formatting -- is virtually always well under 1 MB: the
 * bulk of a resume's visible text is a few thousand characters, and OOXML's
 * per-run markup overhead, while real, doesn't multiply that into megabytes.
 * 5 MiB leaves an order of magnitude of headroom for a document.xml
 * genuinely more complex than anything a resume plausibly is, while being
 * tiny next to MAX_RESUME_SIZE_BYTES (10 MB, the whole upload's cap) -- so
 * even a crafted entry that lies about its declared size up to this limit
 * inflates to something the process can absorb trivially, nowhere near the
 * 403 MB/~1s the reviewer measured with no cap at all.
 */
export const MAX_DOCUMENT_XML_INFLATED_BYTES = 5 * 1024 * 1024;

/**
 * Upper bound on the FINAL extracted text's length, checked after decoding
 * and paragraph extraction, before the empty-string check (see this
 * module's header comment, "SIZE LIMITS"). A resume's visible text is
 * normally a few thousand characters; 200,000 is generous enough to never
 * reject a real one (even an unusually long multi-page CV) while staying
 * far below the token cost of the 44 MB/tens-of-millions-of-characters
 * case the reviewer demonstrated, and far below MAX_DOCUMENT_XML_INFLATED_BYTES
 * itself, so a document.xml that is almost entirely one oversized `<w:t>`
 * run still gets caught here even though it passed the first cap.
 */
export const MAX_EXTRACTED_TEXT_CHARS = 200_000;

/**
 * Cheap pre-check: every zip (and so every .docx) starts with this local
 * file header signature. Mirrors src/resumes/analysis.ts's looksLikePdf --
 * same shape, same reasoning (catch an obviously-wrong upload before doing
 * any real parsing work on it).
 */
export function looksLikeDocxZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).toString("latin1") === "PK\u0003\u0004";
}

/**
 * Whether `bytes` is STRUCTURALLY a Word package: a readable zip whose
 * central directory contains a `word/document.xml` entry. Added by ticket
 * 87295d9, which enforces ".docx only" at both upload doors
 * (src/resumes/upload-format.ts) and needs a byte-level check a renamed
 * file cannot talk its way past -- the declared content type is
 * client-controlled, so an allowlist on it alone is a usability guard, not
 * a security one.
 *
 * STRUCTURE ONLY, DELIBERATELY -- this is not extractDocxTextWithReason
 * with the text thrown away, and it must not become that. The door's
 * question is "is this the format we accept?", which is decidable from the
 * package's shape; "could we read any words out of it?" and "is it too big
 * to send to Claude?" are ANALYSIS outcomes (`not_a_docx`,
 * `docx_too_large`), reported after a file is accepted and surfaced to the
 * user by ticket b112061. Refusing an oversized-but-genuine .docx at the
 * door would also quietly re-scope MAX_DOCUMENT_XML_INFLATED_BYTES from
 * "what we will parse" into "what we will store", which nobody decided.
 *
 * INFLATES NOTHING. The `filter` callback below always returns false, so
 * fflate reads every entry's NAME from the zip's central directory and
 * decompresses none of them -- the same pre-inflation filter seam review
 * fix 1 added above, used here for its cheapest possible case. Measured on
 * the probe for this ticket: zero entries inflated for a real .docx, and
 * `unzipSync` throws "invalid zip data" (caught below) for a PDF, an empty
 * buffer and a truncated zip alike.
 */
export function hasDocxDocumentPart(bytes: Buffer): boolean {
  if (!looksLikeDocxZip(bytes)) return false;

  let found = false;
  try {
    unzipSync(bytes, {
      filter: (file) => {
        if (file.name === DOCUMENT_XML_PART) found = true;
        // Never true: presence is read off the central directory, and
        // inflating the part to answer "does it exist" would hand an
        // unauthenticated caller the exact memory/event-loop cost review
        // fix 1 removed.
        return false;
      },
    });
  } catch {
    return false;
  }
  return found;
}

/**
 * Why a .docx failed to produce text -- a FIXED code, safe to log, same
 * posture as ResumeAnalysisError/ResumeAnalysisOutcome's reason codes in
 * src/resumes/analysis.ts. Exported (cheap follow-up on b16765a's review,
 * 2026-12-15) so a caller that cares WHY -- today, analyze()'s "skipped"
 * outcome -- can say so, rather than collapsing every failure into one
 * reason.
 *
 *  - "not_a_docx": not a zip, a zip with no `word/document.xml` part, a
 *    part that failed to decode, or one whose extracted text is
 *    empty/whitespace-only (e.g. a blank page, or a file that's some
 *    other zip-based format entirely). This resume genuinely has nothing
 *    this module can read.
 *  - "docx_too_large": `word/document.xml` declared an inflated size over
 *    MAX_DOCUMENT_XML_INFLATED_BYTES, or its extracted text exceeded
 *    MAX_EXTRACTED_TEXT_CHARS (see each constant's own comment). Kept
 *    SEPARATE from "not_a_docx" because collapsing the two was actively
 *    misleading: a resume that trips a cap is a perfectly valid .docx --
 *    reporting "not_a_docx" for it told a debugging human the wrong thing
 *    about a real CV that simply happens to be unusually large, not
 *    unreadable.
 */
export type DocxExtractionFailure = "not_a_docx" | "docx_too_large";

/** `extractDocxTextWithReason`'s result: either the extracted text, or
 * `null` plus the specific `DocxExtractionFailure` that produced it. */
export interface DocxExtractionResult {
  text: string | null;
  failure: DocxExtractionFailure | null;
}

/**
 * Extracts the visible body text of a .docx file's main document part, one
 * paragraph per line, plus WHY extraction failed when it does -- see
 * DocxExtractionFailure's own doc comment for the two reasons and why
 * they're kept distinct. `extractDocxText` below is the same thing,
 * collapsed to `string | null`, for the one caller (src/matching/
 * scoring.ts) that only needs to know whether text came back, not why it
 * didn't.
 *
 * THE GUARD THIS FUNCTION EXISTS TO ENFORCE (spike finding, "guard-test"):
 * fflate's `unzipSync` does NOT throw for a well-formed zip that simply
 * lacks `word/document.xml` -- a lookup of a missing key just reads back
 * `undefined`, which would otherwise silently become an empty string
 * rather than a caught error, and callers would see "a resume with no
 * text" instead of "this upload could not be read". Checked explicitly
 * below rather than trusted to naturally throw.
 */
export function extractDocxTextWithReason(bytes: Buffer): DocxExtractionResult {
  const part = readDocumentXml(bytes);
  if (part.xml === null) return { text: null, failure: part.failure };

  const text = extractBodyText(part.xml).trim();
  if (text === "") return { text: null, failure: "not_a_docx" };
  if (text.length > MAX_EXTRACTED_TEXT_CHARS) return { text: null, failure: "docx_too_large" };
  return { text, failure: null };
}

/**
 * Pulls `word/document.xml` out of a .docx as a string, or reports why it
 * could not -- the unzip-and-decode half of extraction, factored out
 * (ticket 97f8a46) so the paragraph-handle reader below applies EXACTLY the
 * same size caps, the same missing-part guard and the same failure codes.
 * A second copy of this would be a second place for those caps to drift.
 */
function readDocumentXml(bytes: Buffer): {
  xml: string | null;
  failure: DocxExtractionFailure | null;
} {
  if (!looksLikeDocxZip(bytes)) return { xml: null, failure: "not_a_docx" };

  // Set by the filter callback below when word/document.xml exists but
  // its DECLARED (pre-inflation) size already exceeds the cap -- the
  // ONLY way, from here, to tell "document.xml is oversized" apart from
  // "document.xml isn't present at all" once both have produced the same
  // `files[DOCUMENT_XML_PART] === undefined` outcome below.
  let oversizedDocumentXml = false;

  let files: Record<string, Uint8Array>;
  try {
    // Review fix 1 (b16765a): filter BEFORE inflating, not after. Only
    // word/document.xml is ever decompressed -- every other entry (media,
    // fonts, embedded objects, the ~99% of a real .docx this module never
    // reads) is skipped by fflate without being touched, and even
    // document.xml itself is skipped if its DECLARED (pre-inflation) size
    // already exceeds the cap. `originalSize` comes straight from the
    // zip's central directory, so this check costs nothing -- no bytes
    // are inflated to make it.
    files = unzipSync(bytes, {
      filter: (file) => {
        if (file.name !== DOCUMENT_XML_PART) return false;
        if (file.originalSize > MAX_DOCUMENT_XML_INFLATED_BYTES) {
          oversizedDocumentXml = true;
          return false;
        }
        return true;
      },
    });
  } catch {
    return { xml: null, failure: "not_a_docx" };
  }

  const documentXmlBytes = files[DOCUMENT_XML_PART];
  if (documentXmlBytes === undefined) {
    return { xml: null, failure: oversizedDocumentXml ? "docx_too_large" : "not_a_docx" };
  }

  try {
    return { xml: strFromU8(documentXmlBytes), failure: null };
  } catch {
    return { xml: null, failure: "not_a_docx" };
  }
}

/**
 * Same extraction as extractDocxTextWithReason, collapsed to `string |
 * null` for callers that only need to know whether text came back, not
 * why it didn't -- today, src/matching/scoring.ts's createClaudeScoreJob,
 * which already has its own catch-all UNSCORED resolution for any
 * unreadable resume regardless of cause.
 */
export function extractDocxText(bytes: Buffer): string | null {
  return extractDocxTextWithReason(bytes).text;
}

/**
 * ==========================================================================
 * THE SHARED PARAGRAPH-COUNTING CONVENTION (ticket 97f8a46)
 * ==========================================================================
 *
 * Everything below this point is ONE walk of one OOXML part, and it is the
 * only place in the app that decides what counts as a paragraph or what
 * number it gets. Three things read it:
 *
 *   1. extractBodyText (this file) -- the joined text analysis and scoring
 *      have always used.
 *   2. extractDocxParagraphs (this file) -- the `{part, paragraphIndex,
 *      text}` handles src/resumes/tailoring.ts consumes.
 *   3. src/resumes/docx-edit.ts -- the writer that splices an approved
 *      replacement back into the user's own file.
 *
 * THEY SHARE IT ON PURPOSE, and the purpose is the whole point of this
 * ticket. The tailoring engine anchors every change to
 * `{part, paragraphIndex, expectedText}` and REFUSES when the index and the
 * text disagree. If the producer of a handle counted paragraphs even
 * slightly differently from the consumer -- a text-box paragraph included
 * or skipped, an mc:Fallback duplicate counted once or twice, an empty
 * paragraph numbered or not -- then every anchor refuses, the feature
 * produces nothing, and NO ERROR POINTS AT THE CAUSE. Two walks that agree
 * by convention are two walks that can drift; one walk cannot.
 *
 * THE CONVENTION, stated so a test can pin it (test/docx-round-trip.test.ts
 * does, and fails if either side's counting changes):
 *
 *   a. A paragraph is a `<w:p>` element, counted WHERE IT OPENS. Nesting is
 *      real -- a text box's paragraphs live inside the enclosing
 *      paragraph's own `<w:p>...</w:p>` span -- so "where it opens" and
 *      "where it closes" give different orders, and this is the opening
 *      one (the spike's "ordered by start position").
 *   b. Indices are 0-based and CONSECUTIVE over every counted paragraph in
 *      the part, blank ones included. A blank paragraph is a real `<w:p>`
 *      in the file and occupies its number; tailoring.ts's
 *      selectTailoringParagraphs drops blanks from what the model SEES
 *      while keeping every surviving paragraph's own index, which only
 *      works if the numbering here is absolute rather than
 *      blank-compacted.
 *   c. `<w:p/>` -- the self-closing empty paragraph Word really writes,
 *      attributes and all -- is counted, and does NOT become the enclosing
 *      paragraph for anything that follows it.
 *   d. mc:Fallback paragraphs are NOT counted and NOT numbered. Word writes
 *      a text box twice, verbatim: once under mc:Choice (DrawingML, what
 *      modern Word renders) and once under mc:Fallback (VML, for older
 *      readers). Counting both would show the model every text box twice
 *      and let a reviewer approve the same sentence twice (spike 7506927
 *      finding 4(a): a naive walk saw 18 paragraphs where the document has
 *      12). They are still COLLECTED, in `fallbackParagraphs`, because the
 *      writer has to update the twin of any paragraph it edits or the
 *      document ends up disagreeing with itself.
 *   e. Only `word/document.xml` is walked. Headers, footers and footnotes
 *      are out of scope for the reader (see this module's header comment),
 *      so they are out of scope for the writer too -- a handle for any
 *      other part is refused rather than edited, which keeps the two halves
 *      covering exactly the same ground.
 *
 * WHY A TAG SCANNER AND NOT AN XML LIBRARY. Unchanged from spike 7506927:
 * parsing document.xml into a DOM and reserializing it is itself a
 * formatting risk, because namespace prefixes, attribute order,
 * self-closing style and whitespace are all things Word wrote on purpose.
 * The writer splices bytes into the original string, which is why only one
 * part of the package changes. The reader needs no such precision, but it
 * must agree with the writer about what a paragraph is, so it uses the
 * same walk rather than a simpler one of its own.
 */

/** A `<w:r>` run, for the writer: the formatting the splice inherits. */
export interface DocxRun {
  /** The run's `<w:rPr>...</w:rPr>` verbatim, or null if it has none. */
  rPr: string | null;
  /** Inside a `<w:hyperlink>`: text written here inherits the link. */
  inHyperlink: boolean;
}

/**
 * One contribution to a paragraph's visible text, with the byte offsets it
 * came from so an edit can be a splice rather than a reserialization.
 *
 *  - `kind: "text"` is a `<w:t>` element. [`elementStart`, `elementEnd`)
 *    brackets the whole element, which is what the writer replaces.
 *  - `kind: "atom"` is a `<w:tab/>`, `<w:br/>` or `<w:cr/>`: one visible
 *    character of layout that is NOT text content. The writer refuses a
 *    span that crosses one, because splicing over it would destroy the tab
 *    or line break.
 */
export interface DocxTextPiece {
  kind: "text" | "atom";
  /** Offset of the piece's first visible character within the paragraph. */
  textStart: number;
  /** Offset just past its last visible character. */
  textEnd: number;
  /** Offset of the element's `<`. */
  elementStart: number;
  /** Offset just past the element's final `>`. */
  elementEnd: number;
  /** The run this piece sits in, when it sits in one. */
  run: DocxRun | null;
}

/** One paragraph, as both halves of the round trip count them. */
export interface DocxWalkParagraph {
  /** Per convention (b). -1 for an mc:Fallback paragraph, which has none. */
  paragraphIndex: number;
  /** The visible text, exactly as extractBodyText reads it. */
  text: string;
  pieces: DocxTextPiece[];
  /** Inside a `<w:txbxContent>` -- i.e. a text box, which has a twin. */
  inTextBox: boolean;
  /**
   * The ordinal of the enclosing `<mc:AlternateContent>`, zero-based in
   * document order, or null outside one. A text box's `mc:Choice` copy and
   * its `mc:Fallback` twin sit inside the SAME `mc:AlternateContent`
   * element (Choice first, Fallback second), so this is a stable key for
   * pairing them: pairing by identical TEXT instead is wrong whenever two
   * different text boxes repeat a word, which is exactly ticket 10d38bc's
   * gap C. Assigned once, here, so the writer never has to re-walk tags to
   * answer "which twin is this paragraph's".
   */
  twinGroup: number | null;
  /**
   * ==========================================================================
   * THE STRUCTURAL FIELDS BELOW EXIST FOR INSERTION (ticket 63dc09e)
   * ==========================================================================
   *
   * Substitution needs only the `<w:t>` offsets above: it rewrites text
   * inside runs that already exist. INSERTION has to write a whole new
   * `<w:p>` element, which means it needs to know where this paragraph's
   * element ends (the splice point) and what its paragraph properties look
   * like (the formatting the new paragraph copies). Those are facts about
   * the file that only this walk is in a position to record, and
   * re-deriving them in the writer would be a second walk that can drift
   * from this one -- exactly what the convention block above exists to
   * prevent.
   *
   * The paragraph's open tag verbatim, e.g. `<w:p w:rsidR="00AB12CD">` or
   * `<w:p/>`. Reused verbatim on an inserted sibling so the new element
   * carries the same optional editing-session ids the rest of the document
   * does, rather than looking like a tool wrote it.
   */
  openTagRaw: string;
  /** Offset of this paragraph's `<`. */
  elementStart: number;
  /**
   * Offset just past this paragraph's `</w:p>` -- or past `<w:p/>` for the
   * self-closing form (convention (c)).
   *
   * THIS IS THE INSERTION SPLICE POINT, and the single most important
   * property of splicing there rather than rebuilding: the byte right after
   * a paragraph's close is inside whatever element the paragraph itself
   * lived in -- the same `<w:tc>`, the same `<w:txbxContent>`, the same
   * `<w:body>` -- so a new `<w:p>` written at this offset is structurally a
   * SIBLING of this one, with no containment logic anywhere and no way for
   * it to land in the wrong container.
   */
  elementEnd: number;
  /**
   * This paragraph's own `<w:pPr>...</w:pPr>` verbatim, or null when it has
   * none. `<w:pPr>` nested inside a `<w:pPrChange>` is not this -- the scan
   * is depth-aware, so a tracked properties change cannot be mistaken for
   * the paragraph's live properties.
   */
  pPrXml: string | null;
  /** [`pPrStart`, `pPrEnd`) brackets that element; both -1 when there is none. */
  pPrStart: number;
  pPrEnd: number;
  /**
   * Its `<w:pPr>` carries a `<w:sectPr>`: this is the LAST paragraph of a
   * section, and the section break lives in its paragraph mark.
   *
   * An insertion after such a paragraph lands in the NEXT section, under
   * that section's column count, page size and margins -- so the writer
   * refuses it (spike 0641e62). Nicole ruled the remedy acceptable on her
   * own resume in Word (ccec216 Q2): anchor one paragraph earlier and flag
   * it as moved, which is what the engine does with this flag.
   */
  endsSection: boolean;
}

/** The result of walking one part. Only `paragraphs` is numbered. */
export interface DocxWalk {
  paragraphs: DocxWalkParagraph[];
  /** mc:Fallback duplicates, unnumbered. See convention (d). */
  fallbackParagraphs: DocxWalkParagraph[];
}

/**
 * One element tag, as the scanner below yields it. Exported alongside
 * scanDocxTags because src/resumes/docx-geometry.ts needs the same
 * attribute-safe scan to find text-box shapes, and a second scanner of its
 * own would be a second thing that can disagree with this one about where
 * an element starts -- the same reason this module owns THE paragraph walk
 * rather than letting reader and writer each have one.
 */
export interface ScannedTag {
  name: string;
  kind: "open" | "close" | "void";
  /** Offset of `<`. */
  start: number;
  /** Offset just past `>`. */
  end: number;
  attrs: string;
}

/**
 * Yields every element tag in `xml`, in order. Attribute values are allowed
 * to contain `>` (the quoted-string alternatives in the pattern consume
 * them), which is the one thing a naive `/<[^>]*>/` gets wrong on real Word
 * output. Text CONTENT can never contain a bare `<`, so nothing inside a
 * `<w:t>` can be mistaken for a tag.
 */
export function* scanDocxTags(xml: string): Generator<ScannedTag> {
  const pattern = /<(\/?)([A-Za-z_][\w.:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: a stateful regex walk that has to branch on open/close/void per match; matchAll cannot express it.
  while ((match = pattern.exec(xml)) !== null) {
    const [raw, closing, name, attrs] = match;
    yield {
      name,
      kind: closing === "/" ? "close" : /\/\s*$/.test(attrs) ? "void" : "open",
      start: match.index,
      end: match.index + raw.length,
      attrs,
    };
  }
}

/**
 * ==========================================================================
 * TRACKED CHANGES AND CONTENT CONTROLS MUST BE REFUSED (ticket 5a9f908)
 * ==========================================================================
 *
 * Spike 7506927 named this a required constraint in its own findings
 * ("tracked changes and content controls must be refused") and nothing on
 * `main` ever implemented it: docx-insert.ts strips `w:pPrChange` from a
 * CLONED paragraph (so an inserted bullet doesn't inherit a revision
 * nobody made), but nothing anywhere declined to edit a document that
 * HAS one. The two problems look similar and are not: stripping a clone
 * is a local, narrow correctness fix for one new paragraph; refusing is a
 * whole-document decision about whether this file is safe to edit at all.
 * See docx-insert.ts's header, "RECONCILING WITH THE REFUSAL BELOW", for
 * why both now coexist without contradiction.
 *
 * WHY THIS MATTERS: a .docx with tracked changes carries two versions of
 * its text at once (the live wording AND whatever a `w:del` marked
 * deleted, still sitting in the file), and a paragraph handle anchored
 * against it can land on text the finished document's reader never sees.
 * A content control (`w:sdt`) is a smaller version of the same problem --
 * the control's own XML governs what Word displays, and rewriting the
 * `w:t` inside one can be silently discarded or break the control.
 *
 * WHAT IS DETECTED, exactly per the ticket's list: the tracked-change
 * elements `w:ins`, `w:del`, `w:moveFrom`, `w:moveTo`, `w:pPrChange`,
 * `w:rPrChange`, and the content-control wrapper `w:sdt`. `w:sdtContent`
 * (the control's own content region) is deliberately NOT a separate check
 * -- it is a child of `w:sdt` by the schema (`CT_SdtBlock`/`CT_SdtRun`),
 * so it can never appear without an enclosing `w:sdt` and checking the
 * wrapper alone is not a narrower check, just a less redundant one.
 *
 * HOW MATCHING IS DONE, and the two traps the ticket calls out by name:
 *
 *  1. ELEMENT NAMES, NOT SUBSTRINGS. `scanDocxTags` tokenises the XML into
 *     whole element names (`w:insideH` and `w:ins` are two different
 *     strings to it), so a `Set.has` lookup here cannot fire on
 *     `w:insideH`/`w:insideV` (the table-border elements) or on anything
 *     merely containing one of these names as a substring -- unlike a
 *     naive `/w:ins\b/` regex, which a word-boundary alone does not save,
 *     because `w:insideH`'s "ins" IS followed by a word character
 *     boundary-adjacent "ide", not by `\b` -- actually safe either way
 *     with `\b`, but tokenising is the check this module already owns and
 *     trusts, so it is reused rather than growing a second regex family.
 *  2. mc:Choice/mc:Fallback TWINS ARE NOT A PROBLEM HERE, unlike counting.
 *     A text box's body can be written twice (once per branch), so a
 *     COUNT of hazard elements would double-report -- but this is a
 *     PRESENCE check, not a count, and `scanDocxTags` walks every tag in
 *     the part regardless of which branch it sits under. A hazard element
 *     that exists only inside `mc:Fallback` (which walkDocxParagraphs's
 *     TEXT extraction deliberately skips, convention (d)) is still seen
 *     here, because this function does not filter by branch depth at
 *     all -- it would be wrong to inherit the text-extraction skip rule
 *     for a structural safety check whose job is "does this construct
 *     exist anywhere in the file", not "what does the reader see".
 *  3. PARAGRAPH-MARK REVISIONS. `w:ins`/`w:del` can wrap a run OR sit as
 *     the paragraph mark's own revision inside `<w:pPr><w:rPr>` -- both
 *     are just occurrences of the element name to a flat tag scan, so
 *     both are caught with no special-casing.
 *
 * PRIORITY WHEN A DOCUMENT HAS BOTH: tracked changes wins. It is the more
 * dangerous construct (two versions of the SAME text, one of them
 * supposedly gone) and the ticket's own hazard list orders it first.
 */
export type DocxContentHazardReason = "tracked_changes" | "content_control";

/** Element names whose presence anywhere in the part means the document
 * carries tracked changes. See this section's header, point 3, for why a
 * flat tag scan already catches the paragraph-mark-revision case. */
const TRACKED_CHANGE_ELEMENT_NAMES = new Set([
  "w:ins",
  "w:del",
  "w:moveFrom",
  "w:moveTo",
  "w:pPrChange",
  "w:rPrChange",
]);

/** `w:sdtContent` is deliberately not listed -- see this section's header. */
const CONTENT_CONTROL_ELEMENT_NAME = "w:sdt";

/**
 * Whether `xml` (a part's full text, almost always `word/document.xml`)
 * contains a tracked change or a content control, and which -- `null` when
 * neither is present. One pass over `scanDocxTags`, same cost class as the
 * paragraph walk this part already gets.
 */
export function detectDocxContentHazard(xml: string): DocxContentHazardReason | null {
  let sawTrackedChange = false;
  let sawContentControl = false;
  for (const tag of scanDocxTags(xml)) {
    if (TRACKED_CHANGE_ELEMENT_NAMES.has(tag.name)) {
      sawTrackedChange = true;
      // Tracked changes outrank content controls (see this section's
      // header); once seen, nothing else this scan could find changes the
      // answer, so there's no reason to keep walking a possibly large part.
      break;
    }
    if (tag.name === CONTENT_CONTROL_ELEMENT_NAME) sawContentControl = true;
  }
  if (sawTrackedChange) return "tracked_changes";
  if (sawContentControl) return "content_control";
  return null;
}

/** Visible characters contributed by an element that is not `<w:t>`. */
const ATOM_CHARACTERS = new Map<string, string>([
  ["w:tab", "\t"],
  ["w:br", "\n"],
  ["w:cr", "\n"],
]);

/**
 * THE walk. See the convention block above for what it counts and why.
 *
 * MALFORMED-XML BEHAVIOUR, inherited from the depth-aware mc:Fallback
 * stripper this replaced (b16765a review fixes N2/N3, both of which need
 * markup a user can craft and Word never emits):
 *  - An UNTERMINATED `<mc:Fallback>` suppresses the paragraphs inside it to
 *    end of part, rather than doubling anything. The predecessor left the
 *    span's raw XML in place and then found no `<w:t>` inside it, reaching
 *    the same visible text by a different route; what must not happen --
 *    and does not -- is the document prefix being emitted twice.
 *  - A STRAY `</mc:Fallback>` with nothing open is ignored outright: depth
 *    never goes negative, so it cannot cancel a later real open or hide the
 *    text around it.
 */
export function walkDocxParagraphs(xml: string): DocxWalk {
  const paragraphs: DocxWalkParagraph[] = [];
  const fallbackParagraphs: DocxWalkParagraph[] = [];
  /** Open `<w:p>` elements, innermost last (an mc:Fallback one included). */
  const openParagraphs: DocxWalkParagraph[] = [];
  /** Open `<w:r>` runs, innermost last -- runs nest inside mc:Choice. */
  const openRuns: DocxRun[] = [];
  let fallbackDepth = 0;
  let hyperlinkDepth = 0;
  let textBoxDepth = 0;
  /**
   * Ordinals of the `<mc:AlternateContent>` elements currently open,
   * outermost first -- a stack rather than one counter because a grouped
   * shape can nest one `mc:AlternateContent` inside another's `mc:Choice`.
   * The stack only keeps the OUTER ordinal available to restore once the
   * inner element closes, so a paragraph after the inner one still gets
   * tagged with the outer group rather than inheriting the inner's. The
   * top of the stack is what a paragraph opening right now is tagged
   * with; see `DocxWalkParagraph.twinGroup`.
   *
   * THIS DOES NOT MAKE NESTING SAFE FOR TWIN PAIRING (ticket ec7a8e4, gap
   * B) -- it only stops nesting from corrupting the OUTER group's own
   * numbering. A paragraph inside the inner `mc:AlternateContent` is
   * tagged with the INNER ordinal only (the top of the stack), never the
   * outer one too, so `findTwinParagraph` can sync that paragraph with
   * the inner Fallback but has no key at all back to the outer Fallback.
   * Editing such a paragraph leaves the outer Fallback showing stale text
   * (verified on an invented fixture), where identical-text pairing used
   * to sync both because it searched by content rather than by group.
   */
  const alternateContentStack: number[] = [];
  let nextAlternateContentOrdinal = 0;
  /**
   * `<w:pPr>` nesting. A `<w:pPrChange>` -- a tracked change to a
   * paragraph's properties -- contains a complete `<w:pPr>` of its own, so
   * the FIRST `</w:pPr>` after a paragraph's properties open is not
   * necessarily that paragraph's. Counting depth is the difference between
   * cloning a paragraph's live properties and cloning a revision of them.
   */
  let pPrDepth = 0;
  let pPrStart = -1;
  let pPrOwner: DocxWalkParagraph | null = null;

  const makeParagraph = (counted: boolean, tag: ScannedTag): DocxWalkParagraph => {
    const paragraph: DocxWalkParagraph = {
      paragraphIndex: counted ? paragraphs.length : -1,
      text: "",
      pieces: [],
      inTextBox: textBoxDepth > 0,
      twinGroup: alternateContentStack.length > 0 ? (alternateContentStack.at(-1) ?? null) : null,
      openTagRaw: xml.slice(tag.start, tag.end),
      elementStart: tag.start,
      // The void form is its own end. For an open tag this is provisional
      // and is overwritten when `</w:p>` arrives; a paragraph whose close
      // never comes (malformed input) keeps it, which still names an offset
      // inside the part rather than an invalid one.
      elementEnd: tag.end,
      pPrXml: null,
      pPrStart: -1,
      pPrEnd: -1,
      endsSection: false,
    };
    (counted ? paragraphs : fallbackParagraphs).push(paragraph);
    return paragraph;
  };

  for (const tag of scanDocxTags(xml)) {
    switch (tag.name) {
      case "mc:AlternateContent":
        if (tag.kind === "open") {
          alternateContentStack.push(nextAlternateContentOrdinal++);
        } else if (tag.kind === "close" && alternateContentStack.length > 0) {
          alternateContentStack.pop();
        }
        continue;
      case "mc:Fallback":
        if (tag.kind === "open") fallbackDepth++;
        // Never below zero: a stray close cannot cancel a later real open.
        else if (tag.kind === "close" && fallbackDepth > 0) fallbackDepth--;
        continue;
      case "w:hyperlink":
        if (tag.kind === "open") hyperlinkDepth++;
        else if (tag.kind === "close" && hyperlinkDepth > 0) hyperlinkDepth--;
        continue;
      case "w:txbxContent":
        if (tag.kind === "open") textBoxDepth++;
        else if (tag.kind === "close" && textBoxDepth > 0) textBoxDepth--;
        continue;
      case "w:p":
        if (tag.kind === "void") {
          // Convention (c): counted, but never becomes the enclosing
          // paragraph -- it has no body for anything to be inside of.
          makeParagraph(fallbackDepth === 0, tag);
        } else if (tag.kind === "open") {
          // An mc:Fallback paragraph is still OPENED and still accumulates
          // its own text -- it just goes to the unnumbered list, where the
          // writer can find it to keep the twin in step.
          openParagraphs.push(makeParagraph(fallbackDepth === 0, tag));
        } else {
          const closed = openParagraphs.pop();
          // Where an insertion after this paragraph splices in.
          if (closed !== undefined) closed.elementEnd = tag.end;
        }
        continue;
      case "w:pPr":
        // The properties themselves are not swallowed: their children keep
        // being scanned exactly as before, so nothing else in this walk
        // changes. Only the element's own extent is recorded.
        if (tag.kind === "open") {
          if (pPrDepth === 0) {
            pPrStart = tag.start;
            pPrOwner = openParagraphs.at(-1) ?? null;
          }
          pPrDepth++;
        } else if (tag.kind === "close") {
          if (pPrDepth > 0) {
            pPrDepth--;
            // Only the OUTERMOST close ends the paragraph's own properties;
            // an inner one belongs to a `<w:pPrChange>`.
            if (pPrDepth === 0) {
              if (pPrOwner !== null && pPrOwner.pPrXml === null) {
                const pPrXml = xml.slice(pPrStart, tag.end);
                pPrOwner.pPrXml = pPrXml;
                pPrOwner.pPrStart = pPrStart;
                pPrOwner.pPrEnd = tag.end;
                pPrOwner.endsSection = /<w:sectPr[\s/>]/.test(pPrXml);
              }
              pPrOwner = null;
            }
          }
        } else if (pPrDepth === 0) {
          // `<w:pPr/>`: legal and empty. Recorded so the writer sees an
          // existing, clonable (if pointless) properties element rather
          // than none at all.
          const owner = openParagraphs.at(-1) ?? null;
          if (owner !== null && owner.pPrXml === null) {
            owner.pPrXml = xml.slice(tag.start, tag.end);
            owner.pPrStart = tag.start;
            owner.pPrEnd = tag.end;
          }
        }
        continue;
      case "w:r":
        if (tag.kind === "open") {
          openRuns.push({ rPr: null, inHyperlink: hyperlinkDepth > 0 });
        } else if (tag.kind === "close") {
          openRuns.pop();
        }
        continue;
      case "w:rPr": {
        // Belongs to the innermost open run. A `<w:pPr><w:rPr>` has no run
        // open yet, so it is ignored, which is correct: it is the
        // paragraph mark's formatting, not any run's.
        const run = openRuns.at(-1);
        if (run !== undefined && tag.kind === "open") {
          const close = xml.indexOf("</w:rPr>", tag.end);
          if (close !== -1) run.rPr = xml.slice(tag.start, close + "</w:rPr>".length);
        }
        continue;
      }
      default:
        break;
    }

    // Everything past here contributes visible text, so it needs a counted
    // paragraph to contribute to. Inside an mc:Fallback it goes to that
    // paragraph's unnumbered copy instead -- and if no `<w:p>` is open at
    // all (fallback VML written directly inside the enclosing paragraph's
    // run, as the b16765a review's fix-4 probe does), it is dropped, which
    // is exactly what stripping the fallback span used to achieve.
    const paragraph = openParagraphs.at(-1) ?? null;
    if (paragraph === null) continue;
    if (fallbackDepth > 0 && paragraph.paragraphIndex !== -1) continue;

    const run = openRuns.at(-1) ?? null;

    if (tag.name === "w:t") {
      if (tag.kind === "void") {
        // `<w:t/>`: no characters, but a real element the writer can write
        // a replacement into, so it is kept as a zero-width piece.
        paragraph.pieces.push({
          kind: "text",
          textStart: paragraph.text.length,
          textEnd: paragraph.text.length,
          elementStart: tag.start,
          elementEnd: tag.end,
          run,
        });
      } else if (tag.kind === "open") {
        const close = xml.indexOf("</w:t>", tag.end);
        if (close === -1) continue;
        const decoded = decodeXmlEntities(xml.slice(tag.end, close));
        paragraph.pieces.push({
          kind: "text",
          textStart: paragraph.text.length,
          textEnd: paragraph.text.length + decoded.length,
          elementStart: tag.start,
          elementEnd: close + "</w:t>".length,
          run,
        });
        paragraph.text += decoded;
      }
      continue;
    }

    const atom = ATOM_CHARACTERS.get(tag.name);
    if (atom !== undefined && tag.kind !== "close") {
      paragraph.pieces.push({
        kind: "atom",
        textStart: paragraph.text.length,
        textEnd: paragraph.text.length + atom.length,
        elementStart: tag.start,
        elementEnd: tag.end,
        run,
      });
      paragraph.text += atom;
    }
  }

  return { paragraphs, fallbackParagraphs };
}

/**
 * The joined text analysis and scoring have always used: every paragraph's
 * visible text, one per line, in the convention's order.
 */
function extractBodyText(xml: string): string {
  return walkDocxParagraphs(xml)
    .paragraphs.map((paragraph) => paragraph.text)
    .join("\n");
}

/**
 * `extractDocxParagraphs`'s result: the paragraph handles, or `null` plus
 * why. `failure` is `DocxExtractionFailure` for the same reasons extraction
 * reports (a caller that got text can get handles, and a caller that got
 * `not_a_docx` gets it from both), OR a `DocxContentHazardReason`
 * (ticket 5a9f908) when the document itself is readable but unsafe for the
 * tailoring engine to anchor changes against -- see this function's own
 * comment for why this is the one EXTRACTION path that gets the hazard
 * check and `extractDocxTextWithReason`/`extractDocxText` do not.
 */
export interface DocxParagraphsResult {
  paragraphs: ResumeParagraph[] | null;
  failure: DocxExtractionFailure | DocxContentHazardReason | null;
}

/**
 * The producer half of the tailoring round trip: `word/document.xml`'s
 * paragraphs as `{part, paragraphIndex, text}`, the exact shape
 * src/resumes/tailoring.ts's ResumeParagraph declares (imported as a type
 * above, so a change to that shape is a compile error here rather than a
 * silent mismatch at run time).
 *
 * BLANK PARAGRAPHS ARE RETURNED, with their own indices. Dropping them is
 * the ENGINE's job (selectTailoringParagraphs), and it drops them from what
 * the model sees while keeping every other paragraph's number -- so the
 * numbering handed to it has to be absolute. Compacting it here would
 * renumber every paragraph after the first blank one and refuse every
 * anchor past it.
 *
 * REFUSES A DOCUMENT WITH TRACKED CHANGES OR A CONTENT CONTROL (ticket
 * 5a9f908), checked BEFORE the walk and before any other outcome, so a
 * hazardous document never reaches the model at all -- this function is
 * itself the seam src/resumes/tailored-routes.ts calls before spending an
 * Opus call on /tailored-resume/suggestions. That is deliberately NOT the
 * same seam analysis.ts (title suggestions) and
 * scoring.ts (match scoring) go through -- extractDocxTextWithReason and
 * extractDocxText, below, are UNCHANGED by this ticket. The decision,
 * argued once, in full, rather than repeated at every call site: refusing
 * the TAILORING EDIT (ticket 5a9f908's own scope, both here and in
 * docx-edit.ts's applyApprovedTailoring) is what the spike actually asked
 * for and what the risk in the ticket's own reasoning is about -- an
 * approved change landing on text that is marked deleted, or being
 * silently discarded by a content control. Analysis and scoring read text
 * for a human to react to; nothing they produce gets written back into the
 * user's own file, so leaving them alone does not reproduce the harm this
 * ticket is about.
 *
 * MEASURED on this extractor (opus review, 5a9f908): `extractBodyText`
 * below accumulates visible text from `<w:t>` only (plus
 * `w:tab`/`w:br`/`w:cr`). Per ECMA-376 a deleted run's content is
 * `<w:delText>` (`CT_R`), not `<w:t>`, which is what Word emits; the only
 * way to get deleted wording into this extractor is a `<w:del><w:r><w:t>`,
 * which the schema does not sanction and which no writer this project has
 * seen produces. So a tracked-changes document does NOT degrade by
 * surfacing deleted wording as live: a `<w:del>` paragraph comes back as an
 * EMPTY LINE (its `<w:delText>` contributes nothing), and an unaccepted
 * `<w:ins>` -- which DOES wrap a real `<w:t>` -- comes back as ordinary,
 * present text. (The same mechanism, schema-derived rather than measured
 * here, covers the move pair: `w:moveFrom` carries `delText`, `w:moveTo`
 * carries `w:t`.) What analysis and scoring already saw, before and after
 * this ticket, is the ACCEPTED view: insertions included, deletions
 * excluded -- the single most defensible reading of a tracked document,
 * and not a gap this ticket leaves open. The residuals are cosmetic (line
 * structure only -- a wholly-deleted paragraph reads as a blank line
 * rather than being omitted, and a paragraph-mark deletion
 * (`<w:pPr><w:rPr><w:del/></w:rPr>`) reads as two lines where Word
 * displays one), not the double-reading hazard the edit path is refused
 * over. Widening this reader to detect the hazard anyway is still not
 * done here, because there is no live defect it would fix and no ticket
 * covering a decision to change analysis/scoring behaviour on its own
 * terms.
 */
export function extractDocxParagraphs(bytes: Buffer): DocxParagraphsResult {
  const part = readDocumentXml(bytes);
  if (part.xml === null) return { paragraphs: null, failure: part.failure };

  const hazard = detectDocxContentHazard(part.xml);
  if (hazard !== null) return { paragraphs: null, failure: hazard };

  const walked = walkDocxParagraphs(part.xml).paragraphs;
  const totalChars = walked.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
  // The same two outcomes extraction reports, in the same order, so the
  // two readers cannot disagree about whether a file is usable.
  if (walked.every((paragraph) => paragraph.text.trim() === "")) {
    return { paragraphs: null, failure: "not_a_docx" };
  }
  if (totalChars > MAX_EXTRACTED_TEXT_CHARS) {
    return { paragraphs: null, failure: "docx_too_large" };
  }

  return {
    paragraphs: walked.map((paragraph) => ({
      part: DOCUMENT_XML_PART,
      paragraphIndex: paragraph.paragraphIndex,
      text: paragraph.text,
      // Carried so the ENGINE can move an insertion off a section-ending
      // anchor while the user is still looking at the review card, rather
      // than the WRITER discovering it after approval -- see
      // src/resumes/tailoring.ts's insertion anchoring rule.
      endsSection: paragraph.endsSection,
    })),
    failure: null,
  };
}

/**
 * Escape text for XML content. `&` first, so the escapes this produces are
 * not themselves re-escaped.
 *
 * SHARED BY BOTH WRITERS, and that is the point of it living here rather
 * than in either of them: substitution writes text into an existing `<w:t>`
 * and insertion writes a whole new one, and a `replacementText` or an
 * `insertedText` that literally contains `</w:t></w:p><w:p>` -- which a
 * model could produce, and which is the only way either writer could
 * actually break the document's structure -- has to become visible
 * characters in both. Two copies of this rule are two chances for one of
 * them to be weakened.
 */
export function escapeXmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The handful of entities OOXML text content can contain. Order matters:
 * `&amp;` is decoded LAST, so an escaped "&lt;" in the source (literally
 * the four characters `&amp;lt;`, meaning a literal ampersand followed by
 * "lt;") does not get misread as the two-character entity "&lt;". */
function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}
