import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ABANDONED_REASON,
  APPLY_JOB_PHASES,
  MAX_APPLY_JOB_ATTEMPTS,
  PRE_SUBMIT_PHASES,
  SUBMITTED_NOT_RECORDED_REASON,
  SUBMIT_BOUNDARY_PHASES,
  UNKNOWN_SUBMIT_REASON,
  abandonApplyJob,
  beginApplyJobSubmit,
  claimNextApplyJob,
  employerServerAnsweredReason,
  enqueueApplyJob,
  findApplyJob,
  isPastSubmitBoundary,
  listApplyJobQuestions,
  markApplyJobFilling,
  markApplyJobSubmitted,
  markApplyJobSucceeded,
  pauseApplyJobForQuestions,
  recordApplyJobError,
  recoverAbandonedApplyJobs,
  resumeApplyJob,
} from "../src/applybot/jobs.js";
import type { ApplyJob, ApplyJobPhase, ClaimedApplyJob } from "../src/applybot/jobs.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  createUser,
  getApplicationStatusHistory,
  getCurrentApplicationStatus,
  markApplicationNotInterested,
} from "../src/db/queries.js";
import { withoutApplybotJobChecks } from "./helpers/applybot-job-constraints.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// ApplyBot pause-and-resume, and the submit boundary made STRUCTURAL
// (ticket a7c7578, child #3 of epic 7dfa30b, design §5.3 / §5.4 / §6.8 /
// §11.3).
//
// TWO PROPERTIES, AND THE SECOND IS A SAFETY PROPERTY:
//
//   1. A pre-submit pause is a resumable state, and resuming does not
//      consume a retry attempt.
//   2. A SUBMITTED JOB IS UNREQUEUEABLE -- by any code, not merely by the
//      code we happen to have written. A requeue after submission means
//      applying twice to a real employer, which nothing in this system can
//      undo.
//
// WHAT THIS FILE IS FOR, AND HOW IT DIFFERS FROM THE OTHER TWO BOUNDARY
// FILES. test/applybot-crash-retry.test.ts proves what a CRASH does on
// either side of the boundary, with real SIGKILLed worker processes.
// test/migrate-applybot-submit-boundary.test.ts round-trips c71be74's
// migration. This file asks the one question neither of those can:
// **is the invariant structural, or is it a convention the application
// happens to respect?** So almost every assertion here is a raw
// `pool.query` that tries to write the forbidden row DIRECTLY, bypassing
// src/applybot/jobs.ts entirely -- because "the application chose not to"
// and "the database refused" look identical from inside the application,
// and only the second one survives the next author.
//
// The sharpest case is "a submitted job cannot be requeued", below. A
// requeue needs THREE columns to move together (status, phase and
// submit_attempted_at), and a statement that moves all three consistently
// satisfies both CHECK constraints -- so the CHECKs alone do NOT make
// §5.3's own claim true. What makes it true is that the column is
// write-once, enforced by a trigger, because a CHECK cannot see the OLD
// row. That test exists to demonstrate the difference, not to assert it.
//
// Needs a real, migrated Postgres (the per-run database the suite creates;
// see test/setup/per-run-database.ts). No browser and no child processes,
// unlike applybot-crash-retry.test.ts: nothing here is about process death.
// --------------------------------------------------------------------------

const pool = getPool();

const QUEUED_IS_PRE_SUBMIT = "applybot_jobs_queued_is_pre_submit";
const SUBMITTED_NEVER_REQUEUED = "applybot_jobs_submitted_never_requeued";
const SUBMIT_ATTEMPT_MATCHES_PHASE = "applybot_jobs_submit_attempt_matches_phase";
const WRITE_ONCE_TRIGGER = "applybot_jobs_submit_attempt_write_once";

/**
 * This file's local name for the shared helper (see
 * test/helpers/applybot-job-constraints.ts, and read its header -- the
 * reason it is shared rather than copied is a measured defect, not tidiness).
 */
function withoutChecks(
  names: readonly string[],
  body: () => Promise<void>,
  restoreRows?: () => Promise<void>,
): Promise<void> {
  return withoutApplybotJobChecks(pool, names, body, restoreRows);
}

let counter = 0;

interface Fixture {
  userId: string;
  applicationId: string;
  jobId: string;
}

async function makeJob(): Promise<Fixture> {
  counter++;
  const user = await createUser(`pause-resume-${counter}@example.com`);
  const app = await createApplication({
    userId: user.id,
    company: `Co ${counter}`,
    role: "Engineer",
    jobUrl: `https://example.com/${counter}`,
  });
  const outcome = await enqueueApplyJob(user.id, app.id, "user");
  if (outcome.kind !== "enqueued") {
    throw new Error(`expected enqueued, got ${outcome.kind}`);
  }
  return { userId: user.id, applicationId: app.id, jobId: outcome.job.id };
}

/**
 * Same as makeJob, but with a real 'backlog' status_events row already in
 * place -- the precondition every production creator of an application
 * actually leaves (createApplicationFromSearch, the email importer, the
 * tracker import script), unlike makeJob's bare createApplication call,
 * which leaves no status history at all. Ticket 483bb56's pause/resume
 * tests use this one so they exercise the documented case, not the
 * "cannot happen in production" one -- see
 * ApplicationWithCurrentStatus's doc comment in src/db/queries.ts.
 */
async function makeJobWithBacklogStatus(): Promise<Fixture> {
  const fixture = await makeJob();
  await addStatusEvent({
    applicationId: fixture.applicationId,
    status: "backlog",
    source: "search",
  });
  return fixture;
}

async function requireJob(jobId: string): Promise<ApplyJob> {
  const job = await findApplyJob(jobId);
  if (job === null) {
    throw new Error(`job ${jobId} vanished`);
  }
  return job;
}

async function claimOne(): Promise<ClaimedApplyJob> {
  const claimed = await claimNextApplyJob();
  if (claimed === null) {
    throw new Error("expected a claimable job, got none");
  }
  return claimed;
}

/**
 * Takes a job all the way to 'submitting' THROUGH THE REAL FUNCTIONS, so
 * `submit_attempted_at` is written by the production path rather than by a
 * fixture. That matters: a hand-written timestamp would prove nothing about
 * whether stepPhase actually sets it.
 */
async function reachSubmitBoundary(): Promise<Fixture & { leaseId: string }> {
  const fixture = await makeJob();
  const claimed = await claimOne();
  expect(claimed.id).toBe(fixture.jobId);
  expect(await markApplyJobFilling(claimed.id, claimed.leaseId)).toBe(true);
  expect(await beginApplyJobSubmit(claimed.id, claimed.leaseId)).toBe(true);
  return { ...fixture, leaseId: claimed.leaseId };
}

/** Makes a running job look like its worker has gone silent. */
async function silenceHeartbeat(jobId: string): Promise<void> {
  await pool.query(
    "UPDATE applybot_jobs SET heartbeat_at = now() - interval '1 hour' WHERE id = $1",
    [jobId],
  );
}

const ONE_QUESTION = [
  {
    questionText: "How many years of Kubernetes experience do you have?",
    controlKind: "text",
    kind: "field",
  },
] as const;

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "applybot_jobs"]);
});

afterAll(async () => {
  await closePool();
});

