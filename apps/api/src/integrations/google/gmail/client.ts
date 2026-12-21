import { getGoogleAccessToken } from "../access-token.js";
import type { GoogleOAuthConfig } from "../config.js";
import { GoogleReauthRequiredError } from "../oauth.js";
import { type GmailMessage, parseGmailMessage } from "./message.js";

/**
 * The Gmail read client: `users.messages.list` and `users.messages.get`,
 * hand-rolled over `fetch`.
 *
 * NO `googleapis`, NO `google-auth-library`, and nothing else from Google's
 * SDK -- for the same reasons oauth.ts gives at length. The whole of this
 * module's use of Gmail is two documented GET endpoints; the SDK would drag
 * in a transitive tree to wrap them and would bring auth discovery
 * (Application Default Credentials, GCP metadata servers) that is actively
 * undesirable in a container that must only ever use the one OAuth client it
 * was configured with.
 *
 * `gmail.readonly` is the only scope this needs and it is already granted at
 * sign-in (GOOGLE_OAUTH_SCOPES in ../config.ts). Nothing here changes that
 * list: adding a scope re-prompts every existing user for consent.
 *
 * READ-ONLY, STRUCTURALLY. The only two paths constructed here are
 * `/users/me/messages` and `/users/me/messages/{id}`, both with GET, and no
 * function in this file takes a method. There is no code path that can
 * modify a mailbox.
 *
 * NOTHING IN THIS MODULE LOGS. Not a console call, not a logger -- see
 * `describeGmailFailure` for what error messages are allowed to contain and
 * why the obvious diagnostic field is deliberately not one of them. This
 * reads a real person's mail; the safest amount of it to put on an operator's
 * terminal is none.
 */

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1";

/** How long to wait on one Gmail request before giving up. Longer than
 * oauth.ts's 10s: a messages.list page of 500 ids is a bigger response than
 * a token exchange, and a scan that gives up early costs a whole page. */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Minimum gap between Gmail requests from one client, in milliseconds.
 *
 * Gmail's per-user quota is 250 quota units per second, and both
 * messages.list and messages.get cost 5 units, so the ceiling is about 50
 * requests per second for one mailbox. 50ms (20/s) sits at 40% of that,
 * which leaves room for a second process -- the status-tracking sync and an
 * import running at once for the same user, which is an expected
 * configuration, not a hypothetical one.
 *
 * This is per CLIENT INSTANCE, which is per operation caller, not global.
 * Two users' scans do not pace each other, and should not: the quota being
 * protected is per-user.
 */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 50;

/** Attempts per request before a transient failure (429, 5xx, network) is
 * given up on. 4 attempts with the backoff below spans about 7 seconds,
 * which covers a rate-limit blip without parking a scan for a minute. */
const DEFAULT_MAX_ATTEMPTS = 4;

/** First backoff step; doubles per attempt, capped by MAX_BACKOFF_MS. */
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8_000;

/** Gmail's own ceiling on `maxResults` for messages.list. Asking for more is
 * not an error -- Gmail silently returns 500 -- so asking for exactly this
 * is the way to get the fewest pages for a scan. */
export const GMAIL_MAX_PAGE_SIZE = 500;

/**
 * Default ceiling on pages walked in one listMessageIds call.
 *
 * 20 pages x 500 ids = 10,000 candidate messages. At roughly $0.0024 per
 * classified email that is a $24 ceiling on one scan, which is deliberately
 * set where it is: high enough that no realistic 90-day window for a real
 * job search reaches it, low enough that a filter regression cannot quietly
 * bill tens of dollars. Reaching it is REPORTED, never silent -- see
 * GmailMessageIdPage.capped.
 */
export const DEFAULT_MAX_PAGES = 20;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Base for every failure this client raises. */
export class GmailError extends Error {
  /** Whether another attempt later could plausibly succeed. */
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "GmailError";
    this.retryable = retryable;
  }
}

/** Gmail answered, and the answer was an error status. */
export class GmailApiError extends GmailError {
  readonly status: number;
  /** Google's canonical status symbol, when the body carried a recognised
   * one. See describeGmailFailure for why only a whitelisted symbol and
   * never the accompanying free text. */
  readonly googleStatus: string | null;

  constructor(status: number, googleStatus: string | null, retryable: boolean, message: string) {
    super(message, retryable);
    this.name = "GmailApiError";
    this.status = status;
    this.googleStatus = googleStatus;
  }
}

