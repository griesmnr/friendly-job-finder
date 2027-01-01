import { createServer } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import type { Browser, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { DomainRateLimiter } from "../src/applybot/ats/rate-limit.js";
import { launchFilteredChromium } from "../src/applybot/browser-job.js";
import { type HeldPageFrame, createHeldSessionRegistry } from "../src/applybot/held-sessions.js";
import {
  type ApplyJob,
  type ClaimedApplyJob,
  enqueueApplyJob,
  findApplyJob,
} from "../src/applybot/jobs.js";
import {
  type HeldSessionControlServer,
  createHeldSessionControlServer,
} from "../src/applybot/worker-control.js";
import {
  type ApplyBotSubmission,
  type ApplyBotWorker,
  createApplyBotWorker,
} from "../src/applybot/worker.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { hashToken } from "../src/auth/tokens.js";
import { generateToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createSession, createUser } from "../src/db/queries.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";
import {
  type FixtureRoute,
  type FixtureServer,
  startFixtureServer,
} from "./helpers/recording-http-server.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// TICKET f2c6c46: THE SEEING. Step 2 of the four Nicole approved on
// 2027-01-01 (epic 389767f) -- step 1 holds a filled page open, this step is
// what gets it onto her dashboard, and step 3 is the click.
//
// WHAT THIS FILE HAS TO PROVE, in the ticket's own words, and the standard it
// holds itself to:
//
//   1. "the dashboard shows the real page, and a change made on that page by
//      the test (not by a user) appears in the view -- PROVEN BY READING THE
//      FRAME STREAM, not by asserting a socket opened."
//
//      So the first test DECODES THE JPEG. A frame is pushed through a real
//      Chromium canvas and its mean luminance is measured: the held page
//      starts with a large white band, the test flips that band to black by
//      changing its own fixture server's state, and the measurement of a
//      LATER frame has to come back more than 80 grey levels darker. Nothing
//      about that assertion can pass against a stream of the wrong page, a
//      stale frame, or a socket that merely opened.
//
//   2. "No frames reach a client that is not the session's own user." A
//      SECOND user, signed in, with a live held session belonging to the
//      first -- asked both routes, and asked them with the first user's id
//      in the query string for good measure.
//
//   3. "Closing the view stops the screencast", and the session's TTL is
//      unaffected by being watched.
//
//   4. Every "nothing to show" case renders something true.
//
// THE REGISTRY-LEVEL BLOCK COMES FIRST, and the division of labour is
// deliberate. Stopping is a property of `HeldPageReader.screencast`, and the
// end-to-end path cannot see it: a released session's page is closed by the
// job's own `finally` a moment later, so frames would stop either way and the
// test would pass against a screencast that was never stopped at all. That
// block owns a page nobody closes, so "no further frames" means the
// screencast stopped and nothing else.
//
// PRIVACY. Every value on every page here is invented -- "Avery Quinn",
// "Example Co". Nothing in this file touches a real application, a real
// employer, or Nicole's own answers.
// --------------------------------------------------------------------------

const pool = getPool();

/** The shared secret the API and the worker's control surface both read. */
const CONTROL_TOKEN = "f2c6c46-test-control-token-not-a-real-secret";

const SILENT = { info: () => {}, error: () => {} };

// --------------------------------------------------------------------------
// Reading an event stream, and measuring a frame.
// --------------------------------------------------------------------------

interface SseEvent {
  event: string;
  data: string;
}

/**
 * Parses an SSE body into events. Keepalive comment lines (`: keepalive`)
 * carry no `data:` and no `event:`, so they fall out here rather than being
 * counted as frames -- which matters, because a test that counted them could
 * not tell a repaint-driven stream from a timer.
 */
async function* readSse(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      return;
    }
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary === -1) {
        break;
      }
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = "";
      const data: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event: ")) {
          event = line.slice("event: ".length);
        } else if (line.startsWith("data: ")) {
          data.push(line.slice("data: ".length));
        }
      }
      if (event !== "") {
        yield { event, data: data.join("\n") };
      }
    }
  }
}

interface SseSink {
  events: SseEvent[];
  frames: () => SseEvent[];
  lastFrame: () => SseEvent | undefined;
  ended: () => boolean;
  stop: () => Promise<void>;
}

/**
 * Drains an event stream into an array the test can watch grow.
 *
 * THE READER IS HELD, NOT THE BODY, and that distinction cost a measurement
 * the first time this file ran: `body.cancel()` on a stream that already has
 * a reader REJECTS (the stream is locked), so a `stop()` written that way
 * cancelled nothing, the connection stayed open, and every test that closed
 * a view sat there until the session's 120-second TTL released it -- three
 * tests at almost exactly 120s each, which is what gave it away. Cancelling
 * the READER really does close the connection, which is the whole gesture
 * these tests are about.
 */
