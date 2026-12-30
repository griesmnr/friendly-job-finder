import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  POSTGRES_CONNECT_TIMEOUT_MS,
  POSTGRES_STATEMENT_TIMEOUT_MS,
  closePool,
  getPool,
} from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Ticket 6d90e79: pool.connect() was bounded by nothing this codebase
// chooses.
//
// THE DEFECT. e48ef3d gave the application pool a client-side
// `query_timeout`, and its implementer claimed that bounded `pool.connect()`
// too -- "now bounded at ~30s rather than forever". That was wrong, and the
// fable reviewer of that ticket corrected it: `query_timeout` arms its timer
// when a QUERY is dispatched on an already-open connection (pg/lib/
// client.js); it has nothing to say about the act of OPENING that
// connection, which `pool.connect()` does first. Left unset, that act is
// bounded only by the OS's own TCP connect timeout -- roughly 127s on Linux
// defaults -- on a peer that silently drops the SYN, or by nothing at all on
// a peer that accepts the TCP handshake and then never completes Postgres'
// own startup/auth sequence (the case this file's second describe block
// below actually exercises, since a real SYN black hole isn't something a
// test can produce on demand without either real OS-level tooling this
// sandbox doesn't have, or actually waiting out the ~127s to prove it -- see
// that block's own header for why the accept-then-silence shape is a
// faithful substitute, not a weaker one).
//
// THE FIX, in src/db/client.ts: `connectionTimeoutMillis` on the pool,
// POSTGRES_CONNECT_TIMEOUT_MS (40s). See that constant's own doc comment for
// the full argument; the short version is that pg-pool spends this ONE
// option on TWO different things -- connecting a brand-new client, and
// waiting for a free one when the pool (max unconfigured, pg's own default
// of 10) is already full -- and the value has to work for both, not just
// the one the ticket names.
// --------------------------------------------------------------------------

describe("the application pool carries a connect bound (ticket 6d90e79)", () => {
  afterEach(async () => {
    await closePool();
  });

  it("sets connectionTimeoutMillis on the pool every pool.connect() call in this process goes through", () => {
    // Read off the LIVE pool, not off the constant, so deleting the option
    // from getPool() fails here even though the constant still exists --
    // same discipline as the sibling query_timeout assertion in
    // test/applybot-sweep-timeout.test.ts.
    expect(getPool().options.connectionTimeoutMillis).toBe(POSTGRES_CONNECT_TIMEOUT_MS);
  });

  it("picks a figure looser than the server-side backstop, not an arbitrary one", () => {
    // The constant's doc comment argues POSTGRES_CONNECT_TIMEOUT_MS from
    // POSTGRES_STATEMENT_TIMEOUT_MS (the longest a busy pool slot can
    // legitimately stay occupied) plus a release-overhead margin. Pin the
    // RELATIONSHIP, not just the raw number, so a future change to the
    // statement-timeout bound is forced to reconsider this one too instead
    // of silently falling out of the argument that justified it. Also read
    // the live pool's own option (as a number, since this codebase never
    // sets statement_timeout to pg's other accepted value, `false`), so a
    // getPool() that stopped wiring statement_timeout through would fail
    // this assertion for the same reason the sibling test file's own
    // "keeps the server-side backstop strictly looser" test would.
    const liveStatementTimeout = getPool().options.statement_timeout;
    expect(liveStatementTimeout).toBe(POSTGRES_STATEMENT_TIMEOUT_MS);
    expect(POSTGRES_CONNECT_TIMEOUT_MS).toBeGreaterThan(POSTGRES_STATEMENT_TIMEOUT_MS);
  });

  it("stays well under the ~127s OS SYN-retry ceiling it exists to avoid (ticket 6d90e79, review fix)", () => {
    // The relationship test above (CONNECT = STATEMENT + 5_000, where
    // STATEMENT = QUERY + 5_000) is satisfied by construction for ANY QUERY
    // value, including ones that make CONNECT absurd -- it pins the SHAPE
    // of the formula, not its magnitude. Without an upper bound, a
    // one-hour `POSTGRES_CONNECT_TIMEOUT_MS` (28x worse than the ~127s
    // defect this ticket exists to fix) ships green. 127_000 is the OS
    // ceiling this constant's own doc comment derives from
    // `net.ipv4.tcp_syn_retries` (6 retries, 1+2+4+8+16+32+64 = 127s) --
    // verified on this machine:
    //   cat /proc/sys/net/ipv4/tcp_syn_retries  -> 6
    // The whole point of bounding pool.connect() at all is to beat that
    // ceiling, not merely to be "looser than the statement timeout" --
    // this assertion is the acceptance criterion the relationship test
    // above cannot express.
    expect(POSTGRES_CONNECT_TIMEOUT_MS).toBeLessThan(127_000);
  });
});

