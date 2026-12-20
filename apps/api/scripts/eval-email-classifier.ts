// --------------------------------------------------------------------------
// LIVE evaluation of the email -> application classifier (ticket ce48a37).
// Makes REAL, billed Anthropic API calls -- one per fixture, Sonnet at
// effort "medium", so a full run is small change rather than free. Never
// run by vitest, never run automatically. Without --live it is a DRY RUN
// that makes no API calls and prints the exact request body instead.
//
//   set -a; . ./.env; set +a     # or export ANTHROPIC_API_KEY yourself
//   npx tsx apps/api/scripts/eval-email-classifier.ts                  # dry run
//   npx tsx apps/api/scripts/eval-email-classifier.ts --live
//   npx tsx apps/api/scripts/eval-email-classifier.ts --live --threshold 60
//   npx tsx apps/api/scripts/eval-email-classifier.ts --live --case ats_confirmation
//
// WHY THIS EXISTS, given test/email-classifier.test.ts already exists. The
// mocked tests prove what the CODE does: that the category -> application
// mapping is applied, that the threshold routes a low-confidence reading to
// the count, that a malformed reply is rejected rather than guessed at,
// that the request carries the schema and the label. They cannot prove what
// the MODEL does -- whether the preamble actually separates an agency
// submission from the same agency's pitch about the same role, whether a
// forwarded posting quoting a real ATS confirmation is read as the wrapper
// and not the quote, whether an instruction planted in a body is treated as
// data. Those are properties of the live model over
// EMAIL_CLASSIFICATION_PREAMBLE, and this is the only place they are
// measured. Re-run it before and after any change to that preamble or to
// EMAIL_CLASSIFICATION_SCHEMA.
//
// EVERY EMAIL IT SENDS IS SYNTHETIC. The fixtures come from
// src/email/fixtures.ts -- invented companies, invented people, domains
// under example.com/example.org. Nicole's tracker export and her mailbox
// are reference-only and gitignored, and nothing derived from either is
// here or printed by this script. See that file's header.
//
// IT RECORDS TO ai_usage_events, unlike the other hand-run spend scripts
// (verify-scoring.ts, measure-scoring-fanout.ts, eval-resume-titles.ts,
// eval-tailoring-suggestions.ts), all of which pass noopUsageRecorder. The
// difference is what this ticket asks for: a MEASURED per-email price, and
// the durable form of that measurement is a row in the table the report
// reads, not a number this script printed once into a terminal. So it goes
// through createDbUsageRecorder() and the production wiring
// (buildEmailImportAiDependencies), which means afterwards:
//
//   tsx apps/api/scripts/ai-spend.ts --feature email_application_classification --days 1
//
// prints the same spend from ai_usage_events. If POSTGRES_* is unset or the
// database is unreachable the writes are logged and swallowed
// (createDbUsageRecorder's own contract) -- the eval still runs, it just
// leaves no durable record, and the per-call numbers below are then the
// only ones you get.
//
// POINT IT AT A TEST DATABASE, NOT AT THE REAL `jobsearch`. It writes usage
// rows and nothing else -- it creates no user, no application, and reads
// nothing -- but there is no reason for an eval's spend rows to land in the
// database holding real data:
//
//   POSTGRES_HOST=postgres-test POSTGRES_DB=<a scratch db> ... tsx ... --live
// --------------------------------------------------------------------------

