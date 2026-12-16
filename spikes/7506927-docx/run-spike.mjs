import { mkdirSync, writeFileSync } from "node:fs";
import { readDocx, writeDocx } from "./docx-io.mjs";
import { applyEdits, extractParagraphs, runStats } from "./engine.mjs";
import { EDITS } from "./edits.mjs";
import { bodyLines, tableCellLines, textBoxes } from "./layout.mjs";
import { changedParts, readBack, xmlWellFormed, zipIntegrity } from "./validate.mjs";

mkdirSync("out", { recursive: true });
const lines = [];
const say = (s = "") => {
  lines.push(s);
  console.log(s);
};

const policy = process.argv.includes("--refuse-on-mixed")
  ? "refuse-on-mixed"
  : process.argv.includes("--trim-affixes")
    ? "trim-affixes"
    : "first-run";
// --unscoped drops the { part, index } paragraph handle from every edit, so
// the engine has to fall back to "find this text anywhere in the document".
// That is the mode that silently rewrote an unapproved heading in fixture 4.
const unscoped = process.argv.includes("--unscoped");
const tag = unscoped ? "unscoped" : policy;
say(`# Spike 7506927 results -- formattingPolicy=${policy}, addressing=${unscoped ? "text-match only" : "paragraph-scoped"}`);
say(`# generated ${new Date().toISOString()}`);

const totals = { paras: 0, multiRun: 0, multiRPr: 0, midWord: 0, hyper: 0 };

for (const [fixture, edits] of Object.entries(EDITS)) {
  const src = `fixtures/${fixture}`;
  const dst = `out/${fixture.replace(/\.docx$/, `.${tag}.docx`)}`;
  say(`\n${"=".repeat(78)}\n## ${fixture}\n${"=".repeat(78)}`);

  const pkg = readDocx(src);

  // --- run-splitting census -------------------------------------------
  const stats = runStats(pkg);
  const multi = stats.filter((s) => s.runs > 1);
  const mixed = stats.filter((s) => s.distinctRPr > 1);
  const midWord = stats.filter((s) => s.midWordSplits > 0);
  const hyper = stats.filter((s) => s.hyperlinkRuns > 0);
  totals.paras += stats.length;
  totals.multiRun += multi.length;
  totals.multiRPr += mixed.length;
  totals.midWord += midWord.length;
  totals.hyper += hyper.length;
  say(`\n### run-splitting census (logical paragraphs, mc:Fallback excluded)`);
  say(`  paragraphs with text .............. ${stats.length}`);
  say(`  split across >1 run ............... ${multi.length} (${pct(multi.length, stats.length)})`);
  say(`  spanning >1 distinct w:rPr ........ ${mixed.length} (${pct(mixed.length, stats.length)})`);
  say(`  with a mid-word run boundary ...... ${midWord.length}`);
  say(`  containing a <w:hyperlink> run .... ${hyper.length}`);
  say(`  max runs in one paragraph ......... ${Math.max(...stats.map((s) => s.runs))}`);
  const containers = {};
  for (const s of stats) containers[s.container] = (containers[s.container] ?? 0) + 1;
  say(`  containers ........................ ${JSON.stringify(containers)}`);

  const extracted = extractParagraphs(pkg);
  const rawParas = runStatsIncludingFallback(src);
  say(`  paragraphs the AI would be shown .. ${extracted.length}`);
  say(`  paragraphs a naive walk would show  ${rawParas} (duplicate text-box copies: ${rawParas - extracted.length})`);

  // --- layout headroom BEFORE ------------------------------------------
  const boxesBefore = textBoxes(pkg);
  const cellsBefore = tableCellLines(pkg);
  const bodyBefore = bodyLines(pkg, 468);

  // --- apply -------------------------------------------------------------
  const effective = unscoped ? edits.map(({ at, ...rest }) => rest) : edits;
  const report = applyEdits(pkg, effective, { formattingPolicy: policy });
  say(`\n### edits`);
  report.edits.forEach((e, i) => {
    const spec = edits[i];
    say(`  [${i + 1}] ${e.status.toUpperCase()}  (${spec.why})`);
    say(`      find    ${JSON.stringify(trunc(e.find))}`);
    say(`      replace ${JSON.stringify(trunc(e.replace ?? ""))}`);
    say(
      `      sites=${e.sites} (fallback copies=${e.inFallbackCopies}) containers=${JSON.stringify(e.containers)} runsSpanned=${e.runsSpanned} distinctRPrSpanned=${e.distinctRPrSpanned} midWordBoundaries=${e.midWordBoundaries} intoHyperlink=${e.intoHyperlink}`,
    );
    if (e.refusal) say(`      REFUSED: ${e.refusal}`);
    for (const n of e.notes ?? []) say(`      note: ${n}`);
  });
  for (const w of report.warnings) say(`  warning: ${w}`);

  writeDocx(pkg, dst);
  say(`\n  wrote ${dst}`);

  // --- layout headroom AFTER --------------------------------------------
  const after = readDocx(dst);
  const boxesAfter = textBoxes(after);
  const cellsAfter = tableCellLines(after);
  const bodyAfter = bodyLines(after, 468);
  if (boxesBefore.length) {
    say(`\n### fixed-size containers (estimated, see layout.mjs honesty note)`);
    boxesBefore.forEach((b, i) => {
      const a = boxesAfter[i];
      say(
        `  text box ${i + 1}: autoFit=${b.autoFit} box=${b.innerWidthPt}x${b.innerHeightPt}pt  est height ${b.estHeightPt}pt -> ${a.estHeightPt}pt  (headroom ${round(b.innerHeightPt - a.estHeightPt)}pt) ${a.estHeightPt > b.innerHeightPt && !b.autoFit ? "*** OVERFLOWS A FIXED-HEIGHT BOX: content clipped, no error ***" : ""}`,
      );
    });
  }
  if (cellsBefore.length) {
    say(`\n### table cells (fixed width, grow vertically)`);
    cellsBefore.forEach((c, i) => {
      const a = cellsAfter[i];
      say(
        `  cell ${i + 1} (${c.widthPt}pt wide, ${c.paragraphs} paras): ${c.estLines} -> ${a.estLines} estimated lines${c.estLines !== a.estLines ? "  <-- grew" : ""}`,
      );
    });
  }
  say(`\n### flowing body text: ${bodyBefore} -> ${bodyAfter} estimated lines`);

  // --- failure-mode validation ------------------------------------------
  say(`\n### is the output file openable, and is the text there?`);
  say(`  zip integrity ..................... ${zipIntegrity(dst)}`);
  const wf = xmlWellFormed(dst);
  say(`  every XML part well formed ........ ${wf}`);
  const rb = await readBack(dst);
  const applied = report.edits.filter((e) => e.status === "applied");
  const newPresent = applied.every((e) => rb.text.includes(e.replace));
  // "old wording gone" is checked per TARGETED PARAGRAPH, not document-wide:
  // the same phrase can legitimately appear elsewhere (fixture 4's job title
  // is also in a heading), and a document-wide check reads that as a failure.
  const afterParas = extractParagraphs(after).map((p) => p.text);
  const afterIndexed = extractParagraphs(after);
  const oldGone = applied.every((e, i) => {
    const target = effective[i]?.at;
    if (!target) return !rb.text.includes(e.find);
    const beforeP = extracted.find((p) => p.part === target.part && p.index === target.index);
    const afterP = afterIndexed.find((p) => p.part === target.part && p.index === target.index);
    if (!beforeP || !afterP) return false;
    return afterP.text === beforeP.text.replace(e.find, e.replace);
  });
  say(`  independent reader (mammoth) ...... ${rb.messages.length ? rb.messages.join("; ") : "no warnings"}`);
  say(`  all new wording present ........... ${newPresent}`);
  say(`  targeted paragraphs fully swapped . ${oldGone}`);
  say(`  paragraph count unchanged ......... ${afterParas.length === extracted.length}`);
  say(`  extracted chars ................... ${(await readBack(src)).text.length} -> ${rb.text.length}`);
  say(`  parts changed on disk ............. ${JSON.stringify(changedParts(src, dst))}`);
}

