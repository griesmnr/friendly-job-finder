// The tailoring edits applied in the experiment. These stand in for what the
// Anthropic call in the epic's sibling ticket would return: the user has
// approved a rewrite of specific sentences. They are deliberately a mix of
// LONGER, SHORTER and SAME-LENGTH, because length is what breaks layouts
// (the epic's step 8 "try a tighter version" exists for exactly this).

const D = "word/document.xml";

export const EDITS = {
  "1-plain-single-column.docx": [
    {
      why: "spans 5 runs, 1 distinct rPr, split by a proofErr pair -- the base case",
      at: { part: D, index: 3 },
      find: "Operations analyst with nine years in regional freight scheduling, reporting into the planning lead at Vantrell Freight and partnering with depot supervisors across four states.",
      replace:
        "Supply-chain operations analyst with nine years in regional freight scheduling and network design, reporting into the planning lead at Vantrell Freight and partnering with depot supervisors across four states.",
    },
    {
      why: "spans 3 runs with 2 distinct rPr (bold '18%' sits inside the span)",
      at: { part: D, index: 6 },
      find: "Rebuilt the weekly load-planning model, cutting empty-mile cost by 18% across the Fernhollow depot network.",
      replace:
        "Rebuilt the weekly load-planning model in SQL and Python, cutting empty-mile cost by 18% across the Fernhollow depot network.",
    },
    {
      why: "match starts mid-run and the run boundary falls mid-word (Coordinat|ed)",
      at: { part: D, index: 7 },
      find: "Coordinated a twelve-person dispatch team",
      replace: "Led a twelve-person dispatch team",
    },
  ],
  "2-two-column-cols.docx": [
    {
      why: "5 runs, italic phrase inside the span, in a two-column flow",
      at: { part: D, index: 4 },
      find: "Product designer focused on complex internal tools, most recently the claims console at Birchgate Health Partners, where I owned research through to shipped interaction patterns.",
      replace:
        "Product designer focused on complex internal tools for regulated industries, most recently the claims console at Birchgate Health Partners, where I owned research through to shipped interaction patterns and the design system that backs them.",
    },
    {
      why: "4 runs, bold word inside the span, deliberately MUCH longer to test reflow",
      at: { part: D, index: 7 },
      find: "Ran a fortnightly usability cadence with eight adjusters and turned the findings into a shared component library.",
      replace:
        "Ran a fortnightly usability cadence with eight claims adjusters and a compliance reviewer, and turned the findings into a shared component library now used by three product teams across the claims organisation.",
    },
  ],
  "3-table-layout.docx": [
    {
      why: "5 runs, 2 distinct rPr (two bold metrics inside the span), inside a fixed-width table cell",
      at: { part: D, index: 13 },
      find: "Took the platform from 99.5% to 99.95% availability by rebuilding the deployment pipeline and introducing progressive rollouts.",
      replace:
        "Took the platform from 99.5% to 99.95% availability by rebuilding the deployment pipeline on Kubernetes and introducing progressive rollouts with automated rollback.",
    },
    {
      why: "4 runs split by a proofErr pair, inside a table cell",
      at: { part: D, index: 14 },
      find: "Acted as incident commander for twenty-two Sev1 events and wrote the postmortem template the whole platform group now uses.",
      replace:
        "Acted as incident commander for twenty-two Sev1 events and wrote the postmortem template the platform group now uses.",
    },
  ],
  "4-text-boxes.docx": [
    {
      why: "lives in a text box -- the SAME sentence exists twice (mc:Choice and mc:Fallback)",
      at: { part: D, index: 18 },
      find: "Cross-team delivery planning, vendor management, risk reporting to executives, and hardware/software launch coordination.",
      replace:
        "Cross-team delivery planning, vendor and contract-manufacturer management, risk reporting to executives, and hardware/software launch coordination across multiple product lines.",
    },
    {
      // Two things at once. (1) The target text "Technical Program Manager"
      // ALSO occurs inside the body heading "Technical Program Manager,
      // Thessaly Robotics", so with `at` removed this edit rewrites a
      // heading nobody approved -- run with --unscoped to see it. (2) The
      // replacement wraps to a second line inside a FIXED-HEIGHT text box
      // (no spAutoFit), which Word clips with no error anywhere.
      why: "headline inside a FIXED-HEIGHT text box; also a text that occurs again in a heading",
      at: { part: D, index: 2 },
      find: "Technical Program Manager",
      replace:
        "Senior Technical Program Manager \u2014 Hardware Platform Delivery, Vendor Management and Multi-Site Launch Coordination",
    },
    {
      why: "ordinary body paragraph in the same document, 4 runs",
      at: { part: D, index: 14 },
      find: "Ran the launch program for three hardware generations, holding schedule across six engineering teams and two contract manufacturers.",
      replace:
        "Ran the launch program for three hardware generations, holding schedule across six engineering teams and two contract manufacturers while absorbing a mid-program silicon change.",
    },
  ],
  "5-google-docs-export.docx": [
    {
      why: "5 runs, every run carrying a separately written but identical-looking rPr",
      at: { part: D, index: 3 },
      find: "Data engineer with seven years building batch and streaming pipelines, most recently the customer-events platform at Quillmark Analytics.",
      replace:
        "Data engineer with seven years building batch and streaming pipelines on cloud warehouses, most recently the customer-events platform at Quillmark Analytics.",
    },
    {
      why: "the matched span crosses INTO a <w:hyperlink> run -- Google's signature pattern",
      at: { part: D, index: 6 },
      find: "Migrated the nightly warehouse load to dbt, cutting the critical path from six hours to ninety minutes.",
      replace:
        "Migrated the nightly warehouse load to dbt and Airflow, cutting the critical path from six hours to ninety minutes.",
    },
    {
      why: "3 runs, bold phrase inside the span",
      at: { part: D, index: 7 },
      find: "Owned the on-call rota for the ingestion platform and reduced paging volume by half over two quarters.",
      replace:
        "Owned the on-call rota for the ingestion platform and reduced paging volume by half over two quarters by fixing the three noisiest alert classes.",
    },
  ],
};
