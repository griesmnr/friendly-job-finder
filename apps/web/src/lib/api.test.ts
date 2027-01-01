import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ApprovedChangeDto,
  answerApplyBotJobQuestions,
  deleteVoluntaryDisclosures,
  disconnectGmail,
  dismissApplicationPreferencesNudge,
  enqueueApplyBotJob,
  getApplicationPreferences,
  getApplicationPreferencesNudgeDismissed,
  getApplyBotQueueStatus,
  getPreferences,
  getSearchStatus,
  getSession,
  getSuggestedTitles,
  getVoluntaryDisclosures,
  googleSignInUrl,
  listApplications,
  listApplyBotJobsNeedingInput,
  recordPostingClick,
  requestTailoringSuggestions,
  resumeApplyBotJob,
  savePreferences,
  saveVoluntaryDisclosures,
  submitTailoredResume,
  tailoredResumeFileUrl,
  updateOnboardingResumeName,
  uploadResume,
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

describe("recordPostingClick", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs surface in the body, to the right URL, and returns nothing (there is no result to branch on)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 201 })));

    const result = await recordPostingClick("app-1", "dashboard_row");

    expect(result).toBeUndefined();
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/applications/app-1/posting-clicks");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ surface: "dashboard_row" });
  });

  it("encodes the application id into the URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 201 })));

    await recordPostingClick("app/with slash", "dashboard_row");

    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toBe("/api/applications/app%2Fwith%20slash/posting-clicks");
  });

  // THE PROPERTY THE TICKET MOST CARES ABOUT: a failed request never
  // throws out of this function, and never leaves anything for the caller
  // to notice -- see this function's own doc comment for why that is
  // deliberate rather than an oversight.
  it("never rejects when fetch itself rejects (offline, DNS, the API down)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(recordPostingClick("app-1", "dashboard_row")).resolves.toBeUndefined();
  });

  it("never rejects on a non-2xx response either -- a 404 or 500 is not inspected", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    await expect(recordPostingClick("app-1", "dashboard_row")).resolves.toBeUndefined();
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

/**
 * updateOnboardingResumeName -- the client for PATCH /onboarding/resume/name
 * (ticket 5069124). Review Fix 4: this function was shipped with zero
 * direct tests, which left `keepalive: true` -- called "load-bearing" by
 * this function's own doc comment, against the exact "edit silently
 * discarded by a navigation" failure 7d905d5's review found -- provably
 * untested (removing it was a surviving mutation). Pinned explicitly
 * below, alongside the network-error and unparseable-response paths every
 * other fetch wrapper in this file already covers.
 */
describe("updateOnboardingResumeName", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("PATCHes a JSON body carrying only the name, with keepalive set so the request survives a navigation right after", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ name: "Frontend Resume" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const result = await updateOnboardingResumeName("Frontend Resume");

    expect(result).toEqual({ ok: true, data: { name: "Frontend Resume" } });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/onboarding/resume/name");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ name: "Frontend Resume" });
    expect(init.body).not.toBeInstanceOf(FormData);
    // Load-bearing (see this function's own doc comment): without this,
    // a request fired from a field's onBlur right before a top-level
    // navigation (clicking "Sign in with Google") can be aborted by the
    // browser before it's ever sent -- exactly the silent-discard defect
    // 7d905d5's review found. A mutation that drops this line must fail
    // this test.
    expect(init.keepalive).toBe(true);
  });

  it("surfaces a 400's message instead of swallowing it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: "invalid_name", message: "name must not be empty." }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        ),
      ),
    );

    const result = await updateOnboardingResumeName("   ");

    expect(result).toEqual({
      ok: false,
      status: 400,
      message: "name must not be empty.",
    });
  });

  it("returns a 404 failure (no pending resume for this cookie) without a message, same as any other non-400 rejection", async () => {
    // The body DOES carry a `message` field here -- deliberately, so this
    // test actually exercises readBadRequestMessage's `status !== 400`
    // guard. An earlier version of this test used a 404 body with no
    // `message` at all, which made `message: undefined` hold whether or
    // not that guard existed (review Fix 2: a reviewer deleted the guard
    // and this test still passed). With a real message present on a
    // non-400 status, only the guard itself can be why this still comes
    // back undefined.
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: "resume_not_found", message: "No pending resume upload." }),
            { status: 404 },
          ),
        ),
    );

    const result = await updateOnboardingResumeName("New Name");

    expect(result).toEqual({ ok: false, status: 404, message: undefined });
  });

  it("returns a failure result, not a throw, when fetch itself rejects (a real network error)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(updateOnboardingResumeName("New Name")).resolves.toEqual({
      ok: false,
      status: 0,
    });
  });

  it("returns a failure result, not a throw, when a 200 response body isn't valid JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not json", { status: 200 })));

    await expect(updateOnboardingResumeName("New Name")).resolves.toEqual({
      ok: false,
      status: 0,
    });
  });
});

