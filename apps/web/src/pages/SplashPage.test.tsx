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

  it("uploads the selected resume file to the stub endpoint and reports success", async () => {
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
    expect(url).toContain("/onboarding/resume");
    expect(requestInit.method).toBe("POST");
    expect(requestInit.body).toBeInstanceOf(FormData);
    expect((requestInit.body as FormData).get("resume")).toBe(file);

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
  });

  it("shows an error state if the upload request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));
    render(<SplashPage />);

    const file = new File(["x"], "resume.pdf", { type: "application/pdf" });
    fireEvent.change(screen.getByTestId("resume-upload-input"), { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /something went wrong/i,
      );
    });
  });

  it("has a prominent connect-email CTA that links to the placeholder route", () => {
    render(<SplashPage />);

    const cta = screen.getByTestId("connect-email-cta");
    expect(cta).toHaveAttribute("href", "/connect-email");
    expect(cta).toHaveTextContent(/connect your email/i);
  });
});