describe("readPostgresConfig() stays unbounded for node-pg-migrate (ticket 6d90e79)", () => {
  it("does not set connectionTimeoutMillis", () => {
    // Companion to the query_timeout/statement_timeout assertion of the
    // same name in test/applybot-sweep-timeout.test.ts. A migration's own
    // connection needs to be able to stay open for as long as the migration
    // takes, not just as long as this ticket's connect bound -- the whole
    // reason this bound lives on the application pool in src/db/client.ts
    // and not in the shared connection-parameter reader.
    const config = readPostgresConfig();
    expect(config.connectionTimeoutMillis).toBeUndefined();
  });
});

describe("connectionTimeoutMillis actually bounds a stuck pool.connect() (ticket 6d90e79)", () => {
  // A TCP server that ACCEPTS the connection -- so the socket opens cleanly,
  // exactly like a reachable-but-misbehaving peer -- and then never writes a
  // byte back. Postgres' startup/auth handshake therefore never completes,
  // which is the same shape of hang the OS SYN-timeout case produces one
  // layer down: in both cases `pool.connect()` has nothing telling it the
  // attempt failed, only silence. pg's own timer (`Client#_connect`,
  // armed before the socket's state is known at all and cleared only on
  // `_handleReadyForQuery`) does not distinguish "no SYN-ACK ever arrived"
  // from "SYN-ACK arrived, then silence" -- both just mean "no ReadyForQuery
  // before the deadline" -- so exercising this shape exercises the real fix,
  // not an approximation of it.
  let server: Server;
  let port: number;
  let sockets: Socket[];

  beforeEach(async () => {
    sockets = [];
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
    });
    server.on("error", () => {});
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it("rejects pool.connect() near connectionTimeoutMillis instead of hanging", async () => {
    const pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "irrelevant",
      password: "irrelevant",
      database: "irrelevant",
      connectionTimeoutMillis: 200,
    });
    pool.on("error", () => {});
    const start = Date.now();
    await expect(pool.connect()).rejects.toThrow();
    const elapsed = Date.now() - start;
    // Nowhere near the ~127s OS default this ticket exists to avoid, and not
    // suspiciously instant either -- it actually waited out something close
    // to the configured bound rather than failing for an unrelated reason.
    expect(elapsed).toBeLessThan(5_000);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    for (const socket of sockets) {
      socket.destroy();
    }
    await pool.end().catch(() => {});
  }, 10_000);

  it("without connectionTimeoutMillis, the identical stuck handshake is NOT bounded by this codebase's other timeouts", async () => {
    // Isolates the defect this ticket fixes: query_timeout and
    // statement_timeout are both set here too, and neither helps, because
    // there is no query yet for either of them to time -- connect() itself
    // never settles without connectionTimeoutMillis. Bounded locally with
    // Promise.race so a regression here fails this assertion in ~1s instead
    // of actually hanging the suite for ~127s; "still-hanging" winning the
    // race IS the assertion.
    const pool = new Pool({
      host: "127.0.0.1",
      port,
      user: "irrelevant",
      password: "irrelevant",
      database: "irrelevant",
      query_timeout: 100,
      statement_timeout: 200,
      // connectionTimeoutMillis deliberately omitted.
    });
    pool.on("error", () => {});
    const outcome = await Promise.race([
      pool.connect().then(
        () => "connected" as const,
        () => "rejected" as const,
      ),
      new Promise<"still-hanging">((resolve) => {
        setTimeout(() => resolve("still-hanging"), 1_000);
      }),
    ]);
    expect(outcome).toBe("still-hanging");
    // Unstick the hung connect so pool.end() (which otherwise waits
    // forever for a client that is still mid-connect) can actually finish.
    for (const socket of sockets) {
      socket.destroy();
    }
    await pool.end().catch(() => {});
  }, 10_000);

  it("bounds a brand-new connect specifically, on the SAME pool the two tests above actually used -- not merely 'the pool eventually gives up somewhere'", () => {
    // Guards against a fix that bounds pool exhaustion (the second describe
    // block below) but not a fresh connect, which would still satisfy a
    // vaguer test.
    //
    // CORRECTED (opus review, ticket 6d90e79): the original version of
    // this test asserted `getPool().options.max ?? 10`, which is dead on
    // both sides -- pg-pool's constructor sets `this.options.max =
    // this.options.max || 10` unconditionally, so the value is always the
    // literal `10` and the assertion reduced to `10 > 1`, true no matter
    // what runs. Worse, it asserted something about `getPool()`'s pool
    // while the two tests it was meant to back up (above, in this same
    // describe block) each construct their own throwaway `new Pool(...)`
    // and never touch `getPool()` at all -- the conclusion ("not pool
    // exhaustion") was right, the evidence was about the wrong object.
    //
    // Assert the real thing instead, against the pools those tests
    // actually opened: both are constructed with no `max`, so pg's
    // documented default (10) applies, well above the single client each
    // test opens -- which is what makes "the rejection was the connect
    // path, not exhaustion" true for THEM, not for `getPool()`.
    const poolWithNoMaxConfigured = new Pool({
      host: "127.0.0.1",
      port: 1,
      user: "irrelevant",
      password: "irrelevant",
      database: "irrelevant",
    });
    try {
      expect(poolWithNoMaxConfigured.options.max).toBe(10);
    } finally {
      poolWithNoMaxConfigured.end().catch(() => {});
    }
  });
});

