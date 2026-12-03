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

  it("renders the splash page at the root route", () => {
    render(<App />);

    expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    expect(screen.getByTestId("connect-email-cta")).toBeInTheDocument();
  });

  it("navigates to the connect-email placeholder when the CTA is clicked", () => {
    render(<App />);

    fireEvent.click(screen.getByTestId("connect-email-cta"));

    expect(window.location.pathname).toBe("/connect-email");
    expect(screen.getByText(/isn't built yet/i)).toBeInTheDocument();
  });

  it("renders the connect-email placeholder directly when that is the current path", () => {
    window.history.pushState({}, "", "/connect-email");
    render(<App />);

    expect(screen.getByText(/isn't built yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/here to help you find a job/i)).not.toBeInTheDocument();
  });

  it("renders in dark mode by default (the .dark class is applied to the document root)", () => {
    render(<App />);

    expect(document.documentElement.classList.contains("dark")).toBe(true);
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
