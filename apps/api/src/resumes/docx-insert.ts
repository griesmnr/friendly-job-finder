import { type DocxWalkParagraph, escapeXmlText } from "./docx-text.js";

/**
 * PARAGRAPH INSERTION (ticket 63dc09e), ported from spike
 * `spikes/0641e62-docx-insertion/insert-engine.mjs` including the donor fix
 * measured on ticket `8d85c3d`.
 *
 * This module is the STRUCTURE half: given the walk's paragraphs and an
 * anchor, it builds the `<w:p>` element to splice in and says where. It
 * reads no files, writes no files, and knows nothing about approvals --
 * src/resumes/docx-edit.ts owns the package, the text hygiene and the
 * refusal vocabulary, exactly as it does for substitution.
 *
 * ==========================================================================
 * WHY THIS EXISTS AT ALL
 * ==========================================================================
 *
 * The prompt forbade additions for one reason, and it was never
 * truthfulness: there was nowhere for a new bullet to go. Nicole's account
 * (epic 491aaa0): her previous tailoring tool handed users plain text to
 * paste back themselves "because I didn't want to get into the business of
 * grappling with the UI", and the suggestions she was proudest of in that
 * tool were the ADDITIONS. Spike 0641e62 built the mechanism, ticket
 * 6732623 ran it against documents it had not designed, `8d85c3d` fixed the
 * donor defect it found, and she then opened the output of two
 * differently-shaped real resumes in Word -- her own (section-break shaped)
 * and a friend's (table shaped) -- and confirmed it: "All the bullets
 * retained the bullets, and the bullets stayed where they were supposed to
 * be." Her decision, 2026-12-23: "if the tailoring is going to pull its
 * weight, we have to allow insertion."
 *
 * ==========================================================================
 * THE MECHANISM, AND THE THREE THINGS THAT FOLLOW FROM IT
 * ==========================================================================
 *
 * Splice a complete `<w:p>` element into the part's bytes immediately after
 * the anchor paragraph's closing `</w:p>` (`DocxWalkParagraph.elementEnd`).
 *
 * 1. THE NEW PARAGRAPH IS A SIBLING OF THE ANCHOR, STRUCTURALLY, FOR FREE.
 *    The byte right after the anchor's `</w:p>` is inside whatever element
 *    the anchor lived in -- the same `<w:tc>`, the same `<w:txbxContent>`,
 *    the same `<w:body>`. There is no way for the new paragraph to end up in
 *    the wrong container and no containment logic anywhere. This is the
 *    single biggest reason to splice rather than to rebuild, and it is the
 *    same reason substitution splices.
 *
 * 2. THE PARAGRAPH PROPERTIES ARE CLONED, NEVER SYNTHESISED.
 *    A new bullet needs `w:pStyle`, `w:numPr` (both `w:ilvl` AND `w:numId`),
 *    `w:ind`, `w:spacing`, `w:contextualSpacing` and the paragraph-mark
 *    `w:rPr`. Word enforces a FIXED CHILD ORDER inside `w:pPr` (ECMA-376's
 *    `CT_PPrBase`) and REJECTS THE DOCUMENT OUTRIGHT for getting it wrong,
 *    so copying an existing `<w:pPr>` byte-for-byte gets all of it right by
 *    construction and makes the ordering question disappear. Synthesising a
 *    `pPr` means owning that ordering table for every element anyone's
 *    resume might use, forever, with a rejected file as the failure mode.
 *
 *    WHAT THE CLONE STRIPS IS SMALL AND SPECIFIC, and deliberately only
 *    these two (`stripClonedPPr`): `<w:sectPr>`, a section break living in
 *    the paragraph mark, because cloning it would DUPLICATE THE SECTION; and
 *    `<w:pPrChange>`, a tracked change to the properties, because cloning it
 *    would attribute a revision the author never made to a paragraph that
 *    did not exist when they made it. Everything else is formatting the
 *    author chose and the new paragraph should wear.
 *
 * 3. INSERTION BREAKS THE INVARIANT SUBSTITUTION RESTS ON, so the ORDER of
 *    operations is load-bearing. `{part, paragraphIndex}` handles stay valid
 *    across a replace; an insertion shifts every handle at or after it by
 *    one. Spike 0641e62 recorded what that looks like when it goes wrong --
 *    three of four insertions landing in the wrong place, in a file that
 *    opens perfectly -- which is the silent-wrong-edit bug again. The
 *    defence is that every anchor is resolved against the PRISTINE walk
 *    before any splice is applied, and the splices are then applied in
 *    descending byte order (src/resumes/docx-edit.ts). Nothing in this
 *    module ever re-walks a partially edited part.
 *
 * RECONCILING `stripClonedPPr`'S `w:pPrChange` STRIP WITH THE WHOLE-DOCUMENT
 * REFUSAL (ticket 5a9f908). Spike 7506927 named "tracked changes and
 * content controls must be refused" as a required constraint and nothing
 * on `main` implemented it -- docx-edit.ts's applyApprovedTailoring now
 * does, refusing the ENTIRE edit (docx-text.ts's detectDocxContentHazard)
 * the moment a document contains `w:pPrChange` (or `w:ins`, `w:del`,
 * `w:moveFrom`, `w:moveTo`, `w:rPrChange`, `w:sdt`) ANYWHERE in it, before
 * the pristine walk this module's donor selection runs against is even
 * built. So in the PRODUCTION call path, `stripClonedPPr`'s `w:pPrChange`
 * branch can never actually fire: by the time planInsertion runs, the
 * document-level refusal has already proven no `<w:pPrChange>` exists
 * anywhere in the part, donor's pPr included.
 *
 * THIS IS NOT A CONTRADICTION, and the strip stays, for two reasons:
 *
 *  1. It is a UNIT-TESTED, LOCAL invariant on this function in isolation
 *     (test/docx-insertion.test.ts constructs a donor pPr carrying
 *     `w:pPrChange` directly, without going through a whole document or
 *     the document-level guard at all) -- stripClonedPPr's own contract is
 *     "never clone a tracked revision marker onto a brand-new paragraph",
 *     and that contract is correct and checkable on its own terms whether
 *     or not some caller upstream already ruled the input out.
 *  2. DEFENCE IN DEPTH ACROSS A MODULE BOUNDARY. This function has no way
 *     to see whether its caller ran the document-level check, and making
 *     its own correctness depend on a guarantee from a DIFFERENT module
 *     (docx-edit.ts) that it cannot verify is exactly the kind of
 *     cross-file invariant this codebase's "two walks that agree by
 *     convention are two walks that can drift" reasoning (docx-text.ts)
 *     warns against. The strip costs nothing to keep and remains correct
 *     even if the document-level refusal is ever loosened, moved, or
 *     bypassed by some future caller that doesn't go through
 *     applyApprovedTailoring.
 *
 * So: the refusal is the PRIMARY guard and the one the ticket's acceptance
 * criteria are about (nothing gets edited at all); the strip is a narrow,
 * independent belt-and-suspenders check on one function's own output that
 * happens to now be provably unreachable on the happy path, not a second,
 * competing answer to the same question.
 */

