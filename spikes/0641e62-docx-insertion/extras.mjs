// Supplementary probes. Each answers one question run-spike.mjs leaves open.
import { writeFileSync } from "node:fs";
import { readDocx, writeDocx, partAsString, textCarryingParts } from "./docx-io.mjs";
import { parseParagraphs } from "./ooxml-model.mjs";
import { applyInsertions } from "./insert-engine.mjs";
import { applyEdits, extractParagraphs } from "./substitute-engine.mjs";
import { pageFill, styleMap, paragraphMetrics } from "./page.mjs";
import { zipIntegrity, xmlWellFormed, readBack, changedParts } from "./validate.mjs";
import { checkPartOrder } from "./schema-order.mjs";
import { INSERTIONS } from "./insertions.mjs";

const log = [];
const say = (s = "") => {
  log.push(s);
  console.log(s);
};

// ---------------------------------------------------------------------------
// 1. WHAT CROSSED THE PAGE BOUNDARY, paragraph by paragraph (fixture 7)
// ---------------------------------------------------------------------------
say("================================================================");
say("1. FIXTURE 7 -- WHAT ACTUALLY CROSSES ONTO PAGE 2");
say("================================================================");
{
  const before = pageFill(readDocx("fixtures/7-page-boundary.docx"));
  const after = pageFill(readDocx("out/7-page-boundary.INSERTED.docx"));
  say(`  before: ${before.totalPt}pt, ${before.pages} page(s), ${before.slackPt}pt of slack at the bottom`);
  say(`  after:  ${after.totalPt}pt, ${after.pages} page(s) -- over by ${Math.round((after.totalPt - after.usablePt) * 10) / 10}pt`);
  const spilled = after.rows.filter((r) => r.page > 1);
  say(`  paragraphs now on page 2: ${spilled.length}`);
  for (const r of spilled) say(`     [${r.styleId ?? "Normal"}] ${JSON.stringify(r.text)}`);
  const lastOnPage1 = after.rows.filter((r) => r.page === 1).slice(-1)[0];
  say(`  last paragraph on page 1: [${lastOnPage1.styleId ?? "Normal"}] ${JSON.stringify(lastOnPage1.text)}`);
  say("");
  say("  ORPHAN ANALYSIS. If the last thing on page 1 is a heading and its");
  say("  body is on page 2, that is the orphaned-heading failure. Here the");
  say("  heading styles carry <w:keepNext>, which tells Word to move a");
  say("  heading onto the next page rather than leave it stranded -- so the");
  say("  likely real outcome is 'Education and its one line both move to");
  say("  page 2', not 'Education stranded alone'. That is MILDER than");
  say("  orphaning and still means a one-page resume became two pages.");
  say("  keepNext on Heading1/Heading2 in this fixture's styles.xml: " +
    (/<w:style [^>]*w:styleId="Heading1"[\s\S]*?<\/w:style>/.exec(partAsString(readDocx("fixtures/7-page-boundary.docx"), "word/styles.xml"))?.[0].includes("<w:keepNext/>") ? "yes" : "no"));
  say("  NOT EVERY RESUME HAS THAT. A resume whose headings are direct-");
  say("  formatted rather than styled (very common in hand-built resumes and");
  say("  in Google Docs exports -- see fixture 5, where every heading is a");
  say("  plain paragraph with bold runs and NO pStyle) has no keepNext, and");
  say("  will orphan.");
  const g = readDocx("fixtures/5-google-docs-export.docx");
  const gstyles = parseParagraphs(partAsString(g, "word/document.xml"));
  const styled = gstyles.filter((p) => /<w:pStyle/.test(p.pPrXml ?? "")).length;
  say(`  fixture 5 paragraphs carrying a w:pStyle: ${styled} of ${gstyles.length}`);
}

