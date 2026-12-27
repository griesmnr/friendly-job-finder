import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { closePool } from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";
import {
  HEALTH_CHECK_TIMEOUT_MS,
  checkDatabaseHealth,
  probeHealthDatabase,
} from "../src/health/db-check.js";

// --------------------------------------------------------------------------
// Ticket 1cf0a21: GET /health never called getPool() and never touched
// Postgres, so it returned 200 with POSTGRES_* entirely unset. Railway would
// have called a database-less deploy healthy while every real request 500s.
//
// Every failure case below is a REAL failed connection -- a closed port, an
// unset config, or a socket that goes silent mid-probe -- never a stubbed
// return value from checkDatabaseHealth/probeHealthDatabase. A stub would
// pass while the real probe stayed blind, which is the exact defect this
// ticket fixes, re-created in the test (see this ticket's own acceptance
// criteria).
//
// Three layers, matching this project's established pattern
// (test/migration-drift.test.ts, test/applybot-sweep-timeout.test.ts):
//   1. checkDatabaseHealth / probeHealthDatabase against real broken
//      connections, with no app involved.
//   2. The actual GET /health route, with the app's own getPool() pointed
//      at a broken target, proving the HTTP-level wiring (status code,
//      body shape), not just the helper functions in isolation.
//   3. The bound itself, against a socket that goes dark mid-probe,
//      asserting wall-clock elapsed against a live CONTROL query on the
//      exact same socket that is still pending -- not just that a
//      timeout constant exists somewhere in the source.
// --------------------------------------------------------------------------

const POSTGRES_ENV_KEYS = [
  "POSTGRES_HOST",
  "POSTGRES_PORT",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DB",
] as const;

/**
 * Snapshot taken at module load -- after vitest's globalSetup
 * (test/setup/per-run-database.ts) has already pointed POSTGRES_* at this
 * run's own disposable database. Restoring to THIS, not to .env.example's
 * defaults, is what keeps this file's env mutations from leaking into
 * whatever test file runs next.
 */
const ORIGINAL_POSTGRES_ENV: Record<string, string | undefined> = Object.fromEntries(
  POSTGRES_ENV_KEYS.map((key) => [key, process.env[key]]),
);

