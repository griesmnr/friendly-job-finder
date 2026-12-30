import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * DESIGN §5.4'S OBSERVATION RECORD, GIVEN A COLUMN (ticket 98c9697, child
 * #8 of epic 7dfa30b).
 *
 * §5.4 names "the adapter-calibration problem" as "the most likely way this
 * design fails in production rather than in review", and this column is the
 * whole of its answer:
 *
 *   "A submit endpoint cannot be learned without a real submission. The
 *   fixtures are sanitised of scripts, the design forbids submitting to
 *   real employers, and Greenhouse's and Ashby's submits go out from
 *   JavaScript -- so for those two vendors there is no honest way to know
 *   the matcher in advance. For the other two, a wrong declared matcher
 *   fails condition 1 on EVERY real run, every application ends
 *   needs_human, and the design is safe, unusable, and broken in a way
 *   that only production reveals."
 *
 *   "So the observer records what it saw, and the first real run per vendor
 *   calibrates that vendor's adapter. On any outcome other than a clean
 *   positive, the `needs_human` record carries the list of non-GET requests
 *   the observer saw: method, URL and status only -- never bodies."
 *
 * WHY A COLUMN ON applybot_jobs AND NOT A TABLE. One record per job, read
 * whole, by the one job it belongs to, and never queried INTO -- the same
 * three reasons `applybot_job_plans.plan` is jsonb (migration
 * 1798700000000). A child table would also need the composite
 * `(job_id, user_id)` key that migration had to add, and would buy nothing
 * with it: unlike a plan or a question, this record contains no user data
 * at all, so there is no cross-user read to make structurally impossible.
 *
 * WHY IT IS NOT IN `result`. `result` is written only by
 * markApplyJobSucceeded, i.e. only on the outcome where this record is
 * never produced. The observation exists precisely for the jobs that did
 * NOT succeed.
 *
 * NO CHECK CONSTRAINT TYING IT TO THE PHASE, deliberately, and the reason
 * is the opposite of the one 1798700000000 gives for its two CHECKs. That
 * migration's column is a SAFETY fact -- "this job may have submitted" --
 * and a row where it disagrees with the phase is a row that could be
 * requeued after submitting. This column is a DIAGNOSTIC: its presence
 * grants nothing and its absence forbids nothing, and a constraint saying
 * "only a past-boundary row may carry one" would be a second thing to keep
 * in sync for no safety gain. The write itself is scoped to the lease
 * (src/applybot/submission/store.ts).
 *
 * NO PII, AND THAT IS A PROPERTY TO PRESERVE. Method, URL, status, the
 * adapter's own declared reason, and the verdict sentence `submit` wrote.
 * The request BODY -- which carries the user's name, email, phone and
 * answers -- is never read into this record: a matcher's `bodyPattern` is
 * evaluated against the live request and reduced to one boolean before the
 * body is discarded (src/applybot/submission/observer.ts). So this column
 * needs no retention rule of the kind applybot_job_plans needed, and
 * `reset-user.ts` needs no new entry: the column lives on a row that is
 * already deleted with its user.
 *
 * MIGRATION TIMESTAMP `1799300000000`, reserved by the PM before dispatch
 * (CLAUDE.md: two agents once collided by each correctly picking "later
 * than the newest on main" while unable to see the other's branch).
 */

const JOBS = "applybot_jobs";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(JOBS, {
    submit_observation: {
      type: "jsonb",
      comment:
        "Design §5.4's observation record: the non-GET requests the submission observer saw (method, URL, status -- never bodies), written when submit did not reach a clean positive verdict. Diagnostic only; grants and forbids nothing.",
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Nothing refuses a rollback here, and nothing should: the column is a
  // diagnostic record, so dropping it loses calibration evidence and no
  // guarantee. Contrast 1798700000000's own `down`, which can also roll
  // back safely but for the different reason that `phase` still carries
  // the boundary fact.
  pgm.dropColumns(JOBS, ["submit_observation"]);
}
