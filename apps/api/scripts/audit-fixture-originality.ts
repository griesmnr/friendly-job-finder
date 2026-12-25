// --------------------------------------------------------------------------
// DOES ANYTHING IN A COMMITTED FIXTURE COME FROM THE REAL RESUMES?
//
// docx-samples/ holds Nicole's and her friends' actual resumes. It is
// gitignored and nothing may be committed from it or derived from it without
// sanitising. Ticket 35868e6 added a synthetic resume and posting
// (test/fixtures/tailoring-attribution.ts) and claimed they are invented, and
// ticket 338136c added a second, denser pair with the same claim
// (test/fixtures/tailoring-insertion.ts). THIS SCRIPT IS HOW THAT CLAIM IS
// CHECKED, for every such fixture at once (see FIXTURES below), and it is
// committed because an audit that is not committed cannot be re-run by the
// person who has to believe it -- 35868e6's own reviewer had to rewrite it
// from scratch to verify the result.
//
//   npx tsx apps/api/scripts/audit-fixture-originality.ts
//
// It reads docx-samples/ and NEVER PRINTS ITS CONTENT. Output is counts, file
// names and the fixture's own words only. That restraint is not politeness:
// a report is itself a commit, and quoting a value you are reporting the
// removal of puts it straight back into the object database (CLAUDE.md's RTK
// section, the third occurrence of that mistake).
//
// WHY N-GRAMS AND NOT grep. A fixture copied from a real resume and then
// lightly edited shares long word sequences with it while matching no single
// literal you would think to grep for. Four words is short enough to catch
// paraphrase-with-substitution and long enough that ordinary English
// ("and the rest of") is rare in a corpus this small -- and the positive
// control below measures that directly rather than assuming it.
//
// THE TWO CONTROLS, both of which exist because a zero can mean "clean" or
// can mean "the instrument is blind", and nothing distinguishes them from the
// zero itself:
//
//  1. AN IN-SCOPE POSITIVE CONTROL. A 4-gram lifted from the corpus must be
//     found IN the corpus. CLAUDE.md's rule, learned the hard way on f11969e:
//     a control has to live in the thing actually being scanned. A repo-wide
//     string proves nothing about a corpus of .docx bodies.
//
//  2. A SENSITIVITY CONTROL. Two real resumes are compared against each
//     other. Two documents of the same KIND, written by different people,
//     should share a substantial number of 4-grams ("software engineer at
//     the", section headings, date formats). If that count came back zero,
//     the comparison would be incapable of detecting overlap at all and the
//     fixture's zero would mean nothing. This is the control the first
//     version of this audit did not have.
//
// Exit 0 when the fixture is clean AND both controls fired. Exit 1 on any
// overlap, and ALSO on a control that did not fire -- a blind instrument is
// a failed audit, not a passed one.
// --------------------------------------------------------------------------

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { extractDocxText } from "../src/resumes/docx-text.js";
import {
  ATTRIBUTION_JOB_DESCRIPTION,
  ATTRIBUTION_RESUME_PARAGRAPHS,
} from "../test/fixtures/tailoring-attribution.js";
import {
  INSERTION_JOB_DESCRIPTION,
  INSERTION_RESUME_PARAGRAPHS,
} from "../test/fixtures/tailoring-insertion.js";

/**
 * EVERY COMMITTED SYNTHETIC RESUME/POSTING PAIR, audited in one pass (ticket
 * 338136c added the second one). Listed here rather than in one concatenated
 * blob so that a finding names WHICH fixture it is in -- a shared gram tells
 * you nothing useful if you then have to go and work out which file to look
 * at. The exit code is still "any finding fails the run".
 */
const FIXTURES: Array<{ ticket: string; file: string; text: string }> = [
  {
    ticket: "35868e6",
    file: "test/fixtures/tailoring-attribution.ts",
    text: [...ATTRIBUTION_RESUME_PARAGRAPHS, ATTRIBUTION_JOB_DESCRIPTION].join("\n"),
  },
  {
    ticket: "338136c",
    file: "test/fixtures/tailoring-insertion.ts",
    text: [...INSERTION_RESUME_PARAGRAPHS, INSERTION_JOB_DESCRIPTION].join("\n"),
  },
];

