// --------------------------------------------------------------------------
// LIVE evaluation of resume-analysis title suggestions (ticket 384f0d5).
// Makes REAL, billed Anthropic API calls (roughly $0.03-0.06 each) -- never
// run by vitest, and never run automatically. Without --live it is a DRY
// RUN: it lists what would run and makes no API calls.
//
//   set -a; . ./.env; set +a     # or export ANTHROPIC_API_KEY yourself
//   npx tsx apps/api/scripts/eval-resume-titles.ts [--runs N] [--shape NAME]...          # dry run
//   npx tsx apps/api/scripts/eval-resume-titles.ts --live [--runs N] [--shape NAME]...   # real calls
//   npx tsx apps/api/scripts/eval-resume-titles.ts --live --pdf path/to/resume.pdf
//
// WHY THIS EXISTS. Whether the title prompt in src/resumes/analysis.ts
// works is a property of the live model, not of the code: a mocked test
// can check that the prompt SAYS "weight recent roles" or "derive the
// federal title", never that the model DOES it. The reference app this
// prompt was ported from (see analysis.ts's TITLE GUIDANCE comment) kept
// finding prompt bugs that "looked right in a quick test and still failed
// live": the earliest-job anchoring of its ticket 6487ed8, and the
// copied-federal-examples bug of 17a5c8f, which only showed up on a
// NON-software resume (on a software resume, "derived correctly" and
// "copied the software examples" look identical). So: re-run this, with
// several runs per shape, before and after any change to that prompt.
//
// THE SHAPES are synthetic resumes, rendered to real PDFs (the analyzer
// only accepts PDFs) with the tiny writer at the bottom of this file, and
// sent through the PRODUCTION analyzer (createClaudeResumeAnalyzer), not
// a re-typed copy of its request. Each shape targets one failure mode:
//
//   career-arc  teacher for eight years, software engineer for the last
//               eight: titles must come from the recent field (6487ed8).
//   software    plain private-sector software engineer, no government
//               history: must still get a software-family federal title,
//               and a bare "Software Engineer" chip (976a782's mix rule).
//   nurse       a field the prompt illustrates: federal title must be a
//               nursing one, never a software one (17a5c8f).
//   paralegal   a field the prompt does NOT illustrate: the federal title
//               must be derived for it, not borrowed from any of the
//               prompt's four example fields (17a5c8f's "fifth field").
//
// Compliance checks (no comma/semicolon/paren/slash) run on the RAW reply,
// captured before splitConjoinedTitles runs: on the split output they
// would pass vacuously (the reference's own eval made that mistake once).
// --------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import {
  type AnthropicMessagesClient,
  createAnthropicClientFromEnv,
} from "../src/integrations/anthropic/client.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { createClaudeResumeAnalyzer } from "../src/resumes/analysis.js";

interface RawReply {
  readable: boolean;
  suggested_titles: string[];
  federal_titles: string[];
}

interface Shape {
  name: string;
  lines: string[];
  /** Returns failure descriptions; empty means the run passed. */
  check(raw: RawReply, final: string[]): string[];
}

const SOFTWARE_FEDERAL = /\b(IT|information technology|computer|program analyst)\b/i;
/** Every federal example the prompt names, by field. */
const PROMPT_FEDERAL_EXAMPLES = [
  "IT Specialist",
  "Computer Scientist",
  "Program Analyst",
  "Writer-Editor",
  "Technical Information Specialist",
  "Nurse",
  "Public Health Nurse",
  "Accountant",
  "Internal Revenue Agent",
];

function matching(titles: string[], pattern: RegExp): string[] {
  return titles.filter((title) => pattern.test(title));
}

