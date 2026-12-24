import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createSession, createUser, getCurrentApplicationStatus } from "../src/db/queries.js";
import {
  EMAIL_CATEGORIES,
  type EmailApplicationClassifier,
  type EmailCategory,
  type EmailReading,
  decideFromReading,
} from "../src/email/classifier.js";
import type { GmailClient, GmailMessageIdPage } from "../src/integrations/google/gmail/client.js";
import type { GmailMessage } from "../src/integrations/google/gmail/message.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// TICKET 762db9a, EPIC 4ac17ee: THE SCAN CREATES APPLICATIONS INSTEAD OF
// OFFERING CANDIDATES.
//
// Nicole, 2026-12-23, after standing in front of the 120b610 prototype: "this
// is the way i want to go, and im ready for the backend to match."
//
// --------------------------------------------------------------------
// WHY THIS FILE EXISTS SEPARATELY FROM THE OTHER THREE EMAIL SUITES
// --------------------------------------------------------------------
//
// test/email-import.test.ts owns the endpoints, test/email-status-updates.ts
// owns the status rule and test/email-thread-grouping.ts owns grouping. All
// three were migrated to the inversion and all three still make the claims
// they always made. What NONE of them could make is the claim this ticket is
// actually about, because before the inversion it could not happen:
//
//   THE CREATE PATH AND THE STATUS PATH NOW INTERACT INSIDE ONE REQUEST.
//
// Before, a human stood between them. An email created an application only
// when she pressed Approve, so "a rejection for an application this same scan
// is about to create" was not a situation that existed -- the status half
// looked at a tracker she had curated, one click at a time. Now the scan
// creates and then re-reads its own writes, and the four situations below are
// Nicole's own instruction ("we need to have a situation where its relevant")
// built rather than reasoned about.
//
// --------------------------------------------------------------------
// WHAT THE RISK INVERSION MEANS FOR WHAT THESE TESTS ARE FOR
// --------------------------------------------------------------------
//
// A misclassification used to cost her a row she declined to approve. It now
// WRITES INTO THE TRACKER she uses to know what is real. She accepted that
// knowingly, because removal became cheap. But ed55128's dedupe, 7e57bb7's
// thread grouping and the status-update path stopped being safety nets and
// became the only thing between a noisy mailbox and her tracker. Every test
// here is an assertion about one of those three doing that job with nobody
// behind it.
//
// Runs against a REAL Postgres, for the reason the other three do: every claim
// here IS the database -- how many application rows exist, which status each
// carries, which message carries which application id. NOTHING HERE TALKS TO
// GMAIL OR TO ANTHROPIC; both are injected through buildApp's own seams, and
// the classifier double runs its distributions through the REAL
// decideFromReading so the applied/not-applied policy exercised is ce48a37's
// rather than a copy of it.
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
      `email-import-create-on-scan.test.ts needs a real Postgres migrated through 1798600000000. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it.`,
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

/** Model-authored text derived from a private email -- distinctive so a leak
 * into a response is unmistakable. Same sentinel, same reason, as the other
 * email-import suites. */
const EVIDENCE_SENTINEL = "EVIDENCE-SENTENCE-THAT-MUST-NEVER-BE-STORED";

function hoursBefore(hours: number): Date {
  return new Date(NOW.getTime() - hours * 3_600_000);
}

function distribution(
  weights: Partial<Record<EmailCategory, number>>,
): Record<EmailCategory, number> {
  const out = {} as Record<EmailCategory, number>;
  for (const category of EMAIL_CATEGORIES) out[category] = 0;
  return { ...out, ...weights };
}

type FakeCategory = "application_confirmation" | "application_rejection" | "uncertain";

interface FakeMessage {
  id: string;
  /** Gmail's own statement about which messages are one conversation. Set
   * explicitly on every fixture, never derived from the id: whether two
   * messages share a thread is half of what this file is testing. */
  threadId: string;
  company: string;
  role: string | null;
  category: FakeCategory;
  /**
   * HOURS BEFORE NOW. Every fixture uses a DISTINCT value, deliberately: the
   * scan reads its stored messages `received_at ASC, id ASC`, and `id` is a
   * random uuid, so two messages sharing a received_at would order
   * non-deterministically and the order tests below would be flaky rather than
   * wrong. Hours rather than days so a whole conversation fits inside one
   * realistic afternoon.
   */
  hoursAgo: number;
}

function msg(
  id: string,
  threadId: string,
  company: string,
  role: string | null,
  category: FakeCategory,
  hoursAgo: number,
): FakeMessage {
  return { id, threadId, company, role, category, hoursAgo };
}

function subjectOf(m: FakeMessage): string {
  return `${m.category} for ${m.company} (${m.id})`;
}

