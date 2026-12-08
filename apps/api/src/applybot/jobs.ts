import { getPool } from "../db/client.js";

// --------------------------------------------------------------------------
// The ApplyBot job queue (ticket fb67794): a Postgres table,
// applybot_jobs, not a message broker. See the migration
// (1797000000000_create-applybot-jobs.ts) for the schema and the two
// invariants its partial unique indexes enforce: at most one RUNNING job
// per user, and at most one queued-or-running job per application.
// --------------------------------------------------------------------------

export type ApplyJobStatus = "queued" | "running" | "succeeded" | "failed";

export interface ApplyJobResult {
  screenshotPath: string;
  finalUrl: string;
  pageTitle: string;
  httpStatus: number | null;
}

export interface ApplyJob {
  id: string;
  userId: string;
  applicationId: string;
  status: ApplyJobStatus;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  result: ApplyJobResult | null;
  error: string | null;
}

/** A job the caller now owns (status 'running'), with the URL to open. */
export interface ClaimedApplyJob {
  id: string;
  userId: string;
  applicationId: string;
  /** NULL when the application has no job_url; the worker fails the job. */
  jobUrl: string | null;
}

interface ApplyJobRow {
  id: string;
  user_id: string;
  application_id: string;
  status: ApplyJobStatus;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  result: ApplyJobResult | null;
  error: string | null;
}

const JOB_COLUMNS =
  "id, user_id, application_id, status, created_at, started_at, finished_at, result, error";

function mapJobRow(row: ApplyJobRow): ApplyJob {
  return {
    id: row.id,
    userId: row.user_id,
    applicationId: row.application_id,
    status: row.status,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    result: row.result,
    error: row.error,
  };
}

export type EnqueueOutcome =
  | { kind: "enqueued"; job: ApplyJob }
  /** This application already has a queued or running job; that one is returned. */
  | { kind: "already-active"; job: ApplyJob }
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
     ON CONFLICT (application_id) WHERE status IN ('queued', 'running') DO NOTHING
     RETURNING ${JOB_COLUMNS}`,
    [userId, applicationId],
  );
  if (inserted.rows.length > 0) {
    return { kind: "enqueued", job: mapJobRow(inserted.rows[0]) };
  }

  const existing = await pool.query<ApplyJobRow>(
    `SELECT ${JOB_COLUMNS} FROM applybot_jobs
     WHERE user_id = $1 AND application_id = $2 AND status IN ('queued', 'running')`,
    [userId, applicationId],
  );
  if (existing.rows.length > 0) {
    return { kind: "already-active", job: mapJobRow(existing.rows[0]) };
  }
  return { kind: "not-found" };
}

/**
 * Claims the oldest queued job whose user has no job running, marking it
 * 'running'. Returns null when there is nothing claimable.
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
 * job_url is read in the same statement, joined on BOTH application id and
 * user id, so a job can only ever open its own user's application URL.
 */
export async function claimNextApplyJob(): Promise<ClaimedApplyJob | null> {
  try {
    const result = await getPool().query<{
      id: string;
      user_id: string;
      application_id: string;
      job_url: string | null;
    }>(
      `WITH next AS (
         SELECT j.id FROM applybot_jobs j
         WHERE j.status = 'queued'
           AND NOT EXISTS (
             SELECT 1 FROM applybot_jobs r WHERE r.user_id = j.user_id AND r.status = 'running'
           )
         ORDER BY j.created_at, j.id
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       ),
       claimed AS (
         UPDATE applybot_jobs j SET status = 'running', started_at = now()
         FROM next WHERE j.id = next.id
         RETURNING j.id, j.user_id, j.application_id
       )
       SELECT c.id, c.user_id, c.application_id, a.job_url
       FROM claimed c
       JOIN applications a ON a.id = c.application_id AND a.user_id = c.user_id`,
    );
    if (result.rows.length === 0) {
      return null;
    }
    const row = result.rows[0];
    return {
      id: row.id,
      userId: row.user_id,
      applicationId: row.application_id,
      jobUrl: row.job_url,
    };
  } catch (err) {
    if ((err as { code?: unknown }).code === "23505") {
      return null;
    }
    throw err;
  }
}

/** running -> succeeded. Returns false if the job was not running (e.g. reaped as stale). */
export async function markApplyJobSucceeded(
  jobId: string,
  result: ApplyJobResult,
): Promise<boolean> {
  const updated = await getPool().query(
    `UPDATE applybot_jobs SET status = 'succeeded', finished_at = now(), result = $2
     WHERE id = $1 AND status = 'running'`,
    [jobId, JSON.stringify(result)],
  );
  return updated.rowCount === 1;
}

/** running -> failed. Returns false if the job was not running. */
export async function markApplyJobFailed(jobId: string, error: string): Promise<boolean> {
  const updated = await getPool().query(
    `UPDATE applybot_jobs SET status = 'failed', finished_at = now(), error = $2
     WHERE id = $1 AND status = 'running'`,
    [jobId, error.slice(0, 2000)],
  );
  return updated.rowCount === 1;
}

/**
 * Fails every job that has been 'running' longer than `olderThanMs`.
 *
 * Needed because a worker that dies mid-job (crash, OOM-killed Chromium,
 * container restart) leaves its row 'running' forever, and the
 * one-running-per-user index would then block that user's queue forever.
 * Safe to call from any number of workers as long as `olderThanMs` is
 * comfortably longer than the longest a live job can take (the worker's
 * own timeouts bound that). Returns how many jobs were reaped.
 */
export async function failStaleRunningApplyJobs(olderThanMs: number): Promise<number> {
  const updated = await getPool().query(
    `UPDATE applybot_jobs
     SET status = 'failed', finished_at = now(),
         error = 'abandoned: still running after ' || $1::text || 'ms (worker died mid-job?)'
     WHERE status = 'running' AND started_at < now() - ($1::text || ' milliseconds')::interval`,
    [String(Math.trunc(olderThanMs))],
  );
  return updated.rowCount ?? 0;
}

export async function findApplyJob(jobId: string): Promise<ApplyJob | null> {
  const result = await getPool().query<ApplyJobRow>(
    `SELECT ${JOB_COLUMNS} FROM applybot_jobs WHERE id = $1`,
    [jobId],
  );
  return result.rows.length > 0 ? mapJobRow(result.rows[0]) : null;
}
