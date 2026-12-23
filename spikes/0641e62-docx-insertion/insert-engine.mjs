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

const NUMID_RE = /<w:numId w:val="(\d+)"\/>/;
function numIdOf(p) {
  return NUMID_RE.exec(p?.pPrXml ?? "")?.[1] ?? null;
}

// The anchor's OUTLINE LEVEL within its list. A w:numId alone does not
// identify "the same kind of bullet": one numId covers every level of a
// multi-level list, and a level carries its own w:ind in numbering.xml. A
// donor picked across levels moves the new bullet to the donor's level --
// measured on a mixed-level run, ilvl=1/ind=1440 became ilvl=0/ind=720 --
// which is exactly the level jump fixture 1's p11 case exists to catch.
const ILVL_RE = /<w:ilvl w:val="(\d+)"\/>/;
function ilvlOf(p) {
  return ILVL_RE.exec(p?.pPrXml ?? "")?.[1] ?? null;
}

function attrVal(pPrXml, tag, name) {
  if (!pPrXml) return undefined;
  const re = new RegExp(`<w:${tag}\\b[^>]*\\bw:${name}="([^"]*)"`);
  return re.exec(pPrXml)?.[1];
}

/**
 * Neutralise one attribute of a paragraph's own <w:spacing> element by
 * setting it to an EXPLICIT ZERO.
 *
 * DO NOT "FIX" THIS BY DELETING THE ATTRIBUTE. It was written that way once
 * (ticket 8d85c3d, first attempt) and it did not fix the reported bug, for a
 * reason that is invisible in the diff: in OOXML an ABSENT attribute means
 * INHERIT FROM THE STYLE CHAIN, not zero. Both staged real documents carry
 * `<w:spacing w:before="200">` in styles.xml `docDefaults/pPrDefault/pPr`,
 * and all seven spike fixtures carry `w:after="120"` there, so removing the
 * attribute does not suppress the gap -- it un-suppresses the document
 * default underneath it. On the reported document that turned a 240-twip gap
 * into a 200-twip gap: smaller, still visible, still the bug. An explicit
 * "0" is the only value that means zero.
 *
 * Still deliberately conservative about WHEN it fires: an attribute that is
 * already "0", or absent, is left exactly as it is. Absent is left alone
 * because the new paragraph then inherits precisely what its siblings
 * inherit -- which is the right answer whenever a list's bullets all take
 * their spacing from the style chain rather than from their own pPr. The
 * residual case this does not cover is a list whose FIRST bullet carries an
 * explicit nonzero value while its other bullets carry none; resolving that
 * needs the full style chain, which this spike deliberately does not read
 * (see README "Known limits").
 *
 * Returns the original value as `from` so the caller can record a reversible
 * mutation rather than describing it in prose.
 */
function zeroSpacingAttrIfNonzero(pPrXml, name) {
  if (!pPrXml) return { xml: pPrXml, changed: false, from: undefined };
  const val = attrVal(pPrXml, "spacing", name);
  if (val === undefined || /^0+$/.test(val)) return { xml: pPrXml, changed: false, from: val };
  const xml = pPrXml.replace(new RegExp(`(<w:spacing\\b[^>]*?\\s)w:${name}="[^"]*"`), `$1w:${name}="0"`);
  return { xml, changed: xml !== pPrXml, from: val };
}

/**
 * Set (or add) w:spacing/@w:after on a pPr that is becoming the list's new
 * last item's donor. Three cases, cheapest first: the pPr already has a
 * <w:spacing> element with its own w:after (replace the value); has a
 * <w:spacing> element without one (add the attribute); has no <w:spacing>
 * element at all (insert one at a schema-legal position -- before w:ind,
 * else before the paragraph-mark w:rPr, else just before the closing tag;
 * ECMA-376 CT_PPrBase puts w:spacing right there). Not measured as needed on
 * either staged document -- every bullet there already has a <w:spacing>
 * element -- but a donor pPr with none should not silently keep a missing
 * trailing separator.
 */