/** `<w:numId w:val="N"/>`: which list a paragraph belongs to. */
const NUM_ID_PATTERN = /<w:numId\s+w:val="(\d+)"\s*\/>/;
/** `<w:ilvl w:val="N"/>`: which OUTLINE LEVEL of that list. */
const ILVL_PATTERN = /<w:ilvl\s+w:val="(\d+)"\s*\/>/;

function numIdOf(paragraph: DocxWalkParagraph | undefined): string | null {
  return NUM_ID_PATTERN.exec(paragraph?.pPrXml ?? "")?.[1] ?? null;
}

/**
 * The anchor's outline level within its list.
 *
 * A `w:numId` alone does NOT identify "the same kind of bullet": one numId
 * covers every level of a multi-level list, and each level carries its own
 * `w:ind` in numbering.xml. A donor picked across levels moves the new
 * bullet to the donor's level -- measured on a mixed-level run in the spike,
 * where `ilvl=1`/`ind=1440` became `ilvl=0`/`ind=720`.
 */
function ilvlOf(paragraph: DocxWalkParagraph | undefined): string | null {
  return ILVL_PATTERN.exec(paragraph?.pPrXml ?? "")?.[1] ?? null;
}

function spacingAttr(pPrXml: string | null, name: "before" | "after"): string | undefined {
  if (pPrXml === null) return undefined;
  return new RegExp(`<w:spacing\\b[^>]*\\bw:${name}="([^"]*)"`).exec(pPrXml)?.[1] ?? undefined;
}

