import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * ApplyBot crash-retry idempotency (ticket c71be74, parent b3d1f62, epic
 * 7dfa30b): make "how far did this job get" a durable, DB-enforced property
 * of the row, with a hard boundary at submit.
 *
 * NICOLE'S DECISION, which this migration encodes rather than interprets:
 * **never auto-retry past submit.** Once the bot has started submitting, a
 * crash means it stops and surfaces to the user. A double-submitted
 * application is unrecoverable and embarrassing with a real employer, so
 * "ask the human" always beats "guess".
 *
 * WHY A REAL COLUMN AND NOT `result`'s jsonb (the ticket asks for the
 * argument). The decision rests on reasons 1 and 2 below; reason 3 is
 * weaker than this comment first claimed, and is kept, corrected, because
 * the correction is part of the record:
 *
 *  1. `result` has the opposite lifecycle, and is actively in the way. It
 *     is the OUTCOME (final URL, title, HTTP status): written once, only on
 *     success, and -- see claimNextApplyJob -- reset to NULL on every
 *     claim, because a retry's outcome is not the previous attempt's.
 *     Progress is the opposite: written repeatedly WHILE the job runs, and
 *     it has to survive on rows that never produce a result at all --
 *     crashed ones, which are the only rows this ticket cares about. A
 *     phase kept in `result` would be erased by the claim that starts the
 *     attempt it describes.
 *
 *  2. The invariant has to be a constraint, not a convention. The
 *     load-bearing one below -- `status = 'queued'` implies a pre-submit
 *     phase -- makes "a claimable job that already started submitting"
 *     unrepresentable, which is what lets the claim predicate be a filter
 *     rather than the only line of defence. A CHECK over a jsonb path is
 *     legal and unreadable; over a text column it is one line a reviewer
 *     can check by eye, and five different attempts to write that row by
 *     hand all came back 23514.
 *
 *  3. The claim predicate has to read it, and a jsonb path drags
 *     three-valued logic into the one predicate in this system that must
 *     not be gotten wrong. `result->>'phase' <> 'submitting'` is NULL --
 *     not true -- on every row whose `result` is NULL, which is every row
 *     that has not finished.
 *
 *     What that costs, precisely: a NULL predicate makes WHERE DROP the
 *     row, so the mis-spelling does not open the boundary, it CLOSES the
 *     queue -- no job is ever claimed again. That is a loud failure, not a
 *     silent one. (An earlier version of this paragraph said the opposite,
 *     "silently make the boundary a no-op while every test still passed";
 *     c71be74's review checked it against a real Postgres and the fact was
 *     right while the direction was backwards. Corrected in place rather
 *     than deleted, so the argument on file is the one that survived
 *     checking.) The real cost is that the CORRECT spelling is then a
 *     coalesce, or an IS DISTINCT FROM, that every future reader of the
 *     most safety-critical clause in this system has to re-derive. A NOT
 *     NULL text column has no NULL case to reason about at all.
 *
 *  4. It costs one additive migration on a table with a handful of rows.
 *
 * COLUMNS ADDED:
 *
 *  - phase: how far the job got. 'queued' -> 'navigating' -> 'filling' ->
 *    'submitting' -> 'submitted'. THE BOUNDARY IS AT 'submitting': the
 *    worker commits that phase BEFORE it does anything irreversible, so a
 *    SIGKILLed worker leaves a row that already says "I may have
 *    submitted". Everything before it (navigate, fill, upload) is freely
 *    retriable; 'submitting' and 'submitted' are never auto-retried.
 *
 *  - lease_id: the claiming worker's capability token for this attempt, a
 *    fresh uuid per claim (the "idempotency key or equivalent" the ticket
 *    asks about). EVERY write a worker makes to its own job carries it, so
 *    a worker whose job was already recovered by someone else -- because it
 *    hung long enough to look dead -- cannot write to the row afterwards.
 *    Without it, a wedged-then-revived worker and the worker that took over
 *    its job would both be driving the same application.
 *
 *  - heartbeat_at: refreshed by the owning worker while the job runs. The
 *    previous design decided "the worker died" from `started_at` alone,
 *    which cannot tell a dead worker from a slow job, so the threshold had
 *    to exceed the longest legitimate job (10 minutes). That is fine when a
 *    job only navigates; once a job fills a form for minutes, requeueing a
 *    LIVE pre-submit job would put two browsers on the same application. A
 *    heartbeat asks the right question ("is the owner alive") and lets the
 *    threshold be tens of seconds.
 *
 *  - attempts: claims so far. Bounds the retry loop so a job that kills its
 *    worker every time fails instead of cycling forever.
 *
 * STATUS ADDED:
 *
 *  - 'needs_human': terminal for the worker, meaning "I do not know whether
 *    this submitted" (or "it did submit, but I could not record it"). The
 *    phase says which. The user resolves it -- "It submitted" / "Try
 *    again" -- in a later ticket's UI; this migration only has to make the
 *    state real, durable and un-reclaimable.
 *
 * INDEX CHANGE: one-active-per-application now also counts 'needs_human'.
 * A job in unknown-submit state must block re-enqueueing that same
 * application, or the user clicking "Apply with ApplyBot" again would
 * produce exactly the double application this ticket exists to prevent.
 * Note it does NOT extend one-running-per-user: a needs_human job holds no
 * worker slot, so the user's other applications keep moving.
 */

