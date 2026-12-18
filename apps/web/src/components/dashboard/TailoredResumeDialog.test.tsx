import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ApprovedChangeDto,
  type ParagraphAnchorDto,
  type TailoringRefusalDto,
  type TailoringSuggestionDto,
  listResumes,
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
    ...overrides,
  };
}

function anchor(text: string, paragraphIndex = 1): ParagraphAnchorDto {
  return { part: "word/document.xml", paragraphIndex, expectedText: text };
}

function makeSuggestion(overrides: Partial<TailoringSuggestionDto> = {}): TailoringSuggestionDto {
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

describe("TailoredResumeDialog (ticket da7ec2e)", () => {
  beforeEach(() => {
    vi.mocked(listResumes).mockResolvedValue({
      ok: true,
      data: { resumes: [{ id: "resume-1", name: "Frontend Resume" } as never] },
    });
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
    expect(link).toHaveAttribute("download", "resume-tailored.docx");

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

  it("flags a relocated suggestion visibly, and never silently (behaviour 1)", async () => {
    vi.mocked(requestTailoringSuggestions).mockResolvedValue({
      ok: true,
      data: {
        applicationId: "app-1",
        resumeId: "resume-1",
        status: "suggested",
        skippedReason: null,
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

  it("closes by clicking the backdrop, but not by clicking inside the dialog panel", async () => {
    const onClose = vi.fn();
    render(<TailoredResumeDialog application={makeApplication()} onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId("pick-resume-button")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("tailored-resume-dialog"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("tailored-resume-dialog-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