// --------------------------------------------------------------------------
// THE HEADLINE. Not "the application declines to requeue a submitted job" --
// "the DATABASE refuses the row".
// --------------------------------------------------------------------------
describe("a submitted job is unrequeueable -- by the database, not by the application", () => {
  it("refuses every spelling of 'put this submitted job back on the queue', including the one that clears all three columns at once", async () => {
    const { jobId, userId, applicationId, leaseId } = await reachSubmitBoundary();

    // The boundary really was crossed by production code, and the column
    // was written by it. If stepPhase stopped writing the column this
    // assertion fails before any of the refusals below are even reached.
    const submitting = await requireJob(jobId);
    expect(submitting.phase).toBe("submitting");
    expect(submitting.submitAttemptedAt).toBeInstanceOf(Date);
    const crossedAt = submitting.submitAttemptedAt as Date;

    // The job stops, unknown-submit, the way a caught error leaves it.
    expect(await recordApplyJobError(jobId, leaseId, "the click timed out")).toBe("needs_human");
    expect((await requireJob(jobId)).status).toBe("needs_human");

    // (1) The naive requeue: status and phase back to queued, column left
    //     alone. Rejected -- the column would then disagree with the phase
    //     AND sit on a queued row.
    await expect(
      pool.query(
        `UPDATE applybot_jobs SET status = 'queued', phase = 'queued', finished_at = NULL,
           error = NULL, lease_id = NULL, started_at = NULL WHERE id = $1`,
        [jobId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // (2) Requeue without touching the phase at all.
    await expect(
      pool.query(
        `UPDATE applybot_jobs SET status = 'queued', finished_at = NULL, error = NULL,
           started_at = NULL WHERE id = $1`,
        [jobId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // (3) THE ONE THE CHECK CONSTRAINTS DO NOT CATCH, and the reason this
    //     column is write-once. All three columns move together, so both
    //     CHECKs are satisfied by the row this statement would produce:
    //     a clean queued job with no record that it ever submitted. Only
    //     the trigger stands between this statement and a second real
    //     application, and the error message says so by name.
    await expect(
      pool.query(
        `UPDATE applybot_jobs SET status = 'queued', phase = 'queued',
           submit_attempted_at = NULL, finished_at = NULL, error = NULL, started_at = NULL
         WHERE id = $1`,
        [jobId],
      ),
    ).rejects.toThrow(/write-once/);

    // (4) Clearing the column on its own, leaving the rest alone.
    await expect(
      pool.query("UPDATE applybot_jobs SET submit_attempted_at = NULL WHERE id = $1", [jobId]),
    ).rejects.toThrow(/write-once/);

    // (5) Back-dating it -- the other way to lie about the boundary, and
    //     the reason the trigger is WRITE-ONCE rather than NEVER-CLEARED.
    await expect(
      pool.query(
        "UPDATE applybot_jobs SET submit_attempted_at = now() - interval '1 day' WHERE id = $1",
        [jobId],
      ),
    ).rejects.toThrow(/write-once/);

    // The row is exactly as it was: five rejected statements changed
    // nothing, and the instant the boundary was crossed is still the one
    // production wrote.
    const after = await requireJob(jobId);
    expect(after.status).toBe("needs_human");
    expect(after.phase).toBe("submitting");
    expect(after.submitAttemptedAt).toEqual(crossedAt);

    // And the two application-level doors are shut too, which is the part
    // that would still be true if all of the above were only convention --
    // so it is asserted last, not first.
    expect(await resumeApplyJob(userId, jobId)).toEqual({ kind: "not-resumable" });
    expect((await enqueueApplyJob(userId, applicationId, "user")).kind).toBe("needs-human");
    expect(await claimNextApplyJob()).toBeNull();
  });

  it("allows the one write that is NOT a change: setting submit_attempted_at to the value it already holds, which is what the 'submitting' -> 'submitted' step does", async () => {
    const { jobId, leaseId } = await reachSubmitBoundary();
    const crossedAt = (await requireJob(jobId)).submitAttemptedAt;

    expect(await markApplyJobSubmitted(jobId, leaseId)).toBe(true);

    const submitted = await requireJob(jobId);
    expect(submitted.phase).toBe("submitted");
    // coalesce, not now(): the instant the boundary was crossed survives
    // the second step. A bare now() there would be REFUSED by the trigger,
    // which is why this assertion is about equality and not just
    // non-nullness.
    expect(submitted.submitAttemptedAt).toEqual(crossedAt);
  });
});

// --------------------------------------------------------------------------
// §11.3 item 6: the constraint and the predicate must EACH be independently
// load-bearing. Mirrors applybot-crash-retry.test.ts's trick, against the
// three guards this ticket is about.
// --------------------------------------------------------------------------
describe("the claim predicate alone still refuses a submitted job, with every schema guard removed", () => {
  it("skips a queued row whose phase is 'submitting' even with both new CHECKs and the old one dropped", async () => {
    const past = await reachSubmitBoundary();
    expect(await recordApplyJobError(past.jobId, past.leaseId, "stopped")).toBe("needs_human");
    // A second, legitimate job for a DIFFERENT user, enqueued after, so the
    // forbidden row sorts FIRST by created_at: the claim must skip it and
    // reach this one, not merely return null.
    const good = await makeJob();

    // The trigger is left in place: this row keeps its real
    // submit_attempted_at, so nothing here needs to clear it. What is
    // removed is every CHECK that would stop the row from being written at
    // all -- including c71be74's, so the predicate is the ONLY thing left.
    await withoutChecks(
      [QUEUED_IS_PRE_SUBMIT, SUBMITTED_NEVER_REQUEUED, SUBMIT_ATTEMPT_MATCHES_PHASE],
      async () => {
        await pool.query(
          `UPDATE applybot_jobs SET status = 'queued', finished_at = NULL, error = NULL,
             started_at = NULL, lease_id = NULL, heartbeat_at = NULL
           WHERE id = $1`,
          [past.jobId],
        );
        const forbidden = await requireJob(past.jobId);
        expect(forbidden.status).toBe("queued");
        expect(forbidden.phase).toBe("submitting");
        expect(forbidden.submitAttemptedAt).toBeInstanceOf(Date);

        const claimed = await claimNextApplyJob();
        expect(claimed?.id).toBe(good.jobId);

        // Skipped, not claimed-then-rejected: untouched, and still queued.
        const skipped = await requireJob(past.jobId);
        expect(skipped.status).toBe("queued");
        expect(skipped.attempts).toBe(1);
        expect(skipped.leaseId).toBeNull();
        // Nothing else is claimable: it is not merely ordered last.
        expect(await claimNextApplyJob()).toBeNull();
      },
      // The row has to be legal again before the constraints come back, and
      // started_at is part of that: applybot_jobs_chck_1 requires one on
      // every non-queued row, and the forbidden row above had it cleared.
      async () => {
        await pool.query(
          `UPDATE applybot_jobs SET status = 'needs_human', started_at = now(),
             finished_at = now(), error = 'restored by the test' WHERE id = $1`,
          [past.jobId],
        );
      },
    );
  });

  it("and the CHECKs alone still refuse it with the claim predicate out of the picture -- neither half is decorative", async () => {
    const { jobId, leaseId } = await reachSubmitBoundary();
    expect(await recordApplyJobError(jobId, leaseId, "stopped")).toBe("needs_human");

    // No dropping anything this time: the same statement the previous test
    // had to remove three constraints to execute is simply rejected.
    await expect(
      pool.query(
        `UPDATE applybot_jobs SET status = 'queued', finished_at = NULL, error = NULL,
           started_at = NULL, lease_id = NULL WHERE id = $1`,
        [jobId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

// --------------------------------------------------------------------------
// The two CHECKs, four cases each, NULL cases included. "A CHECK that passes
// vacuously on NULL" is the specific failure mode §11.3 item 2 names, and it
// has already survived a review on this repo once.
// --------------------------------------------------------------------------
describe("applybot_jobs_submit_attempt_matches_phase", () => {
  /**
   * Writes one row into (phase, submit_attempted_at) directly, as a
   * needs_human job -- terminal, so applybot_jobs_queued_is_pre_submit says
   * nothing about it and this constraint is the only one in play. One
   * statement, so every constraint is evaluated against the finished row.
   */
  async function setPhaseAndAttempt(jobId: string, phase: string, attemptedAt: Date | null) {
    return pool.query(
      `UPDATE applybot_jobs
       SET status = 'needs_human', phase = $2, submit_attempted_at = $3,
           started_at = coalesce(started_at, now()), finished_at = now(),
           error = 'fixture', lease_id = NULL, heartbeat_at = NULL
       WHERE id = $1`,
      [jobId, phase, attemptedAt],
    );
  }

  it("accepts a pre-submit phase with a NULL timestamp", async () => {
    const { jobId } = await makeJob();
    await setPhaseAndAttempt(jobId, "filling", null);
    expect((await requireJob(jobId)).submitAttemptedAt).toBeNull();
  });

  it("REFUSES a pre-submit phase with a timestamp -- a column that ran ahead of the phase", async () => {
    const { jobId } = await makeJob();
    await expect(setPhaseAndAttempt(jobId, "filling", new Date())).rejects.toThrow(
      new RegExp(SUBMIT_ATTEMPT_MATCHES_PHASE),
    );
  });

  it("accepts a boundary phase with a timestamp", async () => {
    const { jobId } = await makeJob();
    await setPhaseAndAttempt(jobId, "submitting", new Date());
    expect((await requireJob(jobId)).submitAttemptedAt).toBeInstanceOf(Date);
  });

  it("REFUSES a boundary phase with a NULL timestamp -- THE vacuous-on-NULL case, the one an `=` spelling would wrongly accept", async () => {
    const { jobId } = await makeJob();
    // `(submit_attempted_at IS NOT NULL) = (...)` is an equality of two
    // strict booleans, so it is false here and the row is refused. Written
    // as `submit_attempted_at = <anything>` it would evaluate to NULL,
    // WHICH A CHECK TREATS AS SATISFIED, and this row would be stored --
    // a job whose phase says it may have submitted and whose column says
    // it never did, which is the exact drift CHECK #2 exists to prevent.
    await expect(setPhaseAndAttempt(jobId, "submitting", null)).rejects.toThrow(
      new RegExp(SUBMIT_ATTEMPT_MATCHES_PHASE),
    );
    await expect(setPhaseAndAttempt(jobId, "submitted", null)).rejects.toThrow(
      new RegExp(SUBMIT_ATTEMPT_MATCHES_PHASE),
    );
  });
});

describe("applybot_jobs_submitted_never_requeued", () => {
  it("accepts a queued row with a NULL timestamp (every fresh job)", async () => {
    const { jobId } = await makeJob();
    const job = await requireJob(jobId);
    expect(job.status).toBe("queued");
    expect(job.submitAttemptedAt).toBeNull();
  });

  it("REFUSES a queued row with a timestamp, with the phase constraint out of the way so this one is provably what refuses it", async () => {
    const { jobId } = await makeJob();
    // Both other CHECKs would also reject this row, so they are dropped:
    // otherwise a green test proves only that SOMETHING refused it, and
    // this constraint could be deleted without the suite noticing.
    await withoutChecks([QUEUED_IS_PRE_SUBMIT, SUBMIT_ATTEMPT_MATCHES_PHASE], async () => {
      await expect(
        pool.query("UPDATE applybot_jobs SET submit_attempted_at = now() WHERE id = $1", [jobId]),
      ).rejects.toThrow(new RegExp(SUBMITTED_NEVER_REQUEUED));
    });
  });

  it("accepts a non-queued row with a timestamp", async () => {
    const { jobId } = await reachSubmitBoundary();
    const job = await requireJob(jobId);
    expect(job.status).toBe("running");
    expect(job.submitAttemptedAt).toBeInstanceOf(Date);
  });

  it("accepts a non-queued row with a NULL timestamp -- it is deliberately one-directional, and the other direction is CHECK #2's", async () => {
    const { jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "paused", ONE_QUESTION),
    ).toBe("paused");
    const paused = await requireJob(jobId);
    expect(paused.status).toBe("needs_human");
    expect(paused.submitAttemptedAt).toBeNull();
  });
});

// --------------------------------------------------------------------------
// THE DRIFT PIN. The boundary now lives in at least three places: the TS
// phase lists, the migration's copy of them, and CHECK #2's SQL literal.
// This is what fails when any two of them disagree.
// --------------------------------------------------------------------------
describe("the column and the phase list cannot drift apart", () => {
  it.each(APPLY_JOB_PHASES)(
    "phase '%s': the database accepts a non-NULL submit_attempted_at exactly when isPastSubmitBoundary() says so",
    async (phase: ApplyJobPhase) => {
      const past = isPastSubmitBoundary(phase);

      // Two fresh rows rather than one reused: the column is write-once, so
      // a single row cannot be walked through both cases.
      const withTimestamp = await makeJob();
      const write = (jobId: string, attemptedAt: Date | null) =>
        pool.query(
          `UPDATE applybot_jobs
           SET status = 'needs_human', phase = $2, submit_attempted_at = $3,
               started_at = coalesce(started_at, now()), finished_at = now(),
               error = 'fixture', lease_id = NULL, heartbeat_at = NULL
           WHERE id = $1`,
          [jobId, phase, attemptedAt],
        );

      if (past) {
        await write(withTimestamp.jobId, new Date());
        expect((await requireJob(withTimestamp.jobId)).submitAttemptedAt).toBeInstanceOf(Date);
        const withoutTimestamp = await makeJob();
        await expect(write(withoutTimestamp.jobId, null)).rejects.toMatchObject({ code: "23514" });
      } else {
        await expect(write(withTimestamp.jobId, new Date())).rejects.toMatchObject({
          code: "23514",
        });
        const withoutTimestamp = await makeJob();
        await write(withoutTimestamp.jobId, null);
        expect((await requireJob(withoutTimestamp.jobId)).submitAttemptedAt).toBeNull();
      }
    },
  );

  it("CHECK #2's live definition names every boundary phase and no pre-submit phase", async () => {
    const result = await pool.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1",
      [SUBMIT_ATTEMPT_MATCHES_PHASE],
    );
    expect(result.rows).toHaveLength(1);
    const def = result.rows[0].def;
    for (const phase of SUBMIT_BOUNDARY_PHASES) {
      expect(def, `boundary phase ${phase} must appear in ${def}`).toContain(`'${phase}'`);
    }
    for (const phase of PRE_SUBMIT_PHASES) {
      expect(def, `pre-submit phase ${phase} must NOT appear in ${def}`).not.toContain(
        `'${phase}'`,
      );
    }
    // And it is still an equality of two booleans, not an `=` against the
    // timestamp -- the spelling §11.3 item 2 says not to "simplify".
    expect(def).toContain("IS NOT NULL");
  });

  it("the write-once trigger is actually installed on applybot_jobs, BEFORE UPDATE and per row", async () => {
    // Without this, every "rejects.toThrow(/write-once/)" above would be a
    // test of a trigger that might have been dropped by a later migration
    // and never replaced -- and those tests would then fail, which is the
    // point. This one says WHICH thing is missing when they do.
    const result = await pool.query<{ timing: string; level: string }>(
      `SELECT action_timing AS timing, action_orientation AS level
         FROM information_schema.triggers
        WHERE event_object_table = 'applybot_jobs' AND trigger_name = $1`,
      [WRITE_ONCE_TRIGGER],
    );
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows[0]).toEqual({ timing: "BEFORE", level: "ROW" });

    // ENABLE ALWAYS ('A'), not the default ENABLE ('O'). See the next test
    // for what 'O' would cost; this one says which byte is wrong when that
    // one fails.
    const enabled = await pool.query<{ tgenabled: string }>(
      `SELECT t.tgenabled FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = 'applybot_jobs' AND t.tgname = $1`,
      [WRITE_ONCE_TRIGGER],
    );
    expect(enabled.rows[0]?.tgenabled).toBe("A");
  });

  it("still fires under session_replication_role = replica, which a default-enabled trigger would not", async () => {
    // THE ONE-LINE BYPASS, found by this ticket's adversarial reviewer and
    // measured succeeding before the migration said ENABLE ALWAYS. A
    // trigger at the default tgenabled = 'O' fires for "origin" sessions
    // only, and a session can leave that category with one SET. CORRECTED
    // after review: that SET is NOT privilege-free -- `session_replication_
    // role` has pg_settings.context = 'superuser', and it works here only
    // because the test role is a superuser (both measured). It still needs
    // closing: hosted Postgres app roles are frequently superuser-equivalent
    // or hold GRANT SET, and ENABLE ALWAYS costs nothing. The guard between a
    // crash-recovery path and a second real application cannot be opt-out.
    const { jobId } = await reachSubmitBoundary();
    const crossedAt = (await requireJob(jobId)).submitAttemptedAt;

    // A dedicated connection, and SET LOCAL inside a transaction, so the
    // setting cannot leak into another test through the pool.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await expect(
        client.query("UPDATE applybot_jobs SET submit_attempted_at = NULL WHERE id = $1", [jobId]),
      ).rejects.toThrow(/write-once/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }

    expect((await requireJob(jobId)).submitAttemptedAt).toEqual(crossedAt);
  });
});

// --------------------------------------------------------------------------
// §11.3 item 5 / §5.3: a pause is not a failure, so resuming must not spend
// the application's crash-retry budget.
// --------------------------------------------------------------------------
describe("resume does not consume an attempt", () => {
  it("survives three pause/resume cycles and then a normal run, with MAX_APPLY_JOB_ATTEMPTS = 3", async () => {
    expect(MAX_APPLY_JOB_ATTEMPTS).toBe(3);
    const { userId, jobId } = await makeJob();

    for (let cycle = 1; cycle <= 3; cycle++) {
      const claimed = await claimOne();
      expect(claimed.id, `cycle ${cycle}`).toBe(jobId);
      // Each claim charges one attempt...
      expect((await requireJob(jobId)).attempts, `cycle ${cycle} after claim`).toBe(1);

      expect(
        await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, `question ${cycle}`, [
          { questionText: `Question ${cycle}?`, controlKind: "text", kind: "field" },
        ]),
        `cycle ${cycle} pause`,
      ).toBe("paused");

      const resumed = await resumeApplyJob(userId, jobId);
      expect(resumed.kind, `cycle ${cycle} resume`).toBe("resumed");
      // ...and the resume gives it back, so the next claim's +1 cancels
      // out. Without this the counter would read 1, 2, 3 and the fourth
      // claim would be running on a job the sweep has already given up on.
      expect((await requireJob(jobId)).attempts, `cycle ${cycle} after resume`).toBe(0);
    }

    // The normal run. Three rounds of being asked something cost the
    // application nothing.
    const finalClaim = await claimOne();
    expect(finalClaim.id).toBe(jobId);
    expect(finalClaim.attempt).toBe(1);
    expect(
      await markApplyJobSucceeded(finalClaim.id, finalClaim.leaseId, {
        finalUrl: "https://example.com/done",
        pageTitle: "Thanks for applying",
        httpStatus: 200,
      }),
    ).toBe(true);
    expect((await requireJob(jobId)).status).toBe("succeeded");
  });

  it("leaves the CRASH budget intact: after three pause/resume cycles, a crashed job is still requeued rather than given up on", async () => {
    // THIS is the assertion that actually fails if resume consumes an
    // attempt, and it is not the one §11.3 item 5 describes.
    //
    // Item 5 says "if resume consumed an attempt, the normal run would be
    // refused". It would not: claimNextApplyJob does not look at `attempts`
    // at all -- MAX_APPLY_JOB_ATTEMPTS is read only by
    // recoverAbandonedApplyJobs, which is where the budget is actually
    // spent. So the checkable consequence is this one: a job that has been
    // asked three questions must still be able to crash and be retried. At
    // attempts = 1 the sweep requeues it; at attempts = 3 (what three
    // attempt-consuming resumes would leave) it gives up and the user's
    // application dies of having been asked.
    const { userId, jobId } = await makeJob();

    for (let cycle = 1; cycle <= 3; cycle++) {
      const claimed = await claimOne();
      expect(await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "q", ONE_QUESTION)).toBe(
        "paused",
      );
      expect((await resumeApplyJob(userId, jobId)).kind).toBe("resumed");
    }

    const claimed = await claimOne();
    expect(claimed.id).toBe(jobId);
    await silenceHeartbeat(jobId);

    expect(await recoverAbandonedApplyJobs(1_000)).toEqual({
      requeued: 1,
      needsHuman: 0,
      failed: 0,
    });
    const requeued = await requireJob(jobId);
    expect(requeued.status).toBe("queued");
    expect(requeued.phase).toBe("queued");
    // The sweep's defensive clear, observed: a no-op here, because a
    // pre-submit row's column was already NULL.
    expect(requeued.submitAttemptedAt).toBeNull();
  });
});

// --------------------------------------------------------------------------
// The resume operation's predicate, clause by clause.
// --------------------------------------------------------------------------
describe("resumeApplyJob's predicate", () => {
  it("resets the row to a clean queued job and clears the pause's error", async () => {
    const { userId, jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");

    const paused = await requireJob(jobId);
    expect(paused.status).toBe("needs_human");
    expect(paused.phase).toBe("navigating");
    expect(paused.error).toBe("Needs an answer");
    expect(paused.leaseId).toBeNull();
    expect(paused.finishedAt).toBeInstanceOf(Date);

    const outcome = await resumeApplyJob(userId, jobId);
    expect(outcome.kind).toBe("resumed");

    const queued = await requireJob(jobId);
    expect(queued.status).toBe("queued");
    expect(queued.phase).toBe("queued");
    expect(queued.error).toBeNull();
    expect(queued.finishedAt).toBeNull();
    expect(queued.startedAt).toBeNull();
    expect(queued.leaseId).toBeNull();
    expect(queued.heartbeatAt).toBeNull();
    expect(queued.submitAttemptedAt).toBeNull();

    // And it is claimable again, which is the whole point.
    expect((await claimOne()).id).toBe(jobId);
  });

  it("is scoped to the owner: another user's id does not resume it, and changes nothing", async () => {
    const { jobId } = await makeJob();
    const claimed = await claimOne();
    expect(await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "q", ONE_QUESTION)).toBe(
      "paused",
    );
    const stranger = await createUser("stranger@example.com");

    expect(await resumeApplyJob(stranger.id, jobId)).toEqual({ kind: "not-resumable" });
    expect((await requireJob(jobId)).status).toBe("needs_human");
  });

  it("refuses a job that is queued, running or finished -- resume is for a PAUSE, not a restart", async () => {
    // One job walked through the other three live states, rather than three
    // jobs: with several queued rows in the table, claimOne() takes the
    // OLDEST and an assertion about "the running one" would silently be
    // about a different row.
    const { userId, jobId } = await makeJob();
    expect(await resumeApplyJob(userId, jobId), "queued").toEqual({ kind: "not-resumable" });

    const claimed = await claimOne();
    expect(claimed.id).toBe(jobId);
    expect(await resumeApplyJob(userId, jobId), "running").toEqual({ kind: "not-resumable" });

    expect(
      await markApplyJobSucceeded(claimed.id, claimed.leaseId, {
        finalUrl: "https://example.com/done",
        pageTitle: "Thanks",
        httpStatus: 200,
      }),
    ).toBe(true);
    expect(await resumeApplyJob(userId, jobId), "succeeded").toEqual({ kind: "not-resumable" });
  });

  it("refuses an id that does not exist", async () => {
    const { userId } = await makeJob();
    expect(await resumeApplyJob(userId, "00000000-0000-0000-0000-000000000000")).toEqual({
      kind: "not-resumable",
    });
  });

  it("the submit_attempted_at IS NULL clause is load-bearing on its own: resumeApplyJob still refuses a row whose PHASE says pre-submit but whose column says it submitted", async () => {
    // THE SCENARIO THE CLAUSE EXISTS FOR, and the only way to reach it
    // from outside: someone adds a phase to PRE_SUBMIT_PHASES, or widens
    // the predicate, and the phase filter stops excluding a row that
    // actually crossed the boundary. CHECK #2 normally makes that row
    // unwritable -- which is the point -- so it is dropped here to build
    // the row the clause is the last defence against, and the refusal
    // below comes from resumeApplyJob itself, not from a hand-written
    // UPDATE that could only ever agree with the predicate it copies.
    const paused = await makeJob();
    const claimed = await claimOne();
    expect(await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "q", ONE_QUESTION)).toBe(
      "paused",
    );
    // Sanity: it IS resumable right now, so the refusal afterwards is
    // attributable to the column and to nothing else about this row.
    expect((await resumeApplyJob(paused.userId, paused.jobId)).kind).toBe("resumed");
    const reclaimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(reclaimed.id, reclaimed.leaseId, "q", ONE_QUESTION),
    ).toBe("paused");

    await withoutChecks(
      [SUBMIT_ATTEMPT_MATCHES_PHASE],
      async () => {
        await pool.query("UPDATE applybot_jobs SET submit_attempted_at = now() WHERE id = $1", [
          paused.jobId,
        ]);
        const drifted = await requireJob(paused.jobId);
        expect(drifted.status).toBe("needs_human");
        // A pre-submit phase -- so resumeApplyJob's phase clause ADMITS
        // this row, and only the column clause stands in the way.
        expect(PRE_SUBMIT_PHASES as readonly string[]).toContain(drifted.phase);
        expect(drifted.submitAttemptedAt).toBeInstanceOf(Date);

        expect(await resumeApplyJob(paused.userId, paused.jobId)).toEqual({
          kind: "not-resumable",
        });
        expect((await requireJob(paused.jobId)).status).toBe("needs_human");
      },
      // The column is write-once, so it cannot be put back -- the row has
      // to move to a boundary phase instead for CHECK #2 to accept it
      // again. ('submitting' is the honest phase for a row that carries a
      // submit_attempted_at, which is exactly what the constraint says.)
      async () => {
        await pool.query("UPDATE applybot_jobs SET phase = 'submitting' WHERE id = $1", [
          paused.jobId,
        ]);
      },
    );
  });
});

// --------------------------------------------------------------------------
// Abandon (ticket 5774682): the only bound on a STRUCTURAL pause, which
// Resume alone cannot terminate -- re-planning a multi-page form reaches the
// same pause every time, at no cost to `attempts` (see jobs.ts's own header
// on why resume giving the attempt back is correct and the gap it leaves).
// Same predicate shape as resumeApplyJob's, so most of these mirror that
// describe block's own cases one for one.
// --------------------------------------------------------------------------
const STRUCTURAL_NOTICE = [
  {
    questionText: "This application is a multi-page form ApplyBot cannot complete on its own.",
    controlKind: "choice",
    options: [],
    kind: "structural",
  },
] as const;

describe("abandonApplyJob's predicate", () => {
  it("ends a structural pause as 'cancelled', leaves the questions in place, and makes the application enqueueable again", async () => {
    const { userId, applicationId, jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(
        claimed.id,
        claimed.leaseId,
        "Structural pause",
        STRUCTURAL_NOTICE,
      ),
    ).toBe("paused");

    const outcome = await abandonApplyJob(userId, jobId);
    expect(outcome.kind).toBe("abandoned");

    const ended = await requireJob(jobId);
    expect(ended.status).toBe("cancelled");
    expect(ended.error).toBe(ABANDONED_REASON);
    expect(ended.finishedAt).toBeInstanceOf(Date);
    expect(ended.leaseId).toBeNull();
    expect(ended.heartbeatAt).toBeNull();
    // Out of scope (ticket 5774682): abandoning does not delete the
    // record of what ApplyBot asked.
    expect(await listApplyJobQuestions(userId, jobId)).toHaveLength(1);

    // THE ACCEPTANCE CRITERION: #7's ACTIVE_STATUSES no longer sees this
    // row, so the application can be queued again -- asserted against the
    // real enqueue path, not assumed from the status value alone.
    const reenqueued = await enqueueApplyJob(userId, applicationId, "user");
    expect(reenqueued.kind).toBe("enqueued");
    expect(reenqueued.kind === "enqueued" ? reenqueued.job.id : null).not.toBe(jobId);
  });

  it("also ends an ordinary field-question pause, not only a structural one -- the predicate does not distinguish them", async () => {
    const { userId, jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");

    expect((await abandonApplyJob(userId, jobId)).kind).toBe("abandoned");
    expect((await requireJob(jobId)).status).toBe("cancelled");
  });

  it("is scoped to the owner: another user's id does not abandon it, and changes nothing", async () => {
    const { jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "q", STRUCTURAL_NOTICE),
    ).toBe("paused");
    const stranger = await createUser("abandon-stranger@example.com");

    expect(await abandonApplyJob(stranger.id, jobId)).toEqual({ kind: "not-abandonable" });
    expect((await requireJob(jobId)).status).toBe("needs_human");
  });

  it("refuses a job that is queued, running or finished -- abandon is for a PAUSE, not a withdrawal of any job", async () => {
    const { userId, jobId } = await makeJob();
    expect(await abandonApplyJob(userId, jobId), "queued").toEqual({ kind: "not-abandonable" });

    const claimed = await claimOne();
    expect(claimed.id).toBe(jobId);
    expect(await abandonApplyJob(userId, jobId), "running").toEqual({ kind: "not-abandonable" });

    expect(
      await markApplyJobSucceeded(claimed.id, claimed.leaseId, {
        finalUrl: "https://example.com/done",
        pageTitle: "Thanks",
        httpStatus: 200,
      }),
    ).toBe(true);
    expect(await abandonApplyJob(userId, jobId), "succeeded").toEqual({ kind: "not-abandonable" });
  });

  it("refuses an id that does not exist", async () => {
    const { userId } = await makeJob();
    expect(await abandonApplyJob(userId, "00000000-0000-0000-0000-000000000000")).toEqual({
      kind: "not-abandonable",
    });
  });

  it("REFUSES a job parked past the submit boundary -- the acceptance criterion this ticket names explicitly: abandon must not let a maybe-submitted job become requeueable", async () => {
    // Real production path: navigate -> fill -> cross the boundary -> an
    // error recorded AT the boundary, exactly like
    // test/applications.test.ts's "stuck PAST the submit boundary" case.
    const { userId, jobId, leaseId } = await reachSubmitBoundary();
    const outcome = await recordApplyJobError(jobId, leaseId, "the click timed out");
    expect(outcome).toBe("needs_human");
    const stuck = await requireJob(jobId);
    expect(stuck.status).toBe("needs_human");
    expect(stuck.submitAttemptedAt).toBeInstanceOf(Date);
    expect(isPastSubmitBoundary(stuck.phase)).toBe(true);

    expect(await abandonApplyJob(userId, jobId)).toEqual({ kind: "not-abandonable" });

    const stillStuck = await requireJob(jobId);
    expect(stillStuck.status).toBe("needs_human");
    expect(stillStuck.submitAttemptedAt).toEqual(stuck.submitAttemptedAt);
  });

  it("the submit_attempted_at IS NULL clause is load-bearing on its own, same as resumeApplyJob's", async () => {
    // Same scenario as resumeApplyJob's own version of this test: someone
    // widens PRE_SUBMIT_PHASES or the phase filter without noticing the
    // column, and this clause is the last thing standing. CHECK #2 is
    // dropped here to build the row it is normally the backstop against.
    const paused = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "q", STRUCTURAL_NOTICE),
    ).toBe("paused");

    await withoutChecks(
      [SUBMIT_ATTEMPT_MATCHES_PHASE],
      async () => {
        await pool.query("UPDATE applybot_jobs SET submit_attempted_at = now() WHERE id = $1", [
          paused.jobId,
        ]);
        const drifted = await requireJob(paused.jobId);
        expect(drifted.status).toBe("needs_human");
        expect(PRE_SUBMIT_PHASES as readonly string[]).toContain(drifted.phase);
        expect(drifted.submitAttemptedAt).toBeInstanceOf(Date);

        expect(await abandonApplyJob(paused.userId, paused.jobId)).toEqual({
          kind: "not-abandonable",
        });
        expect((await requireJob(paused.jobId)).status).toBe("needs_human");
      },
      async () => {
        await pool.query("UPDATE applybot_jobs SET phase = 'submitting' WHERE id = $1", [
          paused.jobId,
        ]);
      },
    );
  });

  // REVIEW NOTE (ticket 5774682, second pass): two clauses in
  // abandonApplyJob's UPDATE are UNPINNED by this suite, measured by
  // mutation rather than assumed -- noted here rather than "fixed" with a
  // test, because in both cases the SHIPPED CODE is correct and the gap is
  // in what this suite happens to exercise, not in the query.
  //
  //  - `AND phase = ANY ($3::text[])` -- making this vacuous (e.g.
  //    `OR true`) still passes the suite. It is not a live hole: the
  //    SAME-STATEMENT CHECK `applybot_jobs_submit_attempt_matches_phase`
  //    already makes "post-submit-boundary phase with a NULL
  //    `submit_attempted_at`" unwritable, so the `submit_attempted_at IS
  //    NULL` clause two lines below already covers every row the phase
  //    clause would otherwise be the only thing excluding. Removing the
  //    phase clause would still leave a defence-in-depth property worse
  //    (one fewer independent check, same shape as resumeApplyJob's own
  //    "the submit_attempted_at IS NULL clause is load-bearing on its
  //    own" test two tests up, which is the one place this suite DOES pin
  //    that column directly) -- but it would not let a post-boundary row
  //    through.
  //  - `finished_at = now()` -- replacing this with the no-op
  //    `finished_at = finished_at` still passes the suite, because a
  //    `needs_human` row already has a non-NULL `finished_at` from the
  //    pause itself (pauseApplyJobForQuestions sets it), so the assertion
  //    `ended.finishedAt` being an instance of `Date` is satisfied by that
  //    STALE value rather than by abandon's own write. No test here
  //    distinguishes "abandon re-stamped finished_at" from "abandon left
  //    the pause's old timestamp alone".
  //
  // Both measured directly: mutating each clause in turn and re-running
  // this file's abandon tests. Neither mutation is worth chasing with a
  // new assertion on its own -- the first is provably redundant with an
  // existing CHECK, and the second would only be interesting if a caller
  // ever needed "how long has this been cancelled" measured from THIS
  // transition rather than from the original pause, which nothing today
  // does.
});

// --------------------------------------------------------------------------
// The pause operation.
// --------------------------------------------------------------------------
describe("pauseApplyJobForQuestions", () => {
  it("records the questions in order, with their control shape and options", async () => {
    const { userId, jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Two questions", [
        {
          questionText: "Are you authorised to work in the US?",
          controlKind: "text",
          kind: "field",
        },
        {
          questionText: "How did you hear about us?",
          controlKind: "choice",
          options: [
            { value: "li", label: "LinkedIn" },
            { value: "fr", label: "A friend" },
          ],
          kind: "field",
        },
      ]),
    ).toBe("paused");

    const questions = await listApplyJobQuestions(userId, jobId);
    expect(questions).toHaveLength(2);
    expect(questions.map((q) => q.ordinal)).toEqual([1, 2]);
    expect(questions[0].questionText).toBe("Are you authorised to work in the US?");
    expect(questions[0].controlKind).toBe("text");
    expect(questions[0].options).toBeNull();
    expect(questions[0].answer).toBeNull();
    expect(questions[0].answeredAt).toBeNull();
    expect(questions[1].controlKind).toBe("choice");
    expect(questions[1].options).toEqual([
      { value: "li", label: "LinkedIn" },
      { value: "fr", label: "A friend" },
    ]);
    // Every row carries the job's own owner, taken from the UPDATE's
    // RETURNING rather than from an argument.
    expect(questions.every((q) => q.userId === userId)).toBe(true);
  });

  it("REFUSES to pause a job at or past the submit boundary -- that is an unknown submit, not a question", async () => {
    const { jobId, userId, leaseId } = await reachSubmitBoundary();

    expect(await pauseApplyJobForQuestions(jobId, leaseId, "can I ask?", ONE_QUESTION)).toBe(
      "not-owned",
    );

    // Nothing moved, and no question row was written: the whole thing is
    // one transaction, so a refused pause leaves no orphan.
    const job = await requireJob(jobId);
    expect(job.status).toBe("running");
    expect(job.phase).toBe("submitting");
    expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
  });

  it("refuses a stale lease, and writes no questions", async () => {
    const { userId, jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(
        claimed.id,
        "11111111-1111-1111-1111-111111111111",
        "q",
        ONE_QUESTION,
      ),
    ).toBe("not-owned");
    expect((await requireJob(jobId)).status).toBe("running");
    expect(await listApplyJobQuestions(userId, jobId)).toEqual([]);
  });

  it("refuses an empty question list: a pause with nothing to answer is a job the user can never release", async () => {
    const claimedFixture = await makeJob();
    const claimed = await claimOne();
    await expect(
      pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "nothing to ask", []),
    ).rejects.toThrow(/at least one question/);
    expect((await requireJob(claimedFixture.jobId)).status).toBe("running");
  });

  it("listApplyJobQuestions is scoped to the requesting user: a plan's owner is the only one who can read its questions", async () => {
    const { jobId } = await makeJob();
    const claimed = await claimOne();
    expect(await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "q", ONE_QUESTION)).toBe(
      "paused",
    );
    const stranger = await createUser("nosy@example.com");
    expect(await listApplyJobQuestions(stranger.id, jobId)).toEqual([]);
  });
});