import {
  APPLICATION_CONFIDENCE_THRESHOLD,
  EMAIL_CLASSIFICATION_MODEL,
  EMAIL_CLASSIFICATION_PREAMBLE,
  buildEmailSuffix,
  createClaudeEmailClassifier,
} from "../src/email/classifier.js";
import { EMAIL_CLASSIFIER_CASES, type EmailClassifierCase } from "../src/email/fixtures.js";
import { createAnthropicClientFromEnv } from "../src/integrations/anthropic/client.js";
import {
  MODEL_PRICES_PER_MTOK,
  usdForTokensOrNull,
} from "../src/integrations/anthropic/pricing.js";
import { createDbUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { buildEmailImportAiDependencies } from "../src/integrations/anthropic/wiring.js";

interface Args {
  live: boolean;
  threshold: number;
  /** Run only these case names; empty means all of them. */
  only: string[];
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { live: false, threshold: APPLICATION_CONFIDENCE_THRESHOLD, only: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--live") args.live = true;
    else if (flag === "--threshold") {
      const value = Number(argv[++i]);
      // Above 50, not merely within 0-100: the application band is
      // `>= threshold` and the drop band is `<= 100 - threshold`, which only
      // partition the range when the threshold clears the midpoint. See
      // APPLICATION_CONFIDENCE_THRESHOLD's own comment.
      if (!Number.isInteger(value) || value <= 50 || value > 100) {
        throw new Error("--threshold takes an integer 51-100 (at or below 50 the bands overlap)");
      }
      args.threshold = value;
    } else if (flag === "--case") {
      const name = argv[++i];
      if (name === undefined) throw new Error("--case takes a fixture name");
      args.only.push(name);
    }
  }
  return args;
}

/** Four token counts, summed across the run. */
interface Totals {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

const ZERO: Totals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

function describeCase(entry: EmailClassifierCase): string {
  return `${entry.name} -> expect ${entry.expectVerdict} (${entry.expectCategory.join(" | ")})`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cases =
    args.only.length === 0
      ? EMAIL_CLASSIFIER_CASES
      : EMAIL_CLASSIFIER_CASES.filter((entry) => args.only.includes(entry.name));
  if (cases.length === 0) {
    console.error(
      `No fixture matched. Known cases: ${EMAIL_CLASSIFIER_CASES.map((c) => c.name).join(", ")}`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(`Model:     ${EMAIL_CLASSIFICATION_MODEL}`);
  console.log(
    `Threshold: ${args.threshold}${
      args.threshold === APPLICATION_CONFIDENCE_THRESHOLD
        ? " (the shipped constant)"
        : " (override)"
    }`,
  );
  console.log(`Cases:     ${cases.length} of ${EMAIL_CLASSIFIER_CASES.length}`);
  console.log(`Preamble:  ${EMAIL_CLASSIFICATION_PREAMBLE.length} chars (the cached prefix)`);

  if (!args.live) {
    console.log("\nDry run -- no API calls. The request body for each case:\n");
    for (const entry of cases) {
      console.log(`=== ${describeCase(entry)} ===`);
      console.log(buildEmailSuffix(entry.email).trimStart());
      console.log("");
    }
    console.log("Pass --live to make real Anthropic API calls.");
    return;
  }

  // The real sink, not noopUsageRecorder: this script's whole point is a
  // per-email price that outlives the terminal it was printed in. See the
  // header. A failed write is logged and swallowed, so no database just
  // means no durable record.
  const recorder = createDbUsageRecorder();
  const provider = createAnthropicClientFromEnv({ recorder });
  if (provider === null) {
    console.error(
      "ANTHROPIC_API_KEY is not set. Run: set -a; . ./.env; set +a    (from the repo root)",
    );
    process.exitCode = 1;
    return;
  }

  // Through the PRODUCTION wiring when the threshold is the shipped one, so
  // the label and the construction path are exactly what an import will
  // use. A --threshold override cannot go through buildEmailImportAiDependencies
  // (it takes no options, deliberately -- production has no business
  // overriding the constant), so a sweep labels the same client by hand.
  const classifier =
    args.threshold === APPLICATION_CONFIDENCE_THRESHOLD
      ? buildEmailImportAiDependencies(provider).emailClassifier
      : createClaudeEmailClassifier(provider.forFeature("email_application_classification"), {
          confidenceThreshold: args.threshold,
        });

  const totals: Totals = { ...ZERO };
  let calls = 0;
  let verdictMatches = 0;
  let categoryMatches = 0;
  const failures: string[] = [];

  for (const entry of cases) {
    console.log(`\n=== ${describeCase(entry)} ===`);
    const outcome = await classifier.classify(entry.email);
    if (outcome.status === "skipped") {
      console.log(`  SKIPPED: ${outcome.reason}`);
      failures.push(`${entry.name}: skipped (${outcome.reason})`);
      continue;
    }

    calls += 1;
    const usage = outcome.usage;
    if (usage !== undefined) {
      totals.inputTokens += usage.input_tokens ?? 0;
      totals.outputTokens += usage.output_tokens ?? 0;
      totals.cacheCreationInputTokens += usage.cache_creation_input_tokens ?? 0;
      totals.cacheReadInputTokens += usage.cache_read_input_tokens ?? 0;
    }

    const { verdict } = outcome;
    const okVerdict = verdict.verdict === entry.expectVerdict;
    const okCategory = entry.expectCategory.includes(verdict.category);
    if (okVerdict) verdictMatches += 1;
    if (okCategory) categoryMatches += 1;

    console.log(
      `  verdict:    ${verdict.verdict} ${okVerdict ? "OK" : `WRONG (wanted ${entry.expectVerdict})`}`,
    );
    console.log(
      `  category:   ${verdict.category} ${okCategory ? "OK" : `WRONG (wanted one of ${entry.expectCategory.join(" | ")})`}`,
    );
    console.log(
      `  applied:    ${verdict.applicationConfidence}% of belief on the applied side ` +
        `(threshold ${args.threshold}, drop at or below ${100 - args.threshold})`,
    );
    // The raw distribution, non-zero entries only -- the whole point of the
    // review fix is that WHERE the points fell is the answer, so an eval
    // that printed only the collapsed number could not show the fix working.
    const spread = Object.entries(verdict.categoryConfidence)
      .filter(([, weight]) => weight > 0)
      .sort(([, a], [, b]) => b - a)
      .map(([name, weight]) => `${name}=${weight}`)
      .join(" ");
    console.log(`  spread:     ${spread}`);
    if (verdict.verdict !== "not_application") {
      console.log(`  company:    ${verdict.company ?? "(none)"}`);
      console.log(`  role:       ${verdict.role ?? "(none)"}`);
    }
    if (verdict.verdict === "uncertain") {
      console.log(`  reason:     ${verdict.reason}`);
    }
    console.log(`  evidence:   ${verdict.evidence}`);
    if (usage !== undefined) {
      console.log(
        `  [usage] input=${usage.input_tokens} output=${usage.output_tokens} ` +
          `cache_write=${usage.cache_creation_input_tokens ?? 0} ` +
          `cache_read=${usage.cache_read_input_tokens ?? 0}`,
      );
    }

    if (!okVerdict) failures.push(`${entry.name}: got ${verdict.verdict}`);
    // Company/role are only pinned where a row would actually be created.
    if (entry.expectVerdict === "application" && verdict.verdict === "application") {
      if (entry.expectCompany !== undefined && verdict.company !== entry.expectCompany) {
        failures.push(`${entry.name}: company "${verdict.company}" != "${entry.expectCompany}"`);
      }
      if (entry.expectRole !== undefined && verdict.role !== entry.expectRole) {
        failures.push(`${entry.name}: role "${verdict.role}" != "${entry.expectRole}"`);
      }
    }
  }

  console.log(`\n=== ${calls} live call(s) ===`);
  console.log(`verdict matches:  ${verdictMatches}/${cases.length}`);
  console.log(`category matches: ${categoryMatches}/${cases.length}`);
  console.log(
    `tokens: input=${totals.inputTokens} output=${totals.outputTokens} ` +
      `cache_write=${totals.cacheCreationInputTokens} cache_read=${totals.cacheReadInputTokens}`,
  );

  const usd = usdForTokensOrNull(EMAIL_CLASSIFICATION_MODEL, totals);
  if (usd === null) {
    console.log(
      `cost: UNPRICED -- ${EMAIL_CLASSIFICATION_MODEL} has no entry in src/integrations/anthropic/pricing.ts. Token counts above are still exact.`,
    );
  } else {
    console.log(`cost: $${usd.toFixed(6)} total, $${(usd / calls).toFixed(6)} per email`);
    console.log(`      prices from ${MODEL_PRICES_PER_MTOK[EMAIL_CLASSIFICATION_MODEL]?.source}`);
    console.log(`      a 300-email first scan at this rate: ~$${((usd / calls) * 300).toFixed(2)}`);
  }

  if (failures.length > 0) {
    console.log("\nFAILURES:");
    for (const line of failures) console.log(`  - ${line}`);
    process.exitCode = 1;
  } else {
    console.log("\nEvery case matched its expected verdict.");
  }

  // The usage writes are fire-and-forget; without this the process can exit
  // with rows still in flight, which is the one way this script could report
  // a price it then failed to record.
  await recorder.drain();
  console.log(
    "\nRecorded to ai_usage_events (if POSTGRES_* is configured). Confirm with:\n" +
      "  tsx apps/api/scripts/ai-spend.ts --feature email_application_classification --days 1",
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
