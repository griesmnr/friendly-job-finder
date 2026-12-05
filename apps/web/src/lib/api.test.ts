import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disconnectGmail,
  getPreferences,
  getSession,
  getSuggestedTitles,
  googleSignInUrl,
  listApplications,
  savePreferences,
} from "./api.ts";

describe("googleSignInUrl", () => {
  it("is a relative /api path, so apps/api's cookies are first-party", () => {
    // An absolute cross-origin URL here would make the OAuth state cookie
    // and the session cookie third-party relative to the page, which
    // browsers either block or silently drop -- sign-in would appear to
    // work and then fail its own state check.
    const url = googleSignInUrl();

    expect(url).toBe("/api/auth/google");
    expect(url.startsWith("http")).toBe(false);
  });
});

describe("disconnectGmail", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports whether Google confirmed the revocation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: "disconnected", revokedAtGoogle: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const result = await disconnectGmail();

    expect(result).toEqual({ ok: true, revokedAtGoogle: true });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/auth/google/disconnect");
    expect(init.method).toBe("POST");
  });

  it("reports revokedAtGoogle: false when the API disconnected locally but Google did not confirm", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: "disconnected", revokedAtGoogle: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(disconnectGmail()).resolves.toEqual({ ok: true, revokedAtGoogle: false });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(disconnectGmail()).resolves.toEqual({ ok: false, status: 0 });
  });
});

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

describe("getPreferences", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the saved preferences on success", async () => {
    const data = {
      titleInclude: ["Engineer"],
      nearLocations: ["Seattle, WA"],
      remoteOk: true,
      dataSources: ["greenhouse"],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const result = await getPreferences();

    expect(result).toEqual({ ok: true, data });
    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toBe("/api/preferences");
  });

  it("returns a failure result (not a throw) on a 401", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));

    const result = await getPreferences();

    expect(result).toEqual({ ok: false, status: 401 });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await getPreferences();

    expect(result.ok).toBe(false);
  });
});

describe("savePreferences", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("PUTs the complete desired state and returns the saved result", async () => {
    const input = {
      titleInclude: ["Engineer"],
      nearLocations: ["Austin, TX"],
      remoteOk: false,
      dataSources: ["lever" as const],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(input), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const result = await savePreferences(input);

    expect(result).toEqual({ ok: true, data: input });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/preferences");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  it("returns a failure result (not a throw) on a 401", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));

    const result = await savePreferences({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
    });

    expect(result).toEqual({ ok: false, status: 401 });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await savePreferences({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
    });

    expect(result.ok).toBe(false);
  });
});

describe("getSuggestedTitles", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("returns the suggested titles on success, from the right URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ suggestedTitles: ["A", "B"] })));

    expect(await getSuggestedTitles()).toEqual({
      ok: true,
      data: { suggestedTitles: ["A", "B"], pending: false },
    });
    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toBe("/api/preferences/suggested-titles");
  });

  it("returns a failure result (not a throw) on a non-2xx", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    expect(await getSuggestedTitles()).toEqual({ ok: false, status: 401 });
  });

  it("passes through pending: true", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ suggestedTitles: [], pending: true })));
    expect(await getSuggestedTitles()).toEqual({
      ok: true,
      data: { suggestedTitles: [], pending: true },
    });
  });

  it.each([
    ["missing", {}],
    ["a string", { pending: "true" }],
    ["null", { pending: null }],
  ])("reads a %s pending as false (final), never as 'keep asking'", async (_label, extra) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ suggestedTitles: ["A"], ...extra })));
    expect(await getSuggestedTitles()).toEqual({
      ok: true,
      data: { suggestedTitles: ["A"], pending: false },
    });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await getSuggestedTitles()).toEqual({ ok: false, status: 0 });
  });

  it.each([
    ["non-JSON", new Response("not json", { status: 200 })],
    ["missing field", json({})],
    ["null body", json(null)],
    ["non-string entries", json({ suggestedTitles: ["ok", 3] })],
    ["not an array", json({ suggestedTitles: "Engineer" })],
  ])("rejects a malformed 200 body (%s) rather than trusting it", async (_label, response) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    expect(await getSuggestedTitles()).toEqual({ ok: false, status: 0 });
  });
});
