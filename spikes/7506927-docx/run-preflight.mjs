import { readdirSync, writeFileSync } from "node:fs";
import { readDocx } from "./docx-io.mjs";
import { preflight, verdict } from "./preflight.mjs";
const lines = [];
const say = (s) => { lines.push(s); console.log(s); };
for (const dir of process.argv.slice(2)) {
  say(`\n# ${dir}`);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".docx")).sort()) {
    const pf = preflight(readDocx(`${dir}/${f}`));
    const v = verdict(pf);
    say(`\n${f}  ->  ${v.decision.toUpperCase()}${pf.strictOoxml ? "  [ISO Strict OOXML namespace]" : ""}`);
    const on = Object.entries(pf.hazards).filter(([, x]) => x && x !== 0).map(([k, x]) => (x === true ? k : `${k}=${x}`));
    say(`  hazards: ${on.length ? on.join(", ") : "none"}`);
    for (const b of v.blocking) say(`  BLOCKING: ${b}`);
    for (const d of v.degraded) say(`  degraded: ${d}`);
  }
}
writeFileSync("out/preflight.txt", `${lines.join("\n")}\n`);
