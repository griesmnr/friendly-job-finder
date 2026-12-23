import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  createSession,
  createUser,
  getCurrentApplicationStatus,
} from "../src/db/queries.js";
import {
  EMAIL_CATEGORIES,
  type EmailApplicationClassifier,
  type EmailCategory,
  type EmailReading,
  decideFromReading,
} from "../src/email/classifier.js";
import { approveEmailImportCandidate } from "../src/email/import/store.js";
import type { GmailClient, GmailMessageIdPage } from "../src/integrations/google/gmail/client.js";
import type { GmailMessage } from "../src/integrations/google/gmail/message.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// TICKET 7e57bb7, STEP 3: messages sharing a Gmail thread produce ONE
// application, not N.
//
// WHY THIS FILE EXISTS AND WHAT IT HAS TO PROVE. Nicole applied to three
// Google roles and the importer offered her eight, because several emails in
// one ongoing recruiter conversation each looked like a separate untitled
// application. Steps 1 and 2 stored Gmail's thread id and measured the answer
// on her real mailbox: her seven untitled Google messages are FOUR distinct
// threads, Toast's three are two, Smartsheet's two are one, AcuityMD's and
// SentiLink's two are two. So grouping HELPS AND DOES NOT SOLVE, and nothing
// in this file claims otherwise -- the tests here are about the mechanism
// being right, not about the problem being gone.
//
// THE FOUR CLAIMS, and the order they matter in:
//
//  1. Messages sharing a thread produce one row and one application.
//  2. TWO GENUINELY SEPARATE APPLICATIONS AT ONE EMPLOYER STILL PRODUCE TWO
//     ROWS. This is the regression that must not happen -- her real data has
//     one company with eleven distinct roles (ed55128), and every collision
//     she has ever had came from matching too loosely.
//  3. A thread holding a confirmation AND a later rejection creates ONE
//     application and STILL APPLIES THE REJECTION'S STATUS (904e7bc, merged
//     hours before this was built). Collapsing a thread must suppress a ROW,
//     never a MESSAGE.
//  4. An untitled and a titled message in one thread are the same
//     application, the titled one is the one offered, and nothing retitles a
//     row an earlier scan already created.
//
// Runs against a REAL Postgres for the same reasons test/email-import.test.ts
// and test/email-status-updates.test.ts do: every claim above IS the
// database -- which rows exist, which message carries which application id,
// which status event landed. NOTHING HERE TALKS TO GMAIL OR TO ANTHROPIC;
// both are injected through buildApp's own seams, and the classifier double
// runs its distributions through the REAL decideFromReading so the
// applied/not-applied policy exercised is ce48a37's rather than a copy.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT thread_id, status_applied_at FROM email_import_messages LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `email-thread-grouping.test.ts needs a real Postgres migrated through 1798500000000. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "sessions",
    "email_import_scans",
    "email_import_messages",
    "google_oauth_tokens",
  ]);
});

afterAll(async () => {
  await closePool();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOW = new Date("2026-12-20T12:00:00.000Z");

/** Model-authored text derived from a private email. Distinctive so a leak
 * into a response or a log is unmistakable -- same sentinel, same reason, as
 * the other email-import suites. */
const EVIDENCE_SENTINEL = "EVIDENCE-SENTENCE-THAT-MUST-NEVER-BE-STORED";

function daysBefore(days: number): Date {
  return new Date(NOW.getTime() - days * 86_400_000);
}

function distribution(
  weights: Partial<Record<EmailCategory, number>>,
): Record<EmailCategory, number> {
  const out = {} as Record<EmailCategory, number>;
  for (const category of EMAIL_CATEGORIES) out[category] = 0;
  return { ...out, ...weights };
}

interface FakeMessage {
  id: string;
  /** GMAIL'S OWN STATEMENT about which messages are one conversation -- the
   * whole subject of this file, so every fixture sets it explicitly rather
   * than deriving it from the id. */
  threadId: string | null;
  company: string;
  role: string | null;
  category: "application_confirmation" | "application_rejection";
  /** Days before NOW. Lower is LATER, because the scan orders its messages
   * `received_at ASC` and these tests care which message of a thread came
   * first. */
  daysAgo: number;
}

function message(
  id: string,
  threadId: string | null,
  company: string,
  role: string | null,
  category: FakeMessage["category"],
  daysAgo = 5,
): FakeMessage {
  return { id, threadId, company, role, category, daysAgo };
}

function subjectOf(m: FakeMessage): string {
  return `${m.category} for ${m.company} (${m.id})`;
}

function readingOf(m: FakeMessage): EmailReading {
  return {
    categoryConfidence: distribution({ [m.category]: 95, other: 5 }),
    company: m.company,
    role: m.role,
    evidence: EVIDENCE_SENTINEL,
  };
}

interface Harness {
  app: FastifyInstance;
  userId: string;
  cookie: string;
  /** One entry per classify() call that reached a reading. */
  classified: string[];
  /** THE FAKE MAILBOX, MUTABLE. Pushing to it and starting a second scan is
   * how the "a later message arrives" tests work -- POST /email-import/scan
   * always creates a NEW scan over a window ending now, so the new message is
   * listed and the old ones are reclaimed (free) rather than re-classified. */
  mailbox: FakeMessage[];
}

const activeApps: FastifyInstance[] = [];

afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    await app?.close();
  }
});

