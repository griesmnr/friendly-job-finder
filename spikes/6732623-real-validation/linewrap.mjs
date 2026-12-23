// A MEASURED line-breaker, as the counterpart to spike 2's estimated one.
//
// THE POINT OF THIS FILE. page.mjs/layout.mjs compute wrapped line counts as
//   charsPerLine = floor(availablePt / (fontPt * 0.50))
//   lines        = ceil(textLength / charsPerLine)
// Two guesses live in there: that the average glyph is 0.50em wide, and that a
// line box is 1.15em tall. Nicole's look at fixture 6 showed the result
// over-predicting overflow. This file replaces BOTH guesses with numbers read
// out of the font the document actually carries, and breaks lines greedily at
// real break opportunities the way a layout engine does, so the two can be
// compared on the same documents.
//
// WHAT IS STILL NOT MODELLED, and so what this still cannot promise:
//   - kerning and ligatures (kern/GPOS not read). Kerning is a fraction of a
//     percent on body text in these faces; it narrows lines slightly, so
//     ignoring it errs toward over-prediction, the same direction as before.
//   - justification, hyphenation (off in both documents), and East Asian
//     line-breaking rules.
//   - widow/orphan control, w:keepNext and w:keepLines moving a paragraph to
//     the next page -- those change WHERE the break falls, not the height.
//   - what Word does when a paragraph's before-spacing lands at the top of a
//     page (Word suppresses it; this does not).
//   - balancing of a continuous multi-column section, which Word does at
//     layout time and which nothing in the file records.
import { parseTtf } from "./font-metrics.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { partAsString } from "../0641e62-docx-insertion/docx-io.mjs";

const TW = 20; // twips per point
// ECMA-376 leaves the absent-everywhere run size implementation-defined; Word
// and LibreOffice both render 20 half-points (10pt). Spike 2's styleMap
// defaults it to 22 (11pt), which is Word's NEW-DOCUMENT default, not the
// absent-value default. On these two documents docDefaults carries no w:sz at
// all, so that difference is live, not theoretical.
const ABSENT_SZ_HALFPT = 20;

/** Map the document's embedded fonts by family+weight+style. */
export function fontLibrary(pkg) {
  const lib = new Map();
  for (const name of Object.keys(pkg.files)) {
    const m = /^word\/fonts\/(.+)-(regular|bold|italic|boldItalic)\.ttf$/.exec(name);
    if (!m) continue;
    const family = m[1].replace(/([a-z])([A-Z])/g, "$1 $2"); // PlayfairDisplay -> Playfair Display
    try {
      lib.set(`${family.toLowerCase()}|${m[2]}`, parseTtf(pkg.files[name]));
    } catch (e) {
      lib.set(`${family.toLowerCase()}|${m[2]}`, null);
    }
  }
  return lib;
}

function faceKey(family, bold, italic) {
  const w = bold && italic ? "boldItalic" : bold ? "bold" : italic ? "italic" : "regular";
  return `${String(family).toLowerCase()}|${w}`;
}

