// Paragraph dump for any directory of .docx files: {part, paragraphIndex},
// container, numbering, style and visible text. This is both the data audit
// (every visible string in one place) and how the insertion anchors in
// insertions.mjs were chosen -- by index, never by matching text.
import { readdirSync } from "node:fs";
import { readDocx, partAsString, textCarryingParts } from "./docx-io.mjs";
import { parseParagraphs } from "./ooxml-model.mjs";

const dir = process.argv[2] ?? "fixtures";
for (const f of readdirSync(dir).filter((n) => n.endsWith(".docx")).sort()) {
  console.log(`\n=== ${f} ===`);
  const pkg = readDocx(`${dir}/${f}`);
  for (const part of textCarryingParts(pkg)) {
    for (const para of parseParagraphs(partAsString(pkg, part))) {
      const numId = /<w:numId w:val="(\d+)"/.exec(para.pPrXml ?? "")?.[1] ?? "-";
      const ilvl = /<w:ilvl w:val="(\d+)"/.exec(para.pPrXml ?? "")?.[1] ?? "-";
      const style = /<w:pStyle w:val="([^"]+)"/.exec(para.pPrXml ?? "")?.[1] ?? "-";
      const flags = [para.hasSectPr ? "SECTPR" : null].filter(Boolean).join(",");
      console.log(
        `${part} p${String(para.index).padStart(2)} ${para.container.padEnd(13)} style=${style.padEnd(13)} numId=${numId} ilvl=${ilvl} ${flags.padEnd(7)} ${JSON.stringify(para.text)}`,
      );
    }
  }
}
