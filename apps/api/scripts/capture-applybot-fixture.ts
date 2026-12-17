// --------------------------------------------------------------------------
// Ticket 7fa9495 (ApplyBot epic 7dfa30b child #1, docs/applybot-form-filling.md
// §9.1/§9.4): refreshes ONE of the three real-vendor form fixtures under
// test/fixtures/applybot-forms/forms/ by rendering a real, public job
// posting with a real headless Chromium -- the same way the ApplyBot
// worker itself will read a posting (design §2.2 point 2: Ashby's form
// does not exist until JS runs, so a fetch-and-parse capture would commit
// an empty shell for a third of our vendors).
//
//   pnpm --filter @friendly-job-finder/api exec tsx \
//     scripts/capture-applybot-fixture.ts <vendor> <url>
//
//   vendor is one of: greenhouse | lever | ashby
//   url    is a real, public apply-form URL for that vendor
//
// Example invocations, with PLACEHOLDER urls -- not the actual postings
// this ticket's fixtures were captured from. (Review fix #3, second
// round: an earlier version of this comment named the real employer and
// posting here, which is the same disclosure the sanitiser exists to
// blank OUT of the committed fixture; a comment is not exempt just
// because it isn't the fixture file itself.) Substitute a real, public
// apply-form URL for the vendor you're refreshing:
//   tsx scripts/capture-applybot-fixture.ts greenhouse \
//     https://job-boards.greenhouse.io/<employer-board-slug>/jobs/<posting-id>
//   tsx scripts/capture-applybot-fixture.ts lever \
//     https://jobs.lever.co/<employer-board-slug>/<posting-id>/apply
//   tsx scripts/capture-applybot-fixture.ts ashby \
//     https://jobs.ashbyhq.com/<employer-board-slug>/<posting-id>/application
//
// READ-ONLY, BY POLICY NOT JUST BY HABIT: this script only ever calls
// page.goto() on the given URL. It never fills a field, never clicks
// anything, and never submits. It makes exactly the same kind of request
// a human skimming the posting makes.
//
// WHY IT EXISTS, and why it is a script and not a one-time manual step:
// the design doc is explicit that sanitised captures WILL drift as vendors
// redesign (§3.1's "fixtures as a drift alarm"; §9.4 is the same idea
// applied to the live adapter rather than the committed fixture), and that
// the only real alarm is a human looking on purpose. This is that
// mechanism. Re-run it against the SAME posting (or
// a fresh one from the same vendor) when something looks off, then read
// the `git diff` it prints -- that diff, not this script's exit code, is
// the actual review step.
//
// SANITIZATION is delegated entirely to ./applybot-fixture-sanitize.ts
// (unit-tested separately): strip every script/iframe/external-resource
// tag, then redact the employer's own name. The per-vendor REDACT_TERMS
// below is the thing most likely to need a human's attention on a re-run
// -- a vendor redesign can introduce a NEW place the employer's name
// appears (a new meta tag, a new footer link) that an old term list
// doesn't catch, which is exactly why the printed hit-count-per-term and
// the `git diff` matter more than "the script exited 0".
// --------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { sanitizeCapturedForm } from "./applybot-fixture-sanitize.js";

const API_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const FORMS_DIR = path.join(API_DIR, "test/fixtures/applybot-forms/forms");

type Vendor = "greenhouse" | "lever" | "ashby";

/** Employer-identifying terms to redact, per vendor, for the posting this
 * ticket's own fixtures were captured from. A re-capture against a
 * DIFFERENT posting (different employer) must pass its own --redact list
 * -- these defaults are a convenience for refreshing the SAME posting,
 * not a claim that they cover every future one.
 *
 * `ashby` has NO default, on purpose, and must never be given one that
 * equals "Ashby": that is also the PLATFORM's own name, which this
 * ticket's review (7fa9495) caught redacting 46 distinct `ashby-*`
 * structural class/data hooks (173 occurrences) -- including
 * `ashby-application-form-submit-button`, the only identity the real
 * submit control has, since it carries no `type` and no `id`. Pass the
 * real employer's name explicitly: `--redact "Acme Inc"`. */
const DEFAULT_REDACT_TERMS: Record<Vendor, readonly string[]> = {
  greenhouse: ["Vercel"],
  lever: ["Outreach"],
  ashby: [],
};

/** A redact term that matches this many times almost certainly hit
 * something structural (a CSS class hook, a repeated platform string),
 * not employer prose -- "Ashby" on an Ashby-hosted posting is exactly
 * this shape (173 hits). Not a hard limit (a very common employer name
 * like "The" would be absurd, but a one-word company name legitimately
 * CAN recur often in a long job description) -- a loud warning, so a
 * human looks, rather than a silent correctness bug shipped in a
 * fixture. */
const SUSPICIOUSLY_HIGH_HIT_COUNT = 50;

function usage(): never {
  console.error(
    [
      "Usage: tsx scripts/capture-applybot-fixture.ts <vendor> <url> [--redact term1,term2,...]",
      "  vendor: greenhouse | lever | ashby",
      "",
      "Captures a REAL, public apply-form page (read-only: no fill, no click, no submit),",
      "sanitizes it (scripts/captcha/third-party resources stripped, employer name redacted),",
      "and writes test/fixtures/applybot-forms/forms/<vendor>.html, then prints a git diff.",
    ].join("\n"),
  );
  process.exit(2);
}