async function harness(messages: FakeMessage[]): Promise<Harness> {
  const user = await createUser(`thread-${Math.random().toString(36).slice(2)}@example.com`);
  const token = generateToken();
  await createSession({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  const h: Harness = {
    app: null as never,
    userId: user.id,
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    classified: [],
    mailbox: messages,
  };

  const client: GmailClient = {
    async listMessageIds(): Promise<GmailMessageIdPage> {
      return {
        messageIds: messages.map((m) => m.id),
        pagesFetched: 1,
        capped: false,
        nextPageToken: null,
      };
    },
    async getMessage(messageId: string): Promise<GmailMessage> {
      const found = messages.find((m) => m.id === messageId);
      if (found === undefined) throw new Error(`fake mailbox has no message ${messageId}`);
      if (found.threadId === null) {
        // parseGmailMessage refuses a message with no thread id, so a NULL in
        // these fixtures means "examined before migration 1798400000000" and
        // is seeded into the ROW afterwards, never returned by the mailbox.
        throw new Error(`message ${messageId} has no thread id and must be seeded, not fetched`);
      }
      return {
        id: found.id,
        threadId: found.threadId,
        sender: `${found.company} Careers <careers@${found.company.toLowerCase().replace(/[^a-z]/g, "")}.example>`,
        subject: subjectOf(found),
        receivedAt: daysBefore(found.daysAgo),
        bodyText: `body of ${subjectOf(found)}`,
      };
    },
  };

  const classifier: EmailApplicationClassifier = {
    // Resolved against the LIVE mailbox array rather than a map snapshotted at
    // harness time, so a message pushed between scans is scripted too.
    async classify(email) {
      const found = messages.find((m) => subjectOf(m) === email.subject);
      if (found === undefined) throw new Error(`no reading scripted for "${email.subject}"`);
      h.classified.push(email.subject);
      return { status: "classified", verdict: decideFromReading(readingOf(found)) };
    },
  };

  h.app = buildApp({
    logger: false,
    gmailClientForUser: () => client,
    emailClassifier: classifier,
  });
  activeApps.push(h.app);
  return h;
}

/** The scan response as the tests read it off the wire -- declared here, not
 * imported from the implementation, so a renamed field fails instead of being
 * followed silently. */
interface ScanJson {
  scanId: string;
  rows: Array<{ id: string; company: string; role: string | null; suggestedStatus: string }>;
  approvedCount: number;
  alreadyTrackedCount: number;
  threadGroupedCount: number;
  applicationDeletedCount: number;
  /** Ticket c62e5f7: ROWS she set aside -- one per group, not per message. */
  dismissedCount: number;
  examinedCount: number;
  complete: boolean;
  statusUpdates: Array<{
    messageId: string;
    applicationId: string | null;
    company: string;
    role: string | null;
    status: string;
  }>;
  statusChoices: Array<{ messageId: string; company: string; role: string | null }>;
  statusUnchangedCount: number;
}

/** POST /email-import/candidates/:id/dismiss -- set one offered ROW aside
 * (ticket c62e5f7). The id is always the group's representative, because
 * that is the only id `rows` ever carries. */
function dismissRow(h: Harness, messageRowId: string) {
  return h.app.inject({
    method: "POST",
    url: `/email-import/candidates/${messageRowId}/dismiss`,
    headers: { cookie: h.cookie },
  });
}

function approve(h: Harness, messageRowId: string) {
  return h.app.inject({
    method: "POST",
    url: `/email-import/candidates/${messageRowId}/approve`,
    headers: { cookie: h.cookie },
    payload: {},
  });
}

async function runScan(h: Harness): Promise<ScanJson> {
  let body = (
    await h.app.inject({
      method: "POST",
      url: "/email-import/scan",
      headers: { cookie: h.cookie },
      payload: {},
    })
  ).json() as ScanJson;
  for (let i = 0; i < 20 && body.complete !== true; i += 1) {
    body = (
      await h.app.inject({
        method: "POST",
        url: "/email-import/scan/resume",
        headers: { cookie: h.cookie },
        payload: {},
      })
    ).json() as ScanJson;
  }
  expect(body.complete, "scan did not finish within 20 resume requests").toBe(true);
  return body;
}

/** Re-reads a completed scan without doing any more work -- the resume route's
 * already-complete branch. Used to see what the SAME scan offers after an
 * approval, which is where cross-request grouping has to hold. */
async function rereadScan(h: Harness): Promise<ScanJson> {
  const body = (
    await h.app.inject({
      method: "POST",
      url: "/email-import/scan/resume",
      headers: { cookie: h.cookie },
      payload: {},
    })
  ).json() as ScanJson;
  expect(body.complete).toBe(true);
  return body;
}

async function applicationRows(
  userId: string,
): Promise<Array<{ company: string; role: string | null }>> {
  const result = await pool.query<{ company: string; role: string | null }>(
    "SELECT company, role FROM applications WHERE user_id = $1 ORDER BY company ASC, role ASC NULLS FIRST",
    [userId],
  );
  return result.rows;
}

async function pendingCount(h: Harness): Promise<number> {
  const body = (
    await h.app.inject({
      method: "GET",
      url: "/email-import/pending-count",
      headers: { cookie: h.cookie },
    })
  ).json() as { pendingCount: number };
  return body.pendingCount;
}

// ---------------------------------------------------------------------------
// 1. ONE THREAD, ONE APPLICATION
// ---------------------------------------------------------------------------

describe("messages sharing a Gmail thread produce one application", () => {
  it("collapses three untitled messages from one thread into a single row", async () => {
    // Smartsheet's real shape, generalised: one recruiter conversation,
    // several messages, no job title in any of them. Before this ticket each
    // one became its own untitled row.
    const h = await harness([
      message("m-1", "thread-recruiter", "Smartsheet", null, "application_confirmation", 9),
      message("m-2", "thread-recruiter", "Smartsheet", null, "application_confirmation", 6),
      message("m-3", "thread-recruiter", "Smartsheet", null, "application_confirmation", 3),
    ]);

    const body = await runScan(h);

    expect(body.examinedCount).toBe(3);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].company).toBe("Smartsheet");
    expect(body.rows[0].role).toBeNull();
    // The two it did not offer are COUNTED, not silently dropped -- the
    // response's arithmetic has to add up.
    expect(body.threadGroupedCount).toBe(2);
    // And not mislabelled as ed55128's rule having found an existing row.
    expect(body.alreadyTrackedCount).toBe(0);

    // THE OLDEST MESSAGE OF THE THREAD is the one offered -- groups are
    // opened by the first candidate in `received_at ASC` order, so the row is
    // stable between two requests over the same data.
    const offered = await pool.query<{ gmail_message_id: string }>(
      "SELECT gmail_message_id FROM email_import_messages WHERE id = $1",
      [body.rows[0].id],
    );
    expect(offered.rows[0].gmail_message_id).toBe("m-1");

    const created = await approve(h, body.rows[0].id);
    expect(created.statusCode).toBe(201);
    expect(await applicationRows(h.userId)).toEqual([{ company: "Smartsheet", role: null }]);
  });

  it("offers nothing further for a thread whose application already exists", async () => {
    const h = await harness([
      message("m-1", "thread-recruiter", "Smartsheet", null, "application_confirmation", 9),
      message("m-2", "thread-recruiter", "Smartsheet", null, "application_confirmation", 6),
    ]);

    const first = await runScan(h);
    expect(first.rows).toHaveLength(1);
    expect((await approve(h, first.rows[0].id)).statusCode).toBe(201);

    // The SAME scan, re-read: the approved message is `approvedCount`, and its
    // sibling must not take its place at the front of the queue.
    const second = await rereadScan(h);
    expect(second.rows).toEqual([]);
    expect(second.approvedCount).toBe(1);
    expect(second.threadGroupedCount).toBe(1);
    expect(await applicationRows(h.userId)).toEqual([{ company: "Smartsheet", role: null }]);
  });

  it("refuses to create a second application from a sibling of an approved thread", async () => {
    // THE DURABLE HALF. `rows` is a view computed per request, so a client
    // holding an older scan response can still name a message the current
    // response no longer offers. The guard lives in the approve transaction.
    const h = await harness([
      message("m-1", "thread-recruiter", "Toast", null, "application_confirmation", 9),
      message("m-2", "thread-recruiter", "Toast", null, "application_confirmation", 6),
    ]);

    const body = await runScan(h);
    expect(body.rows).toHaveLength(1);
    const offered = body.rows[0].id;
    expect((await approve(h, offered)).statusCode).toBe(201);

    // The id of the sibling the response never offered.
    const siblingRow = await pool.query<{ id: string }>(
      "SELECT id::text AS id FROM email_import_messages WHERE user_id = $1 AND id <> $2",
      [h.userId, offered],
    );
    expect(siblingRow.rows).toHaveLength(1);

    const second = await approve(h, siblingRow.rows[0].id);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ created: false, reason: "already_tracked" });
    expect(await applicationRows(h.userId)).toEqual([{ company: "Toast", role: null }]);
  });

  it("counts a grouped thread once in the pending count the button renders", async () => {
    const h = await harness([
      message("m-1", "thread-recruiter", "Smartsheet", null, "application_confirmation", 9),
      message("m-2", "thread-recruiter", "Smartsheet", null, "application_confirmation", 6),
      message("m-3", "thread-recruiter", "Smartsheet", null, "application_confirmation", 3),
    ]);
    await runScan(h);
    // Three emails, one decision left to make. A count that said three would
    // promise more rows than the scan it opens can show.
    expect(await pendingCount(h)).toBe(1);
  });

  it("never groups on a NULL thread id -- an un-backfilled row is still its own application", async () => {
    // NULL means "examined before migration 1798400000000, not yet
    // backfilled", never "no thread". Two NULLs are not one conversation, for
    // exactly the reason two missing roles are not one role (a4a782c).
    const h = await harness([
      message("m-1", "thread-recruiter", "Google", null, "application_confirmation", 9),
      message("m-2", "thread-recruiter", "Google", null, "application_confirmation", 6),
    ]);
    await runScan(h);
    await pool.query("UPDATE email_import_messages SET thread_id = NULL WHERE user_id = $1", [
      h.userId,
    ]);

    const body = await rereadScan(h);
    expect(body.rows).toHaveLength(2);
    expect(body.threadGroupedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 1b. A SKIPPED ROW IS A SKIPPED CONVERSATION (ticket c62e5f7)
// ---------------------------------------------------------------------------

describe("a skipped row and the rest of its thread", () => {
  /**
   * THE SIBLING-PROMOTION LOOP, CLOSED.
   *
   * `rows[].id` is one message's id because something has to be approvable,
   * but the ROW stands for a whole conversation. So a skip recorded only
   * against that one message leaves the thread's other candidates untouched,
   * and the next scan simply promotes one of them to representative and
   * offers it as a fresh unmarked row -- the same conversation back again,
   * which is exactly the bug this ticket exists to remove, in a narrower
   * shape.
   *
   * It is her real data, not a hypothetical: step 2 measured her seven
   * untitled Google messages as FOUR threads, so some of those threads carry
   * several.
   */
  it("does not promote a sibling when the offered row is set aside -- the conversation stays skipped", async () => {
    const h = await harness([
      message("m-1", "thread-recruiter", "Smartsheet", null, "application_confirmation", 9),
      message("m-2", "thread-recruiter", "Smartsheet", null, "application_confirmation", 6),
      message("m-3", "thread-recruiter", "Smartsheet", null, "application_confirmation", 3),
    ]);

    const first = await runScan(h);
    expect(first.rows).toHaveLength(1);
    expect((await dismissRow(h, first.rows[0].id)).statusCode).toBe(200);

    const classifiedBefore = [...h.classified];
    const second = await runScan(h);

    // NOT ONE ROW. Checked per MESSAGE instead of per group, this was m-2,
    // offered as a brand-new candidate with Approve and Reject both live.
    expect(second.rows).toEqual([]);
    // ONE skipped ROW, not three skipped messages: the unit is what she saw.
    expect(second.dismissedCount).toBe(1);
    // The two she was never shown are still the siblings they always were.
    expect(second.threadGroupedCount).toBe(2);
    expect(second.examinedCount).toBe(3);
    expect(second.approvedCount).toBe(0);
    // And nothing was paid to establish any of it.
    expect(h.classified).toEqual(classifiedBefore);

    // Still exactly one decision owed, which is what the button said before
    // she skipped too: deferral does not reduce the work.
    expect(await pendingCount(h)).toBe(1);
  });

  it("sets aside only the row she skipped when one thread legitimately holds two applications", async () => {
    // THE OTHER WAY TO GET THIS WRONG. Dismissing the whole THREAD ID would
    // have taken both of these, because the veto in canShareThreadGroup opens
    // two groups inside one conversation -- ed55128's measured Healthie
    // prefix pair, both applications she actually made. The flag is per
    // GROUP, so skipping one row leaves the other offered.
    const h = await harness([
      message(
        "m-1",
        "thread-recruiter",
        "Healthie",
        "Staff Engineer",
        "application_confirmation",
        9,
      ),
      message(
        "m-2",
        "thread-recruiter",
        "Healthie",
        "Staff Engineer, Automation",
        "application_confirmation",
        6,
      ),
    ]);

    const first = await runScan(h);
    expect(first.rows).toHaveLength(2);
    const skipped = first.rows.find((row) => row.role === "Staff Engineer") as { id: string };
    expect((await dismissRow(h, skipped.id)).statusCode).toBe(200);

    const second = await runScan(h);
    expect(second.rows.map((row) => row.role)).toEqual(["Staff Engineer, Automation"]);
    expect(second.dismissedCount).toBe(1);
    // One offered plus one set aside: both still hers to decide.
    expect(await pendingCount(h)).toBe(2);

    // And the one she did not skip still creates a real application.
    expect((await approve(h, second.rows[0].id)).statusCode).toBe(201);
    expect(await applicationRows(h.userId)).toEqual([
      { company: "Healthie", role: "Staff Engineer, Automation" },
    ]);
  });

  it("keeps the conversation skipped when a TITLED message arrives in it later", async () => {
    // A DELIBERATE CHOICE, named here because it is the one that could
    // reasonably have gone the other way. "The titled one wins" makes the new
    // message the thread's representative, and offering it would be arguable
    // -- it carries information the row she skipped did not.
    //
    // It stays skipped, because grouping's own rule is that one conversation
    // is one application and she said "not now" about that conversation.
    // Re-offering it as a fresh unmarked candidate is precisely what she
    // objected to; a row she has to skip again every scan is not improved by
    // having gained a job title.
    const h = await harness([
      message("m-untitled", "thread-google", "Google", null, "application_confirmation", 9),
    ]);

    const first = await runScan(h);
    expect(first.rows).toHaveLength(1);
    expect((await dismissRow(h, first.rows[0].id)).statusCode).toBe(200);

    h.mailbox.push(
      message(
        "m-titled",
        "thread-google",
        "Google",
        "Staff Software Engineer",
        "application_confirmation",
        6,
      ),
    );

    const second = await runScan(h);
    expect(second.rows).toEqual([]);
    expect(second.dismissedCount).toBe(1);
    expect(second.examinedCount).toBe(2);
    // One conversation, one decision owed -- not two.
    expect(await pendingCount(h)).toBe(1);
  });

  it("still offers a DIFFERENT thread's row at the same employer", async () => {
    // Her Google shape: several conversations with one employer, and an
    // unknown role never dedups (a4a782c). Skipping one must not quietly
    // retire the others.
    const h = await harness([
      message("m-a", "thread-a", "Google", null, "application_confirmation", 9),
      message("m-b", "thread-b", "Google", null, "application_confirmation", 6),
    ]);

    const first = await runScan(h);
    expect(first.rows).toHaveLength(2);
    expect((await dismissRow(h, first.rows[0].id)).statusCode).toBe(200);

    const second = await runScan(h);
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0].id).toBe(first.rows[1].id);
    expect(second.dismissedCount).toBe(1);
    expect(await pendingCount(h)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 2. THE REGRESSION THAT MUST NOT HAPPEN
// ---------------------------------------------------------------------------

describe("two genuinely separate applications at one employer still produce two rows", () => {
  it("keeps two rows for two different roles at one employer in different threads", async () => {
    // Affirm is the worst real case in Nicole's export: eleven applications,
    // every one a different role (ed55128). Two is enough to prove the rule.
    const h = await harness([
      message(
        "m-1",
        "thread-ats-1",
        "Affirm",
        "Senior Backend Engineer",
        "application_confirmation",
        9,
      ),
      message(
        "m-2",
        "thread-ats-2",
        "Affirm",
        "Staff Product Designer",
        "application_confirmation",
        6,
      ),
    ]);

    const body = await runScan(h);
    expect(body.rows).toHaveLength(2);
    expect(body.threadGroupedCount).toBe(0);
    expect(body.rows.map((row) => row.role).sort()).toEqual([
      "Senior Backend Engineer",
      "Staff Product Designer",
    ]);

    for (const row of body.rows) expect((await approve(h, row.id)).statusCode).toBe(201);
    expect(await applicationRows(h.userId)).toEqual([
      { company: "Affirm", role: "Senior Backend Engineer" },
      { company: "Affirm", role: "Staff Product Designer" },
    ]);
  });

  it("keeps two rows for ed55128's measured prefix collision, even inside ONE thread", async () => {
    // THE VETO. A thread id says "one conversation"; two KNOWN AND DIFFERING
    // titles say "two applications", and the second is the stronger evidence
    // because every collision in her real data came from matching too
    // loosely. "Staff Engineer" is a prefix of "Staff Engineer, Automation"
    // and both are applications she actually made (Healthie, ed55128) -- a
    // recruiter thread carrying two openings is the same shape.
    const h = await harness([
      message(
        "m-1",
        "thread-recruiter",
        "Healthie",
        "Staff Engineer",
        "application_confirmation",
        9,
      ),
      message(
        "m-2",
        "thread-recruiter",
        "Healthie",
        "Staff Engineer, Automation",
        "application_confirmation",
        6,
      ),
    ]);

    const body = await runScan(h);
    expect(body.rows).toHaveLength(2);
    expect(body.threadGroupedCount).toBe(0);
    expect(body.rows.map((row) => row.role)).toEqual([
      "Staff Engineer",
      "Staff Engineer, Automation",
    ]);
  });

  it("keeps two rows when one thread names two different employers", async () => {
    // A forwarded or mis-read conversation. Silently keeping whichever
    // employer happened to be the representative would LOSE the other.
    const h = await harness([
      message("m-1", "thread-forward", "Stripe", null, "application_confirmation", 9),
      message("m-2", "thread-forward", "GitLab", null, "application_confirmation", 6),
    ]);

    const body = await runScan(h);
    expect(body.rows.map((row) => row.company)).toEqual(["Stripe", "GitLab"]);
    expect(body.threadGroupedCount).toBe(0);
  });

  it("still treats one employer's two spellings inside a thread as one application", async () => {
    // The other side of the same check: companyKey, not `===`, so "Stripe"
    // and "Stripe, Inc." are one employer -- ed55128's existing rule, not a
    // new one.
    const h = await harness([
      message("m-1", "thread-recruiter", "Stripe", null, "application_confirmation", 9),
      message("m-2", "thread-recruiter", "Stripe, Inc.", null, "application_confirmation", 6),
    ]);

    const body = await runScan(h);
    expect(body.rows).toHaveLength(1);
    expect(body.threadGroupedCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3. GROUPING MUST NOT SWALLOW A STATUS (ticket 904e7bc)
// ---------------------------------------------------------------------------

describe("a thread with a confirmation and a later rejection", () => {
  it("creates ONE application and still applies the rejection's status", async () => {
    // THE MOST LIKELY WAY TO GET THIS WRONG, and it did not exist as a risk
    // when this ticket was written: 904e7bc merged hours earlier. A Gmail
    // thread very often holds the ATS confirmation and the later rejection,
    // and collapsing the thread must suppress a ROW, never a MESSAGE.
    const h = await harness([
      message(
        "m-conf",
        "thread-ats",
        "Dropbox",
        "Backend Engineer",
        "application_confirmation",
        20,
      ),
      message("m-rej", "thread-ats", "Dropbox", null, "application_rejection", 2),
    ]);

    const first = await runScan(h);
    // ONE row, not two. Before grouping this was Nicole's measured Dropbox
    // bug: a titled row plus an untitled `rejected` one, for an application
    // she made once.
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0].role).toBe("Backend Engineer");
    expect(first.rows[0].suggestedStatus).toBe("applied");
    expect(first.threadGroupedCount).toBe(1);
    // Nothing has moved yet -- there is no application for the rejection to
    // be about.
    expect(first.statusUpdates).toEqual([]);

    const created = await approve(h, first.rows[0].id);
    expect(created.statusCode).toBe(201);
    const applicationId = (created.json() as { application: { id: string } }).application.id;
    expect(await getCurrentApplicationStatus(applicationId)).toBe("applied");

    // THE WHOLE POINT: the rejection was never offered as a row, and it is
    // still a message. The next read of the scan applies it.
    const second = await rereadScan(h);
    expect(second.statusUpdates).toHaveLength(1);
    expect(second.statusUpdates[0]).toMatchObject({
      applicationId,
      company: "Dropbox",
      role: "Backend Engineer",
      status: "rejected",
    });
    expect(second.rows).toEqual([]);

    expect(await applicationRows(h.userId)).toEqual([
      { company: "Dropbox", role: "Backend Engineer" },
    ]);
    expect(await getCurrentApplicationStatus(applicationId)).toBe("rejected");
  });

  it("reaches the same end state when the rejection is the OLDER message", async () => {
    // Gmail hands mail back in whatever order it likes and the scan reads
    // `received_at ASC`, so the representative must not depend on which of a
    // thread's messages arrived first. "The titled one wins" is what makes
    // this order-independent.
    const h = await harness([
      message("m-rej", "thread-ats", "Dropbox", null, "application_rejection", 20),
      message("m-conf", "thread-ats", "Dropbox", "Backend Engineer", "application_confirmation", 2),
    ]);

    const first = await runScan(h);
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0].role).toBe("Backend Engineer");
    expect(first.rows[0].suggestedStatus).toBe("applied");

    const created = await approve(h, first.rows[0].id);
    expect(created.statusCode).toBe(201);
    const applicationId = (created.json() as { application: { id: string } }).application.id;

    const second = await rereadScan(h);
    expect(second.statusUpdates.map((u) => u.status)).toEqual(["rejected"]);
    expect(await getCurrentApplicationStatus(applicationId)).toBe("rejected");
    expect(await applicationRows(h.userId)).toEqual([
      { company: "Dropbox", role: "Backend Engineer" },
    ]);
  });

  it("leaves an ambiguous rejection as a CHOICE rather than grouping it away", async () => {
    // Grouping must not quietly answer a question 904e7bc deliberately asks.
    // Two Affirm applications already exist, one of them untitled, so an
    // untitled rejection in its own thread matches both and changes nothing.
    const h = await harness([
      message("m-rej", "thread-rej", "Affirm", null, "application_rejection", 2),
    ]);
    const one = await createApplication({
      userId: h.userId,
      company: "Affirm",
      role: null,
      origin: "email",
    });
    const two = await createApplication({
      userId: h.userId,
      company: "Affirm",
      role: "Staff Engineer",
      origin: "email",
    });
    for (const id of [one.id, two.id]) {
      await addStatusEvent({ applicationId: id, status: "applied", source: "email" });
    }

    const body = await runScan(h);
    expect(body.statusChoices).toHaveLength(1);
    expect(body.statusChoices[0].company).toBe("Affirm");
    expect(body.rows).toEqual([]);
    expect(body.statusUpdates).toEqual([]);
    expect(await getCurrentApplicationStatus(one.id)).toBe("applied");
    expect(await getCurrentApplicationStatus(two.id)).toBe("applied");
  });
});

// ---------------------------------------------------------------------------
// 4. THE UNTITLED / TITLED DECISION
// ---------------------------------------------------------------------------

describe("an untitled and a titled message in one thread", () => {
  it("offers the TITLED message, so approving it creates a titled application", async () => {
    // The decision: one thread is one conversation about one role, so the ATS
    // mail that names the role and the recruiter reply that does not are the
    // same application seen twice. Taking the title is strictly more
    // information at no merge risk, because the THREAD ID -- not the title --
    // established identity.
    const h = await harness([
      message("m-untitled", "thread-google", "Google", null, "application_confirmation", 9),
      message(
        "m-titled",
        "thread-google",
        "Google",
        "Staff Software Engineer",
        "application_confirmation",
        6,
      ),
    ]);

    const body = await runScan(h);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].role).toBe("Staff Software Engineer");
    expect(body.threadGroupedCount).toBe(1);

    // AND THE ROW IS THE TITLED MESSAGE ITSELF, not the untitled one wearing
    // a borrowed role. approve-one reads the company and role it creates from
    // the message ROW, so an untitled id offered with a titled sibling's role
    // would show her one thing and create another.
    const stored = await pool.query<{ gmail_message_id: string }>(
      "SELECT gmail_message_id FROM email_import_messages WHERE id = $1",
      [body.rows[0].id],
    );
    expect(stored.rows[0].gmail_message_id).toBe("m-titled");

    expect((await approve(h, body.rows[0].id)).statusCode).toBe(201);
    expect(await applicationRows(h.userId)).toEqual([
      { company: "Google", role: "Staff Software Engineer" },
    ]);
  });

  it("offers the titled message whichever order the thread's mail arrived in", async () => {
    const h = await harness([
      message(
        "m-titled",
        "thread-google",
        "Google",
        "Staff Software Engineer",
        "application_confirmation",
        9,
      ),
      message("m-untitled", "thread-google", "Google", null, "application_confirmation", 6),
    ]);

    const body = await runScan(h);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].role).toBe("Staff Software Engineer");
  });

  it("does NOT retitle an application an earlier scan already created", async () => {
    // THE CAVEAT STEP 1 FLAGGED, and the line this implementation draws.
    // "The titled one wins" is a choice between a thread's UNCREATED
    // candidates. Once a row exists it is hers: there is no undo for a wrong
    // title, a role is half the match key, and the ticket says grouping
    // applies at creation and may not rewrite what she has approved. So the
    // later titled message is suppressed as belonging to an accounted-for
    // thread -- it does not reach in and rename her row.
    const h = await harness([
      message("m-untitled", "thread-google", "Google", null, "application_confirmation", 9),
    ]);
    const first = await runScan(h);
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0].role).toBeNull();
    const created = await approve(h, first.rows[0].id);
    expect(created.statusCode).toBe(201);
    const applicationId = (created.json() as { application: { id: string } }).application.id;

    // Now the TITLED message of the same thread arrives, and a later scan
    // reads it for the first time.
    h.mailbox.push(
      message(
        "m-titled",
        "thread-google",
        "Google",
        "Staff Software Engineer",
        "application_confirmation",
        6,
      ),
    );
    const second = await runScan(h);
    expect(h.classified).toEqual([
      "application_confirmation for Google (m-untitled)",
      "application_confirmation for Google (m-titled)",
    ]);

    // The titled message is read, believed, and offered NO row -- the thread
    // already has an application.
    expect(second.rows).toEqual([]);
    expect(second.threadGroupedCount).toBe(1);
    expect(second.approvedCount).toBe(1);

    // And her row keeps the role it was created with.
    const stored = await pool.query<{ role: string | null }>(
      "SELECT role FROM applications WHERE id = $1",
      [applicationId],
    );
    expect(stored.rows[0].role).toBeNull();
    expect(await applicationRows(h.userId)).toEqual([{ company: "Google", role: null }]);
  });
});

// ---------------------------------------------------------------------------
// 5. THE FOUR PROBES THE ADVERSARIAL REVIEW LANDED
//
// Every one of these loses a REAL application, and every one of them passed
// the first version of this file -- because the veto tests there stopped at
// `rows.length === 2` and never approved anything. The rule ran in the scan's
// grouping pass only; approve-one matched on the thread id alone and the
// cross-scan suppression did too. The three call sites now ask one function.
// ---------------------------------------------------------------------------

/** Inserts an already-examined, unapproved candidate row directly, so the
 * concurrency trials below do not need a scan each. Same column set as
 * test/email-thread-backfill.test.ts's seed. */
async function seedCandidate(
  userId: string,
  scanId: string,
  gmailMessageId: string,
  threadId: string | null,
  company: string,
  role: string | null,
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO email_import_messages
       (user_id, scan_id, gmail_message_id, thread_id, verdict, uncertain_reason, category,
        application_confidence, company, role, sender, sender_domain, received_at)
     VALUES ($1, $2, $3, $4, 'application', NULL, 'application_confirmation', 100,
             $5, $6, $7, $8, now())
     RETURNING id::text AS id`,
    [
      userId,
      scanId,
      gmailMessageId,
      threadId,
      company,
      role,
      `careers@${company.toLowerCase().replace(/[^a-z]/g, "")}.example`,
      `${company.toLowerCase().replace(/[^a-z]/g, "")}.example`,
    ],
  );
  return result.rows[0].id;
}

async function seedScan(userId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO email_import_scans (user_id, window_start, window_end, lookback_days)
     VALUES ($1, now() - interval '90 days', now(), 90)
     RETURNING id::text AS id`,
    [userId],
  );
  return result.rows[0].id;
}

