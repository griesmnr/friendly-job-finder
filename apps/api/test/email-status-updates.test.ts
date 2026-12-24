import type { ApplicationStatus } from "@friendly-job-finder/shared";
import {
  APPLICATION_STATUSES,
  NAME_UPDATED_APPLICATIONS_UP_TO as SHARED_NAME_UPDATED_APPLICATIONS_UP_TO,
} from "@friendly-job-finder/shared";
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
  listApplicationsWithCurrentStatus,
} from "../src/db/queries.js";
import {
  EMAIL_CATEGORIES,
  type EmailApplicationClassifier,
  type EmailCategory,
  type EmailReading,
  decideFromReading,
} from "../src/email/classifier.js";
import {
  NAME_UPDATED_APPLICATIONS_UP_TO,
  isLegalEmailStatusTransition,
  isTerminalApplicationStatus,
} from "../src/email/import/status-updates.js";
import type { GmailClient, GmailMessageIdPage } from "../src/integrations/google/gmail/client.js";
import type { GmailMessage } from "../src/integrations/google/gmail/message.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// TICKET 904e7bc: an email updates the status of an application the tracker
// ALREADY HAS.
//
// Runs against a REAL Postgres for the same reason test/email-import.test.ts
// does: the central claims here are "nothing is changed until exactly one
// application matches", "the same email never applies twice" and "an illegal
// transition writes nothing", and all three ARE the database. A fake
// repository would prove none of them.
//
// NOTHING HERE TALKS TO GMAIL OR TO ANTHROPIC. Both are injected through
// buildApp's own seams, so there is no code path from this file to a socket.
// The classifier double runs its distributions through the REAL
// decideFromReading, so the applied/not-applied policy exercised is ce48a37's
// and not a second copy of it.
//
// WHAT IS TESTED WHERE: the shape of the response and the per-endpoint
// contract live here; what Nicole SEES (one button, her copy, naming versus
// counting, the choice list) lives in apps/web's DashboardPage.test.tsx. The
// naming threshold is asserted on BOTH sides, because it is duplicated across
// the package boundary on purpose and a drift between the two is exactly the
// bug that duplication invites.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT status_applied_at FROM email_import_messages LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `email-status-updates.test.ts needs a real Postgres migrated through 1798500000000. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it.`,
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

function rejectionReading(company: string, role: string | null): EmailReading {
  return {
    categoryConfidence: distribution({ application_rejection: 95, other: 5 }),
    company,
    role,
    evidence: EVIDENCE_SENTINEL,
  };
}

function confirmationReading(company: string, role: string | null): EmailReading {
  return {
    categoryConfidence: distribution({ application_confirmation: 95, other: 5 }),
    company,
    role,
    evidence: EVIDENCE_SENTINEL,
  };
}

interface FakeMessage {
  id: string;
  sender: string;
  subject: string;
  receivedAt: Date;
  reading: EmailReading;
}

/** A rejection email, the only kind that may reach the company-level
 * candidate set. `id` doubles as the subject key the classifier double uses. */
function rejection(id: string, company: string, role: string | null): FakeMessage {
  return {
    id,
    sender: `${company} Careers <careers@${company.toLowerCase().replace(/[^a-z]/g, "")}.example>`,
    subject: `Update on your application to ${company} (${id})`,
    receivedAt: daysBefore(3),
    reading: rejectionReading(company, role),
  };
}

function confirmation(id: string, company: string, role: string | null): FakeMessage {
  return {
    id,
    sender: `${company} Careers <careers@${company.toLowerCase().replace(/[^a-z]/g, "")}.example>`,
    subject: `We received your application to ${company} (${id})`,
    receivedAt: daysBefore(3),
    reading: confirmationReading(company, role),
  };
}

