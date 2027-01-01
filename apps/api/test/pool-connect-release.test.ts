import { randomUUID } from "node:crypto";
import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import { Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Ticket 32b0e78: the residual e48ef3d named.
//
// THE DEFECT. e48ef3d gave the application pool a client-side query_timeout.
// On a `pool.query(...)` call, pg-pool's own wrapper reacts to ANY query
// error by calling `client.release(err)`, which makes pg-pool `_remove()`
// the client instead of returning it to the idle set (pg-pool/index.js's
// `query()`). But the nine `pool.connect()` sites in this codebase manage
// release themselves, in a `finally`, with a bare `client.release()`. Per
// pg-pool's `_release`, a bare release leaves `_queryable` untouched, and a
// `query_timeout` firing does NOT touch it either (it is a client-local
// `setTimeout` that rejects the caller's promise -- nothing about the
// socket or the client's internal state changes). So the client goes back
// to the idle set exactly as if nothing had happened, and pg-pool hands out
// idle clients LIFO: the very next `pool.connect()` gets the SAME client,
// whose `_activeQuery` from the hung statement is still sitting there. Its
// `BEGIN` queues behind that and the new caller pays the full
// `query_timeout` too.
//
// THE FIX, in src/db/client.ts: `isConnectionFailure(err)` decides, from the
// caught error, whether the client is actually broken (destroy) or the
// query merely failed on a healthy connection (recycle). See that
// function's doc comment for the full rule. Applied at all nine
// `pool.connect()` sites, deciding from the ORIGINAL caught error before
// any ROLLBACK attempt (so a site whose ROLLBACK is not itself
// masking-guarded can't lose the decision).
//
// THE HARNESS, reused from test/applybot-sweep-timeout.test.ts: a real pg
// connection through a local TCP proxy that silently stops forwarding bytes
// in both directions, without closing either socket -- a genuine half-open
// connection, not a closed one (which pg already handles via a normal
// error). Extended here to freeze ONE specific connection pair while
// leaving the proxy able to accept and forward fresh ones, which is what
// lets "the next caller gets a NEW connection instead of the dead one" be
// an observable, fast assertion rather than a second multi-second hang.
// --------------------------------------------------------------------------

type ProxiedPair = {
  clientSocket: Socket;
  upstreamSocket: Socket;
  frozen: boolean;
  /** When armed, the NEXT outgoing chunk containing the literal bytes
   * "ROLLBACK" is dropped and freezes the pair from that point on, instead
   * of being forwarded. Lets a test let everything through (BEGIN, a
   * failing statement and its response) and go dark starting exactly at
   * the catch block's own ROLLBACK attempt -- byte-content-based rather
   * than a write count, because a single `client.query()` call can emit
   * more than one TCP write. */
  freezeOnRollback: boolean;
};

/** A TCP proxy in front of Postgres, forwarding both directions by hand so
 * individual connection pairs can be frozen independently. */
class DarkSocketProxy {
  readonly pairs: ProxiedPair[] = [];
  private server: Server | null = null;

  async start(): Promise<{ host: string; port: number }> {
    const upstream = readPostgresConfig();
    const server = createServer((clientSocket) => {
      const upstreamSocket = connect({
        host: String(upstream.host),
        port: Number(upstream.port),
      });
      const pair: ProxiedPair = {
        clientSocket,
        upstreamSocket,
        frozen: false,
        freezeOnRollback: false,
      };
      this.pairs.push(pair);
      clientSocket.on("data", (chunk) => {
        if (pair.frozen) return;
        if (pair.freezeOnRollback && chunk.includes(Buffer.from("ROLLBACK"))) {
          // From here on, BOTH directions go dark -- this exact chunk
          // (the ROLLBACK itself) is dropped too, never reaching Postgres.
          pair.frozen = true;
          return;
        }
        upstreamSocket.write(chunk);
      });
      upstreamSocket.on("data", (chunk) => {
        if (!pair.frozen) clientSocket.write(chunk);
      });
      // Teardown destroys both ends; the resulting ECONNRESET must not
      // become an unhandled 'error' event that fails the whole file.
      clientSocket.on("error", () => {});
      upstreamSocket.on("error", () => {});
    });
    server.on("error", () => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.server = server;
    const address = server.address() as AddressInfo;
    return { host: address.address, port: address.port };
  }

  /** Stops forwarding bytes on `pairs[index]`, in both directions, without
   * closing either socket. */
  freeze(index: number): void {
    const pair = this.pairs[index];
    if (pair === undefined) {
      throw new Error(`DarkSocketProxy.freeze: no pair at index ${index}`);
    }
    pair.frozen = true;
  }

  /** Arms `pairs[index]` to go fully dark the moment it next tries to send
   * a ROLLBACK -- see `freezeOnRollback`'s doc comment on `ProxiedPair`. */
  freezeOnNextRollback(index: number): void {
    const pair = this.pairs[index];
    if (pair === undefined) {
      throw new Error(`DarkSocketProxy.freezeOnNextRollback: no pair at index ${index}`);
    }
    pair.freezeOnRollback = true;
  }

  async stop(): Promise<void> {
    for (const pair of this.pairs) {
      pair.frozen = false;
      pair.clientSocket.destroy();
      pair.upstreamSocket.destroy();
    }
    this.pairs.length = 0;
    if (this.server !== null) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

/** Never block teardown on a pool whose client may never finish ending --
 * same discipline as the sweep-timeout harness. */
async function endPool(pool: Pool): Promise<void> {
  await Promise.race([
    pool.end().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

describe("isConnectionFailure (ticket 32b0e78)", () => {
  // Pure-function tests, no database: pins the destroy/recycle rule stated
  // in src/db/client.ts's doc comment, independent of the socket harness
  // below. The rule: destroy only what is PROVEN to be a connection/session
  // problem; default to "connection is fine" for everything else,
  // including an error this allowlist does not recognize.
  it("destroys on the client-side query_timeout error this ticket is about", async () => {
    const { isConnectionFailure } = await import("../src/db/client.js");
    expect(isConnectionFailure(new Error("Query read timeout"))).toBe(true);
  });

  it("destroys on pg's own connection-terminated wording", async () => {
    const { isConnectionFailure } = await import("../src/db/client.js");
    expect(isConnectionFailure(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isConnectionFailure(new Error("Connection terminated"))).toBe(true);
  });

  it("destroys on a raw socket/network error code", async () => {
    const { isConnectionFailure } = await import("../src/db/client.js");
    const err = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    expect(isConnectionFailure(err)).toBe(true);
  });

  it("does NOT destroy on a DatabaseError -- a real server response proves the connection is fine", async () => {
    const { isConnectionFailure } = await import("../src/db/client.js");
    const { DatabaseError } = await import("pg");
    // Shape of a real unique-violation reply: a parsed server message, not a
    // client-local failure. Constructed the way pg-protocol does -- message,
    // length, name -- which is enough to exercise the `instanceof` check
    // this function is built on.
    const err = new DatabaseError("duplicate key value violates unique constraint", 0, "error");
    err.code = "23505";
    expect(isConnectionFailure(err)).toBe(false);
  });

  it("does NOT destroy on an ordinary application error, or a non-Error throw", async () => {
    const { isConnectionFailure } = await import("../src/db/client.js");
    expect(
      isConnectionFailure(new Error("createApplicationFromSearch requires a non-empty jobUrl")),
    ).toBe(false);
    expect(isConnectionFailure("a string throw")).toBe(false);
    expect(isConnectionFailure(undefined)).toBe(false);
  });
});

describe("a dark socket during pool.connect() (ticket 32b0e78)", () => {
  let proxy: DarkSocketProxy;

  beforeEach(() => {
    proxy = new DarkSocketProxy();
  });

  afterEach(async () => {
    await proxy.stop();
  });

  it("CONTROL: a bare release() after a timeout really does recycle the dead client -- proving the hang this ticket fixes is reachable at all", async () => {
    // This test does not touch the fix or any production call site: it is
    // the equivalent of the sweep-timeout test's "control pool is still
    // pending" assertion. Without it, the fix test below could pass for the
    // wrong reason -- e.g. if this harness somehow never produced a truly
    // reusable dead client, "the next caller doesn't inherit it" would be
    // true for a reason that has nothing to do with isConnectionFailure.
    const { host, port } = await proxy.start();
    const base = { ...readPostgresConfig(), host, port };
    const pool = new Pool({ ...base, max: 1, query_timeout: 400, statement_timeout: 60_000 });
    try {
      // Warm the one connection this pool will ever open (max: 1) while the
      // proxy is still forwarding, then let it return to idle.
      await pool.query("SELECT 1");
      expect(pool.totalCount).toBe(1);
      expect(pool.idleCount).toBe(1);

      proxy.freeze(0);

      const clientA: PoolClient = await pool.connect();
      const outcome: unknown = await clientA.query("SELECT 1").then(
        () => "resolved",
        (err: unknown) => err,
      );
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe("Query read timeout");

      // THE OLD BEHAVIOR, at all nine `pool.connect()` sites before this
      // ticket: release with no error.
      clientA.release();

      // pg-pool hands the SAME, still-dead client back out -- the defect,
      // demonstrated directly rather than inferred from source reading.
      const clientB: PoolClient = await pool.connect();
      expect(clientB).toBe(clientA);
      clientB.release();
    } finally {
      await endPool(pool);
    }
  }, 15_000);

  it("FIX: the next caller does not inherit a client whose query timed out, through a real production call site", async () => {
    const { host, port } = await proxy.start();
    const base = { ...readPostgresConfig(), host, port };
    const testPool = new Pool({ ...base, max: 1, query_timeout: 400, statement_timeout: 60_000 });

    vi.resetModules();
    vi.doMock("../src/db/client.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/db/client.js")>();
      return { ...actual, getPool: () => testPool };
    });

    try {
      const { createUser } = await import("../src/db/queries.js");
      const { markApplicationNotInterested } = await import("../src/db/queries.js");

      // Warms the pool's one connection (max: 1) through the proxy, exactly
      // the way every real request does via getPool().query(...).
      const user = await createUser(`pool-release-${randomUUID()}@example.com`);
      expect(proxy.pairs.length).toBe(1);
      expect(testPool.idleCount).toBe(1);

      proxy.freeze(0);

      // The first caller's BEGIN hangs on the frozen socket and times out.
      // Because that error IS already a connection failure, the catch's
      // ROLLBACK attempt is skipped outright (review fix 2026-12-24) rather
      // than also timing out -- one query_timeout cycle, not two.
      await expect(markApplicationNotInterested(user.id, randomUUID())).rejects.toThrow(
        "Query read timeout",
      );

      // THE ACCEPTANCE CRITERION: the poisoned client is not sitting in the
      // idle set waiting for the next caller. Checked directly against the
      // pool's own bookkeeping, not inferred from timing alone.
      expect(testPool.idleCount).toBe(0);

      // The second caller can only succeed at all if pg-pool opened a FRESH
      // connection rather than handing back the frozen one -- on the frozen
      // one it would hang/time out instead of resolving. The structural
      // proof below (pairs.length === 2) is what actually establishes this;
      // a wall-clock budget here would be redundant with it and fragile
      // under an unrelated, contended machine (ticket b07880c -- a 300ms
      // budget in this exact test failed once under cross-invocation load
      // with idleCount and pairs.length both still correct).
      const result = await markApplicationNotInterested(user.id, randomUUID());

      expect(result).toEqual({ ok: false, reason: "not_found" });

      // And it really did open a second, distinct connection (pairs[1],
      // never frozen) rather than reusing pairs[0].
      expect(proxy.pairs.length).toBe(2);
    } finally {
      vi.doUnmock("../src/db/client.js");
      vi.resetModules();
      await endPool(testPool);
    }
  }, 15_000);

  it("REVIEW FIX 2: a connection that dies on the ROLLBACK attempt itself is still destroyed, not recycled", async () => {
    // What the FIX test above does NOT cover: an ORIGINAL error that is
    // NOT a connection failure (an ordinary DatabaseError, which correctly
    // leaves `releaseError` unset), after which the socket dies while
    // attempting the ROLLBACK that follows. Before this fix, that
    // ROLLBACK's own "Query read timeout" was swallowed by
    // `.catch(() => {})` and never reached the release decision, so the
    // client went back to idle with its connection already dead --
    // reachable at all nine sites, demonstrated here through a real one.
    const { host, port } = await proxy.start();
    const base = { ...readPostgresConfig(), host, port };
    const testPool = new Pool({ ...base, max: 1, query_timeout: 400, statement_timeout: 60_000 });

    vi.resetModules();
    vi.doMock("../src/db/client.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/db/client.js")>();
      return { ...actual, getPool: () => testPool };
    });

    try {
      const { createUser } = await import("../src/db/queries.js");
      const { deleteApplication } = await import("../src/applications/delete.js");

      const user = await createUser(`pool-release-rollback-${randomUUID()}@example.com`);
      expect(proxy.pairs.length).toBe(1);
      expect(testPool.idleCount).toBe(1);

      // Let BEGIN and the failing SELECT through untouched; go fully dark
      // only once the catch block tries to send ROLLBACK.
      proxy.freezeOnNextRollback(0);

      // Not a UUID -- deleteApplication's first query inside BEGIN fails
      // binding this parameter with Postgres's own 22P02, a genuine
      // DatabaseError. isConnectionFailure correctly says this alone is
      // NOT a connection problem (so far, so healthy).
      await expect(deleteApplication(user.id, "not-a-uuid")).rejects.toThrow(
        /invalid input syntax for type uuid/,
      );

      // THE ASSERTION THIS TICKET'S REVIEW ADDED: the ROLLBACK that
      // followed hit the now-dark socket, timed out, and THAT -- not the
      // original 22P02 -- must be what decides the release. If it isn't,
      // this client is sitting in the idle set with a dead connection.
      expect(testPool.idleCount).toBe(0);

      // And the next caller gets a fresh connection, not the dead one --
      // proven structurally by pairs.length below, not by a wall-clock
      // budget (ticket b07880c: a 300ms assertion here is redundant with
      // that structural proof and failed once under cross-invocation
      // machine contention that never touched idleCount or pairs.length).
      const result = await deleteApplication(user.id, randomUUID());
      expect(result).toEqual({ ok: false, reason: "not_found" });
      expect(proxy.pairs.length).toBe(2);
    } finally {
      vi.doUnmock("../src/db/client.js");
      vi.resetModules();
      await endPool(testPool);
    }
  }, 15_000);
});
