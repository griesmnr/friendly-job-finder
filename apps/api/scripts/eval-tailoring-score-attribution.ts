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
//     more here than it looks. WHEN THIS RAN, in production the "before"
//     number was READ FROM THE DATABASE (findScoreProjectionInputsForUser --
//     "THE BEFORE NUMBER IS READ, NEVER RECOMPUTED") while the "after"
//     number was a fresh call, so whatever that spread is, production
//     charged all of it to the suggestions.
//
//     THAT IS NO LONGER TRUE, and this measurement is why: ticket ff3402d
//     removed the stored read, so the route now scores the unmodified
//     resume in the same request. The spread this script measures is what
//     still remains between two FRESH calls, and it is what
//     SCORE_NOISE_FLOOR / compareMatchScores (packages/shared) were sized
//     from. Left in rather than deleted because the sentence above is what
//     the recorded artifacts were gathered under; reading them as a report
//     on today's production path would be wrong.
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
// ==========================================================================
// WHAT THE TWO RUNS COMMITTED BESIDE THIS FILE ACTUALLY FOUND (2026-12-24)
// ==========================================================================
//
// Measured against main at d1af340 -- AFTER bcef653 (REORDER AND RENAME,
// NEVER DROP lifted) and 67fb8ba (length ceiling +5% -> +40%), and BEFORE
// 76375b3 (a short-line floor on that cap). Nicole's 71->65 predates the
// first two, so NOTHING BELOW IS A REPLAY OF HER RUN.
//
// READ THE FIXTURE'S HEADER FIRST (test/fixtures/tailoring-attribution.ts).
// This pairing's baseline is 69.9 / 74.8 / 26.7 / 41.1 against her 80 / 85 /
// 30 / 68. Keyword coverage 41 against 68 means a tailorer whose repertoire
// is renaming things into the posting's words had far more headroom here
// than it had on her resume -- which is on its own a sufficient explanation
// for why this measurement came out positive where hers came out negative.
// Every conclusion below is bounded by that.
//
// 1. THE CHEAP HYPOTHESIS IS CLEAN. The scorer reads the tailored document.
//    Both runs: every new wording present in extractDocxText of the written
//    bytes, zero untouched paragraphs disturbed, zero refusals. Pinned in
//    test/tailoring-score-attribution.test.ts so it stays answered.
//
// 2. ON THIS FIXTURE THE SUGGESTIONS RAISE THE SCORE, AS A POPULATION. All
//    fifteen all-changes samples land at 64.1-66.0, entirely outside the
//    baseline's 56.1-61.2; twenty of twenty-two single-change samples reach
//    60 or above against seven of fifteen baseline samples. That population
//    claim is solid. NO INDIVIDUAL ROW IS. At two samples per change the
//    per-row figures carry about +/-2, and #24 duly reads +3.58 in run 1 and
//    -0.16 in run 2 -- so "eleven of twelve changes raised the score" is not
//    a resolvable statement and is not made here.
//
//    WHAT THIS DOES NOT SHOW is that her drop would not reproduce on HER
//    pairing. It was not observed on a fixture with much more vocabulary
//    headroom than hers. Her pairing remains untested.
//
// 3. THE SCORER'S NOISE IS BIMODAL, AND ITS SIGNATURE IS ALL FOUR DOWN AT
//    ONCE. Fifteen scoring calls over the SAME unmodified bytes: seven
//    returned the identical vector (72, 78, 30, 42) = 61.2 and the other
//    eight sit in a low cluster at 56.1-58.1. skillsMatch and
//    experienceDepth take two values each and move together at r = 1.00;
//    skills/domain r = 0.85. So a five-point swing here is not a two-sigma
//    event, it is a mode flip with a ~53% chance per draw of landing low
//    (EIGHT of fifteen; the ~47% written here until ff3402d's review is the
//    share that landed HIGH), and quoting "sd 2.25" alone understates it.
//
//    THIS TICKET OPENED BY TREATING "not one axis -- all of them" AS
//    EVIDENCE AGAINST NOISE. It is the opposite. Of the 210 ordered pairs
//    of baseline samples, 80 show a total drop, and ALL 80 have all four
//    components non-increasing together; 28 of them -- 13% of all pairs --
//    have all four STRICTLY down, which is the exact shape Nicole reported.
//    On a document that did not change at all.
//
// 4. THE NOISE FIGURES ARE A DESCRIPTION, NOT A BOUND. The 210 pairings are
//    drawn from fifteen samples, so their uncertainty is that of n=15 and
//    the tail has resolution about 1/15. The right statement about her
//    6-point total is "it exceeds the largest drop seen in fifteen draws
//    (-5.1)" -- NOT "it is outside the null band". Fifteen draws cannot
//    bound the tail of a bimodal distribution, and an earlier version of
//    this header said otherwise.
//
// 5. ONE REWRITE THAT SAID LESS COST KEYWORD COVERAGE, in both runs. Change
//    #9 shortened its line (104 -> 95 chars both times) and is the only
//    suggestion to lower keywordCoverage: its four samples are 35, 38, 38,
//    38, where the baseline's fifteen are three 38s, one 40 and eleven 42s.
//    So three of its four samples sit at or below the baseline's 20th
//    percentile and the fourth falls below the baseline MINIMUM. Four of
//    four, across two independent suggestion sets. Suggestive, not
//    established -- it is one change, and bcef653 newly permits a rewrite
//    to say less.
//
// 6. ON VOLUME, THE HONEST NUMBER IS NARROWER THAN IT FIRST LOOKS. Six and
//    five changes, over 14 CONTENT paragraphs -- not the 25 that
//    selectTailoringParagraphs returns, because the prompt forbids
//    rewriting the other 11 (headings, the name, the contact line, three
//    job-title lines, the education line: "Never rewrite a paragraph that
//    is a section heading, a job title, an employer name, a date or date
//    range, or contact details").
//
//    AND THE PROMPT INSTRUCTS WHAT LOOKED LIKE RETICENCE. It says "Write
//    the MINIMUM set of changes" and "MAKE THE SMALLEST CHANGES NECESSARY",
//    and it deliberately asks for gaps it cannot close ("A requirement the
//    resume genuinely cannot speak to STILL BELONGS IN THE LIST"). Of the
//    12 and 10 gaps listed, roughly half -- HIPAA, FHIR, 21 CFR, clinical
//    experience, EDC/CDISC, dbt/Snowflake -- have no evidence anywhere in
//    this fixture and were never closable. "Lists 12, acts on 6" is the
//    prompt working as written, not reticence.
//
//    THE GENUINE SHORTFALL SURVIVES AND IS STILL REAL: ZERO insertions in
//    either run, where one or two gaps per run had evidence to draw on,
//    plus single-word edits ("import" -> "ingestion"). But this fixture is
//    a sparse synthetic resume with little material to insert FROM, so it
//    CANNOT separate "the prompt will not insert" from "there was nothing
//    here to insert". That separation needs a denser fixture and is not
//    this ticket's to make.
//
// Attribution tables, per-call samples and both suggestion sets are in
// scripts/artifacts/35868e6-attribution*.json. Every figure above is
// recomputable from them; scripts/audit-fixture-originality.ts is the other
// check that was run against this fixture.
//
// THE RESUME AND POSTING ARE INVENTED -- see test/fixtures/
// tailoring-attribution.ts, which also explains why they are calibrated to
// the profile Nicole's run started from. Nothing is derived from the
// gitignored docx-samples/.
// --------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { MatchScoreComponents } from "@friendly-job-finder/shared";
import {
  MATCH_SCORE_COMPONENT_KEYS,
  MATCH_SCORE_COMPONENT_WEIGHTS,
} from "@friendly-job-finder/shared";
import { createAnthropicClientFromEnv } from "../src/integrations/anthropic/client.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import {
  SCORING_MODEL,
  type ScoredJobFields,
  createClaudeScoreJob,
} from "../src/matching/scoring.js";
import { type ApprovedTailoringChange, applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import { extractDocxParagraphs, extractDocxText } from "../src/resumes/docx-text.js";
import {
  DEFAULT_TAILORING_LENGTH_PERCENT,
  TAILORING_MODEL,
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
  /**
   * WHAT THIS RUN WAS TAKEN AGAINST, DERIVED AND NOT TYPED IN. A scoring
   * measurement is only readable against the prompt that produced it, and
   * the prompt is whatever `commit` points at.
   *
   * EVERY FIELD HERE IS COMPUTED AT RUN TIME. The first version of this
   * block read `commit` from a GIT_COMMIT environment variable nobody sets
   * -- so it was null in both committed runs and the commit survived only
   * in a code comment -- and carried a hand-written `note` naming three
   * tickets, a sentence that was true the day it was typed and would
   * silently become false on the next re-run. A field that describes the
   * run has to be read from the run.
   */
  measuredAgainst: {
    /** `git rev-parse HEAD`, or null when that cannot be read. */
    commit: string | null;
    /**
     * Whether the worktree had uncommitted changes. LOAD-BEARING, not
     * trivia: a measurement taken over a dirty tree is NOT reproducible
     * from `commit`, and without this field it would look as though it
     * were.
     */
    dirty: boolean | null;
    /** The models that actually produced this run, from their own constants. */
    tailoringModel: string;
    scoringModel: string;
    tailoringLengthPercent: number;
    note: string;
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

/** `git rev-parse HEAD` for the directory this script lives in. Null rather
 * than throwing: an eval that cannot read git still has a measurement worth
 * recording, and a null says plainly that the commit is unknown -- which an
 * absent field, or a stale hardcoded one, does not. */
function gitRevParseHead(): string | null {
  return readGit(["rev-parse", "HEAD"]);
}

/** Whether anything is uncommitted -- see `measuredAgainst.dirty`. */
function gitWorktreeDirty(): boolean | null {
  const status = readGit(["status", "--porcelain"]);
  return status === null ? null : status !== "";
}

function readGit(argv: string[]): string | null {
  try {
    return execFileSync("git", argv, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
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
      `  ${negative.length} of ${individual.length} single changes scored below the baseline MEAN (see the resolution note below)`,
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
    // NO ADDITIVITY RATIO IS REPORTED, AND THAT IS A CORRECTION. An earlier
    // version printed sum/all and read a value above 1 as evidence that the
    // scorer judges the document holistically rather than tallying its
    // lines. It is not evidence of that. The baseline here is BIMODAL (see
    // this file's header), and nearly every single-change document clears
    // the low mode -- so each row books the SAME few points for "the
    // document no longer flips low", once per row and N times in the sum.
    // Saturation of one shared effect and holistic reading produce the same
    // ratio, and nothing in this run separates them.
    //
    // What IS diagnostic is how many samples clear the baseline's high
    // mode, so that is what gets printed.
    const baselineTotals = byVariant("baseline")
      .map((sample) => sample.components)
      .filter((components): components is MatchScoreComponents => components !== null)
      .map(weightedTotal);
    const highMode = Math.max(...baselineTotals);
    const clears = (variant: string): string => {
      const totals = byVariant(variant)
        .map((sample) => sample.components)
        .filter((components): components is MatchScoreComponents => components !== null)
        .map(weightedTotal);
      return `${totals.filter((total) => total >= highMode).length}/${totals.length}`;
    };
    console.log(
      `  samples reaching the baseline's best sample (${highMode.toFixed(1)}): baseline ${clears("baseline")}, all ${clears("all")}`,
    );
    // AND THE RESOLUTION, stated next to the rows it governs, because a row
    // measured twice cannot support a claim about that one change.
    console.log(
      `  NOTE: ${eachRuns} sample(s) per single change -- individual rows are not resolvable; read the population, not a row.`,
    );
  }

  const artifact: Artifact = {
    ticket: "35868e6",
    measuredAt: new Date().toISOString(),
    measuredAgainst: {
      commit: gitRevParseHead(),
      dirty: gitWorktreeDirty(),
      tailoringModel: TAILORING_MODEL,
      scoringModel: SCORING_MODEL,
      tailoringLengthPercent: DEFAULT_TAILORING_LENGTH_PERCENT,
      // TRUE ON EVERY RE-RUN, which is the only kind of sentence that
      // belongs in a generated file. It says where to look rather than
      // asserting what will be found there; the prompt history of the two
      // runs committed on 2026-12-24 is in this script's header, versioned
      // alongside them and readable at `commit`.
      note:
        "The prompt, scorer and length cap this run used are whatever `commit` points at; " +
        "`dirty` says whether uncommitted edits were also in the tree, in which case `commit` " +
        "does not fully describe the run. This script's header at that commit describes the " +
        "prompt history of the runs committed with it.",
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
