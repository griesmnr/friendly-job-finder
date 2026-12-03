import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import App from "./App.tsx";

describe("App", () => {
  it("renders the app heading, not the default Vite template", () => {
    render(<App />);

    expect(screen.getByText("friendly-job-finder")).toBeInTheDocument();
    expect(screen.queryByText(/Vite \+ React/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/count is/i)).not.toBeInTheDocument();
  });

  it("shows a sample application status from the shared package", () => {
    render(<App />);

    expect(screen.getByTestId("status-pill").textContent).toMatch(/Sample status:/);
  });
});
