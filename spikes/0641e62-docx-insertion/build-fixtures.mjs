// Builds the seven fixture resumes for spike 0641e62 (insertion).
//
// *** ALL PERSONAL DETAILS IN THESE FIXTURES ARE INVENTED. ***
// Names, employers, schools, email addresses and phone numbers are made up
// for this spike. Emails use the RFC 2606 reserved `example.com` domain and
// phone numbers use the 555-01xx range reserved for fiction. No real
// person's resume was read, and nothing was read from, derived from or
// written to the `jobsearch` database. `out/fixture-text-audit.txt` lists
// every visible string in all seven fixtures so this is checkable rather
// than asserted.
//
// The five layout shapes are the same five spike 7506927 used, so the two
// spikes are comparable -- but every one of them now carries THEME FONTS,
// THEME COLOURS, coloured rules, shaded panels and four separate numbering
// definitions, because Nicole asked for "more complex in the coloring way".
// Two shapes are new, and they are the two the ticket singles out:
//   6. a fixed-height TABLE ROW (hRule="exact") -- a fixed-height container
//      that is not a text box
//   7. a resume that already ends within one line of the page bottom

import { mkdirSync, writeFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";
import {
  APP_PROPS, CONTENT_TYPES, DOC_NS, DOC_RELS, NUMBERING, ROOT_RELS,
  SECT_PLAIN, SETTINGS, STYLES, THEME, coreProps,
} from "./fixture-parts.mjs";
import {
  GRAM_END, GRAM_START, SPELL_END, SPELL_START,
  p, r, rsid, splitRuns, tbl, tblRaw, tc, textBox, trExact,
} from "./fixture-dsl.mjs";
import { orderProps } from "./schema-order.mjs";

const B = "<w:b/>";
const I = "<w:i/>";
const SMALL = '<w:sz w:val="19"/><w:szCs w:val="19"/>';
const GRAY = '<w:color w:val="595959"/>';
const ACC1 = '<w:color w:themeColor="accent1" w:val="1F7A6B"/>';
const ACC2 = '<w:color w:themeColor="accent2" w:val="B5651D"/>';
const ACC3 = '<w:color w:themeColor="accent3" w:val="2F5D8C"/>';
const TEXT2 = '<w:color w:themeColor="text2" w:val="1F3242"/>';
const MAJOR = '<w:rFonts w:asciiTheme="majorHAnsi" w:hAnsiTheme="majorHAnsi"/>';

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
    "word/theme/theme1.xml": THEME,
    "docProps/core.xml": coreProps(title),
    "docProps/app.xml": APP_PROPS,
    ...extra,
  };
  const zipped = {};
  for (const [k, v] of Object.entries(files)) zipped[k] = strToU8(v);
  mkdirSync("fixtures", { recursive: true });
  writeFileSync(
    `fixtures/${name}`,
    zipSync(zipped, { level: 6, mtime: new Date("2026-12-16T00:00:00Z") }),
  );
  console.log("wrote fixtures/" + name);
}

