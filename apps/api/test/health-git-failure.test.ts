import { afterEach, describe, expect, it, vi } from "vitest";

// Forces `git rev-parse` to fail for this module graph, then boots the app
// fresh so the boot-time capture runs under the failing git command.
describe("GET /health when git rev-parse fails", () => {
  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("still returns 200 with gitCommit 'unknown'", async () => {
    vi.resetModules();
    vi.doMock("node:child_process", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:child_process")>();
      return {
        ...actual,
        execFileSync: () => {
          throw new Error("fatal: not a git repository");
        },
      };
    });

    const { buildApp } = await import("../src/app.js");
    const app = buildApp({ logger: false });
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ status: "ok", sampleStatus: "applied", gitCommit: "unknown" });
    expect(Number.isNaN(Date.parse(body.startedAt))).toBe(false);
    await app.close();
  });
});
