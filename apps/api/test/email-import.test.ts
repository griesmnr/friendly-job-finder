import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createApplication,
  createSession,
  createUser,
  linkResumeToUser,
} from "../src/db/queries.js";
import {
  type ClassifiableEmail,
  EMAIL_CATEGORIES,
  type EmailApplicationClassifier,
  type EmailCategory,
  type EmailClassifierOutcome,
  type EmailReading,
  decideFromReading,
} from "../src/email/classifier.js";
import {
  LIST_CALLS_PER_REQUEST,
  MESSAGE_BUDGET_PER_REQUEST,
  senderDomain,
} from "../src/email/import/scan.js";
import { createEmailImportScan, recordEmailImportVerdict } from "../src/email/import/store.js";
import {
  GmailApiError,
  type GmailClient,
  type GmailMessageIdPage,
  type ListMessageIdsInput,
} from "../src/integrations/google/gmail/client.js";
import { buildApplicationMailQuery } from "../src/integrations/google/gmail/filter.js";
import type { GmailMessage } from "../src/integrations/google/gmail/message.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket d558d48, epic c7015f7: the four email-import endpoints.
//
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/applications.test.ts's header. It has to
// be real: the whole feature is "do not pay twice for the same email" and
// "survive a closed laptop", and both of those ARE the database. A fake
// repository would prove neither.
//
// NOTHING HERE TALKS TO GMAIL OR TO ANTHROPIC. The Gmail client and the
// classifier are both injected through buildApp's own seams
// (`gmailClientForUser`, `emailClassifier`), so no fetch stub is even
// needed -- there is no code path from these tests to a socket. The
// classifier double is not a bag of canned verdicts either: it holds
// DISTRIBUTIONS and runs them through the real decideFromReading, so the
// applied/not-applied policy exercised here is ce48a37's own and not a
// second copy of it.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM email_import_scans LIMIT 0");
    await pool.query("SELECT 1 FROM email_import_messages LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `email-import.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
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
    // Ticket 945e806's delete tests sign in against DELETE /applications/:id,
    // which is gated on requireResume like the rest of the dashboard surface.
    "resumes",
  ]);
});

afterAll(async () => {
  await closePool();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** 2026-12-20T12:00:00Z, the window end every test below uses. */
const NOW = new Date("2026-12-20T12:00:00.000Z");

function daysBefore(days: number): Date {
  return new Date(NOW.getTime() - days * 86_400_000);
}

function zeroDistribution(): Record<EmailCategory, number> {
  const out = {} as Record<EmailCategory, number>;
  for (const category of EMAIL_CATEGORIES) out[category] = 0;
  return out;
}

function distribution(
  weights: Partial<Record<EmailCategory, number>>,
): Record<EmailCategory, number> {
  return { ...zeroDistribution(), ...weights };
}

/** Confidently an application the user made, with both names present. */
function confirmationReading(company: string, role: string): EmailReading {
  return {
    categoryConfidence: distribution({ application_confirmation: 90, other: 10 }),
    company,
    role,
    evidence: EVIDENCE_SENTINEL,
  };
}

/** Confidently an application, and confidently a rejection of it. */
function rejectionReading(company: string, role: string): EmailReading {
  return {
    categoryConfidence: distribution({ application_rejection: 95, other: 5 }),
    company,
    role,
    evidence: EVIDENCE_SENTINEL,
  };
}

/**
 * CONFIDENTLY AN APPLICATION, EMPLOYER KNOWN, NO JOB TITLE -- the shape
 * ticket a4a782c exists for, and 42 of the 53 unresolved messages on Nicole's
 * real import. Confidence 100 on the applied side, because seventeen of hers
 * were at exactly 100: this is not a near miss.
 */
function noRoleReading(company: string): EmailReading {
  return {
    categoryConfidence: distribution({ application_confirmation: 100 }),
    company,
    role: null,
    evidence: EVIDENCE_SENTINEL,
  };
}

/** Confidently an application, title known, EMPLOYER unknown -- 2 of Nicole's
 * 53, and still uncertain after a4a782c: there is nothing to create. */
function noCompanyReading(role: string): EmailReading {
  return {
    categoryConfidence: distribution({ application_confirmation: 100 }),
    company: null,
    role,
    evidence: EVIDENCE_SENTINEL,
  };
}

/** Split across the line: 50 applied / 50 not. decideFromReading calls this
 * `uncertain` with reason low_confidence -- counted, never offered. */
function uncertainReading(): EmailReading {
  return {
    categoryConfidence: distribution({ application_confirmation: 50, recruiter_outreach: 50 }),
    company: null,
    role: null,
    evidence: EVIDENCE_SENTINEL,
  };
}

/** Confidently not an application at all: a job-board digest. */
function digestReading(): EmailReading {
  return {
    categoryConfidence: distribution({ job_board_digest: 95, other: 5 }),
    company: null,
    role: null,
    evidence: EVIDENCE_SENTINEL,
  };
}

/** Distinctive enough that a leak into a log or a response is unmistakable.
 * The `evidence` field is model-authored text derived from a private email --
 * EmailReading's own comment says to treat it exactly like body content. */
const EVIDENCE_SENTINEL = "EVIDENCE-SENTENCE-THAT-MUST-NEVER-BE-STORED";

interface FakeMessage {
  id: string;
  sender: string;
  subject: string;
  receivedAt: Date;
  bodyText?: string;
  reading: EmailReading | "skip";
}

function gmailMessage(message: FakeMessage): GmailMessage {
  return {
    id: message.id,
    threadId: `thread-${message.id}`,
    sender: message.sender,
    subject: message.subject,
    receivedAt: message.receivedAt,
    bodyText: message.bodyText ?? `body of ${message.subject}`,
  };
}

interface FakeMailbox {
  client: GmailClient;
  /** One entry per listMessageIds call: the `q` it was given. */
  listQueries: string[];
  /** Ids passed to getMessage, in order. */
  fetched: string[];
}

interface FakeMailboxOptions {
  /** Ids per page. Smaller than the message count makes the walk paginate
   * and gives the resume tests a real cursor to carry. */
  pageSize?: number;
  /**
   * Stop the walk after this many pages and report `capped` with a cursor,
   * which is exactly what d50845b's client does at its own page cap.
   * Defaults to walking to completion.
   */
  maxPagesPerCall?: number;
  /**
   * When true the mailbox HONOURS the `after:` bound in the query, the way
   * a correctly-grouped Gmail query does. Defaults to true; the
   * out-of-window test turns it off to simulate the precedence bug
   * buildApplicationMailQuery's parentheses exist to prevent.
   */
  honourWindow?: boolean;
  /**
   * Called before each listMessageIds answers, with the 1-based call index.
   * Throwing from it is how the failure tests make Gmail fail at a chosen
   * point -- the real client turns a 503 into a GmailApiError after its own
   * retries, so throwing one here is where this double picks up.
   */
  onList?: (callIndex: number) => void;
  /** Called before each getMessage answers. Throwing simulates a message
   * that has gone (deleted from the mailbox after the listing saw it). */
  onGet?: (messageId: string, callIndex: number) => void;
}

/**
 * A mailbox, as the Gmail read client would present it.
 *
 * Paginates for real, honours `pageToken`, and reports `capped` plus a
 * cursor the same way GmailMessageIdPage documents -- because the resume and
 * look-further-back tests are only worth anything if the cursor they carry
 * is a cursor.
 */
function fakeMailbox(
  messages: readonly FakeMessage[],
  options: FakeMailboxOptions = {},
): FakeMailbox {
  const pageSize = options.pageSize ?? 500;
  const honourWindow = options.honourWindow ?? true;
  const box: FakeMailbox = { client: null as never, listQueries: [], fetched: [] };

  box.client = {
    async listMessageIds(input: ListMessageIdsInput): Promise<GmailMessageIdPage> {
      box.listQueries.push(input.query);
      options.onList?.(box.listQueries.length);
      const afterMatch = /after:(\d+)/.exec(input.query);
      const afterMs = afterMatch === null ? 0 : Number(afterMatch[1]) * 1000;
      const matching = messages
        .filter((m) => !honourWindow || m.receivedAt.getTime() >= afterMs)
        // Gmail returns newest first.
        .slice()
        .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());

      const start = input.pageToken === undefined ? 0 : Number(input.pageToken);
      const perPage = Math.min(input.pageSize ?? pageSize, pageSize);
      const maxPages = options.maxPagesPerCall ?? Number.POSITIVE_INFINITY;

      const ids: string[] = [];
      let cursor = start;
      let pagesFetched = 0;
      while (cursor < matching.length && pagesFetched < maxPages) {
        ids.push(...matching.slice(cursor, cursor + perPage).map((m) => m.id));
        cursor += perPage;
        pagesFetched += 1;
      }
      if (pagesFetched === 0) pagesFetched = 1;

      const more = cursor < matching.length;
      return {
        messageIds: ids,
        pagesFetched,
        capped: more,
        nextPageToken: more ? String(cursor) : null,
      };
    },
    async getMessage(messageId: string): Promise<GmailMessage> {
      box.fetched.push(messageId);
      options.onGet?.(messageId, box.fetched.length);
      const found = messages.find((m) => m.id === messageId);
      if (found === undefined) throw new Error(`fake mailbox has no message ${messageId}`);
      return gmailMessage(found);
    },
  };

  return box;
}

interface FakeClassifier {
  classifier: EmailApplicationClassifier;
  /** One entry per classify() call that actually reached a reading: the
   * subject it was given. THE COUNT THAT MATTERS for "does not pay twice". */
  classified: string[];
  /** Every ClassifiableEmail handed in, so a test can assert the adapter. */
  seen: ClassifiableEmail[];
}

/**
 * The classifier double. Keyed by SUBJECT -- there is no Gmail id in a
 * ClassifiableEmail, deliberately (see its own comment), so the subject is
 * the only handle a classifier has, and keying on it also proves the adapter
 * carried the subject through.
 *
 * It runs its distributions through the REAL decideFromReading rather than
 * returning hand-built verdicts, so the threshold and the applied/not-applied
 * partition exercised here are ce48a37's and not a second copy.
 */
function fakeClassifier(
  messages: readonly FakeMessage[],
  onClassify?: (callIndex: number) => void,
): FakeClassifier {
  const bySubject = new Map(messages.map((m) => [m.subject, m.reading]));
  const fake: FakeClassifier = { classifier: null as never, classified: [], seen: [] };
  fake.classifier = {
    async classify(email: ClassifiableEmail): Promise<EmailClassifierOutcome> {
      fake.seen.push(email);
      // Before the reading is looked up, so a thrown fault costs the same
      // bookkeeping a real failed Anthropic call would: the attempt is in
      // `seen`, the success is not in `classified`.
      onClassify?.(fake.seen.length);
      const reading = bySubject.get(email.subject);
      if (reading === undefined) throw new Error(`no reading scripted for "${email.subject}"`);
      if (reading === "skip") return { status: "skipped", reason: "no_content" };
      fake.classified.push(email.subject);
      return { status: "classified", verdict: decideFromReading(reading) };
    },
  };
  return fake;
}

/**
 * Makes the NEXT claim UPDATE fail once, then gets out of the way.
 *
 * A transient failure on that one statement is the realistic shape here -- a
 * pooled connection reset while idle, which pg surfaces as "Connection
 * terminated unexpectedly" and which the retry then serves from a fresh
 * connection. It is injected at the pool rather than through a fake
 * repository because the point is that the REAL claim statement failed partway
 * through a real step, with everything either side of it working.
 *
 * Matched on "UPDATE email_import_messages", which is claimExaminedMessages
 * and nothing else: recordEmailImportVerdict's statement is an INSERT whose
 * conflict clause reads "DO UPDATE SET".
 */
function failNextClaimOnce(): () => void {
  // pg's query() is a nine-overload signature and this double neither needs
  // nor expresses it: it inspects the first argument and delegates the rest
  // untouched, so one loose call signature is the honest type for it.
  type LooseQuery = (...args: unknown[]) => Promise<unknown>;
  const original = pool.query.bind(pool) as unknown as LooseQuery;
  let fired = false;
  const spy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
    const text = typeof args[0] === "string" ? args[0] : "";
    if (!fired && text.includes("UPDATE email_import_messages")) {
      fired = true;
      return Promise.reject(
        Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" }),
      );
    }
    return original(...args);
  }) as never);
  return () => spy.mockRestore();
}

interface Harness {
  app: FastifyInstance;
  userId: string;
  cookie: string;
  mailbox: FakeMailbox;
  classifier: FakeClassifier;
}

const activeApps: FastifyInstance[] = [];

afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    await app?.close();
  }
});

interface HarnessOptions extends FakeMailboxOptions {
  messageBudget?: number;
  /** Replaces the classifier entirely -- used by the "feature off" test. */
  classifier?: EmailApplicationClassifier;
  /** Throwing from this makes the scripted classifier fail on a chosen call. */
  onClassify?: (callIndex: number) => void;
}

