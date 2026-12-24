// --------------------------------------------------------------------------
// LIVE evaluation of tailoring suggestions (ticket ee665fb).
// Makes REAL, billed Anthropic API calls -- Opus at effort "high" over a
// whole resume and a whole posting, so these are the most expensive calls
// this app makes (expect a few cents each, not a fraction of one). Never
// run by vitest, never run automatically. Without --live it is a DRY RUN
// that makes no API calls.
//
//   set -a; . ./.env; set +a     # or export ANTHROPIC_API_KEY yourself
//   npx tsx apps/api/scripts/eval-tailoring-suggestions.ts                  # dry run
//   npx tsx apps/api/scripts/eval-tailoring-suggestions.ts --live [--runs N]
//
// WHY THIS EXISTS, given test/resume-tailoring.test.ts already exists. The
// mocked tests prove what the CODE does: that a bounded run refuses an
// over-budget replacement, that an unanchorable change is refused rather
// than guessed at, that the prompt states a per-paragraph budget. They
// cannot prove what the MODEL does -- whether it actually writes shorter
// text when told to, whether it invents a metric the resume never claimed,
// whether it copies the anchor fields exactly. Those are properties of the
// live model and this is where they are measured. Re-run it before and
// after any change to TAILORING_PREAMBLE.
//
// THE RESUME BELOW IS INVENTED. Nicole's and her friends' real resumes
// live in docx-samples/ and are gitignored; nothing from them is committed
// here or printed by this script (ticket 7506927's note, and the
// recruiter-id incident in CLAUDE.md's RTK section).
// --------------------------------------------------------------------------

import { createAnthropicClientFromEnv } from "../src/integrations/anthropic/client.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import {
  DEFAULT_TAILORING_LENGTH_PERCENT,
  type ResumeParagraph,
  type TailoringLengthConstraint,
  createClaudeTailoringSuggester,
} from "../src/resumes/tailoring.js";

/** Invented. Indices are non-contiguous, as a real document's would be. */
const PARAGRAPHS: ResumeParagraph[] = [
  { part: "word/document.xml", paragraphIndex: 0, text: "Dana Okonkwo" },
  { part: "word/document.xml", paragraphIndex: 2, text: "EXPERIENCE" },
  {
    part: "word/document.xml",
    paragraphIndex: 3,
    text: "Senior Software Engineer, Harbourline Logistics - 2021-2026",
  },
  {
    part: "word/document.xml",
    paragraphIndex: 4,
    text: "Built and ran the invoicing service that every customer statement goes through, including a rewrite of its retry handling.",
  },
  {
    part: "word/document.xml",
    paragraphIndex: 5,
    text: "Worked with the finance team to reconcile ledger exports each month and fixed the mismatches they found.",
  },
  {
    part: "word/document.xml",
    paragraphIndex: 6,
    text: "Mentored three engineers and ran the on-call rotation for the team's services.",
  },
  {
    part: "word/document.xml",
    paragraphIndex: 8,
    text: "Software Engineer, Greymoor Tools - 2018-2021",
  },
  {
    part: "word/document.xml",
    paragraphIndex: 9,
    text: "Maintained a Django monolith serving the company's internal reporting, and moved its slowest reports onto a queue.",
  },
  { part: "word/document.xml", paragraphIndex: 11, text: "SKILLS" },
  {
    part: "word/document.xml",
    paragraphIndex: 12,
    text: "Python, PostgreSQL, Django, Celery, Docker, AWS.",
  },
];

/** Invented too, and deliberately asking for things the resume half-has. */
const JOB_DESCRIPTION = [
  "Payments Platform Engineer, Tessellate Pay.",
  "",
  "You will own the payment and billing services that move money for our merchants:",
  "idempotent payment APIs, reconciliation against processor settlement files, and the",
  "retry and dead-letter handling that keeps a failed charge from being lost. We care",
  "about operational ownership -- you will be on call for what you build -- and about",
  "mentoring, because the team is growing. Our stack is Python, Postgres and AWS.",
  "Experience with PCI scope or card-network settlement is a plus.",
].join("\n");

/** Numbers the resume actually claims. Anything else in a replacement is invented. */
const RESUME_NUMBERS = new Set(
  PARAGRAPHS.flatMap((paragraph) => paragraph.text.match(/\d+/g) ?? []),
);