// ---------------------------------------------------------------------------
// 2. TWO-COLUMN REFLOW (fixture 2) -- measured at the real column width
// ---------------------------------------------------------------------------
say("");
say("================================================================");
say("2. FIXTURE 2 -- TWO-COLUMN REFLOW AT THE REAL COLUMN WIDTH");
say("================================================================");
{
  // 540pt text width, 21.6pt gutter (w:space=432 twips), two equal columns.
  const colPt = (540 - 21.6) / 2;
  for (const [tag, file] of [
    ["before", "fixtures/2-two-column-colour.docx"],
    ["after ", "out/2-two-column-colour.INSERTED.docx"],
  ]) {
    const pkg = readDocx(file);
    const sm = styleMap(pkg);
    // Only the paragraphs after the banner section break flow in two columns.
    const paras = parseParagraphs(partAsString(pkg, "word/document.xml")).filter((p) => p.container === "body");
    const breakAt = paras.findIndex((p) => p.hasSectPr);
    const flowing = paras.slice(breakAt + 1);
    let h = 0;
    let lines = 0;
    for (const p of flowing) {
      const m = paragraphMetrics(pkg, sm, p, colPt);
      h += m.heightPt;
      lines += m.lines;
    }
    say(`  ${tag}: ${flowing.length} flowing paragraphs, ${lines} wrapped lines, ${Math.round(h * 10) / 10}pt of column content`);
    say(`          column height needed if balanced across 2 columns: ~${Math.round((h / 2) * 10) / 10}pt`);
  }
  say("");
  say("  THE POINT, unchanged from spike 1 and sharper for insertion: there");
  say("  is NO marker in the file saying which column a paragraph lands in.");
  say("  Word decides at layout time. An inserted bullet near the foot of");
  say("  column one pushes a line into column two, which pushes a line off");
  say("  the page. The engine cannot see it and no validity check detects it.");
}

// ---------------------------------------------------------------------------
// 3. TEXT-BOX TWIN AGREEMENT (fixture 4)
// ---------------------------------------------------------------------------
say("");
say("================================================================");
say("3. FIXTURE 4 -- DO THE mc:Choice AND mc:Fallback COPIES STILL AGREE?");
say("================================================================");
{
  for (const [tag, file] of [
    ["before", "fixtures/4-text-box-colour.docx"],
    ["after ", "out/4-text-box-colour.INSERTED.docx"],
  ]) {
    const paras = parseParagraphs(partAsString(readDocx(file), "word/document.xml"));
    const choice = paras.filter((p) => p.container === "txbx").map((p) => p.text);
    const fallback = paras.filter((p) => p.container === "txbx-fallback").map((p) => p.text);
    const agree = JSON.stringify(choice) === JSON.stringify(fallback);
    say(`  ${tag}: ${choice.length} mc:Choice paragraphs, ${fallback.length} mc:Fallback paragraphs -- ${agree ? "IDENTICAL" : "DISAGREE"}`);
    if (!agree) {
      say(`     choice:   ${JSON.stringify(choice)}`);
      say(`     fallback: ${JSON.stringify(fallback)}`);
    }
  }
  say("");
  say("  An engine that wrote only the mc:Choice copy would leave a document");
  say("  where Word 2010+ shows five lines in the box and an older Word, a");
  say("  third-party reader or an ATS text extractor shows four. Nothing");
  say("  reports it. This spike writes both (sites=2 in the main log).");
}

// ---------------------------------------------------------------------------
// 4. SECOND PASS -- insert into a file this engine already produced
// ---------------------------------------------------------------------------
say("");
say("================================================================");
say("4. SECOND PASS -- editing a file the engine itself wrote");
say("================================================================");
{
  const pkg = readDocx("out/1-plain-colour.INSERTED.docx");
  const paras = parseParagraphs(partAsString(pkg, "word/document.xml"));
  // The bullet inserted last pass is now p9. Anchor on it.
  const idx = paras.findIndex((p) => p.text.startsWith("Partnered with the carrier-sourcing"));
  say(`  the bullet inserted in pass 1 is now paragraph index ${idx} (it was inserted after p8)`);
  const report = applyInsertions(pkg, [
    {
      after: { part: "word/document.xml", index: idx },
      text: "Ran the quarterly carrier review with the depot leads and the sourcing team.",
      why: "second pass, anchored on a paragraph the engine itself created",
    },
  ], { policy: "clone" });
  writeDocx(pkg, "out/1-plain-colour.SECOND-PASS.docx");
  const item = report.items[0];
  say(`  status: ${item.status}, anchor style=${item.anchorStyle}, numId=${item.anchorNumId}, ilvl=${item.anchorIlvl}`);
  say(`  zip integrity: ${zipIntegrity("out/1-plain-colour.SECOND-PASS.docx")}`);
  say(`  XML well formed: ${xmlWellFormed("out/1-plain-colour.SECOND-PASS.docx")}`);
  const order = checkPartOrder(partAsString(readDocx("out/1-plain-colour.SECOND-PASS.docx"), "word/document.xml"));
  say(`  child order: ${order.pPr.problems.length + order.rPr.problems.length === 0 ? "ok" : "PROBLEMS"}`);
  say(`  parts changed vs pass 1 output: ${JSON.stringify(changedParts("out/1-plain-colour.INSERTED.docx", "out/1-plain-colour.SECOND-PASS.docx"))}`);
  say("  -> a paragraph this engine wrote is a perfectly good anchor for the");
  say("     next one, because it was cloned from a real one.");
}

