import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Adds the persisted flag behind the dashboard's ApplicationPreferencesNudge
 * "No thanks" button (ticket df4a5db): once true, that nudge never shows
 * again for this user, even though applicationPreferencesConfigured
 * (whether an application_preferences row exists for them) stays false --
 * the two are deliberately independent signals the dashboard ORs together,
 * not one derived from the other.
 *
 * Lives on `users` rather than `application_preferences`: every user
 * already has exactly one users row (created at sign-in -- see
 * findOrCreateUserByEmail), whereas application_preferences only gets a row
 * once someone actually saves preferences. Putting this flag there would
 * mean creating a sparse row (or relaxing its many NOT NULL/CHECK columns)
 * just to remember a "No thanks" click from a user who may never configure
 * anything.
 *
 * NOT NULL DEFAULT false, no backfill needed: every existing user has never
 * clicked "No thanks" on a button that, before this ticket, did not exist --
 * false is the only correct value for all of them.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns("users", {
    application_preferences_nudge_dismissed: {
      type: "boolean",
      notNull: true,
      default: false,
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumns("users", ["application_preferences_nudge_dismissed"]);
}
