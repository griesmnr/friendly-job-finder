import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { UNKNOWN_GIT_COMMIT, readGitCommit } from "../src/health/build-info.js";

describe("GET /health", () => {
  it("returns 200 with an ok status body", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "GET",
      url: "/health",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ok",
      sampleStatus: "applied",
      // Ticket 1cf0a21: /health now actually checks Postgres. See
      // test/health-database.test.ts for the unreachable/degraded cases,
      // against real failed connections.
      database: "ok",
    });
  });

  it("includes a valid ISO startedAt and a gitCommit string", async () => {
    const app = buildApp({ logger: false });

    const body = (await app.inject({ method: "GET", url: "/health" })).json();

    expect(typeof body.startedAt).toBe("string");
    expect(Number.isNaN(Date.parse(body.startedAt))).toBe(false);
    expect(new Date(body.startedAt).toISOString()).toBe(body.startedAt);
    expect(typeof body.gitCommit).toBe("string");
    expect(body.gitCommit.length).toBeGreaterThan(0);
  });

  it("reports the same startedAt and gitCommit on every request (captured once at boot)", async () => {
    const app = buildApp({ logger: false });

    const first = (await app.inject({ method: "GET", url: "/health" })).json();
    const second = (await app.inject({ method: "GET", url: "/health" })).json();

    expect(second.startedAt).toBe(first.startedAt);
    expect(second.gitCommit).toBe(first.gitCommit);
  });
});

describe("readGitCommit", () => {
  it("returns the trimmed SHA from the git command", () => {
    expect(readGitCommit(() => "abc1234\n")).toBe("abc1234");
  });

  it("falls back to 'unknown' when the git command throws", () => {
    const failing = () => {
      throw new Error("fatal: not a git repository");
    };

    expect(readGitCommit(failing)).toBe(UNKNOWN_GIT_COMMIT);
    expect(UNKNOWN_GIT_COMMIT).toBe("unknown");
  });

  it("falls back to 'unknown' when the git command returns empty output", () => {
    expect(readGitCommit(() => "  \n")).toBe(UNKNOWN_GIT_COMMIT);
  });
});