interface Harness {
  app: FastifyInstance;
  userId: string;
  cookie: string;
  /** One entry per classify() call that reached a reading. THE COUNT THAT
   * MATTERS for "one pass does both halves, nothing classified twice". */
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

async function harness(messages: readonly FakeMessage[]): Promise<Harness> {
  const user = await createUser(`status-${Math.random().toString(36).slice(2)}@example.com`);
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
      h.fetched.push(messageId);
      const found = messages.find((m) => m.id === messageId);
      if (found === undefined) throw new Error(`fake mailbox has no message ${messageId}`);
      return {
        id: found.id,
        threadId: `thread-${found.id}`,
        sender: found.sender,
        subject: found.subject,
        receivedAt: found.receivedAt,
        bodyText: `body of ${found.subject}`,
      };
    },
  };

  const bySubject = new Map(messages.map((m) => [m.subject, m.reading]));
  const classifier: EmailApplicationClassifier = {
    async classify(email) {
      const reading = bySubject.get(email.subject);
      if (reading === undefined) throw new Error(`no reading scripted for "${email.subject}"`);
      h.classified.push(email.subject);
      return { status: "classified", verdict: decideFromReading(reading) };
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

interface StatusUpdateJson {
  messageId: string;
  applicationId: string | null;
  company: string;
  role: string | null;
  status: string;
}

interface StatusChoiceJson {
  messageId: string;
  company: string;
  role: string | null;
  sender: string;
  receivedAt: string;
  status: string;
  candidates: Array<{
    applicationId: string;
    company: string;
    role: string | null;
    currentStatus: string | null;
  }>;
}

/** The scan response as the tests read it off the wire -- declared here, not
 * imported from the implementation, so a renamed field fails instead of being
 * followed silently. */
interface ScanJson {
  scanId: string;
  rows: Array<{ id: string; company: string; role: string | null; suggestedStatus: string }>;
  /** What the scan CREATED (ticket 762db9a) -- since the inversion this is
   * where the create half's output is read, and `rows` is what is left
   * uncreated (normally nothing). */
  createdApplications: Array<{
    messageId: string;
    applicationId: string;
    company: string;
    role: string | null;
    status: string;
  }>;
  createdCount: number;
  uncertainCount: number;
  alreadyTrackedCount: number;
  examinedCount: number;
  complete: boolean;
  statusUpdates: StatusUpdateJson[];
  statusChoices: StatusChoiceJson[];
  statusUnchangedCount: number;
}

function scan(h: Harness) {
  return h.app.inject({
    method: "POST",
    url: "/email-import/scan",
    headers: { cookie: h.cookie },
    payload: {},
  });
}

function resume(h: Harness) {
  return h.app.inject({
    method: "POST",
    url: "/email-import/scan/resume",
    headers: { cookie: h.cookie },
    payload: {},
  });
}

function pickStatus(h: Harness, messageRowId: string, body: Record<string, unknown>) {
  return h.app.inject({
    method: "POST",
    url: `/email-import/candidates/${messageRowId}/status`,
    headers: { cookie: h.cookie },
    payload: body,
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

/** Runs a whole scan, with `createdApplications` accumulated across every
 * request of the walk -- the field is deliberately scoped to the request that
 * created, so the union is the test's view of "what this scan created". */
async function runScan(h: Harness): Promise<ScanJson> {
  let body = (await scan(h)).json() as ScanJson;
  const created = [...body.createdApplications];
  for (let i = 0; i < 20 && body.complete !== true; i += 1) {
    body = (await resume(h)).json() as ScanJson;
    created.push(...body.createdApplications);
  }
  expect(body.complete, "scan did not finish within 20 resume requests").toBe(true);
  return { ...body, createdApplications: created, createdCount: created.length };
}

/** An application plus its first status event -- the shape every real creator
 * in this codebase produces, and the one the status rule is written against. */
async function trackedApplication(
  userId: string,
  company: string,
  role: string | null,
  status: ApplicationStatus,
): Promise<string> {
  const application = await createApplication({ userId, company, role, origin: "email" });
  await addStatusEvent({ applicationId: application.id, status, source: "manual" });
  return application.id;
}

async function statusesOf(applicationId: string): Promise<string[]> {
  const result = await pool.query<{ status: string }>(
    `SELECT status FROM status_events WHERE application_id = $1
     ORDER BY detected_at ASC, id ASC`,
    [applicationId],
  );
  return result.rows.map((row) => row.status);
}

async function messageRowId(gmailMessageId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "SELECT id::text AS id FROM email_import_messages WHERE gmail_message_id = $1",
    [gmailMessageId],
  );
  expect(result.rows, `no stored message for ${gmailMessageId}`).toHaveLength(1);
  return result.rows[0].id;
}

// ---------------------------------------------------------------------------
// The transition rule, as a rule
// ---------------------------------------------------------------------------

describe("which transitions email may make (ticket 904e7bc, question 3)", () => {
  it("classifies exactly three statuses as terminal, and no others", () => {
    const terminal = APPLICATION_STATUSES.filter(isTerminalApplicationStatus);
    expect([...terminal].sort()).toEqual(["closed", "not_interested", "rejected"]);
  });

  /**
   * THE WHOLE RULE AS A TABLE. Written out case by case rather than derived,
   * because a test that re-implements the predicate proves only that the
   * predicate is itself -- these are the answers a human has to agree with.
   */
  const cases: Array<[ApplicationStatus | null, ApplicationStatus, boolean, string]> = [
    ["applied", "rejected", true, "the obvious case, and the one she actually receives"],
    ["backlog", "applied", true, "a search-created row she applied to outside the app"],
    ["needs_action", "applied", true, "forward along the funnel"],
    ["interviewing", "rejected", true, "a rejection after an interview is still a rejection"],
    ["offer", "rejected", true, "an offer can still be withdrawn"],
    [null, "rejected", true, "no status at all is below the funnel, so anything is forward"],
    [null, "applied", true, "likewise"],
    ["rejected", "applied", false, "an invite after a rejection is a different application"],
    ["rejected", "rejected", false, "already there -- no second event for the same email"],
    ["closed", "rejected", false, "terminal"],
    ["not_interested", "rejected", false, "HER decision; email may not overwrite it"],
    ["applied", "applied", false, "no forward movement, so nothing to do"],
    ["interviewing", "applied", false, "a late receipt must not undo an interview"],
    ["offer", "applied", false, "backwards"],
    ["heard_back", "applied", false, "backwards"],
  ];

  for (const [from, to, expected, why] of cases) {
    it(`${expected ? "allows" : "refuses"} ${from ?? "(no status)"} -> ${to}: ${why}`, () => {
      expect(isLegalEmailStatusTransition(from, to)).toBe(expected);
    });
  }

  it("never allows a move out of a terminal status, for any target", () => {
    for (const from of APPLICATION_STATUSES.filter(isTerminalApplicationStatus)) {
      for (const to of APPLICATION_STATUSES) {
        expect(isLegalEmailStatusTransition(from, to), `${from} -> ${to}`).toBe(false);
      }
    }
  });
});

describe("which status counts as current", () => {
  /**
   * listApplicationsWithCurrentStatus derives "current" with its own ORDER BY,
   * which is a THIRD spelling of an ordering src/db/queries.ts already has two
   * of. This pins it against getCurrentApplicationStatus -- and does it over a
   * history written OUT OF ORDER, which is the only arrangement where a wrong
   * ORDER BY and a right one give different answers: insert `rejected` with the
   * LATEST detected_at second-to-last, so "newest row" and "newest timestamp"
   * disagree.
   */
  it("agrees with getCurrentApplicationStatus even when the events were written out of order", async () => {
    const user = await createUser(`current-${Math.random().toString(36).slice(2)}@example.com`);
    const application = await createApplication({
      userId: user.id,
      company: "Dropbox",
      role: "Product Manager",
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      detectedAt: daysBefore(10),
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "rejected",
      source: "email",
      detectedAt: daysBefore(1),
    });
    // Written LAST, dated EARLIEST -- a row ordering would pick this one.
    await addStatusEvent({
      applicationId: application.id,
      status: "backlog",
      source: "search",
      detectedAt: daysBefore(30),
    });

    const [row] = await listApplicationsWithCurrentStatus(user.id);
    expect(row.application.id).toBe(application.id);
    expect(row.currentStatus).toBe("rejected");
    expect(row.currentStatus).toBe(await getCurrentApplicationStatus(application.id));
  });
});

describe("the naming-versus-counting threshold (Nicole's feedback item 7)", () => {
  it("is three, and apps/web reads the same number", () => {
    // Duplicated across the package boundary on purpose (apps/web cannot
    // import from apps/api), so the drift between the two copies is what
    // this asserts.
    expect(NAME_UPDATED_APPLICATIONS_UP_TO).toBe(3);
    expect(SHARED_NAME_UPDATED_APPLICATIONS_UP_TO).toBe(NAME_UPDATED_APPLICATIONS_UP_TO);
  });
});

// ---------------------------------------------------------------------------
// Exactly one match: apply, automatically
// ---------------------------------------------------------------------------

describe("a status email matching exactly one application", () => {
  it("moves it automatically, and names it in the response", async () => {
    const h = await harness([rejection("m-dropbox", "Dropbox", "Product Manager")]);
    const applicationId = await trackedApplication(
      h.userId,
      "Dropbox",
      "Product Manager",
      "applied",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0]).toMatchObject({
      applicationId,
      company: "Dropbox",
      role: "Product Manager",
      status: "rejected",
    });
    expect(await statusesOf(applicationId)).toEqual(["applied", "rejected"]);
    // It is NOT also offered as something to create -- Nicole's ownership
    // rule: no email is eligible for both.
    expect(body.rows).toEqual([]);
    expect(body.statusChoices).toEqual([]);
  });

  /**
   * NICOLE'S ACTUAL BUG, 2026-12-22, as a regression test. Her Dropbox
   * rejection named no job title; the scan created a NEW rejected row and the
   * Dropbox row she already had stayed `applied` forever.
   */
  it("moves it even when the email names no job title, where the import's exact rule matches nothing", async () => {
    const h = await harness([rejection("m-dropbox", "Dropbox", null)]);
    const applicationId = await trackedApplication(
      h.userId,
      "Dropbox",
      "Product Manager",
      "applied",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0].applicationId).toBe(applicationId);
    expect(await statusesOf(applicationId)).toEqual(["applied", "rejected"]);
    // THE BUG: no twelfth row.
    const count = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM applications WHERE user_id = $1",
      [h.userId],
    );
    expect(Number(count.rows[0].n)).toBe(1);
  });

  it("names the APPLICATION's company and role, not the email's reading of them", async () => {
    // The email says "Stripe, Inc."; her row says "Stripe". companyKey folds
    // them together, and the row on her dashboard is the one she will look
    // for, so that is the one the line must name.
    const h = await harness([rejection("m-stripe", "Stripe, Inc.", null)]);
    await trackedApplication(h.userId, "Stripe", "Backend Engineer", "applied");

    const body = await runScan(h);

    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0].company).toBe("Stripe");
    expect(body.statusUpdates[0].role).toBe("Backend Engineer");
  });

  it("keeps reporting the update on later requests instead of decaying to 'no changes'", async () => {
    const h = await harness([rejection("m-dropbox", "Dropbox", "Product Manager")]);
    await trackedApplication(h.userId, "Dropbox", "Product Manager", "applied");

    const first = await runScan(h);
    expect(first.statusUpdates).toHaveLength(1);

    // A completed scan, resumed again -- which is what the client's own
    // stepping loop and a reload both do. Re-deriving the transition here
    // would answer "no" (the row is already rejected), so the stored
    // `status_applied_at` is the only thing keeping this honest.
    const again = (await resume(h)).json() as ScanJson;
    expect(again.statusUpdates).toHaveLength(1);
    expect(again.statusUpdates[0].company).toBe("Dropbox");
  });

  it("writes exactly one status event however many times the mailbox is scanned", async () => {
    const h = await harness([rejection("m-dropbox", "Dropbox", "Product Manager")]);
    const applicationId = await trackedApplication(
      h.userId,
      "Dropbox",
      "Product Manager",
      "applied",
    );

    await runScan(h);
    await runScan(h);
    await runScan(h);

    expect(await statusesOf(applicationId)).toEqual(["applied", "rejected"]);
    // And nothing was re-read or re-classified on the later scans.
    expect(h.classified).toEqual(["Update on your application to Dropbox (m-dropbox)"]);
  });
});

