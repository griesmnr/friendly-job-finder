import { describe, expect, it } from "vitest";
import { DOCX_CONTENT_TYPE, extractDocxText, looksLikeDocxZip } from "../src/resumes/docx-text.js";
import {
  buildTestDocx,
  buildTestDocxWithBody,
  buildZipWithoutDocumentXml,
} from "./helpers/docx-fixture.js";

// --------------------------------------------------------------------------
// Unit tests for the read-only .docx text extractor (ticket b16765a). No
// Postgres, no network, no live fixture file: every "resume" below is an
// in-memory .docx built by test/helpers/docx-fixture.ts from plain string
// literals, all invented. See docx-text.ts's own header comment for why
// extraction (not server-side PDF conversion) was chosen, and for why this
// does not need the sibling edit-engine spike's run-level precision.
// --------------------------------------------------------------------------

describe("looksLikeDocxZip", () => {
  it("accepts bytes starting with the zip local-file-header signature", () => {
    expect(looksLikeDocxZip(buildTestDocx(["hello"]))).toBe(true);
  });

  it("rejects bytes that are not a zip at all", () => {
    expect(looksLikeDocxZip(Buffer.from("%PDF-1.7\nnot a docx\n%%EOF"))).toBe(false);
    expect(looksLikeDocxZip(Buffer.from("plain text"))).toBe(false);
    expect(looksLikeDocxZip(Buffer.alloc(0))).toBe(false);
  });
});

describe("extractDocxText", () => {
  it("extracts a single paragraph's text", () => {
    expect(extractDocxText(buildTestDocx(["Jordan Avery -- Backend Engineer"]))).toBe(
      "Jordan Avery -- Backend Engineer",
    );
  });

  it("joins multiple paragraphs with newlines, in document order", () => {
    const text = extractDocxText(
      buildTestDocx(["Jordan Avery", "Backend Engineer at Example Corp", "jordan@example.com"]),
    );
    expect(text).toBe("Jordan Avery\nBackend Engineer at Example Corp\njordan@example.com");
  });

  it("concatenates multiple runs within one paragraph without inserting extra spaces", () => {
    // Word commonly splits one visible sentence across several <w:r> runs
    // (spike finding: genuine Word output split ~32% of sentences this
    // way). The runs already carry whatever spacing belongs between them
    // (xml:space="preserve"), so extraction must not add any of its own.
    const body =
      '<w:p><w:r><w:t xml:space="preserve">Senior </w:t></w:r>' +
      '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Backend</w:t></w:r>' +
      '<w:r><w:t xml:space="preserve"> Engineer</w:t></w:r></w:p>';
    expect(extractDocxText(buildTestDocxWithBody(body))).toBe("Senior Backend Engineer");
  });

  it("renders <w:tab/> as a tab and <w:br/>/<w:cr/> as a newline inside one paragraph", () => {
    const body =
      "<w:p>" +
      '<w:r><w:t xml:space="preserve">2020-2024</w:t></w:r>' +
      "<w:r><w:tab/></w:r>" +
      '<w:r><w:t xml:space="preserve">Backend Engineer</w:t></w:r>' +
      "<w:r><w:br/></w:r>" +
      '<w:r><w:t xml:space="preserve">Example Corp</w:t></w:r>' +
      "</w:p>";
    expect(extractDocxText(buildTestDocxWithBody(body))).toBe(
      "2020-2024\tBackend Engineer\nExample Corp",
    );
  });

  it("decodes XML entities, including numeric ones, and decodes &amp; last so it never produces a spurious entity", () => {
    // Raw document.xml content (NOT run through the fixture builder's own
    // text-escaping, since the point here is to pin exactly how specific
    // already-encoded entity sequences decode): "Tom &amp; Jerry" is the
    // two words joined by a literal ampersand; "&amp;lt;" is an escaped
    // literal ampersand immediately followed by the three characters
    // "lt;", which must NOT be misread as the entity "&lt;".
    const body =
      '<w:p><w:r><w:t xml:space="preserve">' +
      "Tom &amp; Jerry &lt;3 &amp;lt; not-an-entity &#169; &#x2013; dash" +
      "</w:t></w:r></w:p>";
    expect(extractDocxText(buildTestDocxWithBody(body))).toBe(
      "Tom & Jerry <3 &lt; not-an-entity © – dash",
    );
  });

  it("reads a <w:p> inside a table cell the same as any other paragraph (tables are read without regard to layout)", () => {
    const body =
      "<w:tbl><w:tr><w:tc>" +
      '<w:p><w:r><w:t xml:space="preserve">Skill</w:t></w:r></w:p>' +
      "</w:tc><w:tc>" +
      '<w:p><w:r><w:t xml:space="preserve">Level</w:t></w:r></w:p>' +
      "</w:tc></w:tr></w:tbl>";
    expect(extractDocxText(buildTestDocxWithBody(body))).toBe("Skill\nLevel");
  });

  it("does not match <w:pPr> (paragraph properties) as a paragraph boundary", () => {
    const body =
      '<w:p><w:pPr><w:jc w:val="center"/></w:pPr>' +
      '<w:r><w:t xml:space="preserve">Centered heading</w:t></w:r></w:p>';
    expect(extractDocxText(buildTestDocxWithBody(body))).toBe("Centered heading");
  });

  it("reads the mc:Choice branch of a text box but excludes its mc:Fallback twin, so the content is not duplicated", () => {
    // Word writes a text box's content twice: once as DrawingML inside
    // mc:Choice, once as VML inside mc:Fallback, with the SAME visible
    // text (spike finding 4(a)). A naive extractor would read both and
    // duplicate every text-box paragraph in the model's prompt.
    const body =
      "<w:p><w:r><mc:AlternateContent>" +
      '<mc:Choice Requires="wps">' +
      '<w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">Headline from the text box</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing>' +
      "</mc:Choice>" +
      '<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t xml:space="preserve">Headline from the text box</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>' +
      "</mc:AlternateContent></w:r></w:p>";
    expect(extractDocxText(buildTestDocxWithBody(body))).toBe("Headline from the text box");
  });

  it("returns null for bytes that are not a zip at all", () => {
    expect(extractDocxText(Buffer.from("definitely not a docx"))).toBeNull();
  });

  it("returns null for a valid zip missing word/document.xml, rather than silently reading back an empty string", () => {
    // The guard this pins (spike finding, "guard-test.txt"): fflate's
    // unzipSync does not throw for a well-formed zip lacking this part --
    // a lookup of the missing key just reads back `undefined`. Without an
    // explicit check, this would be mistaken for "a resume with no text."
    expect(extractDocxText(buildZipWithoutDocumentXml())).toBeNull();
  });

  it("returns null for a document whose body has no visible text", () => {
    expect(extractDocxText(buildTestDocx([]))).toBeNull();
    expect(extractDocxText(buildTestDocx(["   ", ""]))).toBeNull();
  });
});

describe("DOCX_CONTENT_TYPE", () => {
  it("is the standard .docx media type", () => {
    expect(DOCX_CONTENT_TYPE).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });
});
