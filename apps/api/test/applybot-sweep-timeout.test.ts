import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import { Pool } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import {
  POSTGRES_QUERY_TIMEOUT_MS,
  POSTGRES_STATEMENT_TIMEOUT_MS,
  closePool,
  getPool,
} from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Ticket e48ef3d: the ApplyBot abandoned-job sweep could wedge forever.
//
// THE DEFECT. recoverAbandonedApplyJobs ran with no timeout of any kind. If
// the TCP connection to Postgres half-opened -- a silently dead peer, no FIN,
// no RST -- the query never returned, the `sweeping` guard stayed true
// forever, and every later upkeep tick returned early. No abandoned ApplyBot
// job was ever recovered again for the life of that worker: a job crashed at
// the submit boundary never became 'needs_human', so the user was never asked
// the one question only she can answer ("did this application actually go
// through?"). SILENTLY, because the guard doing the skipping is the same
// guard that correctly prevents re-entrancy. Note that `sweeping = false` was
// ALREADY in a `finally` -- a `finally` is no help against a promise that
// never settles, which is the whole shape of this bug.
//
// WHAT THIS FILE PROVES, AND AT WHICH LAYER. Three simulations, because no
// single one of them covers the whole fix:
//
//   1. THE SOCKET LAYER ("a dark socket"). A real pg connection through a
//      local TCP proxy that is then told to stop forwarding bytes in BOTH
//      directions without closing either socket. The query is written,
//      nothing arrives, nothing ever will. This is as close to a genuine
//      half-open socket as a test gets without an iptables rule. What it does
//      NOT reproduce: a kernel-level black hole (our sockets stay writable),
//      and a real dead peer's eventual reaping by TCP keepalive -- which is
//      off by default here and is NOT part of this fix. Includes a CONTROL
//      pool with the timeout disabled which must NOT settle in the same
//      window; without it this test could pass against a query that never
//      hung in the first place.
//
//   2. THE WIRING LAYER ("the application pool"). That the pool getPool()
//      actually hands out carries the bound, that the server-side backstop is
//      deliberately looser than the client-side one, and that the bound is
//      NOT imposed on node-pg-migrate.
//
//   3. THE GUARD LAYER ("the re-entrancy guard"). The sweep's awaited promise
//      never settling, mocked at the jobs-module boundary. This covers the
//      half of the fix the pool CANNOT: any future `await` inside
//      sweepAbandonedIfDue that hangs for a reason Postgres never sees would
//      reach the same silent stop. Needs no database at all.
// --------------------------------------------------------------------------

const recoverAbandonedApplyJobsMock = vi.hoisted(() => vi.fn());
const claimNextApplyJobMock = vi.hoisted(() => vi.fn());

vi.mock("../src/applybot/jobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/applybot/jobs.js")>();
  return {
    ...actual,
    // Mocked so the worker's claim loop needs no database. The sweep is what
    // is under test; claiming is not.
    claimNextApplyJob: claimNextApplyJobMock,
    recoverAbandonedApplyJobs: recoverAbandonedApplyJobsMock,
  };
});