// ---------------------------------------------------------------------------
// More than one match: ask, and change nothing
// ---------------------------------------------------------------------------

describe("a status email matching more than one application", () => {
  async function affirmHarness(): Promise<{
    h: Harness;
    backend: string;
    staff: string;
    body: ScanJson;
  }> {
    const h = await harness([rejection("m-affirm", "Affirm", null)]);
    const backend = await trackedApplication(h.userId, "Affirm", "Backend Engineer", "applied");
    const staff = await trackedApplication(h.userId, "Affirm", "Staff Engineer", "interviewing");
    const body = await runScan(h);
    return { h, backend, staff, body };
  }

  it("surfaces a choice and changes NOTHING", async () => {
    const { backend, staff, body } = await affirmHarness();

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusChoices).toHaveLength(1);
    expect(body.statusChoices[0]).toMatchObject({
      company: "Affirm",
      role: null,
      status: "rejected",
    });
    expect(
      body.statusChoices[0].candidates.map((candidate) => candidate.applicationId).sort(),
    ).toEqual([backend, staff].sort());
    // Each candidate names where it currently is, which is the knowledge she
    // needs in order to choose at all.
    const byId = new Map(body.statusChoices[0].candidates.map((c) => [c.applicationId, c]));
    expect(byId.get(backend)?.currentStatus).toBe("applied");
    expect(byId.get(staff)?.currentStatus).toBe("interviewing");

    // THE CLAIM: nothing changed.
    expect(await statusesOf(backend)).toEqual(["applied"]);
    expect(await statusesOf(staff)).toEqual(["interviewing"]);
    // And it was not quietly turned into a create candidate either.
    expect(body.rows).toEqual([]);
  });

  it("applies exactly the one she picks, and leaves the others alone", async () => {
    const { h, backend, staff, body } = await affirmHarness();

    const response = await pickStatus(h, body.statusChoices[0].messageId, {
      applicationId: staff,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      updated: true,
      applicationId: staff,
      company: "Affirm",
      role: "Staff Engineer",
      status: "rejected",
    });
    expect(await statusesOf(staff)).toEqual(["interviewing", "rejected"]);
    expect(await statusesOf(backend)).toEqual(["applied"]);
  });

  it("answers already_applied on a second pick, without writing a second event", async () => {
    const { h, staff, body } = await affirmHarness();

    expect(
      (await pickStatus(h, body.statusChoices[0].messageId, { applicationId: staff })).statusCode,
    ).toBe(200);
    const second = await pickStatus(h, body.statusChoices[0].messageId, {
      applicationId: staff,
    });

    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ updated: false, reason: "already_applied" });
    expect(await statusesOf(staff)).toEqual(["interviewing", "rejected"]);
  });

  it("stops offering the choice once it has been picked, and reports it as an update instead", async () => {
    const { h, staff, body } = await affirmHarness();
    await pickStatus(h, body.statusChoices[0].messageId, { applicationId: staff });

    const after = (await resume(h)).json() as ScanJson;

    expect(after.statusChoices).toEqual([]);
    expect(after.statusUpdates).toHaveLength(1);
    expect(after.statusUpdates[0].applicationId).toBe(staff);
  });

  it("refuses an application this email could not be about", async () => {
    const { h, backend, staff, body } = await affirmHarness();
    const unrelated = await trackedApplication(h.userId, "Notion", "Designer", "applied");

    const response = await pickStatus(h, body.statusChoices[0].messageId, {
      applicationId: unrelated,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "not_a_status_candidate" });
    expect(await statusesOf(unrelated)).toEqual(["applied"]);
    expect(await statusesOf(backend)).toEqual(["applied"]);
    expect(await statusesOf(staff)).toEqual(["interviewing"]);
  });

  it("refuses an application belonging to someone else, reporting it as absent", async () => {
    const { h, body } = await affirmHarness();
    const stranger = await createUser(`stranger-${Math.random().toString(36).slice(2)}@x.example`);
    const theirs = await trackedApplication(stranger.id, "Affirm", "Backend Engineer", "applied");

    const response = await pickStatus(h, body.statusChoices[0].messageId, {
      applicationId: theirs,
    });

    // 404 and not 409: scoped out in the WHERE clause, so from this account's
    // side the row does not exist at all.
    expect(response.statusCode).toBe(404);
    expect(await statusesOf(theirs)).toEqual(["applied"]);
  });

  it("refuses a pick with no applicationId rather than guessing one", async () => {
    const { h, backend, staff, body } = await affirmHarness();

    const response = await pickStatus(h, body.statusChoices[0].messageId, {});

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_application_id" });
    expect(await statusesOf(backend)).toEqual(["applied"]);
    expect(await statusesOf(staff)).toEqual(["interviewing"]);
  });

  /**
   * THE ESCAPE. Before this ticket, an untitled rejection at a known employer
   * CREATED a row; now it becomes a choice. "None of these" has to stay
   * reachable, or the change removes her only way to record an application she
   * never tracked -- which is the silent-merge direction a4a782c forbids.
   */
  it("can still be approved as a brand-new application instead, through the ordinary approve route", async () => {
    const { h, backend, staff, body } = await affirmHarness();

    const response = await approve(h, body.statusChoices[0].messageId);

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ created: true, status: "rejected" });
    // The two she already had are untouched.
    expect(await statusesOf(backend)).toEqual(["applied"]);
    expect(await statusesOf(staff)).toEqual(["interviewing"]);

    // And the email is now spoken for: it may not ALSO move a status.
    const second = await pickStatus(h, body.statusChoices[0].messageId, {
      applicationId: staff,
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: "not_a_status_update" });
    expect(await statusesOf(staff)).toEqual(["interviewing"]);
  });
});