/** Gmail could not be reached at all: DNS, socket, or the request timeout. */
export class GmailTransportError extends GmailError {
  constructor(message: string) {
    super(message, true);
    this.name = "GmailTransportError";
  }
}

/**
 * Google's canonical error statuses (google.rpc.Code), as a whitelist.
 *
 * A WHITELIST AND NOT A PASS-THROUGH, which is the entire privacy design of
 * this module's error messages. Google's error envelope is
 * `{ error: { code, status, message, errors: [...] } }`, and `message` is
 * SERVER-CHOSEN FREE TEXT. oauth.ts's own comment names that exact shape as
 * the one field a credential could ride home in, and f044794 was a real leak
 * of precisely that kind. Here the same field would additionally be the one
 * place a mailbox's contents could appear in an exception.
 *
 * So the free text is never read. An error message from this module is built
 * from the HTTP status plus, at most, one symbol matched against this fixed
 * list -- which structurally cannot carry a token, a subject or a body,
 * rather than being scrubbed in the hope that it does not.
 *
 * The cost is honest and worth stating: a Gmail failure here is less
 * diagnosable than one with Google's sentence attached. The status code plus
 * the symbol identifies every failure mode this client classifies, and the
 * remainder is not worth the shape of leak it invites.
 */
const GOOGLE_CANONICAL_STATUSES: readonly string[] = [
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "UNAUTHENTICATED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
];

/**
 * Builds the message for a failed Gmail response, reading ONLY the status
 * code and a whitelisted status symbol. See GOOGLE_CANONICAL_STATUSES.
 *
 * `context` is caller-supplied and must itself be free of content -- the two
 * call sites pass "listing messages" and a message id.
 */
function describeGmailFailure(
  status: number,
  googleStatus: string | null,
  context: string,
): string {
  const symbol = googleStatus === null ? "" : ` (${googleStatus})`;
  return `Gmail answered HTTP ${status}${symbol} while ${context}.`;
}

/** Extracts `error.status` from a Gmail error body if, and only if, it is one
 * of Google's documented symbols. Anything else -- including a perfectly
 * informative sentence -- yields null. */
function readGoogleStatusSymbol(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return null;
    const error = (parsed as Record<string, unknown>).error;
    if (typeof error !== "object" || error === null) return null;
    const symbol = (error as Record<string, unknown>).status;
    if (typeof symbol === "string" && GOOGLE_CANONICAL_STATUSES.includes(symbol)) {
      return symbol;
    }
  } catch {
    // Not JSON (a proxy's HTML page, say). The status code stands alone.
  }
  return null;
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

/**
 * Something that can supply -- and RE-supply, after a rejection -- a bearer
 * token for one mailbox.
 *
 * An interface rather than a direct call to getGoogleAccessToken so that the
 * client depends on the capability and not on the database: the production
 * implementation below reads the user's stored grant, and a caller with a
 * token from somewhere else (a worker holding one for the duration of a job,
 * a future service-account path) can supply its own without this module
 * growing a second code path.
 */
export interface GmailAuthorizer {
  /**
   * A bearer token for this mailbox.
   *
   * `rejectedAccessToken` names the EXACT token value Gmail has just
   * rejected with a 401, and means "that one is dead, whatever its stored
   * expiry says". It is compared, never logged or transmitted -- see the
   * field of the same name on GoogleAccessTokenInput for why the value and
   * not a boolean.
   */
  accessToken(rejectedAccessToken?: string): Promise<string>;
}

/** The production authorizer: this user's stored Google grant. */
export function googleAccessTokenAuthorizer(input: {
  userId: string;
  config: GoogleOAuthConfig;
}): GmailAuthorizer {
  return {
    accessToken: (rejectedAccessToken?: string) =>
      getGoogleAccessToken({
        userId: input.userId,
        config: input.config,
        rejectedAccessToken,
      }),
  };
}

