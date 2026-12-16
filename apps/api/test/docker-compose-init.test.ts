import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Same path math as dev-env.test.ts's REPO_ROOT_ENV_EXAMPLE: this file
// lives at apps/api/test/, three levels under the repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// Ticket 98485fe: the `dev` service's PID 1 is just the Dockerfile's CMD,
// `sleep infinity`, which never calls wait() and so never reaps children
// reparented to PID 1. ApplyBot's real-kill crash-retry tests
// (apps/api/test/applybot-crash-retry.test.ts, ticket c71be74) SIGKILL
// detached worker children that have launched a real Chromium -- that's
// deliberate, the point of those tests -- making them the largest known
// source of orphans onto PID 1, but ordinary vitest/tsx/Vite children
// orphaned by a parent exiting first are another, no SIGKILL involved (see
// docker-compose.yml's comment on `dev` for the measured split). `init:
// true` makes Docker run a real init (tini) as PID 1 instead, which reaps
// them -- once the container is recreated; it does not retroactively
// change who PID 1 is in a container already running, and does not
// retroactively reap existing zombies. This test only proves the line is
// in the file, not that reaping is happening. It has no code path of its
// own to exercise -- it's a regression guard so a future edit to that file
// (e.g. ticket 6a131c5's planned rewrite of `dev`'s CMD, or a new service
// added after `dev`) can't silently drop the line or narrow what the guard
// actually scopes to.
//
// No YAML parser dependency: same text-slice technique as the `dev`
// security_opt assertion in apps/api/test/applybot-sandbox.test.ts
// ("deployment configuration the sandbox depends on"). `dev` is the last
// service under `services:`, so slicing from just past its key up to the
// top-level (0-indent) `volumes:` key -- the only thing after `services:`
// in this file -- is sufficient to scope the match to its own block
// without needing a more general end boundary. That boundary has to be
// the 0-indent `volumes:` key specifically, not "the next 2-space-indented
// key": `volumes:`'s own children (`postgres-data:`, `postgres-test-data:`)
// are THEMSELVES at 2-space indent, one level under a 0-indent map key
// rather than siblings of `dev` under `services:`'s 2-space-indented map,
// so a regex that didn't stop at `volumes:` first would misfire on them.
// The first assertion below exists to catch it if `dev` stops being the
// last service (e.g. a service added after `dev` on a future ticket, before
// the trailing `volumes:`), since an unenforced "dev is last" assumption
// would otherwise let a sibling service's own `init: true` satisfy this
// test even if `dev`'s had been removed.
describe("docker-compose dev service", () => {
  it("declares init: true, so Docker's real init (tini) will reap orphaned children instead of `sleep infinity`, once the container is recreated", () => {
    const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.yml"), "utf8");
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
    expect(dev).toMatch(/\n {4}init: true\b/);
  });
});
