import { getPool } from "../db/client.js";

// --------------------------------------------------------------------------
// The ApplyBot job queue (ticket fb67794): a Postgres table,
// applybot_jobs, not a message broker. See the migrations
// (1797000000000_create-applybot-jobs.ts for the table,
// 1797300000000_applybot-submit-boundary.ts for the submit boundary) for
// the schema and the invariants its constraints and partial unique indexes
// enforce: at most one RUNNING job per user, at most one
// queued/running/needs_human job per application, and -- the one this
// file's comments keep coming back to -- a claimable job is never past the
// submit boundary.
//
// CRASH-RETRY IDEMPOTENCY (ticket c71be74, design record b3d1f62).
//
// Nicole's decision, settled: **never auto-retry past submit.** Once the
// bot has started submitting, a crash means it STOPS and surfaces to the
// user, because a double-submitted application is unrecoverable and
// embarrassing with a real employer.
//
// The worker is its own process (src/applybot/worker.ts) and can be
// SIGKILLed: no `finally`, no catch, no chance to write anything. So the
// design cannot rely on cleanup code running. Three things carry the
// weight instead, all of them properties of the ROW:
//
//   1. `phase` -- committed BEFORE the matching action, not after. The
//      worker writes phase 'submitting' and waits for that commit before
//      it touches anything irreversible, so a process killed mid-submit
//      leaves a row that already says "I may have submitted". The only
//      states a crash can leave are ones the row itself explains.
//
//   2. The CLAIM PREDICATE, plus a CHECK constraint behind it. A job at or
//      past the boundary is filtered out by claimNextApplyJob's own
//      `FOR UPDATE SKIP LOCKED` query -- not by a later application-level
//      check, which two concurrent workers can both pass -- and the
//      constraint `status <> 'queued' OR phase = 'queued'` makes the row
//      that would need filtering impossible to write in the first place.
//
//   3. `lease_id` -- a fresh uuid per claim, required on every write a
//      worker makes to its own job. A worker that hung long enough to be
//      declared dead, and then woke up, finds all of its writes rejected
//      (rowCount 0) instead of overwriting the state of the worker that
//      took the job over.
//
// A crash before the boundary is retried (recoverAbandonedApplyJobs puts
// the row back to 'queued'); a crash at or after it becomes 'needs_human',
// which no worker will ever claim again.
// --------------------------------------------------------------------------

export type ApplyJobStatus = "queued" | "running" | "succeeded" | "failed" | "needs_human";

/**
 * How far a job got. Written durably as the job advances, and the only
 * thing that decides whether a crashed job may be retried.
 *
 * Phases before 'submitting' are freely retriable: navigating to the
 * posting, reading it, filling fields and attaching files are all things
 * the employer never sees and that a fresh browser context redoes from
 * scratch. 'submitting' is the boundary -- it means "the irreversible act
 * has begun, and I cannot tell from here whether it finished".
 */
export const PRE_SUBMIT_PHASES = ["queued", "navigating", "filling"] as const;

/**
 * At or past the boundary. NEVER auto-retried, never re-claimed; a crash
 * here ends as 'needs_human' and waits for the user.
 *
 * 'submitting': the submit action started and its outcome is unknown.
 * 'submitted': it demonstrably completed, but the job died before it could
 * record the result -- so retrying would definitely double-submit.
 */
export const SUBMIT_BOUNDARY_PHASES = ["submitting", "submitted"] as const;

export const APPLY_JOB_PHASES = [...PRE_SUBMIT_PHASES, ...SUBMIT_BOUNDARY_PHASES] as const;

export type ApplyJobPhase = (typeof APPLY_JOB_PHASES)[number];

/**
 * True for 'submitting' and 'submitted'. Written as "not in the pre-submit
 * list" rather than "in the boundary list" so that a phase added later
 * without updating this file is treated as past the boundary -- the
 * fail-closed direction, since the cost of wrongly asking the user is a
 * question and the cost of wrongly retrying is a second real application.
 */
export function isPastSubmitBoundary(phase: string): boolean {
  return !(PRE_SUBMIT_PHASES as readonly string[]).includes(phase);
}