/**
 * uploadResume -- the client for POST /onboarding/resume. Ticket 87295d9
 * gave it a `message`, because that route now REFUSES anything that is not
 * a .docx and the splash page has to be able to say why: it is the app's
 * pre-auth surface, so a refusal there is a brand-new visitor's first
 * interaction, and "something went wrong, try again" about a PDF is both
 * untrue and unactionable.
 */
describe("uploadResume", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the file as a `resume` part and reports success with no message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
    const file = new File(["PK\u0003\u0004"], "resume.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });

    const result = await uploadResume(file);

    expect(result).toEqual({ ok: true, status: 200 });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/onboarding/resume");
    expect(init.method).toBe("POST");
    // The field name the server now REQUIRES (apps/api's
    // RESUME_UPLOAD_FILE_FIELD): a file under any other field is refused.
    expect((init.body as FormData).get("resume")).toBe(file);
  });

  it("carries the server's own reason for a 400 refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "unsupported_format",
            message: "Only Word (.docx) resumes are accepted — so we can tailor it.",
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const result = await uploadResume(new File(["%PDF-1.7"], "resume.pdf"));

    expect(result).toEqual({
      ok: false,
      status: 400,
      message: "Only Word (.docx) resumes are accepted — so we can tailor it.",
    });
  });

  it("leaves `message` undefined for a failure the server did not explain (500, 413)", async () => {
    // readBadRequestMessage parses a 400 body only -- a 413 body is
    // Fastify's own FST_REQ_FILE_TOO_LARGE shape, which the caller has
    // better copy for (SplashPage's own over-10MB line).
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    await expect(uploadResume(new File(["x"], "resume.docx"))).resolves.toEqual({
      ok: false,
      status: 500,
      message: undefined,
    });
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

  /**
   * Ticket aea524a: `timeoutMs` is the mechanism DashboardPage's two poll
   * loops rely on to never hang forever on this call -- see
   * `timeoutSignal`'s own doc comment in api.ts. These two tests pin that
   * mechanism at this function's own boundary, independent of anything
   * DashboardPage does with it: (1) omitting the option must not change
   * `fetch`'s call at all (no regression for every other, unrelated
   * caller), and (2) passing it must actually reach `fetch` as a real,
   * abortable `AbortSignal`.
   */
  describe("timeoutMs (ticket aea524a)", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("passes no signal at all when timeoutMs is omitted -- this function's pre-aea524a behavior, byte-for-byte", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ applications: [], pagination: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await listApplications();

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
      expect(init?.signal).toBeUndefined();
    });

    it("aborts the request once timeoutMs elapses, surfacing the same failure result as any other network error", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fetchMock = vi
          .fn()
          .mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
            // A real `fetch` never resolves a request its own signal has
            // aborted -- it rejects. This mock mirrors that contract
            // exactly, rather than asserting on the signal's `aborted` flag
            // directly, so the test exercises the same catch-and-report
            // path a real hang would.
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
              });
            });
          });
        vi.stubGlobal("fetch", fetchMock);

        const resultPromise = listApplications({ timeoutMs: 5000 });
        await vi.advanceTimersByTimeAsync(5500);
        const result = await resultPromise;

        expect(result).toEqual({ ok: false, status: 0 });
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
        expect(init?.signal).toBeInstanceOf(AbortSignal);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("getSearchStatus", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the parsed status on a 200", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ running: true, lastRun: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(getSearchStatus()).resolves.toEqual({
      ok: true,
      data: { running: true, lastRun: null },
    });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(getSearchStatus()).resolves.toEqual({ ok: false, status: 0 });
  });

  /** Same two aea524a guarantees as listApplications' own `timeoutMs` describe above. */
  describe("timeoutMs (ticket aea524a)", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("passes no signal at all when timeoutMs is omitted", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ running: false, lastRun: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await getSearchStatus();

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
      expect(init?.signal).toBeUndefined();
    });

    it("aborts the request once timeoutMs elapses, surfacing the same failure result as any other network error", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fetchMock = vi
          .fn()
          .mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
              });
            });
          });
        vi.stubGlobal("fetch", fetchMock);

        const resultPromise = getSearchStatus({ timeoutMs: 5000 });
        await vi.advanceTimersByTimeAsync(5500);
        const result = await resultPromise;

        expect(result).toEqual({ ok: false, status: 0 });
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
        expect(init?.signal).toBeInstanceOf(AbortSignal);
      } finally {
        vi.useRealTimers();
      }
    });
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
      expandNearbyCities: false,
      dataSources: ["lever" as const],
      minAnnualSalaryUsd: 120_000,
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
      expandNearbyCities: false,
      dataSources: [],
      minAnnualSalaryUsd: null,
    });

    expect(result).toEqual({ ok: false, status: 401 });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await savePreferences({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: [],
      minAnnualSalaryUsd: null,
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

describe("application preferences calls (ticket f92db7c)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("GETs /application-preferences and /application-preferences/voluntary-disclosures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => Promise.resolve(json({ race: null }))),
    );

    await getApplicationPreferences();
    await getVoluntaryDisclosures();

    const urls = vi.mocked(fetch).mock.calls.map(([url]) => url);
    expect(urls).toEqual([
      "/api/application-preferences",
      "/api/application-preferences/voluntary-disclosures",
    ]);
  });

  it("PUTs disclosures as JSON and surfaces the API's `field` on a 400", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          json(
            { error: "invalid_body", message: "gender must be one of...", field: "gender" },
            400,
          ),
        ),
    );
    const input = {
      race: null,
      gender: "female" as const,
      veteranStatus: null,
      disabilityStatus: null,
      pronouns: null,
    };

    expect(await saveVoluntaryDisclosures(input)).toEqual({
      ok: false,
      status: 400,
      field: "gender",
    });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/application-preferences/voluntary-disclosures");
    expect(init.method).toBe("PUT");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  it("reports a 400 with an unreadable body as a plain 400", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 400 })));
    expect(await getApplicationPreferences()).toEqual({ ok: false, status: 400 });
  });

  it("DELETE sends no Content-Type header and no body (Fastify 400s an empty JSON body)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));

    expect(await deleteVoluntaryDisclosures()).toEqual({ ok: true });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/application-preferences/voluntary-disclosures");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).has("content-type")).toBe(false);
  });

  it("DELETE reports failures, including fetch rejecting, without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));
    expect(await deleteVoluntaryDisclosures()).toEqual({ ok: false, status: 500 });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await deleteVoluntaryDisclosures()).toEqual({ ok: false, status: 0 });
  });
});

