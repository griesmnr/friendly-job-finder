import type { ApplicationResponse, ListApplicationsResponse } from "@friendly-job-finder/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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

    const rows = screen.getAllByTestId("application-row");
    expect(rows).toHaveLength(9);

    const badges = screen.getAllByTestId("status-badge");
    expect(badges).toHaveLength(9);

    // Each status (including "no status yet") is visually distinguished --
    // the "visually distinguished by status category" acceptance criterion.
    // As of 2026-12-04, that distinction lives in a small leading dot
    // (badge.tsx's STATUS_DOT_CLASS), not in the pill's own className --
    // every status badge now renders the identical neutral pill (matching
    // Claude Duet's own legend structure), so asserting on `badge.className`
    // here would fail for the right reason (it's deliberately the same for
    // all nine) rather than catching a real regression. "No status yet"
    // renders no dot at all, which is itself distinct from every real
    // status (all of which do), hence the `?? "no-dot"` fallback.
    const dotClasses = badges.map(
      (badge) => badge.querySelector('[data-testid="status-dot"]')?.className ?? "no-dot",
    );
    expect(new Set(dotClasses).size).toBe(dotClasses.length);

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

    expect(screen.getAllByTestId("application-row")).toHaveLength(20);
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

  describe("status summary", () => {
    it("reflects the real per-status counts of the loaded applications, not a static mock", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
          makeApplication({ id: "2", company: "Globex", role: "PM", currentStatus: "backlog" }),
          makeApplication({
            id: "3",
            company: "Initech",
            role: "Designer",
            currentStatus: "applied",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 3 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("status-summary")).toBeInTheDocument();
      });

      expect(screen.getByTestId("status-summary-segment-backlog")).toHaveAttribute(
        "data-count",
        "2",
      );
      expect(screen.getByTestId("status-summary-segment-applied")).toHaveAttribute(
        "data-count",
        "1",
      );
      expect(screen.getByTestId("status-summary-segment-offer")).toHaveAttribute("data-count", "0");
    });
  });

  describe("status filter pills", () => {
    it("filters the visible list to one status when its pill is clicked, and the 'All' pill returns to the unfiltered list", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "applied" }),
          makeApplication({
            id: "2",
            company: "Globex",
            role: "Designer",
            currentStatus: "offer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.click(screen.getByTestId("status-filter-offer"));

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Globex")).toBeInTheDocument();
      expect(screen.queryByText("Acme")).not.toBeInTheDocument();

      // The "All" pill is the way back to the unfiltered list.
      fireEvent.click(screen.getByTestId("status-filter-all"));

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      expect(screen.getByText("Acme")).toBeInTheDocument();
      expect(screen.getByText("Globex")).toBeInTheDocument();
    });

    it("blames the status filter, not search, for an empty result when no search text was typed", async () => {
      // Regression: clicking a status pill with zero matching applications,
      // with the search box untouched, must not claim "No applications
      // match your search" -- nothing was searched for. The empty result
      // here is entirely the filter's doing.
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "applied" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // "Offer" has zero matching applications in this dataset.
      fireEvent.click(screen.getByTestId("status-filter-offer"));

      await waitFor(() => {
        expect(screen.getByTestId("application-list-empty")).toBeInTheDocument();
      });
      const message = screen.getByTestId("application-list-empty").textContent ?? "";
      expect(message).not.toMatch(/search/i);
      expect(message).toMatch(/status/i);
    });
  });

  describe("summary and pill counts reflect the full dataset, not the current filter/search", () => {
    it("keeps the summary bar's data-count and pill counts unchanged while a status filter and a search are both active", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
          makeApplication({ id: "2", company: "Globex", role: "PM", currentStatus: "backlog" }),
          makeApplication({
            id: "3",
            company: "Initech",
            role: "Designer",
            currentStatus: "applied",
          }),
          makeApplication({
            id: "4",
            company: "Umbrella",
            role: "Analyst",
            currentStatus: "offer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 4 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(4);
      });

      // Baseline counts before touching the filter/search.
      expect(screen.getByTestId("status-summary-segment-backlog")).toHaveAttribute(
        "data-count",
        "2",
      );
      expect(screen.getByTestId("status-summary-segment-applied")).toHaveAttribute(
        "data-count",
        "1",
      );
      expect(screen.getByTestId("status-summary-segment-offer")).toHaveAttribute("data-count", "1");

      // Narrow the visible list down to a single row via both a status
      // filter and a search term.
      fireEvent.click(screen.getByTestId("status-filter-backlog"));
      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "Acme" } });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // The summary bar and pill labels must still report the FULL
      // dataset's counts -- unaffected by the now-narrowed visible list.
      expect(screen.getByTestId("status-summary-segment-backlog")).toHaveAttribute(
        "data-count",
        "2",
      );
      expect(screen.getByTestId("status-summary-segment-applied")).toHaveAttribute(
        "data-count",
        "1",
      );
      expect(screen.getByTestId("status-summary-segment-offer")).toHaveAttribute("data-count", "1");
      expect(screen.getByTestId("status-filter-backlog").textContent).toMatch(/\(2\)/);
      expect(screen.getByTestId("status-filter-applied").textContent).toMatch(/\(1\)/);
      expect(screen.getByTestId("status-filter-offer").textContent).toMatch(/\(1\)/);
    });
  });

  describe("search", () => {
    it("filters by company or role, case-insensitively, as the user types", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme Co", role: "Senior Engineer" }),
          makeApplication({ id: "2", company: "Globex", role: "Product Designer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      // Case-insensitive substring match against company...
      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "ACME" } });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Acme Co")).toBeInTheDocument();

      // ...and against role.
      fireEvent.change(screen.getByTestId("application-search"), {
        target: { value: "designer" },
      });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Globex")).toBeInTheDocument();
    });

    it("shows a no-match empty state when the search matches nothing", async () => {
      const body: ListApplicationsResponse = {
        applications: [makeApplication({ id: "1", company: "Acme Co", role: "Engineer" })],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      fireEvent.change(screen.getByTestId("application-search"), {
        target: { value: "no such company" },
      });

      await waitFor(() => {
        expect(screen.getByTestId("application-list-empty")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("application-row")).not.toBeInTheDocument();
    });

    it("treats a whitespace-only search as empty, showing everything rather than matching nothing", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme Co", role: "Engineer" }),
          makeApplication({ id: "2", company: "Globex", role: "Designer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "   " } });

      // Still both rows -- the trimmed query is empty, so this is not "no
      // match", it's "no search typed".
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      expect(screen.queryByTestId("application-list-empty")).not.toBeInTheDocument();
    });
  });

  describe("status filter and search combine with AND", () => {
    it("shows only applications that match BOTH the active status filter and the search term, not the union of either alone", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Acme Co",
            role: "Engineer",
            currentStatus: "applied",
          }),
          makeApplication({
            id: "2",
            company: "Globex",
            role: "Designer",
            currentStatus: "applied",
          }),
          makeApplication({
            id: "3",
            company: "Acme Industries",
            role: "PM",
            currentStatus: "offer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 3 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(3);
      });

      // Filter to "applied" (2 rows: Acme Co, Globex), then search "Acme"
      // (matches Acme Co among the applied rows, AND would also match
      // Acme Industries if the filter weren't actually applied). Only the
      // intersection -- Acme Co -- should remain.
      fireEvent.click(screen.getByTestId("status-filter-applied"));

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "acme" } });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Acme Co")).toBeInTheDocument();
      // Neither the search-only match (Acme Industries, wrong status) nor
      // the filter-only match (Globex, doesn't match "acme") should show.
      expect(screen.queryByText("Acme Industries")).not.toBeInTheDocument();
      expect(screen.queryByText("Globex")).not.toBeInTheDocument();
    });
  });

  describe("Gmail connection status and disconnect (ticket 3f76583)", () => {
    function stubFetchWithGmail(gmail: { connected: boolean; readonlyGranted: boolean }) {
      const applicationsBody: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      return vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          return Promise.resolve(
            jsonResponse({ user: { id: "u1", email: "nicole@griesmeyer.org" }, gmail }),
          );
        }
        if (url.includes("/auth/google/disconnect") && init?.method === "POST") {
          return Promise.resolve(jsonResponse({ status: "disconnected", revokedAtGoogle: true }));
        }
        return Promise.resolve(jsonResponse(applicationsBody));
      });
    }

    it("shows a connected state with a working Disconnect control when Gmail is fully connected", async () => {
      vi.stubGlobal("fetch", stubFetchWithGmail({ connected: true, readonlyGranted: true }));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-connected")).toBeInTheDocument();
      });
      expect(screen.getByTestId("gmail-disconnect-button")).toBeInTheDocument();
    });

    it("invites a user who withheld Gmail access during consent (readonlyGranted: false) to grant it, not nothing", async () => {
      vi.stubGlobal("fetch", stubFetchWithGmail({ connected: true, readonlyGranted: false }));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-readonly-missing")).toBeInTheDocument();
      });
      expect(screen.getByTestId("gmail-grant-link")).toHaveAttribute("href", "/api/auth/google");
      // Must not claim tracking is active when read access was withheld.
      expect(screen.queryByTestId("gmail-connected")).not.toBeInTheDocument();
    });

    it("invites reconnect when Gmail is not connected at all", async () => {
      vi.stubGlobal("fetch", stubFetchWithGmail({ connected: false, readonlyGranted: false }));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnected")).toBeInTheDocument();
      });
      expect(screen.getByTestId("gmail-reconnect-link")).toHaveAttribute(
        "href",
        "/api/auth/google",
      );
    });

    it("clicking Disconnect calls POST /auth/google/disconnect and updates the dashboard to no longer claim tracking is active", async () => {
      const fetchMock = stubFetchWithGmail({ connected: true, readonlyGranted: true });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnect-button")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("gmail-disconnect-button"));

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnected")).toBeInTheDocument();
      });

      // The endpoint was actually called.
      expect(
        fetchMock.mock.calls.some((call) => {
          const [input, init] = call as [RequestInfo | URL, RequestInit?];
          const url = typeof input === "string" ? input : input.toString();
          return url.includes("/auth/google/disconnect") && init?.method === "POST";
        }),
      ).toBe(true);

      // No longer claims tracking is active.
      expect(screen.queryByTestId("gmail-connected")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-disconnect-button")).not.toBeInTheDocument();
    });

    it("shows the honest revokedAtGoogle: false message after disconnecting, instead of a false clean-disconnect claim", async () => {
      const applicationsBody: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      const fetchMock = vi
        .fn()
        .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/auth/session")) {
            return Promise.resolve(
              jsonResponse({
                user: { id: "u1", email: "nicole@griesmeyer.org" },
                gmail: { connected: true, readonlyGranted: true },
              }),
            );
          }
          if (url.includes("/auth/google/disconnect") && init?.method === "POST") {
            // The honest partial-disconnect case: apps/api could not confirm
            // Google revoked the grant.
            return Promise.resolve(
              jsonResponse({
                status: "disconnected",
                revokedAtGoogle: false,
                message:
                  "Gmail is disconnected here, but Google did not confirm the revocation. Remove this app's access at https://myaccount.google.com/permissions.",
              }),
            );
          }
          return Promise.resolve(jsonResponse(applicationsBody));
        });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnect-button")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("gmail-disconnect-button"));

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnect-incomplete")).toBeInTheDocument();
      });

      // Must not show the plain "disconnected cleanly" message or claim
      // tracking is still active -- the honest message takes its place.
      expect(screen.queryByTestId("gmail-disconnected")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-connected")).not.toBeInTheDocument();
      const message = screen.getByTestId("gmail-disconnect-incomplete").textContent ?? "";
      expect(message).toMatch(/myaccount\.google\.com\/permissions/);

      // Still offers a way to finish the job themselves and to reconnect.
      expect(screen.getByTestId("gmail-reconnect-link")).toHaveAttribute(
        "href",
        "/api/auth/google",
      );
    });

    it("shows an error and does not falsely claim disconnection when the disconnect call fails", async () => {
      const applicationsBody: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      const fetchMock = vi
        .fn()
        .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/auth/session")) {
            return Promise.resolve(
              jsonResponse({
                user: { id: "u1", email: "nicole@griesmeyer.org" },
                gmail: { connected: true, readonlyGranted: true },
              }),
            );
          }
          if (url.includes("/auth/google/disconnect") && init?.method === "POST") {
            return Promise.resolve(new Response(null, { status: 500 }));
          }
          return Promise.resolve(jsonResponse(applicationsBody));
        });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnect-button")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("gmail-disconnect-button"));

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnect-error")).toBeInTheDocument();
      });

      // Still claims connected -- the call failed, nothing actually changed.
      expect(screen.getByTestId("gmail-connected")).toBeInTheDocument();
      expect(screen.queryByTestId("gmail-disconnected")).not.toBeInTheDocument();
    });

    it("renders nothing for Gmail status when GET /auth/session fails, without erroring the page", async () => {
      const applicationsBody: ListApplicationsResponse = {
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
          return Promise.resolve(jsonResponse(applicationsBody));
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-greeting")).toBeInTheDocument();
      });

      expect(screen.queryByTestId("gmail-status")).not.toBeInTheDocument();
      expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
    });
  });

  describe("backlog prioritization", () => {
    it("renders backlog-status applications first, ahead of every other status, regardless of load order", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Applied Co", role: "A", currentStatus: "applied" }),
          makeApplication({
            id: "2",
            company: "Rejected Co",
            role: "B",
            currentStatus: "rejected",
          }),
          makeApplication({
            id: "3",
            company: "Backlog Co One",
            role: "C",
            currentStatus: "backlog",
          }),
          makeApplication({ id: "4", company: "Offer Co", role: "D", currentStatus: "offer" }),
          makeApplication({
            id: "5",
            company: "Backlog Co Two",
            role: "E",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 5 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(5);
      });

      const rows = screen.getAllByTestId("application-row");
      const companiesInOrder = rows.map((row) => row.textContent);

      // Both backlog applications come first (in their original relative
      // order), ahead of every non-backlog application (also in their
      // original relative order) -- not just "somewhere higher up".
      expect(companiesInOrder[0]).toContain("Backlog Co One");
      expect(companiesInOrder[1]).toContain("Backlog Co Two");
      expect(companiesInOrder[2]).toContain("Applied Co");
      expect(companiesInOrder[3]).toContain("Rejected Co");
      expect(companiesInOrder[4]).toContain("Offer Co");

      expect(rows[0]).toHaveAttribute("data-status", "backlog");
      expect(rows[1]).toHaveAttribute("data-status", "backlog");
    });
  });
});
