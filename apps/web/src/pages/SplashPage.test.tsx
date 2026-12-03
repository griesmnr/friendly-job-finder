import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SplashPage from "./SplashPage.tsx";

describe("SplashPage", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the warm onboarding copy, not generic placeholder text", () => {
    render(<SplashPage />);

    expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    expect(screen.getByText(/upload your resume/i)).toBeInTheDocument();
    expect(screen.getAllByText(/connect your email/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/lorem ipsum/i)).not.toBeInTheDocument();
  });

  it("uploads the selected resume file to the stub endpoint via the same-origin /api proxy path", async () => {
    render(<SplashPage />);

    const file = new File(["%PDF-1.4 fake resume bytes"], "resume.pdf", {
      type: "application/pdf",
    });
    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    const [url, requestInit] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    // Must be a relative "/api/..." URL, not an absolute cross-origin one:
    // the dev server only avoids the no-CORS-header browser block because
    // vite.config.ts proxies "/api" same-origin to apps/api. An absolute
    // "http://localhost:3000/..." URL here would be exactly the bug the
    // reviewer caught -- it looks fine in this mocked test but fails in a
    // real browser. (This still can't fully prove the proxy itself works
    // end to end without mocking fetch -- that needs a real browser/server
    // integration test, flagged as a follow-up in lib/api.ts.)
    expect(url).toBe("/api/onboarding/resume");
    expect(requestInit.method).toBe("POST");
    expect(requestInit.body).toBeInstanceOf(FormData);
    expect((requestInit.body as FormData).get("resume")).toBe(file);

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
  });

  it("shows an error state if the upload request fails, and lets the same file be retried", async () => {
    render(<SplashPage />);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    const file = new File(["x"], "resume.pdf", { type: "application/pdf" });
    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /something went wrong/i,
      );
    });

    // The input's value must be cleared after a selection so the browser
    // fires "change" again if the user re-picks the exact same file to
    // retry -- otherwise the retry the error message invites is a no-op.
    expect(input.value).toBe("");

    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 200 }));
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
  });

  it("rejects an oversized file client-side with a specific message, without calling the upload endpoint", async () => {
    render(<SplashPage />);

    const oversizedFile = new File([new Uint8Array(11 * 1024 * 1024)], "huge-resume.pdf", {
      type: "application/pdf",
    });
    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

    fireEvent.change(input, { target: { files: [oversizedFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/over 10mb/i);
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(input.value).toBe("");
  });

  it("uploads a file dropped onto the drop zone via the same flow as click-to-browse", async () => {
    render(<SplashPage />);

    const file = new File(["%PDF-1.4 fake resume bytes"], "resume.pdf", {
      type: "application/pdf",
    });
    const dropzone = screen.getByTestId("resume-upload-dropzone");

    fireEvent.dragOver(dropzone, { dataTransfer: { files: [file] } });
    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    const [url, requestInit] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/onboarding/resume");
    expect(requestInit.method).toBe("POST");
    expect(requestInit.body).toBeInstanceOf(FormData);
    expect((requestInit.body as FormData).get("resume")).toBe(file);

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
  });

  it("rejects an oversized file dropped onto the drop zone, without calling the upload endpoint", async () => {
    render(<SplashPage />);

    const oversizedFile = new File([new Uint8Array(11 * 1024 * 1024)], "huge-resume.pdf", {
      type: "application/pdf",
    });
    const dropzone = screen.getByTestId("resume-upload-dropzone");

    fireEvent.drop(dropzone, { dataTransfer: { files: [oversizedFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/over 10mb/i);
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows drag-over visual feedback on dragOver and removes it on dragLeave", () => {
    render(<SplashPage />);

    const dropzone = screen.getByTestId("resume-upload-dropzone");

    // Use the explicit data attribute (rather than parsing className) so
    // this doesn't get confused by the "hover:border-primary" class, which
    // is always present in the class string regardless of drag state.
    expect(dropzone).toHaveAttribute("data-drag-over", "false");

    fireEvent.dragOver(dropzone, { dataTransfer: { files: [] } });
    expect(dropzone).toHaveAttribute("data-drag-over", "true");

    fireEvent.dragLeave(dropzone, { dataTransfer: { files: [] } });
    expect(dropzone).toHaveAttribute("data-drag-over", "false");
  });

  it("has a prominent connect-email CTA that links to the placeholder route", () => {
    render(<SplashPage />);

    const cta = screen.getByTestId("connect-email-cta");
    expect(cta).toHaveAttribute("href", "/connect-email");
    expect(cta).toHaveTextContent(/connect your email/i);
  });
});
