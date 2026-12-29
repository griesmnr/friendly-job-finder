import type { ApplicationStatus } from "@friendly-job-finder/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createAnonymousResumeUpload,
  createApplication,
  createSession,
  createUser,
  getCurrentApplicationStatus,
  linkResumeToUser,
} from "../src/db/queries.js";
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
    // Ticket b42b56b's describe block at the bottom of this file writes a
    // manual job description, which is an application_postings row. CASCADE
    // from `applications` would take it anyway; listed explicitly so the
    // table a test in this file writes to is visible in the reset list.
    "application_postings",
    "resumes",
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
      // RECOMPUTED PER CALL when the fixtures decide the order (ticket
      // b42b56b), not captured once at construction: a test that runs two
      // whole scans with a NEW MESSAGE ARRIVING IN BETWEEN -- which is what a
      // real mailbox does between two of her sessions -- needs the second
      // scan's listing to see the bigger mailbox. Pushing onto `messages` is
      // how such a test says "another email came in".
      //
      // An explicit `listOrder` still wins and is still fixed: that option
      // exists to pin ONE exact ordering (scenario 4), and silently extending
      // it would defeat its own purpose.
      const messageIds = options.listOrder === undefined ? messages.map((m) => m.id) : order;
      return { messageIds, pagesFetched: 1, capped: false, nextPageToken: null };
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
  applicationDeletedCount: number;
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

/**
 * DELETE /applications/:id for this harness's user (ticket 945e806, reused
 * here for ticket 75ddaa7's removal-semantics check).
 *
 * The real route, not a direct call to deleteApplication -- same reasoning
 * as email-import.test.ts's own deleteApplicationRequest: the claim under
 * test is about what a LATER STEP OF THE SCAN does after a delete a real
 * user could actually make, and a delete that bypassed the route would prove
 * it about a code path nobody can reach. requireResume gates it, hence
 * linkResumeFor below.
 */
function deleteApplicationRequest(h: Harness, applicationId: string) {
  return h.app.inject({
    method: "DELETE",
    url: `/applications/${applicationId}`,
    headers: { cookie: h.cookie },
  });
}

/** The linked resume requireResume insists on before DELETE /applications/:id
 * will run. The email-import routes themselves need only a session, so this
 * file's harness does not create one by default. */
async function linkResumeFor(userId: string): Promise<void> {
  await createAnonymousResumeUpload({
    correlationTokenHash: `create-on-scan-resume-for-${userId}`,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("test resume bytes"),
  });
  await linkResumeToUser(`create-on-scan-resume-for-${userId}`, userId);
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
// SCENARIO 5 (ticket 75ddaa7, epic 4ac17ee -- removal semantics): A STATUS
// EMAIL ARRIVES AFTER ITS APPLICATION WAS DELETED
// ===========================================================================
//
// THE PATH NOBODY HAD EXERCISED. The epic names it directly: "a status-update
// email arriving for a DELETED application does something defensible, and
// whatever it does is deliberate." Before this ticket nothing in the suite
// ran a SECOND, genuinely later scan -- a second press of the button, the
// realistic shape -- after the application the FIRST scan created had been
// deleted.
//
// MEASURED, NOT REASONED, AND WITH THE SAME FAKE HARNESS EVERY OTHER SCENARIO
// IN THIS FILE USES -- not a new workaround, and not a substitute for the
// live status-update path Nicole is exercising on her own mailbox. The one
// addition is `dripHarness` below, which reveals a fixture to Gmail's
// listing only once the test asks it to, so "a rejection that has not
// arrived yet" can be expressed without a fake rejection email ever being
// sent anywhere -- it is still decideFromReading, still the real classifier
// policy, just told about one message before the other.
//
// THE ANSWER THIS TICKET FOUND: nothing in the status-decision path
// (statusCandidatesFor, in ./status-updates.ts) or the create path
// (classifyEmailImportMessages, in ./scan.ts) ever asks "was there ever an
// application here that got deleted" -- only the ONE message that CREATED a
// since-deleted application is permanently retired, via that message's own
// `application_deleted_at` (945e806). A SECOND message about the same
// company and role, examined for the first time after the delete, finds
// `applications` (listApplicationsWithCurrentStatus) simply does not contain
// the deleted row any more, exactly as if it had never existed -- so
// `statusCandidatesFor` returns no candidates, `not_a_status_email` is
// returned, and the message falls through to the CREATE branch and becomes
// a brand-new application, dated and statused by whatever THIS email says.
//
// That is defensible -- it is Nicole's own ownership rule applied literally
// ("about an application we do not have, create it"), and a deleted
// application is, by the time this message is examined, an application she
// does not have. But it was never DECIDED for this case specifically, and it
// has a real consequence worth naming plainly: deleting a wrong row does not
// permanently close the door on that company/role the way it closes the door
// on the exact email that created it. A later, unrelated-looking email about
// the same job can and will recreate a row she already removed. This is
// reported as a finding, not fixed -- the ticket says to report before
// fixing where a behaviour is merely cheap to change, and there is no
// existing decision this contradicts; it falls out of two rules (945e806's
// per-message retirement, and the ownership rule) that were each independently
// correct and were never exercised together before now.

/**
 * LIKE `harness()` ABOVE, BUT GMAIL'S OWN LISTING REVEALS MESSAGES ONLY WHEN
 * TOLD TO, rather than all of them from the first call.
 *
 * Exists for scenario 5 only. `harness()`'s mailbox is fixed at construction,
 * which is right for every other scenario here -- they are all about one
 * mailbox read in one or more requests -- but cannot express "a message that
 * genuinely has not arrived yet", which is exactly what a status email for a
 * since-deleted application needs: the confirmation must be examined,
 * approved into an application and then deleted BEFORE the rejection is
 * examined for the first time, with a real, separate POST
 * /email-import/scan in between (not a resume of the same scan, which would
 * examine both together -- settleEmailImportScan only creates once a scan's
 * own walk is complete, so two messages seen by the SAME scan are classified
 * and created in the same pass and there is no instant between them for a
 * delete to land in).
 *
 * The classifier and the message shape are otherwise identical to
 * `harness()`'s.
 */
async function dripHarness(messages: readonly FakeMessage[]): Promise<
  Harness & {
    /** Makes these fixture ids visible to the next listMessageIds call. */
    reveal: (...ids: string[]) => void;
  }
> {
  const user = await createUser(
    `create-on-scan-drip-${Math.random().toString(36).slice(2)}@x.example`,
  );
  const token = generateToken();
  await createSession({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  const visible = new Set<string>();
  const h: Harness & { reveal: (...ids: string[]) => void } = {
    app: null as never,
    userId: user.id,
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    classified: [],
    fetched: [],
    reveal: (...ids: string[]) => {
      for (const id of ids) visible.add(id);
    },
  };

  const client: GmailClient = {
    async listMessageIds(): Promise<GmailMessageIdPage> {
      const ids = messages.filter((m) => visible.has(m.id)).map((m) => m.id);
      return { messageIds: ids, pagesFetched: 1, capped: false, nextPageToken: null };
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
  });
  activeApps.push(h.app);
  return h;
}

/** A genuinely NEW scan (POST /email-import/scan, not /resume), run to
 * completion -- the realistic shape of "she presses the button again later".
 * POST /email-import/scan always starts a fresh scan row (routes.ts's own
 * comment: "Always a NEW scan rather than resuming whatever was last left
 * open"), so this is a different scan id from any earlier call. */
async function runFreshScan(h: Harness): Promise<ScanJson> {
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
        payload: { scanId: body.scanId },
      })
    ).json() as ScanJson;
    created.push(...body.createdApplications);
  }
  expect(body.complete, "scan did not finish within 20 resume requests").toBe(true);
  return { ...body, createdApplications: created, createdCount: created.length };
}

