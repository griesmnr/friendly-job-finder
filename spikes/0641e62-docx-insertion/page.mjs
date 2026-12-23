// Vertical-space estimator: what does ADDING a paragraph do to the page?
//
// *** READ THIS BEFORE QUOTING ANY NUMBER FROM IT. ***
// This is not a layout engine and it is not a renderer. It resolves the style
// chain, the numbering indents and the direct paragraph properties properly,
// but it estimates WRAPPING with a fixed average glyph advance of 0.50em and
// a line box of 1.15em. Two consequences, stated plainly:
//   - the DIRECTION of every number here is trustworthy (adding a bullet adds
//     height; the fixed-height row has about one line of slack)
//   - the MAGNITUDE is not. "Overflows by 4pt" could really be "fits" or
//     "overflows by a line". Where a result sits within one line of a
//     boundary this file says "marginal" rather than pretending to know.
// Spike 1 said the same thing about its own estimator and it is still true.
// The only instrument that settles a layout question is Word, which is why
// the fourteen files in the handoff folder exist.

import { parseParagraphs } from "./ooxml-model.mjs";
import { partAsString } from "./docx-io.mjs";

const AVG_ADVANCE = 0.5;
const LINE_BOX = 1.15;
const TW = 20; // twips per point

/** Parse styles.xml into a resolvable map. */
export function styleMap(pkg) {
  const xml = pkg.files["word/styles.xml"] ? partAsString(pkg, "word/styles.xml") : "";
  const styles = {};
  for (const m of xml.matchAll(/<w:style [^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const [, id, body] = m;
    styles[id] = {
      basedOn: /<w:basedOn w:val="([^"]+)"\/>/.exec(body)?.[1] ?? null,
      sz: num(/<w:sz w:val="(\d+)"\/>/.exec(body)?.[1]),
      before: num(/<w:spacing[^>]*w:before="(\d+)"/.exec(body)?.[1]),
      after: num(/<w:spacing[^>]*w:after="(\d+)"/.exec(body)?.[1]),
      line: num(/<w:spacing[^>]*w:line="(\d+)"/.exec(body)?.[1]),
      indLeft: num(/<w:ind[^>]*w:left="(\d+)"/.exec(body)?.[1]),
      contextual: /<w:contextualSpacing\/>/.test(body),
      numId: num(/<w:numId w:val="(\d+)"\/>/.exec(body)?.[1]),
      pBdrBottom: /<w:pBdr>[\s\S]*?<w:bottom /.test(body),
    };
  }
  const dd = /<w:docDefaults>([\s\S]*?)<\/w:docDefaults>/.exec(xml)?.[1] ?? "";
  const defaults = {
    sz: num(/<w:sz w:val="(\d+)"\/>/.exec(dd)?.[1]) ?? 22,
    after: num(/<w:spacing[^>]*w:after="(\d+)"/.exec(dd)?.[1]) ?? 0,
    before: num(/<w:spacing[^>]*w:before="(\d+)"/.exec(dd)?.[1]) ?? 0,
    line: num(/<w:spacing[^>]*w:line="(\d+)"/.exec(dd)?.[1]) ?? 240,
  };
  return { styles, defaults };
}

function num(v) {
  return v === undefined ? undefined : Number(v);
}

function resolveStyle(sm, id, seen = new Set()) {
  if (!id || !sm.styles[id] || seen.has(id)) return {};
  seen.add(id);
  const s = sm.styles[id];
  const base = resolveStyle(sm, s.basedOn, seen);
  const out = { ...base };
  for (const k of ["sz", "before", "after", "line", "indLeft", "numId"])
    if (s[k] !== undefined) out[k] = s[k];
  if (s.contextual) out.contextual = true;
  if (s.pBdrBottom) out.pBdrBottom = true;
  return out;
}

/** Indent carried by a numbering definition, which a bullet relies on. */
function numberingIndent(pkg, numId) {
  if (!numId || !pkg.files["word/numbering.xml"]) return undefined;
  const xml = partAsString(pkg, "word/numbering.xml");
  const abs = /<w:num w:numId="NUM"><w:abstractNumId w:val="(\d+)"\/>/.source.replace("NUM", String(numId));
  const aid = new RegExp(abs).exec(xml)?.[1];
  if (aid === undefined) return undefined;
  const block = new RegExp(`<w:abstractNum w:abstractNumId="${aid}">([\\s\\S]*?)</w:abstractNum>`).exec(xml)?.[1] ?? "";
  const lvl0 = /<w:lvl w:ilvl="0">([\s\S]*?)<\/w:lvl>/.exec(block)?.[1] ?? "";
  return num(/<w:ind[^>]*w:left="(\d+)"/.exec(lvl0)?.[1]);
}

