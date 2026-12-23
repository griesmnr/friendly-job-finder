import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const MESSAGES = "email_import_messages";
const FK = `${MESSAGES}_application_id_fkey`;
const APPLICATION_DELETED_CHECK = `${MESSAGES}_application_deleted_check`;

/**
 * DELETING AN APPLICATION MUST NOT UNDO ITSELF (ticket 945e806).
 *
 * -----------------------------------------------------------------------
 * THE LOOP THIS EXISTS TO PREVENT
 * -----------------------------------------------------------------------
 *
 * `email_import_messages` holds, per message of a user's mailbox, the
 * classifier's verdict and -- once approved -- the application that verdict
 * created. Until this migration that link was ON DELETE CASCADE, so deleting
 * an application deleted the WHOLE MESSAGE ROW, verdict included. The next
 * scan would then:
 *
 *  1. list the same Gmail id,
 *  2. find no stored verdict, so claimExaminedMessages would not drop it,
 *  3. FETCH AND RE-CLASSIFY it -- a real Anthropic call, ce48a37's measured
 *     $0.00236 -- and reach the same `application` verdict it already paid
 *     for once,
 *  4. offer it again as a candidate.
 *
 * Nicole deletes five wrong Google rows, re-scans, and they come straight
 * back having cost money a second time. A delete that undoes itself is worse
 * than no delete, which is why this is a schema change and not a query
 * change.
 *
 * -----------------------------------------------------------------------
 * WHY NEITHER CASCADE NOR SET NULL IS SUFFICIENT ON ITS OWN
 * -----------------------------------------------------------------------
 *
 * CASCADE destroys the one artifact here that cost real money. SET NULL
 * keeps it, but a row with `verdict = 'application'` and a NULL
 * `application_id` is INDISTINGUISHABLE from a message that was classified
 * and never approved -- which is exactly a candidate, so the scan would
 * offer it again. Free this time, but still a loop.
 *
 * So this migration does BOTH halves, and they answer different questions:
 *
 *  - ON DELETE SET NULL answers "does the examined record survive?" The row
 *    stays, the verdict stays, and claimExaminedMessages still recognises
 *    the Gmail id, so no later scan ever re-fetches or re-classifies it.
 *    This is a SCHEMA guarantee rather than a statement-ordering one: it
 *    holds for any path that deletes an application, including one written
 *    years from now by someone who never read this file.
 *
 *  - `application_deleted_at` answers "may it be offered again?" -- no.
 *    Written by the delete itself (src/applications/delete.ts), in the same
 *    transaction as the DELETE, and read by buildEmailImportScanResponse,
 *    which counts such rows as `applicationDeletedCount` and never puts them
 *    in `rows`. That write clears `application_id` in the same statement
 *    rather than waiting for the FK action a statement later, because the
 *    CHECK below is enforced per statement -- see
 *    markEmailImportMessagesApplicationDeleted. So in practice the FK action
 *    is the net under every OTHER path that may ever delete an application;
 *    the one path the app actually has detaches deliberately.
 *
 * -----------------------------------------------------------------------
 * WHY A COLUMN AND NOT A FOURTH `verdict`
 * -----------------------------------------------------------------------
 *
 * `verdict` is the CLASSIFIER'S OUTPUT and nothing else -- the create
 * migration's own header says `skipped` must never become a verdict for the
 * same reason. Overwriting it with 'dismissed' would destroy the record of
 * what the model actually decided, orphan `category` and
 * `application_confidence` (which describe that decision), silently shrink
 * the per-domain `candidates` tally this feature uses to judge whether a
 * sender earns its place in the mail filter, and force the verdict CHECK to
 * admit a value the classifier cannot produce. The user deleting an
 * application is a fact ABOUT the user, not a revision of what the
 * classifier read, so it gets its own column.
 *
 * A timestamptz rather than a boolean because it is the same cost and
 * answers "when" too, and because every other "this happened" column in
 * this schema is an instant.
 *
 * -----------------------------------------------------------------------
 * WHAT THIS DOES *NOT* CHANGE
 * -----------------------------------------------------------------------
 *
 * Deleting a USER still removes every message row, by the direct
 * `user_id -> users` CASCADE that has always been there. This FK was only
 * ever an additional route to the same deletion (see
 * scripts/reset-user.ts's header), so turning it into SET NULL removes a
 * redundant path, not the path -- and that script's foreign-key guard is
 * updated to expect exactly this one non-cascading key, so it still refuses
 * to run against any OTHER drift.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn(MESSAGES, {
    /**
     * When the user deleted the application this message was approved into
     * -- NULL for every other row.
     *
     * Set only by the application delete (src/applications/delete.ts),
     * never cleared, and the reason a deleted application is not offered
     * again by the next scan. See this migration's header.
     */
    application_deleted_at: { type: "timestamptz" },
  });

  // The existing key is unnamed in the migration that created it (it was
  // declared inline on the column), so Postgres named it by its own default
  // convention. Looked up from the catalog rather than assumed, so this
  // cannot fail obscurely against a database whose constraint was named any
  // other way -- and recreated WITH AN EXPLICIT NAME so no future migration
  // has to guess again.
  pgm.sql(`
    DO $$
    DECLARE
      existing text;
    BEGIN
      SELECT con.conname INTO existing
        FROM pg_constraint con
        JOIN pg_attribute att
          ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
       WHERE con.conrelid = '${MESSAGES}'::regclass
         AND con.contype = 'f'
         AND att.attname = 'application_id';
      IF existing IS NULL THEN
        RAISE EXCEPTION
          '945e806 up: no foreign key on ${MESSAGES}.application_id to replace.';
      END IF;
      EXECUTE format('ALTER TABLE ${MESSAGES} DROP CONSTRAINT %I', existing);
    END
    $$;
  `);

  pgm.sql(`
    ALTER TABLE ${MESSAGES}
      ADD CONSTRAINT "${FK}"
      FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE SET NULL
  `);

  /**
   * THE TWO THINGS A DELETED-APPLICATION ROW MUST BE.
   *
   *  - `verdict = 'application'`: only an APPROVABLE row can ever have been
   *    approved, so only an approvable row can have had its application
   *    deleted. Same shape as the existing application_id_check.
   *  - `application_id IS NULL`: the delete is FINAL (ticket 945e806's
   *    recorded decision -- no soft delete, no undo), so a row cannot both
   *    record a deleted application and point at a live one. This is what
   *    makes "a dismissed candidate is never re-approved" unstorable-if-
   *    violated rather than merely refused by a route; approve-one refuses
   *    it too, inside the row lock, so the two cannot disagree.
   */
  pgm.addConstraint(MESSAGES, APPLICATION_DELETED_CHECK, {
    check: `application_deleted_at IS NULL
            OR (verdict = 'application' AND application_id IS NULL)`,
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  /**
   * THE REFUSAL, in the shape 1798200000000's down() established.
   *
   * Dropping this column throws away the only record that an application was
   * deliberately deleted -- and the application itself is already gone and
   * unrecoverable, so there is nothing to reconstruct it from. The next scan
   * after such a rollback would offer every one of those messages again,
   * which is precisely the loop this migration exists to close. So the
   * rollback refuses, by name and with a count, rather than quietly
   * re-creating the bug.
   */
  pgm.sql(`
    DO $$
    DECLARE
      deleted_links bigint;
    BEGIN
      SELECT count(*) INTO deleted_links
        FROM ${MESSAGES} WHERE application_deleted_at IS NOT NULL;
      IF deleted_links > 0 THEN
        RAISE EXCEPTION
          '945e806 down: % imported message(s) record an application the user deleted; dropping application_deleted_at would make the next scan offer every one of them again, and the applications themselves are already gone.',
          deleted_links;
      END IF;
    END
    $$;
  `);

  pgm.dropConstraint(MESSAGES, APPLICATION_DELETED_CHECK);

  pgm.sql(`ALTER TABLE ${MESSAGES} DROP CONSTRAINT "${FK}"`);
  pgm.sql(`
    ALTER TABLE ${MESSAGES}
      ADD CONSTRAINT "${FK}"
      FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE CASCADE
  `);

  pgm.dropColumn(MESSAGES, "application_deleted_at");
}
