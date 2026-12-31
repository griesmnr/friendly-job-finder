import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Allows status_events.source = 'applybot' (ticket 483bb56).
 *
 * WHY A NEW VALUE RATHER THAN REUSING ONE. The three existing sources are
 * "did a person log it by hand" ('manual'), "did parsing an email say so"
 * ('email'), and "did the app's own live search find it" ('search'). A
 * status event written because ApplyBot itself paused on a question --
 * or resumed off that pause -- is none of those: nobody typed it, no email
 * was involved, and it is not the search engine finding a posting. Calling
 * it 'manual' would make the dashboard's history claim the user logged a
 * status change they never made (and would collide with the one thing
 * 'manual' currently guarantees elsewhere in this codebase: that a
 * `not_interested` row can only have been written by
 * markApplicationNotInterested -- see that function's doc comment in
 * src/db/queries.ts).
 *
 * Mirrors StatusEventSource in packages/shared, widened in the same ticket.
 * Like the status check (see widen-status-events-status-check.ts) and the
 * 'search' widening this one is modeled on
 * (add-search-to-status-events-source.ts), the lists are literals frozen
 * into this file: this migration runs once per database, so a later change
 * needs another migration, not an edit here.
 */
const CONSTRAINT_NAME = "status_events_source_check";

const ORIGINAL_SOURCES = ["manual", "email", "search"] as const;
const WIDENED_SOURCES = [...ORIGINAL_SOURCES, "applybot"] as const;

function sourceCheck(sources: readonly string[]): string {
  return `source IN (${sources.map((source) => `'${source}'`).join(", ")})`;
}

export async function up(pgm: MigrationBuilder): Promise<void> {
  // Safe widen: every existing row is one of ORIGINAL_SOURCES, a strict subset.
  pgm.dropConstraint("status_events", CONSTRAINT_NAME);
  pgm.addConstraint("status_events", CONSTRAINT_NAME, { check: sourceCheck(WIDENED_SOURCES) });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // LOSSY NARROW, same policy as widen-status-events-status-check.ts's and
  // add-search-to-status-events-source.ts's down(): if any 'applybot' rows
  // exist, re-adding the narrow CHECK fails (Postgres validates existing
  // rows), and this rollback cannot succeed until a human decides what
  // those rows should become. Silently relabelling them 'manual' or
  // deleting them is a product decision a rollback script must not make
  // unasked.
  pgm.dropConstraint("status_events", CONSTRAINT_NAME);
  pgm.addConstraint("status_events", CONSTRAINT_NAME, { check: sourceCheck(ORIGINAL_SOURCES) });
}
