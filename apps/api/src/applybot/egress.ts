import { lookup } from "node:dns/promises";
import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
  createServer,
  request as httpRequest,
} from "node:http";
import { type AddressInfo, BlockList, type Socket, connect, isIP } from "node:net";
import type { Duplex } from "node:stream";

// --------------------------------------------------------------------------
// ApplyBot outbound (egress) filtering -- ticket bdc2f63, SSRF.
//
// THE THREAT. A job URL is attacker-influenced data (scraped or pasted from
// a third-party site). Left alone, Chromium will follow it -- and any
// redirect, meta refresh, `location.href = ...`, <img>, fetch() or iframe
// the page triggers -- to wherever it points: this app's own API on
// localhost, the Vite dev server, other containers on the Docker network,
// or a cloud metadata endpoint (169.254.169.254) holding credentials.
//
// WHY A PROXY, NOT page.route() OR A PRE-CHECK. Checking the job URL's
// hostname before page.goto() only covers the first hop. Playwright's
// page.route()/context.route() handler is documented to fire only for the
// FIRST request of a redirect chain, so it cannot see where a 302 leads.
// And any check that resolves the hostname itself but lets Chromium connect
// loses to DNS rebinding: we resolve evil.example to a public IP, Chromium
// resolves it again a moment later and gets 127.0.0.1.
//
// So every browser context ApplyBot creates is pointed at its OWN tiny
// forward proxy (this file), and the proxy is the only thing that ever
// opens a connection on the browser's behalf:
//
//   - With an HTTP proxy configured, Chromium does not resolve hostnames
//     itself -- it hands "host:port" to the proxy (CONNECT for https/wss,
//     an absolute-form request for plain http). Every hop of every redirect
//     chain, and every subresource, arrives here as a separate request.
//   - The proxy resolves the host, checks EVERY resolved address against
//     the blocklist below, and then connects to the exact address it
//     checked. The browser never gets a second, unchecked resolution, so
//     DNS rebinding has nothing to rebind.
//   - A blocked destination never gets a connection attempt at all: the
//     check runs before net.connect()/http.request().
//
// Chromium normally bypasses the proxy for loopback (localhost, 127.0.0.1,
// [::1]); Playwright adds "<-loopback>" to a context's proxy bypass list so
// loopback is proxied too, unless PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_
// PROXIED_LOOPBACK is set -- assertLoopbackIsProxied() refuses to run then.
//
// What this does NOT cover, handled elsewhere: WebRTC's UDP is not proxied;
// the worker launches Chromium with WebRTC restricted to proxied transport
// (see worker.ts). A third-party-provided `Browser` (tests, or a future
// caller) does not get that launch flag.
// --------------------------------------------------------------------------

/** Thrown (and recorded) when a destination resolves to a blocked address. */
export class EgressBlockedError extends Error {
  constructor(
    readonly host: string,
    readonly port: number,
    readonly address: string | null,
    readonly reason: string,
  ) {
    super(
      `blocked request to ${host}:${port}${address && address !== host ? ` (resolves to ${address})` : ""}: ${reason}`,
    );
    this.name = "EgressBlockedError";
  }
}

