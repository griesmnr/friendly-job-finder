// Ticket 8d85c3d: unit tests for donor selection, run directly against
// insert-engine.mjs with small hand-built document.xml fragments -- no zip,
// no fixtures/ directory, no node_modules of its own. `setPart`/`partAsString`
// (from the shared docx-io.mjs) are plain string<->Uint8Array wrappers, so a
// fake pkg = { files: {} } is enough to drive applyInsertions() exactly as
// the real engine would see it.
//
// FAILING-BEFORE-PASSING-AFTER: test B1 below is the fixture for the
// originally-reported bug (a new second bullet inheriting the first
// bullet's deliberate spacing-before). Run against the pre-fix engine (the
// anchor's own pPr cloned verbatim, no donor concept) it fails: the new
// paragraph's pPr contains `w:before="240"`. Against the fixed engine it
// passes. This file is the fixture+test pair the acceptance criteria ask
// for; the commit history carries the red-then-green (fixture added before
// the fix commit would fail here; after it, this whole file passes).
//
// Every string used is synthetic and structural -- no real resume content.

import assert from "node:assert/strict";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { partAsString, setPart } from "../0641e62-docx-insertion/docx-io.mjs";
import { applyInsertions } from "../0641e62-docx-insertion/insert-engine.mjs";
import { p, r } from "../0641e62-docx-insertion/fixture-dsl.mjs";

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

function pkgFromParas(bodyXml) {
  const pkg = { files: {}, order: [PART] };
  setPart(pkg, PART, bodyXml);
  return pkg;
}

function spacingAttr(pPrXml, name) {
  if (!pPrXml) return undefined;
  return new RegExp(`<w:spacing\\b[^>]*\\bw:${name}="([^"]*)"`).exec(pPrXml)?.[1];
}

/** "0" and absent are both "no visible spacing" -- the engine deliberately
 * leaves an explicit "0" alone (nothing to fix), so tests treat them as the
 * same outcome rather than asserting the engine rewrites harmless zeros. */
function noVisibleSpacing(pPrXml, name) {
  const v = spacingAttr(pPrXml, name);
  return v === undefined || /^0+$/.test(v);
}

function runInsertion(bodyXml, afterIndex, text = "ADDED-BY-TEST: filler content.") {
  const pkg = pkgFromParas(bodyXml);
  const report = applyInsertions(pkg, [{ after: { part: PART, index: afterIndex }, text, why: "test" }], { policy: "clone" });
  const outXml = partAsString(pkg, PART);
  const paras = parseParagraphs(outXml);
  return { report, paras, item: report.items[0] };
}

console.log("Ticket 8d85c3d -- donor-selection tests\n");

// ---------------------------------------------------------------------------
// Degenerate case 1: a ONE-BULLET list. No interior sibling exists at all.
// Decision: clone the sole bullet, but strip its spacing-before (the new
// paragraph can never be first) and, since the sole bullet is also the
// list's only -- hence LAST -- item, strip the sole bullet's OWN
// spacing-after in place once it is no longer last (symmetric case).
// ---------------------------------------------------------------------------
{
  const body = [
    p(r("Role heading"), { style: "Heading2" }),
    p(r("The only bullet in this role."), { style: "ListParagraph", numId: 10, pPr: '<w:spacing w:before="240" w:after="200"/>' }),
    p(r("Next section heading"), { style: "Heading2" }),
  ].join("");

  const { paras, item } = runInsertion(body, 1);
  test("1-bullet list: applies", () => assert.equal(item.status, "applied"));
  test("1-bullet list: donor source is 'sole list member'", () => assert.match(item.notes.join(" | "), /sole list member/));
  const inserted = paras[2]; // heading(0), bullet(1), NEW(2), next heading(3)
  test("1-bullet list: new paragraph has NO spacing-before", () => assert.equal(spacingAttr(inserted.pPrXml, "before"), undefined));
  test("1-bullet list: new paragraph INHERITS spacing-after (it is now last)", () => assert.equal(spacingAttr(inserted.pPrXml, "after"), "200"));
  const oldAnchor = paras[1];
  test("1-bullet list: anchor's OWN spacing-after is stripped (no longer last)", () => assert.equal(spacingAttr(oldAnchor.pPrXml, "after"), undefined));
  test("1-bullet list: anchor's OWN spacing-before is untouched (still first)", () => assert.equal(spacingAttr(oldAnchor.pPrXml, "before"), "240"));
}

