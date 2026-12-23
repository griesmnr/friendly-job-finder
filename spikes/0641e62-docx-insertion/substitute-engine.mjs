// LIFTED VERBATIM FROM SPIKE 7506927 (spikes/7506927-docx/engine.mjs).
// Unmodified. It is here only so this spike can test what happens when
// SUBSTITUTIONS AND INSERTIONS ARE APPLIED TO THE SAME DOCUMENT IN ONE PASS,
// which is what a real tailoring run does and which neither spike tested
// alone. See extras.mjs, section 6.
//
// Prototype in-place .docx text substitution for spike 7506927.
//
// THIS IS NOT THE PRODUCT ENGINE. It is the smallest thing that can answer
// "is this possible, and what does it cost". It is deliberately conservative:
// it refuses rather than guesses, and every refusal is reported.
//
// The approach: byte-level splice into word/document.xml. Every byte we do
// not deliberately change is written back identically, and every other part
// of the package (styles, theme, numbering, settings, rels, images) is
// copied through untouched. No XML is reserialized anywhere.

import { parseParagraphs, encodeXml } from "./ooxml-model.mjs";
import { partAsString, setPart, textCarryingParts } from "./docx-io.mjs";

/**
 * The text we would hand to the AI, and the handle we would get back.
 * mc:Fallback paragraphs are EXCLUDED here -- they are a verbatim duplicate
 * of the mc:Choice copy of the same text box, and including them would
 * both duplicate content in the prompt and let the reviewer approve the
 * same sentence twice.
 */
export function extractParagraphs(pkg) {
  const out = [];
  for (const part of textCarryingParts(pkg)) {
    const xml = partAsString(pkg, part);
    for (const para of parseParagraphs(xml)) {
      if (para.inFallback) continue;
      if (!para.text.trim()) continue;
      out.push({ part, index: para.index, container: para.container, text: para.text });
    }
  }
  return out;
}

/** Per-paragraph run-splitting statistics, for the frequency question. */
export function runStats(pkg) {
  const rows = [];
  for (const part of textCarryingParts(pkg)) {
    for (const para of parseParagraphs(partAsString(pkg, part))) {
      if (para.inFallback || !para.text.trim()) continue;
      const textRuns = para.runs.filter((r) => r.pieceCount > 0);
      const distinct = new Set(textRuns.map((r) => r.rPr ?? ""));
      rows.push({
        part,
        container: para.container,
        chars: para.text.length,
        runs: textRuns.length,
        distinctRPr: distinct.size,
        hyperlinkRuns: textRuns.filter((r) => r.inHyperlink).length,
        midWordSplits: countMidWordSplits(para),
        text: para.text,
      });
    }
  }
  return rows;
}

/** How many run boundaries fall inside a word (not at whitespace). */
function countMidWordSplits(para) {
  let n = 0;
  for (const piece of para.pieces) {
    const at = piece.textEnd;
    if (at <= 0 || at >= para.text.length) continue;
    if (/\w/.test(para.text[at - 1]) && /\w/.test(para.text[at])) n++;
  }
  return n;
}

/**
 * Apply `edits` ({ find, replace }) to every text-carrying part.
 *
 * Returns a report. `applied` counts PLACES changed, which is deliberately
 * higher than edits.length for text-box content, because the same sentence
 * physically exists twice (mc:Choice and mc:Fallback) and both copies must
 * move together or the document disagrees with itself.
 */