describe("application preferences nudge dismissal calls (ticket df4a5db)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("GETs /application-preferences/nudge-dismissed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ dismissed: true })));

    expect(await getApplicationPreferencesNudgeDismissed()).toEqual({
      ok: true,
      data: { dismissed: true },
    });
    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toBe("/api/application-preferences/nudge-dismissed");
  });

  it("POSTs to /application-preferences/dismiss-nudge with no Content-Type header and no body, same as the DELETE above and for the same reason", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ dismissed: true })));

    expect(await dismissApplicationPreferencesNudge()).toEqual({
      ok: true,
      data: { dismissed: true },
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/application-preferences/dismiss-nudge");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).has("content-type")).toBe(false);
  });

  it("reports failures, including fetch rejecting, without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));
    expect(await dismissApplicationPreferencesNudge()).toEqual({ ok: false, status: 500 });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await getApplicationPreferencesNudgeDismissed()).toEqual({ ok: false, status: 0 });
  });
});

/**
 * requestTailoringSuggestions / submitTailoredResume / tailoredResumeFileUrl
 * (ticket da7ec2e) -- the client for apps/api/src/resumes/tailored-routes.ts.
 * The route itself is already reviewed and merged; these pin only this
 * module's own boundary (request shape, and each discriminated result the
 * dialog branches on), same posture as every other fetch wrapper above.
 */
