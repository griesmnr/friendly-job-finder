// --------------------------------------------------------------------------
// LIVE cost measurement of the match-scoring FAN-OUT (epic 2876bb5 child D,
// ticket de908d2): what one search run's scoring actually costs at 1 checked
// resume versus at 3, measured rather than assumed. Makes REAL, billed
// Anthropic API calls -- never run by vitest, and never run automatically.
// Without --live it is a DRY RUN: it prints the plan and makes no API calls.
//
//   npx tsx apps/api/scripts/measure-scoring-fanout.ts          # dry run
//   npx tsx apps/api/scripts/measure-scoring-fanout.ts --live   # 8 real calls
//
// WHY THIS EXISTS, AND WHY IT IS NOT scripts/verify-scoring.ts. That script
// (ticket dc340aa) proves the production scorer WORKS against a live call,
// and ticket 9e54e6e priced the 1x case with it. Neither answers this
// ticket's question, which is the MULTIPLIER: fan-out does not simply run
// the same call three times, because the cached prefix
// (SCORING_PREAMBLE + the resume PDF document block) is PER RESUME. Three
// checked resumes means three independent caches, so three cache-creation
// writes per search run instead of one -- and cache writes cost 1.25x, not
// 1x. Assuming "3 resumes = 3x" would get the direction right and the number
// slightly wrong; this measures it.
//
// NICOLE AUTHORIZED EXACTLY ONE PASS (ticket de908d2 comment, 2026-12-10:
// "yes you can check it out in a testing way"). So this script is written to
// be run ONCE: a single pass, no sweeps, no A/B across effort levels, and no
// retry on failure -- if a call fails, what has been spent so far is printed
// and the script stops. Re-running it spends real money again; do not, unless
// something has changed that invalidates the recorded numbers (the model, the
// prompt, SCORING_MODEL's effort setting, or the published prices).
//
// WHAT IT MEASURES, in the shape production actually produces. Each phase
// scores TWO jobs against N resumes, in two waves:
//
//   wave A: job 1 x every resume, concurrently -> every resume's cache MISS
//   wave B: job 2 x every resume, concurrently -> every resume's cache HIT
//
// Two waves, not all calls at once, on purpose: within one wave the calls
// race each other and none of them can warm a cache the others read, so
// firing all 2N at once would report misses for everything and never price a
// hit. Waves separate the two prices cleanly, and a real search run is
// mostly wave-B-shaped -- one miss per resume, then a hit per remaining job.
//
// EVERYTHING EXCEPT THE API CALLS IS SYNTHETIC AND LOCAL. The resumes are
// generated PDFs (same tiny writer technique as scripts/verify-scoring.ts and
// scripts/eval-resume-titles.ts); the jobs are synthetic NormalizedJobs; no
// database is touched at all, because cost is a property of the Anthropic
// calls and nothing else. The calls themselves go through the PRODUCTION
// path -- createScoreJob wrapped in createBoundedScoreJob against one shared
// createScoringConcurrencyLimiter, exactly as src/search/scheduler.ts's
// buildScoringTargets builds it -- not a re-typed copy of its request.
// --------------------------------------------------------------------------

import {
  type AnthropicMessagesClient,
  createAnthropicClientFromEnv,
} from "../src/integrations/anthropic/client.js";
import {
  type ModelPricePerMTok,
  priceFor,
  usdForTokens,
} from "../src/integrations/anthropic/pricing.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import {
  createBoundedScoreJob,
  createScoringConcurrencyLimiter,
} from "../src/matching/scoreBatch.js";
import { SCORING_MODEL, type ScoredJobFields, createScoreJob } from "../src/matching/scoring.js";
import { MAX_SELECTED_RESUMES_FOR_SCORING } from "../src/resumes/config.js";
import type { NormalizedJob } from "../src/sources/types.js";

interface CallUsage {
  label: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  durationMs: number;
}

/** SCORING_MODEL's entry in the app's one price table, or a loud failure.
 * Not cached in a module constant: a missing price should stop the REPORT,
 * not the import, so --live's dry-run path still prints its plan. */
