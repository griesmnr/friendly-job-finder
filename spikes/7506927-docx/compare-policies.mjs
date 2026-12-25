// Side-by-side cost of the three formatting policies, over all 13 edits.
import { writeFileSync } from "node:fs";
import { readDocx } from "./docx-io.mjs";
import { applyEdits } from "./engine.mjs";
import { EDITS } from "./edits.mjs";

const POLICIES = ["first-run", "trim-affixes", "refuse-on-mixed"];
const rows = [];
for (const policy of POLICIES) {
  let total = 0, applied = 0, refused = 0, mixed = 0, intoLink = 0, runsSum = 0, maxRuns = 0;
  for (const [fixture, edits] of Object.entries(EDITS)) {
    const pkg = readDocx(`fixtures/${fixture}`);
    const rep = applyEdits(pkg, edits, { formattingPolicy: policy });
    for (const e of rep.edits) {
      total++;
      if (e.status === "applied") applied++;
      else refused++;
      if (e.distinctRPrSpanned > 1) mixed++;
      if (e.intoHyperlink) intoLink++;
      runsSum += e.runsSpanned;
      maxRuns = Math.max(maxRuns, e.runsSpanned);
    }
  }
  rows.push({ policy, total, applied, refused, mixed, intoLink, avgRuns: (runsSum / total).toFixed(2), maxRuns });
}

const out = [
  "# Formatting-policy comparison over all 13 approved edits",
  "",
  "policy            applied  refused  spans mixed rPr  absorbs a link  avg runs spanned  max",
  ...rows.map(
    (r) =>
      `${r.policy.padEnd(17)} ${String(r.applied).padStart(6)}  ${String(r.refused).padStart(7)}  ${String(`${r.mixed}/${r.total}`).padStart(14)}  ${String(r.intoLink).padStart(14)}  ${String(r.avgRuns).padStart(16)}  ${String(r.maxRuns).padStart(3)}`,
  ),
  "",
  "'spans mixed rPr' = the replaced span crossed runs with differing w:rPr, so",
  "intra-sentence bold/italic/underline inside the replaced span is lost.",
  "'refused' edits are shown to the user as 'we could not apply this one'.",
];
console.log(out.join("\n"));
writeFileSync("out/policy-comparison.txt", `${out.join("\n")}\n`);