say(`\n${"=".repeat(78)}\n## TOTALS ACROSS ALL FIVE FIXTURES\n${"=".repeat(78)}`);
say(`  paragraphs with text ............... ${totals.paras}`);
say(`  split across >1 run ................ ${totals.multiRun} (${pct(totals.multiRun, totals.paras)})`);
say(`  spanning >1 distinct w:rPr ......... ${totals.multiRPr} (${pct(totals.multiRPr, totals.paras)})`);
say(`  with a mid-word run boundary ....... ${totals.midWord}`);
say(`  containing a hyperlink run ......... ${totals.hyper}`);

writeFileSync(`out/results-${tag}.txt`, `${lines.join("\n")}\n`);

function pct(a, b) {
  return `${Math.round((a / b) * 100)}%`;
}
function trunc(s) {
  return s.length > 72 ? `${s.slice(0, 69)}...` : s;
}
function round(n) {
  return Math.round(n * 10) / 10;
}
function runStatsIncludingFallback(path) {
  const pkg = readDocx(path);
  return runStatsRaw(pkg);
}
function runStatsRaw(pkg) {
  // Count every paragraph with text, fallback copies included -- i.e. what a
  // naive "walk all w:t" extraction would hand the model.
  const { parseParagraphs } = require0();
  const { partAsString, textCarryingParts } = require1();
  let n = 0;
  for (const part of textCarryingParts(pkg))
    for (const p of parseParagraphs(partAsString(pkg, part))) if (p.text.trim()) n++;
  return n;
}
function require0() {
  return model;
}
function require1() {
  return io;
}
import * as model from "./ooxml-model.mjs";
import * as io from "./docx-io.mjs";
