import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "./SettingsPage.tsx";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("SettingsPage", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/settings");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.pushState({}, "", "/");
  });

  // Mirrors PreferencesPage's own equivalent test (ticket 3e9fd91:
  // SettingsPage is gated the same way /preferences is) -- GET
  // /auth/session's 401 is this page's entire auth gate.
  it("redirects to the splash page instead of rendering settings content when signed out", async () => {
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

    render(<SettingsPage />);

    await waitFor(() => {
      expect(window.location.pathname).toBe("/");
    });

    // Replace, not push -- see router.tsx: an unasked-for redirect must not
    // leave "/settings" as a Back-able history entry.
    expect(replaceSpy).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("gmail-connection-card")).not.toBeInTheDocument();
    expect(screen.queryByTestId("search-preferences-card")).not.toBeInTheDocument();

    replaceSpy.mockRestore();
    pushSpy.mockRestore();
  });

  // Ticket e4a0d35: Settings is the hub search preferences are reached
  // from -- a second card alongside the existing Gmail connection one,
  // linking out to the existing /preferences page rather than inlining its
  // form.
  describe("Search preferences card (ticket e4a0d35)", () => {
    it("shows a Search preferences card linking to /preferences, alongside the unchanged Gmail connection card", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            user: { id: "u1", email: "nicole@griesmeyer.org" },
            gmail: { connected: true, readonlyGranted: true },
          }),
        ),
      );

      render(<SettingsPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-connection-card")).toBeInTheDocument();
      });

      // Both cards present -- the hub, not a replacement.
      expect(screen.getByTestId("gmail-connection-card")).toBeInTheDocument();
      expect(screen.getByTestId("search-preferences-card")).toBeInTheDocument();
      expect(screen.getByTestId("search-preferences-link")).toHaveAttribute("href", "/preferences");
    });
  });

  it("shows a generic error state, without redirecting, on a non-401 session failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    render(<SettingsPage />);

    await waitFor(() => {
      expect(screen.getByTestId("settings-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/settings");
  });

  it("shows a generic error state, without redirecting, when fetch itself rejects (offline/DNS/CORS)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    render(<SettingsPage />);

    await waitFor(() => {
      expect(screen.getByTestId("settings-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/settings");
  });

  // Gmail connection status and disconnect (ticket 3f76583) -- relocated
  // here from DashboardPage.test.tsx per ticket 3e9fd91. GmailStatus's own
  // behavior is unchanged; only where it renders moved.
  describe("Gmail connection status and disconnect (ticket 3f76583)", () => {
    function stubFetchWithGmail(gmail: { connected: boolean; readonlyGranted: boolean }) {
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
        return Promise.resolve(jsonResponse({ error: "not_found" }, 404));
      });
    }

    it("shows a connected state with a working Disconnect control when Gmail is fully connected", async () => {
      vi.stubGlobal("fetch", stubFetchWithGmail({ connected: true, readonlyGranted: true }));

      render(<SettingsPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-connected")).toBeInTheDocument();
      });
      expect(screen.getByTestId("gmail-disconnect-button")).toBeInTheDocument();
    });

    it("invites a user who withheld Gmail access during consent (readonlyGranted: false) to grant it, not nothing", async () => {
      vi.stubGlobal("fetch", stubFetchWithGmail({ connected: true, readonlyGranted: false }));

      render(<SettingsPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-readonly-missing")).toBeInTheDocument();
      });
      expect(screen.getByTestId("gmail-grant-link")).toHaveAttribute("href", "/api/auth/google");
      // Must not claim tracking is active when read access was withheld.
      expect(screen.queryByTestId("gmail-connected")).not.toBeInTheDocument();
    });

    it("invites reconnect when Gmail is not connected at all", async () => {
      vi.stubGlobal("fetch", stubFetchWithGmail({ connected: false, readonlyGranted: false }));

      render(<SettingsPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnected")).toBeInTheDocument();
      });
      expect(screen.getByTestId("gmail-reconnect-link")).toHaveAttribute(
        "href",
        "/api/auth/google",
      );
    });

    it("clicking Disconnect calls POST /auth/google/disconnect and updates the page to no longer claim tracking is active", async () => {
      const fetchMock = stubFetchWithGmail({ connected: true, readonlyGranted: true });
      vi.stubGlobal("fetch", fetchMock);

      render(<SettingsPage />);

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
          return Promise.resolve(jsonResponse({ error: "not_found" }, 404));
        });
      vi.stubGlobal("fetch", fetchMock);

      render(<SettingsPage />);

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
          return Promise.resolve(jsonResponse({ error: "not_found" }, 404));
        });
      vi.stubGlobal("fetch", fetchMock);

      render(<SettingsPage />);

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

    it("defaults to a disconnected Gmail state when a successful session response omits the `gmail` field", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/auth/session")) {
            return Promise.resolve(
              jsonResponse({ user: { id: "u1", email: "nicole@griesmeyer.org" } }),
            );
          }
          return Promise.resolve(jsonResponse({ error: "not_found" }, 404));
        }),
      );

      render(<SettingsPage />);

      await waitFor(() => {
        expect(screen.getByTestId("gmail-disconnected")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("settings-error")).not.toBeInTheDocument();
    });
  });
});