async function harness(
  messages: readonly FakeMessage[],
  options: HarnessOptions = {},
): Promise<Harness> {
  const user = await createUser(`import-${Math.random().toString(36).slice(2)}@example.com`);
  const token = generateToken();
  await createSession({
    userId: user.id,
    tokenHash: hashToken(token),
    // Real time, not NOW: NOW is the fixture clock the mailbox is positioned
    // against, and a session that expires at a fixture instant in the past is
    // no session at all.
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  const mailbox = fakeMailbox(messages, options);
  const classifier = fakeClassifier(messages, options.onClassify);
  const app = buildApp({
    logger: false,
    gmailClientForUser: () => mailbox.client,
    emailClassifier: options.classifier ?? classifier.classifier,
    ...(options.messageBudget === undefined
      ? {}
      : { emailImportMessageBudget: options.messageBudget }),
  });
  activeApps.push(app);

  // `now` is not a buildApp option -- the route reads the clock itself -- so
  // the window end is real time, not NOW. Every fixture below is positioned
  // relative to NOW and the window is 90 days, so the few seconds between
  // them are immaterial; the one test that cares about the window's exact
  // edge asserts the arithmetic directly instead.
  return { app, userId: user.id, cookie: `${SESSION_COOKIE_NAME}=${token}`, mailbox, classifier };
}

function scan(h: Harness, body: Record<string, unknown> = {}) {
  return h.app.inject({
    method: "POST",
    url: "/email-import/scan",
    headers: { cookie: h.cookie },
    payload: body,
  });
}

function resume(h: Harness, body: Record<string, unknown> = {}) {
  return h.app.inject({
    method: "POST",
    url: "/email-import/scan/resume",
    headers: { cookie: h.cookie },
    payload: body,
  });
}

function lookFurtherBack(h: Harness, body: Record<string, unknown>) {
  return h.app.inject({
    method: "POST",
    url: "/email-import/scan/look-further-back",
    headers: { cookie: h.cookie },
    payload: body,
  });
}

function approve(h: Harness, candidateId: string) {
  return h.app.inject({
    method: "POST",
    url: `/email-import/candidates/${candidateId}/approve`,
    headers: { cookie: h.cookie },
    payload: {},
  });
}

/** POST /email-import/candidates/:id/dismiss (ticket c62e5f7) -- set one row
 * aside without deciding it. */
function dismiss(h: Harness, candidateId: string) {
  return h.app.inject({
    method: "POST",
    url: `/email-import/candidates/${candidateId}/dismiss`,
    headers: { cookie: h.cookie },
  });
}

/** DELETE on the same path -- put it back in play. The Reject button is a
 * toggle, so the server side of it is a pair. */
function restore(h: Harness, candidateId: string) {
  return h.app.inject({
    method: "DELETE",
    url: `/email-import/candidates/${candidateId}/dismiss`,
    headers: { cookie: h.cookie },
  });
}

/** GET /email-import/pending-count (ticket 8cbe57b) -- no scanId, no body:
 * the whole point is that it needs neither. */
function pendingCount(h: Harness) {
  return h.app.inject({
    method: "GET",
    url: "/email-import/pending-count",
    headers: { cookie: h.cookie },
  });
}

/**
 * DELETE /applications/:id for this harness's user (ticket 945e806).
 *
 * The one route these tests reach outside the email-import feature, and it
 * has to be the real route rather than a direct call to deleteApplication:
 * the claim under test is about what the NEXT SCAN does after a delete, and
 * a delete that bypassed the route would prove it about a code path no user
 * can reach. requireResume gates it, hence linkResumeFor below.
 */
function deleteApplicationRequest(h: Harness, applicationId: string) {
  return h.app.inject({
    method: "DELETE",
    url: `/applications/${applicationId}`,
    headers: { cookie: h.cookie },
  });
}

/** The linked resume requireResume insists on. The email-import routes
 * themselves need only a session, so the harness does not create one. */
async function linkResumeFor(userId: string): Promise<void> {
  await createAnonymousResumeUpload({
    correlationTokenHash: `import-resume-for-${userId}`,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("test resume bytes"),
  });
  await linkResumeToUser(`import-resume-for-${userId}`, userId);
}

/**
 * PUTS EVERY CREATED CANDIDATE BACK TO "UNDECIDED", by deleting the
 * applications directly.
 *
 * WHY THE SKIP TESTS NEED THIS AT ALL. The inversion (ticket 762db9a) creates a
 * confident candidate during the scan, so by the time any client could press
 * Reject the row is DECIDED and the dismiss endpoint correctly answers
 * `not_dismissable`. c62e5f7's skip machinery is therefore unreachable through
 * the ordinary flow -- which is epic 4ac17ee's open question 5 and explicitly
 * NOT this ticket's to answer. What this ticket owes is that the machinery
 * still WORKS, and in particular that a set-aside candidate is still never
 * created, since `dismissed_at` now gates a WRITE rather than an offer.
 *
 * `DELETE FROM applications` rather than the delete ROUTE, deliberately: the
 * route additionally stamps `application_deleted_at` (945e806), which retires
 * the candidate forever and is a different state entirely. The FK is
 * ON DELETE SET NULL (migration 1798300000000), so a direct delete leaves
 * exactly the row shape an undecided candidate has.
 */
async function undecideCandidates(userId: string): Promise<void> {
  await pool.query("DELETE FROM applications WHERE user_id = $1", [userId]);
}

async function applicationCount(userId: string): Promise<number> {
  const result = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM applications WHERE user_id = $1",
    [userId],
  );
  return Number(result.rows[0].n);
}

/**
 * The scan response, as the tests read it back off the wire. Declared here
 * rather than imported from src/email/import/scan.ts on purpose: these tests
 * assert the WIRE CONTRACT, and a type imported from the implementation
 * would follow a renamed field silently instead of failing.
 */
interface ScanJson {
  scanId: string;
  windowStart: string;
  windowEnd: string;
  lookbackDays: number;
  rows: Array<{
    id: string;
    company: string;
    /** Nullable as of ticket a4a782c -- a confident application whose email
     * named no job title is still offered, with the absence on the wire. */
    role: string | null;
    sender: string;
    senderDomain: string | null;
    receivedAt: string;
    category: string;
    applicationConfidence: number;
    suggestedStatus: string;
  }>;
  /**
   * WHAT THIS REQUEST CREATED (ticket 762db9a) -- the inverted flow's output,
   * and where `rows` used to be read.
   *
   * `rows` keeps its exact derivation and is normally EMPTY now: the scan
   * creates from it before answering, so a candidate appears here and not
   * there. Declared on this wire-contract type rather than imported, like
   * everything else here, so a rename fails instead of being followed.
   */
  createdApplications: Array<{
    messageId: string;
    applicationId: string;
    company: string;
    role: string | null;
    status: string;
  }>;
  createdCount: number;
  /** The emails the scan read and deliberately did not act on -- the same
   * population `uncertainCount` tallies, as a list (ticket 762db9a). */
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
  notApplicationCount: number;
  approvedCount: number;
  /**
   * Rows whose status change the scan would not apply on its own because it
   * matched more than one of her applications -- read here only for its
   * length. test/email-status-updates.test.ts declares the entries' full
   * shape; this file asserts nothing about them.
   */
  statusChoices: unknown[];
  /** Ticket 762db9a: rows the scan created and the user has since deleted --
   * its own count rather than folded into `approvedCount` (see scan.ts). */
  applicationDeletedCount: number;
  /** Ticket c62e5f7: rows she set aside -- not offered again, still pending. */
  dismissedCount: number;
  alreadyTrackedCount: number;
  skippedCount: number;
  outOfWindowCount: number;
  examinedCount: number;
  oldestReceivedAt: string | null;
  remaining: number;
  moreToList: boolean;
  capped: boolean;
  complete: boolean;
  senderDomains: Array<{
    domain: string | null;
    candidates: number;
    uncertain: number;
    notApplication: number;
    total: number;
  }>;
}

/** Resumes until the scan reports complete. Bounded so a stuck scan fails the
 * test rather than hanging it. */
async function resumeToCompletion(h: Harness, started: ScanJson): Promise<ScanJson> {
  let body = started;
  // `createdApplications` is scoped to the request that created (see its own
  // comment on the response), so a multi-request walk spreads its creations
  // across several bodies. The union is what "this scan created" means to a
  // test; the per-request scoping is what a client needs.
  const created = [...started.createdApplications];
  for (let i = 0; i < 50 && body.complete !== true; i += 1) {
    body = (await resume(h)).json() as ScanJson;
    created.push(...body.createdApplications);
  }
  expect(body.complete, "scan did not finish within 50 resume requests").toBe(true);
  return { ...body, createdApplications: created, createdCount: created.length };
}

/** Starts a scan and runs it to completion. */
async function runToCompletion(
  h: Harness,
  firstBody: Record<string, unknown> = {},
): Promise<ScanJson> {
  return await resumeToCompletion(h, (await scan(h, firstBody)).json() as ScanJson);
}

// A small, realistic mailbox: two confident confirmations from different
// domains, one confident rejection, one that lands in the middle band, and
// one newsletter.
const MIXED_MAILBOX: readonly FakeMessage[] = [
  {
    id: "m-stripe",
    sender: "Stripe Careers <careers@stripe.example>",
    subject: "We received your application",
    receivedAt: daysBefore(17),
    reading: confirmationReading("Stripe", "Backend Engineer"),
  },
  {
    id: "m-notion",
    sender: "notion-recruiting@notion.example",
    subject: "Your application to Notion",
    receivedAt: daysBefore(10),
    reading: confirmationReading("Notion", "Senior Software Engineer"),
  },
  {
    id: "m-linear",
    sender: "Linear Hiring <hiring@linear.example>",
    subject: "An update on your Linear application",
    receivedAt: daysBefore(6),
    reading: rejectionReading("Linear", "Full-stack Engineer"),
  },
  {
    id: "m-agency",
    sender: "Dana <dana@agency.example>",
    subject: "A role I think you would like",
    receivedAt: daysBefore(4),
    reading: uncertainReading(),
  },
  {
    id: "m-digest",
    sender: "LinkedIn Job Alerts <jobs-noreply@linkedin.example>",
    subject: "12 new jobs for Software Engineer",
    receivedAt: daysBefore(2),
    reading: digestReading(),
  },
];

/**
 * ONE UNTITLED REJECTION, for the one population an inverted scan still leaves
 * undecided (ticket 762db9a).
 *
 * With two applications tracked at the same employer and no title on either
 * side, `statusCandidatesFor`'s widened set holds both, so the scan asks rather
 * than acts -- nothing is created, nothing is moved, and the pending count has
 * something real to report.
 */
const AMBIGUOUS_MAILBOX: readonly FakeMessage[] = [
  {
    id: "m-affirm",
    sender: "Affirm Careers <careers@affirm.example>",
    subject: "An update on your application",
    receivedAt: daysBefore(5),
    reading: {
      categoryConfidence: distribution({ application_rejection: 95, other: 5 }),
      company: "Affirm",
      role: null,
      evidence: EVIDENCE_SENTINEL,
    },
  },
];

/** An application plus its first status event -- the shape every real creator
 * in this codebase produces, and the one the status rule is written against. */
async function trackedApplicationFor(
  userId: string,
  company: string,
  role: string | null,
  status: string,
): Promise<string> {
  const application = await createApplication({ userId, company, role, origin: "email" });
  await pool.query(
    "INSERT INTO status_events (application_id, status, source, raw_note) VALUES ($1, $2, 'manual', 'test fixture')",
    [application.id, status],
  );
  return application.id;
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

describe("POST /email-import/scan", () => {
  it("returns confident candidates as approvable rows and the REAL count of uncertain verdicts, with not_application excluded from it", async () => {
    const h = await harness(MIXED_MAILBOX);

    const response = await scan(h);

    expect(response.statusCode).toBe(201);
    const body = response.json();

    // Three confident applications, CREATED (ticket 762db9a) rather than
    // offered -- the rejection counts as one, because a rejection is proof an
    // application existed (APPLICATION_CATEGORIES).
    expect(body.createdApplications.map((row: { company: string }) => row.company).sort()).toEqual([
      "Linear",
      "Notion",
      "Stripe",
    ]);
    // And nothing is left over asking to be created: `rows` is the uncreated
    // remainder now, and after a settled scan there is none.
    expect(body.rows).toEqual([]);

    // THE HONEST COUNT: exactly the one middle-band email. The newsletter is
    // NOT in it -- conflating the two is the failure this ticket names.
    expect(body.uncertainCount).toBe(1);
    expect(body.notApplicationCount).toBe(1);
    expect(body.examinedCount).toBe(5);
    expect(body.complete).toBe(true);
    expect(body.remaining).toBe(0);
    expect(body.lookbackDays).toBe(90);
  });

  it("creates each application at the status its own verdict implies, so a rejection is not imported as live", async () => {
    const h = await harness(MIXED_MAILBOX);
    const body = (await scan(h)).json();

    const created = body.createdApplications as Array<{ company: string; status: string }>;
    expect(created.find((r) => r.company === "Linear")?.status).toBe("rejected");
    expect(created.find((r) => r.company === "Stripe")?.status).toBe("applied");
  });

  /**
   * THE UNCERTAIN POPULATION, REPORTED AND NOT CREATED (ticket 762db9a).
   *
   * The PM's standing assumption on that ticket: confident candidates are
   * created, uncertain ones are not, and they are surfaced as their own
   * population rather than only tallied. Not Nicole's ruling -- see
   * createApplicationsFromScan for where the flip lives.
   */
  it("reports uncertain emails as their own population and creates nothing from them", async () => {
    const h = await harness(MIXED_MAILBOX);
    const body = (await scan(h)).json() as ScanJson;

    expect(body.uncertainCount).toBe(1);
    // The LIST beside the count, agreeing with it by construction.
    expect(body.uncertainRows).toHaveLength(1);
    expect(body.uncertainRows[0]).toMatchObject({
      sender: "Dana <dana@agency.example>",
      senderDomain: "agency.example",
      reason: "low_confidence",
      company: null,
      role: null,
    });

    // AND IT IS NOT IN HER TRACKER. Three applications, none of them this one.
    expect(body.createdApplications).toHaveLength(3);
    expect(await applicationCount(h.userId)).toBe(3);
    const stored = await pool.query<{ application_id: string | null }>(
      "SELECT application_id::text AS application_id FROM email_import_messages WHERE user_id = $1 AND verdict = 'uncertain'",
      [h.userId],
    );
    expect(stored.rows).toEqual([{ application_id: null }]);
  });

  it("returns NO model-authored evidence, subject or body anywhere in the response", async () => {
    const h = await harness(MIXED_MAILBOX);
    const response = await scan(h);

    expect(response.body).not.toContain(EVIDENCE_SENTINEL);
    for (const message of MIXED_MAILBOX) {
      expect(response.body).not.toContain(message.subject);
      expect(response.body).not.toContain(`body of ${message.subject}`);
    }
  });

  it("hands the classifier exactly ClassifiableEmail's four fields, and no Gmail handle", async () => {
    const h = await harness(MIXED_MAILBOX);
    await scan(h);

    expect(h.classifier.seen.length).toBe(5);
    for (const email of h.classifier.seen) {
      expect(Object.keys(email).sort()).toEqual(["bodyText", "receivedAt", "sender", "subject"]);
    }
    // The structural agreement d50845b asked this ticket to settle: a
    // GmailMessage has these four plus two Gmail-only handles, and
    // toClassifiableEmail drops exactly those two.
    expect(Object.keys(gmailMessage(MIXED_MAILBOX[0])).sort()).toEqual([
      "bodyText",
      "id",
      "receivedAt",
      "sender",
      "subject",
      "threadId",
    ]);
  });

  /**
   * TICKET 7e57bb7, STEP 1. Gmail's thread id is the only identity GMAIL
   * ITSELF supplies for "these messages are one conversation", and until
   * migration 1798400000000 it was fetched on every message and thrown away.
   *
   * Asserted against the DATABASE and not the response, deliberately: the
   * response carries no thread id and must not start carrying one -- nothing
   * in the UI groups on it yet, and this ticket's step 3 is gated on a
   * measurement that has not been taken. What has to be true now is only that
   * the value is STORED, for every examined message, so the measurement
   * becomes possible at all.
   */
  it("stores Gmail's thread id for every newly examined message", async () => {
    const h = await harness(MIXED_MAILBOX);
    await scan(h);

    const stored = await pool.query<{ gmail_message_id: string; thread_id: string | null }>(
      "SELECT gmail_message_id, thread_id FROM email_import_messages WHERE user_id = $1",
      [h.userId],
    );
    // Every verdict-bearing row, whatever the verdict: an uncertain or
    // not_application message is still a message of a conversation, and a
    // column populated only for candidates would be unable to answer whether
    // a candidate shares a thread with mail that was not one.
    expect(stored.rows.length).toBeGreaterThan(0);
    for (const row of stored.rows) {
      expect(row.thread_id, `thread_id for ${row.gmail_message_id}`).toBe(
        `thread-${row.gmail_message_id}`,
      );
    }
    // And the fixture's thread ids are the ones the FAKE MAILBOX reported,
    // not something derived from the message id by the code under test --
    // which is what makes the assertion above a round trip rather than a
    // tautology. gmailMessage() is the only place that mapping exists.
    expect(gmailMessage(MIXED_MAILBOX[0]).threadId).toBe(`thread-${MIXED_MAILBOX[0].id}`);
  });

  /**
   * THE RE-SCAN RACE, for the one column whose ON CONFLICT branch is not
   * "keep what you had". recordEmailImportVerdict keeps a verdict that has
   * been paid for, and fills a NULL thread id with COALESCE -- so a message
   * examined before 1798400000000 existed and re-recorded by a second scan
   * in the same minute gains its thread id, while a stored one is never
   * moved. Driven through the store function rather than the route because
   * the route reaches that branch only under a genuine two-scan race.
   */
  it("fills a NULL thread id on conflict and never overwrites a stored one", async () => {
    const h = await harness([]);
    const scanRow = await createEmailImportScan({
      userId: h.userId,
      windowStart: daysBefore(90),
      windowEnd: NOW,
      lookbackDays: 90,
    });
    const base = {
      userId: h.userId,
      scanId: scanRow.id,
      gmailMessageId: "race-1",
      verdict: "application" as const,
      uncertainReason: null,
      category: "application_confirmation" as const,
      applicationConfidence: 100,
      company: "Acme",
      role: "Backend Engineer",
      sender: "careers@acme.example",
      senderDomain: "acme.example",
      receivedAt: daysBefore(3),
    };

    // A pre-1798400000000 row: examined, verdict paid for, no thread id.
    const first = await recordEmailImportVerdict({ ...base, threadId: "thread-A" });
    expect(first.threadId).toBe("thread-A");
    await pool.query("UPDATE email_import_messages SET thread_id = NULL WHERE id = $1", [first.id]);

    const filled = await recordEmailImportVerdict({ ...base, threadId: "thread-A" });
    expect(filled.threadId).toBe("thread-A");

    // A disagreeing value -- which Gmail cannot produce -- must not REGROUP
    // a message whose thread is already known.
    const unchanged = await recordEmailImportVerdict({ ...base, threadId: "thread-B" });
    expect(unchanged.threadId).toBe("thread-A");
  });

  // --------------------------------------------------------------------
  // Ticket fdeb402: a NUL byte (U+0000) in Gmail-derived content must not
  // 500 the scan, and a Postgres error on this path must log its SQLSTATE.
  // Driven through the REAL route and the REAL write path to REAL Postgres
  // -- not a unit test over a sanitiser in isolation -- because the defect
  // was that the wiring from message to INSERT had no sanitiser in it at
  // all, and a test that built its own already-clean input would never
  // have exercised that wiring.
  // --------------------------------------------------------------------

  it("ticket fdeb402: a NUL byte in the From header does not 500 the scan, and is stripped before storage", async () => {
    const h = await harness([
      {
        id: "m-nul-sender",
        sender: "Acme Careers <careers@acme.example>\u0000",
        subject: "We received your application",
        receivedAt: daysBefore(3),
        reading: confirmationReading("Acme", "Backend Engineer"),
      },
    ]);

    const response = await scan(h);

    expect(response.statusCode).toBe(201);
    const body = response.json() as ScanJson;
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Acme",
      role: "Backend Engineer",
    });

    const stored = await pool.query<{ sender: string; sender_domain: string | null }>(
      "SELECT sender, sender_domain FROM email_import_messages WHERE user_id = $1 AND gmail_message_id = $2",
      [h.userId, "m-nul-sender"],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].sender).toBe("Acme Careers <careers@acme.example>");
    expect(stored.rows[0].sender.includes("\u0000")).toBe(false);
    expect(stored.rows[0].sender_domain).toBe("acme.example");
  });

  // Ticket 6c57824 review: the comment arguing `sender` is stored
  // verbatim (not NFC-normalised, unlike the derived `sender_domain`) was
  // previously pinned by nothing but the all-ASCII NUL-strip test above,
  // which cannot distinguish "verbatim" from "also normalised" --
  // adding .normalize("NFC") to cleanSender would have kept that test
  // green. This one actually exercises the claim: an NFD header
  // (a typed glyph, NOT \u escapes -- so what defends it against the
  // round-3 mistype is the normalize("NFD") fixed-point assertion below,
  // which fails loudly if this literal is ever saved as precomposed)
  // stores with its combining mark UNCOMPOSED in `sender`, while
  // `sender_domain` -- the bucketing key -- is NFC-recomposed.
  it("ticket 6c57824: the stored sender is verbatim (NFD intact), while sender_domain is NFC-canonical", async () => {
    const nfdSenderHeader = "Acme Careers <careers@münchen.example>"; // genuine NFD: "u" + U+0308 COMBINING DIAERESIS
    const h = await harness([
      {
        id: "m-nfd-sender",
        sender: nfdSenderHeader,
        subject: "We received your application",
        receivedAt: daysBefore(3),
        reading: confirmationReading("Acme", "Backend Engineer"),
      },
    ]);

    const response = await scan(h);
    expect(response.statusCode).toBe(201);

    const stored = await pool.query<{ sender: string; sender_domain: string | null }>(
      "SELECT sender, sender_domain FROM email_import_messages WHERE user_id = $1 AND gmail_message_id = $2",
      [h.userId, "m-nfd-sender"],
    );
    expect(stored.rows).toHaveLength(1);
    // Verbatim: byte-identical to the NFD input, not recomposed.
    expect(stored.rows[0].sender).toBe(nfdSenderHeader);
    expect(stored.rows[0].sender.normalize("NFD")).toBe(stored.rows[0].sender);
    // Canonical: the bucketing key recomposed to NFC ("u" + U+0308 -> u-umlaut).
    expect(stored.rows[0].sender_domain).toBe("münchen.example");
  });

  it("ticket fdeb402: NUL bytes in the classifier's company and role are stripped before storage", async () => {
    const h = await harness([
      {
        id: "m-nul-fields",
        sender: "careers@beta.example",
        subject: "Your application to Beta",
        receivedAt: daysBefore(3),
        reading: confirmationReading("Be\u0000ta Corp", "Senior\u0000 Engineer"),
      },
    ]);

    const response = await scan(h);

    expect(response.statusCode).toBe(201);
    const body = response.json() as ScanJson;
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Beta Corp",
      role: "Senior Engineer",
    });

    const stored = await pool.query<{ company: string | null; role: string | null }>(
      "SELECT company, role FROM email_import_messages WHERE user_id = $1 AND gmail_message_id = $2",
      [h.userId, "m-nul-fields"],
    );
    expect(stored.rows).toEqual([{ company: "Beta Corp", role: "Senior Engineer" }]);
  });

  it('ticket fdeb402: a Postgres error raised on this path logs its SQLSTATE and constraint, not just the word "error"', async () => {
    // A MISBEHAVING CLASSIFIER, not the real one: an "application" verdict
    // naming no company at all, which decideFromReading itself can never
    // produce (EmailApplicationVerdict's own comment -- "Non-null by
    // construction: an application verdict without a company is
    // `uncertain` with reason `no_company` instead"). This is exactly the
    // shape email_import_messages_application_fields_check exists to
    // refuse, so it reaches recordEmailImportVerdict's INSERT as a real
    // 23514 from real Postgres -- the same shape as search-run.test.ts's
    // "a NOT NULL violation from a misbehaving adapter".
    const brokenClassifier: EmailApplicationClassifier = {
      async classify(): Promise<EmailClassifierOutcome> {
        return {
          status: "classified",
          verdict: {
            verdict: "application",
            category: "application_confirmation",
            applicationConfidence: 90,
            categoryConfidence: distribution({ application_confirmation: 90, other: 10 }),
            company: null as unknown as string,
            role: "Support Engineer",
            evidence: EVIDENCE_SENTINEL,
          },
        };
      },
    };
    const h = await harness(
      [
        {
          id: "m-broken",
          sender: "careers@gamma.example",
          subject: "Your application to Gamma",
          receivedAt: daysBefore(3),
          reading: confirmationReading("Gamma", "Support Engineer"),
        },
      ],
      { classifier: brokenClassifier },
    );
    const errorSpy = vi.spyOn(h.app.log, "error");

    const response = await scan(h);

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: "email_import_failed",
      message:
        "The email import could not be completed. Nothing was lost -- the scan can be resumed.",
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        errorName: "error",
        code: "23514",
        constraint: "email_import_messages_application_fields_check",
      }),
      "email import: unexpected failure",
    );
  });

  it("requires a session", async () => {
    const h = await harness(MIXED_MAILBOX);
    const response = await h.app.inject({
      method: "POST",
      url: "/email-import/scan",
      payload: {},
    });
    expect(response.statusCode).toBe(401);
  });

  it("rejects a lookbackDays that is not a whole number of days in range", async () => {
    const h = await harness(MIXED_MAILBOX);
    for (const bad of [0, -1, 1.5, "90", 3651]) {
      const response = await scan(h, { lookbackDays: bad });
      expect(response.statusCode, `lookbackDays ${JSON.stringify(bad)}`).toBe(400);
      expect(response.json().error).toBe("invalid_lookback_days");
    }
    expect(h.mailbox.listQueries).toEqual([]);
  });
});

