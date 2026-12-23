// Ticket 8d85c3d: unit tests for donor selection, run directly against
// insert-engine.mjs with small hand-built document.xml fragments -- no zip,
// no fixtures/ directory, no node_modules of its own. `setPart`/`partAsString`
// (from the shared docx-io.mjs) are plain string<->Uint8Array wrappers, so a
// fake pkg is enough to drive applyInsertions() exactly as the real engine
// would see it.
//
// THE HARNESS CARRIES A styles.xml, AND THAT IS NOT DECORATION. The first
// attempt at this ticket drove `pkg = { files: {} }` -- no styles.xml at all
// -- and treated an ABSENT w:spacing attribute as equivalent to "0". In a
// real document it is not: an absent attribute means INHERIT, and both staged
// real documents carry `w:spacing w:before="200"` in
// docDefaults/pPrDefault/pPr while all seven spike fixtures carry
// `w:after="120"` there. So an engine that "neutralised" spacing by DELETING
// the attribute passed every assertion in this file and still shipped the
// reported gap, 200 twips instead of 240. Every spacing assertion here now
// resolves the EFFECTIVE value through a docDefaults that deliberately
// carries nonzero before AND after, so a deletion-shaped regression fails
// loudly instead of silently. `effectiveSpacing` has a positive control
// (test E0) proving the resolver sees that default at all -- without it, a
// resolver that always returned "0" would make this whole file vacuous again.
//
// FAILING-BEFORE-PASSING-AFTER: block B1 is the fixture for the originally
// reported bug (a new second bullet inheriting the first bullet's deliberate
// spacing-before). Blocks E (effective value), F (two insertions on one
// anchor) and G (mixed outline levels) are the fixtures for the three
// blocking findings of the first attempt's review.
//
// Every string used is synthetic and structural -- no real resume content.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { partAsString, setPart } from "../0641e62-docx-insertion/docx-io.mjs";
import { applyInsertions } from "../0641e62-docx-insertion/insert-engine.mjs";
import { p, r, textBox } from "../0641e62-docx-insertion/fixture-dsl.mjs";

const PART = "word/document.xml";
let pass = 0;
let fail = 0;

function test(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${e.message}`);
  }
}

// The measured shape of every real document and fixture this spike has seen:
// a nonzero document-default space BEFORE (both staged resumes: 200) and a
// nonzero document-default space AFTER (all seven spike fixtures: 120).
const DEFAULT_BEFORE = "200";
const DEFAULT_AFTER = "120";

function stylesXml({ before = DEFAULT_BEFORE, after = DEFAULT_AFTER } = {}) {
  const attrs = [before === null ? "" : ` w:before="${before}"`, after === null ? "" : ` w:after="${after}"`].join("");
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:docDefaults><w:pPrDefault><w:pPr><w:spacing${attrs} w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    '<w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:name w:val="normal"/></w:style>' +
    "</w:styles>"
  );
}

function pkgFromParas(bodyXml, styleOpts) {
  const pkg = { files: {}, order: [PART, "word/styles.xml"] };
  setPart(pkg, PART, wrapBody(bodyXml));
  // styles.xml is NOT a text-carrying part (textCarryingParts() matches only
  // document/header/footer/footnotes/endnotes), so the engine never parses
  // it -- it exists purely so the assertions can resolve effective values.
  setPart(pkg, "word/styles.xml", stylesXml(styleOpts));
  return pkg;
}

/** A real <w:document>/<w:body> wrapper, so well-formedness is checkable. */
function wrapBody(bodyXml) {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" ' +
    'xmlns:w10="urn:schemas-microsoft-com:office:word">' +
    `<w:body>${bodyXml}</w:body></w:document>`
  );
}

function spacingAttr(pPrXml, name) {
  if (!pPrXml) return undefined;
  return new RegExp(`<w:spacing\\b[^>]*\\bw:${name}="([^"]*)"`).exec(pPrXml)?.[1];
}

