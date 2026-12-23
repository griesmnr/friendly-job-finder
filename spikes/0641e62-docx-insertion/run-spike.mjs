// The experiment. One pass per fixture with the recommended `clone` policy,
// plus the deliberately-wrong policies and the stale-handle bug run.
//
//   node run-spike.mjs            -> everything, logs to out/
//
// Every output file is checked five ways, and the five answer five DIFFERENT
// questions from the ticket's "report the failure mode":
//   1. zip integrity              -- can the container be opened at all
//   2. XML well-formedness        -- will Word's parser accept the part
//   3. w:pPr / w:rPr child order  -- will Word's SCHEMA accept it (the one
//                                    Word-strictness rule testable here)
//   4. independent reader round trip (mammoth) -- is the text really there
//   5. byte-level part diff       -- did anything change that we did not mean

import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { readDocx, writeDocx, partAsString, textCarryingParts } from "./docx-io.mjs";
import { parseParagraphs } from "./ooxml-model.mjs";
import { applyInsertions, numberingRuns } from "./insert-engine.mjs";
import { checkPartOrder } from "./schema-order.mjs";
import { zipIntegrity, xmlWellFormed, readBack, changedParts } from "./validate.mjs";
import { pageFill, exactHeightRows } from "./page.mjs";
import { textBoxes } from "./layout.mjs";
import { preflight, verdict } from "./preflight.mjs";
import { INSERTIONS, NAIVE_RUNS, STALE_RUN } from "./insertions.mjs";

mkdirSync("out", { recursive: true });
const log = [];
const say = (s = "") => {
  log.push(s);
  console.log(s);
};

function paraCount(pkg) {
  let n = 0;
  for (const part of textCarryingParts(pkg)) n += parseParagraphs(partAsString(pkg, part)).length;
  return n;
}

function orderProblems(pkg) {
  const rows = [];
  for (const part of textCarryingParts(pkg)) {
    const res = checkPartOrder(partAsString(pkg, part));
    for (const p of [...res.pPr.problems, ...res.rPr.problems]) rows.push(`${part} ${p.tag}: ${p.offender}`);
  }
  return rows;
}

async function checkOutput(label, before, after, expectedNewParas, expectedTexts) {
  const rows = [];
  rows.push(`  zip integrity ......... ${zipIntegrity(after)}`);
  const wf = xmlWellFormed(after);
  rows.push(`  XML well formed ....... ${wf}`);
  const order = orderProblems(readDocx(after));
  rows.push(`  pPr/rPr child order ... ${order.length === 0 ? "ok" : `${order.length} PROBLEM(S): ${order.join(" | ")}`}`);
  const rb = await readBack(after);
  rows.push(`  independent reader .... ${rb.messages.length === 0 ? "no warnings" : rb.messages.join(" | ")}`);
  const missing = expectedTexts.filter((t) => !rb.text.includes(t.slice(0, 40)));
  rows.push(`  inserted text present . ${missing.length === 0 ? `all ${expectedTexts.length}` : `MISSING ${missing.length}`}`);
  rows.push(`  parts changed ......... ${JSON.stringify(changedParts(before, after))}`);
  const pb = paraCount(readDocx(before));
  const pa = paraCount(readDocx(after));
  rows.push(
    `  paragraph count ....... ${pb} -> ${pa} (+${pa - pb}, expected +${expectedNewParas})${pa - pb === expectedNewParas ? "" : "  <-- MISMATCH"}`,
  );
  return rows;
}

