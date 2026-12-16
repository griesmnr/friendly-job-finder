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
 * is not.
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
 */

/** The content type a browser/OS sends for a modern Word document. */
export const DOCX_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const DOCUMENT_XML_PART = "word/document.xml";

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
 * Extracts the visible body text of a .docx file's main document part, one
 * paragraph per line, or `null` when `bytes` cannot be read as a resume at
 * all: not a zip, a zip with no `word/document.xml` part, or one whose
 * extracted text is empty/whitespace-only.
 *
 * THE GUARD THIS FUNCTION EXISTS TO ENFORCE (spike finding, "guard-test"):
 * fflate's `unzipSync` does NOT throw for a well-formed zip that simply
 * lacks `word/document.xml` -- a lookup of a missing key just reads back
 * `undefined`, which would otherwise silently become an empty string
 * rather than a caught error, and callers would see "a resume with no
 * text" instead of "this upload could not be read". Checked explicitly
 * below rather than trusted to naturally throw.
 */
export function extractDocxText(bytes: Buffer): string | null {
  if (!looksLikeDocxZip(bytes)) return null;

  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch {
    return null;
  }

  const documentXmlBytes = files[DOCUMENT_XML_PART];
  if (documentXmlBytes === undefined) return null;

  let xml: string;
  try {
    xml = strFromU8(documentXmlBytes);
  } catch {
    return null;
  }

  const text = extractBodyText(xml).trim();
  return text === "" ? null : text;
}

/**
 * Walks word/document.xml's paragraphs in document order and concatenates
 * each one's visible text. Deliberately NOT an XML parser (same reasoning
 * as the sibling edit-engine spike's docx-io.mjs: reserializing OOXML is
 * itself a formatting risk) -- here that reasoning degrades to "unnecessary
 * complexity", since nothing is written back, but the pattern-matching
 * approach is kept for consistency and because it is genuinely simpler
 * than standing up a DOM for a read-only walk of one part.
 */
function extractBodyText(xml: string): string {
  // mc:AlternateContent wraps a text box as TWO copies of the same visible
  // text: mc:Choice (DrawingML, what modern Word renders) and mc:Fallback
  // (VML, for older readers). Drop the fallback copy before reading --
  // spike finding 4(a): a naive read sees text-box content twice (18
  // paragraphs where the document has 12), which would hand the model the
  // same resume bullet twice.
  const withoutFallback = xml.replace(/<mc:Fallback\b[^>]*>[\s\S]*?<\/mc:Fallback>/g, "");

  // Every paragraph starts with a `<w:p` element (optionally with
  // attributes, e.g. `<w:p w:rsidR="...">`, or none, `<w:p>`); `<w:pPr>`
  // (paragraph PROPERTIES) and `<w:ppr>`-like tags never match because the
  // character right after "<w:p" is neither a space nor ">" for them.
  const paragraphChunks = withoutFallback.split(/<w:p[ >]/).slice(1);

  const paragraphs = paragraphChunks.map((chunk) => {
    const closeIndex = chunk.indexOf("</w:p>");
    const body = closeIndex === -1 ? chunk : chunk.slice(0, closeIndex);
    return extractParagraphText(body);
  });

  return paragraphs.join("\n");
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
