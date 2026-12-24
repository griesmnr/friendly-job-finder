// --------------------------------------------------------------------------
// TICKET 35868e6: WHERE DOES THE MATCH-SCORE DROP COME FROM?
//
// Nicole, 2026-12-24, on a real posting: accepting every tailoring
// suggestion moved her match score from 71% to 65% -- down on all four
// sub-scores at once (skills 80->74, depth 85->78, domain 30->22, keywords
// 68->62). This script is the measurement that ticket asks for. IT MEASURES
// AND DOES NOT FIX: nothing in src/ is touched by the change that adds it.
//
// Makes REAL, billed Anthropic calls: one Opus call at effort "high" for the
// suggestion set, then one Sonnet scoring call per scored variant. Never run
// by vitest, never run automatically. Without --live it is a DRY RUN that
// makes no API calls and prints the budget.
//
//   set -a; . ./.env; set +a     # or export ANTHROPIC_API_KEY yourself
//   npx tsx apps/api/scripts/eval-tailoring-score-attribution.ts
//   npx tsx apps/api/scripts/eval-tailoring-score-attribution.ts --live
//   npx tsx apps/api/scripts/eval-tailoring-score-attribution.ts --live \
//     --suggestions scripts/artifacts/35868e6-attribution.json
//
// WHAT IT DOES, in the order the ticket asks for it:
//
//  1. THE CHEAP HYPOTHESIS FIRST. Before any scoring call, it checks that
//     the bytes the scorer will read actually CARRY the tailoring: that
//     every replacement's new wording and every insertion's added line is
//     present in extractDocxText() of the written document, and that every
//     paragraph nobody edited survives unchanged. If the scorer were reading
//     a cached parse, the original upload, or a document the writer had
//     mangled, the whole before/after comparison would be apples to oranges
//     and that would be the entire finding. This step costs nothing and runs
//     whether or not --live is passed.
//
//  2. A BASELINE SAMPLED MORE THAN ONCE. The scorer is a model call, not a
//     function: `--baseline-runs` samples the UNMODIFIED resume repeatedly
//     so the attribution below can be read against the scorer's own
//     run-to-run spread rather than against a single number. This matters
//     more here than it looks: in production the "before" number is READ
//     FROM THE DATABASE (findScoreProjectionInputsForUser -- "THE BEFORE
//     NUMBER IS READ, NEVER RECOMPUTED") while the "after" number is a fresh
//     call, so whatever that spread is, production charges all of it to the
//     suggestions.
//
//  3. ALL CHANGES AT ONCE, also sampled repeatedly -- Nicole's own run.
//
//  4. ONE CHANGE AT A TIME. Each suggestion applied alone and scored, which
//     is the attribution the ticket turns on. A few large negative outliers
//     would point to genuinely bad edits; a broad even negative drift across
//     nearly all of them would point to systematic disagreement between the
//     scorer and the tailorer.
//
// THE ARTIFACT IS THE POINT. Every sample is written to
// scripts/artifacts/35868e6-attribution.json so the measurement is
// reviewable without re-running it (and without spending the money again).
// Re-running overwrites it; the committed copy is the run the ticket's
// report quotes.
//
// THE RESUME AND POSTING ARE INVENTED -- see test/fixtures/
// tailoring-attribution.ts, which also explains why they are calibrated to
// the profile Nicole's run started from. Nothing is derived from the
// gitignored docx-samples/.
// --------------------------------------------------------------------------

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { MatchScoreComponents } from "@friendly-job-finder/shared";
import {
  MATCH_SCORE_COMPONENT_KEYS,
  MATCH_SCORE_COMPONENT_WEIGHTS,
} from "@friendly-job-finder/shared";
import { createAnthropicClientFromEnv } from "../src/integrations/anthropic/client.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { type ScoredJobFields, createClaudeScoreJob } from "../src/matching/scoring.js";
import { type ApprovedTailoringChange, applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import { extractDocxParagraphs, extractDocxText } from "../src/resumes/docx-text.js";
import {
  DEFAULT_TAILORING_LENGTH_PERCENT,
  type TailoringGap,
  type TailoringSuggestion,
  createClaudeTailoringSuggester,
} from "../src/resumes/tailoring.js";
import {
  ATTRIBUTION_JOB,
  ATTRIBUTION_JOB_DESCRIPTION,
  ATTRIBUTION_RESUME_PARAGRAPHS,
  buildAttributionResumeDocx,
} from "../test/fixtures/tailoring-attribution.js";

const DEFAULT_ARTIFACT_PATH = resolve(import.meta.dirname, "artifacts", "35868e6-attribution.json");

/** What one scored variant records. `components` is never null in a usable
 * sample -- ScoredJobFields is all-null or all-populated -- so a null here
 * is recorded as a failed sample rather than silently averaged in. */
interface Sample {
  variant: string;
  matchScore: number | null;
  components: MatchScoreComponents | null;
  levelFit: string | null;
  rationale: string | null;
}

interface Artifact {
  ticket: string;
  measuredAt: string;
  /** Stated in the artifact because the measurement is only readable
   * against the prompt it was taken with -- see the report's limitations. */
  measuredAgainst: {
    commit: string | null;
    note: string;
    tailoringLengthPercent: number;
  };
  fixture: {
    resumeParagraphs: number;
    resumeChars: number;
    jobDescriptionChars: number;
  };
  cheapHypothesis: CheapHypothesisResult;
  positioning: string | null;
  gaps: TailoringGap[];
  suggestions: TailoringSuggestion[];
  samples: Sample[];
}

interface CheapHypothesisResult {
  /** Did applyApprovedTailoring produce readable bytes at all. */
  wrote: boolean;
  refused: number;
  /** Every suggestion whose new wording is NOT in the scorer's view. */
  missingFromScoredText: string[];
  /** Every untouched paragraph that changed anyway. */
  collateralChanges: string[];
  originalScoredChars: number;
  tailoredScoredChars: number;
}

function toWriterChange(suggestion: TailoringSuggestion): ApprovedTailoringChange {
  return suggestion.operation === "insert_after"
    ? { actualAnchor: suggestion.actualAnchor, insertedText: suggestion.insertedText }
    : { actualAnchor: suggestion.actualAnchor, replacementText: suggestion.replacementText };
}

function newTextOf(suggestion: TailoringSuggestion): string {
  return suggestion.operation === "insert_after"
    ? suggestion.insertedText
    : suggestion.replacementText;
}

/**
 * STEP 1, AND IT COSTS NOTHING. Applies the whole set and compares the
 * TEXT THE SCORER WILL ACTUALLY READ (extractDocxText, exactly what
 * createClaudeScoreJob calls on a .docx) against the original. Three
 * questions, all of which have to come back clean before any score
 * difference can be attributed to the suggestions at all:
 *
 *   - is every new wording present in the scored text?
 *   - did any paragraph nobody approved a change for change anyway?
 *   - is the scored document the tailored one, not the original?
 */
function checkCheapHypothesis(
  original: Buffer,
  suggestions: TailoringSuggestion[],
): CheapHypothesisResult {
  const written = applyApprovedTailoring(original, suggestions.map(toWriterChange));
  if (written.bytes === null) {
    return {
      wrote: false,
      refused: written.refused.length,
      missingFromScoredText: [],
      collateralChanges: [],
      originalScoredChars: 0,
      tailoredScoredChars: 0,
    };
  }
  const originalText = extractDocxText(original) ?? "";
  const tailoredText = extractDocxText(written.bytes) ?? "";

  const missingFromScoredText = suggestions
    .filter((suggestion) => !tailoredText.includes(newTextOf(suggestion).trim()))
    .map((suggestion) => suggestion.suggestionId);

  // A paragraph nobody edited must survive verbatim. Checked against the
  // ORIGINAL paragraph walk, by index, so an off-by-one splice shows up as
  // a missing line rather than being hidden by a substring match.
  const touched = new Set(suggestions.map((s) => s.actualAnchor.paragraphIndex));
  const before = extractDocxParagraphs(original).paragraphs ?? [];
  const collateralChanges = before
    .filter((paragraph) => !touched.has(paragraph.paragraphIndex))
    .filter((paragraph) => paragraph.text.trim() !== "")
    .filter((paragraph) => !tailoredText.includes(paragraph.text))
    .map((paragraph) => `#${paragraph.paragraphIndex}`);

  return {
    wrote: true,
    refused: written.refused.length,
    missingFromScoredText,
    collateralChanges,
    originalScoredChars: originalText.length,
    tailoredScoredChars: tailoredText.length,
  };
}

function formatComponents(components: MatchScoreComponents | null): string {
  if (components === null) return "(no components)";
  return MATCH_SCORE_COMPONENT_KEYS.map((key) => `${key}=${components[key]}`).join(" ");
}

function mean(values: number[]): number {
  return values.length === 0 ? Number.NaN : values.reduce((a, b) => a + b, 0) / values.length;
}

function meanComponents(samples: Sample[]): MatchScoreComponents | null {
  const usable = samples.filter(
    (s): s is Sample & { components: MatchScoreComponents } => s.components !== null,
  );
  if (usable.length === 0) return null;
  return Object.fromEntries(
    MATCH_SCORE_COMPONENT_KEYS.map((key) => [
      key,
      mean(usable.map((sample) => sample.components[key])),
    ]),
  ) as unknown as MatchScoreComponents;
}

/** The weighted total of a MEAN component vector. deriveMatchScore rounds
 * to an integer, which is right for a stored score and wrong for an
 * average of five of them, so the arithmetic is repeated here unrounded --
 * from the same exported weights, never a second copy of them. */
function weightedTotal(components: MatchScoreComponents): number {
  return (
    MATCH_SCORE_COMPONENT_KEYS.reduce(
      (sum, key) => sum + MATCH_SCORE_COMPONENT_WEIGHTS[key] * components[key],
      0,
    ) / 100
  );
}

async function scoreVariant(
  client: ReturnType<NonNullable<ReturnType<typeof createAnthropicClientFromEnv>>["forFeature"]>,
  bytes: Buffer,
  variant: string,
  runs: number,
  samples: Sample[],
): Promise<void> {
  const score = createClaudeScoreJob(client, bytes);
  for (let run = 0; run < runs; run++) {
    let result: ScoredJobFields;
    try {
      result = await score(ATTRIBUTION_JOB);
    } catch (err) {
      console.log(`  ${variant} run ${run + 1}: FAILED (${(err as Error).name})`);
      samples.push({
        variant,
        matchScore: null,
        components: null,
        levelFit: null,
        rationale: null,
      });
      continue;
    }
    samples.push({
      variant,
      matchScore: result.matchScore,
      components: result.components,
      levelFit: result.levelFit,
      rationale: result.rationale,
    });
    console.log(
      `  ${variant} run ${run + 1}: ${result.matchScore ?? "null"}  ${formatComponents(result.components)}`,
    );
  }
}

function numberArg(args: string[], flag: string, fallback: number): number {
  const index = args.indexOf(flag);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`${flag} must be a non-negative integer`);
  return value;
}

