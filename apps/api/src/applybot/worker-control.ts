import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  HeldPageScreencast,
  HeldPageSubmitOutcome,
  HeldSession,
  HeldSessionRegistry,
} from "./held-sessions.js";

// --------------------------------------------------------------------------
// THE WAY OUT OF THE WORKER PROCESS (ticket f2c6c46, step 2 of the four
// Nicole approved on 2027-01-01, epic 389767f).
//
// THE PROBLEM THIS FILE EXISTS FOR, named by step 1's review and quoted in
// ../applybot/worker.ts: **nothing outside the worker process can reach a
// held session.** The registry lives here; the API server is a different
// process (see worker.ts's header for why, and why that is not negotiable).
// So there was no path at all from "Nicole opens her dashboard" to "frames
// from the page ApplyBot is holding open for her".
//
// WHAT THE FRAMES CONTAIN, because the shape of this file is an argument
// about that and nothing else: her legal name, her address, her phone
// number, her answers to an employer's questions, rendered on that
// employer's own page. It is the most sensitive single artefact this product
// produces. So it gets the SAME authorisation as every other read of her
// data -- her session cookie, checked by the API -- and not a new one.
//
// THE THREE CANDIDATES, AND WHY THIS ONE.
//
//   1. EXPOSE CHROMIUM'S CDP ENDPOINT to the API (or the browser) directly.
//      REJECTED, and not narrowly. A CDP connection is whole-browser
//      control: `Input.dispatchMouseEvent`, `Runtime.evaluate`,
//      `Network.getAllCookies`, `Page.navigate`. It has no concept of a
//      user, so it cannot be scoped to one; it would hand step 3's
//      capability over by accident rather than by a reviewed widening; and
//      it would undo the single most deliberate decision in step 1, which
//      was to expose the page through five read methods instead of a `Page`.
//
//   2. THE WORKER PUSHES FRAMES to something the API already serves.
//      REJECTED on three counts. It inverts the direction of trust -- the
//      worker would need a credential to WRITE into the API, which is a
//      bigger thing to get wrong than a credential to read from the worker.
//      It makes the API buffer frames for a viewer who may never arrive.
//      And decisively, it throws away back-pressure: with a pull, the ack
//      that Chromium waits for is withheld until the frame has actually
//      reached the viewer's socket, so a slow reader slows the camera. With
//      a push, a slow reader fills memory. (Measured -- see
//      `HeldPageReader.screencast`: with acks withheld, a page repainting 60
//      times a second produced three frames and then stopped.)
//
//   3. A LOOPBACK HTTP SURFACE ON THE WORKER THAT THE API PROXIES. Chosen.
//      Authorisation stays in the one process that has the session table.
//      The API answers "who is asking" and the worker answers "what am I
//      holding, and for whom" -- which is the only question it can answer,
//      since the registry is the single source of truth for a liveness that
//      deliberately has no durable marker anywhere (step 1's argument: a
//      durable `held` on a row whose liveness dies with this process would
//      lie after a SIGKILL).
//
// AND THE TOKEN IS NOT THE AUTHORISATION -- the ticket says an
// unauthenticated port on the worker is not authorisation, and it is right,
// so this is explicit about what each layer does:
//
//   * **`requireSession` + `user.id` in the API is the SINGLE authorisation
//     for IDENTITY.** It is the only thing that decides whether a given
//     human may see a given page, and there is no second opinion on that
//     question anywhere.
//   * Binding 127.0.0.1 keeps the surface off the network. The DEFAULT is
//     pinned by a test that reads the address back off the listening socket
//     (`boundAddress`) and by one that cannot reach it over this container's
//     own eth0 -- `APPLYBOT_WORKER_CONTROL_HOST` can still widen it on
//     purpose, which is configuration, not a silent edit.
//   * The bearer token stops any OTHER process on the same host from reading
//     frames without going through the route that checks the session -- and
//     stops the API's own outbound-fetch machinery from being talked into it
//     by an SSRF-shaped bug, since a URL alone is not enough. It also means
//     a same-host BROWSER cannot be used as a confused deputy: an
//     `Authorization` header makes any cross-origin request non-simple, so
//     it is preceded by an OPTIONS preflight, which this surface answers
//     405 with no CORS headers at all.
//
// **WHAT THIS IS NOT, corrected by this ticket's review: it is NOT two
// independent checks on identity.** `heldSessionFor` checks that the
// presented user id OWNS a held session -- never that the presented id IS
// the caller, which this process has no way to know. So a route that passed
// a client-supplied id instead of `request.authUser.id` would leak frames
// and nothing here would stop it, which is exactly what mutants M2 and M3
// demonstrated: single-fault leaks, killed by tests in the API, not by a
// second check down here. The honest summary is the three bullets above --
// one authorisation for identity, two restrictions on who may ASK -- and
// saying otherwise invites the next reader to trust a layer that is not
// there.
//
// NO CONFIGURATION MEANS NO PORT. `createHeldSessionControlServer` is only
// called when a token is configured (see scripts/applybot-worker.ts), so a
// worker started without one listens on nothing at all and the dashboard
// reports honestly that it cannot see anything. Fail closed, by absence.
//
// WHAT THIS FILE MUST NOT GROW. Nothing here may accept input destined for
// the page. Step 3 (the click) is a new route and a new method on
// `HeldPageReader`, both of which a reviewer sees; it is not a widening of
// the screencast route's query string.
//
// **AND THAT IS EXACTLY WHAT STEP 3 DID (ticket 35b79cd).** `POST
// /held-session/submit` is the third path, and it is the only one in this
// process that can cause anything to happen to a held page. Everything the
// paragraph above asked for holds:
//
//   * IT IS A NEW ROUTE, not a parameter on an existing one. A reviewer
//     reading this file sees a POST appear next to two GETs.
//   * IT CARRIES NO INPUT FOR THE PAGE. No coordinates, no keys, no
//     selector, no body at all -- the request is `userId` and a bearer
//     token, and what gets pressed was resolved by `plan` long before this
//     surface existed. See `HeldPageReader.submitOnUserRequest` for why
//     only-the-submit-control was chosen over relaying her mouse.
//   * IT IS SCOPED THE SAME WAY THE OTHER TWO ARE, through the same
//     `heldSessionFor`, with the same three bullets above deciding who may
//     ask. The API's `requireSession` + `user.id` is still the ONE
//     authorisation for identity, and this route leaks a submission rather
//     than frames if that is got wrong -- so it is mutation-tested with a
//     second user, exactly as the screencast route is.
//   * A POST IS STILL NOT REACHABLE FROM A BROWSER THAT IS NOT OURS. An
//     `Authorization` header makes any cross-origin request non-simple, so
//     it is preceded by an OPTIONS preflight, which `handle` still answers
//     405 with no CORS headers at all -- the method gate below allows POST
//     on this one path and nothing else.
// --------------------------------------------------------------------------

