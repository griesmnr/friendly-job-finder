import { strFromU8, unzipSync } from "fflate";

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

const DOCUMENT_XML_PART = "word/document.xml";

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
  if (!looksLikeDocxZip(bytes)) return { text: null, failure: "not_a_docx" };

  // Set by the filter callback below when word/document.xml exists but
  // its DECLARED (pre-inflation) size already exceeds the cap -- the
  // ONLY way, from here, to tell "document.xml is oversized" apart from
  // "document.xml isn't present at all" once both have produced the same
  // `files[DOCUMENT_XML_PART] === undefined` outcome below.
  let oversizedDocumentXml = false;

  let files: Record<string, Uint8Array>;
  try {
    // Review fix 1: filter BEFORE inflating, not after. Only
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
    return { text: null, failure: "not_a_docx" };
  }

  const documentXmlBytes = files[DOCUMENT_XML_PART];
  if (documentXmlBytes === undefined) {
    return { text: null, failure: oversizedDocumentXml ? "docx_too_large" : "not_a_docx" };
  }

  let xml: string;
  try {
    xml = strFromU8(documentXmlBytes);
  } catch {
    return { text: null, failure: "not_a_docx" };
  }

  const text = extractBodyText(xml).trim();
  if (text === "") return { text: null, failure: "not_a_docx" };
  if (text.length > MAX_EXTRACTED_TEXT_CHARS) return { text: null, failure: "docx_too_large" };
  return { text, failure: null };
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
 * Walks word/document.xml's paragraphs in document order and concatenates
 * each one's visible text. Deliberately NOT an XML parser (same reasoning
 * as the sibling edit-engine spike's docx-io.mjs: reserializing OOXML is
 * itself a formatting risk) -- here that reasoning degrades to "unnecessary
 * complexity", since nothing is written back, but the pattern-matching
 * approach is kept for consistency and because it is genuinely simpler
 * than standing up a DOM for a read-only walk of one part.
 *
 * DEPTH-AWARE, not a flat split (review fix 3, 2026-12-15 -- blocking).
 * The previous implementation split the whole XML on every `<w:p...>` it
 * saw and truncated each resulting chunk at its FIRST `</w:p>`. That's
 * wrong whenever a `<w:p>` is NESTED inside another one -- which happens
 * for every inline text box: its content lives in its own paragraph(s)
 * inside a `<w:txbxContent>` that sits INSIDE the enclosing paragraph's
 * own `<w:p>...</w:p>` span. A flat split can't tell the inner
 * paragraph's close tag from the outer one's, so it truncates the OUTER
 * paragraph's raw XML at the inner paragraph's close -- silently
 * dropping any outer text that came after the text box in the same
 * paragraph (e.g. "BEFORE <text box> AFTER" loses " AFTER" entirely).
 *
 * The walk below tracks paragraph nesting with an explicit stack: each
 * `<w:p>` is pushed into the output as soon as it's SEEN OPENING (so
 * output order follows where each paragraph starts, not which one
 * happens to close first), and its raw XML is accumulated from
 * possibly-discontiguous slices as the walk passes over it -- the
 * enclosing paragraph's capture simply PAUSES while a nested one is open
 * and RESUMES right after it closes, which is exactly the text the old
 * code lost.
 */