function priceForScoringModel(): ModelPricePerMTok {
  const price = priceFor(SCORING_MODEL);
  if (price === null) {
    throw new Error(
      `No price entry for ${SCORING_MODEL} in src/integrations/anthropic/pricing.ts -- add one (four per-MTok numbers from Anthropic's pricing page) before pricing a measurement.`,
    );
  }
  return price;
}

/**
 * Prices this script's measured token counts using the ONE price table in
 * the app (src/integrations/anthropic/pricing.ts). Ticket 838fca8 hoisted
 * the PRICE_PER_MTOK constant that used to live here into that file, so
 * this script and scripts/ai-spend.ts can never disagree about what a
 * token costs. The numbers themselves are unchanged (ticket 9e54e6e's
 * hand-entered table), and the API still returns token counts and never
 * prices -- so these dollars remain arithmetic on a human-maintained
 * number, which is exactly what PRICE_PER_MTOK_SOURCE prints.
 *
 * Throws if SCORING_MODEL has no entry, rather than reporting $0: a cost
 * measurement that silently prices an unknown model at nothing is worse
 * than one that refuses to run.
 */
function dollars(usage: CallUsage): number {
  const price = priceForScoringModel();
  return usdForTokens(
    {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheCreationInputTokens: usage.cacheCreationTokens,
      cacheReadInputTokens: usage.cacheReadTokens,
    },
    price,
  );
}

/** One synthetic resume, distinct enough per label that each gets its own
 * cache entry rather than accidentally sharing a byte-identical prefix. */
function resumeLines(label: string, years: number, stack: string): string[] {
  return [
    `CANDIDATE ${label.toUpperCase()}`,
    "Portland, OR",
    "",
    "SUMMARY",
    `Software engineer, ${years} years, focused on ${stack}.`,
    "Comfortable owning a service from schema to production.",
    "",
    "EXPERIENCE",
    `Senior Software Engineer, Acme Corp (${2026 - years}-2026)`,
    `- Built and operated ${stack} services handling payments.`,
    "- Designed Postgres schemas and migrations for a multi-tenant platform.",
    "- Led a migration from a monolith to a queue-based architecture, with",
    "  retries, dead-letter queues, and idempotent consumers.",
    "- Mentored two junior engineers; ran the team's on-call rotation.",
    "",
    "Software Engineer, Globex Inc (2018-2021)",
    "- Implemented REST APIs for an internal tooling platform.",
    "- Wrote integration tests and set up CI for the team's services.",
    "",
    "EDUCATION",
    "B.S. Computer Science, State University, 2018",
    "",
    "SKILLS",
    `${stack}, PostgreSQL, Docker, AWS`,
  ];
}

const RESUMES: Array<{ label: string; lines: string[] }> = [
  { label: "solo", lines: resumeLines("solo", 6, "TypeScript and Node.js") },
  { label: "fan-1", lines: resumeLines("fan-1", 6, "TypeScript and Node.js") },
  { label: "fan-2", lines: resumeLines("fan-2", 4, "Python and Django") },
  { label: "fan-3", lines: resumeLines("fan-3", 9, "Go and Kubernetes") },
];

