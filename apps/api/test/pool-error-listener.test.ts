import { type AddressInfo, type Server, type Socket, connect, createServer } from "node:net";
import { DatabaseError, Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closePool,
  describePostgresError,
  getPool,
  logPostgresConnectionError,
} from "../src/db/client.js";
import { readPostgresConfig } from "../src/db/config.js";

// --------------------------------------------------------------------------
// Ticket 0f58abc: a Postgres restart took the whole API process down.
//
// THE DEFECT. `getPool()` built the pool and attached no `'error'` listener.
// pg-pool's `makeIdleListener` ends in `pool.emit('error', err, client)`, and
// in Node an `'error'` event with no listener THROWS -- out of a socket
// callback, so it lands as an uncaught exception and the process exits. An
// error on an idle client is the normal way a server-side disconnect
// surfaces, so any restart or failover while a pooled connection sat idle
// killed the API rather than failing a query.
//
// WHY "THE PROCESS SURVIVES" IS NOT THE ASSERTION, even though it is the
// consequence. Vitest installs its own `process.on('uncaughtException')`
// handler, and in Node ANY listener is enough to stop the default crash. So
// inside this suite the process survives whether or not the fix is present,
// and a test that merely kept running would pass against a completely
// unfixed `client.ts`. What is actually fatal in production is ENTERING the
// uncaught-exception path at all, so that is what each test asserts: it
// takes vitest's listeners off for the duration, substitutes a recorder,
// and asserts the recorder saw nothing. The mutation of this file therefore
// fails on `expect(uncaught.messages()).toEqual([])` with the real error
// text, not by killing the worker -- a crash-kill is not an assertion.
//
// THE CONTROL comes first and is the other half of that argument: the same
// trigger against a bare `new Pool` with no listeners, asserting the
// recorder DOES see "Connection terminated unexpectedly". Without it, every
// `toEqual([])` below could be passing because the harness never managed to
// break a connection in the first place.
//
// THE HARNESS is the TCP proxy from test/pool-connect-release.test.ts and
// test/applybot-sweep-timeout.test.ts, reduced to the one capability this
// ticket needs: destroy a connection pair outright (a server that went
// away) rather than freeze it (a server that went dark). e48ef3d's review
// established the difference that matters here -- a `query_timeout` leaves
// `_queryable` true and emits nothing, while a socket error sets it false
// and emits, which is why this file destroys rather than freezes.
// --------------------------------------------------------------------------

type ProxiedPair = { clientSocket: Socket; upstreamSocket: Socket };

/** A TCP proxy in front of Postgres whose connection pairs can be killed
 * individually, simulating a server-side disconnect. */
class KillableProxy {
  readonly pairs: ProxiedPair[] = [];
  private server: Server | null = null;

