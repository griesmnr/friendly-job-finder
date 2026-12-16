// Which font family and size does the TEXT in each document actually use, and
// is that face embedded in the package? Determines whether the measured
// line-breaker has real metrics to work with or is back to guessing.
// Emits counts only -- no text.
import { readDocx, partAsString, textCarryingParts } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";
import { styleTable, fontLibrary } from "./linewrap.mjs";

for (const path of process.argv.slice(2)) {
  const pkg = readDocx(path);
  const st = styleTable(pkg);
  const lib = fontLibrary(pkg);
  console.log(`\n### ${path.split("/").pop()}`);
  console.log(`  docDefaults: sz=${st.defaults.sz} (absent-in-file=${st.defaults.szWasAbsent}) font=${st.defaults.font} before=${st.defaults.before} after=${st.defaults.after} line=${st.defaults.line}/${st.defaults.lineRule}`);
  console.log(`  embedded faces: ${[...lib.keys()].join(", ")}`);
  const tally = new Map();
  let chars = 0, charsWithMetrics = 0;
  for (const part of textCarryingParts(pkg)) {
    for (const p of parseParagraphs(partAsString(pkg, part))) {
      if (p.inFallback) continue;
      const styleId = /<w:pStyle w:val="([^"]+)"\/>/.exec(p.pPrXml ?? "")?.[1] ?? null;
      for (const pc of p.pieces) {
        if (pc.kind !== "text") continue;
        const len = pc.textEnd - pc.textStart;
        if (!len) continue;
        const rPr = pc.run?.rPr ?? "";
        const fam = /<w:rFonts[^>]*w:ascii="([^"]*)"/.exec(rPr)?.[1] ?? `(style:${styleId ?? "Normal"})`;
        const sz = /<w:sz w:val="(\d+)"\/>/.exec(rPr)?.[1] ?? "(inherit)";
        const key = `${fam} @${sz}`;
        tally.set(key, (tally.get(key) ?? 0) + len);
        chars += len;
        const explicit = /<w:rFonts[^>]*w:ascii="([^"]*)"/.exec(rPr)?.[1];
        const famForLookup = (explicit ?? st.defaults.font ?? "").toLowerCase();
        if (lib.has(`${famForLookup}|regular`)) charsWithMetrics += len;
      }
    }
  }
  for (const [k, v] of [...tally].sort((a, b) => b[1] - a[1]))
    console.log(`    ${String(v).padStart(5)} chars  ${k}`);
  console.log(`  TOTAL ${chars} chars; ${charsWithMetrics} (${Math.round((charsWithMetrics / chars) * 100)}%) in a face embedded in this package`);
}