describe("a scan that found nothing vs a scan whose finds were all uncertain", () => {
  it("produces responses that read differently", async () => {
    const empty = await harness([]);
    const nothing = (await scan(empty)).json();

    const allUncertain = await harness([
      {
        id: "u-1",
        sender: "a@recruiters.example",
        subject: "maybe a role",
        receivedAt: daysBefore(5),
        reading: uncertainReading(),
      },
      {
        id: "u-2",
        sender: "b@recruiters.example",
        subject: "another maybe",
        receivedAt: daysBefore(4),
        reading: uncertainReading(),
      },
    ]);
    const unsure = (await scan(allUncertain)).json();

    // Both have nothing to approve...
    expect(nothing.rows).toEqual([]);
    expect(unsure.rows).toEqual([]);

    // ...and that is where the similarity ends. "Nothing was there" reads as
    // nothing examined at all; "all of it was unclear" reads as two emails
    // read and two counted.
    expect(nothing.examinedCount).toBe(0);
    expect(nothing.uncertainCount).toBe(0);
    expect(nothing.oldestReceivedAt).toBe(null);

    expect(unsure.examinedCount).toBe(2);
    expect(unsure.uncertainCount).toBe(2);
    expect(unsure.oldestReceivedAt).not.toBe(null);

    expect(nothing.uncertainCount).not.toBe(unsure.uncertainCount);
  });
});