export function applyEdits(pkg, edits, { formattingPolicy = "first-run" } = {}) {
  const report = { edits: [], warnings: [] };

  for (const edit of edits) {
    // ADDRESSING. `edit.at` ({part, index}) scopes the edit to ONE paragraph,
    // which is what the real engine must do: the handle comes back from the
    // review UI alongside the approved wording. Without it, the engine falls
    // back to "find this text anywhere", which is how fixture 4 silently
    // rewrote a job heading nobody had approved. The paragraph index is
    // stable across a pass only because no edit ever adds or removes a
    // paragraph -- that is a hard constraint on the engine, not an accident.
    const sites = [];
    const scoped = Boolean(edit.at);
    for (const part of textCarryingParts(pkg)) {
      const xml = partAsString(pkg, part);
      for (const para of parseParagraphs(xml)) {
        if (scoped && !(part === edit.at.part && para.index === edit.at.index)) continue;
        const at = para.text.indexOf(edit.find);
        if (at === -1) continue;
        if (para.text.indexOf(edit.find, at + 1) !== -1) {
          report.warnings.push(
            `ambiguous: "${short(edit.find)}" occurs more than once in one paragraph (${part} p${para.index})`,
          );
        }
        sites.push({ part, para, at });
      }
    }
    if (scoped && sites.length === 1 && sites[0].para.container === "txbx") {
      // The mc:Fallback twin of the same text box carries a verbatim copy of
      // this paragraph. Word 2010+ renders the mc:Choice branch, but the
      // Fallback copy is what older Word and several third-party readers
      // (and some ATS text extractors) read, so both must move together.
      // Production should pair Choice/Fallback by mc:AlternateContent
      // ordinal; matching on identical text is adequate for the spike.
      const want = sites[0].para.text;
      for (const part of textCarryingParts(pkg)) {
        for (const para of parseParagraphs(partAsString(pkg, part))) {
          if (para.container !== "txbx-fallback" || para.text !== want) continue;
          const at = para.text.indexOf(edit.find);
          if (at !== -1) sites.push({ part, para, at });
        }
      }
    }
    if (sites.length === 0) {
      report.edits.push({ find: edit.find, status: "not-found", sites: 0 });
      continue;
    }

    const diag = {
      find: edit.find,
      replace: edit.replace,
      sites: sites.length,
      inFallbackCopies: sites.filter((s) => s.para.inFallback).length,
      containers: [...new Set(sites.map((s) => s.para.container))],
      runsSpanned: 0,
      distinctRPrSpanned: 0,
      midWordBoundaries: 0,
      intoHyperlink: false,
      status: "applied",
      notes: [],
    };

    // Group by part so offsets stay valid: collect all splices for a part,
    // then apply them right-to-left.
    const byPart = new Map();
    let refused = false;
    for (const site of sites) {
      const narrowed = formattingPolicy === "trim-affixes" ? trimAffixes(edit.find, edit.replace) : { find: edit.find, replace: edit.replace, offset: 0 };
      const plan = planSplice(
        site.para,
        site.at + narrowed.offset,
        narrowed.find,
        narrowed.replace,
        formattingPolicy,
      );
      diag.runsSpanned = Math.max(diag.runsSpanned, plan.runsSpanned);
      diag.distinctRPrSpanned = Math.max(diag.distinctRPrSpanned, plan.distinctRPr);
      diag.midWordBoundaries = Math.max(diag.midWordBoundaries, plan.midWordBoundaries);
      diag.intoHyperlink ||= plan.intoHyperlink;
      for (const n of plan.notes) if (!diag.notes.includes(n)) diag.notes.push(n);
      if (plan.refuse) {
        refused = true;
        diag.status = "refused";
        diag.refusal = plan.refuse;
        break;
      }
      if (!byPart.has(site.part)) byPart.set(site.part, []);
      byPart.get(site.part).push(...plan.splices);
    }

    if (!refused) {
      for (const [part, splices] of byPart) {
        let xml = partAsString(pkg, part);
        splices.sort((a, b) => b.start - a.start);
        for (const s of splices) xml = xml.slice(0, s.start) + s.text + xml.slice(s.end);
        setPart(pkg, part, xml);
      }
    }
    report.edits.push(diag);
  }
  return report;
}

/**
 * Work out the byte splices for one occurrence.
 *
 * FORMATTING POLICY. When the matched span crosses runs whose w:rPr differs,
 * there is no correct answer -- the new wording is not the old wording, so
 * "which character was bold" does not carry over. "first-run" puts the whole
 * replacement in the first spanned run's formatting and empties the rest.
 * That is lossy by construction: a bold "18%" inside the sentence comes back
 * unbold. The alternative is to refuse and send the paragraph to the user,
 * which is what `formattingPolicy: "refuse-on-mixed"` does.
 */
