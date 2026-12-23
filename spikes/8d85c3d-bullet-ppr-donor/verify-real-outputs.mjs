// Post-fix spot check on the regenerated staged outputs.
//
// THE POINT OF THIS FILE IS THE *EFFECTIVE* COLUMN. The first attempt at
// ticket 8d85c3d neutralised spacing by DELETING the w:spacing attribute, and
// a checker that printed only the attribute reported "-" for the inserted
// paragraphs -- which reads like "no spacing" and is actually "inherit the
// document default". Both staged documents carry
// `docDefaults/pPrDefault/pPr/w:spacing w:before="200"`, so those paragraphs
// still rendered a 200-twip (10pt) gap: the owner's reported defect, smaller.
// She was told it was fixed and found it still there. So this resolves the
// value Word would actually use and FAILS LOUDLY on any inserted paragraph
// whose effective before-spacing is nonzero.
//
// Structure only -- the marker text is synthetic (ADDED-BY-TEST), never real
// content. No bullet text, employer name or person's name is printed.
import { readDocx, partAsString, textCarryingParts } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";

function attr(xml, tag, name) {
  if (!xml) return undefined;
  return new RegExp(`<w:${tag}\\b[^>]*\\bw:${name}="([^"]*)"`).exec(xml)?.[1];
}

/**
 * docDefaults/pPrDefault/pPr/w:spacing -- the value an ABSENT paragraph-level
 * attribute falls back to. (The reviewer resolved the full chain on both
 * documents independently: numbering levels carry w:ind only, and the default
 * `Normal` style carries no w:pPr at all, so docDefaults is the whole chain
 * above the paragraph for these files. `w:line` is deliberately not resolved
 * -- only the two separator attributes this ticket is about.)
 */
function docDefaultSpacing(pkg) {
  const styles = pkg.files["word/styles.xml"] ? partAsString(pkg, "word/styles.xml") : "";
  const dd = /<w:docDefaults>[\s\S]*?<\/w:docDefaults>/.exec(styles)?.[0] ?? "";
  return { before: attr(dd, "spacing", "before"), after: attr(dd, "spacing", "after") };
}

function effective(own, fallback) {
  return own !== undefined ? own : (fallback ?? "0");
}

let problems = 0;

function check(path) {
  console.log(`\n=== ${path.split("/").pop()} ===`);
  const pkg = readDocx(path);
  const dd = docDefaultSpacing(pkg);
  console.log(`  docDefaults/pPrDefault spacing: before=${dd.before ?? "(none)"} after=${dd.after ?? "(none)"}`);
  let found = 0;
  for (const part of textCarryingParts(pkg)) {
    const paras = parseParagraphs(partAsString(pkg, part)).filter((p) => !p.inFallback);
    paras.forEach((para, i) => {
      if (!para.text.startsWith("ADDED-BY-TEST")) return;
      found++;
      const prev = paras[i - 1];
      const next = paras[i + 1];
      const ownB = attr(para.pPrXml, "spacing", "before");
      const ownA = attr(para.pPrXml, "spacing", "after");
      const effB = effective(ownB, dd.before);
      const effA = effective(ownA, dd.after);
      const bad = !/^0+$/.test(effB);
      if (bad) problems++;
      console.log(
        `  ${part} p${para.index}: own before=${ownB ?? "ABSENT"} after=${ownA ?? "ABSENT"}` +
          `  ->  EFFECTIVE before=${effB} after=${effA}${bad ? "   <-- VISIBLE GAP ABOVE THE NEW BULLET" : ""}`,
      );
      if (prev) {
        const pA = attr(prev.pPrXml, "spacing", "after");
        const pEffA = effective(pA, dd.after);
        const stale = !/^0+$/.test(pEffA);
        if (stale) problems++;
        console.log(
          `    preceding sibling p${prev.index}: own after=${pA ?? "ABSENT"} -> EFFECTIVE after=${pEffA}` +
            `${stale ? "   <-- STALE TRAILING GAP NOW SITTING MID-LIST" : ""}`,
        );
      }
      if (next) {
        const nB = attr(next.pPrXml, "spacing", "before");
        console.log(`    following sibling p${next.index}: own before=${nB ?? "ABSENT"} -> EFFECTIVE before=${effective(nB, dd.before)}`);
      }
    });
  }
  console.log(`  ADDED-BY-TEST paragraphs inspected: ${found}`);
}

for (const p of process.argv.slice(2)) check(p);
console.log(`\n${problems} problem(s) found across ${process.argv.length - 2} file(s)`);
if (problems > 0) process.exit(1);