/** styles.xml, resolved, including the run properties a style carries. */
export function styleTable(pkg) {
  const xml = pkg.files["word/styles.xml"] ? partAsString(pkg, "word/styles.xml") : "";
  const styles = {};
  for (const m of xml.matchAll(/<w:style [^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const [, id, body] = m;
    const pPr = /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(body)?.[1] ?? "";
    const rPr = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(body)?.[1] ?? "";
    styles[id] = {
      basedOn: /<w:basedOn w:val="([^"]+)"\/>/.exec(body)?.[1] ?? null,
      sz: n(/<w:sz w:val="(\d+)"\/>/.exec(rPr)?.[1]),
      font: /<w:rFonts[^>]*w:ascii="([^"]*)"/.exec(rPr)?.[1],
      bold: boolProp(rPr, "b"), italic: boolProp(rPr, "i"),
      before: n(/<w:spacing[^>]*w:before="(-?\d+)"/.exec(pPr)?.[1]),
      after: n(/<w:spacing[^>]*w:after="(-?\d+)"/.exec(pPr)?.[1]),
      line: n(/<w:spacing[^>]*w:line="(-?\d+)"/.exec(pPr)?.[1]),
      lineRule: /<w:spacing[^>]*w:lineRule="([^"]+)"/.exec(pPr)?.[1],
      indLeft: n(/<w:ind[^>]*w:left="(-?\d+)"/.exec(pPr)?.[1]),
      indRight: n(/<w:ind[^>]*w:right="(-?\d+)"/.exec(pPr)?.[1]),
      indHanging: n(/<w:ind[^>]*w:hanging="(-?\d+)"/.exec(pPr)?.[1]),
      contextual: /<w:contextualSpacing\/>/.test(pPr),
      keepNext: /<w:keepNext\/>/.test(pPr),
      numId: n(/<w:numId w:val="(\d+)"\/>/.exec(pPr)?.[1]),
      pBdrBottom: /<w:pBdr>[\s\S]*?<w:bottom /.test(pPr),
    };
  }
  const dd = /<w:docDefaults>([\s\S]*?)<\/w:docDefaults>/.exec(xml)?.[1] ?? "";
  const ddR = /<w:rPrDefault>([\s\S]*?)<\/w:rPrDefault>/.exec(dd)?.[1] ?? "";
  const ddP = /<w:pPrDefault>([\s\S]*?)<\/w:pPrDefault>/.exec(dd)?.[1] ?? "";
  const defaults = {
    sz: n(/<w:sz w:val="(\d+)"\/>/.exec(ddR)?.[1]) ?? ABSENT_SZ_HALFPT,
    szWasAbsent: !/<w:sz w:val="\d+"\/>/.test(ddR),
    font: /<w:rFonts[^>]*w:ascii="([^"]*)"/.exec(ddR)?.[1] ?? null,
    before: n(/<w:spacing[^>]*w:before="(-?\d+)"/.exec(ddP)?.[1]) ?? 0,
    after: n(/<w:spacing[^>]*w:after="(-?\d+)"/.exec(ddP)?.[1]) ?? 0,
    line: n(/<w:spacing[^>]*w:line="(-?\d+)"/.exec(ddP)?.[1]) ?? 240,
    lineRule: /<w:spacing[^>]*w:lineRule="([^"]+)"/.exec(ddP)?.[1] ?? "auto",
  };
  return { styles, defaults };
}

function boolProp(xml, tag) {
  const m = new RegExp(`<w:${tag}(?: w:val="([^"]+)")?\\s*/>`).exec(xml);
  if (!m) return undefined;
  return m[1] === undefined ? true : !/^(0|false|off)$/i.test(m[1]);
}
function n(v) { return v === undefined ? undefined : Number(v); }

function resolve(st, id, seen = new Set()) {
  if (!id || !st.styles[id] || seen.has(id)) return {};
  seen.add(id);
  const s = st.styles[id];
  const out = { ...resolve(st, s.basedOn, seen) };
  for (const k of Object.keys(s)) if (s[k] !== undefined && s[k] !== null && k !== "basedOn") out[k] = s[k];
  return out;
}

/** Indent and the ilvl's own run size from a numbering definition. */
export function numberingProps(pkg, numId, ilvl = 0) {
  if (!numId || !pkg.files["word/numbering.xml"]) return {};
  const xml = partAsString(pkg, "word/numbering.xml");
  const aid = new RegExp(`<w:num w:numId="${numId}"[^>]*>\\s*<w:abstractNumId w:val="(\\d+)"`).exec(xml)?.[1];
  if (aid === undefined) return {};
  const block = new RegExp(`<w:abstractNum w:abstractNumId="${aid}"[^>]*>([\\s\\S]*?)</w:abstractNum>`).exec(xml)?.[1] ?? "";
  const lvl = new RegExp(`<w:lvl w:ilvl="${ilvl}"[^>]*>([\\s\\S]*?)</w:lvl>`).exec(block)?.[1] ?? "";
  return {
    indLeft: n(/<w:ind[^>]*w:left="(-?\d+)"/.exec(lvl)?.[1]),
    indHanging: n(/<w:ind[^>]*w:hanging="(-?\d+)"/.exec(lvl)?.[1]),
  };
}

