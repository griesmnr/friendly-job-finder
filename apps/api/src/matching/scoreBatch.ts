import type { ScoreJobFn } from "./scoring.js";

/**
 * The bounded-concurrency batch runner (ticket ef3d963, epic 9e55f38, child
 * 3 of 5) that wraps a per-job `ScoreJobFn` -- disabledScoreJob or
 * createClaudeScoreJob/createScoreJob, src/matching/scoring.ts -- so a
 * search that creates many new applications scores them a handful at a
 * time, never all at once.
 *
 * WHY A WRAPPER AROUND ScoreJobFn, NOT A NEW SEAM. src/search/run.ts's
 * runOneSource already calls `void dispatchScoring(created.id, job,
 * scoreJob)` once per newly-created application, fire-and-forget, with no
 * concurrency cap of its own (see run.ts's own doc comment on
 * JobSearchDeps.scoreJob). `createBoundedScoreJob` below produces a
 * function with the EXACT SAME `ScoreJobFn` signature, so it drops straight
 * into that existing call site -- `deps.scoreJob =
 * createBoundedScoreJob(realScoreJob, N)` -- with no change to run.ts, and
 * inherits every guarantee already tested there for free:
 *
 *  - PROGRESSIVE FILL-IN (acceptance criterion 2/3): each caller's own
 *    `await scoreJob(job)` resolves (and dispatchScoring's saveJobScore
 *    write happens) the moment THAT job's own turn finishes, independent of
 *    every other queued or in-flight job -- this wrapper never buffers or
 *    batches results, it only delays each call's START until a concurrency
 *    slot is free.
 *  - ISOLATION (acceptance criterion 2): a call that rejects only rejects
 *    the `await` its own caller (dispatchScoring) is holding. The slot it
 *    held is freed in a `finally`, regardless of success or failure, so one
 *    bad job can never leave the semaphore permanently short a slot, and
 *    can never block or fail any sibling call already queued behind it.
 *
 * THE MECHANISM: a plain in-process counting semaphore (`active` +
 * `queue`), not a library -- this project has no p-limit-style dependency
 * today and the whole thing is ~15 lines. `acquire()` resolves immediately
 * while `active < concurrency`; once the cap is reached, callers queue in
 * FIFO order and are released one at a time as earlier calls finish (NOT
 * necessarily in the order they were queued relative to call duration --
 * FIFO is about dispatch order among WAITING callers, not about who
 * finishes first, which is exactly what makes callers whose underlying
 * `scoreJob` call is fast resolve before an earlier-dispatched but slower
 * sibling: see scoreBatch.test.ts's progressive-completion coverage).
 */
export interface BoundedScoreJobOptions {
  /** Defaults to DEFAULT_SCORING_CONCURRENCY. Must be a positive integer. */
  concurrency?: number;
}

/**
 * THE CONCURRENCY CAP ITSELF.
 *
 * Nicole's go-ahead comment (epic 9e55f38, 2026-12-07) suggested "~8-10"
 * and explicitly asked whoever picked this up to check the REAL Anthropic
 * account rate limits first rather than guess. That check was done --
 * live, on 2026-12-08, with a single minimal (max_tokens: 1) request to
 * the real `claude-sonnet-5-5` endpoint using the same ANTHROPIC_API_KEY
 * src/server.ts reads from .env (the one already backing the live
 * resume-analysis feature and the dc340aa scoring call) -- and reading the
 * response's own rate-limit headers, the same numbers Anthropic's own
 * dashboard would show for this account:
 *
 *     anthropic-ratelimit-requests-limit: 13000      (per minute)
 *     anthropic-ratelimit-input-tokens-limit: 10000000   (per minute)
 *     anthropic-ratelimit-output-tokens-limit: 2000000   (per minute)
 *     anthropic-ratelimit-tokens-limit: 12000000     (per minute)
 *
 * THE CONCLUSION THAT CHECK ACTUALLY SUPPORTS: this account's real RPM/TPM
 * ceiling is nowhere near the binding constraint for this feature. Even
 * Nicole's own worst-case number (119 postings in one search, epic
 * 9e55f38's Context) scored at full concurrency would be ~119 requests
 * inside well under a minute, against a 13,000/minute request ceiling and
 * a 12,000,000-token/minute budget one scoring call (a resume PDF plus one
 * job description, well under 6,000 chars per SCORING_SCHEMA's
 * MAX_JOB_DESCRIPTION_CHARS) could never meaningfully dent. So the number
 * below is NOT rate-limit-derived -- there is no rate-limit math that picks
 * 10 over, say, 50, for this account. It is the UX/cost number from
 * Nicole's own agreed speed plan ("~8-10 scoring calls in flight at once"),
 * chosen at the top of that range because the real account data rules out
 * the one reason to prefer the bottom of it (protecting a scarce rate
 * limit) -- not a placeholder, and not a number copied from the reference
 * app (which scored sequentially, i.e. a concurrency of 1 -- the exact
 * "slow" experience this ticket exists to fix).
 *
 * Revisit this if Nicole's account tier ever changes (re-run the same
 * header check -- scripts/verify-scoring.ts's live-call discipline is the
 * template) or if real per-search postings counts grow enough that local
 * resource usage (open sockets, memory for in-flight request bodies/PDFs),
 * rather than Anthropic's own limits, becomes the actual constraint.
 */
export const DEFAULT_SCORING_CONCURRENCY = 10;

/**
 * Wraps `scoreJob` so that at most `concurrency` calls to it are ever
 * actually in flight at once; additional calls wait their turn in FIFO
 * order. See this module's own header comment for why this is safe to drop
 * straight into JobSearchDeps.scoreJob with no other change.
 *
 * `concurrency` must be a positive integer -- a semaphore with a
 * non-positive capacity would never release a slot to anyone, hanging
 * every caller forever, which is a configuration bug worth throwing on
 * immediately rather than discovering as a stuck search much later.
 */
export function createBoundedScoreJob(
  scoreJob: ScoreJobFn,
  options: BoundedScoreJobOptions = {},
): ScoreJobFn {
  const concurrency = options.concurrency ?? DEFAULT_SCORING_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(
      `createBoundedScoreJob: concurrency must be a positive integer, got ${concurrency}`,
    );
  }

  let active = 0;
  const queue: Array<() => void> = [];

  function acquire(): Promise<void> {
    return new Promise((resolve) => {
      if (active < concurrency) {
        active += 1;
        resolve();
        return;
      }
      queue.push(() => {
        active += 1;
        resolve();
      });
    });
  }

  function release(): void {
    active -= 1;
    // Hand the freed slot straight to the next waiter, if any -- a release
    // followed immediately by a dequeue, never a gap where the slot sits
    // idle while a caller is already waiting for exactly it.
    const next = queue.shift();
    if (next !== undefined) next();
  }

  return async function boundedScoreJob(job) {
    await acquire();
    try {
      return await scoreJob(job);
    } finally {
      // Always releases, including when `scoreJob` rejects -- see this
      // module's header comment on ISOLATION: one bad call must free its
      // slot for the next waiter, not hold the semaphore open forever.
      release();
    }
  };
}
