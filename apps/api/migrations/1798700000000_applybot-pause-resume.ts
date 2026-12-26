import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * ApplyBot pause-and-resume, and the submit boundary made STRUCTURAL
 * (ticket a7c7578, child #3 of epic 7dfa30b, design docs/applybot-form-
 * filling.md §5.3 / §6.8 / §11.3).
 *
 * Two properties have to be true before any submission code exists, because
 * both are expensive to retrofit and ONE OF THEM IS A SAFETY PROPERTY:
 *
 *   1. A pre-submit pause is a resumable state -- a job that stops to ask
 *      the user a question resumes without consuming a retry attempt.
 *   2. A SUBMITTED JOB IS UNREQUEUEABLE. Once the submit boundary is
 *      crossed, no crash-recovery path may put that job back on the queue,
 *      because a requeue after submission means applying twice, which the
 *      employer sees and which nothing in this system can undo.
 *
 * Nobody has written submission code yet, which is exactly why this lands
 * now: there are no rows to be wrong, so the constraints go in clean.
 *
 * WHAT WAS ALREADY STRUCTURAL, AND WHAT WAS NOT. Ticket c71be74 gave the
 * boundary two halves: the claim predicate's `phase = ANY(PRE_SUBMIT_
 * PHASES)` and the CHECK `status <> 'queued' OR phase = 'queued'`. Together
 * they make "a claimable row past the boundary" unrepresentable -- as long
 * as nothing writes `status='queued', phase='queued'` onto a row that
 * already crossed. Something already does: recoverAbandonedApplyJobs's
 * `requeue` branch, guarded by a CASE that is correct today. §5.3's point is
 * that pause-and-resume adds a SECOND such path and an operator "retry this
 * job" script would be a third, and that three code-guarded paths written
 * at different times by different agents is not a guarantee.
 *
 * ------------------------------------------------------------------------
 * THE THREE THINGS THIS MIGRATION ADDS TO applybot_jobs, AND WHY THE THIRD
 * IS NOT IN THE DESIGN
 * ------------------------------------------------------------------------
 *
 * (A) `submit_attempted_at`, with CHECK applybot_jobs_submitted_never_
 *     requeued: `submit_attempted_at IS NULL OR status <> 'queued'`. A row
 *     that has ever attempted a submit cannot be `queued`.
 *
 * (B) CHECK applybot_jobs_submit_attempt_matches_phase:
 *     `(submit_attempted_at IS NOT NULL) = (phase IN ('submitting',
 *     'submitted'))`. This is what keeps the column from drifting away from
 *     the phase by discipline: a write that steps the phase and forgets the
 *     column, or sets the column and forgets the phase, is REJECTED rather
 *     than merely wrong.
 *
 *     Written as an EQUALITY OF TWO BOOLEANS on purpose. Do not "simplify"
 *     it to an `=` between the timestamp and anything: on this repo a CHECK
 *     spelled with `=` where it needed `IS NOT DISTINCT FROM` passed
 *     vacuously on NULL and survived a review. Both sides here are strict
 *     booleans (`IS NOT NULL`, `IN`), so neither can be NULL and the
 *     comparison can never be three-valued.
 *
 * (C) A BEFORE UPDATE TRIGGER making `submit_attempted_at` WRITE-ONCE.
 *     THIS IS NOT IN §5.3, AND IT IS THE REASON §5.3'S OWN CLAIM IS TRUE.
 *
 *     §5.3 claims: "A row that has ever attempted a submit can then never
 *     be queued again, by any code, whatever it does to `phase`." With (A)
 *     and (B) alone THAT CLAIM IS FALSE, and the gap is one statement wide:
 *
 *         UPDATE applybot_jobs
 *            SET status = 'queued', phase = 'queued',
 *                submit_attempted_at = NULL
 *          WHERE id = $1;
 *
 *     All three columns move together, so (A) and (B) are both satisfied
 *     and the row comes back clean with no record that it ever submitted.
 *     A CHECK constraint is row-local -- it cannot see the OLD row -- so
 *     "once set, never cleared" is not expressible as a CHECK at all. It
 *     needs a trigger, which is why there is one, and why this is the only
 *     trigger in the project.
 *
 *     THE GAP IS NOT HYPOTHETICAL: IT IS THE STATEMENT §11.3 ITEM 3 ASKS
 *     FOR. That item requires the recovery sweep's `requeue` branch to
 *     clear `submit_attempted_at` alongside `phase`, reasoning that it
 *     "keeps the statement true if the action's predicate is ever widened
 *     -- which is precisely the class of change CHECK #2 exists to
 *     survive". The instruction is right and the reason is backwards.
 *     Without the clear, a widened predicate that swept a 'submitting' row
 *     into `requeue` would violate BOTH (A) and (B) and abort with 23514 --
 *     loud, and safe. WITH the clear, that same widened predicate produces
 *     a clean queued row and a second real application, silently. So the
 *     clear removes exactly the protection its justification credits.
 *
 *     The trigger is what lets both be true at once. The sweep's clear
 *     stays (it is a genuine no-op: the `requeue` action is only ever
 *     chosen for pre-submit rows, where the column is already NULL, and
 *     NULL -> NULL is not a change), while any statement that tries to
 *     clear a column that actually holds a value is refused by the
 *     database. A widened predicate is loud again -- this time because of
 *     the schema rather than by luck.
 *
 *     WRITE-ONCE, NOT MERELY NEVER-CLEARED. The trigger refuses any change
 *     to a non-NULL `submit_attempted_at`, including back-dating it to a
 *     different instant, and it is spelled with `IS DISTINCT FROM` so that
 *     the NULL case is a change rather than a vacuous pass. Setting the
 *     same value again is allowed, which is what makes
 *     `coalesce(submit_attempted_at, now())` the only correct spelling in
 *     stepPhase: a plain `now()` on the 'submitting' -> 'submitted' step
 *     would be refused, so the trigger forces the right code rather than
 *     hoping for it.
 *
 * ------------------------------------------------------------------------
 * THE TWO NEW TABLES (§5.3's last bullet, §6.8)
 * ------------------------------------------------------------------------
 *
 * `applybot_job_plans` -- one row per job: what ApplyBot DECIDED to put in
 * each control. The reviewable artifact `prep_only` needs (§7.2), the best
 * debugging record an adapter bug can have, and the thing never-list item 3
 * promises ("it writes down what it decided and shows you").
 *
 * `applybot_job_questions` -- one row per question a pause is waiting on.
 * §6.8 is explicit that `error` is the wrong home for these: it is a human
 * sentence and applybot_jobs_error_explains_status requires one. `error`
 * stays the one-line summary; the structured questions live here.
 *
 * BOTH ARE A NEW PII STORE, and §11.3 item 8 makes that a requirement
 * rather than a note: the fill plan is a second copy of the user's identity
 * data INDEXED BY EMPLOYER. So:
 *
 *  - `user_id`, NOT NULL, ON DELETE CASCADE to `users`, like every other
 *    table here.
 *
 *  - AND a COMPOSITE foreign key `(job_id, user_id) -> applybot_jobs
 *    (id, user_id)`, which is the structural half. A plain `job_id` FK plus
 *    a plain `user_id` FK lets a row name one user's job and a DIFFERENT
 *    user's id -- and then `WHERE job_id = $1 AND user_id = $2` is only as
 *    safe as whoever wrote the INSERT. With the composite key a child row
 *    cannot disagree with its job's owner, so scoping a read by `user_id`
 *    is provably scoping it to the job's owner. That is what the new
 *    UNIQUE (id, user_id) on applybot_jobs exists for: `id` is already the
 *    primary key, so it adds no uniqueness -- it is there solely to be a
 *    legal target for that composite reference.
 *
 *  - RETENTION, stated rather than implied. Keep the plan intact while the
 *    job is live or waiting on a human; once the job reaches a terminal
 *    status, reduce it to the DECISIONS with the identity values redacted
 *    -- which control, which preference key, which action, any polarity
 *    inversion, any interpretation it made, but not the name, phone, email
 *    or city it put in -- and stamp `identity_redacted_at`. Questions and
 *    answers are kept (they are what a later answer bank reads, §4.3) and
 *    are not identity data in the same way: a question is the employer's
 *    text. The redaction writer belongs to the ticket that first WRITES a
 *    plan; this migration provides the column that records whether the rule
 *    has been applied, and the partial index a sweeper would scan.
 *
 *  - `reset-user.ts` clears both, with the same four things every other
 *    table there has: its FK entries, its count, its FOR UPDATE lock in
 *    parent-before-child order, and its printed row.
 *
 * ------------------------------------------------------------------------
 * MIGRATION TIMESTAMP
 * ------------------------------------------------------------------------
 *
 * `1798700000000`, reserved before dispatch. §11.3 item 1 reserved
 * `1797800000000` for this ticket and that reservation went stale while the
 * ticket sat in the backlog -- `1797800000000` is create-tailored-resumes
 * and eight more have landed since. The doc is corrected in this ticket.
 * Two agents once collided by each correctly picking "later than the newest
 * on main" while unable to see the other's branch, which is why the number
 * is allocated by the PM and not by the implementer.
 */

const JOBS = "applybot_jobs";
const PLANS = "applybot_job_plans";
const QUESTIONS = "applybot_job_questions";

/**
 * At or past the submit boundary. MUST STAY IN SYNC with
 * SUBMIT_BOUNDARY_PHASES in src/applybot/jobs.ts -- a migration is a
 * historical snapshot and deliberately does not import from src, so the
 * agreement is pinned by a test instead:
 * test/applybot-pause-resume.test.ts walks every phase in
 * APPLY_JOB_PHASES and asserts the database accepts a non-NULL
 * submit_attempted_at for exactly the phases isPastSubmitBoundary() calls
 * past the boundary. That test fails if either side of the pair changes
 * without the other.
 */
const SUBMIT_BOUNDARY_PHASES = ["submitting", "submitted"] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");

const SUBMITTED_NEVER_REQUEUED = "applybot_jobs_submitted_never_requeued";
const SUBMIT_ATTEMPT_MATCHES_PHASE = "applybot_jobs_submit_attempt_matches_phase";
const JOB_OWNER_KEY = "applybot_jobs_id_user_id_unique";
const WRITE_ONCE_FUNCTION = "applybot_jobs_submit_attempt_write_once";
const WRITE_ONCE_TRIGGER = "applybot_jobs_submit_attempt_write_once";

const PLAN_OWNER_FK = "applybot_job_plans_owner_matches_job";
const PLAN_REDACTION_CHECK = "applybot_job_plans_redaction_not_before_creation";
const QUESTION_OWNER_FK = "applybot_job_questions_owner_matches_job";
const QUESTION_ANSWER_CHECK = "applybot_job_questions_answer_is_stamped";
const QUESTION_OPTIONS_CHECK = "applybot_job_questions_options_need_a_choice";
const QUESTION_ORDINAL_UNIQUE = "applybot_job_questions_one_per_ordinal";

/**
 * The USER-FACING control shapes §6.8 names: "the control shape (text /
 * choice / multi-choice / file / date), and the option list where there is
 * one". Deliberately NOT ControlKind from src/applybot/fields/types.ts,
 * which is a sixteen-member DOM-level vocabulary (textarea, tel, combobox,
 * radio_group, bot_check...) describing what the extractor found. This
 * column describes what the USER is being asked to do, which is the only
 * thing the question UI can render; collapsing one into the other is the
 * job of the ticket that surfaces these (#6).
 */
const QUESTION_CONTROL_KINDS = ["text", "choice", "multi_choice", "file", "date"] as const;
const CHOICE_KINDS = ["choice", "multi_choice"] as const;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(JOBS, {
    submit_attempted_at: { type: "timestamptz" },
  });

  // BACKFILL BEFORE THE CONSTRAINTS. ADD CONSTRAINT validates existing
  // rows, so any row already in phase 'submitting' or 'submitted' would
  // fail applybot_jobs_submit_attempt_matches_phase with the column NULL.
  //
  // WRITTEN UNCONDITIONALLY, AND IT AFFECTS ZERO ROWS TODAY. That is the
  // expected case -- no submission code exists, so no row has ever reached
  // a boundary phase -- and it is deliberately NOT guarded by a row count
  // and does NOT warn on zero. This is migration correctness, not data
  // preservation: it is here so the migration is also correct on the one
  // machine that happens to have such a row.
  pgm.sql(`
    UPDATE ${JOBS}
       SET submit_attempted_at = coalesce(finished_at, started_at, now())
     WHERE phase IN (${list(SUBMIT_BOUNDARY_PHASES)})
  `);

  // (A) A row that has ever attempted a submit can never be claimable.
  pgm.addConstraint(JOBS, SUBMITTED_NEVER_REQUEUED, {
    check: `submit_attempted_at IS NULL OR status <> 'queued'`,
  });

  // (B) ... and the column cannot drift from the phase by discipline. See
  // the header on why this is an equality of two booleans and must not be
  // "simplified".
  pgm.addConstraint(JOBS, SUBMIT_ATTEMPT_MATCHES_PHASE, {
    check: `(submit_attempted_at IS NOT NULL) = (phase IN (${list(SUBMIT_BOUNDARY_PHASES)}))`,
  });

  // (C) WRITE-ONCE. The one thing (A) and (B) cannot express, because a
  // CHECK cannot see the OLD row: a statement that clears all three columns
  // consistently satisfies both and erases the fact of submission. See the
  // header for the full argument, including why §11.3 item 3's mandated
  // `requeue` clear needs this to be safe.
  pgm.sql(`
    CREATE FUNCTION ${WRITE_ONCE_FUNCTION}() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.submit_attempted_at IS NOT NULL
         AND NEW.submit_attempted_at IS DISTINCT FROM OLD.submit_attempted_at THEN
        RAISE EXCEPTION
          'applybot_jobs.submit_attempted_at is write-once: job % crossed the submit boundary at %, and this statement tried to change it to %. Clearing it would let a crash-recovery or operator path put a SUBMITTED application back on the queue, which means applying twice to a real employer. If the user has told ApplyBot what happened, resolve the job (succeeded/failed) instead of resurrecting it.',
          OLD.id, OLD.submit_attempted_at, NEW.submit_attempted_at
          -- 23514, the same SQLSTATE a CHECK raises. The row is refused
          -- for exactly the reason a CHECK refuses one; the only reason
          -- this is not a CHECK is that a CHECK cannot see the OLD row,
          -- and no caller should have to know that to handle the error.
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END $$;
  `);
  pgm.sql(`
    CREATE TRIGGER ${WRITE_ONCE_TRIGGER}
    BEFORE UPDATE OF submit_attempted_at ON ${JOBS}
    FOR EACH ROW EXECUTE FUNCTION ${WRITE_ONCE_FUNCTION}()
  `);
  // ENABLE ALWAYS, not the default ENABLE (which is "origin only").
  //
  // A trigger left at the default has pg_trigger.tgenabled = 'O' and is
  // SKIPPED ENTIRELY while session_replication_role = 'replica' -- a
  // setting a session can take with one statement, which the adversarial
  // reviewer of this ticket measured succeeding against exactly the
  // forbidden UPDATE. CORRECTED after re-review: that statement requires
  // superuser or GRANT SET (pg_settings.context = 'superuser'), not no
  // privilege at all as an earlier version of this comment said -- it
  // succeeded in the test because that role is a superuser. Still worth
  // closing, since hosted app roles are often superuser-equivalent. That is a one-line bypass of the only guard standing
  // between a crash-recovery path and a second real application, so the
  // trigger is marked 'A' and fires whatever the replication role says.
  //
  // The cost of ENABLE ALWAYS is the usual one -- a logical-replication
  // subscriber applying rows into this table would also fire it -- and that
  // is the behaviour we want here anyway: a replica that could clear
  // submit_attempted_at is a replica that could requeue a submitted job.
  pgm.sql(`ALTER TABLE ${JOBS} ENABLE ALWAYS TRIGGER ${WRITE_ONCE_TRIGGER}`);

  // Not a uniqueness claim -- `id` is already the primary key. It exists
  // only so (job_id, user_id) below has a legal composite FK target, which
  // is what makes a child row unable to name a different owner than its
  // job. See the header.
  pgm.addConstraint(JOBS, JOB_OWNER_KEY, { unique: ["id", "user_id"] });

  // ------------------------------------------------------------------
  // applybot_job_plans: what ApplyBot decided to put in each control.
  // ------------------------------------------------------------------
  pgm.createTable(PLANS, {
    // One plan per job, so the job id IS the key. A second plan for the
    // same job would be a second answer to "what did it decide", which is
    // not a thing this record can mean.
    job_id: { type: "uuid", primaryKey: true },
    user_id: { type: "uuid", notNull: true, references: "users", onDelete: "CASCADE" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    /**
     * The plan itself: one entry per rendered control with the action, the
     * preference key it came from, the value, and any interpretation the
     * mapper made. jsonb rather than a child table because nothing queries
     * INTO it -- it is read whole, by the one job it belongs to, and its
     * shape is the fill planner's (src/applybot/fields/plan.ts), which is
     * still moving.
     */
    plan: { type: "jsonb", notNull: true },
    /**
     * When the identity values were stripped out, leaving the decisions.
     * NULL means the plan is still intact, which is correct while the job
     * is live or waiting on a human and is a retention violation once it
     * is not. See the header's RETENTION paragraph.
     */
    identity_redacted_at: { type: "timestamptz" },
  });

  pgm.addConstraint(PLANS, PLAN_OWNER_FK, {
    foreignKeys: {
      columns: ["job_id", "user_id"],
      references: `${JOBS} (id, user_id)`,
      onDelete: "CASCADE",
    },
  });

  // A redaction either happened or it did not; there is no half-stamped
  // state, and `identity_redacted_at` is the only record of it.
  pgm.addConstraint(PLANS, PLAN_REDACTION_CHECK, {
    check: "identity_redacted_at IS NULL OR identity_redacted_at >= created_at",
  });

  // The retention sweep's scan: plans still holding identity values,
  // oldest first. Partial, because the redacted ones are the steady state
  // and a sweeper never needs to look at them.
  pgm.createIndex(PLANS, ["created_at"], {
    name: "applybot_job_plans_unredacted_by_age",
    where: "identity_redacted_at IS NULL",
  });
  pgm.createIndex(PLANS, ["user_id"]);

  // ------------------------------------------------------------------
  // applybot_job_questions: what a pause is waiting on (§6.8).
  // ------------------------------------------------------------------
  pgm.createTable(QUESTIONS, {
    id: { type: "uuid", primaryKey: true, default: pgm.func("gen_random_uuid()") },
    job_id: { type: "uuid", notNull: true },
    user_id: { type: "uuid", notNull: true, references: "users", onDelete: "CASCADE" },
    asked_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    /**
     * Display order within the job, 1-based. A pause can raise several
     * questions at once (§6.1 is scoped per rendered control), and the
     * order they are asked in is the order they appear on the form, which
     * `asked_at` cannot express when they are all written in one
     * statement.
     */
    ordinal: { type: "integer", notNull: true },
    /**
     * The question EXACTLY AS THE USER WOULD READ IT ON THE FORM (§6.8).
     * Not a paraphrase and not an internal field name: the whole point of
     * a pause is that the user recognises what they are being asked.
     */
    question_text: { type: "text", notNull: true },
    control_kind: {
      type: "text",
      notNull: true,
      check: `control_kind IN (${list(QUESTION_CONTROL_KINDS)})`,
    },
    /** The option list, where there is one: [{value, label}, ...]. */
    options: { type: "jsonb" },
    /** What the user answered. NULL while the question is outstanding. */
    answer: { type: "jsonb" },
    answered_at: { type: "timestamptz" },
  });

  pgm.addConstraint(QUESTIONS, QUESTION_OWNER_FK, {
    foreignKeys: {
      columns: ["job_id", "user_id"],
      references: `${JOBS} (id, user_id)`,
      onDelete: "CASCADE",
    },
  });

  // A BICONDITIONAL, like applybot_jobs_finished_at_matches_status: an
  // answered question has both an answer and the instant it arrived, and an
  // outstanding one has neither. Written both ways so neither an
  // answer with no timestamp nor a timestamp with no answer can be stored.
  pgm.addConstraint(QUESTIONS, QUESTION_ANSWER_CHECK, {
    check: "(answer IS NOT NULL) = (answered_at IS NOT NULL)",
  });

  // Only a choice has choices. A text or file question with an option list
  // is a question whose UI cannot be rendered from its own row.
  pgm.addConstraint(QUESTIONS, QUESTION_OPTIONS_CHECK, {
    check: `options IS NULL OR control_kind IN (${list(CHOICE_KINDS)})`,
  });

  pgm.addConstraint(QUESTIONS, QUESTION_ORDINAL_UNIQUE, {
    unique: ["job_id", "ordinal"],
  });

  // The question UI's read: this job's outstanding questions.
  pgm.createIndex(QUESTIONS, ["job_id", "ordinal"], {
    name: "applybot_job_questions_outstanding",
    where: "answered_at IS NULL",
  });
  pgm.createIndex(QUESTIONS, ["user_id"]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // NO REFUSAL CLAUSE HERE, unlike 1797300000000's down, and the difference
  // is worth stating. That migration refuses to roll back while a
  // needs_human row exists because the previous schema has NOWHERE TO PUT
  // IT: rolling back would have to delete the row or lie about it. Dropping
  // `submit_attempted_at` loses nothing of the kind -- `phase` still says
  // 'submitting' or 'submitted', which is the boundary fact, and the
  // pre-rollback schema already reads the boundary from `phase` alone. So
  // a rollback here is a genuine return to c71be74's guarantees, not a
  // quiet loss of one.
  //
  // The two tables DO go, with whatever plans and questions they hold.
  // They are created by this migration, so that is what rolling it back
  // means; nothing else in the schema references them.
  pgm.dropTable(QUESTIONS);
  pgm.dropTable(PLANS);

  pgm.dropConstraint(JOBS, JOB_OWNER_KEY);

  pgm.sql(`DROP TRIGGER ${WRITE_ONCE_TRIGGER} ON ${JOBS}`);
  pgm.sql(`DROP FUNCTION ${WRITE_ONCE_FUNCTION}()`);

  pgm.dropConstraint(JOBS, SUBMIT_ATTEMPT_MATCHES_PHASE);
  pgm.dropConstraint(JOBS, SUBMITTED_NEVER_REQUEUED);

  pgm.dropColumns(JOBS, ["submit_attempted_at"]);
}