// ---------------------------------------------------------------------------
// 1. PLAIN SINGLE COLUMN, IN COLOUR
// Shape 1 from spike 1, with: Title style on the name, accent-ruled section
// headings, an accent-coloured bullet glyph (numId 1), and a SECOND list in
// the same document that is DECIMAL (numId 2) so numbering continuity after
// an insertion is observable rather than argued about.
// Run-splitting causes carried over from spike 1: proofErr pairs, a mid-word
// split, a bold span mid-sentence, a lone-space run.
// ---------------------------------------------------------------------------
{
  const body = [
    p(r("Dana Whitfield-Acheson"), { style: "Title" }),
    p(
      splitRuns(
        "Fernhollow, OR  |  dana.whitfield-acheson@example.com  |  (555) 0147",
        [15, 17],
        [ACC2 + SMALL, ACC2 + SMALL, ACC2 + SMALL],
      ),
      { pPr: '<w:spacing w:before="40" w:after="160"/>' },
    ),
    p(r("Summary"), { style: "Heading1" }),
    p(
      splitRuns(
        "Operations analyst with nine years in regional freight scheduling, reporting into the planning lead at Vantrell Freight and partnering with depot supervisors across four states.",
        [100, 104, 121, 126],
        [],
        { 1: { before: SPELL_START }, 2: { after: SPELL_END }, 3: { rsid: true } },
      ),
    ),
    p(r("Experience"), { style: "Heading1" }),
    p(r("Senior Operations Analyst, Vantrell Freight", B + TEXT2) + r("  —  Fernhollow, OR  —  2021–2026", GRAY + SMALL), { style: "Heading2" }),
    // bullet A -- bold "18%" inside the sentence
    p(
      splitRuns(
        "Rebuilt the weekly load-planning model, cutting empty-mile cost by 18% across the Fernhollow depot network.",
        [67, 70],
        [null, B + ACC1, null],
      ),
      { style: "ListParagraph", numId: 1 },
    ),
    // bullet B -- lone-space run and a mid-word split at "Coordinat|ed"
    p(
      splitRuns(
        "Coordinated a twelve-person dispatch team through a carrier-management system migration with no missed service windows.",
        [9, 11, 12],
        [],
      ),
      { style: "ListParagraph", numId: 1 },
    ),
    // bullet C -- the INSERTION ANCHOR for the straightforward case
    p(r("Authored the depot escalation runbook now used by all four regional planners."), { style: "ListParagraph", numId: 1 }),
    p(r("Logistics Analyst, Quillmark Analytics", B + TEXT2) + r("  —  Baysend, OR  —  2017–2021", GRAY + SMALL), { style: "Heading2" }),
    p(
      splitRuns(
        "Built the reporting pack the planning team still runs every Monday, replacing four hand-maintained spreadsheets.",
        [48, 53],
        [],
        { 1: { before: GRAM_START, after: GRAM_END } },
      ),
      { style: "ListParagraph", numId: 1 },
    ),
    // A second-level bullet (ilvl 1) under it: an insertion must copy ilvl too.
    p(r("Standardised the carrier scorecard inputs across both depots."), { style: "ListParagraph", numId: 1, ilvl: 1 }),
    p(r("Selected achievements"), { style: "Heading1" }),
    // DECIMAL list. Insert into the MIDDLE of this and the items after it
    // must renumber, not restart.
    p(r("Cut depot overtime spend by a fifth in the first full planning cycle."), { style: "ListParagraph", numId: 2 }),
    p(r("Took the regional on-time rate from 91% to 96% over two years."), { style: "ListParagraph", numId: 2 }),
    p(r("Trained eleven planners on the new scheduling model."), { style: "ListParagraph", numId: 2 }),
    p(r("Skills"), { style: "Heading1" }),
    p(r("Tools:  ", B + ACC3 + SMALL) + r("SQL, Python, route optimisation, carrier contract analysis, Tableau", SMALL)),
    p(r("Domains:  ", B + ACC3 + SMALL) + r("regional freight, depot planning, carrier management", SMALL)),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.S. Industrial Engineering, Cantrell State University", B + TEXT2) + r("  —  2017", GRAY + SMALL)),
    SECT_PLAIN,
  ].join("");
  pack("1-plain-colour.docx", doc(body), "Dana Whitfield-Acheson - resume");
}

// ---------------------------------------------------------------------------
// 2. TWO-COLUMN FLOW, IN COLOUR
// Text FLOWS between columns: nothing in the file says which column a
// paragraph lands in. Note the banner paragraph whose <w:pPr> carries a
// <w:sectPr> -- that is a section boundary living INSIDE a paragraph, and
// inserting after it puts the new content in the NEXT section. The spike
// probes that on purpose (see out/hazard-sectpr.txt).
// ---------------------------------------------------------------------------
{
  const colSect = `<w:sectPr w:rsidR="${rsid()}"><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="432" w:equalWidth="1"/><w:docGrid w:linePitch="360"/></w:sectPr>`;
  const bannerSect = `<w:p w:rsidR="${rsid()}" w:rsidRDefault="${rsid()}"><w:pPr><w:sectPr w:rsidR="${rsid()}"><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr></w:pPr></w:p>`;

  const body = [
    p(r("Priya Ramanathan-Boyle"), { style: "Title" }),
    p(r("Product Designer  |  priya.ramanathan-boyle@example.com  |  (555) 0162", ACC2 + SMALL), { pPr: '<w:spacing w:before="40" w:after="160"/>' }),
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
      { style: "ListParagraph", numId: 1 },
    ),
    p(
      splitRuns(
        "Ran a fortnightly usability cadence with eight adjusters and turned the findings into a shared component library.",
        [40, 45, 46],
        [null, B + ACC1, null, null],
      ),
      { style: "ListParagraph", numId: 1 },
    ),
    p(r("Tools"), { style: "Heading1" }),
    p(r("Figma, Protopie, Dovetail, HTML/CSS, design tokens, accessibility audits", SMALL)),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.A. Human-Computer Interaction, Marrowfield College", B + TEXT2) + r("  —  2016", GRAY + SMALL)),
    colSect,
  ].join("");
  pack("2-two-column-colour.docx", doc(body), "Priya Ramanathan-Boyle - resume");
}

