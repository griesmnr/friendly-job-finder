/**
 * Shared bounded-drain primitive for app.close()'s onClose hooks (ticket
 * ff08ead).
 *
 * Before this ticket, src/search/scheduler.ts's own local `drainWithTimeout`
 * (ticket ecb327a) was the only bounded drain in the codebase; the
 * search-run drain (same file) and the resume-analysis drain
 * (src/resumes/analysis.ts) both just did `await Promise.all(inFlight.values())`
 * with no timeout of their own. An opus review of ticket 30b99c9 (the
 * SIGTERM/SIGINT handler that, for the first time in production, actually
 * runs these onClose hooks via app.close()) flagged that as a real hazard:
 * a hung in-flight search run or resume analysis could block shutdown for
 * minutes, well past any real SIGKILL grace window, and `closePool()`
 * never runs until every onClose hook has settled (see src/shutdown.ts).
 *
 * This is that same bounded-wait logic, pulled out so all three drains
 * (search-run and scoring in src/search/scheduler.ts, resume-analysis in
 * src/resumes/analysis.ts) share ONE implementation rather than each
 * reimplementing "snapshot, race against a timer, clear the timer on
 * either outcome" slightly differently.
 */

/**
 * Resolves once every promise currently in `pending` has settled, or
 * `timeoutMs` has elapsed, whichever comes first -- a plain snapshot of
 * `pending` taken immediately, so a promise added to the underlying
 * collection AFTER this is called is not waited on (every caller in this
 * codebase calls this only after the thing that could add new entries --
 * e.g. new search runs, new scoring dispatches, new scheduled analyses --
 * has itself already stopped, making that snapshot exact, not a race
 * against new arrivals).
 *
 * Does not cancel anything still running when the timeout fires -- it
 * simply stops waiting, same semantics as the per-source adapter timeout
 * elsewhere in this codebase (src/search/run.ts's DEFAULT_SOURCE_TIMEOUT_MS).
 * A promise that loses the race is simply left running/pending; whatever it
 * was doing (a network call, a DB write) continues in the background until
 * it settles on its own, it just no longer blocks shutdown.
 */
export async function drainWithTimeout(
  pending: Iterable<Promise<void>>,
  timeoutMs: number,
): Promise<void> {
  const snapshot = Array.from(pending);
  if (snapshot.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled(snapshot).then(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    // Cleared on BOTH outcomes -- including "everything settled first" --
    // so a timer that lost the race doesn't sit around firing later and
    // holding the event loop open for `timeoutMs` past the point this
    // already resolved.
    clearTimeout(timer);
  }
}
