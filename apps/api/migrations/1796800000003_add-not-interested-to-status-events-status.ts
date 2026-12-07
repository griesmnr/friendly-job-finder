import { APPLICATION_STATUSES } from "@friendly-job-finder/shared";
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

// Same constraint, same name, same drop-and-re-add approach as
// widen-status-events-status-check.ts -- see that file's header comment
// for the full reasoning (one constraint per {table}_{column}_check, both
// up() and down() replace it under this same name so there is never a
// moment with two competing CHECK constraints on the same column).
const CONSTRAINT_NAME = "status_events_status_check";

// Adds "not_interested" (ticket f1c6cc0: the applicant declining a
// backlog/needs_action item before ever applying -- see packages/shared's
// ApplicationStatus doc comment). Same "evaluated when this migration
// actually RUNS, not frozen at write-time" caveat as
// widen-status-events-status-check.ts applies here too -- node-pg-migrate
// never re-runs an already-applied migration, so the first run anywhere
// captures whatever APPLICATION_STATUSES says at that moment, and a later
// change needs yet another new migration, not an edit here.
const widenedCheck = `status IN (${APPLICATION_STATUSES.map((status) => `'${status}'`).join(", ")})`;

// The 8-value set this migration widens from, frozen here as a literal
// (NOT derived from APPLICATION_STATUSES, which by the time this file
// exists already has 9 values) so down() narrows back to exactly what
// widen-status-events-status-check.ts last left the constraint as.
const ORIGINAL_STATUSES = [
  "backlog",
  "needs_action",
  "applied",
  "heard_back",
  "interviewing",
  "offer",
  "rejected",
  "closed",
] as const;
const originalCheck = `status IN (${ORIGINAL_STATUSES.map((status) => `'${status}'`).join(", ")})`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  // Safe widen: every existing row's status is one of ORIGINAL_STATUSES, a
  // strict subset of the new 9-value set, so no existing row can fail the
  // new, broader constraint. No data migration/backfill needed.
  pgm.dropConstraint("status_events", CONSTRAINT_NAME);
  pgm.addConstraint("status_events", CONSTRAINT_NAME, { check: widenedCheck });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // NOTE -- lossy narrow, not a true inverse of up(), same policy as
  // widen-status-events-status-check.ts's down(): if any row already has
  // status 'not_interested' when this runs, the ADD CONSTRAINT below fails
  // outright (Postgres validates existing rows against a newly added CHECK
  // by default), and this migration cannot succeed until those rows are
  // reassigned or deleted by hand first. Deliberately not done silently
  // here -- choosing a fallback status or discarding rows is a product
  // decision, not something a rollback script should decide unasked.
  pgm.dropConstraint("status_events", CONSTRAINT_NAME);
  pgm.addConstraint("status_events", CONSTRAINT_NAME, { check: originalCheck });
}