/** Resolves once `predicate` holds, or gives up at `timeoutMs` (the
 * assertion that follows is what reports the failure, not this helper). */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("a dark socket -- the reported cause (ticket e48ef3d)", () => {
  /** Every socket the proxy has opened, so teardown can destroy them all. */
  let sockets: Socket[] = [];
  let proxy: Server | null = null;
  /** Flipped by goDark(); the proxy stops moving bytes once it is true. */
  let dark = false;

  /**
   * A TCP proxy in front of Postgres. Both directions are forwarded by hand
   * rather than with .pipe(), so goDark() can stop forwarding without
   * closing, half-closing or erroring either socket -- which is the
   * distinguishing feature of the failure this ticket is about. A socket that
   * was CLOSED produces an error pg already handles perfectly well; a socket
   * that is merely SILENT produces nothing at all, which is why the query
   * used to hang forever.
   */
  async function startProxy(): Promise<{ host: string; port: number }> {
    const upstream = readPostgresConfig();
    const server = createServer((clientSocket) => {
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
      // Teardown destroys both ends; the resulting ECONNRESET must not become
      // an unhandled 'error' event that fails the whole file.
      clientSocket.on("error", () => {});
      upstreamSocket.on("error", () => {});
    });
    server.on("error", () => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    proxy = server;
    const address = server.address() as AddressInfo;
    return { host: address.address, port: address.port };
  }

  beforeEach(() => {
    dark = false;
    sockets = [];
  });

  afterEach(async () => {
    dark = false;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets = [];
    if (proxy !== null) {
      const server = proxy;
      proxy = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("times out client-side when the connection goes silent, while the same query with the timeout removed never settles at all", async () => {
    const { host, port } = await startProxy();
    const base = { ...readPostgresConfig(), host, port };

    // The bound, scaled down for a test. statement_timeout is left at a value
    // the server could not reach inside this test, so anything that settles
    // here can only be the CLIENT-side timer -- which is the property that
    // makes this fix work at all. A server-side statement_timeout cancels the
    // statement and reports that cancellation OVER THE SAME SOCKET, so on a
    // dark socket the client never hears about it and still hangs.
    const bounded = new Pool({ ...base, query_timeout: 400, statement_timeout: 60_000 });
    // THE CONTROL: the same pool and the same query with only the mechanism
    // under test removed. If this one settles too, the test is not measuring
    // the timeout.
    const unbounded = new Pool({ ...base, query_timeout: undefined, statement_timeout: 60_000 });

    let unboundedSettled = false;
    try {
      // Warm both pools while the proxy is still forwarding: the failure
      // under test is a LIVE connection going silent, not a connection that
      // could never be made. Each pool now holds one idle, working socket.
      await bounded.query("SELECT 1");
      await unbounded.query("SELECT 1");
      expect(bounded.totalCount).toBe(1);

      dark = true;

      const unboundedResult = unbounded
        .query("SELECT 1")
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          unboundedSettled = true;
        });
      void unboundedResult;

      const outcome: unknown = await bounded.query("SELECT 1").then(
        () => "resolved",
        (err: unknown) => err,
      );

      expect(outcome).toBeInstanceOf(Error);
      // pg's CLIENT-side read timeout (pg/lib/client.js), not the server's
      // 57014 "canceling statement due to statement timeout" -- which could
      // not have reached us across a socket that delivers nothing.
      expect((outcome as Error).message).toBe("Query read timeout");
      expect((outcome as { code?: string }).code).toBeUndefined();

      // And the control is still hanging, right now, on the same dark socket.
      // This is the assertion that makes the one above mean something: the
      // query really does not come back on its own.
      expect(unboundedSettled).toBe(false);

      // The timed-out connection is DISCARDED rather than returned to the
      // idle set: pool.query releases with a truthy error, which makes
      // pg-pool _remove() the client. A suspect socket must not be reused.
      expect(bounded.totalCount).toBe(0);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      // Never block teardown on a pool whose client may never finish ending.
      await Promise.race([
        Promise.allSettled([bounded.end(), unbounded.end()]),
        new Promise((resolve) => setTimeout(resolve, 3_000)),
      ]);
    }
  }, 30_000);
});

describe("the application pool carries the bound (ticket e48ef3d)", () => {
  afterAll(async () => {
    await closePool();
  });

  it("sets a client-side query_timeout on the pool every query in this process goes through", () => {
    // Read off the LIVE pool, not off the constant, so deleting the option
    // from getPool() fails here even though the constant still exists.
    expect(getPool().options.query_timeout).toBe(POSTGRES_QUERY_TIMEOUT_MS);
  });

  it("keeps the server-side backstop strictly looser than the client-side bound", () => {
    // Ordering, not values: the client-side timer must be the one that fires
    // whenever the server is reachable, so the failure is always the same
    // well-understood 'Query read timeout' rather than a race between two
    // mechanisms with two different error shapes. statement_timeout exists
    // only for the case where the client cannot reach the server to say it
    // has given up.
    expect(getPool().options.statement_timeout).toBe(POSTGRES_STATEMENT_TIMEOUT_MS);
    expect(POSTGRES_STATEMENT_TIMEOUT_MS).toBeGreaterThan(POSTGRES_QUERY_TIMEOUT_MS);
  });

  it("does not bound node-pg-migrate's connections, which share readPostgresConfig()", () => {
    // scripts/migrate.ts and every migrate-*.test.ts hand readPostgresConfig()
    // straight to node-pg-migrate as its databaseUrl. A migration is the one
    // place a single statement legitimately runs long (DDL on a real table, a
    // backfill inside singleTransaction: true), so the bound deliberately
    // lives on the application pool and not in the shared config reader.
    const config = readPostgresConfig();
    expect(config.query_timeout).toBeUndefined();
    expect(config.statement_timeout).toBeUndefined();
  });
});

describe("the re-entrancy guard cannot be held forever (ticket e48ef3d)", () => {
  // Deliberately tiny, and still a valid worker configuration: the
  // constructor refuses an abandonedAfterMs under 3x heartbeatIntervalMs.
  const TIMINGS = {
    pollIntervalMs: 10,
    heartbeatIntervalMs: 20,
    abandonedAfterMs: 60,
    recoverySweepIntervalMs: 20,
    sweepGuardStaleAfterMs: 150,
  } as const;

  const NOTHING_RECOVERED = { requeued: 0, needsHuman: 0, failed: 0 };

  beforeEach(() => {
    recoverAbandonedApplyJobsMock.mockReset();
    claimNextApplyJobMock.mockReset();
    claimNextApplyJobMock.mockResolvedValue(null);
  });

  it("sweeps again after a sweep that never returns, and says so at error level", async () => {
    // The hang. Not a rejection, not a slow resolve: a promise that never
    // settles, so neither the catch nor the finally in sweepAbandonedIfDue
    // ever runs. This is what a query on a dark socket looks like one layer
    // up, from inside the worker.
    let firstSettled = false;
    const hung = new Promise<never>(() => {});
    void hung.then(
      () => {
        firstSettled = true;
      },
      () => {
        firstSettled = true;
      },
    );
    recoverAbandonedApplyJobsMock.mockImplementationOnce(() => hung);
    recoverAbandonedApplyJobsMock.mockResolvedValue(NOTHING_RECOVERED);

    const errors: Array<{ obj: object; msg: string }> = [];
    const logger = {
      info: () => {},
      error: (obj: object, msg: string) => {
        errors.push({ obj, msg });
      },
    };

    const worker = createApplyBotWorker({ ...TIMINGS, logger });
    worker.start();
    try {
      // Three calls, not two: the first wedges, the second proves the guard
      // was force-released, and the THIRD proves the guard went back to
      // working normally rather than being broken open once.
      await waitFor(() => recoverAbandonedApplyJobsMock.mock.calls.length >= 3);
    } finally {
      await worker.stop();
    }

    expect(recoverAbandonedApplyJobsMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    // The wedged sweep is STILL wedged. Without this the test could not tell
    // "the guard was released while a sweep hung" from "the sweep finished
    // quickly and nothing was ever stuck".
    expect(firstSettled).toBe(false);

    // Visible, at error level. A sweep that silently stops is the defect; a
    // sweep that loudly restarts is the fix.
    const stuck = errors.filter((entry) => entry.msg.includes("has not returned"));
    expect(stuck.length).toBeGreaterThanOrEqual(1);
    expect(stuck[0].obj).toMatchObject({ sweepGuardStaleAfterMs: TIMINGS.sweepGuardStaleAfterMs });
    expect((stuck[0].obj as { heldForMs: number }).heldForMs).toBeGreaterThanOrEqual(
      TIMINGS.sweepGuardStaleAfterMs,
    );
  }, 30_000);

  it("does not let a superseded sweep release the guard its replacement now holds", async () => {
    // The force-release in the test above means two sweeps can be alive at
    // once, which is new. If the wedged one ever DOES come back -- a socket
    // that recovers, a lock that clears -- its `finally` must not clear a
    // guard it no longer owns, or the worker would start a third sweep while
    // the second is still running and go on doing that indefinitely. Hence
    // the sequence number: the release is conditional on still being the
    // holder, not merely on having been one.
    let releaseFirst: (() => void) | null = null;
    const first = new Promise<typeof NOTHING_RECOVERED>((resolve) => {
      releaseFirst = () => resolve(NOTHING_RECOVERED);
    });
    const second = new Promise<typeof NOTHING_RECOVERED>(() => {});
    recoverAbandonedApplyJobsMock.mockImplementationOnce(() => first);
    recoverAbandonedApplyJobsMock.mockImplementationOnce(() => second);
    recoverAbandonedApplyJobsMock.mockResolvedValue(NOTHING_RECOVERED);
    const resolveFirstSweep = releaseFirst as unknown as () => void;

    // 1s, so the margins below are hundreds of milliseconds rather than tens:
    // the first sweep is superseded at ~1000ms and the SECOND's own staleness
    // bound does not expire until ~2000ms, which is the window the assertion
    // has to sit inside.
    const worker = createApplyBotWorker({
      ...TIMINGS,
      sweepGuardStaleAfterMs: 1_000,
      logger: { info: () => {}, error: () => {} },
    });
    worker.start();
    try {
      // The first sweep wedges and is eventually superseded by the second.
      await waitFor(() => recoverAbandonedApplyJobsMock.mock.calls.length >= 2);
      expect(recoverAbandonedApplyJobsMock.mock.calls.length).toBe(2);

      // Now the wedged first sweep comes back, late.
      resolveFirstSweep();
      await first;

      // ~20 upkeep ticks later, the second sweep must STILL hold the guard.
      // Without the sequence check this is 3 within one tick of the line
      // above, because the first sweep's finally cleared the second's claim.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(recoverAbandonedApplyJobsMock.mock.calls.length).toBe(2);
    } finally {
      resolveFirstSweep();
      await worker.stop();
    }
  }, 30_000);

  it("still skips a tick while a sweep is merely in progress, so the guard is not simply gone", async () => {
    // The guard must still DO its job: this is the half a careless fix
    // breaks. One sweep is held open well under the staleness bound, and no
    // second sweep may start while it is.
    let release: (() => void) | null = null;
    const held = new Promise<typeof NOTHING_RECOVERED>((resolve) => {
      release = () => resolve(NOTHING_RECOVERED);
    });
    recoverAbandonedApplyJobsMock.mockImplementationOnce(() => held);
    recoverAbandonedApplyJobsMock.mockResolvedValue(NOTHING_RECOVERED);
    const releaseHeldSweep = release as unknown as () => void;

    const worker = createApplyBotWorker({
      ...TIMINGS,
      // Long enough that the staleness bound cannot fire inside the window
      // this test observes.
      sweepGuardStaleAfterMs: 60_000,
      logger: { info: () => {}, error: () => {} },
    });
    worker.start();
    try {
      await waitFor(() => recoverAbandonedApplyJobsMock.mock.calls.length >= 1);
      // ~15 upkeep ticks pass (20ms each) with the first sweep still open.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(recoverAbandonedApplyJobsMock.mock.calls.length).toBe(1);

      releaseHeldSweep();
      await waitFor(() => recoverAbandonedApplyJobsMock.mock.calls.length >= 2);
      expect(recoverAbandonedApplyJobsMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      releaseHeldSweep();
      await worker.stop();
    }
  }, 30_000);
});
