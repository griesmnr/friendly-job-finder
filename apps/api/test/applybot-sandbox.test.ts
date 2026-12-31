import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseChromiumSandboxMode } from "../scripts/applybot-env.js";
import { APPLYBOT_WORKER_USER, isRoot, lookupUser } from "../scripts/applybot-privileges.js";
import {
  ChromiumSandboxUnavailableError,
  WEBRTC_POLICY_FLAG,
  chromiumEnvironment,
  launchFilteredChromium,
} from "../src/applybot/browser-job.js";
import {
  ChromiumSandboxError,
  type ProcInfo,
  assertRenderersSandboxed,
  parseProcStatus,
  readProcTable,
  verifyRenderersSandboxed,
} from "../src/applybot/chromium-sandbox.js";
import { enqueueApplyJob, findApplyJob } from "../src/applybot/jobs.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
import { TEST_CHROMIUM_SANDBOX } from "./helpers/chromium-sandbox-mode.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Chromium's OS sandbox for ApplyBot (ticket 88c8cc0).
//
// What CAN and CANNOT be shown from inside the dev container: the
// container runs under Docker's default seccomp profile, which denies
// creating namespaces, so a really-sandboxed Chromium cannot start here
// (that is what docker/seccomp-chromium.json fixes, at container launch,
// which a test cannot do from inside). So these tests prove:
//   - the verifier's logic, on process tables shaped like a sandboxed and
//     an unsandboxed Chromium (synthetic, per the kernel's documented
//     /proc fields);
//   - the verifier rejects a REAL unsandboxed Chromium on this machine
//     even with its tell-tale --no-sandbox argument hidden, so it is not
//     vacuous;
//   - the default ("required") NEVER yields an unsandboxed browser: it
//     either fails, or returns one the verifier independently passes;
//   - the worker fails jobs, rather than running them, when the sandbox is
//     required and unavailable;
//   - the worker's privilege drop really leaves root, irreversibly;
//   - the deployment config (compose, seccomp profile, Dockerfile) says
//     what the code depends on.
// --------------------------------------------------------------------------

const API_DIR = new URL("..", import.meta.url).pathname;
const REPO_DIR = path.resolve(API_DIR, "../..");
const execFileAsync = promisify(execFile);

function status(fields: {
  ppid: number;
  nspid: string;
  seccomp?: number;
  filters?: number;
  nnp?: 0 | 1;
}): string {
  return [
    "Name:\tchrome-headless",
    "State:\tS (sleeping)",
    `PPid:\t${fields.ppid}`,
    "Uid:\t999\t999\t999\t999",
    `NSpid:\t${fields.nspid}`,
    `NoNewPrivs:\t${fields.nnp ?? 0}`,
    `Seccomp:\t${fields.seccomp ?? 2}`,
    `Seccomp_filters:\t${fields.filters ?? 1}`,
    "Speculation_Store_Bypass:\tthread vulnerable",
    "",
  ].join("\n");
}

const MARKER = "--applybot-launch-id=test-marker";
const EXE = "/opt/ms-playwright/chrome-headless-shell";

function proc(pid: number, s: string, cmdline: string): ProcInfo {
  const info = parseProcStatus(pid, s, cmdline);
  if (info === null) {
    throw new Error("fixture did not parse");
  }
  return info;
}

/** Shaped like a sandboxed Chromium: zygote/renderer in a nested PID ns, +1 seccomp filter. */
function sandboxedTable(overrides: { renderer?: Partial<Parameters<typeof status>[0]> } = {}) {
  return [
    proc(100, status({ ppid: 1, nspid: "100" }), "node\0worker.ts\0"),
    proc(
      200,
      status({ ppid: 100, nspid: "200" }),
      `${EXE}\0--headless\0${WEBRTC_POLICY_FLAG}\0${MARKER}\0`,
    ),
    proc(210, status({ ppid: 200, nspid: "210 1", nnp: 1 }), `${EXE} --type=zygote`),
    proc(
      220,
      status({ ppid: 210, nspid: "220 2", nnp: 1, filters: 2, ...overrides.renderer }),
      `${EXE} --type=renderer --lang=en-US`,
    ),
    proc(230, status({ ppid: 200, nspid: "230" }), `${EXE} --type=utility`),
  ];
}

