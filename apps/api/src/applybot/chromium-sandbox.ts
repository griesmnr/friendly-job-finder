import { readFile, readdir } from "node:fs/promises";

// --------------------------------------------------------------------------
// Chromium's OS sandbox (ticket 88c8cc0): checking that it is really ON.
//
// Playwright launches Chromium with --no-sandbox unless told otherwise, so a
// page that exploits a renderer bug would run with the worker's own
// privileges. With the sandbox on, every renderer runs (a) in its own user,
// PID and network namespace (Chromium's "layer-1" sandbox: no view of other
// processes, no network, a chroot to an empty directory) and (b) under
// Chromium's own seccomp-bpf syscall filter ("layer-2").
//
// "Chromium launched without --no-sandbox" is not proof of either, and
// chrome-headless-shell has no chrome://sandbox page to ask. So this reads
// the kernel's own view of each renderer from /proc/<pid>/status, which any
// process may read about any other (no ptrace access needed):
//
//   NSpid             one pid per nested PID namespace. A renderer inside
//                     its own PID namespace lists MORE pids than the
//                     browser process does.
//   Seccomp           2 = a seccomp-bpf filter is active.
//   Seccomp_filters   how many filters are stacked. A container runtime
//                     (Docker) already installs one on every process, so
//                     "Seccomp: 2" alone proves nothing: the renderer must
//                     have MORE filters than its own browser process,
//                     i.e. Chromium added its own on top.
//   NoNewPrivs        must be 1; Chromium sets it before installing seccomp.
//
// Measured in the dev container with --no-sandbox: browser and renderer are
// both "Seccomp: 2, Seccomp_filters: 1" (Docker's filter only) and both have
// a single-entry NSpid, so every check below fails, as it should.
// --------------------------------------------------------------------------

/** What /proc says about one process, reduced to the fields the check needs. */
export interface ProcInfo {
  pid: number;
  ppid: number;
  /** NUL-separated argv as one string (Chromium's children rewrite theirs). */
  cmdline: string;
  /** Number of entries on the NSpid line (1 = not in a nested PID namespace). */
  pidNamespaceDepth: number;
  /** Seccomp mode: 0 off, 1 strict, 2 filter. */
  seccompMode: number;
  seccompFilters: number;
  noNewPrivs: boolean;
}

export class ChromiumSandboxError extends Error {
  constructor(details: string) {
    super(`Chromium's sandbox is not active: ${details}`);
    this.name = "ChromiumSandboxError";
  }
}

function field(status: string, name: string): string | undefined {
  return status.match(new RegExp(`^${name}:\\s*(.*)$`, "m"))?.[1]?.trim();
}

/** Parses /proc/<pid>/status + /proc/<pid>/cmdline. Exported for tests. */
export function parseProcStatus(pid: number, status: string, cmdline: string): ProcInfo | null {
  const ppid = Number(field(status, "PPid"));
  const nspid = field(status, "NSpid");
  const seccompMode = Number(field(status, "Seccomp"));
  // Kernels before 5.9 have no Seccomp_filters line; without it we cannot
  // tell Chromium's filter from the container's, so the process counts as
  // unverifiable (0 filters) and the check fails closed.
  const seccompFilters = Number(field(status, "Seccomp_filters") ?? "0");
  const noNewPrivs = field(status, "NoNewPrivs") === "1";
  if (!Number.isInteger(ppid) || nspid === undefined || !Number.isInteger(seccompMode)) {
    return null;
  }
  return {
    pid,
    ppid,
    cmdline,
    pidNamespaceDepth: nspid.split(/\s+/).filter(Boolean).length,
    seccompMode,
    seccompFilters: Number.isInteger(seccompFilters) ? seccompFilters : 0,
    noNewPrivs,
  };
}

/** Every process currently visible in /proc. Vanished processes are skipped. */
export async function readProcTable(procRoot = "/proc"): Promise<ProcInfo[]> {
  const entries = await readdir(procRoot);
  const infos = await Promise.all(
    entries
      .filter((name) => /^\d+$/.test(name))
      .map(async (name) => {
        try {
          const [status, cmdline] = await Promise.all([
            readFile(`${procRoot}/${name}/status`, "utf8"),
            readFile(`${procRoot}/${name}/cmdline`, "utf8"),
          ]);
          return parseProcStatus(Number(name), status, cmdline);
        } catch {
          return null; // exited between readdir and read
        }
      }),
  );
  return infos.filter((info): info is ProcInfo => info !== null);
}

/**
 * The verdict, from a process table: finds the browser process carrying
 * `launchMarker` in its argv, then requires at least one renderer under it
 * and every renderer under it to be namespaced and seccomp-filtered beyond
 * what the browser process itself has. Throws ChromiumSandboxError
 * otherwise. Returns the number of renderers checked.
 */
export function assertRenderersSandboxed(procs: ProcInfo[], launchMarker: string): number {
  const browsers = procs.filter((p) => p.cmdline.split("\0").includes(launchMarker));
  if (browsers.length !== 1) {
    throw new ChromiumSandboxError(
      `expected exactly one browser process with ${launchMarker}, found ${browsers.length}`,
    );
  }
  const browser = browsers[0] as ProcInfo;
  if (/(^|[\0 ])--no-sandbox([\0 =]|$)/.test(browser.cmdline)) {
    throw new ChromiumSandboxError("the browser process was launched with --no-sandbox");
  }

  const children = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const descendants: ProcInfo[] = [];
  const queue = [browser.pid];
  const seen = new Set<number>(queue);
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const child of children.get(pid) ?? []) {
      if (!seen.has(child.pid)) {
        seen.add(child.pid);
        descendants.push(child);
        queue.push(child.pid);
      }
    }
  }

  const renderers = descendants.filter((p) => /(^|[\0 ])--type=renderer([\0 ]|$)/.test(p.cmdline));
  if (renderers.length === 0) {
    throw new ChromiumSandboxError("no renderer process found under the browser to inspect");
  }
  for (const r of renderers) {
    const problems: string[] = [];
    if (/(^|[\0 ])--no-sandbox([\0 =]|$)/.test(r.cmdline)) {
      problems.push("launched with --no-sandbox");
    }
    if (r.pidNamespaceDepth <= browser.pidNamespaceDepth) {
      problems.push("not in its own PID namespace (no namespace/SUID sandbox)");
    }
    if (r.seccompMode !== 2 || r.seccompFilters <= browser.seccompFilters) {
      problems.push(
        `no Chromium seccomp-bpf filter (Seccomp ${r.seccompMode}, ${r.seccompFilters} filter(s) vs the browser's ${browser.seccompFilters})`,
      );
    }
    if (!r.noNewPrivs) {
      problems.push("NoNewPrivs not set");
    }
    if (problems.length > 0) {
      throw new ChromiumSandboxError(`renderer pid ${r.pid}: ${problems.join("; ")}`);
    }
  }
  return renderers.length;
}
