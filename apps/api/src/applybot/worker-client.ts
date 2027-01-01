// --------------------------------------------------------------------------
// THE API'S SIDE OF THE WORKER CONTROL SURFACE (ticket f2c6c46, step 2).
//
// Read ./worker-control.ts's header first -- it carries the whole argument
// for why the transport is shaped this way, including the two alternatives
// that were rejected. This file is only the client half: it knows where the
// worker's loopback surface is, it presents the shared secret, and it hands
// the API routes either an answer or an honest "I could not reach it".
//
// THE ENVIRONMENT READING IS SHARED, and lives here rather than being
// duplicated: `heldSessionControlListenConfig` is what the WORKER uses to
// decide whether to open its surface at all, and `heldSessionControlConfig`
// is the same two variables expressed as the URL this file fetches. One
// source, so the two processes cannot disagree about where the port is.
//
// NOTHING HERE DECIDES WHO MAY SEE OR DO ANYTHING. Every function takes a
// `userId` that the caller must have obtained from `requireSession`, never
// from the request's own query string or body.
//
// **AND THERE IS NO SECOND CHECK BEHIND IT -- corrected here by ticket
// 35b79cd, which found this header still carrying a claim step 2's review
// had already corrected in ./worker-control.ts.** What stood here was "The
// worker re-checks it against its registry, so the two checks are
// independent -- but the one that matters is the session". The worker checks
// that the id it is given OWNS a held session; it cannot check that the id
// IS the caller, because it has no session table. So a caller that passed a
// client-supplied id would leak another user's frames -- and, since this
// ticket, could press Submit on another user's application -- and nothing
// downstream would stop it. The session check is not the one that matters
// most; it is the only one there is.
// --------------------------------------------------------------------------

/** What the worker answers about the session it is holding for one user. */
export interface HeldSessionSnapshot {
  jobId: string;
  applicationId: string;
  /** Epoch millis. */
  heldAt: number;
  /** Epoch millis -- when the TTL will close the page if nothing else does. */
  expiresAt: number;
  /** The employer's page, as the held browser currently has it open. */
  url: string;
  title: string;
}

/**
 * Where the worker's control surface is, and the secret for it.
 *
 * BOTH PROCESSES READ THE SAME TWO ENVIRONMENT VARIABLES, and the token
 * being absent is how this feature is OFF. That is deliberate: a default
 * token would be a credential in the source tree, and a generated one could
 * not be shared between two processes that start independently. So an
 * unconfigured deployment has no port open on the worker and a dashboard
 * that says, truthfully, that it cannot see the page.
 *
 * Read per call rather than at module load, because `loadDotenvIntoProcessEnv`
 * runs inside the worker's own `main()` and tests set these around a single
 * assertion -- a module-level capture would freeze whichever value happened
 * to exist at import time.
 */
export function heldSessionControlListenConfig(): {
  token: string;
  host: string;
  port: number;
} | null {
  const token = process.env.APPLYBOT_WORKER_CONTROL_TOKEN;
  if (token === undefined || token === "") {
    return null;
  }
  const host = process.env.APPLYBOT_WORKER_CONTROL_HOST ?? "127.0.0.1";
  const rawPort = process.env.APPLYBOT_WORKER_CONTROL_PORT;
  const port = rawPort === undefined || rawPort === "" ? DEFAULT_CONTROL_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    // Loud, at startup, rather than a worker that silently listens on a port
    // the API will never ask -- which would look exactly like "the worker is
    // not running" forever.
    throw new Error(
      `APPLYBOT_WORKER_CONTROL_PORT must be a whole number between 0 and 65535; got ${String(rawPort)}`,
    );
  }
  return { token, host, port };
}

/** The same configuration, as the URL the API's client fetches. */
export function heldSessionControlConfig(): { baseUrl: string; token: string } | null {
  const listen = heldSessionControlListenConfig();
  if (listen === null) {
    return null;
  }
  return { baseUrl: `http://${listen.host}:${listen.port}`, token: listen.token };
}

/**
 * The port the worker's control surface listens on when nothing says
 * otherwise. Loopback-only, so the only thing it can collide with is another
 * listener inside this same container.
 */
export const DEFAULT_CONTROL_PORT = 7391;

/**
 * How long the API waits for the worker to answer "what are you holding".
 *
 * SHORT ON PURPOSE. The dashboard asks this question on a poll, and a worker
 * that is down must produce "ApplyBot is not running" promptly rather than
 * making every dashboard request hang -- the registry lookup it performs is
 * an in-memory `Array.find`, so anything slower than this is a worker that is
 * not answering rather than one that is thinking.
 */
const PRESENCE_TIMEOUT_MS = 2000;

/** Either the worker's answer, or the fact that it could not be asked. */
export type HeldSessionLookup =
  | { reachable: true; held: HeldSessionSnapshot | null }
  /**
   * The worker is not configured for this, is not running, or did not
   * answer. These are deliberately ONE case to the caller: from the
   * dashboard's point of view they are the same sentence, and a user reading
   * "ApplyBot isn't running" does not care which of the three it was.
   */
  | { reachable: false; held: null };

