import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createSession, createUser } from "../src/db/queries.js";
import {
  type ClassifiableEmail,
  EMAIL_CATEGORIES,
  type EmailApplicationClassifier,
  type EmailCategory,
  type EmailClassifierOutcome,
  decideFromReading,
} from "../src/email/classifier.js";
import {
  GmailApiError,
  type GmailClient,
  GmailTransportError,
} from "../src/integrations/google/gmail/client.js";
import { GoogleReauthRequiredError } from "../src/integrations/google/oauth.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket d558d48: NO MAILBOX CONTENT IN ANY LOG LINE.
//
// Its own file, and a deliberately WIDE sweep, because this project has twice
// shipped a narrower one that missed a real leak (CLAUDE.md records both: a
// third party's API key in a fixture, and a name re-committed into the very
// write-up that reported its removal). The two failures had the same shape --
// the instrument looked only where the author already believed the value
// wasn't.
//
// So this file does not check "the handlers' own log calls". It checks every
// channel a line can leave by, for every sentinel the feature touches, across
// the success path AND four failure paths -- including one where the error
// itself has mailbox content in its `message`, its `stack` and its
// `String(err)`, because an SDK that puts a request body in an exception is
// exactly the leak no amount of reading this feature's own log calls would
// catch.
//
// EVERY SWEEP HERE HAS A POSITIVE CONTROL. A log capture that silently
// captures nothing reports a clean result for every input, which reads
// identically to safety; the first test below proves the instrument can see
// a sentinel before any other test trusts it not finding one.
// --------------------------------------------------------------------------

const pool = getPool();

/** Distinctive, long, and unmistakable if one shows up anywhere. */
const SUBJECT_SENTINEL = "SUBJECT-LINE-SENTINEL-7f3a1";
const BODY_SENTINEL = "BODY-TEXT-SENTINEL-b2c94";
const SENDER_SENTINEL = "sender-sentinel-9ad31@private-company.example";
const COMPANY_SENTINEL = "COMPANY-NAME-SENTINEL-4de70";
const ROLE_SENTINEL = "ROLE-TITLE-SENTINEL-61bc8";
const EVIDENCE_SENTINEL = "EVIDENCE-SENTENCE-SENTINEL-c08f5";

/** Everything that must never reach a log line. */
const ALL_SENTINELS = [
  SUBJECT_SENTINEL,
  BODY_SENTINEL,
  SENDER_SENTINEL,
  COMPANY_SENTINEL,
  ROLE_SENTINEL,
  EVIDENCE_SENTINEL,
] as const;

/**
 * What must never reach an HTTP RESPONSE either. Company and role are absent
 * from this list on purpose and not by oversight: an approvable row IS a
 * company and a role, so returning them is the feature working. The subject,
 * the body and the model's evidence sentence have no such excuse.
 */
const RESPONSE_SENTINELS = [SUBJECT_SENTINEL, BODY_SENTINEL, EVIDENCE_SENTINEL] as const;

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM email_import_scans LIMIT 0");
  } catch (err) {
    throw new Error(
      `email-import-logging.test.ts needs a real, migrated Postgres: ${(err as Error).message}. See test/db.test.ts's header.`,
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
  ]);
});

afterAll(async () => {
  await closePool();
});

// ---------------------------------------------------------------------------
// The instrument
// ---------------------------------------------------------------------------

interface Capture {
  /** Everything written, from every channel, concatenated. */
  text(): string;
  /** Errors that escaped a handler into Fastify's own error path -- which
   * would log `err.message` and `err.stack` through pino's serializer. */
  escaped: unknown[];
  lines: string[];
  restore(): void;
}

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

/**
 * Captures pino's stream AND all six console methods.
 *
 * `logDestination` is the app's own seam (it exists for exactly this kind of
 * assertion -- see BuildAppOptions). The console spies are the second half,
 * because a library that logs does not have to go through pino.
 */
