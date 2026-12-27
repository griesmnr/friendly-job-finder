import type {
  ApplicationResponse,
  ApplyBotPausedJobResponse,
  ApplyBotPausedQuestionResponse,
} from "@friendly-job-finder/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  answerApplyBotJobQuestions,
  listApplyBotJobsNeedingInput,
  resumeApplyBotJob,
} from "@/lib/api";

import { ApplyBotNeedsInputSection } from "./ApplyBotNeedsInputSection";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    listApplyBotJobsNeedingInput: vi.fn(),
    answerApplyBotJobQuestions: vi.fn(),
    resumeApplyBotJob: vi.fn(),
  };
});

const mockList = vi.mocked(listApplyBotJobsNeedingInput);
const mockAnswer = vi.mocked(answerApplyBotJobQuestions);
const mockResume = vi.mocked(resumeApplyBotJob);

afterEach(() => {
  vi.resetAllMocks();
});

function makeApplication(overrides: Partial<ApplicationResponse> = {}): ApplicationResponse {
  return {
    id: "app-1",
    company: "Acme",
    role: "Backend Engineer",
    notes: null,
    jobUrl: "https://example.com/job",
    createdAt: "2026-12-01T00:00:00.000Z",
    currentStatus: "backlog",
    statusHistory: [],
    resumeScores: [],
    bestMatchScore: null,
    hasPosting: true,
    origin: "app",
    ...overrides,
  };
}

function makeQuestion(
  overrides: Partial<ApplyBotPausedQuestionResponse> = {},
): ApplyBotPausedQuestionResponse {
  return {
    id: "q-1",
    ordinal: 1,
    questionText: "How many years of Kubernetes experience do you have?",
    controlKind: "text",
    options: null,
    structural: false,
    answer: null,
    answeredAt: null,
    ...overrides,
  };
}

function makeJob(overrides: Partial<ApplyBotPausedJobResponse> = {}): ApplyBotPausedJobResponse {
  return {
    jobId: "job-1",
    applicationId: "app-1",
    summary: "ApplyBot needs one answer before it can fill this application in.",
    pausedAt: "2026-12-26T12:00:00.000Z",
    questions: [makeQuestion()],
    plan: null,
    ...overrides,
  };
}

