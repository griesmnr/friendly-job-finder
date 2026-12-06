import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Allows status_events.source = 'search' (ticket 615f83c).
 *
 * WHY A NEW VALUE RATHER THAN REUSING ONE. create-status-events.ts defines
 * `source` as the provenance of the event: did a person log it ('manual'),
 * or was it inferred from an email ('email'). The live search engine
 * (src/search/run.ts) records a 'backlog' event for every posting it finds.
 * That is neither: nobody typed it, and no email was involved. Labelling it
 * 'manual' would make the dashboard's history claim the user logged a job
 * they have never seen, and would make "which of my applications did search
 * invent?" unanswerable later. That question matters while the
 * deterministic matcher is new and being debugged (epic c8d2314).
 *
 * Mirrors StatusEventSource in packages/shared, widened in the same ticket.
 * Like the status check (see widen-status-events-status-check.ts), the
 * lists are literals frozen into this file: this migration runs once per
 * database, so a later change needs another migration, not an edit here.
 */
const CONSTRAINT_NAME = "status_events_source_check";

const ORIGINAL_SOURCES = ["manual", "email"] as const;
const WIDENED_SOURCES = [...ORIGINAL_SOURCES, "search"] as const;

function sourceCheck(sources: readonly string[]): string {
  return `source IN (${sources.map((source) => `'${source}'`).join(", ")})`;
}

export async function up(pgm: MigrationBuilder): Promise<void> {
  // Safe widen: every existing row is 'manual' or 'email', a strict subset.
  pgm.dropConstraint("status_events", CONSTRAINT_NAME);
  pgm.addConstraint("status_events", CONSTRAINT_NAME, { check: sourceCheck(WIDENED_SOURCES) });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // LOSSY NARROW, same policy as widen-status-events-status-check.ts's
  // down(): if any 'search' rows exist, re-adding the narrow CHECK fails
  // (Postgres validates existing rows), and this rollback cannot succeed
  // until a human decides what those rows should become. Silently
  // relabelling them 'manual' or deleting the applications search created
  // is a product decision a rollback script must not make unasked.
  pgm.dropConstraint("status_events", CONSTRAINT_NAME);
  pgm.addConstraint("status_events", CONSTRAINT_NAME, { check: sourceCheck(ORIGINAL_SOURCES) });
}
