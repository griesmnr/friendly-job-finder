import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const TABLE = "application_posting_clicks";
const FK = `${TABLE}_application_id_fkey`;

/**
 * A POSTING CLICK OUTLIVES THE APPLICATION IT POINTS AT (ticket 579a412).
 *
 * -----------------------------------------------------------------------
 * THE DECISION
 * -----------------------------------------------------------------------
 *
 * Nicole, 2026-12-27: "And yeah, we should probably save the record. Yeah,
 * I suppose we should." Deleting an application must no longer destroy the
 * evidence that the user clicked through to that posting -- the same
 * "don't destroy what can't be reconstructed" reasoning
 * 1799000000000_create-application-posting-clicks.ts already applied to
 * building the table in the first place, now applied to deleting from it.
 *
 * -----------------------------------------------------------------------
 * WHY THIS IS NOT A ONE-WORD FK FLIP
 * -----------------------------------------------------------------------
 *
 * Measured during the `2533436` review (ticket 579a412's own body):
 * flipping `application_id`'s ON DELETE from CASCADE to SET NULL alone
 * makes `DELETE /applications/:id` FAIL OUTRIGHT with 23514 on
 * application_posting_clicks_identifies_something_check for any click row
 * whose `posting_url` is NULL -- an orphaned row with neither
 * `application_id` nor `posting_url` identifies nothing, and the CHECK
 * (correctly) rejects it.
 *
 * So this migration does three things together, not one:
 *
 *  1. Makes `posting_url` MANDATORY (NOT NULL), so a row can no longer be
 *     NULL on both identifying columns at once -- the ticket's own
 *     recommendation, endorsed over the alternative of relaxing the CHECK
 *     to permit that shape outright. This is weaker than "every row stays
 *     self-describing": the CHECK itself
 *     (application_posting_clicks_identifies_something_check) only ever
 *     required NOT NULL, never non-empty, so `posting_url = ''` still
 *     satisfies both it and this NOT NULL -- a pre-existing gap this
 *     migration does not close, unreachable through recordPostingClick
 *     (which only ever writes a real job_url or refuses), and left alone
 *     rather than tightened here, since tightening it is a separate,
 *     smaller decision than the one this ticket was asked to make.
 *  2. Backfills any existing row whose `posting_url` is NULL from its
 *     application's own `job_url`, mirroring exactly what the insert path
 *     (recordPostingClick, src/db/queries.ts) has always captured at click
 *     time -- so a pre-existing row is not retroactively treated
 *     differently from one written today.
 *  3. Deletes whatever is STILL NULL after that backfill. Such a row's
 *     application has no `job_url` either, so there is nothing to recover
 *     it from -- the exact shape src/db/queries.ts's updated
 *     recordPostingClick now refuses to create going forward (see that
 *     function's own comment for why "no job_url at all" means "not
 *     recordable", not "record it anyway with a hole in it"). This applies
 *     that same rule retroactively rather than leaving behind rows the
 *     NOT NULL below could not otherwise tolerate.
 *  4. THEN swaps the FK from CASCADE to SET NULL -- safe only now, because
 *     every remaining row is guaranteed a `posting_url` and so cannot
 *     become unstorable by being orphaned.
 *
 * Ordering matters: doing the backfill/cleanup before the NOT NULL is what
 * makes this correct against a database that already has rows, even though
 * (ticket 579a412, confirmed at write time) no production rows exist yet --
 * see that ticket's own "cheap while the table is empty" note, same
 * argument fa0a422 made urgent.
 *
 * -----------------------------------------------------------------------
 * WHY THE FK IS LOOKED UP, NOT HARDCODED -- IN BOTH DIRECTIONS
 * -----------------------------------------------------------------------
 *
 * Same reasoning as 1798300000000_delete-application-import-link.ts's
 * up(): the constraint name Postgres actually assigned (confirmed today to
 * be the default-convention `application_posting_clicks_application_id_fkey`,
 * since 1799000000000 named it only via the `references` shorthand, not
 * explicitly) is read from the catalog rather than assumed, so this cannot
 * fail obscurely against a database whose name differs for any reason.
 * down() does the same lookup before dropping the constraint up() added --
 * an earlier draft hardcoded that drop to `${FK}` while up() looked its
 * own target up dynamically, which was exactly the inconsistency this
 * paragraph argues against: a non-default name on either end wouldn't
 * round-trip.
 *
 * -----------------------------------------------------------------------
 * THE CHECK IS LEFT ALONE, ON PURPOSE
 * -----------------------------------------------------------------------
 *
 * `application_posting_clicks_identifies_something_check` is untouched.
 * With `posting_url` now NOT NULL, its `posting_url IS NOT NULL` half is
 * always true, so the CHECK is no longer load-bearing on its own -- but it
 * costs nothing to keep, documents the invariant the NOT NULL enforces for
 * a different reason, and this migration was explicitly NOT the "relax the
 * CHECK" option the ticket considered and rejected. Removing a now-
 * redundant CHECK is a separate, smaller decision than the one this ticket
 * was asked to make.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  // Backfill: same capture recordPostingClick has always done, applied
  // retroactively to any row this ticket's NOT NULL would otherwise block.
  pgm.sql(`
    UPDATE ${TABLE} c
    SET posting_url = a.job_url
    FROM applications a
    WHERE c.application_id = a.id
      AND c.posting_url IS NULL
      AND a.job_url IS NOT NULL
  `);

  // Whatever is STILL NULL has an application whose own job_url is also
  // NULL (by the existing "identifies something" CHECK, a NULL
  // posting_url row always has a non-null application_id, so there is
  // always exactly one application to have checked above). There is
  // nothing left to recover these from, and the insert path now refuses to
  // create this shape going forward -- see src/db/queries.ts's
  // recordPostingClick.
  pgm.sql(`DELETE FROM ${TABLE} WHERE posting_url IS NULL`);

  pgm.alterColumn(TABLE, "posting_url", { notNull: true });

  pgm.sql(`
    DO $$
    DECLARE
      existing text;
    BEGIN
      SELECT con.conname INTO existing
        FROM pg_constraint con
        JOIN pg_attribute att
          ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
       WHERE con.conrelid = '${TABLE}'::regclass
         AND con.contype = 'f'
         AND att.attname = 'application_id';
      IF existing IS NULL THEN
        RAISE EXCEPTION
          '579a412 up: no foreign key on ${TABLE}.application_id to replace.';
      END IF;
      EXECUTE format('ALTER TABLE ${TABLE} DROP CONSTRAINT %I', existing);
    END
    $$;
  `);

  pgm.sql(`
    ALTER TABLE ${TABLE}
      ADD CONSTRAINT "${FK}"
      FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE SET NULL
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Restore CASCADE first, then relax the NOT NULL -- the reverse order of
  // up(), same as every other paired structural change in this schema.
  //
  // LOOKED UP, not hardcoded to "${FK}" -- up() does the same lookup
  // before ITS drop, for the same reason: this migration names the
  // constraint it adds, but it should not assume that name is still what
  // the live database calls it by the time down() runs (anything could
  // have renamed it since, the same way 1799000000000's own unnamed
  // `references` shorthand was not what this migration's up() assumed
  // either). Keeping up() dynamic and down() hardcoded would have been the
  // inconsistency ticket 579a412's review called out.
  pgm.sql(`
    DO $$
    DECLARE
      existing text;
    BEGIN
      SELECT con.conname INTO existing
        FROM pg_constraint con
        JOIN pg_attribute att
          ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
       WHERE con.conrelid = '${TABLE}'::regclass
         AND con.contype = 'f'
         AND att.attname = 'application_id';
      IF existing IS NULL THEN
        RAISE EXCEPTION
          '579a412 down: no foreign key on ${TABLE}.application_id to replace.';
      END IF;
      EXECUTE format('ALTER TABLE ${TABLE} DROP CONSTRAINT %I', existing);
    END
    $$;
  `);
  pgm.sql(`
    ALTER TABLE ${TABLE}
      ADD CONSTRAINT "${FK}"
      FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE CASCADE
  `);

  pgm.alterColumn(TABLE, "posting_url", { notNull: false });

  // No refusal guard, unlike 1798300000000_delete-application-import-link.ts's
  // down(): that migration refuses because rolling it back would REOPEN a
  // paid-for-twice loop for rows it had already protected. This one has no
  // such loop to reopen -- rolling back just makes `posting_url` nullable
  // and the FK cascade again, exactly as it behaved before this migration.
  // It does NOT un-delete the rows up() removed (there is nothing to
  // recover them from, same as every other down() in this schema that
  // can't resurrect a DELETE), and that loss already happened the moment
  // up() ran, not again here.
}
