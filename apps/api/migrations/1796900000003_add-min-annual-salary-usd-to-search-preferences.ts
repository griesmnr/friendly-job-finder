import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * search_preferences.min_annual_salary_usd: the minimum-salary threshold
 * (ticket a452d00, child 1 of the salary-filter epic 550f649). Storage +
 * API only -- no filtering logic (child 2) and no UI (child 3) yet; this
 * column is not read by src/search/filter.ts and apps/web does not send
 * or display it until those land.
 *
 * NULLABLE, no default, no backfill -- and unlike every other column on
 * this table (title_include/near_locations default to '{}', remote_ok/
 * expand_nearby_cities default to false; see the original
 * create-search-preferences migration's header), NULL is not worked around
 * here. This is the first column on search_preferences where "never set"
 * is itself the normal, permanent state for most rows, not a transitional
 * default -- most users will never set a minimum, and that must mean "no
 * restriction", exactly like nearLocations being empty means "no location
 * restriction" (see SearchPreferencesResponse.nearLocations' comment in
 * packages/shared). Every existing row gets NULL automatically, which is
 * already the correct "no minimum set" value for a column nothing wrote
 * before this ticket -- no backfill statement needed.
 *
 * Column name, type and unit convention are reused as-is from this
 * project's one other money field, application_preferences.
 * min_annual_salary_usd (1796800000004_create-application-preferences.ts,
 * src/application-preferences/routes.ts's optionalInteger(0,
 * MAX_ANNUAL_SALARY_USD)): a plain `integer`, whole US dollars per year,
 * CHECK >= 0 -- not cents. A salary filter threshold has no real use case
 * for sub-dollar precision, and reusing the one existing convention in
 * this codebase beats inventing a second, different one for the same kind
 * of value.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn("search_preferences", {
    min_annual_salary_usd: {
      type: "integer",
      check: "min_annual_salary_usd >= 0",
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumn("search_preferences", "min_annual_salary_usd");
}