async function run(constraint: TailoringLengthConstraint, label: string): Promise<number> {
  const provider = createAnthropicClientFromEnv({ recorder: noopUsageRecorder });
  if (provider === null) throw new Error("ANTHROPIC_API_KEY is not set");
  const suggester = createClaudeTailoringSuggester(provider.forFeature("resume_tailoring"));

  const outcome = await suggester.suggest({
    jobDescription: JOB_DESCRIPTION,
    paragraphs: PARAGRAPHS,
    lengthConstraint: constraint,
  });
  if (outcome.status !== "suggested") {
    console.log(`\n[${label}] FAIL: outcome ${outcome.status} (${outcome.reason})`);
    return 1;
  }

  let failures = 0;
  const ratios: number[] = [];
  console.log(
    `\n[${label}] ${outcome.suggestions.length} suggestion(s), ${outcome.refusals.length} refusal(s)`,
  );
  // THE POSITIONING (ticket 7bc03a9), printed first because it is what the
  // rest of the run is supposed to serve: reading the changes below against
  // the story they claim to tell is the only way to see whether the
  // instruction actually took. A missing one is a prompt bug -- the schema
  // requires the field.
  console.log(`  positioning: ${outcome.positioning ?? "(none returned)"}`);
  if (outcome.positioning === null) {
    failures++;
    console.log("  - NO POSITIONING RETURNED, though the schema requires it");
  }
  // THE GAP STEP (ticket 67fb8ba), printed before the changes for the same
  // reason the positioning is: the changes are supposed to close these, and
  // reading them against the list is the only way to see whether the step
  // did any work. An empty list on a posting this resume plainly
  // half-matches is the failure this ticket exists to prevent.
  console.log(`  gaps: ${outcome.gaps.length}`);
  for (const gap of outcome.gaps) {
    console.log(`    [${gap.priority}] ${gap.requirement} -- ${gap.whyItMatters}`);
  }
  if (outcome.gaps.length === 0) {
    failures++;
    console.log("  - NO GAPS RETURNED, though the schema requires them");
  }
  // THE MIX, which the count alone hides: a run that is all rewordings and
  // no additions is the "kind of nothing" output this ticket's whole chain
  // of decisions exists to move away from.
  const additions = outcome.suggestions.filter(
    (suggestion) => suggestion.operation === "insert_after",
  ).length;
  console.log(`  mix: ${outcome.suggestions.length - additions} reworded, ${additions} added`);
  for (const suggestion of outcome.suggestions) {
    const originalLength = suggestion.actualAnchor.expectedText.length;
    // WHICH FIELD CARRIES THE TEXT DEPENDS ON THE OPERATION, and this
    // script read `replacementText` unconditionally from ticket 63dc09e
    // (which added insertions) until 67fb8ba: every ADDED line printed as
    // `undefined`, measured no length ratio, and had its invented-number
    // check run over the string "undefined" -- so the one kind of
    // suggestion Nicole most wanted to see was the one this eval could not
    // show her. It type-checked only because apps/api/tsconfig.json
    // includes `src` alone, so nothing compiles this file.
    const newText =
      suggestion.operation === "insert_after"
        ? suggestion.insertedText
        : suggestion.replacementText;
    const ratio = newText.length / originalLength;
    ratios.push(ratio);
    console.log(
      `  ${suggestion.suggestionId} [${suggestion.operation}, ${suggestion.placement}] ${originalLength} -> ${newText.length} chars (${ratio.toFixed(2)}x)`,
    );
    console.log(`    ${newText}`);
    console.log(`    why: ${suggestion.reason}`);
    // The failure mode that matters most: a plausible sentence claiming
    // something the resume never said. Checked crudely -- an invented
    // number is the detectable half -- and read by eye for the rest.
    const invented = (newText.match(/\d+/g) ?? []).filter((number) => !RESUME_NUMBERS.has(number));
    if (invented.length > 0) {
      failures++;
      console.log(`    - INVENTED NUMBER(S): ${invented.join(", ")}`);
    }
    // A heading, a title line or a date range must never be rewritten.
    if (
      /^(EXPERIENCE|SKILLS|Dana Okonkwo)$|\d{4}-\d{4}/.test(suggestion.actualAnchor.expectedText)
    ) {
      failures++;
      console.log("    - TOUCHED A HEADING / TITLE / DATE LINE");
    }
  }
  for (const refusal of outcome.refusals) {
    console.log(
      `  refused ${refusal.requestedAnchor.part}#${refusal.requestedAnchor.paragraphIndex}: ${refusal.reason}`,
    );
    // An anchor we could not resolve is a PROMPT bug (the model was given
    // the exact text to copy), so it counts as a failed run.
    if (refusal.reason !== "too_long") failures++;
  }
  const mean = ratios.length === 0 ? 0 : ratios.reduce((a, b) => a + b, 0) / ratios.length;
  console.log(`  mean new/anchor length ratio: ${mean.toFixed(3)}`);
  if (outcome.suggestions.length === 0) {
    failures++;
    console.log("  - NO SUGGESTIONS AT ALL on a posting this resume plainly half-matches");
  }
  return failures;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const runsArg = args.includes("--runs") ? args[args.indexOf("--runs") + 1] : "1";
  const runs = Number(runsArg);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");

  // Same inverted-safety pattern as scripts/eval-resume-titles.ts:
  // anything other than an exact --live stays a dry run with no API calls.
  if (!args.includes("--live")) {
    console.log(
      `DRY RUN: would make ${runs * 2} billed Anthropic call(s) -- ${runs} unbounded and ${runs} length-bounded, over a ${PARAGRAPHS.length}-paragraph invented resume.`,
    );
    console.log("Pass --live to actually call the API.");
    return;
  }

  let failures = 0;
  for (let run = 1; run <= runs; run++) {
    failures += await run1(run);
  }
  console.log(`\n${failures} finding(s).`);
  process.exitCode = failures === 0 ? 0 : 1;
}

/** One unbounded run and one bounded run, so the pair is comparable. */
async function run1(index: number): Promise<number> {
  const unbounded = await run({ mode: "unbounded" }, `unbounded #${index}`);
  const bounded = await run(
    { mode: "within_percent", percent: DEFAULT_TAILORING_LENGTH_PERCENT },
    `within ${DEFAULT_TAILORING_LENGTH_PERCENT}% #${index}`,
  );
  return unbounded + bounded;
}

await main();
