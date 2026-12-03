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
  });

  it("renders a populated list with visually distinct status indicators", async () => {
    const body: ListApplicationsResponse = {
      applications: [
        makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "applied" }),
        makeApplication({
          id: "2",
          company: "Globex",
          role: "Designer",
          currentStatus: "interviewing",
        }),
        makeApplication({ id: "3", company: "Initech", role: "PM", currentStatus: "offer" }),
        makeApplication({
          id: "4",
          company: "Umbrella",
          role: "Analyst",
          currentStatus: "rejected",
        }),
        makeApplication({ id: "5", company: "Hooli", role: "Intern", currentStatus: null }),
      ],
      pagination: { limit: 20, offset: 0, total: 5 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });

    const cards = screen.getAllByTestId("application-card");
    expect(cards).toHaveLength(5);

    const badges = screen.getAllByTestId("status-badge");
    expect(badges).toHaveLength(5);

    // Each status (including "no status yet") gets its own class set --
    // the "visually distinguished by status category" acceptance criterion.
    const classNames = badges.map((badge) => badge.className);
    expect(new Set(classNames).size).toBe(classNames.length);

    expect(screen.getByText("Acme")).toBeInTheDocument();
    expect(screen.getByText("Applied")).toBeInTheDocument();
    expect(screen.getByText("Interviewing")).toBeInTheDocument();
    expect(screen.getByText("Offer")).toBeInTheDocument();
    expect(screen.getByText("Rejected")).toBeInTheDocument();
    expect(screen.getByText("No status yet")).toBeInTheDocument();
  });

  it("shows a generic error state on a non-401 failure, without redirecting", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/dashboard");
  });
});