/**
 * THE PER-OPERATION 401 LATCH, and the place the "at most one token exchange
 * per Gmail operation" bound is actually enforced.
 *
 * One of these is created per public client call -- per listMessageIds, per
 * getMessage -- and shared by every HTTP request that call makes, pages
 * included. Its whole job is `forced`.
 *
 * THE RULE (ticket comment #2, which REPLACED the ticket body's original
 * "401 does not retry but surfaces as the re-consent error"):
 *
 *   first 401  -> one refresh with `rejectedAccessToken` set -> one retry
 *   that refresh throwing GoogleReauthRequiredError -> re-consent, surfaced
 *   a second 401 -> a generic failure, NOT a re-consent prompt
 *
 * Both halves of the original wording were wrong, and in opposite
 * directions. It would never have used `rejectedAccessToken` at all, so
 * 881ceef's entire mechanism -- built so a Gmail caller can recover from a
 * token revoked mid-lifetime -- would have gone unused. And it would have
 * reported re-consent on a bare 401, which is not evidence of revocation: an
 * expired cached token, a clock problem or a transient Google failure all
 * produce one. Only `invalid_grant` from the token exchange proves the grant
 * is gone, and only getGoogleAccessToken can see that.
 *
 * WHY THE LATCH IS PER OPERATION AND NOT PER REQUEST. 881ceef's review ruled
 * that the library correctly bounds its own exchanges per call and per
 * burst, and that a consumer forcing on every 401 forever is a CONSUMER bug.
 * A paginated scan is the shape where that bug would appear: forty pages,
 * each 401ing, each forcing, is forty exchanges against a rate-limited
 * endpoint from one user's scan. One latch for the whole operation makes
 * that unrepresentable rather than merely discouraged.
 */
interface OperationAuth {
  /** The token in use. Cached for the operation so a 40-page walk does not
   * re-read the stored grant forty times. */
  token: string | null;
  /** Set once this operation has spent its single forced refresh. */
  forced: boolean;
}

function newOperationAuth(): OperationAuth {
  return { token: null, forced: false };
}

// ---------------------------------------------------------------------------
// Pacing
// ---------------------------------------------------------------------------

/**
 * Paces requests to at most one per `intervalMs`.
 *
 * The slot is RESERVED SYNCHRONOUSLY, before the sleep, which is the whole
 * correctness content of this class and the same discipline as
 * access-token.ts's single-flight map: read `nextAt`, write it, and only
 * then await. Computing the wait, sleeping, and then advancing `nextAt`
 * would let two concurrent callers read the same slot, sleep the same
 * duration and fire together -- a limiter that paces one caller and not two,
 * which is the case it exists for.
 */
class MinIntervalLimiter {
  private nextAt = 0;

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async acquire(): Promise<void> {
    if (this.intervalMs <= 0) return;
    const now = this.now();
    const slot = Math.max(now, this.nextAt);
    this.nextAt = slot + this.intervalMs;
    const wait = slot - now;
    if (wait > 0) await this.sleep(wait);
  }
}

/** Real sleeping. Replaced in tests -- see test/gmail-client.test.ts on why
 * the injected seam exists alongside fake timers rather than instead of
 * them. */
function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * How long to wait before retrying a transient failure.
 *
 * `Retry-After` wins when Gmail sends one, because a server-stated delay is
 * better information than any local guess -- but it is CLAMPED to
 * MAX_BACKOFF_MS. An unclamped header is a remote party's ability to park
 * this process for as long as it likes (Gmail has been observed sending
 * minutes), and a scan that sleeps for four minutes inside a request is
 * indistinguishable from a hung one.
 *
 * Otherwise exponential from BASE_BACKOFF_MS, plus jitter. The jitter is
 * what stops a mailbox's worth of parallel requests, all rate-limited at the
 * same instant, from retrying in the same instant too -- and it is drawn
 * from an injected `random` so a test can make the schedule exact.
 */
function backoffMs(attempt: number, retryAfterMs: number | null, random: () => number): number {
  if (retryAfterMs !== null) return Math.min(retryAfterMs, MAX_BACKOFF_MS);
  const exponential = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
  return exponential + Math.floor(random() * (exponential / 4));
}

/** Parses `Retry-After`, which RFC 9110 §10.2.3 allows as either a count of
 * seconds or an HTTP date. Same shape as the per-source helpers in
 * src/sources/*.ts; not shared with them because those are private to each
 * adapter and this module must not depend on the search stack. */