/**
 * How many times a job may be CLAIMED before the queue gives up on it.
 * Bounds the pre-submit retry loop: a posting that reliably kills the
 * worker (an OOM on a huge page, a Chromium crash) would otherwise be
 * requeued forever and starve that user's queue.
 */
export const MAX_APPLY_JOB_ATTEMPTS = 3;

export interface ApplyJobResult {
  finalUrl: string;
  pageTitle: string;
  httpStatus: number | null;
}

export interface ApplyJob {
  id: string;
  userId: string;
  applicationId: string;
  status: ApplyJobStatus;
  phase: ApplyJobPhase;
  attempts: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  heartbeatAt: Date | null;
  /** The owning worker's token while status is 'running'; NULL otherwise. */
  leaseId: string | null;
  result: ApplyJobResult | null;
  error: string | null;
}

/** A job the caller now owns (status 'running'), with the URL to open. */
export interface ClaimedApplyJob {
  id: string;
  userId: string;
  applicationId: string;
  /**
   * This claim's lease. Every write back to the row must present it, so a
   * claim that was recovered out from under this worker can no longer
   * change the job's state.
   */
  leaseId: string;
  /** Which attempt this is, counting from 1. */
  attempt: number;
  /** NULL when the application has no job_url; the worker fails the job. */
  jobUrl: string | null;
}

interface ApplyJobRow {
  id: string;
  user_id: string;
  application_id: string;
  status: ApplyJobStatus;
  phase: ApplyJobPhase;
  attempts: number;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  heartbeat_at: Date | null;
  lease_id: string | null;
  result: ApplyJobResult | null;
  error: string | null;
}

const JOB_COLUMNS = `id, user_id, application_id, status, phase, attempts, created_at,
   started_at, finished_at, heartbeat_at, lease_id, result, error`;

function mapJobRow(row: ApplyJobRow): ApplyJob {
  return {
    id: row.id,
    userId: row.user_id,
    applicationId: row.application_id,
    status: row.status,
    phase: row.phase,
    attempts: row.attempts,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    heartbeatAt: row.heartbeat_at,
    leaseId: row.lease_id,
    result: row.result,
    error: row.error,
  };
}

/**
 * Statuses that block re-enqueueing the same application, and so the
 * predicate of applybot_jobs_one_active_per_application. Must match that
 * index exactly, or the ON CONFLICT below stops matching it and enqueue
 * throws instead of returning the existing job.
 *
 * 'needs_human' is in the list on purpose: a job whose submission outcome
 * is unknown must stop the user from queuing that application again, which
 * is the same double-application this ticket exists to prevent -- just with
 * the user, rather than a retry, pressing the button.
 */
const ACTIVE_STATUSES = ["queued", "running", "needs_human"] as const;
const ACTIVE_STATUS_SQL = ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");

export type EnqueueOutcome =
  | { kind: "enqueued"; job: ApplyJob }
  /** This application already has a queued or running job; that one is returned. */
  | { kind: "already-active"; job: ApplyJob }
  /**
   * A previous attempt stopped at or after the submit boundary and nobody
   * has told ApplyBot whether it went through. Re-queuing is refused until
   * the user resolves that job.
   */
  | { kind: "needs-human"; job: ApplyJob }
  /** No application with that id belongs to that user. */
  | { kind: "not-found" };

/**
 * Enqueues "apply to this job" for (userId, applicationId).
 *
 * The INSERT selects from applications WHERE id AND user_id, so a user can
 * only ever enqueue their own application: someone else's id inserts
 * nothing and comes back as not-found, indistinguishable from an id that
 * does not exist. ON CONFLICT against the one-active-per-application
 * partial index makes a repeat click return the existing job instead of
 * queuing a second application.
 */
