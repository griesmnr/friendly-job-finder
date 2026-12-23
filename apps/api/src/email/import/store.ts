import type { ApplicationStatus, StatusEventSource } from "@friendly-job-finder/shared";
import type { PoolClient } from "pg";
import { getPool } from "../../db/client.js";
import { findApplicationMatchesForEmailImport } from "../../db/queries.js";
import type { Application, ApplicationOrigin } from "../../db/types.js";
import type { EmailCategory, UncertainReason } from "../classifier.js";

/**
 * THE EMAIL IMPORT'S STORAGE LAYER (ticket d558d48, epic c7015f7) -- every
 * statement against `email_import_scans` and `email_import_messages`, and
 * nothing else.
 *
 * Its own module rather than more of src/db/queries.ts, following
 * src/applybot/jobs.ts: a feature whose tables no other feature reads keeps
 * its SQL next to the code that means something by it. The ONE query this
 * module does not own is the dedup rule -- that is
 * findApplicationMatchesForEmailImport in src/db/queries.ts (ticket
 * ed55128), and this ticket calls it rather than writing a second rule,
 * which is the whole reason that function was built with no caller.
 */

/** A verdict as stored: the three src/email/classifier.ts can produce. */
export type StoredVerdict = "application" | "uncertain" | "not_application";