describe("requestTailoringSuggestions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  // Pins the 409 pass-through. The suggestions route's two most likely
  // refusals are BOTH 409 -- no_posting and resume_unreadable -- and both
  // carry a message that tells the user what to do about it. The 400-only
  // helper dropped them, so the dialog showed a generic "try again?" next
  // to a Try again button that re-POSTed and failed identically forever.
  // Found by the adversarial review of da7ec2e as a first-run defect:
  // "Tailor resume" renders on every row, and an application with no
  // stored posting never gets one.
  it.each([
    ["no_posting", 409],
    ["resume_unreadable", 409],
    ["application_not_found", 404],
  ])(
    "carries the server's explanation for %s (%i) instead of dropping it",
    async (error, status) => {
      const message = `explanation for ${error}`;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ error, message }, status)));

      const result = await requestTailoringSuggestions("app-1", "resume-1");

      expect(result).toEqual({ ok: false, status, message });
    },
  );

  it("still returns no message for a status that carries nothing useful", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ message: "boom" }, 500)));

    const result = await requestTailoringSuggestions("app-1", "resume-1");

    expect(result).toEqual({ ok: false, status: 500, message: undefined });
  });

  it("POSTs resumeId to the suggestions route and returns the parsed body on 200", async () => {
    const suggestionsBody = {
      applicationId: "app-1",
      resumeId: "resume-1",
      status: "suggested",
      skippedReason: null,
      // The story the set tells (ticket 7bc03a9) survives the parse like
      // every other field -- this client reshapes nothing.
      positioning: "Backend specialist with payments ownership",
      suggestions: [],
      refusals: [],
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(suggestionsBody)));

    const result = await requestTailoringSuggestions("app-1", "resume-1");

    expect(result).toEqual({ ok: true, data: suggestionsBody });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/applications/app-1/tailored-resume/suggestions");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ resumeId: "resume-1" });
  });

  it("URL-encodes the application id in the path", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json({
          applicationId: "a/b",
          resumeId: "r1",
          status: "skipped",
          skippedReason: "disabled",
          suggestions: [],
          refusals: [],
        }),
      ),
    );

    await requestTailoringSuggestions("a/b", "r1");

    const [url] = vi.mocked(fetch).mock.calls[0] as [string];
    expect(url).toBe("/api/applications/a%2Fb/tailored-resume/suggestions");
  });

  it("surfaces a 400's message rather than discarding it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ error: "invalid_resume_id", message: "nope" }, 400)),
    );

    await expect(requestTailoringSuggestions("app-1", "bad-id")).resolves.toEqual({
      ok: false,
      status: 400,
      message: "nope",
    });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(requestTailoringSuggestions("app-1", "resume-1")).resolves.toEqual({
      ok: false,
      status: 0,
    });
  });

  /**
   * Without a timeout, this call has NO bound at all -- a hung response
   * would leave the dialog's "Tailoring..." state with no way out, the
   * exact frozen-gate failure ticket 4c74773 named as the house rule. Same
   * two-test pattern as listApplications's own `timeoutMs` describe above:
   * omitting it changes nothing; passing it reaches `fetch` as a real,
   * abortable signal that actually fires.
   */
  describe("timeoutMs", () => {
    it("passes no signal at all when timeoutMs is omitted", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        json({
          applicationId: "app-1",
          resumeId: "resume-1",
          status: "skipped",
          skippedReason: "disabled",
          suggestions: [],
          refusals: [],
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await requestTailoringSuggestions("app-1", "resume-1");

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
      expect(init?.signal).toBeUndefined();
    });

    it("aborts once timeoutMs elapses, surfacing the same failure result as any other network error", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fetchMock = vi
          .fn()
          .mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
              });
            });
          });
        vi.stubGlobal("fetch", fetchMock);

        const resultPromise = requestTailoringSuggestions("app-1", "resume-1", {
          timeoutMs: 90_000,
        });
        await vi.advanceTimersByTimeAsync(90_500);
        const result = await resultPromise;

        expect(result).toEqual({ ok: false, status: 0 });
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
        expect(init?.signal).toBeInstanceOf(AbortSignal);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("submitTailoredResume", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  const anchor = { part: "word/document.xml", paragraphIndex: 3, expectedText: "Built things." };
  const approved: ApprovedChangeDto[] = [
    {
      suggestionId: "word/document.xml#3",
      requestedAnchor: anchor,
      actualAnchor: anchor,
      placement: "as_requested",
      replacementText: "Built things, measurably.",
      reason: "Quantifies impact.",
    },
  ];

  it("POSTs resumeId and approved together, and returns the stored record on 200", async () => {
    const stored = {
      id: "tr-1",
      applicationId: "app-1",
      resumeId: "resume-1",
      fileName: "resume-tailored.docx",
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      fileSize: 1234,
      createdAt: "2026-12-17T00:00:00.000Z",
      matchScore: null,
      approvedChanges: approved,
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(stored)));

    const result = await submitTailoredResume("app-1", "resume-1", approved);

    expect(result).toEqual({ ok: true, data: stored });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/applications/app-1/tailored-resume");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ resumeId: "resume-1", approved });
  });

  it("reports a 400 no_changes_approved with its own kind and message, rather than a generic failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json(
          {
            error: "no_changes_approved",
            message: "Approve at least one change to generate a tailored resume.",
          },
          400,
        ),
      ),
    );

    await expect(submitTailoredResume("app-1", "resume-1", [])).resolves.toEqual({
      ok: false,
      kind: "no_changes_approved",
      message: "Approve at least one change to generate a tailored resume.",
    });
  });

  it("falls back to 'other' for a 400 that isn't no_changes_approved", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ error: "invalid_approved", message: "bad shape" }, 400)),
    );

    await expect(submitTailoredResume("app-1", "resume-1", approved)).resolves.toEqual({
      ok: false,
      kind: "other",
      status: 400,
      message: "bad shape",
    });
  });

  /**
   * The recovery-path behaviour this ticket exists to build: a 409 names
   * every refused suggestionId, and this function must hand that list back
   * verbatim (as `refused`, under its own `kind`) rather than collapsing it
   * into a generic failure -- the caller cannot build the "drop these and
   * resubmit" retry without exactly this list.
   */
  it("reports a 409 changes_refused with the full refused list under its own kind", async () => {
    const refused = [
      {
        suggestionId: "word/document.xml#3",
        reason: "text_mismatch",
        part: "word/document.xml",
        paragraphIndex: 3,
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json(
          {
            error: "changes_refused",
            message: "Some approved changes no longer match this resume.",
            refused,
          },
          409,
        ),
      ),
    );

    await expect(submitTailoredResume("app-1", "resume-1", approved)).resolves.toEqual({
      ok: false,
      kind: "changes_refused",
      refused,
      message: "Some approved changes no longer match this resume.",
    });
  });

  it("falls back to 'other' for a 409 that isn't changes_refused (e.g. resume_unreadable)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ error: "resume_unreadable", message: "not a .docx" }, 409)),
    );

    await expect(submitTailoredResume("app-1", "resume-1", approved)).resolves.toEqual({
      ok: false,
      kind: "other",
      status: 409,
      message: "not a .docx",
    });
  });

  it("returns a failure result instead of throwing when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await expect(submitTailoredResume("app-1", "resume-1", approved)).resolves.toEqual({
      ok: false,
      kind: "other",
      status: 0,
    });
  });

  it("reports a 404/500/etc as 'other' with the real status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    await expect(submitTailoredResume("app-1", "resume-1", approved)).resolves.toEqual({
      ok: false,
      kind: "other",
      status: 500,
    });
  });
});

