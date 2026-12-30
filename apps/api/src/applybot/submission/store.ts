import type { ApplyBotPlanRecord, ApplyBotSubmitObservation } from "@friendly-job-finder/shared";
import { getPool } from "../../db/client.js";
import type { ClaimedApplyJob } from "../jobs.js";

/**
 * THE DURABLE PLAN (design §5.1 "plan's output is durable and is the whole
 * deliverable of `prep_only`", §6.8's last bullet, §7.2).
 *
 * `applybot_job_plans` was created by child #3 (migration
 * 1798700000000) and nothing has written to it until this ticket. One row
 * per job: what ApplyBot DECIDED to put in each control, so the user sees
 * what it decided and not only what it got stuck on.
 *
 * WHY THIS SQL IS HERE AND NOT IN ../jobs.ts: jobs.ts owns the job's
 * LIFECYCLE -- the phases, the lease, the submit boundary -- and the design
 * names it as child #3's file. The plan is this ticket's own artifact, and
 * keeping its one statement next to the code that produces it means a
 * reader of `plan.ts` can see what durable means here without changing
 * files. If a later ticket adds reads of this table for the dashboard
 * (child #6), moving both into one module is a cut-and-paste.
 *
 * `user_id` IS PASSED, AND THAT IS SAFE HERE for the reason the migration
 * gives: the composite foreign key `(job_id, user_id) -> applybot_jobs
 * (id, user_id)` means a row CANNOT name a different user than its job's
 * owner. A mismatched pair is rejected by the database, not trusted to
 * whoever wrote the INSERT.
 */
export async function recordApplyJobPlan(
  job: ClaimedApplyJob,
  record: ApplyBotPlanRecord,
): Promise<void> {
  await getPool().query(
    // ON CONFLICT, because a pre-submit job is freely retriable (jobs.ts's
    // PRE_SUBMIT_PHASES) and attempt 2 reads the form again from a blank
    // browser context. The table's primary key says one plan per job --
    // "a second plan for the same job would be a second answer to 'what did
    // it decide'" -- so the later attempt REPLACES the earlier answer
    // rather than appending a second one.
    //
    // created_at moves with it: it is when this plan was decided, and the
    // retention sweep the migration describes scans by age. The redaction
    // stamp is cleared for the same reason -- the stored values are fresh
    // again, so a stamp claiming they had been stripped would be false.
    `INSERT INTO applybot_job_plans (job_id, user_id, plan)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (job_id) DO UPDATE
       SET plan = EXCLUDED.plan,
           created_at = now(),
           identity_redacted_at = NULL`,
    [job.id, job.userId, JSON.stringify(record)],
  );
}

/** This job's recorded plan, or null if it never got as far as building one. */
export async function findApplyJobPlan(jobId: string): Promise<ApplyBotPlanRecord | null> {
  const result = await getPool().query<{ plan: ApplyBotPlanRecord }>(
    "SELECT plan FROM applybot_job_plans WHERE job_id = $1",
    [jobId],
  );
  return result.rows.length > 0 ? result.rows[0].plan : null;
}

/**
 * DESIGN §5.4'S OBSERVATION RECORD (ticket 98c9697, child #8), written by
 * `submit` on every outcome other than a clean positive.
 *
 * SCOPED TO THE LEASE, like every other write a worker makes to its own
 * job's row. A worker whose job was recovered out from under it writes
 * nothing -- the new owner is responsible for the row, and a diagnostic
 * from a worker that no longer owns the job would be a second, contradictory
 * account of the same attempt.
 *
 * NOT `ON CONFLICT`-shaped and not additive: a job crosses the submit
 * boundary at most once, ever (the write-once `submit_attempted_at`
 * trigger, migration 1798700000000), so there is exactly one submission to
 * observe per row and nothing to append to.
 *
 * THE UPDATE DOES NOT MENTION `submit_attempted_at`, which matters more
 * than it looks: the write-once trigger is `BEFORE UPDATE OF
 * submit_attempted_at`, so a statement that does not name that column does
 * not fire it at all. This write therefore cannot interact with the one
 * guarantee the whole boundary rests on.
 */
export async function recordApplyJobSubmitObservation(
  job: ClaimedApplyJob,
  observation: ApplyBotSubmitObservation,
): Promise<void> {
  await getPool().query(
    `UPDATE applybot_jobs
        SET submit_observation = $3::jsonb
      WHERE id = $1 AND lease_id = $2`,
    [job.id, job.leaseId, JSON.stringify(observation)],
  );
}

/** This job's observation record, or null if its submit never produced one. */
export async function findApplyJobSubmitObservation(
  jobId: string,
): Promise<ApplyBotSubmitObservation | null> {
  const result = await getPool().query<{ submit_observation: ApplyBotSubmitObservation | null }>(
    "SELECT submit_observation FROM applybot_jobs WHERE id = $1",
    [jobId],
  );
  return result.rows.length > 0 ? result.rows[0].submit_observation : null;
}
