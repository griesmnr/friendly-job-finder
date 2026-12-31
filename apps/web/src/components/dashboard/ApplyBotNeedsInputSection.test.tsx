import type {
  ApplicationResponse,
  ApplyBotPausedJobResponse,
  ApplyBotPausedQuestionResponse,
  ApplyBotPlanEntry,
  ApplyBotPlanRecord,
} from "@friendly-job-finder/shared";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  abandonApplyBotJob,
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
    abandonApplyBotJob: vi.fn(),
  };
});

const mockList = vi.mocked(listApplyBotJobsNeedingInput);
const mockAnswer = vi.mocked(answerApplyBotJobQuestions);
const mockResume = vi.mocked(resumeApplyBotJob);
const mockAbandon = vi.mocked(abandonApplyBotJob);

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
    notYetActionable: false,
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

/**
 * A plan with REAL entries (review fix, b1f1a40): the original fixture set
 * `entries: []`, which is exactly why no test noticed the component never
 * rendered them.
 */
function makePlan(overrides: Partial<ApplyBotPlanRecord> = {}): ApplyBotPlanRecord {
  return {
    version: 1,
    applyFormUrl: "https://example.com/apply/123",
    vendor: null,
    destination: { policy: "prepare_only", reason: "no destination policy decided yet" },
    fillPermission: {
      permitted: false,
      source: "submission_mode",
      reason: "Your ApplyBot setting is to prepare applications and let you submit them yourself.",
    },
    resume: null,
    submitControlLabel: null,
    plan: {
      entries: [
        {
          action: "fill",
          controlId: "c-first-name",
          preferenceKey: "firstName",
          value: { kind: "text", text: "Nicole" },
          derivation: "stored",
          polarity: "direct",
          label: "First name",
        },
        {
          action: "skip",
          controlId: "c-cover-letter",
          preferenceKey: null,
          reason: "never_answered",
          question: null,
          label: "Cover letter",
        },
      ],
      questions: [],
      rejectedMappings: [],
    },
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
        "This application has more than one page, so ApplyBot did not fill it in. Open the application and finish it yourself.",
      controlKind: "choice",
      options: [],
      structural: true,
      notYetActionable: false,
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
      notYetActionable: false,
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
      data: { jobs: [makeJob({ plan: makePlan() })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    const link = await screen.findByTestId("applybot-apply-link-job-1");
    expect(link).toHaveAttribute("href", "https://example.com/apply/123");
  });

  /**
   * Review fix (b1f1a40): §7.2 names three deliverables for the dashboard
   * -- "the apply link, every answer it would have given, and every
   * question it could not answer" -- and this ticket shipped only two of
   * them. The plan's `entries` (ApplyBotFillEntry/ApplyBotSkipEntry) were
   * recorded by the backend from the start; nothing rendered them.
   */
  it("renders every fill entry's label and value, and every skip entry as 'left blank'", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ plan: makePlan() })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    const fillEntry = await screen.findByTestId("applybot-plan-entry-fill-job-1-c-first-name");
    expect(fillEntry).toHaveTextContent("Nicole");
    const skipEntry = await screen.findByTestId("applybot-plan-entry-skip-job-1-c-cover-letter");
    expect(skipEntry).toHaveTextContent("left blank");
    // The LABEL is rendered too, not just the value/placeholder -- it's
    // in the surrounding list item, not inside either test-id'd span.
    expect(screen.getByTestId("applybot-plan-entries-job-1")).toHaveTextContent("First name");
    expect(screen.getByTestId("applybot-plan-entries-job-1")).toHaveTextContent("Cover letter");
  });

  it("renders every ApplyBotFillValue kind in plain English", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            plan: makePlan({
              plan: {
                entries: [
                  {
                    action: "fill",
                    controlId: "c-number",
                    preferenceKey: "yearsOfExperience",
                    // A value that WOULD get a thousands separator from
                    // `toLocaleString()` -- review fix (b1f1a40, second
                    // pass, FIX B): the earlier fixture used `5`, which
                    // can't distinguish String(5) from (5).toLocaleString().
                    // fields/plan.ts emits salary-midpoint numbers in
                    // exactly this range.
                    value: { kind: "number", number: 125000 },
                    derivation: "stored",
                    polarity: "direct",
                    label: "Years of experience",
                  },
                  {
                    action: "fill",
                    controlId: "c-text-padded",
                    preferenceKey: "firstName",
                    // Padding on purpose (FIX B): pins that the value is
                    // rendered VERBATIM, not `.trim()`'d.
                    value: { kind: "text", text: "  Nicole  " },
                    derivation: "stored",
                    polarity: "direct",
                    label: "First name",
                  },
                  {
                    action: "fill",
                    controlId: "c-bool",
                    preferenceKey: "willingToRelocate",
                    value: { kind: "boolean", checked: true },
                    derivation: "stored",
                    polarity: "direct",
                    label: "Willing to relocate?",
                  },
                  {
                    action: "fill",
                    controlId: "c-bool-false",
                    preferenceKey: "backgroundCheckConsent",
                    // FIX B: a `false` case, distinguishable from the
                    // mutation `return "Yes"` (drop the ternary's other
                    // branch), which the `checked: true` case above
                    // cannot catch on its own.
                    value: { kind: "boolean", checked: false },
                    derivation: "stored",
                    polarity: "direct",
                    label: "Consent to a background check?",
                  },
                  {
                    action: "fill",
                    controlId: "c-option",
                    preferenceKey: "authorizedToWorkInUs",
                    // `option` is deliberately the Ashby-shaped submission
                    // value ("on", HTML's own value-less-checkbox default,
                    // ticket 0c6494c), distinct from `optionLabel`
                    // ("Yes"), so this test can only pass if the component
                    // reads the LABEL and not the submission value.
                    value: { kind: "option", option: "on", optionLabel: "Yes" },
                    derivation: "stored",
                    polarity: "direct",
                    label: "Authorized to work?",
                  },
                  {
                    action: "fill",
                    controlId: "c-options",
                    preferenceKey: "aiToolsUsed",
                    // Same shape, same reason: both checkboxes' real
                    // submission values are the indistinguishable "on"
                    // fallback, while the labels are not.
                    value: {
                      kind: "options",
                      options: ["on", "on"],
                      optionLabels: ["Claude", "Cursor"],
                    },
                    derivation: "stored",
                    polarity: "direct",
                    label: "AI tools used",
                  },
                  {
                    action: "fill",
                    controlId: "c-file",
                    preferenceKey: "resumeFile",
                    value: { kind: "file", source: "selected_resume" },
                    derivation: "resume_attachment",
                    polarity: "direct",
                    label: "Resume",
                  },
                ],
                questions: [],
                rejectedMappings: [],
              },
            }),
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    // Exact `.textContent` (not `toHaveTextContent`, which normalizes
    // whitespace and would hide both an added `.trim()` and the leading/
    // trailing padding itself) -- review fix (b1f1a40, second pass, FIX
    // B). `125000`, not `125,000`: pins that a `toLocaleString()` edit
    // would be caught, since both render as "125000" only without it.
    expect((await screen.findByTestId("applybot-plan-entry-fill-job-1-c-number")).textContent).toBe(
      "125000",
    );
    expect(screen.getByTestId("applybot-plan-entry-fill-job-1-c-text-padded").textContent).toBe(
      "  Nicole  ",
    );
    expect(screen.getByTestId("applybot-plan-entry-fill-job-1-c-bool").textContent).toBe("Yes");
    expect(screen.getByTestId("applybot-plan-entry-fill-job-1-c-bool-false").textContent).toBe(
      "No",
    );
    expect(screen.getByTestId("applybot-plan-entry-fill-job-1-c-option")).toHaveTextContent("Yes");
    expect(screen.getByTestId("applybot-plan-entry-fill-job-1-c-options")).toHaveTextContent(
      "Claude, Cursor",
    );
    expect(screen.getByTestId("applybot-plan-entry-fill-job-1-c-file")).toHaveTextContent(
      /resume/i,
    );
  });

  it("falls back to the submission value when a stale/invalid persisted plan carries no label (review finding, ticket 0c6494c)", async () => {
    // `applybot_job_plans.plan` is persisted jsonb that `findApplyJobPlan`
    // casts with no validation -- a row written before this ticket has
    // neither new field at all, and the real type cast lies about that at
    // compile time. `as unknown as ApplyBotPlanEntry[]` simulates exactly
    // that: a runtime shape TypeScript would otherwise refuse to let this
    // test construct.
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            plan: makePlan({
              plan: {
                entries: [
                  {
                    action: "fill",
                    controlId: "c-option-no-label",
                    preferenceKey: "authorizedToWorkInUs",
                    value: { kind: "option", option: "Yes" },
                    derivation: "stored",
                    polarity: "direct",
                    label: "Authorized to work?",
                  },
                  {
                    action: "fill",
                    controlId: "c-options-no-labels",
                    preferenceKey: "aiToolsUsed",
                    value: { kind: "options", options: ["Claude", "Cursor"] },
                    derivation: "stored",
                    polarity: "direct",
                    label: "AI tools used",
                  },
                ] as unknown as ApplyBotPlanEntry[],
                questions: [],
                rejectedMappings: [],
              },
            }),
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    // Before the fix: empty string for "option" and a thrown TypeError
    // (`Cannot read properties of undefined (reading 'join')`) for
    // "options", which `DashboardPage.tsx` has no `ErrorBoundary` around
    // and which would therefore unmount the whole tree.
    expect(
      screen.getByTestId("applybot-plan-entry-fill-job-1-c-option-no-label"),
    ).toHaveTextContent("Yes");
    expect(
      screen.getByTestId("applybot-plan-entry-fill-job-1-c-options-no-labels"),
    ).toHaveTextContent("Claude, Cursor");
  });

  it("does not render the plan's own ask entries a second time (job.questions already shows them)", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            plan: makePlan({
              plan: {
                entries: [
                  {
                    action: "ask",
                    controlId: "q-1",
                    preferenceKey: null,
                    reason: "no_stored_answer",
                    question: {
                      controlId: "q-1",
                      text: "How many years of Kubernetes experience do you have?",
                      shape: "text",
                      options: [],
                      required: true,
                      reason: "no_stored_answer",
                      preferenceKey: null,
                    },
                    polarity: null,
                    label: "How many years of Kubernetes experience do you have?",
                  },
                ],
                questions: [],
                rejectedMappings: [],
              },
            }),
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    await screen.findByTestId("applybot-apply-link-job-1");
    expect(screen.queryByTestId("applybot-plan-entries-job-1")).not.toBeInTheDocument();
  });

  /**
   * Review fix (b1f1a40, second pass -- FIX A): a structural pause's
   * `questions` is a literal one-element array (`[submitRefusalQuestion(
   * ...)]`), not the plan's own `ask` entries. So a real ask entry the
   * plan recorded (a field the form asked about, e.g. "Are you willing to
   * relocate?") is NOT among `job.questions` here and must still render
   * -- read-only, since there is nowhere on this pause to answer it.
   */
  it("renders an ask entry NOT among job.questions as read-only 'left for you to answer' (structural pause case)", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            questions: [
              makeQuestion({
                id: "q-structural",
                questionText:
                  "This application has more than one page, so ApplyBot did not fill it in. Open the application and finish it yourself.",
                controlKind: "choice",
                options: [],
                structural: true,
                notYetActionable: false,
              }),
            ],
            plan: makePlan({
              plan: {
                entries: [
                  {
                    action: "ask",
                    controlId: "c-relocate",
                    preferenceKey: null,
                    reason: "no_stored_answer",
                    question: {
                      controlId: "c-relocate",
                      text: "Are you willing to relocate?",
                      shape: "boolean",
                      options: [],
                      required: false,
                      reason: "no_stored_answer",
                      preferenceKey: "willingToRelocate",
                    },
                    polarity: null,
                    label: "Are you willing to relocate?",
                  },
                ],
                questions: [],
                rejectedMappings: [],
              },
            }),
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    const askEntry = await screen.findByTestId("applybot-plan-entry-ask-job-1-c-relocate");
    expect(askEntry).toHaveTextContent("left for you to answer");
    expect(screen.getByTestId("applybot-plan-entries-job-1")).toHaveTextContent(
      "Are you willing to relocate?",
    );
  });

  it("renders nothing for the plan summary when there is nothing decided (no non-ask entries)", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            plan: makePlan({ plan: { entries: [], questions: [], rejectedMappings: [] } }),
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    await screen.findByTestId("applybot-apply-link-job-1");
    expect(screen.queryByTestId("applybot-plan-entries-job-1")).not.toBeInTheDocument();
  });

  /**
   * Review fix (b1f1a40): both reasons are typed in shared as sentences
   * the dashboard can show verbatim (ApplyBotFillPermission's own doc
   * comment for `reason`); neither reached a render target before this.
   */
  it("shows fillPermission.reason when ApplyBot was not permitted to fill, and destination.reason when it differs", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            plan: makePlan({
              fillPermission: {
                permitted: false,
                source: "submission_mode",
                reason:
                  "Your ApplyBot setting is to prepare applications and let you submit them yourself.",
              },
              destination: { policy: "prepare_only", reason: "no destination policy decided yet" },
            }),
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    expect(await screen.findByTestId("applybot-fill-permission-reason-job-1")).toHaveTextContent(
      "prepare applications and let you submit them yourself",
    );
    expect(screen.getByTestId("applybot-destination-reason-job-1")).toHaveTextContent(
      "no destination policy decided yet",
    );
  });

  it("does not show fillPermission.reason when ApplyBot WAS permitted to fill, but still shows destination.reason", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ plan: makePlan({ fillPermission: { permitted: true } }) })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    await screen.findByTestId("applybot-apply-link-job-1");
    expect(screen.queryByTestId("applybot-fill-permission-reason-job-1")).not.toBeInTheDocument();
    // No fillPermission.reason exists to collide with when permitted --
    // review fix (b1f1a40, second pass, FIX C) -- so destination.reason
    // still shows.
    expect(screen.getByTestId("applybot-destination-reason-job-1")).toBeInTheDocument();
  });

  /**
   * Review fix (b1f1a40, second pass -- FIX C): `permissionFor`'s
   * `destination_policy` branch sets `fillPermission.reason` to the SAME
   * STRING as `destination.reason` (plan.ts: `{ source:
   * "destination_policy", reason: policy.reason }`). Rendering both
   * unconditionally showed that one sentence twice.
   */
  it("does not render destination.reason a second time when it is identical to fillPermission.reason", async () => {
    const sameSentence = "example.com is on the prepare_only list.";
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            plan: makePlan({
              fillPermission: {
                permitted: false,
                source: "destination_policy",
                reason: sameSentence,
              },
              destination: { policy: "prepare_only", reason: sameSentence },
            }),
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    expect(await screen.findByTestId("applybot-fill-permission-reason-job-1")).toHaveTextContent(
      sameSentence,
    );
    expect(screen.queryByTestId("applybot-destination-reason-job-1")).not.toBeInTheDocument();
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

  /**
   * Ticket b26ada9: the API now 404s (instead of a false 200) when the job
   * moved on -- resumed, succeeded, failed, or abandoned -- while this form
   * was still open. Retrying can never succeed, so this drops the card
   * rather than showing the "Try again" line above, which only belongs to
   * failures that might.
   */
  it("drops the job from the list (no 'try again' line) when saving 404s because the job is no longer answerable", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockAnswer.mockResolvedValue({ ok: false, status: 404 });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.change(await screen.findByTestId("applybot-question-job-1-q-1"), {
      target: { value: "x" },
    });
    fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

    await waitFor(() =>
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("applybot-action-error-job-1")).not.toBeInTheDocument();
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

  /**
   * Review finding on ticket 0513370: every removal test above puts exactly
   * one job in the list, so a `removeJob` that wiped the whole list instead
   * of just the resumed job would pass every one of them. Two jobs here,
   * only one resumed, so the other must still be rendered afterward.
   */
  it("resumes one job and leaves a second job in the list", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({ jobId: "job-1", applicationId: "app-1" }),
          makeJob({ jobId: "job-2", applicationId: "app-2" }),
        ],
      },
    });
    mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
    render(
      <ApplyBotNeedsInputSection
        applications={[
          makeApplication({ id: "app-1" }),
          makeApplication({ id: "app-2", company: "Globex" }),
        ]}
      />,
    );

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-resume-job-1"));

    await waitFor(() =>
      expect(screen.queryByTestId("applybot-paused-job-job-1")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("applybot-paused-job-job-2")).toBeInTheDocument();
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

  /**
   * Ticket 4bd36ed: a 404 from resume means the same thing a 404 from
   * answers (b26ada9) means -- the job is already gone from needs_human,
   * so "Try again" can never succeed. Drops the card instead, same as a
   * successful resume.
   */
  it("drops the job from the list (no 'try again' line) when resuming 404s because the job is no longer resumable", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockResume.mockResolvedValue({ ok: false, status: 404 });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-resume-job-1"));

    await waitFor(() =>
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("applybot-action-error-job-1")).not.toBeInTheDocument();
  });

  /**
   * Ticket 5774682: the only bound on a STRUCTURAL pause, which Resume
   * alone can never actually resolve -- re-planning the same multi-page
   * form reaches the same pause again. Same calm, no-confirmation
   * interaction as Resume (`633c31a` -- no modal, no warning banner).
   */
  it("abandons a job and removes it from the list", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockAbandon.mockResolvedValue({ ok: true, data: { status: "abandoned" } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-abandon-job-1"));

    await waitFor(() => expect(mockAbandon).toHaveBeenCalledWith("job-1"));
    await waitFor(() =>
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
    );
  });

  it("shows a calm error line and keeps the job visible when abandoning fails", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockAbandon.mockResolvedValue({ ok: false, status: 500 });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-abandon-job-1"));

    expect(await screen.findByTestId("applybot-action-error-job-1")).toBeInTheDocument();
    expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
  });

  /**
   * Ticket 4bd36ed: same reasoning as resume's 404 test above -- the job
   * is already gone from needs_human, so "Try again" can never succeed.
   */
  it("drops the job from the list (no 'try again' line) when abandoning 404s because the job is no longer abandonable", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockAbandon.mockResolvedValue({ ok: false, status: 404 });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-abandon-job-1"));

    await waitFor(() =>
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("applybot-action-error-job-1")).not.toBeInTheDocument();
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

  /**
   * Ticket c348eaa -- `refreshToken`, and what a job that RETURNS to the
   * list does with the per-job state it left behind.
   *
   * Until this ticket a removed jobId structurally could not come back
   * (one fetch per mount, no polling, nothing that re-added a job), which
   * is why `0513370` found its stale-draft consequence unreachable and
   * why its reviewer recorded the stale-error one as "benign today". The
   * refetch is exactly what makes both reachable, so both are pinned here.
   */
  describe("refetch on refreshToken (ticket c348eaa)", () => {
    it("re-reads the paused list when refreshToken changes, surfacing a job that was not there before", async () => {
      mockList
        .mockResolvedValueOnce({ ok: true, data: { jobs: [] } })
        .mockResolvedValueOnce({ ok: true, data: { jobs: [makeJob()] } });

      const { rerender } = render(
        <ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={0} />,
      );

      await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument();

      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={1} />);

      expect(await screen.findByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
    });

    it("leaves an on-screen job's typed draft and open card alone across a refetch", async () => {
      // The counterpart to the two clearing tests below, and the reason
      // this diffs ARRIVALS instead of reseeding everything: once this
      // fires every few seconds while ApplyBot works, reseeding a job the
      // user is already looking at would delete what they are typing.
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });

      const { rerender } = render(
        <ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={0} />,
      );

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      fireEvent.change(screen.getByTestId("applybot-question-job-1-q-1"), {
        target: { value: "Three years" },
      });

      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={1} />);
      await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));

      expect(screen.getByTestId("applybot-question-job-1-q-1")).toHaveValue("Three years");
    });

    it("does not surface a stale error line on a returning job -- state written after its removal is cleared on arrival", async () => {
      // The hazard recorded on this ticket by `0513370`'s reviewer. Save
      // and Resume are each disabled only by their OWN flag, so starting a
      // save and then a resume on the same job is something an ordinary
      // user can do. The resume wins, removes the card, and only then does
      // the save come back and write an error for a jobId that is no
      // longer in the list.
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      let failTheSave: (() => void) | undefined;
      mockAnswer.mockImplementation(
        () =>
          new Promise((resolve) => {
            failTheSave = () => resolve({ ok: false, status: 500 });
          }),
      );
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });

      const { rerender } = render(
        <ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={0} />,
      );

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      fireEvent.change(screen.getByTestId("applybot-question-job-1-q-1"), {
        target: { value: "Three years" },
      });
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      await waitFor(() =>
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
      );
      await act(async () => {
        failTheSave?.();
      });

      // The job comes back -- resumed into another pause, re-queued from
      // another tab, whatever: the list is the server's answer, not ours.
      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={1} />);

      expect(await screen.findByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
      // Collapsed, like any other job it has never opened -- `expanded` is
      // cleared on arrival too, so nothing is mysteriously pre-expanded.
      expect(screen.queryByTestId("applybot-save-answers-job-1")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("applybot-paused-job-toggle-job-1"));
      expect(screen.queryByTestId("applybot-action-error-job-1")).not.toBeInTheDocument();
      // And the save button is usable, not stuck "Saving…" from the flag
      // that in-flight handler wrote back after the removal.
      expect(screen.getByTestId("applybot-save-answers-job-1")).not.toBeDisabled();
      expect(screen.getByTestId("applybot-save-answers-job-1")).toHaveTextContent("Save answers");
    });

    it("reseeds a returning job's draft from the server instead of preserving the answer it left with", async () => {
      // `0513370`'s own premise, finally reachable: the seeding guard
      // writes a draft only when there isn't one, so without arrival
      // clearing a half-typed answer would be PRESERVED rather than
      // reseeded and would reappear on a job that had moved on.
      //
      // THE JOB LEAVES VIA A REFETCH, NOT VIA A BUTTON, and that is the
      // whole point of this test: `removeJob` already clears `drafts`, so
      // every path through a button leaves nothing for the arrival reseed
      // to do. A job that simply stops being in the server's answer --
      // resumed from another tab, answered on a phone, whatever -- never
      // touches `removeJob`, so its draft survives, and only the reseed on
      // arrival stops it coming back attached to a job that has moved on.
      mockList
        .mockResolvedValueOnce({ ok: true, data: { jobs: [makeJob()] } })
        .mockResolvedValueOnce({ ok: true, data: { jobs: [] } })
        .mockResolvedValueOnce({
          ok: true,
          data: { jobs: [makeJob({ questions: [makeQuestion({ answer: "Two years" })] })] },
        });

      const { rerender } = render(
        <ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={0} />,
      );

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      fireEvent.change(screen.getByTestId("applybot-question-job-1-q-1"), {
        target: { value: "Three years" },
      });

      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={1} />);
      await waitFor(() =>
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
      );

      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={2} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      expect(screen.getByTestId("applybot-question-job-1-q-1")).toHaveValue("Two years");
    });

    it("keeps the cards on screen when a refetch fails, rather than blanking the section", async () => {
      // At MOUNT a failed fetch still renders as "nothing paused" (see
      // LoadState) -- there is nothing on screen to keep. On a REFETCH
      // there is, and a card that vanishes and silently reappears on one
      // hiccup of a now-repeating read is the "unsettling" this section
      // exists to avoid (633c31a).
      mockList
        .mockResolvedValueOnce({ ok: true, data: { jobs: [makeJob()] } })
        .mockResolvedValueOnce({ ok: false, status: 500 });

      const { rerender } = render(
        <ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={0} />,
      );
      expect(await screen.findByTestId("applybot-paused-job-job-1")).toBeInTheDocument();

      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={1} />);
      await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));

      expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
    });
  });
  /**
   * Ticket 78a59aa. The queue display on the dashboard said "ApplyBot
   * queue is empty." while a card from this very section sat under it,
   * because GET /applybot/jobs/queue counts `queued` and `running` only
   * and a `needs_human` job is neither. The fix sources the third number
   * from HERE rather than widening that endpoint -- see the prop's own
   * comment for why (the endpoint's predicate is not this section's, so a
   * bare `status = 'needs_human'` count would report jobs this list
   * deliberately excludes and has no resolution path for).
   *
   * These pin the component's half of that contract. The wiring into the
   * dashboard is pinned by DashboardPage's own tests.
   */
  describe("reporting the paused count upward (ticket 78a59aa)", () => {
    it("reports null before the first fetch resolves, then the count -- never a premature 0", async () => {
      // `null` is what stops the dashboard from rendering "empty" during
      // the window before this section knows anything. A 0 here would
      // flash the exact false sentence the ticket exists to delete.
      let resolveList:
        | ((value: { ok: true; data: { jobs: ReturnType<typeof makeJob>[] } }) => void)
        | undefined;
      mockList.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveList = resolve as typeof resolveList;
          }) as ReturnType<typeof listApplyBotJobsNeedingInput>,
      );
      const onPausedCountChange = vi.fn();

      render(
        <ApplyBotNeedsInputSection
          applications={[makeApplication()]}
          onPausedCountChange={onPausedCountChange}
        />,
      );

      await waitFor(() => expect(onPausedCountChange).toHaveBeenCalledWith(null));
      expect(onPausedCountChange).not.toHaveBeenCalledWith(0);

      await act(async () => {
        resolveList?.({ ok: true, data: { jobs: [makeJob()] } });
      });
      await waitFor(() => expect(onPausedCountChange).toHaveBeenLastCalledWith(1));
    });

    it("reports the count even though it renders nothing when the count is 0", async () => {
      // The two early returns render nothing, and 0 is precisely the
      // answer the queue display needs in order to say "empty" truthfully.
      // It has to reach the parent from a component that is visually
      // absent.
      mockList.mockResolvedValue({ ok: true, data: { jobs: [] } });
      const onPausedCountChange = vi.fn();

      render(
        <ApplyBotNeedsInputSection
          applications={[makeApplication()]}
          onPausedCountChange={onPausedCountChange}
        />,
      );

      await waitFor(() => expect(onPausedCountChange).toHaveBeenLastCalledWith(0));
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument();
    });

    it("reports 0 on a failed fetch, matching what it renders", async () => {
      // This section's documented posture is that a failure renders
      // exactly like "nothing paused" (see LoadState). So it must COUNT as
      // nothing paused too -- otherwise the line and the cards go back
      // into disagreement on the one path where comparing them is hardest.
      mockList.mockResolvedValue({ ok: false, status: 500 });
      const onPausedCountChange = vi.fn();

      render(
        <ApplyBotNeedsInputSection
          applications={[makeApplication()]}
          onPausedCountChange={onPausedCountChange}
        />,
      );

      await waitFor(() => expect(onPausedCountChange).toHaveBeenLastCalledWith(0));
    });

    it("reports again when a job leaves the list -- the count follows the cards in both directions", async () => {
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      const onPausedCountChange = vi.fn();

      render(
        <ApplyBotNeedsInputSection
          applications={[makeApplication()]}
          onPausedCountChange={onPausedCountChange}
        />,
      );
      await waitFor(() => expect(onPausedCountChange).toHaveBeenLastCalledWith(1));

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      // A resume removes the card locally with no refetch, so this is the
      // local removal reaching the parent -- not a fresh server read.
      await waitFor(() => expect(onPausedCountChange).toHaveBeenLastCalledWith(0));
    });

    it("does not re-report on a parent re-render that changes nothing -- the count is the trigger, not the callback's identity", async () => {
      // DashboardPage passes an inline arrow, so a fresh function identity
      // arrives on every one of its renders. If identity were the
      // dependency this would fire on each of them.
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      const onPausedCountChange = vi.fn();

      const { rerender } = render(
        <ApplyBotNeedsInputSection
          applications={[makeApplication()]}
          onPausedCountChange={onPausedCountChange}
        />,
      );
      await waitFor(() => expect(onPausedCountChange).toHaveBeenLastCalledWith(1));
      const callsAfterLoad = onPausedCountChange.mock.calls.length;

      for (let i = 0; i < 3; i += 1) {
        rerender(
          <ApplyBotNeedsInputSection
            applications={[makeApplication()]}
            onPausedCountChange={() => onPausedCountChange(-1)}
          />,
        );
      }
      await act(async () => {});

      expect(onPausedCountChange.mock.calls.length).toBe(callsAfterLoad);
      expect(onPausedCountChange).not.toHaveBeenCalledWith(-1);
    });

    it("works with no callback at all -- the prop is optional", async () => {
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });

      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      expect(await screen.findByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
    });
  });

  /**
   * Ticket ab799e1 (child of 8452607, Nicole's decision): the per-job
   * "I'm here, go ahead" prototype. These tests pin the integration point
   * -- that it appears on every real paused job, is independent per job,
   * and that pressing it reaches none of this section's own API calls --
   * on top of ApplyBotPresenceControl.test.tsx's own component-level
   * guarantees (no network import at all, no job-state mutation).
   */
  describe("the presence clearance control (ticket ab799e1)", () => {
    it("appears on a real paused job without needing the card expanded", async () => {
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      // Found WITHOUT clicking the "Review" toggle -- she should be able
      // to feel "one press per job" by scanning the collapsed list.
      expect(await screen.findByTestId("applybot-presence-button-job-1")).toHaveTextContent(
        "I'm here, go ahead",
      );
    });

    it("renders one independent control per paused job", async () => {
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
          applications={[makeApplication({ id: "app-1" }), makeApplication({ id: "app-2" })]}
        />,
      );

      fireEvent.click(await screen.findByTestId("applybot-presence-button-job-1"));

      expect(screen.getByTestId("applybot-presence-button-job-1")).toHaveTextContent(
        "Not connected yet (prototype)",
      );
      // Pressing job-1's control must not touch job-2's.
      expect(screen.getByTestId("applybot-presence-button-job-2")).toHaveTextContent(
        "I'm here, go ahead",
      );
    });

    /**
     * The acceptance criterion this pins: "pressing it changes nothing
     * outside the component -- no request, no mutation, no job state
     * change." ApplyBotPresenceControl.test.tsx already proves no `fetch`
     * happens; this proves the integration didn't accidentally wire the
     * button to one of THIS section's own real actions (save/resume/
     * abandon/refetch), which would be invisible to a test scoped only to
     * the control's own file.
     */
    it("pressing it calls none of this section's own API functions and changes no other job state", async () => {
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
          applications={[makeApplication({ id: "app-1" }), makeApplication({ id: "app-2" })]}
        />,
      );
      await screen.findByTestId("applybot-presence-button-job-1");
      mockList.mockClear();

      fireEvent.click(screen.getByTestId("applybot-presence-button-job-1"));

      expect(mockAnswer).not.toHaveBeenCalled();
      expect(mockResume).not.toHaveBeenCalled();
      expect(mockAbandon).not.toHaveBeenCalled();
      expect(mockList).not.toHaveBeenCalled();
      // Both jobs are still exactly where they were -- no card removed,
      // none newly expanded.
      expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
      expect(screen.getByTestId("applybot-paused-job-job-2")).toBeInTheDocument();
      expect(screen.queryByTestId("applybot-question-job-1-q-1")).not.toBeInTheDocument();
    });
  });
  /**
   * TICKET 6dbe783 -- the third pause category, *answerable but not yet
   * actionable*, and the money it was costing.
   *
   * THE FIXTURE IS INVENTED, deliberately and under the ticket's own
   * instruction: the live cards carry real form text from real postings.
   * The one string that is NOT invented is the resume-choice question
   * itself -- that sentence is ApplyBot's own, written by apps/api's
   * `askWith` from `RESUME_CHOICE_QUESTION_TEXT`, and apps/api's
   * applybot-questions-ui.test.ts pins the real producer against the real
   * predicate so the two cannot drift. Here it is only decoration: the
   * component reads `notYetActionable` off the wire and never the text.
   */
  describe("a pause ApplyBot cannot act on yet (ticket 6dbe783)", () => {
    function resumeChoiceQuestion(
      overrides: Partial<ApplyBotPausedQuestionResponse> = {},
    ): ApplyBotPausedQuestionResponse {
      return makeQuestion({
        id: "q-resume-choice",
        questionText: "Which resume should ApplyBot send with this application?",
        controlKind: "choice",
        options: [
          { value: "resume-a", label: "Resume A" },
          { value: "resume-b", label: "Resume B -- highest score, recommended" },
        ],
        structural: false,
        notYetActionable: true,
        ...overrides,
      });
    }

    /**
     * THE ACCEPTANCE CRITERION THE WHOLE TICKET TURNS ON: "pressing it
     * cannot spend. Assert the call count, do not merely intend it."
     *
     * The flow is Nicole's own, in order: expand the card, choose a
     * resume, press Resume. One press was measured at $0.22-$0.24 of
     * `applybot_field_mapping` for a re-ask that came back byte-identical,
     * so the number that matters is zero calls, not "fewer" calls --
     * asserted as `toHaveBeenCalledTimes(0)` rather than
     * `not.toHaveBeenCalled()` so the assertion reads as the count it is.
     *
     * `mockResume` is left with NO resolved value on purpose. If the
     * guard ever regresses, the component awaits `undefined.ok` and the
     * test fails on the thrown error as well as on the count -- a second,
     * noisier way for the same regression to be caught.
     */
    it("PRESSING RESUME CANNOT SPEND: the button is disabled and a press reaches the resume API zero times", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId(
        "applybot-question-job-1-q-resume-choice-choice",
      );
      const radios = choice.querySelectorAll("input[type=radio]");
      expect(radios).toHaveLength(2);
      fireEvent.click(radios[1]);
      expect((radios[1] as HTMLInputElement).checked).toBe(true);

      // DELIBERATELY NO `toBeDisabled()` ASSERTION IN THIS TEST. Both
      // claims started out here together, and the mutation run showed why
      // that is not evidence: with the guard removed this test failed at
      // the `toBeDisabled` line and never reached the click, so the call
      // count -- the criterion the ticket actually names -- was never
      // exercised against a mutant. Separated, each claim is killed on its
      // own: the test below pins the affordance, this one pins the spend.
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));
      // Nothing is in flight to wait for, so settle the microtask queue the
      // way a real failure would need to be observed before asserting.
      await act(async () => {});

      expect(mockResume).toHaveBeenCalledTimes(0);
      // The card is still here: a withheld Resume must not look like a
      // successful one.
      expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
    });

    /**
     * The affordance half, separated from the call-count test above on
     * purpose (see its comment): a user must not be invited to press a
     * button that is inert.
     */
    it("disables the Resume button on a not-yet-actionable pause", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      expect(await screen.findByTestId("applybot-resume-job-1")).toBeDisabled();
      // ...and the button that IS useful here is not disabled with it.
      expect(screen.getByTestId("applybot-save-answers-job-1")).not.toBeDisabled();
    });

    /**
     * "...and the card says why rather than just greying something."
     * Asserted on the three things the sentence has to carry -- that the
     * answer cannot be used yet, that resuming would cost again, and what
     * to do instead -- rather than on the sentence verbatim, so rewording
     * it is allowed and gutting it is not.
     */
    it("says why Resume is unavailable, instead of only greying it out", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const why = await screen.findByTestId("applybot-resume-unavailable-job-1");
      expect(why).toHaveTextContent(/can't act on this answer yet/i);
      expect(why).toHaveTextContent(/cost the same again/i);
      expect(why).toHaveTextContent(/stop at this same question/i);
      expect(why).toHaveTextContent(/finish it yourself/i);
    });

    /**
     * "Resume must not be the primary action on a pause it cannot
     * resolve." The variant classes are button.tsx's own signatures for
     * `default` and `outline` -- `bg-primary` belongs to exactly one
     * variant there -- which is the only place the emphasis is expressed,
     * so it is the only place it can be asserted.
     */
    it("swaps the emphasis: Save answers takes the primary styling and Resume the outline", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const save = await screen.findByTestId("applybot-save-answers-job-1");
      const resume = screen.getByTestId("applybot-resume-job-1");

      expect(save.className).toContain("bg-primary");
      expect(resume.className).not.toContain("bg-primary");
      expect(resume.className).toContain("border");
    });

    /** Saving still works here -- this is the action that is NOT futile. */
    it("still saves the answer, which is the one thing on this card that is not futile", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      mockAnswer.mockResolvedValue({
        ok: true,
        data: { questions: [resumeChoiceQuestion({ answer: "resume-b" })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId(
        "applybot-question-job-1-q-resume-choice-choice",
      );
      fireEvent.click(choice.querySelectorAll("input[type=radio]")[1]);
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-resume-choice", answer: "resume-b" },
        ]),
      );
      expect(mockResume).toHaveBeenCalledTimes(0);
    });

    /**
     * THE REGRESSION A BLUNT GATE WOULD CAUSE, pinned. A pause whose
     * question the user CAN resolve is completely unchanged: Resume keeps
     * the primary styling, stays enabled, resumes exactly once, and no
     * "why not" sentence appears on the card. A gate written as "withhold
     * Resume on any pause" passes every test above and fails this one,
     * which is the only reason this test exists.
     */
    it("leaves a RESOLVABLE field pause exactly as it was -- Resume primary, enabled, and one press resumes once", async () => {
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const resume = await screen.findByTestId("applybot-resume-job-1");
      expect(resume).not.toBeDisabled();
      expect(resume.className).toContain("bg-primary");
      expect(screen.getByTestId("applybot-save-answers-job-1").className).not.toContain(
        "bg-primary",
      );
      expect(
        screen.queryByTestId("applybot-resume-unavailable-job-1"),
      ).not.toBeInTheDocument();

      fireEvent.click(resume);

      await waitFor(() => expect(mockResume).toHaveBeenCalledTimes(1));
      expect(mockResume).toHaveBeenCalledWith("job-1");
    });

    /**
     * A STRUCTURAL pause is not this category and must not be swept into
     * it (`c378554` is the live argument about what a structural pause
     * should offer, and this ticket was told not to decide it). Resume is
     * futile there too, for a different and already-documented reason --
     * but changing that is that ticket's call, not this one's, so the
     * card is pinned unchanged.
     */
    it("does not withhold Resume on a structural pause -- that is c378554's decision, not this one's", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  id: "q-structural",
                  questionText: "This application has more than one page.",
                  controlKind: "choice",
                  options: [],
                  structural: true,
                  notYetActionable: false,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      expect(await screen.findByTestId("applybot-resume-job-1")).not.toBeDisabled();
      expect(
        screen.queryByTestId("applybot-resume-unavailable-job-1"),
      ).not.toBeInTheDocument();
      // And the exit the structural pause does have is untouched.
      expect(screen.getByTestId("applybot-abandon-job-1")).toBeInTheDocument();
    });

    /**
     * Withholding Resume must not withhold the pause's OTHER exit: a
     * not-yet-actionable pause would otherwise have no way out at all,
     * which is the `5774682` dead end this project has already paid for
     * once.
     */
    it("still offers a way out -- End this application is unaffected", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      mockAbandon.mockResolvedValue({ ok: true, data: { status: "abandoned" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      fireEvent.click(await screen.findByTestId("applybot-abandon-job-1"));

      await waitFor(() => expect(mockAbandon).toHaveBeenCalledWith("job-1"));
    });

    /**
     * THE DUPLICATE QUESTION. Two rows, byte-identical text, different
     * ids -- exactly the pair measured by hash on a live job -- render as
     * ONE question. The kept row is the EARLIER ordinal, which is what
     * keeps the draft (and what "Save answers" writes to) on a stable
     * question id as later pauses append more duplicates.
     */
    it("collapses a repeated ask to one question, keeping the earliest row", async () => {
      const first = resumeChoiceQuestion({ id: "q-first", ordinal: 1 });
      const second = resumeChoiceQuestion({ id: "q-second", ordinal: 2 });
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [first, second] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      expect(await screen.findByTestId("applybot-question-job-1-q-first-choice")).
        toBeInTheDocument();
      expect(
        screen.queryByTestId("applybot-question-job-1-q-second-choice"),
      ).not.toBeInTheDocument();
      // One rendering of the sentence, not two.
      expect(
        screen.getAllByText("Which resume should ApplyBot send with this application?"),
      ).toHaveLength(1);
    });

    /**
     * ...and does not collapse two questions that merely sit on the same
     * card. A dedupe keyed on something coarser (the job, the control
     * kind, `notYetActionable`) passes the test above and fails this one.
     */
    it("does not collapse two DIFFERENT questions", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({ id: "q-a", questionText: "First invented question?" }),
                makeQuestion({ id: "q-b", questionText: "Second invented question?" }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      expect(await screen.findByTestId("applybot-question-job-1-q-a")).toBeInTheDocument();
      expect(screen.getByTestId("applybot-question-job-1-q-b")).toBeInTheDocument();
    });
  });
});
