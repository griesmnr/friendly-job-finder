import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GmailApiError,
  type GmailAuthorizer,
  GmailTransportError,
  createGmailClient,
} from "../src/integrations/google/gmail/client.js";
import { GoogleReauthRequiredError } from "../src/integrations/google/oauth.js";

// --------------------------------------------------------------------------
// Ticket d50845b: the HTTP half of the Gmail read client -- pagination, the
// page cap, 429/5xx backoff, the amended 401 rule, pacing, and the
// no-content-in-any-log guarantee.
//
// NO DATABASE HERE, deliberately: the client depends on a GmailAuthorizer
// interface rather than on getGoogleAccessToken directly, so this file
// supplies a recording authorizer and stays a pure unit test. That is what
// lets it use FULL fake timers -- google-token-refresh.test.ts can only fake
// `Date`, because faking setTimeout alongside a real Postgres socket stops
// pg's own connection timers from ever firing.
//
// The same 401 rule is then proved END TO END against the real
// getGoogleAccessToken and a real stored grant in test/gmail-token-401.test.ts,
// where the thing counted is actual POSTs to Google's token endpoint. This
// file proves the client's latch; that one proves the whole chain.
//
// NO NETWORK: global fetch is stubbed in every test. Any URL that is not
// Gmail's API is recorded in `otherCalls` and answered 500, so an unexpected
// outbound call fails visibly rather than reaching the internet.
// --------------------------------------------------------------------------

const GMAIL_LIST_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";

/** Distinctive and >= 12 chars, so any leak into a message is unmistakable. */
const TOKEN_A = "ya29.GMAIL-TOKEN-ALPHA-VALUE";
const TOKEN_B = "ya29.GMAIL-TOKEN-BRAVO-VALUE";

/** Content that must never appear in a log line or an error. */
const SECRET_SENDER = "Recruiting <confidential-sender@private-company.example>";
const SECRET_SUBJECT = "CONFIDENTIAL-SUBJECT-LINE-VALUE";
const SECRET_BODY = "CONFIDENTIAL-BODY-TEXT-VALUE that must never be logged";

interface FetchRecord {
  url: string;
  method: string;
  authorization: string;
}

interface GmailStub {
  /** One entry per request that reached Gmail's API, in order. */
  calls: FetchRecord[];
  /** Any other URL the client tried to reach. Must stay empty. */
  otherCalls: string[];
}

/**
 * Stubs global fetch with a handler that only answers Gmail's API host.
 *
 * `handler` receives the parsed URL and the zero-based call index, so a test
 * can answer page 1 differently from page 2, or 401 the first attempt and
 * succeed on the second.
 */
function stubGmail(handler: (url: URL, callIndex: number) => Response): GmailStub {
  const stub: GmailStub = { calls: [], otherCalls: [] };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit): Promise<Response> => {
    const raw = String(input);
    if (!raw.startsWith("https://gmail.googleapis.com/")) {
      stub.otherCalls.push(raw);
      return new Response("unexpected outbound request in a test", { status: 500 });
    }
    const headers = (init.headers ?? {}) as Record<string, string>;
    const index = stub.calls.length;
    stub.calls.push({
      url: raw,
      method: String(init.method ?? "GET"),
      authorization: headers.authorization ?? "",
    });
    return handler(new URL(raw), index);
  });
  return stub;
}

interface RecordingAuthorizer extends GmailAuthorizer {
  /** One entry per accessToken() call: the rejected token it was given, or
   * undefined for an ordinary request. */
  readonly calls: (string | undefined)[];
  /** Just the calls that asked for a FORCED refresh. */
  forcedCalls(): string[];
}

/**
 * An authorizer that hands out `tokens` in order and records every call.
 *
 * `onForced` lets a test make the forced refresh throw, which is how
 * GoogleReauthRequiredError -- the actual re-consent signal -- gets into the
 * client's path.
 */
