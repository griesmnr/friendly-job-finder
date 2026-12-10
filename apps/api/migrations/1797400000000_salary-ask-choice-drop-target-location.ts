import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * application_preferences, two unrelated-but-same-page changes from
 * Nicole's live walkthrough of the ApplyBot preferences form, 2026-12-10
 * (ticket a2830b9). Filed together (one migration, not two) because they
 * touch the same table and the same ticket reviewed both at once -- there
 * is no shared mechanism between them.
 *
 * -----------------------------------------------------------------------
 * 1. SALARY ASK BECOMES A FOUR-WAY CHOICE, REPLACING A BOOLEAN
 * -----------------------------------------------------------------------
 *
 * `accepts_posted_salary_midpoint` asked only yes/no on the midpoint.
 * Nicole's own words: "it should go post the bottom of the salary range,
 * the midpoint, and the top point of the salary range. And then a fourth
 * bullet that said fixed amount." So the boolean is DROPPED and replaced
 * with:
 *
 *  - salary_ask: text, nullable, CHECK IN ('range_bottom',
 *    'range_midpoint', 'range_top', 'fixed_amount'). Null means "not yet
 *    chosen" -- same NULL-means-unanswered discipline as every other
 *    nullable column on this table (see 1796800000004's header).
 *
 *  - fixed_salary_ask_usd: integer, nullable, >= 0. The amount to ask for
 *    when salary_ask is 'fixed_amount'. This is a NEW, SEPARATE column,
 *    deliberately NOT a reuse of min_annual_salary_usd: Nicole's own
 *    framing is that "never under" is a walk-away FLOOR, while this is
 *    what the bot actively ASKS FOR, and a user can sensibly have a floor
 *    of 100k while asking for 140k. min_annual_salary_usd is completely
 *    untouched by this migration.
 *
 * ONE CHECK, WRITTEN AS A BICONDITIONAL, enforces "required when chosen,
 * absent otherwise" in both directions at once, the same shape as
 * 1797300000000's LEASE_CHECK (`(status = 'running') = (lease_id IS NOT
 * NULL)`):
 *
 *   (salary_ask IS NOT DISTINCT FROM 'fixed_amount') = (fixed_salary_ask_usd IS NOT NULL)
 *
 * `IS NOT DISTINCT FROM`, not `=`, on the left side specifically so that
 * salary_ask IS NULL evaluates the left side to a real `false` rather than
 * SQL NULL. A plain `salary_ask = 'fixed_amount'` would make the whole
 * CHECK evaluate to NULL whenever salary_ask is NULL -- and Postgres
 * treats a NULL CHECK result as PASSING -- which would silently let a
 * stray fixed_salary_ask_usd value sit on a row that has not chosen
 * 'fixed_amount' at all. Both sides of this CHECK are therefore ordinary
 * non-null booleans, so `=` between them means exactly what it looks like
 * in every row:
 *
 *   salary_ask            | fixed_salary_ask_usd | passes?
 *   -----------------------+-----------------------+---------
 *   null                   | null                  | yes (nothing chosen yet)
 *   null                   | 50000                 | NO  (stray value, no choice)
 *   'range_bottom'         | null                  | yes
 *   'range_bottom'         | 50000                 | NO  (stray value, wrong choice)
 *   'fixed_amount'         | null                  | NO  (required, missing)
 *   'fixed_amount'         | 50000                 | yes
 *
 * THE LIST IS A FROZEN LITERAL IN THIS FILE, not an import of
 * packages/shared's SALARY_ASKS -- node-pg-migrate never re-runs an
 * applied migration, so this file has to keep meaning the same thing
 * forever even if that constant ever changes later. Same discipline as
 * 1797200000000_create-application-resume-scores.ts's LEVEL_FITS, and the
 * same discipline 1796800000006 claimed to follow but did not (see that
 * file's header for the correction) -- this migration does what that
 * comment said, not what that migration did.
 *
 * NO BACKFILL from the old boolean. `accepts_posted_salary_midpoint`
 * false meant "don't ask for the midpoint", which does not say which of
 * the other three the user would actually want -- there is no honest
 * mapping from {true, false, null} onto the new four-way choice, so none
 * is attempted. Every existing row's new salary_ask starts NULL
 * ("not yet chosen"), matching epic 2876bb5 decision 4 and Nicole's
 * standing no-backfill preference: she nukes and recreates her own user
 * routinely and has said plainly she does not want backfill work done on
 * her behalf.
 *
 * THE PREMISE WAS VERIFIED, not assumed: `jobsearch` (the live database,
 * read-only, never written by this migration or by running it) had
 * exactly one application_preferences row at the time this was written
 * (2026-12-10), with accepts_posted_salary_midpoint = true and
 * target_location NULL. One real value is still discarded below, per the
 * same standing decision -- it is reported in the ticket, not treated as
 * a before-the-fact absolution to skip reporting it.
 *
 * -----------------------------------------------------------------------
 * 2. DROP target_location. willing_to_relocate IS UNTOUCHED.
 * -----------------------------------------------------------------------
 *
 * Nicole's words: "I think we can um take out the moving too. I don't
 * think that's gonna apply to most people. And I think it was tailored
 * for me" -- about target_location specifically (the "where are you
 * moving TO" free-text field), confirmed separately from
 * willing_to_relocate ("Willing to relocate for a job?"), which she asked
 * to keep explicitly: "lets definitely keep willing to relocate in
 * there." This migration drops ONLY target_location. willing_to_relocate
 * has no DDL change here at all.
 *
 * THE COLUMN IS DROPPED, not merely hidden in the UI, because Nicole asked
 * for it gone, and because a column nobody writes to but that still
 * exists is exactly the kind of drift this schema's other comments warn
 * about. EXISTING target_location VALUES ARE NOT RECOVERABLE once this
 * migration's up() runs, including by rolling down() back afterward --
 * down() recreates the column as nullable text, but a recreated column
 * starts empty, the same no-backfill posture as section 1 above. As
 * found above, the one live row's target_location was already NULL, so
 * nothing was actually lost here today -- but the migration does not rely
 * on that being true in general; it is a drop, unconditionally.
 */

const TABLE = "application_preferences";

/**
 * packages/shared's SALARY_ASKS as it stood when this migration was
 * written, FROZEN -- see the header above for why this cannot be an
 * import.
 */
const SALARY_ASKS_AS_OF_THIS_MIGRATION = [
  "range_bottom",
  "range_midpoint",
  "range_top",
  "fixed_amount",
] as const;

const SALARY_ASK_CHECK = `${TABLE}_salary_ask_check`;
const FIXED_SALARY_ASK_RANGE_CHECK = `${TABLE}_fixed_salary_ask_usd_check`;
const FIXED_SALARY_ASK_REQUIRES_CHOICE_CHECK = `${TABLE}_fixed_salary_ask_requires_choice`;

function salaryAskCheck(values: readonly string[]): string {
  return `salary_ask IN (${values.map((value) => `'${value}'`).join(", ")})`;
}

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(TABLE, {
    salary_ask: { type: "text" },
    fixed_salary_ask_usd: { type: "integer" },
  });

  pgm.addConstraint(TABLE, SALARY_ASK_CHECK, {
    check: salaryAskCheck(SALARY_ASKS_AS_OF_THIS_MIGRATION),
  });
  pgm.addConstraint(TABLE, FIXED_SALARY_ASK_RANGE_CHECK, {
    check: "fixed_salary_ask_usd >= 0",
  });
  // The biconditional from the header: required when (and only stored
  // when) salary_ask = 'fixed_amount'.
  pgm.addConstraint(TABLE, FIXED_SALARY_ASK_REQUIRES_CHOICE_CHECK, {
    check: "(salary_ask IS NOT DISTINCT FROM 'fixed_amount') = (fixed_salary_ask_usd IS NOT NULL)",
  });

  pgm.dropColumns(TABLE, ["accepts_posted_salary_midpoint", "target_location"]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Recreated nullable, starting empty -- NEITHER column's old data comes
  // back. See the header: this is a deliberate no-backfill drop in both
  // directions, not an oversight.
  pgm.addColumns(TABLE, {
    accepts_posted_salary_midpoint: { type: "boolean" },
    target_location: { type: "text" },
  });

  pgm.dropConstraint(TABLE, FIXED_SALARY_ASK_REQUIRES_CHOICE_CHECK);
  pgm.dropConstraint(TABLE, FIXED_SALARY_ASK_RANGE_CHECK);
  pgm.dropConstraint(TABLE, SALARY_ASK_CHECK);

  pgm.dropColumns(TABLE, ["salary_ask", "fixed_salary_ask_usd"]);
}