export async function lookupHeldSession(userId: string): Promise<HeldSessionLookup> {
  const config = heldSessionControlConfig();
  if (config === null) {
    return { reachable: false, held: null };
  }
  try {
    const response = await fetch(
      `${config.baseUrl}/held-session?userId=${encodeURIComponent(userId)}`,
      {
        headers: { authorization: `Bearer ${config.token}` },
        signal: AbortSignal.timeout(PRESENCE_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      return { reachable: false, held: null };
    }
    const body = (await response.json()) as { held: HeldSessionSnapshot | null };
    return { reachable: true, held: body.held ?? null };
  } catch {
    // ECONNREFUSED (no worker), a timeout, or a body that is not JSON. All
    // three mean the same thing to the person looking at the dashboard.
    return { reachable: false, held: null };
  }
}

/**
 * How long the API waits for the worker to press Submit and come back with
 * what the employer said (ticket 35b79cd).
 *
 * LONG, AND NOT A POLL. The worker's answer arrives only once §5.4's
 * observation has finished: the submit step's own bound
 * (`SUBMIT_OBSERVATION_TIMEOUT_MS`, 20s) plus the post-click page read
 * (`POST_CLICK_LOAD_TIMEOUT_MS`, 2s), on top of whatever the click itself
 * took. 45 seconds is comfortably past that and comfortably inside the API
 * server's own 5-minute `requestTimeout`.
 *
 * AND A TIMEOUT HERE CANCELS NOTHING. `AbortSignal.timeout` closes this
 * process's connection; the press is already past the submit boundary in
 * the worker and runs to its verdict regardless, writing the row itself.
 * So a timeout means "she will have to read the row", never "it did not
 * happen" -- which is why the caller reports it as unreachable rather than
 * as a refusal.
 */
const SUBMIT_TIMEOUT_MS = 45_000;

/**
 * Either what her press did, or the fact that the worker could not be asked.
 *
 * `outcome: null` with `reachable: true` is the third thing: the worker
 * answered, and its answer is that it is holding nothing for this user any
 * more -- the TTL ran out while she was reaching for the button.
 */
export type HeldSessionSubmitLookup =
  | { reachable: true; outcome: HeldSessionSubmitOutcome | null }
  /** No worker, no answer, or an answer this process could not read. */
  | { reachable: false };

/**
 * What the worker answers about a press. MIRRORS
 * `HeldPageSubmitOutcome` in ./held-sessions.ts, which is the definition;
 * this is the wire shape, validated on arrival rather than trusted, because
 * the two processes are deployed and restarted independently.
 */
export type HeldSessionSubmitOutcome =
  | { kind: "submitted" }
  | { kind: "unresolved"; reason: string }
  | { kind: "refused"; reason: string }
  | { kind: "already-pressed" };

const SUBMIT_OUTCOME_KINDS = ["submitted", "unresolved", "refused", "already-pressed"] as const;

/**
 * PRESSES SUBMIT ON THE PAGE THE WORKER IS HOLDING FOR THIS USER (ticket
 * 35b79cd, step 3).
 *
 * `userId` must have come from `requireSession`, never from the request's
 * own query string or body -- see this module's header, and
 * ../applybot/worker-control.ts's for why that is the ONE authorisation for
 * identity and not one of two.
 */
export async function submitHeldSession(userId: string): Promise<HeldSessionSubmitLookup> {
  const config = heldSessionControlConfig();
  if (config === null) {
    return { reachable: false };
  }
  let response: Response;
  try {
    response = await fetch(
      `${config.baseUrl}/held-session/submit?userId=${encodeURIComponent(userId)}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}` },
        signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
      },
    );
  } catch {
    return { reachable: false };
  }
  if (response.status === 404) {
    // Nothing is held for this user any more. Distinct from unreachable:
    // the worker answered, and its answer is that the page is gone.
    return { reachable: true, outcome: null };
  }
  if (!response.ok) {
    return { reachable: false };
  }
  try {
    const body = (await response.json()) as { kind?: unknown; reason?: unknown };
    const kind = SUBMIT_OUTCOME_KINDS.find((candidate) => candidate === body.kind);
    if (kind === undefined) {
      // A body this process cannot read is NOT reported as a refusal: the
      // press may well have happened. Same direction as every other
      // unknown past the boundary -- never claim nothing was sent.
      return { reachable: false };
    }
    if (kind === "submitted" || kind === "already-pressed") {
      return { reachable: true, outcome: { kind } };
    }
    return {
      reachable: true,
      outcome: { kind, reason: typeof body.reason === "string" ? body.reason : "" },
    };
  } catch {
    return { reachable: false };
  }
}

/**
 * Opens the worker's screencast stream for this user. The response body is a
 * live `text/event-stream` and is handed back UNREAD, for the route to pipe
 * straight to the browser: reading it here would buffer her frames in this
 * process for no reason and break the back-pressure chain that
 * `HeldPageReader.screencast` depends on.
 *
 * `signal` must be aborted when the viewer goes away -- that abort is what
 * closes this connection, which is what the worker sees as "she looked away",
 * which is what stops the screencast.
 *
 * NO TIMEOUT. An event stream has no natural length; it ends when the session
 * is released or the viewer leaves, both of which are handled.
 */
export async function openHeldSessionScreencast(
  userId: string,
  signal: AbortSignal,
): Promise<{ ok: true; body: ReadableStream<Uint8Array> } | { ok: false; status: number }> {
  const config = heldSessionControlConfig();
  if (config === null) {
    return { ok: false, status: 503 };
  }
  let response: Response;
  try {
    response = await fetch(
      `${config.baseUrl}/held-session/screencast?userId=${encodeURIComponent(userId)}`,
      {
        headers: { authorization: `Bearer ${config.token}`, accept: "text/event-stream" },
        signal,
      },
    );
  } catch {
    return { ok: false, status: 503 };
  }
  if (!response.ok || response.body === null) {
    // A 404 here is "nothing is held for you" and is passed through as such;
    // anything else the worker says is its own business and becomes a 503.
    return { ok: false, status: response.status === 404 ? 404 : 503 };
  }
  return { ok: true, body: response.body };
}