// ---------------------------------------------------------------------------
// Degenerate case 2: a TWO-BULLET list where both carry distinct edge
// formatting -- Nicole's named case. No middle exists to copy.
// Decision: clone the anchor, strip spacing-before unconditionally (new
// paragraph can't be first); strip/inherit spacing-after depending on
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
  const { paras, item } = runInsertion(twoBulletBody.join(""), 1);
  test("2-bullet list, insert after FIRST: applies", () => assert.equal(item.status, "applied"));
  const inserted = paras[2]; // heading, bullet1, NEW, bullet2, heading
  test("2-bullet list, insert after FIRST: new paragraph does NOT inherit bullet1's spacing-before (THE BUG)", () =>
    assert.equal(spacingAttr(inserted.pPrXml, "before"), undefined));
  test("2-bullet list, insert after FIRST: new paragraph has no VISIBLE spacing-after (not becoming last)", () =>
    assert.ok(noVisibleSpacing(inserted.pPrXml, "after")));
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
  const { paras, item } = runInsertion(twoBulletBody.join(""), 2);
  test("2-bullet list, insert after LAST: applies", () => assert.equal(item.status, "applied"));
  const inserted = paras[3]; // heading, bullet1, bullet2, NEW, heading
  test("2-bullet list, insert after LAST: new paragraph has no VISIBLE spacing-before", () =>
    assert.ok(noVisibleSpacing(inserted.pPrXml, "before")));
  test("2-bullet list, insert after LAST: new paragraph INHERITS spacing-after (it is now last)", () =>
    assert.equal(spacingAttr(inserted.pPrXml, "after"), "200"));
  const bullet2 = paras[2];
  test("SYMMETRIC CASE: old-last bullet's own spacing-after is stripped (no longer last)", () =>
    assert.equal(spacingAttr(bullet2.pPrXml, "after"), undefined));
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

  const { paras, item } = runInsertion(body, 4); // after the true last item
  test("modal + symmetric: applies", () => assert.equal(item.status, "applied"));
  test("modal + symmetric: donor source names the interior modal", () => assert.match(item.notes.join(" | "), /modal of 3 interior/));
  const inserted = paras[5];
  test("modal + symmetric: new paragraph takes the MAJORITY interior ind (720), not the true-last's own ind", () =>
    assert.match(inserted.pPrXml, /w:ind w:left="720"/));
  test("modal + symmetric: new paragraph has no VISIBLE spacing-before", () => assert.ok(noVisibleSpacing(inserted.pPrXml, "before")));
  test("modal + symmetric: new paragraph INHERITS the true-last's spacing-after", () => assert.equal(spacingAttr(inserted.pPrXml, "after"), "200"));
  const oldLast = paras[4];
  test("modal + symmetric: old-last's own spacing-after is stripped", () => assert.equal(spacingAttr(oldLast.pPrXml, "after"), undefined));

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
{
  const body = [
    p(r("bullet one"), { style: "ListParagraph", numId: 14, pPr: '<w:spacing w:before="0" w:after="0"/>' }),
    p(r("bullet two"), { style: "ListParagraph", numId: 14, pPr: '<w:spacing w:before="0" w:after="0"/>' }),
    p(r("bullet three, last"), { style: "ListParagraph", numId: 14, pPr: '<w:spacing w:before="0" w:after="160"/>' }),
  ].join("");
  const { paras, item } = runInsertion(body, 2);
  test("symmetric (minimal repro): applies", () => assert.equal(item.status, "applied"));
  test("symmetric (minimal repro): new last paragraph has the after-spacing", () => assert.equal(spacingAttr(paras[3].pPrXml, "after"), "160"));
  test("symmetric (minimal repro): demoted old-last no longer carries it", () => assert.equal(spacingAttr(paras[2].pPrXml, "after"), undefined));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