export async function enqueueApplyJob(
  userId: string,
  applicationId: string,
): Promise<EnqueueOutcome> {
  const pool = getPool();
  const inserted = await pool.query<ApplyJobRow>(
    `INSERT INTO applybot_jobs (user_id, application_id)
     SELECT user_id, id FROM applications WHERE id = $2 AND user_id = $1
     ON CONFLICT (application_id) WHERE status IN (${ACTIVE_STATUS_SQL}) DO NOTHING
     RETURNING ${JOB_COLUMNS}`,
    [userId, applicationId],
  );
  if (inserted.rows.length > 0) {
    return { kind: "enqueued", job: mapJobRow(inserted.rows[0]) };
  }

  const existing = await pool.query<ApplyJobRow>(
    `SELECT ${JOB_COLUMNS} FROM applybot_jobs
     WHERE user_id = $1 AND application_id = $2 AND status IN (${ACTIVE_STATUS_SQL})`,
    [userId, applicationId],
  );
  if (existing.rows.length > 0) {
    const job = mapJobRow(existing.rows[0]);
    return { kind: job.status === "needs_human" ? "needs-human" : "already-active", job };
  }
  return { kind: "not-found" };
}

/**
 * Claims the oldest queued job whose user has no job running, marking it
 * 'running' with a fresh lease. Returns null when there is nothing
 * claimable.
 *
 * FOR UPDATE SKIP LOCKED: two workers polling at the same moment lock
 * different rows instead of one blocking on (or double-claiming) the
 * other's. Chosen over a plain "oldest queued row" poll so a second worker
 * process needs no code change.
 *
 * The NOT EXISTS keeps a user's backlog from occupying more than one slot;
 * it cannot see another transaction's in-flight claim, so two workers can
 * both pick a job for the same idle user. The one-running-per-user unique
 * index rejects the second UPDATE (23505), which is reported here as
 * "nothing claimed this time" -- the job stays queued for a later poll.
 *
 * `phase = ANY(PRE_SUBMIT_PHASES)` IS THE SUBMIT BOUNDARY (ticket c71be74),
 * and it is here -- inside the predicate the row lock is taken with --
 * rather than as a check on the claimed job afterwards. Two concurrent
 * workers can both pass an application-level check and both decide to run
 * the job; neither can select a row the query itself excludes. It is an
 * allowlist, not a denylist, so a phase introduced later is unclaimable
 * until someone deliberately adds it. The CHECK constraint
 * applybot_jobs_queued_is_pre_submit makes a queued-but-past-the-boundary
 * row unwritable as well; this clause is what holds if that constraint is
 * ever relaxed, and test/applybot-crash-retry.test.ts drops the constraint
 * to prove the clause alone is load-bearing.
 *
 * job_url is read in the same statement, joined on BOTH application id and
 * user id, so a job can only ever open its own user's application URL.
 */
export async function claimNextApplyJob(): Promise<ClaimedApplyJob | null> {
  try {
    const result = await getPool().query<{
      id: string;
      user_id: string;
      application_id: string;
      lease_id: string;
      attempts: number;
      job_url: string | null;
    }>(
      `WITH next AS (
         SELECT j.id FROM applybot_jobs j
         WHERE j.status = 'queued'
           AND j.phase = ANY ($1::text[])
           AND NOT EXISTS (
             SELECT 1 FROM applybot_jobs r WHERE r.user_id = j.user_id AND r.status = 'running'
           )
         ORDER BY j.created_at, j.id
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       ),
       claimed AS (
         UPDATE applybot_jobs j
         SET status = 'running',
             phase = 'navigating',
             started_at = now(),
             heartbeat_at = now(),
             lease_id = gen_random_uuid(),
             attempts = j.attempts + 1,
             finished_at = NULL,
             error = NULL,
             result = NULL
         FROM next WHERE j.id = next.id
         RETURNING j.id, j.user_id, j.application_id, j.lease_id, j.attempts
       )
       SELECT c.id, c.user_id, c.application_id, c.lease_id, c.attempts, a.job_url
       FROM claimed c
       JOIN applications a ON a.id = c.application_id AND a.user_id = c.user_id`,
      [[...PRE_SUBMIT_PHASES]],
    );
    if (result.rows.length === 0) {
      return null;
    }
    const row = result.rows[0];
    return {
      id: row.id,
      userId: row.user_id,
      applicationId: row.application_id,
      leaseId: row.lease_id,
      attempt: row.attempts,
      jobUrl: row.job_url,
    };
  } catch (err) {
    if ((err as { code?: unknown }).code === "23505") {
      return null;
    }
    throw err;
  }
}

