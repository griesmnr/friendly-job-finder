import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { JobDescriptionDialog } from "./JobDescriptionDialog";

/**
 * Ticket b42b56b. What this file pins, in order of how much it matters:
 *
 *  1. THE EDITOR OPENS ON WHAT IS STORED. That is the whole of "a user who
 *     pastes the wrong thing can fix it" -- a box that always opened empty
 *     would make the second paste a blind overwrite.
 *  2. IT CANNOT SAVE NOTHING. An empty or whitespace-only box leaves the Save
 *     button disabled, so the server's 400 is the backstop rather than the
 *     user's first experience.
 *  3. IT SAVES THE TRIMMED TEXT, ONCE, and tells the page so -- `onSaved` is
 *     what makes the row's new capabilities (Tailor resume, score bars)
 *     appear.
 *  4. A SERVER REFUSAL IS SHOWN VERBATIM, not replaced with "something went
 *     wrong" beside a button that would re-send the identical rejected paste.
 *
 * `fetch` is stubbed at the same boundary every other apps/web test stubs it
 * (see lib/api.test.ts), so the real lib/api client runs -- the URL, the
 * method and the body below are the ones that would go over the wire.
 *
 * PRIVACY: the description fixture is INVENTED, per this ticket's own note.
 */

/** Wholly invented -- not captured from any mailbox or employer page. */
const STORED_DESCRIPTION = "Widget Reliability Engineer\n\nYou will keep the fleet upright.";