function captureLogs(): { destination: { write(msg: string): void }; capture: Capture } {
  const lines: string[] = [];
  const escaped: unknown[] = [];
  const spies = CONSOLE_METHODS.map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => safeStringify(a)).join(" "));
    }),
  );

  return {
    destination: {
      write(msg: string) {
        lines.push(msg);
      },
    },
    capture: {
      lines,
      escaped,
      text: () => lines.join("\n"),
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    },
  };
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ""}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function expectNoSentinels(capture: Capture, where: string): void {
  const text = capture.text();
  for (const sentinel of ALL_SENTINELS) {
    expect(text, `${sentinel} leaked into a log line (${where})`).not.toContain(sentinel);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function distribution(
  weights: Partial<Record<EmailCategory, number>>,
): Record<EmailCategory, number> {
  const out = {} as Record<EmailCategory, number>;
  for (const category of EMAIL_CATEGORIES) out[category] = 0;
  return { ...out, ...weights };
}

/** One email, every readable field of which is a sentinel. */
const SENTINEL_MESSAGE = {
  id: "msg-sentinel-1",
  threadId: "thread-sentinel-1",
  sender: `Recruiting <${SENDER_SENTINEL}>`,
  subject: SUBJECT_SENTINEL,
  receivedAt: new Date(Date.now() - 5 * 86_400_000),
  bodyText: BODY_SENTINEL,
};

/** Confident, with a sentinel company, role and evidence sentence. */
const SENTINEL_CLASSIFIER: EmailApplicationClassifier = {
  async classify(): Promise<EmailClassifierOutcome> {
    return {
      status: "classified",
      verdict: decideFromReading({
        categoryConfidence: distribution({ application_confirmation: 95, other: 5 }),
        company: COMPANY_SENTINEL,
        role: ROLE_SENTINEL,
        evidence: EVIDENCE_SENTINEL,
      }),
    };
  },
};

function mailboxOf(
  options: {
    onList?: () => never;
    onGet?: () => never;
  } = {},
): GmailClient {
  return {
    async listMessageIds() {
      options.onList?.();
      return {
        messageIds: [SENTINEL_MESSAGE.id],
        pagesFetched: 1,
        capped: false,
        nextPageToken: null,
      };
    },
    async getMessage() {
      options.onGet?.();
      return SENTINEL_MESSAGE;
    },
  };
}

interface Harness {
  app: FastifyInstance;
  cookie: string;
  capture: Capture;
}

const open: Harness[] = [];

afterEach(async () => {
  while (open.length > 0) {
    const h = open.pop();
    h?.capture.restore();
    await h?.app.close();
  }
  vi.restoreAllMocks();
});

async function harness(
  options: {
    gmail?: GmailClient;
    classifier?: EmailApplicationClassifier;
  } = {},
): Promise<Harness> {
  const user = await createUser(`logsweep-${Math.random().toString(36).slice(2)}@example.com`);
  const token = generateToken();
  await createSession({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  const { destination, capture } = captureLogs();
  const app = buildApp({
    // logger ON -- the whole point is to read what it writes. Every other
    // test in this suite builds with `logger: false`, which is exactly how a
    // leak would go unnoticed.
    logger: true,
    logDestination: destination,
    gmailClientForUser: () => options.gmail ?? mailboxOf(),
    emailClassifier: options.classifier ?? SENTINEL_CLASSIFIER,
  });

  // Nothing should ever reach Fastify's own error path, because every handler
  // catches. pino's default error serializer prints `message` AND `stack`, so
  // an error reaching here is a leak by itself.
  app.addHook("onError", async (_request, _reply, err) => {
    capture.escaped.push(err);
  });

  const h: Harness = { app, cookie: `${SESSION_COOKIE_NAME}=${token}`, capture };
  open.push(h);
  return h;
}

function scan(h: Harness) {
  return h.app.inject({
    method: "POST",
    url: "/email-import/scan",
    headers: { cookie: h.cookie },
    payload: {},
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("the log sweep's own instrument", () => {
  it("POSITIVE CONTROL: finds a sentinel that is deliberately logged, through pino AND through every console method", async () => {
    const h = await harness();

    h.app.log.warn({ leaked: SUBJECT_SENTINEL }, "deliberate leak through pino");
    expect(h.capture.text(), "pino stream is not being captured").toContain(SUBJECT_SENTINEL);

    for (const method of CONSOLE_METHODS) {
      const marker = `${BODY_SENTINEL}-via-${method}`;
      console[method](marker);
      expect(h.capture.text(), `console.${method} is not being captured`).toContain(marker);
    }

    // And every sentinel is findable by the matcher the other tests use, so a
    // clean result below means "absent", not "unsearchable".
    for (const sentinel of ALL_SENTINELS) {
      h.app.log.info(sentinel);
      expect(h.capture.text()).toContain(sentinel);
    }
  });
});

describe("a successful scan", () => {
  it("logs no subject, body, sender, company, role or evidence", async () => {
    const h = await harness();

    const response = await scan(h);

    expect(response.statusCode).toBe(201);
    expectNoSentinels(h.capture, "successful scan");
    expect(h.capture.escaped).toEqual([]);
  });

  it("returns no subject, body or evidence in its response, and stores none of them", async () => {
    const h = await harness();

    const response = await scan(h);

    for (const sentinel of RESPONSE_SENTINELS) {
      expect(response.body, `${sentinel} leaked into the response`).not.toContain(sentinel);
    }

    // The storage claim, checked rather than asserted: whatever columns the
    // feature writes, the subject, the body and the model's evidence sentence
    // are in none of them.
    const stored = await pool.query<{ row: string }>(
      "SELECT to_jsonb(t)::text AS row FROM email_import_messages t",
    );
    expect(stored.rows.length).toBe(1);
    for (const sentinel of RESPONSE_SENTINELS) {
      expect(stored.rows[0].row, `${sentinel} was stored`).not.toContain(sentinel);
    }
    // Company and role ARE stored -- an approvable row cannot exist without
    // them -- which also proves this query would have found the others.
    expect(stored.rows[0].row).toContain(COMPANY_SENTINEL);
  });
});

describe("the scan's own creation of an application", () => {
  it("logs no mailbox content", async () => {
    // The scan creates its confident candidates itself since ticket 762db9a,
    // so the create path's logging is exercised by the scan request and the
    // approve route is reached afterwards for the refusal path -- both must be
    // silent about mailbox content.
    const h = await harness();
    const body = (await scan(h)).json() as {
      createdApplications: Array<{ messageId: string; applicationId: string }>;
    };
    expect(body.createdApplications).toHaveLength(1);
    expectNoSentinels(h.capture, "scan that created an application");

    const response = await h.app.inject({
      method: "POST",
      url: `/email-import/candidates/${body.createdApplications[0].messageId}/approve`,
      headers: { cookie: h.cookie },
      payload: {},
    });

    expect(response.statusCode).toBe(200);
    expectNoSentinels(h.capture, "approval");
    expect(h.capture.escaped).toEqual([]);
  });
});

describe("a classifier failure whose own error carries mailbox content", () => {
  it("logs none of it -- not the message, not the stack, not String(err)", async () => {
    // The leak this test exists for: an SDK (or any downstream library) that
    // helpfully puts the request it was given into the exception it throws.
    // Nothing in this feature's own log calls would reveal that; only
    // refusing to log the error at all does.
    const err = new Error(`classification failed for "${SUBJECT_SENTINEL}": ${BODY_SENTINEL}`);
    err.stack = [
      `Error: ${EVIDENCE_SENTINEL}`,
      `    at classify (${SENDER_SENTINEL})`,
      `    at company ${COMPANY_SENTINEL} role ${ROLE_SENTINEL}`,
    ].join("\n");

    // POSITIVE CONTROL on the error itself: all three of the surfaces the
    // acceptance criterion names really do carry content, so a clean log
    // below is a property of the logging and not of the fixture.
    expect(err.message).toContain(SUBJECT_SENTINEL);
    expect(err.message).toContain(BODY_SENTINEL);
    expect(err.stack).toContain(EVIDENCE_SENTINEL);
    expect(err.stack).toContain(SENDER_SENTINEL);
    expect(err.stack).toContain(COMPANY_SENTINEL);
    expect(err.stack).toContain(ROLE_SENTINEL);
    // String(err) is name + message, NOT the stack -- so it carries the two
    // sentinels the message has and no others. Asserted precisely rather than
    // loosely, because this is the control the whole test leans on.
    expect(String(err)).toContain(SUBJECT_SENTINEL);
    expect(String(err)).toContain(BODY_SENTINEL);

    const h = await harness({
      classifier: {
        async classify(_email: ClassifiableEmail): Promise<EmailClassifierOutcome> {
          throw err;
        },
      },
    });

    const response = await scan(h);

    expect(response.statusCode).toBe(500);
    expect(response.json().error).toBe("email_import_failed");
    for (const sentinel of ALL_SENTINELS) {
      expect(response.body, `${sentinel} leaked into the error response`).not.toContain(sentinel);
    }
    expectNoSentinels(h.capture, "classifier threw with content in message and stack");
    // It never reached Fastify's error path, where pino WOULD have printed
    // both the message and the stack.
    expect(h.capture.escaped).toEqual([]);
  });
});

describe("a Gmail failure whose own error carries mailbox content", () => {
  it("logs none of it, on the fetch path", async () => {
    const err = new GmailTransportError(
      `fetching message about ${SUBJECT_SENTINEL} from ${SENDER_SENTINEL}`,
    );
    err.stack = `GmailTransportError: ${BODY_SENTINEL}\n    at ${EVIDENCE_SENTINEL}`;

    const h = await harness({
      gmail: mailboxOf({
        onGet: () => {
          throw err;
        },
      }),
    });

    const response = await scan(h);

    expect(response.statusCode).toBe(502);
    expect(response.json().error).toBe("gmail_unavailable");
    expectNoSentinels(h.capture, "Gmail getMessage threw");
    expect(h.capture.escaped).toEqual([]);
  });

  it("logs none of it, on the listing path", async () => {
    const err = new GmailApiError(503, "UNAVAILABLE", true, `listing ${SUBJECT_SENTINEL}`);
    err.stack = `GmailApiError: ${BODY_SENTINEL}`;

    const h = await harness({
      gmail: mailboxOf({
        onList: () => {
          throw err;
        },
      }),
    });

    const response = await scan(h);

    expect(response.statusCode).toBe(502);
    expectNoSentinels(h.capture, "Gmail listMessageIds threw");
    expect(h.capture.escaped).toEqual([]);
  });

  it("answers the ONE re-consent signal without logging content", async () => {
    // GoogleReauthRequiredError is the only thing that means "send this user
    // through consent" (d50845b's amended 401 rule). It must be answered
    // distinctly AND still not print anything.
    const err = new GoogleReauthRequiredError(
      "invalid_grant",
      `grant revoked while reading ${SUBJECT_SENTINEL}`,
    );
    err.stack = `GoogleReauthRequiredError: ${SENDER_SENTINEL}`;

    const h = await harness({
      gmail: mailboxOf({
        onList: () => {
          throw err;
        },
      }),
    });

    const response = await scan(h);

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe("google_reauth_required");
    expectNoSentinels(h.capture, "Google re-consent required");
    expect(h.capture.escaped).toEqual([]);
  });
});