// --------------------------------------------------------------------------
// The two new tables: the PII shape §11.3 item 8 asks for.
// --------------------------------------------------------------------------
describe("applybot_job_plans and applybot_job_questions", () => {
  it("cannot name an owner the job does not have -- the composite (job_id, user_id) key makes a cross-user row unrepresentable", async () => {
    const { jobId, userId } = await makeJob();
    const stranger = await createUser("elsewhere@example.com");

    // The attack this closes: a plan contains the user's name, phone,
    // email, eligibility answers and chosen resume, so a row that names
    // one user's job and another user's id turns any user-scoped read into
    // a cross-user read. With a plain job_id FK plus a plain user_id FK
    // both of these would be stored happily.
    await expect(
      pool.query("INSERT INTO applybot_job_plans (job_id, user_id, plan) VALUES ($1, $2, '{}')", [
        jobId,
        stranger.id,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      pool.query(
        `INSERT INTO applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, kind)
         VALUES ($1, $2, 1, 'Whose job is this?', 'text', 'field')`,
        [jobId, stranger.id],
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // The owner's own row is accepted, so the rejection above is about the
    // mismatch and not about the insert being malformed.
    await pool.query(
      "INSERT INTO applybot_job_plans (job_id, user_id, plan) VALUES ($1, $2, '{}')",
      [jobId, userId],
    );
  });

  it("holds one plan per job and cascades when the job goes", async () => {
    const { jobId, userId } = await makeJob();
    await pool.query(
      "INSERT INTO applybot_job_plans (job_id, user_id, plan) VALUES ($1, $2, $3::jsonb)",
      [jobId, userId, JSON.stringify({ controls: [] })],
    );
    await expect(
      pool.query("INSERT INTO applybot_job_plans (job_id, user_id, plan) VALUES ($1, $2, '{}')", [
        jobId,
        userId,
      ]),
    ).rejects.toMatchObject({ code: "23505" });

    await pool.query("DELETE FROM applybot_jobs WHERE id = $1", [jobId]);
    const left = await pool.query("SELECT 1 FROM applybot_job_plans WHERE job_id = $1", [jobId]);
    expect(left.rowCount).toBe(0);
  });

  it("refuses an answer without its timestamp, and a timestamp without its answer", async () => {
    const { userId, jobId } = await makeJob();
    const claimed = await claimOne();
    expect(await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "q", ONE_QUESTION)).toBe(
      "paused",
    );
    const [question] = await listApplyJobQuestions(userId, jobId);

    await expect(
      pool.query("UPDATE applybot_job_questions SET answer = '\"3\"'::jsonb WHERE id = $1", [
        question.id,
      ]),
    ).rejects.toThrow(/answer_is_stamped/);
    await expect(
      pool.query("UPDATE applybot_job_questions SET answered_at = now() WHERE id = $1", [
        question.id,
      ]),
    ).rejects.toThrow(/answer_is_stamped/);
    await pool.query(
      "UPDATE applybot_job_questions SET answer = '\"3\"'::jsonb, answered_at = now() WHERE id = $1",
      [question.id],
    );
    const [answered] = await listApplyJobQuestions(userId, jobId);
    expect(answered.answer).toBe("3");
    expect(answered.answeredAt).toBeInstanceOf(Date);
  });

  it("refuses an option list on a control that has no choices, and an unknown control shape", async () => {
    const { jobId, userId } = await makeJob();
    await expect(
      pool.query(
        `INSERT INTO applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, options, kind)
         VALUES ($1, $2, 1, 'Upload your portfolio', 'file', '[{"value":"a","label":"A"}]'::jsonb, 'field')`,
        [jobId, userId],
      ),
    ).rejects.toThrow(/options_need_a_choice/);
    await expect(
      pool.query(
        `INSERT INTO applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, kind)
         VALUES ($1, $2, 1, 'Solve this CAPTCHA', 'bot_check', 'field')`,
        [jobId, userId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses two questions at the same ordinal for one job", async () => {
    const { jobId, userId } = await makeJob();
    const insert = (ordinal: number) =>
      pool.query(
        `INSERT INTO applybot_job_questions (job_id, user_id, ordinal, question_text, control_kind, kind)
         VALUES ($1, $2, $3, 'Same slot', 'text', 'field')`,
        [jobId, userId, ordinal],
      );
    await insert(1);
    await expect(insert(1)).rejects.toMatchObject({ code: "23505" });
    await insert(2);
  });
});

// --------------------------------------------------------------------------
// §5.4's third reason string, and its writer (§11.3 item 9).
// --------------------------------------------------------------------------
describe("the employer-answered reason", () => {
  it("is written by recordApplyJobError when it is given one, and names the status the server returned", async () => {
    const { jobId, leaseId } = await reachSubmitBoundary();
    const reason = employerServerAnsweredReason(502);
    expect(reason).toContain("502");

    expect(await recordApplyJobError(jobId, leaseId, "POST /apply -> 502", reason)).toBe(
      "needs_human",
    );
    const job = await requireJob(jobId);
    expect(job.error).toContain(reason);
    // The raw cause is kept alongside the user-facing sentence, exactly as
    // the default reason does it.
    expect(job.error).toContain("POST /apply -> 502");
    expect(job.error).not.toContain(UNKNOWN_SUBMIT_REASON);
  });

  it("defaults to UNKNOWN_SUBMIT_REASON, so no existing call site changes", async () => {
    const { jobId, leaseId } = await reachSubmitBoundary();
    expect(await recordApplyJobError(jobId, leaseId, "the click timed out")).toBe("needs_human");
    expect((await requireJob(jobId)).error).toContain(UNKNOWN_SUBMIT_REASON);
  });

  it("is IGNORED for a pre-submit job, because the phase -> status decision is still made in SQL", async () => {
    const { jobId } = await makeJob();
    const claimed = await claimOne();
    expect(
      await recordApplyJobError(
        claimed.id,
        claimed.leaseId,
        "boom",
        employerServerAnsweredReason(500),
      ),
    ).toBe("failed");
    const job = await requireJob(jobId);
    expect(job.status).toBe("failed");
    expect(job.error).toBe("boom");
    expect(job.error).not.toContain("500");
  });
});

// --------------------------------------------------------------------------
// The recovery sweep, now that it writes the column too.
// --------------------------------------------------------------------------
describe("the recovery sweep and submit_attempted_at", () => {
  it("preserves the column on a job it moves to needs_human, so the boundary survives the crash it is there for", async () => {
    const { jobId } = await reachSubmitBoundary();
    const crossedAt = (await requireJob(jobId)).submitAttemptedAt;
    await silenceHeartbeat(jobId);

    expect(await recoverAbandonedApplyJobs(1_000)).toEqual({
      requeued: 0,
      needsHuman: 1,
      failed: 0,
    });
    const recovered = await requireJob(jobId);
    expect(recovered.status).toBe("needs_human");
    expect(recovered.phase).toBe("submitting");
    expect(recovered.submitAttemptedAt).toEqual(crossedAt);
    expect(recovered.error).toBe(UNKNOWN_SUBMIT_REASON);
  });

  it("preserves it on a 'submitted' job too", async () => {
    const { jobId, leaseId } = await reachSubmitBoundary();
    expect(await markApplyJobSubmitted(jobId, leaseId)).toBe(true);
    const crossedAt = (await requireJob(jobId)).submitAttemptedAt;
    await silenceHeartbeat(jobId);

    expect((await recoverAbandonedApplyJobs(1_000)).needsHuman).toBe(1);
    const recovered = await requireJob(jobId);
    expect(recovered.error).toBe(SUBMITTED_NOT_RECORDED_REASON);
    expect(recovered.submitAttemptedAt).toEqual(crossedAt);
  });

  it("gives up on a pre-submit job out of attempts without tripping the write-once trigger", async () => {
    const { jobId } = await makeJob();
    const claimed = await claimOne();
    await pool.query("UPDATE applybot_jobs SET attempts = $2 WHERE id = $1", [
      jobId,
      MAX_APPLY_JOB_ATTEMPTS,
    ]);
    expect(claimed.id).toBe(jobId);
    await silenceHeartbeat(jobId);

    expect(await recoverAbandonedApplyJobs(1_000)).toEqual({
      requeued: 0,
      needsHuman: 0,
      failed: 1,
    });
    const given = await requireJob(jobId);
    expect(given.status).toBe("failed");
    expect(given.submitAttemptedAt).toBeNull();
  });
});

// --------------------------------------------------------------------------
// THE APPLICATION'S OWN STATUS COLUMN (ticket 483bb56). Before this ticket a
// pause left status_events untouched -- the dashboard's status column said
// nothing about the thing actually blocking the user. See
// writeApplyBotStatusEvent's and APPLYBOT_PAUSE_ELIGIBLE_STATUS's doc
// comments in src/applybot/jobs.ts for the guard and the resume-restore
// argument; this file pins the behaviour those comments argue for.
// --------------------------------------------------------------------------
describe("a pause moves the application to needs_action, and a resume moves it back", () => {
  it("pauses from 'backlog' to 'needs_action', writing exactly one history entry", async () => {
    const { jobId, applicationId } = await makeJobWithBacklogStatus();
    const before = await getApplicationStatusHistory(applicationId);
    expect(before.map((event) => event.status)).toEqual(["backlog"]);

    const claimed = await claimOne();
    expect(claimed.id).toBe(jobId);
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");

    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual(["backlog", "needs_action"]);
    const written = after[after.length - 1];
    expect(written.source).toBe("applybot");
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");
  });

  it("pauses from a status-less application (no history at all) to 'needs_action'", async () => {
    // makeJob, not makeJobWithBacklogStatus: the "cannot happen in
    // production" case (ApplicationWithCurrentStatus's own doc comment in
    // src/db/queries.ts), which the pause guard treats the same as
    // 'backlog' -- "below the funnel" -- rather than refusing to act.
    const { jobId, applicationId } = await makeJob();
    expect(await getApplicationStatusHistory(applicationId)).toEqual([]);

    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");

    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual(["needs_action"]);
    expect(after[0].source).toBe("applybot");
  });

  it("resume restores 'backlog', writing exactly one more history entry", async () => {
    const { jobId, userId, applicationId } = await makeJobWithBacklogStatus();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");

    expect((await resumeApplyJob(userId, jobId)).kind).toBe("resumed");

    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual(["backlog", "needs_action", "backlog"]);
    const restored = after[after.length - 1];
    expect(restored.source).toBe("applybot");
    expect(await getCurrentApplicationStatus(applicationId)).toBe("backlog");
  });

  // --------------------------------------------------------------------------
  // Renamed and rewritten after `opus` review round 2 (ticket 483bb56):
  // abandon used to leave the application STRANDED at 'needs_action' with
  // no job behind it at all (see abandonApplyJob's own doc comment for the
  // reproduced shape). Now that abandon restores 'backlog' exactly like
  // resume does, "pause, abandon, pause again" is no longer one continuous
  // episode that must not duplicate its row -- it is two SEPARATE episodes,
  // each bracketed by its own restore, and each is correctly entitled to
  // its own needs_action row. The old name/assertion ("still exactly one
  // needs_action row") described the stranding bug, not the fix. The
  // still-true duplicate-prevention case moved to the next test below,
  // which uses a row abandon is NOT allowed to touch at all.
  // --------------------------------------------------------------------------
  it("abandon restores 'backlog' when it clears a row ApplyBot wrote, and a later job on the same application starts a fresh episode", async () => {
    const { jobId, userId, applicationId } = await makeJobWithBacklogStatus();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");

    // THE FIX: abandon clears its own needs_action row back to 'backlog',
    // the same restore value and the same guard resumeApplyJob uses --
    // see abandonApplyJob's doc comment. No more stranding.
    expect((await abandonApplyJob(userId, jobId)).kind).toBe("abandoned");
    expect(await getCurrentApplicationStatus(applicationId)).toBe("backlog");

    const second = await enqueueApplyJob(userId, applicationId, "user");
    if (second.kind !== "enqueued") {
      throw new Error(`expected a second job to enqueue, got ${second.kind}`);
    }
    const reclaimed = await claimOne();
    expect(reclaimed.id).toBe(second.job.id);
    expect(
      await pauseApplyJobForQuestions(reclaimed.id, reclaimed.leaseId, "Still needs an answer", [
        {
          questionText: "What is your notice period?",
          controlKind: "text",
          kind: "field",
        },
      ]),
    ).toBe("paused");

    // Four real events, not a duplicate of any one of them: the initial
    // backlog, the first pause's needs_action, abandon's restore back to
    // backlog, and the second job's own (new) needs_action.
    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual([
      "backlog",
      "needs_action",
      "backlog",
      "needs_action",
    ]);
    expect(after.every((event) => event.source === "applybot" || event.source === "search")).toBe(
      true,
    );
  });

  it("a second pause attempt does not duplicate a 'needs_action' row that is not ApplyBot's to clear, even across an abandon", async () => {
    const { jobId, userId, applicationId } = await makeJobWithBacklogStatus();
    // A manual (tracker-import) needs_action row -- see the test above
    // this block for the full scenario this mirrors. Neither pause nor
    // abandon may touch it: pause because it is not eligible to write
    // over an existing needs_action, and abandon because its guard
    // (identical to resumeApplyJob's) only clears a row sourced
    // 'applybot'.
    await addStatusEvent({ applicationId, status: "needs_action", source: "manual" });
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");

    const claimed = await claimOne();
    expect(claimed.id).toBe(jobId);
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");
    expect((await getApplicationStatusHistory(applicationId)).map((event) => event.status)).toEqual(
      ["backlog", "needs_action"],
    );

    expect((await abandonApplyJob(userId, jobId)).kind).toBe("abandoned");
    // Not restored: this needs_action row is 'manual', not 'applybot'.
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");

    const second = await enqueueApplyJob(userId, applicationId, "user");
    if (second.kind !== "enqueued") {
      throw new Error(`expected a second job to enqueue, got ${second.kind}`);
    }
    const reclaimed = await claimOne();
    expect(reclaimed.id).toBe(second.job.id);
    expect(
      await pauseApplyJobForQuestions(reclaimed.id, reclaimed.leaseId, "Still needs an answer", [
        {
          questionText: "What is your notice period?",
          controlKind: "text",
          kind: "field",
        },
      ]),
    ).toBe("paused");

    // Still exactly the original two rows: backlog, then the one manual
    // needs_action -- never duplicated, never touched.
    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual(["backlog", "needs_action"]);
    expect(after[after.length - 1].source).toBe("manual");
  });

  it("does not overwrite a user-set 'not_interested' status", async () => {
    const { jobId, userId, applicationId } = await makeJobWithBacklogStatus();
    const dismissed = await markApplicationNotInterested(userId, applicationId);
    expect(dismissed.ok).toBe(true);
    expect(await getCurrentApplicationStatus(applicationId)).toBe("not_interested");

    const claimed = await claimOne();
    expect(claimed.id).toBe(jobId);
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");

    // Unchanged: still exactly the two events from before the pause, and
    // the application is still 'not_interested', not 'needs_action'.
    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual(["backlog", "not_interested"]);
    expect(await getCurrentApplicationStatus(applicationId)).toBe("not_interested");
  });

  it.each(["rejected", "offer"] as const)(
    "does not overwrite a '%s' status",
    async (terminalStatus) => {
      const { jobId, applicationId } = await makeJobWithBacklogStatus();
      await addStatusEvent({ applicationId, status: terminalStatus, source: "email" });
      expect(await getCurrentApplicationStatus(applicationId)).toBe(terminalStatus);

      const claimed = await claimOne();
      expect(claimed.id).toBe(jobId);
      expect(
        await pauseApplyJobForQuestions(
          claimed.id,
          claimed.leaseId,
          "Needs an answer",
          ONE_QUESTION,
        ),
      ).toBe("paused");

      const after = await getApplicationStatusHistory(applicationId);
      expect(after.map((event) => event.status)).toEqual(["backlog", terminalStatus]);
      expect(await getCurrentApplicationStatus(applicationId)).toBe(terminalStatus);
    },
  );

  it("resume does not regress a status that moved on while the job was paused", async () => {
    const { jobId, userId, applicationId } = await makeJobWithBacklogStatus();
    const claimed = await claimOne();
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");

    // While the job sits paused, an email import (say) advances the
    // application past 'needs_action' on its own.
    await addStatusEvent({ applicationId, status: "applied", source: "email" });
    expect(await getCurrentApplicationStatus(applicationId)).toBe("applied");

    expect((await resumeApplyJob(userId, jobId)).kind).toBe("resumed");

    // Resume must not drag it back to 'backlog'.
    expect(await getCurrentApplicationStatus(applicationId)).toBe("applied");
    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual(["backlog", "needs_action", "applied"]);
  });

  // --------------------------------------------------------------------------
  // `opus` review round 1 (ticket 483bb56) found this one: `needs_action`
  // the STATUS is not exclusive to this module.
  // scripts/import-tracker.ts maps Claude Duet's `need` stage to
  // `status: "needs_action", source: "manual"` -- somewhere in her tracker
  // export (126 rows total; the `need`-stage subset is unknown and
  // necessarily much smaller) -- and enqueueApplyJob has no status
  // precondition, so one of those rows can sit under a live ApplyBot job.
  // The first version
  // of resumeApplyJob's guard checked only `current === "needs_action"` and
  // demoted exactly this shape of row to `backlog`, attributing the change
  // to `applybot`, indistinguishable from doing that to one of Nicole's
  // real rows. Reproduced against the pre-fix code (confirmed failing with
  // `expected 'backlog' to be 'needs_action'`) before the source check was
  // added to writeApplyBotStatusEvent's predicate.
  // --------------------------------------------------------------------------
  it("resume does not touch a 'needs_action' row it did not write (a manual/tracker-import one)", async () => {
    const { jobId, userId, applicationId } = await makeJobWithBacklogStatus();
    // Simulates scripts/import-tracker.ts's 'need' -> needs_action mapping:
    // a status Nicole set by hand (well, by re-running her importer), not
    // one ApplyBot wrote.
    await addStatusEvent({ applicationId, status: "needs_action", source: "manual" });
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");

    const claimed = await claimOne();
    expect(claimed.id).toBe(jobId);
    expect(
      await pauseApplyJobForQuestions(claimed.id, claimed.leaseId, "Needs an answer", ONE_QUESTION),
    ).toBe("paused");
    // Pause correctly declines to write: the application is already
    // 'needs_action' (source 'manual'), so writeApplyBotStatusEvent's
    // eligibility check (current === null || current === 'backlog') is
    // false regardless of source. Still exactly the two pre-existing rows.
    expect((await getApplicationStatusHistory(applicationId)).map((event) => event.status)).toEqual(
      ["backlog", "needs_action"],
    );

    expect((await resumeApplyJob(userId, jobId)).kind).toBe("resumed");

    // THE FIX: resume must not clear a 'needs_action' row it did not write.
    // No new history row, and the status is still 'needs_action' (manual).
    const after = await getApplicationStatusHistory(applicationId);
    expect(after.map((event) => event.status)).toEqual(["backlog", "needs_action"]);
    expect(after[after.length - 1].source).toBe("manual");
    expect(await getCurrentApplicationStatus(applicationId)).toBe("needs_action");
  });
});
