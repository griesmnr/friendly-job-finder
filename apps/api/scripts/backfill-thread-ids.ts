// --------------------------------------------------------------------------
// Operator tool: puts Gmail's thread id onto email-import messages that were
// examined before migration 1798400000000 existed, and reports the per-
// employer thread arithmetic that ticket 7e57bb7's step 3 is gated on.
//
//   tsx scripts/backfill-thread-ids.ts <email>             # DRY RUN: fetches, writes nothing
//   tsx scripts/backfill-thread-ids.ts <email> --confirm   # really write thread ids
//   tsx scripts/backfill-thread-ids.ts <email> --report    # read-only: no Gmail call at all
//   tsx scripts/backfill-thread-ids.ts <email> --limit=50  # bound one run (default 1000)
//
// No HTTP endpoint, no scheduling, never imported by the app. Run by hand,
// against whatever Postgres the POSTGRES_* env vars point at (src/db/config.ts),
// same as migrate.ts, import-tracker.ts and reset-user.ts.
//
// --------------------------------------------------------------------------
// WHAT IT COSTS: GMAIL CALLS, AND ZERO ANTHROPIC CALLS
// --------------------------------------------------------------------------
//
// One `users.messages.get` per message with no stored thread id -- free, paced
// by the Gmail client's own rate limiter -- and NOT ONE CLASSIFICATION, because
// nothing about a stored verdict changes. That is the entire reason this is a
// backfill and not "run the scan again": a re-scan recognises every examined
// id in claimExaminedMessages and drops it before a fetch, which is what makes
// a re-scan free and also what makes it unable to learn anything new.
//
// src/email/import/thread-backfill.ts is where that property is enforced and
// tested (test/email-thread-backfill.test.ts asserts the classifier is called
// zero times). This file additionally hands it the DISABLED classifier, so
// even a future edit that added a call from inside the backfill would make no
// API call when invoked from here.
//
// --------------------------------------------------------------------------
// SAFETY SHAPE, mirroring reset-user.ts
// --------------------------------------------------------------------------
//
//  - DRY RUN IS THE DEFAULT. Without the exact flag --confirm, the run fetches
//    from Gmail and writes nothing, and says what it would have written. Any
//    unrecognised flag is a usage error rather than a silent dry run, so a typo
//    such as --confrim is reported instead of looking like a run that did
//    nothing.
//  - The email must match a users.email value EXACTLY, for the reasons
//    reset-user.ts's header gives at length. One match or nothing.
//  - The only column any write here can touch is `thread_id`
//    (setEmailImportMessageThreadId), and only where it is currently NULL. No
//    verdict, no company, no role, no application link is reachable, so this
//    cannot alter a row the user has already approved. It creates and deletes
//    nothing.
//  - --report and --confirm are mutually exclusive. The intended sequence is
//    three separate commands -- dry run, --confirm, --report -- so that the
//    measurement is read from a deliberate second look at the database rather
//    than from the output of the process that just wrote it.
//
// --------------------------------------------------------------------------
// WHAT THE REPORT IS FOR, AND HOW TO READ IT
// --------------------------------------------------------------------------
//
// Nicole applied to three Google roles; her import produced eight rows, seven
// of them untitled. a4a782c established that a missing role never matches
// another missing role (the alternative being a silent merge, which ed55128
// measured as catastrophic on this data), so several messages of ONE recruiter
// conversation each become a separate untitled application. The proposed fix is
// to group messages that share a Gmail thread.
//
// THAT FIX IS ONLY WORTH BUILDING IF THOSE MESSAGES ACTUALLY SHARE A THREAD,
// and nothing could answer that until this column existed. --report answers it
// per employer:
//
//   untitled=7 threads=1  -> one conversation seen seven times. Grouping fixes it.
//   untitled=7 threads=7  -> seven separate conversations. Grouping fixes NOTHING.
//
// A company whose `no-thread` count is not yet 0 has not been fully backfilled,
// and its thread count is a floor rather than an answer -- count(DISTINCT) does
// not count NULLs, and two NULLs are not the same thread.
//
// PRINTS NO MAIL CONTENT. Company names (already stored as application fields),
// opaque Gmail ids and counts, and nothing else -- no subject, no body, no
// sender. See the email-import migration header on what this feature
// deliberately never stores in the first place.
// --------------------------------------------------------------------------

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { closePool, getPool } from "../src/db/client.js";
import { disabledEmailApplicationClassifier } from "../src/email/classifier.js";
import {
  type EmailImportThreadSummary,
  type ThreadIdBackfillResult,
  backfillThreadIds,
  summariseEmailImportThreadsByCompany,
} from "../src/email/import/thread-backfill.js";
import { readGoogleOAuthConfig } from "../src/integrations/google/config.js";
import {
  createGmailClient,
  googleAccessTokenAuthorizer,
} from "../src/integrations/google/gmail/client.js";

