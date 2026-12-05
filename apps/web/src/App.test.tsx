import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.tsx";

describe("App", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.pushState({}, "", "/");
  });

  it("renders the splash page at the root route", async () => {
    // SplashPage now runs a mount-time session check (ticket b2c6b89)
    // before showing its onboarding UI -- see SplashPage.test.tsx's
    // renderSplash() helper for the same wait, applied here through the
    // full App.
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    });
    expect(screen.getByTestId("google-sign-in-cta")).toBeInTheDocument();
  });

  it("falls back to the splash page on the route that used to hold the connect-email placeholder", async () => {
    // /connect-email and its page were removed with the pivot to
    // Google-only sign-in: signing in with Google IS connecting the email
    // account, so there is nothing for that page to say. The router's
    // unknown-path fallback means an old bookmark lands on the splash page
    // rather than a blank screen.
    window.history.pushState({}, "", "/connect-email");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    });
    expect(screen.getByTestId("google-sign-in-cta")).toBeInTheDocument();
  });

  it("leaves the Google sign-in CTA as a real navigation rather than client-side routing", async () => {
    // It has to actually leave this origin (for apps/api's redirect, then
    // accounts.google.com). The in-app <Link> intercepts a plain left click
    // and calls preventDefault() to route inside the SPA, which here would
    // mean the button silently does nothing at all.
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("google-sign-in-cta")).toBeInTheDocument();
    });

    // Listening on `document` puts this handler AFTER React's (React 18
    // attaches its listener at the root container inside document.body),
    // so defaultPrevented here reflects what the component's own handler
    // did -- which must be nothing. preventDefault() is then called by this
    // listener purely to stop jsdom attempting a real navigation it has not
    // implemented, which would otherwise print an async error into an
    // unrelated test's output.
    let preventedByTheApp: boolean | null = null;
    const observe = (event: Event) => {
      preventedByTheApp = event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener("click", observe);
    try {
      fireEvent.click(screen.getByTestId("google-sign-in-cta"));
    } finally {
      document.removeEventListener("click", observe);
    }

    expect(preventedByTheApp).toBe(false);
    expect(window.location.pathname).toBe("/");
  });

  it("renders in dark mode by default (the .dark class is applied to the document root)", async () => {
    render(<App />);

    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Not asserted on, but awaited: SplashPage's own mount-time session
    // check (ticket b2c6b89) is still in flight when this test's
    // assertion above already passes, since nothing here depends on it.
    // Letting the test end first would resolve that state update outside
    // of any act() wrapper and print a (harmless but noisy) React warning.
    await waitFor(() => {
      expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    });
  });

  it("redirects a signed-out visitor hitting /dashboard directly to the splash page", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    window.history.pushState({}, "", "/dashboard");

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/");
  });
});