describe("scenario 5: a status email arrives after its application was deleted", () => {
  it("creates a NEW application from a rejection in a DIFFERENT thread once the original was deleted", async () => {
    const h = await dripHarness([
      msg(
        "m-confirm",
        "thread-confirm",
        "Dropbox",
        "Staff Engineer",
        "application_confirmation",
        10,
      ),
      msg("m-rej", "thread-rejection", "Dropbox", "Staff Engineer", "application_rejection", 5),
    ]);
    await linkResumeFor(h.userId);

    // Only the confirmation has "arrived" so far.
    h.reveal("m-confirm");
    const first = await runFreshScan(h);
    expect(first.createdApplications).toHaveLength(1);
    const originalApplicationId = first.createdApplications[0].applicationId;
    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "applied" },
    ]);

    // SHE DELETES IT. The application is gone before the rejection has ever
    // been read -- the exact shape the epic asks about.
    expect((await deleteApplicationRequest(h, originalApplicationId)).statusCode).toBe(204);
    expect(await tracker(h.userId)).toEqual([]);

    // NOW the rejection arrives, and she presses the button again -- a
    // genuinely separate, later scan.
    h.reveal("m-rej");
    const second = await runFreshScan(h);

    // THE MEASURED ANSWER: a brand-new application, not a resurrection of the
    // deleted one and not a silent no-op. `statusUpdates` and `statusChoices`
    // stay empty -- nothing was UPDATED, because nothing the status path can
    // see still exists to update.
    expect(second.statusUpdates).toEqual([]);
    expect(second.statusChoices).toEqual([]);
    expect(second.createdApplications).toHaveLength(1);
    expect(second.createdApplications[0]).toMatchObject({
      company: "Dropbox",
      role: "Staff Engineer",
      status: "rejected",
    });
    const newApplicationId = second.createdApplications[0].applicationId;
    expect(newApplicationId).not.toBe(originalApplicationId);

    // The confirmation message is counted in its own bucket on this later
    // scan too (it is still examined, by claimExaminedMessages, as part of
    // this user's history), not silently dropped and not reported as
    // approved or already-tracked (945e806's posture, unchanged by this
    // scenario). Not re-classified and not re-fetched either.
    expect(second.applicationDeletedCount).toBe(1);
    expect(h.classified).toEqual([
      "application_confirmation for Dropbox (m-confirm)",
      "application_rejection for Dropbox (m-rej)",
    ]);

    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
    // One honest event, not a fabricated "applied" preceding it -- scenario
    // 1's own decision, reached again here for the same reason: this is a
    // CREATE, not a continuation of the deleted row's history, which no
    // longer exists anywhere the new row could inherit it from.
    expect(await timelineOf(newApplicationId)).toEqual([{ status: "rejected" }]);
  });

  it("does the same when the rejection shares the DELETED application's own Gmail thread", async () => {
    // THE SIBLING CASE. store.ts's listEmailImportThreadApplications already
    // documents the intended shape -- "a thread whose application the user
    // has deleted contributes nothing, so that thread's other messages become
    // offerable again" -- but nothing before this ticket measured it end to
    // end through a real scan and a real delete.
    const h = await dripHarness([
      msg(
        "m-confirm",
        "thread-dropbox",
        "Dropbox",
        "Staff Engineer",
        "application_confirmation",
        10,
      ),
      msg("m-rej", "thread-dropbox", "Dropbox", "Staff Engineer", "application_rejection", 5),
    ]);
    await linkResumeFor(h.userId);

    h.reveal("m-confirm");
    const first = await runFreshScan(h);
    const originalApplicationId = first.createdApplications[0].applicationId;

    expect((await deleteApplicationRequest(h, originalApplicationId)).statusCode).toBe(204);

    h.reveal("m-rej");
    const second = await runFreshScan(h);

    // NOT suppressed as a sibling of an existing application (it is not --
    // the application is gone) and NOT silently merged into a resurrected
    // version of the deleted row: a genuinely new application, same as the
    // cross-thread case above. Thread grouping neither orphans this message
    // (it still gets created) nor resurrects the deleted one (the id differs
    // and there is exactly one row at the end).
    expect(second.createdApplications).toHaveLength(1);
    expect(second.createdApplications[0]).toMatchObject({
      company: "Dropbox",
      role: "Staff Engineer",
      status: "rejected",
    });
    expect(second.createdApplications[0].applicationId).not.toBe(originalApplicationId);
    expect(second.threadGroupedCount).toBe(0);
    expect(await tracker(h.userId)).toEqual([
      { company: "Dropbox", role: "Staff Engineer", status: "rejected" },
    ]);
    // Exactly one application exists for this thread at the end -- the
    // deleted one did not come back AND it was not duplicated.
    const rows = await pool.query<{ id: string }>(
      "SELECT id::text AS id FROM applications WHERE user_id = $1",
      [h.userId],
    );
    expect(rows.rows).toHaveLength(1);
  });
});

