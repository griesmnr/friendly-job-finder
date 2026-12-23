import { GmailError } from "../../integrations/google/gmail/client.js";
import type { EmailImportScanDeps } from "./scan.js";
import {
  listEmailImportMessagesWithoutThreadId,
  setEmailImportMessageThreadId,
  summariseEmailImportThreadsByCompany,
} from "./store.js";

/**
 * THE THREAD-ID BACKFILL (ticket 7e57bb7, step 2 of three): puts Gmail's
 * thread id onto messages that were examined before migration 1798400000000
 * existed.
 *
 * -----------------------------------------------------------------------
 * WHY THIS IS A SEPARATE THING FROM A SCAN, AND WHAT IT COSTS
 * -----------------------------------------------------------------------
 *
 * Nicole's 396 already-examined messages have no thread id, and the only
 * place a thread id comes from is `users.messages.get`. So filling them in
 * means re-FETCHING those messages from Gmail -- which is a free API call --
 * and it means re-CLASSIFYING exactly none of them, because nothing about
 * the verdict changes and the verdict is the part that cost money.
 *
 * That asymmetry is the whole design. A scan step fetches and classifies; a
 * backfill fetches and writes one column. Running the scan again would NOT do
 * this job -- claimExaminedMessages recognises every one of those Gmail ids
 * and drops them from the work queue before a fetch happens, which is
 * precisely the mechanism that makes a re-scan free, and precisely why a
 * re-scan can never learn anything new about an examined message.
 *
 * -----------------------------------------------------------------------
 * IT MAKES NO ANTHROPIC CALL. STRUCTURALLY, AND IT IS TESTED.
 * -----------------------------------------------------------------------
 *
 * There is no classification in this file and there must never be one. The
 * deps bundle it takes is the SCAN's own (`EmailImportScanDeps`), classifier
 * included, and carrying a dependency it is forbidden to use is deliberate
 * rather than sloppy: it is what lets test/email-thread-backfill.test.ts hand
 * in a spy and assert `classify` was called ZERO times, which is a stronger
 * statement than "we did not write a call" and the only form of that
 * statement a future editor cannot quietly break. A mutation adding one call
 * fails that test immediately.
 *
 * It is also why the two store functions below are the only writes reachable
 * from here, and why `setEmailImportMessageThreadId` can write no column but
 * `thread_id`. This runs against a real person's already-approved import; the
 * strongest safety property available is that nothing it can do touches a row
 * the user has acted on.
 *
 * -----------------------------------------------------------------------
 * DRY RUN IS THE CALLER'S DEFAULT, NOT THIS FUNCTION'S
 * -----------------------------------------------------------------------
 *
 * `dryRun` is a required field, with no default here, so no caller can get it
 * by accident in either direction. scripts/backfill-thread-ids.ts is the only
 * caller in the repo and defaults it to TRUE -- see its header.
 *
 * A dry run still FETCHES, because the thing an operator needs to know before
 * committing is whether Gmail actually answers for these ids, and the fetch is
 * the free half. It simply does not write.
 */

/**
 * The scan's dependency bundle, verbatim -- including the classifier this
 * function must never call. See the header on why that is the signature.
 */
export type ThreadIdBackfillDeps = EmailImportScanDeps;

export interface ThreadIdBackfillInput {
  userId: string;
  /** How many messages this run will fetch. Bounded so an operator can take
   * a small bite first and see what it does. */
  limit: number;
  /** When true, fetch and report but write nothing. */
  dryRun: boolean;
}

/**
 * One message Gmail would not hand back. `errorName` is the ERROR CLASS NAME
 * and never `err.message`: a Gmail error message is composed from a whitelist
 * by describeGmailFailure precisely because the server's free text could
 * carry anything, and an operator terminal is not the place to find out.
 */
export interface ThreadIdBackfillFailure {
  /** Gmail's opaque id. Not content -- safe to print. */
  gmailMessageId: string;
  errorName: string;
}

export interface ThreadIdBackfillResult {
  userId: string;
  dryRun: boolean;
  /** Rows with no stored thread id this run picked up, at most `limit`. */
  considered: number;
  /** Messages Gmail answered for. */
  fetched: number;
  /** Rows whose `thread_id` this run wrote. Always 0 on a dry run. */
  updated: number;
  /**
   * Fetched, but the UPDATE matched no row -- the row gained a thread id from
   * a concurrent scan, or was removed, between the SELECT and the write.
   * Reported rather than folded into `updated` so the arithmetic adds up and
   * a surprising number is visible instead of silent. On a dry run this is
   * the count that WOULD have been written, which is why it is named for the
   * outcome and not for the intent.
   */
  wouldUpdate: number;
  failures: ThreadIdBackfillFailure[];
}

/**
 * Fetches up to `limit` of this user's thread-id-less messages and stores the
 * thread id Gmail reports for each.
 *
 * ONE BAD MESSAGE DOES NOT STOP THE RUN. A message deleted from the mailbox
 * after it was examined 404s forever (scan.ts's phase-3 comment names the
 * same case), and letting that abort the backfill would mean one dead message
 * permanently withholds the thread ids of the other 395. So a GmailError is
 * counted against its message and the loop continues; everything else --
 * a revoked grant (GoogleReauthRequiredError), a missing OAuth client, a
 * database failure -- is a RUN-level problem that will apply identically to
 * every remaining message, and is rethrown rather than counted 395 times.
 *
 * Writes are per message and not one transaction, deliberately: each is an
 * independent, idempotent, fill-only UPDATE, so an interrupted run keeps
 * every id it already stored and a re-run does exactly the remainder.
 */
export async function backfillThreadIds(
  deps: ThreadIdBackfillDeps,
  input: ThreadIdBackfillInput,
): Promise<ThreadIdBackfillResult> {
  const pending = await listEmailImportMessagesWithoutThreadId(input.userId, input.limit);
  const gmail = deps.gmailClientForUser(input.userId);

  const result: ThreadIdBackfillResult = {
    userId: input.userId,
    dryRun: input.dryRun,
    considered: pending.length,
    fetched: 0,
    updated: 0,
    wouldUpdate: 0,
    failures: [],
  };

  for (const row of pending) {
    let threadId: string;
    try {
      threadId = (await gmail.getMessage(row.gmailMessageId)).threadId;
    } catch (err) {
      if (err instanceof GmailError) {
        result.failures.push({
          gmailMessageId: row.gmailMessageId,
          errorName: err.name === "" ? "GmailError" : err.name,
        });
        continue;
      }
      throw err;
    }
    result.fetched += 1;

    if (input.dryRun) {
      result.wouldUpdate += 1;
      continue;
    }
    if (await setEmailImportMessageThreadId(input.userId, row.id, threadId)) {
      result.updated += 1;
    } else {
      result.wouldUpdate += 1;
    }
  }

  return result;
}

/**
 * THE QUESTION STEP 3 IS GATED ON, as a read.
 *
 * Re-exported through this module rather than imported from ./store.js by
 * the script, so that the one thing an operator runs after a backfill sits
 * next to the backfill. It makes no Gmail call and no Anthropic call -- it is
 * one SELECT over rows this process already has.
 *
 * See EmailImportThreadSummary for how to read the numbers, and in particular
 * for why `untitledThreads: 0` means "nothing backfilled yet" rather than
 * "they share a thread".
 */
export { summariseEmailImportThreadsByCompany };
export type { EmailImportThreadSummary } from "./store.js";
