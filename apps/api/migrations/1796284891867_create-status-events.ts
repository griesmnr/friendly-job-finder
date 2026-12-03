import { APPLICATION_STATUSES } from "@friendly-job-finder/shared";
import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

// Allowed `status` values come from packages/shared's APPLICATION_STATUSES
// -- the single source of truth for the status list -- rather than being
// retyped here. But this only fixes the constraint's SQL text AT THE TIME
// THIS FILE WAS WRITTEN: node-pg-migrate keys applied migrations by
// filename, so once this migration has run against a DB, editing this file
// is a permanent no-op there -- `up` will just report "No migrations to
// run!" and the already-created constraint keeps whatever values were
// baked in originally. If APPLICATION_STATUSES ever gains or loses a
// value, that does NOT update this constraint automatically -- it requires
// a NEW migration that ALTERs/replaces this CHECK constraint. Until that
// migration exists, shared and the DB can silently drift apart: fresh DBs
// would even pass a naive "is this status accepted" test (nothing to
// compare against yet), while existing DBs would reject the new status at
// runtime. See db.test.ts's "DB CHECK constraint matches
// APPLICATION_STATUSES" test, which exists specifically to catch that
// drift instead of letting it pass silently.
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
