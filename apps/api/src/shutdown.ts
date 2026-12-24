import type { FastifyInstance } from "fastify";

/**
 * Graceful-shutdown sequencing for SIGTERM/SIGINT (ticket 30b99c9).
 *
 * Found during opus review of ecb327a: app.close() -- and therefore every
 * onClose drain hook it runs (resume analysis draining in src/resumes/
 * analysis.ts, search-run and scoring draining in src/search/scheduler.ts)
 * -- was only ever invoked explicitly by tests. src/server.ts had no
 * signal handler at all, so on a real deploy/restart Node received
 * SIGTERM and exited immediately, meaning none of those drains, and
 * closePool() below, ever actually ran in production.
 *
 * SIGKILL BUDGET (ticket ff08ead). A follow-up opus review of 30b99c9
 * found that two of the three onClose drains it newly made reachable in
 * production were themselves UNBOUNDED (plain `Promise.all` over
 * in-flight work, no timeout) -- worst case ~375s combined, before
 * app.close() above even resolves and closePool() gets to run. Any real
 * deploy platform's SIGKILL grace window is commonly ~30s (Kubernetes's
 * own default `terminationGracePeriodSeconds`, and most PaaS platforms'
 * defaults) -- stated here explicitly as the assumption the numbers below
 * are sized against, since this app's actual deploy target isn't fixed
 * yet.
 *
 * Fastify runs onClose hooks in REVERSE registration order (see
 * src/app.ts: resumeAnalysis's scheduler is created before
 * searchScheduler, so searchScheduler's hook -- search-run drain, then
 * scoring drain, both in src/search/scheduler.ts -- runs FIRST, and
 * resumeAnalysis's hook -- the resume-analysis drain, src/resumes/
 * analysis.ts -- runs LAST), i.e. SEQUENTIALLY, so their worst cases ADD
 * rather than overlap:
 *
 *   SEARCH_RUN_DRAIN_TIMEOUT_MS (8s) + SCORING_DRAIN_TIMEOUT_MS (8s) +
 *   RESUME_ANALYSIS_DRAIN_TIMEOUT_MS (8s) = 24s worst case for all three
 *   drains combined, leaving ~6s of the stated 30s budget for
 *   `closePool()` (a plain pg pool `.end()`, see src/db/client.ts --
 *   fast under normal operation, nothing it does is expected to be slow)
 *   and the process actually finishing its exit before a real SIGKILL
 *   would otherwise land.
 *
 * DELIBERATELY KEPT SEQUENTIAL, NOT RESTRUCTURED TO RUN CONCURRENTLY
 * UNDER ONE SHARED DEADLINE. A shared-deadline, all-three-at-once
 * (`Promise.all`/`allSettled`) redesign was considered -- it would permit
 * a longer per-drain budget for the same 30s total, since the three
 * worst cases would overlap instead of add. Chose not to, for this
 * ticket: the three hooks are registered independently by two different
 * modules (src/search/scheduler.ts registers two of the three; src/
 * resumes/analysis.ts the third) specifically so each module owns its
 * own onClose wiring without the other needing to know it exists --
 * coordinating them under one shared deadline would mean either a new
 * cross-module orchestrator in this file (this file currently only knows
 * about `app` and `closePool`, not about scheduler/analysis internals at
 * all) or threading a shared deadline value through both modules' public
 * APIs, either of which is a bigger structural change than this ticket's
 * `difficulty:moderate` label calls for. Budgeting each hook's OWN bound
 * so the SEQUENTIAL sum fits inside the stated 30s assumption gets the
 * same safety property -- a bounded, documented worst-case total shutdown
 * time -- without that restructuring. If a future ticket needs more
 * per-drain headroom than 8s each allows, concurrent draining under a
 * shared deadline is the next thing to reach for.
 *
 * OVERALL HARD DEADLINE (ticket 6b2d058). The 24s above bounds the three
 * onClose drains ONLY. An opus review of ff08ead pointed out that two
 * OTHER steps in this same sequence were never bounded at all, by this
 * file or anything else:
 *   - `app.close()` itself (this is Fastify's own close, which runs
 *     BEFORE any onClose hook) waits for every in-flight HTTP request to
 *     finish -- a stuck request blocks this step forever, before the 24s
 *     of drain budget above is even reached. Ticket cac43a7 added a
 *     REQUEST_TIMEOUT_MS (src/app.ts) and this comment used to say there
 *     was none, but that bounds only how long a client may take to SEND a
 *     request, not how long a handler may take to answer one, so it is no
 *     bound on this step at all.
 *   - `deps.closePool()` (`pool.end()`, src/db/client.ts) waits for every
 *     checked-out connection to be released. Ticket e48ef3d has since put a
 *     POSTGRES_QUERY_TIMEOUT_MS (30s) on that pool, so a query that never
 *     returns no longer blocks this step FOREVER -- but 30s is longer than
 *     this file's entire budget, so it is no bound on this step either, and
 *     the deadline below is still what makes it finite in practice.
 * Both are normally fast -- no route calls Anthropic directly inline, and
 * most queries are quick -- but "normally fast" is not "bounded," and
 * safety under a real SIGKILL window is the entire point of this file.
 *
 * SHUTDOWN_HARD_DEADLINE_MS below is the backstop for BOTH of those,
 * wrapping the ENTIRE sequence (`app.close()` + all three onClose drains
 * + `closePool()`) in one ceiling independent of any single step's own
 * bound, or lack of one. 27s: 3s of headroom under the 30s SIGKILL
 * assumption stated above -- enough that the deadline fires (and forces
 * exit) BEFORE a real SIGKILL would land, not at the same instant -- while
 * still leaving 3s past the already-covered 24s drain worst case for
 * closePool() and the process's own exit to complete in the case this
 * ticket is NOT about (nothing stuck, just somewhat slow). It is a
 * backstop for the two unbounded steps above, not a tightening of the
 * drains' existing 24s budget.
 */
