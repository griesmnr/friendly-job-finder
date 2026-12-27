import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Adds the posting's salary range to `application_postings` (ticket
 * 13990ad), AMENDING 1797700000000's exclusion list for exactly one named
 * reason.
 *
 * -----------------------------------------------------------------------
 * WHY THIS AMENDS, RATHER THAN RESPECTS, THE PRIOR "NOT STORED" LIST
 * -----------------------------------------------------------------------
 *
 * 1797700000000's header says, in its "WHAT IS STORED, AND WHAT IS
 * DELIBERATELY NOT" section: "NOT STORED: externalId, dataSource,
 * postedAt, salaryRange, or anything else on NormalizedJob. The prompt
 * does not read them, so storing them would make this a general posting
 * archive." That reasoning is still correct for every field on that list
 * EXCEPT salaryRange, and it is correct for a reason that migration could
 * not have known: docs/applybot-form-filling.md §4.4 defines
 * posting-relative salary answers (a user can ask ApplyBot to answer a
 * salary question at the posting's range bottom/midpoint/top), and child
 * #2 (`1a7b0e8`) implemented those rules as pure functions
 * (`apps/api/src/applybot/fields/plan.ts`'s `salaryAskFill`, consuming
 * `PostedSalaryRange`). With nothing in the schema holding a posting's
 * range, that code path can never fire in production -- every
 * range-relative preference silently degrades to `salary_no_posting_range`
 * on every application, always (ticket `13990ad`).
 *
 * This migration adds exactly the one field that feature needs and no
 * other. Every other name on 1797700000000's list (externalId, dataSource,
 * postedAt) stays unstored, for the reason that migration gives: nothing
 * reads them, and storing them would make this table a general posting
 * archive rather than the inputs one named feature needs. salaryRange is
 * no longer in that position -- something reads it -- so it is the one
 * exception, not a precedent for the rest of the list.
 *
 * -----------------------------------------------------------------------
 * WHAT IS STORED: min, max, AND CURRENCY -- NOT interval
 * -----------------------------------------------------------------------
 *
 * `NormalizedJob.salaryRange` (src/sources/types.ts) is `{ min, max,
 * currency?, interval? }`. This migration stores the first three and
 * deliberately not `interval`:
 *
 *  - `salary_range_min` / `salary_range_max` (numeric, nullable together):
 *    the numbers `salaryAskFill` reads as `PostedSalaryRange.minUsd` /
 *    `.maxUsd`. `numeric`, not `integer`, because the source's own numbers
 *    are not guaranteed to be whole dollars (an hourly rate can carry
 *    cents) and this column stores exactly what the source stated, same
 *    discipline as every other snapshot column on this table.
 *  - `salary_range_currency` (text, nullable): carried because a number
 *    without its currency is a wrong answer waiting to happen --
 *    Himalayas (`865a655`) returns real non-USD rows, and
 *    `PostedSalaryRange` is USD-only (`minUsd`/`maxUsd`). The READ side
 *    (added alongside this migration in `src/db/queries.ts`,
 *    `findPostedSalaryRangeForApplication`) refuses to turn a stored
 *    range into a `PostedSalaryRange` unless the currency is absent or
 *    explicitly "USD" -- reusing `isExplicitlyNonUsd`
 *    (`src/search/filter.ts`, exported for this ticket), the same
 *    no-conversion, no-guessing rule the salary-filter feature already
 *    uses for the identical reason. A non-USD posting therefore still
 *    degrades to `salary_no_posting_range` rather than treating foreign
 *    units as dollars -- the honest answer, not a defect.
 *  - `interval` is NOT stored. Nothing on the read side uses it:
 *    `PostedSalaryRange` has no interval field and `salaryAskFill` does no
 *    annualization -- it compares `minUsd`/`maxUsd` straight against
 *    `minAnnualSalaryUsd`. Storing a field nothing reads is exactly the
 *    "general posting archive" drift 1797700000000's header warns against,
 *    and changing `salaryAskFill`'s arithmetic to use it is explicitly out
 *    of this ticket's scope (that is §4.4's job, already implemented and
 *    tested).
 *
 * -----------------------------------------------------------------------
 * CHECK CONSTRAINTS
 * -----------------------------------------------------------------------
 *
 * Unlike the three free-text/enum columns on the original table (no CHECK,
 * by that migration's own deliberate choice -- see its header), these are
 * plain numeric shape constraints, not a closed-set mirror of a TypeScript
 * union, so the "an unrecognized value fails the whole INSERT" hazard that
 * ruled out a CHECK there does not apply here:
 *
 *  - min/max are NULL together or NOT NULL together: `salaryRange` is one
 *    object on the source payload, present or absent as a whole.
 *  - min <= max, when both present: the pair is a range, not two
 *    independent numbers.
 *  - min >= 0 and max >= 0, when present: a negative salary is never a
 *    real value a source stated.
 *  - currency is only ever stored alongside a range: a currency with no
 *    numbers is not a value any adapter can produce from
 *    `NormalizedJob.salaryRange`.
 */

const TABLE = "application_postings";

const PAIR_CHECK = `${TABLE}_salary_range_pair_check`;
const ORDER_CHECK = `${TABLE}_salary_range_order_check`;
const NONNEG_CHECK = `${TABLE}_salary_range_nonneg_check`;
const CURRENCY_CHECK = `${TABLE}_salary_range_currency_check`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(TABLE, {
    salary_range_min: { type: "numeric" },
    salary_range_max: { type: "numeric" },
    /** ISO 4217 when the source states one; NULL when it doesn't (e.g.
     * USAJOBS -- see src/sources/types.ts's salaryRange.currency comment).
     * NULL here is read as USD by the consumer, same as everywhere else
     * this currency already flows through (search/filter.ts's
     * isExplicitlyNonUsd). */
    salary_range_currency: { type: "text" },
  });

  pgm.addConstraint(TABLE, PAIR_CHECK, {
    check: "(salary_range_min IS NULL) = (salary_range_max IS NULL)",
  });
  pgm.addConstraint(TABLE, ORDER_CHECK, {
    check:
      "salary_range_min IS NULL OR salary_range_max IS NULL OR salary_range_min <= salary_range_max",
  });
  pgm.addConstraint(TABLE, NONNEG_CHECK, {
    check:
      "(salary_range_min IS NULL OR salary_range_min >= 0) AND (salary_range_max IS NULL OR salary_range_max >= 0)",
  });
  pgm.addConstraint(TABLE, CURRENCY_CHECK, {
    check: "salary_range_currency IS NULL OR salary_range_min IS NOT NULL",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Recreated empty -- these three columns did not exist before this
  // migration, so there is nothing to roll back TO beyond "absent", same
  // no-backfill posture 1797400000000's down() documents for its own pair
  // of columns. A row written while this migration was applied loses its
  // salary range on rollback; it was never recoverable from anywhere else
  // either (see 1797700000000's header on why a closed posting cannot be
  // re-fetched).
  pgm.dropConstraint(TABLE, CURRENCY_CHECK);
  pgm.dropConstraint(TABLE, NONNEG_CHECK);
  pgm.dropConstraint(TABLE, ORDER_CHECK);
  pgm.dropConstraint(TABLE, PAIR_CHECK);

  pgm.dropColumns(TABLE, ["salary_range_min", "salary_range_max", "salary_range_currency"]);
}