function collectSse(body: ReadableStream<Uint8Array>): SseSink {
  const events: SseEvent[] = [];
  const reader = body.getReader();
  let finished = false;
  const reading = (async () => {
    try {
      for await (const event of readSse(reader)) {
        events.push(event);
      }
    } catch {
      // The test cancelled it, or the server went away. Either is an ending.
    }
    finished = true;
  })();
  return {
    events,
    frames: () => events.filter((event) => event.event === "frame"),
    lastFrame: () => events.filter((event) => event.event === "frame").at(-1),
    ended: () => finished,
    async stop() {
      // SHE LOOKED AWAY. Cancelling closes the HTTP connection, which is
      // exactly what a closed dialog or a closed tab does.
      await reader.cancel().catch(() => {});
      await reading;
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  describeFailure: () => string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms: ${describeFailure()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface FrameMeasurement {
  width: number;
  height: number;
  /** Mean of (R+G+B)/3 across every pixel. 255 is pure white, 0 pure black. */
  mean: number;
}

// THE TWO BROWSER GLOBALS `measureFrame`'s callback uses, declared here
// because this package deliberately has NO `DOM` lib: tsconfig.check.json's
// own header explains why ("`window` in a Node file is a real mistake this
// project can make, and admitting it package-wide to spare two `declare`
// lines in one test would stop that mistake being caught"), and
// test/applybot-egress.test.ts already does the same for `window`. These
// shapes are the minimum the callback touches, not the real DOM types --
// the callback runs inside Chromium, where the real ones are.
declare const Image: {
  new (): {
    src: string;
    naturalWidth: number;
    naturalHeight: number;
    decode(): Promise<void>;
  };
};
declare const document: {
  getElementById(id: string): { style: { background: string } } | null;
  createElement(tag: "canvas"): {
    width: number;
    height: number;
    getContext(kind: "2d"): {
      drawImage(image: unknown, x: number, y: number): void;
      getImageData(
        x: number,
        y: number,
        width: number,
        height: number,
      ): { data: Uint8ClampedArray };
    } | null;
  };
};

/**
 * Decodes a screencast frame and measures it.
 *
 * THROUGH A REAL BROWSER, because there is no image library in this package
 * and adding one to decode a JPEG in a test would be a dependency bought for
 * an assertion. Chromium is already here, it is the thing that ENCODED the
 * frame, and a `data:` URL needs no network -- so the picture is drawn on a
 * canvas and its pixels read back. That is what makes "the view shows the
 * real page" a measurement rather than a claim.
 */
async function measureFrame(decoder: Page, dataBase64: string): Promise<FrameMeasurement> {
  return await decoder.evaluate(async (base64: string) => {
    const image = new Image();
    image.src = `data:image/jpeg;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error("no 2d context");
    }
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    }
    return { width: canvas.width, height: canvas.height, mean: sum / (data.length / 4) };
  }, dataBase64);
}

/** The JPEG out of one `frame` event. */
function frameJpeg(event: SseEvent): string {
  return (JSON.parse(event.data) as { jpeg: string }).jpeg;
}

// --------------------------------------------------------------------------
// THE REGISTRY'S SCREENCAST, against a page this file owns and nobody closes.
// --------------------------------------------------------------------------

/** A page that is mostly one big band whose colour the test controls. */
const BAND_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Held Page</title><style>html,body{margin:0}#band{height:600px;background:#ffffff}</style>
</head><body><div id="band"></div><p>Example Co -- Staff Engineer</p></body></html>`;

describe("HeldPageReader.screencast, against a real page nobody closes", () => {
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await launchFilteredChromium({ sandbox: TEST_CHROMIUM_SANDBOX });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    page = await context.newPage();
    await page.setContent(BAND_PAGE);
  });

  afterEach(async () => {
    await page?.context().close();
  });

  /** Repaints the page by flipping the band, and waits for the paint. */
  async function flipBand(to: string): Promise<void> {
    await page.evaluate((colour: string) => {
      const band = document.getElementById("band");
      if (band !== null) {
        band.style.background = colour;
      }
    }, to);
    await page.waitForTimeout(400);
  }

  function registryWithPage(ttlMs = 120_000) {
    const registry = createHeldSessionRegistry({ ttlMs });
    const release = registry.hold({
      jobId: "job-screencast",
      userId: "00000000-0000-4000-8000-000000000001",
      applicationId: "00000000-0000-4000-8000-000000000002",
      page,
      // NOTHING IN THIS FILE PRESSES SUBMIT (ticket 35b79cd made that
      // possible; this file is still about frames). An action that throws on
      // call is how that is enforced rather than asserted.
      async submitOnUserRequest() {
        throw new Error("this file must not press submit");
      },
    });
    return { registry, release };
  }

  it("stops producing frames once the handle is stopped, with the page still open", async () => {
    const { registry, release } = registryWithPage();
    const session = registry.get("job-screencast");
    if (session === undefined) {
      throw new Error("expected the session to be registered");
    }
    const frames: HeldPageFrame[] = [];
    const screencast = await session.read.screencast((frame) => {
      frames.push(frame);
    });

    // A repaint produces a frame -- the control, so that "no frames after
    // stop" is a measurement and not an instrument that never worked.
    await flipBand("#000000");
    await waitFor(
      () => frames.length >= 1,
      () => `no frame arrived for the first repaint (got ${frames.length})`,
    );
    const beforeStop = frames.length;

    await screencast.stop();

    // Three more real repaints, with the page still very much open.
    await flipBand("#ffffff");
    await flipBand("#000000");
    await flipBand("#ffffff");
    expect(frames.length).toBe(beforeStop);
    expect(page.isClosed()).toBe(false);

    session.release("requested");
    await release;
  }, 60_000);

  it("hands no frame to the sink after stop(), including one already in flight", async () => {
    // WHAT THIS PINS, because the obvious test does not reach it: `stop()`
    // sends `Page.stopScreencast`, so frames stop at Chromium either way and
    // a test that merely repaints after stopping passes even with the
    // `stopped` flag deleted (measured -- that mutant survived the test
    // above). The flag's real job is the frames ALREADY QUEUED behind a slow
    // sink, which is exactly the case a closing socket produces.
    const { registry, release } = registryWithPage();
    const session = registry.get("job-screencast");
    if (session === undefined) {
      throw new Error("expected the session to be registered");
    }
    const delivered: string[] = [];
    let unblock: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let blockNext = true;
    const screencast = await session.read.screencast(async (frame) => {
      delivered.push(frame.dataBase64.slice(0, 8));
      if (blockNext) {
        blockNext = false;
        await gate;
      }
    });

    // Repaint repeatedly while the sink is blocked, so Chromium's small
    // unacknowledged-frame window fills up behind it.
    await page.evaluate(() => {
      let n = 0;
      const id = setInterval(() => {
        const band = document.getElementById("band");
        if (band !== null) {
          band.style.background = n++ % 2 === 0 ? "#000000" : "#ffffff";
        }
      }, 30);
      setTimeout(() => clearInterval(id), 2500);
    });
    await waitFor(
      () => delivered.length >= 1,
      () => "the sink was never called",
    );
    // LET THE QUEUE FILL. Chromium's unacknowledged-frame window is small but
    // not one -- measured at three -- and it fills over time, not instantly,
    // so a stop() issued 50ms after the first frame finds nothing queued
    // behind it and this test would pin nothing (it did, on the first
    // attempt: the mutant survived). A second of repainting into a blocked
    // sink is what puts frames in the queue for stop() to drop.
    await page.waitForTimeout(1200);
    // Still exactly one: the sink really is blocked, so everything Chromium
    // has sent since is sitting in the queue rather than delivered.
    expect(delivered.length).toBe(1);

    await screencast.stop();
    unblock();
    await page.waitForTimeout(600);

    // Exactly the one frame that was already inside the sink when stop() was
    // called. Anything queued behind it was dropped rather than handed to a
    // viewer that has gone.
    expect(delivered.length).toBe(1);

    session.release("requested");
    await release;
  }, 60_000);

  it("stops the screencast when the sink throws -- which is what a closed viewer looks like", async () => {
    const { registry, release } = registryWithPage();
    const session = registry.get("job-screencast");
    if (session === undefined) {
      throw new Error("expected the session to be registered");
    }
    let calls = 0;
    await session.read.screencast(() => {
      calls += 1;
      // The sink this models is a write to a socket that has gone away.
      throw new Error("the viewer's connection is gone");
    });

    await waitFor(
      () => calls >= 1,
      () => `the sink was never called (${calls})`,
    );
    const afterFirstThrow = calls;

    await flipBand("#000000");
    await flipBand("#ffffff");
    await flipBand("#112233");
    expect(calls).toBe(afterFirstThrow);

    session.release("requested");
    await release;
  }, 60_000);

  it("stops the screencast when the session is RELEASED, without waiting for the page to close", async () => {
    const { registry, release } = registryWithPage();
    const session = registry.get("job-screencast");
    if (session === undefined) {
      throw new Error("expected the session to be registered");
    }
    const frames: HeldPageFrame[] = [];
    await session.read.screencast((frame) => {
      frames.push(frame);
    });
    await flipBand("#000000");
    await waitFor(
      () => frames.length >= 1,
      () => `no frame arrived before the release (${frames.length})`,
    );

    session.release("requested");
    expect((await release).cause).toBe("requested");
    // Give the asynchronous half of `stop()` a moment to land.
    await page.waitForTimeout(300);
    const afterRelease = frames.length;

    await flipBand("#ffffff");
    await flipBand("#000000");
    expect(frames.length).toBe(afterRelease);
    // The page is still open -- this is the registry stopping, not a teardown.
    expect(page.isClosed()).toBe(false);
  }, 60_000);

  it("replaces a running screencast rather than refusing a reconnecting viewer", async () => {
    const { registry, release } = registryWithPage();
    const session = registry.get("job-screencast");
    if (session === undefined) {
      throw new Error("expected the session to be registered");
    }
    const first: HeldPageFrame[] = [];
    const second: HeldPageFrame[] = [];
    await session.read.screencast((frame) => {
      first.push(frame);
    });
    await flipBand("#000000");
    await waitFor(
      () => first.length >= 1,
      () => "the first viewer never got a frame",
    );

    // A second viewer (a reconnect after a network blip) must WORK, and a
    // refusal here would lock the user out of her own page until the TTL.
    await session.read.screencast((frame) => {
      second.push(frame);
    });
    const firstAtHandover = first.length;
    await flipBand("#ffffff");
    await waitFor(
      () => second.length >= 1,
      () => "the reconnecting viewer never got a frame",
    );
    expect(first.length).toBe(firstAtHandover);

    session.release("requested");
    await release;
  }, 60_000);
});

// --------------------------------------------------------------------------
// END TO END: a real job, a real held session, the worker's control surface,
// the real API, and a client reading frames over HTTP.
// --------------------------------------------------------------------------

/**
 * The page the worker holds open. Mostly one white band, which the page
 * itself re-reads from `/paint` on a short poll -- so THE TEST changes what
 * is on the page by changing its own fixture server's answer, never by
 * reaching into the browser. `HeldPageReader` could not let it reach in
 * anyway: there is no write on that interface, which is the point of step 1.
 *
 * The poll itself paints nothing when the answer has not changed, so a quiet
 * page stays quiet and "frames only arrive on a real repaint" is testable.
 */
const STREAMED_FORM = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Apply -- Streamed Open</title>
<style>html,body{margin:0;background:#ffffff;font:16px sans-serif}
#band{height:600px;background:#ffffff;overflow:hidden;font:9px monospace;word-break:break-all}</style></head>
<body><div id="band" data-state="light"></div>
<h1 id="heading">Application for Staff Engineer</h1>
<form id="application-form" method="POST" action="/apply">
  <div><label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" value="Avery" required></div>
  <div><label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" value="Quinn" required></div>
  <button type="submit">Submit application</button>
</form>
<script>
var flicker = null;
setInterval(async () => {
  const response = await fetch("/paint");
  const next = await response.text();
  const band = document.getElementById("band");
  if (band.dataset.state === next) return;
  band.dataset.state = next;
  if (flicker !== null) { clearInterval(flicker); flicker = null; }
  if (next === "flicker") {
    // Repaint as fast as the compositor will go, AND make each frame
    // expensive to compress: a flat colour block is a ~10KB JPEG, so a flat
    // flicker fits hundreds of frames into the socket buffers and measures
    // nothing. Dense changing text is what a real form's frame looks like to
    // the encoder (~58KB measured), and it is what makes a stalled socket
    // actually stall.
    let n = 0;
    flicker = setInterval(() => {
      let noise = "";
      for (let i = 0; i < 2400; i++) {
        noise += String.fromCharCode(33 + ((i * 7 + n * 13) % 90));
      }
      band.textContent = noise;
      band.style.background = n++ % 2 === 0 ? "#102030" : "#e0d0c0";
    }, 16);
    return;
  }
  band.style.background = next === "dark" ? "#000000" : "#ffffff";
}, 120);
</script></body></html>`;

/** Flipped by the test; read by the held page's own poll. */
let paintState: "light" | "dark" | "flicker" = "light";

function route(method: string, path: string): FixtureRoute {
  if (method === "GET" && path === "/posting") {
    return { body: STREAMED_FORM };
  }
  if (method === "GET" && path === "/paint") {
    return { contentType: "text/plain", body: paintState };
  }
  if (method === "POST" && path === "/apply") {
    // Reachable only if something here clicked submit, which is the defect
    // this whole epic's step 1 made structurally impossible. Answered rather
    // than refused so a failure shows up as a recorded request.
    return { body: "<!doctype html><title>Submitted</title><p>This must never happen.</p>" };
  }
  return { status: 404, contentType: "text/plain", body: "not found" };
}

type Prepared = { readonly marker: "held-session-stream-test" };

/** plan -> fill -> HOLD, with a `submit` that throws if anything calls it. */
function holdingSubmission(): (job: ClaimedApplyJob) => Promise<ApplyBotSubmission<Prepared>> {
  return async () => ({
    async plan() {
      return { kind: "fill" as const, prepared: { marker: "held-session-stream-test" as const } };
    },
    async fill() {
      return { kind: "hold" as const };
    },
    async submit() {
      throw new Error("submit must be unreachable from a held session");
    },
  });
}

let emailCounter = 0;
async function makeUser(): Promise<{ id: string; cookie: string }> {
  emailCounter += 1;
  const user = await createUser(`applybot-stream-${emailCounter}@example.com`);
  const token = generateToken();
  await createSession({
    userId: user.id,
    tokenHash: hashToken(token),
    // Ten minutes, not one: these tests hold a session, watch it, close the
    // view and reopen it, and a one-minute session expiring mid-test reads
    // exactly like a scoping bug (it did -- a 401 on a reopened stream).
    expiresAt: new Date(Date.now() + 600_000),
  });
  return { id: user.id, cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

describe("streaming a held session to the dashboard, watch-only", () => {
  let server: FixtureServer;
  let decoderBrowser: Browser;
  let decoder: Page;
  let apiOrigin: string;
  let tightApiOrigin: string;
  let closeApis: () => Promise<void>;
  let control: HeldSessionControlServer | null = null;
  let running: ApplyBotWorker | null = null;

  beforeAll(async () => {
    server = await startFixtureServer(route);
    decoderBrowser = await launchFilteredChromium({ sandbox: TEST_CHROMIUM_SANDBOX });
    const context = await decoderBrowser.newContext();
    decoder = await context.newPage();
    await decoder.setContent("<!doctype html><title>decoder</title><body></body>");

    const app = buildApp({ logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP address");
    }
    apiOrigin = `http://127.0.0.1:${address.port}`;

    // A SECOND app with a deliberately tiny requestTimeout. The streaming
    // route calls `reply.hijack()`, which the comment on REQUEST_TIMEOUT_MS
    // in src/app.ts used to say this app never did -- so one test streams
    // frames well past that timeout to show the correction is true rather
    // than merely written down.
    const tightApp = buildApp({ logger: false, requestTimeoutMs: 1200 });
    await tightApp.listen({ port: 0, host: "127.0.0.1" });
    const tightAddress = tightApp.server.address();
    if (tightAddress === null || typeof tightAddress === "string") {
      throw new Error("expected a TCP address");
    }
    tightApiOrigin = `http://127.0.0.1:${tightAddress.port}`;

    closeApis = async () => {
      await app.close();
      await tightApp.close();
    };
  }, 180_000);

  afterAll(async () => {
    await closeApis?.();
    await decoderBrowser?.close();
    await server?.close();
    await closePool();
  });

  beforeEach(async () => {
    paintState = "light";
    await truncateTestTables(pool, [
      "users",
      "sessions",
      "applications",
      "applybot_jobs",
      "applybot_job_plans",
      "applybot_job_questions",
    ]);
  });

  afterEach(async () => {
    await control?.close();
    control = null;
    await running?.stop();
    running = null;
    // `vi.unstubAllEnvs` rather than hand-restoring: biome bans `delete` on
    // `process.env`, and assigning `undefined` to it stores the literal
    // STRING "undefined" in Node -- which this feature would read as a
    // perfectly good token. Same reasoning as test/pool-error-listener.test.ts.
    vi.unstubAllEnvs();
  });

  function startWorker(ttlMs: number): ApplyBotWorker {
    const worker = createApplyBotWorker<Prepared>({
      concurrency: 1,
      maxHeldSessions: 1,
      heldSessionTtlMs: ttlMs,
      // THIS TEST IS THE VIEWER (ticket 35b79cd's merge gate). The worker
      // refuses to hold a page nothing can show, and the default is `false`
      // -- so a test that reads a held session off `worker.heldSessions`
      // has to say that it can, which it truthfully can: an in-process
      // reader is a viewer. Production answers this off the control
      // surface's listening socket instead.
      heldSessionsViewable: () => true,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 200,
      abandonedAfterMs: 60_000,
      recoverySweepIntervalMs: 30_000,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      egress: { unsafeAllowedAddresses: [new URL(server.origin).host] },
      rateLimiter: new DomainRateLimiter({ minIntervalMs: 0 }),
      submissionFor: holdingSubmission(),
      logger: SILENT,
    });
    worker.start();
    running = worker;
    return worker;
  }

  /** Brings the worker's control surface up and points the API at it. */
  async function startControl(worker: ApplyBotWorker): Promise<HeldSessionControlServer> {
    const surface = await createHeldSessionControlServer({
      registry: worker.heldSessions,
      token: CONTROL_TOKEN,
      port: 0,
      logger: SILENT,
    });
    control = surface;
    vi.stubEnv("APPLYBOT_WORKER_CONTROL_TOKEN", CONTROL_TOKEN);
    vi.stubEnv("APPLYBOT_WORKER_CONTROL_PORT", String(surface.port));
    return surface;
  }

  async function holdAJob(worker: ApplyBotWorker, ttlNote = 90_000) {
    const user = await makeUser();
    const application = await createApplication({
      userId: user.id,
      company: "Example Co",
      role: "Staff Engineer",
      jobUrl: `${server.origin}/posting`,
    });
    const outcome = await enqueueApplyJob(user.id, application.id, "user");
    if (outcome.kind !== "enqueued") {
      throw new Error(`expected enqueued, got ${outcome.kind}`);
    }
    const jobId = outcome.job.id;
    const deadline = Date.now() + ttlNote;
    for (;;) {
      const session = worker.heldSessions.get(jobId);
      if (session !== undefined) {
        return { user, applicationId: application.id, jobId, session };
      }
      if (Date.now() > deadline) {
        const job = await findApplyJob(jobId);
        throw new Error(
          `job ${jobId} was not held (row says ${job?.status}/${job?.phase}, error ${JSON.stringify(job?.error)})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function openStream(origin: string, cookie: string, query = ""): Promise<Response> {
    return await fetch(`${origin}/applybot/held-session/stream${query}`, {
      headers: { cookie, accept: "text/event-stream" },
    });
  }

  it("shows the real page, and a change the TEST makes to it appears in the frame stream", async () => {
    const worker = startWorker(120_000);
    const { user, applicationId, jobId, session } = await holdAJob(worker);
    await startControl(worker);

    // ---- WHAT SHE IS TOLD IS THERE.
    const presence = await fetch(`${apiOrigin}/applybot/held-session`, {
      headers: { cookie: user.cookie },
    });
    expect(presence.status).toBe(200);
    const presenceBody = (await presence.json()) as {
      workerReachable: boolean;
      held: { jobId: string; applicationId: string; url: string; title: string; expiresAt: string };
    };
    expect(presenceBody.workerReachable).toBe(true);
    expect(presenceBody.held.jobId).toBe(jobId);
    expect(presenceBody.held.applicationId).toBe(applicationId);
    expect(presenceBody.held.url).toBe(`${server.origin}/posting`);
    expect(presenceBody.held.title).toBe("Apply -- Streamed Open");
    expect(Date.parse(presenceBody.held.expiresAt)).toBe(session.expiresAt);

    // ---- AND THE FRAMES.
    const stream = await openStream(apiOrigin, user.cookie);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    if (stream.body === null) {
      throw new Error("the stream had no body");
    }
    const sink = collectSse(stream.body);

    await waitFor(
      () => sink.frames().length >= 1,
      () => `no frame arrived: ${JSON.stringify(sink.events.map((e) => e.event))}`,
    );
    expect(sink.events[0].event).toBe("held");
    expect((JSON.parse(sink.events[0].data) as { jobId: string }).jobId).toBe(jobId);

    const firstFrame = sink.frames()[0];
    const before = await measureFrame(decoder, frameJpeg(firstFrame));
    // The frame is a picture of the job's own 1280x800 viewport.
    expect(before.width).toBe(1280);
    expect(before.height).toBe(800);
    // The held page is mostly a white band, so it reads bright.
    expect(before.mean).toBeGreaterThan(180);

    // ---- FRAMES FOLLOW REPAINTS, NOT A CLOCK. The page is idle (its own
    // poll paints nothing while the answer is unchanged), so a timer-driven
    // screencast at the ~50fps this environment measured would add dozens of
    // frames here. A repaint-driven one adds next to none.
    const quietBefore = sink.frames().length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(sink.frames().length - quietBefore).toBeLessThanOrEqual(3);

    // ---- THE CHANGE. The test flips its own fixture's answer; the held page
    // picks it up on its next poll and repaints. Nothing here reaches into
    // the browser, and nothing could: `HeldPageReader` has no write.
    const framesAtChange = sink.frames().length;
    paintState = "dark";
    await waitFor(
      () => sink.frames().length > framesAtChange,
      () => "no frame arrived after the page changed",
      15_000,
    );
    // Settle, so the measurement is of the repainted page rather than a
    // frame captured mid-paint.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const latest = sink.lastFrame();
    if (latest === undefined) {
      throw new Error("expected a frame after the change");
    }
    const after = await measureFrame(decoder, frameJpeg(latest));
    expect(after.mean).toBeLessThan(before.mean - 80);

    // ---- SHE LOOKED AWAY. Closing the view closes the connection, and the
    // session is NOT released by being unwatched.
    await sink.stop();
    expect(sink.ended()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(worker.heldSessions.get(jobId)).toBeDefined();

    // ---- AND A STREAM OUTLIVES THE SERVER'S requestTimeout, which this
    // route is the first in the app to depend on.
    const tight = await openStream(tightApiOrigin, user.cookie);
    expect(tight.status).toBe(200);
    if (tight.body === null) {
      throw new Error("the tight-timeout stream had no body");
    }
    const tightSink = collectSse(tight.body);
    await waitFor(
      () => tightSink.frames().length >= 1,
      () => "the tight-timeout stream produced no first frame",
    );
    // Well past the 1200ms requestTimeout that app was built with.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(tightSink.ended()).toBe(false);
    const beforeLateChange = tightSink.frames().length;
    paintState = "light";
    await waitFor(
      () => tightSink.frames().length > beforeLateChange,
      () => "no frame after the late change: the stream was cut by requestTimeout",
      15_000,
    );
    await tightSink.stop();

    // ---- NOTHING WAS EVER SUBMITTED.
    expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
  }, 180_000);

  it("sends NO frames to a second user, even one naming the first user's id", async () => {
    const worker = startWorker(120_000);
    const { user: owner, jobId } = await holdAJob(worker);
    await startControl(worker);
    const stranger = await makeUser();

    // The owner really can see it -- the control, so the refusals below are
    // a scope result and not a broken instrument.
    const ownerStream = await openStream(apiOrigin, owner.cookie);
    expect(ownerStream.status).toBe(200);
    if (ownerStream.body === null) {
      throw new Error("the owner's stream had no body");
    }
    const ownerSink = collectSse(ownerStream.body);
    await waitFor(
      () => ownerSink.frames().length >= 1,
      () => "the owner never got a frame, so this test proves nothing",
    );

    // ---- THE STRANGER. Presence: nothing held, though the worker is up.
    const strangerPresence = await fetch(`${apiOrigin}/applybot/held-session`, {
      headers: { cookie: stranger.cookie },
    });
    expect(strangerPresence.status).toBe(200);
    expect(await strangerPresence.json()).toEqual({ held: null, workerReachable: true });

    // ---- The stream: a 404, indistinguishable from "there is no such
    // session", and NOT an event stream.
    for (const query of ["", `?userId=${encodeURIComponent(owner.id)}`, `?jobId=${jobId}`]) {
      const strangerStream = await openStream(apiOrigin, stranger.cookie, query);
      expect(strangerStream.status).toBe(404);
      expect(strangerStream.headers.get("content-type") ?? "").not.toContain("text/event-stream");
      const text = await strangerStream.text();
      expect(text).not.toContain("jpeg");
      expect(text).not.toContain("event: frame");
    }

    // ---- And the same for presence with the owner's id in the query.
    const spoofedPresence = await fetch(
      `${apiOrigin}/applybot/held-session?userId=${encodeURIComponent(owner.id)}`,
      { headers: { cookie: stranger.cookie } },
    );
    expect(await spoofedPresence.json()).toEqual({ held: null, workerReachable: true });

    await ownerSink.stop();
    expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
  }, 180_000);

  it("requires a session on both routes, and a bearer token on the worker's own surface", async () => {
    const worker = startWorker(120_000);
    const { user: owner } = await holdAJob(worker);
    const surface = await startControl(worker);

    for (const path of ["/applybot/held-session", "/applybot/held-session/stream"]) {
      const response = await fetch(`${apiOrigin}${path}`);
      expect(response.status).toBe(401);
      expect((await response.json()) as { error: string }).toEqual(
        expect.objectContaining({ error: "unauthenticated" }),
      );
    }

    // The worker's loopback surface is not an authorisation boundary by
    // itself, but it is not open either: no token and a wrong token are both
    // refused, and neither leaks whether anything is held.
    const base = `http://127.0.0.1:${surface.port}/held-session?userId=${encodeURIComponent(owner.id)}`;
    const noToken = await fetch(base);
    expect(noToken.status).toBe(401);
    const wrongToken = await fetch(base, { headers: { authorization: "Bearer not-the-token" } });
    expect(wrongToken.status).toBe(401);
    expect(await wrongToken.json()).toEqual({ error: "unauthorized" });
    const rightToken = await fetch(base, {
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    expect(rightToken.status).toBe(200);
    expect(((await rightToken.json()) as { held: unknown }).held).not.toBeNull();
  }, 180_000);

  it("tells her the truth when the hold expires while she is watching, and the TTL is not extended by watching", async () => {
    const worker = startWorker(3000);
    const { user, jobId } = await holdAJob(worker);
    await startControl(worker);

    const stream = await openStream(apiOrigin, user.cookie);
    expect(stream.status).toBe(200);
    if (stream.body === null) {
      throw new Error("the stream had no body");
    }
    const sink = collectSse(stream.body);
    const watchingSince = Date.now();
    await waitFor(
      () => sink.frames().length >= 1,
      () => "no first frame",
    );

    // WATCHING DOES NOT EXTEND THE HOLD. Her whole queue waits on a held
    // session (`claimNextApplyJob` allows one running job per user), and a
    // tab left open is a poor liveness signal, so the TTL is the TTL -- see
    // DEFAULT_HELD_SESSION_TTL_MS. Keep watching, keep the page repainting,
    // and it still ends on time.
    paintState = "dark";
    await waitFor(
      () => sink.events.some((event) => event.event === "ended"),
      () => `never told the viewer it ended: ${JSON.stringify(sink.events.map((e) => e.event))}`,
      20_000,
    );
    const elapsed = Date.now() - watchingSince;
    expect(elapsed).toBeGreaterThanOrEqual(2000);
    // A hold that the watching had extended would still be open here.
    expect(elapsed).toBeLessThan(12_000);
    await waitFor(
      () => sink.ended(),
      () => "the stream never closed after the session ended",
    );
    expect(worker.heldSessions.get(jobId)).toBeUndefined();

    // And the row says what happened, in step 1's own words.
    const finished = await findApplyJob(jobId);
    expect(finished?.status).toBe("failed");
    expect(finished?.error ?? "").toContain("Nothing was sent to the employer");
    expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
  }, 180_000);

  it("listens on loopback only, by default, and cannot be reached over this container's own network interface", async () => {
    // R3 FROM THE REVIEW. The loopback binding is one of the three things
    // worker-control.ts's header offers as the security story, and changing
    // the default to `0.0.0.0` left the entire suite green -- one silent edit
    // from serving a filled application form's pixels on a network
    // interface. Pinned two ways, neither of which is an echo of the
    // constant: the address is read back off the LISTENING SOCKET, and a
    // request over this container's real interface must be refused.
    //
    // `APPLYBOT_WORKER_CONTROL_HOST` can still widen it deliberately; that is
    // configuration, documented in .env.example. The DEFAULT is what this
    // pins.
    const worker = startWorker(120_000);
    const { user } = await holdAJob(worker);
    const surface = await startControl(worker);

    expect(surface.boundAddress).toBe("127.0.0.1");

    const external = Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .find((entry) => entry.family === "IPv4" && !entry.internal);
    if (external === undefined) {
      throw new Error("this container has no non-loopback IPv4 interface to test against");
    }
    // Control first: the same request over loopback works, so a refusal
    // below is the binding and not a broken request.
    const loopback = await fetch(
      `http://127.0.0.1:${surface.port}/held-session?userId=${encodeURIComponent(user.id)}`,
      { headers: { authorization: `Bearer ${CONTROL_TOKEN}` } },
    );
    expect(loopback.status).toBe(200);

    await expect(
      fetch(`http://${external.address}:${surface.port}/held-session?userId=x`, {
        headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow();
  }, 120_000);

  it("stops asking Chromium for frames while the viewer's socket is not being read", async () => {
    // R4 FROM THE REVIEW, and the property that justifies rejecting the push
    // transport outright (worker-control.ts's header). Acknowledging a frame
    // BEFORE it has reached the viewer left the whole suite green, so the
    // best architectural argument in this ticket rested on nothing.
    //
    // A RAW SOCKET, because no fetch-based client can simulate the thing that
    // matters: a viewer that has stopped reading. `socket.pause()` stops
    // draining the kernel buffer, the TCP window closes, and the worker's
    // `write()` stops draining -- which, with the ack behind the write, stops
    // Chromium. With the ack ahead of it, the worker keeps encoding and
    // buffering frames in its own heap (the review measured 347 frames and
    // 16MB against 62 frames and one pending ack).
    const worker = startWorker(120_000);
    const { user } = await holdAJob(worker);
    const surface = await startControl(worker);

    const socket = connect(surface.port, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      const countFrames = (): number =>
        Buffer.concat(chunks).toString("utf8").split("event: frame").length - 1;
      socket.write(
        `GET /held-session/screencast?userId=${encodeURIComponent(user.id)} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${CONTROL_TOKEN}\r\nAccept: text/event-stream\r\n\r\n`,
      );
      await waitFor(
        () => countFrames() >= 1,
        () => "the raw viewer never got a frame, so this test measures nothing",
      );
      expect(surface.activeScreencasts()).toBe(1);

      // SHE STOPS READING, and the page keeps repainting as fast as the
      // compositor will go.
      socket.pause();
      paintState = "flicker";
      await new Promise((resolve) => setTimeout(resolve, 4000));

      // Everything the worker managed to push lands once reading resumes.
      socket.resume();
      await new Promise((resolve) => setTimeout(resolve, 800));
      const delivered = countFrames();

      // THE CEILING. Same command, same machine, same 4-second window:
      //
      //   real code, machine quiet            95, 94
      //   real code, 8-core burn (load 5.3)   82
      //   MUTANT (`void onFrame(...)`), quiet 270
      //   MUTANT, under the same burn         173
      //
      // 140 sits 45 clear of the quiet real value and below the loaded
      // mutant.
      //
      // THE REASON IS THE PART WORTH KEEPING, because a ceiling derived from
      // the quiet real value alone -- 180, which is what stood here -- looks
      // right and admits the mutant exactly when the machine is busy, which
      // is when gates actually run. **The two halves of this test are bound
      // by different things and both fall under load, in opposite senses:**
      //
      //   * The real count is BUFFER-BOUND. ~94 frames is ~5.4MB, consistent
      //     with this machine's `tcp_rmem` max of 6MB plus `tcp_wmem` 4MB:
      //     the camera stops as soon as one write stops draining, so what
      //     arrives is whatever the kernel had already accepted. Under load
      //     it goes DOWN (82), so the assertion gets safer, never flaky-red.
      //   * The mutant's count is ENCODER-BOUND -- it is however many frames
      //     Chromium can encode in four seconds, with nothing throttling it.
      //     Under load that also goes DOWN (173), so too high a ceiling is
      //     flaky-GREEN: the suite passes and the property is gone.
      //
      // So the number to beat is the LOADED mutant, not the quiet one.
      //
      // The first attempt at this test used a FLAT colour flicker and
      // measured 190 with the real code, which would have pinned nothing:
      // a flat 1280x800 JPEG is tiny, so hundreds of frames fit in the
      // socket buffers before anything stalls. The dense changing text the
      // fixture now paints is what makes a stalled socket stall, and it is
      // also what a real form's frame costs the encoder.
      expect(delivered).toBeGreaterThanOrEqual(1);
      expect(delivered).toBeLessThan(140);
    } finally {
      paintState = "light";
      socket.destroy();
      await waitFor(
        () => surface.activeScreencasts() === 0,
        () => "the screencast outlived the raw viewer",
        10_000,
      );
    }
  }, 180_000);

  it("counts no screencast for a viewer who leaves before the stream begins", async () => {
    // The review's early-disconnect finding: the close listeners used to be
    // attached AFTER `await summarise()`, which reads `page.title()` off a
    // real employer page, so a viewer who left inside that window left
    // `activeScreencasts()` reading 1 with nobody watching until the hold was
    // released.
    //
    // A RAW SOCKET, AND A DESTROY RATHER THAN AN ABORT, because the first
    // version of this test used `fetch` + `AbortController` and pinned
    // NOTHING -- the mutant survived it, because aborting that early means
    // the request is often never sent at all and the handler never runs.
    // Writing the request bytes and destroying the socket immediately puts
    // them in the kernel, so the worker parses a real request whose peer is
    // already gone, which is exactly the window.
    const worker = startWorker(120_000);
    const { user } = await holdAJob(worker);
    const surface = await startControl(worker);

    const request = `GET /held-session/screencast?userId=${encodeURIComponent(user.id)} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${CONTROL_TOKEN}\r\nAccept: text/event-stream\r\n\r\n`;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const socket = connect(surface.port, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      socket.write(request);
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 120));
    }

    await waitFor(
      () => surface.activeScreencasts() === 0,
      () => `${surface.activeScreencasts()} screencast(s) left with nobody watching`,
      10_000,
    );

    // NON-VACUITY: the same request, read properly, really does produce a
    // counted screencast. Without this, a surface that answered nothing at
    // all would pass the assertion above.
    const live = connect(surface.port, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        live.once("connect", () => resolve());
        live.once("error", reject);
      });
      const chunks: Buffer[] = [];
      live.on("data", (chunk: Buffer) => chunks.push(chunk));
      live.write(request);
      await waitFor(
        () => Buffer.concat(chunks).toString("utf8").includes("event: held"),
        () => "the control surface never answered a properly-read request",
      );
      expect(surface.activeScreencasts()).toBe(1);
    } finally {
      live.destroy();
      await waitFor(
        () => surface.activeScreencasts() === 0,
        () => "the screencast outlived the control viewer",
        10_000,
      );
    }
  }, 120_000);

  it("abandons a worker that accepts the connection and never answers, when she looks away", async () => {
    // THE ONE THING `request.raw.on("close")` COVERS THAT NOTHING ELSE DOES,
    // and it took a surviving mutant to find out which one that was.
    //
    // Measured: removing BOTH of the route's abort paths changes nothing for
    // an ordinary viewer, because `pipeline` destroys its SOURCE when its
    // destination dies, which cancels the web stream, which closes the fetch
    // to the worker. So the AbortController is redundant for every case the
    // rest of this file exercises.
    //
    // It is not redundant HERE. If the worker accepts the request and never
    // responds, the route is parked on `await openHeldSessionScreencast(...)`
    // -- there is no pipeline yet to tear anything down, and the screencast
    // fetch deliberately carries no timeout (an event stream has no natural
    // length). Without the close handler, a viewer who gives up leaves that
    // request open against the worker for as long as the process lives.
    const connected: Array<{ closed: boolean }> = [];
    const hanging = createServer((request) => {
      const record = { closed: false };
      connected.push(record);
      request.on("close", () => {
        record.closed = true;
      });
      // Deliberately no response, ever.
    });
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const address = hanging.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a TCP address");
    }
    vi.stubEnv("APPLYBOT_WORKER_CONTROL_TOKEN", CONTROL_TOKEN);
    vi.stubEnv("APPLYBOT_WORKER_CONTROL_PORT", String(address.port));
    const user = await makeUser();

    try {
      const abort = new AbortController();
      const pending = fetch(`${apiOrigin}/applybot/held-session/stream`, {
        headers: { cookie: user.cookie, accept: "text/event-stream" },
        signal: abort.signal,
      }).catch(() => undefined);
      await waitFor(
        () => connected.length >= 1,
        () => "the API never reached the hanging worker",
      );
      expect(connected[0].closed).toBe(false);

      // She gives up and closes the tab.
      abort.abort();
      await pending;

      await waitFor(
        () => connected[0].closed,
        () => "the request to the hanging worker is still open",
        10_000,
      );
    } finally {
      hanging.closeAllConnections();
      await new Promise<void>((resolve) => hanging.close(() => resolve()));
    }
  }, 60_000);

  it("says something true when there is nothing to show", async () => {
    // (a) The worker is up and holding nothing.
    const worker = startWorker(120_000);
    await startControl(worker);
    const user = await makeUser();

    const idle = await fetch(`${apiOrigin}/applybot/held-session`, {
      headers: { cookie: user.cookie },
    });
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ held: null, workerReachable: true });
    const idleStream = await openStream(apiOrigin, user.cookie);
    expect(idleStream.status).toBe(404);
    expect(await idleStream.json()).toEqual({ error: "no_held_session" });

    // (b) The worker restarted, or is simply gone. Presence is still a 200 --
    // "ApplyBot is not running" is an answer, not a failure to answer -- and
    // the stream says so with a sentence rather than a silence.
    await control?.close();
    control = null;
    const down = await fetch(`${apiOrigin}/applybot/held-session`, {
      headers: { cookie: user.cookie },
    });
    expect(down.status).toBe(200);
    expect(await down.json()).toEqual({ held: null, workerReachable: false });
    const downStream = await openStream(apiOrigin, user.cookie);
    expect(downStream.status).toBe(503);
    expect((await downStream.json()) as { error: string; message: string }).toEqual({
      error: "worker_unreachable",
      message: "ApplyBot is not running right now.",
    });

    // (c) Nothing is configured at all -- no token, so the worker never
    // opened a port. Same two honest answers.
    vi.stubEnv("APPLYBOT_WORKER_CONTROL_TOKEN", "");
    const unconfigured = await fetch(`${apiOrigin}/applybot/held-session`, {
      headers: { cookie: user.cookie },
    });
    expect(await unconfigured.json()).toEqual({ held: null, workerReachable: false });
    const unconfiguredStream = await openStream(apiOrigin, user.cookie);
    expect(unconfiguredStream.status).toBe(503);
  }, 120_000);

  it("starts the frames again for a viewer who comes back", async () => {
    const worker = startWorker(120_000);
    const { user, jobId } = await holdAJob(worker);
    await startControl(worker);

    const surface = control;
    if (surface === null) {
      throw new Error("expected a control surface");
    }
    const first = await openStream(apiOrigin, user.cookie);
    if (first.body === null) {
      throw new Error("no body");
    }
    const firstSink = collectSse(first.body);
    await waitFor(
      () => firstSink.frames().length >= 1,
      () => "the first viewer got no frame",
    );
    expect(surface.activeScreencasts()).toBe(1);
    await firstSink.stop();

    // CLOSING THE VIEW STOPS THE SCREENCAST, asserted at the far end of the
    // chain rather than at the near end. From the client there is nothing to
    // see -- frames stop arriving at a viewer who left whether or not the
    // camera was turned off -- so this reads the worker's own count. A
    // mutation that removed BOTH of the route's abort paths passed every
    // other assertion in this file and fails here.
    await waitFor(
      () => surface.activeScreencasts() === 0,
      () => `the worker is still streaming ${surface.activeScreencasts()} screencast(s)`,
      10_000,
    );

    const second = await openStream(apiOrigin, user.cookie);
    expect(second.status).toBe(200);
    if (second.body === null) {
      throw new Error("no body");
    }
    const secondSink = collectSse(second.body);
    await waitFor(
      () => secondSink.frames().length >= 1,
      () => "the returning viewer got no frame",
    );
    // Step 1's hold is untouched by any of this watching.
    expect(worker.heldSessions.get(jobId)).toBeDefined();
    await secondSink.stop();
    expect(server.requestsTo("POST", "/apply")).toHaveLength(0);
  }, 180_000);
});