/**
 * Advances `phase` on a job this worker still owns, and only along the one
 * legal step. Returns false when the row did not move -- the lease was
 * recovered by someone else, or the job was not in `from` -- which the
 * caller must treat as "I no longer own this job" and stop working.
 *
 * Deliberately NOT exported as a general phase setter: the three callers
 * below are named for their step, which is what keeps 'submitting' reachable
 * only through beginApplyJobSubmit (and so only through a committed
 * boundary) rather than through any code that happens to have a job id.
 */
async function stepPhase(
  jobId: string,
  leaseId: string,
  from: ApplyJobPhase,
  to: ApplyJobPhase,
): Promise<boolean> {
  const updated = await getPool().query(
    `UPDATE applybot_jobs SET phase = $4, heartbeat_at = now()
     WHERE id = $1 AND lease_id = $2 AND status = 'running' AND phase = $3`,
    [jobId, leaseId, from, to],
  );
  return updated.rowCount === 1;
}

/** navigating -> filling. Still freely retriable. */
export function markApplyJobFilling(jobId: string, leaseId: string): Promise<boolean> {
  return stepPhase(jobId, leaseId, "navigating", "filling");
}

/**
 * filling -> submitting: THE SUBMIT BOUNDARY.
 *
 * Call this and await it -- i.e. let it COMMIT -- before doing anything
 * irreversible, never after. Everything the crash-safety story rests on is
 * in that ordering: the row says "I may have submitted" strictly before the
 * submitting can have begun, so there is no instant at which a SIGKILL
 * leaves a row claiming to be pre-submit while a form is on its way to an
 * employer. The reverse order (submit, then record it) has exactly that
 * window and is the bug ticket b3d1f62 was opened about.
 *
 * False means the lease is gone: do NOT submit.
 */
export function beginApplyJobSubmit(jobId: string, leaseId: string): Promise<boolean> {
  return stepPhase(jobId, leaseId, "filling", "submitting");
}

/**
 * submitting -> submitted: the irreversible act demonstrably completed.
 *
 * Still past the boundary, so a crash from here on is 'needs_human' too --
 * but with a reason that says the application DID go through, which is a
 * different question to ask the user than "I do not know".
 */
export function markApplyJobSubmitted(jobId: string, leaseId: string): Promise<boolean> {
  return stepPhase(jobId, leaseId, "submitting", "submitted");
}

/**
 * Refreshes heartbeat_at for the jobs held under these leases, so
 * recoverAbandonedApplyJobs can tell a live owner from a dead one. One
 * statement for all of a worker's in-flight jobs. Returns how many rows
 * were still owned; fewer than `leaseIds.length` means at least one job was
 * recovered out from under the caller.
 */
export async function heartbeatApplyJobs(leaseIds: readonly string[]): Promise<number> {
  if (leaseIds.length === 0) {
    return 0;
  }
  const updated = await getPool().query(
    `UPDATE applybot_jobs SET heartbeat_at = now()
     WHERE status = 'running' AND lease_id = ANY ($1::uuid[])`,
    [[...leaseIds]],
  );
  return updated.rowCount ?? 0;
}

/** running -> succeeded, if this worker still owns the job. */
export async function markApplyJobSucceeded(
  jobId: string,
  leaseId: string,
  result: ApplyJobResult,
): Promise<boolean> {
  const updated = await getPool().query(
    `UPDATE applybot_jobs
     SET status = 'succeeded', finished_at = now(), result = $3, lease_id = NULL, heartbeat_at = NULL
     WHERE id = $1 AND lease_id = $2 AND status = 'running'`,
    [jobId, leaseId, JSON.stringify(result)],
  );
  return updated.rowCount === 1;
}

