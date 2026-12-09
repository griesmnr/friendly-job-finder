import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseChromiumSandboxMode } from "../scripts/applybot-env.js";
import { APPLYBOT_WORKER_USER, isRoot, lookupUser } from "../scripts/applybot-privileges.js";
import {
  ChromiumSandboxUnavailableError,
  WEBRTC_POLICY_FLAG,
  launchFilteredChromium,
} from "../src/applybot/browser-job.js";
import {
  ChromiumSandboxError,
  type ProcInfo,
  assertRenderersSandboxed,
  parseProcStatus,
  readProcTable,
} from "../src/applybot/chromium-sandbox.js";
import { enqueueApplyJob, findApplyJob } from "../src/applybot/jobs.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool, getPool } from "../src/db/client.js";
import { createApplication, createUser } from "../src/db/queries.js";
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

describe("applybot worker with the sandbox required but unavailable", () => {
  const pool = getPool();
  let screenshotDir: string;

  beforeAll(async () => {
    try {
      await pool.query("SELECT 1 FROM applybot_jobs LIMIT 0");
    } catch (err) {
      throw new Error(`needs a real, migrated Postgres: ${(err as Error).message}`);
    }
  });
  beforeEach(async () => {
    await truncateTestTables(pool, ["users", "applications", "applybot_jobs"]);
    screenshotDir = await mkdtemp(path.join(tmpdir(), "applybot-sandbox-test-"));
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
    const outcome = await enqueueApplyJob(user.id, app.id);
    expect(outcome.kind).toBe("enqueued");
    const jobId = outcome.kind === "enqueued" ? outcome.job.id : "";
    const worker = createApplyBotWorker({
      screenshotDir,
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
      await rm(screenshotDir, { recursive: true, force: true });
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

  it("as root: drops to the target user irreversibly and hands it only the screenshot dir", async (ctx) => {
    if (!isRoot()) {
      ctx.skip();
    }
    // `nobody` stands in for `applybot` (which only the rebuilt image has):
    // the code path is the same, the user is just looked up by uid.
    const nobody = lookupUser(65534);
    const parent = await mkdtemp(path.join(tmpdir(), "applybot-drop-"));
    // mkdtemp makes it 0700; the real parent (apps/api/var) is traversable.
    await chmod(parent, 0o755);
    const shots = path.join(parent, "shots");
    const module = path.join(API_DIR, "scripts/applybot-privileges.ts");
    const script = `
      import { dropRootPrivileges, assertWritableDir } from ${JSON.stringify(module)};
      import { readFileSync } from "node:fs";
      const to = dropRootPrivileges(65534, ${JSON.stringify(shots)});
      assertWritableDir(${JSON.stringify(shots)});
      let rootReadable = true;
      try { readFileSync("/etc/shadow"); } catch { rootReadable = false; }
      console.log(JSON.stringify({
        to: to?.name, uid: process.getuid(), euid: process.geteuid(), gid: process.getgid(),
        egid: process.getegid(), groups: process.getgroups(), home: process.env.HOME, rootReadable,
      }));
    `;
    try {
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
      expect(out.groups.every((g: number) => g === nobody.gid)).toBe(true);
      const st = await lstat(shots);
      expect([st.uid, st.gid]).toEqual([nobody.uid, nobody.gid]);
      // Only the screenshot dir itself was handed over, not its parent.
      expect((await lstat(parent)).uid).toBe(0);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("refuses to 'drop' to a uid-0 account", async (ctx) => {
    if (!isRoot()) {
      ctx.skip();
    }
    const module = path.join(API_DIR, "scripts/applybot-privileges.ts");
    const script = `import { dropRootPrivileges } from ${JSON.stringify(module)}; dropRootPrivileges(0, "/tmp");`;
    await expect(
      execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: API_DIR,
      }),
    ).rejects.toThrow(/refusing to "drop" root privileges/);
  });
});

describe("deployment configuration the sandbox depends on", () => {
  it("docker-compose runs the dev container with the Chromium seccomp profile, nothing broader", () => {
    const compose = readFileSync(path.join(REPO_DIR, "docker-compose.yml"), "utf8");
    const dev = compose.slice(compose.indexOf("\n  dev:"));
    expect(dev).toMatch(/security_opt:\s*\n\s*- seccomp=\.\/docker\/seccomp-chromium\.json/);
    const config = compose
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(config).not.toMatch(/unconfined|privileged:|cap_add|SYS_ADMIN/);
  });

  it("the seccomp profile is Docker's default-deny profile plus only clone/unshare", () => {
    const profile = JSON.parse(
      readFileSync(path.join(REPO_DIR, "docker/seccomp-chromium.json"), "utf8"),
    );
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    const unconditional = profile.syscalls.filter(
      (r: { action: string; args?: unknown; includes?: unknown; names: string[] }) =>
        r.action === "SCMP_ACT_ALLOW" &&
        (r.names.includes("clone") || r.names.includes("unshare")) &&
        !r.args &&
        (!r.includes || Object.keys(r.includes).length === 0),
    );
    expect(unconditional).toHaveLength(1);
    expect(unconditional[0].names.sort()).toEqual(["clone", "unshare"]);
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
    expect(dockerfile).toMatch(
      new RegExp(
        `useradd --system[^\\n]*\\\\\\n[^\\n]*--shell /usr/sbin/nologin ${APPLYBOT_WORKER_USER}`,
      ),
    );
  });

  it("the worker script runs in one process (no tsx CLI parent left as root)", () => {
    const pkg = JSON.parse(readFileSync(path.join(API_DIR, "package.json"), "utf8"));
    expect(pkg.scripts["applybot:worker"]).toBe("node --import tsx scripts/applybot-worker.ts");
  });
});