describe("the classifier being off", () => {
  it("counts every email as skipped and NEVER as uncertain", async () => {
    // No `emailClassifier` passed at all: buildApp's default is
    // disabledEmailApplicationClassifier, which is what an unset
    // ANTHROPIC_API_KEY produces in production.
    const user = await createUser("disabled-classifier@example.com");
    const token = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const mailbox = fakeMailbox(MIXED_MAILBOX);
    const app = buildApp({ logger: false, gmailClientForUser: () => mailbox.client });
    activeApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/email-import/scan",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` },
      payload: {},
    });

    const body = response.json();
    expect(body.skippedCount).toBe(5);
    expect(body.uncertainCount).toBe(0);
    expect(body.examinedCount).toBe(0);
    expect(body.rows).toEqual([]);
    expect(body.complete).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The window, and the two checks d50845b's review asked this ticket to carry
// ---------------------------------------------------------------------------

describe("the window bound", () => {
  it("agrees to the second with the after: bound buildApplicationMailQuery hands Gmail", async () => {
    const h = await harness(MIXED_MAILBOX);
    const body = (await scan(h, { lookbackDays: 30 })).json();

    const windowEnd = new Date(body.windowEnd);
    const expected = buildApplicationMailQuery({ now: windowEnd, lookbackDays: 30 });
    const afterSeconds = Number(/after:(\d+)/.exec(expected)?.[1]);

    // The guard compares every message against windowStart; if the two
    // drifted even by a second, mail at the boundary would be discarded.
    expect(new Date(body.windowStart).getTime()).toBe(afterSeconds * 1000);
    expect(h.mailbox.listQueries[0]).toBe(expected);
  });

  it("returns no message older than the window start, and the oldest is at or after it", async () => {
    const h = await harness(MIXED_MAILBOX);
    const body = (await scan(h)).json();

    expect(new Date(body.oldestReceivedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(body.windowStart).getTime(),
    );
    expect(body.outOfWindowCount).toBe(0);
  });

  it("REFUSES and counts a message from before the window, if Gmail ever returns one", async () => {
    // Gmail documents no operator precedence, so buildApplicationMailQuery's
    // parentheses are reasoned and unproven. This is what happens if that
    // reasoning is wrong: the mailbox is told NOT to honour the after: bound,
    // the way an ungrouped query would behave, and a two-year-old
    // confirmation comes back.
    const h = await harness(
      [
        ...MIXED_MAILBOX,
        {
          id: "m-ancient",
          sender: "Old Co <careers@oldco.example>",
          subject: "We received your application (2024)",
          receivedAt: daysBefore(700),
          reading: confirmationReading("Old Co", "Staff Engineer"),
        },
      ],
      { honourWindow: false },
    );

    const body = await runToCompletion(h);

    expect(body.outOfWindowCount).toBe(1);
    expect(body.rows.map((r: { company: string }) => r.company)).not.toContain("Old Co");
    // `oldestReceivedAt` is nullable on the wire; a null here is a failure of
    // this test's premise rather than of its assertion, so say which.
    const oldest = body.oldestReceivedAt;
    if (oldest === null) throw new Error("the scan reported no oldestReceivedAt");
    expect(new Date(oldest).getTime()).toBeGreaterThanOrEqual(new Date(body.windowStart).getTime());
    // It was fetched -- that is how its date became knowable -- but never
    // classified, so it cost no model call.
    expect(h.mailbox.fetched).toContain("m-ancient");
    expect(h.classifier.classified).not.toContain("We received your application (2024)");
  });
});

const TRAILING_JUNK_FAMILY: ReadonlyArray<[label: string, junk: string]> = [
  ["a full stop", "."],
  ["a double quote", '"'],
  ["a colon", ":"],
  ["a pipe", "|"],
  ["a closing parenthesis", ")"],
  ["a closing square bracket", "]"],
  ["a zero-width space (U+200B)", "​"],
  ["a left-to-right mark (U+200E)", "‎"],
  ["a word joiner (U+2060)", "⁠"],
  ["a soft hyphen (U+00AD)", "­"],
  ["control character U+0001", ""],
  ["control character U+007F (DEL)", ""],
  // These three were already handled correctly before this ticket.
  // Kept in the SAME table, not a separate one, so a future change to
  // the positive-match implementation is checked against the full
  // family in one place rather than regressing one of these while
  // fixing another.
  ["a non-breaking space (U+00A0)", " "],
  ["a byte-order mark (U+FEFF)", "﻿"],
  ["a tab", "\t"],
];

describe("the per-sender-domain breakdown", () => {
  it("counts candidates, uncertain and not-application per domain, so a high-volume job board can be judged on numbers", async () => {
    const h = await harness([
      ...MIXED_MAILBOX,
      {
        id: "m-digest-2",
        sender: "LinkedIn Job Alerts <jobs-noreply@linkedin.example>",
        subject: "8 new jobs for Backend Engineer",
        receivedAt: daysBefore(1),
        reading: digestReading(),
      },
      {
        id: "m-stripe-2",
        sender: "Stripe Careers <careers@stripe.example>",
        subject: "Next steps on your Stripe application",
        receivedAt: daysBefore(3),
        reading: confirmationReading("Stripe", "Platform Engineer"),
      },
    ]);

    const body = (await scan(h)).json();
    const byDomain = new Map(
      (body.senderDomains as Array<{ domain: string }>).map((entry) => [entry.domain, entry]),
    );

    expect(byDomain.get("stripe.example")).toMatchObject({
      candidates: 2,
      uncertain: 0,
      notApplication: 0,
      total: 2,
    });
    // The case the "cut these first" note is about: two emails, both
    // classified, zero candidates.
    expect(byDomain.get("linkedin.example")).toMatchObject({
      candidates: 0,
      uncertain: 0,
      notApplication: 2,
      total: 2,
    });
    expect(byDomain.get("agency.example")).toMatchObject({ candidates: 0, uncertain: 1, total: 1 });

    // Ordered so the domains that produced the most candidates come first.
    expect((body.senderDomains as Array<{ domain: string }>)[0].domain).toBe("stripe.example");
  });

  it("parses the domain off the address and not off a display name that contains an @", () => {
    expect(senderDomain("nicole@home <careers@acme.example>")).toBe("acme.example");
    expect(senderDomain("CAREERS@ACME.EXAMPLE")).toBe("acme.example");
    expect(senderDomain("no address here")).toBe(null);
    expect(senderDomain("")).toBe(null);
  });

  // Ticket 036c3c6: the THIRD distinct way a trailing character corrupted
  // senderDomain(), after 77ee545 (a NUL passes straight into the domain)
  // and fdeb402 (a trailing NUL defeats the old end-anchored regex). The
  // reviewer who found this one measured a whole FAMILY of trailing
  // characters that each defeated the old `/<([^<>]*)>\s*$/` anchor plus
  // `[>;,\s]+$` cleanup -- some silently, with the wrong domain surviving
  // into storage with no error at all. This is a table/property test over
  // that family, not one assertion per character, so the next character
  // found does not need its own ticket: senderDomain() now matches the
  // domain POSITIVELY (see its own doc comment), so any character outside
  // DOMAIN_LABEL's class (`\p{L}\p{N}_-`, plus "." as the label separator)
  // simply ends the match rather than needing to be named.
  //
  // THIS COMMENT ITSELF STATED THE ROUND-2 BUG WITHOUT NOTICING IT, in its
  // very first version: it said "ANY character outside [a-z0-9.-]", and the
  // implementation agreed, which is exactly how an ASCII-only class shipped.
  // Ending the match is correct when what follows is junk and WRONG when
  // what follows is the rest of a non-ASCII domain -- see the dedicated
  // describe block below for that regression and its fix.
  describe("ticket 036c3c6: trailing junk of any kind yields the same domain as the clean header", () => {
    const expectedDomain = "acme.example";

    it.each(TRAILING_JUNK_FAMILY)("bracketed header, trailing %s", (_label, junk) => {
      const clean = "Acme Careers <careers@acme.example>";
      expect(senderDomain(clean + junk)).toBe(expectedDomain);
    });

    // The bracket-less branch (no "<...>" at all) must be equally immune --
    // it is a separate code path inside senderDomain(), not a fallback that
    // shares the fix for free.
    it.each(TRAILING_JUNK_FAMILY)("bracket-less header, trailing %s", (_label, junk) => {
      const clean = "careers@acme.example";
      expect(senderDomain(clean + junk)).toBe(expectedDomain);
    });

    // Junk BEFORE the domain (immediately after the "@") is not what any of
    // the three tickets measured, but the positive-match fix handles it the
    // same way for free -- asserted here so that stays true on purpose,
    // not by accident.
    it.each(TRAILING_JUNK_FAMILY)('junk immediately after the "@", %s', (_label, junk) => {
      expect(senderDomain(`Acme Careers <careers@${junk}acme.example>`)).toBe(expectedDomain);
    });
  });

  // Ticket 036c3c6, ROUND 2 (opus review `0c3965c`): the fix above shipped
  // with `DOMAIN_LABEL` restricted to ASCII (`[a-z0-9]`), and because the
  // match is unanchored, a character outside that class does not fail the
  // match -- it just ENDS it. That is correct for trailing junk and WRONG
  // for "the rest of a non-ASCII domain": the first non-ASCII letter or
  // digit silently TRUNCATED the domain to a prefix or interior fragment.
  //
  // This is the SAME bug shape as the junk-family describe block above,
  // with the sign flipped into the MORE DAMAGING direction: the original
  // bug INCLUDED trailing junk, splitting one employer across two buckets
  // -- a duplicate row Nicole can see. This one TRUNCATES, MERGING distinct
  // employers into one bucket (every raw-IDN ".jp" sender becomes "jp",
  // "acme_corp.example" collides with a real "acme") -- with no error and
  // no log line, which is exactly the property that made this ticket worth
  // raising three times.
  //
  // The exact rows the reviewer measured, reproduced here as a named
  // regression table (not just inlined into the property test below, so a
  // future reader sees the concrete headers that motivated the fix without
  // having to run the property test to find them).
  describe("ticket 036c3c6 round 2: non-ASCII domain characters are preserved, not truncated at", () => {
    const idnRows: ReadonlyArray<[label: string, header: string, expectedDomain: string]> = [
      ["a bare IDN domain (German umlaut)", "jobs@münchen.example", "münchen.example"],
      [
        "a bracketed IDN domain with an internal hyphen (German umlaut)",
        "HR <jobs@zürich-consulting.ch>",
        "zürich-consulting.ch",
      ],
      ["a bare IDN domain with no Latin characters at all (CJK)", "jobs@日本.jp", "日本.jp"],
      ["a bare IDN domain (Greek)", "jobs@παράδειγμα.gr", "παράδειγμα.gr"],
      ["an underscore in a hostname label", "jobs@acme_corp.example", "acme_corp.example"],
    ];

    it.each(idnRows)("%s", (_label, header, expectedDomain) => {
      expect(senderDomain(header)).toBe(expectedDomain);
    });
  });

  // THE SHAPE FIX the review asked for, not just more rows: "The table [above]
  // is a list of 15 named characters, not a property test. The
  // implementation generalises; the test does not." This block generates
  // its expectations from Unicode's OWN `\p{L}`/`\p{N}` category test
  // (independent of senderDomain()'s internal DOMAIN_PATTERN -- it is not
  // the same RegExp object, so this can fail even if a future edit keeps the
  // production class in sync with itself but wrong), sampled across many
  // scripts, rather than from a hand-picked list -- which is what would have
  // caught the ASCII-only regression before a reviewer had to.
  //
  // WHAT THIS PROPERTY TEST CAN AND CANNOT CATCH (opus review `0c3b6cc` of
  // round 2, on why it still shipped a third truncation bug): the oracle
  // below is written against `\p{L}\p{N}_`, which is the SAME CHARACTER SET
  // senderDomain()'s own DOMAIN_LABEL uses -- a restatement of the
  // production rule, not an independent derivation of "what is a domain".
  // It genuinely catches "the implementation drifted from its own rule"
  // (DOMAIN_LABEL and DOMAIN_PATTERN are not exported and appear only in
  // comments, so narrowing the production class for real does fail this
  // test), but it is STRUCTURALLY INCAPABLE of catching "the rule itself is
  // wrong" -- which is exactly what happened with combining marks: round
  // 2's rule said a mark is not part of a domain, this oracle agreed
  // because it was built from that same rule, and the describe block below
  // is the fix that required an INDEPENDENT fact about domains (how NFC
  // IDN text is actually composed), not a restatement, to find.
  describe("ticket 036c3c6 round 2: a property over ALL Unicode code points, not a list of exceptions", () => {
    // Mirrors DOMAIN_LABEL's identifier rule (letter, number, or
    // underscore -- see DOMAIN_LABEL's own comment in scan.ts for why "_"
    // was pulled in deliberately rather than left to fall out of the
    // class), using the Unicode property escape directly.
    function isDomainIdentifierChar(ch: string): boolean {
      return /[\p{L}\p{N}_]/u.test(ch);
    }

    // One sample per script/category, wide enough that EITHER an
    // ASCII-only regression (what actually shipped) or a too-narrow
    // "letters only, no digits" regression would be caught by at least one
    // row.
    const identifierSamples = [
      "ü",
      "ñ",
      "ø",
      "å", // Latin-1 Supplement / Latin Extended-A
      "α",
      "π",
      "Ω", // Greek
      "д",
      "Я", // Cyrillic
      "א",
      "ا", // Hebrew, Arabic (both right-to-left scripts)
      "日",
      "本",
      "한", // CJK ideographs, Hangul
      "٠",
      "०",
      "０", // Arabic-Indic, Devanagari, fullwidth digit zero
      "a",
      "9", // ASCII baseline
      "_", // the explicit underscore decision
    ];

    // Non-identifier code points: every character from the junk-family
    // table above (so this group subsumes it rather than duplicating it)
    // plus three symbol/emoji characters -- none of which is \p{L}, \p{N}
    // or \p{M} either, so none should survive into the domain.
    //
    // A COMBINING MARK IS DELIBERATELY *NOT* IN THIS LIST (ticket 036c3c6,
    // round 3 -- opus review `0c3b6cc`): an earlier version of this table
    // put a combining acute accent here and asserted it should be EXCLUDED
    // from the domain, same as junk -- which is exactly backwards. A mark
    // always belongs to the character before it, so "excluding" it from the
    // domain is indistinguishable from silently deleting a letter, and that
    // earlier assertion is what let "acme.examplé" (NFD) collapse into the
    // same bucket as "acme.example" with full test-suite ceremony saying it
    // was correct. See the dedicated describe block below for the fix and
    // the third oracle category a mark actually needs -- this list staying
    // mark-free is the fix for THIS block specifically.
    const nonIdentifierSamples = [
      ...TRAILING_JUNK_FAMILY.map(([, junk]) => junk),
      "😀", // emoji -- category So
      "™", // trademark sign -- category So
      "·", // middle dot -- category Po
    ];

    it.each(identifierSamples)(
      "an identifier character (%s) is preserved inside the domain, not truncated at",
      (ch) => {
        // Sanity check on the independent classifier itself, so a sample
        // list typo (a character that is not actually \p{L}/\p{N}/"_")
        // fails loudly here rather than silently weakening the row below.
        expect(isDomainIdentifierChar(ch)).toBe(true);
        expect(senderDomain(`Acme HR <careers@ac${ch}me.example>`)).toBe(
          `ac${ch.toLowerCase()}me.example`,
        );
      },
    );

    it.each(nonIdentifierSamples)(
      "a non-identifier character (%s) is excluded from the domain, not merged into",
      (ch) => {
        expect(isDomainIdentifierChar(ch)).toBe(false);
        expect(senderDomain(`Acme HR <careers@acme.example${ch}>`)).toBe("acme.example");
      },
    );
  });

  // Ticket 036c3c6, ROUND 3 (opus review `0c3b6cc`): round 2's `\p{L}\p{N}`
  // fix improved "münchen" from "m" to "mu" but did not close the class --
  // a COMBINING MARK is a THIRD member of the same truncation family, and
  // the most damaging one measured yet, because it is how LIVE delegated
  // IDN TLDs write ordinary text in NFC, not an edge case of decomposed
  // Latin. `\p{Mc}` DEVANAGARI VOWEL SIGN AA is the SECOND code point of
  // "भारत", so the label used to truncate after one character.
  //
  // A combining mark is never stray trailing junk -- it always belongs to
  // the character before it, so dropping it is indistinguishable from
  // dropping a letter, which is the exact MERGE failure this ticket exists
  // to eliminate. Round 2's own non-identifier table proved this precisely
  // backwards: it asserted "acme.examplé" (NFD: "e" + U+0301) and
  // "acme.example" were the SAME domain -- two genuinely different domains,
  // one bucket, no error, asserted as correct with full test-suite
  // ceremony. The kill-shot test below pins the REVERSE of that assertion.
  describe("ticket 036c3c6 round 3: a combining mark is part of the preceding character, not junk and not a letter", () => {
    // The reviewer's exact regression rows: live, delegated IDN TLDs
    // (भारत since 2014, বাংলা, ไทย) and vocalised Arabic, all written in
    // NFC the way a real mail client would send them, plus münchen in NFD
    // to show this is not only an IDN-TLD problem -- a combining mark can
    // appear on an ordinary Latin domain too.
    const idnMarkRows: ReadonlyArray<[label: string, header: string, expectedDomain: string]> = [
      [
        "a live delegated IDN TLD (Devanagari, NFC) -- DEVANAGARI VOWEL SIGN AA is the 2nd code point of भारत",
        "jobs@example.भारत",
        "example.भारत",
      ],
      ["a live delegated IDN TLD (Bengali, NFC)", "jobs@example.বাংলা", "example.বাংলা"],
      ["a live delegated IDN TLD (Thai, NFC)", "jobs@บริษัท.ไทย", "บริษัท.ไทย"],
      ["vocalised Arabic (harakat, NFC)", "jobs@مثاَل.عرب", "مثاَل.عرب"],
      [
        // UPDATED for ticket 6c57824: the HEADER is still genuine NFD
        // input (u, U+0308 COMBINING DIAERESIS, not precomposed u-umlaut)
        // -- that part of this row is untouched, still proving `\p{M}`
        // keeps a decomposed mark from truncating the label. The
        // EXPECTED domain changed, because it must: senderDomain() now
        // NFC-normalises before matching (6c57824), and "u" + U+0308 has
        // a Latin precomposed equivalent (u-umlaut, U+00FC), so the
        // OUTPUT recomposes to it.
        "an ordinary Latin domain in genuine NFD (u + U+0308 COMBINING DIAERESIS, not precomposed u-umlaut) -- recomposed on output by ticket 6c57824's NFC normalisation",
        "jobs@münchen.example",
        "münchen.example",
      ],
    ];

    it.each(idnMarkRows)("%s", (_label, header, expectedDomain) => {
      expect(senderDomain(header)).toBe(expectedDomain);
    });

    // THE KILL SHOT, reproduced, REVERSED, then REVERSED AGAIN (ticket
    // 6c57824). Round 2 wrongly merged these two headers into one
    // domain; round 3 deliberately made them different, because at the
    // time nothing could tell "a stray appended mark" apart from "the
    // domain's own accented last letter," and a visible split beat a
    // silent merge. 6c57824 removes the ambiguity instead of choosing a
    // side of it: NFC normalisation makes an NFD-spelled "exampl..."
    // and an NFC-spelled "exampl..." the SAME string, so they are now,
    // correctly, the SAME domain again -- not because the merge bug came
    // back, but because these two spellings never named different
    // domains to begin with. See the "6c57824" describe block below for
    // the oracle this is checked against (Unicode's own
    // canonical-decomposition mapping, not this function's own
    // normalize() call).
    it("an NFD combining mark no longer changes the domain -- it is canonically the unmarked letter's accented form", () => {
      const nfdMarked = "jobs@acme.examplé"; // "e" + COMBINING ACUTE ACCENT, explicit
      const nfcMarked = "jobs@acme.examplé"; // precomposed e-acute, U+00E9, explicit
      const unmarked = senderDomain("jobs@acme.example");
      expect(unmarked).toBe("acme.example");
      expect(senderDomain(nfdMarked)).toBe("acme.examplé");
      expect(senderDomain(nfcMarked)).toBe("acme.examplé");
      expect(senderDomain(nfdMarked)).not.toBe(unmarked);
    });

    // THE THIRD ORACLE CATEGORY the review asked for: `isDomainIdentifierChar`
    // above is a single boolean and cannot express a POSITIONAL rule, so a
    // mark needs its own classifier rather than a row moved into either
    // existing list. A mark is legal in CONTINUATION and FINAL position
    // (it attaches to the character immediately before it) but illegal at
    // the START of a label, because there is nothing there for it to
    // combine with -- the same reasoning that excludes a leading "-".
    function isCombiningMark(ch: string): boolean {
      return /\p{M}/u.test(ch);
    }

    const combiningMarkSamples = [
      "́", // COMBINING ACUTE ACCENT, U+0301 (Mn) -- the round-2 table's wrong row
      "ঁ", // BENGALI SIGN CANDRABINDU, U+0981 (Mn)
      "ं", // DEVANAGARI SIGN ANUSVARA, U+0902 (Mn)
      "ा", // DEVANAGARI VOWEL SIGN AA, U+093E (Mc) -- the exact mark from भारत above
      "ি", // BENGALI VOWEL SIGN I, U+09BF (Mc)
      "่", // THAI CHARACTER MAI EK, U+0E48, a tone mark (Mn)
    ];

    // Same identifier check as the round-2 describe block above, redefined
    // locally rather than shared across `describe` closures -- it is a
    // one-line pure predicate, and duplicating it here keeps this block's
    // claim ("a mark is not itself an identifier character") independently
    // checkable without reaching into a sibling block's scope.
    function isDomainIdentifierChar(ch: string): boolean {
      return /[\p{L}\p{N}_]/u.test(ch);
    }

    it.each(combiningMarkSamples)(
      "a combining mark (%s) is confirmed \\p{M} by the independent classifier",
      (ch) => {
        expect(isCombiningMark(ch)).toBe(true);
        // A mark is not itself \p{L}/\p{N}/"_" -- confirms it is a DISTINCT
        // category from identifierSamples above, not a relabelling of one.
        expect(isDomainIdentifierChar(ch)).toBe(false);
      },
    );

    it.each(combiningMarkSamples)(
      "a combining mark (%s) is PRESERVED in continuation position, attached to the character before it",
      (ch) => {
        // UPDATED for ticket 6c57824: senderDomain() now NFC-normalises its
        // input before matching, so the expectation is "the NFC form of the
        // naive concatenation," not "byte-identical to it." For five of
        // these six samples that is the SAME thing (none has a Latin
        // precomposed equivalent to recompose into), but U+0301 COMBINING
        // ACUTE ACCENT does -- "c" + U+0301 canonically composes to LATIN
        // SMALL LETTER C WITH ACUTE (U+0107). Using .normalize("NFC") to
        // build the expectation here is fine for THIS test, whose subject
        // is the character-class/positional rule (unchanged, out of scope
        // for 6c57824) -- it is not standing in for NFC's own correctness,
        // which is established independently (from Unicode's decomposition
        // mapping, not from this function) in the "6c57824" describe block
        // below.
        expect(senderDomain(`Acme HR <careers@ac${ch}me.example>`)).toBe(
          `ac${ch}me.example`.normalize("NFC"),
        );
      },
    );

    it.each(combiningMarkSamples)(
      "a combining mark (%s) is PRESERVED in final position, attached to the character before it",
      (ch) => {
        // Same update and same reasoning as the continuation-position case
        // above: U+0301 after "e" recomposes to LATIN SMALL LETTER E WITH
        // ACUTE (U+00E9); the other five samples are unaffected.
        expect(senderDomain(`Acme HR <careers@acme${ch}.example>`)).toBe(
          `acme${ch}.example`.normalize("NFC"),
        );
      },
    );

    it.each(combiningMarkSamples)(
      "a combining mark (%s) at the START of a label has nothing to combine with, and is skipped like any other non-starting character",
      (ch) => {
        // Right after "@", with no preceding label character -- the same
        // position the round-1 "junk immediately after @" cases probe --
        // the mark cannot start a label, so the overall match starts at the
        // next valid label-start character instead of including it.
        expect(senderDomain(`Acme HR <careers@${ch}acme.example>`)).toBe("acme.example");
      },
    );

    // NOT ASSERTED HERE, on purpose: a mark breaking the "." transition
    // mid-domain (e.g. "sub.<mark>acme.example") truncates to "sub" --
    // DOMAIN_PATTERN's unanchored match returns the FIRST complete match it
    // finds (greedy from the leftmost valid start, no backtracking past a
    // successful shorter match to look for a longer one further on), and
    // "sub" alone is already a complete, valid match before the mark is
    // ever reached. That is a pre-existing property of "junk in the middle
    // of a multi-label domain" generally (true of any disallowed character
    // in that position, not specific to marks) and outside what any of the
    // three rounds of this ticket were raised over -- trailing junk, and a
    // junk/mark character with NOTHING valid before it at all. Asserting a
    // value here would pin behaviour nobody has reviewed as correct.
    //
    // RE-EXAMINED, STILL NOT PINNED (ticket 6c57824, which was dispatched
    // partly to decide this rather than just patch it). NFC normalisation
    // does not touch this case at all: "sub.<junk>acme.example" is not two
    // normalisation forms of one name, it is a byte that is not a domain
    // character sitting between two dots, and no amount of composing
    // combining marks changes that. A real fix would have to change what
    // "the domain" MEANS when the unanchored match finds a short, complete,
    // valid prefix ("sub") before reaching a corrupted continuation of a
    // longer one ("sub.acme.example") -- e.g. search for the LONGEST
    // dot-joined run reachable from "@" rather than the first, or treat an
    // incomplete trailing remainder as grounds to return null instead of a
    // truncated prefix. Every one of those is a change to the MATCHING
    // STRATEGY itself -- the extraction shape -- which this ticket's scope
    // explicitly puts out of bounds ("settled across three rounds...
    // verified at codepoint level"). It is also a genuinely harder call than
    // NFC: unlike "examplé" vs "example" + a mark (which Unicode itself
    // defines as the same string), there is no external authority saying
    // whether "sub.<junk>acme.example" more likely denotes "sub" with
    // trailing garbage or "sub.acme.example" with one corrupted byte in the
    // middle -- both are guesses about intent, not a canonicalisation. A
    // test asserting either answer would be pinning a guess, which is worse
    // than pinning nothing, so this stays an open, argued non-decision
    // rather than a patch: still correct per 036c3c6's reviewer, for a
    // reason that still holds after this ticket's own re-examination.
  });

  describe("ticket 6c57824: NFC normalisation makes canonically-equal domains bucket together", () => {
    // ORACLE: Unicode's own canonical-equivalence definition, not
    // senderDomain()'s regex and not a call to .normalize() used to DERIVE
    // the expected answer -- that would be the restatement trap this ticket
    // was dispatched to avoid repeating one layer out (036c3c6's three
    // review rounds each shipped a property test that could only catch
    // "implementation drifted from the rule," never "the rule is wrong").
    //
    // LATIN SMALL LETTER E WITH ACUTE (U+00E9) has a canonical decomposition
    // to LATIN SMALL LETTER E (U+0065) + COMBINING ACUTE ACCENT (U+0301) --
    // a mapping recorded in the Unicode Character Database itself, not
    // computed by this codebase or by String.prototype.normalize. LATIN
    // SMALL LETTER N WITH TILDE (U+00F1) decomposes the same way, to "n"
    // (U+006E) + COMBINING TILDE (U+0303). Two spellings related by exactly
    // that mapping are canonically equivalent BY DEFINITION, independent of
    // whether this function (or any function) normalises anything.
    //
    // IDNA2008 (RFC 5891 section 5.2) goes further and REQUIRES an
    // internationalised domain label to be NFC before it is used or
    // compared at all -- so "these two headers name the same domain" is not
    // a preference this test is asserting, it is the rule the DNS itself
    // applies to IDN labels.
    //
    // Every fixture below is built with an explicit `\uXXXX` escape for
    // every non-ASCII code point -- NEVER by typing an accented character
    // directly into this source file as a literal glyph. That is the exact
    // shape of the mistake this ticket's dispatch names: round 3 of
    // 036c3c6 typed a "m\u00fcnchen" row meant to exercise a decomposed
    // sequence, but typed the precomposed "\u00fc" instead, and it read
    // back looking identical in every editor and every diff while testing
    // no combining mark at all, for three review rounds.
    const pairs: ReadonlyArray<
      [label: string, nfcForm: string, nfdForm: string, baseLetter: string]
    > = [
      [
        "LATIN SMALL LETTER E WITH ACUTE (U+00E9) vs e (U+0065) + COMBINING ACUTE ACCENT (U+0301)",
        "acme.caf\u00e9.example",
        "acme.cafe\u0301.example",
        "e",
      ],
      [
        "LATIN SMALL LETTER N WITH TILDE (U+00F1) vs n (U+006E) + COMBINING TILDE (U+0303)",
        "acme.ma\u00f1ana.example",
        "acme.man\u0303ana.example",
        "n",
      ],
    ];

    it.each(pairs)(
      "fixture check (%s): the NFC and NFD forms are a genuine canonical pair, not a mistyped one",
      (_label, nfcForm, nfdForm, baseLetter) => {
        // The NFD form carries one extra UTF-16 unit: the precomposed
        // letter became two code points (base letter + combining mark).
        expect(nfdForm.length).toBe(nfcForm.length + 1);
        // The NFC fixture is already in NFC (nothing left to compose) and
        // is NOT already NFD (it has something to decompose) -- so it is
        // genuinely precomposed, not an ASCII row that happens to pass by
        // not exercising a mark at all.
        expect(nfcForm.normalize("NFC")).toBe(nfcForm);
        expect(nfcForm.normalize("NFD")).not.toBe(nfcForm);
        // The NFD fixture is already fully decomposed, by its own
        // normalize("NFD") (a true fixed point -- confirms there is
        // nothing FURTHER to decompose, not merely that it differs from
        // the NFC form).
        expect(nfdForm.normalize("NFD")).toBe(nfdForm);
        // The NFC fixture contains NO combining mark at all, and the NFD
        // fixture contains EXACTLY ONE -- checked by Unicode category, not
        // by eye and not by a hardcoded index (so a typo in a position
        // literal cannot silently pass).
        const nfcMarks = [...nfcForm].filter((ch) => /\p{M}/u.test(ch));
        const nfdMarks = [...nfdForm].filter((ch) => /\p{M}/u.test(ch));
        expect(nfcMarks.length).toBe(0);
        expect(nfdMarks.length).toBe(1);
        // That one mark sits immediately after the stated base letter --
        // confirming it is attached to the right character, not floating
        // somewhere else in the string by accident of construction.
        const markIndex = [...nfdForm].findIndex((ch) => /\p{M}/u.test(ch));
        expect([...nfdForm][markIndex - 1]).toBe(baseLetter);
        // The one place this check uses .normalize() to relate the two
        // fixtures to each other -- and it is verifying the FIXTURE'S OWN
        // consistency (that this pair really is the canonical pair the
        // table above claims), not building the value senderDomain() is
        // asserted to return below, which is a separate, independently
        // typed literal in a different test.
        expect(nfdForm.normalize("NFC")).toBe(nfcForm);
      },
    );

    it.each(pairs)(
      "%s: NFC-precomposed and NFD-decomposed headers bucket to the SAME literal domain",
      (_label, nfcForm, nfdForm) => {
        // nfcForm is typed directly in the table above from an explicit
        // \u00e9 / \u00f1 escape -- it is not derived here by calling
        // .normalize() on nfdForm. Asserting BOTH inputs against this one
        // independently-constructed literal is what "canonically-equal
        // domains bucket together" means operationally.
        expect(senderDomain(`careers@${nfcForm}`)).toBe(nfcForm);
        expect(senderDomain(`careers@${nfdForm}`)).toBe(nfcForm);
      },
    );
  });

  // Ticket 77ee545: classifyEmailImportMessages buckets "no domain at all"
  // (senderDomain() returned null) under a sentinel key so it can share one
  // Map<string, ...> with every real domain string. senderDomain() does not
  // require a TLD -- it lowercases and matches a domain-shaped run of
  // characters after the "@" (ticket 036c3c6) -- so an address like
  // "careers@null" really does produce the plain four-character domain
  // string "null". If the sentinel were that same string, this test's two
  // buckets would silently merge into one.
  it("keeps the no-domain bucket apart from a sender domain that is literally the text null", async () => {
    const h = await harness([
      {
        id: "m-no-address",
        // No "@" anywhere, so senderDomain() returns null -- this message
        // belongs in the no-domain bucket.
        sender: "No Reply Department",
        subject: "A note with no address to parse",
        receivedAt: daysBefore(2),
        reading: digestReading(),
      },
      {
        id: "m-domain-is-null",
        // senderDomain() returns the literal string "null" here -- a real
        // domain, not the absence of one.
        sender: "Careers <careers@null>",
        subject: "We received your application",
        receivedAt: daysBefore(1),
        reading: confirmationReading("Nullco", "Engineer"),
      },
    ]);

    const body = (await scan(h)).json();
    const senderDomainsBody = body.senderDomains as Array<{ domain: string | null }>;
    const byDomain = new Map(senderDomainsBody.map((entry) => [entry.domain, entry]));

    // Exactly two buckets -- not the one a collision would leave, and not a
    // spurious third either.
    expect(senderDomainsBody).toHaveLength(2);
    // The no-address message landed in the null-domain bucket, alone.
    expect(byDomain.get(null)).toMatchObject({
      candidates: 0,
      uncertain: 0,
      notApplication: 1,
      total: 1,
    });
    // The "careers@null" message landed in its OWN bucket, keyed by the real
    // string "null" -- not merged into the bucket above.
    expect(byDomain.get("null")).toMatchObject({
      candidates: 1,
      uncertain: 0,
      notApplication: 0,
      total: 1,
    });
  });
});

// ---------------------------------------------------------------------------
// Approve-one
// ---------------------------------------------------------------------------

/**
 * THE CREATE PATH, WHICH IS NOW THE SCAN'S (ticket 762db9a, epic 4ac17ee).
 *
 * Every claim in this describe used to be made about POST /approve, because
 * that was the only way a candidate became an application. The scan drives the
 * SAME transaction now, so the claims are unchanged and the actor is not -- and
 * the approve route's remaining job, as the durable guard against a client
 * holding an older candidate list, is asserted at the bottom.
 */
describe("the scan creates applications for confident candidates", () => {
  it("creates one application per candidate, immediately, with origin 'email' and one status event each", async () => {
    const h = await harness(MIXED_MAILBOX);
    const body = (await scan(h)).json() as ScanJson;

    // NO APPROVE CALL ANYWHERE IN THIS TEST -- the acceptance criterion in one
    // line.
    expect(body.createdApplications).toHaveLength(3);
    for (const created of body.createdApplications) {
      expect(created.applicationId).toMatch(/^[0-9a-f-]{36}$/);
    }

    const applications = await pool.query(
      "SELECT company, role, origin, job_url, notes FROM applications WHERE user_id = $1 ORDER BY company ASC",
      [h.userId],
    );
    expect(applications.rows).toEqual([
      {
        company: "Linear",
        role: "Full-stack Engineer",
        origin: "email",
        job_url: null,
        notes: null,
      },
      {
        company: "Notion",
        role: "Senior Software Engineer",
        origin: "email",
        job_url: null,
        notes: null,
      },
      {
        company: "Stripe",
        role: "Backend Engineer",
        origin: "email",
        job_url: null,
        notes: null,
      },
    ]);

    // ONE status event each, carrying the SAME fixed code approve-one wrote --
    // a code plus the category, never the subject, body or evidence sentence.
    const events = await pool.query(
      `SELECT a.company, se.status, se.source, se.raw_note FROM status_events se
         JOIN applications a ON a.id = se.application_id
         WHERE a.user_id = $1 ORDER BY a.company ASC`,
      [h.userId],
    );
    expect(events.rows).toEqual([
      {
        company: "Linear",
        status: "rejected",
        source: "email",
        raw_note: "Imported from email (application_rejection)",
      },
      {
        company: "Notion",
        status: "applied",
        source: "email",
        raw_note: "Imported from email (application_confirmation)",
      },
      {
        company: "Stripe",
        status: "applied",
        source: "email",
        raw_note: "Imported from email (application_confirmation)",
      },
    ]);
  });

  it("imports a rejection as 'rejected', not as live", async () => {
    const h = await harness(MIXED_MAILBOX);
    const body = (await scan(h)).json() as ScanJson;

    const linear = body.createdApplications.find((row) => row.company === "Linear") as {
      applicationId: string;
      status: string;
    };
    expect(linear.status).toBe("rejected");
    const events = await pool.query("SELECT status FROM status_events WHERE application_id = $1", [
      linear.applicationId,
    ]);
    expect(events.rows).toEqual([{ status: "rejected" }]);
  });

  it("answers already_approved, and creates nothing more, when a client approves what the scan created", async () => {
    // THE DURABLE GUARD, from the other side. `rows` is a view computed per
    // request and a client can still name a message it saw earlier; the row
    // lock plus `WHERE application_id IS NULL` is what makes the second attempt
    // a report rather than a second application.
    const h = await harness(MIXED_MAILBOX);
    const body = (await scan(h)).json() as ScanJson;
    const created = body.createdApplications[0];

    const first = await approve(h, created.messageId);
    const second = await approve(h, created.messageId);

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      created: false,
      reason: "already_approved",
      applicationId: created.applicationId,
    });
    expect(second.json()).toEqual(first.json());

    expect(await applicationCount(h.userId)).toBe(3);
  });

  it("creates nothing when the tracker already holds that company and role", async () => {
    const h = await harness(MIXED_MAILBOX);
    const existing = await createApplication({
      userId: h.userId,
      company: "Stripe",
      role: "Backend Engineer",
    });

    const body = (await scan(h)).json() as ScanJson;
    // ED55128'S DEDUP, NOW GATING A WRITE. It kept Stripe out of the offered
    // rows before the inversion; it keeps it out of her tracker now, which is
    // the same rule doing a strictly more consequential job.
    expect(body.createdApplications.map((r) => r.company)).not.toContain("Stripe");
    expect(body.createdApplications.map((r) => r.company).sort()).toEqual(["Linear", "Notion"]);
    expect(body.alreadyTrackedCount).toBe(1);

    // ...and even reaching the approve route by its row id creates nothing.
    const candidate = await pool.query<{ id: string }>(
      "SELECT id::text AS id FROM email_import_messages WHERE gmail_message_id = $1",
      ["m-stripe"],
    );
    const response = await approve(h, candidate.rows[0].id);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      created: false,
      reason: "already_tracked",
      applicationId: existing.id,
    });

    // The one she already had, plus the two the scan created.
    expect(await applicationCount(h.userId)).toBe(3);
  });

  it("refuses to approve an uncertain row", async () => {
    const h = await harness(MIXED_MAILBOX);
    await scan(h);
    const uncertain = await pool.query<{ id: string }>(
      "SELECT id::text AS id FROM email_import_messages WHERE verdict = 'uncertain'",
    );

    const response = await approve(h, uncertain.rows[0].id);
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("not_approvable");
  });

  it("404s on another user's candidate, and on a nonexistent one", async () => {
    const mine = await harness(MIXED_MAILBOX);
    const theirs = await harness(MIXED_MAILBOX);
    const theirRow = ((await scan(theirs)).json() as ScanJson).createdApplications[0];

    expect((await approve(mine, theirRow.messageId)).statusCode).toBe(404);
    expect((await approve(mine, "00000000-0000-4000-8000-000000000000")).statusCode).toBe(404);
  });

  it("requires a session", async () => {
    const h = await harness(MIXED_MAILBOX);
    const row = ((await scan(h)).json() as ScanJson).createdApplications[0];
    const response = await h.app.inject({
      method: "POST",
      url: `/email-import/candidates/${row.messageId}/approve`,
      payload: {},
    });
    expect(response.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// The pending count (ticket 8cbe57b) -- Nicole's "Update from email (39)".
//
// THE PROPERTY THAT MATTERS: this reads correctly with NO scan object in
// play at all -- no scanId in the request, nothing in server memory tying
// it to the scan that found the rows. That is the whole reason this
// endpoint exists rather than a field on EmailImportScanResponse: it is
// what makes the count survive a page reload after Done, which is the case
// Nicole named ("if they do hit done or leave before sorting").
// ---------------------------------------------------------------------------

describe("GET /email-import/pending-count", () => {
  it("is zero before anything has ever been examined", async () => {
    const h = await harness(MIXED_MAILBOX);
    const response = await pendingCount(h);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ pendingCount: 0 });
  });

  it("is zero after a scan that created everything it was confident about", async () => {
    const h = await harness(MIXED_MAILBOX);
    const scanBody = (await scan(h)).json() as ScanJson;
    // Three before the inversion (ticket 762db9a): three rows she still had to
    // approve. The count's definition is untouched -- "an application-verdict
    // message that would still render as something she has to decide" -- and
    // the answer changed because the deciding did.
    expect(scanBody.createdApplications).toHaveLength(3);

    const response = await pendingCount(h);
    expect(response.json()).toEqual({ pendingCount: 0 });
  });

  /**
   * THE RELOAD CASE, PROVEN AT THE WIRE LEVEL. This request carries no
   * scanId and this test never passes one anywhere -- `pendingCount` reads
   * the global, persisted table directly, exactly as a freshly reloaded
   * dashboard with nothing in memory would. If this ever regressed into a
   * read scoped by the most recent scan, this test would still pass (one
   * scan ran); the NEXT test is the one that would catch that regression.
   */
  it("answers with no scanId in the request at all, and no scan has to still be the 'latest' one", async () => {
    // AN AMBIGUOUS STATUS EMAIL, which is the population an inverted scan still
    // leaves undecided and therefore the one that makes this test's answer
    // non-zero. Two Affirm applications, one of them untitled, so an untitled
    // Affirm rejection matches both and the scan asks rather than acts.
    const h = await harness(AMBIGUOUS_MAILBOX);
    await trackedApplicationFor(h.userId, "Affirm", null, "applied");
    await trackedApplicationFor(h.userId, "Affirm", "Staff Engineer", "applied");

    const first = (await scan(h)).json() as ScanJson;
    expect(first.statusChoices).toHaveLength(1);
    expect(first.createdApplications).toEqual([]);
    expect((await pendingCount(h)).json()).toEqual({ pendingCount: 1 });

    // A second, brand-new scan over the SAME window -- re-scanning is the
    // permanent, normal case (ticket ed55128's header). It reclaims the same
    // messages and finds nothing new; the pending count must not care which
    // scan is "latest" because it is not reading any particular scan's rows.
    await scan(h);

    const response = await pendingCount(h);
    expect(response.json()).toEqual({ pendingCount: 1 });
  });

  it("excludes a message dedup covers -- even though its application_id is never set", async () => {
    const h = await harness(MIXED_MAILBOX);

    // A SEPARATE PATH NOW TRACKS NOTION (e.g. a live search finding the same
    // posting, or the user adding it by hand) -- company and role match the
    // Notion candidate message's exactly, so dedup now covers it too.
    // Terminal ('rejected') on purpose: isLegalEmailStatusTransition refuses
    // every transition out of a terminal status, which is what keeps the
    // Notion confirmation's implied "applied" fully settled as "already
    // tracked, nothing to do" (statusUnchangedCount) rather than landing in
    // `statusChoices` as a still-pending auto-apply -- countPendingEmailImportDecisions
    // never runs applyEmailImportStatusUpdate itself (see its own doc
    // comment on why), so a message that COULD still legally auto-apply
    // would correctly keep counting as pending here, not be mistaken for
    // settled.
    const existing = await createApplication({
      userId: h.userId,
      company: "Notion",
      role: "Senior Software Engineer",
    });
    await pool.query(
      "INSERT INTO status_events (application_id, status, source, raw_note) VALUES ($1, 'rejected', 'manual', 'test fixture')",
      [existing.id],
    );

    // THE SCAN RUNS AFTER the hand-made Notion row exists, so the Notion
    // message is deduped and never created; Stripe and Linear are.
    const scanBody = (await scan(h)).json() as ScanJson;
    expect(scanBody.createdApplications.map((r) => r.company).sort()).toEqual(["Linear", "Stripe"]);
    expect(scanBody.alreadyTrackedCount).toBe(1);

    // approveEmailImportCandidate's "duplicate" outcome never sets this
    // message's application_id (see store.ts's own comment on that), so a
    // naive `application_id IS NULL` count would still call the Notion row
    // pending. It must not: classifyEmailImportMessages re-runs the SAME
    // dedup and status-decision checks buildEmailImportScanResponse runs,
    // which is the entire reason countPendingEmailImportDecisions reuses it
    // instead of a second, cheaper definition of "pending".
    const notionRow = await pool.query<{ application_id: string | null }>(
      "SELECT application_id::text AS application_id FROM email_import_messages WHERE user_id = $1 AND gmail_message_id = $2",
      [h.userId, "m-notion"],
    );
    expect(notionRow.rows).toEqual([{ application_id: null }]);
    expect((await pendingCount(h)).json()).toEqual({ pendingCount: 0 });
  });

  it("requires a session", async () => {
    const h = await harness(MIXED_MAILBOX);
    const response = await h.app.inject({
      method: "GET",
      url: "/email-import/pending-count",
    });
    expect(response.statusCode).toBe(401);
  });

  /**
   * THE N+1 THAT WAS FIXED, PINNED SO IT STAYS FIXED.
   *
   * 8cbe57b's adversarial review measured this endpoint calling
   * findApplicationMatchesForEmailImport -- `SELECT <all columns> FROM
   * applications WHERE user_id = $1`, with the matching done in JS -- ONCE
   * PER unsettled message: 162 queries and ~300ms at her real figures (152
   * applications, 160 unsettled messages) to produce a single integer, paid
   * on every dashboard mount and after every completed scan, including the
   * common case where the answer is zero. The fix filters the applications
   * array classifyEmailImportMessages already RECEIVES.
   *
   * ASSERTED AS A CONSTANT RATHER THAN AS A NUMBER, deliberately. Pinning
   * "exactly 4 queries" would break on any unrelated change to how a session
   * is looked up and would say nothing about scaling, which is the actual
   * property. Comparing a small mailbox against a 10x one catches the
   * regression this exists to catch -- a per-message query makes the two
   * differ by construction -- and the absolute ceiling below catches a
   * per-request blow-up that happened to scale with nothing.
   *
   * Seeded through recordEmailImportVerdict rather than through a scan: the
   * claim under test is about the READ, and paying for 44 fake
   * classifications to set it up would make this the slowest test in the file
   * for no gain.
   */
  it("answers in a CONSTANT number of queries however many candidates and applications there are", async () => {
    async function queriesToCount(candidates: number, applications: number): Promise<number> {
      const h = await harness([]);
      const importScan = await createEmailImportScan({
        userId: h.userId,
        windowStart: daysBefore(90),
        windowEnd: NOW,
        lookbackDays: 90,
      });
      for (let i = 0; i < candidates; i += 1) {
        await recordEmailImportVerdict({
          userId: h.userId,
          scanId: importScan.id,
          gmailMessageId: `pending-count-${i}`,
          threadId: `pending-count-thread-${i}`,
          verdict: "application",
          uncertainReason: null,
          category: "application_confirmation",
          applicationConfidence: 95,
          company: `Employer ${i}`,
          role: `Engineer ${i}`,
          sender: `careers@employer${i}.example`,
          senderDomain: `employer${i}.example`,
          receivedAt: daysBefore(10),
        });
      }
      for (let i = 0; i < applications; i += 1) {
        await createApplication({
          userId: h.userId,
          company: `Unrelated ${i}`,
          role: `Role ${i}`,
        });
      }
      // A SET-ASIDE ROW IS IN THE MEASUREMENT TOO (ticket c62e5f7): it is
      // still counted as pending, so it must still be counted for free.
      if (candidates > 0) {
        const firstRow = await pool.query<{ id: string }>(
          "SELECT id::text AS id FROM email_import_messages WHERE user_id = $1 LIMIT 1",
          [h.userId],
        );
        expect((await dismiss(h, firstRow.rows[0].id)).statusCode).toBe(200);
      }

      let queries = 0;
      const original = pool.query.bind(pool) as unknown as (...args: unknown[]) => Promise<unknown>;
      const spy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
        queries += 1;
        return original(...args);
      }) as never);
      try {
        const response = await pendingCount(h);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ pendingCount: candidates });
      } finally {
        spy.mockRestore();
      }
      return queries;
    }

    const small = await queriesToCount(4, 5);
    const large = await queriesToCount(40, 50);

    // THE SCALING CLAIM. An N+1 makes these differ by 36 by construction.
    expect(large).toBe(small);
    // And the constant itself is small -- the three reads in the
    // Promise.all plus the session lookup, nothing per message.
    expect(small).toBeLessThanOrEqual(6);
  });
});

