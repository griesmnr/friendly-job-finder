import { randomUUID } from "node:crypto";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import { ChromiumSandboxError, verifyRenderersSandboxed } from "./chromium-sandbox.js";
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
// the job URL in a FRESH browser context, then close the context. No form
// filling, no preference reading -- that is later epic work; `onPageReady`
// below is the seam it will arrive through, and ticket c71be74 has already
// built the crash-safe submit boundary that will guard it. (Screenshot
// capture was removed by ticket f8c096b: screenshots stopped being the
// live-view mechanism once 389767f shipped a real CDP screencast, and
// Nicole declined a separate persisted-record use case for them.)
//
// ISOLATION MODEL. The worker keeps one Chromium process (Browser) and
// gives every job its own BrowserContext. A context is Chromium's
// incognito-profile unit: its own cookie jar, localStorage/IndexedDB,
// cache, permissions and service workers, sharing nothing with any other
// context. A new one is created per JOB, not per user, so even two jobs for
// the same user start blank (the real feature may later want per-user
// persisted state, e.g. a logged-in ATS session; that would be an explicit
// storageState per user, never a shared live context). What contexts do
// NOT give is OS-process isolation from a browser exploit; that is
// Chromium's own sandbox, required and verified by launchFilteredChromium()
// below (ticket 88c8cc0).
// --------------------------------------------------------------------------

export interface BrowserJobInput {
  jobId: string;
  userId: string;
  applicationId: string;
  jobUrl: string;
}