// ---------------------------------------------------------------------------
// 3. TABLE LAYOUT, IN COLOUR (the common "designer resume" structure)
// Shaded fixed-width sidebar plus a wide main column. Cell widths are fixed
// (tblLayout fixed + tcW dxa) so longer content makes the cell TALLER, never
// wider -- the growth has to go somewhere and here it goes down the page.
// ---------------------------------------------------------------------------
{
  const side = [
    p(r("Contact", B + ACC1 + SMALL), { pPr: '<w:spacing w:after="40"/>' }),
    p(r("marcus.oyelaran@example.com", GRAY + SMALL), { pPr: '<w:spacing w:after="0"/>' }),
    p(r("(555) 0188", GRAY + SMALL), { pPr: '<w:spacing w:after="0"/>' }),
    p(r("Thessaly, NM", GRAY + SMALL), { pPr: '<w:spacing w:after="120"/>' }),
    p(r("Skills", B + ACC1 + SMALL), { pPr: '<w:spacing w:after="40"/>' }),
    p(r("Kubernetes", SMALL), { style: "ResumeBullet" }),
    p(r("Terraform", SMALL), { style: "ResumeBullet" }),
    p(r("Go, Python", SMALL), { style: "ResumeBullet" }),
    // ANCHOR: last skill in a sidebar list whose bullet comes from the STYLE
    // (ResumeBullet carries numId 4), not from a w:numPr on the paragraph.
    p(r("Incident command", SMALL), { style: "ResumeBullet" }),
  ].join("");

  const main = [
    p(r("Marcus Oyelaran"), { style: "Title" }),
    p(r("Site Reliability Engineer", ACC2), { pPr: '<w:spacing w:before="0" w:after="120"/>' }),
    p(r("Experience"), { style: "Heading1" }),
    p(r("Senior SRE, Cobalt Field Systems", B + TEXT2) + r("  —  2022–2026", GRAY + SMALL), { style: "Heading2" }),
    p(
      splitRuns(
        "Took the platform from 99.5% to 99.95% availability by rebuilding the deployment pipeline and introducing progressive rollouts.",
        [22, 28, 32, 40],
        [null, B + ACC1, null, B + ACC1, null],
      ),
      { style: "ListParagraph", numId: 1 },
    ),
    p(
      splitRuns(
        "Acted as incident commander for twenty-two Sev1 events and wrote the postmortem template the whole platform group now uses.",
        [42, 46, 47],
        [],
        { 1: { before: SPELL_START, after: SPELL_END } },
      ),
      { style: "ListParagraph", numId: 1 },
    ),
    p(r("SRE, Vantrell Freight", B + TEXT2) + r("  —  2019–2022", GRAY + SMALL), { style: "Heading2" }),
    p(r("Cut nightly batch failures by two thirds by moving scheduling onto a queue with idempotent retries."), { style: "ListParagraph", numId: 1 }),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.S. Computer Science, Cantrell State University", B + TEXT2) + r("  —  2019", GRAY + SMALL)),
  ].join("");

  const body =
    tbl([2880, 6480], [[tc(2880, side, '<w:shd w:val="clear" w:color="auto" w:fill="EEF2F6" w:themeFill="background2"/>'), tc(6480, main)]]) +
    p("") +
    SECT_PLAIN;
  pack("3-table-colour.docx", doc(body), "Marcus Oyelaran - resume");
}