export const SHUTDOWN_HARD_DEADLINE_MS = 27_000;
export interface ShutdownDeps {
  /** Closes the DB pool (src/db/client.ts's closePool). Injectable so
   * tests can observe exactly when this runs relative to the drain,
   * without needing a real pool for every test. */
  closePool: () => Promise<void>;
  /** Overrides SHUTDOWN_HARD_DEADLINE_MS. Exists for tests that need to
   * exercise the deadline firing without actually waiting out the real
   * 27s -- same reasoning, and same name shape, as every other
   * `xDrainTimeoutMs` override in this codebase (e.g.
   * src/search/scheduler.ts's `scoringDrainTimeoutMs`). */
  hardDeadlineMs?: number;
  /** Called if `hardDeadlineMs` (or SHUTDOWN_HARD_DEADLINE_MS) elapses
   * before the shutdown sequence (app.close() + all onClose drains +
   * closePool()) finishes on its own. Defaults to `process.exit(1)` --
   * the actual safety mechanism this exists for, see this file's OVERALL
   * HARD DEADLINE comment above. Injectable so tests can observe the
   * forced-exit case firing without killing the test process itself. */
  forceExit?: () => void;
}

/**
 * Builds the shutdown sequence a SIGTERM/SIGINT handler runs: `app.close()`
 * (which runs every onClose drain hook registered on `app` -- resume
 * analysis, search-run, and scoring, per this module's own doc comment
 * above) THEN `deps.closePool()`. Never the other order: the scoring and
 * search-run drains write their results through the pool (saveJobScore /
 * the search run's own row), so closing the pool first would tear down
 * the connection those writes are still using.
 *
 * Returns a function, not a value: calling it is what starts the
 * sequence. Safe to call more than once (e.g. SIGTERM followed by a
 * SIGINT before the first finishes draining, or a signal that fires its
 * listener twice) -- every call after the first returns the SAME promise
 * rather than closing an already-closing app a second time or calling
 * closePool() twice, which is exactly the double-run this ticket's
 * acceptance criteria rule out.
 *
 * Nothing calls the returned function on its own; wiring it to
 * process.on("SIGTERM"/"SIGINT", ...) is src/server.ts's job, so that a
 * process which exits normally (no signal received) never runs this at
 * all -- see that file's own comment.
 *
 * Also starts the OVERALL HARD DEADLINE (ticket 6b2d058, see this file's
 * header comment) on the FIRST call: a timer, independent of
 * `runShutdown`'s own promise, that calls `deps.forceExit` if
 * `app.close()` + every onClose drain + `deps.closePool()` haven't
 * ALL finished by `deps.hardDeadlineMs` (default SHUTDOWN_HARD_DEADLINE_MS).
 * This is what makes a stuck `app.close()` (an in-flight HTTP request,
 * which REQUEST_TIMEOUT_MS does not bound -- see this file's header) or a
 * stuck `closePool()` (a connection pool.end() is
 * still waiting on) unable to hang the process forever, same as the three
 * onClose drains are already bounded -- those two steps otherwise have NO
 * bound of their own. Cleared the moment `runShutdown` settles, so a
 * normal, fast shutdown is never slowed down by this existing: the timer
 * only ever does something if `runShutdown` is still pending when it
 * fires.
 */
export function createShutdownHandler(
  app: FastifyInstance,
  deps: ShutdownDeps,
): (signal: NodeJS.Signals) => Promise<void> {
  let shutdownPromise: Promise<void> | null = null;

  async function runShutdown(signal: NodeJS.Signals): Promise<void> {
    app.log.info({ signal }, "received shutdown signal: draining in-flight work before exit");
    // app.close() FIRST -- see this function's own doc comment for why
    // closePool() must not run until every onClose drain hook has
    // finished (or hit its own bound: SEARCH_RUN_DRAIN_TIMEOUT_MS and
    // SCORING_DRAIN_TIMEOUT_MS in src/search/scheduler.ts,
    // RESUME_ANALYSIS_DRAIN_TIMEOUT_MS in src/resumes/analysis.ts -- see
    // the SIGKILL BUDGET comment above for how those three add up).
    await app.close();
    await deps.closePool();
  }

  return function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (shutdownPromise === null) {
      const hardDeadlineMs = deps.hardDeadlineMs ?? SHUTDOWN_HARD_DEADLINE_MS;
      const forceExit = deps.forceExit ?? (() => process.exit(1));
      // unref()'d so this timer itself never keeps the event loop (or a
      // test's own event loop) alive -- same discipline as
      // drainWithTimeout's per-drain timer in shutdown-drain.ts, just not
      // cleared on the same path: THIS timer's whole job is to fire when
      // runShutdown does NOT settle in time, so clearing it only on the
      // "settled" branch below is correct, not a leak.
      const deadlineTimer = setTimeout(() => {
        app.log.error(
          { signal, hardDeadlineMs },
          "shutdown did not finish within its overall hard deadline: forcing exit",
        );
        forceExit();
      }, hardDeadlineMs);
      deadlineTimer.unref();
      shutdownPromise = runShutdown(signal).finally(() => {
        clearTimeout(deadlineTimer);
      });
    }
    return shutdownPromise;
  };
}