const STATUSES = ["queued", "running", "succeeded", "failed", "needs_human"] as const;
const OLD_STATUSES = ["queued", "running", "succeeded", "failed"] as const;

/** Freely retriable. Must stay in sync with PRE_SUBMIT_PHASES in src/applybot/jobs.ts. */
const PRE_SUBMIT_PHASES = ["queued", "navigating", "filling"] as const;
/** At or past the boundary: never auto-retried. */
const SUBMIT_PHASES = ["submitting", "submitted"] as const;
const PHASES = [...PRE_SUBMIT_PHASES, ...SUBMIT_PHASES] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

// Auto-generated names from 1797000000000_create-applybot-jobs.ts's
// `constraints.check` array, in the order it declared them:
//   _chck_1  status = 'queued' OR started_at IS NOT NULL      (kept as is)
//   _chck_2  (status IN ('succeeded','failed')) = (finished_at IS NOT NULL)
//   _chck_3  status <> 'failed' OR error IS NOT NULL
const OLD_FINISHED_AT_CHECK = "applybot_jobs_chck_2";
const OLD_ERROR_CHECK = "applybot_jobs_chck_3";

const FINISHED_AT_CHECK = "applybot_jobs_finished_at_matches_status";
const ERROR_CHECK = "applybot_jobs_error_explains_status";
const QUEUED_IS_PRE_SUBMIT_CHECK = "applybot_jobs_queued_is_pre_submit";
const LEASE_CHECK = "applybot_jobs_running_holds_a_lease";
const ATTEMPTS_CHECK = "applybot_jobs_attempts_non_negative";

