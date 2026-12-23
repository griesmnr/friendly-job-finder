// Structural survey of a .docx: PARTS, CONTAINERS, HAZARDS, SECTION GEOMETRY.
//
// DATA RULE (ticket 6732623): this script runs against Nicole's REAL resumes
// and must never emit their CONTENT. It prints counts, byte offsets, points,
// style ids and element names only. Paragraph text is reduced to a length and
// a SHA-256 prefix so two runs can be compared without the text existing in
// any log. There is deliberately no flag to turn that off.
import { createHash } from "node:crypto";
import { readDocx, partAsString, textCarryingParts } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { preflight, verdict } from "../0641e62-docx-insertion/preflight.mjs";

export function fingerprint(s) {
  return createHash("sha256").update(s).digest("hex").slice(0, 8);
}

const TW = 20; // twips per point

/** Page geometry from each w:sectPr: usable text width and height in points. */
export function sections(pkg) {
  const xml = partAsString(pkg, "word/document.xml");
  const out = [];
  for (const m of xml.matchAll(/<w:sectPr\b[^>]*>([\s\S]*?)<\/w:sectPr>/g)) {
    const b = m[1];
    const g = (re) => { const x = re.exec(b); return x ? Number(x[1]) : undefined; };
    const pgW = g(/<w:pgSz[^>]*w:w="(\d+)"/), pgH = g(/<w:pgSz[^>]*w:h="(\d+)"/);
    const left = g(/<w:pgMar[^>]*w:left="(\d+)"/) ?? 0, right = g(/<w:pgMar[^>]*w:right="(\d+)"/) ?? 0;
    const top = g(/<w:pgMar[^>]*w:top="(-?\d+)"/) ?? 0, bottom = g(/<w:pgMar[^>]*w:bottom="(-?\d+)"/) ?? 0;
    const header = g(/<w:pgMar[^>]*w:header="(\d+)"/) ?? 0, footer = g(/<w:pgMar[^>]*w:footer="(\d+)"/) ?? 0;
    const cols = g(/<w:cols[^>]*w:num="(\d+)"/) ?? 1;
    const colSpace = g(/<w:cols[^>]*w:space="(\d+)"/) ?? 0;
    out.push({
      at: m.index,
      pageWidthPt: pgW / TW, pageHeightPt: pgH / TW,
      marginsPt: { left: left / TW, right: right / TW, top: top / TW, bottom: bottom / TW, header: header / TW, footer: footer / TW },
      cols, colSpacePt: colSpace / TW,
      usableWidthPt: (pgW - left - right) / TW,
      usableHeightPt: (pgH - top - bottom) / TW,
      colWidthPt: ((pgW - left - right) - colSpace * (cols - 1)) / TW / cols,
      titlePg: /<w:titlePg\/>/.test(b),
    });
  }
  return out;
}

/** Table geometry: rows, height rules, cell widths. No cell text. */
export function tables(pkg, part = "word/document.xml") {
  const xml = partAsString(pkg, part);
  const out = [];
  let ti = 0;
  for (const t of xml.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)) {
    const body = t[1];
    const rows = [];
    for (const r of body.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
      const row = r[1];
      const hRule = /<w:trHeight[^>]*w:hRule="([^"]+)"/.exec(row)?.[1] ?? null;
      const hVal = /<w:trHeight[^>]*w:val="(\d+)"/.exec(row)?.[1];
      const cells = [...row.matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)].map((c) => ({
        widthPt: (Number(/<w:tcW w:w="(\d+)"/.exec(c[1])?.[1] ?? 0)) / TW,
        paragraphs: parseParagraphs(c[1]).length,
      }));
      rows.push({ hRule, heightPt: hVal ? Number(hVal) / TW : null, cells: cells.length, cellWidthsPt: cells.map((c) => c.widthPt) });
    }
    out.push({ table: ti++, rows: rows.length, exactRows: rows.filter((r) => r.hRule === "exact").length, atLeastRows: rows.filter((r) => r.hRule === "atLeast").length, detail: rows });
  }
  return out;
}