// ---------------------------------------------------------------------------
// No match, and illegal transitions
// ---------------------------------------------------------------------------

describe("a status email matching no application", () => {
  it("changes nothing, says so, and is offered as something to create", async () => {
    const h = await harness([rejection("m-vercel", "Vercel", "Platform Engineer")]);
    const unrelated = await trackedApplication(h.userId, "Notion", "Designer", "applied");

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusChoices).toEqual([]);
    expect(body.statusUnchangedCount).toBe(0);
    // The create half owns it, with the status the email implies -- and since
    // the inversion (ticket 762db9a) it does not merely OFFER it, it creates
    // it. SCENARIO 1 of that ticket in its simplest form: a rejection for an
    // application that does not exist is created ALREADY REJECTED, never
    // created-then-moved. See the scenario suite in this file for the argument.
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Vercel",
      role: "Platform Engineer",
      status: "rejected",
    });
    expect(body.rows).toEqual([]);
    expect(await statusesOf(unrelated)).toEqual(["applied"]);
  });
});

/**
 * THE REVIEW'S THREE CASES (ticket 904e7bc, adversarial review). All three had
 * one root cause -- the widened candidate set included rows whose KNOWN role
 * contradicted the email's KNOWN role -- and one of them was permanent data
 * damage. They are grouped here, rather than scattered, because the fix is one
 * condition and a reader asking "why is that condition there" should find all
 * three answers in one place.
 */