describe("tailoredResumeFileUrl", () => {
  it("builds the same-origin /api download URL, with the application id encoded", () => {
    expect(tailoredResumeFileUrl("app-1")).toBe("/api/applications/app-1/tailored-resume/file");
    expect(tailoredResumeFileUrl("a/b")).toBe("/api/applications/a%2Fb/tailored-resume/file");
  });
});

// --------------------------------------------------------------------------
// ApplyBot pause-and-resume (ticket b1f1a40, child #6).
// --------------------------------------------------------------------------

describe("listApplyBotJobsNeedingInput", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns a failure result when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(listApplyBotJobsNeedingInput()).resolves.toEqual({ ok: false, status: 0 });
  });

  it("returns a failure result on a non-2xx response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 500 })));
    await expect(listApplyBotJobsNeedingInput()).resolves.toEqual({ ok: false, status: 500 });
  });

  /**
   * THE BUG THIS PINS: DashboardPage.test.tsx mounts this component's
   * section on (effectively) every test in that file, and most of its
   * hundreds of fetch mocks have never heard of /applybot/jobs/needs-input
   * -- they fall through to returning SOME OTHER endpoint's JSON body
   * (e.g. the applications list, `{ applications: [...], pagination: {} }`),
   * which is valid JSON with no `jobs` field. Without this check,
   * `{ ok: true, data: { jobs: undefined } }` reached the component and
   * `for (const job of undefined)` threw, crashing every such test.
   */
  it("returns a failure result for a 200 whose body has no `jobs` array -- not an empty list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ applications: [], pagination: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(listApplyBotJobsNeedingInput()).resolves.toEqual({ ok: false, status: 0 });
  });

  it("returns the jobs array on a well-formed 200", async () => {
    const jobs = [
      {
        jobId: "job-1",
        applicationId: "app-1",
        summary: "ApplyBot needs one answer before it can fill this application in.",
        pausedAt: "2026-12-26T12:00:00.000Z",
        questions: [],
        plan: null,
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ jobs }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(listApplyBotJobsNeedingInput()).resolves.toEqual({ ok: true, data: { jobs } });
  });
});

