import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMIT, parseBackfillThreadIdsArgs } from "../scripts/backfill-thread-ids.js";
import { closePool, getPool } from "../src/db/client.js";
import { createUser } from "../src/db/queries.js";
import type {
  ClassifiableEmail,
  EmailApplicationClassifier,
  EmailClassifierOutcome,
} from "../src/email/classifier.js";
import { setEmailImportMessageThreadId } from "../src/email/import/store.js";
import {
  type ThreadIdBackfillDeps,
  backfillThreadIds,
  summariseEmailImportThreadsByCompany,
} from "../src/email/import/thread-backfill.js";
import {
  GmailApiError,
  type GmailClient,
  type GmailMessageIdPage,
} from "../src/integrations/google/gmail/client.js";
import type { GmailMessage } from "../src/integrations/google/gmail/message.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket 7e57bb7, step 2: the thread-id backfill and the per-employer thread
// report whose numbers step 3 is gated on.
//
// Runs against a REAL Postgres, like test/email-import.test.ts and for the
// same reason: the claims here are about which COLUMN a statement can write
// and about what SQL's count(DISTINCT) does with NULL, and a fake repository
// would prove neither.
//
// THE CENTRAL CLAIM THIS FILE EXISTS TO PROVE is that the backfill makes NO
// ANTHROPIC CALL. It is handed the scan's own deps bundle -- classifier
// included -- precisely so that can be asserted as a call COUNT of zero
// rather than as "we did not write a call". Adding one classify() call
// anywhere in backfillThreadIds fails the first test below.
//
// NOTHING HERE TALKS TO GMAIL EITHER. The Gmail client is a double; there is
// no code path from this file to a socket.
// --------------------------------------------------------------------------

const pool = getPool();

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "email_import_scans",
    "email_import_messages",
  ]);
});

afterAll(async () => {
  await closePool();
});

const NOW = new Date("2026-12-20T12:00:00.000Z");

function daysBefore(days: number): Date {
  return new Date(NOW.getTime() - days * 86_400_000);
}

/**
 * A classifier that FAILS IF CALLED, and counts the attempt either way.
 *
 * Both halves matter. The count is what the no-Anthropic-calls assertion
 * reads; the throw is what makes a mutation visible even in a test that
 * forgot to assert the count, because a backfill that classifies would then
 * fail outright rather than quietly pass.
 */
function forbiddenClassifier(): { classifier: EmailApplicationClassifier; calls: number } {
  const spy = {
    calls: 0,
    classifier: null as never as EmailApplicationClassifier,
  };
  spy.classifier = {
    async classify(_email: ClassifiableEmail): Promise<EmailClassifierOutcome> {
      spy.calls += 1;
      throw new Error(
        "the thread-id backfill called the classifier -- it must make no Anthropic call at all",
      );
    },
  };
  return spy;
}

interface FakeMailbox {
  client: GmailClient;
  /** Ids passed to getMessage, in order. */
  fetched: string[];
}

/**
 * A mailbox that knows a thread id per message id, and can be told to fail
 * for specific ones.
 *
 * `listMessageIds` throws rather than returning an empty page: the backfill
 * must never list anything (it works from rows it already has), and a double
 * that answered the call would let a regression that started listing pass.
 */
function fakeMailbox(
  threads: Readonly<Record<string, string>>,
  options: { failFor?: Readonly<Record<string, Error>> } = {},
): FakeMailbox {
  const box: FakeMailbox = { client: null as never, fetched: [] };
  box.client = {
    async listMessageIds(): Promise<GmailMessageIdPage> {
      throw new Error("the thread-id backfill listed the mailbox; it must only getMessage");
    },
    async getMessage(messageId: string): Promise<GmailMessage> {
      box.fetched.push(messageId);
      const failure = options.failFor?.[messageId];
      if (failure !== undefined) throw failure;
      const threadId = threads[messageId];
      if (threadId === undefined) throw new Error(`fake mailbox has no message ${messageId}`);
      return {
        id: messageId,
        threadId,
        sender: "careers@acme.example",
        subject: `subject of ${messageId}`,
        receivedAt: daysBefore(3),
        bodyText: `body of ${messageId}`,
      };
    },
  };
  return box;
}