// ===========================================================================
// SCENARIO 6 (ticket 7a803c7): A CONFIRMATION AND A REJECTION FOR ONE
// EMPLOYER IN ONE SCAN, WHERE ONLY THE REJECTION CARRIES A ROLE
// ===========================================================================
//
// SCENARIO 3 ABOVE IS THIS SHAPE WITH THE ROLES EQUAL, and equality is the
// whole of why it passed. ed55128's in-transaction dedupe is EXACT (company
// AND role), so with both titles known the second create is refused from
// inside approveEmailImportCandidate's own transaction and the status pass
// picks the message up afterwards. Take the title off ONE side and
// `sameApplication` refuses the pair by construction (a4a782c: a null role
// never equals a known one, not even another null), the thread guard sees two
// conversations, and both messages create.
//
// MEASURED ON NICOLE'S LIVE DATA, 2026-12-29, read-only. Two Andesite rows,
// created by one scan 41 ms apart:
//
//   row A  Andesite / NULL                           / applied    <- confirmation
//   row B  Andesite / Software Engineer - Full Stack / rejected    <- rejection
//
// The classifier was flawless (verdict `application`, category
// `application_rejection`, confidence 99, employer read out of the body, full
// title extracted) and the widened status path was not broken -- the SAME scan
// used it successfully twice. It simply ran once, in the classification pass,
// before row A existed; and `isStatusEligibleMessage` then retires a message
// for good the moment it carries an `application_id`, so there is no later
// chance. 43 of her 167 applications carry no role at all and six company keys
// already hold a role-less row beside a titled one, so this is a shape her
// mailbox keeps producing rather than one unlucky employer.
//
// --------------------------------------------------------------------
// THE WRONG GENERALISATION, NAMED SO NOBODY REACHES FOR IT
// --------------------------------------------------------------------
//
// Nicole raised it herself: whether a rejection SHOULD update or create
// depends on when she applied, and only one of the three cases is broken.
//
//   applied OUTSIDE the 90-day window, confirmation never fetched
//        -> CREATE a row at `rejected`. The only way it is recorded at all.
//   applied inside the window, confirmation caught by an EARLIER scan
//        -> UPDATE through the widened path. Already correct.
//   confirmation and rejection in the SAME scan
//        -> UPDATE. The broken one.
//
// "A rejection never creates an application" would answer the third case by
// silently dropping the first, which is the case where creating is the only
// honest outcome. All three are tested below, the first two as the guard
// against exactly that over-reach.