export interface EmailImportScan {
  id: string;
  userId: string;
  windowStart: Date;
  windowEnd: Date;
  lookbackDays: number;
  /** Gmail's cursor. Non-null means the window still has unlisted mail. */
  nextPageToken: string | null;
  /** Listed, not yet read. Its length is the response's `remaining`. */
  pendingMessageIds: string[];
  pagesFetched: number;
  capped: boolean;
  skippedCount: number;
  outOfWindowCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailImportMessage {
  id: string;
  userId: string;
  scanId: string;
  gmailMessageId: string;
  verdict: StoredVerdict;
  uncertainReason: UncertainReason | null;
  category: string;
  applicationConfidence: number;
  company: string | null;
  role: string | null;
  sender: string;
  senderDomain: string | null;
  receivedAt: Date;
  applicationId: string | null;
  /**
   * When the user deleted the application this message was approved into
   * (ticket 945e806) -- NULL for every other row.
   *
   * THE FLAG THAT KEEPS DELETE FROM BEING A LOOP. The row survives the
   * delete (the FK is ON DELETE SET NULL as of migration 1798300000000), so
   * the message stays examined and is never re-fetched or re-classified;
   * this says it must not be OFFERED again either, which the row's shape
   * alone cannot say -- `verdict = 'application'` with a null
   * `application_id` is otherwise exactly an unapproved candidate. Read by
   * buildEmailImportScanResponse and by approve-one.
   */
  applicationDeletedAt: Date | null;
}

/**
 * A scan is finished when it has LISTED AT LEAST ONCE, has nothing left to
 * read, and has nothing left to list. Derived in one place on purpose -- see
 * the migration header on why there is no `status` column to disagree with
 * this.
 *
 * `pagesFetched > 0` IS LOAD-BEARING AND WAS MISSING (ticket d558d48's
 * review). A freshly created scan, and a scan whose first step died while
 * listing, both have an empty queue and no cursor -- which the other two
 * clauses alone read as "finished". The route answered 200 `complete: true`
 * with `examinedCount: 0` and did no work: a mailbox nobody managed to read
 * reported as a mailbox with nothing in it, which is the exact confusion
 * this feature's counts exist to prevent.
 *
 * It is also the same fact the scan step's listing loop already tests
 * (`pagesFetched === 0` meaning "never listed"), so before this clause
 * existed there were two spellings of "not started" that disagreed. Now
 * there is one.
 */
export function isEmailImportScanComplete(scan: EmailImportScan): boolean {
  return (
    scan.pagesFetched > 0 && scan.pendingMessageIds.length === 0 && scan.nextPageToken === null
  );
}

interface ScanRow {
  id: string;
  user_id: string;
  window_start: Date;
  window_end: Date;
  lookback_days: number;
  next_page_token: string | null;
  pending_message_ids: string[];
  pages_fetched: number;
  capped: boolean;
  skipped_count: number;
  out_of_window_count: number;
  created_at: Date;
  updated_at: Date;
}

const SCAN_SELECT = `id::text AS id, user_id::text AS user_id, window_start, window_end,
                     lookback_days, next_page_token, pending_message_ids, pages_fetched,
                     capped, skipped_count, out_of_window_count, created_at, updated_at`;

function mapScanRow(row: ScanRow): EmailImportScan {
  return {
    id: row.id,
    userId: row.user_id,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    lookbackDays: row.lookback_days,
    nextPageToken: row.next_page_token,
    pendingMessageIds: row.pending_message_ids,
    pagesFetched: row.pages_fetched,
    capped: row.capped,
    skippedCount: row.skipped_count,
    outOfWindowCount: row.out_of_window_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface MessageRow {
  id: string;
  user_id: string;
  scan_id: string;
  gmail_message_id: string;
  verdict: StoredVerdict;
  uncertain_reason: UncertainReason | null;
  category: string;
  application_confidence: number;
  company: string | null;
  role: string | null;
  sender: string;
  sender_domain: string | null;
  received_at: Date;
  application_id: string | null;
  application_deleted_at: Date | null;
}

const MESSAGE_SELECT = `id::text AS id, user_id::text AS user_id, scan_id::text AS scan_id,
                        gmail_message_id, verdict, uncertain_reason, category,
                        application_confidence, company, role, sender, sender_domain,
                        received_at, application_id::text AS application_id,
                        application_deleted_at`;

function mapMessageRow(row: MessageRow): EmailImportMessage {
  return {
    id: row.id,
    userId: row.user_id,
    scanId: row.scan_id,
    gmailMessageId: row.gmail_message_id,
    verdict: row.verdict,
    uncertainReason: row.uncertain_reason,
    category: row.category,
    applicationConfidence: row.application_confidence,
    company: row.company,
    role: row.role,
    sender: row.sender,
    senderDomain: row.sender_domain,
    receivedAt: row.received_at,
    applicationId: row.application_id,
    applicationDeletedAt: row.application_deleted_at,
  };
}

export interface CreateEmailImportScanInput {
  userId: string;
  windowStart: Date;
  windowEnd: Date;
  lookbackDays: number;
}

export async function createEmailImportScan(
  input: CreateEmailImportScanInput,
): Promise<EmailImportScan> {
  const result = await getPool().query<ScanRow>(
    `INSERT INTO email_import_scans (user_id, window_start, window_end, lookback_days)
     VALUES ($1, $2, $3, $4)
     RETURNING ${SCAN_SELECT}`,
    [input.userId, input.windowStart, input.windowEnd, input.lookbackDays],
  );
  return mapScanRow(result.rows[0]);
}

/**
 * One of this user's scans by id. Scoped by user_id in the WHERE clause and
 * not merely checked afterwards: a scan id is a uuid in a URL, and
 * "someone else's scan" must be indistinguishable from "no such scan".
 */
export async function getEmailImportScan(
  userId: string,
  scanId: string,
): Promise<EmailImportScan | null> {
  const result = await getPool().query<ScanRow>(
    `SELECT ${SCAN_SELECT} FROM email_import_scans WHERE id = $1 AND user_id = $2`,
    [scanId, userId],
  );
  return result.rows.length > 0 ? mapScanRow(result.rows[0]) : null;
}

/** The user's most recent scan, or null. Lets a resume request find the scan
 * a closed laptop interrupted without the client having kept its id. */
export async function getLatestEmailImportScan(userId: string): Promise<EmailImportScan | null> {
  const result = await getPool().query<ScanRow>(
    `SELECT ${SCAN_SELECT} FROM email_import_scans
     WHERE user_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [userId],
  );
  return result.rows.length > 0 ? mapScanRow(result.rows[0]) : null;
}

export interface SaveEmailImportScanWalkInput {
  scanId: string;
  pendingMessageIds: string[];
  nextPageToken: string | null;
  pagesFetched: number;
  capped: boolean;
  skippedCount: number;
  outOfWindowCount: number;
  /** Widened by look-further-back; unchanged otherwise. */
  windowStart: Date;
  lookbackDays: number;
}

/**
 * Writes back everything one scan request changed about the WALK (as opposed
 * to about one message): what is left to read, where Gmail's cursor is, and
 * the three counters.
 *
 * COUNTERS ARE WRITTEN AS ABSOLUTE VALUES rather than incremented in SQL,
 * because the caller recomputed them from the scan it read at the start of
 * the request. That is a read-modify-write, and it is correct only because
 * two steps of one scan never run at once: the route refuses a second
 * concurrent request for the same user with 409 (see `inFlight` in
 * ./routes.ts, the same guard and the same reasoning as
 * SearchScheduler.trigger's).
 *
 * THE RESIDUE, stated plainly: that guard is per PROCESS. Two API instances
 * could still step one scan concurrently, and the worst case is a counter
 * that lags by one step and a few emails classified twice -- not a wrong
 * verdict and not a duplicate application, because recordEmailImportVerdict's
 * ON CONFLICT keeps one row per (user, message) and the approve path's row
 * lock keeps one application per row. This app runs one API process; if it
 * ever runs several, the fix is a `SELECT ... FOR UPDATE` on the scan row
 * taken for the duration of a step, which is only affordable because a step
 * is bounded.
 */
export async function saveEmailImportScanWalk(
  input: SaveEmailImportScanWalkInput,
): Promise<EmailImportScan> {
  const result = await getPool().query<ScanRow>(
    `UPDATE email_import_scans
     SET pending_message_ids = $2,
         next_page_token = $3,
         pages_fetched = $4,
         capped = $5,
         skipped_count = $6,
         out_of_window_count = $7,
         window_start = $8,
         lookback_days = $9,
         updated_at = now()
     WHERE id = $1
     RETURNING ${SCAN_SELECT}`,
    [
      input.scanId,
      input.pendingMessageIds,
      input.nextPageToken,
      input.pagesFetched,
      input.capped,
      input.skippedCount,
      input.outOfWindowCount,
      input.windowStart,
      input.lookbackDays,
    ],
  );
  return mapScanRow(result.rows[0]);
}

export interface RecordEmailImportVerdictInput {
  userId: string;
  scanId: string;
  gmailMessageId: string;
  verdict: StoredVerdict;
  uncertainReason: UncertainReason | null;
  category: EmailCategory;
  applicationConfidence: number;
  company: string | null;
  role: string | null;
  sender: string;
  senderDomain: string | null;
  receivedAt: Date;
}

/**
 * Stores one freshly classified message, or -- if this user's mailbox has
 * already been read for it -- reassigns the existing row to this scan and
 * KEEPS THE VERDICT IT ALREADY HAD.
 *
 * The ON CONFLICT branch updating only `scan_id` is deliberate and is the
 * load-bearing half: a verdict that has been paid for is never overwritten
 * by a later one, so a re-scan cannot quietly change what an email was
 * decided to be. (The caller does not normally reach this branch at all --
 * it checks for stored verdicts BEFORE classifying, precisely so it never
 * pays twice -- but two scans started in the same minute can both list the
 * same new message, and this is what makes the second one harmless.)
 */
export async function recordEmailImportVerdict(
  input: RecordEmailImportVerdictInput,
): Promise<EmailImportMessage> {
  const result = await getPool().query<MessageRow>(
    `INSERT INTO email_import_messages
       (user_id, scan_id, gmail_message_id, verdict, uncertain_reason, category,
        application_confidence, company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (user_id, gmail_message_id)
       DO UPDATE SET scan_id = EXCLUDED.scan_id, updated_at = now()
     RETURNING ${MESSAGE_SELECT}`,
    [
      input.userId,
      input.scanId,
      input.gmailMessageId,
      input.verdict,
      input.uncertainReason,
      input.category,
      input.applicationConfidence,
      input.company,
      input.role,
      input.sender,
      input.senderDomain,
      input.receivedAt,
    ],
  );
  return mapMessageRow(result.rows[0]);
}

/**
 * REASSIGNS ALREADY-CLASSIFIED MESSAGES TO THIS SCAN, spending nothing, and
 * reports which ids it found.
 *
 * This is the "re-scanning is free" mechanism and the "a resumed scan does
 * not re-classify what it already did" mechanism, which turn out to be the
 * same mechanism. The caller hands it every id it has just listed; the ids
 * that come back are the ones with a stored verdict and are dropped from the
 * work queue before a single Gmail fetch or Anthropic call happens.
 */
export async function claimExaminedMessages(
  userId: string,
  scanId: string,
  gmailMessageIds: readonly string[],
): Promise<EmailImportMessage[]> {
  if (gmailMessageIds.length === 0) return [];
  const result = await getPool().query<MessageRow>(
    `UPDATE email_import_messages
     SET scan_id = $2, updated_at = now()
     WHERE user_id = $1 AND gmail_message_id = ANY ($3::text[])
     RETURNING ${MESSAGE_SELECT}`,
    [userId, scanId, [...gmailMessageIds]],
  );
  return result.rows.map(mapMessageRow);
}

/**
 * Of these Gmail ids, the ones this user has NO stored verdict for -- i.e.
 * the ones that would actually cost something to examine.
 *
 * A READ, with no side effect, which is what makes it the right query for
 * look-further-back's estimate: that endpoint has to report a cost before
 * committing to it, so it must not claim, queue or otherwise alter anything
 * on the way to the number. Order is preserved so a caller can show the
 * first few.
 */
export async function filterUnexaminedMessageIds(
  userId: string,
  gmailMessageIds: readonly string[],
): Promise<string[]> {
  if (gmailMessageIds.length === 0) return [];
  const result = await getPool().query<{ gmail_message_id: string }>(
    `SELECT gmail_message_id FROM email_import_messages
     WHERE user_id = $1 AND gmail_message_id = ANY ($2::text[])`,
    [userId, [...gmailMessageIds]],
  );
  const examined = new Set(result.rows.map((row) => row.gmail_message_id));
  return gmailMessageIds.filter((id) => !examined.has(id));
}

/** Every message row this scan currently holds, oldest mail first. */
export async function listEmailImportMessagesForScan(
  scanId: string,
): Promise<EmailImportMessage[]> {
  const result = await getPool().query<MessageRow>(
    `SELECT ${MESSAGE_SELECT} FROM email_import_messages
     WHERE scan_id = $1
     ORDER BY received_at ASC, id ASC`,
    [scanId],
  );
  return result.rows.map(mapMessageRow);
}

/**
 * MARKS EVERY IMPORTED MESSAGE THAT CREATED THIS APPLICATION AS ONE WHOSE
 * APPLICATION THE USER DELETED (ticket 945e806), and reports how many.
 *
 * Takes the deleting transaction's own client, not the pool, and that is the
 * whole point: it must run in the SAME transaction as the DELETE, so there is
 * no instant in which the application is gone and the message still looks
 * approvable. src/applications/delete.ts is its only caller.
 *
 * -----------------------------------------------------------------------
 * IT IS NOT SCOPED BY USER, AND THAT IS ONLY SAFE BECAUSE OF ITS CALLER
 * -----------------------------------------------------------------------
 *
 * Every other per-user query in this module puts `user_id` in the WHERE
 * clause, deliberately and for a stated reason. This one does not, and it is
 * the exception rather than an oversight: `applications.id` is a uuid with
 * exactly one owner, and deleteApplication has ALREADY established in this
 * same transaction -- with `SELECT id FROM applications WHERE id = $1 AND
 * user_id = $2 FOR UPDATE` -- that this id belongs to the caller. Adding
 * `user_id` here would re-check a fact the gate has already proven, and would
 * read as though the gate were optional.
 *
 * SO DO NOT CALL IT FROM ANYWHERE THAT GATE DOES NOT PRECEDE IT, and do not
 * copy the statement to a context with no such gate -- an unscoped
 * `WHERE application_id = $1` reached with an id the caller has not been
 * shown to own would mark another account's imported message. If a second
 * caller ever needs this, give it the `user_id` parameter rather than
 * trusting it to have run the same check.
 *
 * IT CLEARS `application_id` ITSELF rather than leaving that to the FK's ON
 * DELETE SET NULL, and it has to: a Postgres CHECK is evaluated at the end of
 * the STATEMENT, not of the transaction, and `application_deleted_check`
 * requires `application_id IS NULL` on any marked row. Setting only the
 * timestamp and letting the DELETE's cascade null the column a statement
 * later fails that check immediately -- measured, not reasoned: the first
 * run of test/delete-application.test.ts against this function raised
 * `violates check constraint "email_import_messages_application_deleted_check"`.
 *
 * The FK action is still the load-bearing half of the schema change, and it
 * is still doing a job this statement cannot: it is what keeps the ROW alive
 * (with its paid-for verdict) for any OTHER path that deletes an application
 * -- a raw `DELETE FROM applications`, a future bulk delete, a script. This
 * function is what additionally makes such a row un-offerable, and only the
 * paths that call it get that.
 *
 * `AND application_deleted_at IS NULL` makes it idempotent: a second delete
 * of the same id (impossible today -- the application is gone -- but free to
 * guarantee) cannot move the timestamp forward.
 *
 * WHAT IT DOES NOT TOUCH, deliberately: messages that were never approved
 * because dedup said this application already tracked them (approve-one's
 * `duplicate` outcome leaves `application_id` NULL). They are a different
 * message about an application that genuinely no longer exists, and marking
 * them would be dismissing mail the user never acted on. The consequence is
 * worth naming: a titled candidate suppressed as "already tracked" by the
 * application being deleted here becomes offerable again on the next scan.
 * Nicole's actual duplicate rows are untitled, and an unknown role never
 * dedups (ticket a4a782c), so none of her cases take that path.
 */
export async function markEmailImportMessagesApplicationDeleted(
  client: Pick<PoolClient, "query">,
  applicationId: string,
): Promise<number> {
  const result = await client.query(
    `UPDATE email_import_messages
     SET application_deleted_at = now(), application_id = NULL, updated_at = now()
     WHERE application_id = $1 AND application_deleted_at IS NULL`,
    [applicationId],
  );
  return result.rowCount ?? 0;
}

/** One candidate by id, scoped to its owner -- same reasoning as
 * getEmailImportScan on why user_id is in the WHERE clause. */
export async function getEmailImportMessage(
  userId: string,
  messageRowId: string,
): Promise<EmailImportMessage | null> {
  const result = await getPool().query<MessageRow>(
    `SELECT ${MESSAGE_SELECT} FROM email_import_messages WHERE id = $1 AND user_id = $2`,
    [messageRowId, userId],
  );
  return result.rows.length > 0 ? mapMessageRow(result.rows[0]) : null;
}

export type ApproveEmailImportCandidateResult =
  | { outcome: "created"; application: Application; status: ApplicationStatus }
  | { outcome: "already_approved"; applicationId: string }
  | { outcome: "duplicate"; applicationId: string }
  /**
   * This message WAS approved and the user then deleted the application it
   * created (ticket 945e806), so it must not create a second one.
   *
   * Its own variant, not folded into `already_approved`: there is no
   * application id to report any more, and the two mean opposite things to
   * a client -- "here is the row you already have" versus "this is gone on
   * purpose and is not coming back".
   */
  | { outcome: "application_deleted" }
  /** The row was gone by the time the lock was taken. Its own variant rather
   * than a sentinel id, so the route cannot accidentally treat "vanished" as
   * "already approved by application ''". */
  | { outcome: "not_found" };

export interface ApproveEmailImportCandidateInput {
  userId: string;
  messageRowId: string;
  company: string;
  /** NULL when the email named no job title (ticket a4a782c). Inserted as a
   * SQL NULL, never as a placeholder: a placeholder is equal to itself and
   * would make two no-role approvals at one employer dedup into one row --
   * see sameApplication in src/validation/applicationMatchKey.ts. */
  role: string | null;
  /** The status the created application starts at, from the verdict's
   * category -- see statusForCategory in ./scan.ts. */
  status: ApplicationStatus;
  /** A FIXED CODE, never email content. See the route. */
  rawNote: string;
}

/**
 * APPROVE-ONE, AS ONE TRANSACTION (ticket e0eaaf8: approval creates the
 * application IMMEDIATELY, and there is no batch create).
 *
 * The whole of "approving creates EXACTLY one application" lives in the
 * `FOR UPDATE` on the message row plus the `WHERE application_id IS NULL`
 * on its update. Two clicks that arrive together serialise on that row
 * lock; the second one then sees a non-null `application_id` and reports
 * `already_approved` with the first one's id instead of inserting again.
 *
 * Dedup runs here too, on every single approval, because a scan's candidate
 * list can be minutes old: the user may have created the same application by
 * hand, or a live search may have found the posting, between the scan and
 * the click. One match or five, the answer is the same -- already tracked,
 * create nothing (see findApplicationMatchesForEmailImport's own comment on
 * why this direction never has to PICK a row).
 *
 * AN UNKNOWN ROLE NEVER DEDUPS (ticket a4a782c), so approving two
 * unknown-title emails from the same employer creates TWO applications --
 * including when the second click is a user re-approving what she believes is
 * the same thing. Deliberate: the alternative is the one failure this rule
 * forbids, a silent merge of two applications she actually made. The
 * per-message guard above still holds the narrower promise it always held --
 * approving ONE message twice creates one application -- because that is the
 * row lock and `application_id IS NULL`, which have nothing to do with the
 * role.
 *
 * THERE IS NO UN-APPROVE HERE, and its absence is a decision rather than an
 * omission: ticket 1957c32 is open and is Nicole's call, because
 * un-approving would delete an application that may already carry a status,
 * a matched posting or her own edits. Build approve-only.
 */
export async function approveEmailImportCandidate(
  input: ApproveEmailImportCandidateInput,
): Promise<ApproveEmailImportCandidateResult> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");

    const locked = await client.query<{
      application_id: string | null;
      application_deleted_at: Date | null;
    }>(
      `SELECT application_id::text AS application_id, application_deleted_at
       FROM email_import_messages
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [input.messageRowId, input.userId],
    );
    if (locked.rows.length === 0) {
      // Deleted between the route's read and this lock. Nothing to do, and
      // not an error worth a 500 -- the route maps it to the same 404 the
      // read would have produced.
      await client.query("ROLLBACK");
      return { outcome: "not_found" };
    }
    const existingApplicationId = locked.rows[0].application_id;
    if (existingApplicationId !== null) {
      await client.query("ROLLBACK");
      return { outcome: "already_approved", applicationId: existingApplicationId };
    }
    // THE OTHER HALF OF "DELETE IS FINAL" (ticket 945e806), and it is
    // checked HERE rather than only in the route because this is the only
    // place that holds the row lock. A client holding a candidate list from
    // before the delete -- or a click that raced the delete itself -- would
    // otherwise create a second application from the very message whose
    // application the user just removed, which is the same loop the scan
    // response's exclusion closes, reached through a different door.
    if (locked.rows[0].application_deleted_at !== null) {
      await client.query("ROLLBACK");
      return { outcome: "application_deleted" };
    }

    // ed55128's rule, not a second one -- and run on THIS client so it reads
    // the same snapshot the lock above is holding.
    const matches = await findApplicationMatchesForEmailImport(
      input.userId,
      input.company,
      input.role,
      client,
    );
    if (matches.length > 0) {
      await client.query("ROLLBACK");
      return { outcome: "duplicate", applicationId: matches[0].id };
    }

    const inserted = await client.query<{
      id: string;
      user_id: string;
      company: string;
      role: string | null;
      notes: string | null;
      job_url: string | null;
      origin: ApplicationOrigin;
      created_at: Date;
    }>(
      `INSERT INTO applications (user_id, company, role, notes, job_url, origin)
       VALUES ($1, $2, $3, NULL, NULL, $4)
       RETURNING id::text AS id, user_id::text AS user_id, company, role, notes, job_url,
                 origin, created_at`,
      [input.userId, input.company, input.role, "email" satisfies ApplicationOrigin],
    );
    const application: Application = {
      id: inserted.rows[0].id,
      userId: inserted.rows[0].user_id,
      company: inserted.rows[0].company,
      role: inserted.rows[0].role,
      notes: inserted.rows[0].notes,
      jobUrl: inserted.rows[0].job_url,
      origin: inserted.rows[0].origin,
      createdAt: inserted.rows[0].created_at,
    };

    // One status event, in the same transaction, exactly as both other
    // application creators do (createApplicationFromSearch in
    // src/db/queries.ts, and scripts/import-tracker.ts). Source 'email'
    // already exists in StatusEventSource for this. This is the created
    // row's INITIAL status and nothing more -- ongoing status tracking from
    // email is ticket 904e7bc and is not this ticket's business.
    const source: StatusEventSource = "email";
    await client.query(
      `INSERT INTO status_events (application_id, status, source, raw_note)
       VALUES ($1, $2, $3, $4)`,
      [application.id, input.status, source, input.rawNote],
    );

    await client.query(
      `UPDATE email_import_messages
       SET application_id = $2, updated_at = now()
       WHERE id = $1 AND application_id IS NULL`,
      [input.messageRowId, application.id],
    );

    await client.query("COMMIT");
    return { outcome: "created", application, status: input.status };
  } catch (err) {
    // A failed ROLLBACK (connection already gone) must not mask the original
    // error, which is the one worth reporting.
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
