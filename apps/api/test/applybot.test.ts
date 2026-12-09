/// <reference lib="dom" />
// (DOM types: pixelAt() below runs code inside the browser page.)
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, type Cookie, chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_APPLYBOT_CONCURRENCY,
  parseConcurrency,
  warnOnOverriddenKeys,
} from "../scripts/applybot-env.js";
import { assertNavigableUrl, screenshotPathFor } from "../src/applybot/browser-job.js";
import {
  type ApplyJob,
  claimNextApplyJob,
  enqueueApplyJob,
  failStaleRunningApplyJobs,
  findApplyJob,
  markApplyJobSucceeded,
} from "../src/applybot/jobs.js";
import { type ApplyBotWorker, createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// ApplyBot walking skeleton (ticket fb67794): the Postgres-backed job queue
// (src/applybot/jobs.ts) and the worker that opens each job's URL in its
// own Playwright browser context (src/applybot/worker.ts, browser-job.ts).
//
// Needs a real, migrated Postgres (same as test/db.test.ts) AND Playwright's
// headless Chromium installed (the Dockerfile does this; on an existing
// container: `pnpm --filter @friendly-job-finder/api exec playwright
// install --with-deps --only-shell chromium`).
//
// Job URLs point at a local HTTP server started by this file, never a
// third-party site, so the test is deterministic and offline.
// --------------------------------------------------------------------------

const pool = getPool();
const API_DIR = new URL("..", import.meta.url).pathname;

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM applybot_jobs LIMIT 0");
  } catch (err) {
    throw new Error(
      `applybot.test.ts needs a real, migrated Postgres: ${(err as Error).message}. See test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "applications", "applybot_jobs"]);
});

afterAll(async () => {
  await closePool();
});

let emailCounter = 0;
async function makeUserWithApplication(jobUrl: string | null): Promise<{
  userId: string;
  applicationId: string;
}> {
  emailCounter++;
  const user = await createUser(`applybot-${emailCounter}@example.com`);
  const app = await createApplication({
    userId: user.id,
    company: `Co ${emailCounter}`,
    role: "Engineer",
    jobUrl,
  });
  return { userId: user.id, applicationId: app.id };
}

async function addApplication(userId: string, jobUrl: string | null): Promise<string> {
  emailCounter++;
  const app = await createApplication({
    userId,
    company: `Co ${emailCounter}`,
    role: "Engineer",
    jobUrl,
  });
  return app.id;
}

async function enqueued(userId: string, applicationId: string): Promise<ApplyJob> {
  const outcome = await enqueueApplyJob(userId, applicationId);
  if (outcome.kind !== "enqueued") {
    throw new Error(`expected enqueued, got ${outcome.kind}`);
  }
  return outcome.job;
}

async function waitForFinished(jobId: string, timeoutMs = 30_000): Promise<ApplyJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await findApplyJob(jobId);
    if (job && (job.status === "succeeded" || job.status === "failed")) {
      return job;
    }
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} still ${job?.status} after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("APPLYBOT_CONCURRENCY parsing", () => {
  it("accepts a positive integer", () => {
    expect(parseConcurrency("1")).toBe(1);
    expect(parseConcurrency("4")).toBe(4);
    expect(parseConcurrency(" 8 ")).toBe(8);
  });

  it("falls back to the default for anything that is not a positive integer", () => {
    expect(DEFAULT_APPLYBOT_CONCURRENCY).toBe(2);
    for (const raw of [
      undefined,
      "",
      "  ",
      "abc",
      "0",
      "-1",
      "1.5",
      "2e1",
      "0x4",
      "Infinity",
      "NaN",
      "99999999999999999999",
    ]) {
      expect(parseConcurrency(raw), JSON.stringify(raw)).toBe(DEFAULT_APPLYBOT_CONCURRENCY);
    }
  });
});

describe("warnOnOverriddenKeys", () => {
  it("stays silent when nothing was overridden", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      warnOnOverriddenKeys([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("names every overridden key when warning (parity with scripts/dev.ts)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      warnOnOverriddenKeys(["POSTGRES_HOST", "ANTHROPIC_API_KEY"]);
      expect(warn).toHaveBeenCalledTimes(1);
      const [message] = warn.mock.calls[0];
      expect(message).toContain("POSTGRES_HOST");
      expect(message).toContain("ANTHROPIC_API_KEY");
      expect(message).toContain("75235c3");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Playwright install", () => {
  it("the Dockerfile's PLAYWRIGHT_VERSION matches the playwright version apps/api pins and installs", () => {
    const dockerfile = readFileSync(path.join(API_DIR, "../../Dockerfile"), "utf8");
    const dockerVersion = dockerfile.match(/^ENV PLAYWRIGHT_VERSION=(\S+)$/m)?.[1];
    const pkg = JSON.parse(readFileSync(path.join(API_DIR, "package.json"), "utf8"));
    const require = createRequire(import.meta.url);
    const installed = require("playwright/package.json").version;
    expect(dockerVersion).toBeDefined();
    expect(pkg.dependencies.playwright).toBe(dockerVersion);
    expect(installed).toBe(dockerVersion);
  });

  it("a real headless Chromium launches in this container", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent("<title>launched</title>");
      expect(await page.title()).toBe("launched");
    } finally {
      await browser.close();
    }
  });
});

describe("applybot job queue", () => {
  it("enqueues only the user's own application, and only once while active", async () => {
    const a = await makeUserWithApplication("https://example.com/a");
    const b = await makeUserWithApplication("https://example.com/b");

    const first = await enqueueApplyJob(a.userId, a.applicationId);
    expect(first.kind).toBe("enqueued");

    const again = await enqueueApplyJob(a.userId, a.applicationId);
    expect(again.kind).toBe("already-active");
    if (first.kind === "enqueued" && again.kind === "already-active") {
      expect(again.job.id).toBe(first.job.id);
    }

    // B's application, A's user id: refused, nothing inserted.
    expect((await enqueueApplyJob(a.userId, b.applicationId)).kind).toBe("not-found");
    const count = await pool.query("SELECT count(*)::int AS n FROM applybot_jobs");
    expect(count.rows[0].n).toBe(1);
  });

  it("can enqueue the same application again once its previous job finished", async () => {
    const a = await makeUserWithApplication("https://example.com/a");
    const job = await enqueued(a.userId, a.applicationId);
    expect((await claimNextApplyJob())?.id).toBe(job.id);
    await markApplyJobSucceeded(job.id, {
      screenshotPath: "/x.png",
      finalUrl: "https://example.com/a",
      pageTitle: "",
      httpStatus: 200,
    });
    expect((await enqueueApplyJob(a.userId, a.applicationId)).kind).toBe("enqueued");
  });

  it("runs at most one job per user at a time; other users' jobs are claimed around a busy user", async () => {
    const a = await makeUserWithApplication("https://example.com/a1");
    const a2 = await addApplication(a.userId, "https://example.com/a2");
    const b = await makeUserWithApplication("https://example.com/b1");
    const jobA1 = await enqueued(a.userId, a.applicationId);
    const jobA2 = await enqueued(a.userId, a2);
    const jobB1 = await enqueued(b.userId, b.applicationId);

    const first = await claimNextApplyJob();
    const second = await claimNextApplyJob();
    expect(first?.id).toBe(jobA1.id);
    expect(first?.jobUrl).toBe("https://example.com/a1");
    // A is busy, so B's (newer) job goes next, not A's second one.
    expect(second?.id).toBe(jobB1.id);
    expect(await claimNextApplyJob()).toBeNull();

    await markApplyJobSucceeded(jobA1.id, {
      screenshotPath: "/x.png",
      finalUrl: "https://example.com/a1",
      pageTitle: "",
      httpStatus: 200,
    });
    expect((await claimNextApplyJob())?.id).toBe(jobA2.id);
  });

  it("concurrent claimers never claim the same job or two jobs for one user", async () => {
    const users = await Promise.all([1, 2, 3].map(() => makeUserWithApplication(null)));
    for (const user of users) {
      await enqueued(user.userId, user.applicationId);
      for (let i = 0; i < 3; i++) {
        await enqueued(user.userId, await addApplication(user.userId, null));
      }
    }

    const claims = await Promise.all(Array.from({ length: 12 }, () => claimNextApplyJob()));
    const claimed = claims.filter((c) => c !== null);
    expect(new Set(claimed.map((c) => c.id)).size).toBe(claimed.length);
    expect(new Set(claimed.map((c) => c.userId)).size).toBe(claimed.length);
    const running = await pool.query(
      "SELECT user_id, count(*)::int AS n FROM applybot_jobs WHERE status = 'running' GROUP BY user_id",
    );
    expect(running.rows.every((row) => row.n === 1)).toBe(true);
  });

  it("fails jobs left running past the stale threshold, which frees that user's queue", async () => {
    const a = await makeUserWithApplication("https://example.com/a1");
    const a2 = await addApplication(a.userId, "https://example.com/a2");
    const stuck = await enqueued(a.userId, a.applicationId);
    const next = await enqueued(a.userId, a2);
    expect((await claimNextApplyJob())?.id).toBe(stuck.id);
    expect(await claimNextApplyJob()).toBeNull(); // blocked behind the stuck one

    expect(await failStaleRunningApplyJobs(60_000)).toBe(0); // not old enough yet
    await pool.query(
      "UPDATE applybot_jobs SET started_at = now() - interval '2 minutes' WHERE id = $1",
      [stuck.id],
    );
    expect(await failStaleRunningApplyJobs(60_000)).toBe(1);

    const reaped = await findApplyJob(stuck.id);
    expect(reaped?.status).toBe("failed");
    expect(reaped?.error).toMatch(/abandoned/);
    expect((await claimNextApplyJob())?.id).toBe(next.id);
  });
});

describe("applybot browser-job guards", () => {
  it("only http(s) URLs reach the browser", () => {
    expect(assertNavigableUrl("https://example.com/x").href).toBe("https://example.com/x");
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "nope"]) {
      expect(() => assertNavigableUrl(bad)).toThrow();
    }
  });

  it("screenshot paths are built only from uuids", () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expect(screenshotPathFor("/shots", { jobId: id, userId: id, applicationId: id })).toBe(
      `/shots/${id}/${id}/${id}.png`,
    );
    expect(() =>
      screenshotPathFor("/shots", { jobId: id, userId: "..", applicationId: id }),
    ).toThrow(/not a uuid/);
  });
});

// --------------------------------------------------------------------------
// The isolation claim, end to end: real queue rows, the real worker, real
// Chromium, a real local HTTP server.
//
// Each job page (/job/<group>/<expected>/<who>):
//   - sets a cookie named after its own user (seen_<who>),
//   - reads then writes localStorage "owner", and puts what it read in the
//     page title,
//   - paints the whole page one colour per user,
//   - embeds an image (/hold/...) the server withholds until <expected>
//     jobs of that group have ALL requested it. A page's `load` (which the
//     worker waits for) cannot fire before that, so both jobs are provably
//     in flight at once, and both pages' cookies and localStorage writes
//     already happened, before either job takes its screenshot.
// If the two jobs shared a context, each would see the other's cookie, and
// one of them would read the other's localStorage value.
// --------------------------------------------------------------------------

const COLORS: Record<string, [number, number, number]> = {
  a: [220, 20, 60],
  b: [30, 144, 255],
};

interface HoldGroup {
  arrived: Set<string>;
  release: Array<() => void>;
  timedOut: boolean;
}

interface JobServer {
  origin: string;
  /** Cookie header the browser sent on each request, by path. */
  cookiesByPath: Map<string, string>;
  groups: Map<string, HoldGroup>;
  close: () => Promise<void>;
}

async function startJobServer(): Promise<JobServer> {
  const cookiesByPath = new Map<string, string>();
  const groups = new Map<string, HoldGroup>();

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://x");
    cookiesByPath.set(url.pathname, req.headers.cookie ?? "");
    const [, kind, group, expectedText, who] = url.pathname.split("/");
    const expected = Number(expectedText);

    if (kind === "redirect") {
      res.writeHead(302, { location: url.searchParams.get("to") ?? "/" });
      res.end();
      return;
    }

    if (kind === "job") {
      const [r, g, b] = COLORS[who] ?? [128, 128, 128];
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": `seen_${who}=1; Path=/`,
      });
      res.end(`<!doctype html>
<html><head><title>loading</title>
<style>html,body{margin:0;height:100%;background:rgb(${r},${g},${b})}</style></head>
<body>
<script>
  const prev = localStorage.getItem("owner");
  localStorage.setItem("owner", ${JSON.stringify(who)});
  document.title = "job-${who} prev=" + (prev ?? "none");
</script>
<img src="/hold/${group}/${expected}/${who}" width="1" height="1">
</body></html>`);
      return;
    }

    if (kind === "hold") {
      let state = groups.get(group);
      if (!state) {
        state = { arrived: new Set(), release: [], timedOut: false };
        groups.set(group, state);
      }
      const holdGroup = state;
      const respond = () => {
        res.writeHead(200, { "content-type": "image/gif" });
        res.end(Buffer.from("R0lGODlhAQABAAAAACw=", "base64"));
      };
      holdGroup.arrived.add(who);
      holdGroup.release.push(respond);
      if (holdGroup.arrived.size >= expected) {
        for (const release of holdGroup.release.splice(0)) release();
      } else {
        setTimeout(() => {
          if (holdGroup.release.length > 0) {
            holdGroup.timedOut = true;
            for (const release of holdGroup.release.splice(0)) release();
          }
        }, 10_000);
      }
      return;
    }

    res.writeHead(404);
    res.end();
  }

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    cookiesByPath,
    groups,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Reads one pixel of a PNG by drawing it onto a canvas in a scratch page. */
async function pixelAt(
  browser: Browser,
  pngPath: string,
  x: number,
  y: number,
): Promise<[number, number, number]> {
  const page = await browser.newPage();
  try {
    const base64 = (await readFile(pngPath)).toString("base64");
    return await page.evaluate(
      async ({ base64, x, y }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${base64}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no 2d context");
        ctx.drawImage(img, 0, 0);
        const [r, g, b] = ctx.getImageData(x, y, 1, 1).data;
        return [r, g, b] as [number, number, number];
      },
      { base64, x, y },
    );
  } finally {
    await page.close();
  }
}

describe("applybot worker: concurrent jobs for different users are isolated", () => {
  let server: JobServer;
  let screenshotDir: string;
  let worker: ApplyBotWorker | null = null;
  let inspectBrowser: Browser;
  let deadPort: number;
  // What each job's own context held just before it was closed, by page URL.
  const contextState = new Map<string, { cookies: Cookie[]; owner: string | null }>();

  beforeAll(async () => {
    server = await startJobServer();
    // A port nothing listens on: bind one, note it, close it.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    inspectBrowser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await inspectBrowser?.close();
    await server?.close();
  });

  beforeEach(async () => {
    screenshotDir = await mkdtemp(path.join(tmpdir(), "applybot-test-"));
    contextState.clear();
    worker = createApplyBotWorker({
      screenshotDir,
      concurrency: 2,
      pollIntervalMs: 25,
      navigationTimeoutMs: 20_000,
      chromiumSandbox: TEST_CHROMIUM_SANDBOX,
      logger: { info: () => {}, error: () => {} },
      // The job server is on loopback, which the SSRF filter (ticket
      // bdc2f63) blocks; let exactly its port (and the dead port below)
      // through, as test/applybot-egress.test.ts does.
      egress: {
        unsafeAllowedAddresses: [new URL(server.origin).host, `127.0.0.1:${deadPort}`],
      },
      beforeClose: async (context, page) => {
        contextState.set(page.url(), {
          cookies: await context.cookies(),
          owner: await page.evaluate(() => localStorage.getItem("owner")),
        });
      },
    });
  });

  afterEach(async () => {
    await worker?.stop();
    worker = null;
    await rm(screenshotDir, { recursive: true, force: true });
  });

  it("two users' jobs run at the same time, each in its own context, each with its own screenshot", async () => {
    const urlA = `${server.origin}/job/round1/2/a`;
    const urlB = `${server.origin}/job/round1/2/b`;
    const userA = await makeUserWithApplication(urlA);
    const userB = await makeUserWithApplication(urlB);
    const [jobA, jobB] = await Promise.all([
      enqueued(userA.userId, userA.applicationId),
      enqueued(userB.userId, userB.applicationId),
    ]);

    worker?.start();
    const [doneA, doneB] = await Promise.all([waitForFinished(jobA.id), waitForFinished(jobB.id)]);

    expect(doneA.error).toBeNull();
    expect(doneB.error).toBeNull();
    expect(doneA.status).toBe("succeeded");
    expect(doneB.status).toBe("succeeded");

    // Both were in flight together (the barrier released on arrivals, not
    // its timeout).
    expect(server.groups.get("round1")?.timedOut).toBe(false);
    expect(server.groups.get("round1")?.arrived).toEqual(new Set(["a", "b"]));

    // Each result is its own job's page.
    expect(doneA.result?.finalUrl).toBe(urlA);
    expect(doneB.result?.finalUrl).toBe(urlB);
    expect(doneA.result?.httpStatus).toBe(200);
    // localStorage: each page saw an empty store, not the other user's write.
    expect(doneA.result?.pageTitle).toBe("job-a prev=none");
    expect(doneB.result?.pageTitle).toBe("job-b prev=none");

    // Cookies: each context holds only its own user's cookie, even though
    // both pages had set theirs before either context was inspected.
    expect(contextState.get(urlA)?.cookies.map((c) => c.name)).toEqual(["seen_a"]);
    expect(contextState.get(urlB)?.cookies.map((c) => c.name)).toEqual(["seen_b"]);
    expect(contextState.get(urlA)?.owner).toBe("a");
    expect(contextState.get(urlB)?.owner).toBe("b");
    // And the server never saw one user's cookie on the other's request.
    expect(server.cookiesByPath.get("/hold/round1/2/a")).not.toContain("seen_b");
    expect(server.cookiesByPath.get("/hold/round1/2/b")).not.toContain("seen_a");

    // Screenshots: separate files under each user's own directory, and each
    // shows its own user's page colour.
    const shotA = doneA.result?.screenshotPath ?? "";
    const shotB = doneB.result?.screenshotPath ?? "";
    expect(shotA).toBe(
      path.join(screenshotDir, userA.userId, userA.applicationId, `${jobA.id}.png`),
    );
    expect(shotB).toBe(
      path.join(screenshotDir, userB.userId, userB.applicationId, `${jobB.id}.png`),
    );
    expect((await readFile(shotA)).subarray(1, 4).toString()).toBe("PNG");
    expect(await pixelAt(inspectBrowser, shotA, 640, 400)).toEqual(COLORS.a);
    expect(await pixelAt(inspectBrowser, shotB, 640, 400)).toEqual(COLORS.b);
  }, 60_000);

  it("a later job starts from a blank context, even for the same user", async () => {
    const first = `${server.origin}/job/seq1/1/a`;
    const userA = await makeUserWithApplication(first);
    const firstJob = await enqueued(userA.userId, userA.applicationId);
    worker?.start();
    expect((await waitForFinished(firstJob.id)).status).toBe("succeeded");

    const second = `${server.origin}/job/seq2/1/a`;
    const secondApp = await addApplication(userA.userId, second);
    const secondJob = await enqueued(userA.userId, secondApp);
    const done = await waitForFinished(secondJob.id);

    expect(done.status).toBe("succeeded");
    // No cookie from the first job was sent, and localStorage was empty.
    expect(server.cookiesByPath.get("/job/seq2/1/a")).toBe("");
    expect(done.result?.pageTitle).toBe("job-a prev=none");
  }, 60_000);

  it("a failing job is recorded as failed and does not stop the next one", async () => {
    const bad = await makeUserWithApplication(`http://127.0.0.1:${deadPort}/gone`);
    const noUrl = await makeUserWithApplication(null);
    const badScheme = await makeUserWithApplication("file:///etc/passwd");
    const good = await makeUserWithApplication(`${server.origin}/job/after-fail/1/b`);
    const badJob = await enqueued(bad.userId, bad.applicationId);
    const noUrlJob = await enqueued(noUrl.userId, noUrl.applicationId);
    const schemeJob = await enqueued(badScheme.userId, badScheme.applicationId);
    const goodJob = await enqueued(good.userId, good.applicationId);

    worker?.start();
    const failed = await waitForFinished(badJob.id);
    expect(failed.status).toBe("failed");
    // The connection is now made by the job's egress proxy, which reports
    // the refusal itself (as a 502 the browser job turns into a failure).
    expect(failed.error).toMatch(/ECONNREFUSED/);
    expect((await waitForFinished(noUrlJob.id)).error).toBe("application has no job URL");
    expect((await waitForFinished(schemeJob.id)).error).toMatch(/scheme file: is not allowed/);
    expect((await waitForFinished(goodJob.id)).status).toBe("succeeded");
  }, 60_000);

  it("a job whose URL redirects to an internal address fails outright (ticket bdc2f63)", async () => {
    // Allowed job server -> 302 -> the cloud metadata address.
    const redirecting = `${server.origin}/redirect?to=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}`;
    const user = await makeUserWithApplication(redirecting);
    const job = await enqueued(user.userId, user.applicationId);
    worker?.start();
    const done = await waitForFinished(job.id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/refused to reach an internal address.*169\.254\.169\.254/);
    expect(done.result).toBeNull();
  }, 60_000);
});
