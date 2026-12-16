// RE-MEASURE SPIKE 2'S THREE FAILURE SHAPES ON REAL DOCUMENTS (ticket item 2).
//   (a) fixed-height text boxes      -- spike 2's worst case, fixture 4
//   (b) exact-height table rows      -- fixture 6, the one Nicole impeached
//   (c) the page boundary            -- fixture 7
// Also checks whether spike 1/2's own detectors can SEE these shapes in a real
// document, which is a different question from whether the shapes are there.
import { readDocx, partAsString } from "../0641e62-docx-insertion/docx-io.mjs";
import { textBoxes, tableCellLines } from "../0641e62-docx-insertion/layout.mjs";
import { exactHeightRows, pageFill } from "../0641e62-docx-insertion/page.mjs";
import { preflight } from "../0641e62-docx-insertion/preflight.mjs";
import { sections } from "./survey.mjs";
import { documentFlow } from "./flow.mjs";
import { advanceCensus } from "./calibrate.mjs";

for (const path of process.argv.slice(2)) {
  const pkg = readDocx(path);
  const doc = partAsString(pkg, "word/document.xml");
  const secs = sections(pkg);
  const geo = secs[0];
  const adv = advanceCensus(pkg);
  console.log(`\n### ${path.split("/").pop()}`);

  // (a) fixed-height text boxes
  const txbx = (doc.match(/<w:txbxContent>/g) ?? []).length;
  const extents = (doc.match(/<wp:extent /g) ?? []).length;
  const drawings = (doc.match(/<w:drawing>/g) ?? []).length;
  const pf = preflight(pkg);
  console.log(`  (a) FIXED-HEIGHT TEXT BOX: w:drawing=${drawings}, wp:extent=${extents}, w:txbxContent=${txbx}; spike 1 preflight fixedHeightTextBoxes=${pf.hazards.fixedHeightTextBoxes}; layout.textBoxes() found ${textBoxes(pkg).length}`);
  console.log(`      => ${txbx === 0 ? "SHAPE ABSENT. Nothing in this document can exhibit spike 2's fixture-4 failure." : "present -- measure it"}`);

  // (b) exact-height table rows
  const trs = [...doc.matchAll(/<w:tr\b[^>]*>/g)].length;
  const rules = [...doc.matchAll(/<w:trHeight[^>]*w:hRule="([^"]+)"/g)].map((m) => m[1]);
  const counts = rules.reduce((a, r) => ((a[r] = (a[r] ?? 0) + 1), a), {});
  console.log(`  (b) EXACT-HEIGHT TABLE ROW: tables=${(doc.match(/<w:tbl>/g) ?? []).length}, rows=${trs}, hRule census=${JSON.stringify(counts)}`);
  console.log(`      page.exactHeightRows() found ${exactHeightRows(pkg).length}; layout.tableCellLines() found ${tableCellLines(pkg).length} cell(s)`);
  const gridCols = (doc.match(/<w:gridCol /g) ?? []).length;
  const tcW = (doc.match(/<w:tcW /g) ?? []).length;
  console.log(`      cell width source: w:tcW=${tcW}, w:gridCol=${gridCols}${trs && tcW === 0 ? "  <== cells carry NO w:tcW, so both spike detectors read a width of zero or skip the cell entirely" : ""}`);
  console.log(`      => ${(counts.exact ?? 0) === 0 ? "NO exact-height row. This document cannot exhibit spike 2's fixture-6 failure; every row here is atLeast or unconstrained, and both GROW." : `${counts.exact} exact-height row(s) -- measure`}`);

  // (c) the page boundary
  const fbEm = adv.coverage >= 50 ? adv.measuredAvgEm : 0.45;
  const f = documentFlow(pkg, { usableHeightPt: geo.usableHeightPt, columnWidthPt: geo.usableWidthPt, fallbackEm: fbEm, sectionList: secs });
  const crude = pageFill(pkg, { widthPt: geo.usableWidthPt, usablePt: geo.usableHeightPt });
  console.log(`  (c) PAGE BOUNDARY: measured ${f.totalPt}pt = ${f.pages} page(s), ${f.slackOnLastPagePt}pt slack on the last page (~${Math.round(f.slackOnLastPagePt / 15.6)} body lines)`);
  console.log(`      spike 2's page.mjs says ${crude.totalPt}pt = ${crude.pages} page(s), ${crude.slackPt}pt slack  [${crude.pages === f.pages ? "same page count" : "DIFFERENT PAGE COUNT"}]`);
}