describe("probe A: an in-thread prefix pair, APPROVED", () => {
  it("creates two applications, because the thread guard asks the same veto", async () => {
    // The first version offered two rows and then refused the second approval
    // with 200 `already_tracked` naming the OTHER application -- which the UI
    // renders as success. One application existed where two should, silently.
    const h = await harness([
      message("m-1", "thread-ats", "Healthie", "Staff Engineer", "application_confirmation", 9),
      message(
        "m-2",
        "thread-ats",
        "Healthie",
        "Staff Engineer, Automation",
        "application_confirmation",
        6,
      ),
    ]);

    const body = await runScan(h);
    expect(body.rows).toHaveLength(2);

    const first = await approve(h, body.rows[0].id);
    expect(first.statusCode).toBe(201);
    const second = await approve(h, body.rows[1].id);
    expect(second.statusCode, JSON.stringify(second.json())).toBe(201);

    expect(await applicationRows(h.userId)).toEqual([
      { company: "Healthie", role: "Staff Engineer" },
      { company: "Healthie", role: "Staff Engineer, Automation" },
    ]);
  });
});

describe("probe B: two employers in one thread, APPROVED", () => {
  it("creates both, rather than refusing the second as a duplicate of the first", async () => {
    const h = await harness([
      message("m-1", "thread-forward", "Stripe", null, "application_confirmation", 9),
      message("m-2", "thread-forward", "GitLab", null, "application_confirmation", 6),
    ]);

    const body = await runScan(h);
    expect(body.rows.map((row) => row.company)).toEqual(["Stripe", "GitLab"]);
    for (const row of body.rows) {
      const result = await approve(h, row.id);
      expect(result.statusCode, JSON.stringify(result.json())).toBe(201);
    }
    expect(await applicationRows(h.userId)).toEqual([
      { company: "GitLab", role: null },
      { company: "Stripe", role: null },
    ]);
  });
});