// ---------------------------------------------------------------------------
// Setting a row aside without deciding it (ticket c62e5f7)
// ---------------------------------------------------------------------------

/**
 * THE BUG THIS BLOCK EXISTS FOR.
 *
 * A skip was written NOWHERE. `email_import_messages` had no column that
 * could hold one and there was no skip endpoint, so a skip was React state
 * and `resetImportState()` cleared it from three call sites INCLUDING the
 * Done button. Nicole's instruction was "no dont make the skipped ones
 * disappear. they can be left until the user wants to decide"; what shipped
 * was "they can be left until she presses Done".
 *
 *   She skips ten rows -> presses Done -> the ten skips are gone at that
 *   moment, no reload involved -> the next scan offers all ten again as
 *   fresh unmarked candidates. She re-skips every one, every time.
 *
 * Pressing Done is a CLIENT-SIDE reset and reaches no endpoint at all, which
 * is exactly why the server-side test for "survives Done" is this: dismiss,
 * then start a brand-new scan with nothing carried over. That is strictly
 * more than Done did -- it throws away the scan as well as the screen.
 *
 * Both halves of 945e806's discipline are asserted, through the real routes:
 * the candidate does not return, AND nothing is paid to find that out.
 */
describe("setting a row aside without deciding it", () => {
  const ONE_CONFIRMATION: readonly FakeMessage[] = [
    {
      id: "m-affirm",
      sender: "Affirm Careers <careers@affirm.example>",
      subject: "We got your application",
      receivedAt: daysBefore(5),
      reading: confirmationReading("Affirm", "Staff Engineer"),
    },
  ];

  it("survives Done, a reload and the next scan -- not re-offered, still counted, and free", async () => {
    const h = await harness(ONE_CONFIRMATION);

    const first = (await scan(h)).json() as ScanJson;
    expect(first.createdApplications).toHaveLength(1);
    expect(first.dismissedCount).toBe(0);
    await undecideCandidates(h.userId);

    const dismissed = await dismiss(h, first.createdApplications[0].messageId);
    expect(dismissed.statusCode).toBe(200);
    expect(dismissed.json()).toEqual({ dismissed: true });

    const classifiedBefore = [...h.classifier.classified];
    const fetchedBefore = [...h.mailbox.fetched];
    expect(classifiedBefore).toHaveLength(1);

    // A BRAND-NEW SCAN, which is more than Done throws away: Done clears the
    // screen, this clears the screen AND the scan.
    const second = (await scan(h)).json() as ScanJson;

    // IT DOES NOT COME BACK -- AND, SINCE THE INVERSION, IS NOT CREATED. That
    // is the statement that now matters: the flag gates a write into her
    // tracker, not an offer she could ignore.
    expect(second.rows).toEqual([]);
    expect(second.createdApplications).toEqual([]);
    expect(await applicationCount(h.userId)).toBe(0);
    // Counted, not hidden -- so the response's arithmetic still adds up: one
    // message examined, one accounted for.
    expect(second.dismissedCount).toBe(1);
    expect(second.examinedCount).toBe(1);
    // And not mislabelled as any of the things it is not. Each of these would
    // be a lie about a row she has not decided.
    expect(second.approvedCount).toBe(0);
    expect(second.alreadyTrackedCount).toBe(0);
    expect(second.applicationDeletedCount).toBe(0);
    expect(second.uncertainCount).toBe(0);
    expect(second.complete).toBe(true);

    // NOT ONE EXTRA ANTHROPIC CALL AND NOT ONE EXTRA GMAIL FETCH. The message
    // row survives untouched, so the claim step still recognises the Gmail id
    // for free -- 945e806's lesson, which a skip gets without needing a
    // second mechanism because nothing about a skip removes anything.
    expect(h.classifier.classified).toEqual(classifiedBefore);
    expect(h.mailbox.fetched).toEqual(fetchedBefore);

    // AND IT STILL COUNTS AS PENDING -- this ticket's design question,
    // answered. Read with no scanId in the request at all, which is the
    // reload case: skipping is DEFERRAL, so the work is still hers and the
    // button must not tell her she is finished.
    expect((await pendingCount(h)).json()).toEqual({ pendingCount: 1 });
  });

  it("is idempotent: a second skip of the same row answers 200 and does not move the timestamp", async () => {
    const h = await harness(ONE_CONFIRMATION);
    const first = (await scan(h)).json() as ScanJson;
    const candidateId = first.createdApplications[0].messageId;
    await undecideCandidates(h.userId);

    expect((await dismiss(h, candidateId)).statusCode).toBe(200);
    const firstStamp = await pool.query<{ dismissed_at: Date }>(
      "SELECT dismissed_at FROM email_import_messages WHERE id = $1",
      [candidateId],
    );

    // A double click is a user action, not a server complaint.
    const again = await dismiss(h, candidateId);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ dismissed: true });

    const secondStamp = await pool.query<{ dismissed_at: Date }>(
      "SELECT dismissed_at FROM email_import_messages WHERE id = $1",
      [candidateId],
    );
    expect(secondStamp.rows[0].dismissed_at).toEqual(firstStamp.rows[0].dismissed_at);
  });

  it("puts a row back in play when the skip is undone -- the other half of the Reject toggle", async () => {
    const h = await harness(ONE_CONFIRMATION);
    const first = (await scan(h)).json() as ScanJson;
    const candidateId = first.createdApplications[0].messageId;
    await undecideCandidates(h.userId);

    expect((await dismiss(h, candidateId)).statusCode).toBe(200);
    const second = (await scan(h)).json() as ScanJson;
    expect(second.rows).toEqual([]);
    expect(second.createdApplications).toEqual([]);

    const restored = await restore(h, candidateId);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toEqual({ dismissed: false });

    // Back in play, from the same message row -- and since the inversion,
    // "back in play" means the next scan CREATES it. The toggle really is a
    // toggle and not a one-way door within a session.
    const third = (await scan(h)).json() as ScanJson;
    expect(third.createdApplications).toHaveLength(1);
    expect(third.createdApplications[0].messageId).toBe(candidateId);
    expect(third.dismissedCount).toBe(0);
    expect((await pendingCount(h)).json()).toEqual({ pendingCount: 0 });

    // Undoing a skip that was never made is the same answer: the end state is
    // what was asked for either way.
    expect((await restore(h, candidateId)).statusCode).toBe(200);
  });

  it("lets her change her mind and approve a row she skipped, clearing the skip", async () => {
    // The Approve button stays live on a skipped row, so this is an ordinary
    // path -- and the one the schema's dismissed_check made the approve
    // transaction clear the flag for, in the same statement.
    const h = await harness(ONE_CONFIRMATION);
    const first = (await scan(h)).json() as ScanJson;
    const candidateId = first.createdApplications[0].messageId;
    await undecideCandidates(h.userId);
    expect((await dismiss(h, candidateId)).statusCode).toBe(200);

    const created = await approve(h, candidateId);
    expect(created.statusCode).toBe(201);
    expect(await applicationCount(h.userId)).toBe(1);

    const row = await pool.query<{ dismissed_at: Date | null; application_id: string | null }>(
      "SELECT dismissed_at, application_id::text AS application_id FROM email_import_messages WHERE id = $1",
      [candidateId],
    );
    expect(row.rows[0].dismissed_at).toBeNull();
    expect(row.rows[0].application_id).not.toBeNull();

    // Reported as created, not as set aside, and no longer pending at all.
    const second = (await scan(h)).json() as ScanJson;
    expect(second.rows).toEqual([]);
    expect(second.approvedCount).toBe(1);
    expect(second.dismissedCount).toBe(0);
    expect((await pendingCount(h)).json()).toEqual({ pendingCount: 0 });
  });

  it("refuses to set aside a row that has already been decided", async () => {
    const h = await harness(ONE_CONFIRMATION);
    const first = (await scan(h)).json() as ScanJson;
    const candidateId = first.createdApplications[0].messageId;

    // NO APPROVE CALL NEEDED TO REACH THIS ANY MORE, which is epic 4ac17ee's
    // question 5 in one assertion: the scan decides every confident candidate
    // itself, so this is what the dismiss endpoint answers in the ordinary
    // inverted flow.
    //
    // 409, not 404: the candidate exists and this account owns it. What does
    // not exist is anything left to defer about it.
    const refused = await dismiss(h, candidateId);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "not_dismissable" });

    // And the approval is untouched.
    expect(await applicationCount(h.userId)).toBe(1);
  });

  it("refuses to set aside an uncertain row, which was never offered in the first place", async () => {
    const h = await harness(MIXED_MAILBOX);
    await scan(h);
    const uncertain = await pool.query<{ id: string }>(
      "SELECT id::text AS id FROM email_import_messages WHERE user_id = $1 AND verdict = 'uncertain'",
      [h.userId],
    );
    expect(uncertain.rows).toHaveLength(1);

    const refused = await dismiss(h, uncertain.rows[0].id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "not_dismissable" });
  });

  it("cannot set aside another account's candidate, and says 'no such candidate' rather than 'forbidden'", async () => {
    const owner = await harness(ONE_CONFIRMATION);
    const stranger = await harness(ONE_CONFIRMATION);
    const candidateId = ((await scan(owner)).json() as ScanJson).createdApplications[0].messageId;
    await undecideCandidates(owner.userId);

    // Indistinguishable from a candidate that never existed -- a message row
    // id is a uuid in a URL.
    expect((await dismiss(stranger, candidateId)).statusCode).toBe(404);
    expect((await restore(stranger, candidateId)).statusCode).toBe(404);

    const row = await pool.query<{ dismissed_at: Date | null }>(
      "SELECT dismissed_at FROM email_import_messages WHERE id = $1",
      [candidateId],
    );
    expect(row.rows[0].dismissed_at).toBeNull();
  });

  it("requires a session on both directions", async () => {
    const h = await harness(ONE_CONFIRMATION);
    const candidateId = ((await scan(h)).json() as ScanJson).createdApplications[0].messageId;
    const url = `/email-import/candidates/${candidateId}/dismiss`;

    expect((await h.app.inject({ method: "POST", url })).statusCode).toBe(401);
    expect((await h.app.inject({ method: "DELETE", url })).statusCode).toBe(401);
  });

  it("leaves the rows she did not skip exactly where they were", async () => {
    const h = await harness(MIXED_MAILBOX);
    const first = (await scan(h)).json() as ScanJson;
    expect(first.createdApplications).toHaveLength(3); // Stripe, Notion, Linear.
    await undecideCandidates(h.userId);

    const stripe = first.createdApplications.find((row) => row.company === "Stripe") as {
      messageId: string;
    };
    expect((await dismiss(h, stripe.messageId)).statusCode).toBe(200);

    const second = (await scan(h)).json() as ScanJson;
    expect(second.createdApplications.map((row) => row.company).sort()).toEqual([
      "Linear",
      "Notion",
    ]);
    expect(second.dismissedCount).toBe(1);
    // One decision still owed: the row she set aside. The other two are in her
    // tracker.
    expect((await pendingCount(h)).json()).toEqual({ pendingCount: 1 });
  });
});

