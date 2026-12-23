import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const MESSAGES = "email_import_messages";
const THREAD_ID_CHECK = `${MESSAGES}_thread_id_check`;
const THREAD_INDEX = `${MESSAGES}_user_id_thread_id_idx`;

/**
 * STORE GMAIL'S THREAD ID (ticket 7e57bb7, step 1 of three).
 *
 * -----------------------------------------------------------------------
 * WHAT THIS IS FOR, AND WHAT IT DELIBERATELY DOES NOT DO YET
 * -----------------------------------------------------------------------
 *
 * Nicole applied to three Google roles; her import produced EIGHT rows (one
 * titled, seven untitled). Two Dropbox rows where she applied once. The cause
 * is not a bug in the match key: ticket a4a782c established that a missing
 * role never matches another missing role, because the alternative is a
 * silent MERGE and ed55128 measured company-only matching as catastrophic on
 * this exact data (one employer appearing eleven times with eleven real
 * roles). So several messages of ONE recruiter conversation each look like a
 * separate untitled application, and that is the known cost of a correct rule.
 *
 * The promising fix is to group on an identity GMAIL ITSELF PROVIDES rather
 * than on a guess. `users.messages.get` returns `threadId` on every message
 * and this schema has never stored it.
 *
 * THIS MIGRATION STORES IT AND NOTHING ELSE. It changes no verdict, creates
 * no application, and groups nothing -- the grouping rule is gated on a
 * MEASUREMENT that cannot be taken until this column exists and the backfill
 * (scripts/backfill-thread-ids.ts) has run: do her seven untitled Google
 * messages actually share a thread, or are they seven separate threads about
 * the same role? If the latter, thread grouping fixes nothing and must not be
 * built. The column is independently useful either way -- it is the handle by
 * which any such question can be asked at all.
 *
 * -----------------------------------------------------------------------
 * WHY NULLABLE, WHICH IS THE ONE DECISION HERE WITH A TRAP IN IT
 * -----------------------------------------------------------------------
 *
 * Nicole's 396 already-examined messages have no thread id and it cannot be
 * invented. A NOT NULL column would therefore need one of two things, and
 * both are worse than a nullable column:
 *
 *  1. A PLACEHOLDER ('' or 'unknown'). This is the a4a782c trap wearing a
 *     different hat. A placeholder is EQUAL TO ITSELF, so every pre-backfill
 *     message in the database would share one pseudo-thread -- and any
 *     grouping built on top of this column would then merge mail from
 *     unrelated employers into a single "application". The one failure
 *     direction this feature is forbidden to err in, reintroduced through the
 *     back door of a NOT NULL constraint.
 *  2. CALLING GMAIL FROM A MIGRATION, to fill it in before the constraint is
 *     added. A migration that makes network calls against a user's mailbox,
 *     holding a transaction open for 396 round trips, is not a migration.
 *
 * So: NULL means "we have not asked Gmail for this message's thread yet". It
 * never means "this message has no thread" -- every Gmail message has one.
 * Any consumer of this column MUST treat NULL as unknown and group nothing on
 * it; two NULLs are not the same thread, for precisely the reason two missing
 * roles are not the same role.
 *
 * The CHECK forbids the empty string, SPELLED EXACTLY AS gmail_message_id's
 * own check on the same table, so the placeholder above is unstorable rather
 * than merely discouraged. parseGmailMessage already refuses a message whose
 * threadId is absent or empty (GmailMessageShapeError), so nothing in the app
 * can produce one; this makes a hand-written INSERT unable to either.
 *
 * ITS ONE MEASURED LIMIT, stated rather than left to be discovered: Postgres's
 * one-argument `btrim` strips SPACES only, so a value made entirely of tabs or
 * newlines passes the check. That is true of `gmail_message_id` today and is
 * left identical on purpose -- a thread_id stricter than the message id beside
 * it would be two rules for one kind of value, and the hazard this check
 * actually exists for is a deliberate '' or 'unknown' placeholder, not a tab.
 * Nothing in the app can write either: the only writers are the scan and the
 * backfill, and both get their value from parseGmailMessage.
 *
 * -----------------------------------------------------------------------
 * EFFECT ON EXISTING ROWS: NONE, AND NO REFILL IS AUTOMATIC
 * -----------------------------------------------------------------------
 *
 * `addColumn` with no default is catalog-only: every existing row reads back
 * byte-identical with `thread_id = NULL`, and the migration test proves that
 * by inserting a row before `up` and comparing it afterwards. Nothing
 * backfills itself. Filling the existing rows is an operator action --
 * `scripts/backfill-thread-ids.ts`, which costs Gmail calls and ZERO
 * Anthropic calls, since nothing needs re-classifying.
 *
 * -----------------------------------------------------------------------
 * WHY `down` DROPS THE COLUMN INSTEAD OF REFUSING
 * -----------------------------------------------------------------------
 *
 * The two migrations before this one (1798200000000, 1798300000000) both
 * have refusing rollbacks, so the absence of one here is a decision and not
 * an oversight. Their rollbacks destroy facts that exist NOWHERE ELSE: a
 * verdict the user acted on, a record that an application was deliberately
 * deleted and is already gone. This column holds a value Gmail will hand back
 * verbatim on request, for nothing but a free API call -- re-running the
 * backfill restores every row exactly, with no classification and no spend.
 * A refusal here would be ceremony protecting data that is not at risk.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn(MESSAGES, {
    /**
     * Gmail's opaque thread id for this message, or NULL when the message
     * was examined before this column existed and the backfill has not yet
     * asked for it.
     *
     * NOT CONTENT -- same reasoning as gmail_message_id: an opaque handle,
     * safe to log, carrying nothing about what the mail says. It is the only
     * statement GMAIL makes about which messages are one conversation, which
     * is what makes it a candidate for grouping where a time window or a
     * fuzzy company match is not.
     *
     * NULL IS NOT A GROUPING KEY. See this migration's header.
     */
    thread_id: { type: "text" },
  });

  pgm.addConstraint(MESSAGES, THREAD_ID_CHECK, {
    check: "thread_id IS NULL OR length(btrim(thread_id)) > 0",
  });

  /**
   * The access path for every question this column exists to answer: "which
   * of this user's messages share a thread".
   *
   * PARTIAL, on `thread_id IS NOT NULL`, because until the backfill runs most
   * rows are NULL and NULL is not a key anyone may group on -- indexing those
   * rows would cost space to make an unanswerable query fast. The backfill's
   * own selection (`thread_id IS NULL`) is deliberately NOT served by this
   * index: it is a one-off operator scan of a few hundred rows, and an index
   * for it would be an index on exactly the rows that are about to stop
   * matching it.
   */
  pgm.createIndex(MESSAGES, ["user_id", "thread_id"], {
    name: THREAD_INDEX,
    where: "thread_id IS NOT NULL",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropIndex(MESSAGES, ["user_id", "thread_id"], { name: THREAD_INDEX });
  pgm.dropConstraint(MESSAGES, THREAD_ID_CHECK);
  pgm.dropColumn(MESSAGES, "thread_id");
}
