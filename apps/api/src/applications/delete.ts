import type { PoolClient } from "pg";
import { getPool, isConnectionFailure } from "../db/client.js";
import { markEmailImportMessagesApplicationDeleted } from "../email/import/store.js";

/**
 * DELETING ONE APPLICATION, FOR GOOD (ticket 945e806).
 *
 * -----------------------------------------------------------------------
 * WHY THIS IS ITS OWN MODULE AND NOT src/db/queries.ts
 * -----------------------------------------------------------------------
 *
 * Because it has to touch `email_import_messages`, and every statement
 * against that table belongs to src/email/import/store.ts by that module's
 * own stated rule. store.ts already imports queries.ts (for ed55128's dedup
 * rule, which it calls rather than re-implementing), so putting this in
 * queries.ts would make queries.ts <-> store.ts a cycle. One small module
 * beside the route that is its only caller imports both and closes nothing
 * in on itself -- the same shape src/applybot/jobs.ts and
 * src/application-preferences/db-errors.ts already have.
 *
 * -----------------------------------------------------------------------
 * THE TWO DECISIONS THIS IMPLEMENTS, BOTH RECORDED ON THE TICKET
 * -----------------------------------------------------------------------
 *
 * 1. FINAL, NOT RECOVERABLE. No soft delete, no undo, no tombstone on the
 *    application itself. A soft delete would put a filter on every
 *    application query in the app and force ed55128's dedup rule to decide
 *    whether a deleted row still blocks a re-import; for a row created from
 *    a classifier's judgement rather than from the user's typing, silently
 *    reappearing on the next scan is the worse failure.
 *
 * 2. CASCADE. The posting snapshot, every per-resume score, the whole status
 *    history and any tailored-resume attempts go with it. That is already
 *    the schema's behaviour (every FK into `applications` is ON DELETE
 *    CASCADE bar the one this ticket changed); what this ticket adds is that
 *    it is now a DELIBERATE, TESTED list. test/delete-application.test.ts
 *    pins it twice over: it counts the rows that actually disappear, AND it
 *    reads pg_constraint for every foreign key into `applications` and the
 *    ON DELETE action of each -- so a table added later that quietly joins
 *    the cascade fails that assertion by name, rather than turning up as
 *    silently-deleted user data. scripts/reset-user.ts's own guard makes the
 *    wider version of the same check for everything reachable from `users`.
 *
 * -----------------------------------------------------------------------
 * AND THE ONE TABLE THAT MUST *NOT* CASCADE
 * -----------------------------------------------------------------------
 *
 * `email_import_messages`. See migration 1798300000000's header for the full
 * argument; in short, cascading there would destroy the classifier verdict
 * that was paid for to find this application, and the next scan would
 * re-fetch the email, pay to re-classify it, and offer the same row back.
 * The FK is ON DELETE SET NULL, and the UPDATE below marks the message so
 * the scan counts it instead of offering it.
 */

/**
 * Either the application was deleted, or there was no such application for
 * this user. "Not this user's" and "does not exist" are the SAME answer on
 * purpose -- the route turns both into one 404, so nothing here signals that
 * an id exists under somebody else's account.
 */
export type DeleteApplicationResult =
  | {
      ok: true;
      /**
       * How many imported-email records were marked as having had their
       * application deleted -- 0 for an application the user typed or a
       * search found, 1 for one an email import created. Returned for the
       * route's log line and for tests; nothing branches on it.
       */
      importMessagesMarked: number;
    }
  | { ok: false; reason: "not_found" };

/**
 * Deletes one of this user's applications and everything hanging off it.
 *
 * ONE TRANSACTION, and the order inside it is load-bearing:
 *
 *  1. `SELECT ... FOR UPDATE` scoped by `user_id`. Scoped in the WHERE
 *     clause, never checked afterwards, so a request for another account's
 *     id can never reach the DELETE at all. The lock is on the APPLICATIONS
 *     row, and it is worth being precise about what that does and does not
 *     buy: it serialises two concurrent deletes of the same application, and
 *     it is NOT what serialises a concurrent approve. Approve never touches
 *     the `applications` row -- it locks the email_import_messages row
 *     (`FOR UPDATE` in approveEmailImportCandidate) -- so the two paths meet
 *     on THAT row, under step 2's UPDATE, and nowhere else. Whichever gets
 *     there first wins cleanly: an approve that lands first leaves a non-null
 *     `application_id` for this UPDATE to find and mark, and a mark that
 *     lands first leaves an `application_deleted_at` for the approve to
 *     refuse on.
 *  2. Mark the imported message(s) -- which also detaches them, in the same
 *     statement, because the check constraint on that marker requires a null
 *     `application_id` and a CHECK is enforced per statement, not per
 *     transaction. This matches on `application_id`, so it is only possible
 *     BEFORE the delete.
 *  3. Delete the application. Every cascade fires here, and by now there is
 *     no import message left pointing at it for the FK to touch.
 *
 * Swapping 2 and 3 would leave the UPDATE matching nothing (the FK's SET NULL
 * having already cleared `application_id`), the message looking like an
 * ordinary unapproved candidate, and the next scan offering it again.
 */
export async function deleteApplication(
  userId: string,
  applicationId: string,
): Promise<DeleteApplicationResult> {
  const client: PoolClient = await getPool().connect();
  // Set in the catch below, read in the finally: a client whose query timed
  // out (or whose socket otherwise failed) must not go back to the idle set
  // and be handed to the next caller LIFO (ticket 32b0e78). See
  // isConnectionFailure's doc comment for the destroy/recycle rule.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");

    const found = await client.query<{ id: string }>(
      "SELECT id FROM applications WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [applicationId, userId],
    );
    if (found.rows.length === 0) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "not_found" };
    }

    const importMessagesMarked = await markEmailImportMessagesApplicationDeleted(
      client,
      applicationId,
    );

    await client.query("DELETE FROM applications WHERE id = $1 AND user_id = $2", [
      applicationId,
      userId,
    ]);

    await client.query("COMMIT");
    return { ok: true, importMessagesMarked };
  } catch (err) {
    // Decided from the ORIGINAL error first (ticket 32b0e78). When it is
    // ALREADY a connection failure, the ROLLBACK below cannot succeed on a
    // dead socket -- skip it outright (review fix 2026-12-24: attempting it
    // anyway would cost this caller a second, pointless query_timeout
    // cycle). Otherwise attempt it, and if ROLLBACK ITSELF fails with a
    // connection-level error -- reachable even when the original `err` was
    // an ordinary DatabaseError, because the backend can die a moment after
    // replying with one (see isConnectionFailure's doc comment on 57P0x) --
    // that error, not the swallowed original, decides the release. A failed
    // ROLLBACK must not mask the original error as the one THROWN, which is
    // why it is still `err` below regardless of which branch set
    // `releaseError` -- same discipline as markApplicationNotInterested and
    // approveEmailImportCandidate.
    if (isConnectionFailure(err)) {
      releaseError = err;
    } else {
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        if (isConnectionFailure(rollbackErr)) {
          releaseError = rollbackErr;
        }
      });
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}