/** The three paths this surface answers. Everything else is a 404. */
const PRESENCE_PATH = "/held-session";
const SCREENCAST_PATH = "/held-session/screencast";
/**
 * HER PRESS (ticket 35b79cd). The only POST, and the only path here that is
 * not a read. See this file's header for why it is a separate route.
 */
const SUBMIT_PATH = "/held-session/submit";

/**
 * How often the screencast response checks whether the session it is
 * streaming still exists, and -- when nothing has repainted -- writes an SSE
 * comment to keep intermediaries from dropping a silent connection.
 *
 * A POLL AND NOT A CALLBACK, deliberately. The registry's release paths are
 * synchronous and deliberately have no listener list (step 1 kept that
 * object to seven keys and pinned it with a test); adding one so this file
 * could learn about a release a quarter of a second sooner would be the
 * worse trade. A released session stops producing frames, so without this
 * the viewer would sit looking at a frozen picture of a page that no longer
 * exists -- which is the "it just sorta disappeared" defect rendered as an
 * image.
 */
const SCREENCAST_POLL_INTERVAL_MS = 250;

/** How long a silent stream goes before an SSE keepalive comment. */
const KEEPALIVE_AFTER_MS = 15_000;

export interface HeldSessionControlServerOptions {
  registry: HeldSessionRegistry;
  /** The shared secret both processes read from the environment. */
  token: string;
  /** 0 asks the OS for a free port; the real one is on `port` afterwards. */
  port: number;
  /** Default `127.0.0.1`. Never widen this without a very good reason. */
  host?: string;
  logger: { info(obj: object, msg: string): void; error(obj: object, msg: string): void };
}