function withSpacingAfter(pPrXml, value) {
  if (!pPrXml) return pPrXml;
  if (/<w:spacing\b/.test(pPrXml)) {
    if (/<w:spacing\b[^>]*\bw:after="/.test(pPrXml)) {
      return pPrXml.replace(/(<w:spacing\b[^>]*\bw:after=")[^"]*(")/, `$1${value}$2`);
    }
    return pPrXml.replace(/<w:spacing\b/, `<w:spacing w:after="${value}"`);
  }
  if (/<w:ind\b/.test(pPrXml)) return pPrXml.replace(/<w:ind\b/, `<w:spacing w:after="${value}"/><w:ind`);
  if (/<w:rPr>/.test(pPrXml)) return pPrXml.replace(/<w:rPr>/, `<w:spacing w:after="${value}"/><w:rPr>`);
  return pPrXml.replace(/<\/w:pPr>$/, `<w:spacing w:after="${value}"/></w:pPr>`);
}

/**
 * The maximal run of paragraphs, contiguous in document order, that share
 * the anchor's own w:numId -- the same grouping rule the real-validation
 * harness's edit-plan.mjs uses to find "the document's own bullet lists"
 * (RULE B there), but centred on an arbitrary anchor paragraph instead of
 * scanning the whole part from the top. Returns just [anchor] when the
 * anchor has no w:numId, or has one but no same-numId neighbour.
 *
 * mc:Fallback PARAGRAPHS ARE EXCLUDED, matching edit-plan.mjs and
 * diagnose.mjs, which both filter `inFallback` before grouping. This is not
 * cosmetic consistency. A text box writes its body content TWICE -- once
 * under mc:Choice and once as a VML twin under mc:Fallback -- and the twin
 * carries the same w:numId at the very next paragraph indices. Grouping over
 * the unfiltered parse therefore splices a list and its own twin into one
 * run, which (a) makes the twin's copy of the last bullet look like the
 * list's last item, so `anchorWasListLast` comes out FALSE for the real last
 * bullet, and (b) doubles every shape in the modal count. The symmetric fix
 * would then do precisely the opposite of its job on a text box whose
 * content is a bullet list. Contiguity is still checked on the paragraphs'
 * own `index`, so filtering cannot silently join two lists that the twin
 * block sat between.
 */
function listRun(paras, anchorIndex) {
  const anchor = paras[anchorIndex];
  const numId = numIdOf(anchor);
  if (!numId) return [anchor];
  const visible = paras.filter((q) => !q.inFallback);
  const at = visible.indexOf(anchor);
  if (at === -1) return [anchor]; // anchor is itself a Fallback twin (refused upstream)
  let start = at;
  let end = at;
  while (start > 0 && numIdOf(visible[start - 1]) === numId && visible[start - 1].index === visible[start].index - 1) start--;
  while (end < visible.length - 1 && numIdOf(visible[end + 1]) === numId && visible[end + 1].index === visible[end].index + 1) end++;
  return visible.slice(start, end + 1);
}

/**
 * DONOR SELECTION -- deliberately a SEPARATE decision from anchor selection.
 *
 * (Ticket 8d85c3d.) The anchor says WHERE the new paragraph goes -- it is
 * whatever rule or human review chose the splice point, and that choice is
 * made before this function is ever called. This function answers a
 * different question: whose <w:pPr> the new paragraph's formatting comes
 * FROM. It is tempting to let the anchor answer both, because cloning the
 * anchor's own pPr is the simplest thing that type-checks -- and it is also
 * wrong whenever the anchor happens to sit at an EDGE of its list. Edge
 * anchors are not rare: "append to this list" naturally anchors on the last
 * item, and a last item that also carries a w:sectPr (common -- resumes
 * built as one section per job) forces a retry one item earlier, which in a
 * two-item list IS the first item. Measured on both staged real documents
 * (nicole-1-tech: the last bullet of every one of THE 6 LISTS RULE B
 * EXERCISES carries w:sectPr, forcing the retry, which lands on the first
 * bullet in each of that document's two-item lists; friend-1: no list has a
 * w:sectPr, so direct last-item insertion succeeds and the LAST bullet
 * becomes the donor instead) -- two different documents, two different
 * routes, same underlying mistake. "Every list in the document" would be
 * wrong: it holds for lists 0-5, which is all of them rule B reaches at
 * maxLists = 6, but list 7 carries no w:sectPr at all. Re-merging anchor and donor
 * back into one decision silently reproduces this ticket. Keep them apart:
 * this function never looks at why the anchor was chosen, only at the
 * anchor's position within its own list.
 */
function selectDonor(paras, anchorIndex) {
  const anchor = paras[anchorIndex];
  if (!numIdOf(anchor)) {
    // Not a bulleted paragraph at all (e.g. an inserted skill line) -- this
    // ticket's mechanism doesn't apply. Clone the anchor, exactly as before.
    return { pPrXml: sanitizePPr(anchor.pPrXml).xml, source: "non-list anchor", adjustments: [], anchorWasListLast: false, trueLast: null };
  }

  // The VISUAL list: the contiguous same-numId run, mc:Fallback twins
  // excluded. "First" and "last" mean first and last of THIS, because that
  // is what the reader sees and therefore where a document author puts the
  // title-to-bullets and bullets-to-next-heading separators.
  const run = listRun(paras, anchorIndex); // includes the anchor; length >= 1
  const trueFirst = run[0];
  const trueLast = run[run.length - 1];
  const anchorWasListLast = trueLast === anchor;

  // DONOR CANDIDATES ARE RESTRICTED TO THE ANCHOR'S OWN OUTLINE LEVEL.
  // Deliberately a filter on the candidates rather than a split of the run
  // itself: the run stays the visual list, so "is the anchor the list's last
  // item" keeps its plain meaning and the symmetric mutation below stays as
  // narrow as it was. Only the question "whose shape do we copy" is
  // level-scoped, which is the question that was getting it wrong.
  const level = ilvlOf(anchor);
  const sameLevel = run.filter((q) => ilvlOf(q) === level);
  const interior = sameLevel.filter((q) => q !== trueFirst && q !== trueLast);

  let baseXml, source;
  if (interior.length > 0) {
    // MODAL: the shape most of the list's INTERIOR bullets actually have.
    // Deliberately not "the one immediately-adjacent interior item" --
    // modal is more robust when interior bullets are not perfectly uniform
    // (measured on nicole-1-tech: two distinct interior pPr shapes in one
    // list and three in another; modal still picks the majority shape).
    // With exactly one interior sibling this trivially returns that
    // sibling's shape, which is also correct.
    const shapeOf = (q) => sanitizePPr(q.pPrXml).xml ?? "";
    const counts = new Map();
    for (const q of interior) counts.set(shapeOf(q), (counts.get(shapeOf(q)) ?? 0) + 1);
    let bestShape = shapeOf(interior[0]);
    let bestCount = 0;
    for (const [shape, count] of counts) {
      if (count > bestCount) {
        bestCount = count;
        bestShape = shape;
      }
    }
    baseXml = bestShape;
    source = `modal of ${interior.length} interior sibling(s)${level === null ? "" : ` at ilvl=${level}`}`;
  } else {
    // DEGENERATE: a one-bullet list (run.length === 1, the anchor is
    // simultaneously first and last), a two-bullet list (run.length === 2,
    // no interior exists), or a longer run in which the anchor is the only
    // paragraph at its own ilvl that is not an edge. All have the same base
    // answer: clone the anchor, because nothing else is both the right
    // level and a non-edge. The two-item form is Nicole's named case and
    // the measured cause on nicole-1-tech.
    baseXml = sanitizePPr(anchor.pPrXml).xml;
    source =
      run.length === 1
        ? "sole list member, no sibling to prefer"
        : run.length === 2
          ? "two-item list, no interior sibling to prefer"
          : `no interior sibling at the anchor's own ilvl=${level ?? "-"}, so only the anchor's own pPr keeps the level`;
  }

  const adjustments = [];
  const changes = []; // structured twin of `adjustments`, for the review UI

  // The new paragraph is always spliced in strictly AFTER an existing one,
  // so it can never legitimately be FIRST: zero any first-only
  // spacing-before the base shape happens to carry, regardless of where
  // that shape came from. EXPLICIT ZERO, never deletion -- see
  // zeroSpacingAttrIfNonzero's header for what deletion actually does.
  const zeroBefore = zeroSpacingAttrIfNonzero(baseXml, "before");
  let pPrXml = zeroBefore.xml;
  if (zeroBefore.changed) {
    adjustments.push(`set w:spacing/@w:before="0" (was "${zeroBefore.from}"; the new paragraph can never be first)`);
    changes.push({ property: "w:spacing/@w:before", from: zeroBefore.from, to: "0", reason: "new paragraph can never be the list's first item" });
  }

  if (anchorWasListLast) {
    // SYMMETRIC CASE. The new paragraph IS becoming the list's new last
    // item, which means it NEEDS the trailing separator the list's true
    // last item carried -- and an interior-modal base shape, or a
    // degenerate base shape that isn't itself the true last, may not have
    // one. Take the value from the true last item currently in the list,
    // not from the base shape.
    const afterVal = attrVal(trueLast.pPrXml, "spacing", "after");
    if (afterVal !== undefined && !/^0+$/.test(afterVal)) {
      const withAfter = withSpacingAfter(pPrXml, afterVal);
      if (withAfter !== pPrXml) {
        adjustments.push(`inherited w:spacing/@w:after="${afterVal}" from the list's true last item (this paragraph becomes the new last)`);
        changes.push({ property: "w:spacing/@w:after", from: attrVal(pPrXml, "spacing", "after"), to: afterVal, reason: "new paragraph becomes the list's last item and takes its trailing separator" });
      }
      pPrXml = withAfter;
    }
  } else {
    // Not becoming last -- the base shape should not carry a last-only
    // trailing space either, on the same reasoning as spacing-before above.
    const zeroAfter = zeroSpacingAttrIfNonzero(pPrXml, "after");
    pPrXml = zeroAfter.xml;
    if (zeroAfter.changed) {
      adjustments.push(`set w:spacing/@w:after="0" (was "${zeroAfter.from}"; the new paragraph is not becoming the list's last item)`);
      changes.push({ property: "w:spacing/@w:after", from: zeroAfter.from, to: "0", reason: "new paragraph is not becoming the list's last item" });
    }
  }

  return { pPrXml, source, adjustments, changes, anchorWasListLast, trueLast };
}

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
 *
 * `opts.donor`, when given (policy "clone" only), is the result of
 * `selectDonor` -- a pPr already chosen and sanitised by a decision separate
 * from "which paragraph is the anchor". Without it, this falls back to the
 * pre-8d85c3d behaviour of cloning the anchor's own pPr, which the other
 * (deliberately wrong) policies still do on purpose for comparison.
 */
export function buildParagraph(anchor, text, policy, opts = {}) {
  const notes = [];
  let pPr;
  switch (policy) {
    case "clone": {
      if (opts.donor) {
        pPr = opts.donor.pPrXml ?? "";
        notes.push(`donor: ${opts.donor.source}`);
        if (opts.donor.adjustments.length) notes.push(...opts.donor.adjustments.map((a) => `donor adjustment: ${a}`));
      } else {
        const san = sanitizePPr(anchor.pPrXml);
        if (san.stripped.length) notes.push(`stripped from cloned pPr: ${san.stripped.join(", ")}`);
        pPr = san.xml ?? "";
      }
      break;
    }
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
    case "no-rpr": {
      const san = sanitizePPr(anchor.pPrXml);
      if (san.stripped.length) notes.push(`stripped from cloned pPr: ${san.stripped.join(", ")}`);
      pPr = san.xml ?? "";
      notes.push("policy no-rpr: pPr cloned but the new run carries no w:rPr, so it falls back to docDefaults");
      break;
    }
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

  const splices = new Map(); // part -> [{at, end?, xml, order, kind, seq}]
  // Monotonic across the whole batch. Two splices at the SAME byte offset
  // need a deterministic application order, and "whichever the sort left
  // first" is not one -- see the sort comment at step 2.
  let seq = 0;
  // Which existing-paragraph pPr ranges this batch has already decided to
  // edit, keyed by part and byte range. Two insertions on one list-last
  // anchor both derive the same symmetric-case edit; it must be emitted --
  // and REPORTED -- exactly once, or the review UI shows one paragraph two
  // "undo this" records for a single change.
  const anchorEdits = new Map();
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
      // STRUCTURED record of everything this insertion changed, for the
      // per-insertion review UI. `notes` is prose for a human reading a log;
      // `donorAdjustments` and `mutations` are the same facts in a shape the
      // UI can render, diff and REVERSE. The first attempt at ticket 8d85c3d
      // recorded the in-place mutation only as English in `notes`, which
      // meant a user who approved an insertion and then deleted the new
      // bullet in Word could never get the demoted paragraph's separator
      // back: nothing anywhere held the original value.
      donorAdjustments: [],
      mutations: [],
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

    // DONOR SELECTION happens here, separately from the anchor resolved
    // above -- see selectDonor's header comment for why the two must never
    // be re-merged. Only policy "clone" uses it; the other policies are
    // deliberate comparisons against anchor-cloning itself and are
    // untouched by this ticket.
    const donor = policy === "clone" ? selectDonor(paras, ins.after.index) : undefined;

    const built = buildParagraph(anchor, ins.text, policy, donor ? { donor } : {});
    item.notes.push(...built.notes);
    item.newParagraphXml = built.xml;
    item.donorSource = donor?.source ?? null;
    item.donorAdjustments = donor?.changes ?? [];
    pushSplice(splices, ins.after.part, { at: anchor.xmlEnd, xml: built.xml, order: 0, kind: "insert", seq: seq++ });

    // THE SYMMETRIC CASE (ticket 8d85c3d). If the anchor was its list's LAST
    // item, it is about to stop being last -- the new paragraph takes that
    // place. A last-only trailing w:spacing/@w:after on the ANCHOR's own
    // pPr is now stale: left alone, it stays attached to the anchor and
    // strands its gap between the anchor and the new paragraph, in the
    // middle of the list, instead of at the list's true end (measured live
    // on friend-1.COMBINED.docx: several lists there end with a nonzero
    // spacing-after and none carries a w:sectPr, so direct last-item
    // insertion succeeds and this is exactly what happens). This is a second, deliberate mutation site --
    // the one exception in this engine to "never touch a paragraph that
    // isn't the one being inserted" -- and it edits only the ANCHOR's own
    // <w:pPr> byte range, never anything else about it.
    if (donor?.anchorWasListLast && anchor.pPrXml && anchor.pPrStart !== undefined) {
      const { xml: neutAnchorPPr, changed, from } = zeroSpacingAttrIfNonzero(anchor.pPrXml, "after");
      const editKey = `${ins.after.part}:${anchor.pPrStart}:${anchor.pPrEnd}`;
      if (changed && anchorEdits.has(editKey)) {
        item.notes.push(
          `anchor was the list's last item, and a previous insertion in this batch already recorded the same w:spacing/@w:after edit on it (one anchor, ${anchorEdits.get(editKey)} insertions) -- not emitted twice`,
        );
        anchorEdits.set(editKey, anchorEdits.get(editKey) + 1);
      } else if (changed) {
        anchorEdits.set(editKey, 1);
        pushSplice(splices, ins.after.part, {
          at: anchor.pPrStart,
          end: anchor.pPrEnd,
          xml: neutAnchorPPr,
          order: 1,
          kind: "replace",
          seq: seq++,
        });
        item.mutations.push({
          kind: "existing-paragraph-pPr",
          part: ins.after.part,
          paragraphIndex: anchor.index,
          pPrRange: [anchor.pPrStart, anchor.pPrEnd],
          property: "w:spacing/@w:after",
          from,
          to: "0",
          reason:
            "anchor was the list's last item and the new paragraph takes that place; its own trailing separator would otherwise strand its gap mid-list",
          // Everything a review UI needs to put it back, without re-deriving
          // anything: set this property on this paragraph to this value.
          undo: { property: "w:spacing/@w:after", value: from },
        });
        item.notes.push(
          `anchor was the list's last item: set its own now-stale w:spacing/@w:after to "0" (was "${from}") so the trailing gap does not strand itself mid-list`,
        );
      }
    }

    // THE TEXT-BOX TWIN. The same visible paragraph physically exists twice:
    // once under mc:Choice (what Word 2010+ draws) and once under mc:Fallback
    // (what older Word, several third-party readers and some ATS text
    // extractors read). A bullet added to only one copy means the document
    // disagrees with itself: the reader sees five bullets, the ATS sees four.
    // KNOWN, DELIBERATE DIVERGENCE -- the twin is cloned straight from its
    // own pPr, not through selectDonor, so it gets NEITHER the donor
    // selection nor the symmetric-case fix. Two consequences, both latent
    // and both acknowledged rather than fixed: the twin's new bullet still
    // inherits its anchor-twin's edge spacing, and when the symmetric case
    // fires on the mc:Choice anchor the twin keeps its own now-stale
    // w:spacing/@w:after, so the two copies of the same visible paragraph
    // disagree about it.
    //
    // listRun's inFallback filter does NOT address this, and it is worth
    // being precise about why, because the two look related. That filter
    // stops a mc:Choice list from being GROUPED WITH its own twin, which
    // would have inverted `anchorWasListLast` and made the symmetric fix do
    // the opposite of its job on the real copy. It does not give the twin a
    // donor pass of its own -- it cannot: the twin IS an inFallback
    // paragraph, so the same filter excludes it from any run computed about
    // it. A twin fix needs a second, fallback-scoped sibling walk, which
    // this does not provide. Neither staged real document has a bullet list
    // inside a text box, so this is unmeasured on real input.
    const twin = fallbackTwin(parsed.get(ins.after.part) ?? [], anchor);
    if (anchor.container === "txbx") {
      if (twin) {
        const twinBuilt = buildParagraph(twin, ins.text, policy);
        pushSplice(splices, ins.after.part, { at: twin.xmlEnd, xml: twinBuilt.xml, order: 0, kind: "insert", seq: seq++ });
        item.sites = 2;
        item.notes.push("mirrored into the mc:Fallback (VML) copy of the same text box, so both copies agree");
      } else {
        item.notes.push("WARNING: text-box anchor with no mc:Fallback twin found; if one exists it is now stale");
      }
    }
    report.items.push(item);
  }

  // 2. Apply descending by byte offset so earlier offsets stay valid. Each
  //    splice is either an INSERT (xml goes in at `at`, nothing removed) or
  //    a REPLACE (the range [at, end) is replaced by `xml` -- used only by
  //    the symmetric-case anchor edit above). Both are byte-offset
  //    operations against the pristine string, so the same descending-order
  //    application keeps every earlier offset valid.
  //
  //    TWO INSERTIONS ON ONE ANCHOR. "Add two bullets to this role" is the
  //    most ordinary multi-bullet request there is, and it puts two splices
  //    on the same anchor paragraph. Two things have to be right for that,
  //    and neither was (ticket 8d85c3d review, measured: anchor text
  //    destroyed, <w:r> balance 5/6, document not well formed, Word rejects
  //    the file -- with both insertions still reporting status "applied"):
  //
  //    (a) THE REPLACE MUST NOT BE EMITTED TWICE. Descending-order
  //        application is only safe for NON-OVERLAPPING ranges. Two
  //        insertions on one list-last anchor each derive the identical
  //        symmetric-case edit from the identical pristine pPr, so they
  //        emit the SAME [at, end) range twice -- and the second one works
  //        against a string the first already shortened, so its stale `end`
  //        eats whatever now follows. De-duplicating by (at, end) is exact
  //        rather than approximate here, precisely because both copies are
  //        derived from the pristine parse and are therefore byte-identical;
  //        the guard below says so out loud instead of assuming it.
  //    (b) SAME-OFFSET INSERTS MUST APPLY IN REVERSE REQUEST ORDER.
  //        Inserting at a fixed offset PREPENDS, so applying request 0 then
  //        request 1 leaves them in the document as 1, 0. Descending `seq`
  //        puts the last-requested in first, which lands them in the
  //        document in the order the caller asked for.
  for (const [part, list] of splices) {
    let xml = partAsString(pkg, part);
    const seen = new Set();
    const deduped = [];
    for (const s of list) {
      if (s.kind !== "replace") {
        deduped.push(s);
        continue;
      }
      const key = `${s.at}:${s.end}`;
      const prior = seen.has(key) ? deduped.find((d) => d.kind === "replace" && `${d.at}:${d.end}` === key) : null;
      if (prior) {
        if (prior.xml !== s.xml) {
          report.warnings.push(
            `two different replacements were computed for the same byte range in ${part} [${s.at},${s.end}); kept the first. This should be impossible -- every replacement is derived from the pristine parse -- so it means two edits disagree about one paragraph.`,
          );
        }
        continue;
      }
      seen.add(key);
      deduped.push(s);
    }
    deduped.sort((a, b) => b.at - a.at || b.order - a.order || b.seq - a.seq);
    for (const s of deduped) xml = xml.slice(0, s.at) + s.xml + xml.slice(s.end ?? s.at);
    setPart(pkg, part, xml);
    splices.set(part, deduped);
  }

  // 3. Report what the insertion did to every downstream handle. Any handle
  //    the review UI is still holding at or after an insertion point now
  //    points one paragraph too early. Only INSERT splices shift handles --
  //    a REPLACE (the symmetric-case anchor edit) adds no paragraph.
  for (const [part, list] of splices) {
    const added = list.filter((s) => s.kind !== "replace").map((s) => s.at).sort((a, b) => a - b);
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
