import { strToU8, zipSync } from "fflate";

/**
 * Builds a minimal, valid .docx (OOXML zip) in memory for tests (ticket
 * b16765a). Deliberately NOT a binary fixture file: every byte of test
 * "resume" content below is plain TypeScript source, so there is nothing
 * for a reviewer to unzip to check the DATA RULE (invented data only) --
 * it is just the string literals the caller passed in. Only the one part
 * src/resumes/docx-text.ts actually reads (word/document.xml) carries
 * real content; [Content_Types].xml and _rels/.rels exist only so this is
 * a well-formed zip, not because our own extractor needs them.
 *
 * Each entry in `paragraphs` becomes one `<w:p>` with a single run. Use
 * buildTestDocxWithBody instead for a test that needs to construct
 * specific XML shapes (multiple runs per paragraph, mc:Fallback, a table,
 * etc.) that one run per paragraph can't express.
 */
export function buildTestDocx(paragraphs: string[]): Buffer {
  const body = paragraphs
    .map((text) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`)
    .join("");
  return buildTestDocxWithBody(body);
}

export function buildTestDocxWithBody(bodyXml: string): Buffer {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`;

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ' +
    'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    "</Types>";

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" ' +
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" ' +
    'Target="word/document.xml"/></Relationships>';

  // A FIXED entry timestamp, so the same paragraphs always produce the
  // same bytes. fflate defaults zip entry mtimes to `new Date()`, and a
  // DOS timestamp has two-second resolution -- so without this, two
  // buildTestDocx(SAME_PARAGRAPHS) calls a moment apart differ in a handful
  // of header bytes whenever they straddle a two-second boundary. That made
  // "the stored resume is untouched" (test/tailored-resumes.test.ts, which
  // seeds with one call and compares against a second one taken after a
  // whole HTTP round trip) fail roughly one run in ten, with a diff no
  // human can see. Same value and same reasoning as the writer's own
  // ZIP_ENTRY_MTIME (src/resumes/docx-edit.ts).
  const zipped = zipSync(
    {
      "[Content_Types].xml": strToU8(contentTypes),
      "_rels/.rels": strToU8(rootRels),
      "word/document.xml": strToU8(documentXml),
    },
    { mtime: new Date("2026-01-01T00:00:00.000Z") },
  );
  return Buffer.from(zipped);
}

/** A valid zip (so it passes the magic-byte check) with no word/document.xml part. */
export function buildZipWithoutDocumentXml(): Buffer {
  return Buffer.from(zipSync({ "[Content_Types].xml": strToU8('<?xml version="1.0"?><Types/>') }));
}

/**
 * A valid OOXML package that is a SPREADSHEET, not a Word document: the
 * same zip container and the same `PK\x03\x04` magic bytes as a .docx,
 * carrying `xl/workbook.xml` where a .docx carries `word/document.xml`.
 *
 * This is the hostile input b16765a's reviewer probed the extractor with,
 * and ticket 87295d9's upload door has to refuse it too -- it is the one
 * shape that passes every CHEAP check (magic bytes, "is it a zip", even
 * "does it unzip cleanly") and is still not a resume. A renamed .xlsx sent
 * with a .docx content type is exactly how a user reaches it by accident.
 */
export function buildXlsxShapedZip(): Buffer {
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8('<?xml version="1.0"?><Types/>'),
      "xl/workbook.xml": strToU8('<?xml version="1.0"?><workbook><sheets/></workbook>'),
    }),
  );
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