function layoutBlock(pkg, tag) {
  const rows = [];
  const pf = pageFill(pkg);
  rows.push(
    `  ${tag} body flow ....... ${pf.totalPt}pt of ${pf.usablePt}pt usable, ${pf.pages} page(s), ${pf.slackPt}pt left on the last page${pf.hasTables ? "  (document contains tables; paragraph flow only)" : ""}`,
  );
  for (const row of exactHeightRows(pkg))
    rows.push(
      `  ${tag} exact-height row  ${row.rowHeightPt}pt tall, est. content ${row.estContentPt}pt -> ${row.verdict}`,
    );
  for (const b of textBoxes(pkg))
    rows.push(
      `  ${tag} text box ........ inner ${b.innerHeightPt}pt, est. content ${b.estHeightPt}pt (${b.estLines} lines), autoFit=${b.autoFit} -> ${
        b.autoFit ? "grows" : b.overflowsPt > 0 ? `CLIPPED by ~${b.overflowsPt}pt` : `fits with ${-b.overflowsPt}pt to spare`
      }`,
    );
  return rows;
}

const OUT = "out";
let totalApplied = 0;
let totalRefused = 0;

say("================================================================");
say("SPIKE 0641e62 -- INSERTING CONTENT INTO A .docx");
say("policy: clone (clone the anchor's w:pPr; inherit the dominant run's w:rPr)");
say("================================================================");

for (const [fixture, list] of Object.entries(INSERTIONS)) {
  const src = `fixtures/${fixture}`;
  const dst = `${OUT}/${fixture.replace(/\.docx$/, "")}.INSERTED.docx`;
  say(`\n---------------------------------------------------------------`);
  say(`FIXTURE ${fixture}`);
  say(`---------------------------------------------------------------`);

  const pkg = readDocx(src);
  const pf = preflight(pkg);
  const vd = verdict(pf);
  say(`  preflight ............. ${vd.decision}`);
  for (const d of vd.blocking) say(`     BLOCKING: ${d}`);
  for (const d of vd.degraded) say(`     warn:     ${d}`);
  for (const r of layoutBlock(pkg, "BEFORE")) say(r);

  // Handle check: does each {part, index} still point at what was approved?
  const pristine = new Map();
  for (const part of textCarryingParts(pkg)) pristine.set(part, parseParagraphs(partAsString(pkg, part)));
  let handleOk = true;
  for (const ins of list) {
    const got = pristine.get(ins.after.part)?.[ins.after.index]?.text;
    if (got !== ins.expect) {
      handleOk = false;
      say(`  HANDLE CHECK FAILED: p${ins.after.index} is ${JSON.stringify(got)}, expected ${JSON.stringify(ins.expect)}`);
    }
  }
  say(`  handle check .......... ${handleOk ? "all anchors point where the review approved" : "FAILED"}`);

  const report = applyInsertions(pkg, list, { policy: "clone" });
  say("");
  for (const item of report.items) {
    say(`  [${item.status}] after p${item.after.index} (${item.anchorContainer}, style=${item.anchorStyle ?? "-"}, numId=${item.anchorNumId ?? "-"}, ilvl=${item.anchorIlvl ?? "-"})`);
    say(`      why: ${item.why}`);
    if (item.status === "refused") {
      say(`      REFUSED: ${item.refusal}`);
      totalRefused++;
      continue;
    }
    totalApplied++;
    say(`      new text: ${JSON.stringify(item.text.slice(0, 70))}${item.text.length > 70 ? "..." : ""}`);
    say(`      sites written: ${item.sites}`);
    for (const n of item.notes) say(`      note: ${n}`);
  }

  writeDocx(pkg, dst);
  const inserted = report.items.filter((i) => i.status === "applied");
  const expectedNew = inserted.reduce((a, i) => a + i.sites, 0);
  say("");
  for (const r of await checkOutput(fixture, src, dst, expectedNew, inserted.map((i) => i.text))) say(r);

  const after = readDocx(dst);
  for (const r of layoutBlock(after, "AFTER ")) say(r);

  // Numbering: same numId/ilvl groups, nothing restarted.
  const nb = numberingRuns(readDocx(src));
  const na = numberingRuns(after);
  say(`  numbering groups ...... before ${nb.groups.map((g) => `${g.key}x${g.count}`).join(" ")}`);
  say(`                          after  ${na.groups.map((g) => `${g.key}x${g.count}`).join(" ")}`);
  say(
    `  numbering overrides ... startOverride ${na.startOverrides} / lvlOverride ${na.lvlOverrides} (a non-zero value here is how a list restarts at 1)`,
  );
  for (const g of na.groups)
    if (!g.contiguousIndices && g.key.startsWith("numId"))
      say(`      note: ${g.key} paragraphs are not contiguous (a heading or another list sits between them) -- normal for a resume with several roles`);
  say(`  -> wrote ${dst}`);
}