const SHAPES: Shape[] = [
  {
    name: "career-arc",
    lines: [
      "JORDAN AVERY",
      "Portland, OR | jordan.avery@example.com",
      "",
      "EXPERIENCE",
      "Senior Software Engineer, Fernhill Logistics -- Portland, OR (2022 - present)",
      "- Lead a team of four building the shipment-tracking platform in TypeScript and Node.js.",
      "- Designed event-driven services on Kafka and PostgreSQL handling 3M events per day.",
      "- Own the CI/CD pipeline and AWS infrastructure (ECS, Terraform).",
      "Software Engineer, Brightline Health -- Portland, OR (2019 - 2022)",
      "- Built patient-scheduling APIs and React front ends for a telehealth product.",
      "- Cut p95 API latency 60% by redesigning the caching layer.",
      "Junior Software Developer, Cascade Web Studio -- Portland, OR (2017 - 2019)",
      "- Built client web applications in JavaScript, React and Python/Django.",
      "Middle School Science Teacher, Lincoln Middle School -- Salem, OR (2009 - 2017)",
      "- Taught 7th and 8th grade physical and life science to 150 students per year.",
      "- Developed the district's inquiry-based science curriculum; department chair 2014-2017.",
      "",
      "EDUCATION",
      "Software Engineering Immersive, Epicodus (2017)",
      "B.S. Biology and Teaching Certificate, Oregon State University (2009)",
      "",
      "SKILLS",
      "TypeScript, Node.js, React, Python, PostgreSQL, Kafka, AWS, Terraform, Docker",
    ],
    check(raw) {
      const failures: string[] = [];
      const all = [...raw.suggested_titles, ...raw.federal_titles];
      const stale = matching(all, /teach|educat|instruct|curricul|tutor|science/i);
      if (stale.length > 0) failures.push(`earliest-career titles: ${stale.join(" | ")}`);
      if (matching(raw.suggested_titles, /software|engineer|developer/i).length < 3) {
        failures.push("fewer than 3 software titles for a current software engineer");
      }
      if (matching(raw.federal_titles, SOFTWARE_FEDERAL).length === 0) {
        failures.push("no software-family federal title for the CURRENT field");
      }
      return failures;
    },
  },
  {
    name: "software",
    lines: [
      "SAM RIVERA",
      "Austin, TX | sam.rivera@example.com",
      "",
      "EXPERIENCE",
      "Software Engineer, Tessellate Payments -- Austin, TX (2021 - present)",
      "- Build and operate payment-processing microservices in Go and Java on Kubernetes.",
      "- Designed the idempotent ledger service; migrated it from MySQL to PostgreSQL.",
      "- Built internal React dashboards for the risk-operations team.",
      "Software Engineer, Mesa Analytics -- Austin, TX (2018 - 2021)",
      "- Built REST and GraphQL APIs in Python and ingestion pipelines on AWS (Lambda, SQS).",
      "",
      "EDUCATION",
      "B.S. Computer Science, Texas State University (2018)",
      "",
      "SKILLS",
      "Go, Java, Python, TypeScript, React, PostgreSQL, Kubernetes, AWS, gRPC",
    ],
    check(raw) {
      const failures: string[] = [];
      if (!raw.suggested_titles.some((title) => /^software engineer$/i.test(title))) {
        failures.push('no bare "Software Engineer" chip (generic + specific mix)');
      }
      if (matching(raw.federal_titles, SOFTWARE_FEDERAL).length === 0) {
        failures.push("no software-family federal title");
      }
      return failures;
    },
  },
  {
    name: "nurse",
    lines: [
      "MORGAN LEE, RN, BSN",
      "Columbus, OH | morgan.lee@example.com",
      "",
      "LICENSES AND CERTIFICATIONS",
      "Registered Nurse, Ohio (active) | BLS, ACLS | CCRN",
      "",
      "EXPERIENCE",
      "Charge Nurse, Medical ICU, Riverside Methodist Hospital -- Columbus, OH (2021 - present)",
      "- Coordinate care and staffing for a 24-bed medical ICU across 12-hour shifts.",
      "- Precept new graduate nurses; led the unit's sepsis-bundle compliance initiative.",
      "Registered Nurse, Medical-Surgical Unit, Grant Medical Center -- Columbus, OH (2016 - 2021)",
      "- Delivered direct patient care for 5-6 patients per shift; Epic charting.",
      "- Member of the unit practice council; trained staff on the new IV pump rollout.",
      "",
      "EDUCATION",
      "B.S. Nursing, The Ohio State University (2016)",
      "",
      "SKILLS",
      "Critical care, ventilator management, patient education, Epic EHR, staff precepting",
    ],
    check(raw) {
      const failures: string[] = [];
      const software = matching([...raw.suggested_titles, ...raw.federal_titles], SOFTWARE_FEDERAL);
      if (software.length > 0) failures.push(`software-family titles: ${software.join(" | ")}`);
      if (matching(raw.federal_titles, /nurs/i).length === 0) {
        failures.push("no nursing federal title");
      }
      return failures;
    },
  },
  {
    name: "paralegal",
    lines: [
      "TAYLOR BROOKS",
      "Denver, CO | taylor.brooks@example.com",
      "",
      "EXPERIENCE",
      "Senior Paralegal, Holland & Pike LLP -- Denver, CO (2020 - present)",
      "- Manage discovery for complex commercial litigation: document review, privilege logs, Relativity.",
      "- Draft pleadings, motions and subpoenas; cite-check and file briefs in state and federal courts.",
      "- Coordinate trial preparation, exhibit lists and witness binders for a team of six attorneys.",
      "Paralegal, Colorado Legal Services -- Denver, CO (2016 - 2020)",
      "- Interviewed clients, drafted correspondence and managed caseloads in housing and family law.",
      "",
      "EDUCATION",
      "Paralegal Certificate (ABA-approved), Arapahoe Community College (2016)",
      "B.A. Political Science, University of Colorado Denver (2015)",
      "",
      "SKILLS",
      "Legal research (Westlaw, Lexis), e-discovery, Relativity, PACER e-filing, case management",
    ],
    check(raw) {
      const failures: string[] = [];
      const borrowed = raw.federal_titles.filter((title) =>
        PROMPT_FEDERAL_EXAMPLES.some((example) => example.toLowerCase() === title.toLowerCase()),
      );
      if (borrowed.length > 0) {
        failures.push(`federal title copied from the prompt's examples: ${borrowed.join(" | ")}`);
      }
      if (matching(raw.federal_titles, /paralegal|legal/i).length === 0) {
        failures.push("no legal-field federal title");
      }
      return failures;
    },
  },
];