/** A row the tracker ALREADY held when the scan started -- an application
 * created by an earlier scan, or by a live search, or by hand. Scenario 6's
 * "an earlier scan caught the confirmation" case is built from these, and so
 * are the two widened updates that must keep working. */
async function existingApplication(
  userId: string,
  company: string,
  role: string | null,
  status: ApplicationStatus,
): Promise<string> {
  const application = await createApplication({ userId, company, role, origin: "email" });
  await addStatusEvent({ applicationId: application.id, status, source: "email" });
  return application.id;
}

/** GET /email-import/pending-count -- the number behind the button, which is
 * `rows + statusChoices + dismissedCount` across EVERY scan this user has run
 * (countPendingEmailImportDecisions). Scenario 6's last test needs it: it is
 * the one population a candidate stranded by the deferral still shows up in. */
async function pendingCount(h: Harness): Promise<number> {
  const response = await h.app.inject({
    method: "GET",
    url: "/email-import/pending-count",
    headers: { cookie: h.cookie },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { pendingCount: number }).pendingCount;
}

/** The email_import_messages row id for a fixture's Gmail id. `messageId` on
 * the wire is the ROW id, not Gmail's, so correlating a created application or
 * a status update back to the message it came from needs this. */
async function messageRowId(gmailMessageId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "SELECT id::text AS id FROM email_import_messages WHERE gmail_message_id = $1",
    [gmailMessageId],
  );
  expect(result.rows, `no stored message for ${gmailMessageId}`).toHaveLength(1);
  return result.rows[0].id;
}