export interface BrowserJobOptions {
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
  /**
   * Called with the job's page once navigation has succeeded, before the
   * result is read and before the context is closed. This is the seam real
   * form-filling and submission will run in; today nothing is passed in
   * production, which is why ApplyBot physically cannot submit anything to
   * an employer yet.
   *
   * The worker (../applybot/worker.ts) is the only caller that passes it,
   * and it passes a wrapper that writes the durable submit boundary around
   * the irreversible step -- ticket c71be74. Anything this callback reaches
   * for still goes through this job's egress proxy, and the blocked-request
   * check below runs again after it returns, so the SSRF guarantees of
   * ticket bdc2f63 cover this step too.
   */
  onPageReady?: (page: Page) => Promise<void>;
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

// --------------------------------------------------------------------------
// Chromium's OS sandbox (ticket 88c8cc0). Required by default: Chromium is
// launched WITHOUT Playwright's default --no-sandbox, and before the
// browser is handed out (and so before it can enter filteredBrowsers) its
// renderers are checked from /proc to really be namespaced and
// seccomp-filtered (./chromium-sandbox.ts). If the sandbox cannot start or
// cannot be verified, launch FAILS; it never falls back to unsandboxed.
//
// What the sandbox needs from the environment (all measured, see the
// ticket): a non-root process (Chromium refuses to sandbox as root), and
// permission to create an unprivileged user namespace, which Docker's
// default seccomp profile denies without CAP_SYS_ADMIN. docker-compose.yml
// runs the dev container with docker/seccomp-chromium.json for that.
//
// "disabled-unsafe" is the only way to get --no-sandbox, for environments
// that cannot sandbox (the test suite runs as root). It must be asked for
// by name; the worker script logs it loudly (APPLYBOT_CHROMIUM_SANDBOX).
// --------------------------------------------------------------------------

// Chromium's stderr, as Playwright relays it, carries terminal colour codes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ESC is the point
const ANSI_SGR = /\u001b\[[0-9;]*m/g;

// --------------------------------------------------------------------------
// Chromium's ENVIRONMENT (ticket 88c8cc0 review). Playwright passes the
// launching process's whole environment to Chromium unless given `env`, and
// every Chromium process (renderers included) inherits it. The worker's
// environment is .env: database credentials, OAuth client secret, Anthropic
// API key. A renderer exploit could read those from its own memory and send
// them out with ordinary page traffic, no sandbox escape needed.
//
// So Chromium gets an ALLOWLIST, never "everything minus known secrets".
// Each entry is something Chromium or a library it loads reads:
//   HOME, XDG_*      profile/cache/config dirs, fontconfig cache, NSS db
//   PATH             helpers Chromium may exec (it re-execs itself by path)
//   TMPDIR           temp files and shared-memory fallbacks
//   TZ               the page-visible timezone (otherwise /etc/localtime)
//   LANG, LANGUAGE, LC_*   locale (Playwright passes --lang separately)
//   FONTCONFIG_*     font lookup, if the deployment overrides it
// Deliberately absent: DISPLAY/WAYLAND_* (headless), and http(s)_proxy /
// no_proxy (Chromium on Linux honours those; ApplyBot's proxy is set per
// context, and proxy URLs can carry credentials). Playwright's Chromium
// launcher adds nothing to `env` itself (its amendEnvironment is identity).
// --------------------------------------------------------------------------

const CHROMIUM_ENV_ALLOWLIST = [
  "HOME",
  "PATH",
  "TMPDIR",
  "TZ",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_NUMERIC",
  "LC_TIME",
  "LC_COLLATE",
  "LC_MONETARY",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_DATA_DIRS",
  "XDG_RUNTIME_DIR",
  "FONTCONFIG_FILE",
  "FONTCONFIG_PATH",
] as const;

/** The environment Chromium is launched with: only allowlisted variables. */
export function chromiumEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHROMIUM_ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}

export type ChromiumSandboxMode = "required" | "disabled-unsafe";

export interface LaunchFilteredChromiumOptions {
  /** Default "required". */
  sandbox?: ChromiumSandboxMode;
}

/** Thrown when the sandbox was required but could not start or be verified. */
export class ChromiumSandboxUnavailableError extends Error {
  constructor(details: string) {
    super(
      `ApplyBot requires Chromium's sandbox and it is unavailable: ${details}. Run the worker as a non-root user in a container started with docker/seccomp-chromium.json (see docker-compose.yml); APPLYBOT_CHROMIUM_SANDBOX=disabled-unsafe turns the sandbox off and is not for real use.`,
    );
    this.name = "ChromiumSandboxUnavailableError";
  }
}

/**
 * Headless Chromium for ApplyBot: launched with the WebRTC policy flag and,
 * unless explicitly disabled, with its OS sandbox on and verified.
 */
export async function launchFilteredChromium(
  options: LaunchFilteredChromiumOptions = {},
): Promise<Browser> {
  const sandbox = options.sandbox ?? "required";
  if (sandbox !== "required" && sandbox !== "disabled-unsafe") {
    throw new Error(`unknown Chromium sandbox mode ${JSON.stringify(sandbox)}`);
  }
  if (sandbox === "disabled-unsafe") {
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: false,
      args: [WEBRTC_POLICY_FLAG],
      env: chromiumEnvironment(),
    });
    filteredBrowsers.add(browser);
    return browser;
  }

  if (process.getuid?.() === 0) {
    // Chromium itself refuses ("Running as root without --no-sandbox is not
    // supported"); say why up front instead of surfacing its stderr.
    throw new ChromiumSandboxUnavailableError("this process is running as root");
  }
  // Lets the /proc check find THIS browser's process tree even when the
  // same Node process has other Chromiums running. Chromium ignores
  // switches it does not know.
  const launchMarker = `--applybot-launch-id=${randomUUID()}`;
  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      args: [WEBRTC_POLICY_FLAG, launchMarker],
      env: chromiumEnvironment(),
    });
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).replace(ANSI_SGR, "");
    const reason = message.match(/No usable sandbox[^\n]*|Running as root[^\n]*/)?.[0];
    throw new ChromiumSandboxUnavailableError(
      reason ?? `Chromium failed to launch with its sandbox on (${message.split("\n")[0]})`,
    );
  }
  try {
    // Make sure a renderer exists to inspect. setContent loads nothing over
    // the network, so this probe context needs no egress proxy.
    const probe = await browser.newContext();
    try {
      const page = await probe.newPage();
      await page.setContent("<title>applybot sandbox probe</title>");
      // Retries only while a renderer is still installing its seccomp
      // filter; see verifyRenderersSandboxed.
      await verifyRenderersSandboxed(launchMarker);
    } finally {
      await probe.close();
    }
  } catch (err) {
    await browser.close().catch(() => {});
    if (err instanceof ChromiumSandboxError) {
      throw new ChromiumSandboxUnavailableError(err.message);
    }
    throw err;
  }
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
      if (options.onPageReady) {
        await options.onPageReady(page);
        // The form-filling/submission step is page traffic too: anything it
        // reached for that the egress filter blocked fails the job.
        failIfBlocked();
      }
      const result: ApplyJobResult = {
        finalUrl: page.url(),
        pageTitle: await page.title(),
        httpStatus: response?.status() ?? null,
      };
      if (options.beforeClose) {
        await options.beforeClose(context, page);
      }
      // Anything the page reached for while beforeClose ran counts too.
      failIfBlocked();
      return result;
    } finally {
      await context.close();
    }
  } finally {
    await proxy.close();
  }
}
