// CALIBRATE OR IMPEACH THE LINE ESTIMATOR (ticket 6732623, item 3).
//
// Spike 2's estimator has exactly two free constants:
//   AVG_ADVANCE = 0.50  (em per character)
//   LINE_BOX    = 1.15  (em per line of text)
// Nicole's look at fixture 6 showed the result over-predicting overflow. This
// measures both constants against the fonts the documents actually carry, then
// re-runs the whole estimate with measured metrics and reports the divergence.
// Emits numbers only -- no document text.
import { readDocx, partAsString, textCarryingParts } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { pageFill } from "../0641e62-docx-insertion/page.mjs";
import { styleTable, fontLibrary, r1 } from "./linewrap.mjs";
import { documentFlow } from "./flow.mjs";
import { sections } from "./survey.mjs";

const CRUDE_ADVANCE = 0.5;
const CRUDE_LINEBOX = 1.15;

/** Measured em-per-character over the document's real body text. */
export function advanceCensus(pkg) {
  const st = styleTable(pkg);
  const lib = fontLibrary(pkg);
  const buckets = new Map();
  let total = 0, totalEm = 0, covered = 0, spaces = 0;
  for (const part of textCarryingParts(pkg)) {
    for (const p of parseParagraphs(partAsString(pkg, part))) {
      if (p.inFallback || !p.text.length) continue;
      const styleId = /<w:pStyle w:val="([^"]+)"\/>/.exec(p.pPrXml ?? "")?.[1] ?? null;
      for (const pc of p.pieces) {
        if (pc.kind !== "text") continue;
        const rPr = pc.run?.rPr ?? "";
        const fam = (/<w:rFonts[^>]*w:ascii="([^"]*)"/.exec(rPr)?.[1] ?? styleFont(st, styleId) ?? st.defaults.font ?? "").toLowerCase();
        const bold = /<w:b w:val="1"\/>|<w:b\/>/.test(rPr);
        const italic = /<w:i w:val="1"\/>|<w:i\/>/.test(rPr);
        const key = `${fam}|${bold && italic ? "boldItalic" : bold ? "bold" : italic ? "italic" : "regular"}`;
        const face = lib.get(key) ?? lib.get(`${fam}|regular`) ?? null;
        const s = p.text.slice(pc.textStart, pc.textEnd);
        for (const ch of s) {
          total++;
          if (ch === " ") spaces++;
          const em = face ? face.em(ch.codePointAt(0)) : undefined;
          if (em !== undefined) { covered++; totalEm += em; }
        }
        if (face) {
          const b = buckets.get(key) ?? { chars: 0, em: 0 };
          b.chars += s.length;
          b.em += face.widthEm(s, Number.NaN);
          buckets.set(key, b);
        }
      }
    }
  }
  return {
    chars: total, charsWithMetrics: covered, coverage: total ? r1((covered / total) * 100) : 0,
    spacePct: total ? r1((spaces / total) * 100) : 0,
    measuredAvgEm: covered ? Number((totalEm / covered).toFixed(4)) : null,
    crudeAvgEm: CRUDE_ADVANCE,
    overEstimatePct: covered ? r1(((CRUDE_ADVANCE / (totalEm / covered)) - 1) * 100) : null,
    perFace: [...buckets].map(([k, v]) => ({ face: k, chars: v.chars, avgEm: Number.isFinite(v.em) ? Number((v.em / v.chars).toFixed(4)) : null })),
  };
}

function styleFont(st, id, seen = new Set()) {
  if (!id || !st.styles[id] || seen.has(id)) return undefined;
  seen.add(id);
  return st.styles[id].font ?? styleFont(st, st.styles[id].basedOn, seen);
}

/** Measured single-line box in em, per embedded face. */
export function lineBoxCensus(pkg) {
  const lib = fontLibrary(pkg);
  const out = [];
  for (const [k, f] of lib) {
    if (!f) continue;
    const o = f.os2;
    out.push({
      face: k, unitsPerEm: f.unitsPerEm,
      winEm: o ? Number(((o.winAscent + o.winDescent) / f.unitsPerEm).toFixed(4)) : null,
      typoEm: o ? Number(((o.typoAscender - o.typoDescender + o.typoLineGap) / f.unitsPerEm).toFixed(4)) : null,
      hheaEm: Number(((f.ascender - f.descender + f.lineGap) / f.unitsPerEm).toFixed(4)),
      crudeEm: CRUDE_LINEBOX,
    });
  }
  return out;
}