export interface HeldSessionControlServer {
  /** The port actually bound (resolved, so `port: 0` is usable in tests). */
  readonly port: number;
  /**
   * The interface this surface is ACTUALLY listening on, read back from
   * `server.address()` rather than from the option that was passed in.
   *
   * IT IS HERE TO BE ASSERTED. Binding loopback is one of the three things
   * this file's header offers as the security story, and a review found it
   * was one silent edit from gone: changing the default to `0.0.0.0` left
   * the whole suite green. Reading it back off the listening socket is the
   * difference between a test that pins the binding and one that echoes the
   * constant next to it.
   */
  readonly boundAddress: string;
  /**
   * How many screencasts this surface is currently streaming.
   *
   * IT IS HERE SO THE LEAK CAN BE ASSERTED. "Closing the view stops the
   * screencast" is the one acceptance criterion of ticket f2c6c46 that has
   * no other observable: frames stop arriving at a viewer who has gone away
   * whether or not the camera was turned off, so a test watching the client
   * side cannot tell a stopped screencast from one still running inside
   * Nicole's only worker slot. A mutation that removed BOTH of the route's
   * abort paths survived every other assertion in that file; this is what
   * kills it.
   *
   * It is also simply the number worth knowing about this surface, which is
   * why it is a method on it rather than a test-only export.
   */
  activeScreencasts(): number;
  /**
   * Is this surface ACTUALLY listening right now?
   *
   * READ OFF THE SOCKET (`server.listening`), never off the configuration
   * that asked for it -- which is the whole point of its existing (ticket
   * 35b79cd's merge gate). The worker must not hold a page open unless
   * something can show it, and "a token is set in the environment" is an
   * instrument that reports on configuration: it is true for a surface that
   * failed to bind, for one that has been closed, and for a process that
   * never created one. This is true only while a real listener is up.
   */
  readonly listening: boolean;
  close(): Promise<void>;
}

/** What the presence route answers about one held session. */
interface HeldSessionSummary {
  jobId: string;
  applicationId: string;
  heldAt: number;
  expiresAt: number;
  url: string;
  title: string;
}

/**
 * Compares a presented credential to the configured one without leaking its
 * matching prefix through timing -- which is why this does not simply
 * `return presented === expected`. `timingSafeEqual` throws outright on a
 * length mismatch, so both sides are hashed to a fixed 32 bytes first; that
 * also means a wrong-length guess is rejected in the same time as a
 * right-length one.
 */
function tokenMatches(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function bearerToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return null;
  }
  return header.slice("Bearer ".length);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

/**
 * THE SCOPING, AND THE ONLY PLACE THIS PROCESS DECIDES WHO OWNS A SESSION.
 *
 * `HeldSession.userId` came from the claimed job row, so matching on it is
 * the same ownership question `applybot_jobs.user_id` answers everywhere
 * else -- asked against live state rather than against the row, because the
 * row deliberately does not record that it is being held.
 *
 * Returns the FIRST match, and at most one can exist: `claimNextApplyJob`
 * refuses a second `running` job for a user, so one person cannot have two
 * sessions held at once.
 */
function heldSessionFor(registry: HeldSessionRegistry, userId: string): HeldSession | undefined {
  return registry.list().find((session) => session.userId === userId);
}

