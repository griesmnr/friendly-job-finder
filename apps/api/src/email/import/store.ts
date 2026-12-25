import type { ApplicationStatus, StatusEventSource } from "@friendly-job-finder/shared";
import type { PoolClient } from "pg";
import { getPool, isConnectionFailure } from "../../db/client.js";
import {
  findApplicationMatchesForEmailImport,
  listApplicationsWithCurrentStatus,
} from "../../db/queries.js";
import type { Application, ApplicationOrigin } from "../../db/types.js";
import type { EmailCategory, UncertainReason } from "../classifier.js";
import { statusForStoredCategory } from "./status-category.js";
// Value imports from ./status-updates.ts, which imports only TYPES back from
// this module -- so there is no runtime cycle, the same arrangement
// src/db/queries.ts documents for its AiUsageEvent import.
import {
  isLegalEmailStatusTransition,
  isStatusEligibleMessage,
  statusCandidatesFor,
} from "./status-updates.js";
import { sameThreadApplication } from "./thread-grouping.js";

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
  /**
   * Gmail's opaque thread id, or NULL when this message was examined before
   * migration 1798400000000 existed and the backfill has not yet asked Gmail
   * for it (ticket 7e57bb7).
   *
   * NULL IS NOT A GROUPING KEY. It means "not asked yet", never "no thread"
   * -- every Gmail message has one. Two NULLs are not the same thread, for
   * exactly the reason two missing roles are not the same role (a4a782c).
   */
  threadId: string | null;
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
  /**
   * When the user set this candidate aside without deciding (ticket c62e5f7)
   * -- NULL for every other row.
   *
   * THE FLAG THAT MAKES A SKIP OUTLIVE THE DONE BUTTON. Before it, a skip was
   * React state and nothing else, so pressing Done forgot which rows she had
   * set aside and the next scan offered all of them again as fresh unmarked
   * candidates. Read by classifyEmailImportMessages, which counts such a row
   * as `dismissedCount` and never puts it in `rows`.
   *
   * DEFERRAL, NOT A DECISION, which is Nicole's own framing ("they can be
   * left until the user wants to decide") and is why this flag suppresses the
   * OFFER while the row keeps counting as pending -- see
   * countPendingEmailImportDecisions. Cleared by an un-dismiss and by an
   * approval of the same row; the CHECK constraint added in migration
   * 1798600000000 makes "dismissed AND approved" unstorable rather than
   * merely avoided.
   */
  dismissedAt: Date | null;
  /**
   * The application whose STATUS this email moved (ticket 904e7bc), or NULL.
   *
   * NULL MEANS TWO DIFFERENT THINGS and must never be read alone: either this
   * email never moved a status, or it did and the user has since deleted the
   * application it moved (the FK is ON DELETE SET NULL, migration
   * 1798500000000). `statusAppliedAt` is what tells those apart.
   */
  statusApplicationId: string | null;
  /**
   * When this email's status change was applied, or NULL for an email that
   * has never applied one.
   *
   * THE FLAG THE WHOLE STATUS PATH TURNS ON. It is what makes the apply
   * idempotent under the message row's own lock, and what keeps a scan's
   * reported result from decaying to "no changes" on its own second request
   * -- see migration 1798500000000's header for both.
   */
  statusAppliedAt: Date | null;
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
  thread_id: string | null;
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
  dismissed_at: Date | null;
  status_application_id: string | null;
  status_applied_at: Date | null;
}

const MESSAGE_SELECT = `id::text AS id, user_id::text AS user_id, scan_id::text AS scan_id,
                        gmail_message_id, thread_id, verdict, uncertain_reason, category,
                        application_confidence, company, role, sender, sender_domain,
                        received_at, application_id::text AS application_id,
                        application_deleted_at, dismissed_at,
                        status_application_id::text AS status_application_id,
                        status_applied_at`;