describe("widening never crosses two known, differing roles (review fix)", () => {
  /**
   * CASE 1, taken from ed55128's own measured data. Her Counterpart Health
   * "Senior Software Engineer, Agentic AI" row sits at `applied`. A rejection
   * arrives naming "Senior Software Engineer" -- her OTHER real application
   * there, which was never imported.
   *
   * The unrestricted rule found exactly one candidate at that employer,
   * auto-applied `rejected` to the Agentic AI row, consumed the message, and
   * the application the mail was actually about was never created. ed55128's
   * header forbids precisely that reading: "'Backend Engineer' and 'Software
   * Engineer, Backend' are TWO applications."
   */
  it("does not mark a differently-titled application rejected, and offers the real one instead", async () => {
    const h = await harness([
      rejection("m-counterpart", "Counterpart Health", "Senior Software Engineer"),
    ]);
    const agenticAi = await trackedApplication(
      h.userId,
      "Counterpart Health",
      "Senior Software Engineer, Agentic AI",
      "applied",
    );

    const body = await runScan(h);

    // NOTHING was applied, and nothing was asked either -- two known,
    // differing roles are simply not the same application.
    expect(body.statusUpdates).toEqual([]);
    expect(body.statusChoices).toEqual([]);
    expect(body.statusUnchangedCount).toBe(0);
    expect(await statusesOf(agenticAi)).toEqual(["applied"]);
    // The create half owns it, which is the ed55128 direction: a visible
    // duplicate rather than a silently wrong status. Visible now means a real
    // row in her tracker rather than an offer of one.
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Counterpart Health",
      role: "Senior Software Engineer",
      status: "rejected",
    });
  });

  /**
   * CASE 2. A live search created an Affirm row she never applied to, so it
   * sits at `backlog`. An Affirm rejection for a DIFFERENT role arrives.
   * Nothing in the unrestricted rule asked whether the candidate had ever been
   * applied to, so it moved a posting she had not applied to into `rejected`.
   */
  it("does not reject a posting she never applied to just because the employer matches", async () => {
    const h = await harness([rejection("m-affirm", "Affirm", "Staff Engineer")]);
    const neverApplied = await trackedApplication(
      h.userId,
      "Affirm",
      "Backend Engineer",
      "backlog",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(await statusesOf(neverApplied)).toEqual(["backlog"]);
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Affirm",
      role: "Staff Engineer",
    });
  });

  /**
   * CASE 3, and the subtlest: the create path SILENTLY LOST. Her only Affirm
   * row is already `rejected`; an UNTITLED Affirm rejection arrives, which is
   * about some other Affirm application. The widened set found that one row,
   * the transition was illegal (terminal), and `no_legal_change` consumed the
   * message -- turning it into a tally in `statusUnchangedCount`, which the web
   * renders nowhere. Before this ticket the same email produced an approvable
   * untitled rejected candidate.
   *
   * This is the same silent loss that section 1 of status-updates.ts refuses
   * for confirmations, reached through the one category that does widen.
   */
  it("still offers an untitled rejection as a new application when the employer's one row cannot move", async () => {
    const h = await harness([rejection("m-affirm", "Affirm", null)]);
    const alreadyRejected = await trackedApplication(
      h.userId,
      "Affirm",
      "Staff Engineer",
      "rejected",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(await statusesOf(alreadyRejected)).toEqual(["rejected"]);
    // NOT a tally the user never sees...
    expect(body.statusUnchangedCount).toBe(0);
    // ...a real application, where before the inversion it was an approvable
    // row. The silent loss this case exists to prevent is now louder still:
    // the untitled rejection lands in her tracker instead of waiting to be
    // approved.
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Affirm",
      role: null,
      status: "rejected",
    });
    expect(body.rows).toEqual([]);
    expect(await statusesOf(body.createdApplications[0].applicationId)).toEqual(["rejected"]);
    expect(await statusesOf(alreadyRejected)).toEqual(["rejected"]);
  });

  /**
   * THE POSITIVE CONTROL for the condition, from the other side: widening is
   * allowed across an unknown role on EITHER side, so a TITLED rejection still
   * reaches an UNTITLED row at the same employer. Without this, "exclude a
   * contradicting role" could be satisfied by excluding everything, and the
   * three tests above would pass against a rule that had stopped widening
   * altogether.
   */
  it("still widens to an application whose own title is unknown", async () => {
    const h = await harness([rejection("m-affirm", "Affirm", "Staff Engineer")]);
    const untitled = await trackedApplication(h.userId, "Affirm", null, "applied");

    const body = await runScan(h);

    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0]).toMatchObject({ applicationId: untitled, status: "rejected" });
    expect(await statusesOf(untitled)).toEqual(["applied", "rejected"]);
    expect(body.rows).toEqual([]);
  });

  it("asks rather than acting when a titled rejection reaches two untitled rows at one employer", async () => {
    const h = await harness([rejection("m-affirm", "Affirm", "Staff Engineer")]);
    const first = await trackedApplication(h.userId, "Affirm", null, "applied");
    const second = await trackedApplication(h.userId, "Affirm", null, "applied");

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusChoices).toHaveLength(1);
    expect(
      body.statusChoices[0].candidates.map((candidate) => candidate.applicationId).sort(),
    ).toEqual([first, second].sort());
    expect(await statusesOf(first)).toEqual(["applied"]);
    expect(await statusesOf(second)).toEqual(["applied"]);
  });

  /**
   * THE DIVIDING LINE between fix 3's two halves of `no_legal_change`, asserted
   * side by side so the `via` distinction cannot be flattened back into one
   * branch: the EXACT path still consumes the message and still counts it.
   */
  it("still consumes and counts a no-op reached by an exact match", async () => {
    const h = await harness([confirmation("m-affirm", "Affirm", "Staff Engineer")]);
    const exact = await trackedApplication(h.userId, "Affirm", "Staff Engineer", "interviewing");

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusUnchangedCount).toBe(1);
    expect(body.rows).toEqual([]);
    expect(await statusesOf(exact)).toEqual(["interviewing"]);
  });
});