/** Split a paragraph into (text, font, sizePt, bold, italic) segments. */
function segments(pkg, st, para, styleId) {
  const sres = resolve(st, styleId);
  const out = [];
  let cursor = 0;
  for (const pc of para.pieces) {
    const rPr = pc.run?.rPr ?? "";
    const sz = n(/<w:sz w:val="(\d+)"\/>/.exec(rPr)?.[1]) ?? sres.sz ?? st.defaults.sz;
    const family = /<w:rFonts[^>]*w:ascii="([^"]*)"/.exec(rPr)?.[1] ?? sres.font ?? st.defaults.font ?? "Lato";
    const bold = boolProp(rPr, "b") ?? sres.bold ?? false;
    const italic = boolProp(rPr, "i") ?? sres.italic ?? false;
    const text = pc.kind === "text" ? para.text.slice(pc.textStart, pc.textEnd) : para.text.slice(pc.textStart, pc.textEnd);
    out.push({ text, sizePt: sz / 2, family, bold, italic });
    cursor = pc.textEnd;
  }
  if (out.length === 0) out.push({ text: "", sizePt: (sres.sz ?? st.defaults.sz) / 2, family: sres.font ?? st.defaults.font ?? "Lato", bold: false, italic: false });
  return out;
}

/** Line-height of one font face at one size, in points (single spacing). */
function singleLinePt(face, sizePt) {
  if (!face) return sizePt * 1.2;
  const o = face.os2;
  // Word uses the hhea/OS2 win metrics for the line box. Both faces in these
  // documents agree between typo+gap and win metrics (Lato 1.20em, Playfair
  // 1.41em win / 1.33em typo), so take win and note the disagreement.
  const win = o ? (o.winAscent + o.winDescent) / face.unitsPerEm : null;
  const typo = o ? (o.typoAscender - o.typoDescender + o.typoLineGap) / face.unitsPerEm : null;
  const hh = (face.ascender - face.descender + face.lineGap) / face.unitsPerEm;
  return (win ?? typo ?? hh) * sizePt;
}

/**
 * Greedy wrap. `firstWidthPt` differs from `widthPt` for a hanging indent.
 * Break opportunities: after a space, and after '-' '/' '–' '—',
 * which is what Word does.
 */
export function wrap(segs, lib, widthPt, firstWidthPt, fallbackEm) {
  // Flatten to a token stream that preserves per-character metrics.
  const tokens = [];
  let cur = null;
  const flush = () => { if (cur && cur.chars.length) tokens.push(cur); cur = null; };
  for (const s of segs) {
    const face = lib.get(faceKey(s.family, s.bold, s.italic)) ?? lib.get(faceKey(s.family, false, false)) ?? null;
    for (const ch of s.text) {
      const cp = ch.codePointAt(0);
      const em = face ? (face.em(cp) ?? fallbackEm) : fallbackEm;
      const w = em * s.sizePt;
      if (!cur) cur = { chars: [], widthPt: 0, trailingSpacePt: 0, sizePt: s.sizePt, face, breakAfter: false };
      cur.sizePt = Math.max(cur.sizePt, s.sizePt);
      if (face && (!cur.face || singleLinePt(face, s.sizePt) > singleLinePt(cur.face, cur.sizePt))) cur.face = face;
      cur.chars.push(ch);
      if (ch === " " || ch === "\t") cur.trailingSpacePt += w;
      else { cur.widthPt += cur.trailingSpacePt + w; cur.trailingSpacePt = 0; }
      if (ch === " " || ch === "\t") { cur.breakAfter = true; flush(); }
      else if ("-/–—".includes(ch)) { cur.breakAfter = true; flush(); }
    }
  }
  flush();
  if (!tokens.length) return { lines: 1, maxLinePt: segs[0] ? singleLinePt(lib.get(faceKey(segs[0].family, segs[0].bold, segs[0].italic)) ?? null, segs[0].sizePt) : 12, widest: 0 };

  let lines = 1;
  let x = 0;
  let avail = firstWidthPt;
  let lineMax = 0;
  const lineHeights = [];
  let widest = 0;
  for (const t of tokens) {
    const tw = t.widthPt; // trailing space does not count against the margin
    if (x > 0 && x + tw > avail + 0.01) {
      lineHeights.push(lineMax || singleLinePt(t.face, t.sizePt));
      lines++;
      x = 0;
      avail = widthPt;
      lineMax = 0;
    }
    x += tw + t.trailingSpacePt;
    widest = Math.max(widest, x);
    lineMax = Math.max(lineMax, singleLinePt(t.face, t.sizePt));
  }
  lineHeights.push(lineMax);
  return { lines, lineHeights, maxLinePt: Math.max(...lineHeights), widest };
}

