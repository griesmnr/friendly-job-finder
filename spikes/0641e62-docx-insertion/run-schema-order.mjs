import { readdirSync } from "node:fs";
import { readDocx, partAsString, textCarryingParts } from "./docx-io.mjs";
import { checkPartOrder } from "./schema-order.mjs";

const dir = process.argv[2] ?? "fixtures";
let bad = 0;
for (const f of readdirSync(dir).filter((n) => n.endsWith(".docx")).sort()) {
  const pkg = readDocx(`${dir}/${f}`);
  const names = [...textCarryingParts(pkg), "word/styles.xml", "word/numbering.xml"].filter((n) => pkg.files[n]);
  const rows = [];
  for (const part of names) {
    const res = checkPartOrder(partAsString(pkg, part));
    for (const p of [...res.pPr.problems, ...res.rPr.problems]) {
      rows.push(`    ${part}  ${p.tag} @${p.at}: ${p.offender}   [${p.children}]`);
    }
    rows.push(`    (${part}: ${res.pPr.checked} w:pPr, ${res.rPr.checked} w:rPr checked)`);
  }
  const problems = rows.filter((r) => !r.includes("checked)")).length;
  if (problems) bad++;
  console.log(`${f}: ${problems === 0 ? "child order OK" : `${problems} ORDER PROBLEM(S)`}`);
  for (const r of rows) console.log(r);
}
console.log(`\n${bad} file(s) with child-order problems`);
