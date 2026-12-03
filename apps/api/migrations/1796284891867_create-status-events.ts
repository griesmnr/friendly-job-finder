import { APPLICATION_STATUSES } from "@friendly-job-finder/shared";
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

// Allowed `status` values come from packages/shared's APPLICATION_STATUSES
// -- the single source of truth for the status list -- rather than being
// retyped here. If that list changes, this CHECK constraint's SQL text
// changes with it on the next migration that touches it (CHECK constraints
// can't "import" a runtime array -- Postgres only sees the literal SQL
// below), but at least the TypeScript source never duplicates the list by
// hand.
const statusCheck = `status IN (${APPLICATION_STATUSES.map((status) => `'${status}'`).join(", ")})`;

// "source" here is e-mail/manual provenance of the status event itself (did
// a human log it, or did it come from parsing an email), NOT the
// application's source/notes field from the previous migration. Kept as a
// plain string CHECK rather than pulled from packages/shared, since the
// ticket only asked for the *status* enum to come from shared.
const SOURCES = ["manual", "email"] as const;
const sourceCheck = `source IN (${SOURCES.map((source) => `'${source}'`).join(", ")})`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("status_events", {
    // bigserial (not uuid, unlike users/applications) so plain `id ASC` is
    // a meaningful insertion-order tiebreaker when two events share the
    // same detected_at -- see getApplicationStatusHistory's ORDER BY.
    id: {
      type: "bigserial",
      primaryKey: true,
    },
    application_id: {
      type: "uuid",
      notNull: true,
      references: "applications",
      onDelete: "CASCADE",
    },
    status: {
      type: "text",
      notNull: true,
      check: statusCheck,
    },
    detected_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    source: {
      type: "text",
      notNull: true,
      check: sourceCheck,
    },
    raw_note: {
      type: "text",
    },
  });

  pgm.createIndex("status_events", "application_id");
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("status_events");
}
