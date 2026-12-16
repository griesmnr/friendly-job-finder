import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Same path math as docker-compose-init.test.ts / dev-env.test.ts's
// REPO_ROOT_ENV_EXAMPLE: this file lives at apps/api/test/, three levels
// under the repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// Ticket 16bc82a: `/root/.claude` lives on the `dev` container's own
// filesystem, not on the `.:/workspace` bind mount, so Claude Code's
// session transcripts (projects/-workspace/*.jsonl) and its persistent
// memory directory (nested under that same projects/-workspace/ tree) were
// silently gone after every rebuild. Fix is a named Docker volume mounted
// at /root/.claude/projects -- see docker-compose.yml's comment on `dev`
// for why that path specifically (not the whole /root/.claude: that would
// also durably persist .credentials.json, a live OAuth credential, into a
// volume that outlives the container -- a trade-off this ticket declines
// to make silently).
//
// Bounding technique matches docker-compose-init.test.ts (ticket 98485fe,
// hardened by the review that produced b136707): slice from just past the
// `dev` service's own key to the next 0-indent `volumes:` key, and assert
// `dev` is still the last service before trusting that slice. Without that
// guard, a service declared AFTER `dev` could satisfy either assertion
// below even if `dev` itself had no such mount -- exactly the gap
// demonstrated against docker-compose-init.test.ts's original version and
// against applybot-sandbox.test.ts's still-open instance (b136707). No
// YAML parser dependency, matching this repo's deliberate precedent
// (b136707's scope explicitly declines one, to stay consistent with
// 98485fe).
describe("docker-compose dev service: persisted Claude home", () => {
  function devServiceBlock(compose: string): string {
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
    return dev;
  }

  function topLevelVolumesBlock(compose: string): string {
    const match = compose.match(/\nvolumes:\n([\s\S]*)$/);
    expect(match, "docker-compose.yml should define a top-level `volumes:` map").not.toBeNull();
    return match ? match[1] : "";
  }

  it("mounts a named volume at /root/.claude/projects on `dev`, so transcripts and memory survive a rebuild", () => {
    const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.yml"), "utf8");
    const dev = devServiceBlock(compose);

    // The mapping itself: a named-volume source, not a bind mount, and the
    // target is specifically the `projects` subdirectory.
    const mountMatch = dev.match(/\n {6}- ([\w.-]+):\/root\/\.claude\/projects\s*\n/);
    expect(
      mountMatch,
      "`dev` should mount a named volume at /root/.claude/projects",
    ).not.toBeNull();
    const volumeName = mountMatch ? mountMatch[1] : "";

    // Reject a bind-mount source for this path (e.g. a stray
    // `./something:/root/.claude/projects` or `.:/root/.claude/projects`):
    // the ticket requires a named Docker volume, not a second path into
    // the repo's working tree.
    expect(volumeName).not.toBe(".");
    expect(volumeName.startsWith(".")).toBe(false);
    expect(volumeName.startsWith("/")).toBe(false);

    // That name must actually be declared under the top-level `volumes:`
    // map -- a dangling reference to an undeclared volume is a Compose
    // error, and only the top-level declaration is what makes the volume
    // durable across a container recreate rather than anonymous.
    const topVolumes = topLevelVolumesBlock(compose);
    const declared = new RegExp(`\\n {2}${volumeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`);
    expect(
      topVolumes,
      `the named volume \`${volumeName}\` referenced by \`dev\` must be declared under the top-level \`volumes:\` key`,
    ).toMatch(declared);
  });

  it("does NOT mount a volume over the whole /root/.claude directory", () => {
    // Regression guard for the credentials trade-off this ticket
    // deliberately declined: mounting a volume at /root/.claude itself
    // (rather than only /root/.claude/projects) would also durably persist
    // .credentials.json. If a future edit widens the mount, this should
    // fail so that widening is a visible, deliberate decision rather than
    // a silent one.
    const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.yml"), "utf8");
    const dev = devServiceBlock(compose);
    expect(dev).not.toMatch(/\n {6}- [\w.-]+:\/root\/\.claude\s*\n/);
    expect(dev).not.toMatch(/\n {6}- [\w.-]+:\/root\/\.claude\/\s*\n/);
  });
});