/**
 * Neutralise one attribute of a `<w:spacing>` element by setting it to an
 * EXPLICIT ZERO, and report the value it had.
 *
 * DO NOT "SIMPLIFY" THIS BY DELETING THE ATTRIBUTE. It was written that way
 * once (ticket 8d85c3d, first attempt) and it did not fix the reported bug,
 * for a reason that is invisible in a diff: in OOXML an ABSENT attribute
 * means INHERIT FROM THE STYLE CHAIN, not zero. Both real documents staged
 * for that ticket carry `<w:spacing w:before="200">` in styles.xml's
 * `docDefaults/pPrDefault/pPr`, and all seven spike fixtures carry
 * `w:after="120"` there, so removing the attribute does not suppress the gap
 * -- it un-suppresses the document default underneath it. On the reported
 * document that turned a 240-twip gap into a 200-twip gap: smaller, still
 * visible, still the bug. An explicit "0" is the only value that means zero.
 *
 * Deliberately conservative about WHEN it fires: an attribute already "0",
 * or absent, is left exactly as it is. Absent is left alone because the new
 * paragraph then inherits precisely what its siblings inherit, which is the
 * right answer whenever a list takes its spacing from the style chain rather
 * than from its own `pPr`. The residual case this does not cover -- a list
 * whose FIRST bullet carries an explicit nonzero value while its others
 * carry none -- needs the full style chain, which neither the spike nor this
 * port reads.
 */
function zeroSpacingAttrIfNonzero(
  pPrXml: string | null,
  name: "before" | "after",
): { xml: string | null; changed: boolean; from: string | undefined } {
  if (pPrXml === null) return { xml: pPrXml, changed: false, from: undefined };
  const from = spacingAttr(pPrXml, name);
  if (from === undefined || /^0+$/.test(from)) return { xml: pPrXml, changed: false, from };
  const xml = pPrXml.replace(
    new RegExp(`(<w:spacing\\b[^>]*?\\s)w:${name}="[^"]*"`),
    `$1w:${name}="0"`,
  );
  return { xml, changed: xml !== pPrXml, from };
}

/**
 * Set (or add) `w:spacing/@w:after` on a `pPr` that is becoming the list's
 * new last item's donor. Three cases, cheapest first: the `pPr` already has
 * a `<w:spacing>` with its own `w:after` (replace the value); has a
 * `<w:spacing>` without one (add the attribute); has no `<w:spacing>` at all
 * (insert one at a SCHEMA-LEGAL position -- before `w:ind`, else before the
 * paragraph-mark `w:rPr`, else just inside the closing tag, which is where
 * ECMA-376's `CT_PPrBase` puts it).
 */
