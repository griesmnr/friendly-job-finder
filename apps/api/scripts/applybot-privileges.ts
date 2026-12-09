// --------------------------------------------------------------------------
// The ApplyBot worker never runs as root (ticket 88c8cc0).
//
// Chromium refuses to sandbox itself as root, and a worker that is root
// would hand root to anything that escapes the browser. The worker can be
// started as the unprivileged `applybot` user directly (the Dockerfile
// creates it), or -- since everything in the dev container runs as root by
// default -- started as root, in which case it drops to `applybot` here,
// irreversibly, before it reads anything from the queue or launches a
// browser. Supplementary groups are cleared, gid then uid are set (that
// order: after setuid the process could no longer change its gid), and the
// drop is then checked, including that setuid(0) now fails.
//
// What `applybot` needs and gets: read access to the code and node_modules
// (world-readable already), to Playwright's browser (the Dockerfile
// installs it world-readable under /opt/ms-playwright), and a writable
// $HOME (created by useradd --create-home and already owned by it, see the
// Dockerfile) for Chromium's profile/cache. Ticket f8c096b removed the only
// other directory this used to need write access to -- the screenshot
// dir -- along with the mkdir/chown that handed it over and the
// writability check below; nothing has replaced that need. The database is
// reached over TCP with credentials from the environment, read before the
// drop.
// --------------------------------------------------------------------------
import { readFileSync } from "node:fs";

export const APPLYBOT_WORKER_USER = "applybot";

export interface PasswdEntry {
  name: string;
  uid: number;
  gid: number;
  home: string;
}

/** Looks a user up by name or uid in /etc/passwd (no NSS in this container). */
export function lookupUser(user: string | number, passwd?: string): PasswdEntry {
  const text = passwd ?? readFileSync("/etc/passwd", "utf8");
  for (const line of text.split("\n")) {
    const [name, , uid, gid, , home] = line.split(":");
    if (name === undefined || uid === undefined || gid === undefined || home === undefined) {
      continue;
    }
    if (typeof user === "number" ? Number(uid) === user : name === user) {
      return { name, uid: Number(uid), gid: Number(gid), home };
    }
  }
  throw new Error(
    `no such user ${JSON.stringify(user)}; the ApplyBot worker will not run as root (the Dockerfile creates "${APPLYBOT_WORKER_USER}")`,
  );
}

export function isRoot(): boolean {
  return process.getuid?.() === 0 || process.geteuid?.() === 0;
}

/**
 * If this process is root: permanently become `user`. Returns the entry
 * dropped to, or null if the process was not root to begin with.
 */
export function dropRootPrivileges(user: string | number): PasswdEntry | null {
  if (!isRoot()) {
    return null;
  }
  const target = lookupUser(user);
  if (target.uid === 0 || target.gid === 0) {
    throw new Error(`refusing to "drop" root privileges to ${target.name}, which is uid/gid 0`);
  }

  process.setgroups?.([]);
  process.setgid?.(target.gid);
  process.setuid?.(target.uid);

  const ids = [process.getuid?.(), process.geteuid?.(), process.getgid?.(), process.getegid?.()];
  if (ids.some((id) => id === 0) || ids[0] !== target.uid || ids[2] !== target.gid) {
    throw new Error(`privilege drop to ${target.name} did not take: ids are ${ids.join(",")}`);
  }
  if ((process.getgroups?.() ?? []).some((g) => g !== target.gid)) {
    throw new Error("privilege drop left supplementary groups in place");
  }
  let regained = false;
  try {
    process.setuid?.(0);
    regained = true;
  } catch {
    // expected: EPERM
  }
  if (regained) {
    throw new Error("privilege drop is reversible: setuid(0) succeeded afterwards");
  }
  process.env.HOME = target.home;
  process.env.USER = target.name;
  process.env.LOGNAME = target.name;
  return target;
}
