// --------------------------------------------------------------------------
// LIVE verification of the real match-scoring call (ticket dc340aa's
// acceptance criterion: "A real scoring call ... returns a well-formed
// result for a real job description + a real resume"). Makes REAL, billed
// Anthropic API calls -- never run by vitest, and never run automatically.
// Without --live it is a DRY RUN: it prints what would be sent and makes
// no API calls.
//
//   set -a; . ./.env; set +a     # or export ANTHROPIC_API_KEY yourself
//   npx tsx apps/api/scripts/verify-scoring.ts            # dry run
//   npx tsx apps/api/scripts/verify-scoring.ts --live      # 2 real calls
//
// WHY THIS EXISTS. createClaudeScoreJob (src/matching/scoring.ts) is a
// real adaptation of the reference app's makeClaudeScorer, not a drop-in
// port: the cached prefix is a PDF `document` block instead of a text
// block, which is the one part of this port no fake-client unit test can
// actually confirm -- whether the real API accepts a `cache_control`
// breakpoint on a `document` content block the same way it does on a text
// block, and degrades a too-short prefix the same silent way (see
// scoring.ts's own comment on CACHE_MIN_PREFIX_TOKENS). This script sends
// the SAME resume to two different synthetic postings, through the
// PRODUCTION scorer (createClaudeScoreJob), not a re-typed copy of its
// request, so the second call's `cache_read_input_tokens` is also a live
// answer to "did the document-block cache actually warm up".
//
// THE RESUME is synthetic, rendered to a real PDF with the tiny writer at
// the bottom of this file (same technique as scripts/eval-resume-titles.ts,
// which this script otherwise mirrors) -- there is no real person's resume
// checked into this repo to use instead, and this script's job is to prove
// the WIRING works against a live call, not to evaluate scoring quality
// against a real career history (that would be a ticket like aa7bbe1,
// owner:nicole, run against her own resume through the running app).
// --------------------------------------------------------------------------

import {
  type AnthropicMessagesClient,
  createAnthropicClientFromEnv,
} from "../src/integrations/anthropic/client.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { createClaudeScoreJob } from "../src/matching/scoring.js";
import type { NormalizedJob } from "../src/sources/types.js";

const RESUME_LINES = [
  "JORDAN AVERY",
  "Portland, OR",
  "",
  "SUMMARY",
  "Backend software engineer, 6 years, specializing in distributed systems",
  "and API design. Comfortable owning a service from schema to production.",
  "",
  "EXPERIENCE",
  "Senior Software Engineer, Acme Corp (2021-2026)",
  "- Built and operated Node.js/TypeScript microservices handling payments.",
  "- Designed Postgres schemas and migrations for a multi-tenant platform.",
  "- Led migration from a monolith to a queue-based (RabbitMQ) architecture,",
  "  with retries, dead-letter queues, and idempotent consumers.",
  "- Mentored two junior engineers; ran the team's on-call rotation.",
  "",
  "Software Engineer, Globex Inc (2018-2021)",
  "- Implemented REST APIs in Python/Flask for an internal tooling platform.",
  "- Wrote integration tests and set up CI for the team's services.",
  "",
  "EDUCATION",
  "B.S. Computer Science, State University, 2018",
  "",
  "SKILLS",
  "TypeScript, Node.js, Python, PostgreSQL, RabbitMQ, Docker, AWS",
];

function job(overrides: Partial<NormalizedJob> & { title: string }): NormalizedJob {
  return {
    externalId: "verify-scoring",
    dataSource: "greenhouse",
    description: "",
    company: "Example Co",
    jobUrl: "https://example.com/jobs/verify-scoring",
    postedAt: new Date(),
    ...overrides,
  };
}

