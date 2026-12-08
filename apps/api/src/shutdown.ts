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
    // finished (or hit its own timeout, for the bounded scoring drain --
    // see SCORING_DRAIN_TIMEOUT_MS in src/search/scheduler.ts).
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
