// Document-order vertical flow, including TABLES.
//
// Spike 2's page.mjs measures only `container === "body"` paragraphs and says
// so ("documents whose layout is a table are reported as such rather than
// guessed at"). That was adequate for fixtures where the table was a sidebar.
// It is not adequate for a real document whose ENTIRE layout is a table --
// friend-1 puts 62 of its 67 paragraphs inside table cells, so page.mjs
// measures five paragraphs and reports a page fill of almost nothing.
//
// So this walks the top-level children of <w:body> in order: a <w:p> flows at
// its own height, a <w:tbl> flows at the sum of its rows, and a row's height
// is the tallest of its cells (clamped up to w:trHeight when hRule="atLeast",
// and CLAMPED DOWN -- clipped -- when hRule="exact").
//
// Cell widths come from <w:tblGrid><w:gridCol>, with <w:gridSpan>, NOT from
// <w:tcW>: friend-1's cells carry no w:tcW at all, which is why both
// layout.mjs (`tableCellLines`) and page.mjs (`exactHeightRows`) find zero
// cells in it. That is a real defect on a real document, not a fixture quirk.
import { partAsString } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs, tags } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { styleTable, fontLibrary, measureParagraph, r1 } from "./linewrap.mjs";

const TW = 20;

/** Top-level children of <w:body>, in order, as {kind, xml, start, end}. */
export function bodyChildren(xml) {
  const bodyOpen = /<w:body>/.exec(xml);
  if (!bodyOpen) return [];
  const start = bodyOpen.index + bodyOpen[0].length;
  const end = xml.indexOf("</w:body>");
  const out = [];
  let depthP = 0, depthTbl = 0, cursor = start;
  let open = null;
  for (const t of tags(xml.slice(start, end))) {
    const abs = start + t.start, absEnd = start + t.end;
    if (t.name === "w:tbl") {
      if (t.kind === "open") { if (depthTbl === 0 && depthP === 0) open = { kind: "tbl", start: abs }; depthTbl++; }
      else if (t.kind === "close") { depthTbl--; if (depthTbl === 0 && depthP === 0 && open) { out.push({ ...open, end: absEnd, xml: xml.slice(open.start, absEnd) }); open = null; } }
    } else if (t.name === "w:p") {
      if (t.kind === "void") { if (depthTbl === 0 && depthP === 0) out.push({ kind: "p", start: abs, end: absEnd, xml: xml.slice(abs, absEnd) }); }
      else if (t.kind === "open") { if (depthTbl === 0 && depthP === 0) open = { kind: "p", start: abs }; depthP++; }
      else if (t.kind === "close") { depthP--; if (depthP === 0 && depthTbl === 0 && open) { out.push({ ...open, end: absEnd, xml: xml.slice(open.start, absEnd) }); open = null; } }
    }
  }
  return out;
}

function num(v) { return v === undefined ? undefined : Math.round(Number(v)); }

/** Cell content widths for one <w:tr>, from the table's grid. */
function cellWidths(tblXml, rowXml, cellMarPt) {
  const gridBlock = /<w:tblGrid\b[^>]*>([\s\S]*?)<\/w:tblGrid>/.exec(tblXml)?.[1] ?? "";
  // tblGridChange carries a SECOND copy of the grid; take only the first run
  // of gridCol elements, before any <w:tblGridChange>.
  const firstGrid = gridBlock.split("<w:tblGridChange")[0];
  const cols = [...firstGrid.matchAll(/<w:gridCol w:w="([\d.]+)"/g)].map((m) => Number(m[1]));
  const spans = [...rowXml.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)].map((c) =>
    num(/<w:gridSpan w:val="(\d+)"/.exec(c[1])?.[1]) ?? 1,
  );
  const out = [];
  let ci = 0;
  for (const span of spans) {
    let tw = 0;
    for (let k = 0; k < span; k++) tw += cols[ci + k] ?? 0;
    ci += span;
    // Fall back to w:tcW only if the grid is missing.
    out.push(Math.max(12, tw / TW - cellMarPt * 2));
  }
  return out;
}

/** Cell margins (points, one side) from tblPr or the table style. */
function cellMargin(tblXml, st) {
  const styleId = /<w:tblStyle w:val="([^"]+)"\/>/.exec(tblXml)?.[1];
  const own = /<w:tblCellMar>([\s\S]*?)<\/w:tblCellMar>/.exec(tblXml)?.[1];
  const fromStyle = styleId && st.rawStyles?.[styleId]
    ? /<w:tblCellMar>([\s\S]*?)<\/w:tblCellMar>/.exec(st.rawStyles[styleId])?.[1]
    : undefined;
  const block = own ?? fromStyle;
  const left = block ? Number(/<w:left w:w="([\d.]+)"/.exec(block)?.[1] ?? 108) : 108;
  return left / TW;
}

/**
 * Flow the whole document body. Returns rows in document order with
 * cumulative height and the page each lands on. NO TEXT.
 */