function mapMessageRow(row: MessageRow): EmailImportMessage {
  return {
    id: row.id,
    userId: row.user_id,
    scanId: row.scan_id,
    gmailMessageId: row.gmail_message_id,
    threadId: row.thread_id,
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
    dismissedAt: row.dismissed_at,
    statusApplicationId: row.status_application_id,
    statusAppliedAt: row.status_applied_at,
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
  /**
   * Gmail's thread id for this message. REQUIRED and NON-nullable on the way
   * in, even though the column is nullable: every freshly examined message
   * came from a GmailMessage, and parseGmailMessage refuses one whose
   * threadId is absent or empty. The column's NULLs are historical rows and
   * nothing else -- see migration 1798400000000 (ticket 7e57bb7).
   */
  threadId: string;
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
 *
 * THIS STATEMENT TAKES ITS LOCKS CHILD THEN PARENT, AND THAT IS HALF OF A
 * PAIR (ticket d09a192). On the conflict branch Postgres takes a tuple lock
 * on the EXISTING email_import_messages row, and then -- because the SET
 * changes `scan_id`, a foreign-key column -- its RI check at end of statement
 * wants FOR KEY SHARE on the NEW email_import_scans row. So it holds a child
 * row while waiting for a parent row, inside one autocommit statement, and
 * there is no way to reorder that without making this a multi-statement
 * transaction. (It does NOT re-check `user_id -> users`: that key is
 * unchanged, so Postgres skips it. A held `users` row therefore does not
 * block this branch at all, which is why nothing here collides with the
 * reset's first lock.)
 *
 * A lock order is a property of a PAIR of sites, not of one. scripts/
 * reset-user.ts is the other site: it used to lock email_import_scans before
 * email_import_messages, parents first, which is the conventional discipline
 * and is what INVERTED it against this statement -- reset held the scan row
 * and wanted the message row while this held the message row and wanted the
 * scan row. Reproduced as 40P01.
 *
 * THE FIX LANDED AT THE OTHER SITE, in lockUserData's EMAIL_IMPORT_TABLES,
 * which now locks email_import_messages BEFORE email_import_scans. The
 * reasoning is recorded there and the short version is: child-then-parent is
 * also what claimExaminedMessages below does, on a far hotter path, so one
 * change at the reset covers both -- and neither of them can take a parent
 * lock first without growing a transaction it does not otherwise need. So:
 * if a future writer here ever needs the scan row before the message row, or
 * a new statement re-points `scan_id` from the other direction, that is the
 * moment to re-read reset-user.ts rather than only this function. The test
 * is test/reset-user.test.ts's ticket-d09a192 case.
 */
/**
 * Strips NUL (U+0000), the one byte Postgres `text` cannot store (SQLSTATE
 * 22021, "invalid byte sequence for encoding UTF8: 0x00"). See
 * src/search/run.ts's `stripNul` for the fuller citation -- same hazard,
 * same fix. This is a SECOND copy rather than an import from there, and
 * deliberately so: that function is reached from the search pipeline's one
 * convergence point because createApplicationFromSearch serves several
 * callers with different sanitization needs on different columns (its own
 * comment says so -- `posting` fields get a different sanitizer entirely).
 * `recordEmailImportVerdict` has no such split: it is the ONLY writer of
 * this table's free-text columns (seven other statements in this file issue
 * `UPDATE email_import_messages`, but every one of them sets only ids or
 * timestamps -- setEmailImportMessageThreadId included, which writes
 * `thread_id` from a Gmail handle, not from anyone's free text), so the
 * choke point and the function are the same place for the columns that
 * matter here, and a one-line, dependency-free string operation is not
 * worth reaching across two otherwise-unrelated features for -- this
 * module already keeps its own SQL rather than centralizing in
 * src/db/queries.ts, for the same reason (see this file's header).
 *
 * Applied to `sender`, `senderDomain`, `company` and `role` -- the four
 * columns that carry someone else's free text (a From header, or an AI
 * reading of one). Deliberately NOT applied to `uncertainReason`, `verdict`
 * or `category`. The first two are closed, fixed-code enums that the type
 * system AND this table's own CHECK constraints restrict to known ASCII
 * literals (see UncertainReason's doc comment: "Fixed codes, safe to log").
 * `category`'s only DB-level CHECK is `length(btrim(category)) > 0` --
 * nothing at the database stops it from being arbitrary text. Its
 * closedness is a CALL-PATH guarantee, not a schema one: it is written from
 * `leadingCategory(categoryConfidence)`, which returns a member of the
 * frozen `EMAIL_CATEGORIES` array by construction, so model-authored text
 * never reaches this column. None of the three can carry a NUL without the
 * classifier itself being broken in a way this function could not fix
 * anyway. `gmailMessageId` and
 * `threadId` are Gmail's own server-generated opaque handles, not
 * sender-controlled content; stripping a byte from an id would silently
 * change which message a row claims to be, which is a worse failure than
 * the 500 this function now prevents.
 *
 * EXPORTED, as well as applied here, so scan.ts can clean `message.sender`
 * before calling senderDomain() on it. That is not this table's concern a
 * second time -- it is a correctness fix one step upstream, for the SAME
 * reason this function strips `sender` below regardless: a raw NUL still
 * cannot be stored, whatever senderDomain() does with it.
 *
 * As of ticket 036c3c6, senderDomain() no longer anchors its match on
 * end-of-string at all (it matches the domain POSITIVELY, from just after
 * the "@"), so a trailing NUL -- or any other trailing junk -- no longer
 * sends the parse down the wrong branch the way the old
 * `/<([^<>]*)>\s*$/`-anchored regex could. The pre-clean in scan.ts is kept
 * regardless: it is still what keeps the stored `sender` column NUL-free (a
 * raw NUL stored verbatim still 500s on INSERT, regex or no regex), and
 * `senderDomain(cleanSender)` reusing that already-clean string costs
 * nothing and keeps the stored `sender` and `sender_domain` derived from
 * the same text. This function still cleans its OUTPUT (and `sender`,
 * `company`, `role`) regardless, because this is the one place every
 * caller's INSERT goes through -- including this file's own tests, which
 * call it directly and bypass scan.ts entirely.
 */
export function stripNul(text: string): string {
  return text.includes("\u0000") ? text.replaceAll("\u0000", "") : text;
}

export async function recordEmailImportVerdict(
  input: RecordEmailImportVerdictInput,
): Promise<EmailImportMessage> {
  const sender = stripNul(input.sender);
  const senderDomain = input.senderDomain === null ? null : stripNul(input.senderDomain);
  const company = input.company === null ? null : stripNul(input.company);
  const role = input.role === null ? null : stripNul(input.role);
  const result = await getPool().query<MessageRow>(
    `INSERT INTO email_import_messages
       (user_id, scan_id, gmail_message_id, thread_id, verdict, uncertain_reason, category,
        application_confidence, company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (user_id, gmail_message_id)
       DO UPDATE SET scan_id = EXCLUDED.scan_id,
                     -- FILLS A NULL, NEVER OVERWRITES A KNOWN THREAD (ticket
                     -- 7e57bb7). The branch above keeps the verdict it already
                     -- had, deliberately, because a verdict that has been paid
                     -- for must not be revised by a later scan. A thread id is
                     -- not a verdict: it is an identity Gmail restates
                     -- identically every time it is asked, so the only thing
                     -- this can change is "unknown" to "known". COALESCE and
                     -- not a plain assignment so that even a disagreeing value
                     -- -- which Gmail cannot produce -- could never silently
                     -- REGROUP a message that some later rule had already
                     -- grouped.
                     thread_id = COALESCE(email_import_messages.thread_id, EXCLUDED.thread_id),
                     updated_at = now()
     RETURNING ${MESSAGE_SELECT}`,
    [
      input.userId,
      input.scanId,
      input.gmailMessageId,
      input.threadId,
      input.verdict,
      input.uncertainReason,
      input.category,
      input.applicationConfidence,
      company,
      role,
      sender,
      senderDomain,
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
 *
 * SAME CHILD-THEN-PARENT LOCK SHAPE AS recordEmailImportVerdict ABOVE, and
 * on a much more travelled road (ticket d09a192). `SET scan_id = $2` is a
 * foreign-key column, so this locks the matched email_import_messages rows
 * and then FK-checks the new email_import_scans row -- child, then parent, in
 * one autocommit statement -- and unlike that function's conflict branch,
 * this runs on EVERY scan step that re-lists an already-examined message,
 * which is the common case rather than the rare one. It is the more
 * reachable half of the same pair, and it is the reason d09a192's fix went
 * into scripts/reset-user.ts (which now locks email_import_messages before
 * email_import_scans) rather than into either of these two statements. Read
 * EMAIL_IMPORT_TABLES there before changing the order of anything here.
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

/** One examined message that has no stored Gmail thread id yet. */
export interface EmailImportMessageWithoutThreadId {
  /** The email_import_messages row id. */
  id: string;
  gmailMessageId: string;
}

/**
 * THE BACKFILL'S WORK LIST (ticket 7e57bb7): this user's examined messages
 * with no stored thread id, OLDEST FIRST.
 *
 * Oldest first so a bounded run (`limit`) makes progress through the window
 * in a stable, resumable order rather than re-reading a moving front, and so
 * two runs of the same limit do the same work in the same sequence.
 *
 * Returns only the two Gmail handles the backfill needs. It deliberately does
 * NOT return the verdict, company or role: the backfill's only job is to put
 * an identity on a row it is otherwise forbidden to touch, and a function
 * that handed it the verdict would invite a caller to revise one.
 */
export async function listEmailImportMessagesWithoutThreadId(
  userId: string,
  limit: number,
): Promise<EmailImportMessageWithoutThreadId[]> {
  const result = await getPool().query<{ id: string; gmail_message_id: string }>(
    `SELECT id::text AS id, gmail_message_id
     FROM email_import_messages
     WHERE user_id = $1 AND thread_id IS NULL
     ORDER BY received_at ASC, id ASC
     LIMIT $2`,
    [userId, limit],
  );
  return result.rows.map((row) => ({ id: row.id, gmailMessageId: row.gmail_message_id }));
}

/**
 * Writes ONE message's thread id, and reports whether it landed.
 *
 * THE ONLY COLUMN IT CAN WRITE IS `thread_id`. Every reason this is safe to
 * run against a user's real, already-approved import rests on that: no
 * verdict, no company, no role, no application link is reachable from this
 * statement, so the worst a wrong thread id can do is make a FUTURE grouping
 * rule group wrongly -- it cannot alter a row the user has already acted on.
 *
 * `AND thread_id IS NULL` makes it strictly fill-only and idempotent: a
 * second run cannot move a thread id that is already stored, so a backfill
 * interrupted halfway and restarted does the remaining work and nothing else.
 * It also means a concurrent scan that recorded this message's thread id in
 * between wins, which is the right winner -- that value came from the message
 * the scan actually fetched.
 *
 * Scoped by user_id as well as by row id, for the reason getEmailImportScan
 * gives: the row id comes from a query this caller made, but a statement that
 * can only ever touch one account's rows cannot be the one that gets a future
 * caller's scoping wrong.
 */
export async function setEmailImportMessageThreadId(
  userId: string,
  messageRowId: string,
  threadId: string,
): Promise<boolean> {
  const result = await getPool().query(
    `UPDATE email_import_messages
     SET thread_id = $3, updated_at = now()
     WHERE id = $1 AND user_id = $2 AND thread_id IS NULL`,
    [messageRowId, userId, threadId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * ONE EMPLOYER'S THREAD ARITHMETIC, as stored.
 *
 * This is the instrument ticket 7e57bb7's step 2 exists to read, and the
 * shape of the numbers IS the answer to its question. For the seven untitled
 * Google messages:
 *
 *  - `untitledMessages: 7, untitledThreads: 1` -- one conversation, seen
 *    seven times. Thread grouping collapses them and is the right fix.
 *  - `untitledMessages: 7, untitledThreads: 7` -- seven separate
 *    conversations about the same role. Thread grouping changes NOTHING and
 *    must not be built; the duplication has another cause.
 *  - anything in between is the real answer and says how much of the problem
 *    threads actually account for.
 */
export interface EmailImportThreadSummary {
  company: string;
  /** Messages with an `application` verdict for this employer. */
  messages: number;
  /** Of those, the ones with no job title (ticket a4a782c's rows). */
  untitledMessages: number;
  /**
   * DISTINCT KNOWN threads among the untitled ones.
   *
   * SQL `count(DISTINCT thread_id)` ignores NULLs, and that is exactly the
   * behaviour this needs rather than a quirk to work around: a NULL thread id
   * means "not asked yet" and must never be counted as a thread, nor as
   * "the same thread" as another NULL. The consequence to read carefully is
   * that a company whose rows are ALL un-backfilled reports
   * `untitledThreads: 0`, which must not be misread as "they share a thread"
   * -- `untitledWithoutThreadId` is what says so, and is why it is reported
   * beside this number rather than left to be inferred.
   */
  untitledThreads: number;
  /** Untitled messages the backfill has not reached. While this is non-zero
   * for a company, that company's thread counts are a floor, not an answer. */
  untitledWithoutThreadId: number;
  /** Distinct known threads across ALL of this employer's candidate messages,
   * titled ones included. */
  threads: number;
  /** Candidate messages of any kind with no stored thread id. */
  withoutThreadId: number;
}

/**
 * PER-EMPLOYER THREAD COUNTS over this user's `application` verdicts --
 * READ ONLY, one statement, no Gmail and no Anthropic.
 *
 * Grouped on the stored `company` string VERBATIM, not on ed55128's match
 * key. Deliberate, and the trade is worth naming: two spellings of one
 * employer ("Metropolis" / "Metropolis Technologies", measured on 1c6551f)
 * appear as two rows here. For a diagnostic that is the honest direction to
 * be wrong in -- it OVER-reports distinct employers and so can only
 * understate how much one conversation is duplicating, never overstate it --
 * and importing the match key here would put a dedup decision inside a
 * measurement whose entire job is to inform one.
 */
export async function summariseEmailImportThreadsByCompany(
  userId: string,
): Promise<EmailImportThreadSummary[]> {
  const result = await getPool().query<{
    company: string;
    messages: string;
    untitled_messages: string;
    untitled_threads: string;
    untitled_without_thread_id: string;
    threads: string;
    without_thread_id: string;
  }>(
    `SELECT company,
            count(*) AS messages,
            count(*) FILTER (WHERE role IS NULL) AS untitled_messages,
            count(DISTINCT thread_id) FILTER (WHERE role IS NULL) AS untitled_threads,
            count(*) FILTER (WHERE role IS NULL AND thread_id IS NULL)
              AS untitled_without_thread_id,
            count(DISTINCT thread_id) AS threads,
            count(*) FILTER (WHERE thread_id IS NULL) AS without_thread_id
     FROM email_import_messages
     WHERE user_id = $1 AND verdict = 'application' AND company IS NOT NULL
     GROUP BY company
     ORDER BY count(*) FILTER (WHERE role IS NULL) DESC, count(*) DESC, company ASC`,
    [userId],
  );
  // pg returns bigint as a string; these are counts of a few hundred rows.
  return result.rows.map((row) => ({
    company: row.company,
    messages: Number(row.messages),
    untitledMessages: Number(row.untitled_messages),
    untitledThreads: Number(row.untitled_threads),
    untitledWithoutThreadId: Number(row.untitled_without_thread_id),
    threads: Number(row.threads),
    withoutThreadId: Number(row.without_thread_id),
  }));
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
 * EVERY `application`-VERDICT MESSAGE THIS USER HAS, ACROSS EVERY SCAN SHE
 * HAS EVER RUN -- not scoped to one scan's own `scan_id` the way
 * listEmailImportMessagesForScan is (ticket 8cbe57b).
 *
 * This is the global candidate set countPendingEmailImportDecisions needs: a
 * message classified as an application two scans ago, over a window that
 * does not overlap today's, still belongs in "how many are left to decide",
 * and `WHERE scan_id = $1` would not find it -- only `WHERE user_id = $1` can.
 *
 * Filtered to `verdict = 'application'` at the query, not left to the
 * caller's loop, because the two other verdicts (`uncertain`,
 * `not_application`) can never become a row or a status choice and reading
 * them here would only cost a bigger result set for no purpose this caller
 * has.
 */
export async function listApplicationVerdictMessagesForUser(
  userId: string,
): Promise<EmailImportMessage[]> {
  const result = await getPool().query<MessageRow>(
    `SELECT ${MESSAGE_SELECT} FROM email_import_messages
     WHERE user_id = $1 AND verdict = 'application'
     ORDER BY received_at ASC, id ASC`,
    [userId],
  );
  return result.rows.map(mapMessageRow);
}

/** One application a Gmail thread has already produced, with the company and
 * role of the row that exists on the dashboard RIGHT NOW.
 *
 * THE COMPANY AND ROLE ARE THE POINT, and their absence was a real defect
 * (adversarial review, probe E). A thread id alone is not enough to suppress
 * a candidate: a thread can legitimately carry two applications -- Gmail
 * threads by References AND by same-subject/same-sender proximity, and one
 * employer's ATS confirmations carry identical subjects, so two of Nicole's
 * eleven Affirm confirmations, or ed55128's measured Healthie prefix pair
 * applied in one week, plausibly share one. Suppressing on the id alone
 * dropped the second of such a pair with no row and no count anywhere she
 * could see it.
 *
 * Read from `applications`, not from the message that created it, because the
 * dashboard row is what the user would be shown a duplicate OF. */
export interface EmailImportThreadApplication {
  applicationId: string;
  company: string;
  /** NULL for a row with no known job title (ticket a4a782c). */
  role: string | null;
}

/**
 * WHICH APPLICATIONS EACH GMAIL THREAD HAS ALREADY PRODUCED, for this user
 * (ticket 7e57bb7, step 3).
 *
 * THIS IS THE CROSS-SCAN HALF OF THREAD GROUPING, and it cannot be derived
 * from a scan's own message rows. `listEmailImportMessagesForScan` is
 * `WHERE scan_id = $1`, and a scan only holds the messages its own listing
 * reclaimed -- so a thread whose CONFIRMATION fell out of the current 90-day
 * window, and whose later recruiter reply did not, would look to that scan
 * like a thread nothing has been created from. It would be offered again,
 * which is the exact duplicate this ticket exists to stop. One indexed query
 * over `(user_id, thread_id)` answers it for every window at once.
 *
 * A LIST PER THREAD, NOT ONE ROW. See EmailImportThreadApplication: a thread
 * can hold two genuinely distinct applications, and once it does, a third
 * message matching the SECOND of them must be suppressed too. Returning only
 * the first would make that depend on which application a message happened to
 * resemble.
 *
 * THE INNER JOIN IS THE "STILL EXISTS" TEST. A thread whose application the
 * user has DELETED (945e806, which nulls `application_id` -- see
 * markEmailImportMessagesApplicationDeleted) contributes nothing here, so
 * that thread's other messages become offerable again. Deliberate, and it
 * matches the precedent in that function's own header: only the message that
 * CREATED the deleted application is retired forever; a sibling that merely
 * stood behind it is a visible offer she can skip, not a silent merge. A
 * duplicate she can see is this project's preferred direction to be wrong in
 * (a4a782c).
 *
 * `thread_id IS NOT NULL` for the reason stated on EmailImportMessage.threadId:
 * NULL means "not asked yet", never "no thread", and is never a grouping key.
 */
export async function listEmailImportThreadApplications(
  userId: string,
): Promise<Map<string, EmailImportThreadApplication[]>> {
  const result = await getPool().query<{
    thread_id: string;
    application_id: string;
    company: string;
    role: string | null;
  }>(
    `SELECT m.thread_id, a.id::text AS application_id, a.company, a.role
     FROM email_import_messages m
     JOIN applications a ON a.id = m.application_id
     WHERE m.user_id = $1 AND m.thread_id IS NOT NULL AND m.application_id IS NOT NULL
     ORDER BY m.thread_id, m.received_at ASC, m.id ASC`,
    [userId],
  );
  const byThread = new Map<string, EmailImportThreadApplication[]>();
  for (const row of result.rows) {
    const existing = byThread.get(row.thread_id);
    const entry = { applicationId: row.application_id, company: row.company, role: row.role };
    if (existing === undefined) byThread.set(row.thread_id, [entry]);
    else existing.push(entry);
  }
  return byThread;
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
 * IT DELIBERATELY IGNORES `status_application_id` (ticket 904e7bc), and the
 * asymmetry is the point. A message that CREATED the deleted application has
 * to be marked, because without the mark it reads exactly like an unapproved
 * candidate and would be offered again. A message that merely UPDATED that
 * application's status needs no mark: `status_applied_at` is already set and
 * already excludes it from the status path forever, and the FK's
 * ON DELETE SET NULL clears the dangling reference. Marking it as well would
 * be a second spelling of one fact -- see migration 1798500000000's header.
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

export type DismissEmailImportCandidateResult =
  /** Set aside. Also the answer to dismissing an already-dismissed row: the
   * timestamp does not move, and "it is already set aside" is the thing the
   * caller wanted to be true. */
  | { outcome: "dismissed" }
  /**
   * The row exists and this account owns it, but it is not an undecided
   * candidate: a non-`application` verdict (never offered, so there is
   * nothing to defer), one already approved, or one whose application the
   * user has since deleted (already retired forever by 945e806).
   *
   * Its own variant rather than `not_found`, because the two mean opposite
   * things to a client -- "no such candidate, reload" versus "this candidate
   * is already settled, there is nothing to set aside".
   */
  | { outcome: "not_dismissable" }
  | { outcome: "not_found" };

/**
 * SETS ONE CANDIDATE ASIDE WITHOUT DECIDING IT (ticket c62e5f7) -- the whole
 * server side of Nicole's "they can be left until the user wants to decide".
 *
 * ONE STATEMENT FOR THE HAPPY PATH, and the eligibility rules are IN that
 * statement rather than checked by the caller first. A read-then-write would
 * have the usual window (a concurrent approve landing between them), and
 * every rule below is cheap enough to express in a WHERE clause:
 *
 *  - `verdict = 'application'`: only a row that can be OFFERED can be set
 *    aside. An `uncertain` row is counted, never shown with an Approve
 *    button; there is nothing about it to defer.
 *  - `application_id IS NULL`: an approved row is decided, not deferred.
 *  - `application_deleted_at IS NULL`: a row whose application she deleted is
 *    already never-offered-again (945e806). Marking it a second way would be
 *    two spellings of one fact, exactly as 1798500000000's header refuses for
 *    status updates.
 *
 * The CHECK constraint in migration 1798600000000 pins the same three facts,
 * so this WHERE clause is the gate and the constraint is the net -- a future
 * path that bypassed this function would fail at the write rather than
 * storing a state no reader can interpret.
 *
 * `COALESCE(dismissed_at, now())` RATHER THAN `AND dismissed_at IS NULL`,
 * which is the one place this deliberately differs in shape from
 * markEmailImportMessagesApplicationDeleted: both are idempotent (a second
 * call cannot move the timestamp forward), but this one still matches the
 * row, so a repeated click reports success instead of an indistinguishable
 * "no such candidate".
 *
 * Scoped by user_id in the WHERE clause for the reason getEmailImportScan
 * gives: a message row id is a uuid in a URL, and "someone else's candidate"
 * must be indistinguishable from "no such candidate".
 */
export async function dismissEmailImportCandidate(
  userId: string,
  messageRowId: string,
): Promise<DismissEmailImportCandidateResult> {
  const updated = await getPool().query(
    `UPDATE email_import_messages
     SET dismissed_at = COALESCE(dismissed_at, now()), updated_at = now()
     WHERE id = $1 AND user_id = $2
       AND verdict = 'application'
       AND application_id IS NULL
       AND application_deleted_at IS NULL`,
    [messageRowId, userId],
  );
  if ((updated.rowCount ?? 0) > 0) return { outcome: "dismissed" };

  // Only on the refusal path, and only to say WHICH refusal it is.
  const exists = await getPool().query(
    "SELECT 1 FROM email_import_messages WHERE id = $1 AND user_id = $2",
    [messageRowId, userId],
  );
  return exists.rows.length > 0 ? { outcome: "not_dismissable" } : { outcome: "not_found" };
}

export type RestoreEmailImportCandidateResult =
  /** No longer set aside. Also the answer for a row that was not set aside to
   * begin with -- the end state is what was asked for either way. */
  { outcome: "restored" } | { outcome: "not_found" };

/**
 * UN-SETS-ASIDE ONE CANDIDATE (ticket c62e5f7).
 *
 * THIS EXISTS BECAUSE THE REJECT BUTTON HAS ALWAYS BEEN A TOGGLE, not because
 * un-dismissing was asked for as a feature. `handleRejectRow` in
 * EmailToolsSection.tsx flips a row between "Skipped." and pending on
 * successive clicks, and that behaviour has its own passing test from ticket
 * 8cbe57b. Persisting the skip without persisting the un-skip would leave the
 * screen saying "pending" while the server said "set aside" -- the row would
 * then vanish from the next scan with the UI having shown her it was back in
 * play. So the toggle keeps both halves, and this is the second one.
 *
 * NO ELIGIBILITY CLAUSES, unlike dismiss above, and the asymmetry is
 * deliberate: clearing a flag can never produce a state the CHECK constraint
 * forbids, and a row that was not dismissed is already in the state this asks
 * for. The only thing that can fail is the row not existing.
 *
 * WHAT IT IS NOT: a way back to a skip she made in an earlier SESSION. A
 * dismissed row is absent from the next scan's `rows` entirely, so there is
 * no affordance anywhere that surfaces one again -- see
 * countPendingEmailImportDecisions for what that costs and the ticket for why
 * it is deliberately not solved here.
 */
export async function restoreEmailImportCandidate(
  userId: string,
  messageRowId: string,
): Promise<RestoreEmailImportCandidateResult> {
  const result = await getPool().query(
    `UPDATE email_import_messages
     SET dismissed_at = NULL, updated_at = now()
     WHERE id = $1 AND user_id = $2`,
    [messageRowId, userId],
  );
  return (result.rowCount ?? 0) > 0 ? { outcome: "restored" } : { outcome: "not_found" };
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
  // Set in the catch below, read in the finally -- see isConnectionFailure's
  // doc comment (ticket 32b0e78): a client whose query timed out must be
  // destroyed, not returned to the idle set for the next caller to inherit.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");

    // ---- THE USERS ROW FIRST, BEFORE ANY MESSAGE ROW (ticket 0539b7f) ----
    //
    // A LOCK ORDER IS A PROPERTY OF A *PAIR* OF SITES, NOT OF ONE. Everything
    // below this line was individually correct before this statement existed
    // and still is; the defect lived entirely in how it interleaved with
    // scripts/reset-user.ts, and neither file could be read on its own to see
    // it. That is the same framing lockUserData's doc comment in that script
    // carries, and it is deliberately repeated at both ends: read the two
    // together or not at all.
    //
    // THE CYCLE, measured as a real 40P01 and not reasoned about:
    //
    //   this transaction  holds the thread's email_import_messages rows (the
    //                     lock below), then INSERTs into `applications` --
    //                     and that insert's foreign-key check takes
    //                     FOR KEY SHARE on the user's `users` row.
    //   reset-user.ts     holds that same `users` row FOR UPDATE
    //                     (findExactlyOneUser), then works down to
    //                     email_import_messages in lockUserData's table loop.
    //
    // Approve holds messages and wants users; the reset holds users and wants
    // messages. Two tables, two sites, each correctly ordered on its own --
    // exactly the table-level case that auditing row-level ORDER BY cannot
    // catch (ticket f4cfe8d did that audit and found this).
    //
    // Reachable in precisely the thing Nicole does routinely: run reset-user
    // against her own account with the dev server live while she is in the
    // import UI. The consequence is a clean abort, not corruption -- the
    // reset rolling back is harmless -- but approve rolling back is a 500 on
    // her click with the candidate left unapproved, which reads to her as the
    // button not working.
    //
    // THE FIX IS TO TAKE A LOCK THIS TRANSACTION ALREADY NEEDED, EARLIER. The
    // FK check was always going to take FOR KEY SHARE on this row; acquiring
    // it here means the wait happens while this transaction holds NOTHING, so
    // the cycle loses its second edge. No new conflict class is introduced
    // anywhere -- on the path that commits, the set of locks this
    // transaction ends up holding is unchanged, only the moment one of them
    // is acquired. The refusal paths (`already_approved`, `duplicate`,
    // `not_found`) are the exception: this KEY SHARE now sits ahead of all
    // three, so a refusal that used to return immediately will instead wait
    // behind an in-flight reset. Harmless, but it is a real behavior change
    // on those paths, not "unchanged".
    //
    // FOR KEY SHARE, NOT FOR NO KEY UPDATE, and the three differences are all
    // load-bearing:
    //
    //  - The only strength that CONFLICTS with KEY SHARE is FOR UPDATE.
    //    Two sites take it on a users row: reset-user's findExactlyOneUser
    //    (scripts/reset-user.ts), explicitly, with `FOR UPDATE` -- the one
    //    site this pairs with -- and sign-in's findOrCreateUserByEmail
    //    (src/db/queries.ts), implicitly: its
    //    `INSERT ... ON CONFLICT (email) DO UPDATE` makes Postgres's
    //    ExecOnConflictUpdate take the conflicting tuple at
    //    LockTupleExclusive regardless of what the SET clause changes, so a
    //    held KEY SHARE blocks it exactly as a held FOR UPDATE would.
    //
    //    That conflict with sign-in already existed before this fix, through
    //    every FK insert's own FOR KEY SHARE on this row -- approve's
    //    included. This fix only widens approve's window from
    //    insert-time-to-commit to BEGIN-to-commit, which is milliseconds,
    //    and it cannot form a new cycle: the upsert is a single autocommit
    //    statement that holds nothing while it waits.
    //  - It does NOT self-conflict, so two approvals for one user still
    //    serialise on the THREAD rows and nowhere else. That granularity is
    //    ticket 7e57bb7's and widening it here would make every approval for
    //    an account queue behind every other for no reason.
    //  - It does NOT conflict with FOR NO KEY UPDATE, so this adds no
    //    coupling to setSelectedResumesForScoring or linkPendingResumeToUser
    //    (src/db/queries.ts, ticket f4cfe8d), which take the same row at that
    //    strength on their way to `resumes`. Their users-then-resumes order
    //    and this users-then-messages order agree on the one row every such
    //    pair shares, which is what makes "the users row first" a property of
    //    the codebase rather than of a single pair.
    //
    // A ZERO-ROW RESULT IS DELIBERATELY NOT HANDLED HERE: it means the
    // account was deleted while this waited, and the peek immediately below
    // then finds no message row and answers `not_found` -- the same 404 any
    // vanished candidate already gets. One refusal path, not two spellings of
    // one.
    await client.query("SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE", [input.userId]);

    // ---- THE LOCK, WIDENED TO THE WHOLE THREAD (review fix) ----
    //
    // `FOR UPDATE` on message A does not serialise against `FOR UPDATE` on
    // message B, so the per-row lock this used to take closed only the
    // "approve the SAME message twice" race and not the one thread grouping
    // actually has: two tabs holding two scan responses can name two DIFFERENT
    // messages of one thread (the titled one wins, so a titled message's
    // arrival changes which id is offered). Driving the real approve path
    // twice concurrently produced two applications in 15 of 15 trials.
    //
    // So the lock set is every message row of the thread. Two clients
    // approving two messages of one thread contend on the same rows and
    // serialise; the second then sees what the first committed.
    //
    // `ORDER BY id ASC` IS WHAT KEEPS IT DEADLOCK-FREE. Every client on a
    // thread takes the same rows in the same order, so no cycle can form --
    // which is also why the thread id is read WITHOUT a lock first, rather
    // than locking this row and then widening, the shape that DOES deadlock
    // (A holds row A and wants {A,B}; B holds row B and wants {A,B}).
    //
    // Reading the thread id unlocked is safe because it is immutable once set:
    // recordEmailImportVerdict only COALESCEs a NULL, and the backfill's
    // UPDATE is `AND thread_id IS NULL`. The one consequence is that a row
    // being backfilled concurrently with this read takes the NULL branch and
    // skips the guard -- which is exactly what a not-yet-backfilled row has
    // always done, and the next approval of that thread sees the filled value.
    const peeked = await client.query<{ thread_id: string | null }>(
      "SELECT thread_id FROM email_import_messages WHERE id = $1 AND user_id = $2",
      [input.messageRowId, input.userId],
    );
    if (peeked.rows.length === 0) {
      await client.query("ROLLBACK");
      return { outcome: "not_found" };
    }
    const threadId = peeked.rows[0].thread_id;

    const lockOneRow = `SELECT id::text AS id, application_id::text AS application_id,
              application_deleted_at
       FROM email_import_messages
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`;
    const lockWholeThread = `SELECT id::text AS id, application_id::text AS application_id,
              application_deleted_at
       FROM email_import_messages
       WHERE user_id = $1 AND thread_id = $2
       ORDER BY id ASC
       FOR UPDATE`;
    const locked = await client.query<{
      id: string;
      application_id: string | null;
      application_deleted_at: Date | null;
    }>(
      threadId === null ? lockOneRow : lockWholeThread,
      threadId === null ? [input.messageRowId, input.userId] : [input.userId, threadId],
    );
    const mine = locked.rows.find((row) => row.id === input.messageRowId);
    if (mine === undefined) {
      // Deleted between the peek above and this lock. Nothing to do, and not
      // an error worth a 500 -- the route maps it to the same 404 the read
      // would have produced.
      await client.query("ROLLBACK");
      return { outcome: "not_found" };
    }
    const existingApplicationId = mine.application_id;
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
    if (mine.application_deleted_at !== null) {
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

    // ---- THE THREAD GUARD (ticket 7e57bb7, step 3) ----
    //
    // ONE GMAIL THREAD CREATES ONE APPLICATION -- the durable half of that
    // promise, since `rows` is a view computed per request and a client can
    // still name a message the current response no longer offers.
    //
    // IT ASKS THE SAME QUESTION THE SCAN'S GROUPING PASS ASKS, through the
    // SAME function (sameThreadApplication), and that was the review's finding:
    // matching on the thread id ALONE refused the second of a thread's two
    // genuinely distinct candidates. Approving ed55128's Healthie prefix pair
    // answered 200 `already_tracked` naming the OTHER application, and the UI
    // renders that as success -- so one application existed where two should,
    // silently. A thread carrying two employers behaved the same way.
    //
    // So the comparison is against the SIBLING'S APPLICATION, not its message:
    // the row on her dashboard is the thing a duplicate would be a duplicate
    // of. `already_tracked` is the right answer only when it is TRUE.
    //
    // CHECKED AFTER ed55128's DEDUP, not before, because the match key is the
    // established rule and grouping is an additional input to it -- so a
    // refusal names the strongest reason that applies. Both answer
    // `duplicate`, which is honest for each: the tracker already holds this.
    //
    // A NULL thread id SKIPPED THIS ENTIRELY, above: NULL means "not asked
    // yet" and is never a grouping key -- two historical rows with no stored
    // thread id are not one conversation, for the same reason two missing
    // roles are not one role (a4a782c). Run on THIS client, inside the
    // thread-wide lock taken above, exactly as the dedup is.
    if (threadId !== null) {
      const siblings = await client.query<{
        application_id: string;
        company: string;
        role: string | null;
      }>(
        `SELECT a.id::text AS application_id, a.company, a.role
         FROM email_import_messages m
         JOIN applications a ON a.id = m.application_id
         WHERE m.user_id = $1 AND m.thread_id = $2 AND m.id <> $3
         ORDER BY m.received_at ASC, m.id ASC`,
        [input.userId, threadId, input.messageRowId],
      );
      const sameThread = siblings.rows.find((sibling) =>
        sameThreadApplication(sibling.company, sibling.role, input.company, input.role),
      );
      if (sameThread !== undefined) {
        await client.query("ROLLBACK");
        return { outcome: "duplicate", applicationId: sameThread.application_id };
      }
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

    // `dismissed_at = NULL` IN THIS SAME STATEMENT (ticket c62e5f7), not in a
    // second one, and not left alone.
    //
    // A skipped row keeps its Approve button -- skipping is deferral, so
    // changing her mind is the behaviour, not an edge case -- so "approve a
    // dismissed candidate" is an ordinary path and it has to end with exactly
    // one true statement about the row. Her approval IS the decision the
    // dismissal was deferring, so the dismissal goes.
    //
    // ONE STATEMENT because `dismissed_check` is evaluated at the end of each
    // STATEMENT, not of the transaction, and it forbids a row that both
    // records a dismissal and points at an application. Setting the id here
    // and clearing the flag a statement later would fail the check in
    // between -- the identical trap migration 1798300000000's
    // markEmailImportMessagesApplicationDeleted documents from the other
    // side, where the measurement was a real constraint violation.
    await client.query(
      `UPDATE email_import_messages
       SET application_id = $2, dismissed_at = NULL, updated_at = now()
       WHERE id = $1 AND application_id IS NULL`,
      [input.messageRowId, application.id],
    );

    await client.query("COMMIT");
    return { outcome: "created", application, status: input.status };
  } catch (err) {
    // See src/applications/delete.ts's deleteApplication for the full
    // reasoning (ticket 32b0e78) and isConnectionFailure's doc comment for
    // the rule: decide from the ORIGINAL error first; skip ROLLBACK when it
    // is already a connection failure, otherwise let a ROLLBACK that fails
    // with one decide instead. A failed ROLLBACK must not mask the original
    // error as the one THROWN, which is why it is still `err` below.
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

export type ApplyEmailImportStatusUpdateResult =
  | {
      outcome: "applied";
      applicationId: string;
      company: string;
      role: string | null;
      status: ApplicationStatus;
    }
  /** This email has already moved a status. Idempotent, not an error: a
   * second scan step, or a click that raced one, gets the same answer and
   * writes nothing. `applicationId` is null when the application it moved has
   * since been deleted. */
  | { outcome: "already_applied"; applicationId: string | null }
  /** The change this email implies is not a legal move from where the
   * application already is -- see isLegalEmailStatusTransition. */
  | { outcome: "illegal_transition"; currentStatus: ApplicationStatus | null }
  /** The named application is not one this email could be about. Only
   * reachable from the pick endpoint (the scan path picks from the set
   * itself), and the reason that endpoint cannot be used to set an arbitrary
   * application to an arbitrary status. */
  | { outcome: "not_a_candidate" }
  /** The message row or the application was gone by the time the locks were
   * taken. */
  | { outcome: "not_found" }
  /** The message is not eligible for the status path at all: not an
   * `application` verdict, no company, or it already CREATED an application
   * (Nicole's ownership rule -- no email is ever eligible for both). */
  | { outcome: "not_eligible" };

export interface ApplyEmailImportStatusUpdateInput {
  userId: string;
  /** The email_import_messages row id. */
  messageRowId: string;
  /** The application to move. From the scan's own one-candidate decision, or
   * from the user's pick among several. */
  applicationId: string;
  /** A FIXED CODE, never email content. See the route. */
  rawNote: string;
}

/**
 * APPLY ONE EMAIL'S STATUS CHANGE TO ONE EXISTING APPLICATION, AS ONE
 * TRANSACTION (ticket 904e7bc) -- the only writer of a status change from
 * email, shared by the scan's automatic path and the user's hand-picked one.
 *
 * ONE FUNCTION FOR BOTH, deliberately. The auto path and the pick path differ
 * only in WHO chose the application; every rule about whether the change may
 * happen at all is identical, and a second implementation of it would be the
 * place the two silently diverge. So the pick endpoint cannot set an
 * application to a status the scan would have refused -- it goes through this.
 *
 * -----------------------------------------------------------------------
 * THE LOCK ORDER IS APPLICATION FIRST, MESSAGE SECOND, AND THAT IS NOT
 * ARBITRARY
 * -----------------------------------------------------------------------
 *
 * src/applications/delete.ts locks `applications FOR UPDATE` and then updates
 * `email_import_messages` (markEmailImportMessagesApplicationDeleted). Taking
 * the two in the opposite order here would give two concurrent transactions a
 * genuine deadlock cycle -- one user pressing "Update from email" while a
 * delete of the same application is in flight is enough. Postgres would detect
 * it and abort one, which is survivable but is a 500 for something that has a
 * free fix: acquire them in the same order everywhere.
 *
 * approveEmailImportCandidate locks the message row and then INSERTS an
 * application, which takes no lock on any existing application row, so it
 * cannot participate in such a cycle either way.
 *
 * -----------------------------------------------------------------------
 * EVERY DECISION IS RE-MADE UNDER THE LOCKS
 * -----------------------------------------------------------------------
 *
 * The caller has already decided (decideEmailStatus, on an unlocked read) --
 * and that decision is advisory. Between it and this transaction the
 * application can have been deleted, its status can have moved, another scan
 * step can have applied this very email, or the user can have created a new
 * application that makes the match ambiguous. So the candidate set and the
 * transition are computed AGAIN here, on this transaction's own client so
 * they read the snapshot the locks are holding -- the same discipline, and
 * the same reason, as approve-one re-running dedup inside its own
 * transaction rather than trusting the scan response that produced the click.
 *
 * `WHERE status_applied_at IS NULL` on the final UPDATE is the last line of
 * that defence, and it is what makes "one email, one status event" true rather
 * than merely likely.
 */
export async function applyEmailImportStatusUpdate(
  input: ApplyEmailImportStatusUpdateInput,
): Promise<ApplyEmailImportStatusUpdateResult> {
  const client = await getPool().connect();
  // See isConnectionFailure's doc comment (ticket 32b0e78): a client whose
  // query timed out must be destroyed, not returned to the idle set.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");

    // 1. The application, first -- see the lock-order note above. Scoped by
    //    user_id in the WHERE clause, so an id belonging to another account
    //    simply does not exist here.
    const application = await client.query<{
      id: string;
      company: string;
      role: string | null;
    }>(
      `SELECT id::text AS id, company, role
       FROM applications
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [input.applicationId, input.userId],
    );
    if (application.rows.length === 0) {
      await client.query("ROLLBACK");
      return { outcome: "not_found" };
    }

    // 2. The message row.
    const locked = await client.query<MessageRow>(
      `SELECT ${MESSAGE_SELECT} FROM email_import_messages
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [input.messageRowId, input.userId],
    );
    if (locked.rows.length === 0) {
      await client.query("ROLLBACK");
      return { outcome: "not_found" };
    }
    const message = mapMessageRow(locked.rows[0]);

    if (message.statusAppliedAt !== null) {
      await client.query("ROLLBACK");
      return { outcome: "already_applied", applicationId: message.statusApplicationId };
    }
    if (!isStatusEligibleMessage(message)) {
      await client.query("ROLLBACK");
      return { outcome: "not_eligible" };
    }

    // 3. The candidate set and the transition, re-derived on this client.
    const applications = await listApplicationsWithCurrentStatus(input.userId, client);
    const { candidates } = statusCandidatesFor(message, applications);
    const picked = candidates.find((row) => row.application.id === input.applicationId);
    if (picked === undefined) {
      await client.query("ROLLBACK");
      return { outcome: "not_a_candidate" };
    }

    const status = statusForStoredCategory(message.category);
    if (!isLegalEmailStatusTransition(picked.currentStatus, status)) {
      await client.query("ROLLBACK");
      return { outcome: "illegal_transition", currentStatus: picked.currentStatus };
    }

    // 4. The status event itself -- source 'email', exactly as every other
    //    email-born status event in this codebase.
    //
    //    `detected_at` is GREATEST(now(), the newest existing event), the
    //    same expression markApplicationNotInterested uses and for the same
    //    reason: "current status" is defined as the event with the newest
    //    detected_at, so an event stamped at or before an existing one would
    //    be written and have no effect at all. (Reachable here: a status
    //    event written by a test fixture, a script, or an import with an
    //    explicit detectedAt can legitimately sit in the future.)
    const source: StatusEventSource = "email";
    await client.query(
      `INSERT INTO status_events (application_id, status, source, raw_note, detected_at)
       VALUES (
         $1, $2, $3, $4,
         GREATEST(now(), (SELECT max(detected_at) FROM status_events WHERE application_id = $1))
       )`,
      [input.applicationId, status, source, input.rawNote],
    );

    await client.query(
      `UPDATE email_import_messages
       SET status_application_id = $2, status_applied_at = now(), updated_at = now()
       WHERE id = $1 AND status_applied_at IS NULL`,
      [input.messageRowId, input.applicationId],
    );

    await client.query("COMMIT");
    return {
      outcome: "applied",
      applicationId: input.applicationId,
      company: application.rows[0].company,
      role: application.rows[0].role,
      status,
    };
  } catch (err) {
    // See src/applications/delete.ts's deleteApplication for the full
    // reasoning (ticket 32b0e78) and isConnectionFailure's doc comment for
    // the rule: decide from the ORIGINAL error first; skip ROLLBACK when it
    // is already a connection failure, otherwise let a ROLLBACK that fails
    // with one decide instead. Same posture as approveEmailImportCandidate
    // above either way: a failed ROLLBACK must not mask the original error
    // as the one THROWN.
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