function withSpacingAfter(pPrXml: string | null, value: string): string | null {
  if (pPrXml === null) return pPrXml;
  if (/<w:spacing\b/.test(pPrXml)) {
    if (/<w:spacing\b[^>]*\bw:after="/.test(pPrXml)) {
      return pPrXml.replace(/(<w:spacing\b[^>]*\bw:after=")[^"]*(")/, `$1${value}$2`);
    }
    return pPrXml.replace(/<w:spacing\b/, `<w:spacing w:after="${value}"`);
  }
  if (/<w:ind\b/.test(pPrXml)) {
    return pPrXml.replace(/<w:ind\b/, `<w:spacing w:after="${value}"/><w:ind`);
  }
  if (/<w:rPr>/.test(pPrXml)) {
    return pPrXml.replace(/<w:rPr>/, `<w:spacing w:after="${value}"/><w:rPr>`);
  }
  return pPrXml.replace(/<\/w:pPr>$/, `<w:spacing w:after="${value}"/></w:pPr>`);
}

/**
 * Strip the two `w:pPr` children that must never be cloned. See this
 * module's header, point 2, for why these two and nothing else.
 *
 * An emptied `<w:pPr></w:pPr>` is legal but pointless, and is dropped so the
 * inserted paragraph does not carry a meaningless element.
 */
export function stripClonedPPr(pPrXml: string | null): {
  xml: string | null;
  stripped: string[];
} {
  if (pPrXml === null) return { xml: null, stripped: [] };
  const stripped: string[] = [];
  let out = pPrXml;

  const beforeSectPr = out;
  out = out.replace(/<w:sectPr[\s>][\s\S]*?<\/w:sectPr>/g, "").replace(/<w:sectPr[^>]*\/>/g, "");
  if (out !== beforeSectPr) stripped.push("w:sectPr");

  const beforePPrChange = out;
  out = out
    .replace(/<w:pPrChange[\s>][\s\S]*?<\/w:pPrChange>/g, "")
    .replace(/<w:pPrChange[^>]*\/>/g, "");
  if (out !== beforePPrChange) stripped.push("w:pPrChange");

  if (/^<w:pPr[^>]*>\s*<\/w:pPr>$/.test(out) || /^<w:pPr[^>]*\/>$/.test(out)) {
    return { xml: null, stripped };
  }
  return { xml: out, stripped };
}

/** One property the donor's cloned `pPr` was adjusted on, and why. */
export interface DonorAdjustment {
  property: string;
  from: string | undefined;
  to: string;
  reason: string;
}

/** An in-place edit to an EXISTING paragraph's `pPr`, with how to undo it. */
export interface AnchorPPrMutation {
  paragraphIndex: number;
  /** [start, end) of that paragraph's `<w:pPr>` in the pristine part. */
  start: number;
  end: number;
  /** The replacement bytes for that range. */
  xml: string;
  property: string;
  from: string | undefined;
  to: string;
  reason: string;
}

export interface InsertionDonor {
  /** The `pPr` the new paragraph will carry, already stripped and adjusted. */
  pPrXml: string | null;
  /** Which paragraph's shape it came from, in words, for a log or a report. */
  source: string;
  adjustments: DonorAdjustment[];
  /** The anchor was its list's last item, so the new paragraph becomes last. */
  anchorWasListLast: boolean;
}

/**
 * The maximal run of paragraphs, contiguous in document order, that share
 * the anchor's own `w:numId` -- the document's own idea of "this bullet
 * list", centred on the anchor rather than scanned from the top. Just
 * `[anchor]` when the anchor has no `w:numId`, or has one but no same-numId
 * neighbour.
 *
 * mc:Fallback paragraphs cannot appear here at all, because this walks the
 * COUNTED paragraphs only (docx-text.ts convention (d) keeps the VML twin of
 * a text box in a separate, unnumbered list). That matters more than it
 * looks: a text box writes its content twice, and the twin carries the same
 * `w:numId` at the very next indices, so a run computed over an unfiltered
 * parse would splice a list and its own twin together -- making the twin's
 * copy of the last bullet look like the list's last item, so
 * `anchorWasListLast` comes out FALSE for the real last bullet and the
 * symmetric fix below does precisely the opposite of its job.
 */
function listRun(
  paragraphs: readonly DocxWalkParagraph[],
  anchorIndex: number,
): DocxWalkParagraph[] {
  const anchor = paragraphs[anchorIndex];
  const numId = numIdOf(anchor);
  if (numId === null) return [anchor];
  let start = anchorIndex;
  let end = anchorIndex;
  while (start > 0 && numIdOf(paragraphs[start - 1]) === numId) start--;
  while (end < paragraphs.length - 1 && numIdOf(paragraphs[end + 1]) === numId) end++;
  return paragraphs.slice(start, end + 1);
}

/**
 * DONOR SELECTION -- deliberately a SEPARATE decision from anchor selection
 * (ticket 8d85c3d).
 *
 * The anchor says WHERE the new paragraph goes; that choice is made before
 * this function is called and this function never looks at why. This answers
 * a different question: whose `<w:pPr>` the new paragraph's formatting comes
 * FROM. It is tempting to let the anchor answer both, because cloning the
 * anchor's own `pPr` is the simplest thing that type-checks -- and it is
 * also wrong whenever the anchor sits at an EDGE of its list, which is not
 * rare: "add a bullet to this role" naturally anchors on the last one, and a
 * last item carrying a `w:sectPr` (common -- resumes built as one section
 * per job) forces the anchor one item earlier, which in a two-item list IS
 * the first item.
 *
 * Nicole's own report of the bug: a bullet inserted directly after bullet 1
 * inherited bullet 1's deliberate `w:spacing w:before` -- the gap she put
 * there to separate the job title from the bullet block -- so the new bullet
 * arrived with a gap above it in the middle of a list. Her rule, verbatim in
 * effect: always insert as a MIDDLE bullet and use middle-bullet formatting.
 *
 * RE-MERGING ANCHOR AND DONOR BACK INTO ONE DECISION SILENTLY REPRODUCES
 * THAT TICKET. Keep them apart.
 */
export function selectInsertionDonor(
  paragraphs: readonly DocxWalkParagraph[],
  anchorIndex: number,
): InsertionDonor {
  const anchor = paragraphs[anchorIndex];

  if (numIdOf(anchor) === null) {
    // Not a bulleted paragraph at all (an inserted skills line, a prose
    // paragraph): this ticket's edge-of-list mechanism does not apply, so
    // clone the anchor, which is what it looks like by definition.
    return {
      pPrXml: stripClonedPPr(anchor.pPrXml).xml,
      source: "non-list anchor",
      adjustments: [],
      anchorWasListLast: false,
    };
  }

  // The VISUAL list: the contiguous same-numId run. "First" and "last" mean
  // first and last of THIS, because that is what the reader sees and
  // therefore where an author puts the title-to-bullets and
  // bullets-to-next-heading separators.
  const run = listRun(paragraphs, anchorIndex);
  const trueFirst = run[0];
  const trueLast = run[run.length - 1];
  const anchorWasListLast = trueLast === anchor;

  // DONOR CANDIDATES ARE RESTRICTED TO THE ANCHOR'S OWN OUTLINE LEVEL --
  // a filter on the candidates rather than a split of the run itself, so
  // "is the anchor the list's last item" keeps its plain meaning and the
  // symmetric mutation below stays as narrow as it was. Only "whose shape do
  // we copy" is level-scoped, which is the question that was getting it
  // wrong.
  const level = ilvlOf(anchor);
  const sameLevel = run.filter((paragraph) => ilvlOf(paragraph) === level);
  const interior = sameLevel.filter(
    (paragraph) => paragraph !== trueFirst && paragraph !== trueLast,
  );

  let baseXml: string | null;
  let source: string;
  if (interior.length > 0) {
    // MODAL: the shape most of the list's INTERIOR bullets actually have.
    // Deliberately not "the adjacent interior item" -- modal is more robust
    // when interior bullets are not perfectly uniform (measured on a real
    // document: two distinct interior pPr shapes in one list and three in
    // another; modal still picks the majority). With exactly one interior
    // sibling it trivially returns that sibling's shape, which is also
    // correct.
    const shapeOf = (paragraph: DocxWalkParagraph): string =>
      stripClonedPPr(paragraph.pPrXml).xml ?? "";
    const counts = new Map<string, number>();
    for (const paragraph of interior) {
      const shape = shapeOf(paragraph);
      counts.set(shape, (counts.get(shape) ?? 0) + 1);
    }
    let bestShape = shapeOf(interior[0]);
    let bestCount = 0;
    for (const [shape, count] of counts) {
      if (count > bestCount) {
        bestCount = count;
        bestShape = shape;
      }
    }
    baseXml = bestShape === "" ? null : bestShape;
    source = `modal of ${interior.length} interior sibling(s)${
      level === null ? "" : ` at ilvl=${level}`
    }`;
  } else {
    // DEGENERATE: a one-bullet list (the anchor is simultaneously first and
    // last), a two-bullet list (no interior exists), or a longer run in
    // which the anchor is the only paragraph at its own ilvl that is not an
    // edge. All have the same base answer -- clone the anchor, because
    // nothing else is both the right level and a non-edge. The two-item form
    // is Nicole's named case and the measured cause of 8d85c3d.
    baseXml = stripClonedPPr(anchor.pPrXml).xml;
    source =
      run.length === 1
        ? "sole list member, no sibling to prefer"
        : run.length === 2
          ? "two-item list, no interior sibling to prefer"
          : `no interior sibling at the anchor's own ilvl=${level ?? "-"}, so only the anchor's own pPr keeps the level`;
  }

  const adjustments: DonorAdjustment[] = [];

  // The new paragraph is always spliced in strictly AFTER an existing one,
  // so it can never legitimately be FIRST: zero any first-only
  // spacing-before the base shape happens to carry, wherever that shape came
  // from. EXPLICIT ZERO, never deletion -- see zeroSpacingAttrIfNonzero.
  const zeroBefore = zeroSpacingAttrIfNonzero(baseXml, "before");
  let pPrXml = zeroBefore.xml;
  if (zeroBefore.changed) {
    adjustments.push({
      property: "w:spacing/@w:before",
      from: zeroBefore.from,
      to: "0",
      reason: "the new paragraph can never be the list's first item",
    });
  }

  if (anchorWasListLast) {
    // THE SYMMETRIC CASE. The new paragraph IS becoming the list's last
    // item, so it NEEDS the trailing separator the list's true last item
    // carried -- and an interior-modal base shape, or a degenerate base
    // shape that is not itself the true last, may not have one. The value
    // comes from the list's true last item, not from the base shape.
    const afterVal = spacingAttr(trueLast.pPrXml, "after");
    if (afterVal !== undefined && !/^0+$/.test(afterVal)) {
      const withAfter = withSpacingAfter(pPrXml, afterVal);
      if (withAfter !== pPrXml) {
        adjustments.push({
          property: "w:spacing/@w:after",
          from: spacingAttr(pPrXml, "after"),
          to: afterVal,
          reason: "the new paragraph becomes the list's last item and takes its trailing separator",
        });
      }
      pPrXml = withAfter;
    }
  } else {
    // Not becoming last -- the base shape should not carry a last-only
    // trailing gap either, on the same reasoning as spacing-before above.
    const zeroAfter = zeroSpacingAttrIfNonzero(pPrXml, "after");
    pPrXml = zeroAfter.xml;
    if (zeroAfter.changed) {
      adjustments.push({
        property: "w:spacing/@w:after",
        from: zeroAfter.from,
        to: "0",
        reason: "the new paragraph is not becoming the list's last item",
      });
    }
  }

  return { pPrXml, source, adjustments, anchorWasListLast };
}

/**
 * Which run's `w:rPr` should the inserted text wear?
 *
 * NOT THE FIRST ONE. A resume line like
 *     [bold accent "Tools:  "][plain "SQL, Python, Tableau"]
 * has a LABEL as its first run, and an inserted line inheriting from it
 * comes out looking like a label instead of like content. The anchor's
 * DOMINANT run -- the one covering the most characters -- is right far more
 * often, and the spike reported how often the two differ rather than
 * asserting it.
 *
 * A dominant run with no `w:rPr` of its own yields none, which is correct
 * rather than a gap: the new run then inherits from the paragraph style,
 * exactly as its sibling does.
 */
function dominantRunRPr(anchor: DocxWalkParagraph): {
  rPr: string | null;
  firstRunDiffers: boolean;
} {
  const chars = new Map<NonNullable<DocxWalkParagraph["pieces"][number]["run"]>, number>();
  let firstRun: NonNullable<DocxWalkParagraph["pieces"][number]["run"]> | null = null;
  for (const piece of anchor.pieces) {
    if (piece.kind !== "text" || piece.run === null) continue;
    if (firstRun === null) firstRun = piece.run;
    chars.set(piece.run, (chars.get(piece.run) ?? 0) + (piece.textEnd - piece.textStart));
  }
  if (firstRun === null) return { rPr: null, firstRunDiffers: false };
  let dominant = firstRun;
  for (const [run, count] of chars) {
    if (count > (chars.get(dominant) ?? 0)) dominant = run;
  }
  return {
    rPr: dominant.rPr,
    firstRunDiffers: (dominant.rPr ?? "") !== (firstRun.rPr ?? ""),
  };
}

/**
 * Build the `<w:p>` element to insert after `anchor`.
 *
 * `text` must already be sanitised by the caller (line breaks flattened,
 * control characters dropped) -- src/resumes/docx-edit.ts owns that, so the
 * two writers cannot disagree about what is safe to put in a `<w:t>`. It is
 * ESCAPED here, which is what keeps an `insertedText` that literally
 * contains `</w:t></w:p><w:p>` from becoming structure.
 */
export function buildInsertedParagraph(
  anchor: DocxWalkParagraph,
  text: string,
  donorPPrXml: string | null,
): { xml: string; inheritedDominantRunRPr: boolean } {
  const dominant = dominantRunRPr(anchor);
  const run = `<w:r>${dominant.rPr ?? ""}<w:t xml:space="preserve">${escapeXmlText(text)}</w:t></w:r>`;

  // Reuse the anchor's own `<w:p ...>` open tag verbatim where we can: it
  // carries `w:rsidR`/`w:rsidRDefault`, which are editing-session ids,
  // optional per schema and harmless to repeat. Writing them keeps the part
  // looking like the rest of the document rather than like a tool's output.
  const open =
    anchor.openTagRaw !== "" && !anchor.openTagRaw.endsWith("/>") ? anchor.openTagRaw : "<w:p>";

  return {
    xml: `${open}${donorPPrXml ?? ""}${run}</w:p>`,
    inheritedDominantRunRPr: dominant.firstRunDiffers,
  };
}

/** Everything the writer needs to splice one insertion in. */
export interface InsertionPlan {
  /** The complete `<w:p>` element. */
  xml: string;
  /** Byte offset to splice it at: just past the anchor's `</w:p>`. */
  at: number;
  /**
   * The ANCHOR's own `<w:pPr>` rewritten, when the anchor was its list's
   * last item and carried a now-stale trailing separator. Null otherwise.
   *
   * THE ONE EXCEPTION in this module to "never touch a paragraph that is not
   * the one being inserted", and it is narrow by construction: it replaces
   * exactly the anchor's `<w:pPr>` byte range and nothing else about it.
   * Without it the anchor's trailing gap stays attached to the anchor and
   * strands itself in the MIDDLE of the list instead of at the list's end
   * (measured live on a real document for ticket 8d85c3d).
   */
  anchorPPrMutation: AnchorPPrMutation | null;
  /** Where the cloned shape came from. */
  donorSource: string;
  donorAdjustments: DonorAdjustment[];
  /** The anchor's dominant run carried different formatting from its first. */
  inheritedDominantRunRPr: boolean;
}

/**
 * Plan one insertion against the PRISTINE walk.
 *
 * `paragraphs` must be the walk's COUNTED paragraphs (never the mc:Fallback
 * list) and `anchorIndex` an index into it; the caller has already resolved
 * and text-verified the anchor. Returns null only for an anchor this module
 * cannot build against -- today that is nothing, because the writer checks
 * `endsSection` itself in order to report it in its own refusal vocabulary.
 */
export function planInsertion(
  paragraphs: readonly DocxWalkParagraph[],
  anchorIndex: number,
  text: string,
): InsertionPlan {
  const anchor = paragraphs[anchorIndex];
  const donor = selectInsertionDonor(paragraphs, anchorIndex);
  const built = buildInsertedParagraph(anchor, text, donor.pPrXml);

  let anchorPPrMutation: AnchorPPrMutation | null = null;
  if (donor.anchorWasListLast && anchor.pPrXml !== null && anchor.pPrStart >= 0) {
    const neutralised = zeroSpacingAttrIfNonzero(anchor.pPrXml, "after");
    if (neutralised.changed && neutralised.xml !== null) {
      anchorPPrMutation = {
        paragraphIndex: anchor.paragraphIndex,
        start: anchor.pPrStart,
        end: anchor.pPrEnd,
        xml: neutralised.xml,
        property: "w:spacing/@w:after",
        from: neutralised.from,
        to: "0",
        reason:
          "the anchor was the list's last item and the new paragraph takes that place; its own trailing separator would otherwise strand its gap mid-list",
      };
    }
  }

  return {
    xml: built.xml,
    at: anchor.elementEnd,
    anchorPPrMutation,
    donorSource: donor.source,
    donorAdjustments: donor.adjustments,
    inheritedDominantRunRPr: built.inheritedDominantRunRPr,
  };
}