export function documentFlow(pkg, { usableHeightPt, columnWidthPt, fallbackEm = 0.5, part = "word/document.xml", sectionList = null, lineModel = "measured" } = {}) {
  const xml = partAsString(pkg, part);
  const st = styleTable(pkg);
  st.rawStyles = {};
  const sxml = pkg.files["word/styles.xml"] ? partAsString(pkg, "word/styles.xml") : "";
  for (const m of sxml.matchAll(/<w:style [^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) st.rawStyles[m[1]] = m[2];
  const lib = fontLibrary(pkg);

  // Global paragraph index, matching parseParagraphs over the whole part, so
  // every row can be addressed by the SAME {part, paragraphIndex} handle the
  // edit engine uses.
  const allParas = parseParagraphs(xml);
  const indexAt = new Map();
  for (const p of allParas) indexAt.set(p.xmlStart, p.index);

  const rows = [];
  let y = 0;
  let prevStyle = null;
  // COLUMN BALANCING. A w:sectPr with w:cols num>1 lays its paragraphs out in
  // N balanced columns, so the section's contribution to page height is about
  // (sum of its paragraph heights)/N, not the sum. Word balances a CONTINUOUS
  // section at layout time and nothing in the file records the result, so this
  // is an approximation with no way to verify it here -- but ignoring columns
  // entirely, which page.mjs does, is wrong by a whole factor of N.
  const secs = sectionList ?? [];
  const secFor = (at) => secs.find((s) => s.at >= at) ?? secs[secs.length - 1] ?? { cols: 1, colWidthPt: columnWidthPt };
  let pendingSec = null; // { cols, heightPt, startRow }
  const closeSection = () => {
    if (!pendingSec || pendingSec.cols <= 1) { pendingSec = null; return; }
    const collapsed = pendingSec.heightPt / pendingSec.cols;
    y -= pendingSec.heightPt - collapsed;
    rows.push({ kind: "cols", cols: pendingSec.cols, stackedPt: r1(pendingSec.heightPt), balancedPt: r1(collapsed), cumulativePt: r1(y), page: Math.floor((y - 0.01) / usableHeightPt) + 1 });
    pendingSec = null;
  };
  for (const child of bodyChildren(xml)) {
    const sec = secFor(child.start);
    if (pendingSec && pendingSec.cols !== (sec.cols ?? 1)) closeSection();
    if (!pendingSec && (sec.cols ?? 1) > 1) pendingSec = { cols: sec.cols, heightPt: 0 };
    if (child.kind === "p") {
      const p = parseParagraphs(child.xml)[0];
      if (!p) continue;
      p.index = indexAt.get(child.start) ?? -1;
      const m = measureParagraph(pkg, st, lib, p, { columnWidthPt: sec.colWidthPt ?? columnWidthPt, fallbackEm, lineModel });
      let h = m.heightPt;
      if (m.contextual && prevStyle === m.styleId) h -= m.beforePt + m.afterPt;
      y += h;
      if (pendingSec) pendingSec.heightPt += h;
      rows.push({ kind: "p", ...m, effectiveHeightPt: r1(h), cumulativePt: r1(y), page: Math.floor((y - 0.01) / usableHeightPt) + 1 });
      prevStyle = m.styleId;
    } else {
      const marPt = cellMargin(child.xml, st);
      let tableTop = y;
      let ri = 0;
      for (const r of child.xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const rowXml = r[1];
        const hRule = /<w:trHeight[^>]*w:hRule="([^"]+)"/.exec(rowXml)?.[1] ?? null;
        const hVal = num(/<w:trHeight[^>]*w:val="([\d.]+)"/.exec(rowXml)?.[1]);
        const widths = cellWidths(child.xml, rowXml, marPt);
        const cells = [];
        let ci = 0;
        for (const c of rowXml.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          const w = widths[ci] ?? columnWidthPt;
          let ch = 0;
          let prev = null;
          const metrics = [];
          for (const p of parseParagraphs(c[1])) {
            p.index = indexAt.get(child.start + child.xml.indexOf(c[1]) + c[1].indexOf("<w:p")) ?? -1;
            const m = measureParagraph(pkg, st, lib, p, { columnWidthPt: w, fallbackEm, lineModel });
            let h = m.heightPt;
            if (m.contextual && prev === m.styleId) h -= m.beforePt + m.afterPt;
            ch += h;
            prev = m.styleId;
            metrics.push(m);
          }
          cells.push({ widthPt: r1(w), paragraphs: metrics.length, estContentPt: r1(ch), lines: metrics.reduce((a, m) => a + m.lines, 0) });
          ci++;
        }
        const content = Math.max(0, ...cells.map((c) => c.estContentPt));
        const minPt = hRule === "atLeast" && hVal !== undefined ? hVal / TW : 0;
        const exactPt = hRule === "exact" && hVal !== undefined ? hVal / TW : null;
        const drawnPt = exactPt !== null ? exactPt : Math.max(content, minPt);
        y += drawnPt;
        rows.push({
          kind: "tr", row: ri++, hRule, declaredPt: hVal !== undefined ? r1(hVal / TW) : null,
          cells, estContentPt: r1(content), drawnPt: r1(drawnPt),
          clippedPt: exactPt !== null ? r1(Math.max(0, content - exactPt)) : 0,
          slackPt: exactPt !== null ? r1(Math.max(0, exactPt - content)) : r1(Math.max(0, minPt - content)),
          cumulativePt: r1(y), page: Math.floor((y - 0.01) / usableHeightPt) + 1,
        });
      }
      rows.push({ kind: "tbl-end", tableHeightPt: r1(y - tableTop), cumulativePt: r1(y) });
      prevStyle = null;
    }
  }
  closeSection();
  return { totalPt: r1(y), usableHeightPt, pages: Math.max(1, Math.ceil(y / usableHeightPt)), slackOnLastPagePt: r1(usableHeightPt - (y % usableHeightPt === 0 ? usableHeightPt : y % usableHeightPt)), rows };
}
