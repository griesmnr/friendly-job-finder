import { type Socket as UdpSocket, createSocket } from "node:dgram";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, type Page, chromium } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  SsrfBlockedError,
  launchFilteredChromium,
  runBrowserJob,
} from "../src/applybot/browser-job.js";
import {
  EgressBlockedError,
  type Resolver,
  blockedAddressReason,
  resolvePublicAddress,
  startEgressProxy,
} from "../src/applybot/egress.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";

/**
 * The page's `window`, for the two callbacks below that Playwright serializes
 * and runs INSIDE Chromium rather than in this Node process.
 *
 * Declared here rather than by putting `"lib": ["DOM"]` in
 * tsconfig.check.json (ticket 9ca9c30): `window` in a Node file is a real
 * mistake this package can make, and admitting the DOM globally to spare
 * these three lines would stop that mistake being caught anywhere. `unknown`
 * because both call sites already cast it to the shape the page sets.
 */
declare const window: unknown;

// --------------------------------------------------------------------------
// ApplyBot SSRF filtering (ticket bdc2f63), end to end through real
// Chromium. No database needed.
//
// Two local servers:
//   - "site": stands in for a public job board. It lives on loopback, so
//     the suite lets exactly its ip:port through via the test-only
//     `unsafeAllowedAddresses`. It serves pages and issues redirects.
//   - "internal": stands in for anything internal (this app's API, the
//     metadata service, ...). It is NOT allow-listed, and it counts every
//     TCP connection it accepts. Every SSRF test asserts that count is
//     still zero: the filter must refuse BEFORE anything connects, not
//     merely hide the response.
// --------------------------------------------------------------------------

const ID = {
  jobId: "00000000-0000-4000-8000-000000000001",
  userId: "00000000-0000-4000-8000-000000000002",
  applicationId: "00000000-0000-4000-8000-000000000003",
};

interface Counted {
  server: Server;
  port: number;
  connections: number;
  paths: string[];
}

async function listen(handler: Parameters<typeof createServer>[1]): Promise<Counted> {
  const server = createServer(handler);
  const counted: Counted = { server, port: 0, connections: 0, paths: [] };
  server.on("connection", () => {
    counted.connections++;
  });
  server.on("request", (req) => counted.paths.push(req.url ?? ""));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  counted.port = (server.address() as AddressInfo).port;
  return counted;
}

async function close(counted: Counted | undefined): Promise<void> {
  if (!counted) return;
  counted.server.closeAllConnections();
  await new Promise<void>((resolve) => counted.server.close(() => resolve()));
}

let browser: Browser;
let site: Counted;
let internal: Counted;

beforeAll(async () => {
  browser = await launchFilteredChromium({ sandbox: TEST_CHROMIUM_SANDBOX });
  internal = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>INTERNAL SECRET</title>");
  });
  site = await listen((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const to = url.searchParams.get("to");
    if (url.pathname === "/redirect" && to) {
      res.writeHead(302, { location: to });
      res.end();
      return;
    }
    if (url.pathname === "/webrtc") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(webrtcPage(Number(url.searchParams.get("stun"))));
      return;
    }
    if (url.pathname === "/img" && to) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<title>has image</title><img src="${to}">`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<title>job page ${url.pathname}</title>`);
  });
});

afterAll(async () => {
  await browser?.close();
  await close(site);
  await close(internal);
});

beforeEach(() => {
  internal.connections = 0;
  internal.paths.length = 0;
  site.paths.length = 0;
});

function siteUrl(p: string, host = "127.0.0.1"): string {
  return `http://${host}:${site.port}${p}`;
}

function redirectTo(target: string, host?: string): string {
  return siteUrl(`/redirect?to=${encodeURIComponent(target)}`, host);
}

function run(jobUrl: string, resolve?: Resolver) {
  return runBrowserJob(
    browser,
    { ...ID, jobUrl },
    {
      navigationTimeoutMs: 15_000,
      egress: { unsafeAllowedAddresses: [`127.0.0.1:${site.port}`], resolve },
    },
  );
}

describe("blockedAddressReason", () => {
  it("blocks private, loopback, link-local, metadata and other non-public ranges", () => {
    for (const address of [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:8.8.8.8",
      "64:ff9b::a9fe:a9fe",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "2002:7f00:1::1",
      "2001:db8::1",
      "not-an-ip",
    ]) {
      expect(blockedAddressReason(address), address).not.toBeNull();
    }
  });

  it("allows ordinary public unicast", () => {
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      "172.15.255.255",
      "172.32.0.1",
      "169.253.255.255",
      "2606:4700:4700::1111",
    ]) {
      expect(blockedAddressReason(address), address).toBeNull();
    }
  });
});

