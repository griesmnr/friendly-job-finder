// Checks the CHILD ORDER inside every <w:pPr> and <w:rPr>.
//
// WHY THIS EXISTS, and it is the closest thing in this container to "will
// Word open it": ECMA-376 defines CT_PPrBase/CT_PPr and CT_RPr as xsd:sequence,
// not xsd:all. The children have a FIXED order, and Word enforces it -- a
// document with w:spacing before w:numPr is not "slightly wrong", it is a
// document Word offers to repair. Neither a zip check, nor an XML
// well-formedness check, nor mammoth will notice: all three are happy with
// any order. So this is the one Word-strictness rule the container can
// actually test, and the fixtures are checked by it too, not just the output.
//
// It is also the argument for cloning a pPr rather than building one: a clone
// is in the right order because it came from a document that was.
//
// SOURCE OF THE ORDER: ECMA-376 Part 1, CT_PPrBase (17.3.1.26) then CT_PPr,
// and CT_RPr (17.3.2.27), transcribed by hand. Elements not listed are
// ignored rather than failed, so an unknown extension cannot produce a false
// positive.

export const PPR_ORDER = [
  "w:pStyle", "w:keepNext", "w:keepLines", "w:pageBreakBefore", "w:framePr",
  "w:widowControl", "w:numPr", "w:suppressLineNumbers", "w:pBdr", "w:shd",
  "w:tabs", "w:suppressAutoHyphens", "w:kinsoku", "w:wordWrap",
  "w:overflowPunct", "w:topLinePunct", "w:autoSpaceDE", "w:autoSpaceDN",
  "w:bidi", "w:adjustRightInd", "w:snapToGrid", "w:spacing", "w:ind",
  "w:contextualSpacing", "w:mirrorIndents", "w:suppressOverlap", "w:jc",
  "w:textDirection", "w:textAlignment", "w:textboxTightWrap", "w:outlineLvl",
  "w:divId", "w:cnfStyle",
  // CT_PPr's own tail:
  "w:rPr", "w:sectPr", "w:pPrChange",
];

export const RPR_ORDER = [
  "w:rStyle", "w:rFonts", "w:b", "w:bCs", "w:i", "w:iCs", "w:caps",
  "w:smallCaps", "w:strike", "w:dstrike", "w:outline", "w:shadow", "w:emboss",
  "w:imprint", "w:noProof", "w:snapToGrid", "w:vanish", "w:webHidden",
  "w:color", "w:spacing", "w:w", "w:kern", "w:position", "w:sz", "w:szCs",
  "w:highlight", "w:u", "w:effect", "w:bdr", "w:shd", "w:fitText",
  "w:vertAlign", "w:rtl", "w:cs", "w:em", "w:lang", "w:eastAsianLayout",
  "w:specVanish", "w:oMath", "w:rPrChange",
];

function topLevelChildren(block, tag) {
  // Children of `block`'s outermost element, by name, in order. The block is
  // a single <tag>...</tag> string.
  const inner = block.replace(new RegExp(`^<${tag}[^>]*>`), "").replace(new RegExp(`</${tag}>$`), "");
  const out = [];
  let depth = 0;
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  while ((m = re.exec(inner)) !== null) {
    const closing = Boolean(m[1]);
    const selfClosing = /\/\s*$/.test(m[3]);
    if (closing) {
      depth--;
      continue;
    }
    if (depth === 0) out.push(m[2]);
    if (!selfClosing) depth++;
  }
  return out;
}

function checkBlocks(xml, tag, order) {
  const problems = [];
  const re = new RegExp(`<${tag}[^>]*>[\\s\\S]*?</${tag}>|<${tag}[^>]*/>`, "g");
  let m;
  let n = 0;
  while ((m = re.exec(xml)) !== null) {
    n++;
    const kids = topLevelChildren(m[0], tag).filter((k) => order.includes(k));
    let last = -1;
    let lastName = null;
    for (const k of kids) {
      const pos = order.indexOf(k);
      if (pos < last) {
        problems.push({
          tag,
          at: m.index,
          offender: `<${k}> after <${lastName}>`,
          children: kids.join(","),
        });
        break;
      }
      last = pos;
      lastName = k;
    }
    const dup = kids.filter((k, i) => kids.indexOf(k) !== i);
    if (dup.length) problems.push({ tag, at: m.index, offender: `duplicate <${dup[0]}>`, children: kids.join(",") });
  }
  return { checked: n, problems };
}

/** Returns { pPr: {...}, rPr: {...} } for one XML part. */
export function checkPartOrder(xml) {
  return {
    pPr: checkBlocks(xml, "w:pPr", PPR_ORDER),
    rPr: checkBlocks(xml, "w:rPr", RPR_ORDER),
  };
}

/**
 * FIXTURE-GENERATION HELPER, not part of the engine: take a concatenated
 * fragment of w:pPr or w:rPr children written in any order, drop earlier
 * duplicates (later wins, which is how the fixture DSL composes "base props
 * plus an override"), and return them in schema order.
 *
 * The engine never needs this, because the engine clones a pPr that was
 * already in order. It exists so the FIXTURES are schema-correct -- writing
 * Word-shaped XML by hand is exactly where child-order bugs come from, and
 * three of these seven fixtures had one until this ran.
 */
export function orderProps(fragment, kind = "rPr") {
  const order = kind === "pPr" ? PPR_ORDER : RPR_ORDER;
  const parts = [];
  // NOTE the leading (\/?): an earlier version of this regex did not match
  // CLOSING tags, so a nested child like <w:numPr> was opened and never
  // closed and every later sibling was treated as nested and DROPPED. That
  // silently removed the bullet from four fixtures, and the paragraph dump
  // is what caught it. Mentioned here because it is the same class of bug the
  // engine must not have: a transform that loses an element without erroring.
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  let depth = 0;
  let open = null;
  while ((m = re.exec(fragment)) !== null) {
    const selfClosing = /\/\s*$/.test(m[3]);
    const closing = Boolean(m[1]);
    if (closing) {
      depth--;
      if (depth === 0 && open) {
        parts.push({ name: open.name, xml: fragment.slice(open.start, m.index + m[0].length) });
        open = null;
      }
      continue;
    }
    if (selfClosing) {
      if (depth === 0) parts.push({ name: m[2], xml: m[0] });
      continue;
    }
    if (depth === 0) open = { name: m[2], start: m.index };
    depth++;
  }
  const seenLast = new Map();
  parts.forEach((x, i) => seenLast.set(x.name, i));
  const kept = parts.filter((x, i) => seenLast.get(x.name) === i);
  kept.sort((a, b) => {
    const ia = order.indexOf(a.name);
    const ib = order.indexOf(b.name);
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  });
  return kept.map((x) => x.xml).join("");
}