/** Measured metrics for one paragraph. NO TEXT is returned. */
export function measureParagraph(pkg, st, lib, para, { columnWidthPt, fallbackEm = 0.5, lineModel = "measured" }) {
  // lineModel is an ABLATION KNOB, so the two constants can be blamed
  // separately rather than jointly:
  //   "measured"      real glyph advances + real font line box
  //   "crude-advance" spike 2's chars*0.50em wrapping, real line box
  //   "crude-linebox" real wrapping, spike 2's 1.15em line box
  //   "crude"         both of spike 2's constants, but with the font size,
  //                   indents and column width resolved correctly -- i.e. the
  //                   estimator's FORMULA isolated from its PLUMBING.
  const pPr = para.pPrXml ?? "";
  const styleId = /<w:pStyle w:val="([^"]+)"\/>/.exec(pPr)?.[1] ?? null;
  const sres = resolve(st, styleId);
  const numId = n(/<w:numId w:val="(\d+)"\/>/.exec(pPr)?.[1]) ?? sres.numId;
  const ilvl = n(/<w:ilvl w:val="(\d+)"\/>/.exec(pPr)?.[1]) ?? 0;
  const nums = numberingProps(pkg, numId, ilvl);

  const indLeft = n(/<w:ind[^>]*w:left="(-?\d+)"/.exec(pPr)?.[1]) ?? nums.indLeft ?? sres.indLeft ?? 0;
  const indRight = n(/<w:ind[^>]*w:right="(-?\d+)"/.exec(pPr)?.[1]) ?? sres.indRight ?? 0;
  const indHang = n(/<w:ind[^>]*w:hanging="(-?\d+)"/.exec(pPr)?.[1]) ?? nums.indHanging ?? sres.indHanging ?? 0;

  const before = n(/<w:spacing[^>]*w:before="(-?\d+)"/.exec(pPr)?.[1]) ?? sres.before ?? st.defaults.before;
  const after = n(/<w:spacing[^>]*w:after="(-?\d+)"/.exec(pPr)?.[1]) ?? sres.after ?? st.defaults.after;
  const line = n(/<w:spacing[^>]*w:line="(-?\d+)"/.exec(pPr)?.[1]) ?? sres.line ?? st.defaults.line;
  const lineRule = /<w:spacing[^>]*w:lineRule="([^"]+)"/.exec(pPr)?.[1] ?? sres.lineRule ?? st.defaults.lineRule;
  const contextual = /<w:contextualSpacing\/>/.test(pPr) || Boolean(sres.contextual);
  const keepNext = /<w:keepNext\/>/.test(pPr) || Boolean(sres.keepNext);

  const textWidthPt = Math.max(12, columnWidthPt - indLeft / TW - indRight / TW);
  const firstWidthPt = Math.max(12, textWidthPt + indHang / TW);
  const segs = segments(pkg, st, para, styleId);
  const dominant = segs.filter((s) => s.text.length).sort((a, b) => b.text.length - a.text.length)[0] ?? segs[0];
  const domFace = lib.get(faceKey(dominant.family, dominant.bold, dominant.italic)) ?? lib.get(faceKey(dominant.family, false, false)) ?? null;
  const crudeAdvance = lineModel === "crude" || lineModel === "crude-advance";
  const crudeLineBox = lineModel === "crude" || lineModel === "crude-linebox";
  const realLinePt = singleLinePt(domFace, dominant.sizePt);
  const lineBoxPt = crudeLineBox ? dominant.sizePt * 1.15 : realLinePt;

  let w;
  if (!para.text.length) {
    w = { lines: 1, lineHeights: [lineBoxPt], maxLinePt: lineBoxPt, widest: 0 };
  } else if (crudeAdvance) {
    // Spike 2's formula verbatim: fixed 0.50em average advance, no respect for
    // word boundaries, counted against the FULL text width (it has no concept
    // of a hanging first line).
    const charsPerLine = Math.max(1, Math.floor(textWidthPt / (dominant.sizePt * 0.5)));
    const lines = Math.max(1, Math.ceil(para.text.length / charsPerLine));
    w = { lines, lineHeights: new Array(lines).fill(lineBoxPt), maxLinePt: lineBoxPt, widest: 0 };
  } else {
    w = wrap(segs, lib, textWidthPt, firstWidthPt, fallbackEm);
    if (crudeLineBox) w.lineHeights = new Array(w.lines).fill(lineBoxPt);
  }

  // Line rule: auto multiplies single spacing by line/240; exact/atLeast are
  // absolute twips.
  const lineHeights = w.lineHeights ?? [w.maxLinePt];
  let contentPt;
  if (lineRule === "exact") contentPt = (line / TW) * w.lines;
  else if (lineRule === "atLeast") contentPt = lineHeights.reduce((a, h) => a + Math.max(h, line / TW), 0);
  else contentPt = lineHeights.reduce((a, h) => a + h * (line / 240), 0);

  const borderPt = sres.pBdrBottom ? 2.5 : 0;
  return {
    index: para.index, styleId, numId: numId ?? null, ilvl,
    chars: para.text.length,
    sizesPt: [...new Set(segs.filter((s) => s.text.length).map((s) => s.sizePt))],
    families: [...new Set(segs.filter((s) => s.text.length).map((s) => s.family))],
    textWidthPt: r1(textWidthPt), firstWidthPt: r1(firstWidthPt),
    lines: w.lines,
    fillRatio: w.lines === 1 && w.widest ? r1(w.widest / firstWidthPt) : null,
    lineRule, lineVal: line,
    contentPt: r1(contentPt), beforePt: before / TW, afterPt: after / TW,
    contextual, keepNext,
    heightPt: r1(contentPt + before / TW + after / TW + borderPt),
  };
}

