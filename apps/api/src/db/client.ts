import { DatabaseError, Pool } from "pg";
import { readPostgresConfig } from "./config.js";

// Single pool for the whole process, matching apps/api's other
// singleton-ish setup (buildApp() is the only Fastify instance per
// process). Query functions in ./queries.ts all go through this pool.
//
// Constructed on FIRST USE, not at module load. readPostgresConfig()
// deliberately throws when POSTGRES_USER/PASSWORD/DB are missing, so
// building the pool eagerly here would make merely *importing* this module
// -- and therefore ./queries.ts, and therefore ../app.ts, and therefore any
// test that builds the app -- require a configured Postgres. That is how
// test/health.test.ts (a route that touches no database at all) ended up
// unable to run with POSTGRES_* unset.
//
// Same discipline as the email provider (src/email/sender.ts): a missing
// piece of configuration should fail when something actually needs it, with
// a message naming the variable, not at import time for everything.
let cachedPool: Pool | null = null;

/**
 * CLIENT-SIDE read deadline for every query on this pool (ticket e48ef3d).
 *
 * `pg` implements `query_timeout` as a `setTimeout` inside THIS process
 * (pg/lib/client.js: it arms the timer when the query is dispatched and
 * clears it in the query's own callback). That is the entire reason it is
 * the primary bound here rather than `statement_timeout`:
 *
 *   - `statement_timeout` is enforced by the POSTGRES SERVER. The server
 *     cancels the statement and sends back a 57014 error -- over the same
 *     socket. If that socket is half-open (a silently dead peer: no FIN, no
 *     RST, which is what e48ef3d is about), the cancellation is real and the
 *     client never hears about it. The awaited promise still never settles.
 *     `statement_timeout` therefore does NOT fix the reported defect.
 *   - `query_timeout` needs nothing from the network. The timer fires, the
 *     query's callback is invoked with `Error: Query read timeout`, and
 *     `pool.query`'s own wrapper calls `client.release(err)` with a truthy
 *     error -- which makes pg-pool `_remove()` the client rather than
 *     returning it to the idle set, so the suspect connection is torn down
 *     and replaced instead of poisoning the next caller.
 *
 * 30s. Nothing in this codebase has a legitimately slow STATEMENT: every
 * query is scoped to one user over tables documented as holding "tens to low
 * hundreds" of rows per user (see listApplicationsWithCurrentStatus in
 * ./queries.ts). The statements whose duration is NOT set by their own work
 * are the lock WAITS -- `SELECT ... FOR UPDATE` in src/applications/delete.ts
 * and src/email/import/store.ts, which are deliberately written to wait
 * behind scripts/reset-user.ts's whole-account transaction (ticket 0539b7f),
 * and the test suite's `TRUNCATE ... CASCADE`, which waits for ACCESS
 * EXCLUSIVE behind any worker child process a test spawned. 30s clears both
 * by orders of magnitude at friends scale, and is looser than vitest's own
 * 5s default per-test timeout, so it cannot be the thing that turns a slow
 * test run into a red one.
 *
 * NOT set in ./config.ts's readPostgresConfig(), deliberately: that function
 * is also what scripts/migrate.ts and every migrate-*.test.ts hand to
 * node-pg-migrate as its `databaseUrl`. A migration is the one place a
 * single statement legitimately CAN run long -- DDL on a real table, or a
 * backfill inside `singleTransaction: true` -- and bounding it from here
 * would be a timeout the migration author never asked for and cannot see.
 * This bound belongs to the long-lived application pool, not to the shared
 * connection-parameter reader.
 */
export const POSTGRES_QUERY_TIMEOUT_MS = 30_000;

/**
 * SERVER-SIDE backstop, sent in the startup packet (pg/lib/client.js's
 * getStartupConf). Deliberately LOOSER than POSTGRES_QUERY_TIMEOUT_MS so the
 * client-side timer is always the one that fires whenever the server is
 * actually reachable -- which keeps the failure a single, well-understood
 * `Query read timeout` instead of a race between two mechanisms with
 * different error shapes.
 *
 * It earns its place in exactly the case the client-side timer cannot
 * handle, and the mechanism is NOT what an earlier draft of this comment
 * said (corrected by e48ef3d's fable review against pg 8.23.1's source):
 * `Client.end()` with an active query calls `stream.destroy()` and sends no
 * `Terminate` at all. The real case is a REACHABLE server -- a backend
 * blocked on a lock wait does not notice the client's FIN until it next
 * writes, so without this bound it would go on holding that wait, and inside
 * a transaction its locks, until TCP keepalive eventually reaped the
 * connection -- hours, on OS defaults. With it, the server gives up 5s after
 * the client already did.
 *
 * Note which half does which job: on a DARK socket only `query_timeout` can
 * help, because `statement_timeout` is a GUC in the startup packet with no
 * client-side component and its 57014 would have to cross the dead socket to
 * reach us. Neither bound subsumes the other.
 */
