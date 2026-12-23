// Prototype .docx paragraph INSERTION for spike 0641e62.
//
// THIS IS NOT THE PRODUCT ENGINE. It is the smallest thing that can answer
// "can content be ADDED to a user's .docx, reliably". Spike 7506927 answered
// the substitution question; this answers the insertion one, and insertion is
// a different mechanism, not a variation on the same one.
//
// THE MECHANISM, in one line: splice a complete <w:p> element into the part's
// bytes immediately after the anchor paragraph's closing </w:p>.
//
// Three things follow from that and they are the whole design:
//
// 1. THE NEW PARAGRAPH IS ALWAYS A SIBLING OF THE ANCHOR, STRUCTURALLY.
//    Because the splice point is the byte right after the anchor's </w:p>,
//    the new <w:p> lands inside whatever element the anchor lived in -- the
//    same <w:tc>, the same <w:txbxContent>, the same <w:body>. There is no
//    way for it to end up in the wrong container, and no containment logic
//    is needed. This is the single biggest reason to splice rather than to
//    rebuild.
//
// 2. THE PARAGRAPH PROPERTIES ARE CLONED, NEVER SYNTHESIZED.
//    A new bullet needs w:pStyle, w:numPr (ilvl AND numId), w:ind, w:spacing,
//    w:contextualSpacing and the paragraph-mark w:rPr, and Word enforces a
//    FIXED CHILD ORDER inside w:pPr (ECMA-376 CT_PPrBase) and rejects the
//    document outright if you get it wrong. Copying the anchor's own <w:pPr>
//    byte-for-byte gets all of that right by construction and makes the
//    ordering question disappear. Synthesizing a pPr means owning the
//    ordering table for every element anyone's resume might use.
//    What the clone must STRIP is small and specific: <w:sectPr> (a section
//    break living inside the paragraph mark -- cloning it would duplicate
//    the section) and <w:pPrChange> (a tracked change to the properties).
//
// 3. INSERTION BREAKS THE INVARIANT SPIKE 1 RELIED ON.
//    Spike 1's engine is safe partly because "no edit may add or remove a
//    paragraph", which is what keeps {part, paragraphIndex} handles valid
//    through the review round trip. An insertion adds one. Every handle at or
//    after the insertion point shifts by one. See `stale-handles` below for
//    what that looks like when it goes wrong: it is spike 1's silent-wrong-
//    edit bug again, in a file that opens perfectly.

import { parseParagraphs, encodeXml } from "./ooxml-model.mjs";
import { partAsString, setPart, textCarryingParts } from "./docx-io.mjs";

/** Strip the two pPr children that must never be cloned. */
export function sanitizePPr(pPrXml) {
  if (!pPrXml) return { xml: null, stripped: [] };
  const stripped = [];
  let out = pPrXml;
  const before = out;
  out = out.replace(/<w:sectPr[\s>][\s\S]*?<\/w:sectPr>/g, "").replace(/<w:sectPr[^>]*\/>/g, "");
  if (out !== before) stripped.push("w:sectPr");
  const before2 = out;
  out = out.replace(/<w:pPrChange[\s>][\s\S]*?<\/w:pPrChange>/g, "").replace(/<w:pPrChange[^>]*\/>/g, "");
  if (out !== before2) stripped.push("w:pPrChange");
  // An emptied <w:pPr></w:pPr> is legal but pointless.
  if (/^<w:pPr[^>]*>\s*<\/w:pPr>$/.test(out)) out = "";
  return { xml: out, stripped };
}

/**
 * Which run's w:rPr should the inserted text wear?
 *
 * NOT the first one. A resume line like
 *     [bold accent "Tools:  "][plain "SQL, Python, Tableau"]
 * has a LABEL as its first run, and an inserted line that inherits from the
 * first run comes out looking like a label instead of like content. The
 * anchor's DOMINANT run -- the one covering the most characters -- is right
 * far more often. The spike reports both so the difference is visible rather
 * than asserted, and `firstRunDiffers` in the log is how often it mattered.
 */
