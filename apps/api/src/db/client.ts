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
// test that builds the app -- require a configured Postgres regardless of
// whether the route under test ever queries it.
//
// CORRECTED, ticket 1cf0a21: this used to name test/health.test.ts
// specifically as "a route that touches no database at all" that "ended up
// unable to run with POSTGRES_* unset". GET /health now runs a bounded
// reachability probe through this very module (src/health/db-check.ts), so
// that is no longer true of it -- with POSTGRES_* unset, the route still
// builds and answers (503, "degraded"), but test/health.test.ts's own
// 200-expecting assertions now need a reachable database, same as any
// other route that actually queries one. The lazy-construction rationale
// above is unaffected and is in fact why that probe can work at all: it is
// what lets probeHealthDatabase take a getPool GETTER and catch the throw
// instead of crashing at import time.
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
 * connection-parameter reader. `POSTGRES_CONNECT_TIMEOUT_MS` below is kept
 * out of `readPostgresConfig()` for the identical reason -- node-pg-migrate
 * also has to be able to hold a connection open for as long as a migration
 * needs, not just a statement.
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
 * CLIENT-SIDE bound on `pool.connect()` itself -- ticket 6d90e79, the
 * residual `e48ef3d`'s own fable review named and its implementer got
 * wrong. Neither constant above touches this path: `query_timeout` arms its
 * timer when a QUERY is dispatched on an already-open connection (pg/lib/
 * client.js), and `pool.connect()` -- the 11 call sites in this codebase
 * that check a client out to run a transaction (10 direct
 * `getPool().connect()` calls plus `readUsageGroupsReadOnly`'s
 * `pool.connect()` in src/integrations/anthropic/usage-report.ts, which
 * takes the pool as a parameter but is always called with `getPool()`),
 * plus every `pool.query()` call internally -- can hang long before any
 * query exists to time. Left
 * unset, that hang is bounded by nothing this codebase chooses: a `connect()`
 * to an address that silently drops the SYN (the exact dark-socket shape
 * `e48ef3d` is about, just one hop earlier) waits out the OS's own TCP
 * connect timeout, roughly 127s on Linux defaults
 * (`net.ipv4.tcp_syn_retries`). `isConnectionFailure` and the staleness guard
 * both assume a bounded failure to recover from; this is what bounds it.
 *
 * `connectionTimeoutMillis` is pg's one knob for this, and pg-pool spends it
 * on TWO distinct things, confirmed by reading pg-pool's own `connect()`
 * (pg-pool/index.js) and pg's `Client#_connect` (pg/lib/client.js) rather
 * than assumed from the option's name:
 *
 *   1. CONNECTING a brand-new client -- `newClient()`'s timer, armed around
 *      the whole sequence from `con.connect()` through TLS negotiation and
 *      the auth handshake, cleared only on `_handleReadyForQuery`. This is
 *      the case the ticket names: a dark socket here means `pool.connect()`
 *      would otherwise ride the OS SYN timeout.
 *   2. WAITING FOR A FREE CLIENT when the pool is already at `max` and every
 *      client is checked out -- pg-pool's `connect()` arms the SAME option
 *      as a second, independent timer on the queued waiter, rejecting with
 *      "timeout exceeded when trying to connect" if no client frees up in
 *      time. Pool `max` is never configured here (pg's own default, 10), so
 *      this is live in production the first time ten callers are ever
 *      concurrently checked out.
 *
 *   One option, two different things it is bounding, and no way to set them
 *   separately -- so the value has to work for both at once.
 *
 * THE FIGURE: `POSTGRES_STATEMENT_TIMEOUT_MS + 5_000` (40s), not 30s by
 * analogy to `POSTGRES_QUERY_TIMEOUT_MS`:
 *
 *   - Case 1 (connecting). Docker-compose puts this process and Postgres on
 *     one bridge network today, and this app's production target is the
 *     same kind of same-region private network, not a cross-continent one
 *     -- see migrations/1797000000000_create-applybot-jobs.ts ("a
 *     friends-scale app on a cheap Railway deploy") and
 *     src/applybot/worker.ts ("a one-worker deployment (which is what
 *     friends-scale on Railway is)"); `grep -i railway docker-compose.yml`
 *     itself returns nothing, so cite the code that actually says this, not
 *     that file. A real TCP+TLS+auth handshake in either topology is a
 *     sub-second operation, not a multi-second one. 40s is generous for
 *     that case by roughly two orders of magnitude, which is fine: the
 *     acceptance bar is "does not ride the ~127s OS default", not "fails
 *     fast", and 40s clears that by better than 3x.
 *   - Case 2 (queued behind a full pool). This is the binding constraint.
 *
 *     CORRECTED (opus review, ticket 6d90e79): an earlier version of this
 *     paragraph argued that no legitimately busy client can hold a slot
 *     past `POSTGRES_STATEMENT_TIMEOUT_MS` (35s), on the theory that 35s
 *     is the point at which the SERVER gives up on any one statement. That
 *     bounds a STATEMENT, not a CHECKOUT, and this file already said so
 *     384 lines below without this paragraph noticing it: the
 *     `attachPostgresErrorLogging` doc below states that call sites in
 *     this codebase hold a checked-out client across a `BEGIN` -- a checkout
 *     spanning a `BEGIN` is a multi-statement TRANSACTION, and
 *     `POSTGRES_STATEMENT_TIMEOUT_MS` re-arms fresh on EACH statement
 *     inside it (`src/applications/delete.ts` and
 *     `src/email/import/store.ts`'s `approveEmailImportCandidate` path run
 *     roughly 5 and 11+ statements per checkout, respectively). So the
 *     real ceiling on how long a slot can be LEGITIMATELY occupied is
 *     (statements in the transaction) x ~30s -- on the order of 150s for a
 *     five-statement transaction -- not 35s.
 *
 *     Concretely: ten concurrent `deleteApplication` /
 *     `approveEmailImportCandidate` calls, each waiting ~25s on
 *     `SELECT ... FOR UPDATE` behind scripts/reset-user.ts's whole-account
 *     transaction (ticket 0539b7f) and ~10s more across the remaining
 *     UPDATE/DELETE/COMMIT statements, stay inside every per-statement
 *     bound in this file, time out nothing, and leave no client unhealthy
 *     -- while legitimately occupying all 10 pool slots for well past 40s.
 *     The 11th caller is rejected with "timeout exceeded when trying to
 *     connect" even though nothing is actually wrong. **40s does not
 *     guarantee a legitimately busy pool is never failed.**
 *
 *     The argument that survives is narrower, and is the real one: bounded
 *     versus unbounded. Unset (as on `main` today), pg-pool pushes the
 *     11th waiter onto its internal `_pendingQueue` with NO timer at all
 *     (pg-pool/index.js) -- an unbounded wait, because the OS's ~127s SYN
 *     retry ceiling only applies to case 1 (opening a fresh socket), not
 *     to a waiter already queued behind an open pool. 40s trades "can wait
 *     forever behind genuine ten-way saturation, indistinguishable from a
 *     hang" for "fails clearly, with a typed error, after 40s of it" --
 *     which this codebase can detect and alert on. A tighter number (5s or
 *     10s, amply generous for case 1 alone) would not eliminate that false
 *     positive; it would only lower the contention level it takes to
 *     trigger one, under exactly the kind of contention this file already
 *     treats as expected (the account-reset and test-suite
 *     `TRUNCATE ... CASCADE` lock waits named above).
 *
 *     The 5s added on top of `POSTGRES_STATEMENT_TIMEOUT_MS` is reused from
 *     that constant's own 5s margin over `POSTGRES_QUERY_TIMEOUT_MS` -- a
 *     round number kept in the same family, not a margin proven sufficient
 *     for any specific release path. In particular, it is NOT because
 *     "the losing client's ROLLBACK has time to complete": ROLLBACK is
 *     itself a query, armed with its own fresh `POSTGRES_QUERY_TIMEOUT_MS`
 *     timer, so this margin does not bound it. Where a call site guards on
 *     `isConnectionFailure`, a client whose own `query_timeout` just fired
 *     skips ROLLBACK entirely -- "Query read timeout" is treated as a
 *     connection failure and the client is destroyed rather than rolled
 *     back. But that is NOT universal, and the exception cuts this
 *     paragraph's own way: `src/applybot/jobs.ts`'s
 *     `pauseApplyJobForQuestions` (checkout at :966) rolls back from a
 *     bare `catch` with no such guard, so there a post-`query_timeout`
 *     ROLLBACK really does run, with a fresh timer of its own. Either way
 *     this margin bounds none of it, and should not be read as proving
 *     that it does. (Found by the opus re-review of 6d90e79, which also
 *     noted that the unguarded site recycles a timed-out client to the
 *     idle set -- a possible residual of ticket 32b0e78, pre-existing and
 *     out of scope here.)
 *
 * The trade this makes explicit: a genuinely dead connect (case 1) now
 * waits up to 40s instead of up to 127s. A genuinely saturated pool
 * (case 2) is NOT guaranteed to avoid failing a legitimately busy 11th
 * caller -- real ten-way contention that stays inside every other bound in
 * this file can still do it -- but when it does, it fails with a typed,
 * visible error at a known bound instead of hanging indefinitely, which is
 * what `main` does today. That is the trade actually being accepted.
 */
export const POSTGRES_CONNECT_TIMEOUT_MS = POSTGRES_STATEMENT_TIMEOUT_MS + 5_000;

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
 * WHY THIS IS SAFE TO LEAVE NARROW (the real reason, not reconnect cost --
 * fable review, 2026-12-24): pg-pool's `_release` destroys the client
 * whenever `!client._queryable`, as an OR alongside the `err` this function
 * decides -- that check fires independently of what gets passed here. And
 * pg sets `_queryable = false` itself on any genuine socket failure
 * (`_handleErrorEvent`, in pg/lib/client.js, triggered by the socket's own
 * 'error' event or an unexpected 'end'/close with queries outstanding). So
 * every connection that is ACTUALLY dead at the network layer gets
 * destroyed regardless of what this function answers -- that machinery
 * does not need our help. What it cannot see is a connection that is
 * LOGICALLY unusable -- its last query's response permanently lost --
 * while `_queryable` still reads true, because nothing socket-level ever
 * happened. That is this function's entire job, and as far as this
 * codebase's own `query_timeout` is concerned, it is ALSO the only case:
 * `query_timeout`'s timer (pg/lib/client.js) is a pure client-local
 * `setTimeout` that rejects the caller's promise and touches nothing else
 * -- not the socket, not `_queryable`. That is the residue this allowlist
 * exists to cover:
 *
 *  - "Query read timeout" is the literal message that timer produces -- the
 *    exact defect this ticket names, and the case described above: no
 *    server response arrives at all, this client's read state for that
 *    statement is left permanently unresolved, and `_queryable` never
 *    learns anything is wrong. The next query on this same client risks
 *    reading that stale response instead of its own.
 *  - "Connection terminated" / "Connection terminated unexpectedly" and
 *    Node's own network error codes (ECONNRESET, EPIPE, ETIMEDOUT,
 *    ECONNREFUSED, EHOSTUNREACH, ENOTFOUND) are included for completeness
 *    and defense in depth, not because this function is their only
 *    safeguard -- each already implies the `_handleErrorEvent` path above
 *    ran, so `_queryable` is already false and pg-pool would destroy the
 *    client even if this returned `false`.
 *
 * `instanceof DatabaseError` (from "pg", re-exported from pg-protocol) is
 * NOT, by itself, proof the connection is fine -- measured 2026-12-24:
 * `pg_terminate_backend` delivers a FATAL `57P01`, which IS a
 * `DatabaseError`, a moment before the connection actually dies. This
 * function correctly answers `false` for it (a parsed server response, not
 * a client-local timeout), and the client is still destroyed correctly --
 * but by the `!_queryable` path above, once the socket's subsequent 'end'
 * fires, not by anything decided here. The claim that holds is narrower:
 * a `DatabaseError` proves the round trip for THAT STATEMENT completed, not
 * that the session remains usable afterward. Ordinary business errors
 * (23505 unique violations, check constraints, syntax errors) are the case
 * this still protects: a connection that keeps right on being fine.
 *
 * Anything else -- including an error this allowlist does not recognize --
 * takes the "connection is fine" default. That is the deliberately
 * conservative side to be wrong on: an unrecognized error leaves a client
 * recycled that maybe should not have been (bounded by `idleTimeoutMillis`,
 * the same self-heal `e48ef3d` already relies on), where the alternative
 * (destroy-by-default) would pay a reconnect for every ordinary business
 * error this codebase throws from inside a transaction.
 *
 * CORRECTION, ticket 0f58abc. This paragraph used to end "modulo ticket
 * 0f58abc -- getPool() attaches no pool-level 'error' listener, so that
 * self-heal runs through a listener this file does not yet guard". The
 * listener now exists (see getPool below), but the caveat was also not
 * quite right about the mechanism, and the corrected version is worth
 * keeping rather than just deleting:
 *
 *   - The `idleTimeoutMillis` expiry itself emits NOTHING. It is a plain
 *     `setTimeout` armed in pg-pool's `_release` that calls `_remove(client)`
 *     directly (pg-pool/index.js); `_remove` ends the client and emits
 *     `'remove'`, never `'error'`. So the timer was never routed through
 *     the missing listener and was never, on its own, the thing 0f58abc
 *     broke.
 *   - What 0f58abc actually broke is the window BEFORE that timer fires.
 *     An error arriving on a client while it sits idle goes to pg-pool's
 *     `makeIdleListener`, which ends in `pool.emit('error', err, client)` --
 *     and with no listener, Node throws out of a socket callback. Measured
 *     2026-12-24: the process died with an uncaught `Error: Connection
 *     terminated unexpectedly`. The self-heal did not fail; the process
 *     holding it stopped existing, which is strictly worse.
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
 * Error objects `logPostgresConnectionError` has already logged.
 *
 * ON THE IDLE PATH one dead connection reaches us through TWO emitters
 * carrying the SAME error object: pg-pool's `makeIdleListener` re-emits the
 * client's error on the pool (`pool.emit('error', err, client)`), and this
 * file additionally listens on the client itself (see
 * `attachPostgresErrorLogging`). Both must have a listener -- an unlistened
 * `'error'` on either one is the defect -- but only one of them should
 * produce a line, because the LINE COUNT is most of this log's operational
 * value: one Postgres bounce of an idle connection should read as one
 * event, not as a number you have to halve first.
 *
 * WHAT THIS DOES NOT PROMISE, and an earlier version of this comment
 * over-claimed it as "exactly once per connection death" (fable review,
 * 2026-12-24): de-duplication is per ERROR OBJECT, and one dying connection
 * does not always produce only one. Measured on a CHECKED-OUT client hit by
 * `pg_terminate_backend`: two distinct error objects arrive -- the FATAL
 * `57P01` `DatabaseError` the server sends before it goes, and then
 * `Error: Connection terminated unexpectedly` from the socket closing
 * behind it, because `_ending` is false on a client nobody asked to end.
 * That path logs TWO lines, and should: they are two different facts
 * ("the server dismissed us" and "the socket then went") and suppressing
 * the second would mean guessing which errors belong to the same death.
 * The promise is narrower and still worth having: no line is ever a
 * DUPLICATE of another.
 *
 * A WeakSet rather than a marker property on the error, which is what the
 * first version of this did and what its own test caught: a symbol-keyed
 * flag is invisible to `JSON.stringify`, but assigning ANY property to a
 * frozen or sealed error throws `TypeError: ... object is not extensible`
 * -- thrown from inside the `'error'` handler, which is an uncaught
 * exception out of a socket callback. That is this ticket's defect,
 * reintroduced one frame further in. A WeakSet touches nothing it is
 * handed, cannot throw, and keeps no error alive.
 *
 * (A frozen error would in fact never reach the idle path: pg-pool's own
 * `makeIdleListener` does `err.client = client` as its first statement, so
 * it would throw there first. That does not make the WeakSet optional --
 * the checked-out path reaches this handler directly from pg's
 * `_handleErrorEvent` with pg-pool nowhere in the way -- it just means the
 * property-assignment hazard on that path was ours second, not ours
 * alone.)
 */
const loggedPostgresErrors = new WeakSet<object>();

/**
 * The fields worth logging about a Postgres error nobody necessarily
 * awaited, and -- just as deliberately -- the fields that must not be.
 *
 * SHAPE copied from `failure()` in src/email/import/routes.ts (ticket
 * fdeb402), for the reason named there: a pg `DatabaseError`'s `.name` is
 * the literal string `"error"`, so `errorName` alone cannot distinguish a
 * deadlock from a constraint violation from an administrator shutdown.
 * Confirmed here by measurement rather than inherited on trust -- a
 * `pg_terminate_backend` against an idle pooled connection arrives as
 * `{ errorName: "error", code: "57P01", severity: "FATAL" }`.
 *
 * `message` is included ONLY for a non-`DatabaseError`, and that asymmetry
 * is the point:
 *
 *   - A `DatabaseError`'s message is rendered by the server and can embed
 *     the offending VALUE (`invalid input syntax for type uuid: "..."`),
 *     which on this project can be mail content. Same reasoning that keeps
 *     `err.detail` out of fdeb402's log line, and `detail` is excluded here
 *     for exactly that reason too. `code` + `severity` + `constraint` are
 *     Postgres' own fixed vocabulary and say everything a reader needs.
 *   - A non-`DatabaseError` reaching this path carries NO code at all in
 *     the commonest case. Measured 2026-12-24: destroying a pooled
 *     connection's socket produces `Error: Connection terminated
 *     unexpectedly` with `code === undefined`, because pg builds that error
 *     itself from the socket's `end`/`close` rather than from a Node errno.
 *     Dropping its message would leave `{ errorName: "Error" }` and nothing
 *     else -- the exact undiagnosable log line fdeb402 was about. These
 *     messages are fixed strings from pg's or Node's own source
 *     ("Connection terminated unexpectedly", "read ECONNRESET"), never
 *     server-rendered content.
 */
export function describePostgresError(err: unknown): {
  errorName: string;
  code: string | undefined;
  constraint: string | undefined;
  severity: string | undefined;
  message: string | undefined;
} {
  if (err instanceof DatabaseError) {
    return {
      errorName: err.name,
      code: err.code,
      constraint: err.constraint,
      severity: err.severity,
      message: undefined,
    };
  }
  if (err instanceof Error) {
    return {
      errorName: err.name,
      code: (err as NodeJS.ErrnoException).code,
      constraint: undefined,
      severity: undefined,
      message: err.message,
    };
  }
  return {
    errorName: typeof err,
    code: undefined,
    constraint: undefined,
    severity: undefined,
    message: undefined,
  };
}

/**
 * Logs a Postgres connection error that arrived on an emitter rather than
 * on a caller's promise. Never throws, never rethrows, and does nothing
 * else (ticket 0f58abc).
 *
 * WHY INERT-BUT-LOGGING IS THE WHOLE JOB, and not a shrug. By the time this
 * runs, every remedy has already been applied by pg-pool, reading its
 * source rather than guessing: `makeIdleListener` detaches itself, attaches
 * a swallowing listener so the same dying client cannot emit again, and
 * calls `pool._remove(client)` -- which ends the client and drops it from
 * `_clients` and `_idle` -- all BEFORE it emits on the pool. Measured
 * afterwards on a pool whose only connection had just been destroyed:
 * `idleCount` 0, `totalCount` 0, and the next query opened a fresh
 * connection and succeeded. There is nothing left for a handler to clean
 * up, and the one thing it could usefully add -- reconnecting -- is both
 * out of this ticket's scope and the wrong reflex: the pool already
 * reconnects lazily on the next caller, whereas reconnecting eagerly from
 * here would mean every instance hammering a database that is still coming
 * back up.
 *
 * The hazard of a silent handler is therefore not that something goes
 * unfixed; it is that the only evidence your database is flapping
 * disappears. That is answered by logging at a level someone actually sees,
 * with a stable message string worth grepping and counting, and never the
 * same error object twice (see `loggedPostgresErrors` above for what that
 * does and does not promise -- a checked-out client dying legitimately
 * produces two lines).
 *
 * WHY `warn` AND NOT `error`. An idle connection dying is the NORMAL way a
 * server-side disconnect surfaces: a restart, a failover, a proxy or cloud
 * provider reaping an idle TCP session. None of those failed a request --
 * an idle client has no caller by definition -- and none of them needs
 * anyone woken. At `error` every routine maintenance window on Railway
 * would read like an outage, which is how a real signal gets trained away.
 * At `warn` a single line is visible and ignorable while a burst of them is
 * the thing worth alarming on, which is the distinction the ticket asked to
 * have drawn.
 *
 * WHY `console.warn` AND NOT THE FASTIFY LOGGER. `getPool()` takes no
 * arguments and is reached from routes, the ApplyBot worker, the search
 * scheduler and six of the 21 `scripts/*.ts` entry points -- three naming
 * `getPool()` themselves (`ai-spend`, `backfill-thread-ids`, `reset-user`)
 * and three more reaching the same pool through src/ and then calling
 * `closePool()` (`applybot-enqueue`, `applybot-worker`, `import-tracker`).
 * None of them builds a Fastify instance. (An earlier version of this
 * sentence said "nine `scripts/*.ts` entry points", which was this file's
 * OTHER measurement -- the nine `pool.connect()` call sites in src/ --
 * written into the wrong claim; corrected by the fable review, 2026-12-24.)
 * The pool is also constructed lazily on first use, which can be before or
 * after `buildApp()`. Routing this to `app.log` would need a settable
 * module-level logger whose correctness depends on being set before the
 * first query -- a new way to silently lose the line. `console.warn`
 * reaches stdout from every one of those entry points with no wiring, and
 * src/search/nearbyCities.ts already uses it for operator-visible warnings
 * from non-route code.
 */
export function logPostgresConnectionError(err: unknown): void {
  if (typeof err === "object" && err !== null) {
    if (loggedPostgresErrors.has(err)) {
      return;
    }
    loggedPostgresErrors.add(err);
  }
  const described = describePostgresError(err);
  console.warn(`[postgres] connection error: ${JSON.stringify(described)}`);
}

/**
 * Gives `pool` the two `'error'` listeners it needs so that a Postgres
 * restart cannot take this process down (ticket 0f58abc).
 *
 * BOTH are required, and this was measured rather than reasoned -- each
 * covers a window the other does not. With neither, all three probes below
 * killed the process with an uncaught exception.
 *
 *   1. `pool.on('error')` -- the IDLE client. pg-pool's `makeIdleListener`
 *      ends in `pool.emit('error', err, client)`, and in Node an `'error'`
 *      event with no listener throws. This is the case the ticket names,
 *      and it covers two distinct triggers: a destroyed socket (`Error:
 *      Connection terminated unexpectedly`, no code) and a server-side
 *      `pg_terminate_backend`, which is what a restart looks like (a
 *      `DatabaseError`, `57P01`, severity `FATAL`). It also covers the
 *      brief window inside `newClient` between `client.connect()`
 *      succeeding and `_acquireClient` handing the client out, where
 *      `idleListener` is the client's only error listener.
 *
 *   2. `pool.on('connect')` -> `client.on('error')` -- the CHECKED-OUT
 *      client, which (1) does NOT cover and which this ticket's scope did
 *      not anticipate. pg-pool's `_acquireClient` does
 *      `client.removeListener('error', idleListener)` before handing the
 *      client to the caller, so for the whole life of a `pool.connect()`
 *      checkout the client has ZERO error listeners -- measured directly as
 *      `client.listenerCount('error') === 0`. A socket death there reaches
 *      pg's `_handleErrorEvent`, which rejects the in-flight query AND
 *      THEN does `this.emit('error', err)` on the client, so the caller
 *      gets its rejection and the process dies anyway. Attaching to the
 *      pool is not enough: the pool emits nothing in this case. This
 *      matters because it is the likelier half of the headline failure --
 *      nine call sites in this codebase hold a checked-out client across a
 *      `BEGIN`, and a database bouncing mid-transaction is at least as
 *      common as one bouncing while every connection happens to be idle.
 *
 *      `'connect'` fires exactly once per client, only for a genuinely new
 *      one (`_acquireClient`'s `if (isNew)`), and pg-pool only ever removes
 *      its OWN `idleListener` by reference -- so this listener is attached
 *      once and survives every subsequent checkout and release. It does not
 *      displace anything: pg-pool's own `pool.query()` wrapper adds its
 *      `client.once('error', onError)` alongside, and both still run.
 *
 * Deliberately NOT detached by `closePool()`. The listeners live on the
 * Pool and on clients the Pool owns, so they become collectable with it the
 * moment `closePool()` nulls the cache -- there is no accumulation to
 * undo, and exactly one of each is ever attached per pool, so no
 * `MaxListenersExceededWarning` however many times the suite opens and
 * closes a pool. Detaching would be actively wrong: `pool.end()` is
 * asynchronous and ends each client in turn, and an error arriving during
 * that teardown would then be unlistened again -- the defect reopened in a
 * narrow window, which is the worst shape for it.
 */
export function attachPostgresErrorLogging(pool: Pool): void {
  pool.on("error", logPostgresConnectionError);
  pool.on("connect", (client) => {
    client.on("error", logPostgresConnectionError);
  });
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
    const pool = new Pool({
      ...readPostgresConfig(),
      query_timeout: POSTGRES_QUERY_TIMEOUT_MS,
      statement_timeout: POSTGRES_STATEMENT_TIMEOUT_MS,
      connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS,
    });
    attachPostgresErrorLogging(pool);
    // Assigned last: a half-wired pool must never reach the cache, because
    // nothing would ever wire it afterwards.
    cachedPool = pool;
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
