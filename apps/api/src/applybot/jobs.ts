import type { ApplicationStatus, StatusEventSource } from "@friendly-job-finder/shared";
import type { PoolClient } from "pg";
import { getPool } from "../db/client.js";
import {
  type SavedAnswerWrite,
  isStorableSavedAnswerLabel,
  upsertSavedAnswers,
} from "./saved-answers.js";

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
//   2b. `submit_attempted_at`, and the fact that it is WRITE-ONCE (ticket
//      a7c7578, design §5.3). The three guards above all key off `phase`,
//      and `phase` is freely rewritable: a statement that sets
//      `status='queued', phase='queued'` on a row that already submitted
//      satisfies every constraint c71be74 added. The sweep's `requeue`
//      branch is such a statement, correct only because of its CASE guard;
//      pause-and-resume is a second, and an operator "retry this job"
//      script would be a third. So the boundary now has a column of its
//      own, two CHECKs tying it to both `status` and `phase`, and a
//      BEFORE UPDATE trigger that refuses to change it once it is set.
//      The last one is the load-bearing part: a CHECK cannot see the OLD
//      row, so "once set, never cleared" is not expressible as a CHECK,
//      and without it a statement that clears all three columns together
//      passes both CHECKs and erases the fact of submission. See
//      migrations/1798700000000_applybot-pause-resume.ts.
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
//
// PAUSE AND RESUME (ticket a7c7578, design §5.3 and §6.8). `needs_human`
// now means THREE things, told apart by the phase and never by the reason
// string:
//
//   - pre-submit phase, submit_attempted_at NULL -> PAUSED. ApplyBot
//     stopped to ask the user something it is not allowed to guess.
//     Structurally resumable (resumeApplyJob), and a resume does NOT
//     consume a retry attempt: `attempts` bounds the CRASH loop, and a
//     user answering two questions in two rounds must not spend the
//     application's budget on having been asked.
//   - phase 'submitting' -> I may have submitted and I do not know.
//   - phase 'submitted'  -> it did submit and I could not record it.
//
// The last two are NEVER resumable, which is why resumeApplyJob's
// predicate names the pre-submit phases AND requires submit_attempted_at
// to be NULL, and why it never mentions that column in its SET list: a
// statement that cannot write the column cannot clear it.
// --------------------------------------------------------------------------

/**
 * Every value `applybot_jobs.status` can hold, and the single source for
 * `ApplyJobStatus` below -- see ticket 8a20944. Unlike `ApplyJobPhase`, this
 * type used to be a bare union with no runtime counterpart anywhere in the
 * repo: no status array, no `Record<ApplyJobStatus, ...>`, no switch, no
 * zod schema, no web badge/label map. That meant nothing could notice if
 * this type and the database's `applybot_jobs_status_check` CHECK
 * constraint drifted apart -- see test/applybot-crash-retry.test.ts's
 * "agrees with the database about which statuses exist" for why that
 * guard has to work this way (deriving the type from this array, rather
 * than maintaining a second hand-written list in the test) to actually
 * catch a value added to the type with the CHECK left alone, not only the
 * reverse.
 */
export const APPLY_JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "needs_human",
  "cancelled",
] as const;

export type ApplyJobStatus = (typeof APPLY_JOB_STATUSES)[number];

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

/**
 * WHO PUT THIS ROW ON THE QUEUE (ticket `a492791`, column added by migration
 * 1799700000000).
 *
 *   `'user'`     -- a signed-in user pressed "Apply with ApplyBot" on their
 *                   own application. The authenticated route
 *                   (src/applications/routes.ts) is the only thing in this
 *                   codebase that passes it.
 *   `'operator'` -- somebody typed a user's id at a command line
 *                   (scripts/applybot-enqueue.ts). There is no press behind
 *                   it, and "the user" and "whoever asked" are not the same
 *                   person.
 *
 * THIS IS NOT A LABEL FOR REPORTING. It is read per job by
 * `buildSubmissionDependencies`'s `userPresence`
 * (../submission/index.ts), which answers `"absent"` for anything that is
 * not `'user'` -- so an operator-originated job plans, records what it
 * would answer, and stops, exactly as a `prep_only` job does. It never
 * reaches `fill` and therefore never reaches `submit`.
 *
 * WHY A ROW COLUMN RATHER THAN A CHECK IN THE SCRIPT. A guard in
 * `scripts/applybot-enqueue.ts` protects `scripts/applybot-enqueue.ts`. The
 * failure this exists to stop is a SECOND script, written later, by someone
 * reproducing a bug -- "enqueue a job to reproduce the issue" is an
 * ordinary instruction, and this repository runs agents against it
 * routinely. A row that cannot submit is still a row that cannot submit
 * however it was created.
 *
 * `'user'` IS THE ONLY VALUE THAT CAN CAUSE A REAL SUBMISSION TO A REAL
 * EMPLOYER. Passing it from anywhere other than an authenticated route
 * means asserting that a specific human pressed a specific button, which
 * nothing outside a request can honestly claim.
 */
export type ApplyJobOrigin = "user" | "operator";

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
  /**
   * When this job crossed the submit boundary, or NULL if it never has.
   * WRITE-ONCE in the database: once set it can never be changed or
   * cleared, so no code path -- crash recovery, resume, or an operator
   * script written later -- can put a submitted application back on the
   * queue. Non-NULL for exactly the phases isPastSubmitBoundary() calls
   * past the boundary, which a CHECK enforces rather than a convention.
   */
  submitAttemptedAt: Date | null;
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
  /**
   * Who put this row on the queue (see `ApplyJobOrigin`). Read inside the
   * same locked statement that claims the row, and carried here rather than
   * re-queried, so `userPresence` is a pure function of the claimed row and
   * cannot answer about a different row than the one being worked.
   *
   * REQUIRED, NOT OPTIONAL, AND THAT IS DELIBERATE. Every construction site
   * -- production's claim and every fake in the suite -- has to say which
   * kind of row it is pretending to be, so "a user pressed this" is never
   * something a literal gets for free by omission.
   */
  origin: ApplyJobOrigin;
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
  submit_attempted_at: Date | null;
  result: ApplyJobResult | null;
  error: string | null;
}

const JOB_COLUMNS = `id, user_id, application_id, status, phase, attempts, created_at,
   started_at, finished_at, heartbeat_at, lease_id, submit_attempted_at, result, error`;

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
    submitAttemptedAt: row.submit_attempted_at,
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
 *
 * EXPORTED as of ticket 3aa8f47, for two readers: this module's own
 * findActiveApplyBotJobsForApplications (which reports to the dashboard
 * exactly what would be refused here, so the two must be scoped by one
 * constant and not two), and the drift guard in test/applications.test.ts
 * that compares this list against the live index definition read out of
 * pg_indexes. The guard reads the type from this array rather than
 * restating the three values, so a status added here with the migration
 * left alone fails too -- the same posture as APPLY_JOB_STATUSES above and
 * its CHECK-constraint guard.
 */
export const ACTIVE_STATUSES = ["queued", "running", "needs_human"] as const;
const ACTIVE_STATUS_SQL = ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");

export type EnqueueOutcome =
  | { kind: "enqueued"; job: ApplyJob }
  /** This application already has a queued or running job; that one is returned. */
  | { kind: "already-active"; job: ApplyJob }
  /**
   * `needs_human` -- and review of b3235ef found this doc comment used to
   * describe only ONE of the two real meanings that collapse into this
   * kind, which is exactly how the bug below shipped. There are two,
   * told apart by `job.phase` (see isPastSubmitBoundary):
   *
   *   - PRE-SUBMIT (phase in PRE_SUBMIT_PHASES): a PAUSE -- ApplyBot
   *     stopped to ask the user something (pauseApplyJobForQuestions).
   *     This one DOES show up in listApplyJobsNeedingInputForUser's
   *     "Needs your input" -- it's resumable, and answering it there is
   *     the resolution.
   *   - AT OR PAST THE SUBMIT BOUNDARY (phase 'submitting'/'submitted'):
   *     a previous attempt stopped and nobody knows whether it went
   *     through (recordApplyJobError at the boundary). This one does
   *     NOT show up in "Needs your input" -- listApplyJobsNeedingInput-
   *     ForUser filters to PRE_SUBMIT_PHASES only (see its own comment),
   *     because there is nothing to answer and no resume predicate for
   *     it. Any caller surfacing THIS kind must check `job.phase` itself
   *     rather than assuming "needs-human" always means "go answer it in
   *     Needs your input" -- see applications/routes.ts's enqueue route
   *     for the one that got this wrong until b3235ef's review caught it.
   *
   * Re-queuing is refused either way until the user's own resolution path
   * lets a fresh job take over. For the PRE-SUBMIT case, that path now
   * exists: answer the pause and resume it, or abandon it (ticket
   * 5774682, abandonApplyJob below). For the POST-BOUNDARY case, there is
   * still no resolution path at all -- and abandonApplyJob's own predicate
   * (status='needs_human' AND phase IN PRE_SUBMIT_PHASES AND
   * submit_attempted_at IS NULL) DELIBERATELY REFUSES this case rather
   * than providing it, because nobody may decide on the user's behalf
   * whether a job that may have submitted becomes requeueable. Resolving
   * this one is still open work (design doc §11.4's
   * resolveApplyJobAfterSubmit, not yet built).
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
 *
 * `origin` IS REQUIRED AND HAS NO DEFAULT HERE (ticket `a492791`). It is the
 * only thing that decides whether the row this inserts can ever reach the
 * fill phase, and therefore whether it can end with a real application sent
 * to a real employer -- so no caller gets to arrive at that by not thinking
 * about it. `'user'` is an assertion that a signed-in human pressed a
 * button, which only an authenticated request can honestly make; everything
 * else is `'operator'`. See `ApplyJobOrigin` above for the argument, and
 * ../submission/index.ts's `userPresence` for where the value is read.
 *
 * THE DATABASE DEFAULT IS THE OTHER WAY ROUND, ON PURPOSE -- migration
 * 1799700000000 leaves `origin` defaulting to `'operator'` -- so a row that
 * reaches the table without coming through this function is the kind that
 * cannot submit. The required parameter and that default are the same
 * decision at two layers and neither is redundant: this one is a compile
 * error, that one covers raw SQL.
 *
 * THE RE-READ BELOW DOES NOT FILTER ON `origin`, and that is not an
 * oversight. A second press on an application that already has an active
 * operator-originated job must report THAT job, not insert a parallel one --
 * the one-active-per-application index would refuse the insert anyway, and
 * returning `not-found` for a job that plainly exists would be a lie. What
 * the row's origin controls is whether it can fill, which is decided when it
 * is claimed, not here.
 */