function anchorRunRPr(para) {
  const textRuns = para.runs.filter((r) => r.pieceCount > 0);
  if (textRuns.length === 0) return { rPr: para.runs[0]?.rPr ?? null, firstRunDiffers: false, runs: 0 };
  const chars = new Map();
  for (const pc of para.pieces) {
    if (pc.kind !== "text") continue;
    chars.set(pc.run, (chars.get(pc.run) ?? 0) + (pc.textEnd - pc.textStart));
  }
  let dominant = textRuns[0];
  for (const run of textRuns) if ((chars.get(run) ?? 0) > (chars.get(dominant) ?? 0)) dominant = run;
  return {
    rPr: dominant.rPr ?? null,
    firstRunDiffers: (dominant.rPr ?? "") !== (textRuns[0].rPr ?? ""),
    firstRunRPr: textRuns[0].rPr ?? null,
    runs: textRuns.length,
  };
}

/**
 * Build the <w:p> to insert.
 *
 * `policy` selects how much of the anchor is inherited, which is the
 * experiment: each wrong policy is a distinct, nameable, visible failure.
 */
export function buildParagraph(anchor, text, policy) {
  const notes = [];
  const san = sanitizePPr(anchor.pPrXml);
  if (san.stripped.length) notes.push(`stripped from cloned pPr: ${san.stripped.join(", ")}`);

  let pPr;
  switch (policy) {
    case "clone":
      pPr = san.xml ?? "";
      break;
    case "style-only": {
      const style = /<w:pStyle w:val="([^"]+)"\/>/.exec(anchor.pPrXml ?? "")?.[1];
      pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : "";
      notes.push("policy style-only: w:numPr, w:ind, w:spacing and the paragraph-mark rPr are NOT inherited");
      break;
    }
    case "no-ppr":
      pPr = "";
      notes.push("policy no-ppr: the new paragraph inherits nothing -- it is a Normal body paragraph");
      break;
    case "no-rpr":
      pPr = san.xml ?? "";
      notes.push("policy no-rpr: pPr cloned but the new run carries no w:rPr, so it falls back to docDefaults");
      break;
    default:
      throw new Error(`unknown policy ${policy}`);
  }

  const sel = anchorRunRPr(anchor);
  const rPr = policy === "no-rpr" ? null : sel.rPr;
  if (policy !== "no-rpr" && !sel.rPr) {
    notes.push("anchor's dominant text run has no w:rPr of its own; the new run carries none either (correct -- both then inherit from the paragraph style)");
  }
  if (policy !== "no-rpr" && sel.firstRunDiffers) {
    notes.push(
      `anchor is ${sel.runs} runs with DIFFERENT formatting; inherited the dominant run's w:rPr. Inheriting the FIRST run's instead would have produced different-looking text (this anchor starts with a differently formatted label/lead-in)`,
    );
  }
  const run = `<w:r>${rPr ?? ""}<w:t xml:space="preserve">${encodeXml(text)}</w:t></w:r>`;

  // Reuse the anchor's own <w:p ...> open tag verbatim where we can: it
  // carries w:rsidR/w:rsidRDefault, which are editing-session ids, optional
  // per schema and harmless to repeat. Writing them keeps the part looking
  // like the rest of the document rather than like a tool's output.
  const open =
    anchor.openTagRaw && anchor.openTagRaw !== "<w:p/>" && !/\/>$/.test(anchor.openTagRaw)
      ? anchor.openTagRaw
      : "<w:p>";

  return { xml: `${open}${pPr}${run}</w:p>`, notes };
}

/** Find the mc:Fallback twin of a text-box paragraph, by text. */
function fallbackTwin(paras, anchor) {
  if (anchor.container !== "txbx") return null;
  return paras.find((q) => q.container === "txbx-fallback" && q.text === anchor.text) ?? null;
}