/** Resolved vertical metrics for one paragraph. */
export function paragraphMetrics(pkg, sm, para, widthPt) {
  const pPr = para.pPrXml ?? "";
  const styleId = /<w:pStyle w:val="([^"]+)"\/>/.exec(pPr)?.[1] ?? null;
  const st = resolveStyle(sm, styleId);
  const numId = num(/<w:numId w:val="(\d+)"\/>/.exec(pPr)?.[1]) ?? st.numId;

  const szHalf =
    num(/<w:sz w:val="(\d+)"\/>/.exec(para.runs.find((r) => r.pieceCount > 0)?.rPr ?? "")?.[1]) ??
    st.sz ??
    sm.defaults.sz;
  const fontPt = szHalf / 2;

  const before = num(/<w:spacing[^>]*w:before="(\d+)"/.exec(pPr)?.[1]) ?? st.before ?? sm.defaults.before;
  const after = num(/<w:spacing[^>]*w:after="(\d+)"/.exec(pPr)?.[1]) ?? st.after ?? sm.defaults.after;
  const line = num(/<w:spacing[^>]*w:line="(\d+)"/.exec(pPr)?.[1]) ?? st.line ?? sm.defaults.line;
  const indLeft =
    num(/<w:ind[^>]*w:left="(\d+)"/.exec(pPr)?.[1]) ?? numberingIndent(pkg, numId) ?? st.indLeft ?? 0;
  const contextual = /<w:contextualSpacing\/>/.test(pPr) || Boolean(st.contextual);

  const avail = Math.max(20, widthPt - indLeft / TW);
  const charsPerLine = Math.max(1, Math.floor(avail / (fontPt * AVG_ADVANCE)));
  const lines = Math.max(1, Math.ceil(Math.max(para.text.length, 1) / charsPerLine));
  const lineHeight = fontPt * LINE_BOX * (line / 240);
  const borderPt = st.pBdrBottom ? 2.5 : 0;

  return {
    index: para.index,
    styleId,
    numId: numId ?? null,
    fontPt,
    lines,
    lineHeight: r1(lineHeight),
    beforePt: before / TW,
    afterPt: after / TW,
    contextual,
    heightPt: r1(lines * lineHeight + before / TW + after / TW + borderPt),
    text: para.text.slice(0, 56),
  };
}

/**
 * Total flowed height of the BODY paragraphs, and where the page breaks fall.
 * Documents whose layout is a table are reported as such rather than guessed
 * at: a table's height is the sum of its rows, which `exactHeightRows` and
 * `cellHeights` cover instead.
 */
export function pageFill(pkg, { widthPt = 540, usablePt = 684 } = {}) {
  const xml = partAsString(pkg, "word/document.xml");
  const sm = styleMap(pkg);
  const paras = parseParagraphs(xml).filter((p) => p.container === "body" && !p.inFallback);
  const rows = [];
  let y = 0;
  let prevStyle = null;
  for (const para of paras) {
    const m = paragraphMetrics(pkg, sm, para, widthPt);
    let h = m.heightPt;
    if (m.contextual && prevStyle === m.styleId) h -= m.beforePt + m.afterPt;
    y += h;
    rows.push({ ...m, effectiveHeightPt: r1(h), cumulativePt: r1(y), page: Math.floor(y / usablePt) + 1 });
    prevStyle = m.styleId;
  }
  return {
    usablePt,
    totalPt: r1(y),
    pages: Math.max(1, Math.ceil(y / usablePt)),
    slackPt: r1(usablePt - (y % usablePt === 0 ? usablePt : y % usablePt)),
    hasTables: /<w:tbl>/.test(xml),
    rows,
  };
}

/**
 * Fixed-height table rows (w:trHeight w:hRule="exact"), with estimated
 * content height per cell. THE SAME FAILURE AS A FIXED-HEIGHT TEXT BOX:
 * content taller than the row is not drawn, on screen or in print, and
 * nothing in the file records that it happened.
 */
export function exactHeightRows(pkg) {
  const xml = partAsString(pkg, "word/document.xml");
  const sm = styleMap(pkg);
  const out = [];
  for (const m of xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
    const row = m[1];
    const hRule = /<w:trHeight[^>]*w:hRule="([^"]+)"/.exec(row)?.[1];
    const val = num(/<w:trHeight[^>]*w:val="(\d+)"/.exec(row)?.[1]);
    if (hRule !== "exact" || val === undefined) continue;
    const cells = [];
    for (const c of row.matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)) {
      const widthTw = num(/<w:tcW w:w="(\d+)"/.exec(c[1])?.[1]) ?? 0;
      const widthPt = widthTw / TW - 10.8; // cell margins
      let h = 0;
      let prevStyle = null;
      const paras = parseParagraphs(c[1]);
      for (const para of paras) {
        const pm = paragraphMetrics(pkg, sm, para, widthPt);
        let ph = pm.heightPt;
        if (pm.contextual && prevStyle === pm.styleId) ph -= pm.beforePt + pm.afterPt;
        h += ph;
        prevStyle = pm.styleId;
      }
      cells.push({ widthPt: r1(widthPt), paragraphs: paras.length, estContentPt: r1(h) });
    }
    const rowHeightPt = val / TW;
    const tallest = Math.max(...cells.map((c) => c.estContentPt));
    out.push({
      rowHeightPt: r1(rowHeightPt),
      cells,
      estContentPt: r1(tallest),
      overflowPt: r1(tallest - rowHeightPt),
      verdict:
        tallest > rowHeightPt + 2
          ? "CLIPPED (content taller than the exact row height)"
          : tallest > rowHeightPt - 10
            ? "marginal (within one line of the limit -- estimator cannot call it)"
            : "fits",
    });
  }
  return out;
}

function r1(n) {
  return Math.round(n * 10) / 10;
}
