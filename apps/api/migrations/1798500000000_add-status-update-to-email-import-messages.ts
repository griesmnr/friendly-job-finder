import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const MESSAGES = "email_import_messages";
const STATUS_UPDATE_CHECK = `${MESSAGES}_status_update_check`;
const STATUS_EXCLUSIVE_CHECK = `${MESSAGES}_status_exclusive_check`;

/**
 * RECORD THAT AN EMAIL UPDATED AN EXISTING APPLICATION'S STATUS
 * (ticket 904e7bc).
 *
 * -----------------------------------------------------------------------
 * THE GAP THIS CLOSES
 * -----------------------------------------------------------------------
 *
 * Until now an examined message could do exactly one thing to the tracker:
 * CREATE an application (`application_id`). A rejection for an application
 * the user already had therefore did nothing at all -- Nicole's Dropbox case,
 * measured on her live data 2026-12-22: the rejection landed only because
 * that scan created a fresh titled row with a `rejected` status, while the
 * Dropbox row she already had stayed `applied` forever.
 *
 * These two columns are the other half: "this email moved THAT application's
 * status, at this time".
 *
 * -----------------------------------------------------------------------
 * WHY A STORED FACT AND NOT A RE-DERIVATION
 * -----------------------------------------------------------------------
 *
 * The status change itself is already durable -- it is a `status_events` row
 * like every other. So one could ask why the message needs to remember
 * anything, and the answer is in two parts, both of which were tried the
 * other way first:
 *
 *  1. REPORTING HAS TO BE STABLE ACROSS A SCAN'S MANY REQUESTS. A scan is
 *     many HTTP requests (see scan.ts) and every one of them rebuilds the
 *     whole response. Re-deriving "did this email change anything" asks the
 *     funnel rule the question a second time, and by then the answer is NO,
 *     because the first request already moved the application to `rejected`
 *     and `rejected -> rejected` is refused. The user would watch "updated
 *     Dropbox -- Product Manager" turn into "no changes" while the scan was
 *     still running, which is the exact opposite of the one signal this
 *     feature exists to give (ticket comment #1: the result line is the ONLY
 *     evidence the feature works).
 *
 *  2. IT IS WHAT MAKES THE APPLY IDEMPOTENT AT ALL. `status_applied_at` is
 *     checked under the message row's own lock before a `status_events` row
 *     is written, so two requests racing on one email -- two scan steps, or a
 *     scan step and a hand-picked choice -- write ONE event, not two. Without
 *     it the funnel rule is the only guard, and the funnel rule cannot
 *     distinguish "already there" from "do it again" at the instant both
 *     transactions read the same pre-state.
 *
 * -----------------------------------------------------------------------
 * `ON DELETE SET NULL`, AND WHY THE TIMESTAMP IS THE FLAG
 * -----------------------------------------------------------------------
 *
 * Exactly the shape ticket 945e806 established for `application_id` in
 * migration 1798300000000, and for the same reason: the ROW must outlive the
 * application, because the row is what records that this Gmail message was
 * examined and PAID FOR (claimExaminedMessages recognises it, so no scan ever
 * classifies it again). Deleting the application must not resurrect the bill.
 *
 * So `status_application_id` goes NULL when the application is deleted, and
 * `status_applied_at` -- which is never cleared -- remains as the statement
 * "this email has already had its say". That split is deliberate: one column
 * answers "which row did it touch", the other answers "may it touch one
 * again", and only the second may survive the application it refers to.
 *
 * Note what this migration deliberately does NOT do: it does not extend
 * markEmailImportMessagesApplicationDeleted (945e806's marker) to cover
 * status updates. That function exists to stop a DELETED application's
 * creating message being OFFERED again; a status-updating message is not
 * offered in the first place, and `status_applied_at` already closes the
 * loop. Adding a second marker would be two spellings of one fact.
 *
 * -----------------------------------------------------------------------
 * THE EXCLUSIVITY CHECK IS NICOLE'S OWNERSHIP RULE, IN THE SCHEMA
 * -----------------------------------------------------------------------
 *
 * Her decision of 2026-12-22: "the email's target decides what happens to it
 * -- about an application we do NOT have, create it; about one we DO have,
 * update it. No email is ever eligible for both." That is a rule the
 * application code enforces by construction (a message with status candidates
 * is never offered as a create candidate), and rules enforced only by
 * construction are the ones a later refactor quietly inverts.
 *
 * `status_exclusive_check` makes it unstorable instead: a row with
 * `status_applied_at` set may not also carry an `application_id`, nor the
 * `application_deleted_at` marker that says it once did. A future code path
 * that managed to do both would fail loudly at the INSERT rather than
 * silently double-handling one email -- which, in a feature whose whole
 * premise is "never pay for or act on an email twice", is the failure worth
 * making impossible.
 *
 * `status_update_check` is the smaller companion: an id implies a timestamp.
 * Not the reverse (see the ON DELETE discussion above), so this is
 * deliberately a one-way implication and not the `(a IS NULL) = (b IS NULL)`
 * shape used by `uncertain_reason_check` next to it.
 *
 * -----------------------------------------------------------------------
 * NO INDEX, ON PURPOSE
 * -----------------------------------------------------------------------
 *
 * `application_id` -- the FK beside this one, with the same ON DELETE action
 * and the same access pattern -- has no index either (migration
 * 1798100000000 indexes only `scan_id` and `(user_id, received_at)`). A user
 * holds a few hundred examined messages, every read of this column is
 * already scoped to one scan or one row id, and the only unscoped scan is
 * Postgres's own referential check when an application is deleted. Indexing
 * this one and not its neighbour would be an inconsistency with no measured
 * cause; if application deletes ever become hot, both want an index together.
 *
 * -----------------------------------------------------------------------
 * EFFECT ON EXISTING ROWS: NONE
 * -----------------------------------------------------------------------
 *
 * Both `addColumn`s are catalog-only (no default, nullable), so every
 * existing row reads back byte-identical with both columns NULL -- which is
 * exactly the right reading for them: "this message has never changed an
 * application's status". The migration test proves that by inserting a row
 * before `up` and comparing it afterwards.
 *
 * -----------------------------------------------------------------------
 * WHY `down` REFUSES WHEN THERE IS ANYTHING TO LOSE
 * -----------------------------------------------------------------------
 *
 * Same posture, and the same test, as 1798200000000 and 1798300000000.
 * Dropping `status_applied_at` destroys a fact that exists nowhere else: the
 * `status_events` row it produced survives, but the link saying WHICH email
 * caused it does not, and with the flag gone the next scan would apply the
 * same rejection again -- writing a second, duplicate status event for mail
 * the user has already been shown the result of. A clean database (nothing
 * applied yet) rolls back freely, because then there is nothing to destroy.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn(MESSAGES, {
    /**
     * The application whose status this email moved, or NULL -- which means
     * EITHER "this email never moved one" or "it did and that application has
     * since been deleted". `status_applied_at` is what tells those apart;
     * never read this column alone to decide whether an email has acted.
     */
    status_application_id: {
      type: "uuid",
      references: "applications",
      onDelete: "SET NULL",
    },
    /**
     * When this email's status change was applied. NULL means it has not
     * been, and is the only thing that makes an email eligible for the status
     * path at all.
     *
     * NOT CONTENT -- a timestamp, like every other column on this table
     * except the ones 1798100000000's header already justifies.
     */
    status_applied_at: { type: "timestamptz" },
  });

  pgm.addConstraint(MESSAGES, STATUS_UPDATE_CHECK, {
    check: "status_application_id IS NULL OR status_applied_at IS NOT NULL",
  });

  pgm.addConstraint(MESSAGES, STATUS_EXCLUSIVE_CHECK, {
    check: `status_applied_at IS NULL
            OR (application_id IS NULL AND application_deleted_at IS NULL)`,
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    DECLARE applied bigint;
    BEGIN
      SELECT count(*) INTO applied
        FROM ${MESSAGES} WHERE status_applied_at IS NOT NULL;
      IF applied > 0 THEN
        RAISE EXCEPTION
          '904e7bc down: % imported message(s) have already applied a status change to an existing application; dropping status_applied_at would make the next scan apply every one of them a second time, writing duplicate status events for mail the user has already seen the result of.',
          applied;
      END IF;
    END $$;
  `);

  pgm.dropConstraint(MESSAGES, STATUS_EXCLUSIVE_CHECK);
  pgm.dropConstraint(MESSAGES, STATUS_UPDATE_CHECK);
  pgm.dropColumn(MESSAGES, "status_application_id");
  pgm.dropColumn(MESSAGES, "status_applied_at");
}
