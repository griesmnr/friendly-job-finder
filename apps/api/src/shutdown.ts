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
 */
export interface ShutdownDeps {
  /** Closes the DB pool (src/db/client.ts's closePool). Injectable so
   * tests can observe exactly when this runs relative to the drain,
   * without needing a real pool for every test. */
  closePool: () => Promise<void>;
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
      shutdownPromise = runShutdown(signal);
    }
    return shutdownPromise;
  };
}
