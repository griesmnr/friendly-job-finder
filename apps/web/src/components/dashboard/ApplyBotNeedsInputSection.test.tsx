import type {
  ApplicationResponse,
  ApplyBotPausedJobResponse,
  ApplyBotPausedQuestionResponse,
  ApplyBotPlanEntry,
  ApplyBotPlanRecord,
} from "@friendly-job-finder/shared";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

/**
 * `resetAllMocks` above also clears any implementation, so this default is
 * reapplied fresh before every test body runs; a test that sets its own
 * `mockAnswer.mockResolvedValue(...)` / `mockImplementation(...)` simply
 * overrides it (verified for every such test, ticket `24214d7`).
 *
 * It exists for tests whose only claim on `mockAnswer` is
 * `expect(mockAnswer).not.toHaveBeenCalled()` and that supply no value of
 * their own. On the green path the spy really is never called, so this is
 * dead setup there -- but a mutant that DOES make it reach the spy gets an
 * `.ok`-bearing object back instead of `undefined`, so the test fails on its
 * own assertion instead of an unhandled `TypeError` that drowns it out.
 * Measured on `023a276` and `24214d7`; see those tickets for the mutation
 * evidence.
 */
beforeEach(() => {
  mockAnswer.mockResolvedValue({ ok: true, data: { questions: [] } });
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
    // Ticket 439cdbb -- the DEFAULT is "an ordinary question", so every
    // pre-existing fixture in this file keeps describing exactly what it
    // described before, and only a test that opts in gets the notice.
    attestation: false,
    // Ticket 0974a0b -- same posture again: the DEFAULT is "no checkbox",
    // so every pre-existing fixture in this file keeps rendering exactly
    // what it rendered before this ticket, and only a test that opts in
    // (by overriding this to `true`) exercises the save-for-future
    // checkbox at all.
    offerSaveForFutureApplications: false,
    // Ticket 5911aec -- same posture: the default is "an ordinary short
    // field", so every pre-existing fixture keeps rendering a single-line
    // input until a test opts into a limit or a textarea.
    maxLength: null,
    multiline: false,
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
                      maxLength: null,
                      multiline: false,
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
                      maxLength: null,
                      multiline: false,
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
        { questionId: "q-1", answer: "five years", saveForFutureApplications: false },
      ]),
    );
    expect(await screen.findByDisplayValue("five years")).toBeInTheDocument();
  });

  /**
   * TICKET 5911aec. Before this ticket every `text`-shaped question
   * rendered a single-line `<input>`, whatever the employer's own control
   * actually was -- so a paragraph break typed into an essay box could
   * never reach the employer's form at all. This pins the OTHER half of
   * the acceptance criteria first: an ordinary short question must keep
   * rendering a single-line input, not become a textarea by default.
   */
  it("renders a single-line input for an ordinary question -- not a textarea by default", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    const field = await screen.findByTestId("applybot-question-job-1-q-1");
    expect(field.tagName).toBe("INPUT");
    expect(field).toHaveAttribute("type", "text");
  });

  it("renders a textarea for a multiline question, and a typed paragraph break survives to save", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ questions: [makeQuestion({ multiline: true })] })] },
    });
    mockAnswer.mockResolvedValue({ ok: true, data: { questions: [] } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    const field = await screen.findByTestId("applybot-question-job-1-q-1");
    expect(field.tagName).toBe("TEXTAREA");

    const typed = "First invented paragraph.\n\nSecond invented paragraph.";
    fireEvent.change(field, { target: { value: typed } });
    expect(field).toHaveValue(typed);

    fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));
    await waitFor(() =>
      expect(mockAnswer).toHaveBeenCalledWith("job-1", [
        { questionId: "q-1", answer: typed, saveForFutureApplications: false },
      ]),
    );
  });

  it("shows the character limit and a live count when the control has a maxLength, and shows neither when it does not", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ questions: [makeQuestion({ maxLength: 50 })] })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    const field = await screen.findByTestId("applybot-question-job-1-q-1");
    expect(await screen.findByTestId("applybot-question-job-1-q-1-char-count")).toHaveTextContent(
      "0 / 50 characters",
    );

    fireEvent.change(field, { target: { value: "twelve chars" } });
    expect(screen.getByTestId("applybot-question-job-1-q-1-char-count")).toHaveTextContent(
      "12 / 50 characters",
    );
  });

  it("shows no character count at all for a question with no maxLength -- the common case", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    await screen.findByTestId("applybot-question-job-1-q-1");
    expect(screen.queryByTestId("applybot-question-job-1-q-1-char-count")).not.toBeInTheDocument();
  });

  /**
   * Review fix, ticket 5911aec FINDING 2. Every browser truncates PASTED
   * content to fit a native `maxLength`, silently -- and an essay arrives
   * by paste. The old test above asserted `field` carried a native
   * `maxLength` attribute; that attribute is gone now, and this test
   * asserts the reason: a value past the limit is no longer cut short by
   * the DOM, it is just flagged. `fireEvent.change` with an over-length
   * value stands in for "paste", which is exactly the case a native
   * `maxLength` would otherwise have silently clipped before React ever
   * saw the full string.
   */
  it("does NOT truncate a value past maxLength -- the box has no native cap (review fix, FINDING 2)", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ questions: [makeQuestion({ maxLength: 10 })] })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    const field = await screen.findByTestId("applybot-question-job-1-q-1");
    // The attribute a native cap would truncate through is simply absent.
    expect(field).not.toHaveAttribute("maxLength");

    const pasted = "this is a pasted string much longer than the limit";
    fireEvent.change(field, { target: { value: pasted } });
    // Nothing was cut -- the full pasted string is what the box holds.
    expect(field).toHaveValue(pasted);
  });

  /**
   * Review fix, ticket 5911aec FINDING 3. Forcing the over-limit class
   * expression never to take its `text-destructive` branch left the
   * pre-fix suite fully green: nothing asserted it. Under FINDING 2's fix
   * this styling is the ONLY thing telling her an answer is too long, so
   * it is now load-bearing. Reached via `seedDrafts`: a prior answer
   * longer than a newly-present `maxLength` is set programmatically, the
   * same path the ticket's own review names.
   */
  it("flags the counter as over-limit (text-destructive) when a seeded prior answer exceeds maxLength (review fix, FINDING 3)", async () => {
    const overLong = "this prior answer is much longer than the new ten-character limit";
    mockList.mockResolvedValue({
      ok: true,
      data: {
        jobs: [
          makeJob({
            questions: [
              makeQuestion({
                maxLength: 10,
                answer: overLong,
                answeredAt: "2026-12-30T00:00:00.000Z",
              }),
            ],
          }),
        ],
      },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    const counter = await screen.findByTestId("applybot-question-job-1-q-1-char-count");
    expect(counter).toHaveTextContent(`${overLong.length} / 10 characters`);
    expect(counter).toHaveClass("text-destructive");
    expect(counter).not.toHaveClass("text-muted-foreground");
  });

  /**
   * Review fix, ticket 5911aec: the counter `<span>` used to sit INSIDE the
   * `<label>`, so the control's accessible name became
   * "<question text> 0 / 300 characters" and mutated on every keystroke.
   * Moved outside the label -- this asserts the accessible name is just
   * the question text and stays that way as the count changes.
   */
  it("keeps the control's accessible name as just the question text, not the character count (review fix)", async () => {
    mockList.mockResolvedValue({
      ok: true,
      data: { jobs: [makeJob({ questions: [makeQuestion({ maxLength: 50 })] })] },
    });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

    const field = await screen.findByTestId("applybot-question-job-1-q-1");
    const byLabel = screen.getByLabelText("How many years of Kubernetes experience do you have?", {
      exact: true,
    });
    expect(byLabel).toBe(field);

    fireEvent.change(field, { target: { value: "twelve chars" } });
    // Still findable by the unchanged label text after typing -- the
    // count never joined the accessible name to begin with.
    expect(
      screen.getByLabelText("How many years of Kubernetes experience do you have?", {
        exact: true,
      }),
    ).toBe(field);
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
    expect(mockAnswer).toHaveBeenCalledWith("job-1", [
      { questionId: "q-2", answer: "2 weeks", saveForFutureApplications: false },
    ]);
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

  /**
   * SUPERSEDED AS THE HEADLINE CLAIM BY TICKET 17f7bf2, and narrowed rather
   * than deleted.
   *
   * This was the ONLY test of pressing Resume with an answer in the form --
   * except that it has nothing typed at all, which is why it passed while
   * the component threw the user's selection away. "Resume was called with
   * the job id" was the whole assertion, and the component did exactly
   * that and nothing else. The answer-then-resume case it reads as covering
   * is in the "Resume carries the answers" block at the bottom of this file.
   *
   * WHAT IT STILL PINS, honestly stated: a press with an EMPTY form resumes
   * and writes nothing. That remains correct behaviour and is now a real
   * claim rather than an accident of the fixture -- `persistAnswers`
   * returns `nothing-to-store` and `handleResume` carries on, so a
   * structural pause, a file question or an untouched form still resumes in
   * one press without a pointless empty write. The `mockAnswer` assertion
   * below is the half that was missing: without it, a save-and-resume that
   * fired a zero-answer request would pass this test.
   */
  it("resumes a job with nothing typed, writing no answers, and removes it from the list", async () => {
    mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
    mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
    render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

    fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
    fireEvent.click(await screen.findByTestId("applybot-resume-job-1"));

    await waitFor(() => expect(mockResume).toHaveBeenCalledWith("job-1"));
    expect(mockAnswer).not.toHaveBeenCalled();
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
      //
      // TICKET 17f7bf2 CHANGED HOW THE RACE IS SET UP, not whether it
      // exists. Resume now makes an answers call of its OWN before it
      // resumes, so the two presses put TWO saves in flight and each needs
      // its own resolver -- resolving "the save" once would block Resume on
      // the very promise meant to arrive late. The hazard is untouched and
      // still exactly `0513370`'s: the save she started BY HAND comes back
      // with a 500 after the resume has already removed the card, and
      // writes an error line for a jobId no longer in the list. Resume can
      // no longer overtake its own save; it never could overtake hers.
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      const saveResolvers: ((
        result: Awaited<ReturnType<typeof answerApplyBotJobQuestions>>,
      ) => void)[] = [];
      mockAnswer.mockImplementation(
        () =>
          new Promise((resolve) => {
            saveResolvers.push(resolve);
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

      // Her hand-pressed save [0] and Resume's own save [1], both waiting.
      await waitFor(() => expect(saveResolvers).toHaveLength(2));

      // Resume's save lands and succeeds, so the resume goes through and
      // the card comes off -- while [0] is still out there.
      await act(async () => {
        saveResolvers[1]({
          ok: true,
          data: { questions: [makeQuestion({ answer: "Three years" })] },
        });
      });
      await waitFor(() =>
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
      );

      // Only NOW does the hand-pressed save fail, for a job that is no
      // longer on screen. This is the write that must not survive.
      await act(async () => {
        saveResolvers[0]({ ok: false, status: 500 });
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
      //
      // WEAKER THAN IT READS (noted by 17f7bf2's review, pre-existing --
      // not introduced by this ticket). The stale write this test guards
      // against is `setSaving((prev) => ({ ...prev, [jobId]: false }))`
      // (persistAnswers' own post-await line),
      // so the arrival clear being mutated away still leaves the stale
      // entry at `false`, never `true` -- `.not.toBeDisabled()` cannot tell
      // "cleared correctly" from "never would have been true anyway". A
      // mutant dropping the `saving` arrival-clear (c348eaa's `setSaving
      // ((prev) => withoutJobIds(prev, arrived));`) survives this
      // assertion on both this branch and on `main`. Left as-is: the
      // fix belongs to whichever ticket next touches that clear, not this
      // one.
      expect(screen.getByTestId("applybot-save-answers-job-1")).not.toBeDisabled();
      // "Save for later" since ticket 17f7bf2 -- see the button's own
      // comment. What this line is really checking is that it is not stuck
      // on "Saving…" from a flag written after the removal.
      expect(screen.getByTestId("applybot-save-answers-job-1")).toHaveTextContent("Save for later");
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
   * TICKET `ca53c77` (2026-12-31): the per-job "I'm here, go ahead"
   * clearance that `ab799e1` rendered on this card IS GONE, and this block
   * is what stands where its three integration tests stood.
   *
   * It is a tripwire, deliberately: a deletion that nothing pins is a
   * deletion the next edit to this file can silently undo, and this one was
   * not a tidy-up. Nicole pressed the real control on her own paused jobs
   * and removed it on the reasoning that *"resume is the presence signal"*
   * -- and in the same decision a `submit_on_behalf` job stopped being
   * blocked by `userPresence` at all, so what used to sit here in front of
   * Resume now sits in front of a real submission to a real employer. She
   * declined a warning there by name. A re-added clearance control is
   * therefore a product reversal, not a UI change, and it should fail a
   * test rather than pass a review.
   */
  describe("the per-job presence control is gone (ticket ca53c77)", () => {
    it("renders no clearance control or 'I'm here' copy on a paused job, collapsed or expanded", async () => {
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      // Collapsed: ab799e1 rendered it here, independent of the toggle.
      await screen.findByTestId("applybot-paused-job-job-1");
      expect(screen.queryByTestId("applybot-presence-control-job-1")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-presence-button-job-1")).not.toBeInTheDocument();
      expect(screen.queryByText(/I'm here/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/go ahead/i)).not.toBeInTheDocument();

      // Expanded: and not hidden behind Review either.
      fireEvent.click(screen.getByTestId("applybot-paused-job-toggle-job-1"));
      await screen.findByTestId("applybot-resume-job-1");
      expect(screen.queryByTestId("applybot-presence-control-job-1")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-presence-button-job-1")).not.toBeInTheDocument();
      expect(screen.queryByText(/I'm here/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/before ApplyBot may submit/i)).not.toBeInTheDocument();
    });

    /**
     * THE OTHER HALF OF THE SAME DECISION, pinned here because this is the
     * card it would land on: she declined any warning, confirmation or
     * first-run gate in front of a submission, on the argument that the
     * consent moment already happened at the submission-mode choice --
     * *"They get the luxury of deciding before ApplyBot's even in the
     * picture. It's the first question we ask them."* So Resume is a
     * one-press action with nothing in front of it, and the press reaches
     * the real API call directly.
     */
    it("Resume is still one press with no confirmation step in front of it", async () => {
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      await act(async () => {
        fireEvent.click(await screen.findByTestId("applybot-resume-job-1"));
      });

      // One press, one call -- no intermediate "are you sure" to clear.
      expect(mockResume).toHaveBeenCalledTimes(1);
      expect(mockResume).toHaveBeenCalledWith("job-1");
    });
  });
  /**
   * TICKET 6dbe783's block, REWRITTEN BY TICKET 988c9c9 rather than deleted,
   * because two of its pins are now inverted and saying so is the point.
   *
   * 6dbe783 named a third pause category -- *answerable but not yet
   * actionable* -- and withheld Resume on the resume-choice pause, because
   * nothing read the answer back and a press bought a second identical
   * question and another $0.22-$0.24 field-mapping call. 988c9c9 landed the
   * reader, so the category has nothing left to be true of: the server field
   * `notYetActionable` and the predicate behind it are DELETED, not made
   * always-false (a predicate named `isNotYetActionableQuestion` returning
   * `false` is the label-vs-behaviour trap this project's rule 1 names).
   *
   * SUPERSEDED HERE, by name: "disables the Resume button on a
   * not-yet-actionable pause", "PRESSING RESUME CANNOT SPEND: a press reaches
   * the resume API zero times", "says why Resume is unavailable", and "swaps
   * the emphasis". Their inverse is now pinned instead -- a resume-choice
   * pause renders Resume ENABLED and primary, and one press reaches the
   * resume API exactly once.
   *
   * THE FIXTURE IS INVENTED, deliberately and under the ticket's own
   * instruction: the live cards carry real form text from real postings.
   * The one string that is NOT invented is the resume-choice question
   * itself -- that sentence is ApplyBot's own, written by apps/api's
   * `askWith` from `RESUME_CHOICE_QUESTION_TEXT`. Here it is only
   * decoration: this component has never read the text and now reads nothing
   * about the category at all.
   */
  describe("the resume-choice pause, now that its answer is consumed (tickets 6dbe783, 988c9c9)", () => {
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
        ...overrides,
      });
    }

    /**
     * THE INVERSE REGRESSION TEST, and the one 988c9c9's review required by
     * name: a resume-choice pause now renders Resume ENABLED, and a press
     * reaches the resume API EXACTLY ONCE.
     *
     * It is the mirror of 6dbe783's "PRESSING RESUME CANNOT SPEND: a press
     * reaches the resume API zero times", which asserted the opposite of
     * this against the same fixture. The flow is Nicole's own and in her
     * order: expand the card, choose a resume, press Resume. What a press
     * buys has changed -- `chooseResume` reads the stored answer back
     * (apps/api test/applybot-answered-resume.test.ts proves the whole loop
     * end to end), so the next run gets PAST the question instead of
     * re-asking it byte-identically.
     *
     * `toHaveBeenCalledTimes(1)` rather than `toHaveBeenCalled()`, for the
     * same reason the test it replaces counted to zero: the money is a
     * count, and "once" is the claim.
     */
    it("ENABLES Resume on a resume-choice pause, and one press reaches the resume API exactly once", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      // TICKET 17f7bf2: Resume stores the answers before it resumes, so this
      // flow now goes through the answers API too and the mock has to answer
      // it. The claim this test was written for -- one press, resume called
      // exactly once -- is untouched below; the money is still a count.
      mockAnswer.mockResolvedValue({
        ok: true,
        data: { questions: [resumeChoiceQuestion({ answer: "resume-b" })] },
      });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId("applybot-question-job-1-q-resume-choice-choice");
      const radios = choice.querySelectorAll("input[type=radio]");
      expect(radios).toHaveLength(2);
      fireEvent.click(radios[1]);
      expect((radios[1] as HTMLInputElement).checked).toBe(true);

      const resume = screen.getByTestId("applybot-resume-job-1");
      expect(resume).not.toBeDisabled();
      fireEvent.click(resume);

      await waitFor(() => expect(mockResume).toHaveBeenCalledTimes(1));
      expect(mockResume).toHaveBeenCalledWith("job-1");
      // ...and the chosen resume went WITH it, which is what makes the one
      // press worth spending: `chooseResume` has a row to read.
      expect(mockAnswer).toHaveBeenCalledWith("job-1", [
        { questionId: "q-resume-choice", answer: "resume-b", saveForFutureApplications: false },
      ]);
    });

    /**
     * The affordance half, separated from the call-count test above for the
     * reason 6dbe783 found by mutation and recorded: when both claims sat in
     * one test, a mutant failed at the styling assertion and the click -- the
     * criterion the ticket actually names -- was never exercised.
     *
     * The emphasis is back to the shipped arrangement: Resume primary, Save
     * answers outlined. `bg-primary` belongs to exactly one variant in
     * button.tsx, which is the only place the emphasis is expressed, so it is
     * the only place it can be asserted. And the "why Resume is unavailable"
     * paragraph is GONE, not emptied -- it said "ApplyBot can't act on this
     * answer yet" about the one answer ApplyBot now acts on.
     */
    it("puts the emphasis back on Resume and drops the can't-act-yet paragraph", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [resumeChoiceQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const resume = await screen.findByTestId("applybot-resume-job-1");
      const save = screen.getByTestId("applybot-save-answers-job-1");

      expect(resume.className).toContain("bg-primary");
      expect(save.className).not.toContain("bg-primary");
      expect(save).not.toBeDisabled();
      expect(screen.queryByTestId("applybot-resume-unavailable-job-1")).not.toBeInTheDocument();
      expect(screen.queryByText(/can't act on this answer yet/i)).not.toBeInTheDocument();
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
      const choice = await screen.findByTestId("applybot-question-job-1-q-resume-choice-choice");
      fireEvent.click(choice.querySelectorAll("input[type=radio]")[1]);
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-resume-choice", answer: "resume-b", saveForFutureApplications: false },
        ]),
      );
      expect(mockResume).toHaveBeenCalledTimes(0);
    });

    /**
     * An EMPLOYER field pause, unchanged across both tickets: Resume primary,
     * enabled, one press resumes once, no "why not" sentence. 6dbe783 kept
     * this as its proof that the new gate was scoped to one question rather
     * than blunt; it stays because the gate's deletion has to be shown not to
     * have disturbed the pauses it never applied to either.
     */
    it("leaves an employer field pause exactly as it was -- Resume primary, enabled, and one press resumes once", async () => {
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
      expect(screen.queryByTestId("applybot-resume-unavailable-job-1")).not.toBeInTheDocument();

      fireEvent.click(resume);

      await waitFor(() => expect(mockResume).toHaveBeenCalledTimes(1));
      expect(mockResume).toHaveBeenCalledWith("job-1");
    });

    /**
     * A STRUCTURAL pause, pinned unchanged through both tickets. `c378554` is
     * the live argument about what a structural pause should offer; neither
     * 6dbe783 (which did not sweep it into the new category) nor 988c9c9
     * (which deleted that category) decides it.
     */
    it("does not withhold Resume on a structural pause -- that is still c378554's decision", async () => {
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
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      expect(await screen.findByTestId("applybot-resume-job-1")).not.toBeDisabled();
      expect(screen.queryByTestId("applybot-resume-unavailable-job-1")).not.toBeInTheDocument();
      // And the exit the structural pause does have is untouched.
      expect(screen.getByTestId("applybot-abandon-job-1")).toBeInTheDocument();
    });

    /**
     * `End this application` is still on the card. 6dbe783 pinned this
     * because withholding Resume would otherwise have left the pause with no
     * way out at all (`5774682`'s dead end); with Resume restored it is no
     * longer load-bearing for that reason, but a destructive exit vanishing
     * from a card is exactly the `c378554` complaint's other direction, so
     * the assertion stays.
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
     * ONE question.
     *
     * SUPERSEDED BY TICKET 988c9c9: this asserted "keeping the earliest
     * row". 6dbe783 chose the earliest so the draft key would not move when a
     * later pause appended a duplicate, which was coherent while nothing read
     * an answer back. The server's reader takes the LAST answered row and
     * resolves it against the options AS THEY ARE NOW, so earliest-wins
     * display is a loop (see the next test, which measures it). Latest-wins.
     */
    it("collapses a repeated ask to one question, keeping the LATEST row", async () => {
      const first = resumeChoiceQuestion({ id: "q-first", ordinal: 1 });
      const second = resumeChoiceQuestion({ id: "q-second", ordinal: 2 });
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [first, second] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      expect(
        await screen.findByTestId("applybot-question-job-1-q-second-choice"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("applybot-question-job-1-q-first-choice"),
      ).not.toBeInTheDocument();
      // One rendering of the sentence, not two.
      expect(
        screen.getAllByText("Which resume should ApplyBot send with this application?"),
      ).toHaveLength(1);
    });

    /**
     * THE LOOP, PINNED. This test LAPS under the earliest-wins rule and
     * terminates under latest-wins, which is the whole reason the rule
     * changed -- and it is pinned here rather than argued, because the two
     * rules disagreeing is invisible in either half's own diff.
     *
     * The reachable sequence, from 988c9c9's `fable` review:
     *
     *   she answers `tailored:t1` -> she re-tailors, so t2 supersedes t1 ->
     *   she presses Resume -> the worker re-plans, finds the answer names a
     *   superseded attempt, and appends row 2 with FRESH options (t2) ->
     *   earliest-wins shows row 1, whose only tailored value is the dead
     *   `tailored:t1` -> whatever she picks, Save writes row 1 -> the reader
     *   finds row 1 stale -> re-ask. $0.22-$0.24 a lap, and the only exit is
     *   abandoning the tailored option -- i.e. the loop traps exactly the
     *   choice Nicole said she wants (`a98738f` option 4).
     *
     * WHAT THIS ASSERTS, and why each half is needed: the card offers
     * `tailored:t2` (so there is a live option to choose at all -- under
     * earliest-wins `tailored:t2` is nowhere on screen and this fails), and
     * Save writes it against the LATEST row's id (so the server's reader,
     * which consults that row, sees a fresh answer -- under earliest-wins the
     * write lands on `q-stale` and the next lap starts).
     */
    it("a superseded tailored answer does not lap: the card offers the FRESH option and Save writes the row the server reads", async () => {
      // The two tailored labels are deliberately distinguishable. Production
      // renders both as 'Tailored for this job, from "X" (projected match N)'
      // and a re-tailor really can move that N, so differing labels is a real
      // shape -- and it is the only way to SEE which option list is on screen
      // from the DOM: the radio inputs carry `name`/`checked` but no `value`
      // attribute, so the option values are not readable off them.
      const staleOptions = [
        { value: "tailored:t1", label: "Tailored for this job (projected match 61)" },
        { value: "resume-a", label: "Resume A" },
      ];
      const freshOptions = [
        { value: "tailored:t2", label: "Tailored for this job (projected match 74)" },
        { value: "resume-a", label: "Resume A" },
      ];
      const stale = resumeChoiceQuestion({
        id: "q-stale",
        ordinal: 1,
        options: staleOptions,
        answer: "tailored:t1",
        answeredAt: "2026-12-30T00:00:00.000Z",
      });
      const fresh = resumeChoiceQuestion({ id: "q-fresh", ordinal: 2, options: freshOptions });
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [stale, fresh] })] },
      });
      mockAnswer.mockResolvedValue({ ok: true, data: { questions: [stale, fresh] } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      // The row on screen is the fresh one, and `tailored:t2` -- the only
      // tailored attempt that still exists -- is choosable.
      const choice = await screen.findByTestId("applybot-question-job-1-q-fresh-choice");
      expect(choice.querySelectorAll("input[type=radio]")).toHaveLength(2);
      expect(choice).toHaveTextContent("projected match 74");
      expect(choice).not.toHaveTextContent("projected match 61");
      expect(
        screen.queryByTestId("applybot-question-job-1-q-stale-choice"),
      ).not.toBeInTheDocument();
      // The dead attempt is nowhere on the card -- under earliest-wins it is
      // the ONLY tailored option on screen, which is the first half of the lap.
      expect(screen.queryByText(/projected match 61/)).not.toBeInTheDocument();

      fireEvent.click(choice.querySelectorAll("input[type=radio]")[0]);
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      // ONE write, to the LATEST row, naming the live attempt. The stale
      // row's id must not appear: a write to `q-stale` is the lap.
      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-fresh", answer: "tailored:t2", saveForFutureApplications: false },
        ]),
      );
      expect(mockAnswer).toHaveBeenCalledTimes(1);
    });

    /**
     * THE SEEDED DRAFT ITSELF, PINNED (ticket 17f7bf2's review) -- not just
     * the render. Checkbox/radio `checked` state is driven by membership in
     * the row's OWN options, so a stale value absent from those options
     * never shows as checked whether or not `seedDrafts` filters it --
     * asserting on the render alone cannot tell the guard apart from no
     * guard at all. What differs is the DRAFT itself: without the guard,
     * `seedDrafts` still carries `tailored:t1` into `drafts["q-fresh"]`
     * verbatim, invisible on screen, and a press of the primary button with
     * NOTHING touched sends it. With the guard, that value is not among
     * `q-fresh`'s options, so there is no draft to send at all -- pressing
     * Resume with nothing re-selected costs the same empty-form re-ask as
     * any other untouched card, not a confident, silent write of a value she
     * never saw selected (same $0.22-ish re-ask either way; the defect was
     * that it ALSO claimed success on a write that never reflected her
     * choice).
     */
    it("drops a stale option absent from the fresh row rather than silently writing it, and nothing is shown pre-selected", async () => {
      const staleOptions = [
        { value: "tailored:t1", label: "Tailored for this job (projected match 61)" },
        { value: "resume-a", label: "Resume A" },
      ];
      const freshOptions = [
        { value: "tailored:t2", label: "Tailored for this job (projected match 74)" },
        { value: "resume-a", label: "Resume A" },
      ];
      const stale = resumeChoiceQuestion({
        id: "q-stale",
        ordinal: 1,
        options: staleOptions,
        answer: "tailored:t1",
        answeredAt: "2026-12-30T00:00:00.000Z",
      });
      const fresh = resumeChoiceQuestion({ id: "q-fresh", ordinal: 2, options: freshOptions });
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [stale, fresh] })] },
      });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId("applybot-question-job-1-q-fresh-choice");
      const radios = choice.querySelectorAll("input[type=radio]");
      expect(radios).toHaveLength(2);
      // Nothing pre-selected from the dead attempt.
      expect((radios[0] as HTMLInputElement).checked).toBe(false);
      expect((radios[1] as HTMLInputElement).checked).toBe(false);

      // She presses Resume without touching the control at all -- exactly
      // the reviewer's reproduction. If the stale value were still in the
      // draft, this is the press that would silently send it.
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      await waitFor(() => expect(mockResume).toHaveBeenCalledWith("job-1"));
      expect(mockAnswer).not.toHaveBeenCalled();
    });

    /**
     * THE SAME GUARD ON A MULTI-SELECT, where the right behaviour is
     * different on purpose: keep the members still offered rather than drop
     * the whole answer because ONE member went stale. A re-tailor
     * invalidating `tailored:t1` out of a two-resume selection should not
     * also un-check `resume-a`, which is still perfectly valid -- and
     * pressing Save with nothing touched must write exactly that surviving
     * member, never the dropped one.
     */
    it("on a multi-select, keeps the members still offered and drops only the stale one from the write", async () => {
      const staleOptions = [
        { value: "tailored:t1", label: "Tailored for this job (projected match 61)" },
        { value: "resume-a", label: "Resume A" },
        { value: "resume-b", label: "Resume B" },
      ];
      const freshOptions = [
        { value: "tailored:t2", label: "Tailored for this job (projected match 74)" },
        { value: "resume-a", label: "Resume A" },
        { value: "resume-b", label: "Resume B" },
      ];
      const stale = resumeChoiceQuestion({
        id: "q-stale",
        ordinal: 1,
        controlKind: "multi_choice",
        options: staleOptions,
        answer: ["tailored:t1", "resume-a"],
        answeredAt: "2026-12-30T00:00:00.000Z",
      });
      const fresh = resumeChoiceQuestion({
        id: "q-fresh",
        ordinal: 2,
        controlKind: "multi_choice",
        options: freshOptions,
      });
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [stale, fresh] })] },
      });
      mockAnswer.mockResolvedValue({
        ok: true,
        data: { questions: [stale, { ...fresh, answer: ["resume-a"] }] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const boxes = (
        await screen.findByTestId("applybot-question-job-1-q-fresh-choice")
      ).querySelectorAll("input[type=checkbox]");
      expect(boxes).toHaveLength(3);
      // `tailored:t1` is gone -- not among the fresh options -- but
      // `resume-a`, still offered, survives the carry-over unchecked-stale.
      expect((boxes[0] as HTMLInputElement).checked).toBe(false); // tailored:t2
      expect((boxes[1] as HTMLInputElement).checked).toBe(true); // resume-a
      expect((boxes[2] as HTMLInputElement).checked).toBe(false); // resume-b

      // Press Save without touching any checkbox -- the write must carry
      // only the surviving member, not the one the fresh row no longer
      // offers.
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));
      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-fresh", answer: ["resume-a"], saveForFutureApplications: false },
        ]),
      );
      expect(mockAnswer).toHaveBeenCalledTimes(1);
    });

    /**
     * ...and does not collapse two questions that merely sit on the same
     * card. A dedupe keyed on something coarser (the job, the control kind)
     * passes the test above and fails this one.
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
  /**
   * TICKET 17f7bf2: RESUME CARRIES THE ANSWERS.
   *
   * The defect this block exists for: `handleResume` called
   * `resumeApplyBotJob(jobId)` and nothing else, while the answers API had
   * its own separate button. Select an option, press Resume -- the primary
   * action, the one that reads as "I've looked at this, here's my answer,
   * carry on" -- and the selection died in React state. Nicole's live
   * database showed zero stored answers across five question rows and one
   * job carrying three identical copies of the same question, which is what
   * that costs: every lap re-asks and re-charges.
   *
   * THE ORDER IS THE WHOLE POINT, not an implementation detail. Saving
   * AFTER the resume, or resuming regardless of whether the save succeeded,
   * stores the answer and still re-asks -- and now the UI claims success
   * while it happens. So: the answers call must land first, and a failed
   * save must stop the resume dead. Two of the tests below pin exactly that,
   * because a save-and-resume that ignores the save's outcome passes the
   * headline test above them.
   *
   * WHY ONE BUTTON RATHER THAN DISABLING RESUME UNTIL SAVED -- the choice
   * the ticket deliberately left open. Nicole's model is that Resume is the
   * single gesture ("I think resume is the presence signal, and we should
   * have it queue and run again when somebody hits resume"). A Resume that
   * sits disabled until you press something else is a second step wearing a
   * guard's clothes, and it is the shape 988c9c9 just finished deleting.
   * The second button survives as what it now actually is -- bank an answer
   * WITHOUT spending a run on it -- and says so on its face; see its own
   * comment in the component.
   */
  describe("Resume carries the answers (ticket 17f7bf2)", () => {
    /** An invented picker, in the shape the resume-choice pause produces. */
    function pickerQuestion(
      overrides: Partial<ApplyBotPausedQuestionResponse> = {},
    ): ApplyBotPausedQuestionResponse {
      return makeQuestion({
        id: "q-picker",
        questionText: "Which invented resume should ApplyBot send?",
        controlKind: "choice",
        options: [
          { value: "option-one", label: "The first invented option" },
          { value: "option-two", label: "The second invented option" },
        ],
        ...overrides,
      });
    }

    /**
     * THE REPRODUCTION, and the deliverable this ticket names: on today's
     * `main` this fails at the very first assertion, because
     * `answerApplyBotJobQuestions` is never called at all.
     */
    it("persists the selected option when Resume is pressed, and persists it BEFORE resuming", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [pickerQuestion()] })] },
      });
      // A DEFERRED promise, not mockResolvedValue, and deliberately so.
      // `invocationCallOrder` (the old form of this assertion) only proves
      // the save was CALLED first -- `persistAnswers` runs synchronously up
      // to its first `await`, so `answerApplyBotJobQuestions` is invoked
      // before `resumeApplyBotJob` even if handleResume's `await` on
      // `persistAnswers` were dropped entirely. Holding the save open and
      // asserting Resume has not been called while it is still pending
      // proves the thing the comment below claims: the answer reaches the
      // server BEFORE the worker is told to carry on, not merely that the
      // call was issued first.
      let resolveAnswer: (result: Awaited<ReturnType<typeof answerApplyBotJobQuestions>>) => void;
      const answerPromise = new Promise<Awaited<ReturnType<typeof answerApplyBotJobQuestions>>>(
        (resolve) => {
          resolveAnswer = resolve;
        },
      );
      mockAnswer.mockReturnValue(answerPromise);
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId("applybot-question-job-1-q-picker-choice");
      const radios = choice.querySelectorAll("input[type=radio]");
      expect(radios).toHaveLength(2);
      fireEvent.click(radios[1]);
      expect((radios[1] as HTMLInputElement).checked).toBe(true);

      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-picker", answer: "option-two", saveForFutureApplications: false },
        ]),
      );
      // The save is in flight and not yet resolved -- Resume must not have
      // been told to carry on yet.
      expect(mockResume).not.toHaveBeenCalled();

      await act(async () => {
        resolveAnswer({
          ok: true,
          data: { questions: [pickerQuestion({ answer: "option-two" })] },
        });
        // Let the resolved promise's continuation (handleResume's own code
        // after its `await persistAnswers(jobId)`) run before we assert on
        // it.
        await Promise.resolve();
      });

      // The answer reaches the server BEFORE the worker is told to carry on.
      // Reversed, the worker re-reads the row it is about to be re-asked
      // about and the lap starts again -- see this block's own comment.
      await waitFor(() => expect(mockResume).toHaveBeenCalledWith("job-1"));
      expect(mockAnswer).toHaveBeenCalledTimes(1);
      expect(mockResume).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
      );
    });

    /** The same for a typed field, which is the other control she will hit. */
    it("persists a typed answer when Resume is pressed", async () => {
      mockList.mockResolvedValue({ ok: true, data: { jobs: [makeJob()] } });
      mockAnswer.mockResolvedValue({
        ok: true,
        data: { questions: [makeQuestion({ answer: "Four invented years" })] },
      });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      fireEvent.change(await screen.findByTestId("applybot-question-job-1-q-1"), {
        target: { value: "Four invented years" },
      });
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-1", answer: "Four invented years", saveForFutureApplications: false },
        ]),
      );
      await waitFor(() => expect(mockResume).toHaveBeenCalledTimes(1));
    });

    /**
     * THE ORDERING CONSTRAINT, as a test. A save-then-resume that ignores
     * the save's outcome passes the headline test above and reintroduces
     * the exact failure this ticket was blocked on: the answer does not
     * store, the worker runs anyway, it re-asks, it charges, and the card
     * disappears as though it had all worked.
     */
    it("does NOT resume when the save fails -- a confident false success is worse than the bug", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [pickerQuestion()] })] },
      });
      mockAnswer.mockResolvedValue({ ok: false, status: 500 });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId("applybot-question-job-1-q-picker-choice");
      fireEvent.click(choice.querySelectorAll("input[type=radio]")[1]);
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      expect(await screen.findByTestId("applybot-action-error-job-1")).toBeInTheDocument();
      expect(mockResume).toHaveBeenCalledTimes(0);
      // Still on screen, with her selection still selected, so she can retry
      // rather than lose it a second time.
      expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
      const after = screen
        .getByTestId("applybot-question-job-1-q-picker-choice")
        .querySelectorAll("input[type=radio]");
      expect((after[1] as HTMLInputElement).checked).toBe(true);
      // And Resume is pressable again, not stuck mid-flight.
      expect(screen.getByTestId("applybot-resume-job-1")).not.toBeDisabled();
    });

    /**
     * A 404 on the save means the job moved on in another tab (b26ada9), so
     * there is nothing to resume either. Drop the card, exactly as the save
     * path already did -- and do not go on to resume a job that is not there.
     */
    it("does NOT resume when the save 404s -- the job already moved on", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [pickerQuestion()] })] },
      });
      mockAnswer.mockResolvedValue({ ok: false, status: 404 });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId("applybot-question-job-1-q-picker-choice");
      fireEvent.click(choice.querySelectorAll("input[type=radio]")[1]);
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      await waitFor(() =>
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
      );
      expect(mockResume).toHaveBeenCalledTimes(0);
      expect(screen.queryByTestId("applybot-action-error-job-1")).not.toBeInTheDocument();
    });

    /**
     * Pressing the second button must still NOT queue anything -- that is
     * the whole reason it survives. If saving and resuming were collapsed
     * into one handler behind both buttons, this is what would catch it.
     */
    it("the save-only button still saves without resuming", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [pickerQuestion()] })] },
      });
      mockAnswer.mockResolvedValue({
        ok: true,
        data: { questions: [pickerQuestion({ answer: "option-one" })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId("applybot-question-job-1-q-picker-choice");
      fireEvent.click(choice.querySelectorAll("input[type=radio]")[0]);
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-picker", answer: "option-one", saveForFutureApplications: false },
        ]),
      );
      expect(mockResume).toHaveBeenCalledTimes(0);
      // The card stays, because nothing has been queued and there is still
      // something here to act on.
      expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
    });

    /**
     * NICOLE'S SECOND REPORT, same breath as the first: *"as I go back into
     * the application, it still didn't save. I would expect that whatever
     * that thing is, the picker button or whatever the fuck, would still be
     * selected."*
     *
     * This is the confirmation that the save above worked, and without it
     * she cannot tell "saved" from "not saved" -- which is exactly the
     * confusion that produced this ticket. A fresh mount is the reload:
     * `seedDrafts` reads `question.answer` off the server's list and the
     * control reads the draft, so a stored answer arrives pre-selected.
     *
     * MEASURED, NOT ASSUMED: this one PASSES on today's `main`. The
     * machinery landed with 988c9c9's `seedDrafts` rework and nothing ever
     * pinned it for a PICKER -- only for a text box (see "reseeds a
     * returning job's draft..." above). So this is a regression pin on
     * behaviour that already works, and the reason Nicole saw nothing
     * selected was simply that there was never an answer to seed from.
     */
    it("shows a stored answer as the selected option when the card is reopened", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [pickerQuestion({ answer: "option-two" })] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const radios = (
        await screen.findByTestId("applybot-question-job-1-q-picker-choice")
      ).querySelectorAll("input[type=radio]");
      expect((radios[0] as HTMLInputElement).checked).toBe(false);
      expect((radios[1] as HTMLInputElement).checked).toBe(true);
    });

    /** The same for a multi-select, whose stored answer is a list. */
    it("shows every stored answer as checked on a multi-select", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                pickerQuestion({
                  controlKind: "multi_choice",
                  options: [
                    { value: "invented-a", label: "Invented A" },
                    { value: "invented-b", label: "Invented B" },
                    { value: "invented-c", label: "Invented C" },
                  ],
                  answer: ["invented-a", "invented-c"],
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const boxes = (
        await screen.findByTestId("applybot-question-job-1-q-picker-choice")
      ).querySelectorAll("input[type=checkbox]");
      expect(boxes).toHaveLength(3);
      expect((boxes[0] as HTMLInputElement).checked).toBe(true);
      expect((boxes[1] as HTMLInputElement).checked).toBe(false);
      expect((boxes[2] as HTMLInputElement).checked).toBe(true);
    });

    /**
     * END TO END THROUGH THE COMPONENT, which is the sequence Nicole
     * actually performed: choose, Resume, and then come back to the job
     * later and find the choice still showing. Nothing here is a reload --
     * the job leaves on the resume and returns on a refetch, which is the
     * path that clears per-job state and reseeds from the server.
     */
    it("a job that comes back after an answered Resume shows the answer it was given", async () => {
      mockList
        .mockResolvedValueOnce({
          ok: true,
          data: { jobs: [makeJob({ questions: [pickerQuestion()] })] },
        })
        .mockResolvedValueOnce({
          ok: true,
          data: { jobs: [makeJob({ questions: [pickerQuestion({ answer: "option-two" })] })] },
        });
      mockAnswer.mockResolvedValue({
        ok: true,
        data: { questions: [pickerQuestion({ answer: "option-two" })] },
      });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });

      const { rerender } = render(
        <ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={0} />,
      );

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const choice = await screen.findByTestId("applybot-question-job-1-q-picker-choice");
      fireEvent.click(choice.querySelectorAll("input[type=radio]")[1]);
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      await waitFor(() =>
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
      );

      // The answer really was written on the way out -- without this the
      // test passes on a component that never saved, because the second
      // list response is a fixture rather than a consequence.
      expect(mockAnswer).toHaveBeenCalledWith("job-1", [
        { questionId: "q-picker", answer: "option-two", saveForFutureApplications: false },
      ]);

      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={1} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const again = (
        await screen.findByTestId("applybot-question-job-1-q-picker-choice")
      ).querySelectorAll("input[type=radio]");
      expect((again[1] as HTMLInputElement).checked).toBe(true);
    });
  });

  /**
   * TICKET 439cdbb -- the attestation ApplyBot can never tick.
   *
   * THE FIXTURE IS THE POINT OF THESE TESTS, so it is worth saying what it
   * is: `controlKind: "choice"` with `options: null` is EXACTLY the shape
   * that renders as a Yes/No everywhere else in this file (see "renders an
   * ordinary yes/no field question with Yes/No buttons"). The only thing
   * separating the two is `attestation`, which is what makes these tests
   * redden when `questionDraftFor`'s kind reverts rather than merely
   * asserting that a notice can be rendered at all.
   */
  describe("an attestation ask (ticket 439cdbb)", () => {
    const ATTESTATION_LABEL = "I certify that the information provided is accurate and complete.";

    function attestationQuestion(
      overrides: Partial<ApplyBotPausedQuestionResponse> = {},
    ): ApplyBotPausedQuestionResponse {
      return makeQuestion({
        id: "q-attest",
        questionText: ATTESTATION_LABEL,
        controlKind: "choice",
        options: null,
        attestation: true,
        ...overrides,
      });
    }

    function yearsQuestion(
      overrides: Partial<ApplyBotPausedQuestionResponse> = {},
    ): ApplyBotPausedQuestionResponse {
      return makeQuestion({
        id: "q-years",
        questionText: "How many years of Postgres experience do you have?",
        controlKind: "text",
        ...overrides,
      });
    }

    it("renders as a notice carrying the employer's own wording, not as an answerable yes/no", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [attestationQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const notice = await screen.findByTestId("applybot-question-job-1-q-attest-attestation");
      // VERBATIM, still: the user has to recognise which box is theirs.
      expect(notice).toHaveTextContent(ATTESTATION_LABEL);
      expect(notice).toHaveTextContent("This one is yours to tick, on the employer's own form.");
      // SETTLED, not hedged (ticket `a4fd1a7`, decided 2026-12-31): "will
      // never", not "doesn't" -- the never-attest rule is no longer an
      // open question, so the copy states the settled position rather than
      // describing only the current build. Matches the preferences page's
      // own pinned wording ("It will never tick 'I have read and agree'").
      expect(notice).toHaveTextContent(
        "ApplyBot will never tick a box that certifies something on your behalf",
      );

      // And NOT as any of the answerable renderings. The yes/no pair is the
      // one this fixture would otherwise have produced.
      expect(
        screen.queryByTestId("applybot-question-job-1-q-attest-boolean"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("applybot-question-job-1-q-attest-boolean-yes"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("applybot-question-job-1-q-attest-boolean-no"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("applybot-question-job-1-q-attest-choice"),
      ).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-question-job-1-q-attest")).not.toBeInTheDocument();
      // Not the OTHER notice either -- a structural pause says "this is
      // about how the application itself is built", which is false of a
      // real control with a real label.
      expect(
        screen.queryByTestId("applybot-question-job-1-q-attest-structural"),
      ).not.toBeInTheDocument();
    });

    it("disables Resume, says why, and attaches the reason to the button", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [attestationQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const resume = await screen.findByTestId("applybot-resume-job-1");
      expect(resume).toBeDisabled();

      // SHOWN, not hidden (bfd1536's precedent: the disabled control
      // carries its own reason rather than a pill carrying it elsewhere).
      const reason = screen.getByTestId("applybot-resume-blocked-job-1");
      expect(reason).toHaveTextContent("resuming would only ask you the same thing again");
      expect(reason).toHaveTextContent("Open the application and finish it yourself.");
      expect(resume.getAttribute("aria-describedby")).toBe("applybot-resume-blocked-job-1");

      // And the card does NOT lose a capability silently: Resume is still
      // on screen, and so are the other two actions.
      expect(screen.getByTestId("applybot-save-answers-job-1")).toBeInTheDocument();
      expect(screen.getByTestId("applybot-abandon-job-1")).toBeInTheDocument();
    });

    it("spends nothing when Resume is pressed: no resume call, no answers call, no duplicate question", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [attestationQuestion()] })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const resume = await screen.findByTestId("applybot-resume-job-1");

      // Three presses, which is what the loop looked like: each one used to
      // re-plan, re-refuse, append an ordinal-continuing copy of this same
      // question and spend another $0.22-$0.24 of field mapping.
      fireEvent.click(resume);
      fireEvent.click(resume);
      fireEvent.click(resume);
      await act(async () => {
        await Promise.resolve();
      });

      // THE CALL COUNT, not a reading of the code: `resumeApplyBotJob` is
      // what queues the run that makes the field-mapping call, and
      // `answerApplyBotJobQuestions` is what would store an answer the
      // server never reads.
      expect(mockResume).toHaveBeenCalledTimes(0);
      expect(mockAnswer).toHaveBeenCalledTimes(0);

      // Still exactly one notice on screen, and the card is still there --
      // nothing was appended and nothing vanished as though it had worked.
      expect(screen.getAllByTestId("applybot-question-job-1-q-attest-attestation")).toHaveLength(1);
      expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
    });

    it("stays blocked when the attestation is one question among several, and still saves the others", async () => {
      // THE LIKELY REAL CASE: the Greenhouse form docs §7.4 cites has two
      // attestation boxes ALONGSIDE ordinary fields. A gate written as "the
      // only open question is an attestation" leaves the loop live here.
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                yearsQuestion(),
                attestationQuestion(),
                attestationQuestion({ id: "q-attest-2", questionText: "I agree to the terms." }),
              ],
            }),
          ],
        },
      });
      mockAnswer.mockResolvedValue({
        ok: true,
        data: {
          questions: [yearsQuestion({ answer: "6", answeredAt: "2026-12-30T00:00:00.000Z" })],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      expect(await screen.findByTestId("applybot-resume-job-1")).toBeDisabled();
      expect(screen.getByTestId("applybot-resume-blocked-job-1")).toBeInTheDocument();

      // The ordinary question is STILL an ordinary question -- answerable.
      const input = screen.getByTestId("applybot-question-job-1-q-years");
      fireEvent.change(input, { target: { value: "6" } });
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      // HER ANSWER STILL SAVES (17f7bf2 made that work; this must not
      // regress it). Only the answerable one is sent: the attestation has
      // no control to draft an answer into.
      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-years", answer: "6", saveForFutureApplications: false },
        ]),
      );
      expect(mockAnswer).toHaveBeenCalledTimes(1);
      // Saving is independent of resuming: no run was queued by it.
      expect(mockResume).toHaveBeenCalledTimes(0);
    });

    it("stays blocked on an attestation she has ALREADY answered", async () => {
      // THE ONE THAT RE-OPENS THE LOOP IF IT IS WRONG. An attestation with
      // an answer on it is still an attestation: `loadAnswers` reads
      // preferences and voluntary disclosures only, so the stored answer is
      // never consumed and the next plan reaches the identical refusal. A
      // gate written as "outstanding AND attestation" would hand the whole
      // $0.22-$0.24 loop back the moment she answered one -- which, before
      // this ticket, the card invited her to do.
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                attestationQuestion({ answer: "Yes", answeredAt: "2026-12-29T09:00:00.000Z" }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      expect(await screen.findByTestId("applybot-resume-job-1")).toBeDisabled();
      expect(screen.getByTestId("applybot-resume-blocked-job-1")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockResume).toHaveBeenCalledTimes(0);
      expect(mockAnswer).toHaveBeenCalledTimes(0);
    });

    it("does not promise a plan whose only entry is the attestation itself", async () => {
      // `plan` is NON-NULL here and `PlanSummary` still renders nothing:
      // its single entry is the `ask` for this very question, which
      // `planRowsToShow` drops as "already shown as a question". A suffix
      // conditional written as `job.plan !== null` points her above at an
      // empty space.
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [attestationQuestion()],
              plan: makePlan({
                plan: {
                  entries: [
                    {
                      action: "ask",
                      controlId: "c-certify",
                      preferenceKey: null,
                      reason: "never_attestation",
                      question: {
                        controlId: "c-certify",
                        text: ATTESTATION_LABEL,
                        shape: "boolean",
                        options: [],
                        required: true,
                        reason: "never_attestation",
                        preferenceKey: null,
                        maxLength: null,
                        multiline: false,
                      },
                      polarity: "direct",
                      label: ATTESTATION_LABEL,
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
      const reason = await screen.findByTestId("applybot-resume-blocked-job-1");
      // The control for this test: there really is no plan list on screen.
      expect(screen.queryByTestId("applybot-plan-entries-job-1")).not.toBeInTheDocument();
      expect(reason).not.toHaveTextContent("listed above");
    });

    it("leaves a job with no attestation exactly as it was -- Resume enabled, pressed, and it runs", async () => {
      // THE REGRESSION A NAIVE GATE CAUSES. Nothing about this job changed.
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [yearsQuestion()] })] },
      });
      mockAnswer.mockResolvedValue({ ok: true, data: { questions: [yearsQuestion()] } });
      mockResume.mockResolvedValue({ ok: true, data: { status: "resumed" } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const resume = await screen.findByTestId("applybot-resume-job-1");
      expect(resume).not.toBeDisabled();
      expect(resume.getAttribute("aria-describedby")).toBeNull();
      expect(screen.queryByTestId("applybot-resume-blocked-job-1")).not.toBeInTheDocument();

      fireEvent.change(screen.getByTestId("applybot-question-job-1-q-years"), {
        target: { value: "6" },
      });
      fireEvent.click(resume);
      await waitFor(() => expect(mockResume).toHaveBeenCalledWith("job-1"));
      expect(mockAnswer).toHaveBeenCalledWith("job-1", [
        { questionId: "q-years", answer: "6", saveForFutureApplications: false },
      ]);
    });

    it("leaves a STRUCTURAL pause's Resume enabled too -- that pause is not this ticket's", async () => {
      // The two kinds are both unanswerable and only one of them is in
      // scope; broadening the gate to `structural` would change a shipped
      // behaviour nobody asked to change.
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
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      expect(await screen.findByTestId("applybot-resume-job-1")).not.toBeDisabled();
      expect(screen.queryByTestId("applybot-resume-blocked-job-1")).not.toBeInTheDocument();
    });

    it("still renders the plan's would-be answers beside the notice, and points her at them", async () => {
      // §7.2's "every answer it would have given" is the useful half of this
      // pause: on an attestation posting ApplyBot types NOTHING into the
      // form, so this list is the whole of what she gets from the run.
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [makeJob({ questions: [attestationQuestion()], plan: makePlan() })],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const entries = await screen.findByTestId("applybot-plan-entries-job-1");
      expect(entries).toHaveTextContent("First name");
      expect(screen.getByTestId("applybot-plan-entry-fill-job-1-c-first-name")).toBeInTheDocument();
      // ...and the reason line sends her to them, since they are there.
      expect(screen.getByTestId("applybot-resume-blocked-job-1")).toHaveTextContent(
        "Everything ApplyBot worked out is listed above.",
      );
    });

    it("does not promise a plan she has not got", async () => {
      // `plan` is nullable on the wire, and PlanSummary renders nothing when
      // there are no rows. The copy must not point above at an empty space.
      mockList.mockResolvedValue({
        ok: true,
        data: { jobs: [makeJob({ questions: [attestationQuestion()], plan: null })] },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const reason = await screen.findByTestId("applybot-resume-blocked-job-1");
      expect(reason).toHaveTextContent("Open the application and finish it yourself.");
      expect(reason).not.toHaveTextContent("listed above");
    });
  });

  /**
   * The "save this answer for future applications" checkbox (ticket
   * `0974a0b`, child of Nicole's saved-answers decision `d27018f`). Her
   * own control: "to the right of the question, defaulted to already
   * checked". Her own suppression rule: "on company specific ones, we
   * simply should not offer that save check mark" -- not offered beats
   * offered-unchecked, so the company-specific/attestation/structural
   * tests below assert ABSENCE, never an unchecked box.
   *
   * ALL of that suppression is a SERVER decision this ticket's own routes.ts
   * makes (`offerSaveForFutureApplications`), carried over the wire as one
   * boolean -- `makeQuestion`'s default is `false` (see its own comment),
   * so a test exercises the checkbox only by overriding it to `true`.
   */
  describe('the "save this answer for future applications" checkbox (ticket 0974a0b)', () => {
    function saveCheckboxTestId(questionId: string): string {
      return `applybot-question-job-1-${questionId}-save-for-future`;
    }

    it("renders to the right of a text question, checked on first render, with no user action", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [makeJob({ questions: [makeQuestion({ offerSaveForFutureApplications: true })] })],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      const checkbox = (await screen.findByTestId(saveCheckboxTestId("q-1"))) as HTMLInputElement;
      expect(checkbox).toBeInTheDocument();
      expect(checkbox.type).toBe("checkbox");
      // Checked WITHOUT having been touched -- "defaulted to already
      // checked" is the control's resting state, not something a press
      // has to produce.
      expect(checkbox.checked).toBe(true);
      expect(checkbox).toHaveAccessibleName("Save this answer for future applications");

      // "To the right of the question": a sibling of the question's own
      // label/input block, not a descendant of it -- which is also what
      // keeps the INPUT's own accessible name just the question text (the
      // 5911aec lesson this ticket's code comment names). The question's
      // field and the checkbox sit in the same flex row.
      const field = screen.getByTestId("applybot-question-job-1-q-1");
      expect(field).toHaveAccessibleName("How many years of Kubernetes experience do you have?");
      const row = checkbox.closest("div");
      expect(row).toContainElement(field);
    });

    /**
     * Review fix (opus, F1): the checkbox used to sit INSIDE the
     * `<legend>`, which made "Save this answer for future applications"
     * part of the fieldset's own accessible name -- announced on EVERY
     * radio inside the group. Hoisted to a sibling of the fieldset, this
     * now asserts the opposite of what an earlier version of this test
     * asserted: the checkbox is NOT inside the fieldset, and the group's
     * accessible name is the question text ALONE. `toHaveAccessibleName`
     * would fail here if the checkbox's own label text had leaked back in.
     */
    it("renders to the right of a choice question's fieldset, checked by default, without joining the group's accessible name", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  id: "q-choice",
                  questionText: "Which tools have you used?",
                  controlKind: "choice",
                  options: [
                    { value: "a", label: "Claude" },
                    { value: "b", label: "Cursor" },
                  ],
                  offerSaveForFutureApplications: true,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      const checkbox = (await screen.findByTestId(
        saveCheckboxTestId("q-choice"),
      )) as HTMLInputElement;
      expect(checkbox.checked).toBe(true);
      // NOT inside the fieldset -- a sibling of it, "to the right".
      const fieldset = screen.getByTestId("applybot-question-job-1-q-choice-choice");
      expect(fieldset).not.toContainElement(checkbox);
      // The fieldset's OWN accessible name (computed from its `<legend>`)
      // is the question text alone -- never the checkbox's label text.
      expect(screen.getByRole("group", { name: "Which tools have you used?" })).toBe(fieldset);
    });

    /** Same fix, same reason, for the boolean (yes/no) fieldset branch. */
    it("renders to the right of a yes/no question's fieldset, without joining the group's accessible name", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  questionText: "Are you willing to relocate?",
                  controlKind: "choice",
                  options: null,
                  offerSaveForFutureApplications: true,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      const checkbox = (await screen.findByTestId(saveCheckboxTestId("q-1"))) as HTMLInputElement;
      expect(checkbox.checked).toBe(true);
      const fieldset = screen.getByTestId("applybot-question-job-1-q-1-boolean");
      expect(fieldset).not.toContainElement(checkbox);
      expect(screen.getByRole("group", { name: "Are you willing to relocate?" })).toBe(fieldset);
    });

    /**
     * HER EXACT WORDS: "on company specific ones, we simply should not
     * offer that save check mark." Asserted by ABSENCE -- a test that
     * instead checked `.checked === false` would pass on the one rendering
     * her ticket explicitly rejects (offered, just unchecked).
     */
    it("renders NO checkbox at all on a company-specific question -- not a disabled or unchecked one", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  questionText: "Why are you interested in Wealthfront?",
                  offerSaveForFutureApplications: false,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      await screen.findByTestId("applybot-question-job-1-q-1");
      expect(screen.queryByTestId(saveCheckboxTestId("q-1"))).not.toBeInTheDocument();
      expect(
        screen.queryByText("Save this answer for future applications"),
      ).not.toBeInTheDocument();
    });

    /**
     * The same absence for `undecided` -- f4caf89's real third verdict,
     * which does not offer saving either. Nothing server-side in this test
     * distinguishes `company_specific` from `undecided`; both arrive as the
     * same `false`, which is the point of collapsing them onto one wire
     * field (see that field's own comment on `reusableAcrossEmployers`).
     * This test exists so a reader does not mistake the one test above for
     * covering both verdicts by accident.
     */
    it("renders no checkbox on an undecided question either -- same false, same absence", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  questionText: "What would your first ninety days look like?",
                  multiline: true,
                  offerSaveForFutureApplications: false,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      await screen.findByTestId("applybot-question-job-1-q-1");
      expect(screen.queryByTestId(saveCheckboxTestId("q-1"))).not.toBeInTheDocument();
    });

    /**
     * Attestations are excluded from saving entirely, and Nicole's reason is
     * architectural, not merely "the server happens to say false": the
     * attestation branch renders a NOTICE, with no answer at all to attach
     * a save-flag to. Proven by forcing the server field to `true` and
     * showing the frontend's own early return still wins -- so a bug that
     * forgot the server-side suppression would still be caught here rather
     * than passing by coincidence.
     */
    it("renders no checkbox on an attestation, even if the server forgot to suppress it", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  questionText: "I certify the above is true and accurate.",
                  attestation: true,
                  offerSaveForFutureApplications: true,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      await screen.findByTestId("applybot-question-job-1-q-1-attestation");
      expect(screen.queryByTestId(saveCheckboxTestId("q-1"))).not.toBeInTheDocument();
    });

    /** Same proof, same reason, for a structural pause. */
    it("renders no checkbox on a structural pause, even if the server forgot to suppress it", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  questionText: "This application has more than one page.",
                  structural: true,
                  offerSaveForFutureApplications: true,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      await screen.findByTestId("applybot-question-job-1-q-1-structural");
      expect(screen.queryByTestId(saveCheckboxTestId("q-1"))).not.toBeInTheDocument();
    });

    /** And for a `file` question -- nothing here ever drafts an answer for one to attach to. */
    it("renders no checkbox on a file question, even if the server forgot to suppress it", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [
                makeQuestion({
                  questionText: "Attach your portfolio.",
                  controlKind: "file",
                  offerSaveForFutureApplications: true,
                }),
              ],
            }),
          ],
        },
      });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      await screen.findByTestId("applybot-question-job-1-q-1-file");
      expect(screen.queryByTestId(saveCheckboxTestId("q-1"))).not.toBeInTheDocument();
    });

    /**
     * THE DEFAULT PATH: type an answer, touch nothing else, save -- the
     * flag sent is `true`, because the control renders checked and nothing
     * here un-checks it.
     */
    it("sends the flag as true on the default path -- typed, untouched checkbox, saved", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [makeJob({ questions: [makeQuestion({ offerSaveForFutureApplications: true })] })],
        },
      });
      mockAnswer.mockResolvedValue({ ok: true, data: { questions: [] } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      const input = await screen.findByTestId("applybot-question-job-1-q-1");
      fireEvent.change(input, { target: { value: "five years" } });
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-1", answer: "five years", saveForFutureApplications: true },
        ]),
      );
    });

    /** UNCHECKING IT: the flag sent is `false`, on the same write as the answer. */
    it("sends the flag as false when the user unchecks it before saving", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [makeJob({ questions: [makeQuestion({ offerSaveForFutureApplications: true })] })],
        },
      });
      mockAnswer.mockResolvedValue({ ok: true, data: { questions: [] } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      const input = await screen.findByTestId("applybot-question-job-1-q-1");
      fireEvent.change(input, { target: { value: "five years" } });
      const checkbox = screen.getByTestId(saveCheckboxTestId("q-1"));
      fireEvent.click(checkbox); // default true -> false
      expect((checkbox as HTMLInputElement).checked).toBe(false);
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-1", answer: "five years", saveForFutureApplications: false },
        ]),
      );
    });

    /**
     * And re-checking a box that was unchecked sends `true` again -- the
     * draft is a real toggle, not a one-way latch.
     */
    it("sends the flag as true again after an uncheck/recheck", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [makeJob({ questions: [makeQuestion({ offerSaveForFutureApplications: true })] })],
        },
      });
      mockAnswer.mockResolvedValue({ ok: true, data: { questions: [] } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      const input = await screen.findByTestId("applybot-question-job-1-q-1");
      fireEvent.change(input, { target: { value: "five years" } });
      const checkbox = screen.getByTestId(saveCheckboxTestId("q-1"));
      fireEvent.click(checkbox);
      fireEvent.click(checkbox);
      expect((checkbox as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-1", answer: "five years", saveForFutureApplications: true },
        ]),
      );
    });

    /**
     * A question that never offered the checkbox still sends the flag, as
     * `false` -- `ApplyBotAnswerInput.saveForFutureApplications` is not
     * optional on the wire, and nothing here should read a missing
     * checkbox as "default true" for a question that was never offered
     * one in the first place.
     */
    it("sends the flag as false for a question that never offered the checkbox at all", async () => {
      mockList.mockResolvedValue({
        ok: true,
        data: {
          jobs: [
            makeJob({
              questions: [makeQuestion({ offerSaveForFutureApplications: false })],
            }),
          ],
        },
      });
      mockAnswer.mockResolvedValue({ ok: true, data: { questions: [] } });
      render(<ApplyBotNeedsInputSection applications={[makeApplication()]} />);
      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));

      const input = await screen.findByTestId("applybot-question-job-1-q-1");
      fireEvent.change(input, { target: { value: "five years" } });
      expect(screen.queryByTestId(saveCheckboxTestId("q-1"))).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("applybot-save-answers-job-1"));

      await waitFor(() =>
        expect(mockAnswer).toHaveBeenCalledWith("job-1", [
          { questionId: "q-1", answer: "five years", saveForFutureApplications: false },
        ]),
      );
    });

    /**
     * Review fix (opus, F7): `0513370`'s own pattern, applied to this
     * ticket's new per-job map. A job that leaves via a REFETCH (not a
     * button -- `removeJob` already clears `saveForFuture`, so every path
     * through a button leaves nothing for arrival clearing to do) and then
     * returns must not inherit its own prior uncheck. Without the arrival
     * clear (`setSaveForFutureDrafts((prev) => withoutJobIds(prev,
     * arrived))`), the stale `false` entry survives keyed on the same
     * jobId/questionId pair and the returning card opens pre-unchecked,
     * silently, with no action of hers on the new pause at all.
     */
    it("does not inherit a stale UNCHECKED box when a job leaves via a refetch and returns", async () => {
      mockList
        .mockResolvedValueOnce({
          ok: true,
          data: {
            jobs: [
              makeJob({ questions: [makeQuestion({ offerSaveForFutureApplications: true })] }),
            ],
          },
        })
        .mockResolvedValueOnce({ ok: true, data: { jobs: [] } })
        .mockResolvedValueOnce({
          ok: true,
          data: {
            jobs: [
              makeJob({ questions: [makeQuestion({ offerSaveForFutureApplications: true })] }),
            ],
          },
        });

      const { rerender } = render(
        <ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={0} />,
      );

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const firstCheckbox = (await screen.findByTestId(
        saveCheckboxTestId("q-1"),
      )) as HTMLInputElement;
      expect(firstCheckbox.checked).toBe(true);
      fireEvent.click(firstCheckbox); // unchecked, with no Save/Resume pressed
      expect(firstCheckbox.checked).toBe(false);

      // The job leaves -- resumed from another tab, answered elsewhere,
      // whatever -- and a later refetch brings it straight back.
      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={1} />);
      await waitFor(() =>
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument(),
      );
      rerender(<ApplyBotNeedsInputSection applications={[makeApplication()]} refreshToken={2} />);

      fireEvent.click(await screen.findByTestId("applybot-paused-job-toggle-job-1"));
      const returnedCheckbox = (await screen.findByTestId(
        saveCheckboxTestId("q-1"),
      )) as HTMLInputElement;
      // Back to the default -- checked -- not the stale false it left with.
      expect(returnedCheckbox.checked).toBe(true);
    });
  });
});
