import { describe, expect, it } from "vitest";
import {
  DOCX_CONTENT_TYPE,
  MAX_DOCUMENT_XML_INFLATED_BYTES,
  MAX_EXTRACTED_TEXT_CHARS,
  detectDocxContentHazard,
  extractDocxParagraphs,
  extractDocxText,
  hasDocxDocumentPart,
  looksLikeDocxZip,
} from "../src/resumes/docx-text.js";
import {
  buildTestDocx,
  buildTestDocxWithBody,
  buildXlsxShapedZip,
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

// ----------------------------------------------------------------------
// hasDocxDocumentPart (ticket 87295d9): the STRUCTURAL check the upload
// door asks -- "is this a Word package?" -- as opposed to extraction's
// "can we read words out of it?". It must say yes to a .docx whose text
// extraction would later fail (empty, or over a size cap), because those
// are ANALYSIS outcomes reported after acceptance (ticket b112061), not
// reasons to refuse a file at the door.
// ----------------------------------------------------------------------
describe("hasDocxDocumentPart", () => {
  it("accepts a real .docx", () => {
    expect(hasDocxDocumentPart(buildTestDocx(["Jordan Avery"]))).toBe(true);
  });

  it("accepts a VALID .docx with no visible text -- emptiness is analysis's problem, not the door's", () => {
    const blank = buildTestDocx([]);
    expect(extractDocxText(blank)).toBeNull();
    expect(hasDocxDocumentPart(blank)).toBe(true);
  });

  it("rejects a PDF, plain text, and an empty buffer", () => {
    expect(hasDocxDocumentPart(Buffer.from("%PDF-1.7\nnot a docx\n%%EOF"))).toBe(false);
    expect(hasDocxDocumentPart(Buffer.from("I am not a resume."))).toBe(false);
    expect(hasDocxDocumentPart(Buffer.alloc(0))).toBe(false);
  });

  it("rejects a valid zip with no word/document.xml, including an xlsx-shaped one", () => {
    expect(hasDocxDocumentPart(buildZipWithoutDocumentXml())).toBe(false);
    expect(hasDocxDocumentPart(buildXlsxShapedZip())).toBe(false);
  });

  it("rejects a truncated .docx, whose central directory can no longer be read", () => {
    const docx = buildTestDocx(["Jordan Avery"]);
    expect(hasDocxDocumentPart(docx.subarray(0, docx.length - 10))).toBe(false);
  });

  it("accepts a .docx whose document.xml is over the EXTRACTION size cap -- the door must not become that cap", () => {
    // A perfectly real, if unusually large, Word file: extraction refuses
    // it with "docx_too_large", but refusing it at upload would silently
    // re-scope MAX_DOCUMENT_XML_INFLATED_BYTES from "what we will parse"
    // into "what we will store", which nobody decided.
    const huge = buildTestDocx(["x".repeat(MAX_DOCUMENT_XML_INFLATED_BYTES + 1)]);
    expect(extractDocxText(huge)).toBeNull();
    expect(hasDocxDocumentPart(huge)).toBe(true);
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

  // ------------------------------------------------------------------------
  // Adversarial review fixes (b16765a, 2026-12-15, MERGE WITH FIXES). Each
  // block below pins one of the four BLOCKING findings with the reviewer's
  // own probe shape, rebuilt as an invented in-memory fixture per this
  // file's own fixture-realism rule.
  // ------------------------------------------------------------------------

  describe("fix 1 -- size caps (unbounded decompression / unbounded extracted text, DoS)", () => {
    it("rejects a word/document.xml whose declared inflated size exceeds the cap, without inflating it", () => {
      // A real document.xml this large would already have been rejected by
      // extraction failing outright before this fix existed to measure
      // against -- what this pins is that the REJECTION happens, not what
      // it costs (that's measured separately, outside the suite, against
      // the reviewer's own hostile fixtures -- see the PM report for the
      // RSS/time numbers). `filter` sees this size from the zip's central
      // directory before any inflation, so this fixture is cheap to build
      // and cheap to run despite the large declared size.
      const filler = "x".repeat(MAX_DOCUMENT_XML_INFLATED_BYTES + 1024);
      const body = `<w:p><w:r><w:t xml:space="preserve">${filler}</w:t></w:r></w:p>`;
      expect(extractDocxText(buildTestDocxWithBody(body))).toBeNull();
    });

    it("rejects extracted text over the character cap even when word/document.xml itself is well under the byte cap", () => {
      // Proves the two caps in docx-text.ts are independent guards, not
      // one check wearing two names: this document.xml is a few hundred
      // KB, nowhere near MAX_DOCUMENT_XML_INFLATED_BYTES, but its single
      // run's visible text alone exceeds MAX_EXTRACTED_TEXT_CHARS.
      const filler = "y".repeat(MAX_EXTRACTED_TEXT_CHARS + 1);
      const body = `<w:p><w:r><w:t xml:space="preserve">${filler}</w:t></w:r></w:p>`;
      const bytes = buildTestDocxWithBody(body);
      expect(filler.length + 100).toBeLessThan(MAX_DOCUMENT_XML_INFLATED_BYTES);
      expect(extractDocxText(bytes)).toBeNull();
    });

    it("still extracts text comfortably under both caps", () => {
      // A real resume is nowhere near either limit -- this just confirms
      // the caps above aren't so tight they reject ordinary input.
      const text = "x".repeat(10_000);
      const body = `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
      expect(extractDocxText(buildTestDocxWithBody(body))).toBe(text);
    });
  });

  describe("fix 3 -- text after an inline text box in the same paragraph is no longer dropped", () => {
    it("keeps the enclosing paragraph's text both before AND after a nested text box paragraph", () => {
      // The reviewer's repro, rebuilt with real OOXML wrapper elements:
      // one outer <w:p> whose first run says "BEFORE ", then a text box
      // (<w:drawing><wps:txbx><w:txbxContent>) whose OWN <w:p> says
      // "INSIDEBOX", then the outer paragraph's THIRD run says " AFTER".
      // The previous split-on-every-<w:p> implementation truncated the
      // outer paragraph's raw XML at the text box's closing </w:p> --
      // the FIRST </w:p> found -- so " AFTER" was silently dropped. Fixed:
      // " AFTER" survives (concatenated onto the end of the outer
      // paragraph's text, following this module's existing "no inserted
      // spaces between runs" rule), and the text box's own paragraph
      // appears as its own separate line, not merged into the outer one.
      const body =
        '<w:p><w:r><w:t xml:space="preserve">BEFORE </w:t></w:r>' +
        "<w:r><w:drawing><wps:txbx><w:txbxContent>" +
        '<w:p><w:r><w:t xml:space="preserve">INSIDEBOX</w:t></w:r></w:p>' +
        "</w:txbxContent></wps:txbx></w:drawing></w:r>" +
        '<w:r><w:t xml:space="preserve"> AFTER</w:t></w:r></w:p>';
      const text = extractDocxText(buildTestDocxWithBody(body));
      expect(text).toBe("BEFORE  AFTER\nINSIDEBOX");
      // The specific regression this fixes: " AFTER" must appear somewhere.
      expect(text).toContain("AFTER");
    });
  });

  describe("fix 4 -- nested mc:AlternateContent no longer re-duplicates the fallback copy", () => {
    it("strips an outer mc:Fallback in its entirety, including a nested mc:AlternateContent inside it", () => {
      // The reviewer's repro: an mc:Choice with its own text, and an
      // mc:Fallback that -- instead of being plain VML -- itself contains
      // a NESTED mc:AlternateContent (a grouped shape or chart-in-a-text-box
      // would produce this), followed by more fallback-only text after
      // that nested element closes. The previous non-greedy regex
      // (`[\s\S]*?<\/mc:Fallback>`) stopped at the INNER </mc:Fallback>,
      // leaving everything after it -- OUTER-FALLBACK-TEXT, the rest of
      // the VML duplicate this function exists to remove -- in the
      // output. Fixed: depth-aware counting finds the TRUE matching close
      // of the OUTER mc:Fallback, so the whole span, nested content
      // included, is removed and only the mc:Choice text survives.
      const body =
        "<w:p><w:r><mc:AlternateContent>" +
        '<mc:Choice Requires="wps"><w:r><w:t xml:space="preserve">CHOICE-TEXT</w:t></w:r></mc:Choice>' +
        "<mc:Fallback>" +
        "<mc:AlternateContent>" +
        '<mc:Choice Requires="wps"><w:r><w:t xml:space="preserve">INNER-CHOICE-TEXT</w:t></w:r></mc:Choice>' +
        '<mc:Fallback><w:r><w:t xml:space="preserve">INNER-FALLBACK-TEXT</w:t></w:r></mc:Fallback>' +
        "</mc:AlternateContent>" +
        '<w:r><w:t xml:space="preserve">OUTER-FALLBACK-TEXT</w:t></w:r>' +
        "</mc:Fallback>" +
        "</mc:AlternateContent></w:r></w:p>";
      const text = extractDocxText(buildTestDocxWithBody(body));
      expect(text).toBe("CHOICE-TEXT");
      // The specific regression this fixes: none of the fallback copy's
      // text -- inner or outer -- may leak into the result.
      expect(text).not.toContain("FALLBACK-TEXT");
    });
  });

  // ------------------------------------------------------------------------
  // Adversarial RE-review findings (b16765a, 2026-12-15, MERGE WITH FIXES
  // on commit 17864f5). Three new defects introduced by the fixes above,
  // each pinned with the reviewer's own probe shape.
  // ------------------------------------------------------------------------

  describe("re-review fix N1 -- a self-closing <w:p> WITH attributes is correctly treated as void", () => {
    it('reassembles the outer paragraph the same way for <w:p/> and the attributed <w:p w:rsidR="..."/>', () => {
      // Real Word writes the ATTRIBUTED form for an empty paragraph
      // (`<w:p w14:paraId="..." w:rsidR="..."/>`), never the bare one.
      // The greedy attribute group `(?:\s[^>]*)?` swallowed the tag's own
      // trailing "/" into the attributes, so this form was misclassified
      // as an OPEN tag -- pushing a stack frame that was never popped by
      // its own tag, only by the NEXT enclosing </w:p>, desynchronising
      // the paragraph stack (no text lost, but the structure corrupted).
      // Both forms below must produce the SAME reassembly: "X Y" (the
      // enclosing paragraph's two runs, undisturbed by the empty
      // paragraph nested between them), a blank line for that empty
      // nested paragraph itself (consistent with how any other empty
      // paragraph renders), then "BOXTEXT".
      const bodyWithBareVoid =
        '<w:p><w:r><w:t xml:space="preserve">X </w:t></w:r>' +
        "<w:p/>" +
        '<w:r><w:t xml:space="preserve">Y</w:t></w:r>' +
        "<w:r><w:drawing><wps:txbx><w:txbxContent>" +
        '<w:p><w:r><w:t xml:space="preserve">BOXTEXT</w:t></w:r></w:p>' +
        "</w:txbxContent></wps:txbx></w:drawing></w:r></w:p>";
      const bodyWithAttributedVoid = bodyWithBareVoid.replace(
        "<w:p/>",
        '<w:p w:rsidR="00AB12CD"/>',
      );

      const bareResult = extractDocxText(buildTestDocxWithBody(bodyWithBareVoid));
      const attributedResult = extractDocxText(buildTestDocxWithBody(bodyWithAttributedVoid));

      expect(bareResult).toBe("X Y\n\nBOXTEXT");
      expect(attributedResult).toBe(bareResult);
    });
  });

  describe("re-review fix N2 -- an unterminated <mc:Fallback> no longer duplicates the document prefix", () => {
    it("does not double FIRST/SECOND when a later mc:Fallback never closes", () => {
      // The previous rewrite appended the prefix to `result` on the
      // depth 0->1 transition but never moved `cursor` to match, so the
      // final `result += xml.slice(cursor)` re-appended that same prefix
      // a second time when the Fallback's close was never found. A
      // malformed shape a user can craft, Word never emits.
      const body =
        '<w:p><w:r><w:t xml:space="preserve">FIRST</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">SECOND</w:t></w:r></w:p>' +
        "<w:p><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>" +
        '<w:p><w:r><w:t xml:space="preserve">DANGLING</w:t></w:r>';
      // No closing tags at all from here on -- deliberately unterminated.
      const text = extractDocxText(buildTestDocxWithBody(body));
      expect(text).toBe("FIRST\nSECOND");
      // The specific regression: neither paragraph may appear twice.
      expect(text?.match(/FIRST/g)).toHaveLength(1);
      expect(text?.match(/SECOND/g)).toHaveLength(1);
    });
  });

  describe("re-review fix N3 -- a stray </mc:Fallback> with nothing open no longer drops preceding text", () => {
    it("keeps both paragraphs when an unmatched close sits between them", () => {
      // The previous rewrite's `depth = Math.max(0, depth - 1)` left
      // depth at 0 whether a real close had just happened or depth was
      // already 0, and unconditionally advanced `cursor` past any close
      // that left depth at 0 -- so a stray close with nothing open jumped
      // `cursor` forward, discarding everything before it that had never
      // been flushed into `result`. A malformed shape a user can craft,
      // Word never emits.
      const body =
        '<w:p><w:r><w:t xml:space="preserve">A</w:t></w:r></w:p>' +
        "</mc:Fallback>" +
        '<w:p><w:r><w:t xml:space="preserve">B</w:t></w:r></w:p>';
      const text = extractDocxText(buildTestDocxWithBody(body));
      expect(text).toBe("A\nB");
    });
  });
});

describe("DOCX_CONTENT_TYPE", () => {
  it("is the standard .docx media type", () => {
    expect(DOCX_CONTENT_TYPE).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });
});

// --------------------------------------------------------------------------
// detectDocxContentHazard (ticket 5a9f908): spike 7506927 named "tracked
// changes and content controls must be refused" as a required constraint
// and nothing on `main` ever implemented it. These pin the DETECTION only --
// the REFUSAL it drives is pinned where it fires: extractDocxParagraphs
// below, and test/docx-round-trip.test.ts for applyApprovedTailoring.
// --------------------------------------------------------------------------
describe("detectDocxContentHazard", () => {
  it("returns null for a document with none of the hazard constructs", () => {
    const body = '<w:p><w:r><w:t xml:space="preserve">Jordan Avery</w:t></w:r></w:p>';
    expect(detectDocxContentHazard(body)).toBeNull();
  });

  it.each([
    ["w:ins", '<w:p><w:ins w:id="1" w:author="A"><w:r><w:t>added</w:t></w:r></w:ins></w:p>'],
    [
      "w:del",
      '<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>',
    ],
    [
      "w:moveFrom",
      '<w:p><w:moveFrom w:id="1" w:author="A"><w:r><w:t>moved out</w:t></w:r></w:moveFrom></w:p>',
    ],
    [
      "w:moveTo",
      '<w:p><w:moveTo w:id="1" w:author="A"><w:r><w:t>moved in</w:t></w:r></w:moveTo></w:p>',
    ],
    [
      "w:pPrChange (paragraph-properties revision)",
      '<w:p><w:pPr><w:pPrChange w:id="1" w:author="A"><w:pPr/></w:pPrChange></w:pPr>' +
        '<w:r><w:t xml:space="preserve">text</w:t></w:r></w:p>',
    ],
    [
      "w:rPrChange as a PARAGRAPH-MARK revision inside w:pPr>w:rPr, not wrapping a run",
      '<w:p><w:pPr><w:rPr><w:rPrChange w:id="1" w:author="A"><w:rPr/></w:rPrChange></w:rPr></w:pPr>' +
        '<w:r><w:t xml:space="preserve">text</w:t></w:r></w:p>',
    ],
  ])("detects %s as tracked_changes", (_label, body) => {
    expect(detectDocxContentHazard(body)).toBe("tracked_changes");
  });

  it("detects w:sdt as content_control", () => {
    const body =
      "<w:sdt><w:sdtPr/><w:sdtContent>" +
      '<w:p><w:r><w:t xml:space="preserve">Dropdown value</w:t></w:r></w:p>' +
      "</w:sdtContent></w:sdt>";
    expect(detectDocxContentHazard(body)).toBe("content_control");
  });

  it("prioritises tracked_changes over content_control when both are present", () => {
    const body =
      "<w:sdt><w:sdtContent>" +
      '<w:p><w:ins w:id="1" w:author="A"><w:r><w:t>added</w:t></w:r></w:ins></w:p>' +
      "</w:sdtContent></w:sdt>";
    expect(detectDocxContentHazard(body)).toBe("tracked_changes");
  });

  it("does NOT false-positive on w:insideH/w:insideV, the table-border elements -- a substring match on 'w:ins' would", () => {
    const body =
      "<w:tbl><w:tblPr><w:tblBorders>" +
      '<w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/>' +
      "</w:tblBorders></w:tblPr>" +
      '<w:tr><w:tc><w:p><w:r><w:t xml:space="preserve">Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    expect(detectDocxContentHazard(body)).toBeNull();
  });

  it("detects a hazard that exists ONLY inside the mc:Fallback branch of an mc:AlternateContent text box", () => {
    // walkDocxParagraphs's TEXT extraction deliberately skips mc:Fallback
    // (convention (d), so a text box's content isn't read twice) -- this
    // is a STRUCTURAL safety check, not a text reader, and must NOT
    // inherit that skip: a hazard element hiding in the branch an ATS
    // reader or an older Word actually uses is exactly as dangerous as one
    // in mc:Choice.
    const body =
      "<w:p><w:r><mc:AlternateContent>" +
      '<mc:Choice Requires="wps">' +
      '<w:drawing><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">Headline</w:t></w:r></w:p></w:txbxContent></wps:txbx></w:drawing>' +
      "</mc:Choice>" +
      "<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>" +
      '<w:p><w:ins w:id="1" w:author="A"><w:r><w:t>Headline</w:t></w:r></w:ins></w:p>' +
      "</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>" +
      "</mc:AlternateContent></w:r></w:p>";
    expect(detectDocxContentHazard(body)).toBe("tracked_changes");
  });

  it("is not fooled by a construct appearing TWICE via mc:Choice/mc:Fallback twin duplication -- still reports presence, not a count", () => {
    const body =
      "<w:p><w:r><mc:AlternateContent>" +
      '<mc:Choice Requires="wps">' +
      "<w:drawing><wps:txbx><w:txbxContent>" +
      '<w:p><w:ins w:id="1" w:author="A"><w:r><w:t>Headline</w:t></w:r></w:ins></w:p>' +
      "</w:txbxContent></wps:txbx></w:drawing>" +
      "</mc:Choice>" +
      "<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent>" +
      '<w:p><w:ins w:id="1" w:author="A"><w:r><w:t>Headline</w:t></w:r></w:ins></w:p>' +
      "</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>" +
      "</mc:AlternateContent></w:r></w:p>";
    expect(detectDocxContentHazard(body)).toBe("tracked_changes");
  });
});

// --------------------------------------------------------------------------
// extractDocxParagraphs's hazard refusal (ticket 5a9f908): the tailoring
// suggestions route (tailored-routes.ts) calls this BEFORE spending an
// Opus call, so a hazardous document is refused for free rather than after
// paying for a suggestion set nobody can safely approve.
// --------------------------------------------------------------------------
describe("extractDocxParagraphs -- tracked changes / content control refusal", () => {
  it("refuses a document with tracked changes, reporting failure 'tracked_changes' and no paragraphs", () => {
    const body =
      '<w:p><w:r><w:t xml:space="preserve">Jordan Avery</w:t></w:r></w:p>' +
      '<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>Old role</w:delText></w:r></w:del></w:p>';
    const result = extractDocxParagraphs(buildTestDocxWithBody(body));
    expect(result).toEqual({ paragraphs: null, failure: "tracked_changes" });
  });

  it("refuses a document with a content control, reporting failure 'content_control' and no paragraphs", () => {
    const body =
      "<w:sdt><w:sdtContent>" +
      '<w:p><w:r><w:t xml:space="preserve">Dropdown value</w:t></w:r></w:p>' +
      "</w:sdtContent></w:sdt>";
    const result = extractDocxParagraphs(buildTestDocxWithBody(body));
    expect(result).toEqual({ paragraphs: null, failure: "content_control" });
  });

  it("still returns paragraph handles for a document with neither hazard", () => {
    const result = extractDocxParagraphs(buildTestDocx(["Jordan Avery"]));
    expect(result.failure).toBeNull();
    expect(result.paragraphs).not.toBeNull();
    expect(result.paragraphs?.[0]?.text).toBe("Jordan Avery");
  });
});