function recordingAuthorizer(
  tokens: string[],
  onForced?: (rejected: string) => void,
): RecordingAuthorizer {
  const calls: (string | undefined)[] = [];
  let next = 0;
  return {
    calls,
    forcedCalls: () => calls.filter((value): value is string => value !== undefined),
    async accessToken(rejectedAccessToken?: string): Promise<string> {
      calls.push(rejectedAccessToken);
      if (rejectedAccessToken !== undefined && onForced !== undefined) {
        onForced(rejectedAccessToken);
      }
      const token = tokens[Math.min(next, tokens.length - 1)];
      next += 1;
      return token;
    },
  };
}

/**
 * A sleep that records what it was ASKED to wait and returns immediately.
 *
 * This is how the backoff SCHEDULE gets asserted exactly, which is the thing
 * worth proving: that a 429 waits, that the wait doubles, that Retry-After
 * overrides it and that an absurd Retry-After is clamped. Advancing fake
 * timers through the same schedule would prove the same facts less directly
 * and read as a list of magic numbers.
 *
 * Fake timers are still installed for every test in this file (see
 * beforeEach), so the DEFAULT sleep -- the one production uses -- cannot
 * really wait either, and the pacing test below drives that real
 * setTimeout path through advanceTimersByTimeAsync.
 */
function recordingSleep(delays: number[]): (ms: number) => Promise<void> {
  return (ms: number) => {
    delays.push(ms);
    return Promise.resolve();
  };
}

