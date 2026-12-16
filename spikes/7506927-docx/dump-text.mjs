// Dumps every visible string in the committed fixtures, so a reviewer can
// audit in one place that the fixtures contain only invented data.
import { writeFileSync, readdirSync } from "node:fs";
import { readDocx, partAsString, textCarryingParts } from "./docx-io.mjs";
import { parseParagraphs } from "./ooxml-model.mjs";
const lines = ["# Every visible string in the committed fixtures (audit list).",
  "# All names, employers, schools, emails and phone numbers are INVENTED.",
  "# Emails use example.com (RFC 2606 reserved); phones use the 555-01xx",
  "# range reserved for fiction. No real resume and nothing from the",
  "# jobsearch database was read, copied or derived from."];
for (const f of readdirSync("fixtures").sort()) {
  lines.push("", `## ${f}`);
  const pkg = readDocx(`fixtures/${f}`);
  for (const part of textCarryingParts(pkg))
    for (const p of parseParagraphs(partAsString(pkg, part)))
      if (p.text.trim()) lines.push(`  [${p.container}] ${p.text}`);
}
writeFileSync("out/fixture-text-audit.txt", `${lines.join("\n")}\n`);
console.log(lines.join("\n"));
