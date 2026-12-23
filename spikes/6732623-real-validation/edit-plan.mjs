// BLIND EDIT SELECTION.
//
// This is the methodological point of ticket 6732623. Spikes 1 and 2 authored
// the fixtures AND chose the edits applied to them, so "16 of 17 applied
// cleanly" was marking its own homework: an author about to add a bullet to a
// section builds a section that can take one.
//
// The documents here were not authored by this project (and friend-1 was not
// authored by anyone who knows it exists), so that half of the circularity is
// gone. This file removes the other half: the anchors are chosen by a
// STRUCTURAL RULE applied to the document, stated before the document is
// looked at, with no human in the loop picking a paragraph that has room.
//
// RULE A -- SUBSTITUTIONS. Every non-mc:Fallback paragraph of word/document.xml
//   that carries a w:numPr and has >= 60 characters; first four in document
//   order; replace the WHOLE paragraph text with synthetic prose 15% longer.
//   Whole-paragraph is deliberately the worst case: it spans every run
//   boundary the paragraph has.
//
// RULE B -- INSERTIONS. Partition those paragraphs into maximal runs of
//   consecutive paragraphs sharing a w:numId -- i.e. the document's own
//   bullet lists. For each list with >= 2 items, in document order (first six
//   lists), insert ONE new item after the LAST item. "Append a bullet to this
//   role" is the single most common tailoring edit, so the last item is the
//   anchor a product would actually pick. Length = the median length of that
//   list's existing items, so the added line is typical of the document rather
//   than a stress test.
//
// RULE B' -- where rule B's anchor is REFUSED by the engine, retry once on the
//   item before it. Both outcomes are reported; the retry is not allowed to
//   hide the refusal.
//
// The synthetic text is marked ADDED-BY-TEST / REWRITTEN-BY-TEST so that when
// Nicole opens the file in Word there is no way to confuse generated text with
// her own, and so that this text is trivially greppable if one of these files
// is ever mistaken for a source document.
import { partAsString } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";

const FILLER = (
  "coordinated the quarterly reporting cycle and published the summary the " +
  "team now reviews each month, reducing the time spent reconciling figures " +
  "by hand and giving the group a single agreed source for the numbers it " +
  "reports upward, which shortened the review meeting and removed a recurring " +
  "source of disagreement between the two reporting lines involved in it"
).split(/\s+/);

/** Deterministic neutral text of approximately `targetChars` characters. */
export function syntheticText(prefix, targetChars, seed = 0) {
  let out = prefix;
  let i = seed % FILLER.length;
  while (out.length < targetChars) {
    out += (out === prefix ? " " : " ") + FILLER[i % FILLER.length];
    i++;
  }
  if (!/[.]$/.test(out)) out += ".";
  return out;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
}

export function buildPlan(pkg, { part = "word/document.xml", maxSubs = 4, maxLists = 6 } = {}) {
  const paras = parseParagraphs(partAsString(pkg, part)).filter((p) => !p.inFallback);
  const numOf = (p) => /<w:numId w:val="(\d+)"\/>/.exec(p.pPrXml ?? "")?.[1] ?? null;

  // RULE A
  const subCandidates = paras.filter((p) => numOf(p) && p.text.length >= 60);
  const substitutions = subCandidates.slice(0, maxSubs).map((p, i) => ({
    at: { part, index: p.index },
    find: p.text,
    replace: syntheticText("REWRITTEN-BY-TEST:", Math.round(p.text.length * 1.15), i * 7),
    rule: "A",
    originalChars: p.text.length,
    runs: p.runs.filter((r) => r.pieceCount > 0).length,
    distinctRPr: new Set(p.runs.filter((r) => r.pieceCount > 0).map((r) => r.rPr ?? "")).size,
    container: p.container,
  }));

  // RULE B: maximal consecutive-index runs sharing a numId.
  const lists = [];
  let cur = null;
  for (const p of paras) {
    const id = numOf(p);
    if (id && cur && cur.numId === id && p.index === cur.items[cur.items.length - 1].index + 1) cur.items.push(p);
    else {
      if (cur && cur.items.length >= 2) lists.push(cur);
      cur = id ? { numId: id, items: [p] } : null;
    }
  }
  if (cur && cur.items.length >= 2) lists.push(cur);

  const insertions = lists.slice(0, maxLists).map((l, i) => {
    const last = l.items[l.items.length - 1];
    const prev = l.items[l.items.length - 2];
    const target = median(l.items.map((p) => p.text.length));
    return {
      after: { part, index: last.index },
      fallbackAfter: { part, index: prev.index },
      text: syntheticText("ADDED-BY-TEST:", target, i * 11 + 3),
      why: `rule B: append one item to list numId=${l.numId} (${l.items.length} items, median ${target} chars)`,
      rule: "B",
      listNumId: l.numId,
      listSize: l.items.length,
      medianChars: target,
      anchorHasSectPr: Boolean(last.hasSectPr),
      anchorContainer: last.container,
    };
  });

  return { substitutions, insertions, lists: lists.length, subCandidates: subCandidates.length };
}