// ---------------------------------------------------------------------------
// 5. HYPERLINK SCOPE (fixture 5)
// ---------------------------------------------------------------------------
say("");
say("================================================================");
say("5. FIXTURE 5 -- DOES AN INSERTION ABSORB A HYPERLINK?");
say("================================================================");
{
  const pkg = readDocx("out/5-google-docs-export.INSERTED.docx");
  const paras = parseParagraphs(partAsString(pkg, "word/document.xml"));
  const inserted = paras.find((p) => p.text.startsWith("Added Airflow sensors"));
  const linkRuns = inserted.runs.filter((r) => r.inHyperlink).length;
  say(`  inserted paragraph: ${JSON.stringify(inserted.text.slice(0, 60))}`);
  say(`  runs inside <w:hyperlink>: ${linkRuns}`);
  say(`  the hyperlink relationship is still intact: ${/rId4/.test(partAsString(pkg, "word/document.xml")) ? "yes" : "NO"}`);
  say("");
  say("  SPIKE 1 FOUND THAT A SUBSTITUTION HERE ABSORBED THE HYPERLINK -- the");
  say("  inserted words inherited the link. AN INSERTION DOES NOT, and the");
  say("  reason is structural rather than lucky: the new <w:p> is a sibling of");
  say("  the anchor paragraph, so it is outside the <w:hyperlink> element");
  say("  entirely. There is no way for it to be inside one. This is a real");
  say("  respect in which insertion is SAFER than substitution.");
}

