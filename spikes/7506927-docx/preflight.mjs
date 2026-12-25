// Preflight: classify a .docx by the hazards that would make an in-place
// edit unsafe or lossy. The real engine needs this to decide, per resume,
// whether to offer tailoring at all -- and it is the evidence behind the
// recommendation on requiring .docx.
import { partAsString, textCarryingParts } from "./docx-io.mjs";

export function preflight(pkg) {
  const names = Object.keys(pkg.files);
  const doc = partAsString(pkg, "word/document.xml");
  const all = textCarryingParts(pkg).map((n) => partAsString(pkg, n)).join("");

  const fixedHeightBoxes = [];
  const bodyRe = /<wps:txbx><w:txbxContent>[\s\S]*?<\/w:txbxContent><\/wps:txbx>([\s\S]{0,400}?)<\/wps:wsp>/g;
  let m;
  while ((m = bodyRe.exec(doc)) !== null)
    if (!/<a:spAutoFit\/>/.test(m[1])) fixedHeightBoxes.push(true);

  const cols = [...doc.matchAll(/<w:cols[^>]*w:num="(\d+)"/g)].map((x) => Number(x[1]));

  return {
    parts: names.length,
    strictOoxml: /purl\.oclc\.org\/ooxml/.test(doc),
    hazards: {
      trackedChanges: /<w:(ins|del)\b/.test(all),
      comments: names.includes("word/comments.xml") || /<w:commentRangeStart/.test(all),
      contentControls: /<w:sdt>/.test(all),
      fields: /<w:fldChar|<w:instrText|<w:fldSimple/.test(all),
      textBoxes: /<w:txbxContent>/.test(doc),
      fixedHeightTextBoxes: fixedHeightBoxes.length,
      vmlFallbackDuplication: (doc.match(/<w:txbxContent>/g) ?? []).length > (doc.match(/<wps:txbx>/g) ?? []).length,
      multiColumnSection: cols.some((n) => n > 1),
      tables: /<w:tbl>/.test(doc),
      headersFooters: names.some((n) => /^word\/(header|footer)\d*\.xml$/.test(n)),
      embeddedObjects: names.some((n) => /^word\/embeddings\//.test(n)),
      footnotesEndnotes: names.some((n) => /^word\/(footnotes|endnotes)\.xml$/.test(n)),
    },
  };
}

export function verdict(pf) {
  const h = pf.hazards;
  // BLOCKING = we would be editing text whose on-screen position we cannot
  // reason about, or whose edit would desynchronise a second copy.
  const blocking = [];
  if (h.trackedChanges) blocking.push("tracked changes present: visible text is spread across w:ins/w:del and an edit can resurrect deleted wording");
  if (h.contentControls) blocking.push("content controls (w:sdt) present: text may be bound to a data store and reverted on open");
  // DEGRADED = editable, but the result may look wrong.
  const degraded = [];
  if (h.fixedHeightTextBoxes) degraded.push(`${h.fixedHeightTextBoxes} fixed-height text box(es): longer text is clipped with no error`);
  if (h.multiColumnSection) degraded.push("multi-column section: longer text reflows across the column break and can add a page");
  if (h.fields) degraded.push("field codes present: text inside a field is generated, not authored");
  if (h.footnotesEndnotes) degraded.push("footnotes/endnotes: a separate part that must be edited in step with document.xml");
  return { blocking, degraded, decision: blocking.length ? "do-not-edit" : degraded.length ? "edit-with-warning" : "safe-to-edit" };
}