/** Writes `chunk` and resolves once it has actually left for the client. */
function writeBackpressured(response: ServerResponse, chunk: string): Promise<void> {
  if (response.writableEnded || response.destroyed) {
    return Promise.reject(new Error("held-session screencast: the viewer's connection is gone"));
  }
  if (response.write(chunk)) {
    return Promise.resolve();
  }
  // THE POINT OF THIS FUNCTION. Not resolving until `drain` is what makes
  // the frame acknowledgement in `HeldPageReader.screencast` wait for the
  // viewer, which is what makes Chromium wait for the viewer. A client that
  // vanished never drains, so `close`/`error` reject instead -- and a
  // rejected sink is how "she closed the view" reaches the camera.
  return new Promise<void>((resolve, reject) => {
    function cleanup(): void {
      response.off("drain", onDrain);
      response.off("close", onGone);
      response.off("error", onGone);
    }
    function onDrain(): void {
      cleanup();
      resolve();
    }
    function onGone(): void {
      cleanup();
      reject(new Error("held-session screencast: the viewer's connection closed mid-frame"));
    }
    response.on("drain", onDrain);
    response.on("close", onGone);
    response.on("error", onGone);
  });
}

function sseEvent(event: string, data: string): string {
  // Base64 contains no newlines and the JSON written here is single-line, so
  // one `data:` line is always enough. Anything multi-line would silently
  // truncate at the first newline, which is why nothing here is free-form.
  return `event: ${event}\ndata: ${data}\n\n`;
}

