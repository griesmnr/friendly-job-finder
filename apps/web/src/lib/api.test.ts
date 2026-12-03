import { afterEach, describe, expect, it, vi } from "vitest";
import { getSession, listApplications } from "./api.ts";

describe("listApplications", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns a failure result instead of throwing when fetch itself rejects (offline/DNS/CORS)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await listApplications();

    expect(result.ok).toBe(false);
  });

  it("returns a failure result instead of throwing when the response body is not valid JSON (e.g. a misconfigured reverse proxy returning an HTML error page with a 200 status)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html>not json</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );

    const result = await listApplications();

    expect(result.ok).toBe(false);
  });
});

describe("getSession", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the authenticated user on success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ user: { id: "u1", email: "nicole@griesmeyer.org" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const result = await getSession();

    expect(result).toEqual({
      ok: true,
      data: { user: { id: "u1", email: "nicole@griesmeyer.org" } },
    });
  });

  it("returns a failure result (not a throw) on a 401", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));

    const result = await getSession();

    expect(result).toEqual({ ok: false, status: 401 });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await getSession();

    expect(result.ok).toBe(false);
  });

  it("returns a failure result instead of throwing when the response body is not valid JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html>not json</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );

    const result = await getSession();

    expect(result.ok).toBe(false);
  });
});
