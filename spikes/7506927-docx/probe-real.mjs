import { readDocx, partAsString, textCarryingParts } from "./docx-io.mjs";
import { parseParagraphs } from "./ooxml-model.mjs";
import { readdirSync } from "node:fs";
const dir = process.argv[2];
for (const f of readdirSync(dir).filter((f) => f.endsWith(".docx")).sort()) {
  const pkg = readDocx(`${dir}/${f}`);
  for (const part of textCarryingParts(pkg)) {
    const paras = parseParagraphs(partAsString(pkg, part));
    const withText = paras.filter((p) => p.text.length);
    if (!withText.length) continue;
    console.log(`\n## ${f} :: ${part}  (${paras.length} paras)`);
    for (const p of withText) {
      console.log(
        `  [${p.container}${p.inFallback ? " FALLBACK" : ""}] runs=${p.runs.length} pieces=${p.pieces.length} :: ${JSON.stringify(p.text.slice(0, 90))}`,
      );
    }
  }
}
