// HOW MUCH CAN THIS DOCUMENT TAKE? -- the per-document line budget, and the
// orphan question.
//
// Spike 2 recommended surfacing "how many lines can this container take" as a
// budget the AI call is given up front. This computes it for a whole document
// by adding one median-length bullet at a time to the LAST list in the
// document and re-flowing until the page count rises. It also answers the
// orphan question structurally: whether this document's headings carry
// w:keepNext, which is what decides whether crossing the boundary strands a
// heading alone at the bottom of page one.
import { readDocx, writeDocx, partAsString } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { applyInsertions } from "../0641e62-docx-insertion/insert-engine.mjs";
import { sections } from "./survey.mjs";
import { documentFlow } from "./flow.mjs";
import { advanceCensus } from "./calibrate.mjs";
import { syntheticText, buildPlan } from "./edit-plan.mjs";
import { styleTable } from "./linewrap.mjs";

const CALIBRATED_EM = 0.45;

for (const path of process.argv.slice(2)) {
  const name = path.split("/").pop();
  const base = readDocx(path);
  const secs = sections(base);
  const geo = secs[0];
  const adv = advanceCensus(base);
  const fbEm = adv.coverage >= 50 ? adv.measuredAvgEm : CALIBRATED_EM;
  const opts = { usableHeightPt: geo.usableHeightPt, columnWidthPt: geo.usableWidthPt, fallbackEm: fbEm, sectionList: secs };
  const before = documentFlow(base, opts);
  console.log(`\n### ${name}`);
  console.log(`  usable height ${geo.usableHeightPt}pt/page; measured fill ${before.totalPt}pt = ${before.pages} page(s); ${before.slackOnLastPagePt}pt slack on page ${before.pages}`);

  // -- the orphan question, answered structurally ---------------------------
  const st = styleTable(base);
  const resolveKeep = (id, seen = new Set()) => {
    if (!id || !st.styles[id] || seen.has(id)) return false;
    seen.add(id);
    return st.styles[id].keepNext || resolveKeep(st.styles[id].basedOn, seen);
  };
  const paras = parseParagraphs(partAsString(base, "word/document.xml")).filter((p) => !p.inFallback && p.text.length);
  const headingish = paras.filter((p) => /<w:pStyle w:val="(Title|Heading\d|Subtitle)"\/>/.test(p.pPrXml ?? ""));
  const direct = paras.filter((p) => !/<w:pStyle /.test(p.pPrXml ?? ""));
  const keepNextDirect = paras.filter((p) => /<w:keepNext\/>/.test(p.pPrXml ?? "")).length;
  const keepNextStyled = headingish.filter((p) => resolveKeep(/<w:pStyle w:val="([^"]+)"\/>/.exec(p.pPrXml)?.[1])).length;
  console.log(`  ORPHAN RISK: ${headingish.length} paragraphs carry a heading/title style, ${direct.length} carry no w:pStyle at all.`);
  console.log(`    w:keepNext on the paragraph itself ....... ${keepNextDirect}`);
  console.log(`    w:keepNext inherited from the style ...... ${keepNextStyled} of ${headingish.length} styled headings`);
  console.log(`    => ${keepNextDirect + keepNextStyled === 0 ? "NOTHING in this document carries keepNext: a heading CAN be stranded at the foot of a page when content grows." : "some content carries keepNext."}`);

  // -- the budget -----------------------------------------------------------
  const plan = buildPlan(base);
  // Pick the biggest ordinary bullet list whose anchor the engine will accept,
  // falling back one item earlier where the last item carries a w:sectPr
  // (rule B'), since on nicole-1 EVERY list's last item does.
  const candidates = plan.insertions.map((i) => ({
    ...i,
    use: i.anchorHasSectPr ? i.fallbackAfter : i.after,
    viaFallback: i.anchorHasSectPr,
  }));
  const anchor = candidates.sort((a, b) => b.listSize - a.listSize || b.medianChars - a.medianChars)[0];
  if (!anchor) { console.log("  no insertable list found"); continue; }
  anchor.after = anchor.use;
  if (anchor.viaFallback) console.log(`  (anchor uses rule B' -- the chosen list's last item carries a w:sectPr and is refused)`);
  const medianBullet = Math.max(40, anchor.medianChars);
  console.log(`  BUDGET: adding median-length bullets (${medianBullet} chars) after p${anchor.after.index} one at a time:`);
  let crossed = null;
  for (let k = 1; k <= 14; k++) {
    const pkg = readDocx(path);
    const ins = [];
    for (let j = 0; j < k; j++) ins.push({ after: anchor.after, text: syntheticText("ADDED-BY-TEST:", medianBullet, j * 5), why: "budget probe" });
    const rep = applyInsertions(pkg, ins, { policy: "clone", mode: "batch" });
    if (rep.items.some((i) => i.status !== "applied")) { console.log(`    +${k}: engine refused`); break; }
    const tmp = "/tmp/budget-probe.docx";
    writeDocx(pkg, tmp);
    const f = documentFlow(readDocx(tmp), opts);
    const flag = f.pages > before.pages ? "  <== PAGE COUNT RISES" : "";
    if (f.pages > before.pages && crossed === null) crossed = k;
    console.log(`    +${k} bullet(s): ${String(f.totalPt).padStart(7)}pt, ${f.pages} page(s), ${String(f.slackOnLastPagePt).padStart(6)}pt slack${flag}`);
    if (crossed !== null) break;
  }
  console.log(`  => this document absorbs ${crossed === null ? ">=14" : crossed - 1} median bullet(s) before the page count rises (measured model; see the caveats in linewrap.mjs).`);
}