/**
 * Apply insertions. Each is { after: {part, index}, text, why }.
 *
 * ADDRESSING. `after` is a {part, paragraphIndex} handle, exactly as spike 1
 * insisted for substitution, and for the same reason: anchoring by text is
 * how fixture 4 silently rewrote a job heading nobody had approved. An
 * insertion anchor is "after which paragraph", and it is just as capable of
 * landing in the wrong place.
 *
 * ORDERING. All anchors are resolved against the PRISTINE parse, before any
 * splice is applied, and the splices are then applied in descending byte
 * order. That is what makes a batch of insertions safe. The `stale-handles`
 * mode deliberately does it the other way to show the bug.
 */
export function applyInsertions(pkg, insertions, { policy = "clone", mode = "batch" } = {}) {
  const report = { policy, mode, items: [], warnings: [], indexShift: [] };

  if (mode === "stale-handles") {
    // WRONG ON PURPOSE: re-parse between insertions and keep using the
    // original handle numbers, which is what any implementation does if it
    // treats paragraph handles as durable across an insertion.
    for (const ins of insertions) {
      const xml = partAsString(pkg, ins.after.part);
      const paras = parseParagraphs(xml);
      const anchor = paras[ins.after.index];
      if (!anchor) {
        report.items.push({ ...ins, status: "anchor-missing" });
        continue;
      }
      const built = buildParagraph(anchor, ins.text, policy);
      setPart(
        pkg,
        ins.after.part,
        xml.slice(0, anchor.xmlEnd) + built.xml + xml.slice(anchor.xmlEnd),
      );
      report.items.push({
        ...ins,
        status: "applied",
        landedAfter: anchor.text,
        intendedAfter: ins.expectAnchorText,
        wrongPlace: Boolean(ins.expectAnchorText) && anchor.text !== ins.expectAnchorText,
      });
    }
    return report;
  }

  // 1. Resolve every anchor against the pristine document.
  const parsed = new Map();
  for (const part of textCarryingParts(pkg)) parsed.set(part, parseParagraphs(partAsString(pkg, part)));

  const splices = new Map(); // part -> [{at, xml}]
  for (const ins of insertions) {
    const paras = parsed.get(ins.after.part);
    const anchor = paras?.[ins.after.index];
    if (!anchor) {
      report.items.push({ ...ins, status: "anchor-missing" });
      continue;
    }
    const item = {
      after: ins.after,
      why: ins.why,
      text: ins.text,
      anchorText: anchor.text,
      anchorContainer: anchor.container,
      anchorStyle: /<w:pStyle w:val="([^"]+)"\/>/.exec(anchor.pPrXml ?? "")?.[1] ?? null,
      anchorNumId: /<w:numId w:val="(\d+)"\/>/.exec(anchor.pPrXml ?? "")?.[1] ?? null,
      anchorIlvl: /<w:ilvl w:val="(\d+)"\/>/.exec(anchor.pPrXml ?? "")?.[1] ?? null,
      sites: 1,
      notes: [],
      status: "applied",
    };

    // HAZARD: the anchor's paragraph mark carries the section break. Anything
    // inserted after it is in the NEXT section, under that section's column
    // count, page size and margins. Refuse rather than guess -- the correct
    // move is to anchor on the paragraph BEFORE it.
    if (anchor.hasSectPr) {
      item.status = "refused";
      item.refusal =
        "anchor paragraph's w:pPr carries a w:sectPr: it is the last paragraph of a section, so the new paragraph would land in the NEXT section (different column count / page setup)";
      report.items.push(item);
      continue;
    }
    if (anchor.inFallback) {
      item.status = "refused";
      item.refusal =
        "anchor is inside mc:Fallback (the VML copy of a text box). Fallback paragraphs are not addressable content; anchor on the mc:Choice copy instead";
      report.items.push(item);
      continue;
    }
    if (!anchor.pPrXml && policy === "clone") {
      item.notes.push(
        "anchor has NO w:pPr of its own, so there is nothing to clone: the new paragraph inherits the document default style. Correct if the anchor was a plain body paragraph; wrong if the anchor got its look from a style applied to a RANGE.",
      );
    }

    const built = buildParagraph(anchor, ins.text, policy);
    item.notes.push(...built.notes);
    item.newParagraphXml = built.xml;
    pushSplice(splices, ins.after.part, { at: anchor.xmlEnd, xml: built.xml, order: 0 });

    // THE TEXT-BOX TWIN. The same visible paragraph physically exists twice:
    // once under mc:Choice (what Word 2010+ draws) and once under mc:Fallback
    // (what older Word, several third-party readers and some ATS text
    // extractors read). A bullet added to only one copy means the document
    // disagrees with itself: the reader sees five bullets, the ATS sees four.
    const twin = fallbackTwin(parsed.get(ins.after.part) ?? [], anchor);
    if (anchor.container === "txbx") {
      if (twin) {
        const twinBuilt = buildParagraph(twin, ins.text, policy);
        pushSplice(splices, ins.after.part, { at: twin.xmlEnd, xml: twinBuilt.xml, order: 0 });
        item.sites = 2;
        item.notes.push("mirrored into the mc:Fallback (VML) copy of the same text box, so both copies agree");
      } else {
        item.notes.push("WARNING: text-box anchor with no mc:Fallback twin found; if one exists it is now stale");
      }
    }
    report.items.push(item);
  }

  // 2. Apply descending by byte offset so earlier offsets stay valid.
  for (const [part, list] of splices) {
    let xml = partAsString(pkg, part);
    list.sort((a, b) => b.at - a.at || b.order - a.order);
    for (const s of list) xml = xml.slice(0, s.at) + s.xml + xml.slice(s.at);
    setPart(pkg, part, xml);
  }

  // 3. Report what the insertion did to every downstream handle. Any handle
  //    the review UI is still holding at or after an insertion point now
  //    points one paragraph too early.
  for (const [part, list] of splices) {
    const added = list.map((s) => s.at).sort((a, b) => a - b);
    report.indexShift.push({ part, inserted: added.length });
  }
  return report;
}