function parseRetryAfter(header: string | null, now: () => number): number | null {
  if (header === null || header.trim() === "") return null;
  const seconds = Number(header);
  if (!Number.isNaN(seconds)) return Math.max(0, seconds * 1000);
  const asDate = Date.parse(header);
  if (!Number.isNaN(asDate)) return Math.max(0, asDate - now());
  return null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface ListMessageIdsInput {
  /** The Gmail search query. Build it with buildApplicationMailQuery. */
  query: string;
  /** Ids per page. Defaults to, and is capped at, GMAIL_MAX_PAGE_SIZE. */
  pageSize?: number;
  /** Page ceiling for this call. Defaults to the client's own. */
  maxPages?: number;
  /** Resume a previously capped walk from its `nextPageToken`. */
  pageToken?: string;
  /**
   * Include SPAM and TRASH. Off by default, which is Gmail's own default for
   * messages.list.
   *
   * Left off despite this ticket's "err toward including" instruction,
   * because that instruction is about the breadth of the FILTER, and spam is
   * a different axis: it is the one bucket where including more mail costs
   * classifier spend on messages Google has already judged to be forged or
   * malicious, and a phishing mail impersonating an ATS is both the most
   * likely thing in there to match this filter and the last thing that
   * should become a tracked application. Exposed as an option so a caller
   * that has a reason can widen it.
   */
  includeSpamTrash?: boolean;
}

export interface GmailMessageIdPage {
  /** Message ids, in the order Gmail returned them (newest first). */
  messageIds: string[];
  /** How many pages were actually fetched. */
  pagesFetched: number;
  /**
   * TRUE WHEN THE PAGE CAP STOPPED THE WALK WITH RESULTS STILL LEFT.
   *
   * This field is the difference between a limit and a correctness bug. A
   * caller that gets 10,000 ids and no `capped` cannot tell a complete scan
   * from a truncated one, and would report "we found everything" having
   * found a prefix. With it, the caller can say "there are more" -- and with
   * `nextPageToken` it can actually go and get them.
   */
  capped: boolean;
  /** Gmail's cursor for the next page, non-null exactly when `capped`.
   * Feed it back as `pageToken` to continue. */
  nextPageToken: string | null;
}

export interface GmailClient {
  /** Walks messages.list to completion, or to the page cap. */
  listMessageIds(input: ListMessageIdsInput): Promise<GmailMessageIdPage>;
  /** Fetches one message, reduced to the classifier's four fields. */
  getMessage(messageId: string): Promise<GmailMessage>;
}

export interface GmailClientOptions {
  authorizer: GmailAuthorizer;
  /** Minimum gap between requests. Defaults to
   * DEFAULT_MIN_REQUEST_INTERVAL_MS; 0 disables pacing. */
  minRequestIntervalMs?: number;
  /** Attempts per request before giving up on a transient failure. */
  maxAttempts?: number;
  /** Default page ceiling for listMessageIds. */
  maxPages?: number;
  /** Clock. Injected for the pacing and Retry-After arithmetic. */
  now?: () => number;
  /** Sleep. Injected so a test can assert the backoff SCHEDULE rather than
   * live through it. */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source. Injected so a test's schedule is exact. */
  random?: () => number;
}

export function createGmailClient(options: GmailClientOptions): GmailClient {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const random = options.random ?? Math.random;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const defaultMaxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const limiter = new MinIntervalLimiter(
    options.minRequestIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS,
    now,
    sleep,
  );

  /**
   * One Gmail GET, with pacing, transient backoff and the 401 rule.
   *
   * The loop is bounded twice over: `attempt` bounds transient retries, and
   * the 401 branch can run at most once because it is gated on
   * `auth.forced`. There is therefore no input -- including Gmail answering
   * 401 forever -- that makes this spin.
   */
  async function requestJson(
    path: string,
    params: URLSearchParams,
    auth: OperationAuth,
    context: string,
  ): Promise<unknown> {
    const url = `${GMAIL_API_BASE}${path}?${params.toString()}`;
    let attempt = 0;

    for (;;) {
      attempt += 1;
      await limiter.acquire();

      if (auth.token === null) {
        auth.token = await options.authorizer.accessToken();
      }
      const tokenUsed = auth.token;

      let response: Response;
      try {
        response = await fetch(url, {
          method: "GET",
          headers: {
            authorization: `Bearer ${tokenUsed}`,
            accept: "application/json",
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        // A DNS or socket error, or the request timeout. The cause's message
        // is a transport description, never our request -- but the request
        // carried a bearer token in a header, so the URL is named and the
        // cause is not interpolated.
        if (attempt < maxAttempts) {
          await sleep(backoffMs(attempt, null, random));
          continue;
        }
        throw new GmailTransportError(
          `Could not reach Gmail while ${context} after ${attempt} attempts: ${transportReason(err)}.`,
        );
      }

      if (response.ok) {
        try {
          return (await response.json()) as unknown;
        } catch {
          // Malformed JSON on a 200. Retried: in practice this is a
          // truncated response from an intermediary, which is transient.
          if (attempt < maxAttempts) {
            await sleep(backoffMs(attempt, null, random));
            continue;
          }
          throw new GmailApiError(
            response.status,
            null,
            true,
            `Gmail returned a response that was not valid JSON while ${context}.`,
          );
        }
      }

      // The body is read for its status SYMBOL only, never its free text.
      const body = await safeReadText(response);
      const googleStatus = readGoogleStatusSymbol(body);

      if (response.status === 401) {
        if (!auth.forced) {
          auth.forced = true;
          // THE ONE FORCED REFRESH. Throws GoogleReauthRequiredError when
          // Google says invalid_grant -- that, and nothing else here, is the
          // re-consent signal, and it propagates to the caller untouched.
          auth.token = await options.authorizer.accessToken(tokenUsed);
          continue;
        }
        // Second 401 in this operation: the freshly exchanged token was
        // rejected too, so the cause is not token age -- a missing scope, a
        // disabled mailbox. A generic failure, deliberately NOT a re-consent
        // prompt, because sending a user through consent cannot fix it.
        throw new GmailApiError(
          401,
          googleStatus,
          false,
          describeGmailFailure(401, googleStatus, `${context} (token refreshed once already)`),
        );
      }

      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < maxAttempts) {
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now);
        await sleep(backoffMs(attempt, retryAfterMs, random));
        continue;
      }

      throw new GmailApiError(
        response.status,
        googleStatus,
        retryable,
        describeGmailFailure(response.status, googleStatus, context),
      );
    }
  }

  return {
    async listMessageIds(input: ListMessageIdsInput): Promise<GmailMessageIdPage> {
      const maxPages = input.maxPages ?? defaultMaxPages;
      if (!Number.isInteger(maxPages) || maxPages < 1) {
        throw new RangeError(`maxPages must be a positive integer (got ${String(maxPages)}).`);
      }
      const pageSize = Math.min(input.pageSize ?? GMAIL_MAX_PAGE_SIZE, GMAIL_MAX_PAGE_SIZE);

      const auth = newOperationAuth();
      const messageIds: string[] = [];
      let pageToken: string | undefined = input.pageToken;
      let pagesFetched = 0;

      for (;;) {
        const params = new URLSearchParams({
          q: input.query,
          maxResults: String(pageSize),
        });
        if (input.includeSpamTrash === true) params.set("includeSpamTrash", "true");
        if (pageToken !== undefined && pageToken !== "") params.set("pageToken", pageToken);

        const body = await requestJson("/users/me/messages", params, auth, "listing messages");
        pagesFetched += 1;

        const record = (typeof body === "object" && body !== null ? body : {}) as Record<
          string,
          unknown
        >;
        if (Array.isArray(record.messages)) {
          for (const entry of record.messages) {
            const id = (entry as Record<string, unknown> | null)?.id;
            if (typeof id === "string" && id !== "") messageIds.push(id);
          }
        }

        const next = typeof record.nextPageToken === "string" ? record.nextPageToken : "";
        if (next === "") {
          // Walked to completion: Gmail has no more pages.
          return { messageIds, pagesFetched, capped: false, nextPageToken: null };
        }
        if (pagesFetched >= maxPages) {
          // THE CAP, REPORTED. Gmail still has results and this call is
          // stopping anyway, so both facts go back to the caller: `capped`
          // so it can say "there are more", and the cursor so it can
          // actually fetch them. Returning the ids alone here -- which is
          // what a plain `break` would do -- would make a truncated scan
          // indistinguishable from a complete one.
          return { messageIds, pagesFetched, capped: true, nextPageToken: next };
        }
        pageToken = next;
      }
    },

    async getMessage(messageId: string): Promise<GmailMessage> {
      if (messageId === "") {
        throw new RangeError("messageId must not be empty.");
      }
      const params = new URLSearchParams({ format: "full" });
      const body = await requestJson(
        `/users/me/messages/${encodeURIComponent(messageId)}`,
        params,
        newOperationAuth(),
        `fetching message ${messageId}`,
      );
      return parseGmailMessage(body);
    },
  };
}

/** Reads an error body without letting a read failure mask the status. */
async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/**
 * A transport failure's reason, reduced to its error NAME.
 *
 * The name ("TimeoutError", "TypeError", "AbortError") is what distinguishes
 * the failure modes worth distinguishing, and unlike the message it cannot
 * have been composed by anything but Node. Undici's messages are themselves
 * harmless, but this request carries a bearer token in a header and the
 * principle holds: build the message from values this process chose.
 */
function transportReason(err: unknown): string {
  if (err instanceof Error && err.name !== "") return err.name;
  return "unknown transport failure";
}

/** Re-exported so a caller can test one `catch` against "the user must
 * reconnect Gmail" without importing from two modules. */
export { GoogleReauthRequiredError };
