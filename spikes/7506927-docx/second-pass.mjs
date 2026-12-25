// Can an already-tailored file be tailored AGAIN? The epic lists "coming
// back later to tweak a tailored resume" as an edge case to defer, but the
// "try a tighter version" recovery path in step 8 re-runs edits, so a second
// pass over our own output is on the happy path, not an edge case.
import { readDocx, writeDocx } from "./docx-io.mjs";
import { applyEdits, extractParagraphs } from "./engine.mjs";
import { xmlWellFormed, zipIntegrity, changedParts, readBack } from "./validate.mjs";
import { writeFileSync } from "node:fs";

const src = "out/1-plain-single-column.trim-affixes.docx";
const pkg = readDocx(src);
const before = extractParagraphs(pkg);
const target = before.find((p) => p.text.startsWith("Supply-chain operations analyst"));

const report = applyEdits(
  pkg,
  [
    {
      // "try a tighter version": same sentence, shorter wording.
      at: { part: target.part, index: target.index },
      find: target.text,
      replace:
        "Supply-chain operations analyst, nine years in regional freight scheduling and network design at Vantrell Freight.",
    },
  ],
  { formattingPolicy: "trim-affixes" },
);
const dst = "out/1-plain-single-column.second-pass.docx";
writeDocx(pkg, dst);
const after = extractParagraphs(readDocx(dst));
const rb = await readBack(dst);
const lines = [
  "# Second pass: re-editing a file this engine already produced",
  `  source ............................ ${src}`,
  `  edit status ....................... ${report.edits[0].status}`,
  `  runs spanned ...................... ${report.edits[0].runsSpanned}`,
  `  distinct rPr spanned .............. ${report.edits[0].distinctRPrSpanned}`,
  `  zip integrity ..................... ${zipIntegrity(dst)}`,
  `  every XML part well formed ........ ${xmlWellFormed(dst)}`,
  `  parts changed vs first pass ....... ${JSON.stringify(changedParts(src, dst))}`,
  `  paragraph count ................... ${before.length} -> ${after.length}`,
  `  independent reader warnings ....... ${rb.messages.length ? rb.messages.join("; ") : "none"}`,
  `  resulting paragraph ............... ${JSON.stringify(after[target.index].text)}`,
  "",
  "  NOTE: the first pass emptied the runs it superseded, leaving <w:t/> in",
  "  place. Those empty runs accumulate across passes. They are harmless to",
  "  Word but they are debris, and a tailoring flow that can be re-run needs",
  "  either a cleanup step or a policy of always re-editing the ORIGINAL file",
  "  from a stored edit list rather than the previous output. The latter is",
  "  simpler and is what the engine ticket should specify.",
];
console.log(lines.join("\n"));
writeFileSync("out/second-pass.txt", `${lines.join("\n")}\n`);