describe("scenario 6: one employer, one scan, a role-less confirmation and a titled rejection", () => {
  const ANDESITE_ROLE = "Software Engineer - Full Stack";

  it("ends as ONE application at rejected, and the rejection is a STATUS CHANGE not an addition", async () => {
    // Nicole's exact shape: two Gmail conversations, so grouping is powerless;
    // only the rejection carries a title, so the exact dedupe is powerless too.
    const h = await harness([
      msg("m-conf", "thread-greenhouse", "Andesite", null, "application_confirmation", 50),
      msg("m-rej", "thread-rejection", "Andesite", ANDESITE_ROLE, "application_rejection", 5),
    ]);

    const body = await runScan(h);

    // ONE application, where before this ticket there were two.
    const rows = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM applications WHERE user_id = $1",
      [h.userId],
    );
    expect(rows.rows[0].n).toBe("1");
    expect(await tracker(h.userId)).toEqual([
      // Still role-less: retitling the row from a titled sibling is ticket
      // 20429b6's call, not this one's. The STATUS is what was wrong.
      { company: "Andesite", role: null, status: "rejected" },
    ]);

    // THE CONFIRMATION IS THE ONE THAT CREATED IT, and that is asserted rather
    // than assumed -- the fix depends on the confirmation being ATTEMPTED
    // first, which follows from `classified.rows` being built in
    // `received_at ASC, id ASC` order. See the reverse-order test below for
    // what happens when that premise is removed.
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      messageId: await messageRowId("m-conf"),
      company: "Andesite",
      role: null,
      status: "applied",
    });
    const applicationId = body.createdApplications[0].applicationId;

    // AND THE REJECTION LANDED WHERE A REJECTION BELONGS: the statuses-changed
    // line, naming this same application -- not the "added" line, which is
    // where her real scan put it ("Added as Rejected").
    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0]).toMatchObject({
      messageId: await messageRowId("m-rej"),
      applicationId,
      company: "Andesite",
      status: "rejected",
    });
    expect(body.statusChoices).toEqual([]);

    // Both events, in the order the mail says they happened.
    expect(await timelineOf(applicationId)).toEqual([
      { status: "applied" },
      { status: "rejected" },
    ]);
  });

  it("keeps the two widened updates that ALREADY worked in that same scan working", async () => {
    // THE REGRESSION GUARD THE TICKET ASKS FOR BY NAME. Her real scan applied
    // two widened status updates successfully and produced this one duplicate,
    // all in the same press of the button -- so the fix has to be measured in
    // that company, not in isolation. Brightline and Cobalt are rows an
    // EARLIER scan created from role-less confirmations; their titled
    // rejections arrive now and must UPDATE, through the path that was always
    // correct. Andesite is the broken case, in the same scan.
    const h = await harness([
      msg("m-conf", "thread-greenhouse", "Andesite", null, "application_confirmation", 50),
      msg("m-rej-b", "thread-b", "Brightline", "Backend Engineer", "application_rejection", 40),
      msg("m-rej-c", "thread-c", "Cobalt", "Data Engineer", "application_rejection", 30),
      msg("m-rej", "thread-rejection", "Andesite", ANDESITE_ROLE, "application_rejection", 5),
    ]);
    const brightline = await existingApplication(h.userId, "Brightline", null, "applied");
    const cobalt = await existingApplication(h.userId, "Cobalt", null, "applied");

    const body = await runScan(h);

    // Three applications, not five: one per employer.
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "rejected" },
      { company: "Brightline", role: null, status: "rejected" },
      { company: "Cobalt", role: null, status: "rejected" },
    ]);
    // Only Andesite's confirmation created anything.
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({ company: "Andesite", status: "applied" });

    // All three rejections are status changes. The two widened ones ran in the
    // FIRST status pass (their rows already existed); Andesite's ran in the
    // second, after the create loop declined to pre-empt it.
    expect(
      [...body.statusUpdates].sort((a, b) => a.company.localeCompare(b.company)),
    ).toMatchObject([
      { applicationId: body.createdApplications[0].applicationId, company: "Andesite" },
      { applicationId: brightline, company: "Brightline" },
      { applicationId: cobalt, company: "Cobalt" },
    ]);
    expect(body.statusUpdates.map((u) => u.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(body.statusChoices).toEqual([]);
    // Nothing was reported as already tracked: a titled rejection against a
    // role-less row matches nothing under the exact key, which is precisely
    // why the widened path exists.
    expect(body.alreadyTrackedCount).toBe(0);
  });

  it("STILL CREATES a rejection with no matching application and no confirmation in the scan", async () => {
    // CASE ONE, AND THE GUARD AGAINST THE WRONG GENERALISATION. She applied
    // before the 90-day window opened, so the confirmation was never fetched
    // and never will be; the rejection is the only evidence the application
    // ever existed. "A rejection never creates an application" would drop it
    // silently.
    //
    // A second employer's confirmation rides along deliberately: it creates
    // FIRST (it is older), so the re-derivation that this ticket added is
    // genuinely exercised against a non-empty list of this loop's own writes
    // and still has to answer "create".
    const h = await harness([
      msg(
        "m-other",
        "thread-other",
        "Brightline",
        "Backend Engineer",
        "application_confirmation",
        50,
      ),
      msg("m-rej", "thread-rejection", "Andesite", ANDESITE_ROLE, "application_rejection", 5),
    ]);

    const body = await runScan(h);

    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: ANDESITE_ROLE, status: "rejected" },
      { company: "Brightline", role: "Backend Engineer", status: "applied" },
    ]);
    expect(body.createdApplications).toHaveLength(2);
    const andesite = body.createdApplications.find((c) => c.company === "Andesite");
    expect(andesite).toMatchObject({ role: ANDESITE_ROLE, status: "rejected" });
    // One honest event -- scenario 1's decision, unchanged.
    expect(await timelineOf((andesite as { applicationId: string }).applicationId)).toEqual([
      { status: "rejected" },
    ]);
    expect(body.statusUpdates).toEqual([]);
  });

  it("UPDATES when an EARLIER scan caught the confirmation -- case two, unchanged", async () => {
    // The case that already worked, kept honest: the role-less row exists
    // before the scan that brings the rejection, so the widened path runs in
    // the FIRST status pass and the create loop never sees the message at all.
    // Asserted here, in this file, because this ticket's change sits between
    // the two and "I did not touch that path" is not a measurement.
    const h = await dripHarness([
      msg("m-conf", "thread-greenhouse", "Andesite", null, "application_confirmation", 50),
      msg("m-rej", "thread-rejection", "Andesite", ANDESITE_ROLE, "application_rejection", 5),
    ]);

    h.reveal("m-conf");
    const first = await runFreshScan(h);
    expect(first.createdApplications).toHaveLength(1);
    const applicationId = first.createdApplications[0].applicationId;
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "applied" },
    ]);

    h.reveal("m-rej");
    const second = await runFreshScan(h);

    expect(second.createdApplications).toEqual([]);
    expect(second.statusUpdates).toHaveLength(1);
    expect(second.statusUpdates[0]).toMatchObject({ applicationId, status: "rejected" });
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "rejected" },
    ]);
    expect(await timelineOf(applicationId)).toEqual([
      { status: "applied" },
      { status: "rejected" },
    ]);
  });

  it("attempts the scan's candidates OLDEST FIRST -- the premise the fix rests on", async () => {
    // ASSERTED, NOT ASSUMED. `createApplicationsFromScan` defers a candidate
    // only when a row it could be about ALREADY EXISTS, so everything above
    // depends on the confirmation being attempted before the rejection. That
    // follows from `listEmailImportMessagesForScan`'s `received_at ASC, id
    // ASC` plus `groupCandidatesByThread` preserving first-appearance order --
    // neither of which is visible at the call site, and both of which a future
    // change could quietly reverse.
    //
    // Two employers whose candidates BOTH create, so the order of
    // `createdApplications` is the order the loop attempted them in. Flipped,
    // to prove the assertion tracks the received order rather than the fixture
    // order.
    for (const older of ["Brightline", "Cobalt"] as const) {
      const h = await harness([
        msg(
          "m-b",
          "thread-b",
          "Brightline",
          "Backend Engineer",
          "application_confirmation",
          older === "Brightline" ? 50 : 5,
        ),
        msg(
          "m-c",
          "thread-c",
          "Cobalt",
          "Data Engineer",
          "application_confirmation",
          older === "Cobalt" ? 50 : 5,
        ),
      ]);

      const body = await runScan(h);

      expect(
        body.createdApplications.map((c) => c.company),
        `${older} is older`,
      ).toEqual(older === "Brightline" ? ["Brightline", "Cobalt"] : ["Cobalt", "Brightline"]);
    }
  });

  it("ASKS instead of creating when this loop's own writes make the match ambiguous", async () => {
    // THE SECOND REASON THE PREDICATE IS NOT JUST "DID IT BECOME `apply`".
    //
    // Two role-less confirmations at one employer in two conversations are two
    // applications (a4a782c), so the loop creates both. The titled rejection
    // that follows now matches BOTH of them through the widened path and
    // matches neither exactly -- which is Nicole's auto-versus-ask rule
    // landing on "ask": exactly one match applies automatically, zero or more
    // than one does not. Deferring is what lets the response carry the choice;
    // creating a third row instead would answer a question she is the only one
    // who can answer, and would do it by inventing an application.
    //
    // Measured rather than reasoned: this is the outcome she would get if the
    // two confirmations had arrived in an EARLIER scan, which is the whole
    // point -- the create loop must not reach a different answer than the
    // status pass would.
    const h = await harness([
      msg("m-conf-1", "thread-one", "Andesite", null, "application_confirmation", 50),
      msg("m-conf-2", "thread-two", "Andesite", null, "application_confirmation", 40),
      msg("m-rej", "thread-rejection", "Andesite", ANDESITE_ROLE, "application_rejection", 5),
    ]);

    const body = await runScan(h);

    // The two confirmations, and nothing from the rejection.
    expect(body.createdApplications).toHaveLength(2);
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "applied" },
      { company: "Andesite", role: null, status: "applied" },
    ]);
    // Nothing was applied, and she is asked which row the rejection is about.
    expect(body.statusUpdates).toEqual([]);
    expect(body.statusChoices).toHaveLength(1);
    expect(body.statusChoices[0]).toMatchObject({
      messageId: await messageRowId("m-rej"),
      company: "Andesite",
      role: ANDESITE_ROLE,
    });
  });

  it("still creates a SECOND untitled rejection's row at the same employer -- not a merge", async () => {
    // THE OVER-REACH THIS FIX MUST NOT COMMIT, and the reason the predicate is
    // not simply `kind !== "not_a_status_email"`.
    //
    // Two untitled rejections, one employer, two conversations. The first
    // creates a role-less row at `rejected`. Re-asked against that row, the
    // second one's decision is `no_legal_change` through the WIDENED path --
    // the employer matches, the role is unknown on both sides, and a terminal
    // status cannot move. `classifyEmailImportMessages` deliberately lets that
    // outcome fall THROUGH to its create branch (904e7bc's review fix, case 3)
    // because all that was established is that the EMPLOYER matches, and this
    // loop must read the rule the same way: two untitled emails from one
    // employer are two applications until proven otherwise (a4a782c).
    //
    // A fix that deferred on every non-`not_a_status_email` outcome turns this
    // into one row and no second status change -- a silent merge of an
    // application she really made, which is the one failure this subsystem
    // refuses in every other layer. The duplicate is hers to delete; the merge
    // would be an application that never existed.
    const h = await harness([
      msg("m-rej-1", "thread-one", "Andesite", null, "application_rejection", 50),
      msg("m-rej-2", "thread-two", "Andesite", null, "application_rejection", 5),
    ]);

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(2);
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "rejected" },
      { company: "Andesite", role: null, status: "rejected" },
    ]);
    expect(body.statusUpdates).toEqual([]);
  });

  it("creates two rows if the rejection is OLDER than the confirmation -- the limit of this fix, measured", async () => {
    // THE PREMISE REMOVED, SO THE DEPENDENCE IS VISIBLE RATHER THAN IMPLIED.
    // With the titled rejection older, it is attempted first and creates a
    // titled row at `rejected`; the role-less confirmation then finds no
    // candidate -- `sameApplication` refuses null against a title, and a
    // CONFIRMATION may not reach the company-level set at all (section 1 of
    // status-updates.ts: letting it would silently merge two applications she
    // really made) -- so it creates its own row.
    //
    // NOT A DEFECT THIS TICKET LEAVES OPEN: a rejection is never older than
    // its own confirmation in real mail, and `received_at` is the email's own
    // timestamp, so this arrangement does not occur. It is here so that a
    // reader who wonders whether the fix is order-dependent gets a measured
    // answer instead of an argument, and so that anyone who ever makes the
    // create loop order-insensitive sees this expectation change.
    const h = await harness([
      msg("m-rej", "thread-rejection", "Andesite", ANDESITE_ROLE, "application_rejection", 50),
      msg("m-conf", "thread-greenhouse", "Andesite", null, "application_confirmation", 5),
    ]);

    const body = await runScan(h);

    expect(body.createdApplications).toHaveLength(2);
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "applied" },
      { company: "Andesite", role: ANDESITE_ROLE, status: "rejected" },
    ]);
  });

  it("strands a SECOND differently-titled rejection outside this scan's rendered report -- the reporting hole, measured", async () => {
    // THE ONE PLACE THIS FIX'S OWN PRINCIPLE DOES NOT HOLD, written down here
    // rather than left to be rediscovered. `shouldDeferToStatusPath` exists so
    // "the create loop must not reach a different answer than the status pass
    // would" -- and for this shape it does reach a different answer, for one
    // scan.
    //
    // THE SHAPE: a role-less confirmation and TWO rejections with DIFFERENT
    // titles, one employer, three conversations. Both rejections defer (each
    // sees the role-less row the loop just created and a legal
    // `applied -> rejected`). The second status pass applies the first and is
    // refused the second, because by then the row is terminal. The leftover is
    // not created, not applied, not a choice and not counted unchanged -- it
    // lands ONLY in `rows`, which apps/web's EmailToolsSection says is
    // "NORMALLY EMPTY now and is deliberately not rendered". So within this
    // scan's report it is in NO rendered population, which is the
    // numbers-do-not-add-up failure this subsystem refuses everywhere else.
    //
    // WHY IT IS NOT A BLOCKER, and all three are asserted below rather than
    // argued: it self-corrects on the next scan with ZERO extra Anthropic
    // calls and zero extra fetches; it IS counted meanwhile, by
    // countPendingEmailImportDecisions, which is the number on the button; and
    // the branch converges to the BETTER end state -- two rows, where creating
    // eagerly converges to three, the third being a role-less `applied` row
    // that no rejection will ever move because both rejections have been
    // consumed.
    //
    // AND IT IS GENUINELY AN ORDERING ARTEFACT, not a rule: present the same
    // three emails as case two -- confirmation in an earlier scan, both
    // rejections in this one -- and the first status pass applies one, the
    // other falls to create, and she has her two rows immediately.
    const OTHER_ROLE = "Platform Engineer";
    const h = await harness([
      msg("m-conf", "thread-greenhouse", "Andesite", null, "application_confirmation", 50),
      msg("m-rej-1", "thread-rej-one", "Andesite", ANDESITE_ROLE, "application_rejection", 20),
      msg("m-rej-2", "thread-rej-two", "Andesite", OTHER_ROLE, "application_rejection", 5),
    ]);

    const first = await runScan(h);

    // SCAN 1: one row, one of the two rejections applied, and the other one
    // sitting in `rows` where nothing renders it.
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "rejected" },
    ]);
    expect(first.createdApplications).toHaveLength(1);
    expect(first.createdApplications[0]).toMatchObject({ role: null, status: "applied" });
    expect(first.statusUpdates).toHaveLength(1);
    expect(first.statusUpdates[0]).toMatchObject({
      messageId: await messageRowId("m-rej-1"),
      status: "rejected",
    });
    // THE HOLE ITSELF: the leftover is in `rows` and in nothing else.
    expect(first.rows.map((r) => r.role)).toEqual([OTHER_ROLE]);
    expect(first.statusChoices).toEqual([]);
    expect(first.statusUnchangedCount).toBe(0);
    expect(first.alreadyTrackedCount).toBe(0);
    // ...and the button's number is honest about it the whole time.
    expect(await pendingCount(h)).toBe(1);

    const classifiedAfterFirst = h.classified.length;
    const fetchedAfterFirst = h.fetched.length;
    expect(classifiedAfterFirst).toBe(3);

    // SCAN 2: she presses the button again. The leftover now decides
    // `no_legal_change` through the WIDENED path -- the employer matches and
    // the one row is terminal -- which this loop deliberately lets through to
    // create, so it becomes the row it should have been.
    const second = await runFreshScan(h);

    expect(second.createdApplications).toHaveLength(1);
    expect(second.createdApplications[0]).toMatchObject({
      role: OTHER_ROLE,
      status: "rejected",
    });
    expect(await tracker(h.userId)).toEqual([
      { company: "Andesite", role: null, status: "rejected" },
      { company: "Andesite", role: OTHER_ROLE, status: "rejected" },
    ]);
    expect(second.rows).toEqual([]);
    expect(await pendingCount(h)).toBe(0);
    // NOT RE-CLASSIFIED AND NOT RE-FETCHED. The self-correction is free: no
    // Anthropic call and no Gmail message read is repeated to get it.
    expect(h.classified).toHaveLength(classifiedAfterFirst);
    expect(h.fetched).toHaveLength(fetchedAfterFirst);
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