// IPv4: every IANA special-purpose block that is not ordinary public unicast.
const BLOCKED_V4: Array<[string, number, string]> = [
  ["0.0.0.0", 8, "'this network' / unspecified"],
  ["10.0.0.0", 8, "private (RFC 1918)"],
  ["100.64.0.0", 10, "carrier-grade NAT (RFC 6598)"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local / cloud metadata"],
  ["172.16.0.0", 12, "private (RFC 1918)"],
  ["192.0.0.0", 24, "IETF protocol assignments"],
  ["192.0.2.0", 24, "documentation (TEST-NET-1)"],
  ["192.88.99.0", 24, "6to4 relay anycast"],
  ["192.168.0.0", 16, "private (RFC 1918)"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation (TEST-NET-2)"],
  ["203.0.113.0", 24, "documentation (TEST-NET-3)"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved / broadcast"],
];

// IPv6: only global unicast (2000::/3) is allowed at all, which already
// excludes ::, ::1, IPv4-mapped (::ffff:0:0/96) and -compatible addresses,
// NAT64 (64:ff9b::/96), discard (100::/64), unique-local (fc00::/7),
// link-local (fe80::/10), site-local (fec0::/10) and multicast (ff00::/8).
// Inside 2000::/3, these still embed or reach something non-public.
const BLOCKED_V6_IN_GLOBAL: Array<[string, number, string]> = [
  ["2001::", 23, "IETF protocol assignments (incl. Teredo)"],
  ["2001:db8::", 32, "documentation"],
  ["2002::", 16, "6to4 (embeds an IPv4 address)"],
  ["3fff::", 20, "documentation"],
];

const v4Blocks = BLOCKED_V4.map(([net, prefix, reason]) => {
  const list = new BlockList();
  list.addSubnet(net, prefix, "ipv4");
  return { list, reason };
});
const v6Global = new BlockList();
v6Global.addSubnet("2000::", 3, "ipv6");
const v6Blocks = BLOCKED_V6_IN_GLOBAL.map(([net, prefix, reason]) => {
  const list = new BlockList();
  list.addSubnet(net, prefix, "ipv6");
  return { list, reason };
});

/**
 * Why `address` (an IP literal) must not be reached, or null when it is an
 * ordinary public unicast address. Anything that is not a parseable IP is
 * blocked too.
 */
export function blockedAddressReason(address: string): string | null {
  const family = isIP(address);
  if (family === 4) {
    for (const { list, reason } of v4Blocks) {
      if (list.check(address, "ipv4")) return reason;
    }
    return null;
  }
  if (family === 6) {
    // Zone ids ("fe80::1%eth0") are link-local by definition.
    if (address.includes("%")) return "scoped (zone-id) IPv6 address";
    if (!v6Global.check(address, "ipv6")) {
      return "not IPv6 global unicast (loopback, unique-local, link-local, IPv4-mapped, multicast, ...)";
    }
    for (const { list, reason } of v6Blocks) {
      if (list.check(address, "ipv6")) return reason;
    }
    return null;
  }
  return "not an IP address";
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

const systemResolver: Resolver = (hostname) => lookup(hostname, { all: true, verbatim: true });

export interface EgressPolicyOptions {
  /**
   * Hostname resolver. Defaults to the system resolver (dns.lookup, the
   * same getaddrinfo Chromium would have used). Tests inject one to
   * simulate a hostname that resolves somewhere internal.
   */
  resolve?: Resolver;
  /**
   * TEST ONLY. Exact "ip:port" pairs (IPv6 as "[ip]:port") that bypass the
   * blocklist, so the suite can serve pages from a loopback HTTP server.
   * Production code never sets this; the worker script has no env var or
   * flag that reaches it.
   */
  unsafeAllowedAddresses?: readonly string[];
}

/**
 * Resolves `host` and checks every address it resolves to. Throws
 * EgressBlockedError if ANY of them is blocked (picking the "good" one out
 * of a mixed answer would let an attacker race the choice); otherwise
 * returns the first address, which is the one the caller must connect to.
 */
export async function resolvePublicAddress(
  host: string,
  port: number,
  options: EgressPolicyOptions = {},
): Promise<string> {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const allowed = new Set(options.unsafeAllowedAddresses ?? []);
  let addresses: ResolvedAddress[];
  if (isIP(bare)) {
    addresses = [{ address: bare, family: isIP(bare) }];
  } else {
    try {
      addresses = await (options.resolve ?? systemResolver)(bare);
    } catch (err) {
      throw new Error(`could not resolve ${bare}: ${(err as Error).message}`);
    }
    if (addresses.length === 0) {
      throw new Error(`could not resolve ${bare}: no addresses`);
    }
  }
  for (const { address, family } of addresses) {
    const key = family === 6 ? `[${address}]:${port}` : `${address}:${port}`;
    if (allowed.has(key)) continue;
    const reason = blockedAddressReason(address);
    if (reason !== null) {
      throw new EgressBlockedError(bare, port, address, reason);
    }
  }
  return addresses[0].address;
}

/**
 * Playwright normally forces loopback traffic through a context's proxy,
 * but an env var turns that off -- and with it off, http://127.0.0.1/...
 * would go straight past the filter.
 */
export function assertLoopbackIsProxied(): void {
  if (process.env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK) {
    throw new Error(
      "PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK is set; ApplyBot refuses to run because loopback would bypass its egress filter",
    );
  }
}

export interface EgressProxy {
  /** For BrowserContextOptions.proxy.server, e.g. "http://127.0.0.1:41234". */
  server: string;
  /** Every destination refused so far, in order. */
  blocked: EgressBlockedError[];
  close(): Promise<void>;
}

// Hop-by-hop headers (RFC 9110 7.6.1) plus the proxy-only ones: never
// forwarded in either direction.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const listed = String(headers.connection ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const out: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(name) && !listed.includes(name)) out[name] = value;
  }
  return out;
}

/** Parses "host:port" / "[v6]:port" (a CONNECT target). */
function parseAuthority(authority: string): { host: string; port: number } | null {
  try {
    const url = new URL(`http://${authority}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      return null;
    }
    const port = Number(url.port || "80");
    return { host: url.hostname, port };
  } catch {
    return null;
  }
}

/**
 * Starts a filtering forward proxy on an ephemeral loopback port. One per
 * browser context (i.e. per job), so `blocked` is that job's own record.
 */
export async function startEgressProxy(options: EgressPolicyOptions = {}): Promise<EgressProxy> {
  const blocked: EgressBlockedError[] = [];
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  async function resolveOrRecord(host: string, port: number): Promise<string> {
    try {
      return await resolvePublicAddress(host, port, options);
    } catch (err) {
      if (err instanceof EgressBlockedError) blocked.push(err);
      throw err;
    }
  }

  // Plain http: Chromium sends an absolute-form request line.
  async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let target: URL;
    try {
      target = new URL(req.url ?? "");
      if (target.protocol !== "http:") throw new Error("not http");
    } catch {
      res.writeHead(400, { "content-type": "text/plain" }).end("absolute http URL required");
      return;
    }
    const port = Number(target.port || "80");
    let address: string;
    try {
      address = await resolveOrRecord(target.hostname, port);
    } catch (err) {
      const status = err instanceof EgressBlockedError ? 403 : 502;
      res
        .writeHead(status, { "content-type": "text/plain", "x-applybot-egress": "refused" })
        .end((err as Error).message);
      return;
    }
    const upstream = httpRequest({
      host: address,
      port,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: endToEnd(req.headers),
      agent: false,
      setHost: false,
    });
    upstream.on("response", (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, endToEnd(upRes.headers));
      upRes.pipe(res);
      upRes.on("error", () => res.destroy());
    });
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res
          .writeHead(502, { "content-type": "text/plain", "x-applybot-egress": "upstream-error" })
          .end(
            `could not reach ${target.host}: ${(err as NodeJS.ErrnoException).code ?? err.message}`,
          );
      } else {
        res.destroy();
      }
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  // https and wss: Chromium asks for a CONNECT tunnel to host:port.
  async function onConnect(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    track(client);
    client.on("error", () => client.destroy());
    const authority = parseAuthority(req.url ?? "");
    if (authority === null) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    let address: string;
    try {
      address = await resolveOrRecord(authority.host, authority.port);
    } catch (err) {
      const status = err instanceof EgressBlockedError ? "403 Forbidden" : "502 Bad Gateway";
      client.end(`HTTP/1.1 ${status}\r\nx-applybot-egress: refused\r\n\r\n`);
      return;
    }
    const upstream: Socket = connect({ host: address, port: authority.port });
    track(upstream);
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => {
      if (upstream.connecting) {
        client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      } else {
        client.destroy();
      }
    });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  }

  const server = createServer((req, res) => {
    onRequest(req, res).catch(() => res.destroy());
  });
  server.on("connection", track);
  server.on("connect", (req, socket, head) => {
    onConnect(req, socket, head).catch(() => socket.destroy());
  });
  // Chromium tunnels ws:// over CONNECT too; a raw Upgrade on the proxy
  // port is not something it sends, so refuse it rather than half-support it.
  server.on("upgrade", (_req, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    server: `http://127.0.0.1:${port}`,
    blocked,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