describe("an illegal transition", () => {
  it("is refused on the automatic path: a rejected application is not re-opened by a later confirmation", async () => {
    const h = await harness([confirmation("m-dropbox", "Dropbox", "Product Manager")]);
    const applicationId = await trackedApplication(
      h.userId,
      "Dropbox",
      "Product Manager",
      "rejected",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusUnchangedCount).toBe(1);
    expect(await statusesOf(applicationId)).toEqual(["rejected"]);
    // Nothing was created in its place either -- "already tracked" still
    // means "create nothing".
    expect(body.rows).toEqual([]);
    expect(body.alreadyTrackedCount).toBe(1);
  });

  it("is refused on the automatic path when the move would be backwards along the funnel", async () => {
    const h = await harness([confirmation("m-dropbox", "Dropbox", "Product Manager")]);
    const applicationId = await trackedApplication(
      h.userId,
      "Dropbox",
      "Product Manager",
      "interviewing",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusUnchangedCount).toBe(1);
    expect(await statusesOf(applicationId)).toEqual(["interviewing"]);
  });

  it("is refused on the picked path too, so a choice cannot smuggle one past the rule", async () => {
    // Two Affirm rows, one of them ALREADY rejected. The rejection email is
    // ambiguous, so she is asked -- and if she picks the already-rejected
    // one, the rule still applies.
    const h = await harness([rejection("m-affirm", "Affirm", null)]);
    const alreadyRejected = await trackedApplication(
      h.userId,
      "Affirm",
      "Backend Engineer",
      "rejected",
    );
    const live = await trackedApplication(h.userId, "Affirm", "Staff Engineer", "applied");
    const body = await runScan(h);
    expect(body.statusChoices).toHaveLength(1);

    const response = await pickStatus(h, body.statusChoices[0].messageId, {
      applicationId: alreadyRejected,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "status_change_refused" });
    expect(await statusesOf(alreadyRejected)).toEqual(["rejected"]);
    // Refusing did not consume the email: the right answer is still
    // available.
    const retry = await pickStatus(h, body.statusChoices[0].messageId, { applicationId: live });
    expect(retry.statusCode).toBe(200);
    expect(await statusesOf(live)).toEqual(["applied", "rejected"]);
  });

  it("does not overwrite a status the user set by hand", async () => {
    const h = await harness([rejection("m-dropbox", "Dropbox", "Product Manager")]);
    const applicationId = await trackedApplication(
      h.userId,
      "Dropbox",
      "Product Manager",
      "not_interested",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusUnchangedCount).toBe(1);
    expect(await statusesOf(applicationId)).toEqual(["not_interested"]);
  });
});

