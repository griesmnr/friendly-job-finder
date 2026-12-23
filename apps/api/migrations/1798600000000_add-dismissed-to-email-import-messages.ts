import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const MESSAGES = "email_import_messages";
const DISMISSED_CHECK = `${MESSAGES}_dismissed_check`;

/**
 * A SKIP THAT SURVIVES "DONE" (ticket c62e5f7).
 *
 * -----------------------------------------------------------------------
 * WHAT WAS ACTUALLY BROKEN
 * -----------------------------------------------------------------------
 *
 * Nicole, when she was asked whether skipped rows should disappear: "no dont
 * make the skipped ones disappear. **they can be left until the user wants to
 * decide.**"
 *
 * What shipped was "they can be left until she presses Done". A skip was
 * written NOWHERE -- no column on this table could hold one, and there was no
 * reject, skip or dismiss endpoint anywhere. A skip was React state, and
 * `resetImportState()` cleared it from three call sites including the Done
 * button. So:
 *
 *   She skips ten rows -> presses Done -> the ten skips are gone at that
 *   moment, with no reload involved -> the next scan re-offers all ten as
 *   fresh, unmarked candidates: "Would be added as: Applied", Approve and
 *   Reject both enabled, no "Skipped." line. She re-skips every one, every
 *   time.
 *
 * The pending count was correct throughout, and that is precisely what hid
 * it: the button honestly said ten things were left while the list had lost
 * WHICH ten she had set aside.
 *
 * -----------------------------------------------------------------------
 * THE SAME SHAPE 945e806 ALREADY SOLVED, AND ITS DISCIPLINE REUSED
 * -----------------------------------------------------------------------
 *
 * Deleting an application had this exact problem: removing the application
 * made its message look unexamined, so the next scan re-fetched it and
 * RE-PAID Anthropic to classify it. The fix was two mechanisms answering two
 * different questions -- the record survives (so the Gmail id stays claimed
 * for free), and a marker says it must not be offered again.
 *
 * A dismissal needs only the second mechanism, and that asymmetry is worth
 * stating rather than leaving to be noticed: nothing about a skip removes a
 * row or touches a foreign key, so the "does the examined record survive?"
 * half is already true and no FK action changes here. `dismissed_at` is
 * purely the "may it be offered again?" half -- no.
 *
 * It is read by classifyEmailImportMessages (src/email/import/scan.ts), which
 * counts such a row as `dismissedCount` and never puts it in `rows`.
 *
 * -----------------------------------------------------------------------
 * WHY A COLUMN AND NOT A FOURTH `verdict`
 * -----------------------------------------------------------------------
 *
 * Verbatim the reasoning migration 1798300000000 gives for
 * `application_deleted_at`, and it applies here even more directly, because
 * the create migration's own header already singles this word out: `verdict`
 * is the CLASSIFIER'S OUTPUT and `skipped` must never become one of its
 * values. Overwriting it would destroy the record of what the model actually
 * decided, orphan `category` and `application_confidence` (which describe
 * that decision), and silently shrink the per-domain `candidates` tally this
 * feature uses to judge whether a sender earns its place in the mail filter.
 * The user setting a row aside is a fact ABOUT THE USER, not a revision of
 * what the classifier read.
 *
 * A timestamptz rather than a boolean for the reason every other "this
 * happened" column on this table is an instant: same cost, and it answers
 * "when" too.
 *
 * -----------------------------------------------------------------------
 * THE CHECK IS THE "DEFERRAL IS NOT A DECISION" RULE, IN THE SCHEMA
 * -----------------------------------------------------------------------
 *
 * Two things a dismissed row must be, and they are the two that make the
 * state mean one thing only:
 *
 *  - `verdict = 'application'`: only a row that could be OFFERED can be set
 *    aside. An `uncertain` or `not_application` message is counted, never
 *    shown with an Approve button, so there is nothing about it to defer.
 *    Same shape, same reason, as `application_deleted_check`'s own first
 *    clause.
 *  - `application_id IS NULL` and `application_deleted_at IS NULL`: a row
 *    cannot be both set aside and already acted on. "Not now" and "done
 *    with" are different answers to the same question, and a row holding
 *    both would make every reader of this column guess which one won.
 *    This is what forces approveEmailImportCandidate to CLEAR the dismissal
 *    in the same statement that sets `application_id` -- the clause is not
 *    decoration, it is the thing that made that call site exist (and the
 *    reason it is one statement and not two is 1798300000000's lesson: a
 *    CHECK is evaluated per statement, not per transaction).
 *
 * `status_applied_at` IS DELIBERATELY NOT IN HERE, and that is the one
 * exclusion worth defending. A dismissed create-candidate can legitimately
 * become status-eligible later -- she skips an untitled Affirm row, then adds
 * that application by hand, and the same email now has an existing
 * application to move. `applyEmailImportStatusUpdates` runs on every scan
 * step, so forbidding the combination would turn an ordinary scan into a
 * CHECK violation and a 500. The combination is also perfectly readable:
 * "she deferred the row this email would have created, and the email later
 * moved an application's status instead." Both facts are true and both are
 * kept.
 *
 * -----------------------------------------------------------------------
 * EFFECT ON EXISTING ROWS: NONE
 * -----------------------------------------------------------------------
 *
 * `addColumn` with no default on a nullable column is catalog-only, so every
 * existing row reads back byte-identical with `dismissed_at` NULL -- which is
 * the right reading for them: "this message has never been set aside". The
 * migration test proves it by inserting a row before `up` and comparing every
 * column afterwards.
 *
 * NO INDEX, for the reason 1798500000000 states for its own neighbour
 * columns: a user holds a few hundred examined messages, every read of this
 * column is already scoped to one scan or one row id, and indexing one column
 * of this table and not its siblings would be an inconsistency with no
 * measured cause.
 *
 * -----------------------------------------------------------------------
 * WHY `down` REFUSES WHEN THERE IS ANYTHING TO LOSE
 * -----------------------------------------------------------------------
 *
 * Same posture, and the same test, as 1798200000000, 1798300000000 and
 * 1798500000000. Dropping this column destroys a fact that exists nowhere
 * else -- which rows she had set aside -- and the next scan after such a
 * rollback would offer every one of them again as a fresh unmarked
 * candidate, which is exactly the bug this migration exists to close. A
 * clean database (nothing dismissed yet) rolls back freely, because then
 * there is nothing to destroy.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn(MESSAGES, {
    /**
     * When the user set this candidate aside without deciding -- NULL for
     * every other row.
     *
     * DEFERRAL, NOT A DECISION (Nicole: "they can be left until the user
     * wants to decide"). The consequences of that distinction are two, and
     * they pull in opposite directions on purpose:
     *
     *  - the row is NOT offered again as a candidate, and
     *  - it STILL COUNTS as pending.
     *
     * Set by POST /email-import/candidates/:id/dismiss, cleared by DELETE on
     * the same path and by an approval of the same row.
     */
    dismissed_at: { type: "timestamptz" },
  });

  pgm.addConstraint(MESSAGES, DISMISSED_CHECK, {
    check: `dismissed_at IS NULL
            OR (verdict = 'application'
                AND application_id IS NULL
                AND application_deleted_at IS NULL)`,
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DO $$
    DECLARE dismissed bigint;
    BEGIN
      SELECT count(*) INTO dismissed
        FROM ${MESSAGES} WHERE dismissed_at IS NOT NULL;
      IF dismissed > 0 THEN
        RAISE EXCEPTION
          'c62e5f7 down: % imported message(s) have been set aside by the user; dropping dismissed_at would make the next scan offer every one of them again as a fresh unmarked candidate, which is the bug this column exists to close.',
          dismissed;
      END IF;
    END $$;
  `);

  pgm.dropConstraint(MESSAGES, DISMISSED_CHECK);
  pgm.dropColumn(MESSAGES, "dismissed_at");
}