describe("probe E: a cross-scan prefix pair", () => {
  it("OFFERS the second role rather than suppressing it on the thread id alone", async () => {
    // The worst of the four, because it was invisible: `rows: []`,
    // `pendingCount: 0`, and a tally in `threadGroupedCount` -- a real
    // application dropped with nothing anywhere she could see it.
    const h = await harness([
      message("m-1", "thread-ats", "Healthie", "Staff Engineer", "application_confirmation", 20),
    ]);
    const first = await runScan(h);
    expect(first.rows).toHaveLength(1);
    const created = await approve(h, first.rows[0].id);
    expect(created.statusCode).toBe(201);

    // The second role arrives in the SAME thread, read by a later scan.
    h.mailbox.push(
      message(
        "m-2",
        "thread-ats",
        "Healthie",
        "Staff Engineer, Automation",
        "application_confirmation",
        2,
      ),
    );
    const second = await runScan(h);

    expect(second.rows).toHaveLength(1);
    expect(second.rows[0].role).toBe("Staff Engineer, Automation");
    expect(second.threadGroupedCount).toBe(0);
    expect(await pendingCount(h)).toBe(1);

    const alsoCreated = await approve(h, second.rows[0].id);
    expect(alsoCreated.statusCode, JSON.stringify(alsoCreated.json())).toBe(201);
    expect(await applicationRows(h.userId)).toEqual([
      { company: "Healthie", role: "Staff Engineer" },
      { company: "Healthie", role: "Staff Engineer, Automation" },
    ]);
  });

  it("still suppresses a cross-scan message the existing row COULD be about", async () => {
    // The other side of the same condition, and the behaviour probe E must not
    // be allowed to undo: an untitled sibling of an approved untitled row is
    // still one conversation, still one application.
    const h = await harness([
      message("m-1", "thread-ats", "Healthie", null, "application_confirmation", 20),
    ]);
    const first = await runScan(h);
    expect((await approve(h, first.rows[0].id)).statusCode).toBe(201);

    h.mailbox.push(message("m-2", "thread-ats", "Healthie", null, "application_confirmation", 2));
    const second = await runScan(h);
    expect(second.rows).toEqual([]);
    expect(second.threadGroupedCount).toBe(1);
    expect(await pendingCount(h)).toBe(0);
    expect(await applicationRows(h.userId)).toEqual([{ company: "Healthie", role: null }]);
  });

  it("does not re-offer a third message once a thread holds two applications", async () => {
    // MEASURED, and it is ed55128's rule rather than this one that catches it:
    // a third message naming a role one of the two applications already has
    // matches `sameApplication` EXACTLY, so the per-message loop consumes it
    // as `alreadyTrackedCount` before the grouping pass ever sees it -- which
    // is why `threadGroupedCount` is 0 here and not 1. Asserted rather than
    // assumed, because the first version of this test assumed 1 and the real
    // answer is more reassuring: the match key already covered this case, and
    // probe E's fix did not open a hole in it.
    const h = await harness([
      message("m-1", "thread-ats", "Healthie", "Staff Engineer", "application_confirmation", 20),
      message(
        "m-2",
        "thread-ats",
        "Healthie",
        "Staff Engineer, Automation",
        "application_confirmation",
        18,
      ),
    ]);
    const first = await runScan(h);
    expect(first.rows).toHaveLength(2);
    for (const row of first.rows) expect((await approve(h, row.id)).statusCode).toBe(201);

    // A third message naming the SECOND of the two roles.
    h.mailbox.push(
      message(
        "m-3",
        "thread-ats",
        "Healthie",
        "Staff Engineer, Automation",
        "application_confirmation",
        2,
      ),
    );
    const second = await runScan(h);
    expect(second.rows).toEqual([]);
    expect(second.alreadyTrackedCount).toBe(1);
    expect(second.statusUnchangedCount).toBe(1);
    expect(second.threadGroupedCount).toBe(0);
    expect(await applicationRows(h.userId)).toHaveLength(2);
  });

  it("suppresses an UNTITLED third message against a thread holding two applications", async () => {
    // THIS is the case grouping owns, and the one the map's list-per-thread
    // exists for: an unknown role never dedups (a4a782c), so ed55128's rule
    // returns nothing and the message would otherwise become a third row.
    const h = await harness([
      message("m-1", "thread-ats", "Healthie", "Staff Engineer", "application_confirmation", 20),
      message(
        "m-2",
        "thread-ats",
        "Healthie",
        "Staff Engineer, Automation",
        "application_confirmation",
        18,
      ),
    ]);
    const first = await runScan(h);
    expect(first.rows).toHaveLength(2);
    for (const row of first.rows) expect((await approve(h, row.id)).statusCode).toBe(201);

    h.mailbox.push(message("m-3", "thread-ats", "Healthie", null, "application_confirmation", 2));
    const second = await runScan(h);
    expect(second.rows).toEqual([]);
    expect(second.threadGroupedCount).toBe(1);
    expect(second.alreadyTrackedCount).toBe(0);
    expect(await applicationRows(h.userId)).toHaveLength(2);
  });
});