export async function enqueueApplyJob(
  userId: string,
  applicationId: string,
  origin: ApplyJobOrigin,
): Promise<EnqueueOutcome> {
  const pool = getPool();
  const inserted = await pool.query<ApplyJobRow>(
    `INSERT INTO applybot_jobs (user_id, application_id, origin)
     SELECT user_id, id, $3::text FROM applications WHERE id = $2 AND user_id = $1
     ON CONFLICT (application_id) WHERE status IN (${ACTIVE_STATUS_SQL}) DO NOTHING
     RETURNING ${JOB_COLUMNS}`,
    [userId, applicationId, origin],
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
 * Ticket a7c7578 added two more backstops behind that one --
 * applybot_jobs_submitted_never_requeued and
 * applybot_jobs_submit_attempt_matches_phase -- plus a write-once trigger
 * on submit_attempted_at, and test/applybot-pause-resume.test.ts drops ALL
 * THREE together to show this clause still refuses the row on its own.
 * Nothing here reads or writes submit_attempted_at: a claimed row was
 * 'queued', and applybot_jobs_submitted_never_requeued makes the column
 * NULL on every queued row, so there is nothing to clear.
 *
 * job_url is read in the same statement, joined on BOTH application id and
 * user id, so a job can only ever open its own user's application URL.
 *
 * `origin` is read here too (ticket `a492791`), for the same reason and in
 * the same statement: it decides whether this claim may ever reach the fill
 * phase, and a value fetched by a later query would be a value about
 * whatever the row says then rather than about the row that was locked.
 */
export async function claimNextApplyJob(): Promise<ClaimedApplyJob | null> {
  try {
    const result = await getPool().query<{
      id: string;
      user_id: string;
      application_id: string;
      lease_id: string;
      attempts: number;
      origin: ApplyJobOrigin;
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
         RETURNING j.id, j.user_id, j.application_id, j.lease_id, j.attempts, j.origin
       )
       SELECT c.id, c.user_id, c.application_id, c.lease_id, c.attempts, c.origin, a.job_url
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
      // READ IN THE SAME LOCKED STATEMENT as everything else about this
      // claim (ticket `a492791`). Not re-queried afterwards: a second read
      // would be a second row-at-a-time decision about the same job, and
      // this value is what stands between an operator-typed row and a real
      // employer.
      origin: row.origin,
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
    `UPDATE applybot_jobs
     SET phase = $4,
         heartbeat_at = now(),
         -- submit_attempted_at is DERIVED FROM THE TARGET PHASE, in the
         -- same statement, rather than written by whichever step happens
         -- to remember to. §5.3 says "beginApplyJobSubmit is the only
         -- writer, set in the same statement as the phase step", and this
         -- is that rule expressed so it cannot be forgotten: any step --
         -- including one some later ticket adds -- lands a value that
         -- satisfies applybot_jobs_submit_attempt_matches_phase by
         -- construction, because the CASE below IS that constraint's left
         -- side written as an assignment.
         --
         -- coalesce, not a bare now(): the 'submitting' -> 'submitted'
         -- step must keep the instant the boundary was actually crossed.
         -- Writing now() there would also be REFUSED, because the column
         -- is write-once in the database (see the migration) -- so the
         -- trigger makes this spelling the only one that works, instead
         -- of the one you have to remember.
         submit_attempted_at = CASE WHEN $4 = ANY ($5::text[])
                                    THEN coalesce(submit_attempted_at, now())
                                    ELSE NULL END
     WHERE id = $1 AND lease_id = $2 AND status = 'running' AND phase = $3`,
    [jobId, leaseId, from, to, [...SUBMIT_BOUNDARY_PHASES]],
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

/**
 * §5.4's THIRD boundary reason, and the first one with a writer. The design
 * added it for the 4xx/5xx case -- where "I do not know" is true but
 * unhelpful, because we know more than that -- and then nothing could write
 * it: recordApplyJobError hardcoded UNKNOWN_SUBMIT_REASON as its prefix. It
 * is a function rather than a constant because the status is the whole
 * point of the message.
 *
 * Still `needs_human`, so the one-active-per-application index still blocks
 * re-enqueue until the user resolves it. The only thing this changes is
 * what the user is told, which is the difference between a useful question
 * and a shrug.
 */
export function employerServerAnsweredReason(httpStatus: number): string {
  return `The employer's server answered ${httpStatus}. ApplyBot did not retry, and does not know whether your application went through -- check before you try again.`;
}

/**
 * AN ERROR THROWN AT OR PAST THE SUBMIT BOUNDARY THAT KNOWS WHICH QUESTION
 * TO ASK (ticket 98c9697, child #8; design §5.4's "Reasons, so the three
 * needs_human cases ask different questions").
 *
 * `recordApplyJobError` already decides failed-vs-needs_human in SQL from
 * the phase, and takes the boundary sentence as an argument -- but until
 * this ticket nothing could choose that argument, so every post-boundary
 * stop said UNKNOWN_SUBMIT_REASON even when the employer's server had
 * answered and we knew what it said. This is how `submit` names the
 * sentence without the worker having to inspect the submission module:
 * ../applybot/worker.ts reads `boundaryReason` off the caught error and
 * passes it straight through.
 *
 * DECLARED HERE, with the three reason strings, and not in
 * submission/submit.ts: the worker must be able to recognise it, and the
 * worker deliberately knows nothing about the submission module (it owns
 * the ORDERING and holds no user data). jobs.ts is the module both already
 * depend on.
 *
 * It is still only a REASON. The status is decided by the phase, in SQL, as
 * it was before -- this cannot turn a post-boundary stop into a `failed`,
 * which is the thing §5.4 forbids outright ("when a design needs a new way
 * to write a status, that is the signal to re-read the design").
 */
export class ApplySubmitBoundaryError extends Error {
  constructor(
    message: string,
    readonly boundaryReason: string,
  ) {
    super(message);
    this.name = "ApplySubmitBoundaryError";
  }
}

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
  /**
   * The user-facing sentence to prefix when the job is AT OR PAST the
   * boundary. Defaults to UNKNOWN_SUBMIT_REASON, so no existing call site
   * changes and the phase -> status decision stays in the one SQL
   * statement below rather than being split across two recorders (§11.3
   * item 9). Pass employerServerAnsweredReason(status) when the employer's
   * server answered and we know what it said. Ignored for a pre-submit
   * job, whose error is the raw reason and whose status is 'failed'.
   */
  boundaryReason: string = UNKNOWN_SUBMIT_REASON,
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
    [jobId, leaseId, error.slice(0, 2000), [...PRE_SUBMIT_PHASES], boundaryReason],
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
           -- Cleared alongside phase, DEFENSIVELY (§11.3 item 3). It is a
           -- no-op today and a no-op cannot be rejected: the 'requeue'
           -- action is only ever chosen for phase = ANY($2) rows, where
           -- the column is already NULL, and NULL -> NULL is not a change
           -- the write-once trigger sees.
           --
           -- §11.3 ITEM 3'S REASON FOR THIS LINE IS BACKWARDS, and the
           -- instruction is right anyway -- see the migration's header (C)
           -- for the full argument. In short: without the clear, a widened
           -- predicate that swept a 'submitting' row in here would be
           -- REJECTED by applybot_jobs_submit_attempt_matches_phase, which
           -- is loud and safe; with it, that same widened predicate
           -- silently produces a clean queued row. What makes the clear
           -- safe is not this CASE but the write-once TRIGGER, which
           -- refuses to clear a column that actually holds a value. Do not
           -- remove the trigger and keep this line.
           submit_attempted_at = CASE a.action
                                   WHEN 'requeue' THEN NULL
                                   ELSE j.submit_attempted_at
                                 END,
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

// --------------------------------------------------------------------------
// PAUSE AND RESUME (ticket a7c7578, design §5.3 / §6.8).
//
// A pause is `needs_human` with a PRE-SUBMIT phase. It is told apart from
// the two post-boundary needs_human cases by the phase and by
// submit_attempted_at -- never by the reason string, which is a human
// sentence and cannot be a discriminator.
// --------------------------------------------------------------------------

/**
 * The USER-FACING control shapes a question can have (§6.8): what the user
 * is being asked to DO. Deliberately not ControlKind from
 * src/applybot/fields/types.ts, which describes what the extractor found in
 * the DOM; collapsing one into the other belongs to the ticket that
 * surfaces these. Must match applybot_job_questions' control_kind CHECK.
 */
export const APPLY_JOB_QUESTION_CONTROL_KINDS = [
  "text",
  "choice",
  "multi_choice",
  "file",
  "date",
] as const;

export type ApplyJobQuestionControlKind = (typeof APPLY_JOB_QUESTION_CONTROL_KINDS)[number];

/**
 * The real discriminant between the things this table stores (ticket
 * fa0a422, replacing the `options.length === 0` convention -- see
 * `isStructuralPauseQuestion` below and migration
 * 1798900000000_applybot-question-kind.ts; extended with `attestation` by
 * ticket 439cdbb and migration
 * 1799500000000_applybot-question-kind-attestation.ts):
 *
 *   - `field`       -- a question with a control shape and (where relevant)
 *                      options, which the user answers and ApplyBot
 *                      resumes with.
 *   - `structural`  -- a notice about the FORM, not one of its fields (a
 *                      multi-page flow, an unresolvable submit control):
 *                      no answer exists for it at all.
 *   - `attestation` -- one of the form's OWN controls, with a real visible
 *                      label like any `field` question, that
 *                      `fields/plan.ts` refuses unconditionally on every
 *                      plan (`never_attestation`, design §1 item 2). The
 *                      user may well answer it on the employer's form; what
 *                      makes it its own kind is that ANSWERING IT HERE CAN
 *                      NEVER HELP -- re-planning re-reads the same label and
 *                      refuses again, so a resume buys an identical
 *                      duplicate question and another field-mapping call
 *                      ($0.22-$0.24), forever, until the job is abandoned.
 *
 * WHY NOT JUST `structural` (ticket 439cdbb, the reviewer's own suggestion,
 * argued and declined). Routing an attestation to `structural` gets the
 * no-input rendering for free, but `structural` means "there is no form
 * field this came from at all" -- it is what licenses the dashboard to say
 * "this is about how the application itself is built". An attestation came
 * off a real control and carries that control's verbatim label, so the
 * sentence would be false exactly where the user is reading it, and the
 * dashboard would still need a second signal to tell the two notices apart.
 * One more value in the column that already IS the discriminant is smaller
 * than a convention layered on top of it.
 *
 * AND WHY `isStructuralPauseQuestion` STILL ANSWERS FALSE FOR IT: a
 * structural pause's Resume behaviour is not being changed by that ticket.
 * The two kinds are each unanswerable for their own reason and only one of
 * them is in that ticket's scope.
 *
 * Every caller of `pauseApplyJobForQuestions` must say which one a
 * question is; there is no default, in code or in the schema (the column
 * is NOT NULL with no default past this migration).
 */
export const APPLY_JOB_QUESTION_KINDS = ["field", "structural", "attestation"] as const;

export type ApplyJobQuestionKind = (typeof APPLY_JOB_QUESTION_KINDS)[number];

export interface ApplyJobQuestionOption {
  /** What the control carries for this choice. */
  value: string;
  /** What the user reads for this choice. */
  label: string;
}

/** A question to ask, as the caller supplies it. */
export interface ApplyJobQuestionDraft {
  /**
   * EXACTLY AS THE USER WOULD READ IT ON THE FORM (§6.8) -- not a
   * paraphrase and not an internal field name. The point of a pause is
   * that the user recognises what they are being asked.
   */
  questionText: string;
  controlKind: ApplyJobQuestionControlKind;
  /** The option list, for a choice; must be absent for anything else. */
  options?: readonly ApplyJobQuestionOption[] | null;
  /**
   * `field` or `structural` -- see ApplyJobQuestionKind's own comment.
   * Required, not defaulted: the caller is the one place that knows which
   * of the two it is building.
   */
  kind: ApplyJobQuestionKind;
  /**
   * The employer's own `maxlength`, where the control is `text` and has
   * one (ticket 5911aec). Absent for anything else -- same posture as
   * `options` above.
   */
  maxLength?: number | null;
  /**
   * True when the employer's box is a `<textarea>`, or a `maxLength` large
   * enough to be prose (ticket 5911aec, fields/vocabulary.ts's
   * `isMultilineTextControl`). Absent means false; never present for a
   * non-`text` control.
   */
  multiline?: boolean;
}

export interface ApplyJobQuestion extends ApplyJobQuestionDraft {
  id: string;
  jobId: string;
  userId: string;
  askedAt: Date;
  ordinal: number;
  options: readonly ApplyJobQuestionOption[] | null;
  maxLength: number | null;
  multiline: boolean;
  answer: unknown;
  answeredAt: Date | null;
}

interface ApplyJobQuestionRow {
  id: string;
  job_id: string;
  user_id: string;
  asked_at: Date;
  ordinal: number;
  question_text: string;
  control_kind: ApplyJobQuestionControlKind;
  options: ApplyJobQuestionOption[] | null;
  kind: ApplyJobQuestionKind;
  max_length: number | null;
  multiline: boolean;
  answer: unknown;
  answered_at: Date | null;
}

const QUESTION_COLUMNS = `id, job_id, user_id, asked_at, ordinal, question_text,
   control_kind, options, kind, max_length, multiline, answer, answered_at`;

function mapQuestionRow(row: ApplyJobQuestionRow): ApplyJobQuestion {
  return {
    id: row.id,
    jobId: row.job_id,
    userId: row.user_id,
    askedAt: row.asked_at,
    ordinal: row.ordinal,
    questionText: row.question_text,
    controlKind: row.control_kind,
    options: row.options,
    kind: row.kind,
    maxLength: row.max_length,
    multiline: row.multiline,
    answer: row.answer,
    answeredAt: row.answered_at,
  };
}

/**
 * THE APPLICATION-STATUS SIDE OF A PAUSE (ticket 483bb56).
 *
 * Nicole, twice: "If it needs input, the status on those jobs should change
 * to the needs action status" -- and again, "when something needs the
 * user's input from ApplyBot, I want that job card's status to get
 * updated." Before this ticket, a pause left `status_events` untouched: the
 * application's own status column -- the half of this product Nicole calls
 * the reason it is an app at all -- said nothing about the thing actually
 * blocking the user.
 *
 * `source: 'applybot'` is new (migration 1799600000000): neither a person,
 * an email, nor the live search engine wrote this row, so none of the
 * three existing sources describe it honestly.
 *
 * THE GUARD, AND WHY IT IS NARROWER THAN THE THREE STATUSES THE TICKET
 * NAMES. "Pausing must not overwrite a terminal status the user set
 * themselves -- not interested, rejected, offer." The straightforward
 * reading of that is an exclusion list naming three values. This is a
 * narrower, stricter ALLOWLIST instead: a pause only writes `needs_action`
 * when the application's current status is `backlog`, or has no status
 * history at all (which no production creator of an application can
 * produce -- see ApplicationWithCurrentStatus's own doc comment in
 * src/db/queries.ts -- but a bare `createApplication` call, as several
 * test fixtures use, can). Everything else -- not just the three named
 * terminal statuses, but also `applied`, `heard_back`, `interviewing`, and
 * idempotently `needs_action` itself -- is left untouched.
 *
 * This is deliberately more conservative than the ticket's own list: an
 * application ApplyBot is somehow running against that already reads
 * `applied` (the user submitted it some other way while the job was
 * in flight, say) should not be dragged BACKWARD to `needs_action` any
 * more than a `rejected` one should be overwritten. `backlog` is the one
 * status a pause can honestly supersede, because it is also the only
 * status this codebase's funnel treats as "nothing has happened yet" --
 * exactly the condition a pause is reporting out of.
 *
 * NOT REUSED FROM src/email/import/status-updates.ts's
 * `isTerminalApplicationStatus`/`isLegalEmailStatusTransition`, on purpose:
 * that rule treats `offer` as non-terminal (rank 5 in its funnel, so a
 * later `rejected` can legally supersede it), which is the opposite of
 * what THIS ticket asks for. Reusing it here would mean "protect offer"
 * silently stops being true. The two rules serve different callers asking
 * different questions and must not be collapsed into one.
 */
const APPLYBOT_PAUSE_ELIGIBLE_STATUS: ApplicationStatus = "backlog";

const APPLYBOT_STATUS_SOURCE: StatusEventSource = "applybot";

/**
 * Writes `status_events` for a pause or a resume, inside the CALLER's own
 * transaction and on the CALLER's own client -- this function never opens
 * its own connection or transaction, because the whole point is for the
 * application-status write to live or die with the `applybot_jobs` write
 * that motivated it.
 *
 * `FOR UPDATE` on the `applications` row first, exactly like
 * markApplicationNotInterested and the email status-update path (both in
 * src/db/queries.ts / src/email/import/store.ts): two concurrent writers to
 * this application's status_events (an email import, a dismiss, another
 * ApplyBot job on the same application after an abandon) must not both read
 * the same "current status" snapshot and both decide they are allowed to
 * write. The lock serializes them; the second one re-reads under its own
 * transaction, after the first has committed.
 *
 * `detected_at` uses the same `GREATEST(now(), max(existing))` expression
 * every other status write in this codebase uses, computed inside the SQL
 * statement rather than round-tripped through JS (see
 * markApplicationNotInterested's doc comment for why the round trip would
 * truncate sub-millisecond precision and could let this row sort BEFORE an
 * existing one instead of after it).
 *
 * Returns whether a row was written, purely so callers' own comments/tests
 * can assert on it without a second read.
 *
 * `eligibleFrom` is handed both the current STATUS and the current SOURCE
 * (ticket 483bb56, `opus` review round 1) -- not status alone. The status
 * `needs_action` is not unique to this module: `scripts/import-tracker.ts`
 * maps Claude Duet's `need` stage to `status: "needs_action", source:
 * "manual"` -- somewhere in her tracker export (126 rows total; the
 * `need`-stage subset is unknown and necessarily much smaller) -- and
 * `enqueueApplyJob` has no status precondition, so one of those rows can
 * sit under a live ApplyBot job. A predicate that reads only
 * `current === "needs_action"` cannot tell her hand-imported "needs my
 * action" apart from this module's own pause -- resumeApplyJob's guard
 * needs the source too, specifically so it only ever clears a row IT wrote.
 */
async function writeApplyBotStatusEvent(
  client: Pick<PoolClient, "query">,
  applicationId: string,
  status: ApplicationStatus,
  eligibleFrom: (
    current: ApplicationStatus | null,
    currentSource: StatusEventSource | null,
  ) => boolean,
): Promise<boolean> {
  await client.query("SELECT 1 FROM applications WHERE id = $1 FOR UPDATE", [applicationId]);
  const latest = await client.query<{ status: string; source: string }>(
    "SELECT status, source FROM status_events WHERE application_id = $1 ORDER BY detected_at DESC, id DESC LIMIT 1",
    [applicationId],
  );
  const current = (latest.rows[0]?.status ?? null) as ApplicationStatus | null;
  const currentSource = (latest.rows[0]?.source ?? null) as StatusEventSource | null;
  if (!eligibleFrom(current, currentSource)) {
    return false;
  }
  await client.query(
    `INSERT INTO status_events (application_id, status, source, detected_at)
     VALUES (
       $1, $2, $3,
       GREATEST(now(), (SELECT max(detected_at) FROM status_events WHERE application_id = $1))
     )`,
    [applicationId, status, APPLYBOT_STATUS_SOURCE],
  );
  return true;
}

export type PauseApplyJobOutcome = "paused" | "not-owned";

/**
 * Stops a job to ask the user something, which is the only kind of stop
 * that is resumable. The job becomes `needs_human` with its phase
 * UNCHANGED -- so it stays pre-submit, so resumeApplyJob's predicate can
 * find it -- and the questions are written to applybot_job_questions.
 *
 * Returns "not-owned" when the row did not move: the lease was recovered,
 * the job is not running, or -- the case that matters -- the job is AT OR
 * PAST THE SUBMIT BOUNDARY. A stop past the boundary is not a pause, it is
 * an unknown submit, and it must go through recordApplyJobError so the
 * user is told we do not know whether the application went through. The
 * phase filter here is what makes the two impossible to confuse, and it is
 * an allowlist for the same fail-closed reason the claim predicate is.
 *
 * `error` stays the one-line human summary that
 * applybot_jobs_error_explains_status requires; the structured questions
 * live in their own table (§6.8).
 *
 * ORDER INSIDE THE TRANSACTION IS LOAD-BEARING: the applybot_jobs row is
 * updated FIRST and the question rows inserted SECOND -- parent before
 * child, matching the order scripts/reset-user.ts takes its FOR UPDATE
 * locks in. Inserting the children first would take a tuple lock on
 * nothing and then want FOR KEY SHARE on the applybot_jobs row its FK
 * references, which is exactly the child-then-parent shape that produced a
 * measured 40P01 in ticket d09a192. Do not reorder these two statements.
 *
 * The question rows take their `user_id` from the UPDATE's own RETURNING,
 * never from a caller-supplied argument: with the composite FK
 * (job_id, user_id) -> applybot_jobs (id, user_id) a mismatched pair would
 * be rejected anyway, but not being able to express one is better than
 * being told off for it.
 */
export async function pauseApplyJobForQuestions(
  jobId: string,
  leaseId: string,
  summary: string,
  questions: readonly ApplyJobQuestionDraft[],
): Promise<PauseApplyJobOutcome> {
  if (questions.length === 0) {
    // A pause with nothing to answer is a job the user can never release:
    // needs_human blocks re-enqueue, and resume has no trigger. Caught
    // here rather than in the schema because the schema cannot see "this
    // job has no questions" at the moment the job row is written.
    throw new Error(
      "pauseApplyJobForQuestions needs at least one question: a pause with nothing to answer leaves the job needs_human with no way for the user to release it. Use recordApplyJobError for a stop that is not a question.",
    );
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const paused = await client.query<{ user_id: string; application_id: string }>(
      `UPDATE applybot_jobs
       SET status = 'needs_human',
           finished_at = now(),
           error = $3,
           lease_id = NULL,
           heartbeat_at = NULL
       WHERE id = $1 AND lease_id = $2 AND status = 'running'
         AND phase = ANY ($4::text[])
       RETURNING user_id, application_id`,
      [jobId, leaseId, summary.slice(0, 2000), [...PRE_SUBMIT_PHASES]],
    );
    if (paused.rows.length === 0) {
      await client.query("ROLLBACK");
      return "not-owned";
    }
    const userId = paused.rows[0].user_id;
    const applicationId = paused.rows[0].application_id;
    // Ticket 483bb56: move the application to 'needs_action' so the
    // dashboard's own status column says what is actually blocking the
    // user, not just the needs-input card further down the page. See
    // writeApplyBotStatusEvent's and APPLYBOT_PAUSE_ELIGIBLE_STATUS's doc
    // comments for the guard and why it is narrower than the three
    // statuses the ticket names. Written in THIS transaction, same as the
    // job-row update above: a pause that records on the job but not on the
    // application (or vice versa) would be the exact "half the state"
    // defect this ticket exists to fix.
    await writeApplyBotStatusEvent(
      client,
      applicationId,
      "needs_action",
      // Source does not matter here: a 'backlog' row is eligible to become
      // 'needs_action' whoever wrote it (search, manual -- scripts/
      // import-tracker.ts's 'backlog'/'short' mapping -- or an earlier
      // applybot resume; 'email' never writes 'backlog' at all --
      // statusForCategory only ever returns 'rejected' or 'applied', see
      // src/email/import/status-category.ts) -- the allowlist is on STATUS
      // alone. See resumeApplyJob's own guard for why ITS predicate cannot
      // make the same simplification.
      (current) => current === null || current === APPLYBOT_PAUSE_ELIGIBLE_STATUS,
    );
    // One statement for every question, through jsonb_to_recordset rather
    // than parallel unnest() arrays: an array OF jsonb has to be encoded as
    // a Postgres array literal containing escaped JSON, which is a second
    // quoting layer to get wrong for no gain.
    //
    // `ordinal` orders the questions WITHIN THE JOB, not within this pause,
    // and it CONTINUES from whatever the job has already asked -- a job can
    // pause more than once (the user answers, it runs on, it gets stuck
    // again), and each pause's questions belong after the previous pause's
    // rather than renumbering from 1 on top of them. That is also what
    // makes applybot_job_questions_one_per_ordinal a real invariant rather
    // than a bug waiting for the second pause: the ordering of a job's
    // questions is total. asked_at cannot do this job -- every row in one
    // pause is written by the same statement at the same instant.
    //
    // The max() is read inside the same transaction that has already
    // UPDATEd the applybot_jobs row to needs_human, and a concurrent pause
    // of the same job would have to find it 'running' to get that far, so
    // there is no interleaving that could hand out the same ordinal twice.
    await client.query(
      `INSERT INTO applybot_job_questions
         (job_id, user_id, ordinal, question_text, control_kind, options, kind,
          max_length, multiline)
       SELECT $1, $2,
              (SELECT coalesce(max(ordinal), 0) FROM applybot_job_questions WHERE job_id = $1)
                + q.ordinal,
              q.question_text, q.control_kind, q.options, q.kind,
              q.max_length, q.multiline
       FROM jsonb_to_recordset($3::jsonb)
         AS q(ordinal integer, question_text text, control_kind text, options jsonb, kind text,
              max_length integer, multiline boolean)`,
      [
        jobId,
        userId,
        JSON.stringify(
          questions.map((question, index) => ({
            ordinal: index + 1,
            question_text: question.questionText,
            control_kind: question.controlKind,
            options: question.options ?? null,
            kind: question.kind,
            max_length: question.maxLength ?? null,
            multiline: question.multiline ?? false,
          })),
        ),
      ],
    );
    await client.query("COMMIT");
    return "paused";
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** This user's questions for this job, oldest first. */
export async function listApplyJobQuestions(
  userId: string,
  jobId: string,
): Promise<ApplyJobQuestion[]> {
  const result = await getPool().query<ApplyJobQuestionRow>(
    `SELECT ${QUESTION_COLUMNS} FROM applybot_job_questions
     WHERE job_id = $1 AND user_id = $2
     ORDER BY ordinal`,
    [jobId, userId],
  );
  return result.rows.map(mapQuestionRow);
}

/**
 * This user's jobs currently waiting on them, newest pause first (ticket
 * b1f1a40, child #6). "Waiting on them" is exactly the pause predicate
 * resumeApplyJob already uses -- `needs_human` AND a PRE-SUBMIT phase --
 * so a job past the submit boundary (an unknown or unrecorded submit,
 * §5.4) never shows up here: that is a different kind of needs_human, with
 * no question to answer and no resume, and surfacing it as "needs your
 * input" would be a lie. See jobs.ts's own header comment on the three
 * meanings of needs_human.
 *
 * `finished_at` is when the pause happened (pauseApplyJobForQuestions sets
 * it in the same statement that sets status), so ordering by it descending
 * is "most recently paused first" -- the one a user who just watched
 * ApplyBot stop is most likely looking for.
 */
export async function listApplyJobsNeedingInputForUser(userId: string): Promise<ApplyJob[]> {
  const result = await getPool().query<ApplyJobRow>(
    `SELECT ${JOB_COLUMNS} FROM applybot_jobs
     WHERE user_id = $1 AND status = 'needs_human' AND phase = ANY ($2::text[])
     ORDER BY finished_at DESC NULLS LAST, created_at DESC`,
    [userId, [...PRE_SUBMIT_PHASES]],
  );
  return result.rows.map(mapJobRow);
}

/**
 * This user's own queue depth right now (ticket b3235ef, child #7) --
 * what the dashboard's calm queue display and the per-row button's
 * "Apply with ApplyBot" / "Add to ApplyBot queue" label both read.
 *
 * Deliberately `queued`/`running` ONLY, not `needs_human`: a job parked
 * there is not something the bot is actively working through, it is
 * stalled waiting on the user (see ACTIVE_STATUSES's own comment above),
 * and "Needs your input" (child #6, listApplyJobsNeedingInputForUser)
 * already surfaces it. Counting it here would report the bot as "busy"
 * -- and tell every OTHER row's button to say "Add to ApplyBot queue" --
 * while the bot is in fact doing nothing, which is exactly the global/
 * per-application asymmetry this ticket has to pick a side of: "busy" is
 * global across this user's buttons, and it answers "is the bot moving
 * right now", not "does this user have a stuck application somewhere".
 *
 * `applicationIds` (ticket c7b29e1) is the answer to that SECOND, PER-
 * APPLICATION question -- every application_id with a `queued` or
 * `running` job of this user's right now. Added because the global
 * counts above cannot answer "is THIS row the one that's already
 * queued" at all: Nicole pressed "Apply with ApplyBot" on the same
 * application repeatedly (the database's own `ON CONFLICT` refused every
 * duplicate -- no data was harmed, b3235ef's own double-press test pins
 * that), but the UI had no way to tell her it had already happened,
 * because `queuedCount`/`runningCount` are just numbers with no
 * application attached. Same `queued`/`running`-only scope as the counts
 * above, for the same reason: a `needs_human` application isn't "already
 * queued", it's stuck.
 *
 * THAT SCOPE IS UNCHANGED, BUT ITS LAST CLAUSE IS RETIRED (ticket
 * 3aa8f47). This comment used to go on: "and it keeps offering its OWN
 * 'Apply with ApplyBot' button disabled-free so the user can see the 409
 * and go resolve it in 'Needs your input' -- this field must not disable
 * that row's button by mistake." Nicole's own dogfooding overruled that:
 * "those should be disabled whenever any of them are involved in the apply
 * bot." A button whose only outcome is a 409 is the clickable-but-does-
 * nothing shape c5a5100 removed elsewhere, and "press it to find out" is
 * not how the state should be discovered.
 *
 * What did NOT change is this function: disabling a `needs_human` row is
 * NOT done by widening these counts -- that would report the bot as busy
 * while it is doing nothing, which is the asymmetry b3235ef and 78a59aa
 * both settled. It is done by findActiveApplyBotJobsForApplications below,
 * scoped to ACTIVE_STATUSES, carried on each row of GET /applications.
 */
export async function getApplyBotQueueStatusForUser(
  userId: string,
): Promise<{ queuedCount: number; runningCount: number; applicationIds: string[] }> {
  const result = await getPool().query<{
    status: "queued" | "running";
    count: string;
    applicationId: string;
  }>(
    `SELECT status, count(*)::text AS count, application_id AS "applicationId"
     FROM applybot_jobs
     WHERE user_id = $1 AND status IN ('queued', 'running')
     GROUP BY status, application_id`,
    [userId],
  );
  let queuedCount = 0;
  let runningCount = 0;
  const applicationIds: string[] = [];
  for (const row of result.rows) {
    const count = Number(row.count);
    if (row.status === "queued") {
      queuedCount += count;
    } else {
      runningCount += count;
    }
    applicationIds.push(row.applicationId);
  }
  return { queuedCount, runningCount, applicationIds };
}

/**
 * THE PER-APPLICATION ANSWER TO "can this be enqueued at all", for a whole
 * page of applications in ONE query -- ticket 3aa8f47.
 *
 * GET /applications carries the result of this on every row
 * (`activeApplyBotJob`), which is what lets the dashboard disable "Apply
 * with ApplyBot" on a row ApplyBot already has instead of offering a button
 * whose only possible outcome is a 409.
 *
 * WHY NOT getApplyBotQueueStatusForUser's `applicationIds` (ticket
 * c7b29e1), which already answers something that sounds like this. That
 * field is `queued`/`running` ONLY, deliberately and permanently: "busy"
 * there answers "is the bot moving right now", and 78a59aa re-affirmed that
 * a `needs_human` job must not make it true. So it covers two of the three
 * statuses that actually BLOCK an enqueue and will never cover the third.
 * This function is scoped to ACTIVE_STATUSES -- the index predicate itself
 * -- and so cannot disagree with what enqueueApplyJob will do.
 *
 * ONE QUERY FOR THE PAGE, not one per row, same posture (and for the same
 * `?limit=1000` reason) as findApplicationIdsWithPostings in
 * src/db/queries.ts. At most one row can come back per application: that is
 * the applybot_jobs_one_active_per_application unique index, which is also
 * why this returns a Map of one summary rather than a list per application.
 * `MAX(...)` is NOT used to enforce that -- nothing here needs to, and
 * quietly collapsing two rows would hide a broken index instead of letting
 * it surface.
 *
 * Scoped to `user_id` as well as the ids: the caller has already proven the
 * applications are this user's, so this is defence in depth, and it is also
 * what makes the index on (user_id, ...) -- rather than a full scan --
 * available to the planner.
 */
export interface ActiveApplyBotJobSummary {
  applicationId: string;
  /** Always one of ACTIVE_STATUSES -- the query filters to exactly those. */
  status: (typeof ACTIVE_STATUSES)[number];
  /**
   * See isPastSubmitBoundary. MEANINGFUL ONLY WITH `status` -- always false
   * for 'queued' (the applybot_jobs_queued_is_pre_submit CHECK constrains
   * exactly that status), but TRUE for a 'running' job past
   * beginApplyJobSubmit, whose phase is 'submitting'. Corrected after this
   * ticket's third review measured it; the full reasoning, and what it means
   * for a reader, is on ApplicationApplyBotJobResponse in packages/shared.
   */
  pastSubmitBoundary: boolean;
}

export async function findActiveApplyBotJobsForApplications(
  userId: string,
  applicationIds: readonly string[],
): Promise<Map<string, ActiveApplyBotJobSummary>> {
  if (applicationIds.length === 0) return new Map();

  const result = await getPool().query<{
    applicationId: string;
    status: (typeof ACTIVE_STATUSES)[number];
    phase: string;
  }>(
    `SELECT application_id AS "applicationId", status, phase
     FROM applybot_jobs
     WHERE user_id = $1
       AND application_id = ANY($2::uuid[])
       AND status IN (${ACTIVE_STATUS_SQL})`,
    [userId, [...applicationIds]],
  );

  const byApplication = new Map<string, ActiveApplyBotJobSummary>();
  for (const row of result.rows) {
    byApplication.set(row.applicationId, {
      applicationId: row.applicationId,
      status: row.status,
      pastSubmitBoundary: isPastSubmitBoundary(row.phase),
    });
  }
  return byApplication;
}

/**
 * THE PER-APPLICATION ANSWER TO "what did ApplyBot's last run do, when it
 * did not send anything" -- ticket 843d8d9, the sibling of
 * findActiveApplyBotJobsForApplications just above and carried on the same
 * GET /applications row (`lastApplyBotOutcome`).
 *
 * WHY IT EXISTS AT ALL, which is the whole ticket. A `failed` job's `error`
 * was rendered NOWHERE. `applybot_jobs_error_explains_status` (migration
 * 1797300000000) guarantees every `failed` row HAS a sentence -- `status
 * NOT IN ('failed', 'needs_human') OR error IS NOT NULL` -- and nothing
 * read it: this endpoint's only ApplyBot field is scoped to
 * ACTIVE_STATUSES, and `failed` is not one of those, so the sentence
 * ApplyBot wrote landed on a row no screen showed. Nicole lost two
 * evenings to that ("it just sorta disappeared"), and the PM had to read
 * the sentence out of the database for her.
 *
 * THE TWO KINDS, AND WHY THEY SHARE ONE FIELD. Both are a finished job
 * that sent NOTHING to the employer, which is the one fact the user was
 * missing in each case:
 *
 *   - `failed`: the worker stopped pre-submit. `recordApplyJobError`'s own
 *     CASE makes this status reachable ONLY pre-submit (past the boundary
 *     it writes `needs_human` instead), so a `failed` row provably never
 *     crossed the boundary. The sentence is the job's own `error`, which
 *     this function passes through untouched -- the ticket is about that
 *     sentence being READABLE, not about writing a new one.
 *
 *   - `succeeded` with `submit_attempted_at IS NULL`: the job ran to
 *     completion and never reached `step.submit`. This is the `prep_only`
 *     shape (and the `prepared-only` destination decline, and any
 *     `origin: 'operator'` row -- see ApplyJobOrigin), which marks itself
 *     `succeeded` having typed nothing. That is the OTHER half of the same
 *     confusion, and the half Nicole hit most recently: a Palantir job
 *     that read a form, typed nothing, and reported success.
 *
 * `submit_attempted_at IS NULL` IS THE LOAD-BEARING SIGNAL for the second
 * kind, and it is the strongest one this schema has: the column is
 * WRITE-ONCE in the database (trigger, migration 1798700000000,
 * `ENABLE ALWAYS`) and CHECK-tied to the phase
 * (`(submit_attempted_at IS NOT NULL) = (phase IN ('submitting',
 * 'submitted'))`). So NULL is not an inference about what the worker
 * happened to do -- it is the database's own statement that the job never
 * crossed the submit boundary, and `beginApplyJobSubmit` is awaited before
 * `step.submit` runs (worker.ts's runSubmission, property 2). Keying the
 * copy on this rather than on `phase` or on `result` is deliberate:
 * `ApplyJobResult` is navigation-level only (finalUrl/pageTitle/
 * httpStatus) and says nothing about whether anything was typed or sent.
 *
 * WHAT IT DELIBERATELY DOES NOT COVER, and this is ticket 8d6db9b's,
 * parked by Nicole: a job stopped AT or PAST the submit boundary is
 * `needs_human`, not `failed`, and is therefore excluded here by the
 * status filter rather than by an extra condition. Her decision is that
 * such a row offers nothing, because "nobody may decide on the user's
 * behalf whether a job that may have submitted becomes requeueable" --
 * and a notice that said "nothing was sent" would be the one claim that
 * state cannot honestly make. The row already carries "ApplyBot stopped on
 * this one" on its disabled button; this field adds nothing to it.
 *
 * LATEST JOB ONLY, not every failure ever. `DISTINCT ON (application_id)`
 * with `created_at DESC` takes the most recent job and then asks what it
 * was, so a failure FOLLOWED by a fresh queued/running/succeeded-and-
 * submitted job reports nothing -- the notice clears itself the moment the
 * user tries again, which is what keeps it from accumulating on a row
 * forever. The filter is applied in TypeScript rather than in the WHERE
 * clause on purpose: filtering in SQL would make this "the latest job that
 * LOOKS like this", which would resurrect a months-old failure sitting
 * underneath a newer successful submission.
 *
 * ONE QUERY FOR THE PAGE, same `?limit=1000` reason as
 * findActiveApplyBotJobsForApplications and findApplicationIdsWithPostings;
 * and scoped to `user_id` as well as the ids for the same defence-in-depth
 * and index-availability reasons as that function gives.
 */
export interface LastApplyBotOutcomeSummary {
  applicationId: string;
  /**
   * Which of the two "finished, sent nothing" shapes this was. NOT a
   * status: `succeeded-without-submitting` is a `succeeded` row, and the
   * distinction it draws (did anything reach the employer) is one `status`
   * alone cannot answer.
   */
  kind: "failed" | "succeeded-without-submitting";
  /**
   * The job's own sentence, passed through untouched. NON-NULL for
   * `failed` -- applybot_jobs_error_explains_status guarantees it -- and
   * NULL for `succeeded-without-submitting`, where the job recorded no
   * error because nothing went wrong: it did what it was asked, and what
   * it was asked did not include sending anything.
   */
  error: string | null;
  finishedAt: Date | null;
}

export async function findLastApplyBotOutcomesForApplications(
  userId: string,
  applicationIds: readonly string[],
): Promise<Map<string, LastApplyBotOutcomeSummary>> {
  if (applicationIds.length === 0) return new Map();

  const result = await getPool().query<{
    applicationId: string;
    status: ApplyJobStatus;
    error: string | null;
    finishedAt: Date | null;
    submitAttempted: boolean;
  }>(
    `SELECT DISTINCT ON (application_id)
            application_id AS "applicationId",
            status,
            error,
            finished_at AS "finishedAt",
            (submit_attempted_at IS NOT NULL) AS "submitAttempted"
       FROM applybot_jobs
      WHERE user_id = $1
        AND application_id = ANY($2::uuid[])
      ORDER BY application_id, created_at DESC, id DESC`,
    [userId, [...applicationIds]],
  );

  const byApplication = new Map<string, LastApplyBotOutcomeSummary>();
  for (const row of result.rows) {
    // `failed` is pre-submit by construction (recordApplyJobError's CASE),
    // so it needs no submitAttempted check of its own -- asserting it here
    // would restate that invariant in a second place. The `succeeded` arm
    // checks the column because that is the ONLY thing separating a job
    // that submitted from one that never tried.
    if (row.status === "failed") {
      byApplication.set(row.applicationId, {
        applicationId: row.applicationId,
        kind: "failed",
        error: row.error,
        finishedAt: row.finishedAt,
      });
    } else if (row.status === "succeeded" && !row.submitAttempted) {
      byApplication.set(row.applicationId, {
        applicationId: row.applicationId,
        kind: "succeeded-without-submitting",
        // Deliberately not row.error: a succeeded row's error is NULL (the
        // CHECK does not require one and nothing writes one), and reading
        // it here would invite a reader to think there might be a sentence.
        error: null,
        finishedAt: row.finishedAt,
      });
    }
  }
  return byApplication;
}

/**
 * THE STRUCTURAL-PAUSE SENTINEL (ticket b1f1a40, design §6.8, following up
 * on af70329's note that §6.8's "question text exactly as the user would
 * read it on the form" cannot apply to a structural pause -- a multi-page
 * form or an unresolvable submit control is about the form's SHAPE, not
 * one of its fields).
 *
 * SUPERSEDED BY TICKET fa0a422: `isStructuralPauseQuestion` below used to
 * tell a structural notice apart from a field question by a CONVENTION --
 * `control_kind = 'choice'` with a PRESENT, EMPTY `options` array -- which
 * was never expressible in the schema. `b1f1a40`'s own review found the
 * gap by mutation: deleting questionDraftFor's `&& question.options.length
 * > 0` guard (which is what keeps an ordinary boolean field question from
 * being written with `options: []`) survived every apps/api test, because
 * nothing pinned the one invariant the old `isStructuralPauseQuestion`
 * depended on.
 *
 * fa0a422 replaced the convention with a real column,
 * `applybot_job_questions.kind` (`'field' | 'structural'`, NOT NULL, CHECK-
 * constrained -- see migration 1798900000000_applybot-question-kind.ts).
 * `isStructuralPauseQuestion` now reads `kind` and nothing else: the two
 * signals CAN disagree (a structural row with a non-empty `options`, or a
 * field row with an empty one) and `kind` always wins.
 *
 * `STRUCTURAL_PAUSE_OPTIONS` stays as the PRESENTATION choice it always
 * was for a structural notice's `options` -- a present, empty array reads
 * more honestly on the wire than an absent one for something that is a
 * `controlKind: "choice"` with no choices to render -- but it is no
 * longer load-bearing for telling the two kinds apart. `kind` is.
 */
export const STRUCTURAL_PAUSE_OPTIONS: readonly ApplyJobQuestionOption[] = [];

/**
 * True for a pause "question" that is not about one of the form's fields
 * at all. Reads `kind` ONLY (ticket fa0a422) -- `controlKind` and `options`
 * are deliberately not inspected here any more, so a row where the two
 * signals disagree (a `structural` row with a non-empty `options` array,
 * or a `field` row with an empty one) still reads correctly from `kind`
 * alone. See STRUCTURAL_PAUSE_OPTIONS' comment above for how this used to
 * work and why that was a real gap.
 */
export function isStructuralPauseQuestion(question: Pick<ApplyJobQuestionDraft, "kind">): boolean {
  return question.kind === "structural";
}

/**
 * True for a pause question that came off one of the form's OWN controls
 * but which this product refuses unconditionally on every plan -- an
 * accuracy attestation, a privacy-notice acknowledgement, a pre-approval
 * (design §1 item 2; `fields/plan.ts`'s `never_attestation`). Ticket
 * 439cdbb.
 *
 * Reads `kind` ONLY, for the same reason `isStructuralPauseQuestion` does:
 * the label is matched ONCE, by the planner, and nothing downstream gets to
 * re-decide it from the question text. A second reading of
 * `ATTESTATION_PHRASES` -- in this file, in the route, or in the dashboard
 * -- is the convention fa0a422 removed, re-introduced one layer up.
 *
 * WHAT IT IS FOR, which is NOT "hide the question": the dashboard still
 * shows the employer's wording verbatim. It is for not offering the user a
 * control whose answer the server will never read, and not offering Resume
 * as though pressing it could get past it.
 */
export function isAttestationPauseQuestion(question: Pick<ApplyJobQuestionDraft, "kind">): boolean {
  return question.kind === "attestation";
}

/**
 * THE RESUME-CHOICE QUESTION'S TEXT, and the reason it lives in this file
 * rather than beside its producer (ticket 6dbe783).
 *
 * `submission/index.ts`'s `askWith` writes this as the `questionText` of
 * the one `field` question ApplyBot AUTHORS ITSELF -- every other `field`
 * question is an employer's own wording, copied off their form (§6.8). Two
 * layers need to agree on it: the producer, which writes the row, and
 * `submission/index.ts`'s `findAnsweredResumeChoice`, which has to find
 * that row again among a job's accumulated questions when the job resumes
 * (ticket 988c9c9). One exported constant is what makes that agreement a
 * fact rather than a coincidence between two string literals.
 *
 * 6dbe783 moved it here for a DIFFERENT reader -- `isNotYetActionableQuestion`,
 * the "answerable but nothing consumes the answer yet" predicate -- which
 * ticket 988c9c9 deleted, because the answer is consumed now. The constant
 * stays in this file: `jobs.ts` owns the question row, and submission/
 * imports rather than re-exports so there is one place to look.
 */
export const RESUME_CHOICE_QUESTION_TEXT =
  "Which resume should ApplyBot send with this application?";

export interface ApplyJobQuestionAnswerInput {
  questionId: string;
  /** Whatever the user gave, stored faithfully (design §4.3) -- never normalised, bucketed or validated against a vocabulary this layer invents. */
  answer: unknown;
  /**
   * DID THE USER TICK "SAVE THIS ANSWER FOR FUTURE APPLICATIONS"? (Ticket
   * 6aff263, Nicole's decision `d27018f`.)
   *
   * **THIS IS A CONSENT RECORD, NOT A PREFERENCE.** `551ddf0` already
   * reuses an answer on the next planning pass of the SAME application,
   * and needs nothing from the user to do it: they typed it into that very
   * form. This field is the only thing that authorises the answer to reach
   * a DIFFERENT employer, and `true` here is the user saying so, beside
   * that question, in a box `0974a0b` renders checked by default.
   *
   * REQUIRED, WITH NO DEFAULT, AND THAT IS DELIBERATE. An optional field
   * would default to one of the two answers for every caller that forgot
   * it -- `false` silently loses a consent the user gave, `true` silently
   * invents one they did not. TypeScript makes every caller say which.
   * `routes.ts`'s `parseAnswers` rejects a non-boolean on the wire with a
   * 400 for the same reason (ticket `0974a0b`'s review added that check
   * for this ticket to rely on).
   *
   * WHAT `true` DOES NOT MEAN: that the answer is saved. See
   * `answerApplyJobQuestions` for the four kinds of question whose answer
   * is never stored for reuse however this field is set.
   */
  saveForFutureApplications: boolean;
}

/**
 * Of the questions this user just answered, which answers may be STORED
 * FOR REUSE on a future application (ticket 6aff263)?
 *
 * FOUR REFUSALS, EACH STRUCTURAL, AND THIS IS THE FIRST OF TWO INDEPENDENT
 * GUARDS ON THESE FOUR CLASSES. The second is in the planner
 * (`consumeSavedAnswer` in fields/plan.ts), which refuses the same classes
 * again from the live control -- so a row that somehow existed still could
 * not fill anything.
 *
 * WHAT THIS FUNCTION DOES *NOT* GUARD, stated because an earlier version of
 * this comment implied otherwise and the `fable` review of 6aff263 caught
 * it: a COMPANY-SPECIFIC question. Nothing here re-runs
 * `classifyQuestionReuse` -- the ticket put write-time classification out of
 * scope -- so on the write side the UI withholding the checkbox
 * (`offerSaveForFutureApplications`, routes.ts) is the ONLY guard, not one
 * of three, and a direct API client bypasses it. What catches such a row
 * afterwards is narrower than a full re-classification: `consumeSavedAnswer`
 * refuses it only where the question names the employer whose form is being
 * filled NOW, or trips a layer-2 phrase. A question that is about one
 * employer without saying so -- "Who referred you?" -- is caught by neither,
 * which `fields/reuse.ts` already records as layer 3's unclosed job.
 *
 *  - NOT `field` KIND. A `structural` row is a notice about the form with
 *    no control behind it, and an `attestation` is a question this product
 *    will never answer on anyone's behalf -- Nicole scoped saving to
 *    general questions and excluded attestations explicitly, and `a4fd1a7`
 *    settled that there is no "unless" clause on never-attest. An
 *    attestation answer stored here would be an answer waiting for a
 *    planner bug to find it.
 *  - `file` CONTROL KIND. The card renders a file question as a plain
 *    "attach this yourself" notice with nothing wired to an answer, so
 *    there is no typed answer to save; `offerSaveForFutureApplications`
 *    (routes.ts) withholds the checkbox for the same reason.
 *  - APPLYBOT'S OWN RESUME QUESTION. `chooseResume` owns that answer and
 *    resolves it against the current attempt's own resume list; a saved
 *    copy of it would be a second, staler authority on which file to send.
 *    Nicole also deferred the resume question from this feature
 *    explicitly: "we'll deal with the resume question later."
 *  - A LABEL THAT CANNOT BE A KEY -- empty, or too long to index. See
 *    `isStorableSavedAnswerLabel`.
 *
 * Exported so the rule can be tested as a rule, rather than only through a
 * database round trip.
 */
export function isSaveableAnswerRow(row: {
  questionText: string;
  kind: ApplyJobQuestionKind;
  controlKind: ApplyJobQuestionControlKind;
}): boolean {
  if (row.kind !== "field") return false;
  if (row.controlKind === "file") return false;
  if (row.questionText.trim() === RESUME_CHOICE_QUESTION_TEXT) return false;
  return isStorableSavedAnswerLabel(row.questionText);
}

/**
 * Records the user's answers to a paused job's questions (ticket b1f1a40,
 * design §4.3's "(question text, control shape, the user's answer)"
 * tuple -- this is the write side of it).
 *
 * Scoped by `userId` AND `jobId` AND the job's own pause state, all three
 * in the one UPDATE: a question row already carries its owner (`user_id`,
 * FK-enforced to agree with its job, same composite-key argument
 * migration 1798700000000 makes for `applybot_job_plans`), but writing an
 * answer onto a job that has since moved on -- resumed, succeeded, failed,
 * or crossed the submit boundary -- would be recording an answer to a
 * question nothing is waiting on any more. The `j.status`/`j.phase` join
 * makes that a no-op (rowCount 0 for that id) rather than a write that
 * silently lands on a stale row.
 *
 * Returns how many of the given answers were actually written -- fewer
 * than `answers.length` means some ids did not resolve to one of this
 * user's OUTSTANDING questions on this PAUSED job (wrong id, someone
 * else's question, or the job moved on between the dashboard loading and
 * this request). The caller decides what that means for its response; this
 * function does not throw for it; a `questionId` that fails to parse as a
 * uuid DOES throw (a Postgres 22P02), since that is a malformed request
 * rather than a stale one.
 *
 * TICKET b26ada9: the route used to discard this return value entirely
 * and always answer 200, so a user whose job had already moved on --
 * cancelled, succeeded, failed, or resumed, all of which fail the
 * `j.status`/`j.phase` join above -- was told their answer saved when
 * nothing was written. routes.ts now reads this count: **a result of 0 is
 * the route's only signal that the job is no longer answerable**, so
 * anything that makes this function return a non-zero count on a no-op
 * write (or anything that makes the route stop checking it) reintroduces
 * that bug. Do not change this into a function that swallows its own
 * zero.
 *
 * NOT RESTRICTED TO UNANSWERED QUESTIONS: a user may update an earlier
 * answer before resuming (deliberately useful if they just mis-typed
 * something) -- see applybot_job_questions_answer_is_stamped's
 * biconditional, which this satisfies the same way `pauseApplyJobForQuestions`
 * does, by writing `answer` and `answered_at` in the same statement.
 *
 * TICKET 6aff263: IT ALSO WRITES THE CONSENT RECORD, IN ONE TRANSACTION
 * WITH THE ANSWER. Every answer the user ticked "save this answer for
 * future applications" beside -- and that `isSaveableAnswerRow` agrees is
 * saveable at all -- is upserted into `applybot_saved_answers`, which is
 * what later lets a DIFFERENT employer's form be filled from it.
 *
 * THE TRANSACTION IS THE POINT, and it is why this function stopped being
 * a single pooled `query`. An answer written without its consent record
 * silently loses a permission the user granted; a consent record written
 * without its answer is a saved answer whose source the user never
 * actually gave. Neither state is describable in this feature, so neither
 * is reachable: both writes commit together or neither does.
 *
 * IT STILL RETURNS A COUNT OF ANSWERS, NOT OF SAVES, and that distinction
 * is load-bearing for the caller (see the b26ada9 note above): a user who
 * answers three questions and saves none has written three answers, and
 * the route must answer 200. The count comes from the UPDATE's own
 * `RETURNING` rows, which is the same number `rowCount` used to report.
 */
export async function answerApplyJobQuestions(
  userId: string,
  jobId: string,
  answers: readonly ApplyJobQuestionAnswerInput[],
): Promise<number> {
  if (answers.length === 0) return 0;
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{
      question_text: string;
      kind: ApplyJobQuestionKind;
      control_kind: ApplyJobQuestionControlKind;
      answer: unknown;
      ordinal: number;
      save_for_future_applications: boolean;
    }>(
      `UPDATE applybot_job_questions q
     SET answer = a.answer, answered_at = now()
     FROM jsonb_to_recordset($3::jsonb)
       AS a(id uuid, answer jsonb, save_for_future_applications boolean),
          applybot_jobs j
     WHERE q.id = a.id
       AND q.job_id = $2
       AND q.user_id = $1
       AND j.id = q.job_id
       AND j.status = 'needs_human'
       AND j.phase = ANY ($4::text[])
     RETURNING q.question_text, q.kind, q.control_kind, q.answer, q.ordinal,
               a.save_for_future_applications`,
      [
        userId,
        jobId,
        JSON.stringify(
          answers.map((a) => ({
            id: a.questionId,
            answer: a.answer,
            save_for_future_applications: a.saveForFutureApplications,
          })),
        ),
        [...PRE_SUBMIT_PHASES],
      ],
    );
    await upsertSavedAnswers(client, userId, saveableAnswersFrom(result.rows));
    await client.query("COMMIT");
    return result.rows.length;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * The answers from one write that are to be SAVED FOR FUTURE APPLICATIONS
 * (ticket 6aff263), deduplicated by label.
 *
 * READ OFF THE UPDATE'S OWN `RETURNING`, NOT OFF THE REQUEST. The request
 * carries a question id and a flag; everything the save rule needs -- the
 * question text that becomes the key, the `kind` and `control_kind` that
 * decide whether it is saveable at all -- is on the ROW, and the row is the
 * only thing that knows which of the given ids actually belonged to one of
 * this user's outstanding questions on this paused job. Reading the request
 * instead would let a stale or foreign question id contribute a saved
 * answer whose answer was never written anywhere.
 *
 * DEDUPLICATED BY LABEL, LAST ORDINAL WINNING, BECAUSE THE UPSERT CANNOT
 * AFFECT ONE ROW TWICE. A single form can render two controls under the
 * same label (`priorAnswersByLabel`'s comment: two "Please explain" boxes
 * is an ordinary form), so one request can answer two questions whose text
 * is identical -- and `INSERT ... ON CONFLICT DO UPDATE` raises
 * `ON CONFLICT DO UPDATE command cannot affect row a second time` when two
 * of its source rows collide on the conflict target. Picking the highest
 * ordinal is the same "last answered wins" rule the planner applies within
 * a job.
 *
 * EXPORTED SO THE TIE-BREAK CAN BE TESTED AS A RULE, the same move
 * `isSaveableAnswerRow` makes and for a sharper reason: the order
 * `RETURNING` hands rows back in is the UPDATE's scan order, which Postgres
 * does not promise. A test driving this through the database therefore
 * cannot tell "the highest ordinal won" from "the rows happened to arrive
 * in that order" -- found by mutation, which inverted the comparison below
 * and survived a round trip. Called with a deliberately scrambled list, the
 * rule has something to fail.
 *
 * **AND THE SAVED ANSWER IT PRODUCES WILL NEVER MATCH THAT FORM AGAIN**,
 * which is deliberate rather than a gap: `savedAnswersByLabel` drops any
 * label the current inventory renders more than once, so a duplicated
 * label stores a row that this form cannot consume. It can still match a
 * DIFFERENT employer's form that renders the label once, which is a
 * question the user answered and asked to keep.
 */
export function saveableAnswersFrom(
  rows: readonly {
    question_text: string;
    kind: ApplyJobQuestionKind;
    control_kind: ApplyJobQuestionControlKind;
    answer: unknown;
    ordinal: number;
    save_for_future_applications: boolean;
  }[],
): SavedAnswerWrite[] {
  const byLabel = new Map<string, { ordinal: number; write: SavedAnswerWrite }>();
  for (const row of rows) {
    if (!row.save_for_future_applications) continue;
    if (
      !isSaveableAnswerRow({
        questionText: row.question_text,
        kind: row.kind,
        controlKind: row.control_kind,
      })
    ) {
      continue;
    }
    const label = row.question_text.trim();
    const existing = byLabel.get(label);
    if (existing !== undefined && existing.ordinal >= row.ordinal) continue;
    byLabel.set(label, {
      ordinal: row.ordinal,
      write: { questionText: label, answer: row.answer },
    });
  }
  return [...byLabel.values()].map((entry) => entry.write);
}

export type ResumeApplyJobOutcome =
  | { kind: "resumed"; job: ApplyJob }
  /**
   * No job of this user's with that id is in a resumable state. Covers
   * "not yours", "does not exist", "not paused" and -- the one worth
   * naming -- "paused past the submit boundary", which is not a pause at
   * all. Deliberately one outcome: distinguishing them would tell a caller
   * whether someone else's job id exists.
   */
  | { kind: "not-resumable" };

/**
 * Puts a paused job back on the queue after the user has answered.
 *
 * THE PREDICATE IS THE WHOLE FUNCTION (§5.3):
 *
 *     status = 'needs_human'
 *     AND phase = ANY(PRE_SUBMIT_PHASES)
 *     AND submit_attempted_at IS NULL
 *
 * ...plus `user_id`, so a job id belonging to someone else is simply not
 * found. All three clauses are load-bearing and none is redundant:
 * `status` keeps this from resurrecting a succeeded or failed job, `phase`
 * is the same fail-closed allowlist the claim predicate uses, and
 * `submit_attempted_at IS NULL` is the one that still holds if a phase is
 * ever added to PRE_SUBMIT_PHASES by mistake.
 *
 * IT NEVER MENTIONS submit_attempted_at IN ITS SET LIST, and that is
 * deliberate rather than an omission: a statement that does not write the
 * column cannot clear it. Combined with the write-once trigger, there is
 * no spelling of "resume" -- here or in any later operator script -- that
 * can put a submitted application back on the queue.
 *
 * RESUME IS NOT AN ENQUEUE. It updates the existing row, so the
 * one-active-per-application index is never challenged and the user cannot
 * double-apply by pressing the button again while a job waits on them
 * (ACTIVE_STATUSES includes 'needs_human' for exactly that reason).
 *
 * RESUME DOES NOT CONSUME AN ATTEMPT. `attempts` is incremented by
 * claimNextApplyJob and bounded by MAX_APPLY_JOB_ATTEMPTS, and it exists
 * to stop a posting that KILLS THE WORKER from cycling forever. A pause is
 * not a failure, so the resume gives the attempt back: the next claim's
 * +1 cancels this -1, and a user who answers three questions in three
 * rounds still has the whole crash-retry budget. `greatest(..., 0)` keeps
 * applybot_jobs_attempts_non_negative satisfied if this is ever reached
 * with attempts already 0.
 *
 * THE APPLICATION-STATUS SIDE OF A RESUME (ticket 483bb56), and why it
 * restores to `backlog` specifically. `needs_action` must not strand
 * forever -- Nicole's status column has to say what is actually true once
 * the question is answered, same as it does once the question is asked.
 * `backlog` is not a guess: `pauseApplyJobForQuestions`'s own guard (see
 * `APPLYBOT_PAUSE_ELIGIBLE_STATUS`) is the ONLY writer of an
 * `applybot`-sourced `needs_action` row, and it only ever writes one when
 * the status immediately before it was `backlog` (or, for a status-less
 * test fixture, nothing at all -- treated the same way the rest of this
 * codebase treats a null current status, as "below the funnel"). So IF the
 * row this function is about to clear is one THIS module wrote, the status
 * it superseded was always `backlog` -- that part of the argument is sound
 * and needs no correction.
 *
 * WHAT THAT ARGUMENT DOES NOT PROVE, CORRECTED after `opus` review round 1
 * reproduced the gap: "the only writer of an applybot-sourced needs_action
 * row" says nothing about whether THIS row, right now, IS one.
 * `needs_action` the STATUS is not exclusive to this module --
 * `scripts/import-tracker.ts` maps Claude Duet's `need` stage to
 * `status: "needs_action", source: "manual"` -- somewhere in her tracker
 * export (126 rows total; the `need`-stage subset is unknown and
 * necessarily much smaller) -- and `enqueueApplyJob` has no status
 * precondition, so one of those rows can sit under a live ApplyBot job. A
 * guard that reads only `current === "needs_action"` cannot tell her
 * hand-imported "needs my action" apart from this module's own pause, and
 * the first version of this function demonstrated exactly that: it resumed
 * cleanly and then silently demoted a `manual`-sourced `needs_action` row
 * to `backlog`, attributed to `applybot`, on a row indistinguishable in
 * shape from one of her real rows. The premise the guard actually needs is narrower --
 * **this row's `source` is `applybot`** -- which is what
 * `writeApplyBotStatusEvent`'s `eligibleFrom` predicate below checks
 * alongside the status. Checking status alone was the bug; checking source
 * is the fix.
 *
 * GUARDED THE SAME WAY THE PAUSE WRITE IS (status), PLUS A SOURCE CHECK
 * PAUSE DOES NOT NEED: this only fires if the application's CURRENT status
 * is still `needs_action` AND its source is `applybot`, at the moment of
 * resume. Three reasons that matters, not one:
 *
 *   1. Idempotency. `resumeApplyJob`'s own predicate (`status =
 *      'needs_human'`) already makes a second call on the SAME job a no-op
 *      before this code ever runs -- the UPDATE above matches zero rows
 *      and the function returns early. This guard covers the case that
 *      isn't: a DIFFERENT job on the same application (abandon, then
 *      re-enqueue, then pause again without an intervening resume) could
 *      find the application already at `needs_action` from the first
 *      pause: nothing here duplicates that.
 *   2. Something else may have legitimately moved the application OFF
 *      `needs_action` while the job sat paused -- an email import
 *      advancing it to `applied` (`needs_action` is non-terminal in that
 *      ranking), or the user dismissing it to `not_interested` via the
 *      same DISMISSIBLE_STATUSES path markApplicationNotInterested uses.
 *      Resume must not regress either of those back to `backlog` just
 *      because the job it was watching is now unblocked.
 *   3. THE SOURCE CHECK, specifically: a `needs_action` row this module
 *      never wrote (the tracker import, above) must never be touched by a
 *      resume -- there is no prior status to "restore" for a row ApplyBot
 *      did not put there, and clearing it would misrepresent a status
 *      Nicole set by hand as something ApplyBot undid.
 *
 * Wrapped in a transaction with the job-row UPDATE for the same reason
 * pauseApplyJobForQuestions's two writes share one: a resume that moves
 * the job but not the application (or the reverse) is exactly the
 * half-written state this ticket exists to rule out.
 */
export async function resumeApplyJob(
  userId: string,
  jobId: string,
): Promise<ResumeApplyJobOutcome> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<ApplyJobRow>(
      `UPDATE applybot_jobs
       SET status = 'queued',
           phase = 'queued',
           attempts = greatest(attempts - 1, 0),
           started_at = NULL,
           finished_at = NULL,
           error = NULL,
           result = NULL,
           lease_id = NULL,
           heartbeat_at = NULL
       WHERE id = $1
         AND user_id = $2
         AND status = 'needs_human'
         AND phase = ANY ($3::text[])
         AND submit_attempted_at IS NULL
       RETURNING ${JOB_COLUMNS}`,
      [jobId, userId, [...PRE_SUBMIT_PHASES]],
    );
    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      return { kind: "not-resumable" };
    }
    const job = mapJobRow(result.rows[0]);
    await writeApplyBotStatusEvent(
      client,
      job.applicationId,
      APPLYBOT_PAUSE_ELIGIBLE_STATUS,
      // SOURCE IS LOAD-BEARING HERE, unlike the pause write above: a
      // 'needs_action' row is not unique to this module.
      // scripts/import-tracker.ts writes status='needs_action',
      // source='manual' for Claude Duet's 'need' stage -- somewhere in her
      // tracker export (126 rows total; the 'need'-stage subset is unknown
      // and necessarily much smaller) -- and enqueueApplyJob has no status
      // precondition, so one of those rows can sit under a live ApplyBot
      // job. Checking status alone would let a resume silently demote her
      // own hand-imported "needs my action" to 'backlog' and attribute the
      // change to 'applybot' -- on her real rows, not a fixture. Requiring
      // BOTH conditions restricts this write to "a row THIS module wrote
      // and is now undoing", never "a needs_action row of unknown origin
      // that happens to still be there."
      (current, currentSource) =>
        current === "needs_action" && currentSource === APPLYBOT_STATUS_SOURCE,
    );
    await client.query("COMMIT");
    return { kind: "resumed", job };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// --------------------------------------------------------------------------
// ABANDON (ticket 5774682, following up on b1f1a40/a7c7578's pause-and-
// resume and b3235ef's enqueue route).
//
// THE PROBLEM THIS EXISTS FOR, measured rather than assumed (see the
// ticket's PM addendum): resumeApplyJob's `-1` and claimNextApplyJob's `+1`
// on `attempts` cancel exactly, by design (jobs.ts:971's comment on resume
// not consuming an attempt). That is correct for a job pausing on
// ANSWERABLE questions -- a user who answers three questions in three
// rounds must keep the whole crash-retry budget. It is a problem for a
// STRUCTURAL pause (a multi-page form, an unresolvable submit control):
// there is nothing to answer, so every press of Resume re-plans, pauses
// again at the same place, costs nothing from `attempts`, and
// `applybot_job_questions` grows an ordinal-continuing copy of the same
// notice forever. Nothing else in the system bounds that loop. Abandon is
// the bound: it gives the user a way to end the attempt instead of being
// stuck re-pressing a button that can never resolve it.
// --------------------------------------------------------------------------

export type AbandonApplyJobOutcome =
  | { kind: "abandoned"; job: ApplyJob }
  /**
   * No job of this user's with that id is in an abandonable state. Covers
   * "not yours", "does not exist", "not paused" and "paused past the
   * submit boundary" -- deliberately one outcome, the same posture
   * ResumeApplyJobOutcome takes and for the same reason: distinguishing
   * them would tell a caller whether someone else's job id exists.
   */
  | { kind: "not-abandonable" };

/**
 * The durable, human-readable record of why this job ended -- written for
 * the same reason every other terminal transition in this file writes one
 * (§6.8's "it writes down what happened"), even though the schema does not
 * REQUIRE it for `cancelled` the way it does for `failed`/`needs_human`
 * (see migration 1799200000000's header on why that CHECK was deliberately
 * left unchanged).
 */
export const ABANDONED_REASON =
  "Ended by the user before ApplyBot could finish. No application was submitted.";

/**
 * Ends a structural pause on the user's own say-so, with NO WORKER LEASE --
 * the whole point, since the user does not have one and should not need
 * one. Moves the job to `cancelled` (see migration 1799200000000 for why
 * that is a new status rather than a reuse of `failed`) and, because
 * `cancelled` is not in ACTIVE_STATUSES, the application becomes
 * enqueueable again the instant this commits -- the same
 * applybot_jobs_one_active_per_application index that blocked a second
 * enqueue while this row was `needs_human` simply stops matching it.
 *
 * THE PREDICATE IS THE WHOLE FUNCTION, same shape and same reasoning as
 * resumeApplyJob's (§5.3):
 *
 *     status = 'needs_human'
 *     AND phase = ANY(PRE_SUBMIT_PHASES)
 *     AND submit_attempted_at IS NULL
 *
 * ...plus `user_id`, so a job id belonging to someone else is simply not
 * found -- the same composite scoping every route in this file uses, and
 * the same 404-indistinguishable-from-not-found posture the caller (see
 * routes.ts) gives it. All three non-ownership clauses are load-bearing:
 * `status` keeps this from "abandoning" a job that already finished on its
 * own, `phase` is the fail-closed allowlist the claim predicate and
 * resumeApplyJob both use, and `submit_attempted_at IS NULL` is the one
 * that still holds even if a phase is ever added to PRE_SUBMIT_PHASES by
 * mistake. Together they are also exactly the acceptance criterion "refused
 * from `running` and from any post-submit-boundary state": `running` fails
 * the `status` clause, and every post-submit-boundary needs_human job fails
 * BOTH the `phase` clause (its phase is 'submitting'/'submitted', never a
 * member of PRE_SUBMIT_PHASES) and the `submit_attempted_at` clause (it is
 * never NULL there -- that is what crossing the boundary means).
 *
 * NEVER WRITES submit_attempted_at, deliberately, same reasoning as
 * resumeApplyJob: a statement that does not mention the column cannot clear
 * it, and the column is write-once in the database besides (migration
 * 1798700000000's trigger) -- so there is no spelling of abandon, here or
 * later, that could un-submit a job that actually crossed the boundary.
 *
 * DOES NOT TOUCH applybot_job_questions OR applybot_job_plans (ticket
 * scope, "Out"): the record of what ApplyBot asked and decided stays,
 * exactly as it is after any other terminal transition. Only the job row
 * moves.
 *
 * THE APPLICATION-STATUS SIDE OF AN ABANDON (ticket 483bb56, `opus` review
 * round 2). Abandon is the SECOND of exactly two exits from `needs_human` --
 * resumeApplyJob is the first, and its guard already restores `backlog`
 * when it clears a row this module wrote. Before this fix, abandon moved
 * the JOB to `cancelled` and never touched the APPLICATION at all, so a
 * pause-authored `needs_action` row simply stayed there forever: the user
 * presses "End this application", the job is gone, and the status column
 * still reads "Needs your input" with no job behind it to answer. Found by
 * `opus`'s review and reproduced here before fixing (same shape its repro
 * found: `[{"status":"backlog","source":"search"},
 * {"status":"needs_action","source":"applybot"}]`, job `cancelled`,
 * status stuck at `needs_action`).
 *
 * THE GUARD IS IDENTICAL TO resumeApplyJob's, for the identical reason:
 * only clear a `needs_action` row this module itself wrote --
 * `current === "needs_action" && currentSource === APPLYBOT_STATUS_SOURCE`.
 * A `manual`-sourced `needs_action` row (scripts/import-tracker.ts's
 * `need` mapping) must be left alone here exactly as resumeApplyJob leaves
 * it alone -- abandoning a job sitting under one of those rows is not a
 * reason to touch a status Nicole set by hand.
 *
 * Wrapped in a transaction with the job-row UPDATE for the same reason
 * pauseApplyJobForQuestions's and resumeApplyJob's writes each share one:
 * an abandon that moves the job but not the application is exactly the
 * half-written state this ticket exists to rule out.
 *
 * OUT OF SCOPE, DELIBERATELY: the COPY on the "End this application"
 * button itself -- ticket `23ac101` is the separate problem that the
 * button can read as withdrawing an application the user has, in the
 * meantime, actually applied to by hand. This fix is only the STATUS
 * write; it does not touch, and should not be read as resolving, that
 * copy question.
 */
export async function abandonApplyJob(
  userId: string,
  jobId: string,
): Promise<AbandonApplyJobOutcome> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<ApplyJobRow>(
      `UPDATE applybot_jobs
       SET status = 'cancelled',
           finished_at = now(),
           error = $4,
           lease_id = NULL,
           heartbeat_at = NULL
       WHERE id = $1
         AND user_id = $2
         AND status = 'needs_human'
         AND phase = ANY ($3::text[])
         AND submit_attempted_at IS NULL
       RETURNING ${JOB_COLUMNS}`,
      [jobId, userId, [...PRE_SUBMIT_PHASES], ABANDONED_REASON],
    );
    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      return { kind: "not-abandonable" };
    }
    const job = mapJobRow(result.rows[0]);
    await writeApplyBotStatusEvent(
      client,
      job.applicationId,
      APPLYBOT_PAUSE_ELIGIBLE_STATUS,
      (current, currentSource) =>
        current === "needs_action" && currentSource === APPLYBOT_STATUS_SOURCE,
    );
    await client.query("COMMIT");
    return { kind: "abandoned", job };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function findApplyJob(jobId: string): Promise<ApplyJob | null> {
  const result = await getPool().query<ApplyJobRow>(
    `SELECT ${JOB_COLUMNS} FROM applybot_jobs WHERE id = $1`,
    [jobId],
  );
  return result.rows.length > 0 ? mapJobRow(result.rows[0]) : null;
}