describe("answerApplyBotJobQuestions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs the answers as JSON to the job's own answers endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ questions: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await answerApplyBotJobQuestions("job-1", [
      { questionId: "q-1", answer: "five years", saveForFutureApplications: true },
    ]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/applybot/jobs/job-1/answers");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      answers: [{ questionId: "q-1", answer: "five years", saveForFutureApplications: true }],
    });
  });

  it("returns a failure result on a non-2xx response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    await expect(
      answerApplyBotJobQuestions("job-1", [
        { questionId: "q-1", answer: "x", saveForFutureApplications: false },
      ]),
    ).resolves.toEqual({ ok: false, status: 404 });
  });
});

describe("resumeApplyBotJob", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs to the job's own resume endpoint, with the id encoded", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "resumed" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await resumeApplyBotJob("job 1/2");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/applybot/jobs/job%201%2F2/resume");
    expect(init.method).toBe("POST");
    expect(result).toEqual({ ok: true, data: { status: "resumed" } });
  });

  it("returns a failure result on a non-2xx response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    await expect(resumeApplyBotJob("job-1")).resolves.toEqual({ ok: false, status: 404 });
  });
});

describe("enqueueApplyBotJob (ticket b3235ef)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs to the application's own applybot-jobs endpoint, with the id encoded", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: "enqueued", jobId: "job-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await enqueueApplyBotJob("app 1/2");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/applications/app%201%2F2/applybot-jobs");
    expect(init.method).toBe("POST");
    expect(result).toEqual({ ok: true, data: { status: "enqueued", jobId: "job-1" } });
  });

  it("returns ok:true with status 'already-queued' on a 200 (the double-press case)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: "already-queued", jobId: "job-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(enqueueApplyBotJob("app-1")).resolves.toEqual({
      ok: true,
      data: { status: "already-queued", jobId: "job-1" },
    });
  });

  it("returns a failure result with the body's own error code on a 409 (needs_human)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "needs_human", message: "stuck", jobId: "job-1" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(enqueueApplyBotJob("app-1")).resolves.toEqual({
      ok: false,
      status: 409,
      error: "needs_human",
    });
  });

  it("returns a failure result with error null on a 404 whose body isn't readable as JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not json", { status: 404 })));
    await expect(enqueueApplyBotJob("app-1")).resolves.toEqual({
      ok: false,
      status: 404,
      error: null,
    });
  });

  it("returns a failure result when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(enqueueApplyBotJob("app-1")).resolves.toEqual({
      ok: false,
      status: 0,
      error: null,
    });
  });
});

