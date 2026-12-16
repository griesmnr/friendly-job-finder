// Run-splitting census over GENUINE Word-produced .docx files.
//
// WHY THIS EXISTS: the census in run-spike.mjs measures the five fixtures,
// and the fixtures' splits were put there ON PURPOSE -- so that percentage
// says nothing about real resumes. This script measures documents actually
// written by Word, which were inspected but never committed to this repo.
//
// CORPUS: the .docx test fixtures published inside the `mammoth` npm package
// (BSD-2-Clause), re-obtainable with:
//     npm pack mammoth@1.13.1 && tar xzf mammoth-1.13.1.tgz
//     node census-real-word.mjs package/test/test-data
// They are NOT resumes -- they are one- and two-sentence probes -- so the
// sample is real but tiny and unrepresentative in content. Treat it as
// evidence about the MECHANISM, not about frequency in resumes.
import { readdirSync } from "node:fs";
import { readDocx } from "./docx-io.mjs";
import { runStats } from "./engine.mjs";

const dir = process.argv[2];
const all = [];
for (const f of readdirSync(dir).filter((f) => f.endsWith(".docx")).sort()) {
  let rows;
  try {
    rows = runStats(readDocx(`${dir}/${f}`));
  } catch (e) {
    console.log(`  ${f}: UNREADABLE (${e.message})`);
    continue;
  }
  for (const r of rows) all.push({ file: f, ...r });
}
const nonTrivial = all.filter((r) => r.chars >= 5);
const multi = nonTrivial.filter((r) => r.runs > 1);
const mixed = nonTrivial.filter((r) => r.distinctRPr > 1);
console.log(`corpus: ${dir}`);
console.log(`paragraphs with >=5 chars .......... ${nonTrivial.length}`);
console.log(`  split across >1 run .............. ${multi.length} (${Math.round((multi.length / nonTrivial.length) * 100)}%)`);
console.log(`  spanning >1 distinct w:rPr ....... ${mixed.length} (${Math.round((mixed.length / nonTrivial.length) * 100)}%)`);
console.log(`  with a mid-word run boundary ..... ${nonTrivial.filter((r) => r.midWordSplits > 0).length}`);
console.log("");
for (const r of multi)
  console.log(
    `  ${r.file} [${r.container}] runs=${r.runs} distinctRPr=${r.distinctRPr} :: ${JSON.stringify(r.text)}`,
  );
