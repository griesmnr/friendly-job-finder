import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * search_preferences.expand_nearby_cities: the opt-in "include nearby
 * cities" checkbox's persisted state (ticket 9cdd004, epic d62da24).
 *
 * Defaults to false, like every other column on this table (see the
 * original create-search-preferences migration's header) -- an existing
 * saved row, and a brand-new one, both get the strict/literal-only
 * behavior unless a user affirmatively opts in. This is NOT a nullable
 * column, for the same reason the other four aren't: "never saved" is
 * represented entirely by "no row exists" (see findSearchPreferences in
 * src/db/queries.ts), not by NULL in an existing row.
 *
 * When true, apps/api/src/search/filter.ts additionally expands
 * nearLocations' location matching via apps/api/src/search/nearbyCities.ts's
 * distance-based (60-mile radius) matcher. See filter.ts's
 * JobMatchCriteria.expandNearbyCities doc comment for the exact contract,
 * and nearbyCities.ts's module comment for why this is opt-in and
 * distance-based rather than default-on or a curated metro table.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn("search_preferences", {
    expand_nearby_cities: {
      type: "boolean",
      notNull: true,
      default: false,
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumn("search_preferences", "expand_nearby_cities");
}
