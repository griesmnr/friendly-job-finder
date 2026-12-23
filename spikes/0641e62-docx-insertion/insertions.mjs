// The approved insertion set: eighteen additions across seven fixtures.
//
// EVERY ANCHOR IS A {part, paragraphIndex} HANDLE, never a text match. Spike
// 7506927's hardest-won lesson was that matching text silently rewrote a job
// heading nobody had approved, in a file that opened perfectly. An insertion
// anchor -- "after which paragraph" -- is exactly as capable of landing in the
// wrong place, and the failure looks exactly as harmless. The `expect` field
// is the anchor's text AS A CHECK ONLY: the engine asserts that the handle
// still points at it and never uses it to find anything.
//
// The wording is what a tailoring model plausibly produces for a job
// description. It is invented, like everything else in this spike.

export const INSERTIONS = {
  "1-plain-colour.docx": [
    {
      after: { part: "word/document.xml", index: 8 },
      expect: "Authored the depot escalation runbook now used by all four regional planners.",
      text: "Partnered with the carrier-sourcing team on a rate-benchmarking review that informed the next contract cycle.",
      why: "THE BASE CASE: append a bullet to the end of a role's bullet list (numId 1, ilvl 0, ListParagraph).",
    },
    {
      after: { part: "word/document.xml", index: 11 },
      expect: "Standardised the carrier scorecard inputs across both depots.",
      text: "Documented the scorecard definitions so the depots stopped reporting the same metric two ways.",
      why: "SECOND-LEVEL BULLET: anchor is ilvl 1. A clone must carry ilvl, not just numId, or the new bullet jumps a level.",
    },
    {
      after: { part: "word/document.xml", index: 14 },
      expect: "Took the regional on-time rate from 91% to 96% over two years.",
      text: "Reduced depot-to-depot variance in load acceptance from nineteen points to six.",
      why: "MID-LIST INSERTION INTO A DECIMAL LIST (numId 2). The items after it must renumber, not restart.",
    },
    {
      after: { part: "word/document.xml", index: 17 },
      expect: "Tools:  SQL, Python, route optimisation, carrier contract analysis, Tableau",
      text: "Certifications:  APICS CSCP (2023), Lean Six Sigma Green Belt",
      why: "AN EXTRA SKILL LINE, not a bullet. The anchor is a label run plus a content run with DIFFERENT formatting -- the case where 'inherit the first run's rPr' is wrong.",
    },
  ],

  "2-two-column-colour.docx": [
    {
      after: { part: "word/document.xml", index: 7 },
      expect: "Ran a fortnightly usability cadence with eight adjusters and turned the findings into a shared component library.",
      text: "Built the accessibility checklist the design team now runs before every handoff, covering contrast, focus order and screen-reader labels.",
      why: "A BULLET INSIDE A FLOWING TWO-COLUMN SECTION. Nothing in the file says which column it lands in.",
    },
    {
      after: { part: "word/document.xml", index: 2 },
      expect: "",
      text: "This must never be written.",
      why: "HAZARD PROBE: the anchor's w:pPr carries the w:sectPr. Must be REFUSED -- anything inserted after it belongs to the next section.",
      expectRefusal: true,
    },
  ],

  "3-table-colour.docx": [
    {
      after: { part: "word/document.xml", index: 8 },
      expect: "Incident command",
      text: "Prometheus / Grafana",
      why: "SIDEBAR LIST WHOSE BULLET COMES FROM THE STYLE (ResumeBullet carries numId 4), not from a w:numPr on the paragraph. The only shape where copying w:pStyle alone is sufficient.",
    },
    {
      after: { part: "word/document.xml", index: 14 },
      expect: "Acted as incident commander for twenty-two Sev1 events and wrote the postmortem template the whole platform group now uses.",
      text: "Introduced error-budget policy across six service teams and tied release gating to it.",
      why: "A BULLET INSIDE A FIXED-WIDTH TABLE CELL. The cell cannot get wider, so the growth goes downward.",
    },
  ],

  "4-text-box-colour.docx": [
    {
      after: { part: "word/document.xml", index: 4 },
      expect: "(555) 0173  |  Baysend, OR",
      text: "Hardware program delivery  |  multi-site launch  |  vendor management",
      why: "THE WORST CASE NICOLE NAMED: a new line inside the FIXED-HEIGHT header text box. Must also be mirrored into the mc:Fallback copy.",
    },
    {
      after: { part: "word/document.xml", index: 18 },
      expect: "Cross-team delivery planning, vendor management, risk reporting to executives, and hardware/software launch coordination.",
      text: "Supplier qualification, NPI readiness reviews, and build-to-ship schedule ownership.",
      why: "The same thing in the AUTOFIT box next to it, as the control: same mechanism, different container, different outcome.",
    },
  ],

  "5-google-docs-export.docx": [
    {
      after: { part: "word/document.xml", index: 7 },
      expect: "Owned the on-call rota for the ingestion platform and reduced paging volume by half over two quarters.",
      text: "Introduced contract tests between the ingestion service and six downstream consumers, which ended the Monday-morning schema breakages.",
      why: "GOOGLE EXPORT: every run carries a full explicit w:rPr, so a new run that carries none is visibly a different font size and colour. The no-rpr policy makes that visible.",
    },
    {
      after: { part: "word/document.xml", index: 6 },
      expect: "Migrated the nightly warehouse load to dbt, cutting the critical path from six hours to ninety minutes.",
      text: "Added Airflow sensors so the warehouse load no longer started before its upstream extracts had finished.",
      why: "ANCHORED ON A BULLET THAT CONTAINS A HYPERLINK. Spike 1's substitution absorbed the hyperlink here; an insertion should not, because a new w:p is a new scope.",
    },
  ],

  "6-exact-height-row.docx": [
    {
      after: { part: "word/document.xml", index: 6 },
      expect: "GCP (ICH E6 R2)",
      text: "CDISC SDTM, 2024",
      why: "INTO THE SHORTER CELL of an EXACT-height row. The row's height is set by the other cell, so this one has room: the safe half of the contrast.",
    },
    {
      after: { part: "word/document.xml", index: 10 },
      expect: "Rewrote the edit-check library, cutting query volume by a third across the portfolio.",
      text: "Standardised the data-transfer agreements with three CROs and cut reconciliation effort by half.",
      why: "INTO THE TALLEST CELL of the same EXACT-height row -- the cell that sets the height. This is a fixed-height container that is NOT a text box, and it clips the same way.",
    },
  ],

  "7-page-boundary.docx": [
    {
      after: { part: "word/document.xml", index: 9 },
      expect: "Chaired the finance change board and cleared a two-year backlog of system requests in nine months.",
      text: "Standardised the chart of accounts across four acquisitions, which is what made the five-day close hold.",
      why: "PAGE BOUNDARY, bullet 1 of 3. The document already ends within about three lines of the bottom of page one.",
    },
    {
      after: { part: "word/document.xml", index: 14 },
      expect: "Ran the quarterly forecast cycle for a 180-person finance organisation across three legal entities.",
      text: "Replaced the manual depot allocation with a driver-based model the controllers maintain themselves.",
      why: "PAGE BOUNDARY, bullet 2 of 3.",
    },
    {
      after: { part: "word/document.xml", index: 23 },
      expect: "Produced the weekly production variance pack read by the plant leadership team.",
      text: "Rebuilt the inventory reserve calculation and reconciled two years of prior-period balances.",
      why: "PAGE BOUNDARY, bullet 3 of 3. Three bullets is an ordinary tailoring pass, not a stress test.",
    },
  ],
};

