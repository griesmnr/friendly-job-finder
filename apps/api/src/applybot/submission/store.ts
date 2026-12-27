import type { ApplyBotPlanRecord } from "@friendly-job-finder/shared";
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
