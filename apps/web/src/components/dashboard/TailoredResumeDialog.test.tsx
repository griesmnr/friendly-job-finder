import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ApprovedChangeDto,
  type ParagraphAnchorDto,
  type TailoringRefusalDto,
  type TailoringSuggestionDto,
  listResumes,
  requestTailoredScoreProjection,
  requestTailoringSuggestions,
  submitTailoredResume,
} from "@/lib/api";

import { TailoredResumeDialog } from "./TailoredResumeDialog";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    listResumes: vi.fn(),
    requestTailoringSuggestions: vi.fn(),
    submitTailoredResume: vi.fn(),
    requestTailoredScoreProjection: vi.fn(),
  };
});

function makeApplication(overrides: Partial<ApplicationResponse> = {}): ApplicationResponse {
  return {
    id: "app-1",
    company: "Acme",
    role: "Engineer",
    notes: null,
    jobUrl: "https://example.com/job",
    createdAt: "2026-12-01T00:00:00.000Z",
    currentStatus: "backlog",
    statusHistory: [],
    resumeScores: [],
    bestMatchScore: null,
    // Ticket 6b20ce5: this dialog doesn't read either field, but
    // ApplicationResponse now requires them -- defaults match a normal,
    // scoreable row (the only kind any test here constructs).
    hasPosting: true,
    origin: "app",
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

function anchor(text: string, paragraphIndex = 1): ParagraphAnchorDto {
  return { part: "word/document.xml", paragraphIndex, expectedText: text };
}

/** A REPLACEMENT. Its own type, so an override cannot widen the union's tag. */
type ReplaceSuggestionDto = Extract<TailoringSuggestionDto, { operation: "replace" }>;

function makeSuggestion(overrides: Partial<ReplaceSuggestionDto> = {}): ReplaceSuggestionDto {
  const a = anchor("Built things.");
  return {
    suggestionId: "word/document.xml#1",
    operation: "replace",
    requestedAnchor: a,
    actualAnchor: a,
    placement: "as_requested",
    replacementText: "Built things, measurably.",
    reason: "Quantifies impact for this role.",
    ...overrides,
  };
}

/** An INSERTION (ticket 63dc09e): a new paragraph after the anchor. */
function makeInsertion(
  overrides: Partial<Extract<TailoringSuggestionDto, { operation: "insert_after" }>> = {},
): TailoringSuggestionDto {
  const a = anchor("Built things.");
  return {
    suggestionId: "word/document.xml#1",
    operation: "insert_after",
    requestedAnchor: a,
    actualAnchor: a,
    placement: "as_requested",
    insertedText: "Ran the on-call rotation for three years.",
    reason: "Evidences the ownership this posting asks for.",
    ...overrides,
  };
}

describe("TailoredResumeDialog (ticket da7ec2e)", () => {
  beforeEach(() => {
    vi.mocked(listResumes).mockResolvedValue({
      ok: true,
      data: { resumes: [{ id: "resume-1", name: "Frontend Resume" } as never] },
    });
    // No projected score unless a test asks for one (ticket 218d9d9): the
    // number is an enhancement, so every test written before it existed
    // must still describe the dialog's behaviour exactly.
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({ ok: false });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("walks the happy path: pick a resume, see a suggestion, approve it, generate, download", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(submitTailoredResume).mockResolvedValue({
      ok: true,
      data: {
        id: "tr-1",
        applicationId: "app-1",
        resumeId: "resume-1",
        fileName: "resume-tailored.docx",
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileSize: 1000,
        createdAt: "2026-12-17T00:00:00.000Z",
        matchScore: null,
        approvedChanges: [],
      },
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await waitFor(() => expect(screen.getByTestId("suggestions-list")).toBeInTheDocument());
    expect(screen.getByText("Built things, measurably.")).toBeInTheDocument();

    // Zero approved: Generate is disabled and says why (behaviour 3).
    expect(screen.getByTestId("generate-tailored-resume-button")).toBeDisabled();
    expect(screen.getByTestId("approve-zero-gate-message")).toHaveTextContent(
      "Approve at least one change",
    );

    fireEvent.click(screen.getByTestId("approve-suggestion-button"));
    expect(screen.getByTestId("generate-tailored-resume-button")).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("generate-tailored-resume-button"));

    await waitFor(() => expect(screen.getByTestId("tailoring-done")).toBeInTheDocument());
    // The review list must be GONE, not merely followed by the download
    // link. `activeReviewPhase` falls back to `lastReviewPhase`, which is
    // never cleared so a failed submit keeps her decisions visible -- on
    // success that same fallback used to render up to
    // MAX_TAILORING_SUGGESTIONS cards, with dead Approve/Reject buttons,
    // ABOVE the link inside an 85vh scroll panel. Pressing Generate then
    // looked like nothing had happened. Found by da7ec2e's review.
    expect(screen.queryByTestId("suggestions-review")).not.toBeInTheDocument();
    // `asChild` merges the Button's props onto its single <a> child, so the
    // testid lands directly on the anchor -- no wrapping element to query.
    const link = screen.getByTestId("download-tailored-resume-link");
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "/api/applications/app-1/tailored-resume/file");
    // Ticket 8b352c9: no `download` attribute at all, and the label does not
    // name a file. The server's Content-Disposition on the file route
    // carries the real, differentiated `<Company>-<Role>.docx` name --
    // "resume-tailored.docx" above is the STALE stored name this ticket
    // exists to stop surfacing -- and this dialog has no field holding that
    // real name to put in a `download` attribute or a label truthfully.
    expect(link).not.toHaveAttribute("download");
    // Exact match, not toHaveTextContent's substring check -- the old label
    // ("Download resume-tailored.docx") also "contains" the word "Download",
    // so only an exact comparison would have failed before this ticket.
    expect(link.textContent).toBe("Download");

    const [, , approvedArg] = vi.mocked(submitTailoredResume).mock.calls[0] as [
      string,
      string,
      ApprovedChangeDto[],
    ];
    expect(approvedArg).toEqual([
      {
        suggestionId: "word/document.xml#1",
        requestedAnchor: anchor("Built things."),
        actualAnchor: anchor("Built things."),
        placement: "as_requested",
        replacementText: "Built things, measurably.",
        reason: "Quantifies impact for this role.",
      },
    ]);
  });

  it("shows an insertion as a NEW LINE rather than a rewrite, and sends it in its own field (ticket 63dc09e)", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeInsertion()],
        refusals: [],
      },
    });
    vi.mocked(submitTailoredResume).mockResolvedValue({
      ok: true,
      data: {
        id: "tr-1",
        applicationId: "app-1",
        resumeId: "resume-1",
        fileName: "resume-tailored.docx",
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileSize: 1000,
        createdAt: "2026-12-23T00:00:00.000Z",
        matchScore: null,
        approvedChanges: [],
      },
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));
    await waitFor(() => expect(screen.getByTestId("suggestions-list")).toBeInTheDocument());

    // NOTHING IS BEING REPLACED, so the anchor is shown as context rather
    // than struck through -- striking it would say the opposite of what the
    // change does.
    expect(screen.getByText("Goes after")).toBeInTheDocument();
    expect(screen.getByText("New line")).toBeInTheDocument();
    expect(screen.queryByText("Current wording")).not.toBeInTheDocument();
    const anchorText = screen.getByText("Built things.");
    expect(anchorText.className).not.toContain("line-through");
    expect(screen.getByText("Ran the on-call rotation for three years.")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("approve-suggestion-button"));
    fireEvent.click(screen.getByTestId("generate-tailored-resume-button"));
    await waitFor(() => expect(screen.getByTestId("tailoring-done")).toBeInTheDocument());

    const [, , approvedArg] = vi.mocked(submitTailoredResume).mock.calls[0] as [
      string,
      string,
      ApprovedChangeDto[],
    ];
    // Its own field, and NOT replacementText: the field that arrives is what
    // tells the server to add a line rather than overwrite one.
    expect(approvedArg).toEqual([
      {
        suggestionId: "word/document.xml#1",
        requestedAnchor: anchor("Built things."),
        actualAnchor: anchor("Built things."),
        placement: "as_requested",
        insertedText: "Ran the on-call rotation for three years.",
        reason: "Evidences the ownership this posting asks for.",
      },
    ]);
  });

  it("flags a relocated suggestion visibly, and never silently (behaviour 1)", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [
          makeSuggestion({
            placement: "relocated",
            requestedAnchor: anchor("Managed a team.", 2),
            actualAnchor: anchor("Led projects.", 5),
          }),
        ],
        refusals: [],
      },
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));

    await waitFor(() => expect(screen.getByTestId("relocated-flag")).toBeInTheDocument());
    expect(screen.getByTestId("relocated-flag")).toHaveTextContent("Placed nearby");
  });

  it("keeps refusals visibly distinct from suggestions, rather than collapsing into 'suggested nothing' (behaviour 2)", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [],
        refusals: [
          { reason: "ambiguous_anchor", requestedAnchor: anchor("Worked on stuff.") },
        ] as TailoringRefusalDto[],
      },
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));

    await waitFor(() => expect(screen.getByTestId("refusals-section")).toBeInTheDocument());
    // Not the "nothing to change" message -- that's a different outcome.
    expect(screen.queryByTestId("no-suggestions-message")).not.toBeInTheDocument();
    expect(screen.getByTestId("refusals-section")).toHaveTextContent(
      "1 suggested change couldn't be placed",
    );
  });

  it("shows the plain 'nothing to change' message when there are truly zero suggestions AND zero refusals", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [],
        refusals: [],
      },
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));

    await waitFor(() => expect(screen.getByTestId("no-suggestions-message")).toBeInTheDocument());
    expect(screen.queryByTestId("refusals-section")).not.toBeInTheDocument();
  });

  it("never lets a zero-approval submit reach the server (behaviour 3): Generate stays disabled with no suggestions at all", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [],
        refusals: [],
      },
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));

    await waitFor(() => expect(screen.getByTestId("no-suggestions-message")).toBeInTheDocument());
    // No approvable suggestions at all, so no footer/Generate button renders
    // and submitTailoredResume is never called.
    expect(screen.queryByTestId("generate-tailored-resume-button")).not.toBeInTheDocument();
    expect(submitTailoredResume).not.toHaveBeenCalled();
  });

  /**
   * The recovery path (behaviour 4, the one the ticket calls "the whole
   * point"): a 409 at generate time drops the refused suggestionId and
   * resubmits the rest, with NO second call to requestTailoringSuggestions.
   */
  it("recovers from a 409 changes_refused by dropping the stale suggestion and resubmitting the rest, with no second suggestions call", async () => {
    const keep = makeSuggestion({
      suggestionId: "word/document.xml#1",
      requestedAnchor: anchor("Built things.", 1),
      actualAnchor: anchor("Built things.", 1),
    });
    const stale = makeSuggestion({
      suggestionId: "word/document.xml#2",
      requestedAnchor: anchor("Managed stuff.", 2),
      actualAnchor: anchor("Managed stuff.", 2),
      replacementText: "Managed stuff, well.",
    });
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [keep, stale],
        refusals: [],
      },
    });
    vi.mocked(submitTailoredResume)
      .mockResolvedValueOnce({
        ok: false,
        kind: "changes_refused",
        refused: [
          {
            suggestionId: "word/document.xml#2",
            reason: "text_mismatch",
            part: "word/document.xml",
            paragraphIndex: 2,
          },
        ],
        message: "Some approved changes no longer match this resume.",
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          id: "tr-1",
          applicationId: "app-1",
          resumeId: "resume-1",
          fileName: "resume-tailored.docx",
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          fileSize: 999,
          createdAt: "2026-12-17T00:00:00.000Z",
          matchScore: null,
          approvedChanges: [],
        },
      });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));
    await waitFor(() => expect(screen.getByTestId("suggestions-list")).toBeInTheDocument());

    const cards = screen.getAllByTestId("suggestion-card");
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      fireEvent.click(within(card).getByTestId("approve-suggestion-button"));
    }

    fireEvent.click(screen.getByTestId("generate-tailored-resume-button"));

    await waitFor(() =>
      expect(screen.getByTestId("apply-time-refusal-banner")).toBeInTheDocument(),
    );
    expect(requestTailoringSuggestions).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("continue-without-refused-button"));

    await waitFor(() => expect(screen.getByTestId("tailoring-done")).toBeInTheDocument());
    // Still exactly one suggestions call across the whole recovery -- no
    // second paid model call.
    expect(requestTailoringSuggestions).toHaveBeenCalledTimes(1);
    expect(submitTailoredResume).toHaveBeenCalledTimes(2);
    const [, , secondApproved] = vi.mocked(submitTailoredResume).mock.calls[1] as [
      string,
      string,
      ApprovedChangeDto[],
    ];
    expect(secondApproved).toHaveLength(1);
    expect(secondApproved[0]?.suggestionId).toBe("word/document.xml#1");
  });

  it("when EVERY approved change is refused, does not auto-resubmit an empty set and explains there's nothing left", async () => {
    const stale = makeSuggestion();
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [stale],
        refusals: [],
      },
    });
    vi.mocked(submitTailoredResume).mockResolvedValue({
      ok: false,
      kind: "changes_refused",
      refused: [
        {
          suggestionId: stale.suggestionId,
          reason: "text_mismatch",
          part: stale.actualAnchor.part,
          paragraphIndex: stale.actualAnchor.paragraphIndex,
        },
      ],
      message: "Some approved changes no longer match this resume.",
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));
    await waitFor(() => fireEvent.click(screen.getByTestId("approve-suggestion-button")));
    fireEvent.click(screen.getByTestId("generate-tailored-resume-button"));

    await waitFor(() =>
      expect(screen.getByTestId("apply-time-refusal-banner")).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("continue-without-refused-button")).not.toBeInTheDocument();
    expect(submitTailoredResume).toHaveBeenCalledTimes(1);
  });

  it("shows an error with a retry when the suggestions call fails, rather than a silent dead end", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: false,
      status: 0,
    });

    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => fireEvent.click(screen.getByTestId("pick-resume-button")));

    await waitFor(() => expect(screen.getByTestId("suggestions-error")).toBeInTheDocument());
    expect(screen.getByTestId("retry-suggestions-button")).toBeInTheDocument();
  });

  it("closes via the Close button, calling onClose", async () => {
    const onClose = vi.fn();
    render(<TailoredResumeDialog application={makeApplication()} onClose={onClose} />);
    // Let the resume-list fetch settle before asserting, so its later state
    // update doesn't land after the test (and outside act()).
    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("close-tailored-resume-dialog"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // ------------------------------------------------------------------
  // FOCUS ON OPEN / RESTORE ON CLOSE (ticket a5ad779).
  //
  // jsdom genuinely models `.focus()` and `document.activeElement`, so
  // these are real measurements of this component's own effect, not a
  // jsdom-only illusion. What jsdom cannot do -- and is not attempted here
  // -- is drive a real Tab/Shift+Tab SEQUENCE (no browser binary in this
  // container; ticket 611091f), so there is no tab-order or trap test here.
  // ------------------------------------------------------------------

  it("moves focus to the dialog's own heading on open, regardless of which phase is current", async () => {
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    // Asserted immediately, before the resume-list fetch even settles --
    // the heading is the one element present in every `Phase`, which is
    // exactly why it was chosen over a resume-picker button or "Close".
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Tailor resume for Acme" }),
    );
    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
  });

  it("restores focus to whatever opened it, on close", async () => {
    const invoker = document.createElement("button");
    invoker.textContent = "Tailor resume";
    document.body.appendChild(invoker);
    invoker.focus();
    expect(document.activeElement).toBe(invoker);

    const { unmount } = render(
      <TailoredResumeDialog application={makeApplication()} onClose={() => {}} />,
    );
    expect(document.activeElement).not.toBe(invoker);

    unmount();

    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });

  it("does NOT restore focus to an invoking element removed from the document while the dialog was open", async () => {
    // CORRECTED (opus review, a5ad779, blocker 2): this used to assert
    // `expect(() => unmount()).not.toThrow()` and
    // `expect(document.contains(invoker)).toBe(false)` -- both vacuous.
    // Focusing a detached node is a silent no-op in jsdom and in real
    // browsers, so no throw was ever possible, and the contains() check
    // only restates this test's own setup. Deleting the
    // `document.contains(...)` guard from the component left this test
    // green. A `focus` spy is the real measurement.
    const invoker = document.createElement("button");
    document.body.appendChild(invoker);
    invoker.focus();
    const focusSpy = vi.spyOn(invoker, "focus");

    const { unmount } = render(
      <TailoredResumeDialog application={makeApplication()} onClose={() => {}} />,
    );

    invoker.remove();

    unmount();

    expect(focusSpy).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------
  // THE JOB-DESCRIPTION EDIT PATH IS GONE FROM THIS DIALOG (ticket
  // `c0e33b2`, 2026-12-30), and the two tests below replaced the three of
  // b42b56b's that pinned it here: that the header offered "Edit job
  // description" and handed the press back, that it stayed reachable in
  // every phase, and that it was absent when no handler was passed.
  //
  // Nicole: "i dont see a need to have an edit job desc in the tailoring
  // flow." The one below proves the absence by SEARCHING the rendered
  // header rather than by asserting one testid is missing -- a testid
  // assertion passes just as happily if the control is renamed.
  // ------------------------------------------------------------------

  it("offers NOTHING in the header but Close -- no job-description control under any testid, in the picker phase", async () => {
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());

    const header = screen.getByTestId("tailored-resume-dialog").firstElementChild as HTMLElement;
    const controls = Array.from(header.querySelectorAll("button"));
    expect(controls.map((button) => button.textContent)).toEqual(["Close"]);
    expect(controls[0]).toBe(screen.getByTestId("close-tailored-resume-dialog"));
    // The search a renamed-testid revert would survive and this does not:
    // no control anywhere in the dialog says anything about a description.
    const everyButton = Array.from(
      screen.getByTestId("tailored-resume-dialog").querySelectorAll("button"),
    );
    expect(everyButton.filter((button) => /description/i.test(button.textContent ?? ""))).toEqual(
      [],
    );
  });

  it("offers nothing in the LATER phases either -- the phases b42b56b's control existed for", async () => {
    // Its whole argument for living in the header was that the two moments
    // someone wants to fix a description are both past the picker: a
    // suggestion set aimed at the wrong job, and the "no job description
    // saved" skip. Both are reached here, and neither offers one now.
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await waitFor(() => expect(screen.getByTestId("suggestions-review")).toBeInTheDocument());
    expect(
      Array.from(screen.getByTestId("tailored-resume-dialog").querySelectorAll("button")).filter(
        (button) => /description/i.test(button.textContent ?? ""),
      ),
    ).toEqual([]);
    // Close survived the removal of the thing it was grouped with, and is a
    // direct child of the header row again rather than of a wrapper div.
    const close = screen.getByTestId("close-tailored-resume-dialog");
    expect(close.parentElement).toBe(
      screen.getByTestId("tailored-resume-dialog").firstElementChild,
    );
  });

  it("closes by clicking the backdrop, but not by clicking inside the dialog panel", async () => {
    const onClose = vi.fn();
    render(<TailoredResumeDialog application={makeApplication()} onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("tailored-resume-dialog"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("tailored-resume-dialog-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // ------------------------------------------------------------------
  // THE PROJECTED SCORE (ticket 218d9d9): "is this worth my time",
  // answered before she works through the cards.
  // ------------------------------------------------------------------

  it("shows both numbers under the 'if you accept all changes' label, and never rescores as she toggles", async () => {
    const suggestions = [
      makeSuggestion(),
      makeSuggestion({
        suggestionId: "word/document.xml#4",
        requestedAnchor: anchor("Led a team.", 4),
        actualAnchor: anchor("Led a team.", 4),
        replacementText: "Led a team of six.",
      }),
    ];
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions,
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: {
          skillsMatch: 60,
          experienceDepth: 60,
          domainFit: 60,
          keywordCoverage: 65,
        },
        projectedScore: 78,
        projectedComponents: {
          skillsMatch: 60,
          experienceDepth: 60,
          domainFit: 60,
          keywordCoverage: 85,
        },
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    const banner = await screen.findByTestId("score-projection");
    // THE LABEL IS NOT OPTIONAL. Without it the number reads as "your
    // score", which it is not -- it is the score of a document that only
    // exists if she accepts every card.
    expect(banner).toHaveTextContent("If you accept all changes");
    expect(screen.getByTestId("score-projection-numbers")).toHaveTextContent("61% to 78%");

    // TICKET 5d0c45f, AND NICOLE'S HARD CONSTRAINT ON IT: only the
    // dimensions that MOVED. The fixture moves keywordCoverage 65 -> 85
    // and leaves the other three alone, so exactly ONE row renders -- "a
    // table of eight rows where six read 'no change'" is the clutter she
    // objected to, so three "no change" rows here would be the defect.
    const movedRows = screen.getAllByTestId("score-projection-component");
    expect(movedRows.map((row) => row.textContent)).toEqual(["Keyword coverage 65 to 85"]);
    expect(screen.queryByTestId("score-projection-no-movement")).not.toBeInTheDocument();

    // EVERY suggestion is sent, not the approved subset: the number
    // answers "what would accepting all of this get me".
    const [, , approvedArg] = vi.mocked(requestTailoredScoreProjection).mock.calls[0] as [
      string,
      string,
      ApprovedChangeDto[],
    ];
    expect(approvedArg.map((change) => change.suggestionId)).toEqual([
      "word/document.xml#1",
      "word/document.xml#4",
    ]);

    // AND IT IS NOT RECOMPUTED AS SHE DECIDES. Scoring is a paid call;
    // one per checkbox click is exactly what the ticket refuses.
    const [approveFirst, approveSecond] = screen.getAllByTestId("approve-suggestion-button");
    fireEvent.click(approveFirst);
    fireEvent.click(approveSecond);
    fireEvent.click(screen.getAllByTestId("reject-suggestion-button")[1]);
    await waitFor(() =>
      expect(screen.getAllByTestId("suggestion-card")[1]).toHaveAttribute(
        "data-decision",
        "rejected",
      ),
    );
    expect(requestTailoredScoreProjection).toHaveBeenCalledTimes(1);
    // The label is still there next to a number that is now about a
    // document she has decided against -- which is precisely what the
    // label says.
    expect(screen.getByTestId("score-projection")).toHaveTextContent("If you accept all changes");

    // TICKET 35b4c56: pinned above the scroll panel, not inside it. jsdom
    // has no real layout, so this cannot assert the projection stays on
    // screen while scrolled -- what it CAN prove is the structural property
    // that guarantees that: the pinned wrapper is a sibling of the scroll
    // panel (not a descendant), so clipping/scrolling the panel can never
    // carry the projection out of view with it. If a future change moved
    // the projection back inside the scroll panel, this assertion fails.
    const scrollPanel = screen.getByTestId("tailored-resume-scroll-panel");
    const pinned = screen.getByTestId("score-projection-pinned");
    expect(scrollPanel.contains(pinned)).toBe(false);
    expect(pinned.contains(screen.getByTestId("score-projection"))).toBe(true);
    // And it comes before the scroll panel in DOM order, i.e. above it,
    // not appended after.
    expect(
      pinned.compareDocumentPosition(scrollPanel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("says plainly when there is no before-number to compare against, rather than inventing one", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: null,
        baselineComponents: null,
        projectedScore: 74,
        projectedComponents: {
          skillsMatch: 70,
          experienceDepth: 75,
          domainFit: 75,
          keywordCoverage: 80,
        },
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    const banner = await screen.findByTestId("score-projection");
    expect(banner).toHaveTextContent("would score 74%");
    expect(screen.getByTestId("score-projection-no-before")).toHaveTextContent(
      "couldn't score your original resume this time",
    );
    // No "before" breakdown means no before/after to draw (ticket
    // 5d0c45f). Showing the projected components alone would invite
    // reading them as a change from zero, which is the fabricated-before
    // this endpoint refuses to produce on the number as well.
    expect(screen.queryByTestId("score-projection-components")).not.toBeInTheDocument();
    expect(screen.queryByTestId("score-projection-no-movement")).not.toBeInTheDocument();
  });

  /**
   * THE MEASUREMENT THIS WHOLE TICKET IS AN INSTRUMENT FOR.
   *
   * Nicole got 80% -> 80% and 72% -> 72% out of tailoring on 2026-12-18.
   * A flat total is ambiguous between "the suggestions changed nothing
   * worth scoring" and "they worked and the headline is too blunt to
   * show it", and every downstream decision depends on which. When no
   * dimension moved, the dialog has to SAY so in a line -- silence there
   * is indistinguishable from a rendering bug, and would leave the exact
   * ambiguity the ticket exists to remove.
   */
  it("says plainly that nothing moved when the components are identical, rather than rendering an empty breakdown (ticket 5d0c45f) -- SUPERSEDED BY 19c60be on the headline assertion only: it no longer claims 'No measurable change', just the bare before/after numbers; the no-movement breakdown below it is unchanged", async () => {
    const flat = { skillsMatch: 72, experienceDepth: 72, domainFit: 72, keywordCoverage: 72 };
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 72,
        baselineComponents: flat,
        projectedScore: 72,
        projectedComponents: flat,
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await screen.findByTestId("score-projection");
    // 72 -> 72 is zero movement, which is inside the scorer's own noise
    // floor by definition, so the pair is rendered as "within noise"
    // rather than an arrow between two identical numbers (ticket ff3402d).
    //
    // WHAT THIS USED TO PIN, AND WHY IT IS NOT DELETED (ticket 19c60be):
    // before 19c60be the headline read "No measurable change: 72% before,
    // 72% after." -- Nicole read that exact self-contradiction on a real
    // run (a three-point move labelled "no measurable change") and asked
    // for the claim dropped, keeping both numbers. So the headline now
    // reads the bare numbers with no claim attached; score-projection-
    // within-noise (pinned in the test below) is what now carries the
    // "can't tell which way this went" message.
    expect(screen.getByTestId("score-projection-numbers")).toHaveTextContent(
      "72% before, 72% after.",
    );
    expect(screen.getByTestId("score-projection-numbers")).not.toHaveTextContent(
      "No measurable change",
    );
    expect(screen.getByTestId("score-projection-no-movement")).toHaveTextContent(
      "None of the four things this score is made of moved by more than our scorer's own margin",
    );
    expect(screen.queryByTestId("score-projection-component")).not.toBeInTheDocument();
  });

  /**
   * ======================================================================
   * THE BANNER NICOLE QUOTED, AND WHAT IT IS NOW ALLOWED TO CLAIM
   * ======================================================================
   *
   * Ticket ff3402d. Two scorings of one UNCHANGED document differ by up to
   * 5 points (35868e6: fifteen samples, 56.1 to 61.2, bimodal), and 32% of
   * the 210 pairings show a drop. So a 3-point move rendered as "71% to
   * 68% match" is the product telling the user their edits did something
   * it cannot see.
   *
   * SUPERSEDED BY 19c60be ON THE HEADLINE WORDING, NOT THE BEHAVIOUR THIS
   * TEST WAS WRITTEN FOR. ff3402d's finding -- a sub-noise move must not be
   * called a difference -- still holds and is still pinned below. What
   * changed is HOW the non-claim is made: this very banner is the one
   * Nicole quoted back verbatim ("No measurable change: 63% before, 66%
   * after") as self-contradictory -- "no measurable change" sitting right
   * next to two numbers that differ. Her instruction was to drop the
   * phrase and show the before/after numbers plainly, leaving the
   * "can't tell which way this went" caveat to the explanatory sentence
   * underneath (score-projection-within-noise), which already carried it
   * and is unchanged.
   */
  it("refuses to call a sub-noise difference a difference, and keeps both numbers on screen anyway (ticket ff3402d) -- SUPERSEDED BY 19c60be on the headline string only: it no longer says 'No measurable change', just the bare before/after numbers", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        // -3 on the total: inside the floor of 5. 27% of pairings of an
        // unchanged document drop by this much or more.
        baselineScore: 71,
        baselineComponents: {
          skillsMatch: 71,
          experienceDepth: 71,
          domainFit: 71,
          keywordCoverage: 71,
        },
        projectedScore: 68,
        projectedComponents: {
          skillsMatch: 68,
          experienceDepth: 68,
          domainFit: 68,
          keywordCoverage: 68,
        },
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await screen.findByTestId("score-projection");
    const numbers = screen.getByTestId("score-projection-numbers");
    // THE CLAIM IS WITHDRAWN (19c60be: not even asserted as "no measurable
    // change" any more -- just the bare numbers, no claim of any kind)...
    expect(numbers).toHaveTextContent("71% before, 68% after.");
    expect(numbers).not.toHaveTextContent("No measurable change");
    // ...and it is not replaced by the CLEAR-change wording either: that
    // template ("X% to Y% match for this job") is reserved for a
    // difference that clears the noise floor, which this one does not.
    expect(numbers).not.toHaveTextContent("71% to 68%");
    // ...AND THE DATA IS NOT. Hiding the pair would be its own dishonesty;
    // what she cannot be told is which way it moved.
    expect(numbers).toHaveTextContent("71%");
    expect(numbers).toHaveTextContent("68%");
    // The reason, in her terms, with the measured figure in it -- phrased
    // as an OBSERVATION, never as a bound. SCORE_NOISE_FLOOR's header
    // requires that of anyone quoting it, and this caption is the only
    // place a user ever reads one of those figures. "moves by up to 5"
    // would promise a ceiling fifteen draws cannot support.
    expect(screen.getByTestId("score-projection-within-noise")).toHaveTextContent(
      "has moved by as much as 5 points when it read an unchanged resume twice",
    );
    expect(screen.getByTestId("score-projection-within-noise")).not.toHaveTextContent(
      "up to 5 points",
    );
    // THE WITHDRAWAL CLAUSE, pinned by the opus review of 19c60be -- and it
    // was NOT pinned before that review, which is the point. Until this
    // ticket the claim-withdrawal lived in the HEADLINE ("No measurable
    // change: 71% before, 68% after.") and was asserted verbatim there.
    // 19c60be moved it into this caption's trailing clause and deleted the
    // pinned headline, so net coverage of the honesty property went DOWN --
    // measured: dropping this clause, or replacing it with "so these edits
    // are clearly an improvement", or with "Ignore the numbers above.",
    // each left all 33 tests GREEN. The middle one renders the precise
    // dishonest claim ff3402d exists to prevent. The first half of this
    // sentence carries the measurement; THIS half is the only thing that
    // tells the user what the measurement means.
    expect(screen.getByTestId("score-projection-within-noise")).toHaveTextContent(
      "doesn't tell us which way these edits went",
    );
    // -3 on each component is inside every per-component span too, so no
    // dimension is listed as having moved either.
    expect(screen.queryByTestId("score-projection-component")).not.toBeInTheDocument();
    expect(screen.getByTestId("score-projection-no-movement")).toBeInTheDocument();
  });

  it("still reports a real drop as a drop once it clears the floor, rather than reassuring her (ticket ff3402d)", async () => {
    // The band must not become a way of never delivering bad news. 71 -> 65
    // is Nicole's own reported run: -6 clears the floor of 5, so it is
    // still rendered as a move, with the dimensions that cleared THEIR
    // spans listed under it.
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 71,
        baselineComponents: {
          skillsMatch: 80,
          experienceDepth: 85,
          domainFit: 30,
          keywordCoverage: 68,
        },
        projectedScore: 65,
        projectedComponents: {
          skillsMatch: 74,
          experienceDepth: 78,
          domainFit: 22,
          keywordCoverage: 62,
        },
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await screen.findByTestId("score-projection");
    expect(screen.getByTestId("score-projection-numbers")).toHaveTextContent(
      "71% to 65% match for this job.",
    );
    expect(screen.queryByTestId("score-projection-within-noise")).not.toBeInTheDocument();
    // HER EXACT FOUR DROPS, FILTERED BY THEIR OWN SPANS. Skills -6 (> 4),
    // depth -7 (> 6) and keyword -6 (> 4) are reported; domain -8 is NOT,
    // because 8 is exactly the span fifteen scorings of one unchanged
    // document produced on that dimension (35868e6's own conclusion about
    // that figure).
    expect(
      screen.getAllByTestId("score-projection-component").map((row) => row.textContent),
    ).toEqual(["Skills 80 to 74", "Experience depth 85 to 78", "Keyword coverage 68 to 62"]);
  });

  it("treats a projection with no component breakdown as no projection at all, rather than a ready state missing its components (ticket 5d0c45f)", async () => {
    // The server sends the number and the breakdown as a pair, but this is
    // a parsed network response: a "ready" state that promised components
    // it did not have would be a crash in the before/after block instead of
    // a missing caption.
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 72,
        baselineComponents: {
          skillsMatch: 72,
          experienceDepth: 72,
          domainFit: 72,
          keywordCoverage: 72,
        },
        projectedScore: 80,
        projectedComponents: null,
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await waitFor(() =>
      expect(screen.getByTestId("score-projection-unavailable")).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("score-projection")).not.toBeInTheDocument();
    // The suggestions below are unaffected -- the whole point of the
    // projection degrading rather than gating.
    expect(screen.getAllByTestId("suggestion-card")).toHaveLength(1);
  });

  it("stays fully usable when the projection fails: the suggestions are still approvable", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({ ok: false });
    vi.mocked(submitTailoredResume).mockResolvedValue({
      ok: true,
      data: {
        id: "tr-1",
        applicationId: "app-1",
        resumeId: "resume-1",
        fileName: "resume-tailored.docx",
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileSize: 1000,
        createdAt: "2026-12-18T00:00:00.000Z",
        matchScore: null,
        approvedChanges: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    // Said, not silently dropped -- and with no retry button, because a
    // retry is another paid call for a number she can do without.
    await waitFor(() =>
      expect(screen.getByTestId("score-projection-unavailable")).toBeInTheDocument(),
    );
    expect(screen.queryByTestId("score-projection")).not.toBeInTheDocument();

    // NOT A GATE: approve and generate still work with no number at all.
    fireEvent.click(screen.getByTestId("approve-suggestion-button"));
    expect(screen.getByTestId("generate-tailored-resume-button")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("generate-tailored-resume-button"));
    await waitFor(() => expect(screen.getByTestId("tailoring-done")).toBeInTheDocument());
  });
  /**
   * THE POSITIONING (ticket 7bc03a9, Nicole's decision 9): the strategy is
   * reviewable, the same human-in-the-loop principle already applied to
   * every individual change. If the model reads a posting as backend when
   * she knows it is full-stack, she learns that in one second instead of
   * twelve cards later -- which only works if it is ABOVE the cards.
   */
  it("shows the chosen positioning pinned above the scroll panel, as a label rather than a promise", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: "Backend specialist with deep payments ownership",
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    const summary = await screen.findByTestId("positioning-summary");
    expect(screen.getByTestId("positioning-label")).toHaveTextContent(
      "Backend specialist with deep payments ownership",
    );
    // TICKET 2fbc628: the angle moved from inside the scroll panel into
    // the PINNED region alongside the score, so it's visible without
    // scrolling at all, not merely "above the cards" within a panel that
    // itself scrolls out of view. jsdom has no layout, so this cannot
    // assert anything is actually visible on screen -- what it CAN prove
    // is the structural property that guarantees it: the pinned wrapper
    // (which contains this summary) is a sibling of the scroll panel, not
    // a descendant of it, and comes before it in DOM order. If a future
    // change moved the positioning block back inside the scroll panel,
    // this assertion fails.
    const pinned = screen.getByTestId("score-projection-pinned");
    const scrollPanel = screen.getByTestId("tailored-resume-scroll-panel");
    expect(pinned.contains(summary)).toBe(true);
    expect(scrollPanel.contains(summary)).toBe(false);
    expect(
      pinned.compareDocumentPosition(scrollPanel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // A LABEL, NOT A PROMISE. Nicole's own draft was "brand you as the
    // perfect backend developer"; "perfect" promises an outcome this
    // feature cannot guarantee. The copy must not claim one.
    expect(summary.textContent ?? "").not.toMatch(/perfect|guarantee|will get you/i);
    // And it says the thing that keeps the independence rule visible to
    // the user: the changes lean one way, each is still hers alone.
    expect(screen.getByTestId("positioning-caption")).toHaveTextContent(
      "Each one still stands on its own",
    );

    // IT GATES NOTHING: approving a single change still works exactly as
    // it does without a positioning.
    fireEvent.click(screen.getByTestId("approve-suggestion-button"));
    expect(screen.getByTestId("generate-tailored-resume-button")).not.toBeDisabled();
  });

  /**
   * TICKET 2fbc628: Nicole's own words -- "I think that we should make the
   * window wider no matter what. And if you want to put them side by side,
   * great. If you want to put one on top of the other if they're thin
   * enough, that's also fine."
   *
   * STRUCTURAL ONLY, STATED PLAINLY: jsdom has no layout engine, so nothing
   * here can prove the dialog actually RENDERS wider on screen, or that the
   * angle and score actually appear side by side (or stacked) at any real
   * viewport width -- see ticket 611091f, which exists because this whole
   * class of bug is invisible to jsdom. What this test CAN and does prove:
   *  - the dialog panel's class list carries the widened `max-w-2xl` and no
   *    longer carries the old `max-w-lg` (a class-string check, not a
   *    measured pixel width);
   *  - the angle and the score live in the SAME pinned DOM sibling of the
   *    scroll panel, not inside it -- so both are structurally outside the
   *    region that scrolls, regardless of which way they're arranged;
   *  - the "if you accept all changes" label never leaves the element that
   *    holds the numbers it qualifies (the ticket's one non-negotiable);
   *  - the responsive row/stack utility classes (`flex-col`, `sm:flex-row`)
   *    are present on the pinned region's own layout wrapper -- jsdom does
   *    not evaluate CSS breakpoints, so this proves the classes are
   *    WRITTEN, not that they take visual effect at any width.
   */
  it("widens the dialog panel and keeps the angle and score in one pinned, responsive region (structural only -- see comment)", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: "Backend specialist with deep payments ownership",
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 60,
        baselineComponents: {
          skillsMatch: 60,
          experienceDepth: 60,
          domainFit: 60,
          keywordCoverage: 60,
        },
        projectedScore: 75,
        projectedComponents: {
          skillsMatch: 75,
          experienceDepth: 60,
          domainFit: 60,
          keywordCoverage: 60,
        },
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    // The dialog is wider "no matter what" -- the class that drives it is
    // present, and the old, narrower class is gone.
    const dialogClassName = screen.getByTestId("tailored-resume-dialog").className;
    expect(dialogClassName).toContain("max-w-2xl");
    expect(dialogClassName).not.toMatch(/\bmax-w-lg\b/);

    const pinned = await screen.findByTestId("score-projection-pinned");
    const summary = screen.getByTestId("positioning-summary");
    const scoreColumn = screen.getByTestId("score-projection-column");
    const scrollPanel = screen.getByTestId("tailored-resume-scroll-panel");

    // Both blocks share the ONE pinned sibling of the scroll panel --
    // neither can end up back inside the scrolling region.
    expect(pinned.contains(summary)).toBe(true);
    expect(pinned.contains(scoreColumn)).toBe(true);
    expect(scrollPanel.contains(summary)).toBe(false);
    expect(scrollPanel.contains(scoreColumn)).toBe(false);

    // THE NON-NEGOTIABLE: the label stays in the same element as the
    // numbers it qualifies, regardless of arrangement.
    const scoreBlock = screen.getByTestId("score-projection");
    expect(scoreBlock).toHaveTextContent("If you accept all changes");
    expect(scoreBlock).toHaveTextContent("60% to 75%");

    // The responsive layout classes exist on the pinned region's own row
    // wrapper -- present in markup, not evaluated as real CSS here.
    const row = pinned.firstElementChild;
    expect(row?.className).toMatch(/\bflex-col\b/);
    expect(row?.className).toMatch(/\bsm:flex-row\b/);
  });

  it("shows nothing at all when the server sent no positioning, rather than an empty heading", async () => {
    // Null is not an error state (the server degrades to it rather than
    // throwing a usable suggestion set away), so it gets no error copy and
    // no placeholder.
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await waitFor(() => expect(screen.getByTestId("suggestions-list")).toBeInTheDocument());
    expect(screen.queryByTestId("positioning-summary")).not.toBeInTheDocument();
  });

  // ------------------------------------------------------------------
  // THE TEXT-BOX LAYOUT WARNING (ticket a59f5e9), carrying forward
  // 580cff3's own unmet acceptance criterion: that ticket built the
  // detection and deliberately surfaced it to nobody. Read off the SAME
  // score-projection response the number above comes from -- no second
  // request -- and present before the user commits, same as the score.
  // ------------------------------------------------------------------

  it("names the overflowing change with a hedged badge AND a summary banner, and leaves the other card alone", async () => {
    const suggestions = [
      makeSuggestion({
        suggestionId: "word/document.xml#1",
        requestedAnchor: anchor("Built things.", 1),
        actualAnchor: anchor("Built things.", 1),
      }),
      makeSuggestion({
        suggestionId: "word/document.xml#4",
        requestedAnchor: anchor("Led a team.", 4),
        actualAnchor: anchor("Led a team.", 4),
        replacementText: "Led a team of six.",
      }),
    ];
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions,
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: {
          skillsMatch: 61,
          experienceDepth: 61,
          domainFit: 61,
          keywordCoverage: 61,
        },
        projectedScore: 70,
        projectedComponents: {
          skillsMatch: 70,
          experienceDepth: 70,
          domainFit: 70,
          keywordCoverage: 70,
        },
        unavailableReason: null,
        // ONLY the first suggestion is named -- borderline, so the wording
        // must never claim this one WILL overflow.
        textBoxWarnings: [
          { suggestionIds: ["word/document.xml#1"], borderline: true, overflowPt: 3.5 },
        ],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    const banner = await screen.findByTestId("textbox-fit-warnings-section");
    // F2 FIX, PINNED: boxes and changes are named as the two different
    // numbers they are -- one box, one change in it here.
    expect(banner).toHaveTextContent("1 text box");
    expect(banner).toHaveTextContent("1 change");
    // THE HONEST OPTIONS (ticket's own scope): reject it, or keep it and
    // accept a cramped box -- nothing about resizing the box, which is OUT
    // of this ticket's scope.
    expect(banner).toHaveTextContent(/reject/i);
    // Explicitly says it does NOT grow the box -- 580cff3 argued that down
    // on measured evidence and this ticket must not quietly re-open it.
    expect(banner).toHaveTextContent(/don't resize/i);

    const cards = screen.getAllByTestId("suggestion-card");
    expect(cards).toHaveLength(2);
    const flaggedBadge = within(cards[0] as HTMLElement).getByTestId("textbox-fit-warning");
    expect(flaggedBadge).toHaveAttribute("data-borderline", "true");
    // F1 FIX, PINNED TO THE ACTUAL DISTINCTIVE PHRASING -- not just
    // "/estimate/i" and "not /will/i", both of which the CONFIDENT
    // quantified sentence also satisfies (that is exactly how the review's
    // one-sided-copy mutation survived the original test). The borderline
    // branch must say the estimate cannot call it, and must NOT be the
    // same sentence as a non-borderline card -- the pt-figure check below
    // is the second half of that: a borderline warning never quotes one.
    expect(flaggedBadge.textContent).toMatch(/close to the edge of our layout estimate/i);
    expect(flaggedBadge.textContent).toMatch(/might crowd the box, or might not/i);
    expect(flaggedBadge.textContent).not.toMatch(/\d+(\.\d+)?pt\b/);
    expect(flaggedBadge.textContent).not.toMatch(/will (crowd|overflow)/i);

    // The OTHER card gets no badge at all.
    expect(
      within(cards[1] as HTMLElement).queryByTestId("textbox-fit-warning"),
    ).not.toBeInTheDocument();
  });

  it("hedges even a confident-looking (borderline: false) overflow, and names the estimated amount", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    // Scoring itself failed -- but the layout warning is read off the SAME
    // written document the score would have been, so it is present
    // regardless (ticket a59f5e9's whole point: no second apply pass, and
    // no dependency on the scoring call succeeding).
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: null,
        projectedScore: null,
        projectedComponents: null,
        unavailableReason: "scoring_failed",
        textBoxWarnings: [
          { suggestionIds: ["word/document.xml#1"], borderline: false, overflowPt: 15.8 },
        ],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await waitFor(() =>
      expect(screen.getByTestId("score-projection-unavailable")).toBeInTheDocument(),
    );
    const badge = await screen.findByTestId("textbox-fit-warning");
    expect(badge).toHaveAttribute("data-borderline", "false");
    // PINNED to the exact non-borderline sentence -- sole responsibility
    // ("This change is...", not "together with"), since this warning names
    // only ONE suggestionId.
    expect(badge.textContent).toMatch(/^⚠This change is estimated to run about 15\.8pt/);
    // `borderline: false` is a FLOOR, not a bound -- still hedged as an
    // estimate, never asserted as fact.
    expect(badge.textContent).toMatch(/estimate/i);
    expect(badge.textContent).not.toMatch(/\bwill\b/i);
  });

  it("does NOT let one card claim sole, quantified responsibility for an overflow two changes share (review F3)", async () => {
    const suggestions = [
      makeSuggestion({
        suggestionId: "word/document.xml#1",
        requestedAnchor: anchor("Built things.", 1),
        actualAnchor: anchor("Built things.", 1),
      }),
      makeSuggestion({
        suggestionId: "word/document.xml#4",
        requestedAnchor: anchor("Led a team.", 4),
        actualAnchor: anchor("Led a team.", 4),
        replacementText: "Led a team of six.",
      }),
    ];
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions,
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: null,
        projectedScore: null,
        projectedComponents: null,
        unavailableReason: "scoring_failed",
        // ONE box, BOTH changes land in it -- 15.8pt is the COMBINED
        // overflow, the ticket's own realistic two-change-pass shape.
        textBoxWarnings: [
          {
            suggestionIds: ["word/document.xml#1", "word/document.xml#4"],
            borderline: false,
            overflowPt: 15.8,
          },
        ],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    // F2: ONE box, TWO changes -- both numbers named, neither standing in
    // for the other.
    const banner = await screen.findByTestId("textbox-fit-warnings-section");
    expect(banner).toHaveTextContent("1 text box");
    expect(banner).toHaveTextContent("2 changes");
    expect(banner).toHaveTextContent(/the flagged changes/i);

    // F3: BOTH badges name the shared attribution -- neither claims this
    // change alone is estimated at 15.8pt.
    const badges = screen.getAllByTestId("textbox-fit-warning");
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      expect(badge.textContent).toMatch(/together with 1 other in the same text box/i);
      expect(badge.textContent).toMatch(/15\.8pt/);
      // The thing F3 forbids: a card asserting sole ownership of the
      // combined number.
      expect(badge.textContent).not.toMatch(/^This change is estimated/);
    }
  });

  it("tracks the user's OWN decision WITHOUT re-attributing a shared figure to the survivor (review: the narrowing regression)", async () => {
    const suggestions = [
      makeSuggestion({
        suggestionId: "word/document.xml#1",
        requestedAnchor: anchor("Built things.", 1),
        actualAnchor: anchor("Built things.", 1),
      }),
      makeSuggestion({
        suggestionId: "word/document.xml#4",
        requestedAnchor: anchor("Led a team.", 4),
        actualAnchor: anchor("Led a team.", 4),
        replacementText: "Led a team of six.",
      }),
    ];
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions,
        refusals: [],
      },
    });
    const requestCountBefore = vi.mocked(requestTailoredScoreProjection).mock.calls.length;
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: null,
        projectedScore: null,
        projectedComponents: null,
        unavailableReason: "scoring_failed",
        textBoxWarnings: [
          {
            suggestionIds: ["word/document.xml#1", "word/document.xml#4"],
            borderline: false,
            overflowPt: 15.8,
          },
        ],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await screen.findByTestId("textbox-fit-warnings-section");
    const cards = screen.getAllByTestId("suggestion-card");
    expect(cards).toHaveLength(2);

    // Reject the FIRST flagged card.
    fireEvent.click(within(cards[0] as HTMLElement).getByTestId("reject-suggestion-button"));

    // Its own badge is gone...
    expect(
      within(cards[0] as HTMLElement).queryByTestId("textbox-fit-warning"),
    ).not.toBeInTheDocument();
    // ...the banner still names ONE change still flagged for this box...
    expect(screen.getByTestId("textbox-fit-warnings-section")).toHaveTextContent("1 change");
    // ...and -- THE REGRESSION A RE-REVIEW CAUGHT -- the SURVIVING card's
    // badge must NOT re-claim the ORIGINAL combined 15.8pt as its own sole,
    // quantified contribution: that number was the server's estimate for
    // BOTH changes together, never re-queried after the rejection, and the
    // survivor's own individual share of it is unknown (and may be zero --
    // the box might fit entirely on its own). So the figure is DROPPED, the
    // card is marked stale, and "together with" -- which would misreport
    // who it is still sharing the box with -- is gone too.
    const survivingBadge = within(cards[1] as HTMLElement).getByTestId("textbox-fit-warning");
    expect(survivingBadge).toHaveAttribute("data-stale", "true");
    expect(survivingBadge.textContent).not.toMatch(/\d+(\.\d+)?pt\b/);
    expect(survivingBadge.textContent).not.toMatch(/together with/i);
    expect(survivingBadge.textContent).toMatch(/since been rejected/i);
    expect(survivingBadge.textContent).toMatch(/no longer applies/i);

    // Reject the SECOND (surviving) card too.
    fireEvent.click(within(cards[1] as HTMLElement).getByTestId("reject-suggestion-button"));
    // The box had nothing left responsible for it -- banner and every
    // badge disappear entirely.
    expect(screen.queryByTestId("textbox-fit-warnings-section")).not.toBeInTheDocument();
    expect(screen.queryByTestId("textbox-fit-warning")).not.toBeInTheDocument();

    // NO SECOND SCORE-PROJECTION REQUEST was made for any of this --
    // tracking decisions against the layout warning is entirely
    // client-side, same posture the score number already has.
    expect(vi.mocked(requestTailoredScoreProjection).mock.calls.length).toBe(
      requestCountBefore + 1,
    );
  });

  it("un-rejecting restores the original shared figure exactly, with no stale state left over", async () => {
    const suggestions = [
      makeSuggestion({
        suggestionId: "word/document.xml#1",
        requestedAnchor: anchor("Built things.", 1),
        actualAnchor: anchor("Built things.", 1),
      }),
      makeSuggestion({
        suggestionId: "word/document.xml#4",
        requestedAnchor: anchor("Led a team.", 4),
        actualAnchor: anchor("Led a team.", 4),
        replacementText: "Led a team of six.",
      }),
    ];
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions,
        refusals: [],
      },
    });
    const requestCountBefore = vi.mocked(requestTailoredScoreProjection).mock.calls.length;
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: null,
        projectedScore: null,
        projectedComponents: null,
        unavailableReason: "scoring_failed",
        textBoxWarnings: [
          {
            suggestionIds: ["word/document.xml#1", "word/document.xml#4"],
            borderline: false,
            overflowPt: 15.8,
          },
        ],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));
    await screen.findByTestId("textbox-fit-warnings-section");
    const cards = screen.getAllByTestId("suggestion-card");

    // Reject, confirm it goes stale (same shape the previous test pins)...
    fireEvent.click(within(cards[0] as HTMLElement).getByTestId("reject-suggestion-button"));
    expect(within(cards[1] as HTMLElement).getByTestId("textbox-fit-warning")).toHaveAttribute(
      "data-stale",
      "true",
    );

    // ...then un-reject (back to "pending") the same card.
    fireEvent.click(within(cards[0] as HTMLElement).getByTestId("reject-suggestion-button"));

    // BOTH badges are back, neither stale, and the ORIGINAL shared figure
    // and phrasing are exactly restored -- no leftover state from having
    // been narrowed and widened again.
    expect(screen.getByTestId("textbox-fit-warnings-section")).toHaveTextContent("2 changes");
    const restoredBadges = screen.getAllByTestId("textbox-fit-warning");
    expect(restoredBadges).toHaveLength(2);
    for (const badge of restoredBadges) {
      expect(badge).toHaveAttribute("data-stale", "false");
      expect(badge.textContent).toMatch(/together with 1 other in the same text box/i);
      expect(badge.textContent).toMatch(/15\.8pt/);
    }

    // STILL no second request through any of this back-and-forth.
    expect(vi.mocked(requestTailoredScoreProjection).mock.calls.length).toBe(
      requestCountBefore + 1,
    );
  });

  it("pluralizes the box count too, not just the change count, at two boxes", async () => {
    const suggestions = [
      makeSuggestion({
        suggestionId: "word/document.xml#1",
        requestedAnchor: anchor("Built things.", 1),
        actualAnchor: anchor("Built things.", 1),
      }),
      makeSuggestion({
        suggestionId: "word/document.xml#4",
        requestedAnchor: anchor("Led a team.", 4),
        actualAnchor: anchor("Led a team.", 4),
        replacementText: "Led a team of six.",
      }),
    ];
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions,
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: null,
        projectedScore: null,
        projectedComponents: null,
        unavailableReason: "scoring_failed",
        // TWO boxes, one change each -- the case the box-count "es" needs
        // to actually render under, which no earlier test exercised.
        textBoxWarnings: [
          { suggestionIds: ["word/document.xml#1"], borderline: false, overflowPt: 5 },
          { suggestionIds: ["word/document.xml#4"], borderline: false, overflowPt: 6 },
        ],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    const banner = await screen.findByTestId("textbox-fit-warnings-section");
    expect(banner).toHaveTextContent("2 text boxes");
    expect(banner).toHaveTextContent("2 changes");
    expect(screen.getAllByTestId("textbox-fit-warning")).toHaveLength(2);
  });

  it("shows no layout warning at all when the server reports none -- the common case (no text boxes)", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
        positioning: null,
        suggestions: [makeSuggestion()],
        refusals: [],
      },
    });
    vi.mocked(requestTailoredScoreProjection).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        baselineScore: 61,
        baselineComponents: {
          skillsMatch: 61,
          experienceDepth: 61,
          domainFit: 61,
          keywordCoverage: 61,
        },
        projectedScore: 70,
        projectedComponents: {
          skillsMatch: 70,
          experienceDepth: 70,
          domainFit: 70,
          keywordCoverage: 70,
        },
        unavailableReason: null,
        textBoxWarnings: [],
      },
    });
    render(<TailoredResumeDialog application={makeApplication()} onClose={() => {}} />);

    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("pick-resume-button"));

    await waitFor(() => expect(screen.getByTestId("suggestions-list")).toBeInTheDocument());
    expect(screen.queryByTestId("textbox-fit-warnings-section")).not.toBeInTheDocument();
    expect(screen.queryByTestId("textbox-fit-warning")).not.toBeInTheDocument();
  });
});