function planSplice(para, at, find, replace, formattingPolicy) {
  const start = at;
  const end = at + find.length;
  const notes = [];
  const overlapping = para.pieces.filter((pc) => pc.textEnd > start && pc.textStart < end);

  const atom = overlapping.find((pc) => pc.kind === "atom");
  if (atom) {
    return {
      refuse: `matched span crosses a <${atom.name}/> (tab or line break); splicing would destroy the layout character`,
      splices: [],
      runsSpanned: 0,
      distinctRPr: 0,
      midWordBoundaries: 0,
      intoHyperlink: false,
      notes,
    };
  }

  const runs = [...new Set(overlapping.map((pc) => pc.run))];
  const distinct = new Set(runs.map((r) => r.rPr ?? ""));
  const intoHyperlink = runs.some((r) => r.inHyperlink);

  let midWordBoundaries = 0;
  for (const pc of overlapping) {
    const b = pc.textEnd;
    if (b <= start || b >= end) continue;
    if (/\w/.test(para.text[b - 1]) && /\w/.test(para.text[b])) midWordBoundaries++;
  }

  if (distinct.size > 1) {
    notes.push(
      `replacement spans ${runs.length} runs with ${distinct.size} distinct w:rPr -- intra-sentence formatting (bold/italic/underline/link) inside the replaced span is LOST`,
    );
    if (formattingPolicy === "refuse-on-mixed") {
      return {
        refuse: `matched span crosses ${distinct.size} differently formatted runs`,
        splices: [],
        runsSpanned: runs.length,
        distinctRPr: distinct.size,
        midWordBoundaries,
        intoHyperlink,
        notes,
      };
    }
  }
  if (intoHyperlink) {
    notes.push(
      "matched span includes a run inside <w:hyperlink>; replacement text written there inherits the hyperlink",
    );
  }

  const splices = [];
  overlapping.forEach((pc, i) => {
    const prefix = para.text.slice(pc.textStart, Math.max(pc.textStart, start));
    const suffix = para.text.slice(Math.min(pc.textEnd, end), pc.textEnd);
    const body = i === 0 ? prefix + replace + (overlapping.length === 1 ? suffix : "") : i === overlapping.length - 1 ? suffix : "";
    splices.push({
      start: pc.tagStart,
      end: pc.empty ? pc.xmlEnd : pc.xmlEnd + "</w:t>".length,
      text: body === "" ? "<w:t/>" : `<w:t xml:space="preserve">${encodeXml(body)}</w:t>`,
    });
  });

  return {
    splices,
    runsSpanned: runs.length,
    distinctRPr: distinct.size,
    midWordBoundaries,
    intoHyperlink,
    notes,
  };
}

/**
 * Narrow the replaced span to the part that actually CHANGED.
 *
 * A tailoring edit rarely rewrites a whole sentence -- it usually inserts a
 * clause or swaps a verb. Trimming the shared prefix and suffix (backed off
 * to a word boundary) means the splice touches fewer runs, which is the
 * difference between "the bold 18% in the middle survives" and "it does not".
 * This is the single highest-leverage thing the real engine can do.
 */
export function trimAffixes(find, replace) {
  let pre = 0;
  while (pre < find.length && pre < replace.length && find[pre] === replace[pre]) pre++;
  // back off to a word boundary so we never splice inside a word
  while (pre > 0 && !/\s/.test(find[pre - 1])) pre--;

  let suf = 0;
  while (
    suf < find.length - pre &&
    suf < replace.length - pre &&
    find[find.length - 1 - suf] === replace[replace.length - 1 - suf]
  )
    suf++;
  while (suf > 0 && !/\s/.test(find[find.length - suf])) suf--;

  return {
    find: find.slice(pre, find.length - suf),
    replace: replace.slice(pre, replace.length - suf),
    offset: pre,
  };
}

function short(s) {
  return s.length > 48 ? `${s.slice(0, 45)}...` : s;
}