function stringArg(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  return index === -1 ? null : (args[index + 1] ?? null);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const baselineRuns = numberArg(args, "--baseline-runs", 5);
  const allRuns = numberArg(args, "--all-runs", 5);
  const eachRuns = numberArg(args, "--each-runs", 2);
  const reuse = stringArg(args, "--suggestions");
  const outArg = stringArg(args, "--out");
  const artifactPath = outArg === null ? DEFAULT_ARTIFACT_PATH : resolve(outArg);

  const original = buildAttributionResumeDocx();
  const read = extractDocxParagraphs(original);
  if (read.paragraphs === null) throw new Error(`fixture is not readable: ${read.failure}`);

  // Same inverted-safety pattern as the sibling eval scripts: anything
  // other than an exact --live stays a dry run with no API calls.
  if (!args.includes("--live")) {
    console.log(
      [
        "DRY RUN -- no API calls.",
        `  fixture: ${read.paragraphs.length} paragraphs, ${extractDocxText(original)?.length} chars of resume text,`,
        `           ${ATTRIBUTION_JOB_DESCRIPTION.length} chars of posting.`,
        reuse === null
          ? "  would make 1 Opus (effort high) suggestion call,"
          : `  would reuse the suggestion set in ${reuse} (no Opus call),`,
        `  then ${baselineRuns} baseline + ${allRuns} all-changes Sonnet scoring calls,`,
        `  then ${eachRuns} per suggestion (N unknown until the set exists).`,
        "Pass --live to actually call the API.",
      ].join("\n"),
    );
    return;
  }

  const provider = createAnthropicClientFromEnv({ recorder: noopUsageRecorder });
  if (provider === null) throw new Error("ANTHROPIC_API_KEY is not set");

  let suggestions: TailoringSuggestion[];
  let positioning: string | null;
  let gaps: TailoringGap[];

  if (reuse !== null) {
    // RE-SCORING A RECORDED SET, so a second measurement of the same
    // suggestions costs Sonnet calls and not another Opus one. Only sound
    // because buildAttributionResumeDocx is byte-stable: the anchors in a
    // recorded set still resolve against a freshly built fixture.
    const prior = JSON.parse(readFileSync(resolve(reuse), "utf8")) as Artifact;
    suggestions = prior.suggestions;
    positioning = prior.positioning;
    gaps = prior.gaps;
    console.log(`Reusing ${suggestions.length} recorded suggestion(s) from ${reuse}.`);
  } else {
    // THE SAME SEAM THE ROUTE USES, at the route's own length constraint
    // (TAILORING_LENGTH_CONSTRAINT in src/resumes/tailored-routes.ts), so
    // this measures what a user gets and not a variant of it.
    const suggester = createClaudeTailoringSuggester(provider.forFeature("resume_tailoring"));
    const outcome = await suggester.suggest({
      jobDescription: ATTRIBUTION_JOB_DESCRIPTION,
      paragraphs: read.paragraphs,
      lengthConstraint: {
        mode: "within_percent",
        percent: DEFAULT_TAILORING_LENGTH_PERCENT,
      },
    });
    if (outcome.status !== "suggested") {
      throw new Error(`suggestions were skipped: ${outcome.reason}`);
    }
    suggestions = outcome.suggestions;
    positioning = outcome.positioning;
    gaps = outcome.gaps;
    console.log(`\n${suggestions.length} suggestion(s), ${outcome.refusals.length} refusal(s)`);
    for (const refusal of outcome.refusals) {
      console.log(
        `  refused ${refusal.requestedAnchor.part}#${refusal.requestedAnchor.paragraphIndex}: ${refusal.reason}`,
      );
    }
  }

  const inserts = suggestions.filter((s) => s.operation === "insert_after").length;
  console.log(`mix: ${suggestions.length - inserts} reworded, ${inserts} added`);
  console.log(`positioning: ${positioning ?? "(none)"}`);

  // ---------------------------------------------------------------------
  // STEP 1: the cheap hypothesis, before a single scoring call.
  // ---------------------------------------------------------------------
  const cheap = checkCheapHypothesis(original, suggestions);
  console.log("\n=== CHEAP HYPOTHESIS: does the scorer read the TAILORED document? ===");
  console.log(`  writer produced bytes: ${cheap.wrote} (${cheap.refused} refusal(s))`);
  console.log(
    `  scored text: ${cheap.originalScoredChars} chars before -> ${cheap.tailoredScoredChars} after`,
  );
  console.log(
    `  new wording missing from the scored text: ${cheap.missingFromScoredText.length === 0 ? "none" : cheap.missingFromScoredText.join(", ")}`,
  );
  console.log(
    `  untouched paragraphs that changed anyway: ${cheap.collateralChanges.length === 0 ? "none" : cheap.collateralChanges.join(", ")}`,
  );

  // ---------------------------------------------------------------------
  // STEPS 2-4: the scoring runs.
  // ---------------------------------------------------------------------
  const scoring = provider.forFeature("tailoring_score_projection");
  const samples: Sample[] = [];

  console.log("\n=== BASELINE (unmodified resume, sampled repeatedly) ===");
  await scoreVariant(scoring, original, "baseline", baselineRuns, samples);

  const allWritten = applyApprovedTailoring(original, suggestions.map(toWriterChange));
  if (allWritten.bytes === null) throw new Error(`all-changes write failed: ${allWritten.failure}`);
  console.log("\n=== ALL CHANGES ACCEPTED (Nicole's own run) ===");
  await scoreVariant(scoring, allWritten.bytes, "all", allRuns, samples);

  console.log("\n=== ONE CHANGE AT A TIME ===");
  for (const suggestion of suggestions) {
    const one = applyApprovedTailoring(original, [toWriterChange(suggestion)]);
    if (one.bytes === null) {
      console.log(`  ${suggestion.suggestionId}: write failed (${one.failure})`);
      continue;
    }
    if (one.refused.length > 0) {
      console.log(`  ${suggestion.suggestionId}: refused (${one.refused[0].reason})`);
      continue;
    }
    await scoreVariant(scoring, one.bytes, suggestion.suggestionId, eachRuns, samples);
  }

  // ---------------------------------------------------------------------
  // THE TABLE.
  // ---------------------------------------------------------------------
  const byVariant = (variant: string): Sample[] => samples.filter((s) => s.variant === variant);
  const baseline = meanComponents(byVariant("baseline"));
  if (baseline === null) throw new Error("no usable baseline sample");
  const baselineTotal = weightedTotal(baseline);

  const spread = byVariant("baseline")
    .map((s) => s.matchScore)
    .filter((value): value is number => value !== null);
  console.log("\n=== RESULTS ===");
  console.log(
    `baseline: mean total ${baselineTotal.toFixed(2)}, samples [${spread.join(", ")}], spread ${Math.max(...spread) - Math.min(...spread)}`,
  );
  console.log(
    `baseline mean components: ${MATCH_SCORE_COMPONENT_KEYS.map((k) => `${k}=${baseline[k].toFixed(1)}`).join(" ")}`,
  );
  // THE NOISE FLOOR, PRINTED NEXT TO THE SIGNAL. Every delta below has to
  // be read against the spread of the SAME bytes scored repeatedly: a move
  // inside this band is not evidence of anything the suggestions did.
  const baselineComponentSamples = byVariant("baseline")
    .map((sample) => sample.components)
    .filter((components): components is MatchScoreComponents => components !== null);
  console.log(
    `baseline component spread (same bytes, ${baselineComponentSamples.length} samples): ${MATCH_SCORE_COMPONENT_KEYS.map(
      (key) => {
        const values = baselineComponentSamples.map((components) => components[key]);
        return `${key}=${Math.min(...values)}-${Math.max(...values)}`;
      },
    ).join(" ")}`,
  );

  const row = (label: string, variant: string): number | null => {
    const components = meanComponents(byVariant(variant));
    if (components === null) {
      console.log(`${label.padEnd(26)} (no usable sample)`);
      return null;
    }
    const delta = weightedTotal(components) - baselineTotal;
    const parts = MATCH_SCORE_COMPONENT_KEYS.map(
      (key) => `${key.slice(0, 4)} ${(components[key] - baseline[key]).toFixed(1).padStart(6)}`,
    ).join("  ");
    console.log(`${label.padEnd(26)} total ${delta.toFixed(2).padStart(7)}   ${parts}`);
    return delta;
  };

  console.log("\nDeltas against the baseline mean (negative = the change lowered the score):");
  const allDelta = row("ALL CHANGES", "all");
  console.log("");
  const individual: Array<{ id: string; delta: number }> = [];
  for (const suggestion of suggestions) {
    const delta = row(
      `${suggestion.suggestionId} [${suggestion.operation}]`,
      suggestion.suggestionId,
    );
    if (delta !== null) individual.push({ id: suggestion.suggestionId, delta });
  }

  if (individual.length > 0 && allDelta !== null) {
    const sum = individual.reduce((total, entry) => total + entry.delta, 0);
    const negative = individual.filter((entry) => entry.delta < 0);
    const worst = [...individual].sort((a, b) => a.delta - b.delta)[0];
    const biggest = [...individual].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
    console.log("\n=== SHAPE OF THE DISTRIBUTION ===");
    console.log(
      `  ${negative.length} of ${individual.length} single changes scored BELOW baseline`,
    );
    console.log(`  sum of single-change deltas: ${sum.toFixed(2)}`);
    console.log(`  all-changes-at-once delta:   ${allDelta.toFixed(2)}`);
    console.log(`  most negative single change: ${worst.id} at ${worst.delta.toFixed(2)}`);
    console.log(
      `  largest single change by magnitude: ${biggest.id} at ${biggest.delta.toFixed(2)} (${
        allDelta === 0
          ? "n/a"
          : `${((biggest.delta / allDelta) * 100).toFixed(0)}% of the combined move`
      })`,
    );
    // SUB-ADDITIVITY IS ITSELF A FINDING. If the six changes each moved the
    // score independently, the sum of their single deltas and the
    // all-at-once delta would agree. They do not have to, and the ratio is
    // what says whether the scorer is reading the document as a whole or
    // tallying its lines.
    console.log(`  additivity: sum/all = ${allDelta === 0 ? "n/a" : (sum / allDelta).toFixed(2)}x`);
  }

  const artifact: Artifact = {
    ticket: "35868e6",
    measuredAt: new Date().toISOString(),
    measuredAgainst: {
      commit: process.env.GIT_COMMIT ?? null,
      note:
        "Current main AFTER bcef653 (REORDER AND RENAME, NEVER DROP lifted) and 67fb8ba " +
        "(length ceiling +5% -> +40%), and BEFORE 76375b3 (short-line floor on the length cap). " +
        "Nicole's own 71->65 run predates the first two, so this is not a faithful replay of it.",
      tailoringLengthPercent: DEFAULT_TAILORING_LENGTH_PERCENT,
    },
    fixture: {
      resumeParagraphs: ATTRIBUTION_RESUME_PARAGRAPHS.length,
      resumeChars: extractDocxText(original)?.length ?? 0,
      jobDescriptionChars: ATTRIBUTION_JOB_DESCRIPTION.length,
    },
    cheapHypothesis: cheap,
    positioning,
    gaps,
    suggestions,
    samples,
  };
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`);
  console.log(`\nArtifact written: ${artifactPath}`);
}

await main();
