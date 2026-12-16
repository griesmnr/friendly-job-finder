// Real glyph metrics from a TrueType font, with no dependencies.
//
// WHY THIS EXISTS. Both spikes estimate text width as `chars * 0.50em`. Spike 2
// called that crude and Nicole's look at fixture 6 impeached it. 0.50em is a
// guess that cannot be checked -- unless the document carries its own fonts,
// and these two real documents DO: word/fonts/Lato-*.ttf and
// PlayfairDisplay-*.ttf, as plain unobfuscated TrueType. So the one input the
// estimator was guessing can be MEASURED here, per glyph, from the exact font
// the document will be rendered in.
//
// What this reads: head (unitsPerEm), hhea (numberOfHMetrics), hmtx (advance
// widths), cmap (unicode -> glyph id, formats 4 and 12). Kerning (kern/GPOS)
// is NOT read -- see linewrap.mjs for what that costs.
const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const i16 = (b, o) => { const v = u16(b, o); return v >= 0x8000 ? v - 0x10000 : v; };
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

export function parseTtf(bytes) {
  const b = bytes;
  let off = 0;
  const tag = u32(b, 0);
  if (tag === 0x74746366) off = u32(b, 12); // 'ttcf' -> first font
  const numTables = u16(b, off + 4);
  const tables = {};
  for (let i = 0; i < numTables; i++) {
    const p = off + 12 + i * 16;
    const name = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
    tables[name] = { off: u32(b, p + 8), len: u32(b, p + 12) };
  }
  if (!tables.head || !tables.hhea || !tables.hmtx || !tables.cmap)
    throw new Error(`font missing required tables: ${Object.keys(tables).join(",")}`);

  const unitsPerEm = u16(b, tables.head.off + 18);
  const numHMetrics = u16(b, tables.hhea.off + 34);
  const ascender = i16(b, tables.hhea.off + 4);
  const descender = i16(b, tables.hhea.off + 6);
  const lineGap = i16(b, tables.hhea.off + 8);
  // OS/2 typo/win metrics -- Word's single-spaced line height comes from these.
  let os2 = null;
  if (tables["OS/2"]) {
    const o = tables["OS/2"].off;
    os2 = {
      typoAscender: i16(b, o + 68), typoDescender: i16(b, o + 70), typoLineGap: i16(b, o + 72),
      winAscent: u16(b, o + 74), winDescent: u16(b, o + 76),
    };
  }

  const advances = [];
  for (let i = 0; i < numHMetrics; i++) advances.push(u16(b, tables.hmtx.off + i * 4));

  // cmap: prefer (3,10) then (3,1) then (0,x).
  const cm = tables.cmap.off;
  const nSub = u16(b, cm + 2);
  const subs = [];
  for (let i = 0; i < nSub; i++) {
    const p = cm + 4 + i * 8;
    subs.push({ platform: u16(b, p), encoding: u16(b, p + 2), off: cm + u32(b, p + 4) });
  }
  const pick =
    subs.find((s) => s.platform === 3 && s.encoding === 10) ??
    subs.find((s) => s.platform === 3 && s.encoding === 1) ??
    subs.find((s) => s.platform === 0) ?? subs[0];
  const map = new Map();
  const fmt = u16(b, pick.off);
  if (fmt === 4) {
    const segX2 = u16(b, pick.off + 6);
    const seg = segX2 / 2;
    const endO = pick.off + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
    for (let s = 0; s < seg; s++) {
      const end = u16(b, endO + s * 2), start = u16(b, startO + s * 2);
      const delta = i16(b, deltaO + s * 2), rangeOff = u16(b, rangeO + s * 2);
      if (start === 0xffff) continue;
      for (let c = start; c <= end && c !== 0x10000; c++) {
        let g;
        if (rangeOff === 0) g = (c + delta) & 0xffff;
        else {
          const gi = rangeO + s * 2 + rangeOff + (c - start) * 2;
          if (gi + 1 >= b.length) continue;
          g = u16(b, gi);
          if (g !== 0) g = (g + delta) & 0xffff;
        }
        if (g) map.set(c, g);
      }
    }
  } else if (fmt === 12) {
    const nGroups = u32(b, pick.off + 12);
    for (let i = 0; i < nGroups; i++) {
      const p = pick.off + 16 + i * 12;
      const s = u32(b, p), e = u32(b, p + 4), gs = u32(b, p + 8);
      for (let c = s; c <= e; c++) map.set(c, gs + (c - s));
    }
  } else throw new Error(`unsupported cmap format ${fmt}`);

  const advanceOf = (cp) => {
    const g = map.get(cp);
    if (g === undefined) return undefined;
    return advances[Math.min(g, advances.length - 1)];
  };
  return {
    unitsPerEm, numGlyphs: map.size, ascender, descender, lineGap, os2,
    /** Advance width of one codepoint, in EM units (1.0 = one em). */
    em(cp) { const a = advanceOf(cp); return a === undefined ? undefined : a / unitsPerEm; },
    has(cp) { return map.has(cp); },
    /** Width of a string in EM units; unmapped codepoints fall back to `fallbackEm`. */
    widthEm(s, fallbackEm = 0.5) {
      let w = 0;
      for (const ch of s) { const e = this.em(ch.codePointAt(0)); w += e === undefined ? fallbackEm : e; }
      return w;
    },
  };
}