const ACTIVE_PER_APPLICATION_INDEX = "applybot_jobs_one_active_per_application";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns("applybot_jobs", {
    phase: {
      type: "text",
      notNull: true,
      default: "queued",
      check: `phase IN (${list(PHASES)})`,
    },
    lease_id: { type: "uuid" },
    heartbeat_at: { type: "timestamptz" },
    attempts: { type: "integer", notNull: true, default: 0 },
  });

  // Backfill before the invariants below are enforced. Any row already
  // 'running' when this migration lands belongs to a worker that knows
  // nothing about leases or phases, so it is treated as a pre-submit
  // attempt in flight: that is true by construction today (no form-filling
  // or submission code exists yet -- see the ticket), and it is also the
  // safe direction, since the worst case is one extra navigate-and-record.
  // It gets a lease it can never present, so its own final write will be
  // rejected and the recovery sweep will requeue it.
  pgm.sql(`
    UPDATE applybot_jobs
    SET phase = 'navigating',
        lease_id = gen_random_uuid(),
        heartbeat_at = started_at,
        attempts = 1
    WHERE status = 'running'
  `);
  // Finished rows keep phase 'queued', which says nothing about them; the
  // only phase claims this schema makes are about live rows.
  pgm.sql(`UPDATE applybot_jobs SET attempts = 1 WHERE status IN ('succeeded', 'failed')`);

  pgm.dropConstraint("applybot_jobs", "applybot_jobs_status_check");
  pgm.addConstraint("applybot_jobs", "applybot_jobs_status_check", {
    check: `status IN (${list(STATUSES)})`,
  });

  // needs_human is terminal, so it has a finished_at and a reason, exactly
  // like succeeded and failed.
  pgm.dropConstraint("applybot_jobs", OLD_FINISHED_AT_CHECK);
  pgm.addConstraint("applybot_jobs", FINISHED_AT_CHECK, {
    check: `(status IN ('succeeded', 'failed', 'needs_human')) = (finished_at IS NOT NULL)`,
  });
  pgm.dropConstraint("applybot_jobs", OLD_ERROR_CHECK);
  pgm.addConstraint("applybot_jobs", ERROR_CHECK, {
    check: `status NOT IN ('failed', 'needs_human') OR error IS NOT NULL`,
  });

  // THE one that makes the boundary structural rather than aspirational: a
  // claimable row cannot be past the submit boundary, whatever buggy code
  // tries to write. The claim query ALSO filters on phase (belt and braces,
  // and the thing this constraint is the backstop for) -- see
  // claimNextApplyJob in src/applybot/jobs.ts.
  pgm.addConstraint("applybot_jobs", QUEUED_IS_PRE_SUBMIT_CHECK, {
    check: `status <> 'queued' OR phase = 'queued'`,
  });

  // A lease exists exactly while a worker owns the job. Both directions
  // matter: no running row without a lease (or its writes could not be
  // authenticated), and no lease left behind on a row nobody owns (or a
  // stale worker could still write to a recovered job).
  pgm.addConstraint("applybot_jobs", LEASE_CHECK, {
    check: `(status = 'running') = (lease_id IS NOT NULL)`,
  });

  pgm.addConstraint("applybot_jobs", ATTEMPTS_CHECK, { check: "attempts >= 0" });

  // Re-created, not altered: the predicate is part of the index.
  pgm.dropIndex("applybot_jobs", "application_id", { name: ACTIVE_PER_APPLICATION_INDEX });
  pgm.createIndex("applybot_jobs", "application_id", {
    name: ACTIVE_PER_APPLICATION_INDEX,
    unique: true,
    where: "status IN ('queued', 'running', 'needs_human')",
  });

  // The recovery sweep's scan: running rows whose owner has gone quiet.
  pgm.createIndex("applybot_jobs", ["heartbeat_at"], {
    name: "applybot_jobs_running_by_heartbeat",
    where: "status = 'running'",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // 'needs_human' has no pre-boundary equivalent: the whole point of the
  // state is that nobody -- not the worker, not this migration -- may
  // decide on the user's behalf whether such a job submitted. Rolling back
  // would have to either delete those rows or lie about them, so it
  // refuses instead and says what to do by hand.
  pgm.sql(`
    DO $$
    DECLARE stuck integer;
    BEGIN
      SELECT count(*) INTO stuck FROM applybot_jobs WHERE status = 'needs_human';
      IF stuck > 0 THEN
        RAISE EXCEPTION
          'cannot roll back 1797300000000: % applybot_jobs row(s) are in needs_human, a status the previous schema has no room for. Resolve them with the user first (did the application submit?), set each to succeeded or failed by hand, then re-run this down migration.', stuck;
      END IF;
    END $$;
  `);

  pgm.dropIndex("applybot_jobs", ["heartbeat_at"], {
    name: "applybot_jobs_running_by_heartbeat",
  });
  pgm.dropIndex("applybot_jobs", "application_id", { name: ACTIVE_PER_APPLICATION_INDEX });
  pgm.createIndex("applybot_jobs", "application_id", {
    name: ACTIVE_PER_APPLICATION_INDEX,
    unique: true,
    where: "status IN ('queued', 'running')",
  });

  pgm.dropConstraint("applybot_jobs", ATTEMPTS_CHECK);
  pgm.dropConstraint("applybot_jobs", LEASE_CHECK);
  pgm.dropConstraint("applybot_jobs", QUEUED_IS_PRE_SUBMIT_CHECK);

  pgm.dropConstraint("applybot_jobs", ERROR_CHECK);
  pgm.addConstraint("applybot_jobs", OLD_ERROR_CHECK, {
    check: `status <> 'failed' OR error IS NOT NULL`,
  });
  pgm.dropConstraint("applybot_jobs", FINISHED_AT_CHECK);
  pgm.addConstraint("applybot_jobs", OLD_FINISHED_AT_CHECK, {
    check: `(status IN ('succeeded', 'failed')) = (finished_at IS NOT NULL)`,
  });

  pgm.dropConstraint("applybot_jobs", "applybot_jobs_status_check");
  pgm.addConstraint("applybot_jobs", "applybot_jobs_status_check", {
    check: `status IN (${list(OLD_STATUSES)})`,
  });

  pgm.dropColumns("applybot_jobs", ["phase", "lease_id", "heartbeat_at", "attempts"]);
}