describe("chromium sandbox verifier (/proc logic)", () => {
  it("parses the /proc/<pid>/status fields it relies on", () => {
    const info = parseProcStatus(
      7,
      status({ ppid: 3, nspid: "7 1", nnp: 1, filters: 2 }),
      "a\0b\0",
    );
    expect(info).toEqual({
      pid: 7,
      ppid: 3,
      cmdline: "a\0b\0",
      pidNamespaceDepth: 2,
      seccompMode: 2,
      seccompFilters: 2,
      noNewPrivs: true,
    });
    // No Seccomp_filters line (kernel < 5.9): counts as 0, so it cannot pass.
    const old = parseProcStatus(7, "PPid:\t3\nNSpid:\t7 1\nSeccomp:\t2\nNoNewPrivs:\t1\n", "");
    expect(old?.seccompFilters).toBe(0);
    expect(parseProcStatus(7, "garbage", "")).toBeNull();
  });

  it("passes a sandboxed renderer: own PID namespace and an extra seccomp filter", () => {
    expect(assertRenderersSandboxed(sandboxedTable(), MARKER)).toBe(1);
  });

  it.each([
    ["no own PID namespace", { nspid: "220" }, /not in its own PID namespace/],
    ["only the container's seccomp filter", { filters: 1 }, /no Chromium seccomp-bpf filter/],
    ["no seccomp at all", { seccomp: 0, filters: 0 }, /no Chromium seccomp-bpf filter/],
    ["NoNewPrivs unset", { nnp: 0 as const }, /NoNewPrivs not set/],
  ])("rejects a renderer with %s", (_name, renderer, error) => {
    expect(() => assertRenderersSandboxed(sandboxedTable({ renderer }), MARKER)).toThrow(error);
  });

  it("rejects --no-sandbox on the browser or a renderer", () => {
    const table = sandboxedTable();
    const browser = table[1] as ProcInfo;
    browser.cmdline = `${browser.cmdline}--no-sandbox\0`;
    expect(() => assertRenderersSandboxed(table, MARKER)).toThrow(/--no-sandbox/);

    const table2 = sandboxedTable();
    const renderer = table2[3] as ProcInfo;
    renderer.cmdline = `${renderer.cmdline} --no-sandbox`;
    expect(() => assertRenderersSandboxed(table2, MARKER)).toThrow(/--no-sandbox/);
  });

  it("rejects when there is no renderer to inspect, or the browser cannot be identified", () => {
    const noRenderer = sandboxedTable().filter((p) => p.pid !== 220);
    expect(() => assertRenderersSandboxed(noRenderer, MARKER)).toThrow(/no renderer/);
    expect(() => assertRenderersSandboxed(sandboxedTable(), "--applybot-launch-id=other")).toThrow(
      /found 0/,
    );
    const twice = [...sandboxedTable(), { ...(sandboxedTable()[1] as ProcInfo), pid: 999 }];
    expect(() => assertRenderersSandboxed(twice, MARKER)).toThrow(/found 2/);
  });

  it("judges only THIS browser's renderers, not another Chromium's", () => {
    const other = [
      proc(300, status({ ppid: 100, nspid: "300" }), `${EXE}\0--no-sandbox\0`),
      proc(310, status({ ppid: 300, nspid: "310" }), `${EXE} --type=renderer --no-sandbox`),
    ];
    // Another unsandboxed browser in the same process does not fail ours...
    expect(assertRenderersSandboxed([...sandboxedTable(), ...other], MARKER)).toBe(1);
    // ...and a sandboxed one elsewhere cannot vouch for ours.
    const ours = sandboxedTable({ renderer: { nspid: "220", filters: 1 } });
    const sandboxedElsewhere = sandboxedTable().map((p) => ({
      ...p,
      pid: p.pid + 1000,
      ppid: p.ppid === 1 ? 1 : p.ppid + 1000,
      cmdline: p.cmdline.replace(MARKER, "--applybot-launch-id=elsewhere"),
    }));
    expect(() => assertRenderersSandboxed([...ours, ...sandboxedElsewhere], MARKER)).toThrow(
      /renderer pid 220/,
    );
  });

  it("classifies only a not-yet-filtered renderer (or none visible yet) as transient", () => {
    const transient = (fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        return (err as ChromiumSandboxError).transient;
      }
      throw new Error("expected a ChromiumSandboxError");
    };
    // Mid-startup: argv already says renderer, seccomp/NoNewPrivs not yet set.
    const starting = { filters: 1, nnp: 0 as const };
    expect(
      transient(() => assertRenderersSandboxed(sandboxedTable({ renderer: starting }), MARKER)),
    ).toBe(true);
    const none = sandboxedTable().filter((p) => p.pid !== 220);
    expect(transient(() => assertRenderersSandboxed(none, MARKER))).toBe(true);
    // Never transient: no PID namespace (fixed at fork), --no-sandbox, or
    // not being able to identify the browser.
    for (const renderer of [{ nspid: "220" }, { nspid: "220", filters: 1, nnp: 0 as const }]) {
      expect(transient(() => assertRenderersSandboxed(sandboxedTable({ renderer }), MARKER))).toBe(
        false,
      );
    }
    const flagged = sandboxedTable();
    (flagged[3] as ProcInfo).cmdline += " --no-sandbox";
    expect(transient(() => assertRenderersSandboxed(flagged, MARKER))).toBe(false);
    expect(transient(() => assertRenderersSandboxed(sandboxedTable(), "--other"))).toBe(false);
    // A starting renderer next to a permanently bad one: permanent wins,
    // whichever comes first.
    const mixed = [
      ...sandboxedTable({ renderer: starting }),
      proc(240, status({ ppid: 210, nspid: "240" }), `${EXE} --type=renderer`),
    ];
    expect(transient(() => assertRenderersSandboxed(mixed, MARKER))).toBe(false);
  });

  it("verifyRenderersSandboxed waits out a renderer installing its filter, then passes", async () => {
    const reads = [
      sandboxedTable({ renderer: { filters: 1, nnp: 0 } }),
      sandboxedTable({ renderer: { filters: 1 } }),
      sandboxedTable(),
    ];
    let calls = 0;
    const n = await verifyRenderersSandboxed(MARKER, {
      delayMs: 1,
      readProcs: async () => reads[calls++] as ProcInfo[],
    });
    expect(n).toBe(1);
    expect(calls).toBe(3);
  });

  it("verifyRenderersSandboxed gives up after its attempts on a renderer that never gets a filter", async () => {
    let calls = 0;
    const verdict = verifyRenderersSandboxed(MARKER, {
      attempts: 4,
      delayMs: 1,
      readProcs: async () => {
        calls++;
        return sandboxedTable({ renderer: { filters: 1 } });
      },
    });
    await expect(verdict).rejects.toThrow(/no Chromium seccomp-bpf filter/);
    expect(calls).toBe(4);
  });

  it("verifyRenderersSandboxed never retries a permanent failure", async () => {
    let calls = 0;
    const verdict = verifyRenderersSandboxed(MARKER, {
      delayMs: 1,
      readProcs: async () => {
        calls++;
        // Would pass on a later read if it were retried.
        return calls === 1 ? sandboxedTable({ renderer: { nspid: "220" } }) : sandboxedTable();
      },
    });
    await expect(verdict).rejects.toThrow(/not in its own PID namespace/);
    expect(calls).toBe(1);
  });

  it("verifyRenderersSandboxed's default window is short (under a second)", async () => {
    let calls = 0;
    const started = Date.now();
    await expect(
      verifyRenderersSandboxed(MARKER, {
        readProcs: async () => {
          calls++;
          return sandboxedTable({ renderer: { filters: 1 } });
        },
      }),
    ).rejects.toThrow(ChromiumSandboxError);
    expect(calls).toBe(5);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("rejects a REAL unsandboxed Chromium on this machine, even with --no-sandbox hidden", async () => {
    const marker = `--applybot-launch-id=${randomUUID()}`;
    const browser = await chromium.launch({ headless: true, args: [marker] });
    try {
      const page = await browser.newPage();
      await page.setContent("<title>x</title>");
      const table = await readProcTable();
      expect(() => assertRenderersSandboxed(table, marker)).toThrow(/--no-sandbox/);
      // Strip the argument so the verdict has to come from the kernel's view
      // (namespaces, seccomp filters) of the real renderer processes.
      const hidden = table.map((p) => ({
        ...p,
        cmdline: p.cmdline.replace(/(^|[\0 ])--no-sandbox(?=[\0 ]|$)/g, "$1--x"),
      }));
      expect(() => assertRenderersSandboxed(hidden, marker)).toThrow(
        /renderer pid \d+: not in its own PID namespace.*no Chromium seccomp-bpf filter/,
      );
    } finally {
      await browser.close();
    }
  });
});

describe("launchFilteredChromium sandbox modes", () => {
  it('defaults to "required" and never returns an unsandboxed browser', async () => {
    let browser: Awaited<ReturnType<typeof launchFilteredChromium>> | null = null;
    try {
      browser = await launchFilteredChromium();
    } catch (err) {
      // The dev container today: root, and no namespaces. Fails closed.
      expect(err).toBeInstanceOf(ChromiumSandboxUnavailableError);
      expect((err as Error).message).toMatch(
        isRoot() ? /running as root/ : /No usable sandbox|not active/,
      );
      return;
    }
    // A sandbox-capable environment: check independently of the launcher.
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.setContent("<title>x</title>");
      const browserProcs = (await readProcTable()).filter((p) =>
        p.cmdline.includes("--applybot-launch-id="),
      );
      const marker = browserProcs
        .flatMap((p) => p.cmdline.split("\0"))
        .find((a) => a.startsWith("--applybot-launch-id="));
      expect(marker).toBeDefined();
      expect(assertRenderersSandboxed(await readProcTable(), marker as string)).toBeGreaterThan(0);
      await context.close();
    } finally {
      await browser.close();
    }
  });

  it("refuses to launch as root in required mode, before starting Chromium", async () => {
    if (!isRoot()) {
      return;
    }
    await expect(launchFilteredChromium({ sandbox: "required" })).rejects.toThrow(
      ChromiumSandboxUnavailableError,
    );
  });

  it('only "disabled-unsafe" turns the sandbox off, and only when asked by name', async () => {
    await expect(
      // @ts-expect-error -- a mode the type does not allow must still be refused at runtime
      launchFilteredChromium({ sandbox: "off" }),
    ).rejects.toThrow(/unknown Chromium sandbox mode/);
    const browser = await launchFilteredChromium({ sandbox: "disabled-unsafe" });
    await browser.close();
  });

  it("APPLYBOT_CHROMIUM_SANDBOX parsing fails closed on anything unexpected", () => {
    expect(parseChromiumSandboxMode(undefined)).toBe("required");
    expect(parseChromiumSandboxMode("")).toBe("required");
    expect(parseChromiumSandboxMode(" required ")).toBe("required");
    expect(parseChromiumSandboxMode("disabled-unsafe")).toBe("disabled-unsafe");
    for (const raw of ["off", "false", "0", "no", "disabled", "DISABLED-UNSAFE", "unsafe"]) {
      expect(() => parseChromiumSandboxMode(raw), raw).toThrow(/APPLYBOT_CHROMIUM_SANDBOX/);
    }
  });
});