describe("two tabs approving two messages of one thread", () => {
  it("pins the lock semantics: per-row does NOT serialise, thread-wide DOES", async () => {
    // THE DETERMINISTIC INTERLEAVE, in the style of step 2's race tests, and
    // it states the defect and the fix as one measurement rather than
    // inferring either from an outcome. It runs the two lock statements
    // DIRECTLY, so it is documentation of the premise rather than a detector
    // of the production code -- the 15-trial test below is the detector, and
    // reverting the fix fails that one, not this one.
    const user = await createUser(`lock-${Math.random().toString(36).slice(2)}@example.com`);
    const scanId = await seedScan(user.id);
    const a = await seedCandidate(user.id, scanId, "g-a", "thread-ats", "Toast", null);
    const b = await seedCandidate(user.id, scanId, "g-b", "thread-ats", "Toast", null);
    expect(a).not.toBe(b);

    const lockOneRow = "SELECT id FROM email_import_messages WHERE id = $1 FOR UPDATE";
    const lockThread = `SELECT id FROM email_import_messages
       WHERE user_id = $1 AND thread_id = $2 ORDER BY id ASC FOR UPDATE`;

    /** Runs `sql` on a second connection with a short lock_timeout, and
     * reports the SQLSTATE if it could not take the lock. 55P03 is
     * lock_not_available. */
    async function contend(sql: string, params: unknown[]): Promise<string | null> {
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await other.query("SET LOCAL lock_timeout = '250ms'");
        try {
          await other.query(sql, params);
          return null;
        } catch (err) {
          return (err as { code?: string }).code ?? "unknown";
        } finally {
          await other.query("ROLLBACK");
        }
      } finally {
        other.release();
      }
    }

    const held = await pool.connect();
    try {
      // ---- THE DEFECT: two per-row locks on one thread do not contend ----
      await held.query("BEGIN");
      await held.query(lockOneRow, [a]);
      expect(await contend(lockOneRow, [b])).toBeNull();
      await held.query("ROLLBACK");

      // ---- THE FIX: the thread-wide lock covers both rows, so it does ----
      await held.query("BEGIN");
      const rows = await held.query(lockThread, [user.id, "thread-ats"]);
      expect(rows.rows).toHaveLength(2);
      expect(await contend(lockThread, [user.id, "thread-ats"])).toBe("55P03");
      await held.query("ROLLBACK");
    } finally {
      held.release();
    }
  });

  it("creates exactly one application when both approvals run concurrently", async () => {
    // The end-to-end form of the same claim, over the REAL approve path. The
    // review measured 15 of 15 trials producing two applications before the
    // fix; the assertion here is on the invariant, not on which client wins.
    const user = await createUser(`race-${Math.random().toString(36).slice(2)}@example.com`);
    const scanId = await seedScan(user.id);

    for (let trial = 0; trial < 15; trial += 1) {
      const threadId = `thread-${trial}`;
      const a = await seedCandidate(user.id, scanId, `a-${trial}`, threadId, "Toast", null);
      const b = await seedCandidate(user.id, scanId, `b-${trial}`, threadId, "Toast", null);

      const results = await Promise.all(
        [a, b].map((messageRowId) =>
          approveEmailImportCandidate({
            userId: user.id,
            messageRowId,
            company: "Toast",
            role: null,
            status: "applied",
            rawNote: "Imported from email (application_confirmation)",
          }),
        ),
      );

      const outcomes = results.map((r) => r.outcome).sort();
      expect(outcomes, `trial ${trial}`).toEqual(["created", "duplicate"]);

      const created = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM applications a
         JOIN email_import_messages m ON m.application_id = a.id
         WHERE m.user_id = $1 AND m.thread_id = $2`,
        [user.id, threadId],
      );
      expect(Number(created.rows[0].n), `trial ${trial}`).toBe(1);
    }
  });
});