// ---------------------------------------------------------------------------
// 4. TEXT BOXES, IN COLOUR -- the shape Nicole judged unacceptable in spike 1
// Box A is FIXED height (no spAutoFit): content past cy is clipped with no
// error anywhere. Box B uses spAutoFit and grows. The body of each box
// appears TWICE in document.xml, once under mc:Choice (DrawingML) and once
// under mc:Fallback (VML), verified against genuine Word output in spike 1.
// ---------------------------------------------------------------------------
{
  const boxA = [
    p(r("Noor Haddad-Lindqvist", B + MAJOR + TEXT2 + '<w:sz w:val="30"/><w:szCs w:val="30"/>'), { pPr: '<w:spacing w:after="0"/>' }),
    p(r("Technical Program Manager", ACC1 + SMALL), { pPr: '<w:spacing w:after="0"/>' }),
    p(r("noor.haddad-lindqvist@example.com", GRAY + SMALL), { pPr: '<w:spacing w:after="0"/>' }),
    p(r("(555) 0173  |  Baysend, OR", GRAY + SMALL), { pPr: '<w:spacing w:after="0"/>' }),
  ].join("");

  const boxB = [
    p(r("Core strengths", B + ACC1 + SMALL), { pPr: '<w:spacing w:after="40"/>' }),
    p(
      splitRuns(
        "Cross-team delivery planning, vendor management, risk reporting to executives, and hardware/software launch coordination.",
        [38, 42, 56],
        [null, B, null, null],
      ),
      { style: "ListParagraph", numId: 1 },
    ),
  ].join("");

  const body = [
    p(
      textBox({
        id: 2, name: "Header Box", cx: 5943600, cy: 1097280,
        posXEmu: 0, posYEmu: 0, body: boxA,
        autoFit: false, // FIXED height: overflow is clipped silently
      }),
    ),
    p(r("")), p(r("")), p(r("")),
    p(r("Experience"), { style: "Heading1" }),
    p(r("Technical Program Manager, Thessaly Robotics", B + TEXT2) + r("  —  2020–2026", GRAY + SMALL), { style: "Heading2" }),
    p(
      splitRuns(
        "Ran the launch program for three hardware generations, holding schedule across six engineering teams and two contract manufacturers.",
        [52, 56, 77],
        [],
        { 1: { before: SPELL_START, after: SPELL_END }, 2: { rsid: true } },
      ),
      { style: "ListParagraph", numId: 1 },
    ),
    p(r("Built the dependency-tracking process the hardware org still uses for every gate review."), { style: "ListParagraph", numId: 1 }),
    p(
      textBox({
        id: 3, name: "Strengths Box", cx: 2971800, cy: 1371600,
        posXEmu: 3200400, posYEmu: 228600, body: boxB,
        autoFit: true, // grows to fit, but pushes whatever it wraps
      }),
    ),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.Eng. Mechanical Engineering, Marrowfield College", B + TEXT2) + r("  —  2014", GRAY + SMALL)),
    SECT_PLAIN,
  ].join("");
  pack("4-text-box-colour.docx", doc(body), "Noor Haddad-Lindqvist - resume");
}