function extractBodyText(xml: string): string {
  const withoutFallback = stripMcFallback(xml);

  // Matches `<w:p>`, `<w:p w:rsidR="...">`, `</w:p>` and the self-closing
  // `<w:p/>`/`<w:p w:rsidR="..."/>`, but never `<w:pPr>` (paragraph
  // PROPERTIES) or similar: after the literal "w:p", the next character
  // must be whitespace, "/" or ">" for any of these alternatives to
  // match, and "P" (as in "pPr") is none of those, so the attempt fails
  // at that position and the regex simply doesn't match there.
  //
  // The attribute group is NON-GREEDY -- `(?:\s[^>]*?)?`, not
  // `(?:\s[^>]*)?` (review fix N1, 2026-12-15 -- required, not
  // deferrable). A GREEDY attribute group swallows the tag's own trailing
  // "/" into the attributes, leaving group 2 (the void marker) unmatched
  // -- so `<w:p w:rsidR="1"/>`, which is exactly the form real Word
  // writes for an empty paragraph (`<w:p w14:paraId="..."
  // w:rsidR="..."/>`), was misclassified as an OPEN tag instead of void.
  // That pushed a stack frame that was never popped by its own tag (there
  // is no separate close for a self-closing element), leaving it to be
  // popped by the NEXT enclosing `</w:p>` instead -- desynchronising the
  // stack without losing any text (the previous comment here claimed
  // this form already matched as void; it did not). Non-greedy stops at
  // the FIRST position where `(\/)?>` can match, which -- since a
  // well-formed attribute value never contains a literal unescaped ">" --
  // is always the tag's true end, so the void slash right before it is
  // found correctly regardless of what the attributes contain.
  const tagPattern = /<(\/)?w:p(?:\s[^>]*?)?(\/)?>/g;

  interface ParagraphFrame {
    raw: string[];
  }
  const paragraphs: ParagraphFrame[] = [];
  const stack: ParagraphFrame[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  // biome-ignore lint/suspicious/noAssignInExpressions: standard matchAll-free regex walk, needed to track open/close pairs with a stack (matchAll can't express that).
  while ((match = tagPattern.exec(withoutFallback)) !== null) {
    const isClose = match[1] === "/";
    const isVoid = match[2] === "/";
    const tagStart = match.index;
    const tagEnd = tagPattern.lastIndex;

    if (isVoid) {
      // `<w:p/>` -- an empty paragraph with no body of its own. Whatever
      // came since the last tag belongs to the innermost paragraph still
      // open, if any (same as for a real open/close pair below); if none
      // is open, that text is outside any paragraph (e.g. between
      // `<w:body>` and the first `<w:p>`) and has never been kept.
      if (stack.length > 0) {
        stack[stack.length - 1].raw.push(withoutFallback.slice(cursor, tagStart));
      }
      paragraphs.push({ raw: [] });
      cursor = tagEnd;
      continue;
    }

    if (!isClose) {
      // Opening a paragraph. Flush the text since the last tag into
      // whichever paragraph is currently innermost (the one THIS new
      // paragraph is nested inside), then start a new frame for it.
      if (stack.length > 0) {
        stack[stack.length - 1].raw.push(withoutFallback.slice(cursor, tagStart));
      }
      const frame: ParagraphFrame = { raw: [] };
      paragraphs.push(frame);
      stack.push(frame);
      cursor = tagEnd;
    } else {
      // Closing a paragraph. Flush the text since the last tag into the
      // paragraph that's closing (always the innermost one open), then
      // pop it so the ENCLOSING paragraph, if any, resumes capturing
      // right after this close tag -- that resumed capture is exactly
      // what fix 3 restores.
      const closing = stack.pop();
      closing?.raw.push(withoutFallback.slice(cursor, tagStart));
      cursor = tagEnd;
    }
  }

  return paragraphs.map((p) => extractParagraphText(p.raw.join(""))).join("\n");
}

/**
 * Removes every `<mc:Fallback>...</mc:Fallback>` span from `xml` --
 * mc:AlternateContent wraps a text box (or any feature with an
 * older-reader fallback: grouped shapes, charts) as TWO copies of the
 * same visible text: mc:Choice (DrawingML, what modern Word renders) and
 * mc:Fallback (VML, for older readers). Dropping the fallback copy avoids
 * reading every such element's content TWICE and duplicating it in the
 * prompt (spike finding 4(a): a naive read saw text-box content twice, 18
 * paragraphs where the document has 12).
 *
 * DEPTH-AWARE, not a non-greedy regex (review fix 4, 2026-12-15 --
 * blocking). The previous implementation was
 * `xml.replace(/<mc:Fallback\b[^>]*>[\s\S]*?<\/mc:Fallback>/g, "")` --
 * non-greedy, so for a Fallback that itself contains a NESTED
 * mc:AlternateContent/mc:Choice/mc:Fallback (a grouped shape, or a chart
 * inside a text box), the match stops at the INNER `</mc:Fallback>`
 * instead of the outer one, leaving everything the outer fallback had
 * AFTER that point -- the rest of the VML duplicate this function exists
 * to remove -- sitting in the text untouched. That is the exact
 * duplication this function exists to prevent, reappearing one level
 * deeper.
 *
 * Fixed by counting depth on `<mc:Fallback>`/`</mc:Fallback>` tags alone
 * (ignoring mc:Choice/mc:AlternateContent, which don't need tracking for
 * this): a removal span starts at the first open tag seen at depth 0 and
 * ends at the close tag that brings the count back to 0, i.e. the TRUE
 * matching close, however many Fallback-within-Fallback levels sit
 * between them -- so everything nested inside an outer Fallback is
 * removed along with it regardless of its own internal structure.
 *
 * TWO MORE BOOKKEEPING BUGS FOUND IN THAT REWRITE (review findings N2/N3,
 * 2026-12-15 -- required; both need malformed XML a user can craft but
 * Word never emits, so neither is reachable from genuine Word output):
 *
 *  - N2, an UNMATCHED open duplicated the document prefix. The previous
 *    version appended `xml.slice(cursor, match.index)` to `result` on
 *    every depth 0->1 transition but never moved `cursor` to match it --
 *    so if that Fallback's matching close was never found (an
 *    unterminated `<mc:Fallback>` running to end of string), the final
 *    `result += xml.slice(cursor)` re-appended that SAME already-flushed
 *    prefix a second time. Strictly worse than the regex this function
 *    replaced, which would simply fail to match an unterminated span and
 *    leave the text undoubled -- and it reintroduced exactly the
 *    doubled-prompt-content failure this function exists to prevent.
 *  - N3, a STRAY close (`</mc:Fallback>` with nothing open) dropped
 *    everything before it. `Math.max(0, depth - 1)` left `depth` at 0
 *    whether it had genuinely just closed something or was already 0, and
 *    the `cursor = match.index + tag.length` line ran on EITHER case --
 *    so a stray close jumped `cursor` past itself and silently discarded
 *    every character before it that had never been flushed into `result`.
 *
 * Both are the same root cause: `cursor` must only move past text that
 * has genuinely been accounted for (either kept, by being appended to
 * `result`, or deliberately dropped as part of a REAL, balanced removal
 * span) -- never past text whose fate hasn't been decided yet, and never
 * past text already flushed once. Fixed by (a) committing `cursor` to the
 * removal span's start THE MOMENT depth goes 0->1, not just appending to
 * `result` and leaving `cursor` stale, and (b) ignoring a close outright
 * (no cursor move, no append) when `depth` is already 0 -- it cannot be
 * closing anything this walk opened.
 *
 * WHAT AN UNTERMINATED OPEN MEANS, DECIDED DELIBERATELY (the review asked
 * for this explicitly): chosen is NO-OP, not strip-to-EOF. Per (a) above,
 * `cursor` is committed to the span's start as soon as it opens but is
 * only ADVANCED past it once a real matching close is found; if end of
 * string is reached first, `cursor` never moved, so the final
 * `result += xml.slice(cursor)` emits that entire unterminated span
 * untouched -- i.e. it is left in place, same as this function's
 * predecessor regex would (silently) do for the same input. Chosen over
 * strip-to-EOF because an unterminated tag is a signal the XML is
 * malformed, not a signal about what the author actually wanted removed;
 * guessing "they meant to close it eventually" and discarding everything
 * after risks losing real resume content that happens to follow a typo'd
 * tag, where leaving it in place risks, at worst, a little stray VML-ish
 * markup text surviving in the output -- the safer failure direction for
 * a function whose job is extracting a resume's content, not validating
 * its XML.
 */
function stripMcFallback(xml: string): string {
  const tagPattern = /<\/?mc:Fallback\b[^>]*>/g;
  let result = "";
  let cursor = 0;
  let depth = 0;
  let match: RegExpExecArray | null;

  // biome-ignore lint/suspicious/noAssignInExpressions: regex walk needs the match object to decide open/close/self-closing, matchAll can't branch mid-iteration this way.
  while ((match = tagPattern.exec(xml)) !== null) {
    const tag = match[0];
    const isClose = tag.startsWith("</");
    const isSelfClosing = !isClose && tag.endsWith("/>");

    if (isSelfClosing) {
      // `<mc:Fallback/>` -- an empty fallback with no body. Nothing to
      // strip inside it and it carries no visible text itself, so it's
      // left exactly where it is; depth is unaffected.
      continue;
    }

    if (!isClose) {
      if (depth === 0) {
        // Entering a removal span: flush everything BEFORE it, then
        // commit `cursor` to the span's own start (fix N2) -- NOT past
        // the open tag itself, since whether the text inside this span
        // gets dropped depends on finding a real matching close below.
        result += xml.slice(cursor, match.index);
        cursor = match.index;
      }
      depth++;
    } else {
      if (depth === 0) {
        // Fix N3: a stray close with nothing open. It cannot be closing
        // anything this walk has opened, so it is ignored outright --
        // no cursor movement, no append -- leaving whatever text
        // surrounds it exactly where it already is.
        continue;
      }
      depth--;
      if (depth === 0) {
        cursor = match.index + tag.length;
      }
    }
  }

  result += xml.slice(cursor);
  return result;
}

/**
 * Pulls visible text out of one paragraph's inner XML: every `<w:t>` run's
 * text content, in order, plus a tab for `<w:tab/>` and a newline for
 * `<w:br/>`/`<w:cr/>` (soft line breaks inside one paragraph). No special
 * handling of run BOUNDARIES or formatting (`<w:rPr>`) -- extraction only
 * needs the words, and Word already writes the right spacing inside each
 * run's own text (`xml:space="preserve"`), so runs can simply be
 * concatenated. See this module's header comment for why that is NOT true
 * for the sibling edit engine, which has to know exactly where one run
 * ends and the next begins.
 */
function extractParagraphText(paragraphXml: string): string {
  const tagPattern = /<w:(t|tab|br|cr)\b([^>]*?)(\/>|>([\s\S]*?)<\/w:\1>)/g;
  let out = "";
  for (const match of paragraphXml.matchAll(tagPattern)) {
    const tag = match[1];
    const inner = match[4];
    if (tag === "t") {
      out += decodeXmlEntities(inner ?? "");
    } else if (tag === "tab") {
      out += "\t";
    } else {
      out += "\n";
    }
  }
  return out;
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