// ---------------------------------------------------------------------------
// 6. SUBSTITUTION AND INSERTION IN ONE PASS -- the ordering constraint
// ---------------------------------------------------------------------------
say("");
say("================================================================");
say("6. SUBSTITUTION + INSERTION IN ONE PASS -- ORDER IS LOAD-BEARING");
say("================================================================");
{
  // Three approved substitutions. The third is deliberately a SHORT find
  // string, because that is what spike 1's recommended affix-trimming policy
  // produces: it narrows the replaced span to the few words that actually
  // changed, which is good for formatting and bad for addressing.
  const SUBS = [
    {
      at: { part: "word/document.xml", index: 6 },
      find: "cutting empty-mile cost by 18% across the Fernhollow depot network.",
      replace: "cutting empty-mile cost by 18% across the Fernhollow depot network and freeing two tractors for spot work.",
    },
    {
      at: { part: "word/document.xml", index: 3 },
      find: "Operations analyst with nine years",
      replace: "Operations analyst with nine years of freight scheduling and carrier-contract work",
    },
    {
      at: { part: "word/document.xml", index: 13 },
      find: "depot",
      replace: "regional depot",
      approvedParagraph: "Cut depot overtime spend by a fifth in the first full planning cycle.",
    },
  ];
  const INS = INSERTIONS["1-plain-colour.docx"];

  // (a) substitutions FIRST, then insertions. Substitution never adds or
  //     removes a paragraph (spike 1's invariant), so every insertion handle
  //     is still valid, and applyInsertions re-reads the part so the byte
  //     offsets it computes are the post-substitution ones.
  {
    const pkg = readDocx("fixtures/1-plain-colour.docx");
    const sub = applyEdits(pkg, SUBS, { formattingPolicy: "trim-affixes" });
    const ins = applyInsertions(pkg, INS, { policy: "clone" });
    writeDocx(pkg, "out/1-plain-colour.COMBINED.docx");
    const applied = ins.items.filter((i) => i.status === "applied").length;
    say(`  (a) substitutions then insertions: ${sub.edits.filter((e) => e.status === "applied").length}/3 substitutions, ${applied}/4 insertions`);
    {
      const paras = parseParagraphs(partAsString(readDocx("out/1-plain-colour.COMBINED.docx"), "word/document.xml"));
      const hit = paras.find((q) => q.text.includes("regional depot"));
      say(`      the short-find substitution landed in: ${JSON.stringify(hit?.text.slice(0, 70))}`);
      say(`      approved paragraph was:                ${JSON.stringify(SUBS[2].approvedParagraph.slice(0, 70))}`);
      say(`      -> ${hit?.text.startsWith("Cut regional depot") ? "CORRECT" : "WRONG PARAGRAPH"}`);
    }
    say(`      zip ${zipIntegrity("out/1-plain-colour.COMBINED.docx")}, XML ${xmlWellFormed("out/1-plain-colour.COMBINED.docx")}`);
    const paras = parseParagraphs(partAsString(readDocx("out/1-plain-colour.COMBINED.docx"), "word/document.xml"));
    say(`      paragraph count 21 -> ${paras.length}`);
    for (const ii of ins.items) {
      if (ii.status !== "applied") continue;
      say(`      landed after p${ii.after.index}: ${JSON.stringify(ii.anchorText.slice(0, 46))}`);
    }
  }

  // (b) insertions FIRST, then substitutions, using the SAME handles. The
  //     insertions have shifted every index at or after each insertion point,
  //     so the substitution handles now point at the wrong paragraphs.
  {
    const pkg = readDocx("fixtures/1-plain-colour.docx");
    applyInsertions(pkg, INS, { policy: "clone" });
    const sub = applyEdits(pkg, SUBS, { formattingPolicy: "trim-affixes" });
    writeDocx(pkg, "out/1-plain-colour.COMBINED-WRONG-ORDER.docx");
    say("");
    say("  (b) insertions then substitutions, SAME handles:");
    for (const e of sub.edits)
      say(`      ${e.status === "applied" ? "applied" : e.status.toUpperCase()}  ${JSON.stringify(e.find.slice(0, 50))}`);
    say(`      zip ${zipIntegrity("out/1-plain-colour.COMBINED-WRONG-ORDER.docx")}, XML ${xmlWellFormed("out/1-plain-colour.COMBINED-WRONG-ORDER.docx")}`);
    {
      const paras = parseParagraphs(partAsString(readDocx("out/1-plain-colour.COMBINED-WRONG-ORDER.docx"), "word/document.xml"));
      const hit = paras.find((q) => q.text.includes("regional depot"));
      say(`      the short-find substitution landed in: ${JSON.stringify(hit?.text.slice(0, 70))}`);
      say(`      approved paragraph was:                ${JSON.stringify(SUBS[2].approvedParagraph.slice(0, 70))}`);
      say(`      -> ${hit && hit.text.startsWith("Cut regional depot") ? "CORRECT" : "WRONG PARAGRAPH -- a change the user never approved, in a file that opens cleanly"}`);
      say("      READ THAT CAREFULLY. The first two substitutions still applied");
      say("      correctly -- but only because their handles (p3, p6) sit BEFORE");
      say("      every insertion point, so nothing shifted them. The third was");
      say("      downstream of two insertions, its handle moved by two, and the");
      say("      paragraph it landed on happened to contain the word it was");
      say("      looking for. So it was rewritten silently, in a file that opens");
      say("      cleanly and passes every check in this spike.");
      say("      Short find strings are not an edge case: affix trimming is spike");
      say("      1's RECOMMENDED policy and it produces them by design (it cut the");
      say("      average span from 3.85 runs to 1.69 by shrinking it to the words");
      say("      that changed). The safety of the whole scheme rests on handle");
      say("      discipline, not on the find string being distinctive.");
    }
  }
  say("");
  say("  RULE FOR THE ENGINE: resolve every handle against the pristine");
  say("  document, apply all SUBSTITUTIONS first (they preserve paragraph");
  say("  indices), then apply all INSERTIONS bottom-up. Never the reverse, and");
  say("  never interleaved.");
}

writeFileSync("out/extras.txt", log.join("\n") + "\n");
console.log("\n-> out/extras.txt");