// ---------------------------------------------------------------------------
// Re-scanning: the NORMAL steady state, not the sad path
// ---------------------------------------------------------------------------

describe("re-scanning", () => {
  it("finds nothing new once the candidates have been approved -- and spends nothing doing it", async () => {
    const h = await harness(MIXED_MAILBOX);
    const first = (await scan(h)).json() as ScanJson;
    expect(first.createdApplications).toHaveLength(3);

    const classifiedOnFirstScan = [...h.classifier.classified];
    const fetchedOnFirstScan = [...h.mailbox.fetched];
    expect(classifiedOnFirstScan.length).toBe(5);

    const second = (await scan(h)).json();

    // NOTHING NEW. Not an error, not an empty mailbox -- the steady state.
    expect(second.rows).toEqual([]);
    expect(second.approvedCount).toBe(3);
    expect(second.examinedCount).toBe(5);
    expect(second.complete).toBe(true);

    // And not one extra model call or message fetch: every id was recognised
    // from its stored verdict.
    expect(h.classifier.classified).toEqual(classifiedOnFirstScan);
    expect(h.mailbox.fetched).toEqual(fetchedOnFirstScan);
  });

  it("finds nothing new even with nothing approved, because the user already tracks those applications", async () => {
    const h = await harness(MIXED_MAILBOX);
    await createApplication({ userId: h.userId, company: "Stripe", role: "Backend Engineer" });
    await createApplication({
      userId: h.userId,
      company: "Notion",
      role: "Senior Software Engineer",
    });
    await createApplication({ userId: h.userId, company: "Linear", role: "Full-stack Engineer" });

    const body = (await scan(h)).json();

    expect(body.rows).toEqual([]);
    expect(body.alreadyTrackedCount).toBe(3);
    // Still honest about the one it could not resolve.
    expect(body.uncertainCount).toBe(1);
  });

  it("still surfaces genuinely new mail on a re-scan", async () => {
    const h = await harness([
      ...MIXED_MAILBOX,
      {
        id: "m-vercel",
        sender: "Vercel <careers@vercel.example>",
        subject: "Thanks for applying to Vercel",
        receivedAt: daysBefore(1),
        reading: confirmationReading("Vercel", "Platform Engineer"),
      },
    ]);
    const first = (await scan(h)).json();
    for (const row of first.rows as Array<{ id: string }>) await approve(h, row.id);

    const before = h.classifier.classified.length;
    const second = (await scan(h)).json();

    expect(second.rows).toEqual([]);
    expect(h.classifier.classified.length).toBe(before);
    expect(second.approvedCount).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// Deleting an approved application (ticket 945e806)
// ---------------------------------------------------------------------------

/**
 * THE LOOP THIS WHOLE TICKET TURNS ON.
 *
 * `email_import_messages` holds a verdict and an application_id per examined
 * message. Delete the application without handling that link and the next
 * scan sees a classified message with no application and offers it again --
 * Nicole deletes five wrong Google rows, re-scans, and they come straight
 * back. Worse, until migration 1798300000000 that foreign key was ON DELETE
 * CASCADE, so the message ROW went too: the Gmail id then looked unexamined
 * and the re-scan paid Anthropic to classify the same email a second time
 * before re-offering it.
 *
 * Both halves are asserted below, through the real routes: the candidate does
 * not return, AND neither the classifier nor Gmail is touched again for that
 * message.
 */
describe("deleting an approved application", () => {
  const ONE_CONFIRMATION: readonly FakeMessage[] = [
    {
      id: "m-dropbox",
      sender: "Dropbox Recruiting <careers@dropbox.example>",
      subject: "Thanks for applying to Dropbox",
      receivedAt: daysBefore(4),
      reading: confirmationReading("Dropbox", "Staff Engineer"),
    },
  ];

  it("does not offer the candidate again on the next scan, and pays nothing to find that out", async () => {
    const h = await harness(ONE_CONFIRMATION);
    await linkResumeFor(h.userId);

    const first = (await scan(h)).json() as ScanJson;
    expect(first.createdApplications).toHaveLength(1);
    const applicationId = first.createdApplications[0].applicationId;
    expect(await applicationCount(h.userId)).toBe(1);

    expect((await deleteApplicationRequest(h, applicationId)).statusCode).toBe(204);
    expect(await applicationCount(h.userId)).toBe(0);

    const classifiedBefore = [...h.classifier.classified];
    const fetchedBefore = [...h.mailbox.fetched];
    expect(classifiedBefore).toHaveLength(1);

    const second = (await scan(h)).json();

    // IT DOES NOT COME BACK, AND IT IS NOT RE-CREATED -- which is the half
    // 945e806 could previously leave to the approve route, since nothing
    // created without a click. Now the scan would create it, so
    // `application_deleted_at` is the only thing standing between her delete
    // and the row coming straight back.
    expect(second.rows).toEqual([]);
    expect(second.createdApplications).toEqual([]);
    // Counted, not hidden -- and in its own bucket, so the response still adds
    // up: one message examined, one accounted for.
    expect(second.applicationDeletedCount).toBe(1);
    expect(second.examinedCount).toBe(1);
    // Not reported as approved (the application is gone) and not as already
    // tracked (nothing tracks it) -- those would both be lies.
    expect(second.approvedCount).toBe(0);
    expect(second.alreadyTrackedCount).toBe(0);
    expect(second.uncertainCount).toBe(0);
    expect(second.complete).toBe(true);

    // NOT ONE EXTRA ANTHROPIC CALL AND NOT ONE EXTRA GMAIL FETCH. This is the
    // half the CASCADE destroyed: the message row survives the delete, so the
    // claim step still recognises the Gmail id for free.
    expect(h.classifier.classified).toEqual(classifiedBefore);
    expect(h.mailbox.fetched).toEqual(fetchedBefore);

    // And the application really is gone -- no soft delete, nothing filtered
    // out of a list it is still in.
    expect(await applicationCount(h.userId)).toBe(0);
  });

  it("refuses to approve that candidate a second time rather than recreating the row", async () => {
    const h = await harness(ONE_CONFIRMATION);
    await linkResumeFor(h.userId);

    const first = (await scan(h)).json() as ScanJson;
    const candidateId = first.createdApplications[0].messageId;
    const applicationId = first.createdApplications[0].applicationId;
    expect((await deleteApplicationRequest(h, applicationId)).statusCode).toBe(204);

    // The same click a client holding a stale candidate list would send. 409
    // and no new application: the OTHER door into the same loop, which the
    // scan response's exclusion alone would not have closed.
    const again = await approve(h, candidateId);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({
      error: "application_deleted",
      message:
        "The application created from this email was deleted, so it will not be created again.",
    });
    expect(await applicationCount(h.userId)).toBe(0);
  });

  it("removes only the rows she deleted -- Nicole's eight-Google-rows-for-three shape", async () => {
    // Four untitled messages from one employer, which is exactly what ticket
    // 7e57bb7 measured on her real mailbox: an unknown role never dedups
    // (a4a782c), so each one becomes its own application.
    const h = await harness([
      {
        id: "m-g1",
        sender: "Google Recruiting <jobs@google.example>",
        subject: "Following up on your application",
        receivedAt: daysBefore(9),
        reading: noRoleReading("Google"),
      },
      {
        id: "m-g2",
        sender: "Google Recruiting <jobs@google.example>",
        subject: "Scheduling a chat",
        receivedAt: daysBefore(8),
        reading: noRoleReading("Google"),
      },
      {
        id: "m-g3",
        sender: "Google Recruiting <jobs@google.example>",
        subject: "One more question",
        receivedAt: daysBefore(7),
        reading: noRoleReading("Google"),
      },
      {
        id: "m-g4",
        sender: "Google Recruiting <jobs@google.example>",
        subject: "Interview confirmed",
        receivedAt: daysBefore(6),
        reading: noRoleReading("Google"),
      },
    ]);
    await linkResumeFor(h.userId);

    const first = (await scan(h)).json() as ScanJson;
    expect(first.createdApplications).toHaveLength(4);
    const applicationIds = first.createdApplications.map((row) => row.applicationId);
    expect(await applicationCount(h.userId)).toBe(4);

    // Three too many: she applied once.
    for (const id of applicationIds.slice(1)) {
      expect((await deleteApplicationRequest(h, id)).statusCode).toBe(204);
    }
    expect(await applicationCount(h.userId)).toBe(1);

    const classifiedBefore = [...h.classifier.classified];
    const second = (await scan(h)).json();

    expect(second.rows).toEqual([]);
    expect(second.createdApplications).toEqual([]);
    expect(second.applicationDeletedCount).toBe(3);
    expect(second.approvedCount).toBe(1);
    expect(second.examinedCount).toBe(4);
    expect(h.classifier.classified).toEqual(classifiedBefore);
    // The one she kept is still there.
    expect(await applicationCount(h.userId)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Resume
// ---------------------------------------------------------------------------

describe("POST /email-import/scan/resume", () => {
  it("resumes a scan interrupted mid-walk without re-classifying what it already did", async () => {
    // A budget of two, so the first request reads two of the five and leaves
    // three -- exactly the "closed the laptop" shape.
    const h = await harness(MIXED_MAILBOX, { messageBudget: 2, pageSize: 500 });

    const first = (await scan(h)).json();
    expect(first.remaining).toBe(3);
    expect(first.examinedCount).toBe(2);
    expect(first.complete).toBe(false);
    const afterFirst = [...h.classifier.classified];
    expect(afterFirst.length).toBe(2);

    // The client comes back -- WITHOUT the scan id, as a reopened browser
    // would, and resume finds the user's latest scan for itself.
    const second = (await resume(h)).json();
    expect(second.scanId).toBe(first.scanId);
    expect(second.examinedCount).toBe(4);
    expect(second.remaining).toBe(1);

    const third = (await resume(h)).json();
    expect(third.complete).toBe(true);
    expect(third.remaining).toBe(0);
    expect(third.examinedCount).toBe(5);

    // Five emails, five classifications, each exactly once: the first two
    // were never re-read.
    expect(h.classifier.classified.length).toBe(5);
    expect(new Set(h.classifier.classified).size).toBe(5);
    expect(afterFirst.every((subject) => h.classifier.classified.includes(subject))).toBe(true);
    expect(h.mailbox.fetched.length).toBe(5);
  });

  it("carries Gmail's own cursor across requests when the page cap stops the walk", async () => {
    // Two ids per page and one page per call: the client reports `capped`
    // with a cursor and the scan has to continue from it.
    const h = await harness(MIXED_MAILBOX, { pageSize: 2, maxPagesPerCall: 1 });

    const first = (await scan(h)).json();
    expect(first.capped).toBe(true);
    expect(first.moreToList).toBe(true);
    expect(first.complete).toBe(false);
    expect(first.examinedCount).toBe(2);

    const body = await resumeToCompletion(h, first);
    expect(body.examinedCount).toBe(5);
    expect(body.capped).toBe(false);
    expect(body.moreToList).toBe(false);
    expect(body.complete).toBe(true);
    // Every page was asked for with a cursor after the first.
    expect(h.mailbox.listQueries.length).toBeGreaterThan(1);
  });

  it("reports a remaining count, and does no work at all once the scan is finished", async () => {
    const h = await harness(MIXED_MAILBOX);
    const first = (await scan(h)).json();
    expect(first.complete).toBe(true);
    expect(first.remaining).toBe(0);

    const fetchedBefore = h.mailbox.fetched.length;
    const listedBefore = h.mailbox.listQueries.length;
    const again = await resume(h);

    expect(again.statusCode).toBe(200);
    expect(again.json().scanId).toBe(first.scanId);
    expect(h.mailbox.fetched.length).toBe(fetchedBefore);
    expect(h.mailbox.listQueries.length).toBe(listedBefore);
  });

  it("404s when there is no scan to resume, and on another user's scan id", async () => {
    const h = await harness(MIXED_MAILBOX);
    expect((await resume(h)).statusCode).toBe(404);
    expect((await resume(h)).json().error).toBe("no_scan");

    const theirs = await harness(MIXED_MAILBOX);
    const theirScanId = (await scan(theirs)).json().scanId;
    expect((await resume(h, { scanId: theirScanId })).statusCode).toBe(404);
  });

  it("requires a session", async () => {
    const h = await harness(MIXED_MAILBOX);
    const response = await h.app.inject({
      method: "POST",
      url: "/email-import/scan/resume",
      payload: {},
    });
    expect(response.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Look further back
// ---------------------------------------------------------------------------

describe("POST /email-import/scan/look-further-back", () => {
  const OLDER: readonly FakeMessage[] = [
    ...MIXED_MAILBOX,
    {
      id: "m-old-1",
      sender: "Figma <careers@figma.example>",
      subject: "Your Figma application",
      receivedAt: daysBefore(200),
      reading: confirmationReading("Figma", "Product Engineer"),
    },
    {
      id: "m-old-2",
      sender: "Retool <careers@retool.example>",
      subject: "Your Retool application",
      receivedAt: daysBefore(300),
      reading: confirmationReading("Retool", "Frontend Engineer"),
    },
  ];

  it("reports how many messages it WOULD examine, and examines none of them", async () => {
    const h = await harness(OLDER);
    const first = (await scan(h)).json();
    expect(first.examinedCount).toBe(5);

    const fetchedBefore = h.mailbox.fetched.length;
    const classifiedBefore = h.classifier.classified.length;

    const response = await lookFurtherBack(h, { lookbackDays: 365 });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      examined: false,
      lookbackDays: 365,
      wouldExamine: 2,
      alreadyExamined: 5,
    });

    // THE WHOLE POINT: the cost was reported and not spent. Not one extra
    // message fetched, not one extra classification.
    expect(h.mailbox.fetched.length).toBe(fetchedBefore);
    expect(h.classifier.classified.length).toBe(classifiedBefore);
    const stored = await pool.query("SELECT count(*)::int AS n FROM email_import_messages");
    expect(stored.rows[0].n).toBe(5);
  });

  it("widens the window and examines the new mail only once confirmed", async () => {
    const h = await harness(OLDER);
    await scan(h);
    await lookFurtherBack(h, { lookbackDays: 365 });

    const response = await lookFurtherBack(h, { lookbackDays: 365, confirm: true });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.lookbackDays).toBe(365);
    expect(body.examinedCount).toBe(7);
    // The widened window CREATES what it newly found, and the five names are
    // the union across the two requests -- the first scan created Linear,
    // Notion and Stripe, this one created the two older ones.
    expect(body.createdApplications.map((r: { company: string }) => r.company).sort()).toEqual([
      "Figma",
      "Retool",
    ]);
    const createdCompanies = await pool.query<{ company: string }>(
      "SELECT company FROM applications WHERE user_id = $1 ORDER BY company ASC",
      [h.userId],
    );
    expect(createdCompanies.rows.map((r) => r.company)).toEqual([
      "Figma",
      "Linear",
      "Notion",
      "Retool",
      "Stripe",
    ]);
    // The widened window really is wider, and the oldest mail returned sits
    // inside it.
    expect(new Date(body.oldestReceivedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(body.windowStart).getTime(),
    );
    // The original five were not re-classified.
    expect(h.classifier.classified.length).toBe(7);
    expect(new Set(h.classifier.classified).size).toBe(7);
  });

  it("refuses a window that is not further back", async () => {
    const h = await harness(OLDER);
    await scan(h);

    for (const days of [90, 30]) {
      const response = await lookFurtherBack(h, { lookbackDays: days });
      expect(response.statusCode, `lookbackDays ${days}`).toBe(400);
      expect(response.json().error).toBe("not_further_back");
    }
  });

  it("requires lookbackDays, rejects a non-boolean confirm, and 404s with no scan", async () => {
    const h = await harness(OLDER);
    expect((await lookFurtherBack(h, {})).json().error).toBe("invalid_lookback_days");
    expect((await lookFurtherBack(h, { lookbackDays: 365 })).statusCode).toBe(404);
    await scan(h);
    expect((await lookFurtherBack(h, { lookbackDays: 365, confirm: "yes" })).json().error).toBe(
      "invalid_confirm",
    );
  });

  it("requires a session", async () => {
    const h = await harness(OLDER);
    const response = await h.app.inject({
      method: "POST",
      url: "/email-import/scan/look-further-back",
      payload: { lookbackDays: 365 },
    });
    expect(response.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// A step that THROWS (ticket d558d48's review defect)
// ---------------------------------------------------------------------------

describe("a step that fails", () => {
  it("does not leave a never-listed scan reporting itself complete", async () => {
    // THE DEFECT, in its purest form. A brand-new scan has an empty queue and
    // no cursor, which is also what a FINISHED scan looks like -- so without
    // `pagesFetched > 0` the resume answered 200 complete, did no work, and
    // told the user a mailbox nobody managed to read had nothing in it.
    const h = await harness(MIXED_MAILBOX, {
      onList: (call) => {
        if (call === 1) throw new GmailApiError(503, "UNAVAILABLE", true, "listing messages");
      },
    });

    const failed = await scan(h);
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error).toBe("gmail_unavailable");

    // The scan row exists and has listed nothing -- the state the old
    // completeness check could not tell from "finished".
    const row = await pool.query<{ pages_fetched: number }>(
      "SELECT pages_fetched FROM email_import_scans WHERE user_id = $1",
      [h.userId],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].pages_fetched).toBe(0);

    // The promise the failure response makes -- "the scan can be resumed" --
    // is kept: the resume LISTS and finishes, rather than reporting an empty
    // mailbox.
    const resumed = (await resume(h)).json() as ScanJson;
    expect(resumed.complete).toBe(true);
    expect(resumed.examinedCount).toBe(5);
    expect(resumed.createdApplications).toHaveLength(3);
  });

  it("persists what it already classified, and the resume does not pay for it again", async () => {
    // Anthropic fails on the third message of the step. The first two have
    // been paid for; nothing may make the user pay for them twice.
    const h = await harness(MIXED_MAILBOX, {
      onClassify: (call) => {
        if (call === 3) throw new Error("classifier unavailable");
      },
    });

    const failed = await scan(h);
    expect(failed.statusCode).toBe(500);
    const classifiedBeforeResume = [...h.classifier.classified];
    expect(classifiedBeforeResume).toHaveLength(2);

    // Both verdicts are on disk, which is what makes the resume free.
    const stored = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM email_import_messages WHERE user_id = $1",
      [h.userId],
    );
    expect(stored.rows[0].n).toBe(2);

    // And the walk itself was written back: the failing message is still at
    // the head of the queue with the two untouched ones behind it, rather
    // than the queue having rewound to "nothing listed".
    const walk = await pool.query<{ pending_message_ids: string[]; pages_fetched: number }>(
      "SELECT pending_message_ids, pages_fetched FROM email_import_scans WHERE user_id = $1",
      [h.userId],
    );
    expect(walk.rows[0].pending_message_ids).toHaveLength(3);
    expect(walk.rows[0].pages_fetched).toBe(1);

    const resumed = (await resume(h)).json() as ScanJson;

    expect(resumed.complete).toBe(true);
    expect(resumed.examinedCount).toBe(5);
    // FIVE classifications for five emails, each exactly once. The two from
    // the failed step are not among the three the resume did.
    expect(h.classifier.classified).toHaveLength(5);
    expect(new Set(h.classifier.classified).size).toBe(5);
    for (const subject of classifiedBeforeResume) {
      expect(
        h.classifier.classified.filter((s) => s === subject),
        `${subject} was classified more than once`,
      ).toHaveLength(1);
    }
    // The failing message was retried, not skipped, and not duplicated.
    expect(h.mailbox.fetched).toHaveLength(6);
  });

  it("does not advance the cursor past a page whose ids it failed to queue", async () => {
    // THE REGRESSION THE RESCUE WRITE INTRODUCED. A page is listed, then the
    // claim UPDATE throws before any id reaches the queue. If the cursor had
    // already advanced, the rescue would persist "a page listed, nothing to
    // read, no cursor left" -- and the resume would answer `complete` having
    // examined nothing, silently skipping a page of mail for good. That is
    // worse than the bug the rescue fixed, because before it the step was
    // discarded and the resume re-listed loudly.
    const h = await harness(MIXED_MAILBOX);
    const restore = failNextClaimOnce();

    const failed = await scan(h);
    restore();

    expect(failed.statusCode).toBe(500);
    expect(h.classifier.classified).toEqual([]);

    // The scan row is at its pre-page values, all three of them together --
    // `pages_fetched` is the one that discriminates, since a single-page
    // mailbox leaves the cursor null either way.
    const row = await pool.query<{
      pages_fetched: number;
      next_page_token: string | null;
      pending_message_ids: string[];
    }>(
      `SELECT pages_fetched, next_page_token, pending_message_ids
       FROM email_import_scans WHERE user_id = $1`,
      [h.userId],
    );
    expect(row.rows[0]).toMatchObject({ pages_fetched: 0, next_page_token: null });
    expect(row.rows[0].pending_message_ids).toEqual([]);

    // And nothing was lost: the resume re-lists and examines the WHOLE
    // mailbox, not merely "does not report complete".
    const resumed = (await resume(h)).json() as ScanJson;
    expect(resumed.complete).toBe(true);
    expect(resumed.examinedCount).toBe(5);
    expect(resumed.createdApplications).toHaveLength(3);
    expect(resumed.uncertainCount).toBe(1);
  });

  it("persists the counters and the queue a failed step advanced, so the resume does not re-fetch what left no verdict row", async () => {
    // The half of the rescue write that verdict rows cannot cover. A SKIPPED
    // message (no subject, no body -- nothing to pay for and nothing to
    // record) leaves no row at all, so the claim step cannot recognise it on
    // a later pass. Only the scan row's own counters and shortened queue
    // remember that it was dealt with.
    const withSkips: readonly FakeMessage[] = [
      { ...MIXED_MAILBOX[4], reading: "skip" }, // the digest, newest
      { ...MIXED_MAILBOX[3], reading: "skip" }, // the agency mail
      MIXED_MAILBOX[2],
      MIXED_MAILBOX[1],
      MIXED_MAILBOX[0],
    ];
    const h = await harness(withSkips, {
      onClassify: (call) => {
        if (call === 3) throw new Error("classifier unavailable");
      },
    });

    expect((await scan(h)).statusCode).toBe(500);
    const fetchedAfterFailure = h.mailbox.fetched.length;
    expect(fetchedAfterFailure).toBe(3);

    // THE RESCUE WRITE, read directly: the two skips are counted, the three
    // messages still to read are queued, and the page that was listed is
    // recorded -- none of which any verdict row would have remembered.
    const row = await pool.query<{
      skipped_count: number;
      pending_message_ids: string[];
      pages_fetched: number;
    }>(
      "SELECT skipped_count, pending_message_ids, pages_fetched FROM email_import_scans WHERE user_id = $1",
      [h.userId],
    );
    expect(row.rows[0]).toMatchObject({ skipped_count: 2, pages_fetched: 1 });
    expect(row.rows[0].pending_message_ids).toHaveLength(3);

    const resumed = (await resume(h)).json() as ScanJson;

    expect(resumed.complete).toBe(true);
    expect(resumed.skippedCount).toBe(2);
    expect(resumed.examinedCount).toBe(3);
    // Eight fetches is what a lost rescue write costs: the queue would rewind
    // to the whole listing and the two skipped messages would be fetched a
    // second time. Six is every message fetched once, plus the one retry.
    expect(h.mailbox.fetched).toHaveLength(6);
  });

  it("a message that has gone from the mailbox costs ZERO classifications per retry, however many times it is retried", async () => {
    // The closed-laptop case: a message listed before the laptop closed is
    // deleted before it is fetched. It 404s on every resume -- recognising
    // that as "gone" is a deliberate follow-up, not this ticket -- but it
    // must not re-classify everything queued behind it on each attempt.
    const h = await harness(MIXED_MAILBOX, {
      onGet: (messageId) => {
        if (messageId === "m-linear") {
          throw new GmailApiError(404, "NOT_FOUND", false, "fetching message");
        }
      },
    });

    const first = await scan(h);
    expect(first.statusCode).toBe(502);
    // Newest first: the digest and the agency mail are read before the one
    // that has gone.
    expect(h.classifier.classified).toHaveLength(2);
    const paidFor = [...h.classifier.classified];
    const fetchesAfterFirst = h.mailbox.fetched.length;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const again = await resume(h);
      expect(again.statusCode, `resume attempt ${attempt}`).toBe(502);
      // The missing message sits at the head of the queue, so each retry
      // spends exactly one free failed fetch and nothing else.
      expect(h.mailbox.fetched.length).toBe(fetchesAfterFirst + attempt);
      expect(h.classifier.classified, `resume attempt ${attempt} re-classified`).toEqual(paidFor);
    }

    // And nothing was lost: the two verdicts already paid for are still
    // stored, and the scan still reports itself unfinished rather than done.
    const stored = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM email_import_messages WHERE user_id = $1",
      [h.userId],
    );
    expect(stored.rows[0].n).toBe(2);
  });

  it("an older scan resumed after a newer one classified its queue pays nothing for those messages", async () => {
    // Two presses of the button, the second while the first is unfinished.
    // The older scan's queue was claim-filtered against the verdicts that
    // existed when it was listed, not the ones that exist now.
    const h = await harness(MIXED_MAILBOX, { messageBudget: 2 });

    const firstScan = (await scan(h)).json() as ScanJson;
    expect(firstScan.remaining).toBe(3);

    const secondScan = (await scan(h)).json() as ScanJson;
    expect(secondScan.scanId).not.toBe(firstScan.scanId);
    expect(h.classifier.classified).toHaveLength(4);

    // Now the older scan is resumed BY ID -- three ids queued, two of which
    // the newer scan has since classified.
    const resumed = (await resume(h, { scanId: firstScan.scanId })).json() as ScanJson;

    expect(resumed.scanId).toBe(firstScan.scanId);
    expect(h.classifier.classified).toHaveLength(5);
    expect(new Set(h.classifier.classified).size).toBe(5);
    expect(resumed.complete).toBe(true);
  });
});

describe("two scan requests at once for one user", () => {
  it("is refused with 409 rather than paying twice for the same emails", async () => {
    // A step is a read-modify-write over the scan row's counters and work
    // queue, so two at once would lose a counter and classify the same mail
    // twice. Same guard, same 409, as SearchScheduler.trigger's.
    let release = (): void => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = (): void => {};
    const hasEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const h = await harness(MIXED_MAILBOX, {
      classifier: {
        async classify() {
          entered();
          await blocked;
          return { status: "skipped", reason: "no_content" };
        },
      },
    });

    const first = scan(h);
    // Deterministic rather than timing-based: the first handler has provably
    // reached its first classification before the second request is sent.
    await hasEntered;

    const second = await scan(h);
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("scan_already_running");

    release();
    expect((await first).statusCode).toBe(201);

    // And the guard is released, so the next request is served normally.
    expect((await resume(h)).statusCode).toBe(200);
  });
});

describe("the listing loop", () => {
  it("re-scans a paginated, already-classified mailbox in ONE request", async () => {
    // Three pages, every id already classified, so the claim step empties the
    // work queue after each listing. A single listing per request would end
    // the request having only moved the cursor -- and "nothing new" is the
    // NORMAL outcome of this feature, not a corner.
    const h = await harness(MIXED_MAILBOX, { pageSize: 2, maxPagesPerCall: 1 });
    const first = await runToCompletion(h);
    expect(first.examinedCount).toBe(5);

    const listsBefore = h.mailbox.listQueries.length;
    const classifiedBefore = h.classifier.classified.length;
    const second = (await scan(h)).json() as ScanJson;

    expect(second.complete).toBe(true);
    expect(second.examinedCount).toBe(5);
    expect(h.classifier.classified.length).toBe(classifiedBefore);
    expect(h.mailbox.listQueries.length - listsBefore).toBe(3);
  });

  it("is bounded: a mailbox with more pages than the bound finishes over several requests", async () => {
    const many: FakeMessage[] = [];
    for (let i = 0; i < 15; i += 1) {
      many.push({
        id: `page-${i}`,
        sender: `careers@co${i}.example`,
        subject: `application ${i}`,
        receivedAt: daysBefore(i + 1),
        reading: digestReading(),
      });
    }
    // One id per page, one page per call: 15 listings to walk it.
    const h = await harness(many, { pageSize: 1, maxPagesPerCall: 1 });
    const first = await runToCompletion(h);
    expect(first.examinedCount).toBe(15);

    const second = (await scan(h)).json() as ScanJson;
    // LIST_CALLS_PER_REQUEST listings, no more, and then it answers.
    expect(second.examinedCount).toBe(LIST_CALLS_PER_REQUEST);
    expect(second.complete).toBe(false);
    expect(second.moreToList).toBe(true);

    const finished = await resumeToCompletion(h, second);
    expect(finished.examinedCount).toBe(15);
  });
});

describe("the per-request work budget", () => {
  it("is a real bound, not a suggestion", async () => {
    expect(MESSAGE_BUDGET_PER_REQUEST).toBeGreaterThan(0);
    const many: FakeMessage[] = [];
    for (let i = 0; i < MESSAGE_BUDGET_PER_REQUEST + 5; i += 1) {
      many.push({
        id: `bulk-${i}`,
        sender: `careers@co${i}.example`,
        subject: `application ${i}`,
        receivedAt: daysBefore(i + 1),
        reading: digestReading(),
      });
    }
    const h = await harness(many);

    const body = (await scan(h)).json();
    expect(body.examinedCount).toBe(MESSAGE_BUDGET_PER_REQUEST);
    expect(body.remaining).toBe(5);
    expect(body.complete).toBe(false);
  });
});

// --------------------------------------------------------------------------
// TICKET a4a782c: AN APPLICATION WHOSE JOB TITLE IS UNKNOWN
//
// Measured on Nicole's real import (1c6551f): 42 of the 53 messages reported
// as "couldn't be matched confidently" were refused for a missing job title
// ALONE -- confidence 80-100, seventeen at exactly 100, employer known every
// time. Only 9 of the 53 were below the confidence threshold.
//
// These run through the real routes, the real store and the real
// decideFromReading, because the thing being claimed is that one of those
// emails now reaches her dashboard, not that a pure function changed its
// mind. test/email-classifier.test.ts covers the policy on its own.
// --------------------------------------------------------------------------

/** Two emails from ONE employer, neither naming a title. The eleven-of-42
 * collision, as a fixture: these are what a merge would destroy. */
const SAME_COMPANY_NO_ROLE: readonly FakeMessage[] = [
  {
    id: "m-affirm-1",
    sender: "Affirm Careers <no-reply@affirm.example>",
    subject: "Thanks for applying",
    receivedAt: daysBefore(9),
    reading: noRoleReading("Affirm"),
  },
  {
    id: "m-affirm-2",
    sender: "Affirm Careers <no-reply@affirm.example>",
    subject: "We received your application",
    receivedAt: daysBefore(4),
    reading: noRoleReading("Affirm"),
  },
];

describe("an application whose title is unknown (ticket a4a782c)", () => {
  it("offers a confident application that names no role, with the role NULL on the wire", async () => {
    const h = await harness([
      {
        id: "m-untitled",
        sender: "Databricks Recruiting <no-reply@databricks.example>",
        subject: "Your application",
        receivedAt: daysBefore(12),
        reading: noRoleReading("Databricks"),
      },
    ]);

    const body = await runToCompletion(h);

    // THE WHOLE TICKET, IN ONE ASSERTION: it is an application, not a tally
    // mark. (A ROW, before the inversion -- the claim is the same and the
    // thing it is asserted against is now the tracker itself.)
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0].company).toBe("Databricks");
    expect(body.createdApplications[0].role).toBeNull();
    expect(body.uncertainCount).toBe(0);
    expect(body.examinedCount).toBe(1);

    const applications = await pool.query(
      "SELECT company, role, origin FROM applications WHERE user_id = $1",
      [h.userId],
    );
    expect(applications.rows).toEqual([{ company: "Databricks", role: null, origin: "email" }]);
  });

  // ------------------------------------------------------------------
  // THE MERGE TRAP. This is the regression test the ticket named as the one
  // most likely to be missing, and the mutation report records that letting
  // a missing role match another missing role fails exactly this.
  //
  // The 42 no-role messages span only 31 distinct companies, so eleven share
  // an employer with another. Under a placeholder title -- or any rule where
  // an absent role equals an absent role -- those eleven pairs key
  // identically, the second is counted as "already tracked", and ONE row
  // stands for TWO applications she actually made. That is the silent merge
  // ed55128 forbids; a visible duplicate is the error to prefer.
  // ------------------------------------------------------------------
  it("TWO no-role messages from the SAME company produce TWO applications, not one", async () => {
    const h = await harness(SAME_COMPANY_NO_ROLE);

    const body = await runToCompletion(h);

    // BOTH are created. A merge would create one here and count the other as
    // already tracked, which is the failure mode that reads like success --
    // and which, since the inversion, happens with no human in the way at all.
    // The second create is the one that would come back `duplicate` under a
    // self-matching key, inside the same transaction the scan now drives.
    expect(body.createdApplications).toHaveLength(2);
    expect(body.createdApplications.map((row) => row.company)).toEqual(["Affirm", "Affirm"]);
    expect(body.createdApplications.map((row) => row.role)).toEqual([null, null]);
    expect(body.alreadyTrackedCount).toBe(0);
    expect(body.createdApplications[0].applicationId).not.toBe(
      body.createdApplications[1].applicationId,
    );

    const applications = await pool.query(
      "SELECT company, role FROM applications WHERE user_id = $1",
      [h.userId],
    );
    expect(applications.rows).toEqual([
      { company: "Affirm", role: null },
      { company: "Affirm", role: null },
    ]);

    // Two status events, one per application -- neither row is statusless.
    const events = await pool.query(
      `SELECT count(*)::int AS n FROM status_events se
         JOIN applications a ON a.id = se.application_id WHERE a.user_id = $1`,
      [h.userId],
    );
    expect(events.rows[0].n).toBe(2);
  });

  it("a re-scan does not offer an approved no-role row again, and does not create a third", async () => {
    // The flip side of the rule, and the reason it is not simply "never
    // dedup": approving is tracked per MESSAGE (application_id on the message
    // row), so the permanence of the import entry point does not turn one
    // email into a new application every scan. Only two DISTINCT emails make
    // two rows.
    const h = await harness(SAME_COMPANY_NO_ROLE);
    const body = await runToCompletion(h);
    expect(body.createdApplications).toHaveLength(2);
    // Delete ONE of the two, directly -- so that exactly one message is back to
    // being an undecided candidate and the other is still approved. The
    // question is whether the re-scan creates a THIRD, which is what a
    // per-message approval marker exists to prevent.
    await pool.query("DELETE FROM applications WHERE id = $1", [
      body.createdApplications[0].applicationId,
    ]);

    const rescan = await runToCompletion(h);

    // Both messages carry an application id by the end -- one from the first
    // scan, one re-created by this one -- and nothing anywhere becomes a THIRD
    // application, which is the claim this test exists for.
    expect(rescan.approvedCount).toBe(2);
    expect(rescan.createdApplications).toHaveLength(1);
    expect(rescan.createdApplications[0].messageId).toBe(body.createdApplications[0].messageId);
    const applications = await pool.query(
      "SELECT count(*)::int AS n FROM applications WHERE user_id = $1",
      [h.userId],
    );
    expect(applications.rows[0].n).toBe(2);
  });

  it("a no-role message and a REAL-role message from the same company are both offered, and neither absorbs the other", async () => {
    const h = await harness([
      {
        id: "m-affirm-untitled",
        sender: "Affirm Careers <no-reply@affirm.example>",
        subject: "Thanks for applying",
        receivedAt: daysBefore(9),
        reading: noRoleReading("Affirm"),
      },
      {
        id: "m-affirm-titled",
        sender: "Affirm Careers <no-reply@affirm.example>",
        subject: "Your application for Staff Engineer",
        receivedAt: daysBefore(3),
        reading: confirmationReading("Affirm", "Staff Engineer"),
      },
    ]);

    const body = await runToCompletion(h);

    expect(body.createdApplications).toHaveLength(2);
    expect([...body.createdApplications.map((row) => row.role)].sort()).toEqual(
      [null, "Staff Engineer"].sort(),
    );

    const applications = await pool.query(
      "SELECT role FROM applications WHERE user_id = $1 ORDER BY role NULLS FIRST",
      [h.userId],
    );
    expect(applications.rows).toEqual([{ role: null }, { role: "Staff Engineer" }]);
  });

  it("no_company STILL produces no row -- that half of c7015f7's rule stands", async () => {
    const h = await harness([
      {
        id: "m-nameless",
        sender: "Recruiting <no-reply@unknown.example>",
        subject: "Application received",
        receivedAt: daysBefore(6),
        reading: noCompanyReading("Senior Backend Engineer"),
      },
    ]);

    const body = await runToCompletion(h);

    expect(body.rows).toEqual([]);
    expect(body.uncertainCount).toBe(1);
    const stored = await pool.query<{ verdict: string; uncertain_reason: string }>(
      "SELECT verdict, uncertain_reason FROM email_import_messages WHERE user_id = $1",
      [h.userId],
    );
    expect(stored.rows).toEqual([{ verdict: "uncertain", uncertain_reason: "no_company" }]);

    const applications = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [
      h.userId,
    ]);
    expect(applications.rows).toEqual([]);
  });

  it("rows that DO have a role are unchanged: the mixed mailbox reads exactly as before", async () => {
    // The ticket's "re-running the existing import tests shows no change to
    // rows that DO have a role", asserted directly rather than inferred from
    // the rest of this file staying green.
    const h = await harness(MIXED_MAILBOX);

    const body = await runToCompletion(h);

    expect(body.createdApplications.every((row) => row.role !== null)).toBe(true);
    expect([...body.createdApplications].map((row) => `${row.company}/${row.role}`).sort()).toEqual(
      ["Linear/Full-stack Engineer", "Notion/Senior Software Engineer", "Stripe/Backend Engineer"],
    );
  });
});