// ===========================================================================
// TICKET b42b56b: A MANUALLY SAVED JOB DESCRIPTION SURVIVES A RE-SCAN
// ===========================================================================

/**
 * THE CRITERION, AND WHY IT IS TESTED *HERE* RATHER THAN IN THAT TICKET'S OWN
 * FILE.
 *
 * b42b56b lets a user paste a job description onto an application that has
 * none, which writes the `application_postings` row that makes it scorable.
 * One of its acceptance criteria is that the description "survives a re-scan
 * and is not clobbered by the import path" -- and the import path is this
 * file's whole subject. test/application-job-description.test.ts owns the
 * route, the storage and the tier change; proving a claim about what A REAL
 * SCAN does to an existing row belongs next to the fake mailbox that can
 * actually run one.
 *
 * WHAT THE RISK ACTUALLY IS, stated rather than assumed. The scan creates
 * applications now (ticket 762db9a, this file's subject), and it reaches an
 * application that ALREADY EXISTS by three different routes: ed55128's dedup,
 * 7e57bb7's thread grouping, and the status-update path. None of the three
 * writes to `application_postings` today -- so what these tests pin is an
 * ABSENCE, and an absence is exactly the kind of thing a later ticket removes
 * by accident. The day someone teaches the scan to extract descriptions from
 * email (`7cb2f02`'s territory, deliberately out of b42b56b's scope), these
 * are the tests that decide whether a scrape is allowed to overwrite what a
 * human typed.
 *
 * PRIVACY: the description below is INVENTED, per that ticket's own note.
 */