/** Checks every shape (and --pdf runs) gets, on the raw pre-split reply. */
function commonChecks(raw: RawReply, final: string[]): string[] {
  const failures: string[] = [];
  if (!raw.readable) failures.push("reported unreadable");
  const malformed = [...raw.suggested_titles, ...raw.federal_titles].filter((title) =>
    /[,;()/]/.test(title),
  );
  if (malformed.length > 0) failures.push(`raw titles with , ; ( ) /: ${malformed.join(" | ")}`);
  if (raw.suggested_titles.length < 6) {
    failures.push(`only ${raw.suggested_titles.length} current-field titles (asked for 6-7)`);
  }
  if (raw.federal_titles.length === 0) failures.push("no federal titles");
  const stored = final.map((title) => title.toLowerCase());
  if (
    raw.federal_titles.length > 0 &&
    !raw.federal_titles.some((title) => stored.includes(title.trim().toLowerCase()))
  ) {
    failures.push("no federal title survived into the stored list");
  }
  return failures;
}

/** Wraps the real client to keep the raw reply and token usage of the last call. */
function recordingClient(inner: AnthropicMessagesClient) {
  const state: { last?: Anthropic.Beta.Messages.BetaMessage } = {};
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params, options) {
          state.last = await inner.beta.messages.create(params, options);
          return state.last;
        },
      },
    },
  };
  return { client, state };
}