const JOBS: NormalizedJob[] = [
  job({
    title: "Backend Software Engineer",
    company: "Initech",
    location: "Remote (US)",
    locationType: "remote",
    payType: "salary",
    commitment: "full-time",
    description: [
      "Initech is hiring a Backend Software Engineer to help build our",
      "payments platform. You'll design and operate Node.js/TypeScript",
      "services backed by PostgreSQL, work on schema design and migrations,",
      "and help us move parts of our system to a message-driven",
      "architecture (RabbitMQ or similar) with proper retries and DLQs.",
      "",
      "Requirements: 4+ years of backend engineering experience, strong",
      "SQL/relational database skills, experience with message queues a",
      "plus. We're a mid-size team and expect you to mentor more junior",
      "engineers and take ownership of services end to end.",
    ].join("\n"),
  }),
  job({
    title: "Principal Distributed Systems Architect",
    company: "Hooli",
    location: "San Francisco, CA",
    locationType: "onsite",
    payType: "salary",
    commitment: "full-time",
    description: [
      "Hooli is looking for a Principal Distributed Systems Architect to",
      "define the technical strategy for our planet-scale infrastructure.",
      "15+ years of experience designing globally distributed systems",
      "serving billions of requests/day is required, along with a track",
      "record of setting technical direction across dozens of teams and",
      "presenting to the executive staff. Deep expertise in consensus",
      "protocols, multi-region data replication, and large-scale capacity",
      "planning is mandatory.",
    ].join("\n"),
  }),
];

/**
 * Minimal single-font PDF writer, so this script needs no PDF dependency --
 * same technique as scripts/eval-resume-titles.ts's renderPdf (not shared
 * as a module between the two scripts: it's ~30 lines and each script's
 * own copy is easier to read standalone than a new shared file for it).
 */
function renderPdf(lines: string[]): Buffer {
  const escapePdfText = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = [
    "BT /F1 10 Tf 13 TL 50 750 Td",
    ...lines.map((line) => `(${escapePdfText(line)}) Tj T*`),
    "ET",
  ].join("\n");

  const objects: string[] = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = "<< /Type /Pages /Kids [4 0 R] /Count 1 >>";
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[4] =
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>";
  objects[5] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;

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

/** Wraps a real client so each call's usage is printed as it comes back --
 * createClaudeScoreJob itself never exposes usage (ScoredJobFields has no
 * such field), so this is purely for this script's own output. */
function withUsageLogging(client: AnthropicMessagesClient): AnthropicMessagesClient {
  return {
    beta: {
      messages: {
        async create(params, options) {
          const response = await client.beta.messages.create(params, options);
          console.log(
            `  [usage] input_tokens=${response.usage.input_tokens} ` +
              `cache_read_input_tokens=${response.usage.cache_read_input_tokens ?? 0} ` +
              `cache_creation_input_tokens=${response.usage.cache_creation_input_tokens ?? 0} ` +
              `output_tokens=${response.usage.output_tokens} stop_reason=${response.stop_reason}`,
          );
          return response;
        },
      },
    },
  };
}

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  const resumeBytes = renderPdf(RESUME_LINES);

  console.log(`Synthetic resume: ${resumeBytes.length} bytes, ${RESUME_LINES.length} lines.`);
  console.log(`Jobs to score: ${JOBS.map((j) => `${j.title} @ ${j.company}`).join(", ")}`);

  if (!live) {
    console.log("\nDry run only (pass --live to make real Anthropic API calls).");
    return;
  }

  // noopUsageRecorder: a hand-run verification script needs no database
  // (ticket 838fca8), but it still has to name its feature -- these calls
  // go through the production scoring path.
  const provider = createAnthropicClientFromEnv({ recorder: noopUsageRecorder });
  const client = provider === null ? null : provider.forFeature("match_scoring");
  if (client === null) {
    console.error(
      "ANTHROPIC_API_KEY is not set. Run: set -a; . ./.env; set +a    (from the repo root)",
    );
    process.exitCode = 1;
    return;
  }

  const scoreJob = createClaudeScoreJob(withUsageLogging(client), resumeBytes);

  for (const posting of JOBS) {
    console.log(`\n=== ${posting.title} @ ${posting.company} ===`);
    const scored = await scoreJob(posting);
    console.log(`  matchScore:   ${scored.matchScore} (derived from the components below)`);
    // Ticket 5d0c45f: the breakdown is the point of a live verification
    // now -- a run where every component comes back equal is the model
    // reconciling them against a total it had in mind, which is exactly
    // what SCORING_PREAMBLE tells it not to do.
    console.log(`  components:   ${JSON.stringify(scored.components)}`);
    console.log(`  levelFit:     ${scored.levelFit}`);
    console.log(`  levelFitNote: ${scored.levelFitNote}`);
    console.log(`  rationale:    ${scored.rationale}`);
    console.log(`  strengths:    ${JSON.stringify(scored.strengths)}`);
    console.log(`  gaps:         ${JSON.stringify(scored.gaps)}`);
  }
}

await main();