describe("getApplyBotQueueStatus (ticket b3235ef)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns a failure result when fetch itself rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(getApplyBotQueueStatus()).resolves.toEqual({ ok: false, status: 0 });
  });

  it("returns a failure result on a non-2xx response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 500 })));
    await expect(getApplyBotQueueStatus()).resolves.toEqual({ ok: false, status: 500 });
  });

  /**
   * Same "a malformed 200 is a failure, not real data" posture as
   * listApplyBotJobsNeedingInput's own pinned test above -- the many
   * fetch mocks elsewhere in this app's test suite that have never heard
   * of GET /applybot/jobs/queue fall through to returning some OTHER
   * endpoint's JSON body (e.g. the applications list), which has neither
   * `queuedCount` nor `runningCount`.
   */
  it("returns a failure result for a 200 body missing queuedCount/runningCount", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ applications: [], pagination: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(getApplyBotQueueStatus()).resolves.toEqual({ ok: false, status: 0 });
  });

  /**
   * Ticket c7b29e1: `applicationIds` is now part of the well-formed
   * shape too -- a body missing it (e.g. an OLDER server, or a test mock
   * nobody updated) must be treated the same as any other malformed 200,
   * not silently answered with an empty array that then disables nothing
   * and discloses nothing wrong.
   */
  it("returns a failure result for a 200 body missing applicationIds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ queuedCount: 2, runningCount: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(getApplyBotQueueStatus()).resolves.toEqual({ ok: false, status: 0 });
  });

  it("returns the counts and application ids on a well-formed 200", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ queuedCount: 2, runningCount: 1, applicationIds: ["app-1", "app-2"] }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      ),
    );
    await expect(getApplyBotQueueStatus()).resolves.toEqual({
      ok: true,
      data: { queuedCount: 2, runningCount: 1, applicationIds: ["app-1", "app-2"] },
    });
  });

  it("filters out non-string entries from applicationIds rather than trusting a malformed array", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            queuedCount: 1,
            runningCount: 0,
            applicationIds: ["app-1", 42, null, "app-2"],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      ),
    );
    await expect(getApplyBotQueueStatus()).resolves.toEqual({
      ok: true,
      data: { queuedCount: 1, runningCount: 0, applicationIds: ["app-1", "app-2"] },
    });
  });
});
