import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Adds `'cancelled'` to `applybot_jobs.status` -- the abandon route (ticket
 * 5774682, child #9 of epic 7dfa30b, following up on b3235ef's child #7).
 *
 * WHY A NEW STATUS RATHER THAN REUSING AN EXISTING ONE. The PM's addendum on
 * 5774682 asked exactly this question before dispatch: "reuse `cancelled`
 * if the CHECK already allows it from `needs_human`, or add one." It does
 * not -- `applybot_jobs_status_check` (set by 1797300000000) is
 * `status IN ('queued', 'running', 'succeeded', 'failed', 'needs_human')`,
 * and none of those five means "the user ended this on purpose" without
 * also meaning something else:
 *
 *   - `failed` is a WORKER'S verdict -- recordApplyJobError and the
 *     recovery sweep's `give-up` branch both write it, meaning "ApplyBot
 *     tried and could not continue." Reusing it for a user's own abandon
 *     would make every `failed` row ambiguous between "the bot gave up"
 *     and "the user walked away", which matters for anyone (Nicole, a
 *     future retry-rate metric) reading the column later.
 *   - `succeeded` is factually wrong -- nothing was submitted.
 *   - `queued`/`running` are not terminal at all.
 *
 * So `cancelled` is a sixth, new value, meaning exactly one thing: the
 * user ended a structural pause themselves, through the route this ticket
 * adds, on a job no worker was running. It joins `succeeded`/`failed` as
 * the third terminal status, but NEVER has a worker-written `error` the way
 * `failed`/`needs_human` do -- see ERROR_CHECK below, which deliberately
 * does NOT add `cancelled` to the "must explain itself" list. abandonApplyJob
 * (src/applybot/jobs.ts) still writes a human-readable `error` line for the
 * audit trail, but the schema does not require one, because there is
 * nothing to "explain" about a user choosing to stop -- that is the whole
 * difference between this status and the other two terminal-with-a-reason
 * ones.
 *
 * WHY THIS DOES NOT TOUCH `applybot_jobs_one_active_per_application`. That
 * index (1797300000000) is `WHERE status IN ('queued', 'running',
 * 'needs_human')` -- `cancelled` was never going to be in it, and that
 * omission is the entire point: a cancelled job must NOT block
 * re-enqueueing its application, which is §5774682's acceptance criterion
 * ("the application is then enqueueable again"). No index change is
 * needed because the index already excludes every status this migration
 * does not mention.
 *
 * WHY THIS DOES NOT TOUCH THE SUBMIT-BOUNDARY CONSTRAINTS AT ALL
 * (`applybot_jobs_submitted_never_requeued`,
 * `applybot_jobs_submit_attempt_matches_phase`, the write-once trigger).
 * abandonApplyJob's own predicate -- `status = 'needs_human' AND phase =
 * ANY(PRE_SUBMIT_PHASES) AND submit_attempted_at IS NULL`, identical in
 * shape to resumeApplyJob's -- never lets a post-boundary row reach this
 * new status, and it never writes `submit_attempted_at`, so none of those
 * invariants have anything new to say about `cancelled`. A `cancelled` row
 * can only ever have a pre-submit `phase` and a NULL `submit_attempted_at`,
 * same as every other job that never crossed the boundary.
 *
 * MIGRATION TIMESTAMP: `1799200000000`, reserved before dispatch -- the
 * newest migration on `main` at dispatch time was `1799100000000_posting-
 * click-retention.ts`, and no other open ticket's worktree touches
 * `apps/api/migrations/` (checked: `17f5e3d`, `7a803c7`, `9e2933a`,
 * `testint`, `ui-reduction`).
 */

const JOBS = "applybot_jobs";

const STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "needs_human",
  "cancelled",
] as const;
const OLD_STATUSES = ["queued", "running", "succeeded", "failed", "needs_human"] as const;

const STATUS_CHECK = "applybot_jobs_status_check";
const FINISHED_AT_CHECK = "applybot_jobs_finished_at_matches_status";

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.dropConstraint(JOBS, STATUS_CHECK);
  pgm.addConstraint(JOBS, STATUS_CHECK, {
    check: `status IN (${list(STATUSES)})`,
  });

  // `cancelled` is terminal, so it carries a `finished_at` exactly like
  // `succeeded`/`failed`/`needs_human` do.
  pgm.dropConstraint(JOBS, FINISHED_AT_CHECK);
  pgm.addConstraint(JOBS, FINISHED_AT_CHECK, {
    check: `(status IN ('succeeded', 'failed', 'needs_human', 'cancelled')) = (finished_at IS NOT NULL)`,
  });

  // `applybot_jobs_error_explains_status` IS NOT TOUCHED, and that is
  // deliberate rather than an omission -- see the header's ERROR_CHECK
  // paragraph for why a cancelled row is not required to explain itself
  // the way a worker-terminated (`failed`/`needs_human`) one is. It stays
  // `status NOT IN ('failed', 'needs_human') OR error IS NOT NULL`,
  // unmodified.
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Same posture as 1797300000000's down for `needs_human`: the previous
  // schema has nowhere to put a `cancelled` row, so rolling back while one
  // exists would have to delete it or lie about it. Refuse instead.
  pgm.sql(`
    DO $$
    DECLARE stuck integer;
    BEGIN
      SELECT count(*) INTO stuck FROM ${JOBS} WHERE status = 'cancelled';
      IF stuck > 0 THEN
        RAISE EXCEPTION
          'cannot roll back 1799200000000: % applybot_jobs row(s) are cancelled, a status the previous schema has no room for. Resolve or delete them by hand first.', stuck;
      END IF;
    END $$;
  `);

  pgm.dropConstraint(JOBS, FINISHED_AT_CHECK);
  pgm.addConstraint(JOBS, FINISHED_AT_CHECK, {
    check: `(status IN ('succeeded', 'failed', 'needs_human')) = (finished_at IS NOT NULL)`,
  });

  pgm.dropConstraint(JOBS, STATUS_CHECK);
  pgm.addConstraint(JOBS, STATUS_CHECK, {
    check: `status IN (${list(OLD_STATUSES)})`,
  });
}