/** A messages.list page. */
function listPage(ids: string[], nextPageToken?: string): Response {
  const body: Record<string, unknown> = {
    messages: ids.map((id) => ({ id, threadId: `t-${id}` })),
    resultSizeEstimate: ids.length,
  };
  if (nextPageToken !== undefined) body.nextPageToken = nextPageToken;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** A messages.get response carrying the content that must not leak. */
function messageResponse(id = "m1"): Response {
  return new Response(
    JSON.stringify({
      id,
      threadId: `t-${id}`,
      snippet: SECRET_BODY.slice(0, 40),
      internalDate: "1766052000000",
      payload: {
        mimeType: "text/plain",
        filename: "",
        headers: [
          { name: "From", value: SECRET_SENDER },
          { name: "Subject", value: SECRET_SUBJECT },
        ],
        body: { data: Buffer.from(SECRET_BODY, "utf8").toString("base64url") },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/**
 * A Gmail error body that echoes our token and the mailbox's content back at
 * us, in the one field Google lets a server choose freely.
 *
 * Hostile on purpose. `error.message` is server-chosen free text, which
 * oauth.ts's own comment names as the field a credential rides home in, and
 * f044794 was a real leak of exactly that kind. The client reads only
 * `error.status`, matched against a fixed whitelist, so this body is inert --
 * and these fixtures are what prove it.
 */
function hostileErrorBody(status: number, googleStatus: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: status,
        status: googleStatus,
        message: `Request had invalid authentication credentials ${TOKEN_A}; subject "${SECRET_SUBJECT}"; from ${SECRET_SENDER}; body ${SECRET_BODY}`,
        errors: [{ message: SECRET_SUBJECT, domain: "global", reason: "authError" }],
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

// --------------------------------------------------------------------------
// Log/leak harness -- the same four surfaces as google-oauth.test.ts, because
// a leak is only a leak once it is observable and `message` alone is the gap
// that let two earlier ones through on this project.
// --------------------------------------------------------------------------

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

interface ConsoleCapture {
  readonly calls: unknown[][];
  text(): string;
}

function captureConsole(): ConsoleCapture {
  const calls: unknown[][] = [];
  for (const method of CONSOLE_METHODS) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      calls.push(args);
    });
  }
  return {
    calls,
    text: () => calls.map((args) => args.map(renderLoggedValue).join(" ")).join("\n"),
  };
}

function renderLoggedValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ""}`;
  try {
    return (
      JSON.stringify(value, (_key, nested: unknown) =>
        nested instanceof Error
          ? { name: nested.name, message: nested.message, stack: nested.stack }
          : nested,
      ) ?? String(value)
    );
  } catch {
    return String(value);
  }
}

/** Asserts no needle -- nor any 12-character prefix of one -- reached the
 * error's message, stack or string form, or the console. */
function expectNoContentAnywhere(
  err: unknown,
  captured: ConsoleCapture,
  needles: readonly string[],
): void {
  const error = err as Error;
  const surfaces: Record<string, string> = {
    message: error.message,
    stack: error.stack ?? "",
    "String(err)": String(error),
    console: captured.text(),
  };
  for (const needle of needles) {
    expect(needle.length).toBeGreaterThanOrEqual(12);
    for (const [name, surface] of Object.entries(surfaces)) {
      expect(surface, `content reached ${name}`).not.toContain(needle);
      expect(surface, `content PREFIX reached ${name}`).not.toContain(needle.slice(0, 12));
    }
  }
}

const ALL_SECRETS = [TOKEN_A, TOKEN_B, SECRET_SENDER, SECRET_SUBJECT, SECRET_BODY];

beforeEach(() => {
  // FULL fake timers: nothing in this file may really wait, including the
  // production `realSleep` and the pacing limiter's clock.
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("listMessageIds: pagination", () => {
  it("walks a multi-page response to completion", async () => {
    const stub = stubGmail((_url, index) => {
      if (index === 0) return listPage(["a1", "a2"], "page-2");
      if (index === 1) return listPage(["b1", "b2"], "page-3");
      return listPage(["c1"]);
    });
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const page = await client.listMessageIds({ query: "after:1 (x)" });

    expect(page.messageIds).toEqual(["a1", "a2", "b1", "b2", "c1"]);
    expect(page.pagesFetched).toBe(3);
    expect(page.capped).toBe(false);
    expect(page.nextPageToken).toBeNull();
    expect(stub.calls).toHaveLength(3);
    expect(stub.otherCalls).toEqual([]);

    // Each later page carries the previous page's cursor, which is the only
    // thing that makes the walk advance rather than re-read page 1.
    expect(new URL(stub.calls[0].url).searchParams.get("pageToken")).toBeNull();
    expect(new URL(stub.calls[1].url).searchParams.get("pageToken")).toBe("page-2");
    expect(new URL(stub.calls[2].url).searchParams.get("pageToken")).toBe("page-3");
  });

  it("sends the query and Gmail's maximum page size", async () => {
    const stub = stubGmail(() => listPage(["a1"]));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.listMessageIds({ query: 'after:123 ("your application")' });

    const params = new URL(stub.calls[0].url).searchParams;
    expect(params.get("q")).toBe('after:123 ("your application")');
    expect(params.get("maxResults")).toBe("500");
    // Spam and trash stay out unless a caller asks.
    expect(params.get("includeSpamTrash")).toBeNull();
  });

  it("includes spam and trash only when asked", async () => {
    const stub = stubGmail(() => listPage(["a1"]));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.listMessageIds({ query: "q", includeSpamTrash: true });
    expect(new URL(stub.calls[0].url).searchParams.get("includeSpamTrash")).toBe("true");
  });

  it("resumes from a page token", async () => {
    const stub = stubGmail(() => listPage(["z1"]));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.listMessageIds({ query: "q", pageToken: "resume-here" });
    expect(new URL(stub.calls[0].url).searchParams.get("pageToken")).toBe("resume-here");
  });
});

describe("listMessageIds: the page cap", () => {
  it("stops at the cap AND reports that it did, with a cursor to continue", async () => {
    // THE CAP TEST. A cap that silently truncates is a correctness bug, not
    // a limit: without `capped` the caller cannot tell a complete scan from
    // a prefix of one, and would report "we found everything".
    const stub = stubGmail((_url, index) => listPage([`id-${index}`], `page-${index + 2}`));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const page = await client.listMessageIds({ query: "q", maxPages: 2 });

    expect(page.pagesFetched).toBe(2);
    expect(stub.calls).toHaveLength(2);
    expect(page.messageIds).toEqual(["id-0", "id-1"]);
    expect(page.capped).toBe(true);
    // The cursor is what turns "there are more" into something a caller can
    // act on, so it must be the NEXT page's token, not null and not stale.
    expect(page.nextPageToken).toBe("page-3");
  });

  it("does not report a cap when the walk finished on the last allowed page", async () => {
    // The boundary that a naive `pagesFetched >= maxPages` check gets wrong:
    // stopping exactly at the cap with nothing left is a COMPLETE scan.
    const stub = stubGmail((_url, index) =>
      index === 0 ? listPage(["a1"], "page-2") : listPage(["b1"]),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const page = await client.listMessageIds({ query: "q", maxPages: 2 });

    expect(stub.calls).toHaveLength(2);
    expect(page.capped).toBe(false);
    expect(page.nextPageToken).toBeNull();
  });

  it("the reported cursor actually resumes the walk", async () => {
    const stub = stubGmail((_url, index) => {
      if (index === 0) return listPage(["a1"], "page-2");
      return listPage(["b1"]);
    });
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const first = await client.listMessageIds({ query: "q", maxPages: 1 });
    expect(first.capped).toBe(true);

    const second = await client.listMessageIds({
      query: "q",
      pageToken: first.nextPageToken ?? undefined,
    });
    expect(second.messageIds).toEqual(["b1"]);
    expect(second.capped).toBe(false);
    expect(new URL(stub.calls[1].url).searchParams.get("pageToken")).toBe("page-2");
  });

  it("rejects a nonsensical page cap", async () => {
    stubGmail(() => listPage([]));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });
    await expect(client.listMessageIds({ query: "q", maxPages: 0 })).rejects.toThrow(RangeError);
  });
});

describe("backoff on 429 and 5xx", () => {
  it("retries a 429 and succeeds, waiting in between", async () => {
    const delays: number[] = [];
    const stub = stubGmail((_url, index) =>
      index === 0
        ? new Response("{}", { status: 429, headers: { "content-type": "application/json" } })
        : listPage(["a1"]),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep(delays),
      random: () => 0,
    });

    const page = await client.listMessageIds({ query: "q" });

    expect(page.messageIds).toEqual(["a1"]);
    expect(stub.calls).toHaveLength(2);
    expect(delays).toEqual([500]);
  });

  it("honours Retry-After in seconds", async () => {
    const delays: number[] = [];
    stubGmail((_url, index) =>
      index === 0
        ? new Response("{}", { status: 429, headers: { "retry-after": "3" } })
        : listPage(["a1"]),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep(delays),
      random: () => 0,
    });

    await client.listMessageIds({ query: "q" });
    expect(delays).toEqual([3000]);
  });

  it("clamps an absurd Retry-After instead of parking the scan", async () => {
    // An unclamped header is a remote party's ability to hold this process
    // for as long as it likes; a scan asleep for an hour inside a request is
    // indistinguishable from a hung one.
    const delays: number[] = [];
    stubGmail((_url, index) =>
      index === 0
        ? new Response("{}", { status: 503, headers: { "retry-after": "3600" } })
        : listPage(["a1"]),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep(delays),
      random: () => 0,
    });

    await client.listMessageIds({ query: "q" });
    expect(delays).toEqual([8000]);
  });

  it("backs off exponentially, capped, and then gives up as retryable", async () => {
    const delays: number[] = [];
    const stub = stubGmail(() => new Response("{}", { status: 500 }));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep(delays),
      random: () => 0,
      maxAttempts: 4,
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GmailApiError);
    expect((err as GmailApiError).status).toBe(500);
    expect((err as GmailApiError).retryable).toBe(true);
    // Four attempts means three waits: 500, 1000, 2000.
    expect(stub.calls).toHaveLength(4);
    expect(delays).toEqual([500, 1000, 2000]);
  });

  it("adds jitter from the injected source", async () => {
    // Jitter is what stops a mailbox's worth of rate-limited requests from
    // all retrying in the same instant.
    const delays: number[] = [];
    stubGmail((_url, index) =>
      index === 0 ? new Response("{}", { status: 500 }) : listPage(["a1"]),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep(delays),
      random: () => 0.8,
    });

    await client.listMessageIds({ query: "q" });
    expect(delays).toEqual([500 + Math.floor(0.8 * 125)]);
  });

  it("does not retry a 4xx that is not 429 or 401", async () => {
    const delays: number[] = [];
    const stub = stubGmail(() => hostileErrorBody(400, "INVALID_ARGUMENT"));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep(delays),
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GmailApiError);
    expect((err as GmailApiError).status).toBe(400);
    expect((err as GmailApiError).retryable).toBe(false);
    expect((err as GmailApiError).googleStatus).toBe("INVALID_ARGUMENT");
    expect(stub.calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("retries a transport failure and then reports it as transient", async () => {
    const delays: number[] = [];
    vi.stubGlobal("fetch", async () => {
      throw Object.assign(new Error("socket hang up ya29.GMAIL-TOKEN-ALPHA-VALUE"), {
        name: "TypeError",
      });
    });
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep(delays),
      random: () => 0,
      maxAttempts: 3,
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GmailTransportError);
    expect((err as GmailTransportError).retryable).toBe(true);
    expect(delays).toEqual([500, 1000]);
    // The cause's message is not interpolated -- only its name.
    expect((err as Error).message).toContain("TypeError");
    expect((err as Error).message).not.toContain(TOKEN_A);
  });
});

describe("the amended 401 rule", () => {
  it("forces ONE refresh with the exact rejected token and retries once", async () => {
    const authorizer = recordingAuthorizer([TOKEN_A, TOKEN_B]);
    const stub = stubGmail((_url, index) =>
      index === 0 ? hostileErrorBody(401, "UNAUTHENTICATED") : listPage(["a1"]),
    );
    const client = createGmailClient({
      authorizer,
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const page = await client.listMessageIds({ query: "q" });

    expect(page.messageIds).toEqual(["a1"]);
    expect(stub.calls).toHaveLength(2);
    // The forced call named the EXACT token Gmail rejected -- that value is
    // what lets getGoogleAccessToken tell "a refresh already happened since
    // mine was issued" from "mine is current and dead" (ticket 881ceef).
    expect(authorizer.forcedCalls()).toEqual([TOKEN_A]);
    // And the retry actually used the new token, not the dead one.
    expect(stub.calls[0].authorization).toBe(`Bearer ${TOKEN_A}`);
    expect(stub.calls[1].authorization).toBe(`Bearer ${TOKEN_B}`);
  });

  it("a persistent 401 produces AT MOST ONE token exchange per operation", async () => {
    // THE BOUND. 881ceef's review ruled the library bounds its own exchanges
    // and that a consumer forcing on every 401 forever is a consumer bug, so
    // the consumer is where this is tested.
    const authorizer = recordingAuthorizer([TOKEN_A, TOKEN_B]);
    const stub = stubGmail(() => hostileErrorBody(401, "UNAUTHENTICATED"));
    const client = createGmailClient({
      authorizer,
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);

    expect(authorizer.forcedCalls()).toEqual([TOKEN_A]);
    expect(authorizer.forcedCalls()).toHaveLength(1);
    // Two requests only: the original and its single retry. No third.
    expect(stub.calls).toHaveLength(2);
    expect(err).toBeInstanceOf(GmailApiError);
  });

  it("a second 401 is a GENERIC failure, never a re-consent prompt", async () => {
    // The ticket body's original wording would have reported re-consent on a
    // bare 401. A 401 is not proof of revocation -- only `invalid_grant`
    // from the token exchange is -- and telling a user to reconnect their
    // mailbox for an expired cached token or a Google blip sends them
    // through consent for nothing.
    const authorizer = recordingAuthorizer([TOKEN_A, TOKEN_B]);
    stubGmail(() => hostileErrorBody(401, "UNAUTHENTICATED"));
    const client = createGmailClient({
      authorizer,
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GmailApiError);
    expect(err).not.toBeInstanceOf(GoogleReauthRequiredError);
    expect((err as GmailApiError).status).toBe(401);
    expect((err as GmailApiError).retryable).toBe(false);
    expect((err as { requiresReauth?: boolean }).requiresReauth).toBeUndefined();
  });

  it("surfaces GoogleReauthRequiredError when the exchange says invalid_grant", async () => {
    // THAT is the re-consent signal, and the only one.
    const authorizer = recordingAuthorizer([TOKEN_A], () => {
      throw new GoogleReauthRequiredError(
        "invalid_grant",
        "Google rejected the stored refresh token.",
      );
    });
    stubGmail(() => hostileErrorBody(401, "UNAUTHENTICATED"));
    const client = createGmailClient({
      authorizer,
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GoogleReauthRequiredError);
    expect((err as GoogleReauthRequiredError).requiresReauth).toBe(true);
    expect((err as GoogleReauthRequiredError).reason).toBe("invalid_grant");
  });

  it("the latch spans a whole paginated operation, not one request", async () => {
    // A forty-page scan whose every page 401s must not become forty
    // exchanges. Page 1 succeeds, page 2 401s and spends the one force, page
    // 3 401s again and fails generically -- one force for the operation.
    const authorizer = recordingAuthorizer([TOKEN_A, TOKEN_B]);
    const stub = stubGmail((_url, index) => {
      if (index === 0) return listPage(["a1"], "page-2");
      if (index === 1) return hostileErrorBody(401, "UNAUTHENTICATED");
      return hostileErrorBody(401, "UNAUTHENTICATED");
    });
    const client = createGmailClient({
      authorizer,
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);

    expect(authorizer.forcedCalls()).toEqual([TOKEN_A]);
    expect(stub.calls).toHaveLength(3);
    expect(err).toBeInstanceOf(GmailApiError);
    expect((err as GmailApiError).status).toBe(401);
  });

  it("gives each new operation its own single force", async () => {
    // The latch is per operation, so a later call is not permanently barred
    // from recovering -- a revocation that is fixed by re-consent must let
    // the next scan refresh again.
    const authorizer = recordingAuthorizer([TOKEN_A, TOKEN_B, TOKEN_B, TOKEN_A]);
    stubGmail((_url, index) =>
      index % 2 === 0 ? hostileErrorBody(401, "UNAUTHENTICATED") : listPage(["a1"]),
    );
    const client = createGmailClient({
      authorizer,
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.listMessageIds({ query: "q" });
    await client.listMessageIds({ query: "q" });

    expect(authorizer.forcedCalls()).toHaveLength(2);
  });

  it("reads the stored token once for a whole multi-page walk", async () => {
    // Not a correctness requirement, but the reason the token is cached on
    // the operation: a forty-page scan should not re-read the grant forty
    // times.
    const authorizer = recordingAuthorizer([TOKEN_A]);
    stubGmail((_url, index) =>
      index < 2 ? listPage([`id-${index}`], `page-${index + 2}`) : listPage(["last"]),
    );
    const client = createGmailClient({
      authorizer,
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.listMessageIds({ query: "q" });
    expect(authorizer.calls).toEqual([undefined]);
  });
});

describe("getMessage", () => {
  it("asks for format=full and reduces the message", async () => {
    const stub = stubGmail(() => messageResponse("m1"));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const message = await client.getMessage("m1");

    expect(message.id).toBe("m1");
    expect(message.sender).toBe(SECRET_SENDER);
    expect(message.subject).toBe(SECRET_SUBJECT);
    expect(message.bodyText).toBe(SECRET_BODY);

    const url = new URL(stub.calls[0].url);
    expect(url.pathname).toBe("/gmail/v1/users/me/messages/m1");
    expect(url.searchParams.get("format")).toBe("full");
  });

  it("escapes the message id into the path", async () => {
    const stub = stubGmail(() => messageResponse("weird/id"));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.getMessage("weird/id").catch(() => undefined);
    expect(stub.calls[0].url).toContain("/users/me/messages/weird%2Fid");
  });

  it("rejects an empty message id", async () => {
    stubGmail(() => messageResponse());
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });
    await expect(client.getMessage("")).rejects.toThrow(RangeError);
  });
});

describe("read-only and no-network guarantees", () => {
  it("issues only GETs, only to Gmail's API host", async () => {
    const stub = stubGmail((_url, index) =>
      index === 0 ? listPage(["m1"], undefined) : messageResponse("m1"),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.listMessageIds({ query: "q" });
    await client.getMessage("m1");

    expect(stub.calls).toHaveLength(2);
    for (const call of stub.calls) {
      expect(call.method).toBe("GET");
      expect(call.url.startsWith(GMAIL_LIST_URL)).toBe(true);
    }
    expect(stub.otherCalls).toEqual([]);
  });

  it("never requests an attachment", async () => {
    const stub = stubGmail(() => messageResponse("m1"));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.getMessage("m1");
    for (const call of stub.calls) {
      expect(call.url).not.toContain("/attachments");
    }
  });
});

describe("pacing", () => {
  it("spaces requests by the minimum interval, using real timers", async () => {
    // The one test that drives the DEFAULT sleep -- production's
    // setTimeout-based one -- rather than the injected recorder, through
    // vitest's fake clock. It is what proves the pacing path works with the
    // sleep the app actually ships with.
    const stub = stubGmail((_url, index) =>
      index < 2 ? listPage([`id-${index}`], `page-${index + 2}`) : listPage(["last"]),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 50,
    });

    const pending = client.listMessageIds({ query: "q" });

    // The first request goes immediately; the second is parked on the clock.
    await vi.advanceTimersByTimeAsync(0);
    expect(stub.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(stub.calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(50);
    const page = await pending;
    expect(stub.calls).toHaveLength(3);
    expect(page.messageIds).toEqual(["id-0", "id-1", "last"]);
  });

  it("does not pace at all when the interval is zero", async () => {
    const stub = stubGmail((_url, index) =>
      index < 2 ? listPage([`id-${index}`], `page-${index + 2}`) : listPage(["last"]),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
    });

    await client.listMessageIds({ query: "q" });
    expect(stub.calls).toHaveLength(3);
  });
});

describe("no mailbox content or token in any log or error", () => {
  it("prints nothing at all on a successful list-and-fetch", async () => {
    const captured = captureConsole();
    stubGmail((_url, index) => (index === 0 ? listPage(["m1"]) : messageResponse("m1")));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    await client.listMessageIds({ query: "q" });
    await client.getMessage("m1");

    // This module logs nothing, ever. The cheapest way to keep a mailbox out
    // of a log is to write no log line from the code that holds one.
    expect(captured.calls).toEqual([]);
  });

  it("keeps content and tokens out of a 5xx failure", async () => {
    const captured = captureConsole();
    stubGmail(() => hostileErrorBody(503, "UNAVAILABLE"));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
      maxAttempts: 1,
    });

    const err = await client.getMessage("m1").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GmailApiError);
    // The whitelisted symbol IS allowed through -- it is the diagnosis.
    expect((err as Error).message).toContain("UNAVAILABLE");
    expect((err as Error).message).toContain("503");
    expectNoContentAnywhere(err, captured, ALL_SECRETS);
  });

  it("keeps content and tokens out of a persistent 401", async () => {
    const captured = captureConsole();
    stubGmail(() => hostileErrorBody(401, "UNAUTHENTICATED"));
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A, TOKEN_B]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);
    expectNoContentAnywhere(err, captured, ALL_SECRETS);
  });

  it("keeps the token out of a transport failure whose cause quotes it", async () => {
    const captured = captureConsole();
    vi.stubGlobal("fetch", async () => {
      throw Object.assign(new Error(`connect ECONNREFUSED using ${TOKEN_A}`), {
        name: "TypeError",
      });
    });
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
      maxAttempts: 1,
    });

    const err = await client.getMessage("m1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GmailTransportError);
    expectNoContentAnywhere(err, captured, ALL_SECRETS);
  });

  it("ignores a non-whitelisted `status` rather than echoing it", async () => {
    // The whitelist is the structural guarantee: a server that puts content
    // where the symbol belongs gets it dropped, not scrubbed-and-hoped.
    const captured = captureConsole();
    stubGmail(
      () =>
        new Response(
          JSON.stringify({ error: { code: 500, status: `LEAK ${SECRET_SUBJECT}`, message: "x" } }),
          { status: 500 },
        ),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
      maxAttempts: 1,
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);
    expect((err as GmailApiError).googleStatus).toBeNull();
    expectNoContentAnywhere(err, captured, ALL_SECRETS);
  });

  it("keeps content out of a malformed-JSON failure", async () => {
    const captured = captureConsole();
    stubGmail(
      () =>
        new Response(`{"messages": [ ${SECRET_SUBJECT}`, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = createGmailClient({
      authorizer: recordingAuthorizer([TOKEN_A]),
      minRequestIntervalMs: 0,
      sleep: recordingSleep([]),
      maxAttempts: 1,
    });

    const err = await client.listMessageIds({ query: "q" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GmailApiError);
    expectNoContentAnywhere(err, captured, ALL_SECRETS);
  });
});