function readingOf(m: FakeMessage): EmailReading {
  if (m.category === "uncertain") {
    // Split straight across the line: 50 on the applied side, 50 off it.
    // decideFromReading calls this `uncertain` with reason low_confidence.
    return {
      categoryConfidence: distribution({ application_confirmation: 50, recruiter_outreach: 50 }),
      company: m.company,
      role: m.role,
      evidence: EVIDENCE_SENTINEL,
    };
  }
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
  /** One entry per classify() call that reached a reading -- the count that
   * matters for "no new Anthropic call for an already-examined message". */
  classified: string[];
  /** Ids passed to getMessage, in order. */
  fetched: string[];
}

const activeApps: FastifyInstance[] = [];

afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    await app?.close();
  }
});

interface HarnessOptions {
  /**
   * THE ORDER GMAIL HANDS THE IDS BACK, by fixture id. Defaults to the order
   * the fixtures were written in.
   *
   * Exists for scenario 4. Gmail documents no ordering guarantee and a real
   * mailbox is free to return a thread's mail newest-first, oldest-first, or
   * interleaved with everything else -- so any outcome that depends on it is a
   * defect that is invisible until the day a mailbox answers the other way
   * round.
   */
  listOrder?: readonly string[];
  /**
   * HOW MANY MESSAGES ONE REQUEST READS -- buildApp's own seam, defaulting to
   * MESSAGE_BUDGET_PER_REQUEST (25).
   *
   * Set to 1 by the straddle tests below. A real first scan of a real mailbox
   * is a few hundred emails and therefore MANY requests, so a thread whose
   * messages land in different steps is the ordinary case and not a contrived
   * one -- this lever is the only way to reach it without a 26-message
   * fixture.
   */
  messageBudget?: number;
}

async function harness(
  messages: readonly FakeMessage[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const user = await createUser(`create-on-scan-${Math.random().toString(36).slice(2)}@x.example`);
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
    fetched: [],
  };

  const order =
    options.listOrder === undefined ? messages.map((m) => m.id) : [...options.listOrder];
  // A listOrder that forgets a message would silently shrink the mailbox and
  // make a test pass for the wrong reason.
  expect([...order].sort(), "listOrder must name every fixture exactly once").toEqual(
    messages.map((m) => m.id).sort(),
  );

  const client: GmailClient = {
    async listMessageIds(): Promise<GmailMessageIdPage> {
      return { messageIds: order, pagesFetched: 1, capped: false, nextPageToken: null };
    },
    async getMessage(messageId: string): Promise<GmailMessage> {
      h.fetched.push(messageId);
      const found = messages.find((m) => m.id === messageId);
      if (found === undefined) throw new Error(`fake mailbox has no message ${messageId}`);
      return {
        id: found.id,
        threadId: found.threadId,
        sender: `${found.company} Careers <careers@${found.company.toLowerCase().replace(/[^a-z]/g, "")}.example>`,
        subject: subjectOf(found),
        receivedAt: hoursBefore(found.hoursAgo),
        bodyText: `body of ${subjectOf(found)}`,
      };
    },
  };

  const classifier: EmailApplicationClassifier = {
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
    ...(options.messageBudget === undefined
      ? {}
      : { emailImportMessageBudget: options.messageBudget }),
  });
  activeApps.push(h.app);
  return h;
}

/** The scan response as these tests read it off the wire -- declared here, not
 * imported from the implementation, so a renamed field fails instead of being
 * followed silently. */