/**
 * The user-facing shape Nicole picked for a job that stopped at or after
 * the boundary: it says it crashed while submitting and that it does not
 * know whether the application went through. The "It submitted" / "Try
 * again" choice is a later ticket's UI (after 389767f); these strings are
 * the durable reason the row carries until then.
 */
export const UNKNOWN_SUBMIT_REASON =
  "ApplyBot stopped while submitting this application and does not know whether it went through. It will not retry on its own -- tell it whether the application submitted.";

/**
 * The other side of the boundary: the submit demonstrably completed and the
 * job died before recording it. Still needs a human, but the question is
 * "here is what happened", not "I do not know".
 */
export const SUBMITTED_NOT_RECORDED_REASON =
  "ApplyBot submitted this application but stopped before it could record the outcome. It will NOT retry, because retrying would apply twice.";

export type ApplyJobErrorOutcome = "failed" | "needs_human" | "not-owned";

/**
 * Records a CAUGHT error on a job this worker owns, and lets the database
 * decide which terminal status that means, from the job's own phase in the
 * same statement: pre-submit becomes 'failed', at or past the boundary
 * becomes 'needs_human'. Doing it in SQL rather than by reading the phase
 * first and then writing closes the window where the recovery sweep moves
 * the row in between.
 *
 * Why an error past the boundary is needs_human and not failed: a thrown
 * exception says what went wrong in THIS process, not whether the employer
 * received the application. "The click timed out" and "the click worked and
 * the response never came back" are the same exception. Nicole's rule
 * applies to both -- stop and ask.
 *
 * 'failed' is terminal and is NOT retried, which is unchanged behaviour
 * (ticket fb67794) and deliberate: a caught error has a reported reason the
 * user can act on, whereas a worker that simply died left no reason and is
 * the case worth retrying. The retry path is recoverAbandonedApplyJobs.
 */
export async function recordApplyJobError(
  jobId: string,
  leaseId: string,
  error: string,
): Promise<ApplyJobErrorOutcome> {
  const updated = await getPool().query<{ status: ApplyJobStatus }>(
    `UPDATE applybot_jobs
     SET status = CASE WHEN phase = ANY ($4::text[]) THEN 'failed' ELSE 'needs_human' END,
         finished_at = now(),
         error = CASE WHEN phase = ANY ($4::text[]) THEN $3::text
                      ELSE $5::text || ' (what went wrong: ' || $3::text || ')' END,
         lease_id = NULL,
         heartbeat_at = NULL
     WHERE id = $1 AND lease_id = $2 AND status = 'running'
     RETURNING status`,
    [jobId, leaseId, error.slice(0, 2000), [...PRE_SUBMIT_PHASES], UNKNOWN_SUBMIT_REASON],
  );
  if (updated.rows.length === 0) {
    return "not-owned";
  }
  return updated.rows[0].status === "needs_human" ? "needs_human" : "failed";
}

export interface ApplyJobRecovery {
  /** Crashed before the boundary and put back on the queue. */
  requeued: number;
  /** Crashed at or after the boundary: terminal, waiting for the user. */
  needsHuman: number;
  /** Crashed before the boundary too many times; given up on. */
  failed: number;
}

/**
 * Recovers every job whose owning worker has gone silent -- the ONLY path
 * that cleans up after process death, since a SIGKILLed worker runs no
 * `finally`, no catch and no shutdown hook. What each job becomes is
 * decided by its own phase, which is the whole point of the column:
 *
 *   - pre-submit, attempts left        -> 'queued', phase reset, retried
 *   - pre-submit, out of attempts      -> 'failed'
 *   - 'submitting' or 'submitted'      -> 'needs_human', NEVER re-claimed
 *
 * `abandonedAfterMs` is measured from heartbeat_at (the owner's last sign
 * of life), not from started_at, so it answers "is the owner alive" instead
 * of "is this job slow". That distinction is load-bearing for the retry
 * half: requeueing a pre-submit job whose worker is actually still running
 * it would put two browsers on one application, and once form-filling
 * exists those two browsers are racing toward the same submit button. The
 * lease closes what is left of that window -- the old owner's writes are
 * rejected the moment the row is recovered.
 *
 * Every recovered row's lease_id is cleared, so the previous owner cannot
 * write to it again even if it wakes up mid-statement.
 *
 * Safe to run from any number of workers concurrently (FOR UPDATE SKIP
 * LOCKED). No ORDER BY needed on the lock: SKIP LOCKED means this
 * statement never waits on a row another transaction already holds, so it
 * can never be the edge that completes a wait-for cycle, whatever order it
 * happens to acquire rows in. Returns the counts per outcome.
 */