function pushSplice(map, part, s) {
  if (!map.has(part)) map.set(part, []);
  map.get(part).push(s);
}

/**
 * Numbering continuity check, run on the EDITED package.
 *
 * OOXML numbering is positional: Word numbers the paragraphs that reference a
 * given w:numId in document order. So "does the list restart" is answerable
 * structurally -- the inserted paragraph must reference the SAME numId and
 * ilvl as its neighbours, must not carry a w:numPr override, and the
 * numbering definition must not have gained a w:lvlOverride/w:startOverride.
 */
export function numberingRuns(pkg) {
  const xml = partAsString(pkg, "word/document.xml");
  const numbering = pkg.files["word/numbering.xml"] ? partAsString(pkg, "word/numbering.xml") : "";
  const groups = new Map();
  let order = 0;
  for (const para of parseParagraphs(xml)) {
    if (para.inFallback) continue;
    const numId = /<w:numId w:val="(\d+)"\/>/.exec(para.pPrXml ?? "")?.[1];
    const style = /<w:pStyle w:val="([^"]+)"\/>/.exec(para.pPrXml ?? "")?.[1];
    const key = numId ? `numId=${numId}` : style ? `style=${style}` : null;
    if (!key) continue;
    const ilvl = /<w:ilvl w:val="(\d+)"\/>/.exec(para.pPrXml ?? "")?.[1] ?? "0";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ index: para.index, ilvl, order: order++, text: para.text.slice(0, 48) });
  }
  return {
    groups: [...groups].map(([key, items]) => ({
      key,
      count: items.length,
      ilvls: [...new Set(items.map((i) => i.ilvl))],
      contiguousIndices: items.every((it, i) => i === 0 || it.index === items[i - 1].index + 1),
      items,
    })),
    startOverrides: (numbering.match(/<w:startOverride/g) ?? []).length,
    lvlOverrides: (numbering.match(/<w:lvlOverride/g) ?? []).length,
  };
}