export function paraCensus(pkg) {
  const rows = [];
  for (const part of textCarryingParts(pkg)) {
    for (const p of parseParagraphs(partAsString(pkg, part))) {
      const pPr = p.pPrXml ?? "";
      const textRuns = p.runs.filter((r) => r.pieceCount > 0);
      rows.push({
        part, index: p.index, container: p.container, inFallback: p.inFallback,
        chars: p.text.length, fp: p.text.length ? fingerprint(p.text) : "",
        style: /<w:pStyle w:val="([^"]+)"\/>/.exec(pPr)?.[1] ?? null,
        numId: /<w:numId w:val="(\d+)"\/>/.exec(pPr)?.[1] ?? null,
        ilvl: /<w:ilvl w:val="(\d+)"\/>/.exec(pPr)?.[1] ?? null,
        indLeftTw: /<w:ind[^>]*w:left="(-?\d+)"/.exec(pPr)?.[1] ?? null,
        hasSectPr: Boolean(p.hasSectPr), hasPPr: Boolean(p.pPrXml),
        runs: textRuns.length, distinctRPr: new Set(textRuns.map((r) => r.rPr ?? "")).size,
        hyperlinkRuns: textRuns.filter((r) => r.inHyperlink).length,
      });
    }
  }
  return rows;
}

if ((process.argv[1] ?? "").endsWith("survey.mjs")) {
  for (const path of process.argv.slice(2)) {
    const pkg = readDocx(path);
    const pf = preflight(pkg);
    console.log(`\n################ ${path.split("/").pop()}`);
    console.log(`parts=${pf.parts}  strictOoxml=${pf.strictOoxml}`);
    console.log("hazards:", JSON.stringify(pf.hazards));
    console.log("verdict:", JSON.stringify(verdict(pf)));
    console.log("producer-ish:", JSON.stringify({
      docProps: Object.keys(pkg.files).filter((n) => n.startsWith("docProps")),
      embeddedFonts: Object.keys(pkg.files).filter((n) => n.startsWith("word/fonts/")).length,
      obfuscatedFonts: Object.keys(pkg.files).filter((n) => n.endsWith(".odttf")).length,
      rsidsInDoc: (partAsString(pkg, "word/document.xml").match(/w:rsid[A-Za-z]*=/g) ?? []).length,
    }));
    console.log("sections:", JSON.stringify(sections(pkg), null, 1));
    const tb = tables(pkg);
    console.log(`tables in document.xml: ${tb.length}`);
    for (const t of tb) console.log(`  table ${t.table}: rows=${t.rows} exact=${t.exactRows} atLeast=${t.atLeastRows}`);
    const cen = paraCensus(pkg);
    const byPart = new Map();
    for (const r of cen) byPart.set(r.part, (byPart.get(r.part) ?? 0) + 1);
    console.log("paragraphs per part:", JSON.stringify([...byPart]));
    const byContainer = new Map();
    for (const r of cen) byContainer.set(r.container, (byContainer.get(r.container) ?? 0) + 1);
    console.log("paragraphs per container:", JSON.stringify([...byContainer]));
    const withText = cen.filter((r) => r.chars > 0 && !r.inFallback);
    console.log(`paragraphs with text (non-fallback): ${withText.length}`);
    console.log(`  with a w:pPr .................. ${withText.filter((r) => r.hasPPr).length}`);
    console.log(`  with a w:pStyle ............... ${withText.filter((r) => r.style).length}`);
    console.log(`  with a w:numPr (numId) ........ ${withText.filter((r) => r.numId).length}`);
    console.log(`  split across >1 run ........... ${withText.filter((r) => r.runs > 1).length}`);
    console.log(`  spanning >1 distinct w:rPr .... ${withText.filter((r) => r.distinctRPr > 1).length}`);
    console.log(`  carrying a w:sectPr ........... ${withText.filter((r) => r.hasSectPr).length}`);
    console.log(`  inside a hyperlink ............ ${withText.filter((r) => r.hyperlinkRuns > 0).length}`);
    console.log("styles used:", JSON.stringify([...new Set(withText.map((r) => r.style))]));
    console.log("numIds used:", JSON.stringify([...new Set(withText.map((r) => r.numId).filter(Boolean))]));
    console.log("\nper-paragraph (NO TEXT -- length + fingerprint only):");
    for (const r of cen)
      console.log(`  ${r.part.replace("word/", "")} p${String(r.index).padStart(3)} [${r.container}${r.inFallback ? "/FB" : ""}] chars=${String(r.chars).padStart(4)} fp=${r.fp.padEnd(8)} style=${String(r.style).padEnd(16)} numId=${String(r.numId).padEnd(4)} ilvl=${String(r.ilvl).padEnd(4)} runs=${r.runs} rPr=${r.distinctRPr}${r.hasSectPr ? " SECTPR" : ""}${r.hyperlinkRuns ? " LINK" : ""}`);
  }
}