interface ScanJson {
  scanId: string;
  rows: Array<{ id: string; company: string; role: string | null; suggestedStatus: string }>;
  createdApplications: Array<{
    messageId: string;
    applicationId: string;
    company: string;
    role: string | null;
    status: string;
  }>;
  createdCount: number;
  uncertainRows: Array<{
    id: string;
    company: string | null;
    role: string | null;
    sender: string;
    senderDomain: string | null;
    receivedAt: string;
    category: string;
    applicationConfidence: number;
    reason: string | null;
  }>;
  uncertainCount: number;
  approvedCount: number;
  alreadyTrackedCount: number;
  threadGroupedCount: number;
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

/** Runs a whole scan, with `createdApplications` accumulated across every
 * request of the walk -- the field is scoped to the request that created (see
 * its own comment on the response), so the union is the test's view of "what
 * this scan created". */
async function runScan(h: Harness): Promise<ScanJson> {
  let body = (
    await h.app.inject({
      method: "POST",
      url: "/email-import/scan",
      headers: { cookie: h.cookie },
      payload: {},
    })
  ).json() as ScanJson;
  const created = [...body.createdApplications];
  for (let i = 0; i < 20 && body.complete !== true; i += 1) {
    body = (
      await h.app.inject({
        method: "POST",
        url: "/email-import/scan/resume",
        headers: { cookie: h.cookie },
        payload: {},
      })
    ).json() as ScanJson;
    created.push(...body.createdApplications);
  }
  expect(body.complete, "scan did not finish within 20 resume requests").toBe(true);
  return { ...body, createdApplications: created, createdCount: created.length };
}

/** Every application this user has, with its current status -- the tracker as
 * she would see it. */
async function tracker(
  userId: string,
): Promise<Array<{ company: string; role: string | null; status: string | null }>> {
  const rows = await pool.query<{ id: string; company: string; role: string | null }>(
    "SELECT id::text AS id, company, role FROM applications WHERE user_id = $1 ORDER BY company ASC, role ASC NULLS FIRST",
    [userId],
  );
  const out: Array<{ company: string; role: string | null; status: string | null }> = [];
  for (const row of rows.rows) {
    out.push({
      company: row.company,
      role: row.role,
      status: await getCurrentApplicationStatus(row.id),
    });
  }
  return out;
}

/** One application's status events, oldest first -- the timeline, which is
 * what scenario 1's decision is actually about. */
async function timelineOf(applicationId: string): Promise<Array<{ status: string }>> {
  const rows = await pool.query<{ status: string }>(
    "SELECT status FROM status_events WHERE application_id = $1 ORDER BY detected_at ASC, id ASC",
    [applicationId],
  );
  return rows.rows;
}

// ===========================================================================
// SCENARIO 1: A REJECTION FOR AN APPLICATION THAT DOES NOT EXIST YET
// ===========================================================================

/**
 * THE DECISION, AND THE ARGUMENT FOR IT.
 *
 * The question the ticket asks: does such an email create an application
 * ALREADY AT `rejected`, or create one and then move it? Either could have been
 * right. It creates it already rejected, and these are the three reasons, in
 * the order they decided it:
 *
 *  1. THE TIMELINE WOULD BE A FICTION. `status_events` is a record of what
 *     happened, served back by GET /applications and rendered as her history.
 *     Creating at `applied` writes an event saying she applied -- stamped with
 *     the moment the rejection was read, carrying a `raw_note` this process
 *     invented, for an application nothing in the mailbox says anything about
 *     except that it ended. A row with one honest event beats a row with one
 *     honest event and one made up to precede it.
 *
 *  2. IT WOULD BREAK THE OWNERSHIP RULE IT PRETENDS TO FOLLOW. Nicole's rule
 *     is "no email is ever eligible for both" -- create OR update, never both.
 *     The move would have to be made by the very message that created the row,
 *     and `isStatusEligibleMessage` refuses exactly that (`applicationId ===
 *     null`). So create-then-move cannot be reached through the status path at
 *     all; it would need a second, private mutation that bypasses the rule
 *     every other status change in this feature goes through.
 *
 *  3. IT IS WHAT THE SHIPPED RULE ALREADY SAID. `statusForCategory` has mapped
 *     `application_rejection` to `rejected` since the create path existed, and
 *     approve-one created at that status for a month. Carrying it forward
 *     unchanged is this ticket's own instruction, and the inversion changed who
 *     presses the button, not what one email means.
 *
 * THE COST, STATED RATHER THAN DISCOVERED: her tracker gains a row she never
 * saw as live, which can read as "where did this rejected application come
 * from". That is the inversion's bargain, not a defect of this choice --
 * the alternative shows the same row with a fabricated history attached.
 */
describe("scenario 1: a rejection for an application the tracker does not have", () => {
  it("creates it ALREADY REJECTED, with one honest status event and no invented 'applied'", async () => {
    const h = await harness([
      msg("m-rej", "thread-ats", "Dropbox", "Staff Engineer", "application_rejection", 5),
    ]);

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Dropbox",
      role: "Staff Engineer",
      status: "rejected",
    });
    expect(body.rows).toEqual([]);
    // Nothing was MOVED: the email created, and a created row is not also a
    // status update. One email, one job.
    expect(body.statusUpdates).toEqual([]);
    expect(body.statusChoices).toEqual([]);
    expect(body.statusUnchangedCount).toBe(0);

    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);

    // THE ASSERTION THAT PINS THE DECISION: exactly one event, and it is the
    // rejection. A create-then-move implementation passes every assertion above
    // and fails this one, which is why it is here.
    const applicationId = body.createdApplications[0].applicationId;
    expect(await timelineOf(applicationId)).toEqual([{ status: "rejected" }]);

    const note = await pool.query<{ raw_note: string | null; source: string }>(
      "SELECT raw_note, source FROM status_events WHERE application_id = $1",
      [applicationId],
    );
    expect(note.rows).toEqual([
      { raw_note: "Imported from email (application_rejection)", source: "email" },
    ]);
  });

  it("does not let the creating message also move the status it was created at", async () => {
    // The other half of "one email, one job", checked across requests: a later
    // read of the same scan must not notice that there is now a Dropbox
    // application its own rejection could be about.
    const h = await harness([
      msg("m-rej", "thread-ats", "Dropbox", "Staff Engineer", "application_rejection", 5),
    ]);
    const first = await runScan(h);
    const applicationId = first.createdApplications[0].applicationId;

    const again = (
      await h.app.inject({
        method: "POST",
        url: "/email-import/scan/resume",
        headers: { cookie: h.cookie },
        payload: {},
      })
    ).json() as ScanJson;

    expect(again.createdApplications).toEqual([]);
    expect(again.statusUpdates).toEqual([]);
    expect(again.approvedCount).toBe(1);
    expect(await timelineOf(applicationId)).toEqual([{ status: "rejected" }]);
  });
});