  async start(): Promise<{ host: string; port: number }> {
    const upstream = readPostgresConfig();
    const server = createServer((clientSocket) => {
      const upstreamSocket = connect({
        host: String(upstream.host),
        port: Number(upstream.port),
      });
      this.pairs.push({ clientSocket, upstreamSocket });
      clientSocket.on("data", (chunk) => upstreamSocket.write(chunk));
      upstreamSocket.on("data", (chunk) => clientSocket.write(chunk));
      // Our own teardown resets these sockets; that must not become an
      // unhandled 'error' event that fails the whole file.
      clientSocket.on("error", () => {});
      upstreamSocket.on("error", () => {});
    });
    server.on("error", () => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.server = server;
    const address = server.address() as AddressInfo;
    return { host: address.address, port: address.port };
  }

  /** "The server went away": tears down both ends of one pair, so pg sees
   * its connection drop without a Postgres-level goodbye. */
  disconnect(index: number): void {
    const pair = this.pairs[index];
    if (pair === undefined) {
      throw new Error(`KillableProxy.disconnect: no pair at index ${index}`);
    }
    pair.upstreamSocket.destroy();
    pair.clientSocket.destroy();
  }

  async stop(): Promise<void> {
    for (const pair of this.pairs) {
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

/**
 * Takes vitest's own `uncaughtException` listeners off and records what
 * reaches the path instead -- see this file's header for why that, and not
 * "the process is still running", is the assertable thing.
 *
 * Removing vitest's listeners is belt-and-braces rather than load-bearing,
 * which is worth saying because it looks invasive: vitest's own handler
 * self-defers when `process.listeners(event).length > 1`, so simply ADDING
 * the recorder would already stop vitest reporting the deliberate control
 * failure as an unhandled error. Removing them makes that independent of a
 * vitest implementation detail, `restore()` re-adds the exact previous
 * listeners, and this file runs in its own forked worker either way.
 */
function recordUncaught(): { messages: () => string[]; restore: () => void } {
  const previous = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  const caught: unknown[] = [];
  const handler = (err: unknown): void => {
    caught.push(err);
  };
  process.on("uncaughtException", handler);
  return {
    messages: () => caught.map((err) => (err instanceof Error ? err.message : String(err))),
    restore: () => {
      process.removeListener("uncaughtException", handler);
      for (const listener of previous) {
        process.on("uncaughtException", listener);
      }
    },
  };
}

/** Polls until `predicate` holds, so every wait below is on a positive
 * signal rather than on a fixed sleep that could pass by being too short. */
async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

/** Never block teardown on a pool whose client may never finish ending --
 * same discipline as the two precedent harnesses. */
async function endPool(pool: Pool): Promise<void> {
  await Promise.race([
    pool.end().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

describe("describePostgresError (ticket 0f58abc)", () => {
  it("keeps a DatabaseError's SQLSTATE and severity, and keeps its message OUT", () => {
    // The fdeb402 lesson, pinned: `.name` on a pg DatabaseError is the
    // literal string "error", so a log line carrying only errorName cannot
    // tell an administrator shutdown from a constraint violation.
    const err = new DatabaseError(
      "terminating connection due to administrator command",
      0,
      "error",
    );
    err.code = "57P01";
    err.severity = "FATAL";
    expect(describePostgresError(err)).toEqual({
      errorName: "error",
      code: "57P01",
      constraint: undefined,
      severity: "FATAL",
      message: undefined,
    });
  });

  it("keeps a constraint name, and still refuses the message that would carry the value", () => {
    // `invalid input syntax for type uuid: "<value>"` is why: a
    // DatabaseError's message is rendered by the server and can embed the
    // offending value, which on this project can be mail content. Same
    // reason `detail` is excluded outright.
    const err = new DatabaseError(
      'duplicate key value violates unique constraint "users_email_key"',
      0,
      "error",
    );
    err.code = "23505";
    err.severity = "ERROR";
    err.constraint = "users_email_key";
    err.detail = "Key (email)=(someone@example.com) already exists.";
    const described = describePostgresError(err);
    expect(described.constraint).toBe("users_email_key");
    expect(described.message).toBeUndefined();
    // Neither the server-rendered message nor `detail` -- which is where pg
    // puts the offending VALUE -- reaches a log line.
    expect(JSON.stringify(described)).not.toContain("someone@example.com");
    expect(JSON.stringify(described)).not.toContain("duplicate key value");
  });

  it("keeps a non-DatabaseError's message, because that class of error carries no code", () => {
    // Measured: destroying a pooled connection's socket produces exactly
    // this error with `code === undefined`. Dropping the message would
    // leave `{ errorName: "Error" }` and nothing to diagnose from.
    expect(describePostgresError(new Error("Connection terminated unexpectedly"))).toEqual({
      errorName: "Error",
      code: undefined,
      constraint: undefined,
      severity: undefined,
      message: "Connection terminated unexpectedly",
    });
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    expect(describePostgresError(reset).code).toBe("ECONNRESET");
  });

  it("does not throw on a non-Error value", () => {
    expect(describePostgresError("a string throw")).toEqual({
      errorName: "string",
      code: undefined,
      constraint: undefined,
      severity: undefined,
      message: undefined,
    });
  });
});

describe("logPostgresConnectionError (ticket 0f58abc)", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it("logs once per error object, however many emitters deliver it", () => {
    // An IDLE connection dying reaches us through BOTH the client's own
    // 'error' event and pg-pool's re-emit on the pool, carrying the SAME
    // error object. Both emitters must have a listener; only one line
    // should come out, or the rate a storm shows up as is doubled.
    //
    // Note what the test name says and does not say -- once per error
    // OBJECT, not once per dying connection. A checked-out client hit by
    // pg_terminate_backend genuinely produces two distinct error objects
    // and two lines; see `loggedPostgresErrors` in src/db/client.ts.
    const err = new Error("Connection terminated unexpectedly");
    logPostgresConnectionError(err);
    logPostgresConnectionError(err);
    logPostgresConnectionError(err);
    expect(warn.mock.calls.length).toBe(1);
    // A different connection dying is a different line.
    logPostgresConnectionError(new Error("Connection terminated unexpectedly"));
    expect(warn.mock.calls.length).toBe(2);
  });

  it("never throws, whatever it is handed -- a handler that throws IS the defect", () => {
    expect(() => logPostgresConnectionError(undefined)).not.toThrow();
    expect(() => logPostgresConnectionError(null)).not.toThrow();
    expect(() => logPostgresConnectionError("a string throw")).not.toThrow();
    // This one is not hypothetical: the first version of the de-duplication
    // marked the error object with a symbol-keyed property, and this case
    // failed with `TypeError: Cannot add property Symbol(...), object is not
    // extensible` -- thrown from inside the 'error' handler, i.e. this
    // ticket's own uncaught exception moved one frame deeper. Hence the
    // WeakSet in src/db/client.ts.
    expect(() => logPostgresConnectionError(Object.freeze(new Error("frozen")))).not.toThrow();
    expect(() => logPostgresConnectionError(Object.seal(new Error("sealed")))).not.toThrow();
  });
});

describe("a server-side disconnect on a pooled connection (ticket 0f58abc)", () => {
  let proxy: KillableProxy;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    proxy = new KillableProxy();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Any pool a previous file left cached points at the real test host;
    // this suite needs getPool() to build a fresh one through the proxy.
    await closePool();
  });

  afterEach(async () => {
    // closePool() BEFORE the env is restored: the cached pool points at the
    // proxy, and a later file's getPool() must not inherit it.
    await closePool();
    // vi.unstubAllEnvs rather than hand-restoring: `delete process.env.X` is
    // what biome's noDelete rule objects to, and its suggested fix
    // (`process.env.X = undefined`) sets the literal STRING "undefined",
    // which readPostgresConfig would then happily pass to pg as a hostname.
    vi.unstubAllEnvs();
    await proxy.stop();
    warn.mockRestore();
  });

  it("CONTROL: with no 'error' listener the same disconnect really does reach the uncaught-exception path", async () => {
    // Proves the trigger. Every `toEqual([])` in the tests below is only
    // worth something if this one is not empty.
    const { host, port } = await proxy.start();
    const bare = new Pool({ ...readPostgresConfig(), host, port, max: 1 });
    const uncaught = recordUncaught();
    try {
      await bare.query("SELECT 1");
      expect(bare.idleCount).toBe(1);

      proxy.disconnect(0);

      expect(await waitUntil(() => uncaught.messages().length > 0)).toBe(true);
      expect(uncaught.messages()).toEqual(["Connection terminated unexpectedly"]);
    } finally {
      uncaught.restore();
      await endPool(bare);
    }
  }, 20_000);

  it("FIX: an IDLE pooled connection dying no longer reaches the uncaught-exception path", async () => {
    const { host, port } = await proxy.start();
    vi.stubEnv("POSTGRES_HOST", host);
    vi.stubEnv("POSTGRES_PORT", String(port));

    const uncaught = recordUncaught();
    try {
      const pool = getPool();
      await pool.query("SELECT 1");
      expect(pool.idleCount).toBe(1);

      proxy.disconnect(0);

      // Wait on a POSITIVE signal rather than on a sleep long enough to be
      // convincing -- and on EITHER outcome, the handler logging or the
      // uncaught path being entered, so that a regression fails on the
      // assertion below with the real error text instead of timing out here
      // with "expected false to be true".
      expect(
        await waitUntil(() => warn.mock.calls.length > 0 || uncaught.messages().length > 0),
      ).toBe(true);

      // THE ACCEPTANCE CRITERION. In production nothing would have been
      // holding this process up; see this file's header.
      expect(uncaught.messages()).toEqual([]);

      // Exactly one line, carrying what a reader needs and nothing a
      // reader must not have.
      expect(warn.mock.calls.length).toBe(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("[postgres] connection error");
      expect(line).toContain("Connection terminated unexpectedly");

      // pg-pool had already finished the remediation before it emitted:
      // the dead client is gone, not sitting in the idle set.
      expect(await waitUntil(() => pool.idleCount === 0 && pool.totalCount === 0)).toBe(true);

      // And the pool self-heals on the next caller, on a fresh connection
      // through the proxy, with no reconnection logic of our own.
      const result = await pool.query<{ one: number }>("SELECT 1 AS one");
      expect(result.rows[0]?.one).toBe(1);
      expect(proxy.pairs.length).toBe(2);
      expect(uncaught.messages()).toEqual([]);
    } finally {
      uncaught.restore();
    }
  }, 20_000);

  it("FIX: a CHECKED-OUT connection dying no longer reaches it either -- pool.connect() has no listener of its own", async () => {
    // pg-pool's `_acquireClient` removes `idleListener` before handing a
    // client to the caller, so for the whole life of a checkout the client
    // has zero error listeners and the POOL emits nothing at all. A
    // pool-level handler alone leaves this case crashing, which is the
    // likelier half of the headline failure: nine call sites here hold a
    // checked-out client across a BEGIN.
    const { host, port } = await proxy.start();
    vi.stubEnv("POSTGRES_HOST", host);
    vi.stubEnv("POSTGRES_PORT", String(port));

    const uncaught = recordUncaught();
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query("SELECT 1");

      proxy.disconnect(0);

      // Either outcome ends the wait -- see the IDLE test above.
      expect(
        await waitUntil(() => warn.mock.calls.length > 0 || uncaught.messages().length > 0),
      ).toBe(true);
      expect(uncaught.messages()).toEqual([]);
      expect(String(warn.mock.calls[0]?.[0])).toContain("Connection terminated unexpectedly");

      // The caller is not silenced by the handler: its next query still
      // fails on its own terms.
      await expect(client.query("SELECT 1")).rejects.toThrow();
    } finally {
      uncaught.restore();
      client.release(new Error("Connection terminated"));
    }
  }, 20_000);

  it("FIX: a real server-side restart (pg_terminate_backend) logs its SQLSTATE instead of killing the process", async () => {
    // The shape an actual Postgres restart or failover has, rather than a
    // simulated socket death: the server says goodbye with a FATAL 57P01 on
    // an idle connection. No proxy needed -- this is the real server doing
    // the real thing. It is also the case that makes the fdeb402 field
    // shape load-bearing: `.name` here is the literal string "error", so
    // without `code` the log line could not name what happened.
    const uncaught = recordUncaught();
    const killer = new Pool({ ...readPostgresConfig(), max: 1 });
    killer.on("error", () => {});
    try {
      const pool = getPool();
      const warmed = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const pid = warmed.rows[0]?.pid;
      expect(typeof pid).toBe("number");
      expect(pool.idleCount).toBe(1);

      await killer.query("SELECT pg_terminate_backend($1)", [pid]);

      // Either outcome ends the wait -- see the IDLE test above.
      expect(
        await waitUntil(() => warn.mock.calls.length > 0 || uncaught.messages().length > 0),
      ).toBe(true);
      expect(uncaught.messages()).toEqual([]);

      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain('"code":"57P01"');
      expect(line).toContain('"severity":"FATAL"');
      expect(line).toContain('"errorName":"error"');

      expect(await waitUntil(() => pool.idleCount === 0 && pool.totalCount === 0)).toBe(true);
      const after = await pool.query<{ one: number }>("SELECT 1 AS one");
      expect(after.rows[0]?.one).toBe(1);
      expect(uncaught.messages()).toEqual([]);
    } finally {
      uncaught.restore();
      await endPool(killer);
    }
  }, 20_000);

  it("closePool() needs no detach: each pool carries exactly one of each listener, however many cycles", async () => {
    // The listeners live on the Pool and on clients the Pool owns, so they
    // are collected with it; nothing accumulates, and no
    // MaxListenersExceededWarning is possible however many times the suite
    // opens and closes a pool. Detaching would instead reopen the defect
    // for the length of an asynchronous pool.end().
    for (let i = 0; i < 3; i += 1) {
      const pool = getPool();
      expect(pool.listenerCount("error")).toBe(1);
      expect(pool.listenerCount("connect")).toBe(1);
      await pool.query("SELECT 1");
      await closePool();
    }
    const fresh = getPool();
    expect(fresh.listenerCount("error")).toBe(1);
    expect(fresh.listenerCount("connect")).toBe(1);
  }, 20_000);
});