/** Measured body flow for document.xml, section by section. */
export function measuredFlow(pkg, sectionsList, { fallbackEm = 0.5 } = {}) {
  const xml = partAsString(pkg, "word/document.xml");
  const st = styleTable(pkg);
  const lib = fontLibrary(pkg);
  const paras = parseParagraphs(xml).filter((p) => p.container === "body" && !p.inFallback);
  const rows = [];
  let y = 0;
  let prevStyle = null;
  let sectionIdx = 0;
  for (const para of paras) {
    // A paragraph belongs to the section whose sectPr is the first one at or
    // after it; the per-role two-column sections in these documents make that
    // distinction load-bearing for column width.
    while (sectionIdx < sectionsList.length - 1 && sectionsList[sectionIdx].at < para.xmlStart) sectionIdx++;
    const sec = sectionsList[Math.min(sectionIdx, sectionsList.length - 1)];
    const m = measureParagraph(pkg, st, lib, para, { columnWidthPt: sec.colWidthPt, fallbackEm });
    let h = m.heightPt;
    if (m.contextual && prevStyle === m.styleId) h -= m.beforePt + m.afterPt;
    y += h;
    rows.push({ ...m, cols: sec.cols, colWidthPt: r1(sec.colWidthPt), effectiveHeightPt: r1(h), cumulativePt: r1(y) });
    prevStyle = m.styleId;
  }
  return { st, lib, rows, totalPt: r1(y) };
}

export function r1(x) { return Math.round(x * 10) / 10; }
