// Data-handling check: every visible string in every .docx this spike
// produced, scanned for things that must never be committed. This is a
// positive check, not an assertion -- see out/data-scan.txt.
import { readdirSync } from "node:fs";
import { readDocx, partAsString, textCarryingParts } from "./docx-io.mjs";
import { parseParagraphs } from "./ooxml-model.mjs";

const PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/g, "API-key-shaped token"],
  [/\b(AKIA|ASIA)[0-9A-Z]{8,}/g, "AWS access key id"],
  [/postgres(ql)?:\/\//gi, "database connection string"],
  [/\b[\w.+-]+@(?!example\.com)(?!example\.org)[\w-]+\.[a-z]{2,}\b/gi, "email address outside example.com"],
  [/\b\(?555\)?[\s-]?01\d\d\b/g, "FICTION phone (expected, listed for the audit)"],
  [/\b\(?\d{3}\)?[\s-]?\d{3}[\s-]?\d{4}\b/g, "phone-shaped number"],
  [/\b\d{3}-\d{2}-\d{4}\b/g, "SSN-shaped number"],
  [/griesmeyer/gi, "the owner's own name/domain"],
];

let findings = 0;
for (const dir of ["fixtures", "out"]) {
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".docx")).sort()) {
    const pkg = readDocx(`${dir}/${f}`);
    let text = "";
    for (const part of textCarryingParts(pkg))
      for (const p of parseParagraphs(partAsString(pkg, part))) text += p.text + "\n";
    for (const [re, label] of PATTERNS) {
      const hits = [...new Set(text.match(re) ?? [])];
      if (!hits.length) continue;
      const benign = label.startsWith("FICTION") || (label.includes("phone-shaped") && hits.every((h) => /555[\s-]?01/.test(h)));
      if (!benign) findings++;
      console.log(`${benign ? "ok  " : "FLAG"} ${dir}/${f}: ${label}: ${hits.join(", ")}`);
    }
  }
}
console.log(`\n${findings} finding(s) requiring attention`);