describe("ticket b42b56b: a job description the user typed survives the scan", () => {
  /** Wholly invented -- not captured from anyone's mailbox. */
  const TYPED_DESCRIPTION = [
    "Widget Reliability Engineer, Platform",
    "",
    "You will keep the widget fleet upright and write the runbook nobody has",
    "written yet.",
  ].join("\n");

  function putDescription(h: Harness, applicationId: string, description: string) {
    return h.app.inject({
      method: "PUT",
      url: `/applications/${applicationId}/job-description`,
      headers: { cookie: h.cookie },
      payload: { description },
    });
  }

  async function storedDescriptions(userId: string): Promise<string[]> {
    const rows = await pool.query<{ description: string }>(
      `SELECT p.description
         FROM application_postings p
         JOIN applications a ON a.id = p.application_id
        WHERE a.user_id = $1
        ORDER BY p.description ASC`,
      [userId],
    );
    return rows.rows.map((row) => row.description);
  }

  /**
   * One application, created by a first scan, with a description she then
   * typed onto it -- the state every test below starts from. `mailbox` is
   * returned mutable so a test can post another email into it and scan again.
   */
  async function describedApplication(
    mailbox: FakeMessage[],
  ): Promise<{ h: Harness; applicationId: string }> {
    const h = await harness(mailbox);
    await linkResumeFor(h.userId);
    const first = await runScan(h);
    expect(first.createdApplications).toHaveLength(1);
    const applicationId = first.createdApplications[0].applicationId;
    expect((await putDescription(h, applicationId, TYPED_DESCRIPTION)).statusCode).toBe(200);
    expect(await storedDescriptions(h.userId)).toEqual([TYPED_DESCRIPTION]);
    return { h, applicationId };
  }

  it("is untouched by a WHOLE SECOND SCAN over the same window -- the steady state, pressed again", async () => {
    const { h } = await describedApplication([
      msg("m1", "t1", "Widgetworks", "Widget Reliability Engineer", "application_confirmation", 5),
    ]);

    const second = await runScan(h);

    expect(second.createdApplications).toEqual([]);
    expect(await tracker(h.userId)).toHaveLength(1);
    expect(await storedDescriptions(h.userId)).toEqual([TYPED_DESCRIPTION]);
  });

  it("is untouched when a LATER MESSAGE IN THE SAME THREAD arrives and the next scan reaches the row she described", async () => {
    const mailbox = [
      msg("m1", "t1", "Widgetworks", "Widget Reliability Engineer", "application_confirmation", 5),
    ];
    const { h } = await describedApplication(mailbox);

    // Another email lands in the same conversation, about the same job. The
    // next scan reaches the EXISTING application through ed55128's dedup and
    // 7e57bb7's thread guard rather than creating a second row -- which is the
    // premise that makes this a clobbering test rather than a counting one.
    mailbox.push(
      msg("m2", "t1", "Widgetworks", "Widget Reliability Engineer", "application_confirmation", 1),
    );
    const second = await runScan(h);

    expect(second.examinedCount).toBeGreaterThan(0);
    expect(second.createdApplications).toEqual([]);
    expect(await tracker(h.userId)).toHaveLength(1);
    // Her text, byte for byte, and still exactly one snapshot row.
    expect(await storedDescriptions(h.userId)).toEqual([TYPED_DESCRIPTION]);
  });

  it("is untouched when a REJECTION for the same application arrives and moves its status", async () => {
    // The third route by which a scan reaches an existing row: the
    // status-update path. It writes to `status_events`, a different table
    // entirely -- but "a later email changed this application" is precisely
    // the shape a future change would hang a description write on.
    const mailbox = [
      msg("m1", "t1", "Widgetworks", "Widget Reliability Engineer", "application_confirmation", 5),
    ];
    const { h, applicationId } = await describedApplication(mailbox);

    mailbox.push(
      msg("m2", "t1", "Widgetworks", "Widget Reliability Engineer", "application_rejection", 1),
    );
    await runScan(h);

    // The rejection really did land -- otherwise this test would be asserting
    // that nothing happened, which nothing could clobber.
    expect(await getCurrentApplicationStatus(applicationId)).toBe("rejected");
    expect(await storedDescriptions(h.userId)).toEqual([TYPED_DESCRIPTION]);
  });
});
