// A crude line-count estimator for FIXED-SIZE containers.
//
// HONESTY NOTE: this is an estimate, not a layout engine. It assumes an
// average glyph advance of 0.50em (measured-ish for Calibri at body sizes)
// and a line box of 1.15em. It is accurate enough to answer "does this
// replacement plausibly overflow a box with a hard height", which is the
// product question, and nowhere near accurate enough to be a preview.
// Rendering a true preview needs a real layout engine (LibreOffice headless
// or Word itself) -- see the report.

import { parseParagraphs } from "./ooxml-model.mjs";
import { partAsString } from "./docx-io.mjs";

const EMU_PER_PT = 12700;
const AVG_ADVANCE = 0.5; // em
const LINE_BOX = 1.15; // em

/** Text boxes in document.xml, with their fixed extents and content. */
export function textBoxes(pkg) {
  const xml = partAsString(pkg, "word/document.xml");
  const boxes = [];
  const re = /<wp:extent cx="(\d+)" cy="(\d+)"\/>/g;
  let m;
  const extents = [];
  while ((m = re.exec(xml)) !== null) extents.push({ cx: +m[1], cy: +m[2], at: m.index });

  // Pair each wps:txbx body with the nearest preceding wp:extent, and record
  // whether it autofits.
  const bodyRe = /<wps:txbx><w:txbxContent>([\s\S]*?)<\/w:txbxContent><\/wps:txbx>([\s\S]{0,400}?)<\/wps:wsp>/g;
  while ((m = bodyRe.exec(xml)) !== null) {
    const ext = [...extents].reverse().find((e) => e.at < m.index);
    const autoFit = /<a:spAutoFit\/>/.test(m[2]);
    const inner = m[1];
    const paras = parseParagraphs(inner).filter((p) => p.text.trim());
    const innerWidthPt = (ext.cx - 91440 * 2) / EMU_PER_PT;
    const innerHeightPt = (ext.cy - 45720 * 2) / EMU_PER_PT;
    let lines = 0;
    let heightPt = 0;
    for (const p of paras) {
      const sizeHalfPt = Number(/<w:sz w:val="(\d+)"\/>/.exec(inner.slice(0, inner.length))?.[1] ?? 22);
      const fontPt = sizeHalfPt / 2;
      const charsPerLine = Math.max(1, Math.floor(innerWidthPt / (fontPt * AVG_ADVANCE)));
      const l = Math.max(1, Math.ceil(p.text.length / charsPerLine));
      lines += l;
      heightPt += l * fontPt * LINE_BOX;
    }
    boxes.push({
      cxEmu: ext.cx,
      cyEmu: ext.cy,
      autoFit,
      innerWidthPt: round(innerWidthPt),
      innerHeightPt: round(innerHeightPt),
      estLines: lines,
      estHeightPt: round(heightPt),
      overflowsPt: round(heightPt - innerHeightPt),
      texts: paras.map((p) => p.text),
    });
  }
  return boxes;
}

/** Estimated wrapped line count per fixed-width table cell. */
export function tableCellLines(pkg) {
  const xml = partAsString(pkg, "word/document.xml");
  const cells = [];
  const re = /<w:tc><w:tcPr><w:tcW w:w="(\d+)" w:type="dxa"\/>[\s\S]*?<\/w:tcPr>([\s\S]*?)<\/w:tc>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const widthTwips = +m[1];
    const widthPt = widthTwips / 20;
    const paras = parseParagraphs(m[2]).filter((p) => p.text.trim());
    let lines = 0;
    for (const p of paras) {
      const fontPt = 11;
      const charsPerLine = Math.max(1, Math.floor((widthPt - 10.8) / (fontPt * AVG_ADVANCE)));
      lines += Math.max(1, Math.ceil(p.text.length / charsPerLine));
    }
    cells.push({ widthTwips, widthPt: round(widthPt), paragraphs: paras.length, estLines: lines });
  }
  return cells;
}

/** Estimated body lines for a flowing (non-table) section. */
export function bodyLines(pkg, columnWidthPt) {
  const paras = parseParagraphs(partAsString(pkg, "word/document.xml")).filter(
    (p) => !p.inFallback && p.container === "body" && p.text.trim(),
  );
  let lines = 0;
  for (const p of paras) {
    const charsPerLine = Math.max(1, Math.floor(columnWidthPt / (11 * AVG_ADVANCE)));
    lines += Math.max(1, Math.ceil(p.text.length / charsPerLine));
  }
  return lines;
}

function round(n) {
  return Math.round(n * 10) / 10;
}