export const USAGE =
  "Usage: tsx scripts/backfill-thread-ids.ts <email> [--confirm | --report] [--limit=N]";

/** How many messages one run fetches when --limit is not given. Comfortably
 * above the 396 messages Nicole's first real scan examined, so the default is
 * "all of them" for the mailbox this was written for, while still being a
 * bound rather than an unbounded walk. */
export const DEFAULT_LIMIT = 1000;

/** A problem with how the script was invoked or what it was pointed at.
 * Nothing was changed. */
export class BackfillThreadIdsError extends Error {}

export interface BackfillThreadIdsArgs {
  email: string;
  confirm: boolean;
  report: boolean;
  limit: number;
}

/**
 * Parses argv (process.argv.slice(2)). Exactly one positional email; the
 * flags are --confirm, --report and --limit=N. A bare "--" (which `pnpm run`
 * forwards) is ignored.
 */
export function parseBackfillThreadIdsArgs(argv: readonly string[]): BackfillThreadIdsArgs {
  let confirm = false;
  let report = false;
  let limit = DEFAULT_LIMIT;
  const positionals: string[] = [];
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg === "--confirm") {
      confirm = true;
    } else if (arg === "--report") {
      report = true;
    } else if (arg.startsWith("--limit=")) {
      const raw = arg.slice("--limit=".length);
      // Integer, positive, and parsed strictly: Number("50x") is NaN but
      // parseInt("50x") is 50, and a limit that silently became something
      // else is the sort of thing an operator discovers afterwards.
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new BackfillThreadIdsError(
          `--limit must be a positive whole number, got ${JSON.stringify(raw)}. ${USAGE}`,
        );
      }
      limit = parsed;
    } else if (arg.startsWith("-")) {
      throw new BackfillThreadIdsError(
        `Unknown option "${arg}". The options are --confirm, --report and --limit=N. ${USAGE}`,
      );
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length === 0) {
    throw new BackfillThreadIdsError(`An email address is required. ${USAGE}`);
  }
  if (positionals.length > 1) {
    throw new BackfillThreadIdsError(
      `Expected exactly one email address, got ${positionals.length}. ${USAGE}`,
    );
  }
  if (positionals[0].trim() === "") {
    throw new BackfillThreadIdsError(`The email address must not be empty. ${USAGE}`);
  }
  if (confirm && report) {
    throw new BackfillThreadIdsError(
      `--confirm and --report cannot be combined: one writes thread ids and the other only reads them. Run the backfill first, then re-run with --report. ${USAGE}`,
    );
  }
  return { email: positionals[0], confirm, report, limit };
}

/** The one user whose email is EXACTLY this, or an error. Same exact-match
 * rule and the same reasoning as reset-user.ts's lookup. */
export async function findUserByExactEmail(
  pool: Pool,
  email: string,
): Promise<{ id: string; email: string }> {
  const result = await pool.query<{ id: string; email: string }>(
    "SELECT id::text AS id, email FROM users WHERE email = $1",
    [email],
  );
  if (result.rows.length === 1) return result.rows[0];
  if (result.rows.length > 1) {
    throw new BackfillThreadIdsError(
      `${result.rows.length} users have that email, which users.email being UNIQUE is supposed to make impossible. Refusing to touch any of them. Nothing was changed.`,
    );
  }
  throw new BackfillThreadIdsError(
    `No user has the email ${JSON.stringify(email)} (exact match; the app stores emails trimmed and lowercased). Nothing was changed.`,
  );
}

export function formatBackfillResult(result: ThreadIdBackfillResult): string {
  const lines = [
    result.dryRun
      ? "DRY RUN: Gmail was read, nothing was written."
      : "Thread ids written (thread_id only; no other column is reachable from this script).",
    `  messages with no thread id  ${result.considered}`,
    `  fetched from Gmail          ${result.fetched}`,
    result.dryRun
      ? `  would be written           ${result.wouldUpdate}`
      : `  written                    ${result.updated}`,
  ];
  if (!result.dryRun && result.wouldUpdate > 0) {
    lines.push(
      `  fetched but not written    ${result.wouldUpdate}  (a concurrent scan filled it, or the row is gone)`,
    );
  }
  if (result.failures.length > 0) {
    lines.push(
      `  Gmail would not answer for ${result.failures.length} message(s) -- counted, not fatal:`,
    );
    // Opaque ids and error CLASS names only. Never err.message: a Gmail error
    // message is composed from a whitelist for exactly this reason.
    for (const failure of result.failures.slice(0, 20)) {
      lines.push(`    ${failure.gmailMessageId}  ${failure.errorName}`);
    }
    if (result.failures.length > 20) {
      lines.push(`    ... and ${result.failures.length - 20} more`);
    }
  }
  if (result.dryRun) {
    lines.push("Re-run with --confirm to store the thread ids above.");
  } else if (result.considered > 0) {
    lines.push("Re-run with --report to read the per-employer thread arithmetic.");
  }
  return lines.join("\n");
}