/**
 * Defaults to the MAIN checkout's copy, and takes an override as argv[2].
 * A worktree has no docx-samples/ of its own -- the directory is gitignored,
 * so `git worktree add` does not populate it -- which is why this is an
 * absolute path rather than one relative to this file. For the same reason
 * this script is hand-run and is NOT part of the suite: on a fresh clone,
 * and in CI, the directory does not exist at all, and a test that skips
 * itself whenever the thing it audits is absent is worse than no test.
 */
const SAMPLES_DIR = process.argv[2] ?? "/workspace/docx-samples";
const N = 4;

/** Case- and punctuation-insensitive word sequence. Comparing raw text would
 * miss a copy that changed a comma, which is exactly the copy worth
 * catching. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter((word) => word !== "");
}

function ngrams(text: string, n: number): Set<string> {
  const parts = words(text);
  const out = new Set<string>();
  for (let i = 0; i + n <= parts.length; i++) out.add(parts.slice(i, i + n).join(" "));
  return out;
}

function docxFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...docxFilesUnder(path));
    else if (entry.endsWith(".docx")) out.push(path);
  }
  return out;
}

function main(): void {
  let failures = 0;

  const files = docxFilesUnder(SAMPLES_DIR);
  const texts = new Map<string, string>();
  for (const file of files) {
    const text = extractDocxText(readFileSync(file));
    if (text !== null) texts.set(file, text);
  }
  console.log(`corpus: ${files.length} .docx found, ${texts.size} readable`);
  if (texts.size === 0) throw new Error(`no readable .docx under ${SAMPLES_DIR}`);

  const corpus = [...texts.values()].join("\n");
  const corpusGrams = ngrams(corpus, N);
  console.log(`corpus ${N}-grams: ${corpusGrams.size}`);

  // CONTROL 1: in-scope positive control.
  const corpusWords = words(corpus);
  const control = corpusWords.slice(40, 40 + N).join(" ");
  const controlFound = corpusGrams.has(control);
  console.log(`control 1 (a ${N}-gram taken from the corpus) found in corpus: ${controlFound}`);
  if (!controlFound) {
    failures++;
    console.log("  - THE INSTRUMENT IS BLIND: a gram lifted from the corpus was not found in it.");
  }

  // CONTROL 2: sensitivity. Two real documents must overlap each other.
  const [first, second] = [...texts.keys()];
  if (second === undefined) {
    failures++;
    console.log("  - CANNOT RUN THE SENSITIVITY CONTROL: fewer than two readable documents.");
  } else {
    const a = ngrams(texts.get(first) as string, N);
    const b = ngrams(texts.get(second) as string, N);
    const shared = [...a].filter((gram) => b.has(gram)).length;
    console.log(
      `control 2 (two real documents compared to each other): ${shared} shared ${N}-grams`,
    );
    if (shared === 0) {
      failures++;
      console.log(
        "  - THE COMPARISON CANNOT DETECT OVERLAP: two real resumes share no gram, so the",
      );
      console.log("    fixture sharing none proves nothing.");
    }
  }

  // THE ACTUAL QUESTION, once per committed fixture.
  for (const fixture of FIXTURES) {
    const grams = ngrams(fixture.text, N);
    const shared = [...grams].filter((gram) => corpusGrams.has(gram));
    console.log(
      `\n${fixture.file} (ticket ${fixture.ticket}): ${grams.size} ${N}-grams, ` +
        `${shared.length} shared with the real resumes`,
    );
    for (const gram of shared) {
      failures++;
      // Printing the FIXTURE's own words, which are invented and already
      // committed -- never a span that exists only in a real resume.
      console.log(`  - SHARED: ${JSON.stringify(gram)}`);
    }

    // A per-file breakdown only when something was found, so a clean run says
    // nothing about any individual's document.
    if (shared.length > 0) {
      for (const [file, text] of texts) {
        const documentGrams = ngrams(text, N);
        const hits = shared.filter((gram) => documentGrams.has(gram)).length;
        if (hits > 0) console.log(`  - ${hits} in ${file}`);
      }
    }
  }

  console.log(`\n${failures} finding(s).`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main();