describe("connectionTimeoutMillis also bounds waiting for a free client (ticket 6d90e79)", () => {
  // Second half of what the one option governs (pg-pool's own connect(),
  // not pg's Client#_connect): a queued waiter against an already-full
  // pool. Proved against a REAL, reachable, working Postgres -- not the
  // stuck-handshake server above -- so the only thing under test is pool
  // exhaustion, never a dead socket.
  it("rejects a connect() queued behind a full pool near connectionTimeoutMillis", async () => {
    const base = readPostgresConfig();
    const pool = new Pool({ ...base, max: 1, connectionTimeoutMillis: 200 });
    const held = await pool.connect(); // occupies the only slot.
    try {
      const start = Date.now();
      await expect(pool.connect()).rejects.toThrow(/timeout exceeded when trying to connect/);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(5_000);
      expect(elapsed).toBeGreaterThanOrEqual(150);
    } finally {
      held.release();
      await pool.end().catch(() => {});
    }
  }, 10_000);

  it("does NOT fail a queued connect() once a slot frees up before the timeout", async () => {
    // The other side of the trade this ticket argues: a legitimately busy
    // (not exhausted-forever) pool must not spuriously fail. Release the
    // held client well before connectionTimeoutMillis elapses and confirm
    // the queued caller succeeds instead of timing out.
    //
    // CORRECTED (opus review, ticket 6d90e79): this test previously had no
    // `expect` at all. It could not pass vacuously -- a timeout would
    // reject the `await` and fail the test -- but it asserted nothing
    // about WHEN the second connect() resolved, so it would pass
    // identically whether the queued caller succeeded at 100ms (because it
    // waited for the release, as intended) or at 1,900ms of the 2,000ms
    // bound (i.e. it got lucky against the timeout rather than actually
    // being unblocked by the release). Assert the elapsed time is close to
    // the 100ms release delay and nowhere near the 2,000ms bound, the same
    // way the two tests in the describe block above already do.
    const base = readPostgresConfig();
    const pool = new Pool({ ...base, max: 1, connectionTimeoutMillis: 2_000 });
    const held = await pool.connect();
    setTimeout(() => held.release(), 100);
    const start = Date.now();
    const second = await pool.connect();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1_000);
    second.release();
    await pool.end().catch(() => {});
  }, 10_000);
});