function deps(mailbox: FakeMailbox, classifier: EmailApplicationClassifier): ThreadIdBackfillDeps {
  return { gmailClientForUser: () => mailbox.client, classifier };
}

async function seedUser(): Promise<string> {
  const user = await createUser(`backfill-${Math.random().toString(36).slice(2)}@example.com`);
  return user.id;
}

async function seedScan(userId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO email_import_scans (user_id, window_start, window_end, lookback_days)
     VALUES ($1, $2, $3, 90) RETURNING id::text AS id`,
    [userId, daysBefore(90), NOW],
  );
  return result.rows[0].id;
}

interface SeedMessage {
  gmailMessageId: string;
  company?: string | null;
  /** NULL is an a4a782c untitled row -- the shape this whole ticket is about. */
  role?: string | null;
  verdict?: "application" | "uncertain" | "not_application";
  threadId?: string | null;
  daysAgo?: number;
}

/** Inserts an already-examined message row the way the pre-1798400000000
 * database holds them: a paid-for verdict and no thread id. */
async function seedMessage(userId: string, scanId: string, message: SeedMessage): Promise<string> {
  const verdict = message.verdict ?? "application";
  const result = await pool.query<{ id: string }>(
    `INSERT INTO email_import_messages
       (user_id, scan_id, gmail_message_id, thread_id, verdict, uncertain_reason, category,
        application_confidence, company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id::text AS id`,
    [
      userId,
      scanId,
      message.gmailMessageId,
      message.threadId ?? null,
      verdict,
      verdict === "uncertain" ? "no_role" : null,
      verdict === "not_application" ? "job_board_digest" : "application_confirmation",
      verdict === "not_application" ? 5 : 100,
      message.company === undefined ? "Google" : message.company,
      message.role === undefined ? null : message.role,
      "careers@google.example",
      "google.example",
      daysBefore(message.daysAgo ?? 5),
    ],
  );
  return result.rows[0].id;
}

async function storedThreadIds(userId: string): Promise<Record<string, string | null>> {
  const result = await pool.query<{ gmail_message_id: string; thread_id: string | null }>(
    "SELECT gmail_message_id, thread_id FROM email_import_messages WHERE user_id = $1",
    [userId],
  );
  return Object.fromEntries(result.rows.map((row) => [row.gmail_message_id, row.thread_id]));
}

describe("the thread-id backfill makes no Anthropic call", () => {
  /**
   * THE ACCEPTANCE CRITERION, as a call count. Seven untitled messages --
   * Nicole's exact Google shape -- all re-fetched, all written, and the
   * classifier untouched.
   */
  it("fetches and writes every thread id while calling classify() ZERO times", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const ids = ["g-1", "g-2", "g-3", "g-4", "g-5", "g-6", "g-7"];
    for (const id of ids) await seedMessage(userId, scanId, { gmailMessageId: id });

    const classifier = forbiddenClassifier();
    const mailbox = fakeMailbox(Object.fromEntries(ids.map((id) => [id, "thread-recruiter"])));

    const result = await backfillThreadIds(deps(mailbox, classifier.classifier), {
      userId,
      limit: 100,
      dryRun: false,
    });

    expect(classifier.calls).toBe(0);
    expect(result.considered).toBe(7);
    expect(result.fetched).toBe(7);
    expect(result.updated).toBe(7);
    expect(result.wouldUpdate).toBe(0);
    expect(result.failures).toEqual([]);
    expect(mailbox.fetched.sort()).toEqual(ids);
    expect(await storedThreadIds(userId)).toEqual(
      Object.fromEntries(ids.map((id) => [id, "thread-recruiter"])),
    );
  });

  it("calls classify() zero times on a dry run too, and writes nothing", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    await seedMessage(userId, scanId, { gmailMessageId: "g-1" });
    await seedMessage(userId, scanId, { gmailMessageId: "g-2" });

    const classifier = forbiddenClassifier();
    const mailbox = fakeMailbox({ "g-1": "thread-A", "g-2": "thread-A" });

    const result = await backfillThreadIds(deps(mailbox, classifier.classifier), {
      userId,
      limit: 100,
      dryRun: true,
    });

    expect(classifier.calls).toBe(0);
    // A dry run still FETCHES: whether Gmail answers for these ids at all is
    // the thing an operator needs to know before committing, and the fetch is
    // the free half.
    expect(result.fetched).toBe(2);
    expect(result.updated).toBe(0);
    expect(result.wouldUpdate).toBe(2);
    expect(await storedThreadIds(userId)).toEqual({ "g-1": null, "g-2": null });
  });
});

describe("what the backfill is and is not allowed to touch", () => {
  it("changes only thread_id -- every other column of the row is byte-identical", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    await seedMessage(userId, scanId, { gmailMessageId: "g-1", company: "Dropbox" });

    const before = await pool.query(
      "SELECT * FROM email_import_messages WHERE gmail_message_id = $1",
      ["g-1"],
    );

    await backfillThreadIds(
      deps(fakeMailbox({ "g-1": "thread-A" }), forbiddenClassifier().classifier),
      {
        userId,
        limit: 100,
        dryRun: false,
      },
    );

    const after = await pool.query(
      "SELECT * FROM email_import_messages WHERE gmail_message_id = $1",
      ["g-1"],
    );
    const ignored = new Set(["thread_id", "updated_at"]);
    const changed = Object.keys(before.rows[0]).filter(
      (column) =>
        !ignored.has(column) &&
        JSON.stringify(before.rows[0][column]) !== JSON.stringify(after.rows[0][column]),
    );
    expect(changed).toEqual([]);
    expect(after.rows[0].thread_id).toBe("thread-A");
  });

  it("is fill-only and idempotent: a stored thread id is never moved", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    await seedMessage(userId, scanId, { gmailMessageId: "g-1", threadId: "thread-ALREADY" });
    await seedMessage(userId, scanId, { gmailMessageId: "g-2" });

    const mailbox = fakeMailbox({ "g-1": "thread-DIFFERENT", "g-2": "thread-B" });
    const result = await backfillThreadIds(deps(mailbox, forbiddenClassifier().classifier), {
      userId,
      limit: 100,
      dryRun: false,
    });

    // g-1 already had one, so it is not even in the work list -- the SELECT
    // is `WHERE thread_id IS NULL`, so no Gmail call is spent on it either.
    expect(result.considered).toBe(1);
    expect(mailbox.fetched).toEqual(["g-2"]);
    expect(await storedThreadIds(userId)).toEqual({
      "g-1": "thread-ALREADY",
      "g-2": "thread-B",
    });

    // A second run has nothing left to do and spends nothing.
    const again = await backfillThreadIds(deps(mailbox, forbiddenClassifier().classifier), {
      userId,
      limit: 100,
      dryRun: false,
    });
    expect(again.considered).toBe(0);
    expect(again.fetched).toBe(0);
    expect(mailbox.fetched).toEqual(["g-2"]);
  });

  /**
   * THE RACE THE FILL-ONLY GUARD IS ACTUALLY FOR, and the only thing that
   * distinguishes `AND thread_id IS NULL` on the UPDATE from the
   * `WHERE thread_id IS NULL` on the SELECT that found the row.
   *
   * A scan running at the same time can record this message's thread id in
   * the window between the two, and the value it writes is the better one --
   * it came from the message that scan actually fetched. Without the guard
   * the backfill would overwrite it, which is the one way this function could
   * REGROUP a message rather than merely fill one in.
   *
   * Driven by having the mailbox double write the row as a side effect of the
   * fetch, which puts the concurrent write in exactly the window that matters.
   */
  it("does not overwrite a thread id a concurrent scan wrote during the fetch", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const rowId = await seedMessage(userId, scanId, { gmailMessageId: "g-1" });

    const racing: GmailClient = {
      async listMessageIds(): Promise<GmailMessageIdPage> {
        throw new Error("the backfill must not list");
      },
      async getMessage(messageId: string): Promise<GmailMessage> {
        // The concurrent scan lands here, between the SELECT and the UPDATE.
        await pool.query("UPDATE email_import_messages SET thread_id = $2 WHERE id = $1", [
          rowId,
          "thread-FROM-SCAN",
        ]);
        return {
          id: messageId,
          threadId: "thread-FROM-BACKFILL",
          sender: "careers@acme.example",
          subject: "s",
          receivedAt: daysBefore(3),
          bodyText: "b",
        };
      },
    };

    const result = await backfillThreadIds(
      { gmailClientForUser: () => racing, classifier: forbiddenClassifier().classifier },
      { userId, limit: 100, dryRun: false },
    );

    expect(result.fetched).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.wouldUpdate).toBe(1);
    expect(await storedThreadIds(userId)).toEqual({ "g-1": "thread-FROM-SCAN" });
  });

  /** The same guarantee at the statement level, so the store function cannot
   * lose it independently of the loop above. */
  it("setEmailImportMessageThreadId refuses a row that already has one", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    const filled = await seedMessage(userId, scanId, {
      gmailMessageId: "g-1",
      threadId: "thread-ALREADY",
    });
    const empty = await seedMessage(userId, scanId, { gmailMessageId: "g-2" });

    expect(await setEmailImportMessageThreadId(userId, filled, "thread-NEW")).toBe(false);
    expect(await setEmailImportMessageThreadId(userId, empty, "thread-NEW")).toBe(true);
    // And a row belonging to someone else is not reachable at all.
    const other = await seedUser();
    const theirs = await seedMessage(other, await seedScan(other), { gmailMessageId: "g-3" });
    expect(await setEmailImportMessageThreadId(userId, theirs, "thread-NEW")).toBe(false);

    expect(await storedThreadIds(userId)).toEqual({
      "g-1": "thread-ALREADY",
      "g-2": "thread-NEW",
    });
    expect(await storedThreadIds(other)).toEqual({ "g-3": null });
  });

  it("touches only the named user's rows", async () => {
    const mine = await seedUser();
    const theirs = await seedUser();
    await seedMessage(mine, await seedScan(mine), { gmailMessageId: "shared-id" });
    await seedMessage(theirs, await seedScan(theirs), { gmailMessageId: "shared-id" });

    const mailbox = fakeMailbox({ "shared-id": "thread-A" });
    const result = await backfillThreadIds(deps(mailbox, forbiddenClassifier().classifier), {
      userId: mine,
      limit: 100,
      dryRun: false,
    });

    expect(result.updated).toBe(1);
    expect(await storedThreadIds(mine)).toEqual({ "shared-id": "thread-A" });
    expect(await storedThreadIds(theirs)).toEqual({ "shared-id": null });
  });

  it("respects the limit, oldest mail first, so a bounded run is resumable", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    await seedMessage(userId, scanId, { gmailMessageId: "newest", daysAgo: 1 });
    await seedMessage(userId, scanId, { gmailMessageId: "middle", daysAgo: 10 });
    await seedMessage(userId, scanId, { gmailMessageId: "oldest", daysAgo: 30 });

    const mailbox = fakeMailbox({ newest: "t-1", middle: "t-2", oldest: "t-3" });
    const first = await backfillThreadIds(deps(mailbox, forbiddenClassifier().classifier), {
      userId,
      limit: 2,
      dryRun: false,
    });

    expect(first.considered).toBe(2);
    expect(mailbox.fetched).toEqual(["oldest", "middle"]);

    const second = await backfillThreadIds(deps(mailbox, forbiddenClassifier().classifier), {
      userId,
      limit: 2,
      dryRun: false,
    });
    expect(second.considered).toBe(1);
    expect(mailbox.fetched).toEqual(["oldest", "middle", "newest"]);
  });
});

describe("a message Gmail will not answer for", () => {
  /**
   * A message deleted from the mailbox after it was examined 404s forever.
   * Letting that abort the run would mean one dead message permanently
   * withholds the thread ids of every message behind it, which is the whole
   * reason the backfill exists.
   */
  it("is counted and skipped, and the rest of the run still completes", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    for (const id of ["g-1", "gone", "g-3"]) {
      await seedMessage(userId, scanId, { gmailMessageId: id });
    }

    const mailbox = fakeMailbox(
      { "g-1": "thread-A", "g-3": "thread-A" },
      { failFor: { gone: new GmailApiError(404, "NOT_FOUND", false, "Gmail returned 404.") } },
    );
    const result = await backfillThreadIds(deps(mailbox, forbiddenClassifier().classifier), {
      userId,
      limit: 100,
      dryRun: false,
    });

    expect(result.considered).toBe(3);
    expect(result.fetched).toBe(2);
    expect(result.updated).toBe(2);
    expect(result.failures).toEqual([{ gmailMessageId: "gone", errorName: "GmailApiError" }]);
    // The failure carries the ERROR CLASS NAME and nothing else. Gmail's own
    // free text is never surfaced -- describeGmailFailure composes from a
    // whitelist for exactly that reason -- so there is nothing here an
    // operator terminal should not see.
    expect(JSON.stringify(result.failures)).not.toContain("Gmail returned 404");
    expect((await storedThreadIds(userId)).gone).toBeNull();
  });

  /** A revoked grant or a database failure applies identically to every
   * remaining message, so it is a RUN-level problem and is rethrown rather
   * than counted once per message. */
  it("rethrows a non-Gmail failure instead of counting it 400 times", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    // Distinct receivedAt values, so "the first message" is a fact about the
    // work list's ORDER BY and not about which uuid Postgres happened to
    // generate. With equal timestamps the tiebreak is `id ASC`, which is a
    // random uuid -- this assertion passed in isolation and failed in the
    // full suite before the days were made distinct.
    await seedMessage(userId, scanId, { gmailMessageId: "g-1", daysAgo: 10 });
    await seedMessage(userId, scanId, { gmailMessageId: "g-2", daysAgo: 5 });

    const mailbox = fakeMailbox(
      { "g-1": "thread-A", "g-2": "thread-A" },
      { failFor: { "g-1": new Error("the Google grant is gone") } },
    );
    await expect(
      backfillThreadIds(deps(mailbox, forbiddenClassifier().classifier), {
        userId,
        limit: 100,
        dryRun: false,
      }),
    ).rejects.toThrow("the Google grant is gone");
    // It stopped at the first message rather than working through the rest.
    expect(mailbox.fetched).toEqual(["g-1"]);
  });
});

describe("the per-employer thread report -- the measurement step 3 is gated on", () => {
  /**
   * THE 'YES' SHAPE. Seven untitled Google messages, one recruiter thread.
   * If this is what Nicole's data reads, thread grouping collapses eight rows
   * to the right number and is worth building.
   */
  it("reads untitled=7 threads=1 when one conversation produced all seven", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    for (const id of ["g-1", "g-2", "g-3", "g-4", "g-5", "g-6", "g-7"]) {
      await seedMessage(userId, scanId, { gmailMessageId: id, threadId: "thread-recruiter" });
    }
    await seedMessage(userId, scanId, {
      gmailMessageId: "g-titled",
      role: "Staff Engineer",
      threadId: "thread-ats",
    });

    const summaries = await summariseEmailImportThreadsByCompany(userId);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toEqual({
      company: "Google",
      messages: 8,
      untitledMessages: 7,
      untitledThreads: 1,
      untitledWithoutThreadId: 0,
      threads: 2,
      withoutThreadId: 0,
    });
  });

  /**
   * THE 'NO' SHAPE, and the reason this report exists rather than an
   * assumption. Seven untitled messages, seven separate threads: grouping on
   * thread id would change nothing at all, and step 3 must not be built.
   */
  it("reads untitled=7 threads=7 when they are seven separate conversations", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    for (const id of ["g-1", "g-2", "g-3", "g-4", "g-5", "g-6", "g-7"]) {
      await seedMessage(userId, scanId, { gmailMessageId: id, threadId: `thread-${id}` });
    }

    const summaries = await summariseEmailImportThreadsByCompany(userId);
    expect(summaries[0].untitledMessages).toBe(7);
    expect(summaries[0].untitledThreads).toBe(7);
  });

  /**
   * THE TRAP IN count(DISTINCT), stated as a test because the number is
   * genuinely misleading on its own: an un-backfilled company reports ZERO
   * threads, which reads like "no threads" and is one glyph away from reading
   * like "one thread". `untitledWithoutThreadId` is what distinguishes
   * "nothing asked yet" from an answer, and the script's own output turns a
   * non-zero value here into a WARNING for the same reason.
   */
  it("reports threads=0 and no-thread=7 before the backfill has run, not threads=1", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    for (const id of ["g-1", "g-2", "g-3", "g-4", "g-5", "g-6", "g-7"]) {
      await seedMessage(userId, scanId, { gmailMessageId: id });
    }

    const summaries = await summariseEmailImportThreadsByCompany(userId);
    expect(summaries[0].untitledThreads).toBe(0);
    expect(summaries[0].untitledWithoutThreadId).toBe(7);
  });

  it("counts only `application` verdicts, and only rows with a company", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    await seedMessage(userId, scanId, { gmailMessageId: "a-1", threadId: "t-1" });
    await seedMessage(userId, scanId, {
      gmailMessageId: "u-1",
      verdict: "uncertain",
      threadId: "t-2",
    });
    await seedMessage(userId, scanId, {
      gmailMessageId: "n-1",
      verdict: "not_application",
      company: null,
      threadId: "t-3",
    });

    const summaries = await summariseEmailImportThreadsByCompany(userId);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].messages).toBe(1);
  });

  it("is scoped to one user", async () => {
    const mine = await seedUser();
    const theirs = await seedUser();
    await seedMessage(mine, await seedScan(mine), { gmailMessageId: "m-1", threadId: "t-1" });
    await seedMessage(theirs, await seedScan(theirs), { gmailMessageId: "t-1", threadId: "t-9" });

    expect(await summariseEmailImportThreadsByCompany(mine)).toHaveLength(1);
    expect((await summariseEmailImportThreadsByCompany(mine))[0].messages).toBe(1);
  });

  /** Two employers, ordered by how much duplication they are carrying, so the
   * worst case is the first line an operator reads. */
  it("orders employers by untitled message count", async () => {
    const userId = await seedUser();
    const scanId = await seedScan(userId);
    for (const id of ["g-1", "g-2", "g-3"]) {
      await seedMessage(userId, scanId, { gmailMessageId: id, threadId: "t-g" });
    }
    await seedMessage(userId, scanId, {
      gmailMessageId: "d-1",
      company: "Dropbox",
      threadId: "t-d",
    });

    const summaries = await summariseEmailImportThreadsByCompany(userId);
    expect(summaries.map((s) => s.company)).toEqual(["Google", "Dropbox"]);
  });
});

describe("the operator script's argument parsing", () => {
  it("defaults to a dry run", () => {
    expect(parseBackfillThreadIdsArgs(["nicole@example.com"])).toEqual({
      email: "nicole@example.com",
      confirm: false,
      report: false,
      limit: DEFAULT_LIMIT,
    });
  });

  it("accepts --confirm, --report and --limit=N", () => {
    expect(parseBackfillThreadIdsArgs(["a@b.c", "--confirm", "--limit=50"]).confirm).toBe(true);
    expect(parseBackfillThreadIdsArgs(["a@b.c", "--confirm", "--limit=50"]).limit).toBe(50);
    expect(parseBackfillThreadIdsArgs(["--", "a@b.c", "--report"]).report).toBe(true);
  });

  /** A typo must be an error, never a silent dry run -- reset-user.ts's rule,
   * and the same failure mode: a run that did nothing looking like success. */
  it("refuses an unknown flag rather than quietly dry-running", () => {
    expect(() => parseBackfillThreadIdsArgs(["a@b.c", "--confrim"])).toThrow("Unknown option");
  });

  it("refuses --confirm with --report", () => {
    expect(() => parseBackfillThreadIdsArgs(["a@b.c", "--confirm", "--report"])).toThrow(
      "cannot be combined",
    );
  });

  it("refuses a limit that is not a positive whole number", () => {
    for (const bad of ["0", "-1", "1.5", "50x", ""]) {
      expect(() => parseBackfillThreadIdsArgs(["a@b.c", `--limit=${bad}`]), bad).toThrow(
        "--limit must be a positive whole number",
      );
    }
  });

  it("requires exactly one email", () => {
    expect(() => parseBackfillThreadIdsArgs([])).toThrow("An email address is required");
    expect(() => parseBackfillThreadIdsArgs(["a@b.c", "d@e.f"])).toThrow("exactly one");
    expect(() => parseBackfillThreadIdsArgs(["  "])).toThrow("must not be empty");
  });
});
