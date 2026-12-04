import type { ApplicationResponse, ListApplicationsResponse } from "@friendly-job-finder/shared";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPage from "./DashboardPage.tsx";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeApplication(overrides: Partial<ApplicationResponse>): ApplicationResponse {
  return {
    id: "app-1",
    company: "Acme Co",
    role: "Senior Widget Engineer",
    notes: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    currentStatus: "applied",
    statusHistory: [],
    ...overrides,
  };
}

describe("DashboardPage", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/dashboard");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.pushState({}, "", "/");
  });

  it("redirects to the splash page instead of rendering dashboard content when signed out", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ error: "unauthenticated", message: "Sign in to continue." }, 401),
        ),
    );
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    render(<DashboardPage />);

    await waitFor(() => {
      expect(window.location.pathname).toBe("/");
    });

    // Replace, not push -- see router.tsx: an unasked-for redirect must not
    // leave "/dashboard" as a Back-able history entry.
    expect(replaceSpy).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("application-list")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-empty-state")).not.toBeInTheDocument();

    replaceSpy.mockRestore();
    pushSpy.mockRestore();
  });

  it("redirects to the splash page instead of rendering dashboard content when signed in but no resume is linked (ticket 95e99a7)", async () => {
    // apps/api/src/applications/routes.ts's requireResume answers exactly
    // this -- 403 resume_required -- for a signed-in user with no linked
    // resume. The dashboard gate has to treat it the same as a 401: back
    // to "/", where both halves of onboarding live.
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ error: "resume_required", message: "Upload a resume to continue." }, 403),
        ),
    );
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    render(<DashboardPage />);

    await waitFor(() => {
      expect(window.location.pathname).toBe("/");
    });

    expect(replaceSpy).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("application-list")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-empty-state")).not.toBeInTheDocument();

    replaceSpy.mockRestore();
    pushSpy.mockRestore();
  });

  it("shows a friendly empty state for a user with zero applications", async () => {
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
    });
    expect(screen.getByText(/nothing to show yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/lorem ipsum/i)).not.toBeInTheDocument();
    // Must not imply the 5-event statusHistory tail is a complete record.
    expect(screen.queryByText(/full history/i)).not.toBeInTheDocument();

    // The empty state's CTA into /preferences (ticket 6fd665c) -- a
    // reachable link, not a forced redirect: this page must still render
    // its own content rather than bouncing the user away.
    const cta = screen.getByTestId("preferences-cta");
    expect(cta).toBeInTheDocument();
    // Button's `asChild` merges its props (including this test id) onto the
    // single <a> child via Radix Slot, so `cta` IS the anchor itself here,
    // not a wrapper to drill into.
    expect(cta).toHaveAttribute("href", "/preferences");
  });

  it("does not show the /preferences CTA once the user has applications, but keeps the persistent header link", async () => {
    const body: ListApplicationsResponse = {
      applications: [makeApplication({})],
      pagination: { limit: 20, offset: 0, total: 1 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("preferences-cta")).not.toBeInTheDocument();

    // Without this, a user with applications already has no way back to
    // /preferences at all -- the empty-state CTA only ever rendered for a
    // user with zero applications (review finding on ticket 6fd665c's
    // first round).
    expect(screen.getByTestId("preferences-link")).toHaveAttribute("href", "/preferences");
  });

  it("shows the persistent /preferences link even for a user with zero applications", async () => {
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
    });
    expect(screen.getByTestId("preferences-link")).toHaveAttribute("href", "/preferences");
  });

  it("renders a populated list with visually distinct status indicators", async () => {
    const body: ListApplicationsResponse = {
      applications: [
        makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        makeApplication({
          id: "2",
          company: "Globex",
          role: "Designer",
          currentStatus: "needs_action",
        }),
        makeApplication({
          id: "3",
          company: "Initech",
          role: "PM",
          currentStatus: "applied",
        }),
        makeApplication({
          id: "4",
          company: "Umbrella",
          role: "Analyst",
          currentStatus: "heard_back",
        }),
        makeApplication({
          id: "5",
          company: "Hooli",
          role: "Intern",
          currentStatus: "interviewing",
        }),
        makeApplication({ id: "6", company: "Soylent", role: "Lead", currentStatus: "offer" }),
        makeApplication({
          id: "7",
          company: "Massive Dynamic",
          role: "Architect",
          currentStatus: "rejected",
        }),
        makeApplication({ id: "8", company: "Stark", role: "Intern II", currentStatus: "closed" }),
        makeApplication({ id: "9", company: "Wayne", role: "Clerk", currentStatus: null }),
      ],
      pagination: { limit: 20, offset: 0, total: 9 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });

    const cards = screen.getAllByTestId("application-card");
    expect(cards).toHaveLength(9);

    const badges = screen.getAllByTestId("status-badge");
    expect(badges).toHaveLength(9);

    // Each status (including "no status yet") gets its own class set --
    // the "visually distinguished by status category" acceptance criterion,
    // now covering all eight statuses plus the no-status case.
    const classNames = badges.map((badge) => badge.className);
    expect(new Set(classNames).size).toBe(classNames.length);

    expect(screen.getByText("Acme")).toBeInTheDocument();
    expect(screen.getByText("Backlog")).toBeInTheDocument();
    expect(screen.getByText("Needs action")).toBeInTheDocument();
    expect(screen.getByText("Applied")).toBeInTheDocument();
    expect(screen.getByText("Heard back")).toBeInTheDocument();
    expect(screen.getByText("Interviewing")).toBeInTheDocument();
    expect(screen.getByText("Offer")).toBeInTheDocument();
    expect(screen.getByText("Rejected")).toBeInTheDocument();
    expect(screen.getByText("Closed")).toBeInTheDocument();
    expect(screen.getByText("No status yet")).toBeInTheDocument();

    // When the fetched page already holds every application the user has,
    // the subtitle must not claim a count it can't back up either way --
    // but it also has nothing to caveat here, so no "Showing X of Y".
    expect(screen.getByTestId("dashboard-subtitle").textContent).not.toMatch(/showing \d+ of/i);
  });

  it("shows a generic error state on a non-401 failure, without redirecting", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("shows a generic error state, without redirecting, when fetch itself rejects (offline/DNS/CORS)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("shows a generic error state, without redirecting, when the response body is not valid JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html>not json</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("does not overclaim completeness when the page is truncated by pagination", async () => {
    const applications = Array.from({ length: 20 }, (_, i) =>
      makeApplication({ id: `app-${i}`, company: `Company ${i}`, role: "Engineer" }),
    );
    const body: ListApplicationsResponse = {
      applications,
      // The real total (57) is far larger than this page's 20 -- the
      // dashboard must say so, not claim this is "everything you're
      // tracking".
      pagination: { limit: 20, offset: 0, total: 57 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });

    expect(screen.getAllByTestId("application-card")).toHaveLength(20);
    const subtitle = screen.getByTestId("dashboard-subtitle").textContent ?? "";
    expect(subtitle).toMatch(/showing 20 of 57/i);
    expect(subtitle).not.toMatch(/everything/i);
  });

  it("shows the time-of-day greeting with the signed-in user's derived display name when GET /auth/session succeeds", async () => {
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          return Promise.resolve(
            jsonResponse({ user: { id: "u1", email: "nicole@griesmeyer.org" } }),
          );
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-greeting")).toBeInTheDocument();
    });

    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening), Nicole\.$/i);
  });

  it("shows the greeting without a name when GET /auth/session fails, without erroring the whole page", async () => {
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          return Promise.resolve(new Response(null, { status: 401 }));
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-greeting")).toBeInTheDocument();
    });

    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening)\.$/i);
    expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
  });

  it("shows the greeting without a name, without erroring the page, when GET /auth/session returns a literal JSON null body", async () => {
    // A 200 with a `null` body is a real response shape a server can send;
    // response.json() resolves it to the JS value `null`, not an object.
    // getSession() returns {ok:true, data:null} in that case -- the bug
    // this guards is reaching into `.user` on that `null` without an
    // optional-chain on `.data` itself.
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          return Promise.resolve(
            new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
          );
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-greeting")).toBeInTheDocument();
    });

    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening)\.$/i);
    expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
  });

  it("renders the already-successful applications list promptly even when GET /auth/session hangs indefinitely", async () => {
    const applications = [makeApplication({ id: "1", company: "Acme", role: "Engineer" })];
    const body: ListApplicationsResponse = {
      applications,
      pagination: { limit: 20, offset: 0, total: 1 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          // Never resolves -- simulates a hung/very slow /auth/session.
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    // A short timeout on purpose: this is the regression this test exists
    // to catch -- if the applications list were still waiting on the
    // hung /auth/session call (e.g. a shared Promise.all), this would
    // still be on "Loading your dashboard..." well past this window.
    await waitFor(
      () => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      },
      { timeout: 300 },
    );

    // The greeting still renders (time-of-day only), just without a name --
    // /auth/session never got the chance to resolve.
    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening)\.$/i);
  });

  it("redirects a signed-out visitor promptly even when GET /auth/session hangs indefinitely", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          // Never resolves -- the redirect must not wait on this either.
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(new Response(null, { status: 401 }));
      }),
    );

    render(<DashboardPage />);

    await waitFor(
      () => {
        expect(window.location.pathname).toBe("/");
      },
      { timeout: 300 },
    );
  });

  it("shows the raw status instead of falsely claiming 'no status yet' for a status this build doesn't recognize", async () => {
    const body: ListApplicationsResponse = {
      applications: [
        makeApplication({
          id: "1",
          company: "FutureCo",
          role: "Engineer",
          // A status a newer apps/api might start returning before this
          // page's STATUS_META is updated to know about it.
          currentStatus: "withdrawn" as unknown as ApplicationResponse["currentStatus"],
        }),
      ],
      pagination: { limit: 20, offset: 0, total: 1 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });

    expect(screen.getByText("withdrawn")).toBeInTheDocument();
    expect(screen.queryByText("No status yet")).not.toBeInTheDocument();
  });
});
