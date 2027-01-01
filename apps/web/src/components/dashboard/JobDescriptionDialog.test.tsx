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
    // Ticket 3aa8f47: nothing here exercises the ApplyBot row button, so
    // the default is "no ApplyBot job holds this application".
    activeApplyBotJob: null,
    // Ticket 843d8d9: and nothing here exercises the row's ApplyBot
    // last-run notice either, so the default is "ApplyBot's last run on
    // this application has nothing to report" -- which is also what every
    // fixture in this file implicitly assumed before the field existed.
    lastApplyBotOutcome: null,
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

  // ---- focus on open / restore on close (ticket a5ad779) ----
  //
  // jsdom DOES faithfully model `.focus()` / `document.activeElement`, so
  // these assertions are real measurements of the component's own effects,
  // not something jsdom only appears to support. What jsdom cannot do --
  // and these tests do not attempt -- is drive a real Tab/Shift+Tab
  // SEQUENCE (no browser binary exists in this container; see 611091f), so
  // there is no trap/tab-order test here.

  it("moves focus to the dialog's own heading on open, not the textarea", async () => {
    stubFetch({ description: STORED_DESCRIPTION });

    render(
      <JobDescriptionDialog
        application={makeApplication({ hasPosting: true })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Job description for Widgetworks" }),
    );
    // Not the textarea -- see this dialog's own focus-management comment for
    // why: a screen-reader user dropped straight into the field would never
    // hear which dialog it is, or whose application.
    await waitFor(() => expect(screen.getByTestId("job-description-textarea")).toBeEnabled());
    expect(document.activeElement).not.toBe(screen.getByTestId("job-description-textarea"));
  });

  it("restores focus to whatever opened it, on close", async () => {
    stubFetch({ description: null });

    const invoker = document.createElement("button");
    invoker.textContent = "Add job description";
    document.body.appendChild(invoker);
    invoker.focus();
    expect(document.activeElement).toBe(invoker);

    const { unmount } = render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    expect(document.activeElement).not.toBe(invoker);

    unmount();

    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });

  it("does NOT restore focus to an invoking element that was itself removed from the document while the dialog was open", async () => {
    // CORRECTED (opus review, a5ad779, blocker 2): this test used to assert
    // `expect(() => unmount()).not.toThrow()` and
    // `expect(document.contains(invoker)).toBe(false)` -- both vacuous.
    // Focusing a detached node is a silent no-op in jsdom and in real
    // browsers, so no throw was ever possible, and the contains() check only
    // restates this test's own setup (it removed `invoker` itself, two lines
    // up). Deleting the `document.contains(...)` guard from the component
    // left this test green. A `focus` spy is the real measurement: it fails
    // if the guard is removed, because `.focus()` would then be called on
    // the detached node.
    stubFetch({ description: null });

    const invoker = document.createElement("button");
    document.body.appendChild(invoker);
    invoker.focus();
    const focusSpy = vi.spyOn(invoker, "focus");

    const { unmount } = render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );

    // The row this button belonged to disappeared from under the dialog
    // (e.g. a refetch), same as a real dashboard row can.
    invoker.remove();

    unmount();

    expect(focusSpy).not.toHaveBeenCalled();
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

  /**
   * FIX 3 OF b42b56b's FABLE REVIEW. The textarea carried
   * `maxLength={50_000}`, so the browser silently truncated a longer paste:
   * the user got a shortened description with no indication, and the server's
   * carefully-worded 400 became UNREACHABLE FROM THE UI -- defeating the
   * "refuse, never truncate" principle the route spends twenty lines
   * establishing, before the request was even made.
   *
   * Two things have to hold and they fail differently, which is why this is
   * two assertions and not one: an unreachable error message and a swallowed
   * one look identical from the outside.
   *
   *  - The attribute must be GONE. jsdom does not enforce `maxLength` against
   *    a programmatic value change, so a behavioural test alone would pass
   *    with the attribute still on the element and still truncating in a real
   *    browser. Asserting its absence is the only honest pin here.
   *  - The full over-limit text must actually REACH the server, and its
   *    refusal must actually be SHOWN -- checked end to end below, through the
   *    real lib/api client, against a 400 naming the real overage.
   */
  it("does NOT truncate an over-limit paste in the browser: the whole thing reaches the server and the server's refusal is what the user sees", async () => {
    const overage = 50_001;
    const { calls } = stubFetch({
      description: null,
      put: jsonResponse(
        {
          error: "invalid_description",
          message: `description must be at most 50000 characters (got ${overage}).`,
        },
        400,
      ),
    });
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={onClose} onSaved={onSaved} />,
    );
    const textarea = await screen.findByTestId("job-description-textarea");
    await waitFor(() => {
      expect(textarea).toBeEnabled();
    });

    // The regression pin: no browser-side cap at all. jsdom would not enforce
    // one below anyway, so the attribute itself is the thing to assert.
    expect(textarea).not.toHaveAttribute("maxLength");
    expect(textarea).not.toHaveAttribute("maxlength");

    const tooLong = "w".repeat(overage);
    fireEvent.change(textarea, { target: { value: tooLong } });

    // Shown before the user presses anything -- the indication they used to
    // get none of -- while Save stays ENABLED, because disabling it would make
    // the server's 400 unreachable a second way.
    expect(screen.getByTestId("job-description-counter")).toHaveTextContent("too long to save");
    expect(screen.getByTestId("save-job-description")).toBeEnabled();

    fireEvent.click(screen.getByTestId("save-job-description"));

    await waitFor(() => {
      expect(screen.getByTestId("job-description-error")).toHaveTextContent(
        `description must be at most 50000 characters (got ${overage}).`,
      );
    });
    // All 50,001 characters went over the wire -- nothing trimmed them to
    // 50,000 on the way, which is what made the 400 reachable at all.
    const put = calls.find((call) => call.init?.method === "PUT");
    expect(put).toBeDefined();
    expect(
      (JSON.parse(String(put?.init?.body)) as { description: string }).description,
    ).toHaveLength(overage);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // And it is all still in the box, so the user can cut it down rather than
    // re-paste from scratch.
    expect(textarea).toHaveValue(tooLong);
  });

  it("leaves the counter in its ordinary styling, and says nothing about length, for a paste within the limit", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    const textarea = await screen.findByTestId("job-description-textarea");
    await waitFor(() => {
      expect(textarea).toBeEnabled();
    });

    fireEvent.change(textarea, { target: { value: "w".repeat(50_000) } });

    const counter = screen.getByTestId("job-description-counter");
    expect(counter).toHaveTextContent("50,000 / 50,000 characters");
    expect(counter).not.toHaveTextContent("too long");
    expect(counter.className).toContain("text-muted-foreground");
    expect(counter.className).not.toContain("text-destructive");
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

  it("displays the counter using trimmed length, so 50,000 characters plus trailing whitespace reads as within the limit", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    const textarea = await screen.findByTestId("job-description-textarea");
    await waitFor(() => {
      expect(textarea).toBeEnabled();
    });

    // 50,000 'w's plus a trailing newline = 50,001 total chars
    // But trimmed length is 50,000, which is exactly at the limit (not over)
    fireEvent.change(textarea, { target: { value: `${"w".repeat(50_000)}\n` } });

    const counter = screen.getByTestId("job-description-counter");
    // Counter should show 50,000 (the trimmed length), not 50,001
    expect(counter).toHaveTextContent("50,000 / 50,000 characters");
    expect(counter).not.toHaveTextContent("too long");
    expect(counter.className).not.toContain("text-destructive");
  });

  it("displays the counter in red with the over-limit suffix when over-limit", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    const textarea = await screen.findByTestId("job-description-textarea");
    await waitFor(() => {
      expect(textarea).toBeEnabled();
    });

    // Over the limit: check that the counter shows red styling and the " — too long to save" suffix
    fireEvent.change(textarea, { target: { value: "w".repeat(50_001) } });

    const counter = screen.getByTestId("job-description-counter");
    // Counter displays red styling and the over-limit suffix
    expect(counter).toHaveTextContent("50,001 / 50,000 characters");
    expect(counter).toHaveTextContent("too long");
    expect(counter.className).toContain("text-destructive");
  });

  it("displays the counter using trimmed length, including leading whitespace", async () => {
    stubFetch({ description: null });

    render(
      <JobDescriptionDialog application={makeApplication()} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    const textarea = await screen.findByTestId("job-description-textarea");
    await waitFor(() => {
      expect(textarea).toBeEnabled();
    });

    // Leading and trailing whitespace should be trimmed from the count
    const content = "real content";
    fireEvent.change(textarea, { target: { value: `   \n\t  ${content}  \n  ` } });

    const counter = screen.getByTestId("job-description-counter");
    // Counter should show the trimmed length (12 chars for "real content"), not the untrimmed length
    expect(counter).toHaveTextContent(`${content.length} / 50,000 characters`);
    expect(counter).not.toHaveTextContent("too long");
  });
});