describe("ApplyBotNeedsInputSection", () => {
  it("renders nothing while the initial fetch is in flight", () => {
    mockList.mockReturnValue(new Promise(() => {})); // never resolves
    const { container } = render(<ApplyBotNeedsInputSection applications={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing once loaded with no paused jobs", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [] } });
    const { container } = render(<ApplyBotNeedsInputSection applications={[]} />);
    await waitFor(() => expect(mockList).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("fails SILENTLY when the fetch fails -- no error card, same as nothing paused", async () => {
    // Deliberate: this is a supplementary dashboard surface mounted on
    // every page load, including the countless DashboardPage.test.tsx
    // fixtures that have never heard of this endpoint and fall through to
    // an unrelated JSON body. A visible error card there would be the
    // exact "unsettling announcement" ticket 633c31a warns against, on a
    // huge share of all dashboard renders rather than a real failure.
    mockList.mockResolvedValue({ ok: false, status: 500 });
    const { container } = render(<ApplyBotNeedsInputSection applications={[]} />);
    await waitFor(() => expect(mockList).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("lists a paused job by its application's company/role, collapsed by default", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    const section = await screen.findByTestId("applybot-needs-input");
    expect(section).toHaveTextContent("Acme");
    expect(section).toHaveTextContent("Backend Engineer");
    expect(section).toHaveTextContent(
      "ApplyBot needs one answer before it can fill this application in.",
    );
    // Not an announcement: no alarming words, and the question itself is
    // not shown until the user asks to see it.
    expect(section).not.toHaveTextContent("new");
    expect(screen.queryByTestId("applybot-question-job-1-q-1")).not.toBeInTheDocument();
  });

  it("falls back honestly when the application isn't in the list this render has", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    render(<ApplyBotNeedsInputSection applications={[]} />);
    const section = await screen.findByTestId("applybot-needs-input");
    expect(section).toHaveTextContent("an application");
  });

  it("expands to show the question, and collapses again on a second click", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    const toggle = await screen.findByTestId("applybot-paused-job-toggle-job-1");
    fireEvent.click(toggle);
    expect(await screen.findByTestId("applybot-question-job-1-q-1")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.queryByTestId("applybot-question-job-1-q-1")).not.toBeInTheDocument();
  });

  it("renders a structural pause as a plain notice, not a malformed yes/no field question", async () => {
    const structuralQuestion = makeQuestion({
      id: "q-structural",
      questionText:
        "This application has more than one page, so ApplyBot did not fill it in. Would you like to finish it yourself?",
      controlKind: "choice",
      options: [],
      structural: true,
    });
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ questions: [structuralQuestion] })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    const structuralNotice = await screen.findByTestId(
      "applybot-question-job-1-q-structural-structural",
    );
    expect(structuralNotice).toHaveTextContent("more than one page");
    // Distinguishable: NOT rendered as a yes/no (no Yes/No buttons), and
    // no boolean fieldset was produced for it.
    expect(
      screen.queryByTestId("applybot-question-job-1-q-structural-boolean"),
    ).not.toBeInTheDocument();
  });

  it("renders an ordinary yes/no field question with Yes/No buttons (not as structural)", async () => {
    const booleanQuestion = makeQuestion({
      id: "q-bool",
      questionText: "Are you willing to relocate?",
      controlKind: "choice",
      options: null,
      structural: false,
    });
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ questions: [booleanQuestion] })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    expect(
      await screen.findByTestId("applybot-question-job-1-q-bool-boolean-yes"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("applybot-question-job-1-q-bool-boolean-no")).toBeInTheDocument();
    expect(
      screen.queryByTestId("applybot-question-job-1-q-bool-structural"),
    ).not.toBeInTheDocument();
  });

  it("shows the plan's apply link when a plan was recorded", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            plan: {
              version: 1,
              applyFormUrl: "https://example.com/apply/123",
              vendor: null,
              destination: { policy: "prepare_only", reason: "no policy yet" },
              fillPermission: { permitted: false, source: "submission_mode", reason: "x" },
              resume: null,
              submitControlLabel: null,
              plan: { entries: [], questions: [], rejectedMappings: [] },
            },
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    const link = await screen.findByTestId("applybot-apply-link-job-1");
    expect(link).toHaveAttribute("href", "https://example.com/apply/123");
  });

  it("saves a text answer and keeps it filled in afterward", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockAnswer.mockResolvedValue({
      ok: true,
      data: {
        questions: [makeQuestion({ answer: "five years", answeredAt: "2026-12-26T12:05:00.000Z" })],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    const input = await screen.findByTestId("applybot-question-job-1-q-1");
    fireEvent.change(input, { target: { value: "five years" } });
    fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

    await waitFor(() =>
      expect(mockAnswer).toHaveBeenCalledWith("job-1", [
        { questionId: "q-1", answer: "five years" },
      ]),
    );
    expect(await screen.findByDisplayValue("five years")).toBeInTheDocument();
  });

  it("does not call the API at all when nothing has been typed", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-save-answers-job-1"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockAnswer).not.toHaveBeenCalled();
  });

  it("drops a question that was typed into and then cleared back to blank/whitespace, but still saves a sibling question's real answer", async () => {
    // Two questions on the same job, so the blank one being filtered is
    // observable: if it were NOT filtered, the call below would carry two
    // entries instead of one.
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            questions: [
              makeQuestion({ id: "q-1" }),
              makeQuestion({ id: "q-2", questionText: "What's your notice period?" }),
            ],
          }),
        ],
      },
    });
    mockAnswer.mockResolvedValue({ ok: true, data: { questions: [] } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    const q1 = await screen.findByTestId("applybot-question-job-1-q-1");
    const q2 = await screen.findByTestId("applybot-question-job-1-q-2");
    fireEvent.change(q1, { target: { value: "five years" } });
    fireEvent.change(q1, { target: { value: "   " } }); // typed, then cleared to whitespace
    fireEvent.change(q2, { target: { value: "2 weeks" } });

    fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

    await waitFor(() => expect(mockAnswer).toHaveBeenCalledTimes(1));
    expect(mockAnswer).toHaveBeenCalledWith("job-1", [{ questionId: "q-2", answer: "2 weeks" }]);
  });

  it("shows a calm error line and keeps the job visible when saving fails", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockAnswer.mockResolvedValue({ ok: false, status: 500 });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.change(await screen.findByTestId("applybot-question-job-1-q-1"), {
      target: { value: "x" },
    });
    fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));
    expect(await screen.findByTestId("applybot-action-error-job-1")).toBeInTheDocument();
  });

  it("resumes a job and removes it from the list", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-resume-job-1"));

    await waitFor(() => expect(mockResume).toHaveBeenCalledWith("job-1"));
    await waitFor(() =>
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
    );
  });

  it("shows a calm error line and keeps the job visible when resuming fails", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockResume.mockResolvedValue({ ok: false, status: 500 });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-resume-job-1"));

    expect(await screen.findByTestId("applybot-action-error-job-1")).toBeInTheDocument();
    expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
  });

  it("lists more than one paused job", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({ jobId: "job-1", applicationId: "app-1" }),
          makeJob({ jobId: "job-2", applicationId: "app-2" }),
        ],
      },
    });
    render(
      <ApplyBotNeedsInputSection
        applications={[
          makeApplication({ id: "app-1" }),
          makeApplication({ id: "app-2", company: "Globex" }),
        ]}
      />,
    );
    expect(await screen.findByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
    expect(screen.getByTestId("applybot-paused-job-job-2")).toBeInTheDocument();
  });
});