export function createHeldSessionControlServer(
  options: HeldSessionControlServerOptions,
): Promise<HeldSessionControlServer> {
  const { registry, token, logger } = options;
  const host = options.host ?? "127.0.0.1";
  /** Every screencast response currently open -- see `activeScreencasts`. */
  let openScreencasts = 0;

  async function summarise(session: HeldSession): Promise<HeldSessionSummary | null> {
    try {
      return {
        jobId: session.jobId,
        applicationId: session.applicationId,
        heldAt: session.heldAt,
        expiresAt: session.expiresAt,
        url: session.read.url(),
        title: await session.read.title(),
      };
    } catch {
      // Released between `list()` and the read -- the reader throws rather
      // than serving stale data, exactly as step 1 designed it. "Nothing is
      // held" is then the true answer.
      return null;
    }
  }

  async function handlePresence(response: ServerResponse, userId: string): Promise<void> {
    const session = heldSessionFor(registry, userId);
    if (session === undefined) {
      sendJson(response, 200, { held: null });
      return;
    }
    sendJson(response, 200, { held: await summarise(session) });
  }

  /**
   * SHE PRESSED SUBMIT ON THE PAGE APPLYBOT IS HOLDING (ticket 35b79cd).
   *
   * A 404 when nothing is held FOR THIS USER -- including when the user id
   * in the query belongs to somebody else, which is the whole of the
   * scoping and is why this route is mutation-tested with a second user.
   * Indistinguishable from "there is no such session", the same posture as
   * the other two routes and as src/applications/routes.ts.
   *
   * IT WAITS FOR THE VERDICT rather than answering 202 and leaving her to
   * guess. She has just pressed the one irreversible button in this
   * product; the next thing she is owed is what happened, and §5.4's
   * observation is bounded (the submit step's own timeout plus the
   * post-click page read). A viewer who gives up and closes the tab
   * DELIBERATELY DOES NOT CANCEL ANYTHING -- unlike the screencast route,
   * nothing here listens for the socket closing, because the press has
   * already crossed the submit boundary and abandoning the observation
   * would turn a submission into an unexplained one.
   */
  async function handleSubmit(response: ServerResponse, userId: string): Promise<void> {
    const session = heldSessionFor(registry, userId);
    if (session === undefined) {
      sendJson(response, 404, { error: "no-held-session" });
      return;
    }
    let outcome: HeldPageSubmitOutcome;
    try {
      outcome = await session.read.submitOnUserRequest();
    } catch (err) {
      // `HeldSessionReleasedError`: the hold ended between `list()` and the
      // press -- the TTL ran out while she was reaching for the button. The
      // same answer as "nothing is held", because that is now true, and the
      // job's own row already says what happened to it.
      logger.info(
        {
          jobId: session.jobId,
          error: err instanceof Error ? err.message : String(err),
        },
        "applybot could not press submit on a held session",
      );
      sendJson(response, 404, { error: "no-held-session" });
      return;
    }
    logger.info(
      { jobId: session.jobId, outcome: outcome.kind },
      "applybot pressed submit on a held session at the user's request",
    );
    sendJson(response, 200, outcome);
  }

  async function handleScreencast(
    request: IncomingMessage,
    response: ServerResponse,
    userId: string,
  ): Promise<void> {
    let started = false;
    // The handle's own type, not a `{ stop() }` structural subset, since
    // the poll below reads `stopped` off it -- see the displaced-viewer
    // note there.
    let screencast: HeldPageScreencast | null = null;

    // SHE LOOKED AWAY. Closing the tab, closing the dialog, navigating, or
    // losing the network all land here, and all of them must stop the
    // camera: frames streaming to nobody run inside her only worker slot.
    //
    // ATTACHED BEFORE THE FIRST `await`, which is the review's
    // early-disconnect finding. `summarise` awaits `page.title()` against a
    // real employer page, and a viewer who left during that window used to
    // leave `activeScreencasts()` reading 1 with nobody watching until the
    // hold was released. `finish` is a no-op until the stream has actually
    // begun (see `started`), so an arrival that never becomes a stream still
    // decrements nothing.
    //
    // Both events, because the two fire in different circumstances and
    // `finish` is idempotent: `request` close covers an aborted request,
    // `response` close covers a connection torn down after the headers went
    // out -- which is what a closed dialog actually looks like from here.
    let viewerGone = false;
    function onViewerGone(): void {
      viewerGone = true;
      void finish("closed");
    }
    request.on("close", onViewerGone);
    response.on("close", onViewerGone);

    const session = heldSessionFor(registry, userId);
    if (session === undefined) {
      sendJson(response, 404, { error: "no-held-session" });
      return;
    }
    const maybeSummary = await summarise(session);
    if (maybeSummary === null) {
      sendJson(response, 404, { error: "no-held-session" });
      return;
    }
    if (viewerGone || response.destroyed) {
      // Left while the page's title was being read. Start nothing at all.
      return;
    }
    // A const, so the narrowing survives into the closures below.
    const summary: HeldSessionSummary = maybeSummary;

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // Belt and braces for any intermediary that would otherwise buffer an
      // event stream into uselessness.
      "x-accel-buffering": "no",
    });
    // The first thing the viewer gets, before any repaint: what it is
    // looking at and when the hold expires. An idle filled form repaints
    // never, so without this the view would have nothing to say until
    // something happened to change -- which, on a page waiting for a human,
    // is possibly never.
    response.write(sseEvent("held", JSON.stringify(summary)));
    // Counted from here, where the stream really begins, and decremented by
    // `finish` -- which is the only way out, whichever end closes first.
    openScreencasts += 1;

    // The stream has begun, so `finish` now has something to undo. Set in
    // the same synchronous run as the increment above: nothing can observe a
    // counted stream that `finish` would decline to decrement.
    started = true;

    let lastWriteAt = Date.now();
    let finished = false;

    async function finish(reason: "released" | "closed"): Promise<void> {
      if (!started || finished) {
        return;
      }
      finished = true;
      openScreencasts -= 1;
      clearInterval(poll);
      await screencast?.stop();
      if (reason === "released" && !response.writableEnded) {
        // She is watching at the moment it ends. Telling her so is the whole
        // difference between this feature and the defect it came from.
        response.write(sseEvent("ended", JSON.stringify({ jobId: summary.jobId })));
      }
      if (!response.writableEnded) {
        response.end();
      }
    }

    const poll = setInterval(() => {
      if (finished) {
        return;
      }
      if (registry.get(summary.jobId) === undefined) {
        void finish("released");
        return;
      }
      // DISPLACED BY A SECOND VIEWER (flagged by this ticket's own review of
      // step 2, folded in by ticket 35b79cd). A second dashboard tab
      // REPLACES this screencast rather than being refused -- deliberately,
      // see `HeldPageReader.screencast`, because refusing would lock a user
      // out of her own held page after a network blip. But the displaced
      // response knew nothing about it: the session is still held, so the
      // check above passes, and this connection sat open and COUNTED in
      // `activeScreencasts()` showing a frozen picture of a live page, with
      // no frames and no `ended`, until the hold ended. Ending it here sends
      // her first tab to the panel's "the live view stopped -- close this
      // and reopen it to try again", which is the only true sentence for a
      // viewer that has been replaced. `"closed"` and not `"released"`: the
      // hold is very much still alive, it just is not this socket's any
      // more.
      if (screencast?.stopped === true) {
        void finish("closed");
        return;
      }
      if (Date.now() - lastWriteAt >= KEEPALIVE_AFTER_MS && !response.writableEnded) {
        response.write(": keepalive\n\n");
        lastWriteAt = Date.now();
      }
    }, SCREENCAST_POLL_INTERVAL_MS);
    poll.unref?.();

    try {
      screencast = await session.read.screencast(async (frame) => {
        await writeBackpressured(
          response,
          sseEvent(
            "frame",
            JSON.stringify({ w: frame.width, h: frame.height, jpeg: frame.dataBase64 }),
          ),
        );
        lastWriteAt = Date.now();
      });
    } catch (err) {
      logger.error(
        { jobId: summary.jobId, error: err instanceof Error ? err.message : String(err) },
        "applybot could not start a screencast of a held session",
      );
      await finish("closed");
      return;
    }
    if (finished) {
      // The viewer went away while `startScreencast` was in flight.
      await screencast.stop();
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://worker.invalid");
    // THE METHOD GATE, WIDENED BY EXACTLY ONE (method, path) PAIR (ticket
    // 35b79cd). Written as "GET, or POST on the one submit path" rather
    // than as a general method allowlist, so OPTIONS -- the CORS preflight
    // a browser must send before it may attach an `Authorization` header --
    // still gets 405 and no CORS headers, which is what keeps a same-host
    // browser from being used as a confused deputy against this surface.
    const allowed =
      request.method === "GET" || (request.method === "POST" && url.pathname === SUBMIT_PATH);
    if (!allowed) {
      sendJson(response, 405, { error: "method-not-allowed" });
      return;
    }
    const presented = bearerToken(request);
    if (presented === null || !tokenMatches(presented, token)) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    const userId = url.searchParams.get("userId");
    if (userId === null || userId === "") {
      sendJson(response, 400, { error: "userId-required" });
      return;
    }
    if (url.pathname === PRESENCE_PATH) {
      await handlePresence(response, userId);
      return;
    }
    if (url.pathname === SCREENCAST_PATH) {
      await handleScreencast(request, response, userId);
      return;
    }
    if (url.pathname === SUBMIT_PATH) {
      if (request.method !== "POST") {
        // A GET of the submit path is not a read of anything -- there is
        // nothing here to read -- and answering 405 rather than 404 is what
        // tells an operator the path exists and the method is wrong.
        sendJson(response, 405, { error: "method-not-allowed" });
        return;
      }
      await handleSubmit(response, userId);
      return;
    }
    sendJson(response, 404, { error: "not-found" });
  }

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((err) => {
      logger.error(
        { error: err instanceof Error ? err.message : String(err) },
        "applybot held-session control request failed",
      );
      if (!response.headersSent) {
        sendJson(response, 500, { error: "internal" });
      } else if (!response.writableEnded) {
        response.end();
      }
    });
  });
  // A stuck viewer must never be the reason this process cannot exit, and an
  // event stream has no natural end, so the usual header/request timeouts are
  // wrong here: the screencast route ends when the session is released or the
  // viewer goes away, both of which it handles itself.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 72_000;

  return new Promise<HeldSessionControlServer>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      server.off("error", reject);
      const address = server.address() as AddressInfo;
      logger.info(
        { host, port: address.port },
        "applybot held-session control surface listening on loopback",
      );
      resolve({
        port: address.port,
        boundAddress: address.address,
        activeScreencasts: () => openScreencasts,
        get listening() {
          return server.listening;
        },
        close() {
          return new Promise<void>((done) => {
            // `closeAllConnections` and not a bare `close()`: an open event
            // stream keeps the server alive indefinitely otherwise, and the
            // worker's shutdown releases every held session anyway, so there
            // is nothing left for a viewer to watch.
            server.closeAllConnections();
            server.close(() => done());
          });
        },
      });
    });
  });
}
