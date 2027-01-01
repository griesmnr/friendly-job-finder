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
// NOTHING HERE DECIDES WHO MAY SEE ANYTHING. Every function takes a `userId`
// that the caller must have obtained from `requireSession`, never from the
// request's own query string or body. The worker re-checks it against its
// registry, so the two checks are independent -- but the one that matters is
// the session, and it happens before anything in this file is called.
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
