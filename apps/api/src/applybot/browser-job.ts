import { mkdir } from "node:fs/promises";
import path from "node:path";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import {
  EgressBlockedError,
  type EgressPolicyOptions,
  assertLoopbackIsProxied,
  resolvePublicAddress,
  startEgressProxy,
} from "./egress.js";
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
  /**
   * Egress (SSRF) filter settings -- see ./egress.ts. Production code does
   * not pass this; the defaults are the strict policy.
   */
  egress?: EgressPolicyOptions;
}

/**
 * A job failed because its URL, a redirect, or something the page loaded
 * tried to reach a private/loopback/link-local/metadata address. A hard
 * failure, not "needs your input": nothing the user could answer makes an
 * internal address a legitimate job posting.
 */
export class SsrfBlockedError extends Error {
  constructor(details: string) {
    super(`ApplyBot refused to reach an internal address: ${details}`);
    this.name = "SsrfBlockedError";
  }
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
 * Only http(s). Not SSRF protection by itself (an http URL can still point
 * at localhost, the cloud metadata address, or a private network) -- that
 * is ./egress.ts's job. This only stops file:, data:, javascript:, chrome:
 * and similar from ever reaching the browser.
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

// --------------------------------------------------------------------------
// WebRTC. Every request a job's context makes goes through that job's
// egress proxy (./egress.ts) -- except WebRTC's UDP (STUN/TURN/ICE), which
// a proxy setting does not cover: a page can send UDP straight to an
// internal address. Chromium's launch flag below restricts WebRTC to
// proxied transport, which closes that. It is a LAUNCH flag, so it cannot
// be applied per context, and Playwright's Browser exposes no way to read
// back the flags a browser was launched with.
//
// So it is enforced by provenance instead: launchFilteredChromium() is the
// only way to get a Browser that runBrowserJob() will accept. It records
// each browser it launches in a module-private WeakSet, and runBrowserJob()
// refuses any browser not in it. A caller that launches its own Chromium
// (and so might have dropped the flag) gets a loud error, never a job that
// silently runs without the WebRTC protection.
// --------------------------------------------------------------------------

export const WEBRTC_POLICY_FLAG = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

const filteredBrowsers = new WeakSet<Browser>();

/** Headless Chromium for ApplyBot, launched with the WebRTC policy flag. */
export async function launchFilteredChromium(): Promise<Browser> {
  const browser = await chromium.launch({ headless: true, args: [WEBRTC_POLICY_FLAG] });
  filteredBrowsers.add(browser);
  return browser;
}

function assertFilteredBrowser(browser: Browser): void {
  if (!filteredBrowsers.has(browser)) {
    const why = `may lack ${WEBRTC_POLICY_FLAG}, letting WebRTC send UDP around the egress proxy`;
    throw new Error(
      `runBrowserJob requires a Browser from launchFilteredChromium(); this one was not, so it ${why}`,
    );
  }
}

export async function runBrowserJob(
  browser: Browser,
  input: BrowserJobInput,
  options: BrowserJobOptions,
): Promise<ApplyJobResult> {
  const url = assertNavigableUrl(input.jobUrl);
  const screenshotPath = screenshotPathFor(options.screenshotDir, input);
  assertFilteredBrowser(browser);
  assertLoopbackIsProxied();

  // Fail fast, with a clear message, on a job URL that already points
  // inside. Not the enforcement point (that is the proxy below, which sees
  // every hop, re-resolves, and pins the address it checked) -- just the
  // first hop checked early, before a browser context even exists.
  try {
    await resolvePublicAddress(
      url.hostname,
      Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      options.egress,
    );
  } catch (err) {
    if (err instanceof EgressBlockedError) {
      throw new SsrfBlockedError(err.message);
    }
    throw err;
  }

  // This job's own filtering proxy: every request its context makes --
  // each redirect hop, subresource, fetch, frame -- goes through it.
  const proxy = await startEgressProxy(options.egress);
  const failIfBlocked = () => {
    if (proxy.blocked.length > 0) {
      throw new SsrfBlockedError(proxy.blocked.map((b) => b.message).join("; "));
    }
  };
  try {
    const context = await browser.newContext({
      // Nothing from one job may outlive it or leak into another.
      acceptDownloads: false,
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
      // No bypass list: Playwright then also forces loopback through it.
      proxy: { server: proxy.server },
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(options.navigationTimeoutMs ?? 30_000);
      let response: Awaited<ReturnType<Page["goto"]>>;
      try {
        response = await page.goto(url.href, { waitUntil: "load" });
      } catch (err) {
        // A blocked https hop surfaces as ERR_TUNNEL_CONNECTION_FAILED;
        // report the real reason.
        failIfBlocked();
        throw err;
      }
      failIfBlocked();
      const proxyError = response?.headers()["x-applybot-egress"];
      if (proxyError !== undefined) {
        throw new Error(`navigation failed: ${await response?.text()}`);
      }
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
      // Anything the page reached for while we screenshotted it counts too.
      failIfBlocked();
      return result;
    } finally {
      await context.close();
    }
  } finally {
    await proxy.close();
  }
}
