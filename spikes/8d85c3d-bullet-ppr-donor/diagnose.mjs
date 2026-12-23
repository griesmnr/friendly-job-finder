// Ticket 8d85c3d: measure the pPr shape of every bullet in every bullet list
// of a real document, to decide between the two competing hypotheses in the
// WIDENED comment:
//   (A) short list -- only the first/last bullet carries unique edge spacing,
//       interior bullets (when they exist) share one shape.
//   (B) every bullet in the list carries its own w:spacing/@w:before (or
//       @w:after), so no donor choice helps and the fix must neutralise.
//
// STRUCTURE ONLY. This prints paragraph indices, container kind, numId,
// style id, spacing attribute VALUES (numbers) and contextualSpacing
// presence -- no bullet text, no run content, nothing derived from what the
// person wrote. Style ids are standard Word style names (e.g.
// "ListParagraph"), not personal data.
import { readDocx, partAsString, textCarryingParts } from "../0641e62-docx-insertion/docx-io.mjs";
import { parseParagraphs } from "../0641e62-docx-insertion/ooxml-model.mjs";

function attr(xml, tag, name) {
  if (!xml) return undefined;
  const re = new RegExp(`<w:${tag}\\b[^>]*\\bw:${name}="([^"]*)"`);
  return re.exec(xml)?.[1];
}

function hasChild(xml, tag) {
  return xml ? new RegExp(`<w:${tag}[\\s/>]`).test(xml) : false;
}

function pPrShape(pPrXml) {
  if (pPrXml === null || pPrXml === undefined) return { present: false };
  return {
    present: true,
    style: attr(pPrXml, "pStyle", "val"),
    numId: attr(pPrXml, "numId", "val"),
    ilvl: attr(pPrXml, "ilvl", "val"),
    spacingBefore: attr(pPrXml, "spacing", "before"),
    spacingAfter: attr(pPrXml, "spacing", "after"),
    spacingLine: attr(pPrXml, "spacing", "line"),
    contextualSpacing: hasChild(pPrXml, "contextualSpacing"),
    hasSectPr: hasChild(pPrXml, "sectPr"),
    // The ordered list of pPr's own top-level child element names -- the
    // structural "shape", independent of attribute values.
    childOrder: [...pPrXml.matchAll(/<w:([A-Za-z]+)[\s/>]/g)].map((m) => m[1]).filter((n) => n !== "pPr"),
  };
}

function sameShape(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function groupLists(paras) {
  const numOf = (p) => /<w:numId w:val="(\d+)"\/>/.exec(p.pPrXml ?? "")?.[1] ?? null;
  const lists = [];
  let cur = null;
  for (const p of paras) {
    const id = numOf(p);
    if (id && cur && cur.numId === id && p.index === cur.items[cur.items.length - 1].index + 1) {
      cur.items.push(p);
    } else {
      if (cur && cur.items.length >= 2) lists.push(cur);
      cur = id ? { numId: id, items: [p] } : null;
    }
  }
  if (cur && cur.items.length >= 2) lists.push(cur);
  return lists;
}

function diagnose(path) {
  const name = path.split("/").pop();
  console.log(`\n${"=".repeat(78)}\n${name}\n${"=".repeat(78)}`);
  const pkg = readDocx(path);
  for (const part of textCarryingParts(pkg)) {
    const paras = parseParagraphs(partAsString(pkg, part)).filter((p) => !p.inFallback);
    const lists = groupLists(paras);
    if (!lists.length) continue;
    console.log(`\n-- ${part}: ${lists.length} list(s) of >=2 consecutive same-numId paragraphs --`);
    lists.forEach((l, li) => {
      console.log(`  list ${li} (numId=${l.numId}, ${l.items.length} items, container=${l.items[0].container}):`);
      const shapes = l.items.map((p) => pPrShape(p.pPrXml));
      shapes.forEach((shape, i) => {
        const pos = i === 0 ? "FIRST" : i === l.items.length - 1 ? "LAST" : `interior(${i})`;
        console.log(`    [${pos.padEnd(12)}] p${l.items[i].index}  ${JSON.stringify(shape)}`);
      });
      // Does every item share one shape?
      const uniform = shapes.every((s) => sameShape(s, shapes[0]));
      console.log(`    uniform across all items: ${uniform}`);
      if (!uniform && l.items.length > 2) {
        const interior = shapes.slice(1, -1);
        const interiorUniform = interior.length > 0 && interior.every((s) => sameShape(s, interior[0]));
        console.log(`    interior items (excl. first/last) uniform: ${interior.length ? interiorUniform : "n/a (none)"}`);
        console.log(`    first differs from interior: ${interior.length ? !sameShape(shapes[0], interior[0]) : "n/a"}`);
        console.log(`    last differs from interior: ${interior.length ? !sameShape(shapes[shapes.length - 1], interior[0]) : "n/a"}`);
      }
    });
  }
}

const paths = process.argv.slice(2);
if (!paths.length) {
  console.error("usage: node diagnose.mjs <path-to.docx> [more...]");
  process.exit(1);
}
for (const p of paths) diagnose(p);