describe("resolvePublicAddress", () => {
  it("rejects a hostname if ANY of its addresses is internal", async () => {
    const resolve: Resolver = async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ];
    await expect(resolvePublicAddress("mixed.test", 80, { resolve })).rejects.toBeInstanceOf(
      EgressBlockedError,
    );
  });

  it("resolves localhost through the real resolver and blocks it", async () => {
    await expect(resolvePublicAddress("localhost", 80)).rejects.toBeInstanceOf(EgressBlockedError);
  });
});

describe("runBrowserJob egress filtering (real Chromium)", () => {
  it("control: an allowed page loads through the proxy, including via a redirect", async () => {
    const result = await run(redirectTo(siteUrl("/landing")));
    expect(result.httpStatus).toBe(200);
    expect(result.finalUrl).toBe(siteUrl("/landing"));
    expect(result.pageTitle).toBe("job page /landing");
    expect(site.paths).toEqual([
      `/redirect?to=${encodeURIComponent(siteUrl("/landing"))}`,
      "/landing",
    ]);
  }, 30_000);

  it("rejects a job URL that points at loopback, by IP or by name", async () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      await expect(run(`http://${host}:${internal.port}/admin`), host).rejects.toBeInstanceOf(
        SsrfBlockedError,
      );
    }
    await expect(run("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(
      /link-local \/ cloud metadata/,
    );
    expect(internal.connections).toBe(0);
  }, 30_000);

  // The core of the ticket: the FIRST hop is fine (passes every pre-check),
  // and only the redirect it returns points inside.
  it("catches a redirect mid-navigation to a loopback address before connecting to it", async () => {
    const target = `http://127.0.0.1:${internal.port}/secret`;
    const err = await run(redirectTo(target)).catch((e) => e);
    expect(err).toBeInstanceOf(SsrfBlockedError);
    expect(err.message).toContain(`127.0.0.1:${internal.port}`);
    // The first hop really was fetched -- this is the redirect being
    // caught, not the initial URL.
    expect(site.paths).toEqual([`/redirect?to=${encodeURIComponent(target)}`]);
    expect(internal.connections).toBe(0);
  }, 30_000);

  it("catches redirects to https (CONNECT), the metadata address, localhost and ::1", async () => {
    for (const target of [
      `https://127.0.0.1:${internal.port}/secret`,
      "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
      `http://localhost:${internal.port}/secret`,
      `http://[::1]:${internal.port}/secret`,
      `http://2130706433:${internal.port}/secret`, // 127.0.0.1 as an integer
    ]) {
      await expect(run(redirectTo(target)), target).rejects.toBeInstanceOf(SsrfBlockedError);
    }
    expect(internal.connections).toBe(0);
  }, 60_000);

  it("catches the last hop of a multi-hop redirect chain", async () => {
    const final = `http://127.0.0.1:${internal.port}/deep`;
    await expect(run(redirectTo(redirectTo(redirectTo(final))))).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
    expect(site.paths).toHaveLength(3);
    expect(internal.connections).toBe(0);
  }, 30_000);

  it("checks the RESOLVED address of a redirect target's hostname, not the name", async () => {
    // A public-looking job board name, then a redirect to a public-looking
    // name that resolves to a private address.
    const resolve: Resolver = async (host) => {
      if (host === "jobs.example.test") return [{ address: "127.0.0.1", family: 4 }];
      if (host === "careers.example.test") return [{ address: "10.1.2.3", family: 4 }];
      throw new Error(`unexpected lookup ${host}`);
    };
    const err = await run(
      redirectTo("http://careers.example.test/apply", "jobs.example.test"),
      resolve,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(SsrfBlockedError);
    expect(err.message).toMatch(/careers\.example\.test:80 \(resolves to 10\.1\.2\.3\)/);
  }, 30_000);

  it("is not fooled by DNS rebinding: the proxy re-resolves and connects to what it checked", async () => {
    // First answer public (passes runBrowserJob's early check), every later
    // answer loopback -- the classic rebinding attack.
    let lookups = 0;
    const resolve: Resolver = async () => {
      lookups++;
      return [{ address: lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 }];
    };
    await expect(run(`http://rebind.test:${internal.port}/secret`, resolve)).rejects.toBeInstanceOf(
      SsrfBlockedError,
    );
    expect(lookups).toBeGreaterThanOrEqual(2);
    expect(internal.connections).toBe(0);
  }, 30_000);

  it("fails the job when the page itself reaches for an internal address", async () => {
    const pixel = `http://127.0.0.1:${internal.port}/pixel.gif`;
    await expect(run(siteUrl(`/img?to=${encodeURIComponent(pixel)}`))).rejects.toThrow(
      /refused to reach an internal address/,
    );
    expect(internal.connections).toBe(0);
  }, 30_000);

  it("refuses to run if Playwright's forced loopback proxying is disabled", async () => {
    process.env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK = "1";
    try {
      await expect(run(siteUrl("/x"))).rejects.toThrow(/PROXIED_LOOPBACK/);
    } finally {
      Reflect.deleteProperty(process.env, "PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK");
    }
  });
});