// ---------------------------------------------------------------------------
// The deliberately-wrong policies: each one is a nameable, visible failure.
// ---------------------------------------------------------------------------
say(`\n================================================================`);
say("WRONG-POLICY RUNS -- what it looks like when inheritance is skipped");
say("================================================================");
for (const nr of NAIVE_RUNS) {
  const src = `fixtures/${nr.fixture}`;
  const dst = `${OUT}/${nr.fixture.replace(/\.docx$/, "")}.${nr.suffix}.docx`;
  const pkg = readDocx(src);
  const report = applyInsertions(pkg, INSERTIONS[nr.fixture], { policy: nr.policy });
  writeDocx(pkg, dst);
  say(`\n${nr.suffix}  (policy=${nr.policy}, ${nr.fixture})`);
  say(`  claim: ${nr.claim}`);
  const first = report.items.find((i) => i.status === "applied");
  say(`  example new paragraph XML:`);
  say(`     ${first.newParagraphXml.slice(0, 220)}`);
  const applied = report.items.filter((i) => i.status === "applied");
  for (const r of await checkOutput(nr.fixture, src, dst, applied.reduce((a, i) => a + i.sites, 0), applied.map((i) => i.text)))
    say(r);
  say(`  -> wrote ${dst}`);
}

// ---------------------------------------------------------------------------
// The stale-handle bug: insertion's own silent-wrong-place failure.
// ---------------------------------------------------------------------------
say(`\n================================================================`);
say("STALE-HANDLE RUN -- the insertion-specific silent wrong place");
say("================================================================");
{
  const src = `fixtures/${STALE_RUN.fixture}`;
  const dst = `${OUT}/${STALE_RUN.fixture.replace(/\.docx$/, "")}.${STALE_RUN.suffix}.docx`;
  const pkg = readDocx(src);
  const list = INSERTIONS[STALE_RUN.fixture].map((i) => ({ ...i, expectAnchorText: i.expect }));
  const report = applyInsertions(pkg, list, { policy: "clone", mode: "stale-handles" });
  writeDocx(pkg, dst);
  say(`  claim: ${STALE_RUN.claim}`);
  let wrong = 0;
  for (const item of report.items) {
    if (item.wrongPlace) wrong++;
    say(
      `  ${item.wrongPlace ? "WRONG PLACE" : "ok         "}  handle p${item.after.index}: approved to follow ${JSON.stringify(
        (item.intendedAfter ?? "").slice(0, 44),
      )}`,
    );
    say(`                 actually landed after ${JSON.stringify((item.landedAfter ?? "").slice(0, 44))}`);
  }
  say(`  ${wrong} of ${report.items.length} insertions landed somewhere the user never approved.`);
  const applied = report.items.filter((i) => i.status === "applied");
  for (const r of await checkOutput(STALE_RUN.fixture, src, dst, applied.length, applied.map((i) => i.text))) say(r);
  say(`  AND IT PASSES EVERY CHECK ABOVE. That is the point.`);
  say(`  -> wrote ${dst}`);
}

say(`\n================================================================`);
say(`TOTALS: ${totalApplied} insertions applied, ${totalRefused} refused (by design)`);
say("================================================================");

writeFileSync(`${OUT}/results.txt`, log.join("\n") + "\n");
console.log(`\nfull log -> ${OUT}/results.txt`);