// ===========================================================================
// SCENARIO 2: A CONFIRMATION AND A REJECTION FOR THE SAME JOB, ONE SCAN,
// ONE THREAD
// ===========================================================================

describe("scenario 2: a confirmation and a rejection in one thread, one scan", () => {
  it("ends as ONE application at the correct final status, inside a single request", async () => {
    // The ATS receipt and the later "we're moving forward with other
    // candidates", which is the commonest shape in a real mailbox. Grouping
    // collapses the conversation to one application; the suppressed sibling is
    // suppressed as a ROW and not as a MESSAGE, so it still gets to act.
    const h = await harness([
      msg("m-conf", "thread-ats", "Dropbox", "Staff Engineer", "application_confirmation", 50),
      msg("m-rej", "thread-ats", "Dropbox", "Staff Engineer", "application_rejection", 5),
    ]);

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(1);
    const applicationId = body.createdApplications[0].applicationId;
    // Created from the CONFIRMATION (the thread's oldest candidate opens the
    // group), so it is born `applied`...
    expect(body.createdApplications[0].status).toBe("applied");
    // ...and the rejection moves it, in the SAME request. Before the inversion
    // this took an approve plus another press of resume -- see
    // settleEmailImportScan on why the second status pass has to be here now.
    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0]).toMatchObject({ applicationId, status: "rejected" });

    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
    // Both events, in the order the mail says they happened.
    expect(await timelineOf(applicationId)).toEqual([
      { status: "applied" },
      { status: "rejected" },
    ]);
    expect(body.rows).toEqual([]);
    expect(body.examinedCount).toBe(2);
  });

  it("collapses the conversation when the rejection names no title -- where dedupe cannot help", async () => {
    // THE GROUPING-ONLY CASE, and it is here because the test above does not
    // isolate grouping: with the same known title on both messages, ed55128's
    // dedupe would refuse the second create even if grouping were removed
    // entirely, so the end state would survive the loss. Measured, not
    // assumed -- breaking `canShareThreadGroup` leaves the test above green.
    //
    // An UNTITLED sibling removes that cover: a null role never dedups
    // (a4a782c's central guarantee -- two untitled emails from one employer
    // are two applications until proven otherwise), so 7e57bb7's thread id is
    // the only evidence that these two are one application, and grouping is
    // the only thing standing between her tracker and a titled Dropbox row
    // plus an untitled rejected one for an application she made once. That is
    // Nicole's own measured Dropbox bug.
    const h = await harness([
      msg("m-conf", "thread-ats", "Dropbox", "Staff Engineer", "application_confirmation", 50),
      msg("m-rej", "thread-ats", "Dropbox", null, "application_rejection", 5),
    ]);

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Dropbox",
      role: "Staff Engineer",
      status: "applied",
    });
    // Dedupe genuinely did NOT do this: the untitled rejection matches no
    // application under the match key, which is why it could have become a
    // second row.
    expect(body.alreadyTrackedCount).toBe(0);
    // And the suppressed sibling still acted, through the widened status path.
    expect(body.statusUpdates.map((u) => u.status)).toEqual(["rejected"]);
    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
  });
});

// ===========================================================================
// SCENARIO 3: THE SAME COMPANY AND ROLE IN TWO DIFFERENT THREADS
// ===========================================================================

