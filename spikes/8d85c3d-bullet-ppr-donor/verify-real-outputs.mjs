// Post-fix spot check on the regenerated staged outputs: for every
// ADDED-BY-TEST paragraph, print its own pPr spacing attributes and whether
// its immediate PRECEDING sibling (same numId) still carries a stale
// spacing-after. Structure only -- the marker text is synthetic
// (ADDED-BY-TEST), never real content.
import { readDocx, partAsString, textCarryingParts } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";

function attr(xml, tag, name) {
  if (!xml) return undefined;
  return new RegExp(`<w:${tag}\\b[^>]*\\bw:${name}="([^"]*)"`).exec(xml)?.[1];
}

function check(path) {
  console.log(`\n=== ${path.split("/").pop()} ===`);
  const pkg = readDocx(path);
  for (const part of textCarryingParts(pkg)) {
    const paras = parseParagraphs(partAsString(pkg, part)).filter((p) => !p.inFallback);
    paras.forEach((para, i) => {
      if (!para.text.startsWith("ADDED-BY-TEST")) return;
      const prev = paras[i - 1];
      console.log(`  ${part} p${para.index}: before=${attr(para.pPrXml, "spacing", "before") ?? "-"} after=${attr(para.pPrXml, "spacing", "after") ?? "-"}`);
      if (prev) {
        console.log(`    preceding sibling p${prev.index}: before=${attr(prev.pPrXml, "spacing", "before") ?? "-"} after=${attr(prev.pPrXml, "spacing", "after") ?? "-"}`);
      }
    });
  }
}

for (const p of process.argv.slice(2)) check(p);