function makeApplication(overrides: Partial<ApplicationResponse> = {}): ApplicationResponse {
  return {
    id: "app-1",
    company: "Widgetworks",
    role: "Widget Reliability Engineer",
    notes: null,
    jobUrl: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    currentStatus: "applied",
    statusHistory: [],
    resumeScores: [],
    bestMatchScore: null,
    hasPosting: false,
    origin: "email",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * A fetch stub that answers the GET with `description` and records every call,
 * answering the PUT with whatever `put` says (200 echoing the saved text by
 * default).
 */
function stubFetch(options: { description: string | null; put?: Response }) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "PUT") {
      return (
        options.put ??
        jsonResponse({
          applicationId: "app-1",
          hasPosting: true,
          description: JSON.parse(String(init.body)).description,
        })
      );
    }
    return jsonResponse({
      applicationId: "app-1",
      hasPosting: options.description !== null,
      description: options.description,
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

describe("JobDescriptionDialog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders as a dialog over the real dashboard, named for the application", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );

    const dialog = screen.getByTestId("job-description-dialog");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(
      screen.getByRole("heading", { name: "Job description for Widgetworks" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
    });
  });

  it("OPENS ON WHAT IS STORED, so the wrong paste can be corrected rather than blindly replaced", async () => {
    const { calls } = stubFetch({ description: STORED_DESCRIPTION });

    render(
      <JobDescriptionDialog
        application={makeApplication({ hasPosting: true })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("job-description-textarea")).toHaveValue(STORED_DESCRIPTION);
    });
    expect(calls[0].url).toBe("/api/applications/app-1/job-description");
    expect(calls[0].init?.method).toBeUndefined();
  });

  it("opens EMPTY and enabled for an application that has no posting at all -- the state it exists to leave", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
    });
    expect(screen.getByTestId("job-description-textarea")).toHaveValue("");
    expect(screen.queryByTestId("job-description-load-error")).not.toBeInTheDocument();
  });

  it("disables the textarea while the stored description is still loading, so a prefill cannot eat what was typed", () => {
    // A fetch that never settles -- the dialog is held in its loading phase.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );

    expect(screen.getByTestId("job-description-textarea")).toBeDisabled();
    expect(screen.getByTestId("save-job-description")).toBeDisabled();
  });

  it("says so when it could not read the stored description, instead of presenting an empty box as the truth", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "nope" }, 500)),
    );

    render(
      <JobDescriptionDialog
        application={makeApplication({ hasPosting: true })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("job-description-load-error")).toBeInTheDocument();
    });
    // Still editable: the user can type a replacement, having been told that
    // saving replaces whatever is there.
    expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
  });

  it("CANNOT SAVE NOTHING: Save stays disabled for an empty or whitespace-only box", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
    });

    expect(screen.getByTestId("save-job-description")).toBeDisabled();

    fireEvent.change(screen.getByTestId("job-description-textarea"), {
      target: { value: "   \n\t " },
    });
    expect(screen.getByTestId("save-job-description")).toBeDisabled();

    fireEvent.change(screen.getByTestId("job-description-textarea"), {
      target: { value: "A real posting." },
    });
    expect(screen.getByTestId("save-job-description")).toBeEnabled();
  });

  it("PUTs the trimmed text to this application's own endpoint and reports the save upward before closing", async () => {
    const { calls } = stubFetch({ description: null });
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={onClose} onSaved={onSaved} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
    });

    fireEvent.change(screen.getByTestId("job-description-textarea"), {
      target: { value: `\n\n  ${STORED_DESCRIPTION}  \n` },
    });
    fireEvent.click(screen.getByTestId("save-job-description"));

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledTimes(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const put = calls.find((call) => call.init?.method === "PUT");
    expect(put?.url).toBe("/api/applications/app-1/job-description");
    expect(JSON.parse(String(put?.init?.body))).toEqual({ description: STORED_DESCRIPTION });
    // Exactly one write -- the GET on open, then this.
    expect(calls.filter((call) => call.init?.method === "PUT")).toHaveLength(1);
  });

  it("shows the server's OWN refusal message and stays open, rather than a generic error beside a button that would re-send the same paste", async () => {
    stubFetch({
      description: null,
      put: jsonResponse(
        {
          error: "invalid_description",
          message: "description must be at most 50000 characters (got 50001).",
        },
        400,
      ),
    });
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={onClose} onSaved={onSaved} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
    });

    fireEvent.change(screen.getByTestId("job-description-textarea"), {
      target: { value: "Too long, apparently." },
    });
    fireEvent.click(screen.getByTestId("save-job-description"));

    await waitFor(() => {
      expect(screen.getByTestId("job-description-error")).toHaveTextContent(
        "description must be at most 50000 characters (got 50001).",
      );
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // And the text the user typed is still there to be fixed.
    expect(screen.getByTestId("job-description-textarea")).toHaveValue("Too long, apparently.");
    expect(screen.getByTestId("save-job-description")).toBeEnabled();
  });

  it("falls back to its own copy when the server refuses with no message to show", async () => {
    stubFetch({ description: null, put: jsonResponse({ error: "boom" }, 500) });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
    });

    fireEvent.change(screen.getByTestId("job-description-textarea"), {
      target: { value: "A real posting." },
    });
    fireEvent.click(screen.getByTestId("save-job-description"));

    await waitFor(() => {
      expect(screen.getByTestId("job-description-error")).toHaveTextContent(/trying again/i);
    });
  });

  it("closes on the Close button, on a backdrop click and on Escape -- without saving anything", async () => {
    for (const close of ["button", "backdrop", "escape"] as const) {
      const { calls } = stubFetch({ description: null });
      const onClose = vi.fn();
      const { unmount } = render(
        <JobDescriptionDialog
          application={makeApplication()}
          onClose={onClose}
          onSaved={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId("job-description-textarea")).toBeEnabled();
      });

      if (close === "button") fireEvent.click(screen.getByTestId("close-job-description-dialog"));
      if (close === "backdrop")
        fireEvent.click(screen.getByTestId("job-description-dialog-backdrop"));
      if (close === "escape") {
        fireEvent.keyDown(screen.getByTestId("job-description-textarea"), { key: "Escape" });
      }

      expect(onClose, close).toHaveBeenCalledTimes(1);
      expect(
        calls.filter((call) => call.init?.method === "PUT"),
        close,
      ).toHaveLength(0);
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it("says what saving will DO, and says it differently depending on whether this row can already be scored", async () => {
    stubFetch({ description: null });
    const { unmount } = render(
      <JobDescriptionDialog
        application={makeApplication({ hasPosting: false })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("job-description-hint")).toHaveTextContent(
        /makes the application scorable/i,
      );
    });
    unmount();
    vi.unstubAllGlobals();

    stubFetch({ description: STORED_DESCRIPTION });
    render(
      <JobDescriptionDialog
        application={makeApplication({ hasPosting: true })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("job-description-hint")).toHaveTextContent(
        /replaces the description/i,
      );
    });
  });

  it("names an application with no known role in words, rather than leaving a gap", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog
        application={makeApplication({ role: null })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText(/Unknown role/)).toBeInTheDocument();
  });
});
