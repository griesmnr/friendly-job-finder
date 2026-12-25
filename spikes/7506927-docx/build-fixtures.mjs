// Builds the five fixture resumes for spike 7506927.
//
// *** ALL PERSONAL DETAILS IN THESE FIXTURES ARE INVENTED. ***
// Names, employers, schools, email addresses and phone numbers are made up
// for this spike. Emails use the RFC 2606 reserved `example.com` domain and
// phone numbers use the 555-01xx range reserved for fiction. No real
// person's resume, and nothing from the `jobsearch` database, was read,
// copied or derived from in building these. See the ticket's Notes.
//
// Each fixture reproduces a DIFFERENT real-world run-splitting cause, listed
// in the per-fixture comment. The splits are deliberate: that is the whole
// experiment.

import { mkdirSync, writeFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";
import {
  APP_PROPS, CONTENT_TYPES, DOC_NS, DOC_RELS, NUMBERING, ROOT_RELS,
  SECT_PLAIN, SETTINGS, STYLES, coreProps,
} from "./fixture-parts.mjs";
import {
  GRAM_END, GRAM_START, SPELL_END, SPELL_START,
  p, r, rsid, splitRuns, tbl, tc, textBox,
} from "./fixture-dsl.mjs";

const B = "<w:b/>";
const I = "<w:i/>";
const CAPSMALL = '<w:sz w:val="20"/><w:szCs w:val="20"/>';
const GRAY = '<w:color w:val="595959"/>';

function doc(body) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${DOC_NS}><w:body>${body}</w:body></w:document>`;
}

function pack(name, documentXml, title, extra = {}) {
  const files = {
    "[Content_Types].xml": CONTENT_TYPES,
    "_rels/.rels": ROOT_RELS,
    "word/document.xml": documentXml,
    "word/_rels/document.xml.rels": DOC_RELS,
    "word/styles.xml": STYLES,
    "word/numbering.xml": NUMBERING,
    "word/settings.xml": SETTINGS,
    "docProps/core.xml": coreProps(title),
    "docProps/app.xml": APP_PROPS,
    ...extra,
  };
  const zipped = {};
  for (const [k, v] of Object.entries(files)) zipped[k] = strToU8(v);
  mkdirSync("fixtures", { recursive: true });
  writeFileSync(
    `fixtures/${name}`,
    zipSync(zipped, { level: 6, mtime: new Date("2026-12-15T00:00:00Z") }),
  );
  console.log("wrote fixtures/" + name);
}

// ---------------------------------------------------------------------------
// 1. PLAIN SINGLE COLUMN
// Run-splitting causes reproduced:
//   a) a proofErr spellStart/spellEnd pair wrapping a surname inside a
//      sentence -- splits one sentence into 3 runs with IDENTICAL formatting
//   b) a mid-word split with identical formatting (Word's editing-history
//      artefact: the user retyped a word ending)
//   c) a bold phrase inside a sentence -- 3 runs with DIFFERING formatting
//   d) a lone-space run between two runs (observed in genuine Word output)
// ---------------------------------------------------------------------------
{
  const head = [
    p(r("Dana Whitfield-Acheson", B + '<w:sz w:val="36"/><w:szCs w:val="36"/>')),
    p(
      splitRuns(
        "Fernhollow, OR  |  dana.whitfield-acheson@example.com  |  (555) 0147",
        [15, 17],
        [GRAY + CAPSMALL, GRAY + CAPSMALL, GRAY + CAPSMALL],
      ),
    ),
  ];

  // (a) + (b): one sentence, five runs, all the same formatting.
  const summary = p(
    splitRuns(
      "Operations analyst with nine years in regional freight scheduling, reporting into the planning lead at Vantrell Freight and partnering with depot supervisors across four states.",
      [100, 104, 121, 126],
      [],
      {
        1: { before: SPELL_START },
        2: { after: SPELL_END },
        3: { rsid: true },
      },
    ),
  );

  const expBullets = [
    // (c) differing formatting mid-sentence: "18%" bold.
    p(
      splitRuns(
        "Rebuilt the weekly load-planning model, cutting empty-mile cost by 18% across the Fernhollow depot network.",
        [67, 70],
        [null, B, null],
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    // (d) lone-space run, plus a mid-word split: "coordinat|ed".
    p(
      splitRuns(
        "Coordinated a twelve-person dispatch team through a carrier-management system migration with no missed service windows.",
        [9, 11, 12],
        [],
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    p(
      r(
        "Authored the depot escalation runbook now used by all four regional planners.",
      ),
      { numbered: true, style: "ListParagraph" },
    ),
  ];

  const body = [
    ...head,
    p(r("Summary"), { style: "Heading1" }),
    summary,
    p(r("Experience"), { style: "Heading1" }),
    p(
      r("Senior Operations Analyst, Vantrell Freight", B) +
        r("  —  Fernhollow, OR  —  2021–2026", GRAY),
      { style: "Heading2" },
    ),
    ...expBullets,
    p(
      r("Logistics Analyst, Quillmark Analytics", B) +
        r("  —  Baysend, OR  —  2017–2021", GRAY),
      { style: "Heading2" },
    ),
    p(
      splitRuns(
        "Built the reporting pack the planning team still runs every Monday, replacing four hand-maintained spreadsheets.",
        [48, 53],
        [],
        { 1: { before: GRAM_START, after: GRAM_END } },
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    p(r("Skills"), { style: "Heading1" }),
    p(
      r(
        "SQL, Python, route optimisation, carrier contract analysis, Tableau, stakeholder reporting",
      ),
    ),
    p(r("Education"), { style: "Heading1" }),
    p(
      r("B.S. Industrial Engineering, Cantrell State University", B) +
        r("  —  2017", GRAY),
    ),
    SECT_PLAIN,
  ].join("");
  pack("1-plain-single-column.docx", doc(body), "Dana Whitfield-Acheson - resume");
}

// ---------------------------------------------------------------------------
// 2. TWO-COLUMN via sectPr <w:cols w:num="2">
// Text FLOWS between columns: there is no structural marker saying which
// column a paragraph lands in. Column assignment is a layout-time decision
// made by Word, so longer replacement text silently reflows across the
// column break and can push content onto a second page.
// ---------------------------------------------------------------------------
{
  const colSect = `<w:sectPr w:rsidR="${rsid()}"><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="432" w:equalWidth="1"/><w:docGrid w:linePitch="360"/></w:sectPr>`;
  const bannerSect = `<w:p w:rsidR="${rsid()}" w:rsidRDefault="${rsid()}"><w:pPr><w:sectPr w:rsidR="${rsid()}"><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr></w:pPr></w:p>`;

  const body = [
    p(r("Priya Ramanathan-Boyle", B + '<w:sz w:val="34"/><w:szCs w:val="34"/>')),
    p(
      r("Product Designer  |  priya.ramanathan-boyle@example.com  |  (555) 0162", GRAY + CAPSMALL),
    ),
    bannerSect,
    p(r("Profile"), { style: "Heading1" }),
    p(
      splitRuns(
        "Product designer focused on complex internal tools, most recently the claims console at Birchgate Health Partners, where I owned research through to shipped interaction patterns.",
        [68, 72, 88, 116],
        [null, null, null, I, null],
        { 2: { before: SPELL_START, after: SPELL_END } },
      ),
    ),
    p(r("Selected work"), { style: "Heading1" }),
    p(
      splitRuns(
        "Led the redesign of the claims intake flow, which cut average handling time from eleven minutes to under seven.",
        [78, 82],
        [],
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    p(
      splitRuns(
        "Ran a fortnightly usability cadence with eight adjusters and turned the findings into a shared component library.",
        [40, 45, 46],
        [null, B, null, null],
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    p(r("Tools"), { style: "Heading1" }),
    p(r("Figma, Protopie, Dovetail, HTML/CSS, design tokens, accessibility audits")),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.A. Human-Computer Interaction, Marrowfield College", B) + r("  —  2016", GRAY)),
    colSect,
  ].join("");
  pack("2-two-column-cols.docx", doc(body), "Priya Ramanathan-Boyle - resume");
}

// ---------------------------------------------------------------------------
// 3. TABLE LAYOUT (the single most common "designer resume" structure)
// A 2-column fixed-layout table: narrow sidebar, wide main column. Cell
// widths are FIXED (w:tblLayout fixed + w:tcW dxa), so longer text makes the
// cell taller, never wider. Nested table in the sidebar for the skills grid,
// which is also where naive "first w:tbl" logic goes wrong.
// ---------------------------------------------------------------------------
{
  const side = [
    p(r("Contact", B + CAPSMALL)),
    p(r("marcus.oyelaran@example.com", GRAY + CAPSMALL)),
    p(r("(555) 0188", GRAY + CAPSMALL)),
    p(r("Thessaly, NM", GRAY + CAPSMALL)),
    p(r("Skills", B + CAPSMALL)),
    p(r("Kubernetes", CAPSMALL)),
    p(r("Terraform", CAPSMALL)),
    p(r("Go, Python", CAPSMALL)),
    p(r("Incident command", CAPSMALL)),
  ].join("");

  const main = [
    p(r("Marcus Oyelaran", B + '<w:sz w:val="32"/><w:szCs w:val="32"/>')),
    p(r("Site Reliability Engineer", GRAY)),
    p(r("Experience"), { style: "Heading1" }),
    p(r("Senior SRE, Cobalt Field Systems", B) + r("  —  2022–2026", GRAY), {
      style: "Heading2",
    }),
    // A sentence split across FOUR runs inside a table cell, two of which
    // carry different formatting. The replacement must stay inside the cell.
    p(
      splitRuns(
        "Took the platform from 99.5% to 99.95% availability by rebuilding the deployment pipeline and introducing progressive rollouts.",
        [22, 28, 32, 40],
        [null, B, null, B, null],
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    p(
      splitRuns(
        "Acted as incident commander for twenty-two Sev1 events and wrote the postmortem template the whole platform group now uses.",
        [42, 46, 47],
        [],
        { 1: { before: SPELL_START, after: SPELL_END } },
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    p(r("SRE, Vantrell Freight", B) + r("  —  2019–2022", GRAY), { style: "Heading2" }),
    p(
      r("Cut nightly batch failures by two thirds by moving scheduling onto a queue with idempotent retries."),
      { numbered: true, style: "ListParagraph" },
    ),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.S. Computer Science, Cantrell State University", B) + r("  —  2019", GRAY)),
  ].join("");

  const body =
    tbl([2880, 6480], [[tc(2880, side, '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>'), tc(6480, main)]]) +
    p("") +
    SECT_PLAIN;
  pack("3-table-layout.docx", doc(body), "Marcus Oyelaran - resume");
}

// ---------------------------------------------------------------------------
// 4. TEXT BOXES
// Two anchored text boxes. Verified against genuine Word output: the body of
// each box appears TWICE in document.xml, once under mc:Choice (DrawingML)
// and once under mc:Fallback (VML). Box A is FIXED height (no spAutoFit) --
// text that grows past cy is clipped with no error. Box B uses spAutoFit.
// ---------------------------------------------------------------------------
{
  const boxA = [
    p(r("Noor Haddad-Lindqvist", B + '<w:sz w:val="28"/><w:szCs w:val="28"/>')),
    p(r("Technical Program Manager", GRAY + CAPSMALL)),
    p(r("noor.haddad-lindqvist@example.com", GRAY + CAPSMALL)),
    p(r("(555) 0173  |  Baysend, OR", GRAY + CAPSMALL)),
  ].join("");

  const boxB = [
    p(r("Core strengths", B + CAPSMALL)),
    p(
      splitRuns(
        "Cross-team delivery planning, vendor management, risk reporting to executives, and hardware/software launch coordination.",
        [38, 42, 56],
        [null, B, null, null],
      ),
      { style: "ListParagraph" },
    ),
  ].join("");

  const body = [
    p(
      textBox({
        id: 2,
        name: "Header Box",
        cx: 5943600,
        cy: 1097280,
        posXEmu: 0,
        posYEmu: 0,
        body: boxA,
        autoFit: false, // FIXED height: overflow is clipped silently
      }),
    ),
    p(r("")),
    p(r("")),
    p(r("")),
    p(r("Experience"), { style: "Heading1" }),
    p(r("Technical Program Manager, Thessaly Robotics", B) + r("  —  2020–2026", GRAY), {
      style: "Heading2",
    }),
    p(
      splitRuns(
        "Ran the launch program for three hardware generations, holding schedule across six engineering teams and two contract manufacturers.",
        [52, 56, 77],
        [],
        { 1: { before: SPELL_START, after: SPELL_END }, 2: { rsid: true } },
      ),
      { numbered: true, style: "ListParagraph" },
    ),
    p(
      r("Built the dependency-tracking process the hardware org still uses for every gate review."),
      { numbered: true, style: "ListParagraph" },
    ),
    p(
      textBox({
        id: 3,
        name: "Strengths Box",
        cx: 2971800,
        cy: 1371600,
        posXEmu: 3200400,
        posYEmu: 228600,
        body: boxB,
        autoFit: true, // grows to fit, but pushes whatever it wraps
      }),
    ),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.Eng. Mechanical Engineering, Marrowfield College", B) + r("  —  2014", GRAY)),
    SECT_PLAIN,
  ].join("");
  pack("4-text-boxes.docx", doc(body), "Noor Haddad-Lindqvist - resume");
}

// ---------------------------------------------------------------------------
// 5. GOOGLE DOCS EXPORT
// Google Docs' export habits, as distinct from Word's:
//   - no w:rsid* attributes anywhere, no w:proofErr elements at all
//   - a FULL explicit <w:rPr> on every single run (rFonts/color/sz/szCs),
//     repeated verbatim, so runs look different to a naive rPr comparison
//     even when they render identically
//   - explicit <w:pPr> with spacing/ind on every paragraph
//   - xml:space="preserve" on nearly every w:t
//   - splits at every formatting boundary AND around every hyperlink
//   - <w:hyperlink> wrapping runs, which breaks run adjacency inside a
//     sentence
// ---------------------------------------------------------------------------
{
  const GD = (extra = "") =>
    `<w:rFonts w:ascii="Calibri" w:eastAsia="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/>${extra}`;
  const gp = (inner, extra = "") =>
    `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="276" w:lineRule="auto"/>${extra}<w:rPr>${GD()}</w:rPr></w:pPr>${inner}</w:p>`;
  const gr = (t, extra = "") =>
    `<w:r><w:rPr>${GD(extra)}</w:rPr><w:t xml:space="preserve">${t}</w:t></w:r>`;

  const body = [
    gp(gr("Theo Brennan-Wu", "<w:b/>" + '<w:sz w:val="32"/><w:szCs w:val="32"/>')),
    gp(
      gr("theo.brennan-wu@example.com", '<w:color w:val="1155CC"/><w:u w:val="single"/>') +
        gr(" · (555) 0109 · Fernhollow, OR"),
    ),
    gp(gr("SUMMARY", "<w:b/>"), '<w:spacing w:before="240" w:after="40" w:line="276" w:lineRule="auto"/>'),
    // Google splits at every formatting boundary; here the sentence is five
    // runs, every one carrying an identical-looking but separately written rPr.
    gp(
      gr("Data engineer with seven years building ") +
        gr("batch and streaming", "<w:b/>") +
        gr(" pipelines, most recently the ") +
        gr("customer-events platform", "<w:i/>") +
        gr(" at Quillmark Analytics."),
    ),
    gp(gr("EXPERIENCE", "<w:b/>"), '<w:spacing w:before="240" w:after="40" w:line="276" w:lineRule="auto"/>'),
    gp(gr("Senior Data Engineer, Quillmark Analytics — 2022–2026", "<w:b/>")),
    // A sentence split by a hyperlink in the middle of it -- Google's
    // signature pattern, and one that a run-adjacency scan must handle,
    // because the runs are not siblings: two of them live inside w:hyperlink.
    gp(
      gr("Migrated the nightly warehouse load to ") +
        `<w:hyperlink r:id="rId4"><w:r><w:rPr>${GD('<w:color w:val="1155CC"/><w:u w:val="single"/>')}</w:rPr><w:t xml:space="preserve">dbt</w:t></w:r></w:hyperlink>` +
        gr(", cutting the critical path from six hours to ninety minutes."),
      '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:left="720" w:hanging="360"/>',
    ),
    gp(
      gr("Owned the on-call rota for the ingestion platform and reduced paging volume ") +
        gr("by half", "<w:b/>") +
        gr(" over two quarters."),
      '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:left="720" w:hanging="360"/>',
    ),
    gp(gr("Data Engineer, Birchgate Health Partners — 2019–2022", "<w:b/>")),
    gp(
      gr("Built the claims-event pipeline that now backs every operational dashboard in the business."),
      '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:left="720" w:hanging="360"/>',
    ),
    gp(gr("SKILLS", "<w:b/>"), '<w:spacing w:before="240" w:after="40" w:line="276" w:lineRule="auto"/>'),
    gp(gr("Python, SQL, dbt, Airflow, Kafka, BigQuery, Terraform")),
    gp(gr("EDUCATION", "<w:b/>"), '<w:spacing w:before="240" w:after="40" w:line="276" w:lineRule="auto"/>'),
    gp(gr("B.S. Statistics, Cantrell State University — 2019", "<w:b/>")),
    SECT_PLAIN,
  ].join("");

  const rels = DOC_RELS.replace(
    "</Relationships>",
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/dbt" TargetMode="External"/></Relationships>',
  );
  pack("5-google-docs-export.docx", doc(body), "Theo Brennan-Wu - resume", {
    "word/_rels/document.xml.rels": rels,
  });
}