describe("scenario 3: a confirmation and a rejection for one job, in two threads", () => {
  it("still ends as ONE application -- grouping cannot help, so dedupe has to hold", async () => {
    // THE FAILURE THAT WOULD REACH HER TRACKER. These are two conversations by
    // Gmail's own reckoning, so 7e57bb7's grouping is powerless here and it is
    // ed55128's match key alone that stops a second row -- re-run inside
    // approveEmailImportCandidate's transaction, against the application the
    // first iteration of the create loop had just committed and which the
    // in-memory candidate list cannot see.
    const h = await harness([
      msg("m-conf", "thread-ats", "Dropbox", "Staff Engineer", "application_confirmation", 50),
      msg("m-rej", "thread-recruiter", "Dropbox", "Staff Engineer", "application_rejection", 5),
    ]);

    const body = await runScan(h);

    // ONE application, from two messages in two threads.
    expect(body.createdApplications).toHaveLength(1);
    const applicationId = body.createdApplications[0].applicationId;
    expect(body.createdApplications[0].status).toBe("applied");
    // Grouping is NOT what did it -- the two are not one conversation.
    expect(body.threadGroupedCount).toBe(0);
    // The rejection then acts through the ordinary status path.
    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0]).toMatchObject({ applicationId, status: "rejected" });

    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
    expect(await timelineOf(applicationId)).toEqual([
      { status: "applied" },
      { status: "rejected" },
    ]);
    expect(body.rows).toEqual([]);
  });

  it("creates two applications when the two threads are two genuinely different roles", async () => {
    // THE POSITIVE CONTROL for the test above, and the regression that must not
    // happen: dedupe holding is only correct when the two really are the same
    // application. ed55128 measured eleven distinct Affirm roles, and every
    // collision in her real data came from matching too LOOSELY.
    const h = await harness([
      msg("m-a", "thread-a", "Affirm", "Senior Backend Engineer", "application_confirmation", 50),
      msg("m-b", "thread-b", "Affirm", "Staff Product Designer", "application_confirmation", 5),
    ]);

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(2);
    expect(await tracker(h.userId)).toEqual([
      { company: "Affirm", role: "Senior Backend Engineer", status: "applied" },
      { company: "Affirm", role: "Staff Product Designer", status: "applied" },
    ]);
  });
});

// ===========================================================================
// SCENARIO 4: ORDER INDEPENDENCE -- THE NASTY ONE
// ===========================================================================

/**
 * IF THE OUTCOME DEPENDS ON THE ORDER GMAIL HAPPENS TO RETURN MESSAGES IN,
 * THAT IS A DEFECT, AND IT IS INVISIBLE UNTIL A MAILBOX ANSWERS THE OTHER WAY
 * ROUND.
 *
 * "Order" means two different things here and the ticket's scenario needs both,
 * so both are varied, independently, across all four combinations:
 *
 *  - LISTING ORDER: which id Gmail's messages.list hands back first, and
 *    therefore which message is fetched, classified and INSERTED first. Gmail
 *    documents no guarantee; the fixtures below flip it.
 *  - RECEIVED ORDER: which message is older. This is the one that actually
 *    selects the thread group's representative (groups are opened by the first
 *    candidate in `received_at ASC` order), so flipping it genuinely changes
 *    WHICH message creates the application and at WHICH status -- a rejection
 *    first means the row is born `rejected` and the confirmation is then
 *    refused as an illegal transition out of a terminal status; a confirmation
 *    first means the row is born `applied` and the rejection moves it.
 *
 * BOTH ROLES ARE THE SAME AND BOTH ARE KNOWN, on purpose. The titled-wins rule
 * would otherwise decide the representative for us and hide the received-order
 * variable behind it, which is the shape test/email-thread-grouping.test.ts
 * already covers. Equal titles put the choice back on the order.
 *
 * The end state must be identical in all four: one application at `rejected`.
 * The ROUTE there differs, and that is fine and is asserted too -- what must
 * not differ is where she ends up.
 */
