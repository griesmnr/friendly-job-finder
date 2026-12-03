import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ConnectEmailPage from "./ConnectEmailPage.tsx";

describe("ConnectEmailPage", () => {
  it("clearly communicates the feature is not built yet, instead of looking broken", () => {
    render(<ConnectEmailPage />);

    expect(screen.getByText(/coming soon/i)).toBeInTheDocument();
    expect(screen.getByText(/isn't built yet/i)).toBeInTheDocument();
  });

  it("links back to the splash page", () => {
    render(<ConnectEmailPage />);

    expect(screen.getByTestId("back-to-splash")).toHaveAttribute("href", "/");
  });
});
