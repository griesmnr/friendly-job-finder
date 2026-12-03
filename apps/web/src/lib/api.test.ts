import { afterEach, describe, expect, it, vi } from "vitest";
import { listApplications } from "./api.ts";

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