if ((process.argv[1] ?? "").endsWith("calibrate.mjs")) {
  for (const path of process.argv.slice(2)) {
    const pkg = readDocx(path);
    const secs = sections(pkg);
    const geo = secs[0];
    console.log(`\n################ ${path.split("/").pop()}`);
    console.log(`geometry: page ${geo.pageWidthPt}x${geo.pageHeightPt}pt, usable ${geo.usableWidthPt}x${geo.usableHeightPt}pt, sections=${secs.length}, two-column sections=${secs.filter((s) => s.cols > 1).length}`);

    const adv = advanceCensus(pkg);
    console.log(`\n-- CONSTANT 1: average glyph advance --`);
    console.log(`   characters measured ........ ${adv.chars} (${adv.coverage}% have real metrics in this package)`);
    console.log(`   of which spaces ............ ${adv.spacePct}%`);
    console.log(`   MEASURED avg advance ....... ${adv.measuredAvgEm} em`);
    console.log(`   spike 2 assumes ............ ${adv.crudeAvgEm} em  --> OVER-estimates width by ${adv.overEstimatePct}%`);
    for (const f of adv.perFace) console.log(`     ${f.face.padEnd(28)} ${String(f.chars).padStart(5)} chars  avg ${f.avgEm} em`);

    console.log(`\n-- CONSTANT 2: single-line box --`);
    for (const f of lineBoxCensus(pkg))
      console.log(`   ${f.face.padEnd(28)} win=${f.winEm} typo=${f.typoEm} hhea=${f.hheaEm}  (spike 2 assumes ${f.crudeEm})`);

    console.log(`\n-- WHOLE-DOCUMENT FILL: crude vs measured --`);
    const crude = pageFill(pkg, { widthPt: geo.usableWidthPt, usablePt: geo.usableHeightPt });
    // CALIBRATED FALLBACK. Where the document's own fonts are embedded AND
    // used, the measured average is the document's own. Where they are not --
    // friend-1 embeds Roboto but sets Calibri and Georgia on the text, so 0.2%
    // of its characters have metrics in the package -- the measured figure is
    // computed from a handful of characters and means nothing. In that case
    // fall back to the constant calibrated on the documents that DO have
    // metrics (0.447 and 0.452 em), and report the sensitivity band instead of
    // pretending to a number.
    const CALIBRATED_EM = 0.45;
    const usableMetrics = adv.coverage >= 50;
    const fbEm = usableMetrics ? adv.measuredAvgEm : CALIBRATED_EM;
    if (!usableMetrics)
      console.log(`   !! ${adv.coverage}% metric coverage: the faces this document SETS on its text (see fontcensus) are not the faces it EMBEDS. Using the calibrated ${CALIBRATED_EM} em instead of the ${adv.measuredAvgEm} em computed from ${adv.charsWithMetrics} characters.`);
    const flowOpts = { usableHeightPt: geo.usableHeightPt, columnWidthPt: geo.usableWidthPt, fallbackEm: fbEm, sectionList: secs };
    const meas = documentFlow(pkg, flowOpts);
    const crudeBodyLines = crude.rows.reduce((a, r) => a + r.lines, 0);
    const measBodyLines = meas.rows.filter((r) => r.kind === "p").reduce((a, r) => a + r.lines, 0);
    const measCellLines = meas.rows.filter((r) => r.kind === "tr").reduce((a, r) => a + r.cells.reduce((b, c) => b + c.lines, 0), 0);
    console.log(`   crude (page.mjs, body paragraphs only): ${crude.rows.length} paras, ${crudeBodyLines} lines, ${crude.totalPt}pt, ${crude.pages} page(s)`);
    console.log(`   measured (document order, incl tables): ${meas.rows.filter((r) => r.kind === "p").length} body paras + ${meas.rows.filter((r) => r.kind === "tr").length} table row(s), ${measBodyLines}+${measCellLines} lines, ${meas.totalPt}pt, ${meas.pages} page(s)`);
    console.log(`   slack on last page: measured ${meas.slackOnLastPagePt}pt`);
    console.log(`   DIVERGENCE on the comparable part (body paragraphs): crude ${crude.totalPt}pt vs measured ${r1(meas.rows.filter((r) => r.kind === "p").reduce((a, r) => a + r.effectiveHeightPt, 0))}pt`);

    console.log(`\n-- ABLATION: which of the two constants is responsible --`);
    const models = ["measured", "crude-linebox", "crude-advance", "crude"];
    const label = {
      measured: "real advances + real line box",
      "crude-linebox": "real advances + 1.15em line box",
      "crude-advance": "0.50em/char + real line box",
      crude: "0.50em/char + 1.15em line box (spike 2's formula, plumbing fixed)",
    };
    const base = meas.totalPt;
    for (const lm of models) {
      const f = documentFlow(pkg, { ...flowOpts, lineModel: lm });
      const bodyLines = f.rows.filter((r) => r.kind === "p").reduce((a, r) => a + r.lines, 0);
      const cellLines = f.rows.filter((r) => r.kind === "tr").reduce((a, r) => a + r.cells.reduce((b, c) => b + c.lines, 0), 0);
      console.log(`   ${lm.padEnd(14)} ${String(bodyLines + cellLines).padStart(4)} lines  ${String(f.totalPt).padStart(7)}pt  ${f.pages} page(s)  ${lm === "measured" ? "(baseline)" : (f.totalPt >= base ? "+" : "") + r1(((f.totalPt / base) - 1) * 100) + "% vs measured"}   ${label[lm]}`);
    }
    console.log(`   spike 2's ACTUAL output (page.mjs, body-only, sz defaulted to 11pt, columns ignored): ${crude.totalPt}pt / ${crude.pages} page(s) = ${r1(((crude.totalPt / base) - 1) * 100)}% vs measured`);

    if (!usableMetrics) {
      console.log(`\n-- SENSITIVITY to the assumed advance (no real metrics for this document) --`);
      for (const em of [0.40, 0.4474, 0.45, 0.4516, 0.48, 0.5]) {
        const f = documentFlow(pkg, { ...flowOpts, fallbackEm: em });
        console.log(`   avg advance ${em.toFixed(4)} em -> ${String(f.totalPt).padStart(7)}pt, ${f.pages} page(s), ${f.slackOnLastPagePt}pt slack on the last page`);
      }
    }

    // Per-paragraph line-count divergence on the paragraphs BOTH models see.
    const byIndex = new Map(meas.rows.filter((r) => r.kind === "p").map((r) => [r.index, r]));
    let agree = 0, crudeHigh = 0, crudeLow = 0, excess = 0, compared = 0;
    const worst = [];
    for (const cr of crude.rows) {
      const mr = byIndex.get(cr.index);
      if (!mr) continue;
      compared++;
      const d = cr.lines - mr.lines;
      if (d === 0) agree++; else if (d > 0) { crudeHigh++; excess += d; } else crudeLow++;
      if (d !== 0) worst.push({ index: cr.index, chars: mr.chars, crude: cr.lines, measured: mr.lines, crudeFontPt: cr.fontPt, measFontPt: mr.sizesPt.join("/"), style: mr.styleId });
    }
    console.log(`\n-- PER-PARAGRAPH LINE COUNT (${compared} paragraphs both models measure) --`);
    console.log(`   identical .................. ${agree}`);
    console.log(`   crude predicts MORE lines .. ${crudeHigh} (total +${excess} lines)`);
    console.log(`   crude predicts FEWER lines . ${crudeLow}`);
    for (const w of worst.slice(0, 14))
      console.log(`     p${String(w.index).padStart(3)} chars=${String(w.chars).padStart(4)} style=${String(w.style).padEnd(10)} crude=${w.crude}L@${w.crudeFontPt}pt  measured=${w.measured}L@${w.measFontPt}pt`);

    // How close is each single-line paragraph to wrapping? Tells us whether a
    // small change tips a line.
    const singles = meas.rows.filter((r) => r.kind === "p" && r.lines === 1 && r.fillRatio !== null);
    if (singles.length) {
      const near = singles.filter((s) => s.fillRatio > 0.9).length;
      console.log(`   single-line paragraphs within 10% of wrapping: ${near} of ${singles.length}`);
    }
  }
}