function restorePostgresEnv(): void {
  for (const key of POSTGRES_ENV_KEYS) {
    const value = ORIGINAL_POSTGRES_ENV[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

/**
 * A port nothing listens on: bind one, note it, close it (same pattern as
 * test/applybot.test.ts's "deadPort"). Connecting here fails fast with a
 * real ECONNREFUSED -- not a mock.
 */
async function allocateDeadPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface DarkableProxyHarness {
  /** Starts the proxy and returns where to point a Postgres client. */
  start(): Promise<{ host: string; port: number }>;
  /** Stops forwarding bytes in BOTH directions, without closing or erroring
   * either socket -- a silently dead peer, not a refused/reset one. */
  goDark(): void;
  /** Destroys every socket this harness opened and closes the proxy. */
  teardown(): Promise<void>;
}

/**
 * A TCP proxy in front of the real Postgres (read from readPostgresConfig()
 * at start() time, i.e. BEFORE any test points POSTGRES_HOST/PORT at the
 * proxy itself). Reduced from the identical harness in
 * test/applybot-sweep-timeout.test.ts and test/pool-error-listener.test.ts --
 * see those files for the fuller rationale on why "dark" (silent) rather
 * than "closed" (reset) is the shape that actually reproduces a hang.
 */
function createDarkableProxyHarness(): DarkableProxyHarness {
  const sockets: Socket[] = [];
  let server: Server | null = null;
  let dark = false;

  return {
    async start() {
      const upstream = readPostgresConfig();
      const srv = createServer((clientSocket) => {
        const upstreamSocket = connect({
          host: String(upstream.host),
          port: Number(upstream.port),
        });
        sockets.push(clientSocket, upstreamSocket);
        clientSocket.on("data", (chunk) => {
          if (!dark) upstreamSocket.write(chunk);
        });
        upstreamSocket.on("data", (chunk) => {
          if (!dark) clientSocket.write(chunk);
        });
        // Teardown destroys both ends; the resulting ECONNRESET must not
        // become an unhandled 'error' event that fails the whole file.
        clientSocket.on("error", () => {});
        upstreamSocket.on("error", () => {});
      });
      srv.on("error", () => {});
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      server = srv;
      const address = srv.address() as AddressInfo;
      return { host: address.address, port: address.port };
    },
    goDark() {
      dark = true;
    },
    async teardown() {
      dark = false;
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.length = 0;
      if (server !== null) {
        const srv = server;
        server = null;
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    },
  };
}

describe("checkDatabaseHealth against real connections (ticket 1cf0a21)", () => {
  it("reports 'ok' against the real, reachable test database", async () => {
    const pool = new Pool(readPostgresConfig());
    try {
      await expect(checkDatabaseHealth(pool)).resolves.toBe("ok");
    } finally {
      await pool.end();
    }
  });

  it("reports 'unreachable' against a real closed port -- an actual refused connection, not a stub", async () => {
    const deadPort = await allocateDeadPort();
    const pool = new Pool({ ...readPostgresConfig(), host: "127.0.0.1", port: deadPort });
    try {
      await expect(checkDatabaseHealth(pool)).resolves.toBe("unreachable");
    } finally {
      await pool.end().catch(() => {});
    }
  });
});

describe("probeHealthDatabase (ticket 1cf0a21)", () => {
  it("reports 'unreachable' without throwing when getPool() itself throws -- the reported bug, at the function level", async () => {
    // This is exactly what src/db/client.ts's real getPool() does when
    // POSTGRES_USER/PASSWORD/DB are unset: throw synchronously, before any
    // network call happens at all.
    const throwingGetPool = (): Pool => {
      throw new Error("POSTGRES_USER is not set.");
    };

    await expect(probeHealthDatabase(throwingGetPool)).resolves.toBe("unreachable");
  });
});

describe("checkDatabaseHealth is bounded by its own timer, not by chance (ticket 1cf0a21)", () => {
  let harness: DarkableProxyHarness;

  beforeEach(() => {
    harness = createDarkableProxyHarness();
  });

  afterEach(async () => {
    await harness.teardown();
  });

  it("returns 'unreachable' within its configured bound on a connection that goes dark mid-probe, while the SAME dark socket's own control query is still pending", async () => {
    const { host, port } = await harness.start();
    // max: 1 forces the control query below and checkDatabaseHealth's own
    // probe onto the exact same connection (the second is queued by
    // pg-pool behind the first, never even reaching the wire) -- so this
    // proves the bound holds even when the probe is stuck in the POOL,
    // not just stuck on the SOCKET.
    const pool = new Pool({ ...readPostgresConfig(), host, port, max: 1 });
    const CHECK_TIMEOUT_MS = 150;

    try {
      // Warm the one connection while the proxy still forwards -- the
      // failure under test is a LIVE connection going silent, not one
      // that could never be made.
      await pool.query("SELECT 1");

      harness.goDark();

      // THE CONTROL: the same now-dark connection, queried directly with
      // no bound at all. If this settles inside the window asserted
      // below too, the assertion is not actually measuring a hang.
      let controlSettled = false;
      const control = pool.query("SELECT 1").then(
        () => undefined,
        () => undefined,
      );
      void control.finally(() => {
        controlSettled = true;
      });

      const startedAtMs = Date.now();
      const outcome = await checkDatabaseHealth(pool, CHECK_TIMEOUT_MS);
      const elapsedMs = Date.now() - startedAtMs;

      expect(outcome).toBe("unreachable");
      // Generous margin over CHECK_TIMEOUT_MS for CI jitter, but tight
      // enough that an unbounded wait (the dark socket never answers on
      // its own) could not pass this by accident.
      expect(elapsedMs).toBeLessThan(CHECK_TIMEOUT_MS + 2_000);
      // And the control -- on the identical connection -- genuinely has
      // not settled. The speedy "unreachable" above is the bound firing,
      // not the database secretly answering in time.
      expect(controlSettled).toBe(false);
    } finally {
      await Promise.race([
        pool.end().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 3_000)),
      ]);
    }
  }, 10_000);
});

describe("GET /health against real failed connections (ticket 1cf0a21)", () => {
  afterEach(async () => {
    await closePool();
    restorePostgresEnv();
  });

  it("returns 503 and status 'degraded' with POSTGRES_* entirely unset -- the reported bug", async () => {
    for (const key of POSTGRES_ENV_KEYS) {
      delete process.env[key];
    }

    const app = buildApp({ logger: false });
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    const body = response.json();
    expect(body).toMatchObject({ status: "degraded", database: "unreachable" });
    // The liveness fields this ticket must not break keep working even
    // though the dependency check failed.
    expect(typeof body.startedAt).toBe("string");
    expect(typeof body.gitCommit).toBe("string");
  });

  it("returns 503 against a real closed port -- an actual refused connection", async () => {
    const deadPort = await allocateDeadPort();
    process.env.POSTGRES_HOST = "127.0.0.1";
    process.env.POSTGRES_PORT = String(deadPort);

    const app = buildApp({ logger: false });
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: "degraded", database: "unreachable" });
  });
});

describe("GET /health does not hang when Postgres goes dark (ticket 1cf0a21)", () => {
  let harness: DarkableProxyHarness;

  beforeEach(() => {
    harness = createDarkableProxyHarness();
  });

  afterEach(async () => {
    await harness.teardown();
    await closePool();
    restorePostgresEnv();
  });

  it(
    "answers 503 within HEALTH_CHECK_TIMEOUT_MS instead of hanging on a connection that goes silent mid-probe",
    async () => {
      const { host, port } = await harness.start();
      process.env.POSTGRES_HOST = host;
      process.env.POSTGRES_PORT = String(port);

      const app = buildApp({ logger: false });

      // Warm the app's own pool while the proxy still forwards.
      const warm = await app.inject({ method: "GET", url: "/health" });
      expect(warm.statusCode).toBe(200);

      harness.goDark();

      const startedAtMs = Date.now();
      const response = await app.inject({ method: "GET", url: "/health" });
      const elapsedMs = Date.now() - startedAtMs;

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ status: "degraded", database: "unreachable" });
      // Same margin reasoning as the lower-level bound test above: tight
      // enough that a removed bound (an unbounded await on a dark socket)
      // could not pass by accident, loose enough for CI jitter.
      expect(elapsedMs).toBeLessThan(HEALTH_CHECK_TIMEOUT_MS + 2_000);
    },
    HEALTH_CHECK_TIMEOUT_MS + 5_000,
  );
});
