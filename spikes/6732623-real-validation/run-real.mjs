// Ticket 6732623: run spike 1's substitution prototype and spike 2's insertion
// prototype against documents they did not design.
//
// NOTHING IN THIS FILE PRINTS DOCUMENT TEXT. Anchors are reported as
// {part, paragraphIndex} with a character count and a SHA-256 prefix. The only
// strings echoed are the synthetic ADDED-BY-TEST / REWRITTEN-BY-TEST ones this
// run generated. That is deliberate and there is no flag to change it.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { readDocx, writeDocx, partAsString, textCarryingParts } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { applyEdits } from "../0641e62-docx-insertion/substitute-engine.mjs";
import { applyInsertions, numberingRuns } from "../0641e62-docx-insertion/insert-engine.mjs";
import { zipIntegrity, xmlWellFormed, readBack, changedParts } from "../0641e62-docx-insertion/validate.mjs";
import { checkPartOrder } from "../0641e62-docx-insertion/schema-order.mjs";
import { sections, fingerprint } from "./survey.mjs";
import { documentFlow } from "./flow.mjs";
import { advanceCensus } from "./calibrate.mjs";
import { buildPlan } from "./edit-plan.mjs";

const OUT = "/workspace/docx-samples/real-validation";
mkdirSync(OUT, { recursive: true });

const CALIBRATED_EM = 0.45;

function flowOf(pkg) {
  const secs = sections(pkg);
  const geo = secs[0];
  const adv = advanceCensus(pkg);
  const fbEm = adv.coverage >= 50 ? adv.measuredAvgEm : CALIBRATED_EM;
  return {
    adv, geo,
    flow: documentFlow(pkg, {
      usableHeightPt: geo.usableHeightPt, columnWidthPt: geo.usableWidthPt,
      fallbackEm: fbEm, sectionList: secs,
    }),
  };
}

function paraCount(pkg) {
  let n = 0;
  for (const part of textCarryingParts(pkg)) n += parseParagraphs(partAsString(pkg, part)).length;
  return n;
}

async function validate(label, originalPath, editedPath, expectStrings) {
  const zip = zipIntegrity(editedPath);
  const xml = xmlWellFormed(editedPath);
  const rb = await readBack(editedPath);
  const changed = changedParts(originalPath, editedPath);
  const pkg = readDocx(editedPath);
  const order = [];
  for (const part of textCarryingParts(pkg)) {
    const problems = checkPartOrder(partAsString(pkg, part));
    if (problems.length) order.push(`${part}: ${problems.length} problem(s): ${JSON.stringify(problems.slice(0, 3))}`);
  }
  const missing = expectStrings.filter((s) => !rb.text.includes(s));
  return {
    label, zip, xmlWellFormed: xml === "ok" ? "ok" : xml,
    mammothMessages: rb.messages, changedParts: changed,
    schemaOrder: order.length ? order : "ok",
    expectedStringsPresent: `${expectStrings.length - missing.length}/${expectStrings.length}`,
    missingCount: missing.length,
  };
}