function job(title: string, company: string, description: string[]): NormalizedJob {
  return {
    externalId: `measure-fanout-${company}`,
    dataSource: "greenhouse",
    title,
    company,
    jobUrl: `https://example.com/jobs/${company}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
    location: "Remote (US)",
    locationType: "remote",
    payType: "salary",
    commitment: "full-time",
    description: description.join("\n"),
  };
}

/** Two jobs, so each phase gets one cache-miss wave and one cache-hit wave.
 * Sized like the synthetic postings ticket 9e54e6e priced (~900-1000 chars),
 * so its per-call numbers and these are comparable. */
const JOBS: NormalizedJob[] = [
  job("Backend Software Engineer", "Initech", [
    "Initech is hiring a Backend Software Engineer to help build our",
    "payments platform. You'll design and operate services backed by",
    "PostgreSQL, work on schema design and migrations, and help us move",
    "parts of our system to a message-driven architecture with proper",
    "retries and dead-letter queues.",
    "",
    "Requirements: 4+ years of backend engineering experience, strong",
    "SQL/relational database skills, experience with message queues a plus.",
    "We're a mid-size team and expect you to mentor more junior engineers",
    "and take ownership of services end to end.",
  ]),
  job("Platform Engineer", "Hooli", [
    "Hooli is looking for a Platform Engineer to own the internal developer",
    "platform our product teams build on: CI/CD pipelines, service",
    "templates, observability defaults, and the deployment tooling that",
    "ties them together.",
    "",
    "Requirements: 5+ years building and operating production services,",
    "comfort with infrastructure as code, and a track record of improving",
    "other engineers' day-to-day workflow. You'll work closely with product",
    "teams and are expected to measure whether your changes actually helped.",
  ]),
];

/**
 * Minimal single-font PDF writer, so this script needs no PDF dependency --
 * same technique and same "each script keeps its own ~30 lines rather than
 * sharing a module for it" call as scripts/verify-scoring.ts's renderPdf.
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

/**
 * Wraps a real client so every call's own usage and wall-clock lands in
 * `recorded`. The scorer itself never exposes usage (ScoredJobFields has no
 * such field -- see the note on the cheap seam for epic cc203ca in this
 * ticket's report), so measuring it means wrapping the client, exactly as
 * scripts/verify-scoring.ts's withUsageLogging does.
 */
function withUsageRecording(
  client: AnthropicMessagesClient,
  resumeLabel: string,
  recorded: CallUsage[],
): AnthropicMessagesClient {
  return {
    beta: {
      messages: {
        async create(params, options) {
          const startedAt = Date.now();
          const response = await client.beta.messages.create(params, options);
          recorded.push({
            label: resumeLabel,
            inputTokens: response.usage.input_tokens,
            outputTokens: response.usage.output_tokens,
            cacheCreationTokens: response.usage.cache_creation_input_tokens ?? 0,
            cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
            durationMs: Date.now() - startedAt,
          });
          return response;
        },
      },
    },
  };
}

interface PhaseResult {
  resumeCount: number;
  calls: CallUsage[];
  missWaveMs: number;
  hitWaveMs: number;
}

/**
 * One phase: `resumes` checked resumes, scored against both JOBS in two
 * waves. Built the way production builds it -- one bounded scorer per
 * resume, all sharing ONE limiter.
 */
async function runPhase(
  client: AnthropicMessagesClient,
  resumes: ReadonlyArray<{ label: string; bytes: Buffer }>,
): Promise<PhaseResult> {
  const limiter = createScoringConcurrencyLimiter();
  const calls: CallUsage[] = [];
  const scorers = resumes.map((resume) => ({
    label: resume.label,
    scoreJob: createBoundedScoreJob(
      createScoreJob(withUsageRecording(client, resume.label, calls), resume.bytes),
      limiter,
    ),
  }));

  const waveMs: number[] = [];
  for (const [index, posting] of JOBS.entries()) {
    const startedAt = Date.now();
    // Every (job, resume) pair of this wave at once -- what runOneSource's
    // own fan-out does for a newly created application.
    const scored: ScoredJobFields[] = await Promise.all(
      scorers.map((scorer) => scorer.scoreJob(posting)),
    );
    waveMs.push(Date.now() - startedAt);
    const label = index === 0 ? "wave A (cache miss)" : "wave B (cache hit)";
    console.log(
      `  ${label}: ${posting.title} @ ${posting.company} -> scores ${JSON.stringify(
        scored.map((result) => result.matchScore),
      )}`,
    );
  }

  return {
    resumeCount: resumes.length,
    calls,
    missWaveMs: waveMs[0] ?? 0,
    hitWaveMs: waveMs[1] ?? 0,
  };
}

function reportPhase(name: string, phase: PhaseResult): number {
  const total = phase.calls.reduce((sum, call) => sum + dollars(call), 0);
  const sum = (pick: (call: CallUsage) => number) =>
    phase.calls.reduce((acc, call) => acc + pick(call), 0);
  console.log(`\n--- ${name}: ${phase.resumeCount} resume(s), ${phase.calls.length} calls ---`);
  for (const [index, usage] of phase.calls.entries()) {
    console.log(
      `  call ${index + 1} (resume ${usage.label}): input=${usage.inputTokens} output=${usage.outputTokens} ` +
        `cache_creation=${usage.cacheCreationTokens} cache_read=${usage.cacheReadTokens} ` +
        `${usage.durationMs}ms $${dollars(usage).toFixed(5)}`,
    );
  }
  console.log(
    `  TOTALS: input=${sum((c) => c.inputTokens)} output=${sum((c) => c.outputTokens)} ` +
      `cache_creation=${sum((c) => c.cacheCreationTokens)} cache_read=${sum((c) => c.cacheReadTokens)}`,
  );
  console.log(
    `  WALL CLOCK: miss wave ${phase.missWaveMs}ms, hit wave ${phase.hitWaveMs}ms, ` +
      `total ${phase.missWaveMs + phase.hitWaveMs}ms`,
  );
  console.log(`  COST: $${total.toFixed(5)} for ${phase.calls.length} calls`);
  return total;
}

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  const pdfs = RESUMES.map((resume) => ({
    label: resume.label,
    bytes: renderPdf(resume.lines),
  }));
  const solo = pdfs.filter((pdf) => pdf.label === "solo");
  const fanOut = pdfs.filter((pdf) => pdf.label.startsWith("fan-"));

  console.log(`Model: ${SCORING_MODEL}`);
  console.log(`Prices: ${priceForScoringModel().source} (src/integrations/anthropic/pricing.ts)`);
  console.log(`Resume cap (epic 2876bb5 decision 1): ${MAX_SELECTED_RESUMES_FOR_SCORING}`);
  for (const pdf of pdfs) {
    console.log(`  resume ${pdf.label}: ${pdf.bytes.length} bytes`);
  }
  console.log(
    `Plan: phase 1 = ${solo.length} resume x ${JOBS.length} jobs, ` +
      `phase 2 = ${fanOut.length} resumes x ${JOBS.length} jobs ` +
      `= ${(solo.length + fanOut.length) * JOBS.length} real calls, ONE pass.`,
  );

  if (!live) {
    console.log("\nDry run only (pass --live to make real, billed Anthropic API calls).");
    return;
  }

  // noopUsageRecorder, NOT the database recorder (ticket 838fca8): this
  // script touches no database by design (see the header), and a human
  // reading its output has the per-call numbers printed in front of them.
  // The feature label still has to be named -- there is no unlabelled
  // client -- and "match_scoring" is the truth here: these calls go through
  // the production scoring path.
  const provider = createAnthropicClientFromEnv({ recorder: noopUsageRecorder });
  if (provider === null) {
    console.error("ANTHROPIC_API_KEY is not set.");
    process.exitCode = 1;
    return;
  }
  const client = provider.forFeature("match_scoring");

  // NO RETRY, DELIBERATELY (ticket de908d2's spend rules): if a phase throws
  // partway, whatever it already spent is reported and the script stops
  // rather than trying again with more money.
  let phase1: PhaseResult | null = null;
  let phase2: PhaseResult | null = null;
  try {
    console.log("\n=== PHASE 1: one checked resume (today's 1x baseline) ===");
    phase1 = await runPhase(client, solo);
    console.log("\n=== PHASE 2: three checked resumes (the fan-out) ===");
    phase2 = await runPhase(client, fanOut);
  } catch (err) {
    console.error(`\nFAILED PARTWAY: ${err instanceof Error ? err.message : String(err)}`);
    console.error("Reporting what was spent and STOPPING -- no retry (see this file's header).");
    process.exitCode = 1;
  }

  const spent1 = phase1 === null ? 0 : reportPhase("PHASE 1", phase1);
  const spent2 = phase2 === null ? 0 : reportPhase("PHASE 2", phase2);
  console.log(`\nTOTAL SPENT THIS RUN: $${(spent1 + spent2).toFixed(5)}`);
  if (phase1 !== null && phase2 !== null && spent1 > 0) {
    console.log(
      `MEASURED MULTIPLIER (3 resumes vs 1, same 2 jobs): ${(spent2 / spent1).toFixed(3)}x`,
    );
  }
}

await main();
