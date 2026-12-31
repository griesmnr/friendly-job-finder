import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Adds `applybot_jobs.origin` -- WHO put this row on the queue (ticket
 * `a492791`).
 *
 * WHY THIS COLUMN EXISTS AT ALL. `enqueueApplyJob` (src/applybot/jobs.ts) is
 * the one `INSERT INTO applybot_jobs` in this codebase, and it has two
 * callers: the authenticated "Apply with ApplyBot" route
 * (src/applications/routes.ts), behind a signed-in user's press, and
 * `scripts/applybot-enqueue.ts`, an operator CLI with no press behind it at
 * all. Until `ca53c77` (2026-12-31) that difference was a technicality --
 * `buildSubmissionDependencies` answered the constant `"absent"` for
 * `userPresence`, so every job from every source refused at `permissionFor`'s
 * fill gate and typed nothing. `ca53c77` opened that gate, and the two rows
 * became INDISTINGUISHABLE at exactly the moment the difference started to
 * matter: a row the CLI created is now claimed, filled and SUBMITTED to a
 * real employer on the named user's behalf, with nobody having pressed
 * anything.
 *
 * This column is the distinction, stored on the row rather than enforced at
 * the CLI, because a guard in the script protects only that script.
 * `claimNextApplyJob` reads it, `ClaimedApplyJob` carries it, and
 * `buildSubmissionDependencies`'s `userPresence` answers `"absent"` for
 * anything that is not `'user'` -- which is the branch `permissionFor`
 * already had, unchanged, with the reason text `ca53c77` already rewrote to
 * be a claim about THIS RUN ("ApplyBot could not confirm you asked for this
 * particular run"). That sentence is exactly, literally true of an
 * operator-originated row.
 *
 * THE DEFAULT IS WRITTEN TWICE, AND THAT IS THE WHOLE SAFETY PROPERTY.
 *
 *   1. `ADD COLUMN ... NOT NULL DEFAULT 'user'` backfills every row that
 *      already exists as `'user'`. Those rows predate this column and the
 *      hazard it guards is prospective: Nicole has paused jobs on this queue
 *      right now, and marking her live queue `'operator'` would silently
 *      turn the first real submission she is waiting for into a
 *      prepare-only run. A backfill is not an assertion about how each of
 *      those rows was really created -- it is the choice not to change
 *      behaviour for rows that exist, while changing it for every row made
 *      from here on.
 *   2. `ALTER COLUMN ... SET DEFAULT 'operator'` then makes the SAFE value
 *      the one an INSERT gets when it does not say. That is the direction
 *      that survives the failure this ticket is actually about -- someone
 *      adding a second script later and not thinking about this column. In
 *      TypeScript `enqueueApplyJob`'s third parameter is REQUIRED, so a new
 *      caller cannot omit it; this default is the backstop for anything that
 *      reaches the table without going through that function.
 *
 * The two steps are in this order on purpose and cannot be collapsed: one
 * default has to serve the rows that exist and the other the rows that do
 * not, and they are opposite values.
 *
 * MIGRATION TIMESTAMP: `1799700000000`, reserved by the PM before dispatch.
 * `main`'s newest at dispatch time was
 * `1799600000000_add-applybot-to-status-events-source.ts`.
 */

const JOBS = "applybot_jobs";
const ORIGIN_CHECK = "applybot_jobs_origin_check";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn(JOBS, {
    origin: {
      type: "text",
      notNull: true,
      default: "user",
      comment:
        "Who put this row on the queue: 'user' (a signed-in press of Apply with ApplyBot) or 'operator' (scripts/applybot-enqueue.ts). Only 'user' can reach the fill phase -- see src/applybot/submission/index.ts's userPresence.",
    },
  });

  // Step 2 of the header's "written twice": from here on, an INSERT that
  // does not name the column gets the value that CANNOT submit.
  pgm.alterColumn(JOBS, "origin", { default: "operator" });

  pgm.addConstraint(JOBS, ORIGIN_CHECK, {
    check: `origin IN ('user', 'operator')`,
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // REFUSES WHILE AN ACTIVE OPERATOR-ORIGINATED ROW EXISTS, for the same
  // reason 1799200000000's down refuses a `cancelled` row: the previous
  // schema has nowhere to put the distinction, and here losing it is not
  // cosmetic -- a queued/running/needs_human row that currently CANNOT
  // reach the fill phase becomes one that can, which is the exact hazard
  // this migration exists to close. A terminal operator row
  // (succeeded/failed/cancelled) is not refused: it will never be claimed
  // again, so dropping its label changes nothing.
  pgm.sql(`
    DO $$
    DECLARE live integer;
    BEGIN
      SELECT count(*) INTO live FROM ${JOBS}
       WHERE origin <> 'user' AND status IN ('queued', 'running', 'needs_human');
      IF live > 0 THEN
        RAISE EXCEPTION
          'cannot roll back 1799700000000: % applybot_jobs row(s) are operator-originated and still active. Rolling back would make them submittable on their user''s behalf. Cancel or finish them by hand first.', live;
      END IF;
    END $$;
  `);

  pgm.dropConstraint(JOBS, ORIGIN_CHECK);
  pgm.dropColumn(JOBS, "origin");
}