const docs = process.argv.slice(2);
for (const path of docs) {
  const name = path.split("/").pop().replace(/\.docx$/, "");
  console.log(`\n${"#".repeat(78)}\n# ${name}\n${"#".repeat(78)}`);
  const originalCopy = `${OUT}/${name}.ORIGINAL.docx`;
  copyFileSync(path, originalCopy);

  const base = readDocx(path);
  const before = flowOf(base);
  const baseParas = paraCount(base);
  console.log(`BEFORE: ${baseParas} paragraphs across text-carrying parts; measured body flow ${before.flow.totalPt}pt / ${before.geo.usableHeightPt}pt usable = ${before.flow.pages} page(s), ${before.flow.slackOnLastPagePt}pt slack on the last page`);
  console.log(`        metric coverage ${before.adv.coverage}% (${before.adv.coverage >= 50 ? "real metrics" : `NO real metrics -- assumed ${CALIBRATED_EM} em`})`);

  const plan = buildPlan(base);
  console.log(`\nPLAN (blind, rules A and B -- see edit-plan.mjs):`);
  console.log(`  rule A candidates (numbered paragraphs >= 60 chars): ${plan.subCandidates}; taking ${plan.substitutions.length}`);
  for (const s of plan.substitutions)
    console.log(`    SUB  p${String(s.at.index).padStart(3)} [${s.container}] ${s.originalChars} chars over ${s.runs} run(s) / ${s.distinctRPr} distinct w:rPr -> ${s.replace.length} chars (+${Math.round(((s.replace.length / s.originalChars) - 1) * 100)}%)  fp=${fingerprint(s.find)}`);
  console.log(`  rule B lists (consecutive paragraphs sharing a numId, >=2 items): ${plan.lists}; taking ${plan.insertions.length}`);
  for (const i of plan.insertions)
    console.log(`    INS  after p${String(i.after.index).padStart(3)} [${i.anchorContainer}] numId=${i.listNumId} listSize=${i.listSize} medianChars=${i.medianChars} newChars=${i.text.length}${i.anchorHasSectPr ? "   <-- ANCHOR CARRIES w:sectPr" : ""}`);

  // ---- 1. SUBSTITUTIONS ALONE (spike 1's prototype) -------------------------
  {
    const pkg = readDocx(path);
    const rep = applyEdits(pkg, plan.substitutions, { formattingPolicy: "first-run" });
    const out = `${OUT}/${name}.SUBSTITUTED.docx`;
    writeDocx(pkg, out);
    console.log(`\n-- 1. SUBSTITUTION ONLY (spike 7506927 engine, policy first-run) --`);
    for (const e of rep.edits)
      console.log(`   ${e.status.padEnd(10)} sites=${e.sites} containers=${JSON.stringify(e.containers ?? [])} runsSpanned=${e.runsSpanned ?? "-"} distinctRPrSpanned=${e.distinctRPrSpanned ?? "-"} midWordBoundaries=${e.midWordBoundaries ?? "-"} intoHyperlink=${e.intoHyperlink ?? "-"}${e.notes?.length ? ` notes=${JSON.stringify(e.notes)}` : ""}`);
    if (rep.warnings.length) console.log(`   warnings: ${JSON.stringify(rep.warnings)}`);
    const after = flowOf(readDocx(out));
    console.log(`   paragraph count ${baseParas} -> ${paraCount(readDocx(out))} (must be unchanged)`);
    console.log(`   measured flow ${before.flow.totalPt}pt -> ${after.flow.totalPt}pt (${after.flow.pages} page(s))`);
    console.log(`   ${JSON.stringify(await validate("SUBSTITUTED", originalCopy, out, plan.substitutions.map((s) => s.replace.slice(0, 40))), null, 0)}`);
  }

  // ---- 2. INSERTIONS ALONE (spike 2's prototype, rule B anchors) ------------
  let acceptedInsertions = [];
  {
    const pkg = readDocx(path);
    const rep = applyInsertions(pkg, plan.insertions, { policy: "clone", mode: "batch" });
    const out = `${OUT}/${name}.INSERTED-ruleB.docx`;
    writeDocx(pkg, out);
    console.log(`\n-- 2. INSERTION ONLY, RULE B ANCHORS (spike 0641e62 engine, policy clone) --`);
    for (const it of rep.items)
      console.log(`   ${it.status.padEnd(9)} after p${String(it.after.index).padStart(3)} [${it.anchorContainer ?? "-"}] style=${it.anchorStyle ?? "-"} numId=${it.anchorNumId ?? "-"} ilvl=${it.anchorIlvl ?? "-"} sites=${it.sites ?? "-"}${it.refusal ? `\n              REFUSED: ${it.refusal}` : ""}${it.notes?.length ? `\n              notes: ${JSON.stringify(it.notes)}` : ""}`);
    const applied = rep.items.filter((i) => i.status === "applied");
    const refused = rep.items.filter((i) => i.status === "refused");
    console.log(`   applied ${applied.length} / refused ${refused.length} / missing ${rep.items.filter((i) => i.status === "anchor-missing").length}`);
    const outPkg = readDocx(out);
    console.log(`   paragraph count ${baseParas} -> ${paraCount(outPkg)} (expected +${applied.reduce((a, i) => a + (i.sites ?? 1), 0)})`);
    const after = flowOf(outPkg);
    console.log(`   measured flow ${before.flow.totalPt}pt -> ${after.flow.totalPt}pt = ${after.flow.pages} page(s) (was ${before.flow.pages}), slack ${after.flow.slackOnLastPagePt}pt`);
    const nr = numberingRuns(outPkg);
    console.log(`   numbering: startOverrides=${nr.startOverrides} lvlOverrides=${nr.lvlOverrides} groups=${nr.groups.map((g) => `${g.key}:${g.count}${g.contiguousIndices ? "" : "(non-contiguous)"}`).join(" ")}`);
    console.log(`   ${JSON.stringify(await validate("INSERTED-ruleB", originalCopy, out, applied.map((i) => i.text.slice(0, 40))), null, 0)}`);

    // RULE B': retry the refusals one paragraph earlier.
    const retries = rep.items
      .filter((i) => i.status === "refused")
      .map((i) => plan.insertions.find((p) => p.after.index === i.after.index))
      .filter(Boolean)
      .map((p) => ({ after: p.fallbackAfter, text: p.text, why: `${p.why} [rule B' retry one item earlier]` }));
    acceptedInsertions = [...applied.map((i) => ({ after: i.after, text: i.text, why: i.why })), ...retries];
    if (retries.length) {
      const pkg2 = readDocx(path);
      const rep2 = applyInsertions(pkg2, acceptedInsertions, { policy: "clone", mode: "batch" });
      const out2 = `${OUT}/${name}.INSERTED-ruleB-prime.docx`;
      writeDocx(pkg2, out2);
      console.log(`\n-- 2b. RULE B' -- the ${retries.length} refused anchor(s) retried one item earlier --`);
      for (const it of rep2.items)
        console.log(`   ${it.status.padEnd(9)} after p${String(it.after.index).padStart(3)} style=${it.anchorStyle ?? "-"} numId=${it.anchorNumId ?? "-"}${it.refusal ? ` REFUSED: ${it.refusal}` : ""}`);
      const a2 = rep2.items.filter((i) => i.status === "applied");
      const outPkg2 = readDocx(out2);
      const after2 = flowOf(outPkg2);
      console.log(`   applied ${a2.length}/${rep2.items.length}; paragraphs ${baseParas} -> ${paraCount(outPkg2)}`);
      console.log(`   measured flow ${before.flow.totalPt}pt -> ${after2.flow.totalPt}pt = ${after2.flow.pages} page(s) (was ${before.flow.pages}), slack ${after2.flow.slackOnLastPagePt}pt`);
      const nr2 = numberingRuns(outPkg2);
      console.log(`   numbering: startOverrides=${nr2.startOverrides} lvlOverrides=${nr2.lvlOverrides}`);
      console.log(`   ${JSON.stringify(await validate("INSERTED-ruleB-prime", originalCopy, out2, a2.map((i) => i.text.slice(0, 40))), null, 0)}`);
      acceptedInsertions = a2.filter((i) => i.status === "applied").map((i) => ({ after: i.after, text: i.text, why: i.why }));
    }
  }

  // ---- 3. COMBINED, CORRECT ORDER: substitutions first, then insertions -----
  {
    const pkg = readDocx(path);
    const sub = applyEdits(pkg, plan.substitutions, { formattingPolicy: "first-run" });
    const ins = applyInsertions(pkg, acceptedInsertions, { policy: "clone", mode: "batch" });
    const out = `${OUT}/${name}.COMBINED.docx`;
    writeDocx(pkg, out);
    const outPkg = readDocx(out);
    const after = flowOf(outPkg);
    console.log(`\n-- 3. COMBINED, CORRECT ORDER (all substitutions, then all insertions) --`);
    console.log(`   substitutions applied ${sub.edits.filter((e) => e.status === "applied").length}/${sub.edits.length}; insertions applied ${ins.items.filter((i) => i.status === "applied").length}/${ins.items.length}`);
    console.log(`   paragraphs ${baseParas} -> ${paraCount(outPkg)}`);
    console.log(`   measured flow ${before.flow.totalPt}pt -> ${after.flow.totalPt}pt = ${after.flow.pages} page(s) (was ${before.flow.pages}), slack ${after.flow.slackOnLastPagePt}pt`);
    const expect = [...plan.substitutions.map((s) => s.replace.slice(0, 40)), ...acceptedInsertions.map((i) => i.text.slice(0, 40))];
    console.log(`   ${JSON.stringify(await validate("COMBINED", originalCopy, out, expect), null, 0)}`);

    // Did every substitution land on the paragraph it was addressed to?
    const pristine = parseParagraphs(partAsString(base, "word/document.xml"));
    const edited = parseParagraphs(partAsString(outPkg, "word/document.xml"));
    let wrongPlace = 0;
    for (const s of plan.substitutions) {
      const hit = edited.filter((p) => p.text.startsWith("REWRITTEN-BY-TEST:"));
      if (!hit.some((p) => p.text === s.replace)) wrongPlace++;
    }
    console.log(`   substitutions whose text is absent from the edited part: ${wrongPlace}`);
    const rewritten = edited.filter((p) => p.text.startsWith("REWRITTEN-BY-TEST:")).map((p) => p.index);
    const addedIdx = edited.filter((p) => p.text.startsWith("ADDED-BY-TEST:")).map((p) => p.index);
    console.log(`   rewritten paragraphs now at indices ${JSON.stringify(rewritten)} (addressed ${JSON.stringify(plan.substitutions.map((s) => s.at.index))})`);
    console.log(`   added paragraphs now at indices ${JSON.stringify(addedIdx)} (anchored after ${JSON.stringify(acceptedInsertions.map((i) => i.after.index))})`);
  }

  // ---- 4. NEGATIVE CONTROL: stale handles, on a REAL document ---------------
  if (acceptedInsertions.length >= 2) {
    const pkg = readDocx(path);
    const rep = applyInsertions(pkg, acceptedInsertions, { policy: "clone", mode: "stale-handles" });
    const out = `${OUT}/${name}.BUG-stale-handles.docx`;
    writeDocx(pkg, out);
    const intended = new Map(acceptedInsertions.map((i) => [i.text, i.after.index]));
    const pristine = parseParagraphs(partAsString(base, "word/document.xml"));
    let misplaced = 0;
    for (const it of rep.items) {
      const want = intended.get(it.text);
      const wantFp = want !== undefined ? fingerprint(pristine[want]?.text ?? "") : "";
      const gotFp = fingerprint(it.landedAfter ?? "");
      if (wantFp !== gotFp) misplaced++;
    }
    console.log(`\n-- 4. NEGATIVE CONTROL: stale handles on a REAL document --`);
    console.log(`   insertions: ${rep.items.length}; landed after a paragraph OTHER than the approved anchor: ${misplaced}`);
    console.log(`   ${JSON.stringify(await validate("BUG-stale-handles", originalCopy, out, acceptedInsertions.map((i) => i.text.slice(0, 40))), null, 0)}`);
  }

  // ---- 5. NEGATIVE CONTROL: wrong order (insertions before substitutions) ---
  if (acceptedInsertions.length && plan.substitutions.length) {
    const pkg = readDocx(path);
    applyInsertions(pkg, acceptedInsertions, { policy: "clone", mode: "batch" });
    const sub = applyEdits(pkg, plan.substitutions, { formattingPolicy: "first-run" });
    const out = `${OUT}/${name}.BUG-wrong-order.docx`;
    writeDocx(pkg, out);
    const edited = parseParagraphs(partAsString(readDocx(out), "word/document.xml"));
    const pristine = parseParagraphs(partAsString(base, "word/document.xml"));
    let wrong = 0, notFound = 0;
    for (const s of plan.substitutions) {
      const p = edited[s.at.index];
      if (!p) { notFound++; continue; }
      if (p.text !== s.replace) wrong++;
    }
    console.log(`\n-- 5. NEGATIVE CONTROL: wrong order (insertions FIRST, then substitutions) --`);
    console.log(`   substitution statuses: ${JSON.stringify(sub.edits.map((e) => e.status))}`);
    console.log(`   of ${plan.substitutions.length} substitutions, ${wrong} no longer sit at the index they were addressed to`);
    console.log(`   NOTE: spike 1's engine addresses by {part,index} AND matches the find-text inside that paragraph, so a shifted index makes it report "not-found" rather than rewriting the wrong paragraph. The silent-wrong-edit shape is the INSERTION ordering bug (control 4), not this one.`);
    console.log(`   ${JSON.stringify(await validate("BUG-wrong-order", originalCopy, out, []), null, 0)}`);
  }
}