export function formatThreadReport(summaries: readonly EmailImportThreadSummary[]): string {
  if (summaries.length === 0) {
    return "No `application` verdicts with a company for this user, so there is nothing to group.";
  }
  const header = `  ${"company".padEnd(32)} ${"msgs".padStart(5)} ${"untitled".padStart(9)} ${"threads".padStart(8)} ${"no-thread".padStart(10)}`;
  const rows = summaries.map(
    (s) =>
      `  ${s.company.slice(0, 32).padEnd(32)} ${String(s.messages).padStart(5)} ${String(s.untitledMessages).padStart(9)} ${String(s.untitledThreads).padStart(8)} ${String(s.untitledWithoutThreadId).padStart(10)}`,
  );
  const unbackfilled = summaries.filter((s) => s.untitledWithoutThreadId > 0).length;
  return [
    "Per-employer thread arithmetic over `application` verdicts.",
    "`untitled` counts messages with no job title; `threads` counts DISTINCT KNOWN threads",
    "among those; `no-thread` counts the untitled ones not yet backfilled.",
    "",
    header,
    ...rows,
    "",
    unbackfilled > 0
      ? `WARNING: ${unbackfilled} employer(s) still have untitled messages with no thread id, so their thread counts are a FLOOR, not an answer. Run the backfill with --confirm first.`
      : "Every untitled message has a thread id, so the thread counts above are complete.",
    "Read it as: untitled=7 threads=1 means one conversation seen seven times (grouping would fix it);",
    "untitled=7 threads=7 means seven separate conversations (grouping would fix nothing).",
  ].join("\n");
}

/** Same reasoning, and the same two-tier answer, as reset-user.ts's
 * isEntryPoint -- see its comment for why argv[1] cannot decide this alone. */
export function isEntryPoint(
  importMetaMain: unknown,
  argv1: string | undefined,
  modulePath: string,
): boolean {
  if (typeof importMetaMain === "boolean") return importMetaMain;
  if (argv1 === undefined) return false;
  let invoked: string;
  try {
    invoked = realpathSync(argv1);
  } catch {
    throw new BackfillThreadIdsError(
      `Could not tell whether backfill-thread-ids is being run as a script: this Node (${process.version}) does not set import.meta.main, and ${JSON.stringify(argv1)} is not an existing file to compare with. Nothing was changed.`,
    );
  }
  return invoked === realpathSync(modulePath);
}

let runAsCli = false;
try {
  runAsCli = isEntryPoint(import.meta.main, process.argv[1], fileURLToPath(import.meta.url));
} catch (err) {
  console.error(err instanceof BackfillThreadIdsError ? err.message : err);
  process.exitCode = 1;
}
if (runAsCli) {
  try {
    const args = parseBackfillThreadIdsArgs(process.argv.slice(2));
    const user = await findUserByExactEmail(getPool(), args.email);
    console.log(`User: ${user.email} (id ${user.id})`);

    if (args.report) {
      console.log(formatThreadReport(await summariseEmailImportThreadsByCompany(user.id)));
    } else {
      const result = await backfillThreadIds(
        {
          // Built exactly as app.ts's defaultGmailClientForUser builds it --
          // three lines rather than importing app.ts, which would drag the
          // whole Fastify application into an operator script.
          gmailClientForUser: (userId: string) =>
            createGmailClient({
              authorizer: googleAccessTokenAuthorizer({
                userId,
                config: readGoogleOAuthConfig(),
              }),
            }),
          // THE DISABLED CLASSIFIER, deliberately: this run must make no
          // Anthropic call, and handing it one that cannot make a call is a
          // second net under the backfill's own guarantee.
          classifier: disabledEmailApplicationClassifier,
        },
        { userId: user.id, limit: args.limit, dryRun: !args.confirm },
      );
      console.log(formatBackfillResult(result));
    }
  } catch (err) {
    console.error(err instanceof BackfillThreadIdsError ? err.message : err);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