function parseArgs(argv: string[]): { vendor: Vendor; url: string; redactTerms: string[] } {
  const [vendor, url, ...rest] = argv;
  if (vendor !== "greenhouse" && vendor !== "lever" && vendor !== "ashby") usage();
  if (!url || !/^https?:\/\//.test(url)) usage();
  const redactFlagIndex = rest.indexOf("--redact");
  const extraTerms =
    redactFlagIndex >= 0 && rest[redactFlagIndex + 1]
      ? rest[redactFlagIndex + 1]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const redactTerms = [...new Set([...DEFAULT_REDACT_TERMS[vendor], ...extraTerms])];
  return { vendor, url, redactTerms };
}

async function capture(vendor: Vendor, url: string): Promise<string> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    // "load", not "networkidle": a real Lever posting's hCaptcha/LinkedIn
    // widgets keep background requests alive well past "load", which made
    // networkidle time out during this ticket's own capture.
    await page.goto(url, { waitUntil: "load", timeout: 45_000 });
    // Client-rendered vendors (Ashby -- design §2.2 point 2) build their
    // form after `load` fires. A fixed settle window is the honest
    // description of what this script does; it is a manual, occasional
    // operator tool, not a latency-sensitive one.
    await page.waitForTimeout(2_000);
    return await page.content();
  } finally {
    await browser.close();
  }
}

function printGitDiff(relPath: string): void {
  try {
    const status = execFileSync("git", ["status", "--porcelain", "--", relPath], {
      cwd: API_DIR,
      encoding: "utf8",
    }).trim();
    if (status.startsWith("??")) {
      console.log(
        "(new file, not yet tracked by git -- nothing for `git diff` to compare against. " +
          "`git add` it, review the content directly, then commit.)",
      );
      return;
    }
    const stat = execFileSync("git", ["diff", "--stat", "--", relPath], {
      cwd: API_DIR,
      encoding: "utf8",
    });
    console.log(stat.trim() === "" ? "(no change)" : stat.trim());
    const full = execFileSync("git", ["diff", "--", relPath], { cwd: API_DIR, encoding: "utf8" });
    if (full.trim() !== "") {
      console.log("\n--- full diff (review this before committing) ---\n");
      console.log(full);
    }
  } catch (err) {
    console.log(
      `(could not run \`git diff\` automatically: ${(err as Error).message}. Run ` +
        `\`git diff -- apps/api/test/fixtures/applybot-forms/forms/${path.basename(relPath)}\` yourself.)`,
    );
  }
}

async function main(): Promise<void> {
  const { vendor, url, redactTerms } = parseArgs(process.argv.slice(2));
  console.log(`Capturing ${vendor} fixture from ${url} (read-only: no fill, no click, no submit)`);

  const rawHtml = await capture(vendor, url);
  const result = sanitizeCapturedForm(rawHtml, { redactTerms });

  const outPath = path.join(FORMS_DIR, `${vendor}.html`);
  mkdirSync(FORMS_DIR, { recursive: true });
  let previousBytes = 0;
  try {
    previousBytes = readFileSync(outPath, "utf8").length;
  } catch {
    // No previous fixture -- first capture for this vendor.
  }
  writeFileSync(outPath, result.html, "utf8");

  console.log(
    [
      "",
      `raw page:        ${rawHtml.length.toLocaleString()} bytes`,
      `sanitized:       ${result.html.length.toLocaleString()} bytes${previousBytes ? ` (was ${previousBytes.toLocaleString()})` : ""}`,
      `removed <script>/<noscript>: ${result.removedScriptTags}`,
      `removed <iframe>:            ${result.removedIframeTags}`,
      `removed resource tags:       ${result.removedResourceTags} (link/img/picture/source/video/audio/object/embed)`,
      `removed non-essential <meta>: ${result.removedMetaTags}`,
      `neutralized external url(...): ${result.neutralizedExternalUrls}`,
      `blanked credential/identifier attributes: ${result.blankedAttributes} (data-lnkd-debug/data-api-key/data-integration-context/data-company-job-code/data-sitekey)`,
      `blanked input values (accountId / cards[...][baseTemplate]): ${result.blankedInputValues}`,
      "redacted term hits:",
      ...Object.entries(result.redactedTermHits).map(
        ([term, hits]) => `  ${JSON.stringify(term)}: ${hits}`,
      ),
      "",
      `wrote ${path.relative(API_DIR, outPath)}`,
      "",
    ].join("\n"),
  );

  for (const [term, hits] of Object.entries(result.redactedTermHits)) {
    if (hits === 0) {
      console.warn(
        `WARNING: redact term ${JSON.stringify(term)} matched 0 times. Either the vendor no longer shows it (fine) or it moved somewhere this term doesn't match (check the diff below).`,
      );
    } else if (hits >= SUSPICIOUSLY_HIGH_HIT_COUNT) {
      console.warn(
        `WARNING: redact term ${JSON.stringify(term)} matched ${hits} times -- suspiciously high for employer prose. This is exactly the shape of hitting a STRUCTURAL token (a CSS class hook, a repeated platform string) instead of the employer's name (ticket 7fa9495 review: redacting "Ashby" on an Ashby-hosted posting did this to 46 distinct class hooks). Read the diff below before committing.`,
      );
    }
  }

  printGitDiff(path.relative(API_DIR, outPath));
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