export const POSTGRES_STATEMENT_TIMEOUT_MS = POSTGRES_QUERY_TIMEOUT_MS + 5_000;

/**
 * Whether `err` means the pooled connection itself can no longer be trusted
 * and must be destroyed rather than returned to the idle set (ticket
 * 32b0e78, the residual `e48ef3d` named: `pool.query` already does this for
 * every caller that goes through it -- pg-pool's own `query()` wrapper calls
 * `client.release(err)` unconditionally on ANY query error (pg-pool/
 * index.js's `query()`), which is also why `getPool().query(...)` call sites
 * elsewhere in this file needed no change. The nine `pool.connect()` sites
 * do their own `client.release()` in a `finally` and have to make this call
 * themselves.
 *
 * THE RULE, AND WHY IT IS NARROWER THAN WHAT `pool.query` DOES: `release(err)`
 * destroys the connection and costs the next caller a reconnect, so it must
 * be reserved for errors that mean the SOCKET OR SESSION is suspect, not
 * errors that mean the STATEMENT was bad. `pool.query`'s blanket behavior
 * throws away a perfectly good connection on an ordinary unique-constraint
 * violation; that is tolerable there only because nothing calls
 * `pool.query` in a hot path sensitive to reconnect cost. The `connect()`
 * sites here are exactly the hot, transactional paths (every mutating
 * request handler), so this function is deliberately an ALLOWLIST of known
 * connection-level failures rather than "destroy unless proven safe":
 *
 *  - `instanceof DatabaseError` (from "pg", re-exported from pg-protocol) is
 *    the proof the connection is FINE: it is only ever constructed from a
 *    parsed server response (pg/lib/connection.js's handling of an
 *    ErrorResponse message), so receiving one means the round trip
 *    completed -- the statement reached the server, the server replied, and
 *    this socket carried that reply. A unique violation (23505), a check
 *    constraint, a serialization failure, a syntax error, even the
 *    57014/57P0x cancellation classes: all of these PROVE the wire is
 *    healthy. Destroying the client on one of these would be pure waste.
 *  - "Query read timeout" is the literal message pg's `query_timeout` timer
 *    produces (pg/lib/client.js) -- the exact defect this ticket names. It
 *    fires locally, in this process, with no server response at all: the
 *    client's read state for that statement is left permanently
 *    unresolved, so the next query on this same client risks reading that
 *    stale response instead of its own. This is a client-local `Error`, not
 *    a `DatabaseError` -- it never reached the server round trip above.
 *  - "Connection terminated" / "Connection terminated unexpectedly" is pg's
 *    own wording (pg/lib/client.js's `_errorAllQueries`) for the socket's
 *    close/end firing with queries outstanding -- the connection is simply
 *    gone.
 *  - Node's own network error codes (ECONNRESET, EPIPE, ETIMEDOUT,
 *    ECONNREFUSED, EHOSTUNREACH, ENOTFOUND) on a thrown/rejected error mean
 *    the stream itself failed, independent of pg's own wrapping.
 *
 * Anything else -- including an error this allowlist does not recognize --
 * takes the "connection is fine" default. That is the deliberately
 * conservative side to be wrong on: an unrecognized error leaves a client
 * recycled that maybe should not have been (bounded by `idleTimeoutMillis`,
 * same self-heal `e48ef3d` already relies on), where the alternative
 * (destroy-by-default) would pay a reconnect for every ordinary business
 * error this codebase throws from inside a transaction.
 */
export function isConnectionFailure(err: unknown): err is Error {
  if (err instanceof DatabaseError) {
    return false;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  if (err.message === "Query read timeout" || err.message.startsWith("Connection terminated")) {
    return true;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENOTFOUND"
  );
}

/**
 * The process-wide connection pool, created on the first call.
 *
 * Call this at query time rather than caching the result in a module-level
 * `const` in production code -- a top-level `const pool = getPool()`
 * reintroduces exactly the import-time requirement this exists to remove.
 * (Test files that genuinely cannot run without Postgres may do so; they
 * fail on the connection either way.)
 */
export function getPool(): Pool {
  if (cachedPool === null) {
    cachedPool = new Pool({
      ...readPostgresConfig(),
      query_timeout: POSTGRES_QUERY_TIMEOUT_MS,
      statement_timeout: POSTGRES_STATEMENT_TIMEOUT_MS,
    });
  }
  return cachedPool;
}

/**
 * Closes the pool's connections. Call from test teardown so vitest can exit
 * cleanly. A no-op when nothing ever opened a pool, and it clears the cache
 * so a later getPool() builds a fresh, usable one instead of handing back an
 * ended pool.
 */
export async function closePool(): Promise<void> {
  if (cachedPool === null) {
    return;
  }
  const pool = cachedPool;
  cachedPool = null;
  await pool.end();
}
