import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import type { ApplyJobResult } from "./jobs.js";

// --------------------------------------------------------------------------
// One ApplyBot job's browser work (ticket fb67794, walking skeleton): open
// the job URL in a FRESH browser context, screenshot it, close the context.
// No form filling, no preference reading -- that is later epic work.
//
// ISOLATION MODEL. The worker keeps one Chromium process (Browser) and
// gives every job its own BrowserContext. A context is Chromium's
// incognito-profile unit: its own cookie jar, localStorage/IndexedDB,
// cache, permissions and service workers, sharing nothing with any other
// context. A new one is created per JOB, not per user, so even two jobs for
// the same user start blank (the real feature may later want per-user
// persisted state, e.g. a logged-in ATS session; that would be an explicit
// storageState per user, never a shared live context). What contexts do
// NOT give is OS-process isolation from a browser exploit -- see the
// ticket's learnings note.
// --------------------------------------------------------------------------

export interface BrowserJobInput {
  jobId: string;
  userId: string;
  applicationId: string;
  jobUrl: string;
}

export interface BrowserJobOptions {
  /** Screenshots go to <screenshotDir>/<userId>/<applicationId>/<jobId>.png. */
  screenshotDir: string;
  /** Navigation timeout. Default 30s. */
  navigationTimeoutMs?: number;
  /**
   * Called with the job's own context and page just before the context is
   * closed. Exists so the isolation test can inspect a job's context state
   * (cookies, storage); production code does not pass it.
   */
  beforeClose?: (context: BrowserContext, page: Page) => Promise<void>;
}

// Path components come from Postgres uuid columns, but check anyway: they
// become directory names, and a non-uuid here must never turn into "..".
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function screenshotPathFor(
  screenshotDir: string,
  input: Pick<BrowserJobInput, "jobId" | "userId" | "applicationId">,
): string {
  for (const [name, value] of Object.entries({
    jobId: input.jobId,
    userId: input.userId,
    applicationId: input.applicationId,
  })) {
    if (!UUID_RE.test(value)) {
      throw new Error(`${name} is not a uuid: ${JSON.stringify(value)}`);
    }
  }
  return path.join(screenshotDir, input.userId, input.applicationId, `${input.jobId}.png`);
}

/**
 * Only http(s). Not SSRF protection (an http URL can still point at
 * localhost, the cloud metadata address, or a private network -- see the
 * ticket's learnings note); this only stops file:, data:, javascript:,
 * chrome: and similar from ever reaching the browser.
 */
export function assertNavigableUrl(jobUrl: string): URL {
  let url: URL;
  try {
    url = new URL(jobUrl);
  } catch {
    throw new Error(`job URL is not a valid URL: ${JSON.stringify(jobUrl)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`job URL scheme ${url.protocol} is not allowed (http/https only)`);
  }
  return url;
}

export async function runBrowserJob(
  browser: Browser,
  input: BrowserJobInput,
  options: BrowserJobOptions,
): Promise<ApplyJobResult> {
  const url = assertNavigableUrl(input.jobUrl);
  const screenshotPath = screenshotPathFor(options.screenshotDir, input);

  const context = await browser.newContext({
    // Nothing from one job may outlive it or leak into another.
    acceptDownloads: false,
    serviceWorkers: "block",
    viewport: { width: 1280, height: 800 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(options.navigationTimeoutMs ?? 30_000);
    const response = await page.goto(url.href, { waitUntil: "load" });
    await mkdir(path.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: false });
    const result: ApplyJobResult = {
      screenshotPath,
      finalUrl: page.url(),
      pageTitle: await page.title(),
      httpStatus: response?.status() ?? null,
    };
    if (options.beforeClose) {
      await options.beforeClose(context, page);
    }
    return result;
  } finally {
    await context.close();
  }
}