// --------------------------------------------------------------------------
// WebRTC (fable review of bdc2f63). A proxy setting does not cover WebRTC's
// UDP, so a page could send STUN straight to an internal address. The
// --force-webrtc-ip-handling-policy launch flag (browser-job.ts) closes
// that. These tests count UDP packets arriving at a loopback "STUN server"
// that a page points an RTCPeerConnection at.
// --------------------------------------------------------------------------

function webrtcPage(stunPort: number): string {
  return `<!doctype html><title>webrtc</title><script>
window.iceDone = false;
const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${stunPort}" }] });
pc.createDataChannel("d");
pc.onicegatheringstatechange = () => {
  if (pc.iceGatheringState === "complete") window.iceDone = true;
};
pc.createOffer().then((o) => pc.setLocalDescription(o));
</script>`;
}

interface UdpCounter {
  socket: UdpSocket;
  port: number;
  packets: number;
}

async function listenUdp(): Promise<UdpCounter> {
  const socket = createSocket("udp4");
  const counter: UdpCounter = { socket, port: 0, packets: 0 };
  socket.on("message", () => {
    counter.packets++;
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  counter.port = socket.address().port;
  return counter;
}

/** Waits until ICE gathering is complete (all STUN attempts made), capped. */
async function waitForIceGathering(page: Page): Promise<void> {
  await page
    .waitForFunction(() => (window as unknown as { iceDone: boolean }).iceDone, null, {
      timeout: 10_000,
    })
    .catch(() => {});
}

describe("WebRTC cannot reach internal addresses around the proxy (real Chromium)", () => {
  let stun: UdpCounter;
  let unfiltered: Browser;

  beforeAll(async () => {
    stun = await listenUdp();
    // Deliberately WITHOUT the WebRTC flag: the negative control below.
    unfiltered = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await unfiltered?.close();
    await new Promise<void>((resolve) => stun?.socket.close(() => resolve()));
  });

  beforeEach(() => {
    stun.packets = 0;
  });

  it("negative control: WITHOUT the launch flag, a page's STUN request reaches a loopback UDP listener", async () => {
    // Same setup runBrowserJob uses (a context behind the egress proxy),
    // minus the flag. Proves the listener/page really detect the leak, so
    // the zero in the next test means something.
    const proxy = await startEgressProxy({ unsafeAllowedAddresses: [`127.0.0.1:${site.port}`] });
    const context = await unfiltered.newContext({ proxy: { server: proxy.server } });
    try {
      const page = await context.newPage();
      await page.goto(siteUrl(`/webrtc?stun=${stun.port}`), { waitUntil: "load" });
      await expect.poll(() => stun.packets, { timeout: 10_000 }).toBeGreaterThan(0);
    } finally {
      await context.close();
      await proxy.close();
    }
  }, 30_000);

  it("a job's page sends 0 UDP packets to a loopback STUN server", async () => {
    let iceDone = false;
    const result = await runBrowserJob(
      browser,
      { ...ID, jobUrl: siteUrl(`/webrtc?stun=${stun.port}`) },
      {
        navigationTimeoutMs: 15_000,
        egress: { unsafeAllowedAddresses: [`127.0.0.1:${site.port}`] },
        beforeClose: async (_context, page) => {
          await waitForIceGathering(page);
          iceDone = await page.evaluate(() => (window as unknown as { iceDone: boolean }).iceDone);
        },
      },
    );
    expect(result.pageTitle).toBe("webrtc");
    expect(stun.packets).toBe(0);
    // And gathering finished, so every STUN attempt Chromium would make was
    // made -- the zero is not just "it had not got round to it yet".
    expect(iceDone).toBe(true);
  }, 30_000);

  it("runBrowserJob refuses a Browser not launched by launchFilteredChromium", async () => {
    await expect(
      runBrowserJob(
        unfiltered,
        { ...ID, jobUrl: siteUrl("/x") },
        { egress: { unsafeAllowedAddresses: [`127.0.0.1:${site.port}`] } },
      ),
    ).rejects.toThrow(/launchFilteredChromium/);
    expect(site.paths).toEqual([]);
  });
});