/**
 * The value Word would actually render, not the value the attribute happens
 * to say. A paragraph's own w:spacing attribute wins; ABSENT means inherit,
 * and in this harness the only thing above it is docDefaults/pPrDefault.
 *
 * This resolver is deliberately shallower than Word's real chain (it does not
 * walk pStyle/basedOn or numbering levels) -- the fixtures here give no
 * paragraph a style that carries spacing, and the reviewer resolved the full
 * chain on both staged documents and found nothing between the paragraph and
 * docDefaults either: numbering levels carry w:ind only, and `Normal` carries
 * no w:pPr at all. Anything deeper would be untested machinery.
 */
function effectiveSpacing(pkg, pPrXml, name) {
  const own = spacingAttr(pPrXml, name);
  if (own !== undefined) return own;
  const styles = pkg.files["word/styles.xml"] ? partAsString(pkg, "word/styles.xml") : "";
  const dd = /<w:docDefaults>[\s\S]*?<\/w:docDefaults>/.exec(styles)?.[0] ?? "";
  return spacingAttr(dd, name) ?? "0";
}

/** No gap a reader could see, judged on the EFFECTIVE value. */
function noVisibleSpacing(pkg, pPrXml, name) {
  return /^0+$/.test(effectiveSpacing(pkg, pPrXml, name));
}

function runInsertions(bodyXml, afterIndexes, { styleOpts, texts } = {}) {
  const pkg = pkgFromParas(bodyXml, styleOpts);
  const insertions = afterIndexes.map((idx, i) => ({
    after: { part: PART, index: idx },
    text: texts?.[i] ?? `ADDED-BY-TEST: filler content ${i}.`,
    why: "test",
  }));
  const report = applyInsertions(pkg, insertions, { policy: "clone" });
  const outXml = partAsString(pkg, PART);
  return { pkg, report, outXml, paras: parseParagraphs(outXml), item: report.items[0] };
}

function runInsertion(bodyXml, afterIndex, text = "ADDED-BY-TEST: filler content.") {
  return runInsertions(bodyXml, [afterIndex], { texts: [text] });
}