// --------------------------------------------------------------------------
// Chromium's environment (88c8cc0 review): the worker's .env secrets must
// not reach any Chromium process, renderers above all. Checked from the
// kernel's side: /proc/<pid>/environ of the browser process (what it was
// exec'd with) and, for renderers, every readable byte of their memory
// (renderers overwrite their own /proc environ area with their rewritten
// argv, so environ alone would prove nothing about them).
// A positive control first shows the same probe DOES find the secret when
// Chromium inherits the environment, so a pass is not vacuous.
// --------------------------------------------------------------------------

/** Every process under this Node process (Playwright spawns Chromium here). */
async function chromiumDescendants(): Promise<ProcInfo[]> {
  const procs = await readProcTable();
  const out: ProcInfo[] = [];
  const queue = [process.pid];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const p of procs) {
      if (p.ppid === pid) {
        out.push(p);
        queue.push(p.pid);
      }
    }
  }
  return out;
}

/**
 * null only when the kernel refuses (a sandboxed, non-dumpable renderer, as
 * seen by a non-root reader). The suite runs as root, which can read all.
 */
async function environOf(pid: number): Promise<string | null> {
  try {
    return await readFile(`/proc/${pid}/environ`, "latin1");
  } catch (err) {
    if (!isRoot() && ["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) {
      return null;
    }
    throw err;
  }
}

/** True if `needle` appears anywhere in the process's readable memory. */
async function memoryContains(pid: number, needle: string): Promise<boolean> {
  const maps = await readFile(`/proc/${pid}/maps`, "utf8");
  const target = Buffer.from(needle, "latin1");
  const mem = await open(`/proc/${pid}/mem`, "r");
  try {
    for (const line of maps.split("\n")) {
      const m = line.match(/^([0-9a-f]+)-([0-9a-f]+) (r)/);
      if (!m) continue;
      const start = Number.parseInt(m[1] as string, 16);
      const end = Number.parseInt(m[2] as string, 16);
      const CHUNK = 8 * 1024 * 1024;
      for (let at = start; at < end; at += CHUNK) {
        // Overlap chunks by needle length so a match across a boundary counts.
        const len = Math.min(CHUNK + target.length, end - at);
        const buf = Buffer.alloc(len);
        try {
          const { bytesRead } = await mem.read(buf, 0, len, at);
          if (buf.subarray(0, bytesRead).includes(target)) return true;
        } catch {
          break; // unreadable region (guard pages, vvar)
        }
      }
    }
  } finally {
    await mem.close();
  }
  return false;
}

describe("Chromium's environment carries no worker secrets", () => {
  it("chromiumEnvironment passes only allowlisted variables", () => {
    const env = chromiumEnvironment({
      HOME: "/home/applybot",
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      DATABASE_URL: "postgres://u:p@db/x",
      ANTHROPIC_API_KEY: "sk-ant-x",
      GOOGLE_CLIENT_SECRET: "x",
      http_proxy: "http://user:pass@proxy:3128",
      HTTPS_PROXY: "http://user:pass@proxy:3128",
      DISPLAY: ":0",
      APPLYBOT_CHROMIUM_SANDBOX: "disabled-unsafe",
    });
    expect(env).toEqual({ HOME: "/home/applybot", PATH: "/usr/bin", LANG: "C.UTF-8" });
  });

  it("a secret in the worker's environment is in NO Chromium process's environ or renderer memory", async () => {
    const name = "APPLYBOT_TEST_FAKE_SECRET";
    const secret = `fake-secret-${randomUUID()}`;
    process.env[name] = secret;
    const envNames = (environ: string) =>
      environ
        .split("\0")
        .filter(Boolean)
        .map((kv) => kv.slice(0, kv.indexOf("=")));
    try {
      // Positive control: plain Playwright (inherits process.env) leaks it,
      // and these probes see the leak.
      const leaky = await chromium.launch({ headless: true });
      try {
        await (await leaky.newPage()).setContent("<title>x</title>");
        const procs = await chromiumDescendants();
        const browserProc = procs.find((p) => p.ppid === process.pid) as ProcInfo;
        expect(await environOf(browserProc.pid)).toContain(`${name}=${secret}`);
        const renderers = procs.filter((p) => p.cmdline.includes("--type=renderer"));
        expect(renderers.length).toBeGreaterThan(0);
        for (const r of renderers) {
          expect(await memoryContains(r.pid, secret), `renderer ${r.pid} memory`).toBe(true);
        }
      } finally {
        await leaky.close();
      }

      const browser = await launchFilteredChromium({ sandbox: TEST_CHROMIUM_SANDBOX });
      try {
        const page = await browser.newPage();
        await page.setContent("<title>x</title>");
        // Chromium still works with the minimal environment.
        expect(await page.title()).toBe("x");
        const procs = await chromiumDescendants();
        const renderers = procs.filter((p) => p.cmdline.includes("--type=renderer"));
        expect(renderers.length).toBeGreaterThan(0);
        // The browser process (direct child of this one) was exec'd with
        // exactly the environment Playwright passed; its children copy it.
        // Its /proc environ is intact (child processes overwrite theirs when
        // they rewrite argv, which is why renderers are checked by memory).
        const browserProc = procs.find((p) => p.ppid === process.pid) as ProcInfo;
        const browserEnviron = (await environOf(browserProc.pid)) as string;
        expect(browserEnviron).not.toContain(secret);
        for (const n of envNames(browserEnviron)) {
          // Nothing beyond the allowlist at all (no DATABASE_URL, ...).
          expect(Object.keys(chromiumEnvironment({ [n]: "x" })), n).toEqual([n]);
        }
        for (const p of procs) {
          const environ = await environOf(p.pid);
          if (environ !== null) {
            expect(environ, `pid ${p.pid} environ`).not.toContain(secret);
          }
        }
        // The point of the fix: a compromised renderer finds nothing to
        // steal in its own address space. (Needs root to read a sandboxed
        // renderer's memory; the suite runs as root.)
        if (isRoot()) {
          for (const r of renderers) {
            expect(await memoryContains(r.pid, secret), `renderer ${r.pid} memory`).toBe(false);
          }
        }
      } finally {
        await browser.close();
      }
    } finally {
      delete process.env[name];
    }
  }, 60_000);
});

describe("applybot worker with the sandbox required but unavailable", () => {
  const pool = getPool();

  beforeAll(async () => {
    try {
      await pool.query("SELECT 1 FROM applybot_jobs LIMIT 0");
    } catch (err) {
      throw new Error(`needs a real, migrated Postgres: ${(err as Error).message}`);
    }
  });
  beforeEach(async () => {
    await truncateTestTables(pool, ["users", "applications", "applybot_jobs"]);
  });
  afterAll(async () => {
    await closePool();
  });

  it("fails the job with the sandbox error instead of running it unsandboxed", async (ctx) => {
    if (!isRoot()) {
      // Non-root in a sandbox-capable container the job would succeed; this
      // test is about the fail-closed path, which root guarantees.
      ctx.skip();
    }
    const user = await createUser("sandbox@example.com");
    const app = await createApplication({
      userId: user.id,
      company: "Co",
      role: "Engineer",
      jobUrl: "https://example.com/job",
    });
    const outcome = await enqueueApplyJob(user.id, app.id, "user");
    expect(outcome.kind).toBe("enqueued");
    const jobId = outcome.kind === "enqueued" ? outcome.job.id : "";
    const worker = createApplyBotWorker({
      pollIntervalMs: 25,
      logger: { info: () => {}, error: () => {} },
      // chromiumSandbox deliberately not passed: the default is under test.
    });
    worker.start();
    try {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const job = await findApplyJob(jobId);
        if (job?.status === "failed" || job?.status === "succeeded") {
          expect(job.status).toBe("failed");
          expect(job.error).toMatch(/requires Chromium's sandbox/);
          break;
        }
        if (Date.now() > deadline) {
          throw new Error(`job still ${job?.status}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      await worker.stop();
    }
  });
});

describe("worker privilege drop", () => {
  it("looks users up in passwd format, by name or uid", () => {
    const passwd =
      "root:x:0:0:root:/root:/bin/bash\napplybot:x:999:998::/home/applybot:/usr/sbin/nologin\n";
    expect(lookupUser("applybot", passwd)).toEqual({
      name: "applybot",
      uid: 999,
      gid: 998,
      home: "/home/applybot",
    });
    expect(lookupUser(999, passwd).name).toBe("applybot");
    expect(() => lookupUser("nobody-here", passwd)).toThrow(/no such user/);
  });

  it("as root: drops to the target user irreversibly", async (ctx) => {
    if (!isRoot()) {
      ctx.skip();
    }
    // `nobody` stands in for `applybot` (which only the rebuilt image has):
    // the code path is the same, the user is just looked up by uid.
    const nobody = lookupUser(65534);
    const module = path.join(API_DIR, "scripts/applybot-privileges.ts");
    const script = `
      import { dropRootPrivileges } from ${JSON.stringify(module)};
      import { readFileSync } from "node:fs";
      const to = dropRootPrivileges(65534);
      let rootReadable = true;
      try { readFileSync("/etc/shadow"); } catch { rootReadable = false; }
      console.log(JSON.stringify({
        to: to?.name, uid: process.getuid(), euid: process.geteuid(), gid: process.getgid(),
        egid: process.getegid(), groups: process.getgroups(), home: process.env.HOME, rootReadable,
      }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: API_DIR },
    );
    const out = JSON.parse(stdout.trim().split("\n").pop() as string);
    expect(out).toMatchObject({
      to: nobody.name,
      uid: nobody.uid,
      euid: nobody.uid,
      gid: nobody.gid,
      egid: nobody.gid,
      home: nobody.home,
      rootReadable: false,
    });
    // Assert the exact list rather than a predicate that is vacuous on an
    // empty array; Node guarantees the effective gid is present, so the
    // list must be exactly [nobody.gid].
    expect(out.groups).toEqual([nobody.gid]);
  });

  it("refuses to 'drop' to a uid-0 account", async (ctx) => {
    if (!isRoot()) {
      ctx.skip();
    }
    const module = path.join(API_DIR, "scripts/applybot-privileges.ts");
    const script = `import { dropRootPrivileges } from ${JSON.stringify(module)}; dropRootPrivileges(0);`;
    await expect(
      execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: API_DIR,
      }),
    ).rejects.toThrow(/refusing to "drop" root privileges/);
  });
});

// Ticket b136707: this used to slice from `dev`'s key to EOF, so a service
// declared AFTER `dev` (reachable by ticket 6a131c5's option (b), a
// separate compose service per app) could satisfy the security_opt
// assertion even with it removed from `dev` itself. Fixed the same way as
// the identical weakness in apps/api/test/docker-compose-init.test.ts
// (ticket 98485fe): slice from just past the `dev` key up to the top-level
// (0-indent) `volumes:` key -- the only thing after `services:` in this
// file -- instead of to EOF, and assert `dev` is still the last service.
// That boundary has to be the 0-indent `volumes:` key specifically, not
// "the next 2-space-indented key": `volumes:`'s own children
// (`postgres-data:`, `postgres-test-data:`) are THEMSELVES at 2-space
// indent, one level under a 0-indent map key rather than siblings of `dev`
// under `services:`'s 2-space-indented map, so a regex that didn't stop at
// `volumes:` first would misfire on them.
// The last-service assertion below is NOT a belt-and-braces extra: the two
// halves cover DISJOINT insertion points, measured (ticket b136707's opus
// review). A sibling service inserted BETWEEN `dev` and `volumes:` is still
// inside the narrowed slice, so only the assertion catches it; a sibling
// APPENDED after `volumes:` -- which is the shape 98485fe actually
// demonstrated -- falls outside the slice, so only the bound catches it and
// the assertion never fires. And the bound is what makes the assertion
// writable at all, since without it the regex would match `volumes:`'s own
// 2-space children against today's file. Deleting either half reopens one of
// the two shapes. KNOWN LIMITATION, pre-existing and identical in all three
// sites: a QUOTED key (`  "web":`) does not trip the assertion, because YAML
// quoting is transparent and `"` is outside `[\w.-]`.
describe("deployment configuration the sandbox depends on", () => {
  it("docker-compose runs the dev container with the Chromium seccomp profile, nothing broader", () => {
    const compose = readFileSync(path.join(REPO_DIR, "docker-compose.yml"), "utf8");
    const devStart = compose.indexOf("\n  dev:");
    expect(devStart, "docker-compose.yml should define a `dev` service").toBeGreaterThan(-1);
    const afterDevKey = compose.slice(devStart + 1); // +1 so the `  dev:` line itself isn't matched below
    const topLevelVolumesStart = afterDevKey.search(/\nvolumes:/);
    expect(
      topLevelVolumesStart,
      "docker-compose.yml should define a top-level `volumes:` key after `services:`",
    ).toBeGreaterThan(-1);
    const dev = afterDevKey.slice(0, topLevelVolumesStart);
    expect(
      dev,
      "`dev` must stay the last service, or this slice no longer scopes to it",
    ).not.toMatch(/\n {2}[\w.-]+:/);
    expect(dev).toMatch(/security_opt:\s*\n\s*- seccomp=\.\/docker\/seccomp-chromium\.json/);
    const config = compose
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(config).not.toMatch(/unconfined|privileged:|cap_add|SYS_ADMIN/);
  });

  it("the seccomp profile is Docker's default-deny profile plus only user/PID/net namespaces", () => {
    const profile = JSON.parse(
      readFileSync(path.join(REPO_DIR, "docker/seccomp-chromium.json"), "utf8"),
    );
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    type Rule = {
      action: string;
      names: string[];
      args?: { index: number; value: number; valueTwo?: number; op: string }[];
      includes?: { caps?: string[]; arches?: string[] };
      excludes?: { caps?: string[]; arches?: string[] };
    };
    // Rules allowing clone/unshare to anyone WITHOUT CAP_SYS_ADMIN.
    const forUnprivileged = (profile.syscalls as Rule[]).filter(
      (r) =>
        r.action === "SCMP_ACT_ALLOW" &&
        (r.names.includes("clone") || r.names.includes("unshare")) &&
        !r.includes?.caps,
    );
    // None is unconditional: each one masks the flags argument.
    for (const r of forUnprivileged) {
      expect(r.args, JSON.stringify(r)).toHaveLength(1);
      expect(r.args?.[0]?.op).toBe("SCMP_CMP_MASKED_EQ");
      expect(r.args?.[0]?.valueTwo ?? 0).toBe(0);
    }
    const CLONE_NEWNS = 0x00020000;
    const CLONE_NEWCGROUP = 0x02000000;
    const CLONE_NEWUTS = 0x04000000;
    const CLONE_NEWIPC = 0x08000000;
    const CLONE_NEWUSER = 0x10000000;
    const CLONE_NEWPID = 0x20000000;
    const CLONE_NEWNET = 0x40000000;
    const CLONE_NEWTIME = 0x00000080;
    const deniedNs = CLONE_NEWNS | CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_NEWIPC;
    const allowedNs = CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET;
    // Docker's own rule (namespaces denied altogether) plus ours.
    const dockerMask = deniedNs | allowedNs;
    const masks = (name: string) =>
      forUnprivileged
        .filter((r) => r.names.includes(name))
        .map((r) => r.args?.[0]?.value as number);
    // Whichever rule matches, a denied namespace flag is never allowed, and
    // ours lets user/PID/net through.
    for (const mask of [...masks("clone"), ...masks("unshare")]) {
      expect(mask & deniedNs, mask.toString(16)).toBe(deniedNs);
    }
    expect(masks("clone").sort()).toEqual([deniedNs, deniedNs, dockerMask, dockerMask].sort());
    expect(masks("unshare")).toEqual([deniedNs | CLONE_NEWTIME]);
    expect(allowedNs & deniedNs).toBe(0);
    // Everything else Docker gates on CAP_SYS_ADMIN (mount, setns, bpf, ...)
    // stays gated.
    for (const name of ["mount", "setns", "bpf", "umount2"]) {
      const ungated = profile.syscalls.some(
        (r: { action: string; names: string[]; includes?: { caps?: string[] } }) =>
          r.action === "SCMP_ACT_ALLOW" && r.names.includes(name) && !r.includes?.caps,
      );
      expect(ungated, name).toBe(false);
    }
  });

  it("the Dockerfile creates the worker user and installs the browser where it can read it", () => {
    const dockerfile = readFileSync(path.join(REPO_DIR, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^ENV PLAYWRIGHT_BROWSERS_PATH=\/opt\/ms-playwright$/m);
    expect(dockerfile).toMatch(/chmod -R a\+rX "\$\{PLAYWRIGHT_BROWSERS_PATH\}"/);
    const useradd =
      dockerfile.match(/^RUN useradd (?:.*\\\n)*.*$/m)?.[0].replace(/\\\n\s*/g, " ") ?? "";
    // $HOME is the worker's only remaining writable-filesystem requirement
    // after f8c096b (Chromium's profile/cache), and useradd is the only
    // thing that provides it. Order- and wrap-independent on purpose: a
    // cosmetic reflow of this line must not fail, and a dropped flag must.
    // See ticket 97f34d1.
    expect(useradd, "--create-home").toMatch(/\s(--create-home|-m)\b/);
    expect(useradd, "--home-dir").toMatch(
      new RegExp(`\\s(--home-dir|-d)[ =]/home/${APPLYBOT_WORKER_USER}\\b`),
    );
    expect(useradd, "--shell").toMatch(/\s(--shell|-s)[ =]\/usr\/sbin\/nologin\b/);
    expect(useradd, "worker user").toMatch(new RegExp(`\\s${APPLYBOT_WORKER_USER}\\s*$`));
  });

  it("the worker script runs in one process (no tsx CLI parent left as root)", () => {
    const pkg = JSON.parse(readFileSync(path.join(API_DIR, "package.json"), "utf8"));
    expect(pkg.scripts["applybot:worker"]).toBe("node --import tsx scripts/applybot-worker.ts");
  });
});