describe("scenario 4: the end state does not depend on the order mail arrives in", () => {
  const CONFIRMATION_FIRST = [
    msg("m-conf", "thread-ats", "Dropbox", "Staff Engineer", "application_confirmation", 50),
    msg("m-rej", "thread-ats", "Dropbox", "Staff Engineer", "application_rejection", 5),
  ] as const;
  const REJECTION_FIRST = [
    msg("m-rej", "thread-ats", "Dropbox", "Staff Engineer", "application_rejection", 50),
    msg("m-conf", "thread-ats", "Dropbox", "Staff Engineer", "application_confirmation", 5),
  ] as const;

  for (const received of [
    { name: "the confirmation is older", messages: CONFIRMATION_FIRST, bornAt: "applied" },
    { name: "the REJECTION is older", messages: REJECTION_FIRST, bornAt: "rejected" },
  ]) {
    for (const listed of [
      { name: "Gmail lists the confirmation first", order: ["m-conf", "m-rej"] },
      { name: "Gmail lists the REJECTION first", order: ["m-rej", "m-conf"] },
    ]) {
      it(`ends at rejected when ${received.name} and ${listed.name}`, async () => {
        const h = await harness([...received.messages], { listOrder: listed.order });

        const body = await runScan(h);

        // ONE application, whichever way round the mail came.
        expect(body.createdApplications).toHaveLength(1);
        const applicationId = body.createdApplications[0].applicationId;
        expect(await tracker(h.userId)).toEqual([
          { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
        ]);
        expect(body.rows).toEqual([]);
        expect(body.examinedCount).toBe(2);

        // THE ROUTE DIFFERS AND THE DESTINATION DOES NOT, which is the precise
        // claim: the received order decides which message creates, and the
        // other message is then either a status update or a refused one.
        expect(body.createdApplications[0].status).toBe(received.bornAt);
        if (received.bornAt === "applied") {
          expect(body.statusUpdates.map((u) => u.status)).toEqual(["rejected"]);
          expect(body.statusUnchangedCount).toBe(0);
          expect(await timelineOf(applicationId)).toEqual([
            { status: "applied" },
            { status: "rejected" },
          ]);
        } else {
          // The confirmation cannot move a terminal status, and is counted
          // rather than dropped -- the response's arithmetic still adds up.
          expect(body.statusUpdates).toEqual([]);
          expect(body.statusUnchangedCount).toBe(1);
          expect(await timelineOf(applicationId)).toEqual([{ status: "rejected" }]);
        }
      });
    }
  }

  it("ends at rejected in BOTH received orders when the two are in different threads", async () => {
    // Scenario 3's shape, order-flipped: here it is dedupe rather than grouping
    // that holds the second message back, so the order test has to be run
    // against it separately. Both orders, one application, same final status.
    for (const order of [
      {
        name: "confirmation older",
        messages: [
          msg("m-conf", "thread-a", "Dropbox", "Staff Engineer", "application_confirmation", 50),
          msg("m-rej", "thread-b", "Dropbox", "Staff Engineer", "application_rejection", 5),
        ],
        bornAt: "applied",
      },
      {
        name: "rejection older",
        messages: [
          msg("m-rej", "thread-b", "Dropbox", "Staff Engineer", "application_rejection", 50),
          msg("m-conf", "thread-a", "Dropbox", "Staff Engineer", "application_confirmation", 5),
        ],
        bornAt: "rejected",
      },
    ]) {
      await truncateTestTables(pool, [
        "users",
        "applications",
        "status_events",
        "sessions",
        "email_import_scans",
        "email_import_messages",
        "google_oauth_tokens",
      ]);
      const h = await harness(order.messages);
      const body = await runScan(h);

      expect(body.createdApplications, order.name).toHaveLength(1);
      expect(body.createdApplications[0].status, order.name).toBe(order.bornAt);
      expect(body.threadGroupedCount, order.name).toBe(0);
      expect(await tracker(h.userId)).toEqual([
        { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
      ]);
    }
  });
});

// ===========================================================================
// SCENARIO 4b: A THREAD THAT STRADDLES A STEP BOUNDARY
// ===========================================================================

/**
 * THE DEFECT THIS SUITE'S ADVERSARIAL REVIEW FOUND, AND THE REASON SCENARIO 4
 * ABOVE WAS NOT ENOUGH.
 *
 * Every test above runs a mailbox small enough to finish in ONE request, so
 * the grouping pass always saw the whole thread at once. A real first scan is
 * a few hundred emails and therefore many requests -- and the original fix
 * created at the end of EVERY step, so a thread split across two steps was
 * collapsed against a row that was already committed. In-scan grouping is the
 * only layer that picks a thread's REPRESENTATIVE; the transactional guard can
 * only refuse a duplicate, never go back and choose the better message.
 *
 * GMAIL LISTS NEWEST FIRST, so this is the COMMON order, not the unlucky one:
 * a thread's untitled rejection is read before its older titled confirmation.
 * Measured with a budget of 1 on Nicole's real Dropbox shape --
 * `Dropbox / Staff Engineer / rejected` in one step, `Dropbox / NULL /
 * rejected` in two. The title is lost permanently, because grouping applies at
 * creation and never retitles a row that exists. This plausibly accounts for
 * part of her measured 26% untitled applications.
 *
 * The fix is in settleEmailImportScan: the status pass still runs every step,
 * the CREATE phase waits for `isEmailImportScanComplete`. These two tests are
 * the regression, and they use the same `emailImportMessageBudget` lever the
 * review used -- a one-step control beside each multi-step case, so a green
 * result cannot come from the fixture being wrong rather than the code being
 * right.
 */
describe("scenario 4b: a thread split across two scan requests", () => {
  /** Nicole's measured Dropbox shape: an older TITLED confirmation and a newer
   * UNTITLED rejection in one conversation. Gmail returns the newer one first.
   */
  const DROPBOX_STRADDLE = [
    msg("m-conf", "thread-ats", "Dropbox", "Staff Engineer", "application_confirmation", 50),
    msg("m-rej", "thread-ats", "Dropbox", null, "application_rejection", 5),
  ] as const;

  it("keeps the thread's job title when its two messages land in different steps", async () => {
    const h = await harness([...DROPBOX_STRADDLE], {
      // Gmail's own order: newest first, so the untitled rejection is read
      // before the titled confirmation.
      listOrder: ["m-rej", "m-conf"],
      messageBudget: 1,
    });

    const body = await runScan(h);

    // TWO REQUESTS, and the second one is where everything is created.
    expect(h.classified).toHaveLength(2);
    expect(body.examinedCount).toBe(2);

    // ONE application, and IT KEPT ITS TITLE. Before the fix this was
    // `Dropbox / null`, permanently.
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Dropbox",
      role: "Staff Engineer",
      status: "applied",
    });
    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
    expect(await timelineOf(body.createdApplications[0].applicationId)).toEqual([
      { status: "applied" },
      { status: "rejected" },
    ]);
    expect(body.rows).toEqual([]);
  });

  it("reaches the identical end state in ONE step -- the control", async () => {
    // THE CONTROL THE REGRESSION LEANS ON. Same fixture, same listing order,
    // one request. If this and the test above ever disagree, the step boundary
    // is doing something again.
    const h = await harness([...DROPBOX_STRADDLE], { listOrder: ["m-rej", "m-conf"] });

    const body = await runScan(h);

    expect(h.classified).toHaveLength(2);
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Dropbox",
      role: "Staff Engineer",
      status: "applied",
    });
    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
  });

  /**
   * THE EQUAL-TITLES VARIANT, where the damage is to the TIMELINE rather than
   * to the title.
   *
   * With a known title on both sides nothing can be lost to a null role, so
   * the title survives either way. What breaks instead is which message is the
   * representative: read newest-first across two steps, the rejection creates
   * the row, it is born `rejected`, and the older confirmation is then refused
   * as an illegal transition out of a terminal status -- leaving `[rejected]`
   * and `statusUnchangedCount: 1` where the truth is `[applied, rejected]`.
   *
   * Worth its own test because it fails in a way the title case cannot show:
   * her dashboard reads correctly (the row IS rejected) and only the history
   * is wrong, which is the kind of error nobody reports.
   */
  const EQUAL_TITLES_STRADDLE = [
    msg("m-conf", "thread-ats", "Dropbox", "Staff Engineer", "application_confirmation", 50),
    msg("m-rej", "thread-ats", "Dropbox", "Staff Engineer", "application_rejection", 5),
  ] as const;

  it("keeps the timeline [applied, rejected] when equal-titled messages straddle a step", async () => {
    const h = await harness([...EQUAL_TITLES_STRADDLE], {
      listOrder: ["m-rej", "m-conf"],
      messageBudget: 1,
    });

    const body = await runScan(h);

    expect(h.classified).toHaveLength(2);
    expect(body.createdApplications).toHaveLength(1);
    // Born from the CONFIRMATION, which is the older message -- not from
    // whichever one happened to be read first.
    expect(body.createdApplications[0].status).toBe("applied");
    expect(body.statusUpdates.map((u) => u.status)).toEqual(["rejected"]);
    expect(body.statusUnchangedCount).toBe(0);

    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
    // THE ASSERTION THAT PINS IT: both events, in the order the mail says they
    // happened. Before the fix this was `[rejected]` alone.
    expect(await timelineOf(body.createdApplications[0].applicationId)).toEqual([
      { status: "applied" },
      { status: "rejected" },
    ]);
  });

  it("reaches the identical timeline in ONE step -- the control", async () => {
    const h = await harness([...EQUAL_TITLES_STRADDLE], { listOrder: ["m-rej", "m-conf"] });

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0].status).toBe("applied");
    expect(await timelineOf(body.createdApplications[0].applicationId)).toEqual([
      { status: "applied" },
      { status: "rejected" },
    ]);
  });

  it("creates nothing until the walk finishes, and persists every verdict as it goes", async () => {
    // THE SHAPE OF THE FIX, asserted directly: an incomplete scan has read and
    // PAID for its messages, and has created nothing. That is what makes the
    // deferral a latency change rather than a loss -- the second request
    // re-classifies nothing.
    const h = await harness([...DROPBOX_STRADDLE], {
      listOrder: ["m-rej", "m-conf"],
      messageBudget: 1,
    });

    const first = (
      await h.app.inject({
        method: "POST",
        url: "/email-import/scan",
        headers: { cookie: h.cookie },
        payload: {},
      })
    ).json() as ScanJson;

    expect(first.complete).toBe(false);
    expect(first.examinedCount).toBe(1);
    expect(first.createdApplications).toEqual([]);
    expect(await tracker(h.userId)).toEqual([]);
    // The verdict IS on disk already, which is why the deferral costs nothing.
    const stored = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM email_import_messages WHERE user_id = $1",
      [h.userId],
    );
    expect(stored.rows[0].n).toBe("1");
    expect(h.classified).toHaveLength(1);

    const second = (
      await h.app.inject({
        method: "POST",
        url: "/email-import/scan/resume",
        headers: { cookie: h.cookie },
        payload: {},
      })
    ).json() as ScanJson;

    expect(second.complete).toBe(true);
    // Everything appears at once, on the request that finished the walk --
    // which is the batch Nicole approved in the 120b610 prototype.
    expect(second.createdApplications).toHaveLength(1);
    expect(second.createdApplications[0].role).toBe("Staff Engineer");
    // And the first message was not read or classified a second time.
    expect(h.classified).toHaveLength(2);
    expect(new Set(h.classified).size).toBe(2);
    expect(h.fetched).toHaveLength(2);
  });
});

