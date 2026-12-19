import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import GmailScaffoldPage from "./GmailScaffoldPage.tsx";

/**
 * Ticket bc73c22: this page is pure UI-only scaffolding over hard-coded
 * fixtures -- there is no fetch to mock here, which is itself part of what
 * these tests prove (see the "makes no network call" test below). Every
 * transition is driven by a click plus a short, fake-timer-advanced delay
 * purely for the spinner state.
 */
describe("GmailScaffoldPage", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the scaffolding banner unconditionally -- this must never be mistaken for a working feature", () => {
    render(<GmailScaffoldPage />);
    expect(screen.getByTestId("gmail-scaffold-banner")).toHaveTextContent(/SCAFFOLDING/);
  });

  it("makes no network call at all, at any point in either sub-flow", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-manual-check-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(screen.getByTestId("gmail-import-scan-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(screen.getAllByTestId("gmail-import-approve-button")[0]);
      fireEvent.click(screen.getByTestId("gmail-import-create-button"));

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("status-check sub-section (previews ticket 904e7bc)", () => {
    it("starts idle -- no check has run yet this session", () => {
      render(<GmailScaffoldPage />);
      expect(screen.getByTestId("gmail-check-idle")).toBeInTheDocument();
      expect(screen.queryByTestId("gmail-check-status-line")).not.toBeInTheDocument();
    });

    it("shows a checking state with a spinner immediately on the manual button click", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-manual-check-button"));

      expect(screen.getByTestId("gmail-check-checking")).toBeInTheDocument();
      expect(screen.getByTestId("gmail-check-spinner")).toBeInTheDocument();
      expect(screen.getByTestId("gmail-manual-check-button")).toBeDisabled();
    });

    it("settles on 'no changes' first -- the honest, most common outcome (904e7bc: 'the real check will usually find nothing')", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-manual-check-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      const line = screen.getByTestId("gmail-check-status-line");
      expect(line).toHaveAttribute("data-outcome", "no_changes");
      expect(line).toHaveTextContent("no changes");
      expect(line).toHaveTextContent("manual check");
      expect(screen.queryByTestId("gmail-check-checking")).not.toBeInTheDocument();
    });

    it("cycles to 'updated 1 application' on a second check, and then to the 'unsure' honest case on a third", async () => {
      render(<GmailScaffoldPage />);

      fireEvent.click(screen.getByTestId("gmail-manual-check-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(screen.getByTestId("gmail-check-status-line")).toHaveAttribute(
        "data-outcome",
        "no_changes",
      );

      fireEvent.click(screen.getByTestId("gmail-manual-check-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      const updatedLine = screen.getByTestId("gmail-check-status-line");
      expect(updatedLine).toHaveAttribute("data-outcome", "updated");
      expect(updatedLine).toHaveTextContent("updated 1 application");

      fireEvent.click(screen.getByTestId("gmail-manual-check-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      // THE HONEST "UNSURE" CASE (904e7bc's own acceptance criterion): an
      // email existed but couldn't be confidently attributed, so nothing
      // changed, and the line must say so rather than silently reporting
      // "no changes" as if nothing had been seen at all.
      const unsureLine = screen.getByTestId("gmail-check-status-line");
      expect(unsureLine).toHaveAttribute("data-outcome", "unsure");
      expect(unsureLine).toHaveTextContent("no changes");
      expect(unsureLine).toHaveTextContent("couldn't be matched confidently");
    });

    it("the load-triggered preview control reports itself as automatic, not manual", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-simulate-load-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(screen.getByTestId("gmail-check-status-line")).not.toHaveTextContent("manual check");
    });

    it("says plainly that it cannot compute a real relative timestamp, rather than faking one", () => {
      render(<GmailScaffoldPage />);
      expect(screen.getByText(/needs a stored last-checked timestamp/)).toBeInTheDocument();
    });
  });

  describe("email-import sub-section (previews ticket c7015f7)", () => {
    it("starts with the first-use offer, not the found list or any result", () => {
      render(<GmailScaffoldPage />);
      expect(screen.getByTestId("gmail-import-offer")).toBeInTheDocument();
      expect(screen.queryByTestId("gmail-import-found")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-import-done")).not.toBeInTheDocument();
    });

    it("'Not now' dismisses the offer without scanning anything", () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-import-dismiss-button"));
      expect(screen.getByTestId("gmail-import-dismissed")).toBeInTheDocument();
      expect(screen.queryByTestId("gmail-import-offer")).not.toBeInTheDocument();
    });

    it("shows a scanning state, then the found list with its honest unmatched-email count", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-import-scan-button"));
      expect(screen.getByTestId("gmail-import-scanning")).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(screen.queryByTestId("gmail-import-scanning")).not.toBeInTheDocument();
      const items = screen.getAllByTestId("gmail-import-found-item");
      expect(items).toHaveLength(3);
      // THE HONEST CASE c7015f7 requires stay visible: emails that looked
      // related but could not be confidently attributed must be reported,
      // not silently dropped from the summary.
      expect(screen.getByTestId("gmail-import-found-summary")).toHaveTextContent("2 other emails");
      expect(screen.getByTestId("gmail-import-found-summary")).toHaveTextContent(
        "couldn't be matched confidently",
      );
      for (const item of items) {
        expect(item).toHaveAttribute("data-decision", "pending");
      }
    });

    it("nothing is created without approval: the create button is disabled at zero approvals", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-import-scan-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(screen.getByTestId("gmail-import-create-button")).toBeDisabled();
      expect(screen.getByTestId("gmail-import-approved-count")).toHaveTextContent(
        "Approve at least one",
      );
    });

    it("approving a subset and creating shows exactly those items, each visibly marked as imported (not searched)", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-import-scan-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      const approveButtons = screen.getAllByTestId("gmail-import-approve-button");
      fireEvent.click(approveButtons[0]);
      expect(screen.getByTestId("gmail-import-approved-count")).toHaveTextContent("1 approved");
      expect(screen.getByTestId("gmail-import-create-button")).not.toBeDisabled();

      fireEvent.click(screen.getByTestId("gmail-import-create-button"));

      expect(screen.getByTestId("gmail-import-done-summary")).toHaveTextContent(
        "Added 1 application",
      );
      const resultItems = screen.getAllByTestId("gmail-import-result-item");
      expect(resultItems).toHaveLength(1);
      expect(resultItems[0]).toHaveTextContent("Stripe");
      // THE VISIBLE DISTINCTION c7015f7 requires: an imported application
      // is NOT the same thing as a searched one (no posting -> can't be
      // scored or tailored), and that must be a badge on the card, not a
      // fact a user discovers later.
      expect(screen.getByTestId("gmail-import-badge")).toHaveTextContent("Imported");
      expect(screen.getByTestId("gmail-import-badge-caption")).toHaveTextContent(
        "can't be scored or tailored",
      );
    });

    it("rejecting an item keeps it out of the created result even if approved earlier (toggle, not accumulate)", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-import-scan-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });

      const [approveFirst] = screen.getAllByTestId("gmail-import-approve-button");
      fireEvent.click(approveFirst);
      // Toggle back off via the same approve control.
      fireEvent.click(approveFirst);
      expect(screen.getByTestId("gmail-import-create-button")).toBeDisabled();
    });

    it("'start over' returns to the offer, letting every state be previewed again", async () => {
      render(<GmailScaffoldPage />);
      fireEvent.click(screen.getByTestId("gmail-import-scan-button"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(screen.getAllByTestId("gmail-import-approve-button")[0]);
      fireEvent.click(screen.getByTestId("gmail-import-create-button"));

      fireEvent.click(screen.getByTestId("gmail-import-reset-button"));
      expect(screen.getByTestId("gmail-import-offer")).toBeInTheDocument();
    });
  });
});
