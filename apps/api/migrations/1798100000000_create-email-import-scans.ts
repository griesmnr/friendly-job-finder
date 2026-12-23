import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const SCANS = "email_import_scans";
const MESSAGES = "email_import_messages";

const VERDICT_CHECK = `${MESSAGES}_verdict_check`;
const UNCERTAIN_REASON_CHECK = `${MESSAGES}_uncertain_reason_check`;
const APPLICATION_FIELDS_CHECK = `${MESSAGES}_application_fields_check`;
const APPLICATION_ID_CHECK = `${MESSAGES}_application_id_check`;
const MESSAGE_UNIQUE = `${MESSAGES}_user_id_gmail_message_id_key`;

/**
 * THE EMAIL IMPORT'S TWO TABLES (ticket d558d48, epic c7015f7): one row per
 * SCAN, and one row per MESSAGE THIS USER'S MAILBOX HAS EVER BEEN READ FOR.
 *
 * -----------------------------------------------------------------------
 * WHY ANY OF THIS IS PERSISTED AT ALL
 * -----------------------------------------------------------------------
 *
 * Two reasons, and neither is "so a page refresh looks nice".
 *
 *  1. RESUMABILITY. A 90-day scan of a real mailbox is a few hundred
 *     messages, each of which costs one Anthropic call of a second or two.
 *     There is no HTTP request shape in which that finishes, so a scan is
 *     necessarily many requests, and the state between them has to live
 *     somewhere a closed laptop cannot take with it. `next_page_token` and
 *     `pending_message_ids` below ARE that state: Gmail's own cursor
 *     (d50845b returns it alongside a `capped` flag precisely so a caller
 *     can continue a walk) plus the ids this scan has listed and not yet
 *     read.
 *
 *  2. NOT PAYING TWICE FOR THE SAME EMAIL. The import entry point is
 *     PERMANENT (Nicole, recorded on c7015f7: recruiters contact her
 *     indefinitely), so every scan after the first one re-lists mail that
 *     has already been classified. `email_import_messages` is keyed
 *     (user_id, gmail_message_id) for exactly that: the second scan reuses
 *     the stored verdict and spends nothing. At ce48a37's measured
 *     $0.00236/email that is the difference between a free re-scan and
 *     another dollar every time the button is pressed.
 *
 * -----------------------------------------------------------------------
 * WHAT IS NOT STORED HERE, DELIBERATELY
 * -----------------------------------------------------------------------
 *
 * No subject, no body, no `evidence`. The classifier's `evidence` field is
 * model-authored text derived from a private email (see EmailReading in
 * src/email/classifier.ts, which says plainly: treat it like body content),
 * and the subject and body are the content itself. What IS stored is what
 * a row the user can approve actually needs -- company, role, the From
 * header, when it arrived -- plus the fixed verdict codes.
 *
 * The From header is stored whole (display name included) because the
 * import list identifies a row to a human by who sent it ("Email from
 * careers@acme.example"), and `sender_domain` is stored BESIDE it rather
 * than derived on read so that the per-domain breakdown the scan response
 * carries groups on a value parsed exactly once, at write time, by one
 * function.
 *
 * -----------------------------------------------------------------------
 * WHY THERE IS NO `status` COLUMN ON email_import_scans
 * -----------------------------------------------------------------------
 *
 * Because it would be a second, forgeable spelling of something two other
 * columns already say exactly: a scan is finished when it has nothing left
 * to read (`pending_message_ids` empty) and nothing left to list
 * (`next_page_token` null). A stored status can disagree with those two;
 * a derived one cannot. See isEmailImportScanComplete in
 * src/email/import/store.ts, which is the single place that derivation
 * lives.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(SCANS, {
    id: { type: "uuid", primaryKey: true, default: pgm.func("gen_random_uuid()") },
    user_id: { type: "uuid", notNull: true, references: "users", onDelete: "CASCADE" },
    /**
     * THE WINDOW, STORED AS BOTH ENDS AND NOT AS "90 DAYS AGO".
     *
     * `window_end` is the instant the scan started and `window_start` is
     * the bound actually handed to Gmail, so a scan resumed a day later
     * walks the SAME window it began -- rather than a window that has
     * silently slid forward and now excludes mail the first request
     * already counted. `lookback_days` is kept alongside them because
     * look-further-back widens it and the response reports the number
     * back.
     */
    window_start: { type: "timestamptz", notNull: true },
    window_end: { type: "timestamptz", notNull: true },
    lookback_days: { type: "integer", notNull: true, check: "lookback_days > 0" },
    /**
     * Gmail's own cursor (`nextPageToken`). NULL means the listing walked
     * to completion; non-null means there is more mail in this window that
     * has not even been listed yet, and is the value fed back as
     * `pageToken` to continue -- see GmailMessageIdPage in
     * src/integrations/google/gmail/client.ts, which returns it exactly so
     * this column can exist.
     */
    next_page_token: { type: "text" },
    /**
     * Listed, not yet read. Shrinks as messages are classified and grows
     * when another page is listed; its length IS the "remaining" count the
     * scan response reports.
     */
    pending_message_ids: {
      type: "text[]",
      notNull: true,
      default: pgm.func("'{}'::text[]"),
    },
    pages_fetched: { type: "integer", notNull: true, default: 0, check: "pages_fetched >= 0" },
    /**
     * d50845b's page cap REPORTED rather than truncated: true when the cap
     * stopped a listing with results still left. Carried through to the
     * response so the UI can say "there is more" instead of presenting a
     * prefix as the whole mailbox.
     */
    capped: { type: "boolean", notNull: true, default: false },
    /**
     * Messages that were read but produced no verdict because the
     * classifier made no call -- ANTHROPIC_API_KEY unset, or an email with
     * neither subject nor body (EmailClassifierOutcome's `skipped`).
     *
     * ITS OWN COUNTER, NEVER FOLDED INTO THE UNCERTAIN COUNT. Nothing
     * looked at these, and a count that mixes "the model was unsure" with
     * "the feature was off" tells the user nothing -- the classifier's own
     * doc comment says so, and this column is what keeps that true at the
     * storage layer rather than only in a response field.
     */
    skipped_count: { type: "integer", notNull: true, default: 0, check: "skipped_count >= 0" },
    /**
     * THE EMPIRICAL CHECK ON GMAIL'S OPERATOR PRECEDENCE, as a counter.
     *
     * buildApplicationMailQuery wraps its phrase/sender union in
     * parentheses because Gmail's implicit AND binds tighter than OR, and
     * the unparenthesised form would drop the window bound entirely --
     * walking years of history while LOOKING like the window worked.
     * Gmail documents no operator precedence, so that grouping is reasoned
     * and unproven. This counts the messages the scan refused because they
     * arrived before `window_start`. It should be 0 forever; if it is not,
     * the reasoning was wrong and the scan still did not import mail from
     * outside the window the user asked for.
     */
    out_of_window_count: {
      type: "integer",
      notNull: true,
      default: 0,
      check: "out_of_window_count >= 0",
    },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });

  pgm.addConstraint(SCANS, `${SCANS}_window_order_check`, {
    check: "window_start < window_end",
  });

  pgm.createIndex(SCANS, ["user_id", { name: "created_at", sort: "DESC" }]);

  pgm.createTable(MESSAGES, {
    id: { type: "uuid", primaryKey: true, default: pgm.func("gen_random_uuid()") },
    user_id: { type: "uuid", notNull: true, references: "users", onDelete: "CASCADE" },
    /**
     * THE SCAN THAT MOST RECENTLY CLAIMED THIS MESSAGE, not the scan that
     * first classified it.
     *
     * A re-scan that re-lists an already-classified message re-points this
     * column at itself and leaves the verdict alone -- that reassignment is
     * what lets "this scan's rows" be a plain `WHERE scan_id = $1` while
     * the verdict is still stored once per message and paid for once. The
     * cost is that an older scan's row set shrinks as newer scans claim its
     * messages; accepted, because nothing reads a finished scan's rows
     * after its own last request.
     *
     * ON DELETE CASCADE is the repo-wide rule that scripts/reset-user.ts
     * enforces, and it has a sharp edge worth naming: deleting a scan row
     * deletes the verdicts it currently holds, which is the one thing here
     * that cost real money. DO NOT add a "prune old scans" job without
     * first re-parenting those verdicts; today nothing deletes a scan
     * except deleting its user, which removes everything anyway.
     */
    scan_id: { type: "uuid", notNull: true, references: SCANS, onDelete: "CASCADE" },
    /** Gmail's opaque message id. Not content -- safe to log, and the only
     * handle by which the same message is recognised on a later scan. */
    gmail_message_id: {
      type: "text",
      notNull: true,
      check: "length(btrim(gmail_message_id)) > 0",
    },
    verdict: { type: "text", notNull: true },
    uncertain_reason: { type: "text" },
    /** The leading category. Informational -- the verdict came from the sum
     * over the applied side, not from this (see applicationConfidence). */
    category: { type: "text", notNull: true, check: "length(btrim(category)) > 0" },
    /** NOT "how sure the model was": the share of the reply's belief sitting
     * on the applied side of APPLICATION_CATEGORIES. 0-100. */
    application_confidence: {
      type: "integer",
      notNull: true,
      check: "application_confidence BETWEEN 0 AND 100",
    },
    company: { type: "text" },
    role: { type: "text" },
    /** The From header verbatim, display name included. May be the empty
     * string: Gmail's own parse yields "" for an absent header. */
    sender: { type: "text", notNull: true },
    /** Lowercased domain of the From address, or NULL when it has none.
     * Parsed once here so the scan response's per-domain breakdown groups
     * on a stable value. */
    sender_domain: { type: "text" },
    received_at: { type: "timestamptz", notNull: true },
    /**
     * The application this message was approved into, or NULL if it has not
     * been approved. SET, ONCE, BY APPROVE-ONE -- and the column is what
     * makes "approving creates exactly one application" true under a double
     * click as well as under a single one: the approve path updates it only
     * `WHERE application_id IS NULL`, inside the same transaction as the
     * INSERT.
     *
     * There is deliberately no un-approve: ticket 1957c32 is open and is
     * Nicole's decision, so nothing in this schema or its routes can clear
     * this column. IT THEREFORE NEVER RETURNS TO NULL AT ALL. An earlier
     * draft of this comment said cascading on delete was "the only way it
     * ever returns to NULL", which is simply wrong about what CASCADE does:
     * deleting the application deletes the whole message ROW, column
     * included -- as the migration test asserts directly.
     *
     * The real consequence is worth keeping, because it is the one sharp
     * edge here: deleting an imported application also destroys the verdict
     * that was paid for to find it, so the next scan re-classifies that
     * message and offers it again. That is defensible -- the application is
     * gone, so re-offering it is right -- but it is a cost, and it is why
     * nothing should start deleting applications in bulk without a thought
     * for this table.
     *
     * SUPERSEDED, 2026-12-22, by migration 1798300000000 (ticket 945e806),
     * which is what happened when something did start deleting
     * applications. That paragraph's "defensible" turned out to be wrong in
     * both directions: the re-classification is a real repeat cost, and the
     * re-offer is a LOOP -- the user deletes five wrong rows, re-scans, and
     * they come straight back. This FK is now ON DELETE SET NULL and the row
     * carries an `application_deleted_at` instant instead. Everything above
     * describes what THIS migration created, which is still what it created;
     * read 1798300000000's header for the schema as it now stands.
     */
    application_id: { type: "uuid", references: "applications", onDelete: "CASCADE" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });

  /**
   * Exactly the three verdicts src/email/classifier.ts can produce.
   * `skipped` is NOT one of them and must never become one: it is not a
   * verdict, it is "no call was made", and a row here would make a mailbox
   * nobody read look like one that was read and found wanting. Skips are
   * counted on the scan row (`skipped_count`) and leave no message row at
   * all, so a later scan -- with the key set, say -- examines them for real.
   */
  pgm.addConstraint(MESSAGES, VERDICT_CHECK, {
    check: "verdict IN ('application', 'uncertain', 'not_application')",
  });

  /**
   * A BICONDITIONAL, not a one-way implication, and that is the classifier's
   * own shape: every `uncertain` verdict carries one of three fixed
   * UncertainReason codes, and no other verdict carries any. Written both
   * ways so neither a reason-less uncertain row nor a reason-bearing
   * confident row can be stored.
   */
  pgm.addConstraint(MESSAGES, UNCERTAIN_REASON_CHECK, {
    check: `(verdict = 'uncertain') = (uncertain_reason IS NOT NULL)
            AND (uncertain_reason IS NULL
                 OR uncertain_reason IN ('low_confidence', 'no_company', 'no_role'))`,
  });

  /**
   * c7015f7's rule at the storage layer: "an import that cannot confidently
   * identify a company or role is not created". decideFromReading already
   * turns a nameless confident reading into `uncertain` with reason
   * no_company/no_role, so an `application` row without both is
   * unreachable through the classifier -- this makes it unreachable through
   * a hand-written INSERT too.
   */
  pgm.addConstraint(MESSAGES, APPLICATION_FIELDS_CHECK, {
    check: "verdict <> 'application' OR (company IS NOT NULL AND role IS NOT NULL)",
  });

  /** Only an approvable row can have been approved. */
  pgm.addConstraint(MESSAGES, APPLICATION_ID_CHECK, {
    check: "application_id IS NULL OR verdict = 'application'",
  });

  /**
   * ONE ROW PER (USER, MESSAGE), FOREVER. This is the constraint that makes
   * a re-scan free: the second scan's write conflicts here and becomes an
   * update of `scan_id` alone, never a second verdict and never a second
   * Anthropic call. Scoped per user because two users can legitimately have
   * the same Gmail message id in their own mailboxes.
   */
  pgm.addConstraint(MESSAGES, MESSAGE_UNIQUE, {
    unique: ["user_id", "gmail_message_id"],
  });

  pgm.createIndex(MESSAGES, ["scan_id"]);
  pgm.createIndex(MESSAGES, ["user_id", { name: "received_at", sort: "DESC" }]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Messages first: they reference the scans table. Dropping these loses
  // every stored verdict, which is the one thing in this migration that
  // cost money to produce and cannot be recovered from anywhere else --
  // a rollback re-reads the mailbox and pays again. Accepted: rolling this
  // back is an operator deliberately removing the feature, and no
  // application row is touched either way.
  pgm.dropTable(MESSAGES);
  pgm.dropTable(SCANS);
}