// ===========================================================================
// THE STANDING ASSUMPTION ON UNCERTAIN EMAILS
// ===========================================================================

describe("uncertain emails are reported and never created", () => {
  it("creates the confident ones, lists the uncertain ones, and writes nothing for them", async () => {
    const h = await harness([
      msg("m-sure", "thread-a", "Stripe", "Backend Engineer", "application_confirmation", 50),
      msg("m-unsure", "thread-b", "Vercel", "Platform Engineer", "uncertain", 5),
    ]);

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0].company).toBe("Stripe");

    // THE POPULATION, not only the tally. A count tells her a number; a list is
    // something she can open -- which is what the standing assumption on this
    // ticket promises in exchange for not creating them.
    expect(body.uncertainCount).toBe(1);
    expect(body.uncertainRows).toHaveLength(1);
    expect(body.uncertainRows[0]).toMatchObject({
      company: "Vercel",
      role: "Platform Engineer",
      reason: "low_confidence",
      senderDomain: "vercel.example",
    });
    // The two agree by construction -- they are built in the same pass.
    expect(body.uncertainRows).toHaveLength(body.uncertainCount);

    // AND NOTHING ABOUT IT REACHED THE TRACKER.
    expect(await tracker(h.userId)).toEqual([
      { company: "Stripe", role: "Backend Engineer", status: "applied" },
    ]);
    const stored = await pool.query<{ application_id: string | null }>(
      "SELECT application_id::text AS application_id FROM email_import_messages WHERE user_id = $1 AND verdict = 'uncertain'",
      [h.userId],
    );
    expect(stored.rows).toEqual([{ application_id: null }]);
  });

  it("carries no subject, body or model-authored evidence into the uncertain list", async () => {
    const h = await harness([
      msg("m-unsure", "thread-b", "Vercel", "Platform Engineer", "uncertain", 5),
    ]);
    const response = await h.app.inject({
      method: "POST",
      url: "/email-import/scan",
      headers: { cookie: h.cookie },
      payload: {},
    });

    expect(response.body).toContain("uncertainRows");
    expect(response.body).not.toContain(EVIDENCE_SENTINEL);
    expect(response.body).not.toContain("uncertain for Vercel (m-unsure)");
    expect(response.body).not.toContain("body of");
  });
});