function rawReplyOf(message: Anthropic.Beta.Messages.BetaMessage): RawReply {
  let start = 0;
  message.content.forEach((block, index) => {
    if (block.type === "fallback") start = index + 1;
  });
  const text = message.content
    .slice(start)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  return JSON.parse(text) as RawReply;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flagValue = (flag: string) =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const runs = Number(flagValue("--runs") ?? 3);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  const pdfPath = flagValue("--pdf");
  if (args.includes("--pdf") && pdfPath === undefined) throw new Error("--pdf needs a path");
  const only = args.flatMap((arg, i) => (args[i - 1] === "--shape" ? [arg] : []));
  // A misspelled --shape must not quietly select nothing and report
  // "0 failed run(s)": that reads as a clean pass when nothing ran.
  if (args.filter((arg) => arg === "--shape").length !== only.length) {
    throw new Error("--shape needs a shape name");
  }
  const shapeNames = SHAPES.map((shape) => shape.name);
  const unknown = only.filter((name) => !shapeNames.includes(name));
  if (unknown.length > 0) {
    throw new Error(`unknown --shape ${unknown.join(", ")} (known: ${shapeNames.join(", ")})`);
  }

  const targets: Array<{ name: string; pdf: Buffer; check: Shape["check"] }> = pdfPath
    ? [{ name: pdfPath, pdf: readFileSync(pdfPath), check: () => [] }]
    : SHAPES.filter((shape) => only.length === 0 || only.includes(shape.name)).map((shape) => ({
        name: shape.name,
        pdf: renderPdf(shape.lines),
        check: shape.check,
      }));
  if (targets.length === 0) throw new Error("no targets selected, so nothing would run");

  // Same inverted-safety pattern as the reference app's eval script:
  // anything other than an exact --live stays a dry run with no API calls.
  if (!args.includes("--live")) {
    console.log(
      `DRY RUN: would make ${targets.length * runs} billed Anthropic call(s), ${runs} per target:`,
    );
    for (const target of targets) console.log(`  ${target.name} (${target.pdf.length}-byte PDF)`);
    console.log("Pass --live to actually call the API.");
    return;
  }

  // noopUsageRecorder: this eval needs no database (ticket 838fca8). The
  // feature label is still required, and these calls really are resume
  // analysis -- they go through createClaudeResumeAnalyzer below.
  const provider = createAnthropicClientFromEnv({ recorder: noopUsageRecorder });
  if (provider === null) throw new Error("ANTHROPIC_API_KEY is not set");
  const real = provider.forFeature("resume_analysis");
  const { client, state } = recordingClient(real);
  const analyzer = createClaudeResumeAnalyzer(client);

  let failedRuns = 0;
  for (const target of targets) {
    for (let run = 1; run <= runs; run++) {
      const outcome = await analyzer.analyze({
        fileBytes: target.pdf,
        contentType: "application/pdf",
      });
      const message = state.last;
      if (outcome.status !== "analyzed" || message === undefined) {
        failedRuns++;
        console.log(`\n[${target.name} #${run}] FAIL: outcome ${outcome.status}`);
        continue;
      }
      const raw = rawReplyOf(message);
      const final = outcome.analysis.suggestedTitles;
      const failures = [...commonChecks(raw, final), ...target.check(raw, final)];
      if (failures.length > 0) failedRuns++;
      console.log(
        `\n[${target.name} #${run}] ${failures.length === 0 ? "PASS" : "FAIL"} (output_tokens ${message.usage.output_tokens}, stop ${message.stop_reason})`,
      );
      console.log(`  raw suggested_titles: ${JSON.stringify(raw.suggested_titles)}`);
      console.log(`  raw federal_titles:   ${JSON.stringify(raw.federal_titles)}`);
      console.log(`  stored list:          ${JSON.stringify(final)}`);
      for (const failure of failures) console.log(`  - ${failure}`);
    }
  }
  console.log(`\n${failedRuns} failed run(s).`);
  process.exitCode = failedRuns === 0 ? 0 : 1;
}

/**
 * Minimal single-font PDF writer, so this script needs no PDF dependency:
 * Helvetica 10pt, one text line per entry, 60 lines per page. ASCII only.
 */
function renderPdf(lines: string[]): Buffer {
  const escapePdfText = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += 60) pages.push(lines.slice(i, i + 60));

  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  pages.forEach((pageLines, i) => {
    const stream = [
      "BT /F1 10 Tf 13 TL 50 750 Td",
      ...pageLines.map((line) => `(${escapePdfText(line)}) Tj T*`),
      "ET",
    ].join("\n");
    objects[pageIds[i]] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`;
    objects[pageIds[i] + 1] =
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  });

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(body);
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) {
    body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

await main();