/** Word rejects a document outright on a parse error, so this is a hard gate. */
function xmlWellFormed(xml) {
  try {
    execFileSync("python3", ["-c", "import sys,xml.dom.minidom as M; M.parseString(sys.stdin.buffer.read())"], {
      input: xml,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return "ok";
  } catch (e) {
    return String(e.stderr ?? e.message).trim().split("\n").slice(-1)[0];
  }
}

console.log("Ticket 8d85c3d -- donor-selection tests\n");

// ---------------------------------------------------------------------------
// E0. POSITIVE CONTROL for the resolver itself. If this fails, every
// "effective value" assertion below is measuring nothing -- which is exactly
// how the first attempt's harness came to pass while the bug shipped.
// ---------------------------------------------------------------------------
{
  const pkg = pkgFromParas(p(r("x")));
  test("E0 control: a paragraph with NO own spacing inherits docDefaults before=200", () =>
    assert.equal(effectiveSpacing(pkg, "<w:pPr/>", "before"), DEFAULT_BEFORE));
  test("E0 control: ...and docDefaults after=120", () => assert.equal(effectiveSpacing(pkg, "<w:pPr/>", "after"), DEFAULT_AFTER));
  test("E0 control: an ABSENT attribute is therefore NOT 'no visible spacing'", () =>
    assert.equal(noVisibleSpacing(pkg, "<w:pPr/>", "before"), false));
  test("E0 control: an EXPLICIT zero is 'no visible spacing'", () =>
    assert.ok(noVisibleSpacing(pkg, '<w:pPr><w:spacing w:before="0"/></w:pPr>', "before")));
}

// ---------------------------------------------------------------------------
// Degenerate case 1: a ONE-BULLET list. No interior sibling exists at all.
// Decision: clone the sole bullet, but zero its spacing-before (the new
// paragraph can never be first) and, since the sole bullet is also the
// list's only -- hence LAST -- item, zero the sole bullet's OWN
// spacing-after in place once it is no longer last (symmetric case).
// ---------------------------------------------------------------------------
{
  const body = [
    p(r("Role heading"), { style: "Heading2" }),
    p(r("The only bullet in this role."), { style: "ListParagraph", numId: 10, pPr: '<w:spacing w:before="240" w:after="200"/>' }),
    p(r("Next section heading"), { style: "Heading2" }),
  ].join("");

  const { pkg, paras, item } = runInsertion(body, 1);
  test("1-bullet list: applies", () => assert.equal(item.status, "applied"));
  test("1-bullet list: donor source is 'sole list member'", () => assert.match(item.notes.join(" | "), /sole list member/));
  const inserted = paras[2]; // heading(0), bullet(1), NEW(2), next heading(3)
  test("1-bullet list: new paragraph has an EXPLICIT ZERO spacing-before, not an absent attribute", () => {
    assert.equal(spacingAttr(inserted.pPrXml, "before"), "0");
    assert.ok(noVisibleSpacing(pkg, inserted.pPrXml, "before"));
  });
  test("1-bullet list: new paragraph INHERITS spacing-after (it is now last)", () => assert.equal(spacingAttr(inserted.pPrXml, "after"), "200"));
  const oldAnchor = paras[1];
  test("1-bullet list: anchor's OWN spacing-after is zeroed EXPLICITLY (no longer last)", () => {
    assert.equal(spacingAttr(oldAnchor.pPrXml, "after"), "0");
    assert.ok(noVisibleSpacing(pkg, oldAnchor.pPrXml, "after"));
  });
  test("1-bullet list: anchor's OWN spacing-before is untouched (still first)", () => assert.equal(spacingAttr(oldAnchor.pPrXml, "before"), "240"));
}

// ---------------------------------------------------------------------------
// Degenerate case 2: a TWO-BULLET list where both carry distinct edge
// formatting -- Nicole's named case. No middle exists to copy.
// Decision: clone the anchor, zero spacing-before unconditionally (new
// paragraph can't be first); zero/inherit spacing-after depending on
// whether the anchor is the one being demoted from "last".
// ---------------------------------------------------------------------------
const twoBulletBody = [
  p(r("Role heading"), { style: "Heading2" }),
  p(r("First bullet, separated from the job title above it."), { style: "ListParagraph", numId: 11, pPr: '<w:spacing w:before="240" w:after="0"/>' }),
  p(r("Last bullet, separated from the heading below it."), { style: "ListParagraph", numId: 11, pPr: '<w:spacing w:before="0" w:after="200"/>' }),
  p(r("Next section heading"), { style: "Heading2" }),
];

{
  // B1: retry-one-earlier lands on the FIRST bullet -- this is the exact
  // shape of the originally-reported bug (rule B' on a two-item list).
  const { pkg, paras, item } = runInsertion(twoBulletBody.join(""), 1);
  test("2-bullet list, insert after FIRST: applies", () => assert.equal(item.status, "applied"));
  const inserted = paras[2]; // heading, bullet1, NEW, bullet2, heading
  test("2-bullet list, insert after FIRST: new paragraph does NOT inherit bullet1's spacing-before (THE BUG)", () => {
    assert.notEqual(spacingAttr(inserted.pPrXml, "before"), "240");
    assert.ok(
      noVisibleSpacing(pkg, inserted.pPrXml, "before"),
      `effective spacing-before is ${effectiveSpacing(pkg, inserted.pPrXml, "before")}, not 0`,
    );
  });
  test("2-bullet list, insert after FIRST: new paragraph has no VISIBLE spacing-after (not becoming last)", () =>
    assert.ok(noVisibleSpacing(pkg, inserted.pPrXml, "after")));
  const bullet1 = paras[1];
  test("2-bullet list, insert after FIRST: bullet1's own spacing-before is UNCHANGED (still first)", () =>
    assert.equal(spacingAttr(bullet1.pPrXml, "before"), "240"));
  const bullet2 = paras[3];
  test("2-bullet list, insert after FIRST: bullet2 (still the true last) is untouched", () =>
    assert.equal(spacingAttr(bullet2.pPrXml, "after"), "200"));
}

{
  // B2: direct insertion after the true LAST bullet -- the friend-1
  // mechanism (no w:sectPr forcing a retry) and the SYMMETRIC CASE.
  const { pkg, paras, item } = runInsertion(twoBulletBody.join(""), 2);
  test("2-bullet list, insert after LAST: applies", () => assert.equal(item.status, "applied"));
  const inserted = paras[3]; // heading, bullet1, bullet2, NEW, heading
  test("2-bullet list, insert after LAST: new paragraph has no VISIBLE spacing-before", () =>
    assert.ok(noVisibleSpacing(pkg, inserted.pPrXml, "before")));
  test("2-bullet list, insert after LAST: new paragraph INHERITS spacing-after (it is now last)", () =>
    assert.equal(spacingAttr(inserted.pPrXml, "after"), "200"));
  const bullet2 = paras[2];
  test("SYMMETRIC CASE: old-last bullet's own spacing-after is zeroed EXPLICITLY (no longer last)", () => {
    assert.equal(spacingAttr(bullet2.pPrXml, "after"), "0");
    assert.ok(
      noVisibleSpacing(pkg, bullet2.pPrXml, "after"),
      `demoted paragraph's EFFECTIVE spacing-after is ${effectiveSpacing(pkg, bullet2.pPrXml, "after")} -- deleting the attribute would un-suppress docDefaults`,
    );
  });
  const bullet1 = paras[1];
  test("2-bullet list, insert after LAST: bullet1 (still first) is untouched", () =>
    assert.equal(spacingAttr(bullet1.pPrXml, "before"), "240"));
}

// ---------------------------------------------------------------------------
// Degenerate case 3: a list where ALL bullets share ONE pPr. Must stay
// trivially correct -- no spurious edits anywhere.
// ---------------------------------------------------------------------------
{
  const UNIFORM = '<w:spacing w:before="0" w:after="0" w:line="240"/>';
  const body = [
    p(r("bullet one"), { style: "ListParagraph", numId: 12, pPr: UNIFORM }),
    p(r("bullet two"), { style: "ListParagraph", numId: 12, pPr: UNIFORM }),
    p(r("bullet three"), { style: "ListParagraph", numId: 12, pPr: UNIFORM }),
  ].join("");

  const { paras: p1, item: i1 } = runInsertion(body, 1); // after interior
  test("uniform list, insert after interior: applies", () => assert.equal(i1.status, "applied"));
  test("uniform list, insert after interior: new paragraph pPr contains the uniform shape unchanged", () =>
    assert.ok(p1[2].pPrXml.includes(UNIFORM)));

  const { paras: p2, item: i2 } = runInsertion(body, 2); // after true last
  test("uniform list, insert after LAST: applies", () => assert.equal(i2.status, "applied"));
  test("uniform list, insert after LAST: new paragraph pPr contains the uniform shape (nothing to inherit, all zero)", () =>
    assert.ok(p2[3].pPrXml.includes(UNIFORM)));
  test("uniform list, insert after LAST: old-last's own pPr untouched (its after was already 0 -- no edit had any purpose)", () =>
    assert.ok(p2[2].pPrXml.includes(UNIFORM)));
}

// ---------------------------------------------------------------------------
// Modal donor with a non-uniform interior, AND the symmetric case combined
// with a modal (not degenerate) donor: a 5-item list, one minority-shaped
// interior bullet, insert directly after the true last item.
// ---------------------------------------------------------------------------
{
  const SHAPE_X = '<w:spacing w:before="0" w:after="0"/><w:ind w:left="720"/>';
  const SHAPE_Y = '<w:spacing w:before="0" w:after="0"/><w:ind w:left="360"/>'; // minority
  const FIRST = '<w:spacing w:before="240" w:after="0"/><w:ind w:left="720"/>';
  const LAST = '<w:spacing w:before="0" w:after="200"/><w:ind w:left="720"/>';
  const body = [
    p(r("item0 first"), { style: "ListParagraph", numId: 13, pPr: FIRST }),
    p(r("item1 interior X"), { style: "ListParagraph", numId: 13, pPr: SHAPE_X }),
    p(r("item2 interior Y (minority)"), { style: "ListParagraph", numId: 13, pPr: SHAPE_Y }),
    p(r("item3 interior X"), { style: "ListParagraph", numId: 13, pPr: SHAPE_X }),
    p(r("item4 last"), { style: "ListParagraph", numId: 13, pPr: LAST }),
  ].join("");

  const { pkg, paras, item } = runInsertion(body, 4); // after the true last item
  test("modal + symmetric: applies", () => assert.equal(item.status, "applied"));
  test("modal + symmetric: donor source names the interior modal", () => assert.match(item.notes.join(" | "), /modal of 3 interior/));
  const inserted = paras[5];
  test("modal + symmetric: new paragraph takes the MAJORITY interior ind (720), not the true-last's own ind", () =>
    assert.match(inserted.pPrXml, /w:ind w:left="720"/));
  test("modal + symmetric: new paragraph has no VISIBLE spacing-before", () => assert.ok(noVisibleSpacing(pkg, inserted.pPrXml, "before")));
  test("modal + symmetric: new paragraph INHERITS the true-last's spacing-after", () => assert.equal(spacingAttr(inserted.pPrXml, "after"), "200"));
  const oldLast = paras[4];
  test("modal + symmetric: old-last's own spacing-after is zeroed EXPLICITLY", () => {
    assert.equal(spacingAttr(oldLast.pPrXml, "after"), "0");
    assert.ok(noVisibleSpacing(pkg, oldLast.pPrXml, "after"));
  });

  // Insert after the MINORITY interior item (item2): donor must still be
  // the majority shape X, not item2's own minority shape Y -- this is the
  // clearest demonstration that donor != anchor.
  const { paras: paras2, item: item2b } = runInsertion(body, 2);
  test("modal donor != anchor: applies", () => assert.equal(item2b.status, "applied"));
  const inserted2 = paras2[3];
  test("modal donor != anchor: new paragraph takes the MAJORITY ind (720), not item2's own minority ind (360)", () =>
    assert.match(inserted2.pPrXml, /w:ind w:left="720"/));
  const item2Para = paras2[2];
  test("modal donor != anchor: item2 (the anchor) itself is completely untouched", () => assert.ok(item2Para.pPrXml.includes(SHAPE_Y)));
}

// ---------------------------------------------------------------------------
// SYMMETRIC CASE, explicitly: a list whose last bullet carries spacing-after
// and the insertion happens directly after it, with NO sectPr refusal in
// the way (the friend-1 mechanism: that document's lists never carry
// w:sectPr, so rule B always succeeds at the true last item). Already
// covered above (2-bullet "insert after LAST" and the 5-item modal case);
// this fixture isolates it on a plain 3-item list for a minimal repro.
// ---------------------------------------------------------------------------
const threeBulletBody = [
  p(r("bullet one"), { style: "ListParagraph", numId: 14, pPr: '<w:spacing w:before="0" w:after="0"/>' }),
  p(r("bullet two"), { style: "ListParagraph", numId: 14, pPr: '<w:spacing w:before="0" w:after="0"/>' }),
  p(r("bullet three, last"), { style: "ListParagraph", numId: 14, pPr: '<w:spacing w:before="0" w:after="160"/>' }),
].join("");
{
  const { pkg, paras, item } = runInsertion(threeBulletBody, 2);
  test("symmetric (minimal repro): applies", () => assert.equal(item.status, "applied"));
  test("symmetric (minimal repro): new last paragraph has the after-spacing", () => assert.equal(spacingAttr(paras[3].pPrXml, "after"), "160"));
  test("symmetric (minimal repro): demoted old-last no longer carries a VISIBLE one", () => {
    assert.equal(spacingAttr(paras[2].pPrXml, "after"), "0");
    assert.ok(noVisibleSpacing(pkg, paras[2].pPrXml, "after"));
  });
}

// ---------------------------------------------------------------------------
// E. THE EFFECTIVE-VALUE CASE (review blocking finding 1). The donor's base
// shape carries a nonzero spacing-before AND the document's docDefaults
// carry a nonzero one underneath it. An engine that neutralises by DELETING
// the attribute produces an inserted paragraph that renders the DEFAULT gap
// -- smaller than the bug, still the bug. Only an explicit "0" is zero.
//
// This is the assertion the first attempt's harness structurally could not
// make, and the reason the owner found the reported gap still present in a
// file that passed every test.
// ---------------------------------------------------------------------------
{
  const { pkg, paras, item } = runInsertion(twoBulletBody.join(""), 1);
  const inserted = paras[2];
  test("E: the inserted paragraph's own w:spacing carries w:before, and it is not absent", () =>
    assert.notEqual(spacingAttr(inserted.pPrXml, "before"), undefined));
  test("E: its own w:before is the literal string '0'", () => assert.equal(spacingAttr(inserted.pPrXml, "before"), "0"));
  test("E: so its EFFECTIVE spacing-before is 0 twips, not the docDefaults 200", () =>
    assert.equal(effectiveSpacing(pkg, inserted.pPrXml, "before"), "0"));
  test("E: deletion would have rendered 200 -- confirm the default really is nonzero in this fixture", () =>
    assert.equal(effectiveSpacing(pkg, '<w:pPr><w:spacing w:after="0"/></w:pPr>', "before"), "200"));

  // The same flaw on the in-place symmetric edit, against a docDefaults
  // after -- which friend-1 does not have but all seven spike fixtures do.
  const sym = runInsertion(threeBulletBody, 2);
  test("E: the demoted paragraph's own w:after is the literal string '0', not absent", () =>
    assert.equal(spacingAttr(sym.paras[2].pPrXml, "after"), "0"));
  test("E: so its EFFECTIVE spacing-after is 0, not the docDefaults 120", () =>
    assert.equal(effectiveSpacing(sym.pkg, sym.paras[2].pPrXml, "after"), "0"));

  // FIX 5: the mutation of an EXISTING paragraph is recorded structurally,
  // with the original value, so the review UI can surface and reverse it.
  const mut = sym.item.mutations;
  test("E: the in-place mutation is recorded structurally, not only as prose", () => {
    assert.equal(mut.length, 1);
    assert.equal(mut[0].kind, "existing-paragraph-pPr");
    assert.equal(mut[0].property, "w:spacing/@w:after");
  });
  test("E: the record carries the ORIGINAL value and an undo", () => {
    assert.equal(mut[0].from, "160");
    assert.equal(mut[0].to, "0");
    assert.deepEqual(mut[0].undo, { property: "w:spacing/@w:after", value: "160" });
  });
  test("E: the record addresses the paragraph it mutated, by part and index", () => {
    assert.equal(mut[0].part, PART);
    assert.equal(mut[0].paragraphIndex, 2);
  });
  test("E: an insertion that mutates nothing records no mutation", () => assert.equal(item.mutations.length, 0));
  test("E: donor adjustments are also structured", () => {
    const adj = item.donorAdjustments.find((a) => a.property === "w:spacing/@w:before");
    assert.ok(adj, "expected a structured spacing-before adjustment");
    assert.equal(adj.from, "240");
    assert.equal(adj.to, "0");
  });
}

// ---------------------------------------------------------------------------
// F. TWO INSERTIONS ON ONE ANCHOR (review blocking finding 2). "Add two
// bullets to this role" is the most ordinary multi-bullet request there is.
// Both land on the same list-last anchor, so both derive the same
// symmetric-case REPLACE of that anchor's pPr -- and a descending-offset
// splice loop that applies the same byte range twice works the second time
// against an already-shortened string. Measured before the fix on exactly
// this input: anchor text destroyed, <w:r> balance 5/6, not well formed,
// both insertions still reporting status "applied".
// ---------------------------------------------------------------------------
{
  const { pkg, report, outXml, paras } = runInsertions(threeBulletBody, [2, 2], {
    texts: ["ADDED-BY-TEST: first new bullet.", "ADDED-BY-TEST: second new bullet."],
  });
  test("F: both insertions apply", () => assert.deepEqual(report.items.map((i) => i.status), ["applied", "applied"]));
  test("F: the edited part is WELL-FORMED XML (Word rejects the file otherwise)", () => assert.equal(xmlWellFormed(outXml), "ok"));
  test("F: <w:r> open/close tags balance", () =>
    assert.equal((outXml.match(/<w:r[ >]/g) ?? []).length, (outXml.match(/<\/w:r>/g) ?? []).length));
  test("F: the anchor paragraph's own text SURVIVES", () => assert.ok(paras.some((q) => q.text === "bullet three, last")));
  test("F: exactly two paragraphs were added", () => assert.equal(paras.length, 5));
  test("F: the two new bullets land in the order they were requested", () =>
    assert.deepEqual(paras.slice(3).map((q) => q.text), ["ADDED-BY-TEST: first new bullet.", "ADDED-BY-TEST: second new bullet."]));
  test("F: the anchor's pPr was mutated ONCE, not twice", () => {
    const all = report.items.flatMap((i) => i.mutations);
    assert.equal(all.length, 1, `expected one recorded mutation, got ${all.length}`);
  });
  test("F: the demoted anchor's spacing-after is an explicit zero, exactly once", () => {
    const anchorPara = paras.find((q) => q.text === "bullet three, last");
    assert.equal(spacingAttr(anchorPara.pPrXml, "after"), "0");
    assert.equal((anchorPara.pPrXml.match(/w:after=/g) ?? []).length, 1);
    assert.ok(noVisibleSpacing(pkg, anchorPara.pPrXml, "after"));
  });
  test("F: no warnings were needed (the two replacements were byte-identical)", () => assert.deepEqual(report.warnings, []));

  // And the ordinary multi-anchor batch must be unaffected.
  const multi = runInsertions(threeBulletBody, [0, 2], { texts: ["ADDED-BY-TEST: a.", "ADDED-BY-TEST: b."] });
  test("F: two insertions on DIFFERENT anchors still both apply, well formed", () => {
    assert.deepEqual(multi.report.items.map((i) => i.status), ["applied", "applied"]);
    assert.equal(xmlWellFormed(multi.outXml), "ok");
    assert.equal(multi.paras.length, 5);
  });
}

// ---------------------------------------------------------------------------
// G. MIXED OUTLINE LEVELS (review blocking finding 3). One w:numId covers
// every level of a multi-level list, and each level has its own w:ind. A
// donor chosen across levels moves the new bullet to the donor's level --
// which is precisely what fixture 1's p11 case exists to prevent. Measured
// before the fix on this input: a new bullet after an ilvl=1 anchor came out
// ilvl=0 / ind=720.
// ---------------------------------------------------------------------------
{
  const L0 = '<w:spacing w:before="0" w:after="0"/><w:ind w:left="720"/>';
  const L1 = '<w:spacing w:before="0" w:after="0"/><w:ind w:left="1440"/>';
  const body = [
    p(r("top a"), { style: "ListParagraph", numId: 20, ilvl: 0, pPr: L0 }),
    p(r("top b"), { style: "ListParagraph", numId: 20, ilvl: 0, pPr: L0 }),
    p(r("SUB c"), { style: "ListParagraph", numId: 20, ilvl: 1, pPr: L1 }),
    p(r("top d"), { style: "ListParagraph", numId: 20, ilvl: 0, pPr: L0 }),
    p(r("top e"), { style: "ListParagraph", numId: 20, ilvl: 0, pPr: L0 }),
  ].join("");

  // The ilvl=1 bullet is the MINORITY shape, so a numId-only modal picks
  // ilvl=0 and promotes the new bullet a level.
  const { paras, item } = runInsertion(body, 2);
  const inserted = paras[3];
  test("G: insert after a sub-bullet applies", () => assert.equal(item.status, "applied"));
  test("G: the new paragraph keeps the anchor's OUTLINE LEVEL (ilvl=1, not promoted to 0)", () =>
    assert.match(inserted.pPrXml, /<w:ilvl w:val="1"\/>/));
  test("G: and therefore the level's own indent (1440, not 720)", () => assert.match(inserted.pPrXml, /w:ind w:left="1440"/));
  test("G: the donor source says which level it searched", () => assert.match(item.notes.join(" | "), /ilvl=1/));

  // Inserting after a TOP-level bullet in the same run must still see the
  // top-level interior, not be confused by the sub-bullet sitting in it.
  const { paras: paras2, item: item2 } = runInsertion(body, 1);
  test("G: insert after a top-level bullet keeps ilvl=0", () => assert.match(paras2[2].pPrXml, /<w:ilvl w:val="0"\/>/));
  test("G: ...with the top level's indent (720)", () => assert.match(paras2[2].pPrXml, /w:ind w:left="720"/));
  test("G: ...and its donor came from a same-level interior sibling", () => assert.match(item2.notes.join(" | "), /ilvl=0/));
}

// ---------------------------------------------------------------------------
// H. mc:Fallback FILTERING (review finding 4). A text box writes its body
// content twice -- mc:Choice, then a VML twin under mc:Fallback -- at
// contiguous paragraph indices carrying the same w:numId. Grouping over the
// unfiltered parse therefore merges a list with its own twin, so the real
// last bullet stops looking last and the symmetric fix does the opposite of
// its job. edit-plan.mjs and diagnose.mjs both filter inFallback; the engine
// now does too.
// ---------------------------------------------------------------------------
{
  const tbList = [
    p(r("tb bullet one"), { style: "ListParagraph", numId: 30, pPr: '<w:spacing w:before="0" w:after="0"/>' }),
    p(r("tb bullet two"), { style: "ListParagraph", numId: 30, pPr: '<w:spacing w:before="0" w:after="0"/>' }),
    p(r("tb bullet three, last"), { style: "ListParagraph", numId: 30, pPr: '<w:spacing w:before="0" w:after="160"/>' }),
  ].join("");
  const body = p(textBox({ id: 1, name: "tb", cx: 2000000, cy: 1000000, posXEmu: 0, posYEmu: 0, body: tbList }));
  // Choice bullets are paragraphs 1..3; the Fallback twins are 4..6.
  const { pkg, paras, item, outXml } = runInsertion(body, 3);
  test("H: text-box insertion applies and mirrors into both copies", () => {
    assert.equal(item.status, "applied");
    assert.equal(item.sites, 2);
  });
  test("H: the edited part is still well formed", () => assert.equal(xmlWellFormed(outXml), "ok"));
  test("H: the mc:Choice last bullet is recognised as the list's last item despite its twin", () => {
    assert.equal(item.mutations.length, 1, "expected the symmetric mutation to fire on the real last bullet");
    assert.equal(item.mutations[0].paragraphIndex, 3);
    assert.equal(item.mutations[0].from, "160");
  });
  const choiceLast = paras.find((q) => q.container === "txbx" && q.text === "tb bullet three, last");
  test("H: ...and its stale spacing-after is an explicit zero", () => {
    assert.equal(spacingAttr(choiceLast.pPrXml, "after"), "0");
    assert.ok(noVisibleSpacing(pkg, choiceLast.pPrXml, "after"));
  });
  // KNOWN LIMIT, asserted so it cannot change silently: the Fallback twin is
  // NOT given a donor pass, so it keeps its own stale spacing-after. See
  // insert-engine.mjs's twin comment for why the inFallback filter cannot
  // fix this and what would.
  const fbLast = paras.find((q) => q.inFallback && q.text === "tb bullet three, last");
  test("H: KNOWN LIMIT -- the mc:Fallback twin still keeps its own stale spacing-after", () =>
    assert.equal(spacingAttr(fbLast.pPrXml, "after"), "160"));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