// ===========================================================================
// THE RE-SCAN PATH STAYS FREE
// ===========================================================================

describe("creating during the scan costs no extra Anthropic call", () => {
  it("re-scans an entirely created mailbox without one classification or one fetch", async () => {
    // c62e5f7's established property, re-asserted because the create phase is
    // new code between the classification and the response: it reads only
    // stored rows, so a second scan of the same window must still be free. A
    // regression here is a money bug, not a correctness one, which is exactly
    // the kind that ships quietly.
    const h = await harness([
      msg("m-1", "thread-a", "Stripe", "Backend Engineer", "application_confirmation", 50),
      msg("m-2", "thread-b", "Notion", "Designer", "application_rejection", 30),
      msg("m-3", "thread-c", "Vercel", "Platform Engineer", "uncertain", 10),
    ]);

    const first = await runScan(h);
    expect(first.createdApplications).toHaveLength(2);
    const classifiedOnce = [...h.classified];
    const fetchedOnce = [...h.fetched];
    expect(classifiedOnce).toHaveLength(3);
    expect(fetchedOnce).toHaveLength(3);

    // A brand-new scan over the same window -- the steady state, pressed again.
    const second = await runScan(h);

    expect(h.classified).toEqual(classifiedOnce);
    expect(h.fetched).toEqual(fetchedOnce);
    expect(second.createdApplications).toEqual([]);
    expect(second.approvedCount).toBe(2);
    expect(second.examinedCount).toBe(3);
    expect(await tracker(h.userId)).toHaveLength(2);

    // And a resume of the completed scan -- which runs the settle phase again,
    // including the create phase -- is free too.
    await h.app.inject({
      method: "POST",
      url: "/email-import/scan/resume",
      headers: { cookie: h.cookie },
      payload: {},
    });
    expect(h.classified).toEqual(classifiedOnce);
    expect(h.fetched).toEqual(fetchedOnce);
    expect(await tracker(h.userId)).toHaveLength(2);
  });
});