/** The deliberately-wrong runs, each producing one file for the Word check. */
export const NAIVE_RUNS = [
  {
    fixture: "1-plain-colour.docx",
    policy: "style-only",
    suffix: "NAIVE-style-only",
    claim:
      "Copies w:pStyle and nothing else. ListParagraph carries NO numbering of its own, so the new bullet loses its bullet glyph, its indent and its contextual spacing: it renders as a body paragraph sitting in the middle of a bulleted list.",
  },
  {
    fixture: "1-plain-colour.docx",
    policy: "no-ppr",
    suffix: "NAIVE-no-pPr",
    claim: "No paragraph properties at all. Every inserted line is a plain Normal paragraph.",
  },
  {
    fixture: "5-google-docs-export.docx",
    policy: "no-rpr",
    suffix: "NAIVE-no-rPr",
    claim:
      "Clones the paragraph properties correctly but gives the new run no w:rPr. In a Google export, where every run carries a full explicit rPr, the new text falls back to docDefaults -- a different size and colour from the text above and below it.",
  },
];

/** The stale-handle run: the insertion-specific silent-wrong-place bug. */
export const STALE_RUN = {
  fixture: "1-plain-colour.docx",
  suffix: "BUG-stale-handles",
  claim:
    "Applies the SAME four approved insertions, in order, re-resolving each {part, index} handle against the document as it stands after the previous insertion -- which is what any implementation does if it treats paragraph handles as durable across an insertion. Three of the four land in the wrong place. The file is valid and opens cleanly.",
};