// ---------------------------------------------------------------------------
// 5. GOOGLE DOCS EXPORT, IN COLOUR
// Google's habits: no rsid/proofErr, a FULL explicit <w:rPr> on every run,
// explicit <w:pPr> on every paragraph, xml:space="preserve" nearly
// everywhere, and <w:hyperlink> wrapping runs mid-sentence. The full
// explicit rPr is what makes the "forgot the run rPr" failure mode LOUD
// here: an inserted run with no rPr falls back to docDefaults, which is a
// different font size and colour from every neighbouring run.
// ---------------------------------------------------------------------------
{
  const GD = (extra = "") =>
    `<w:rFonts w:ascii="Calibri" w:eastAsia="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:color w:val="1F3242"/><w:sz w:val="22"/><w:szCs w:val="22"/>${extra}`;
  // Google writes a full explicit pPr and rPr on everything; orderProps keeps
  // the hand-written composition in ECMA-376 child order (and drops the
  // earlier of any duplicated child), which is what a real export does.
  const gp = (inner, extra = "") =>
    `<w:p><w:pPr>${orderProps(`<w:spacing w:before="0" w:after="0" w:line="276" w:lineRule="auto"/>${extra}<w:rPr>${orderProps(GD(), "rPr")}</w:rPr>`, "pPr")}</w:pPr>${inner}</w:p>`;
  const gr = (t, extra = "") =>
    `<w:r><w:rPr>${orderProps(GD(extra), "rPr")}</w:rPr><w:t xml:space="preserve">${t}</w:t></w:r>`;
  const GBULLET = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:left="360" w:hanging="216"/>';
  const GHEAD = '<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="2" w:color="1F7A6B"/></w:pBdr><w:spacing w:before="240" w:after="40" w:line="276" w:lineRule="auto"/>';

  const body = [
    gp(gr("Theo Brennan-Wu", '<w:b/><w:color w:val="1F3242"/><w:sz w:val="36"/><w:szCs w:val="36"/>')),
    gp(
      gr("theo.brennan-wu@example.com", '<w:color w:val="1155CC"/><w:u w:val="single"/>') +
        gr(" · (555) 0109 · Fernhollow, OR", '<w:color w:val="B5651D"/>'),
    ),
    gp(gr("SUMMARY", '<w:b/><w:color w:val="1F7A6B"/>'), GHEAD),
    gp(
      gr("Data engineer with seven years building ") +
        gr("batch and streaming", "<w:b/>") +
        gr(" pipelines, most recently the ") +
        gr("customer-events platform", "<w:i/>") +
        gr(" at Quillmark Analytics."),
    ),
    gp(gr("EXPERIENCE", '<w:b/><w:color w:val="1F7A6B"/>'), GHEAD),
    gp(gr("Senior Data Engineer, Quillmark Analytics — 2022–2026", "<w:b/>")),
    gp(
      gr("Migrated the nightly warehouse load to ") +
        `<w:hyperlink r:id="rId4"><w:r><w:rPr>${orderProps(GD('<w:color w:val="1155CC"/><w:u w:val="single"/>'), "rPr")}</w:rPr><w:t xml:space="preserve">dbt</w:t></w:r></w:hyperlink>` +
        gr(", cutting the critical path from six hours to ninety minutes."),
      GBULLET,
    ),
    gp(
      gr("Owned the on-call rota for the ingestion platform and reduced paging volume ") +
        gr("by half", "<w:b/>") +
        gr(" over two quarters."),
      GBULLET,
    ),
    gp(gr("Data Engineer, Birchgate Health Partners — 2019–2022", "<w:b/>")),
    gp(gr("Built the claims-event pipeline that now backs every operational dashboard in the business."), GBULLET),
    gp(gr("SKILLS", '<w:b/><w:color w:val="1F7A6B"/>'), GHEAD),
    gp(gr("Python, SQL, dbt, Airflow, Kafka, BigQuery, Terraform")),
    gp(gr("EDUCATION", '<w:b/><w:color w:val="1F7A6B"/>'), GHEAD),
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

// ---------------------------------------------------------------------------
// 6. FIXED-HEIGHT TABLE ROW -- the ticket's "fixed-height container"
// A banner row and a sidebar row, both with <w:trHeight w:hRule="exact">.
// This is the OTHER fixed-height container, and it is more common in real
// resume templates than a text box because Word's own "resume" templates and
// most Etsy/Canva .docx templates are built on exact-height table rows.
// Behaviour is the same as a text box: content taller than the row is
// clipped, with nothing in the file to say so.
// ---------------------------------------------------------------------------
{
  const bannerCell = tc(
    9360,
    [
      p(r("Imogen Castellanos-Reid", B + MAJOR + '<w:color w:val="FFFFFF" w:themeColor="background1"/><w:sz w:val="40"/><w:szCs w:val="40"/>'), { pPr: '<w:spacing w:before="60" w:after="0"/>' }),
      p(r("Clinical Data Manager  |  imogen.castellanos-reid@example.com  |  (555) 0121", '<w:color w:val="EEF2F6"/>' + SMALL), { pPr: '<w:spacing w:after="0"/>' }),
    ].join(""),
    '<w:shd w:val="clear" w:color="auto" w:fill="1F3242" w:themeFill="text2"/>',
  );
  // 980 twips = 49pt of inner height for two lines of 20pt + 9.5pt: a real
  // template's banner, with about one line of slack and no more.
  const bannerRow = trExact(bannerCell, 980);

  const sidebar = [
    p(r("Certifications", B + ACC1 + SMALL), { pPr: '<w:spacing w:after="40"/>' }),
    p(r("CCDM, 2021", SMALL), { style: "ListParagraph", numId: 1 }),
    p(r("SAS Base Programmer", SMALL), { style: "ListParagraph", numId: 1 }),
    // ANCHOR: last item in a list inside an EXACT-height row.
    p(r("GCP (ICH E6 R2)", SMALL), { style: "ListParagraph", numId: 1 }),
  ].join("");
  const mainCol = [
    p(r("Experience"), { style: "Heading1" }),
    p(r("Clinical Data Manager, Birchgate Health Partners", B + TEXT2) + r("  —  2021–2026", GRAY + SMALL), { style: "Heading2" }),
    p(r("Ran data management for four phase-III studies, none of which missed a database-lock date."), { style: "ListParagraph", numId: 1 }),
    p(r("Rewrote the edit-check library, cutting query volume by a third across the portfolio."), { style: "ListParagraph", numId: 1 }),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.Sc. Biostatistics, Cantrell State University", B + TEXT2) + r("  —  2015", GRAY + SMALL)),
  ].join("");
  // 3840 twips = 192pt, against an estimated 183pt of content in the main
  // cell: under one line of slack, which is how template rows are actually
  // sized (the template author dragged the row to fit their own text).
  const contentRow = trExact(
    tc(2880, sidebar, '<w:shd w:val="clear" w:color="auto" w:fill="EEF2F6" w:themeFill="background2"/>') + tc(6480, mainCol),
    3840,
  );

  const body =
    tblRaw([9360], bannerRow) +
    p("", { pPr: '<w:spacing w:after="0"/>' }) +
    tblRaw([2880, 6480], contentRow) +
    p("") +
    SECT_PLAIN;
  pack("6-exact-height-row.docx", doc(body), "Imogen Castellanos-Reid - resume");
}

// ---------------------------------------------------------------------------
// 7. ALREADY AT THE PAGE BOUNDARY
// A single-column resume written to end within about one line of the bottom
// of page 1, with the Education heading as the last section. This is the
// fixture whose only job is to answer "what does one more bullet do to the
// page", and it is the most common real-world shape there is: people trim
// their resume until it fits on one page and then stop.
// ---------------------------------------------------------------------------
{
  const bullet = (t, ilvl = 0) => p(r(t), { style: "ListParagraph", numId: 1, ilvl });
  const body = [
    p(r("Sunil Abeyratne-Marsh"), { style: "Title" }),
    p(r("Fernhollow, OR  |  sunil.abeyratne-marsh@example.com  |  (555) 0134", ACC2 + SMALL), { pPr: '<w:spacing w:before="40" w:after="140"/>' }),
    p(r("Summary"), { style: "Heading1" }),
    p(r("Finance systems lead with eleven years across close automation, reporting platforms and controls remediation for mid-market manufacturers. Known for taking a broken month-end and making it boring.")),
    p(r("Experience"), { style: "Heading1" }),
    p(r("Finance Systems Lead, Cobalt Field Systems", B + TEXT2) + r("  —  2022–2026", GRAY + SMALL), { style: "Heading2" }),
    bullet("Cut the month-end close from eleven working days to five by rebuilding the consolidation workflow and retiring nineteen manual journals."),
    bullet("Led the ERP reporting migration for four business units with no restatement and no missed filing."),
    bullet("Built the controls evidence pack that took the external audit from twelve findings to two."),
    bullet("Chaired the finance change board and cleared a two-year backlog of system requests in nine months."),
    p(r("Senior Finance Systems Analyst, Vantrell Freight", B + TEXT2) + r("  —  2018–2022", GRAY + SMALL), { style: "Heading2" }),
    bullet("Automated the intercompany reconciliation that three analysts had been running by hand every month."),
    bullet("Rolled out driver-based forecasting to nine depots and cut forecast error by a third."),
    bullet("Wrote the month-end runbook the finance team still works from today."),
    bullet("Ran the quarterly forecast cycle for a 180-person finance organisation across three legal entities."),
    p(r("Finance Analyst, Quillmark Analytics", B + TEXT2) + r("  —  2015–2018", GRAY + SMALL), { style: "Heading2" }),
    bullet("Owned the management pack for a 400-person business and shortened its production cycle by four days."),
    bullet("Rebuilt the cost allocation model that had gone unreviewed for six years, and documented every driver in it so the next analyst would not have to."),
    bullet("Took over the weekly cash flow report and automated the three spreadsheets feeding it."),
    bullet("Supported the year-end audit as the finance team's single point of contact for systems questions."),
    p(r("Earlier"), { style: "Heading1" }),
    p(r("Financial Analyst, Marrowfield Manufacturing", B + TEXT2) + r("  —  2013–2015", GRAY + SMALL), { style: "Heading2" }),
    bullet("Built the first standard cost model the plant had ever had and ran it through two annual cycles."),
    bullet("Produced the weekly production variance pack read by the plant leadership team."),
    p(r("Skills"), { style: "Heading1" }),
    p(r("Systems:  ", B + ACC3 + SMALL) + r("NetSuite, Workday Adaptive, Power BI, Alteryx, SQL", SMALL)),
    p(r("Practice:  ", B + ACC3 + SMALL) + r("close automation, SOX controls, forecasting, systems migration, audit support", SMALL)),
    p(r("Education"), { style: "Heading1" }),
    p(r("B.A. Accounting, Marrowfield College", B + TEXT2) + r("  —  2015", GRAY + SMALL)),
    SECT_PLAIN,
  ].join("");
  pack("7-page-boundary.docx", doc(body), "Sunil Abeyratne-Marsh - resume");
}