// ---------------------------------------------------------------------------
// The ownership rule, and the a4a782c guarantee it must not break
// ---------------------------------------------------------------------------

describe("which half of the scan owns an email (Nicole's ownership rule)", () => {
  /**
   * THE GUARANTEE THIS TICKET MUST NOT BREAK (ticket a4a782c). An untitled
   * CONFIRMATION at an employer she already has a row for is a second
   * application until proven otherwise: "a duplicate is a row she can see; a
   * merge is an application that never existed." If confirmations reached the
   * company-level candidate set, this email would become a status email,
   * find the transition illegal, change nothing, and the application she
   * actually made would never appear.
   */
  it("still CREATES for an untitled confirmation at a company she already has a row for", async () => {
    const h = await harness([confirmation("m-google", "Google", null)]);
    const existing = await trackedApplication(h.userId, "Google", "Staff Engineer", "applied");

    const body = await runScan(h);

    expect(body.statusUpdates).toEqual([]);
    expect(body.statusChoices).toEqual([]);
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0]).toMatchObject({
      company: "Google",
      role: null,
      status: "applied",
    });
    expect(await statusesOf(existing)).toEqual(["applied"]);
  });

  it("moves a backlog application forward when a confirmation matches it exactly", async () => {
    // The one forward move a confirmation can make: a search-created row she
    // applied to outside the app, whose ATS receipt then arrives.
    const h = await harness([confirmation("m-linear", "Linear", "Full-stack Engineer")]);
    const applicationId = await trackedApplication(
      h.userId,
      "Linear",
      "Full-stack Engineer",
      "backlog",
    );

    const body = await runScan(h);

    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0]).toMatchObject({ applicationId, status: "applied" });
    expect(await statusesOf(applicationId)).toEqual(["backlog", "applied"]);
  });

  it("does both halves in ONE pass, classifying nothing twice", async () => {
    const h = await harness([
      // One that will update an existing application...
      rejection("m-dropbox", "Dropbox", "Product Manager"),
      // ...and one that will create a new one.
      confirmation("m-vercel", "Vercel", "Platform Engineer"),
    ]);
    const dropbox = await trackedApplication(h.userId, "Dropbox", "Product Manager", "applied");

    const body = await runScan(h);

    expect(body.statusUpdates).toHaveLength(1);
    expect(body.statusUpdates[0].applicationId).toBe(dropbox);
    expect(body.createdApplications).toHaveLength(1);
    expect(body.createdApplications[0].company).toBe("Vercel");
    expect(body.examinedCount).toBe(2);
    // ONE classification each, and one fetch each -- no second pass over the
    // same mailbox, which is the whole cost argument for one button.
    expect(h.classified).toHaveLength(2);
    expect(new Set(h.classified).size).toBe(2);
    expect(h.fetched).toHaveLength(2);
  });

  it("does not let a message that created an application later move a status too", async () => {
    const h = await harness([rejection("m-vercel", "Vercel", "Platform Engineer")]);
    const body = await runScan(h);
    expect(body.createdApplications).toHaveLength(1);

    // The scan creates the row, born `rejected`.
    const createdId = body.createdApplications[0].applicationId;
    expect(await statusesOf(createdId)).toEqual(["rejected"]);

    // A later scan must not then treat the same email as a status email for
    // the row it created -- that would be one email doing both jobs.
    const after = (await resume(h)).json() as ScanJson;
    expect(after.statusUpdates).toEqual([]);
    expect(after.statusChoices).toEqual([]);
    expect(await statusesOf(createdId)).toEqual(["rejected"]);
  });
});

describe("ownership of a status update", () => {
  it("never lets one account's mail touch another account's application", async () => {
    const h = await harness([rejection("m-dropbox", "Dropbox", "Product Manager")]);
    const stranger = await createUser(`stranger-${Math.random().toString(36).slice(2)}@x.example`);
    const theirs = await trackedApplication(stranger.id, "Dropbox", "Product Manager", "applied");

    const body = await runScan(h);

    // Nothing matched: the candidate set is scoped to the scanning user, so
    // the stranger's identically-named application is invisible to it.
    expect(body.statusUpdates).toEqual([]);
    expect(body.createdApplications).toHaveLength(1);
    expect(await statusesOf(theirs)).toEqual(["applied"]);

    // And the pick endpoint cannot reach it either, even by id.
    const row = await messageRowId("m-dropbox");
    const response = await pickStatus(h, row, { applicationId: theirs });
    expect(response.statusCode).toBe(404);
    expect(await statusesOf(theirs)).toEqual(["applied"]);
  });
});
