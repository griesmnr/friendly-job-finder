// LIFTED FROM SPIKE 7506927 and extended for 0641e62: p() now takes an
// explicit numId/ilvl (spike 1 had a single hard-coded bullet list), tr()
// supports an EXACT row height (w:hRule="exact" -- a fixed-height container
// that is not a text box), and shd() adds cell/paragraph shading so the
// fixtures can carry real colour.
//
// A tiny DSL for writing Word-shaped document.xml by hand, so the fixtures
// can reproduce SPECIFIC run-splitting patterns on purpose rather than by
// accident. Every split in the fixtures below is deliberate and annotated.

import { encodeXml } from "./ooxml-model.mjs";
import { orderProps } from "./schema-order.mjs";

let rsidSeq = 0x4a1b20;
export function rsid() {
  rsidSeq += 0x1d;
  return rsidSeq.toString(16).toUpperCase().padStart(8, "0");
}

/** One <w:r>. `t` may need xml:space="preserve"; we add it when needed. */
export function r(t, rPr = null, opts = {}) {
  const needPreserve = /^\s|\s$/.test(t);
  const space = needPreserve ? ' xml:space="preserve"' : "";
  const props = rPr ? `<w:rPr>${orderProps(rPr, "rPr")}</w:rPr>` : "";
  const attrs = opts.rsidRPr ? ` w:rsidRPr="${opts.rsidRPr}"` : "";
  return `<w:r${attrs}>${props}<w:t${space}>${encodeXml(t)}</w:t></w:r>`;
}

/**
 * Split `text` into runs at the given character offsets. This is the whole
 * point of the fixtures: ONE visible sentence, N runs.
 *
 * `rPrs` is parallel to the resulting run list; null means "inherit".
 * `artefacts` injects the non-run elements Word actually leaves between runs
 * (proofErr, bookmarks, comment anchors), which also split runs in practice.
 */
export function splitRuns(text, offsets, rPrs = [], artefacts = {}) {
  const bounds = [0, ...offsets, text.length];
  const out = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const chunk = text.slice(bounds[i], bounds[i + 1]);
    if (chunk === "") continue;
    if (artefacts[i]?.before) out.push(artefacts[i].before);
    out.push(r(chunk, rPrs[i] ?? null, { rsidRPr: artefacts[i]?.rsid ? rsid() : undefined }));
    if (artefacts[i]?.after) out.push(artefacts[i].after);
  }
  return out.join("");
}

export const SPELL_START = '<w:proofErr w:type="spellStart"/>';
export const SPELL_END = '<w:proofErr w:type="spellEnd"/>';
export const GRAM_START = '<w:proofErr w:type="gramStart"/>';
export const GRAM_END = '<w:proofErr w:type="gramEnd"/>';

/**
 * One <w:p>. `pPr` children are emitted in ECMA-376 CT_PPrBase order
 * (pStyle, keepNext, pBdr, shd, numPr, spacing, ind, jc, rPr) because Word
 * enforces that order and rejects a document that gets it wrong. This is
 * exactly the constraint that makes CLONING an anchor's pPr safer than
 * synthesizing one -- see insert-engine.mjs.
 */
export function p(
  inner,
  { style = null, pPr = "", numId = null, ilvl = 0, shd = null, keepNext = false, markRPr = null } = {},
) {
  const parts = [];
  if (style) parts.push(`<w:pStyle w:val="${style}"/>`);
  if (keepNext) parts.push("<w:keepNext/>");
  if (shd) parts.push(`<w:shd w:val="clear" w:color="auto" w:fill="${shd}"/>`);
  if (numId !== null)
    parts.push(`<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`);
  if (pPr) parts.push(pPr);
  if (markRPr) parts.push(`<w:rPr>${markRPr}</w:rPr>`);
  const props = parts.length ? `<w:pPr>${orderProps(parts.join(""), "pPr")}</w:pPr>` : "";
  return `<w:p w:rsidR="${rsid()}" w:rsidRDefault="${rsid()}">${props}${inner}</w:p>`;
}

export function tc(width, inner, extra = "") {
  return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${extra}</w:tcPr>${inner}</w:tc>`;
}

/**
 * A table row with an EXACT height. This is the second kind of fixed-height
 * container -- not a text box, but behaves the same way: content taller than
 * w:trHeight is clipped on screen and in print, with nothing in the file to
 * say so. Real resumes use this for banner rows and sidebar panels.
 */
export function trExact(cells, heightTwips) {
  return `<w:tr w:rsidR="${rsid()}" w:rsidTr="${rsid()}"><w:trPr><w:trHeight w:val="${heightTwips}" w:hRule="exact"/></w:trPr>${cells}</w:tr>`;
}

export function tblRaw(grid, rowsXml, tblPrExtra = "") {
  const gridXml = grid.map((w) => `<w:gridCol w:w="${w}"/>`).join("");
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${grid.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>${tblPrExtra}</w:tblPr><w:tblGrid>${gridXml}</w:tblGrid>${rowsXml}</w:tbl>`;
}

export function tbl(grid, rows, tblPrExtra = "") {
  const gridXml = grid.map((w) => `<w:gridCol w:w="${w}"/>`).join("");
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${grid.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>${tblPrExtra}</w:tblPr><w:tblGrid>${gridXml}</w:tblGrid>${rows
    .map((cells) => `<w:tr w:rsidR="${rsid()}" w:rsidTr="${rsid()}">${cells}</w:tr>`)
    .join("")}</w:tbl>`;
}

/**
 * An anchored text box, written the way Word writes one: the SAME body
 * content appears twice, once under mc:Choice (DrawingML / wps) and once
 * under mc:Fallback (VML). Verified against genuine Word output.
 *
 * `autoFit` false means a FIXED height -- content that grows past cy is
 * clipped on screen and in print, with no error anywhere.
 */
export function textBox({ id, name, cx, cy, posXEmu, posYEmu, body, autoFit = false }) {
  const bodyPrChoice = `<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="t" anchorCtr="0">${autoFit ? "<a:spAutoFit/>" : "<a:noAutofit/>"}</wps:bodyPr>`;
  const widthPt = (cx / 12700).toFixed(2);
  const heightPt = (cy / 12700).toFixed(2);
  const leftPt = (posXEmu / 12700).toFixed(2);
  const topPt = (posYEmu / 12700).toFixed(2);
  return `<w:r><w:rPr><w:noProof/></w:rPr><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="${251659264 + id}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" wp14:editId="36B11C9B"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>${posXEmu}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>${posYEmu}</wp:posOffset></wp:positionV><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/><wp:docPr id="${id}" name="${name}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"><a:spLocks noChangeArrowheads="1"/></wps:cNvSpPr><wps:spPr bwMode="auto"><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="F2F4F7"/></a:solidFill><a:ln w="9525"><a:noFill/></a:ln></wps:spPr><wps:txbx><w:txbxContent>${body}</w:txbxContent></wps:txbx>${bodyPrChoice}</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype><v:shape id="${name}" o:spid="_x0000_s10${26 + id}" type="#_x0000_t202" style="position:absolute;margin-left:${leftPt}pt;margin-top:${topPt}pt;width:${widthPt}pt;height:${heightPt}pt;z-index:${251659264 + id};visibility:visible;mso-wrap-style:square;mso-position-horizontal-relative:text;mso-position-vertical-relative:text;v-text-anchor:top" fillcolor="#f2f4f7" stroked="f"><v:textbox><w:txbxContent>${body}</w:txbxContent></v:textbox><w10:wrap type="square"/></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`;
}
