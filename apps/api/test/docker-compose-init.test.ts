import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Same path math as dev-env.test.ts's REPO_ROOT_ENV_EXAMPLE: this file
// lives at apps/api/test/, three levels under the repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// Ticket 98485fe: the `dev` service's PID 1 used to be just the
// Dockerfile's CMD, `sleep infinity`, which never calls wait() and so never
// reaps children reparented to PID 1. ApplyBot's real-kill crash-retry
// tests (apps/api/test/applybot-crash-retry.test.ts, ticket c71be74)
// SIGKILL detached worker children that have launched a real Chromium --
// that's deliberate, the point of those tests -- so every run of this
// suite orphaned a handful of Chromium processes onto PID 1 that nothing
// ever cleaned up (547 of 583 processes observed zombie in one session).
// `init: true` makes Docker run a real init (tini) as PID 1 instead, which
// reaps them; see docker-compose.yml's comment on `dev` for the rest of the
// reasoning. This test has no code path of its own to exercise -- it's a
// regression guard so a future edit to that file (e.g. ticket 6a131c5's
// planned rewrite of `dev`'s CMD) can't silently drop the line.
//
// No YAML parser dependency: same text-slice technique as the `dev`
// security_opt assertion in apps/api/test/applybot-sandbox.test.ts
// ("deployment configuration the sandbox depends on"). `dev` is the last
// service in the file, so slicing from its key to EOF is sufficient to
// scope the match to its block without needing an end boundary.
describe("docker-compose dev service", () => {
  it("declares init: true, so Docker's real init (tini) reaps orphaned children instead of `sleep infinity`", () => {
    const compose = readFileSync(path.join(REPO_ROOT, "docker-compose.yml"), "utf8");
    const devStart = compose.indexOf("\n  dev:");
    expect(devStart, "docker-compose.yml should define a `dev` service").toBeGreaterThan(-1);
    const dev = compose.slice(devStart);
    expect(dev).toMatch(/\n {4}init: true\b/);
  });
});
