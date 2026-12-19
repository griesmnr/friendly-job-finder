import { createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.tsx";

// Ticket 028607b: forced per test; the real constant ships `false`
// (lib/features.ts). Ticket bc73c22 adds the same mechanism for
// GmailScaffoldPage's route -- `gmailUiScaffoldEnabled` defaults to the
// real constant's own shipped value (`false`) for the same reason.
const featureFlags = vi.hoisted(() => ({
  applybotUiEnabled: false,
  gmailUiScaffoldEnabled: false,
}));
vi.mock("@/lib/features", () => ({
  get APPLYBOT_UI_ENABLED() {
    return featureFlags.applybotUiEnabled;
  },
  get GMAIL_UI_SCAFFOLD_ENABLED() {
    return featureFlags.gmailUiScaffoldEnabled;
  },
}));

describe("App", () => {
  beforeEach(() => {
    featureFlags.applybotUiEnabled = false;
    featureFlags.gmailUiScaffoldEnabled = false;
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

  it("does not render the ApplyBot preferences page at /application-preferences while ApplyBot is hidden (ticket 028607b)", async () => {
    window.history.pushState({}, "", "/application-preferences");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("google-sign-in-cta")).toBeInTheDocument();
    });
    expect(screen.queryByRole("heading", { name: /applybot preferences/i })).toBeNull();
  });

  it("renders the ApplyBot preferences page at /application-preferences when ApplyBot is enabled (ticket 028607b)", async () => {
    featureFlags.applybotUiEnabled = true;
    // The page's own load-error state is enough to prove the route mounts
    // it (its full behaviour is ApplicationPreferencesPage.test.tsx's job);
    // the stubbed fetch deliberately returns a body that fails to parse as
    // preferences.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 500 })));
    window.history.pushState({}, "", "/application-preferences");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("application-preferences-error")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("google-sign-in-cta")).toBeNull();
  });

  it("does not render the Gmail scaffold at /dev/gmail-scaffold while its flag is false, the shipped default (ticket bc73c22)", async () => {
    window.history.pushState({}, "", "/dev/gmail-scaffold");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("google-sign-in-cta")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("gmail-scaffold-banner")).not.toBeInTheDocument();
  });

  it("renders the Gmail scaffold at /dev/gmail-scaffold only when its flag is explicitly flipped on (ticket bc73c22)", async () => {
    featureFlags.gmailUiScaffoldEnabled = true;
    window.history.pushState({}, "", "/dev/gmail-scaffold");
    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("gmail-scaffold-banner")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("google-sign-in-cta")).toBeNull();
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

  it("prevents the browser's default navigation for a drag/drop that lands outside the resume drop zone (ticket fde660e)", async () => {
    // 647e650 gave the resume drop zone its own real onDrop/onDragOver
    // handling, but a drag that's released just outside that zone's
    // bounds -- easy to do, since the zone is a modest-sized card, not
    // the whole viewport -- used to fall through to the browser's
    // default behavior of navigating the whole SPA away to the raw
    // dropped file. App's page-level listener (added for this ticket)
    // must catch that near-miss regardless of what's rendered under it.
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    });

    // The page's heading: nowhere near the resume drop zone rendered
    // further down the same page.
    const heading = screen.getByText(/here to help you find a job/i);
    const file = new File(["resume bytes"], "resume.pdf", { type: "application/pdf" });
    // `types` including "Files" is how a real browser (and App.tsx's
    // guard) distinguishes a file drag from an ordinary text drag --
    // see the dedicated test below for the text-drag case this must NOT
    // catch.
    const fileDataTransfer = { files: [file], types: ["Files"] };

    const dragOverEvent = createEvent.dragOver(heading, { dataTransfer: fileDataTransfer });
    fireEvent(heading, dragOverEvent);
    expect(dragOverEvent.defaultPrevented).toBe(true);

    const dropEvent = createEvent.drop(heading, { dataTransfer: fileDataTransfer });
    fireEvent(heading, dropEvent);
    expect(dropEvent.defaultPrevented).toBe(true);

    // The resume-upload flow (SplashPage's handleFile) must never have
    // been reached: nothing on the page reflects the dropped file or an
    // in-progress/complete upload.
    expect(screen.queryByText("resume.pdf")).not.toBeInTheDocument();
    expect(screen.queryByText("Uploading...")).not.toBeInTheDocument();
    expect(screen.queryByText(/is in\.$/)).not.toBeInTheDocument();

    // Still on "/" -- no SPA-level or real navigation happened either.
    expect(window.location.pathname).toBe("/");
  });

  it("still lets the designated resume drop zone handle its own drop, unaffected by the page-level guard", async () => {
    // Guards against the page-level listener in App.tsx swallowing the
    // drop before SplashPage's own zone-specific handler (from 647e650)
    // gets to run it -- native "drop" listeners on window fire during the
    // bubble phase, AFTER the zone's own React onDrop handler, so this
    // should already hold; this test pins that down against regression.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
    render(<App />);

    const dropzone = await waitFor(() => screen.getByTestId("resume-upload-dropzone"));
    const file = new File(["resume bytes"], "resume.pdf", { type: "application/pdf" });

    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).not.toBe("");
    });
  });

  it("does not interfere with an ordinary text drag-and-drop into a text input, e.g. the dashboard search box", async () => {
    // Review finding on fde660e: the first version of this guard called
    // preventDefault() on every drop regardless of what was being
    // dragged, which also blocked dragging selected TEXT into any text
    // input -- a legitimate, pre-existing browser behavior that has
    // nothing to do with the file-drop-navigates-the-SPA-away bug this
    // ticket exists to fix. A text drag's dataTransfer.types carries
    // "text/plain" but never "Files", which is exactly what the guard
    // now keys off of.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            applications: [
              {
                id: "app-1",
                company: "Acme Co",
                role: "Senior Widget Engineer",
                notes: null,
                createdAt: "2026-01-01T00:00:00.000Z",
                currentStatus: "applied",
                statusHistory: [],
                resumeScores: [],
                bestMatchScore: null,
              },
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    window.history.pushState({}, "", "/dashboard");

    render(<App />);

    const searchInput = await waitFor(() => screen.getByTestId("application-search"));

    const textDropEvent = createEvent.drop(searchInput, {
      dataTransfer: { types: ["text/plain"], files: [] },
    });
    fireEvent(searchInput, textDropEvent);

    expect(textDropEvent.defaultPrevented).toBe(false);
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