export async function recoverAbandonedApplyJobs(
  abandonedAfterMs: number,
  maxAttempts: number = MAX_APPLY_JOB_ATTEMPTS,
): Promise<ApplyJobRecovery> {
  const result = await getPool().query<{ action: string; n: number }>(
    `WITH abandoned AS (
       SELECT id, attempts,
              CASE
                WHEN phase = ANY ($2::text[]) AND attempts < $3 THEN 'requeue'
                WHEN phase = ANY ($2::text[]) THEN 'give-up'
                -- 'submitted' named explicitly and 'unknown-submit' as
                -- the fallback, not the other way round: a phase added
                -- later and forgotten here must fall into "I do not know
                -- whether this submitted", never into the message that
                -- tells the user it definitely did. Unreachable today (the
                -- phase CHECK admits no other value), but failing closed in
                -- the MESSAGE matters as much as in the behaviour, since
                -- the message is what the user acts on.
                WHEN phase = 'submitted' THEN 'submitted-not-recorded'
                ELSE 'unknown-submit'
              END AS action
       FROM applybot_jobs
       WHERE status = 'running'
         -- coalesce, not plain heartbeat_at: a running row with a NULL
         -- heartbeat would compare NULL here and so be immortal, blocking
         -- its user's queue forever. started_at is NOT NULL on every
         -- running row (applybot_jobs_chck_1), so this always has a value.
         AND coalesce(heartbeat_at, started_at) < now() - ($1::text || ' milliseconds')::interval
       FOR UPDATE SKIP LOCKED
     ),
     recovered AS (
       UPDATE applybot_jobs j
       SET status = CASE a.action
                      WHEN 'requeue' THEN 'queued'
                      WHEN 'give-up' THEN 'failed'
                      ELSE 'needs_human'
                    END,
           phase = CASE a.action WHEN 'requeue' THEN 'queued' ELSE j.phase END,
           started_at = CASE a.action WHEN 'requeue' THEN NULL ELSE j.started_at END,
           finished_at = CASE a.action WHEN 'requeue' THEN NULL ELSE now() END,
           lease_id = NULL,
           heartbeat_at = NULL,
           error = CASE a.action
                     WHEN 'requeue' THEN NULL
                     WHEN 'give-up' THEN 'abandoned by its worker on all ' || a.attempts::text
                       || ' attempts, every time before submitting anything; giving up'
                     WHEN 'unknown-submit' THEN $4::text
                     ELSE $5::text
                   END
       FROM abandoned a
       WHERE j.id = a.id
       RETURNING a.action
     )
     SELECT action, count(*)::int AS n FROM recovered GROUP BY action`,
    [
      String(Math.trunc(abandonedAfterMs)),
      [...PRE_SUBMIT_PHASES],
      maxAttempts,
      UNKNOWN_SUBMIT_REASON,
      SUBMITTED_NOT_RECORDED_REASON,
    ],
  );
  const counts = new Map(result.rows.map((row) => [row.action, row.n]));
  return {
    requeued: counts.get("requeue") ?? 0,
    failed: counts.get("give-up") ?? 0,
    needsHuman: (counts.get("unknown-submit") ?? 0) + (counts.get("submitted-not-recorded") ?? 0),
  };
}

export async function findApplyJob(jobId: string): Promise<ApplyJob | null> {
  const result = await getPool().query<ApplyJobRow>(
    `SELECT ${JOB_COLUMNS} FROM applybot_jobs WHERE id = $1`,
    [jobId],
  );
  return result.rows.length > 0 ? mapJobRow(result.rows[0]) : null;
}
