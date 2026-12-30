import type { ResumeSummaryResponse, SearchPreferencesResponse } from "@friendly-job-finder/shared";
import {
  MAX_ANNUAL_SALARY_USD,
  RESUME_FORMAT_HINT,
  UNSUPPORTED_RESUME_FORMAT_MESSAGE,
} from "@friendly-job-finder/shared";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadPrefsDraft, savePrefsDraft } from "@/lib/prefsDraft";
import PreferencesPage, {
  FIRST_SEARCH_PREFS_SAVE_FLAG,
  SUGGESTION_RETRY_DELAYS_MS,
} from "./PreferencesPage.tsx";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// All-empty, never-saved preferences, used as the default stub response
// for most tests below. Ticket 910924a once distinguished this from a
// genuinely never-saved user via a `configured` field (and a separate
// NEW_USER_PREFERENCES constant); ticket 95b350a removed that field, since
// at the time nothing on this page read it anymore. Ticket f1e686b brings
// `configured` back for an unrelated reason (never re-offering cleared
// title suggestions) -- this constant represents the "never saved
// anything" case specifically, so `configured: false`.
const EMPTY_PREFERENCES: SearchPreferencesResponse = {
  titleInclude: [],
  nearLocations: [],
  remoteOk: false,
  expandNearbyCities: false,
  nearbyCityWarnings: [],
  dataSources: [],
  minAnnualSalaryUsd: null,
  configured: false,
};

// A saved row with an intentionally-emptied titleInclude (ticket f1e686b,
// design ticket 56050f5): the user saw suggested chips, removed all of
// them, and saved. `configured: true` is what distinguishes this from
// EMPTY_PREFERENCES above at the wire level -- both have an empty
// titleInclude, but only this one must never see suggestions again.
const CLEARED_AND_SAVED_PREFERENCES: SearchPreferencesResponse = {
  titleInclude: [],
  nearLocations: [],
  remoteOk: false,
  expandNearbyCities: false,
  nearbyCityWarnings: [],
  dataSources: [],
  minAnnualSalaryUsd: null,
  configured: true,
};

const SUGGESTIONS_URL = "/api/preferences/suggested-titles";
const SESSION_URL = "/api/auth/session";

/**
 * Stubs fetch for the page's on-mount requests, routed by URL:
 * GET /preferences answers `preferences`, GET
 * /preferences/suggested-titles answers `suggestions` -- a title list
 * (wrapped as the real response shape), a ready-made Response, or a
 * Promise for one (to hold the suggestion fetch open) -- and, when
 * `sessionUserId` is given, GET /auth/session answers with that id
 * (ticket bcbb1ee: PreferencesPage fetches this, in parallel with GET
 * /preferences, purely to key its draft persistence).
 *
 * `sessionUserId` is deliberately OPT-IN, not defaulted to some fixed
 * test user: the vast majority of tests in this file have nothing to do
 * with the draft feature, and leaving it unset makes GET /auth/session
 * fall through to the same catch-all every other unhandled URL already
 * does (a fresh `preferences` body, which has no `user` field) --
 * byte-for-byte the SAME request/response behaviour this helper had
 * before the draft feature existed. That matters here specifically
 * because jsdom's `window.localStorage` is shared across every test in
 * this FILE, not reset per `it` (same reason the afterEach below clears
 * it) -- a test that doesn't opt in to a real user id never writes a
 * draft to it at all, so it can't leak one into a later test either.
 *
 * A fresh Response is built per call, since a body can only be read once.
 */
function stubApi(
  options: {
    preferences?: SearchPreferencesResponse;
    suggestions?: string[] | Response | Promise<Response>;
    sessionUserId?: string;
  } = {},
) {
  const preferences = options.preferences ?? EMPTY_PREFERENCES;
  const suggestions = options.suggestions ?? [];
  const fetchMock = vi.fn((url: string) => {
    if (url === SUGGESTIONS_URL) {
      if (Array.isArray(suggestions)) {
        return Promise.resolve(jsonResponse({ suggestedTitles: suggestions }));
      }
      return Promise.resolve(suggestions);
    }
    if (url === SESSION_URL && options.sessionUserId !== undefined) {
      return Promise.resolve(
        jsonResponse({ user: { id: options.sessionUserId, email: "test@example.com" } }),
      );
    }
    return Promise.resolve(jsonResponse(preferences));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const RESUMES_URL = "/api/resumes";
const SELECTED_FOR_SCORING_URL = "/api/resumes/selected-for-scoring";

function makeResume(overrides: Partial<ResumeSummaryResponse> = {}): ResumeSummaryResponse {
  return {
    id: "resume-1",
    name: "Resume 1",
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileSize: 12_345,
    selectedForScoring: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    // Ticket b16765a: default fixtures to a PDF, which is always
    // formatSupported -- a test that cares about the unsupported case
    // overrides both contentType and this field together.
    formatSupported: true,
    ...overrides,
  };
}

/**
 * A fetch mock for the resume-management tests below: unlike stubApi
 * above (whose single response shape is enough for every OTHER test in
 * this file, which never render the resume section's own interactions),
 * this one actually tracks mutable server-side state across calls --
 * GET /resumes, PUT /resumes/selected-for-scoring (full-replace) and
 * PATCH /resumes/:id all read and write the same closured array, the way
 * apps/api's real Postgres-backed routes do, so a test can toggle a
 * checkbox and then "reload" (render a fresh PreferencesPage against the
 * same mock) and see the persisted result -- not just a mocked echo.
 *
 * POST /resumes (the "Add a resume" multipart upload) is emulated too.
 * When ticket 7dff538 wrote this mock there was no such route in apps/api
 * at all and that was flagged here as a real gap; ticket 0c56e1f built
 * it, and this mock answers the same way that route now does -- 200 with
 * the created ResumeSummaryResponse, `selectedForScoring: false` always
 * (the cap of 3 is on SELECTION, and nothing may assume there is room).
 * These tests still exercise PreferencesPage's OWN client-side logic
 * (list update, cap enforcement, required-name blocking, the non-400
 * failure copy) rather than apps/api's behavior, which
 * apps/api/test/resume-upload.test.ts covers against a real Postgres.
 */
function stubResumeApi(
  options: {
    preferences?: SearchPreferencesResponse;
    initialResumes?: ResumeSummaryResponse[];
  } = {},
) {
  const preferences = options.preferences ?? EMPTY_PREFERENCES;
  let resumeState: ResumeSummaryResponse[] = options.initialResumes ?? [];
  let nextSerial = resumeState.length + 1;
  const selectedForScoringCalls: string[][] = [];

  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();

    if (url === SUGGESTIONS_URL) {
      return Promise.resolve(jsonResponse({ suggestedTitles: [] }));
    }

    if (url === RESUMES_URL && method === "GET") {
      return Promise.resolve(jsonResponse({ resumes: resumeState }));
    }

    if (url === RESUMES_URL && method === "POST") {
      const body = init?.body as FormData;
      const name = String(body.get("name") ?? "");
      const file = body.get("resume") as File | null;
      const created = makeResume({
        id: `resume-${nextSerial++}`,
        name,
        fileName: file?.name ?? "upload.pdf",
        contentType: file?.type || "application/pdf",
        fileSize: file?.size ?? 0,
        selectedForScoring: false,
        createdAt: new Date().toISOString(),
      });
      resumeState = [created, ...resumeState];
      // 200, matching what POST /resumes actually answers (ticket
      // 0c56e1f) -- it was 201 here while the route was hypothetical.
      // Both are response.ok, so nothing in the page behaved differently;
      // a fixture that states the wrong contract is the problem.
      return Promise.resolve(jsonResponse(created, 200));
    }

    if (url === SELECTED_FOR_SCORING_URL && method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { resumeIds: string[] };
      selectedForScoringCalls.push(body.resumeIds);
      if (body.resumeIds.length > 3) {
        return Promise.resolve(
          jsonResponse(
            {
              error: "too_many_selected",
              message: "At most 3 resumes may be selected for scoring at a time.",
            },
            400,
          ),
        );
      }
      resumeState = resumeState.map((resume) => ({
        ...resume,
        selectedForScoring: body.resumeIds.includes(resume.id),
      }));
      return Promise.resolve(jsonResponse({ resumes: resumeState }));
    }

    const renameMatch = /^\/api\/resumes\/([^/]+)$/.exec(url);
    if (renameMatch && method === "PATCH") {
      const id = renameMatch[1];
      const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
      resumeState = resumeState.map((resume) =>
        resume.id === id ? { ...resume, name: body.name } : resume,
      );
      const updated = resumeState.find((resume) => resume.id === id);
      return updated
        ? Promise.resolve(jsonResponse(updated))
        : Promise.resolve(jsonResponse({ error: "resume_not_found" }, 404));
    }

    return Promise.resolve(jsonResponse(preferences));
  });

  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    getResumeState: () => resumeState,
    getSelectedForScoringCalls: () => selectedForScoringCalls,
  };
}

describe("PreferencesPage", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/preferences");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // Kept as plain hygiene now that nothing in this file stubs an env
    // var: ticket 7dff538's add-a-resume tests used to opt in with
    // vi.stubEnv("VITE_ADD_RESUME_ENABLED", "1") because the form was
    // gated behind that flag, and ticket 0c56e1f removed both the flag and
    // the stubs when it landed POST /resumes. Any future vi.stubEnv in
    // this file is still undone here rather than leaking into later tests.
    vi.unstubAllEnvs();
    window.history.pushState({}, "", "/");
    // Tests in this file share one jsdom window (vitest's "jsdom"
    // environment resets per FILE, not per `it`) -- clear this one key so
    // a flag set by one test's save flow can't leak into the next.
    window.sessionStorage.removeItem(FIRST_SEARCH_PREFS_SAVE_FLAG);
    // Same sharing problem for localStorage (ticket bcbb1ee's draft
    // persistence): a draft a test wrote for some test user id must not
    // outlive that test. stubApi's own `sessionUserId` being opt-in
    // already keeps most tests from writing one at all (see its
    // comment), but clearing everything here is the belt-and-suspenders
    // half of that -- it's what the "removing the per-user key makes the
    // privacy test fail" proof below relies on to start from a genuinely
    // empty store each time, not whatever the previous test happened to
    // leave behind.
    window.localStorage.clear();
  });

  it("redirects to the splash page instead of rendering the form when signed out", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ error: "unauthenticated", message: "Sign in to continue." }, 401),
        ),
    );
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    render(<PreferencesPage />);

    await waitFor(() => {
      expect(window.location.pathname).toBe("/");
    });

    expect(replaceSpy).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("save-preferences-button")).not.toBeInTheDocument();

    replaceSpy.mockRestore();
    pushSpy.mockRestore();
  });

  it("shows a working 'Back to dashboard' link to / (ticket 97bde9a)", async () => {
    stubApi();

    render(<PreferencesPage />);

    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    expect(screen.getByTestId("back-to-dashboard-link")).toHaveAttribute("href", "/");
  });

  it("shows the exact loading text while the initial preferences fetch is still pending", () => {
    // Never resolves: the page stays in its loading state for the whole test.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );

    render(<PreferencesPage />);

    const loading = screen.getByText("Loading your search preferences...");
    expect(loading.textContent).toBe("Loading your search preferences...");
    expect(screen.queryByTestId("save-preferences-button")).not.toBeInTheDocument();
  });

  it("shows the exact error text when the initial preferences fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(null, { status: 500 }))),
    );

    render(<PreferencesPage />);

    const error = await screen.findByTestId("preferences-error");
    expect(error.textContent).toBe(
      "Something went wrong loading your search preferences. Mind trying again?",
    );
    expect(screen.queryByTestId("save-preferences-button")).not.toBeInTheDocument();
  });

  it("labels the save button 'Save search preferences', and 'Saving...' while a save is in flight", async () => {
    stubApi();

    render(<PreferencesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });
    // Ticket 4c74773: wait for the (empty, default-stubbed) suggestion
    // fetch to settle first, so Save isn't gated-disabled for THAT
    // unrelated reason by the time this test holds the save fetch open
    // below and tries to click it.
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
    });
    expect(screen.getByTestId("save-preferences-button").textContent).toBe(
      "Save search preferences",
    );

    // Hold the save open so the in-flight label is observable.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    fireEvent.click(screen.getByTestId("save-preferences-button"));

    expect(screen.getByTestId("save-preferences-button").textContent).toBe("Saving...");
  });

  it("loads and renders a user's previously saved preferences", async () => {
    const saved: SearchPreferencesResponse = {
      titleInclude: ["Staff Engineer"],
      nearLocations: ["Seattle, WA"],
      remoteOk: true,
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      dataSources: ["greenhouse", "lever"],
      minAnnualSalaryUsd: null,
      configured: true,
    };
    stubApi({ preferences: saved, suggestions: ["Should Not Appear"] });

    render(<PreferencesPage />);

    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    expect(screen.getByText("Staff Engineer")).toBeInTheDocument();
    expect(screen.getByText("Seattle, WA")).toBeInTheDocument();
    expect(screen.getByTestId("remote-ok-checkbox")).toBeChecked();
    expect(screen.getByTestId("data-source-checkbox-greenhouse")).toBeChecked();
    expect(screen.getByTestId("data-source-checkbox-lever")).toBeChecked();
    expect(screen.getByTestId("data-source-checkbox-ashby")).not.toBeChecked();
  });

  // Ticket eb99ac9 (epic d62da24, child 3): the checkbox itself, its
  // save/reload round-trip, and the NEVER-SILENT unresolved-location
  // warning surfaced near it.
  describe("expandNearbyCities checkbox", () => {
    it("loads a previously-saved checked state", async () => {
      const saved: SearchPreferencesResponse = {
        titleInclude: [],
        nearLocations: ["Seattle"],
        remoteOk: false,
        expandNearbyCities: true,
        nearbyCityWarnings: [],
        dataSources: [],
        minAnnualSalaryUsd: null,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.getByTestId("expand-nearby-cities-checkbox")).toBeChecked();
    });

    it("checking it and saving persists expandNearbyCities=true, and reloading the page reflects the saved state", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      const firstMount = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("expand-nearby-cities-checkbox")).not.toBeChecked();

      fireEvent.click(screen.getByTestId("expand-nearby-cities-checkbox"));
      expect(screen.getByTestId("expand-nearby-cities-checkbox")).toBeChecked();

      const saved: SearchPreferencesResponse = {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: true,
        nearbyCityWarnings: [],
        dataSources: [],
        minAnnualSalaryUsd: null,
        configured: true,
      };
      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(saved));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).expandNearbyCities).toBe(true);

      // "Reloading the page" -- a genuinely fresh mount (the old one
      // unmounted first), with GET answering what was just saved.
      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      stubApi({ preferences: saved });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("expand-nearby-cities-checkbox")).toBeChecked();
      });
    });

    it("NEVER SILENT: surfaces nearbyCityWarnings near the checkbox when present", async () => {
      const saved: SearchPreferencesResponse = {
        titleInclude: [],
        nearLocations: ["Timbuktu"],
        remoteOk: false,
        expandNearbyCities: true,
        nearbyCityWarnings: ['"Timbuktu" did not match any known city.'],
        dataSources: [],
        minAnnualSalaryUsd: null,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const warnings = screen.getByTestId("nearby-city-warnings");
      expect(warnings).toBeInTheDocument();
      expect(warnings).toHaveAttribute("role", "alert");
      expect(warnings).toHaveTextContent('"Timbuktu" did not match any known city.');
    });

    it("renders no warning element at all when nearbyCityWarnings is empty", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.queryByTestId("nearby-city-warnings")).not.toBeInTheDocument();
    });
  });

  // Ticket addb227 (epic 550f649, child 3): the minimum-salary input, its
  // save/load round-trip, and the CRITICAL "must not clear an unrelated
  // save" behavior flagged in the ticket's own review comment -- PUT
  // /preferences replaces the whole row, so every save from this page must
  // carry minAnnualSalaryUsd, not just a save that edited this field.
  describe("minimum salary input", () => {
    it("shows helper text that is true for a straddling range, a no-salary posting, and a non-USD posting (ticket 919b07d)", async () => {
      stubApi();

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.getByTestId("min-annual-salary-input")).toBeInTheDocument();
      // The exact string this ticket exists to fix -- TWICE. The old copy
      // ("Only excludes postings that explicitly state a lower salary.
      // Postings with no stated salary are still shown.") was false for a
      // posting like $90,000-$130,000 at a $120,000 threshold: it DOES
      // explicitly state a lower salary (its $90,000 floor) and is still
      // shown, because passesMinSalary compares the threshold against
      // salaryRange.MAX, not MIN. A first revision of this copy ("...is
      // clearly below this amount...") swapped one false claim for an
      // UNFALSIFIABLE one (adversarial review round 1) and was still
      // false for real postings at the time: Lever/Rippling/Recruitee sent
      // interval strings ("per-year-salary", "YEAR", "month") that
      // annualMultiplierForInterval did not yet recognize -- a human would
      // call that pay "clearly below" a high-enough threshold, but this
      // file had no way to confirm it, so it was shown, not excluded.
      // Ticket 1d9d78b has since taught the parser all three; the real
      // intervals that still populate this class today are Ashby's own
      // "NONE" sentinel, USAJOBS' "PD" (Per Day), and plain garbage text
      // -- see the broader "non-USD, or an interval that can't be
      // annualized" clause below, which is unaffected by that ticket.
      // "we can read as annual US dollars" is the clause that names that
      // limit directly, rather than hedging around it.
      //
      // This assertion is the only way this test file can "pin" the
      // claim -- PreferencesPage never calls passesMinSalary itself, it
      // only renders this copy. The three classes it must stay true for
      // are pinned, BY TEST NAME (not line number -- a line number rots
      // within a single ticket; a test name does not), in
      // apps/api/test/search-filter.test.ts:
      //   - no stated salary: "no salary data at all is NEVER excluded,
      //     regardless of threshold"
      //   - non-USD, or an interval that can't be annualized: "NON-USD
      //     currency is NEVER excluded, even when the raw max reads as
      //     'too low' against a USD threshold..." and
      //     "UNRECOGNIZED/ambiguous interval is NEVER excluded (safe
      //     default)..."
      //   - a straddling range (max clears the threshold, min does not):
      //     "a known annual range that overlaps/exceeds the threshold is
      //     NOT excluded (compares against max)"
      // In all three the posting is shown: "we can read as annual US
      // dollars" is false for the first two, "whole range... is below"
      // is false for the third -- the copy makes no promise it doesn't
      // keep in either direction.
      expect(
        screen.getByText(
          "Only hides postings we can read as annual US dollars whose whole range is below this amount.",
        ),
      ).toBeInTheDocument();
    });

    it("loads a previously-saved minimum salary", async () => {
      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      // ticket 575d166: the field is `type="text"` now (dropping
      // `type="number"`'s $1-at-a-time spinner), and a previously-saved
      // value is shown formatted with commas once loaded.
      expect(screen.getByTestId("min-annual-salary-input")).toHaveValue("120,000");
    });

    it("starts blank for a user who has never set a minimum", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.getByTestId("min-annual-salary-input")).toHaveValue("");
    });

    it("setting a minimum salary and saving persists it, and reloading the page reflects the saved state", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      const firstMount = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "120000" },
      });

      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(saved));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).minAnnualSalaryUsd).toBe(120_000);

      // "Reloading the page" -- a genuinely fresh mount, with GET answering
      // what was just saved.
      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      stubApi({ preferences: saved });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("min-annual-salary-input")).toHaveValue("120,000");
      });
    });

    it("clearing a previously-saved minimum salary and saving persists null", async () => {
      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("min-annual-salary-input")).toHaveValue("120,000");

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "" },
      });
      expect(screen.getByTestId("min-annual-salary-input")).toHaveValue("");

      const cleared: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: null,
        configured: true,
      };
      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(cleared));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).minAnnualSalaryUsd).toBeNull();
    });

    // THE gotcha this ticket exists to prevent (see git-bug addb227's
    // review comment): PUT /preferences has no partial-update variant, so
    // a save triggered by an UNRELATED field (here, adding a city) must
    // still carry the already-loaded minAnnualSalaryUsd -- omitting it
    // would silently clear the user's saved minimum to null.
    it("editing an unrelated field (a city) and saving does NOT clear an already-saved minimum salary", async () => {
      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("min-annual-salary-input")).toHaveValue("120,000");

      // Edit a completely unrelated field -- never touch the salary input.
      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Seattle, WA" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });

      const saveFetch = vi.fn().mockResolvedValue(
        jsonResponse({
          ...saved,
          nearLocations: ["Seattle, WA"],
        }),
      );
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string);
      expect(body.nearLocations).toEqual(["Seattle, WA"]);
      // The exact bug this ticket's gotcha warns about: this must still be
      // 120000, not null/undefined, even though this save never touched
      // the salary field.
      expect(body.minAnnualSalaryUsd).toBe(120_000);
    });

    // THE regression ticket 575d166 exists to fix. With the old
    // `type="number"` field, the BROWSER sanitized a value containing "$"
    // or "," down to the empty string before any app code ran, and the
    // old handler treated "" as "no minimum" -- silently saving null for
    // a user who typed a real number the way people actually write
    // salaries. Asserted against the PUT body, not just the input's
    // display value, per the ticket's own acceptance criterion.
    it("typing '$120,000' saves a minimum of 120000, not null", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "$120,000" },
      });

      // Valid input -- no visible error, unlike the letters/negative case
      // below.
      expect(screen.queryByTestId("min-annual-salary-error")).not.toBeInTheDocument();

      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(saved));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      // The actual regression: this must be 120000. On the pre-fix
      // `type="number"` field, event.target.value is "" for this input
      // (the browser itself discards "$" and ","), so the old handler
      // sends null here instead.
      expect(JSON.parse(init.body as string).minAnnualSalaryUsd).toBe(120_000);
    });

    it("'120 000' (space-separated) also saves a minimum of 120000", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "120 000" },
      });
      expect(screen.queryByTestId("min-annual-salary-error")).not.toBeInTheDocument();

      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(saved));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).minAnnualSalaryUsd).toBe(120_000);
    });

    // Review fix 2 on ticket 575d166: a visible error alone wasn't
    // enough -- the old Save button was only `disabled={saveState ===
    // "saving"}`, so a user who typed bad input (error shown) could
    // still click Save, which PUT the stale minAnnualSalaryUsd (null,
    // for this never-saved user) and redirected to /dashboard,
    // destroying the error with no lasting feedback. Both the button's
    // `disabled` and handleSave's own guard must block this.
    it("disables Save while the minimum-salary field has a visible error, and a click does nothing", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "abc" },
      });

      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();

      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      // Nothing happens: no PUT, no redirect. A disabled native button
      // doesn't fire its click handler, and handleSave's own guard
      // backs that up.
      expect(saveFetch).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/preferences");
    });

    it("keeps invalid text visible (not silently reformatted) while disabled, and re-enables Save once fixed", async () => {
      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "abc" },
      });
      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();
      // The typed text stays visible -- this is NOT silently reset back
      // to the old formatted value just because it's invalid.
      expect(screen.getByTestId("min-annual-salary-input")).toHaveValue("abc");

      // Fixing the typo (clearing back to the empty string, the one
      // always-legitimate value) clears the error and re-enables Save.
      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "" },
      });
      expect(screen.queryByTestId("min-annual-salary-error")).not.toBeInTheDocument();
      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
    });

    // THE exact regression review fix 1 flags: "120.000" is a European
    // thousands separator, not a decimal point. apps/api requires an
    // integer, so parsing it as 120 (a $120 "minimum", i.e. no filter at
    // all) would be the ticket's own silent-null defect in a new shape.
    // Any decimal point is rejected outright -- there is no legitimate
    // decimal minimum salary.
    it("rejects '120.000' (a European thousands separator, not a decimal point) rather than silently saving 120", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "120.000" },
      });

      // Ticket 5284798: pinned to the decimal-specific message, not just
      // "some error rendered" -- a mutant that drops ONLY the `includes('.')`
      // check (keeping the integer regex, which still rejects "120.000" for
      // having a non-digit character) still shows an error, but the wrong,
      // generic one. toBeInTheDocument() alone cannot tell those apart.
      expect(screen.getByTestId("min-annual-salary-error")).toHaveTextContent(
        "Enter a whole dollar amount with no decimal point, like 120000 or $120,000 -- the server only stores whole dollars.",
      );
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();
    });

    // Review fix 3's fractional-cents case: apps/api's own check is
    // `Number.isInteger`, so "120000.50" must be rejected client-side
    // too, not sent in a PUT the server will 400 on (which, since PUT
    // /preferences is whole-document, would also block saving every
    // OTHER field in this same request).
    it("rejects fractional cents like '120000.50'", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "120000.50" },
      });

      // Pinned for the same reason as the "120.000" case above: this input
      // is ALSO digits-only after the decimal point is removed, so a mutant
      // that drops the decimal-specific branch would still show an error
      // here -- just the generic one, not this one.
      expect(screen.getByTestId("min-annual-salary-error")).toHaveTextContent(
        "Enter a whole dollar amount with no decimal point, like 120000 or $120,000 -- the server only stores whole dollars.",
      );
    });

    it("rejects a negative value visibly", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "-120000" },
      });

      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();
    });

    it("rejects a decimal point regardless of which side of the number it falls on", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input");
      const decimalMessage =
        "Enter a whole dollar amount with no decimal point, like 120000 or $120,000 -- the server only stores whole dollars.";

      // Trailing fractional part.
      fireEvent.change(input, { target: { value: "120000.5" } });
      expect(screen.getByTestId("min-annual-salary-error")).toHaveTextContent(decimalMessage);

      // European thousands grouping (a "." in the middle/start).
      fireEvent.change(input, { target: { value: "1.200.000" } });
      expect(screen.getByTestId("min-annual-salary-error")).toHaveTextContent(decimalMessage);
    });

    // Review fix 3's cap case: apps/api rejects anything above
    // MAX_ANNUAL_SALARY_USD (10,000,000). Digits-only input can still
    // exceed that (e.g. a stray extra zero), and the same whole-document
    // PUT concern applies -- this must be caught client-side with a
    // specific message, not sent to 400.
    it("rejects an amount above the server's 10,000,000 cap", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "999999999999999999999" },
      });

      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();
      expect(screen.getByTestId("min-annual-salary-error")).toHaveTextContent("10,000,000");
    });

    // Ticket 5284798 scope addition: the cap is never asserted inclusive
    // anywhere in this suite before this test -- the case above tests a
    // 21-digit number and nothing tests MAX_ANNUAL_SALARY_USD itself. A
    // reviewer mutated the check from `> MAX` to `>= MAX` and this mutant
    // survived: that off-by-one would reject exactly 10,000,000 with the
    // self-contradictory copy "Enter an amount of 10,000,000 or less."
    it("accepts exactly MAX_ANNUAL_SALARY_USD -- the cap is inclusive, not exclusive", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: String(MAX_ANNUAL_SALARY_USD) },
      });

      expect(screen.queryByTestId("min-annual-salary-error")).not.toBeInTheDocument();
      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
    });

    it("rejects MAX_ANNUAL_SALARY_USD + 1 with the specific cap message", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: String(MAX_ANNUAL_SALARY_USD + 1) },
      });

      expect(screen.getByTestId("min-annual-salary-error")).toHaveTextContent(
        `Enter an amount of ${MAX_ANNUAL_SALARY_USD.toLocaleString("en-US")} or less.`,
      );
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();
    });

    it("has no stepper/spinner affordance -- the input is text, not number", async () => {
      stubApi();

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input") as HTMLInputElement;
      // Nicole's complaint was literally this attribute: type="number" is
      // what asks the browser for the $1-at-a-time up/down arrows. Also
      // confirms inputMode="numeric" survives the type change, so mobile
      // keyboards still show the numeric keypad (ticket 575d166's mobile
      // note).
      expect(input.type).toBe("text");
      expect(input.inputMode).toBe("numeric");
    });

    // Mutation coverage (review fix 5): deleting aria-invalid entirely
    // still passed the suite before this test existed.
    it("sets aria-invalid only while the field has a visible error", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input");
      expect(input).toHaveAttribute("aria-invalid", "false");

      fireEvent.change(input, { target: { value: "abc" } });
      expect(input).toHaveAttribute("aria-invalid", "true");

      fireEvent.change(input, { target: { value: "120000" } });
      expect(input).toHaveAttribute("aria-invalid", "false");
    });

    // Mutation coverage (review fix 5): deleting the onBlur reformat
    // body entirely still passed the suite before this test existed --
    // the "nice to have" from the ticket had no direct coverage.
    it("reformats a valid value with commas once the field loses focus", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input");
      fireEvent.change(input, { target: { value: "120000" } });
      expect(input).toHaveValue("120000");

      fireEvent.blur(input);
      expect(input).toHaveValue("120,000");
    });

    // Mutation coverage (review fix 5): making onBlur reformat
    // UNCONDITIONALLY (even while invalid) also passed the suite before
    // this test existed -- that's the "where did my typing go" failure,
    // silently replacing an in-progress invalid draft with the last
    // good value the instant the field loses focus.
    it("does NOT reformat or discard an invalid draft on blur", async () => {
      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        minAnnualSalaryUsd: 120_000,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input");
      fireEvent.change(input, { target: { value: "abc" } });
      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();

      fireEvent.blur(input);

      // Still "abc" -- not reformatted, and not silently reverted to
      // "120,000" (the last good value) either.
      expect(input).toHaveValue("abc");
      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();
    });

    // Fix5's explicit ask: the "clear an invalid draft back to the
    // always-legitimate empty value, then save" path works, but had no
    // test guarding it.
    it("clearing an invalid draft back to empty saves null", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input");
      fireEvent.change(input, { target: { value: "abc" } });
      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();

      fireEvent.change(input, { target: { value: "" } });
      expect(screen.queryByTestId("min-annual-salary-error")).not.toBeInTheDocument();

      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).minAnnualSalaryUsd).toBeNull();
    });
  });

  it("starts from all-empty defaults for a user who has never saved any", async () => {
    stubApi({ preferences: EMPTY_PREFERENCES });

    render(<PreferencesPage />);

    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("title-chip")).not.toBeInTheDocument();
    expect(screen.getByTestId("remote-ok-checkbox")).not.toBeChecked();
    // Ticket eb99ac9: "include nearby cities" is opt-in, UNCHECKED by
    // default for a user who's never set it.
    expect(screen.getByTestId("expand-nearby-cities-checkbox")).not.toBeChecked();
    expect(screen.queryByTestId("nearby-city-warnings")).not.toBeInTheDocument();
    for (const id of [
      "greenhouse",
      "lever",
      "ashby",
      "smartrecruiters",
      "rippling",
      "recruitee",
      "workable",
      "usajobs",
    ]) {
      expect(screen.getByTestId(`data-source-checkbox-${id}`)).not.toBeChecked();
    }
  });

  it("adds a title chip on Enter and removes it on click, then saves the current state", async () => {
    stubApi();

    render(<PreferencesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    const titleInput = screen.getByTestId("title-chip-input");
    fireEvent.change(titleInput, { target: { value: "Staff Engineer" } });
    fireEvent.keyDown(titleInput, { key: "Enter" });

    expect(screen.getByText("Staff Engineer")).toBeInTheDocument();
    // The input clears after committing the chip.
    expect((titleInput as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Remove Staff Engineer" }));
    expect(screen.queryByText("Staff Engineer")).not.toBeInTheDocument();

    // Re-add it, then save -- this is what gets asserted against the PUT
    // body below.
    fireEvent.change(titleInput, { target: { value: "Staff Engineer" } });
    fireEvent.keyDown(titleInput, { key: "Enter" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          titleInclude: ["Staff Engineer"],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          nearbyCityWarnings: [],
          dataSources: [],
        }),
      ),
    );

    fireEvent.click(screen.getByTestId("save-preferences-button"));

    await waitFor(() => {
      expect(window.location.pathname).toBe("/dashboard");
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/preferences");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      titleInclude: ["Staff Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: [],
      minAnnualSalaryUsd: null,
    });
  });

  it("does not split a city containing a comma into two chips (e.g. 'Portland, OR')", async () => {
    stubApi();

    render(<PreferencesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    const cityInput = screen.getByTestId("city-chip-input");
    fireEvent.change(cityInput, { target: { value: "Portland, OR" } });
    fireEvent.keyDown(cityInput, { key: "," });
    // A bare comma keypress must not have committed anything -- the input
    // still holds the full, un-split draft.
    expect((cityInput as HTMLInputElement).value).toBe("Portland, OR");

    fireEvent.keyDown(cityInput, { key: "Enter" });

    // Exactly one chip, with the comma intact -- not "Portland" and "OR"
    // as two separate chips (review finding on ticket 6fd665c's first
    // round).
    expect(screen.getAllByTestId("city-chip")).toHaveLength(1);
    expect(screen.getByText("Portland, OR")).toBeInTheDocument();
    expect(screen.queryByText("Portland")).not.toBeInTheDocument();
    expect(screen.queryByText("OR")).not.toBeInTheDocument();
  });

  it("does not add a duplicate or empty chip", async () => {
    stubApi({ preferences: { ...EMPTY_PREFERENCES, titleInclude: ["Engineer"] } });

    render(<PreferencesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    const titleInput = screen.getByTestId("title-chip-input");

    fireEvent.change(titleInput, { target: { value: "Engineer" } });
    fireEvent.keyDown(titleInput, { key: "Enter" });
    expect(screen.getAllByTestId("title-chip")).toHaveLength(1);

    fireEvent.change(titleInput, { target: { value: "   " } });
    fireEvent.keyDown(titleInput, { key: "Enter" });
    expect(screen.getAllByTestId("title-chip")).toHaveLength(1);
  });

  it("toggles remoteOk and a data source checkbox, reflected in the saved PUT body", async () => {
    stubApi();

    render(<PreferencesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("remote-ok-checkbox"));
    fireEvent.click(screen.getByTestId("data-source-checkbox-usajobs"));

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));
    fireEvent.click(screen.getByTestId("save-preferences-button"));

    await waitFor(() => {
      expect(vi.mocked(fetch)).toHaveBeenCalled();
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      titleInclude: [],
      nearLocations: [],
      remoteOk: true,
      expandNearbyCities: false,
      dataSources: ["usajobs"],
      minAnnualSalaryUsd: null,
    });
  });

  it("allows saving with zero data sources selected", async () => {
    stubApi({ preferences: { ...EMPTY_PREFERENCES, dataSources: ["greenhouse"] } });

    render(<PreferencesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });
    expect(screen.getByTestId("data-source-checkbox-greenhouse")).toBeChecked();

    fireEvent.click(screen.getByTestId("data-source-checkbox-greenhouse"));
    expect(screen.getByTestId("data-source-checkbox-greenhouse")).not.toBeChecked();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));
    fireEvent.click(screen.getByTestId("save-preferences-button"));

    await waitFor(() => {
      expect(window.location.pathname).toBe("/dashboard");
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).dataSources).toEqual([]);
  });

  describe("no redirect on a FAILED save (ticket 95b350a)", () => {
    it.each([
      ["a 500 server error", () => new Response(null, { status: 500 })],
      [
        "a 400 validation failure",
        () => jsonResponse({ error: "invalid_title_include", message: "bad" }, 400),
      ],
    ])(
      "shows an error message instead of crashing, and does not redirect, on %s",
      async (_label, make) => {
        stubApi();

        render(<PreferencesPage />);
        await waitFor(() => {
          expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
        });

        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(make()));
        fireEvent.click(screen.getByTestId("save-preferences-button"));

        await waitFor(() => {
          expect(screen.getByTestId("save-preferences-status")).toHaveTextContent(
            /something went wrong/i,
          );
        });
        expect(window.location.pathname).toBe("/preferences");
      },
    );

    it("shows an error message instead of crashing, and does not redirect, on a network failure (fetch rejects)", async () => {
      stubApi();

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-status")).toHaveTextContent(
          /something went wrong/i,
        );
      });
      expect(window.location.pathname).toBe("/preferences");
    });

    it("redirects to the splash page, NOT the dashboard, on a 401 during save (session expired mid-edit)", async () => {
      stubApi();

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            jsonResponse({ error: "unauthenticated", message: "Sign in to continue." }, 401),
          ),
      );
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/");
      });
      expect(window.location.pathname).not.toBe("/dashboard");
    });
  });

  describe("redirect to the dashboard on every successful save (ticket 95b350a)", () => {
    it('redirects to the dashboard (replace, not push) after a first-time user\'s first successful save, instead of showing "Saved."', async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const replaceSpy = vi.spyOn(window.history, "replaceState");
      const pushSpy = vi.spyOn(window.history, "pushState");

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      expect(replaceSpy).toHaveBeenCalled();
      expect(pushSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId("save-preferences-status")).not.toHaveTextContent("Saved.");

      replaceSpy.mockRestore();
      pushSpy.mockRestore();
    });

    it('also redirects to the dashboard (replace, not push) for a RETURNING user editing already-saved preferences -- ticket 910924a\'s first-time-only special case is gone, no more "Saved." no-redirect behavior', async () => {
      const saved: SearchPreferencesResponse = {
        titleInclude: ["Staff Engineer"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        nearbyCityWarnings: [],
        dataSources: [],
        minAnnualSalaryUsd: null,
        configured: true,
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const replaceSpy = vi.spyOn(window.history, "replaceState");
      const pushSpy = vi.spyOn(window.history, "pushState");

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(saved)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      expect(replaceSpy).toHaveBeenCalled();
      expect(pushSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId("save-preferences-status")).not.toHaveTextContent("Saved.");

      replaceSpy.mockRestore();
      pushSpy.mockRestore();
    });

    it("redirects again on a SECOND successful save in the same visit -- there is no one-time flag left to exhaust", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      // Still the same mounted page -- change a field and save again,
      // "immediately" in the same visit.
      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "Staff Engineer" } });
      fireEvent.keyDown(titleInput, { key: "Enter" });

      const replaceSpy = vi.spyOn(window.history, "replaceState");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            titleInclude: ["Staff Engineer"],
            nearLocations: [],
            remoteOk: false,
            expandNearbyCities: false,
            nearbyCityWarnings: [],
            dataSources: [],
          }),
        ),
      );
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(replaceSpy).toHaveBeenCalled();
      });
      expect(window.location.pathname).toBe("/dashboard");

      replaceSpy.mockRestore();
    });
  });

  describe("first-save highlight flag for DashboardPage (ticket 772ab97)", () => {
    it("sets the sessionStorage flag on a genuinely first-ever save (configured was false)", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
      expect(window.sessionStorage.getItem(FIRST_SEARCH_PREFS_SAVE_FLAG)).toBeNull();

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(window.sessionStorage.getItem(FIRST_SEARCH_PREFS_SAVE_FLAG)).toBe("1");
    });

    it("does NOT set the flag when the user had already saved preferences before (configured was true)", async () => {
      const saved: SearchPreferencesResponse = {
        titleInclude: ["Staff Engineer"],
        nearLocations: [],
        remoteOk: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
        configured: true,
        expandNearbyCities: false,
        nearbyCityWarnings: [],
      };
      stubApi({ preferences: saved });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(saved)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(window.sessionStorage.getItem(FIRST_SEARCH_PREFS_SAVE_FLAG)).toBeNull();
    });

    it("does not re-set the flag on a SECOND save in the same visit, even if DashboardPage hasn't consumed it yet", async () => {
      stubApi({ preferences: EMPTY_PREFERENCES });

      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      expect(window.sessionStorage.getItem(FIRST_SEARCH_PREFS_SAVE_FLAG)).toBe("1");

      // Simulate the flag NOT having been consumed yet (e.g. DashboardPage
      // hasn't mounted/read it this tick) -- it must still not be set
      // again by a second save in the same visit, because `configured`
      // flips to true locally after the first successful save.
      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "Staff Engineer" } });
      fireEvent.keyDown(titleInput, { key: "Enter" });

      window.sessionStorage.setItem(FIRST_SEARCH_PREFS_SAVE_FLAG, "sentinel-from-first-save");
      const replaceSpy = vi.spyOn(window.history, "replaceState");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            titleInclude: ["Staff Engineer"],
            nearLocations: [],
            remoteOk: false,
            expandNearbyCities: false,
            nearbyCityWarnings: [],
            dataSources: [],
          }),
        ),
      );
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(replaceSpy).toHaveBeenCalled();
      });
      // Untouched by the second save -- still the sentinel this test set,
      // not freshly overwritten with "1".
      expect(window.sessionStorage.getItem(FIRST_SEARCH_PREFS_SAVE_FLAG)).toBe(
        "sentinel-from-first-save",
      );
      replaceSpy.mockRestore();
    });
  });

  describe("resume title suggestions (ticket c025609)", () => {
    /** A suggestion response the test resolves by hand, to control timing. */
    function deferredSuggestions() {
      let resolve: (response: Response) => void = () => {};
      const promise = new Promise<Response>((r) => {
        resolve = r;
      });
      return {
        promise,
        async deliver(titles: string[]) {
          await act(async () => {
            resolve(jsonResponse({ suggestedTitles: titles }));
            await promise;
          });
        },
      };
    }

    async function renderReady() {
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
    }

    function chipTexts(): string[] {
      return screen
        .queryAllByTestId("title-chip")
        .map((chip) => chip.firstChild?.textContent ?? "");
    }

    it("pre-fills suggestions as real, removable chips for a user with no saved titles, and saves what's left", async () => {
      stubApi({ suggestions: ["Software Engineer", "Backend Engineer"] });

      await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Software Engineer", "Backend Engineer"]);
      });
      expect(screen.getByTestId("title-suggestions-note")).toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();

      // Removable exactly like a typed chip.
      fireEvent.click(screen.getByRole("button", { name: "Remove Software Engineer" }));
      expect(chipTexts()).toEqual(["Backend Engineer"]);

      const saveFetch = vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES));
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
      const [, init] = saveFetch.mock.calls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string).titleInclude).toEqual(["Backend Engineer"]);
    });

    it("never overwrites or merges into titles the user already saved", async () => {
      const suggestions = deferredSuggestions();
      stubApi({
        preferences: { ...EMPTY_PREFERENCES, titleInclude: ["Staff Engineer"] },
        suggestions: suggestions.promise,
      });

      await renderReady();
      await suggestions.deliver(["Backend Engineer", "Platform Engineer"]);

      expect(chipTexts()).toEqual(["Staff Engineer"]);
      expect(screen.queryByText("Backend Engineer")).not.toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-note")).not.toBeInTheDocument();
    });

    it("does not overwrite a chip the user typed before suggestions arrived", async () => {
      const suggestions = deferredSuggestions();
      stubApi({ suggestions: suggestions.promise });

      await renderReady();
      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "My Own Title" } });
      fireEvent.keyDown(titleInput, { key: "Enter" });

      await suggestions.deliver(["Backend Engineer"]);

      expect(chipTexts()).toEqual(["My Own Title"]);
    });

    it("does not re-fill a field the user deliberately emptied before suggestions arrived", async () => {
      const suggestions = deferredSuggestions();
      stubApi({ suggestions: suggestions.promise });

      await renderReady();
      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "Temp" } });
      fireEvent.keyDown(titleInput, { key: "Enter" });
      fireEvent.click(screen.getByRole("button", { name: "Remove Temp" }));

      await suggestions.deliver(["Backend Engineer"]);

      expect(chipTexts()).toEqual([]);
    });

    it("renders the whole form immediately while suggestions are still loading, gating only Save (ticket 4c74773)", async () => {
      // Never resolves during this test. Also stubs GET /resumes with one
      // resume (stubApi's own fallback would hand back the preferences
      // body for ANY other URL, including this one, which has no
      // `resumes` field and so resolves to an empty list -- too empty to
      // assert a resume checkbox is enabled below).
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          if (url === SUGGESTIONS_URL) return new Promise<Response>(() => {});
          if (url === RESUMES_URL && (init?.method ?? "GET") === "GET") {
            return Promise.resolve(jsonResponse({ resumes: [makeResume()] }));
          }
          return Promise.resolve(jsonResponse(EMPTY_PREFERENCES));
        }),
      );

      await renderReady();
      await waitFor(() => {
        expect(screen.getByTestId("resume-checkbox-resume-1")).toBeInTheDocument();
      });

      expect(screen.getByTestId("city-chip-input")).toBeInTheDocument();
      expect(screen.getByTestId("city-chip-input")).toBeEnabled();
      expect(screen.getByTestId("remote-ok-checkbox")).toBeInTheDocument();
      expect(screen.getByTestId("remote-ok-checkbox")).toBeEnabled();
      expect(screen.getByTestId("data-source-checkbox-greenhouse")).toBeInTheDocument();
      expect(screen.getByTestId("data-source-checkbox-greenhouse")).toBeEnabled();
      expect(screen.getByTestId("title-chip-input")).toBeInTheDocument();
      expect(screen.getByTestId("title-chip-input")).toBeEnabled();
      expect(screen.getByTestId("min-annual-salary-input")).toBeEnabled();
      expect(screen.getByTestId("resume-checkbox-resume-1")).toBeEnabled();
      // Ticket 4c74773 deliberately changes this from the old
      // `toBeEnabled()` here: Save is now the ONE control gated while
      // analysis is in flight and suggestions haven't rendered yet --
      // being enabled through this exact window (with no visible reason)
      // is precisely the "missed the chip moment" bug Nicole reported.
      // Cities/remote/data sources/titles above stay live, per the
      // ticket's "only Save is gated" scope.
      //
      // This check is a POINT IN TIME, immediately after render, with
      // real (unadvanced) timers -- it asserts "disabled while pending",
      // not "disabled forever". It stays true whether or not the
      // wall-clock backstop below exists, since no time has passed for
      // the backstop to fire. The "disabled forever" failure mode -- a
      // suggestions request that never settles, with no backstop to
      // bound it in wall time -- is covered, and proven, by its own test
      // below with fake timers advanced past the bound.
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();

      const loading = screen.getByTestId("title-suggestions-loading");
      expect(screen.getByTestId("title-card")).toContainElement(loading);
      expect(screen.queryByText("Loading your search preferences...")).not.toBeInTheDocument();
    });

    it("fills the chips in once a slow suggestion fetch completes", async () => {
      const suggestions = deferredSuggestions();
      stubApi({ suggestions: suggestions.promise });

      await renderReady();
      expect(screen.getByTestId("title-suggestions-loading")).toBeInTheDocument();
      expect(chipTexts()).toEqual([]);

      await suggestions.deliver(["Data Engineer"]);

      expect(chipTexts()).toEqual(["Data Engineer"]);
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
    });

    // Through ticket f1e686b, this used to be "pre-fills correctly when
    // suggestions arrive BEFORE the preferences load" -- the two requests
    // fired in parallel, order-independent. Ticket f1e686b removes that
    // independence on purpose: the suggestions fetch now has to know
    // `configured` (only GET /preferences can answer that) before it can
    // decide whether to fetch AT ALL, so it no longer starts until GET
    // /preferences has answered. This test now asserts that ordering
    // directly, instead of the race it used to cover.
    it("does not call GET /preferences/suggested-titles until GET /preferences has answered, then still pre-fills", async () => {
      let resolvePreferences: (response: Response) => void = () => {};
      const preferencesPromise = new Promise<Response>((r) => {
        resolvePreferences = r;
      });
      const suggestionsFetched = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url === SUGGESTIONS_URL) {
            suggestionsFetched();
            return Promise.resolve(jsonResponse({ suggestedTitles: ["Backend Engineer"] }));
          }
          // ticket bcbb1ee: PreferencesPage now also fetches GET
          // /auth/session, in parallel with GET /preferences, to key its
          // draft persistence. Given its own branch (a fresh Response
          // every call) rather than falling into the `preferencesPromise`
          // branch below -- that promise resolves to ONE Response object
          // shared across every call that falls through to it, and a
          // Response body can only be read once; a second, unrelated
          // consumer of the same object would throw on its own
          // `.json()` call.
          if (url === "/api/auth/session") {
            return Promise.resolve(jsonResponse({ user: { id: "user-1", email: "a@test.com" } }));
          }
          return preferencesPromise;
        }),
      );

      render(<PreferencesPage />);
      // Give the suggestions fetch every chance to have fired already, if
      // it were (wrongly) still independent of GET /preferences.
      await act(async () => {
        await Promise.resolve();
      });
      expect(suggestionsFetched).not.toHaveBeenCalled();

      await act(async () => {
        resolvePreferences(jsonResponse(EMPTY_PREFERENCES));
        await preferencesPromise;
      });

      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer"]);
      });
      expect(suggestionsFetched).toHaveBeenCalledTimes(1);
    });

    it("never fetches or pre-fills suggestions for a user who saved an intentionally empty title list (ticket f1e686b)", async () => {
      const suggestionsFetched = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url === SUGGESTIONS_URL) {
            suggestionsFetched();
            return Promise.resolve(jsonResponse({ suggestedTitles: ["Should Not Reappear"] }));
          }
          return Promise.resolve(jsonResponse(CLEARED_AND_SAVED_PREFERENCES));
        }),
      );

      await renderReady();
      // Nothing to await on the suggestions side (the fetch must never
      // happen), so just let any pending microtasks flush before asserting
      // the negative.
      await act(async () => {
        await Promise.resolve();
      });

      expect(suggestionsFetched).not.toHaveBeenCalled();
      expect(chipTexts()).toEqual([]);
      expect(screen.queryByTestId("title-suggestions-note")).not.toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
    });

    it("keeps a returning user's saved non-empty titles, and never fetches suggestions for them either (ticket f1e686b regression)", async () => {
      const suggestionsFetched = vi.fn();
      const saved: SearchPreferencesResponse = {
        titleInclude: ["Staff Engineer"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        nearbyCityWarnings: [],
        dataSources: [],
        minAnnualSalaryUsd: null,
        configured: true,
      };
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url === SUGGESTIONS_URL) {
            suggestionsFetched();
            return Promise.resolve(jsonResponse({ suggestedTitles: ["Should Not Appear"] }));
          }
          return Promise.resolve(jsonResponse(saved));
        }),
      );

      await renderReady();
      await act(async () => {
        await Promise.resolve();
      });

      expect(chipTexts()).toEqual(["Staff Engineer"]);
      expect(suggestionsFetched).not.toHaveBeenCalled();
    });

    it.each([
      ["an empty list", () => jsonResponse({ suggestedTitles: [] })],
      ["a server error", () => new Response(null, { status: 500 })],
      ["a 401", () => new Response(null, { status: 401 })],
      ["a malformed body", () => jsonResponse({ suggestedTitles: [1, 2] })],
    ])(
      "treats %s as 'no suggestions': blank chips, no error, no loading state",
      async (_label, make) => {
        stubApi({ suggestions: make() });

        await renderReady();
        await waitFor(() => {
          expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
        });

        expect(chipTexts()).toEqual([]);
        expect(screen.queryByTestId("title-suggestions-note")).not.toBeInTheDocument();
        expect(screen.queryByTestId("preferences-error")).not.toBeInTheDocument();
        expect(window.location.pathname).toBe("/preferences");
      },
    );

    it("treats a network failure on the suggestion fetch as 'no suggestions'", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url === SUGGESTIONS_URL
            ? Promise.reject(new TypeError("Failed to fetch"))
            : Promise.resolve(jsonResponse(EMPTY_PREFERENCES)),
        ),
      );

      await renderReady();
      await waitFor(() => {
        expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
      });
      expect(chipTexts()).toEqual([]);
      expect(screen.queryByTestId("preferences-error")).not.toBeInTheDocument();
    });

    it("renders the resume section immediately above job titles, after every other field and just before Save (ticket adafdf7)", async () => {
      stubApi();
      await renderReady();

      const resumeCard = screen.getByTestId("resume-selection-card");
      const titleCard = screen.getByTestId("title-card");
      const follows = (earlier: HTMLElement, later: HTMLElement) =>
        Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

      expect(follows(screen.getByTestId("city-chip-input"), resumeCard)).toBe(true);
      expect(follows(screen.getByTestId("remote-ok-checkbox"), resumeCard)).toBe(true);
      expect(follows(screen.getByTestId("data-source-checkbox-usajobs"), resumeCard)).toBe(true);
      expect(follows(resumeCard, titleCard)).toBe(true);
      expect(follows(titleCard, screen.getByTestId("save-preferences-button"))).toBe(true);
      // Ticket adafdf7 (item 1 of design df070c1): resume now renders
      // immediately above job titles, with nothing else between them, so
      // the titles the resume generates read directly below it. Job
      // titles is still the last field before the save row -- see the
      // "deliberately the LAST field" comment above the title Card in
      // PreferencesPage.tsx. After this reorder it is last both on
      // screen and among savePreferences's own fields, so that comment
      // still holds as written (on main, the Resume card rendered below
      // it, so the comment was arguably less true before this change
      // than after).
      expect(resumeCard.nextElementSibling).toBe(titleCard);
      expect(titleCard.nextElementSibling).toContainElement(
        screen.getByTestId("save-preferences-button"),
      );
    });
  });

  describe("re-fetching suggestions while analysis is pending (ticket c025609)", () => {
    const BOUND_MS = SUGGESTION_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0);

    beforeEach(() => {
      // Fake timers that still advance with real time, so Testing
      // Library's waitFor keeps working; the backoff is skipped through
      // explicitly with advance().
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    /**
     * Stubs fetch so successive suggestion requests answer the given
     * responses in order (the last one repeats), and counts them.
     */
    function stubPendingApi(
      sequence: { suggestedTitles: string[]; pending: boolean }[],
      preferences: SearchPreferencesResponse = EMPTY_PREFERENCES,
    ) {
      let suggestionCalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url === SUGGESTIONS_URL) {
            const body = sequence[Math.min(suggestionCalls, sequence.length - 1)];
            suggestionCalls += 1;
            return Promise.resolve(jsonResponse(body));
          }
          return Promise.resolve(jsonResponse(preferences));
        }),
      );
      return { suggestionCalls: () => suggestionCalls };
    }

    async function renderReady() {
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
    }

    function chipTexts(): string[] {
      return screen
        .queryAllByTestId("title-chip")
        .map((chip) => chip.firstChild?.textContent ?? "");
    }

    it("the first-time scenario: keeps asking while pending, pre-fills when titles arrive, then stops asking", async () => {
      const api = stubPendingApi([
        { suggestedTitles: [], pending: true },
        { suggestedTitles: [], pending: true },
        { suggestedTitles: ["Backend Engineer", "Platform Engineer"], pending: false },
      ]);

      await renderReady();
      expect(api.suggestionCalls()).toBe(1);
      // Still waiting: the field shows the loading state, not blank-and-done.
      expect(screen.getByTestId("title-suggestions-loading")).toBeInTheDocument();
      expect(chipTexts()).toEqual([]);

      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
      expect(api.suggestionCalls()).toBe(2);
      await advance(SUGGESTION_RETRY_DELAYS_MS[1]);
      expect(api.suggestionCalls()).toBe(3);

      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      });
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();

      await advance(BOUND_MS * 2);
      expect(api.suggestionCalls()).toBe(3);
    });

    it("stops at the bound when analysis never finishes: blank chips, no loading state, no more requests", async () => {
      const api = stubPendingApi([{ suggestedTitles: [], pending: true }]);

      await renderReady();
      await advance(BOUND_MS);

      // The first request plus one per scheduled retry -- and no more.
      expect(api.suggestionCalls()).toBe(1 + SUGGESTION_RETRY_DELAYS_MS.length);
      await waitFor(() => {
        expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
      });
      expect(chipTexts()).toEqual([]);

      await advance(BOUND_MS * 2);
      expect(api.suggestionCalls()).toBe(1 + SUGGESTION_RETRY_DELAYS_MS.length);
    });

    it("an uncommitted keystroke hides the loading indicator (titlesTouched's own Save-gate job) but no longer stops the retry loop or blocks pre-fill (ticket d1cf7b0 fix)", async () => {
      // Before ticket d1cf7b0, this same keystroke also set
      // titlesTouchedRef, which back then was the ONLY signal
      // `prefillStillPossible` and the pre-fill effect's guard read --
      // so the loop below would have stopped after the first call and
      // "Backend Engineer" would never have arrived. That was the bug:
      // an uncommitted keystroke is not a decision about the field, and
      // must not permanently suppress a resume's suggestions. Only
      // `titlesTouched` itself still reacts to this keystroke now,
      // and only for the one job that's still its own: hiding the
      // "Looking at your resume..." indicator and the Save-button gate
      // immediately (suggestionsLoading, unchanged by this ticket).
      const api = stubPendingApi([
        { suggestedTitles: [], pending: true },
        { suggestedTitles: ["Backend Engineer"], pending: false },
      ]);

      await renderReady();
      expect(api.suggestionCalls()).toBe(1);

      fireEvent.change(screen.getByTestId("title-chip-input"), { target: { value: "My Own" } });
      // The loading state goes away immediately, not at the next retry
      // -- titlesTouched's Save-gate job, untouched by this ticket.
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();

      await advance(BOUND_MS);
      // The retry loop kept going and the suggestion still pre-filled.
      expect(api.suggestionCalls()).toBe(2);
      expect(chipTexts()).toEqual(["Backend Engineer"]);
      // The half-typed, uncommitted text is untouched either way -- it
      // lives in ChipInput's own local draft state, independent of
      // titleInclude, so pre-filling a chip next to it never clobbers it.
      expect((screen.getByTestId("title-chip-input") as HTMLInputElement).value).toBe("My Own");
    });

    it("stops asking once the user adds a chip themselves", async () => {
      const api = stubPendingApi([
        { suggestedTitles: [], pending: true },
        { suggestedTitles: ["Backend Engineer"], pending: false },
      ]);

      await renderReady();
      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "My Own" } });
      fireEvent.keyDown(titleInput, { key: "Enter" });

      await advance(BOUND_MS);
      expect(api.suggestionCalls()).toBe(1);
      expect(chipTexts()).toEqual(["My Own"]);
    });

    it("does not keep asking for a user who already has saved titles", async () => {
      const api = stubPendingApi([{ suggestedTitles: [], pending: true }], {
        ...EMPTY_PREFERENCES,
        titleInclude: ["Staff Engineer"],
      });

      await renderReady();
      await advance(BOUND_MS);

      expect(api.suggestionCalls()).toBe(1);
      expect(chipTexts()).toEqual(["Staff Engineer"]);
    });

    it("asks exactly once when the server says nothing is pending", async () => {
      const api = stubPendingApi([{ suggestedTitles: [], pending: false }]);

      await renderReady();
      await advance(BOUND_MS);

      expect(api.suggestionCalls()).toBe(1);
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
    });

    it("stops asking when a retry fails", async () => {
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url === SUGGESTIONS_URL) {
            calls += 1;
            return Promise.resolve(
              calls === 1
                ? jsonResponse({ suggestedTitles: [], pending: true })
                : new Response(null, { status: 500 }),
            );
          }
          return Promise.resolve(jsonResponse(EMPTY_PREFERENCES));
        }),
      );

      await renderReady();
      await advance(BOUND_MS);

      expect(calls).toBe(2);
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
      expect(screen.queryByTestId("preferences-error")).not.toBeInTheDocument();
    });

    it("stops asking when the page unmounts", async () => {
      const api = stubPendingApi([{ suggestedTitles: [], pending: true }]);

      render(<PreferencesPage />).unmount();
      await advance(BOUND_MS);

      expect(api.suggestionCalls()).toBeLessThanOrEqual(1);
    });
  });

  // --------------------------------------------------------------------
  // Gating "Save search preferences" while title suggestions are pending
  // (ticket 4c74773). Nicole's dogfooding: saving redirects straight to
  // the dashboard (ticket 95b350a), so a user who finishes the form and
  // clicks Save before the chips render never sees them. THE BUTTON MUST
  // NEVER BE PERMANENTLY STUCK -- each re-enable path (suggestions
  // arrive, the analysis fails, the retry window exhausts, or there was
  // never an analysis in flight) gets its own assertion below, rather
  // than one combined test that could pass for the wrong reason.
  // --------------------------------------------------------------------
  describe("gating Save while title suggestions are pending (ticket 4c74773)", () => {
    const BOUND_MS = SUGGESTION_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0);

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    // Same shape as the stubPendingApi helper in the describe block
    // above -- duplicated rather than hoisted, matching this file's
    // existing pattern of each describe owning its own fetch stub (see
    // e.g. stubResumeApi vs. stubApi).
    function stubPendingApi(
      sequence: { suggestedTitles: string[]; pending: boolean }[],
      preferences: SearchPreferencesResponse = EMPTY_PREFERENCES,
    ) {
      let suggestionCalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url === SUGGESTIONS_URL) {
            const body = sequence[Math.min(suggestionCalls, sequence.length - 1)];
            suggestionCalls += 1;
            return Promise.resolve(jsonResponse(body));
          }
          return Promise.resolve(jsonResponse(preferences));
        }),
      );
      return { suggestionCalls: () => suggestionCalls };
    }

    async function renderReady() {
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
    }

    it("disables Save with a visible reason, setting the ~10s expectation, while analysis is in flight", async () => {
      stubPendingApi([{ suggestedTitles: [], pending: true }]);

      await renderReady();

      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();
      // Visible on screen -- not just present in the DOM but hidden, and
      // not just available to assistive tech (that's the next test).
      const reason = screen.getByTestId("save-preferences-pending-reason");
      expect(reason).toBeVisible();
      expect(reason).toHaveTextContent(/usually about 10 seconds/i);
    });

    it("ticket 1251388: shows a spinner inside the Save button while gated, bound to the exact same flag as the disabled state", async () => {
      stubPendingApi([{ suggestedTitles: [], pending: true }]);

      await renderReady();

      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();
      const spinner = screen.getByTestId("save-preferences-spinner");
      // jsdom cannot observe the CSS animation actually running, so this
      // asserts on the element and its classes rather than on motion:
      // animate-spin is the visible spin itself, and motion-reduce:
      // animate-none is Tailwind's built-in `prefers-reduced-motion:
      // reduce` media-query variant that overrides it -- present
      // statically on the element regardless of the viewer's OS setting,
      // which is what makes it assertable here at all.
      expect(spinner.className).toContain("animate-spin");
      expect(spinner.className).toContain("motion-reduce:animate-none");
    });

    it("makes the disabled button's reason reachable the way a screen reader would resolve it", async () => {
      stubPendingApi([{ suggestedTitles: [], pending: true }]);

      await renderReady();

      // toHaveAccessibleDescription resolves aria-describedby the same
      // way a user agent does (falling through to aria-label/title if
      // there were no describedby) -- a dangling id reference, or a
      // removed attribute, fails this even though a data-testid lookup
      // of the reason text alone would not.
      expect(screen.getByTestId("save-preferences-button")).toHaveAccessibleDescription(
        /usually about 10 seconds/i,
      );
    });

    it("enables Save once title suggestions render", async () => {
      const api = stubPendingApi([
        { suggestedTitles: [], pending: true },
        { suggestedTitles: ["Backend Engineer"], pending: false },
      ]);

      await renderReady();
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();

      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
      expect(api.suggestionCalls()).toBe(2);

      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      });
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      // ticket 1251388: the spinner must go with the gate on every
      // release path, titles-arrive included -- not outlive it.
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();
    });

    it("enables Save when the analysis fails outright, and a save actually succeeds", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url === SUGGESTIONS_URL
            ? Promise.resolve(new Response(null, { status: 500 }))
            : Promise.resolve(jsonResponse(EMPTY_PREFERENCES)),
        ),
      );

      await renderReady();

      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      });
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      // ticket 1251388: the analysis failing outright is a release path
      // too -- the spinner must not survive it.
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();

      // Not just that the attribute is gone -- the user who already typed
      // their preferences can actually save them now.
      const saved: SearchPreferencesResponse = { ...EMPTY_PREFERENCES, configured: true };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(saved)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
    });

    it("enables Save when the retry window exhausts with no suggestions", async () => {
      const api = stubPendingApi([{ suggestedTitles: [], pending: true }]);

      await renderReady();
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();

      await advance(BOUND_MS);

      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      });
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      // Not just "Save ended up enabled" -- that's also what a fetch
      // failure or a stray pending:false would produce, for the wrong
      // reason, with the same green assertions above. Pin WHY: the retry
      // loop actually ran its full schedule (the initial request plus one
      // retry per entry in SUGGESTION_RETRY_DELAYS_MS), exactly matching
      // the pre-existing assertion of this same shape near line 1847
      // above for the identical "stops at the bound" scenario.
      expect(api.suggestionCalls()).toBe(1 + SUGGESTION_RETRY_DELAYS_MS.length);
      // ticket 1251388: the retry window exhausting is a release path too.
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();
    });

    it("never disables Save at all when no analysis is in flight (behaves exactly as today)", async () => {
      // A user who already has saved titles -- GET /preferences answers
      // with a non-empty titleInclude, so there is nothing for the
      // suggestions loop to pre-fill and it never starts polling at all
      // (see prefillStillPossible in the suggestions effect).
      stubPendingApi([{ suggestedTitles: [], pending: true }], {
        ...EMPTY_PREFERENCES,
        titleInclude: ["Staff Engineer"],
        configured: true,
      });

      await renderReady();

      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      // ticket 1251388: no analysis in flight means no spinner either.
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();
    });

    it("never disables Save for a returning user who deliberately saved an empty title list (configured, titleInclude: [])", async () => {
      // CLEARED_AND_SAVED_PREFERENCES (design ticket 56050f5): `configured`
      // is true with an EMPTY titleInclude -- the user saw suggested
      // chips once, removed every one, and saved that on purpose. The
      // suggestions effect's own `configured` short-circuit (above
      // `prefillStillPossible`) must take this branch regardless of
      // titleInclude's length, so this is a distinct case from both the
      // non-empty-titleInclude test above (which could short-circuit on
      // `titleInclude.length === 0` being false and never reach the
      // `configured` check at all) and EMPTY_PREFERENCES (which is NOT
      // configured and starts a real polling loop).
      stubPendingApi([{ suggestedTitles: [], pending: true }], CLEARED_AND_SAVED_PREFERENCES);

      await renderReady();

      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
      // ticket 1251388: a deliberately-cleared, already-configured user
      // never saw the gate, so never sees the spinner either.
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();
    });

    it("re-enables Save via the wall-clock backstop when a suggestions request never settles at all (required fix 1)", async () => {
      // Not "the retry window exhausts with no suggestions" above -- that
      // scenario gets an ANSWER each time (pending: true) and exhausts the
      // SCHEDULE. This is the different failure the schedule cannot catch:
      // a single getSuggestedTitles() call that never resolves or rejects
      // (a resumed sleeping laptop, a dead-but-open keep-alive socket, a
      // captive portal, a hung body read). SUGGESTION_RETRY_DELAYS_MS
      // bounds the GAPS BETWEEN answers, not how long any one answer may
      // take, and getSuggestedTitles has no AbortController/deadline of
      // its own -- so without a backstop that is independent of the
      // retry loop, `suggestedTitles` stays `null` forever and Save stays
      // disabled forever. Advancing well past BOUND_MS (15x, matching the
      // reviewer's own 600,000ms proof) and asserting Save becomes
      // enabled is what makes this test fail without the backstop.
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url === SUGGESTIONS_URL
            ? new Promise<Response>(() => {})
            : Promise.resolve(jsonResponse(EMPTY_PREFERENCES)),
        ),
      );

      await renderReady();
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();
      // ticket 1251388: spinner on from the start, same as the disabled
      // state -- same flag, same moment.
      expect(screen.getByTestId("save-preferences-spinner")).toBeInTheDocument();

      await advance(BOUND_MS * 15);

      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      });
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      // ticket 1251388: the wall-clock backstop is the release path this
      // ticket calls out explicitly -- a spinner that outlived the
      // backstop (because it was driven by separate state) is the exact
      // failure mode to avoid. It must be gone the instant the backstop
      // releases the gate, not merely "eventually".
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();
    });

    it("an uncommitted keystroke followed by a suggestions request that never settles still releases Save via the wall-clock backstop, with no leaked timer (ticket d1cf7b0, required fix F1)", async () => {
      // THE PROOF ticket d1cf7b0 was missing. The suppression swap in
      // that ticket (prefillStillPossible now reads
      // titlesEmptiedByUserRef, not titlesTouchedRef) makes the
      // suggestions retry loop MORE PERMISSIVE after an uncommitted
      // keystroke than it used to be: before that ticket, the same
      // keystroke set titlesTouchedRef and made prefillStillPossible
      // return false, ending the loop early (`setSuggestedTitles([])`)
      // instead of letting it run its full course. That means
      // `suggestedTitles` can now stay `null` for LONGER after a
      // keystroke than before -- and `suggestedTitles === null` is one
      // of `suggestionsLoading`'s two conjuncts (the same flag that
      // disables Save). The reason this is still safe is a four-step
      // argument (markTitlesTouched runs before the setter inside
      // handleTitleChange; the draft restore sets the ref and the state
      // together; every case where the loop is now more permissive is
      // therefore already a case where `titlesTouched` is true; `true`
      // kills `suggestionsLoading`'s OTHER conjunct regardless of how
      // long `suggestedTitles` stays null) -- and a four-step argument
      // is exactly what this project's own history says to test, not
      // trust: the Save gate has survived five prior reviews on this
      // exact property for that reason.
      //
      // Same hung-fetch technique as the backstop test immediately
      // above (no AbortController/deadline on getSuggestedTitles, so a
      // request that never resolves or rejects can only be released by
      // the independent wall-clock gateBackstop) -- with an uncommitted
      // keystroke typed first, which is the one new way this ticket
      // lets the loop stay alive longer than it used to.
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url === SUGGESTIONS_URL
            ? new Promise<Response>(() => {})
            : Promise.resolve(jsonResponse(EMPTY_PREFERENCES)),
        ),
      );

      await renderReady();
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();

      fireEvent.change(screen.getByTestId("title-chip-input"), { target: { value: "s" } });

      // Enabled immediately -- titlesTouched's own, UNCHANGED Save-gate
      // job (suggestionsLoading's second conjunct), independent of
      // whether the retry loop itself is still running underneath.
      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();

      // 600,000ms: the same long-horizon bound this project's prior
      // never-stuck proofs use (ticket 5d018d4's own "NEVER leaves Save
      // stuck disabled" tests above, ~14.6x the retry schedule). Save
      // must stay enabled THROUGHOUT, not just at the two endpoints.
      await advance(600_000);

      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
      // No timer is left running in the background -- the hung fetch
      // never produced a second loop iteration (there was never a
      // result to react to), and the mount-time gateBackstop fired
      // exactly once and is gone, same as the backstop test above.
      expect(vi.getTimerCount()).toBe(0);
    });

    it("pins titlesTouched as a Save re-enable path: one keystroke in the title field mid-analysis re-enables Save (required fix 2 -- correct, must not change)", async () => {
      // This is NOT a bug and must not be "fixed" by a future refactor.
      // That same keystroke cancels the suggestions fetch outright,
      // upstream and pre-existing (prefillStillPossible =
      // !titlesTouchedRef.current && ..., ticket c025609): polling stops
      // at the next check and the pre-fill effect refuses to touch a
      // touched field even if titles do arrive later. So after this
      // keystroke there are no suggestions left to miss, and holding Save
      // disabled would show a reason ("Finding title suggestions...")
      // that is no longer true -- nothing is going to render into this
      // field now, touched or not.
      stubPendingApi([{ suggestedTitles: [], pending: true }]);

      await renderReady();
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();
      expect(screen.getByTestId("title-suggestions-loading")).toBeInTheDocument();
      expect(screen.getByTestId("save-preferences-spinner")).toBeInTheDocument();

      fireEvent.change(screen.getByTestId("title-chip-input"), {
        target: { value: "Staff Eng" },
      });

      expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
      // ticket 1251388: a touch-triggered release is also a release path.
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();
    });
  });

  // --------------------------------------------------------------------
  // A resume added ON the preferences page (ticket 5d018d4). Ticket
  // 4c74773's scope item 5 claimed this case and did not deliver it:
  // Nicole hit it within minutes of that merge, saved ungated, and never
  // saw the five new titles her second resume produced. Two independent
  // causes, both pinned below:
  //   (a) the suggestions effect was keyed on [loadState, configured]
  //       alone, so once the mount-time loop had ended, a resume added
  //       here started a server-side analysis NOTHING was polling for;
  //   (b) the gate flag required an EMPTY title field, so it was
  //       structurally false forever once any chips existed -- fixing (a)
  //       alone would have changed nothing about Save.
  // These tests therefore assert the poll AND the gate, including for a
  // field that is already full of the first resume's chips, which is the
  // case the old flag could not express.
  // --------------------------------------------------------------------
  describe("a resume added ON the preferences page (ticket 5d018d4)", () => {
    const BOUND_MS = SUGGESTION_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0);

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }

    /**
     * A fetch stub whose GET /preferences/suggested-titles answers out of
     * MUTABLE server state rather than a canned sequence, because the two
     * facts this ticket turns on are both properties of that endpoint's
     * real behaviour (apps/api/src/preferences/routes.ts):
     *
     *  1. It answers the UNION of every analysed resume's titles. While
     *     resume 2 is being analysed it therefore keeps answering resume
     *     1's titles with `pending: true` -- a NON-EMPTY answer that means
     *     "still working". A canned sequence of empty-then-full bodies
     *     would quietly hide that, and it is exactly what made the gate
     *     release instantly for a later resume.
     *  2. `pending` is true while any of the user's unanalysed resumes is
     *     being analysed in-process, and POST /resumes claims that
     *     synchronously inside schedule() BEFORE it answers -- so the
     *     first poll after a successful upload already sees it. The POST
     *     handler below flips `pending` for the same reason, instead of
     *     leaving the test to simulate a server-side fact the client is
     *     entitled to rely on.
     *
     * `finishAnalysis` is the other half: the analysis stored its titles,
     * so the union now carries them and `pending` drops.
     */
    function stubAnalysisApi(
      initial: { suggestedTitles: string[]; pending: boolean },
      options: {
        preferences?: SearchPreferencesResponse;
        /** 1-based call index from which the suggestions fetch never settles. */
        hangFromCall?: number;
        /** 1-based call index from which the suggestions fetch answers 500. */
        failFromCall?: number;
        /** Status for POST /resumes, when it must fail (no analysis starts). */
        uploadStatus?: number;
        // ticket b5ab1b8: opt-in, same reasoning as stubApi's own option
        // above -- only the draft-persistence tests need GET /auth/session
        // to answer with a real user id at all.
        sessionUserId?: string;
      } = {},
    ) {
      const server = { ...initial };
      let suggestionCalls = 0;
      let uploads = 0;
      const fetchMock = vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();

        if (url === SESSION_URL && options.sessionUserId !== undefined) {
          return Promise.resolve(
            jsonResponse({ user: { id: options.sessionUserId, email: "test@example.com" } }),
          );
        }

        if (url === SUGGESTIONS_URL) {
          suggestionCalls += 1;
          if (options.hangFromCall !== undefined && suggestionCalls >= options.hangFromCall) {
            return new Promise<Response>(() => {});
          }
          if (options.failFromCall !== undefined && suggestionCalls >= options.failFromCall) {
            return Promise.resolve(jsonResponse({ error: "internal" }, 500));
          }
          return Promise.resolve(
            jsonResponse({ suggestedTitles: server.suggestedTitles, pending: server.pending }),
          );
        }

        if (url === RESUMES_URL && method === "GET") {
          return Promise.resolve(jsonResponse({ resumes: [] }));
        }

        if (url === RESUMES_URL && method === "POST") {
          if (options.uploadStatus !== undefined) {
            return Promise.resolve(
              jsonResponse(
                {
                  statusCode: options.uploadStatus,
                  code: "FST_REQ_FILE_TOO_LARGE",
                  error: "Payload Too Large",
                  message: "request file too large, please check multipart config",
                },
                options.uploadStatus,
              ),
            );
          }
          uploads += 1;
          // See 2. above -- the analysis is already claimed by the time
          // the client sees this response.
          server.pending = true;
          return Promise.resolve(
            jsonResponse(makeResume({ id: `added-resume-${uploads}`, name: `Resume ${uploads}` })),
          );
        }

        return Promise.resolve(jsonResponse(options.preferences ?? EMPTY_PREFERENCES));
      });
      vi.stubGlobal("fetch", fetchMock);
      return {
        suggestionCalls: () => suggestionCalls,
        finishAnalysis(titles: string[]) {
          server.suggestedTitles = titles;
          server.pending = false;
        },
      };
    }

    async function renderReady() {
      const mounted = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("add-resume-submit")).toBeInTheDocument();
      });
      return mounted;
    }

    /** Uploads one resume through the page's own "Add a resume" form. */
    async function addResumeOnPage(expectedRowCount: number) {
      const file = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
      fireEvent.change(screen.getByTestId("add-resume-file-input"), {
        target: { files: [file] },
      });
      fireEvent.click(screen.getByTestId("add-resume-submit"));
      await waitFor(() => {
        expect(screen.getAllByTestId(/^resume-row-/)).toHaveLength(expectedRowCount);
      });
    }

    function chipTexts(): string[] {
      return screen
        .queryAllByTestId("title-chip")
        .map((chip) => chip.firstChild?.textContent ?? "");
    }

    function saveButton(): HTMLElement {
      return screen.getByTestId("save-preferences-button");
    }

    it("polls for the analysis, gates Save with its reason, and renders the chips -- for a resume added here AFTER the mount-time loop already ended", async () => {
      // The exact failing timeline from the ticket. Mount answers
      // pending:false with nothing to suggest, so the mount-time loop ends
      // on its first answer and Save is live -- the state Nicole's page
      // was in at 02:50:23, before she uploaded resume 2 at 02:50:40.
      const api = stubAnalysisApi({ suggestedTitles: [], pending: false });
      await renderReady();
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(1);
      });
      expect(saveButton()).not.toBeDisabled();

      await addResumeOnPage(1);

      // Re-armed: a poll goes out at once (on main, 02:50:40..50 saw NO
      // POLLS AT ALL), and Save is gated with the visible reason 4c74773
      // requires. Both awaited, not asserted bare: the gate flips in the
      // same commit as the resume row addResumeOnPage waits for, while
      // the poll is issued by the effect React runs after that commit.
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(2);
      });
      const reason = screen.getByTestId("save-preferences-pending-reason");
      expect(reason).toBeVisible();
      expect(reason).toHaveTextContent(/usually about 10 seconds/i);
      expect(saveButton()).toHaveAccessibleDescription(/usually about 10 seconds/i);

      // Keeps asking while the analysis runs, on the same ~2s cadence.
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
      expect(api.suggestionCalls()).toBe(3);
      expect(saveButton()).toBeDisabled();

      // Her resume-2 titles, stored at 02:50:53 -- 3s after she had
      // already saved and been redirected away on main.
      api.finishAnalysis(["Business Systems Analyst", "Operations Analyst"]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[1]);

      await waitFor(() => {
        expect(chipTexts()).toEqual(["Business Systems Analyst", "Operations Analyst"]);
      });
      expect(saveButton()).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
    });

    it("gates Save for a later resume even though the field is ALREADY full of the first resume's chips, and keeps polling through a non-empty pending answer", async () => {
      // Cause (b). Nicole: "it appeared that the chips from the first
      // resume were there" -- and on main that alone made the gate
      // impossible, since it required titleInclude to be empty. It also
      // makes every poll answer non-empty from here on, which the loop's
      // old `titles.length === 0` condition read as "done".
      const api = stubAnalysisApi({
        suggestedTitles: ["Backend Engineer", "Platform Engineer"],
        pending: false,
      });
      await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      });
      expect(saveButton()).not.toBeDisabled();

      await addResumeOnPage(1);

      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });
      // Gated WITH chips present: the two were mutually exclusive before.
      expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      // And the field says so too, for the same reason the button does --
      // the two share one flag.
      expect(screen.getByTestId("title-suggestions-loading")).toBeInTheDocument();

      // One poll on mount, one the upload armed.
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(2);
      });
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[1]);
      expect(api.suggestionCalls()).toBe(4);
      expect(saveButton()).toBeDisabled();

      api.finishAnalysis([
        "Backend Engineer",
        "Platform Engineer",
        "Operations Analyst",
        "Management Analyst",
      ]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[2]);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      // Ticket b5ab1b8, Nicole's decision: the two original chips are
      // UNTOUCHED (still first, still in order), and the two genuinely
      // new titles from this second resume are additively appended --
      // not merged silently, not held back for accept/dismiss.
      await waitFor(() => {
        expect(chipTexts()).toEqual([
          "Backend Engineer",
          "Platform Engineer",
          "Operations Analyst",
          "Management Analyst",
        ]);
      });
      // Only the two new ones carry a "just added from <resume>" marker,
      // naming the resume that was added on this page (the default name
      // for the first resume added here, "Resume 1") -- the original two
      // chips are indistinguishable from any other chip, exactly as they
      // were before this add.
      const notes = screen.getAllByTestId("title-chip-note").map((el) => el.textContent);
      expect(notes).toEqual(["· just added from Resume 1", "· just added from Resume 1"]);
    });

    it("attributes the merged titles to the resume's OWN given name, not a generic placeholder (ticket b5ab1b8)", async () => {
      const api = stubAnalysisApi({ suggestedTitles: ["Backend Engineer"], pending: false });
      await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer"]);
      });

      // Names this resume something other than the page's own "Resume N"
      // default, to prove the attribution reads back whatever the user
      // actually typed for THIS resume, not a hardcoded label.
      fireEvent.change(screen.getByTestId("add-resume-name-input"), {
        target: { value: "My Old Day Job Resume" },
      });
      await addResumeOnPage(1);
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });

      api.finishAnalysis(["Backend Engineer", "Data Analyst"]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer", "Data Analyst"]);
      });
      expect(screen.getByTestId("title-chip-note")).toHaveTextContent(
        "· just added from My Old Day Job Resume",
      );
    });

    it("does not resurrect a title the user removed THIS SESSION, even though the server's union still includes it (no save has happened yet to record a formal f1e686b/43b1ee8 dismissal)", async () => {
      // The one reachable form of "never resurrect a cleared title" for
      // THIS merge path -- as of ticket b5ab1b8, and NO LONGER THE ONLY
      // ONE as of df070c1, which made a configured user's added resume
      // reach this same branch (see the nested describe below, and its
      // deliberately-deleted-title test). When this test was written a
      // formal, server-recorded dismissal only existed after a save, and
      // a save made the user `configured`, which permanently skipped
      // suggestions altogether -- so this branch could only ever run for
      // a user who had never saved, i.e. one for whom no title had ever
      // been through that formal mechanism. This test's own scenario is
      // unchanged and still unconfigured.
      // What protects a title removed IN THIS SESSION, before any save,
      // is previousSuggestedTitlesRef's diff-against-the-last-answer
      // (see its own comment in PreferencesPage.tsx): a title already
      // present in a PREVIOUS answer is never treated as "new" again just
      // because its chip was removed.
      const api = stubAnalysisApi({
        suggestedTitles: ["Backend Engineer", "Platform Engineer"],
        pending: false,
      });
      await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      });

      fireEvent.click(screen.getByRole("button", { name: "Remove Platform Engineer" }));
      expect(chipTexts()).toEqual(["Backend Engineer"]);

      await addResumeOnPage(1);
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });

      // The server's union is unchanged (it has no concept of an
      // unsaved, in-session removal) plus one genuinely new title.
      api.finishAnalysis(["Backend Engineer", "Platform Engineer", "Operations Analyst"]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      // Only the genuinely new title is added. "Platform Engineer" stays
      // gone -- it was already in the previous answer, so it is never
      // "new" again.
      expect(chipTexts()).toEqual(["Backend Engineer", "Operations Analyst"]);
      expect(screen.queryByText("Platform Engineer")).not.toBeInTheDocument();
      expect(api.suggestionCalls()).toBeGreaterThan(0);
    });

    it("merges nothing and marks nothing when the later resume's analysis has no genuinely new titles to offer", async () => {
      // Guards against a careless implementation that always writes
      // newlyAddedTitles/titleInclude even when toAdd is empty -- that
      // would still be additive-only (no removal), but it would trip the
      // auto-persist effect (ticket bcbb1ee) for no real change, and it
      // would leave a stale, empty-looking render path untested.
      const api = stubAnalysisApi({
        suggestedTitles: ["Backend Engineer", "Platform Engineer"],
        pending: false,
      });
      await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      });

      await addResumeOnPage(1);
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });

      // The second resume's analysis offers nothing beyond what the
      // first already did.
      api.finishAnalysis(["Backend Engineer", "Platform Engineer"]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      expect(screen.queryByTestId("title-chip-note")).not.toBeInTheDocument();
      expect(api.suggestionCalls()).toBeGreaterThan(0);
    });

    it("a draft restore survives a reload WITH the just-added marker intact, naming the same resume (ticket b5ab1b8)", async () => {
      const api = stubAnalysisApi(
        { suggestedTitles: ["Backend Engineer", "Platform Engineer"], pending: false },
        { sessionUserId: "user-1" },
      );
      const firstMount = await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      });

      await addResumeOnPage(1);
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });

      api.finishAnalysis(["Backend Engineer", "Platform Engineer", "Operations Analyst"]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

      await waitFor(() => {
        expect(chipTexts()).toEqual([
          "Backend Engineer",
          "Platform Engineer",
          "Operations Analyst",
        ]);
      });
      expect(screen.getByTestId("title-chip-note")).toHaveTextContent("· just added from Resume 1");

      // A draft now exists -- the merge is a real edit for persistence
      // purposes, unlike the plain first-resume pre-fill (see the
      // pre-fill effect's own comment on persistArmedRef).
      expect(loadPrefsDraft("user-1")).not.toBeNull();
      expect(loadPrefsDraft("user-1")?.newlyAddedTitles).toEqual([
        { title: "Operations Analyst", fromResumeName: "Resume 1" },
      ]);

      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      // Fresh mount, server still answering the never-saved EMPTY state
      // -- nothing about this was ever actually saved to the server, only
      // to the browser's own draft.
      stubAnalysisApi(
        {
          suggestedTitles: ["Backend Engineer", "Platform Engineer", "Operations Analyst"],
          pending: false,
        },
        { sessionUserId: "user-1" },
      );
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer", "Operations Analyst"]);
      // The marker survived the reload, still naming the same resume --
      // this is the acceptance criterion jsdom CAN verify (the note is
      // rendered text, not a visual treatment).
      expect(screen.getByTestId("title-chip-note")).toHaveTextContent("· just added from Resume 1");
    });

    it("NEVER leaves Save stuck disabled after an added resume: a request that never settles still releases the gate, 600,000ms later", async () => {
      // The trap 4c74773's reviewer proved and this ticket's scope
      // correction calls out: the old flag could not stick because it
      // required an empty title field, and the new one no longer does.
      // So the new signal needs its own long-horizon proof, not an
      // argument by analogy. Mount answers normally; the poll the UPLOAD
      // arms (call 2) never resolves or rejects at all -- a resumed
      // sleeping laptop, a dead keep-alive socket, a hung body read --
      // so no loop exit can ever run and only the re-armed loop's own
      // wall-clock backstop can release Save.
      const api = stubAnalysisApi({ suggestedTitles: [], pending: false }, { hangFromCall: 2 });
      await renderReady();
      expect(saveButton()).not.toBeDisabled();

      await addResumeOnPage(1);
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(2);
      });
      // ticket 1251388: the re-armed loop's own backstop is a second,
      // independent instance of the gate -- the spinner must track it
      // too, not just the mount-time loop's backstop.
      expect(screen.getByTestId("save-preferences-spinner")).toBeInTheDocument();

      // 600,000ms: ~14.6x the 41,000ms backstop, ~14.6x the whole retry
      // schedule, and past every other bound in this component.
      await advance(600_000);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
      // Nothing spun in the background to get there: the hung request is
      // still the only one outstanding.
      expect(api.suggestionCalls()).toBe(2);
      // And no timer is left behind once the gate has been released.
      expect(vi.getTimerCount()).toBe(0);
      expect(screen.queryByTestId("save-preferences-spinner")).not.toBeInTheDocument();
    });

    it("NEVER leaves Save stuck disabled with chips already in the field either -- the case the old flag could not have stuck on", async () => {
      // The companion proof to the one above, on the state that actually
      // matters for the new signal. The old flag was held safe partly by
      // `titleInclude.length === 0`, which is false here, so this is the
      // configuration where a careless in-flight signal would strand Save
      // forever. Mount pre-fills chips, the upload arms a poll that never
      // settles, and only the re-armed loop's own wall-clock backstop can
      // let go.
      const api = stubAnalysisApi(
        { suggestedTitles: ["Backend Engineer", "Platform Engineer"], pending: false },
        { hangFromCall: 2 },
      );
      await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      });

      await addResumeOnPage(1);
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(2);
      });

      await advance(600_000);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
      expect(api.suggestionCalls()).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("releases the gate when the retry window exhausts with the added resume's analysis still pending", async () => {
      const api = stubAnalysisApi({ suggestedTitles: [], pending: false });
      await renderReady();
      await addResumeOnPage(1);
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });

      await advance(BOUND_MS * 2);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      // The mount answer, the poll the upload armed, and one per scheduled
      // retry -- then it stops asking for good.
      const expectedCalls = 2 + SUGGESTION_RETRY_DELAYS_MS.length;
      expect(api.suggestionCalls()).toBe(expectedCalls);
      await advance(BOUND_MS * 2);
      expect(api.suggestionCalls()).toBe(expectedCalls);
    });

    it("releases the gate when the re-armed suggestions fetch fails outright, and the user can still save", async () => {
      const api = stubAnalysisApi({ suggestedTitles: [], pending: false }, { failFromCall: 2 });
      await renderReady();
      await addResumeOnPage(1);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      expect(api.suggestionCalls()).toBe(2);
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();

      fireEvent.click(saveButton());
      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });
    });

    it("supersedes the running loop when a second resume is added mid-analysis instead of running two, and leaks no timer on unmount", async () => {
      const api = stubAnalysisApi({ suggestedTitles: [], pending: false });
      const mounted = await renderReady();

      await addResumeOnPage(1);
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(2);
      });
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
      expect(api.suggestionCalls()).toBe(3);

      // Second resume while the first loop is still polling.
      await addResumeOnPage(2);
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(4);
      });

      // If the superseded loop were still alive, each elapsed delay would
      // now produce TWO requests instead of one.
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
      expect(api.suggestionCalls()).toBe(5);
      await advance(SUGGESTION_RETRY_DELAYS_MS[1]);
      expect(api.suggestionCalls()).toBe(6);
      expect(saveButton()).toBeDisabled();

      // One loop's worth of pending timers -- its next retry and its one
      // wall-clock backstop -- not two loops' worth.
      expect(vi.getTimerCount()).toBe(2);

      mounted.unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not gate Save when the upload itself failed -- nothing is being analysed", async () => {
      const api = stubAnalysisApi({ suggestedTitles: [], pending: false }, { uploadStatus: 413 });
      await renderReady();
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(1);
      });

      const file = new File(["%PDF-1.4"], "huge.pdf", { type: "application/pdf" });
      Object.defineProperty(file, "size", { value: 12_000_000 });
      fireEvent.change(screen.getByTestId("add-resume-file-input"), {
        target: { files: [file] },
      });
      fireEvent.click(screen.getByTestId("add-resume-submit"));

      await waitFor(() => {
        expect(screen.getByTestId("add-resume-error")).toBeInTheDocument();
      });
      expect(saveButton()).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(api.suggestionCalls()).toBe(1);
    });

    it("does not mis-attribute an earlier resume's titles when a second resume is added before the first one's analysis finishes (ticket b5ab1b8 review F1)", async () => {
      // The exact failing timeline the reviewer proved: add Resume 1,
      // then -- BEFORE its analysis settles -- add Resume 2. Both new
      // titles used to read "just added from Resume 2" no matter which
      // resume actually produced them, because pendingAddedResumeNameRef
      // is a single slot overwritten on every add while the baseline
      // (previousSuggestedTitlesRef) is correctly left alone across the
      // second add. The fix: a second add that lands while the baseline
      // is still "not yet re-snapshotted" (suggestedTitles === null)
      // nulls the name slot too, so the generic `?? "a resume you just
      // added"` fallback is used instead of a confidently wrong name.
      const api = stubAnalysisApi({ suggestedTitles: ["Backend Engineer"], pending: false });
      await renderReady();
      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer"]);
      });

      // Add #1 ("Resume 1", the page's own default name for the first
      // add) -- suggestedTitles is non-null here, so the baseline is
      // snapshotted and the name slot is set normally.
      await addResumeOnPage(1);
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(2);
      });
      expect(saveButton()).toBeDisabled();

      // Add #2 ("Resume 2") BEFORE Resume 1's analysis has settled --
      // suggestedTitles is still null, so this is the mis-attribution
      // window.
      await addResumeOnPage(2);
      await waitFor(() => {
        expect(api.suggestionCalls()).toBe(3);
      });

      // Both resumes' analyses finish into one combined union answer --
      // this API can't and doesn't attribute per-resume server-side,
      // which is exactly why client-side naming was guessing in the
      // first place.
      api.finishAnalysis(["Backend Engineer", "Operations Analyst", "Management Analyst"]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

      await waitFor(() => {
        expect(chipTexts()).toEqual([
          "Backend Engineer",
          "Operations Analyst",
          "Management Analyst",
        ]);
      });
      const notes = screen.getAllByTestId("title-chip-note").map((el) => el.textContent);
      // Never the F1 bug: both new chips confidently, and wrongly, named
      // as having come from Resume 2.
      expect(notes).not.toEqual(["· just added from Resume 2", "· just added from Resume 2"]);
      // The honest fallback instead -- generic-but-true beats
      // specific-but-wrong.
      expect(notes).toEqual([
        "· just added from a resume you just added",
        "· just added from a resume you just added",
      ]);
    });

    it("SUPERSEDED BY df070c1 (was: 'does not gate Save for an already-configured user who adds a resume -- they are never offered suggestions at all'): an already-configured user who adds a resume IS gated and IS offered, and only the MOUNT-TIME half of f1e686b survives", async () => {
      // WHAT THIS TEST USED TO ASSERT, AND WHY IT IS NOT DELETED. Ticket
      // f1e686b / design 56050f5 made a saved preferences row mean
      // "never fetch suggestions again", so an added resume gated
      // nothing: the old body asserted `suggestionCalls() === 0` both
      // before and after the add, and no pending reason ever. That was a
      // faithful statement of the behaviour -- the PM reproduced it
      // independently on main on 2026-12-29 (zero fetches, no chips, no
      // spinner, no gate) -- and it is exactly the defect df070c1
      // exists to close. Nicole, same day: "I'd love for it to behave as
      // you described, just like a new user situation on already saved
      // preferences."
      //
      // So the assertions INVERT after the add, and survive unchanged
      // before it. The surviving half is load-bearing, not a leftover:
      // the suggestions route records what it serves as seen, and a
      // mount-time serve to a configured user would land in no field at
      // all, so her next save of any unrelated field would silently
      // dismiss it forever.
      const api = stubAnalysisApi(
        { suggestedTitles: ["Operations Analyst"], pending: false },
        { preferences: CLEARED_AND_SAVED_PREFERENCES },
      );
      await renderReady();

      // UNCHANGED from the superseded version: on mount, a configured
      // user still asks for nothing and waits for nothing.
      expect(api.suggestionCalls()).toBe(0);
      expect(saveButton()).not.toBeDisabled();
      expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      expect(chipTexts()).toEqual([]);

      await addResumeOnPage(1);

      // INVERTED: the add is a user action that starts a known analysis,
      // so from here a configured user is treated exactly as an
      // unconfigured one.
      await waitFor(() => {
        expect(saveButton()).toBeDisabled();
      });
      expect(screen.getByTestId("save-preferences-pending-reason")).toBeInTheDocument();
      expect(screen.getByTestId("title-suggestions-loading")).toBeInTheDocument();
      await waitFor(() => {
        expect(api.suggestionCalls()).toBeGreaterThan(0);
      });

      api.finishAnalysis(["Operations Analyst"]);
      await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

      await waitFor(() => {
        expect(saveButton()).not.toBeDisabled();
      });
      expect(chipTexts()).toEqual(["Operations Analyst"]);
    });

    // ------------------------------------------------------------------
    // Ticket df070c1: the same auto-add-with-attribution experience for a
    // user who ALREADY HAS saved preferences.
    //
    // Nicole's decision, 2026-12-29, verbatim: "Yes, I'd love for it to
    // behave as you described, just like a new user situation on already
    // saved preferences." Her reasoning for holding Save while it runs is
    // that the user should see the effect of what she waited for.
    //
    // WHY THESE ARE THE FIRST REAL COVERAGE OF THIS PATH. Before this
    // ticket the auto-add-and-attribute branch was unreachable for a
    // configured user, so it could not be covered for one: the whole
    // describe block above runs unconfigured, the only `configured: true`
    // test that touched an attribution marker was a draft-restore render
    // reading the marker back out of localStorage, and the one
    // `configured: true` test in this block was the negative above.
    //
    // The tests above are deliberately left alone. They pin b5ab1b8's
    // unconfigured behaviour, which Nicole already relies on and which
    // this ticket must not change -- the implementation touches neither
    // the pre-fill effect's branching nor anything else downstream of
    // `suggestedTitles`, only which users reach it.
    // ------------------------------------------------------------------
    describe("an already-configured user adds a resume (ticket df070c1)", () => {
      /** A returning user with two titles already saved and in the field. */
      const CONFIGURED_WITH_SAVED_TITLES: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        titleInclude: ["Backend Engineer", "Platform Engineer"],
        configured: true,
      };

      /**
       * A fetch stub whose GET /preferences/suggested-titles COMPUTES its
       * answer the way apps/api's real handler does, instead of replaying
       * a canned list:
       *
       *     union  minus dismissed (by key)  minus already-SAVED (by key)
       *
       * in that order. That matters for the dismissal tests below in a
       * way a canned list cannot reproduce: the thing being proved is
       * that the page renders *the server's computed answer* and adds
       * nothing from any wider list, so the wider list has to exist in
       * the stub and has to be visibly withheld. `union` is what every
       * analysed resume suggested, exactly what
       * findResumeTitleSuggestionsForUser returns before any subtraction.
       *
       * `savedTitles` is the SAVED row, never the page's current draft --
       * also faithful: the real route reads search_preferences, so a chip
       * the user removed without saving is still "kept" as far as the
       * server is concerned. One of the tests below turns on precisely
       * that.
       *
       * The key fold here is case-and-whitespace only, a deliberately
       * narrower mirror of apps/api's jobTitleKey: the case-only variant
       * is the one the real pipeline actually produces (two resumes
       * storing "Software Engineer" and "software engineer" is ordinary
       * -- see that module's header), and the full fold (NFKC/NFD, marks,
       * apostrophes, trailing periods) is pinned by apps/api's own
       * "a dismissed title stays dismissed however it is spelled" suite
       * against a real Postgres. Mirroring all of it here would be
       * re-testing the server in jsdom.
       */
      function stubServerSideSubtraction(options: {
        union: string[];
        dismissed?: string[];
        savedTitles: string[];
        pending?: boolean;
      }) {
        const key = (title: string) => title.toLowerCase().replace(/\s+/g, " ").trim();
        const dismissedKeys = new Set((options.dismissed ?? []).map(key));
        const keptKeys = new Set(options.savedTitles.map(key));
        const server = { union: options.union, pending: options.pending ?? false };
        let suggestionCalls = 0;
        let served: string[][] = [];
        let uploads = 0;

        const fetchMock = vi.fn((url: string, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();

          if (url === SUGGESTIONS_URL) {
            suggestionCalls += 1;
            const offered = server.union.filter((title) => {
              const folded = key(title);
              return !dismissedKeys.has(folded) && !keptKeys.has(folded);
            });
            served = [...served, offered];
            return Promise.resolve(
              jsonResponse({ suggestedTitles: offered, pending: server.pending }),
            );
          }

          if (url === RESUMES_URL && method === "GET") {
            return Promise.resolve(jsonResponse({ resumes: [] }));
          }

          if (url === RESUMES_URL && method === "POST") {
            uploads += 1;
            // POST /resumes claims the analysis synchronously before it
            // answers, so the first poll after it already sees pending.
            server.pending = true;
            return Promise.resolve(
              jsonResponse(makeResume({ id: `added-${uploads}`, name: `Resume ${uploads}` })),
            );
          }

          return Promise.resolve(
            jsonResponse({
              ...CONFIGURED_WITH_SAVED_TITLES,
              titleInclude: options.savedTitles,
            } satisfies SearchPreferencesResponse),
          );
        });
        vi.stubGlobal("fetch", fetchMock);

        return {
          fetchMock,
          suggestionCalls: () => suggestionCalls,
          /** Every list the route actually answered with, in order. */
          servedAnswers: () => served,
          /** The new resume's analysis lands: the union grows, pending drops. */
          finishAnalysis(nextUnion: string[]) {
            server.union = nextUnion;
            server.pending = false;
          },
        };
      }

      function noteTexts(): string[] {
        return screen.getAllByTestId("title-chip-note").map((el) => el.textContent ?? "");
      }

      it("holds Save with the spinner, then auto-adds the new resume's titles into her already-saved chips, attributed to that resume", async () => {
        // Nicole's own description of what she wants here, from the
        // onboarding path she had been seeing: "the ability to save
        // search preferences is temporarily disabled, and it has a
        // spinner. And titles come up and are very obvious that they've
        // been added from that second resume."
        const api = stubAnalysisApi(
          { suggestedTitles: [], pending: false },
          { preferences: CONFIGURED_WITH_SAVED_TITLES },
        );
        await renderReady();
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
        expect(saveButton()).not.toBeDisabled();
        expect(api.suggestionCalls()).toBe(0);

        fireEvent.change(screen.getByTestId("add-resume-name-input"), {
          target: { value: "Non-tech resume" },
        });
        await addResumeOnPage(1);

        // The gate, the reason and the in-field spinner, all three.
        await waitFor(() => {
          expect(saveButton()).toBeDisabled();
        });
        expect(screen.getByTestId("save-preferences-pending-reason")).toBeInTheDocument();
        expect(screen.getByTestId("title-suggestions-loading")).toBeInTheDocument();
        // Her existing chips are untouched WHILE she waits -- the gate is
        // not a blank field.
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);

        // It keeps polling through a non-empty `pending: true` answer,
        // the same way the unconfigured path does.
        await waitFor(() => {
          expect(api.suggestionCalls()).toBe(1);
        });
        await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
        expect(api.suggestionCalls()).toBe(2);
        expect(saveButton()).toBeDisabled();

        api.finishAnalysis(["Operations Analyst", "Management Analyst"]);
        await advance(SUGGESTION_RETRY_DELAYS_MS[1]);

        await waitFor(() => {
          expect(saveButton()).not.toBeDisabled();
        });
        // Additive: her two saved chips first and in order, the two new
        // ones appended -- and ONLY the new ones carry the marker, which
        // names the resume she actually typed a name for.
        await waitFor(() => {
          expect(chipTexts()).toEqual([
            "Backend Engineer",
            "Platform Engineer",
            "Operations Analyst",
            "Management Analyst",
          ]);
        });
        expect(noteTexts()).toEqual([
          "· just added from Non-tech resume",
          "· just added from Non-tech resume",
        ]);
      });

      it("the added titles are in the NEXT PUT body, so what she waited for is what gets saved", async () => {
        // The gate and the marker would be theatre if the merge did not
        // reach the save. PUT /preferences is a whole-document write, so
        // the merged field is what persists.
        const api = stubServerSideSubtraction({
          savedTitles: ["Backend Engineer", "Platform Engineer"],
          union: ["Backend Engineer", "Platform Engineer"],
        });
        const fetchMock = api.fetchMock;
        await renderReady();
        await addResumeOnPage(1);
        await waitFor(() => {
          expect(saveButton()).toBeDisabled();
        });

        api.finishAnalysis(["Operations Analyst"]);
        await advance(SUGGESTION_RETRY_DELAYS_MS[0]);
        await waitFor(() => {
          expect(chipTexts()).toEqual([
            "Backend Engineer",
            "Platform Engineer",
            "Operations Analyst",
          ]);
        });

        fireEvent.click(saveButton());
        await waitFor(() => {
          const put = fetchMock.mock.calls.find(
            ([url, init]) =>
              url === "/api/preferences" &&
              ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "PUT",
          );
          expect(put).toBeDefined();
          expect(JSON.parse(String((put?.[1] as RequestInit).body)).titleInclude).toEqual([
            "Backend Engineer",
            "Platform Engineer",
            "Operations Analyst",
          ]);
        });
      });

      it("NEVER resurrects a title she deliberately deleted, even when the new resume suggests it again -- the single way this change could do harm", async () => {
        // Nicole: "if they've deliberately deleted Project Manager, that
        // shouldn't do it." This is the constraint the whole ticket is
        // conditioned on, and the newly-reachable fetch is what makes it
        // live: until now, no title had ever been through the formal
        // dismissal mechanism by the time this branch ran, because a
        // dismissal is recorded by a save and a save used to end
        // suggestions forever.
        //
        // The protection is the server's subtraction (dismissed keys,
        // then saved keys, then the cap -- apps/api's own
        // "never re-offers a dismissed title, not even when a NEWLY
        // ANALYZED resume suggests it again" pins that against a real
        // Postgres), and the client's side of the bargain is that it adds
        // ONLY out of the answer. The stub holds the full union so the
        // difference is observable: "Project Manager" is in it, is
        // withheld, and must never become a chip.
        const api = stubServerSideSubtraction({
          savedTitles: ["Backend Engineer"],
          dismissed: ["Project Manager"],
          union: ["Backend Engineer", "Project Manager"],
        });
        await renderReady();
        expect(chipTexts()).toEqual(["Backend Engineer"]);

        await addResumeOnPage(1);
        await waitFor(() => {
          expect(saveButton()).toBeDisabled();
        });

        // The second resume suggests the deleted title AGAIN -- Nicole's
        // own predicted common case, "I bet most of them will be the
        // same" -- plus one genuinely new one.
        api.finishAnalysis([
          "Backend Engineer",
          "Project Manager",
          "project manager",
          "Operations Analyst",
        ]);
        await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

        await waitFor(() => {
          expect(saveButton()).not.toBeDisabled();
        });
        // Only the genuinely new title arrives, and only it is marked.
        await waitFor(() => {
          expect(chipTexts()).toEqual(["Backend Engineer", "Operations Analyst"]);
        });
        expect(noteTexts()).toEqual(["· just added from Resume 1"]);
        // Not merely absent from the chips -- absent from the page, and
        // absent from every answer the route gave, in either spelling.
        expect(screen.queryByText("Project Manager")).not.toBeInTheDocument();
        expect(screen.queryByText("project manager")).not.toBeInTheDocument();
        for (const answer of api.servedAnswers()) {
          expect(answer).not.toContain("Project Manager");
          expect(answer).not.toContain("project manager");
        }
        // And it DID ask -- silence about "Project Manager" means
        // "subtracted", not "never fetched". Without this the test would
        // pass on the defect it exists to prove fixed.
        expect(api.suggestionCalls()).toBeGreaterThan(0);
      });

      it("does not bring back a SAVED chip she removed in this session but has not saved yet -- the server still counts it as kept", async () => {
        // Worth pinning separately because the mechanism differs from
        // the dismissal above, and from the unconfigured case. For an
        // unconfigured user, previousSuggestedTitlesRef's diff is what
        // protects an in-session removal (see the test of that name
        // above). A configured user's mount-time answer is `[]`, so that
        // baseline is empty and the whole next answer counts as "new" --
        // what actually protects her here is that the route subtracts her
        // SAVED title_include, which still contains the chip she only
        // removed in the page. If that ever stops being true, this test
        // is the one that says so.
        const api = stubServerSideSubtraction({
          savedTitles: ["Backend Engineer", "Project Manager"],
          union: ["Backend Engineer", "Project Manager"],
        });
        await renderReady();
        expect(chipTexts()).toEqual(["Backend Engineer", "Project Manager"]);

        fireEvent.click(screen.getByRole("button", { name: "Remove Project Manager" }));
        expect(chipTexts()).toEqual(["Backend Engineer"]);

        await addResumeOnPage(1);
        await waitFor(() => {
          expect(saveButton()).toBeDisabled();
        });

        api.finishAnalysis(["Backend Engineer", "Project Manager", "Operations Analyst"]);
        await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

        await waitFor(() => {
          expect(saveButton()).not.toBeDisabled();
        });
        await waitFor(() => {
          expect(chipTexts()).toEqual(["Backend Engineer", "Operations Analyst"]);
        });
        expect(screen.queryByText("Project Manager")).not.toBeInTheDocument();
      });

      it("does not duplicate, or falsely attribute, a chip she TYPED but has not saved -- the server cannot know about it, so the client has to", async () => {
        // Found by mutation, not by design: with the `toAdd` dedupe
        // against the current field removed, NOTHING in the suite went
        // red. The dedupe looks redundant because the route already
        // subtracts her SAVED titles -- and for a configured user it is
        // the only thing left that can catch an UNSAVED one, because
        // previousSuggestedTitlesRef (which protects the unconfigured
        // path) is always `[]` at her first add: her mount-time answer
        // was never fetched, so the whole next answer counts as new.
        //
        // The visible damage without it is two chips reading the same
        // text, one of them wearing "just added from Resume 1" over a
        // title she typed herself.
        const api = stubServerSideSubtraction({
          savedTitles: ["Backend Engineer"],
          union: ["Backend Engineer"],
        });
        await renderReady();
        expect(chipTexts()).toEqual(["Backend Engineer"]);

        const titleInput = screen.getByTestId("title-chip-input");
        fireEvent.change(titleInput, { target: { value: "Operations Analyst" } });
        fireEvent.keyDown(titleInput, { key: "Enter" });
        expect(chipTexts()).toEqual(["Backend Engineer", "Operations Analyst"]);

        await addResumeOnPage(1);
        await waitFor(() => {
          expect(saveButton()).toBeDisabled();
        });

        // The new resume suggests the title she typed (the server has no
        // way to know she has it -- it is not in her saved row) plus one
        // genuinely new one.
        api.finishAnalysis(["Backend Engineer", "Operations Analyst", "Data Analyst"]);
        await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

        await waitFor(() => {
          expect(saveButton()).not.toBeDisabled();
        });
        await waitFor(() => {
          expect(chipTexts()).toEqual(["Backend Engineer", "Operations Analyst", "Data Analyst"]);
        });
        // The server DID offer it -- so this is the client's dedupe
        // working, not the server's subtraction.
        expect(api.servedAnswers().at(-1)).toContain("Operations Analyst");
        // And only the genuinely new one is attributed. Marking the one
        // she typed would credit a resume for her own work.
        expect(noteTexts()).toEqual(["· just added from Resume 1"]);
      });

      it("a resume whose titles are ALL already present produces no visible change and no marker -- but it did ask", async () => {
        // Nicole predicted this is the common case ("I bet most of them
        // will be the same"), so silence has to read as deliberate. The
        // last assertion is what distinguishes "nothing new" from the
        // defect this ticket closes, which also shows nothing.
        const api = stubServerSideSubtraction({
          savedTitles: ["Backend Engineer", "Platform Engineer"],
          union: ["Backend Engineer", "Platform Engineer"],
        });
        await renderReady();
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);

        await addResumeOnPage(1);
        await waitFor(() => {
          expect(saveButton()).toBeDisabled();
        });

        // The second resume suggests nothing the first did not, in a
        // different spelling of one of them for good measure.
        api.finishAnalysis(["Backend Engineer", "platform engineer", "Platform Engineer"]);
        await advance(SUGGESTION_RETRY_DELAYS_MS[0]);

        await waitFor(() => {
          expect(saveButton()).not.toBeDisabled();
        });
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
        expect(screen.queryByTestId("title-chip-note")).not.toBeInTheDocument();
        expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();
        expect(api.suggestionCalls()).toBeGreaterThan(0);
      });

      it("NEVER leaves Save stuck disabled for a configured user either: a request that never settles still releases the gate", async () => {
        // Ticket 4c74773's never-stuck guarantee, re-established for the
        // users this ticket newly exposes to the gate. It rests on
        // `suggestedTitles` becoming non-null on every exit from the
        // suggestions effect -- and a configured user now gets a FULL run
        // of that effect, its own wall-clock gateBackstop included,
        // rather than the early return that used to stand in for one.
        const api = stubAnalysisApi(
          { suggestedTitles: [], pending: false },
          { preferences: CONFIGURED_WITH_SAVED_TITLES, hangFromCall: 1 },
        );
        await renderReady();
        expect(saveButton()).not.toBeDisabled();

        await addResumeOnPage(1);
        await waitFor(() => {
          expect(saveButton()).toBeDisabled();
        });

        await advance(BOUND_MS);

        expect(saveButton()).not.toBeDisabled();
        expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
        expect(api.suggestionCalls()).toBe(1);
      });

      it("releases the gate and keeps her chips when the newly-reachable fetch fails outright", async () => {
        const api = stubAnalysisApi(
          { suggestedTitles: [], pending: false },
          { preferences: CONFIGURED_WITH_SAVED_TITLES, failFromCall: 1 },
        );
        await renderReady();
        await addResumeOnPage(1);

        await waitFor(() => {
          expect(saveButton()).not.toBeDisabled();
        });
        expect(chipTexts()).toEqual(["Backend Engineer", "Platform Engineer"]);
        expect(screen.queryByTestId("title-chip-note")).not.toBeInTheDocument();
        expect(api.suggestionCalls()).toBe(1);
      });
    });
  });

  // --------------------------------------------------------------------
  // Resume selection picker + "Add a resume" (ticket 7dff538, epic
  // 2876bb5 child E; POST /resumes itself landed with ticket 0c56e1f).
  // See stubResumeApi's own doc comment above for how these tests
  // simulate the real GET/POST/PATCH/PUT resume endpoints.
  // --------------------------------------------------------------------
  describe("resume selection and add-a-resume (ticket 7dff538)", () => {
    async function renderResumesReady() {
      const mounted = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(screen.queryByTestId("resume-list-loading")).not.toBeInTheDocument();
      });
      return mounted;
    }

    it('renders the exact heading "Search with and score match against which resumes?"', async () => {
      stubResumeApi({ initialResumes: [makeResume()] });
      await renderResumesReady();

      // Epic 2876bb5 decision 7: this wording is deliberate and must NOT
      // be reworded to "Score match against..." even though only scoring
      // is actually affected -- see the component's own doc comment.
      expect(screen.getByTestId("resume-selection-heading")).toHaveTextContent(
        "Search with and score match against which resumes?",
      );
    });

    it("renders zero checked boxes for a user with resumes but none selected, rather than faking a checked box", async () => {
      stubResumeApi({
        initialResumes: [
          makeResume({ id: "r1", name: "Resume 1", selectedForScoring: false }),
          makeResume({ id: "r2", name: "Resume 2", selectedForScoring: false }),
        ],
      });
      await renderResumesReady();

      expect(screen.getByTestId("resume-checkbox-r1")).not.toBeChecked();
      expect(screen.getByTestId("resume-checkbox-r2")).not.toBeChecked();
      expect(screen.queryByTestId("resume-selection-cap-reason")).not.toBeInTheDocument();
    });

    it("saves a checkbox toggle through PUT /resumes/selected-for-scoring as a full-replace set, and the check persists across a reload", async () => {
      const api = stubResumeApi({
        initialResumes: [
          makeResume({ id: "r1", name: "Resume 1", selectedForScoring: false }),
          makeResume({ id: "r2", name: "Resume 2", selectedForScoring: true }),
        ],
      });
      const firstMount = await renderResumesReady();

      fireEvent.click(screen.getByTestId("resume-checkbox-r1"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-checkbox-r1")).toBeChecked();
      });
      // Full-replace: the already-selected r2 must still be sent, not
      // just the one id that was clicked.
      expect(api.getSelectedForScoringCalls().at(-1)).toEqual(expect.arrayContaining(["r1", "r2"]));
      expect(api.getSelectedForScoringCalls().at(-1)).toHaveLength(2);

      // "Reloading the page" -- a genuinely fresh mount (the old one
      // unmounted first), against the same (mutated) mock server state,
      // same pattern as the existing expandNearbyCities reload test above.
      firstMount.unmount();
      await renderResumesReady();
      expect(screen.getByTestId("resume-checkbox-r1")).toBeChecked();
    });

    it("disables a 4th checkbox at the cap of 3 with a visible reason, and unchecking one re-enables it", async () => {
      stubResumeApi({
        initialResumes: [
          makeResume({ id: "r1", name: "Resume 1", selectedForScoring: true }),
          makeResume({ id: "r2", name: "Resume 2", selectedForScoring: true }),
          makeResume({ id: "r3", name: "Resume 3", selectedForScoring: true }),
          makeResume({ id: "r4", name: "Resume 4", selectedForScoring: false }),
        ],
      });
      await renderResumesReady();

      expect(screen.getByTestId("resume-checkbox-r4")).toBeDisabled();
      expect(screen.getByTestId("resume-selection-cap-reason")).toHaveTextContent(
        "3 of 3 selected",
      );
      // Checked boxes stay enabled, so the user can uncheck one.
      expect(screen.getByTestId("resume-checkbox-r1")).not.toBeDisabled();

      fireEvent.click(screen.getByTestId("resume-checkbox-r1"));
      await waitFor(() => {
        expect(screen.getByTestId("resume-checkbox-r1")).not.toBeChecked();
      });

      await waitFor(() => {
        expect(screen.getByTestId("resume-checkbox-r4")).not.toBeDisabled();
      });
      expect(screen.queryByTestId("resume-selection-cap-reason")).not.toBeInTheDocument();
    });

    it("surfaces a server-side too_many_selected rejection rather than swallowing it", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          if (url === SUGGESTIONS_URL) {
            return Promise.resolve(jsonResponse({ suggestedTitles: [] }));
          }
          if (url === RESUMES_URL && (init?.method ?? "GET") === "GET") {
            return Promise.resolve(
              jsonResponse({
                resumes: [
                  makeResume({ id: "r1", selectedForScoring: false }),
                  makeResume({ id: "r2", selectedForScoring: false }),
                ],
              }),
            );
          }
          if (url === SELECTED_FOR_SCORING_URL) {
            // Simulates a race against another tab/session: the server's
            // own count disagrees with what this client believes, and
            // rejects even though this UI's own cap check saw only 1
            // selection and allowed the click through.
            return Promise.resolve(
              jsonResponse(
                {
                  error: "too_many_selected",
                  message: "At most 3 resumes may be selected for scoring at a time.",
                },
                400,
              ),
            );
          }
          return Promise.resolve(jsonResponse(EMPTY_PREFERENCES));
        }),
      );
      await renderResumesReady();

      fireEvent.click(screen.getByTestId("resume-checkbox-r1"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-selection-error")).toHaveTextContent(
          "At most 3 resumes may be selected for scoring at a time.",
        );
      });
      // The checkbox must not show as checked -- it was never persisted.
      expect(screen.getByTestId("resume-checkbox-r1")).not.toBeChecked();
    });

    it("renders the Add-a-resume form with no flag or opt-in of any kind (ticket 0c56e1f landed POST /resumes)", async () => {
      // The inverse of this file's previous assertion, which required the
      // form to be ABSENT by default: it was gated behind
      // VITE_ADD_RESUME_ENABLED (ticket 7dff538, review fix F1) only
      // because POST /resumes did not exist yet and every real click would
      // have 404'd. Ticket 0c56e1f built that route, so the gate -- and
      // the per-test vi.stubEnv opt-ins the tests below used to need --
      // are gone. Deliberately sets no env var at all, which is what makes
      // this a real regression guard against the flag (or any successor
      // to it) coming back and hiding the form from real users again.
      stubResumeApi({ initialResumes: [] });
      await renderResumesReady();

      expect(screen.getByTestId("add-resume-name-input")).toBeInTheDocument();
      expect(screen.getByTestId("add-resume-file-input")).toBeInTheDocument();
      expect(screen.getByTestId("add-resume-submit")).toBeInTheDocument();
    });

    it("blocks adding a resume with an empty name in the UI, before any request", async () => {
      const api = stubResumeApi({ initialResumes: [] });
      await renderResumesReady();

      const nameInput = screen.getByTestId("add-resume-name-input") as HTMLInputElement;
      // Defaulted to "Resume 1" (epic 2876bb5 decision 2's revision) --
      // clear it to exercise the empty-name block.
      expect(nameInput.value).toBe("Resume 1");
      fireEvent.change(nameInput, { target: { value: "" } });

      const file = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
      fireEvent.change(screen.getByTestId("add-resume-file-input"), {
        target: { files: [file] },
      });

      expect(screen.getByTestId("add-resume-submit")).toBeDisabled();

      const postCallsBefore = api.fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === RESUMES_URL && (init as RequestInit | undefined)?.method === "POST",
      ).length;
      fireEvent.click(screen.getByTestId("add-resume-submit"));
      const postCallsAfter = api.fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === RESUMES_URL && (init as RequestInit | undefined)?.method === "POST",
      ).length;
      expect(postCallsAfter).toBe(postCallsBefore);
    });

    it("adds resumes repeatedly (4, to exercise the unlimited-storage/3-selection-cap distinction) and defaults each new name to the next number", async () => {
      stubResumeApi({ initialResumes: [] });
      await renderResumesReady();

      // Awaits the NEXT default name specifically (review fix F6), not
      // just "became non-empty" -- the field is never actually "" at
      // this point (handleAddResume sets a fresh default immediately
      // after a successful add), so that weaker assertion resolved on
      // the very first tick and sequenced nothing: with four adds fired
      // back-to-back off a loop with no real await, this was effectively
      // the only thing serializing them, while asserting nothing the
      // test's own title claims.
      async function addOneResume(expectedNextName: string) {
        const nameInput = screen.getByTestId("add-resume-name-input") as HTMLInputElement;
        const file = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
        fireEvent.change(screen.getByTestId("add-resume-file-input"), {
          target: { files: [file] },
        });
        fireEvent.click(screen.getByTestId("add-resume-submit"));
        await waitFor(() => {
          expect(nameInput.value).toBe(expectedNextName);
        });
      }

      expect((screen.getByTestId("add-resume-name-input") as HTMLInputElement).value).toBe(
        "Resume 1",
      );

      for (let i = 0; i < 4; i += 1) {
        await addOneResume(`Resume ${i + 2}`);
      }

      await waitFor(() => {
        expect(screen.getAllByTestId(/^resume-row-/)).toHaveLength(4);
      });
      // Storage is unlimited -- all 4 exist -- but NONE are auto-selected.
      // Ticket 2d37e3f (merged as a76ab2e) auto-selects a user's FIRST
      // resume at OAuth LINK time only -- it doesn't apply here at all,
      // since every resume in this test is added through an already
      // signed-in "Add a resume" flow, nowhere near that code path. The
      // cap only bites selection, never storage.
      for (const checkbox of screen.getAllByTestId(/^resume-checkbox-/)) {
        expect(checkbox).not.toBeChecked();
        expect(checkbox).not.toBeDisabled();
      }
      expect((screen.getByTestId("add-resume-name-input") as HTMLInputElement).value).toBe(
        "Resume 5",
      );
    });

    /** stubResumeApi, but POST /resumes fails with `status` and no
     * parseable `{ message }` -- the shape of every Fastify-generated
     * error (413 FST_REQ_FILE_TOO_LARGE, 415, 500), none of which
     * readBadRequestMessage in lib/api.ts reads a message out of. */
    function stubAddResumeFailure(status: number) {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url === SUGGESTIONS_URL) {
            return Promise.resolve(jsonResponse({ suggestedTitles: [] }));
          }
          if (url === RESUMES_URL && method === "GET") {
            return Promise.resolve(jsonResponse({ resumes: [] }));
          }
          if (url === RESUMES_URL && method === "POST") {
            return Promise.resolve(
              jsonResponse(
                {
                  statusCode: status,
                  code: "FST_REQ_FILE_TOO_LARGE",
                  error: "Payload Too Large",
                  message: "request file too large, please check multipart config",
                },
                status,
              ),
            );
          }
          return Promise.resolve(jsonResponse(EMPTY_PREFERENCES));
        }),
      );
    }

    async function submitOneResume(fileName: string, sizeBytes: number) {
      const file = new File([new Uint8Array(Math.min(sizeBytes, 64))], fileName, {
        type: "application/pdf",
      });
      // Only the NAME is read back into the error copy, so the File's real
      // byte length does not have to be 12MB for this to be the 413 path
      // -- the server (here, the mock) is what decides that, exactly as in
      // production where nothing client-side pre-checks the size.
      Object.defineProperty(file, "size", { value: sizeBytes });
      fireEvent.change(screen.getByTestId("add-resume-file-input"), {
        target: { files: [file] },
      });
      fireEvent.click(screen.getByTestId("add-resume-submit"));
    }

    it("offers ONLY .docx in the picker and says why in one short line (ticket 87295d9)", async () => {
      // The picker used to offer ".pdf,.doc,.docx". Nicole's decision
      // (ccec216, 2026-12-16) is .docx only, at BOTH upload surfaces, with
      // the benefit named -- not the restriction -- in one line. The
      // `accept` attribute is only a hint (a drag-in or a renamed file
      // walks past it), which is why apps/api enforces the same policy on
      // POST /resumes itself; this test pins the surface, not the gate.
      stubResumeApi({ initialResumes: [] });
      await renderResumesReady();

      expect(screen.getByTestId("add-resume-file-input")).toHaveAttribute("accept", ".docx");
      const hint = screen.getByTestId("add-resume-format-hint").textContent ?? "";
      expect(hint).toBe(RESUME_FORMAT_HINT);
      expect(hint).toContain("without you reformatting it");
      // One line, not a paragraph: brevity was the condition attached to
      // explaining the requirement at all.
      expect(hint.length).toBeLessThan(120);
    });

    it("shows the server's own refusal when a non-.docx upload is rejected, not the generic retry copy", async () => {
      // A PDF dragged past the picker reaches the server and comes back
      // 400 with the reason. handleAddResume already surfaces a 400's
      // message (ticket 7dff538's F3 fix), so this is a regression guard
      // on the path that now actually produces one.
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url === SUGGESTIONS_URL) {
            return Promise.resolve(jsonResponse({ suggestedTitles: [] }));
          }
          if (url === RESUMES_URL && method === "GET") {
            return Promise.resolve(jsonResponse({ resumes: [] }));
          }
          if (url === RESUMES_URL && method === "POST") {
            return Promise.resolve(
              jsonResponse(
                { error: "unsupported_format", message: UNSUPPORTED_RESUME_FORMAT_MESSAGE },
                400,
              ),
            );
          }
          return Promise.resolve(jsonResponse(EMPTY_PREFERENCES));
        }),
      );
      await renderResumesReady();

      await submitOneResume("resume.pdf", 1024);

      await waitFor(() => {
        expect(screen.getByTestId("add-resume-error")).toHaveTextContent(
          UNSUPPORTED_RESUME_FORMAT_MESSAGE,
        );
      });
      const message = screen.getByTestId("add-resume-error").textContent ?? "";
      expect(message).not.toContain("Mind trying again?");
      expect(screen.queryAllByTestId(/^resume-row-/)).toHaveLength(0);
    });

    it("tells the user a 413 upload is too large, naming the 10MB limit, instead of inviting a retry of the same file", async () => {
      // Fable review on ticket 0c56e1f: readBadRequestMessage only parses
      // a 400 body, so before the fix a 12MB PDF produced "Something went
      // wrong adding this resume. Mind trying again?" -- advice that can
      // never work for this input.
      stubAddResumeFailure(413);
      await renderResumesReady();

      await submitOneResume("huge-resume.pdf", 12 * 1024 * 1024);

      await waitFor(() => {
        expect(screen.getByTestId("add-resume-error")).toHaveTextContent(
          "huge-resume.pdf is over 10MB",
        );
      });
      const message = screen.getByTestId("add-resume-error").textContent ?? "";
      expect(message).toContain("try a smaller file");
      expect(message).not.toContain("Mind trying again?");
      // Nothing was added to the list.
      expect(screen.queryAllByTestId(/^resume-row-/)).toHaveLength(0);
    });

    it("still shows the generic retry message for a failure that IS worth retrying (500)", async () => {
      // The counterpart to the test above: the generic copy is correct for
      // a transient server failure, so the 413 fix must not have replaced
      // it everywhere.
      stubAddResumeFailure(500);
      await renderResumesReady();

      await submitOneResume("resume.pdf", 1024);

      await waitFor(() => {
        expect(screen.getByTestId("add-resume-error")).toHaveTextContent(
          "Something went wrong adding this resume. Mind trying again?",
        );
      });
    });

    it("redirects to the splash page when an add-a-resume upload comes back 401, instead of showing an error on a dead session", async () => {
      stubAddResumeFailure(401);
      await renderResumesReady();

      await submitOneResume("resume.pdf", 1024);

      // Same handling as handleSave's own 401 -- replace, not push.
      await waitFor(() => {
        expect(window.location.pathname).toBe("/");
      });
      expect(screen.queryByTestId("add-resume-error")).not.toBeInTheDocument();
    });

    it("renames a resume via PATCH /resumes/:id and shows the new name immediately, with no reload", async () => {
      stubResumeApi({ initialResumes: [makeResume({ id: "r1", name: "Resume 1" })] });
      await renderResumesReady();

      expect(screen.getByTestId("resume-name-r1")).toHaveTextContent("Resume 1");

      fireEvent.click(screen.getByTestId("resume-rename-button-r1"));
      fireEvent.change(screen.getByTestId("resume-rename-input-r1"), {
        target: { value: "Backend-focused resume" },
      });
      fireEvent.click(screen.getByTestId("resume-rename-save-r1"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-r1")).toHaveTextContent("Backend-focused resume");
      });
      // No full page reload happened -- the save button from the rest of
      // the form is still the same mounted instance.
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    it("blocks renaming to an empty name in the UI", async () => {
      stubResumeApi({ initialResumes: [makeResume({ id: "r1", name: "Resume 1" })] });
      await renderResumesReady();

      fireEvent.click(screen.getByTestId("resume-rename-button-r1"));
      fireEvent.change(screen.getByTestId("resume-rename-input-r1"), {
        target: { value: "   " },
      });

      expect(screen.getByTestId("resume-rename-save-r1")).toBeDisabled();
    });

    // Ticket adafdf7: the resume section (this describe block) now
    // renders immediately above the title card, above the main form's
    // own fields too. A pure JSX reorder can still silently drop a field
    // from the main PUT -- see this ticket's own "THE TEST THAT MATTERS"
    // -- so this loads a fully-populated preferences object, edits EVERY
    // field the main Save button sends, interacts with every resume
    // control that moved (a selection toggle and a full add-a-resume
    // submission), and only then asserts the main PUT body is exactly
    // the edited object, with every field present and the two save paths
    // (main form vs. resume endpoints) still independent.
    it("saves every main-form field, byte-identical, after interacting with every resume control (ticket adafdf7)", async () => {
      const STARTING_PREFERENCES: SearchPreferencesResponse = {
        titleInclude: ["Staff Engineer"],
        nearLocations: ["Portland, OR"],
        remoteOk: true,
        expandNearbyCities: false,
        nearbyCityWarnings: [],
        dataSources: ["usajobs", "greenhouse"],
        minAnnualSalaryUsd: 100_000,
        configured: true,
      };
      const api = stubResumeApi({
        preferences: STARTING_PREFERENCES,
        initialResumes: [
          makeResume({ id: "r1", name: "Resume 1", selectedForScoring: false }),
          makeResume({ id: "r2", name: "Resume 2", selectedForScoring: true }),
        ],
      });
      await renderResumesReady();

      // Exercise every resume control that moved, before touching the
      // main form at all.
      fireEvent.click(screen.getByTestId("resume-checkbox-r1"));
      await waitFor(() => {
        expect(screen.getByTestId("resume-checkbox-r1")).toBeChecked();
      });

      const file = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
      fireEvent.change(screen.getByTestId("add-resume-file-input"), {
        target: { files: [file] },
      });
      fireEvent.click(screen.getByTestId("add-resume-submit"));
      await waitFor(() => {
        expect(screen.getAllByTestId(/^resume-row-/)).toHaveLength(3);
      });

      // Now edit every field the main Save button sends.
      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "Backend Engineer" } });
      fireEvent.keyDown(titleInput, { key: "Enter" });

      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Austin, TX" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });

      fireEvent.click(screen.getByTestId("remote-ok-checkbox")); // true -> false
      fireEvent.click(screen.getByTestId("expand-nearby-cities-checkbox")); // false -> true
      fireEvent.click(screen.getByTestId("data-source-checkbox-greenhouse")); // drop greenhouse
      fireEvent.click(screen.getByTestId("data-source-checkbox-ashby")); // add ashby
      fireEvent.change(screen.getByTestId("min-annual-salary-input"), {
        target: { value: "$150,000" },
      });
      expect(screen.queryByTestId("min-annual-salary-error")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      const putCalls = api.fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === "/api/preferences" &&
          ((init as RequestInit | undefined)?.method ?? "GET") === "PUT",
      );
      expect(putCalls).toHaveLength(1);
      const [, init] = putCalls[0] as [string, RequestInit];
      expect(JSON.parse(init.body as string)).toEqual({
        titleInclude: ["Staff Engineer", "Backend Engineer"],
        nearLocations: ["Portland, OR", "Austin, TX"],
        remoteOk: false,
        expandNearbyCities: true,
        dataSources: ["usajobs", "ashby"],
        minAnnualSalaryUsd: 150_000,
      });
      // The resume interactions went through their own endpoints, not
      // the main preferences PUT -- the two save paths stayed
      // independent across the reorder (see ResumeLoadState's doc
      // comment in PreferencesPage.tsx for why they must).
      expect(api.getSelectedForScoringCalls()).toHaveLength(1);
    });
  });

  // Ticket 6a18ebe: every control needs an accessible name computed the
  // way a user agent/screen reader computes it. getByLabelText is the
  // honest check -- it throws for exactly the inputs a screen reader
  // would announce as bare, unlike asserting an attribute is merely
  // present. Each test below resolves the SAME element two ways (by
  // label text and by its existing data-testid) to prove the label is
  // actually wired to that control, not just present somewhere on the
  // page.
  describe("accessible labels (ticket 6a18ebe)", () => {
    it("the minimum-salary input is reachable by its visible label", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.getByLabelText("Hide jobs paying under")).toBe(
        screen.getByTestId("min-annual-salary-input"),
      );
    });

    it("announces the salary caveat with the field even with no error (ticket 919b07d)", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      // Problem 2 from 919b07d: this attribute used to be set ONLY once
      // there was a validation error, so a screen-reader user never heard
      // the caveat at all -- the sighted reading (label + caveat) and the
      // accessible reading (label alone) diverged, and the accessible one
      // was the one that overclaimed. There is no error here, yet the
      // field must still be described.
      const input = screen.getByTestId("min-annual-salary-input");
      const description = screen.getByText(
        "Only hides postings we can read as annual US dollars whose whole range is below this amount.",
      );
      expect(description).toHaveAttribute("id");
      expect(input).toHaveAttribute("aria-describedby", description.id);
      // toHaveAccessibleDescription resolves aria-describedby the same way
      // a user agent does -- same pattern as the save-button pending-
      // reason assertion above, applied to this field.
      expect(input).toHaveAccessibleDescription(/whole range is below this amount/i);
    });

    it("appends the minimum-salary error to aria-describedby once it appears, rather than replacing the caveat", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input");
      const description = screen.getByText(
        "Only hides postings we can read as annual US dollars whose whole range is below this amount.",
      );

      // "120.000" is review fix 1's rejected-decimal-point case (see
      // parseSalaryInput's own doc comment) -- any of this field's four
      // tested error cases would do here, this just needs ONE.
      fireEvent.change(input, { target: { value: "120.000" } });

      const error = screen.getByTestId("min-annual-salary-error");
      expect(error).toHaveAttribute("id");
      // Both ids, description first -- the error is APPENDED, never swaps
      // the caveat out. A screen reader must announce both: the caveat it
      // already had, and now also the error.
      expect(input).toHaveAttribute("aria-describedby", `${description.id} ${error.id}`);
      // toHaveAccessibleDescription concatenates every element the
      // describedby list points at, in order -- so this is the direct
      // proof that BOTH the caveat and the error are announced together,
      // not that the error replaced the caveat.
      expect(input).toHaveAccessibleDescription(/whole range is below this amount/i);
      expect(input).toHaveAccessibleDescription(/whole dollar amount/i);
    });

    it("keeps announcing the caveat (minus the error) once the error is corrected", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("min-annual-salary-input");
      const description = screen.getByText(
        "Only hides postings we can read as annual US dollars whose whole range is below this amount.",
      );

      // Raise the error first (same case as the test above), then correct
      // it. The regression this guards against: if a refactor made the
      // error condition sticky, aria-describedby would keep pointing at a
      // removed element id and announce nothing -- the exact silent
      // failure this ticket exists to prevent. Unlike before this ticket,
      // correcting the error must NOT remove aria-describedby entirely --
      // the caveat is still there and must still be announced.
      fireEvent.change(input, { target: { value: "120.000" } });
      expect(screen.getByTestId("min-annual-salary-error")).toBeInTheDocument();
      expect(input).toHaveAttribute(
        "aria-describedby",
        `${description.id} min-annual-salary-error`,
      );

      fireEvent.change(input, { target: { value: "120000" } });

      expect(screen.queryByTestId("min-annual-salary-error")).not.toBeInTheDocument();
      expect(input).toHaveAttribute("aria-describedby", description.id);
    });

    it("the Cities and Job titles chip inputs are reachable by their card headings", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.getByLabelText("Cities")).toBe(screen.getByTestId("city-chip-input"));
      expect(screen.getByLabelText("Job titles")).toBe(screen.getByTestId("title-chip-input"));
    });

    it("associates the Cities input with its unresolved-location warnings via aria-describedby", async () => {
      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        nearLocations: ["Nowhereville"],
        nearbyCityWarnings: ['Couldn\'t match "Nowhereville" to a real place.'],
      };
      stubApi({ preferences: saved });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("city-chip-input");
      const warnings = screen.getByTestId("nearby-city-warnings");
      expect(warnings).toHaveAttribute("id");
      // ticket 2d779f4: the caption is always announced now too (same
      // "appended, never swapped out" shape as the minimum-salary caveat/
      // error pair) -- the warning is APPENDED to it, not a replacement.
      expect(input).toHaveAttribute("aria-describedby", `city-description ${warnings.id}`);
      expect(input).toHaveAccessibleDescription(/commuting to/i);
      expect(input).toHaveAccessibleDescription(/Nowhereville/i);
    });

    it("keeps announcing the caption (minus the warnings) once a save resolves the warnings", async () => {
      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        nearLocations: ["Nowhereville"],
        nearbyCityWarnings: ['Couldn\'t match "Nowhereville" to a real place.'],
      };
      stubApi({ preferences: saved });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("city-chip-input");
      expect(screen.getByTestId("nearby-city-warnings")).toBeInTheDocument();
      expect(input).toHaveAttribute("aria-describedby");

      // Same "NEVER SILENT" shape as the test above, but this time the
      // save response resolves the warning. The regression this guards
      // against: aria-describedby must disappear along with the warnings
      // element, not keep pointing at a removed id. Ticket 2d779f4 gave
      // the Cities caption its own id, so -- unlike before that ticket --
      // aria-describedby must NOT disappear entirely here: it reverts to
      // the caption's base id, the same "revert to base id, don't go
      // silent" shape as the minimum-salary caveat/error pair.
      const resolved: SearchPreferencesResponse = {
        ...saved,
        nearbyCityWarnings: [],
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(resolved)));
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(screen.queryByTestId("nearby-city-warnings")).not.toBeInTheDocument();
      });
      expect(input).toHaveAttribute("aria-describedby", "city-description");
      expect(input).toHaveAccessibleDescription(/commuting to/i);
    });

    // Ticket 2d779f4: 919b07d fixed this same defect (a CardDescription
    // with no id, so nothing could point aria-describedby at it) for the
    // minimum-salary field alone and left these four. Each test below
    // follows 919b07d's pattern exactly -- id on the CardDescription,
    // aria-describedby on the actual focusable control(s) -- and is
    // mutation-tested (remove the id, or the aria-describedby, and only
    // that field's own test should go red).

    it("announces the Cities caption with the field even with no warnings (ticket 2d779f4)", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("city-chip-input");
      const description = screen.getByText("Places you'd consider commuting to.");
      expect(description).toHaveAttribute("id", "city-description");
      expect(input).toHaveAttribute("aria-describedby", description.id);
      expect(input).toHaveAccessibleDescription(/commuting to/i);
    });

    it("announces the data-sources caption with each source checkbox (ticket 2d779f4)", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const checkbox = screen.getByTestId("data-source-checkbox-greenhouse");
      const description = screen.getByText(
        /Which sources to check\. Live search runs against them\./,
      );
      expect(description).toHaveAttribute("id", "data-sources-description");
      expect(checkbox).toHaveAttribute("aria-describedby", description.id);
      expect(checkbox).toHaveAccessibleDescription(/live search runs against them/i);
    });

    it("states that at least one data source is required (ticket 092832e)", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const description = screen.getByText(/At least one source is needed for a search to run\./);
      expect(description).toHaveAttribute("id", "data-sources-description");
    });

    it("announces the resume-selection caption with each resume's checkbox (ticket 2d779f4)", async () => {
      stubResumeApi({ initialResumes: [makeResume({ id: "r1", name: "Resume One" })] });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("resume-row-r1")).toBeInTheDocument();
      });

      const checkbox = screen.getByTestId("resume-checkbox-r1");
      const description = screen.getByText(/checked resumes are what I score job matches against/i);
      expect(description).toHaveAttribute("id", "resume-selection-description");
      expect(checkbox).toHaveAttribute("aria-describedby", description.id);
      expect(checkbox).toHaveAccessibleDescription(/score job matches against/i);
    });

    it("announces the Job titles caption with the field (ticket 2d779f4)", async () => {
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const input = screen.getByTestId("title-chip-input");
      const description = screen.getByText(/Any match passes\./);
      expect(description).toHaveAttribute("id", "title-description");
      expect(input).toHaveAttribute("aria-describedby", description.id);
      expect(input).toHaveAccessibleDescription(/any match passes/i);
    });

    it("the add-a-resume name and file inputs have accessible names", async () => {
      stubResumeApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.queryByTestId("resume-list-loading")).not.toBeInTheDocument();
      });

      expect(screen.getByLabelText("Resume name")).toBe(
        screen.getByTestId("add-resume-name-input"),
      );
      expect(screen.getByLabelText("Resume file")).toBe(
        screen.getByTestId("add-resume-file-input"),
      );
    });

    it("a resume's rename input has an accessible name naming that resume", async () => {
      stubResumeApi({ initialResumes: [makeResume({ id: "r1", name: "Old Name" })] });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("resume-row-r1")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("resume-rename-button-r1"));

      expect(screen.getByLabelText("New name for Old Name")).toBe(
        screen.getByTestId("resume-rename-input-r1"),
      );
    });

    it("a CardTitle that did not opt in via htmlFor still renders a plain div", async () => {
      // This is the entire safety argument for touching card.tsx's shared
      // CardTitle at all: only call sites that pass htmlFor render a
      // <label>, and every other CardTitle on the page (and the rest of
      // the app -- e.g. DashboardPage's "Nothing to show yet",
      // SplashPage's "Sign in with Google") must be completely unaffected.
      // The "Remote" card on this page never opts in, so it's the
      // concrete regression case: if a refactor ever defaulted htmlFor to
      // "" instead of leaving it undefined, every CardTitle in the app
      // would turn into a label pointing at nothing.
      stubApi();
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.getByText("Remote").tagName).toBe("DIV");
    });
  });

  describe("unsaved draft persistence (ticket bcbb1ee)", () => {
    /** Fills every draft-covered field with a distinct, assertable value. */
    function fillEveryField() {
      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Seattle, WA" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });

      fireEvent.click(screen.getByTestId("expand-nearby-cities-checkbox"));
      fireEvent.click(screen.getByTestId("remote-ok-checkbox"));

      const salaryInput = screen.getByTestId("min-annual-salary-input");
      fireEvent.change(salaryInput, { target: { value: "120000" } });

      fireEvent.click(screen.getByTestId("data-source-checkbox-greenhouse"));

      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "Staff Engineer" } });
      fireEvent.keyDown(titleInput, { key: "Enter" });
    }

    it("restores every field individually after a reload with nothing saved", async () => {
      stubApi({ sessionUserId: "user-1" });

      const firstMount = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      fillEveryField();

      // A draft actually exists for this user before the reload -- the
      // premise of this whole test.
      expect(loadPrefsDraft("user-1")).not.toBeNull();

      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      // Server still answers EMPTY_PREFERENCES -- nothing was ever saved.
      stubApi({ sessionUserId: "user-1" });
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });

      // Each field asserted separately, per the ticket's own instruction.
      expect(screen.getByText("Seattle, WA")).toBeInTheDocument();
      expect(screen.getByTestId("expand-nearby-cities-checkbox")).toBeChecked();
      expect(screen.getByTestId("remote-ok-checkbox")).toBeChecked();
      expect((screen.getByTestId("min-annual-salary-input") as HTMLInputElement).value).toBe(
        "120000",
      );
      expect(screen.getByTestId("data-source-checkbox-greenhouse")).toBeChecked();
      expect(screen.getByText("Staff Engineer")).toBeInTheDocument();
    });

    it("a successful save clears the draft, so a stale draft never shadows freshly-saved server state", async () => {
      stubApi({ sessionUserId: "user-1" });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Austin, TX" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });

      expect(loadPrefsDraft("user-1")).not.toBeNull();

      const saved: SearchPreferencesResponse = {
        ...EMPTY_PREFERENCES,
        nearLocations: ["Austin, TX"],
        configured: true,
      };
      const saveFetch = vi.fn((url: string) => {
        if (url === SESSION_URL) {
          return Promise.resolve(jsonResponse({ user: { id: "user-1", email: "a@test.com" } }));
        }
        return Promise.resolve(jsonResponse(saved));
      });
      vi.stubGlobal("fetch", saveFetch);
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      // The draft is gone immediately after the save succeeds -- not just
      // "happens to look right on the next mount" below.
      expect(loadPrefsDraft("user-1")).toBeNull();

      // And the next mount shows exactly the freshly-saved server state,
      // with no "restored your unsaved changes" banner -- there is no
      // draft left for it to have restored.
      window.history.pushState({}, "", "/preferences");
      stubApi({ preferences: saved, sessionUserId: "user-1" });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByText("Austin, TX")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("prefs-draft-restored-banner")).not.toBeInTheDocument();
    });

    it("keys the draft per signed-in user id -- a different user id never sees the previous user's draft", async () => {
      stubApi({ sessionUserId: "user-a" });
      const firstMount = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Austin, TX" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });
      expect(loadPrefsDraft("user-a")).not.toBeNull();

      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      // A DIFFERENT signed-in user on what is, to the browser, the exact
      // same machine/profile -- this is the shared-browser scenario the
      // ticket calls out as the privacy risk.
      stubApi({ sessionUserId: "user-b" });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.queryByTestId("prefs-draft-restored-banner")).not.toBeInTheDocument();
      expect(screen.queryByText("Austin, TX")).not.toBeInTheDocument();
      expect(screen.queryAllByTestId("city-chip")).toHaveLength(0);
    });

    it("clears the draft when a 401 mid-visit signals the session has ended (this app's only sign-out signal today)", async () => {
      stubApi({ sessionUserId: "user-a" });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Austin, TX" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });
      expect(loadPrefsDraft("user-a")).not.toBeNull();

      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            jsonResponse({ error: "unauthenticated", message: "Sign in to continue." }, 401),
          ),
      );
      fireEvent.click(screen.getByTestId("save-preferences-button"));

      await waitFor(() => {
        expect(window.location.pathname).toBe("/");
      });

      expect(loadPrefsDraft("user-a")).toBeNull();
    });

    it("renders and the form still works unsaved when localStorage throws on both read and write", async () => {
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("storage blocked");
      });
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("storage blocked");
      });

      stubApi({ sessionUserId: "user-1" });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      // No banner -- a throwing read is indistinguishable from "no draft".
      expect(screen.queryByTestId("prefs-draft-restored-banner")).not.toBeInTheDocument();

      // The form still works: typing doesn't throw even though every
      // persist attempt underneath it does.
      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Chicago, IL" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });
      expect(screen.getByText("Chicago, IL")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("remote-ok-checkbox"));
      expect(screen.getByTestId("remote-ok-checkbox")).toBeChecked();

      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    });

    it("behaves identically to a page with no draft feature at all when no draft is present", async () => {
      stubApi({ sessionUserId: "user-1" });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      expect(screen.queryByTestId("prefs-draft-restored-banner")).not.toBeInTheDocument();
      expect(screen.queryByTestId("prefs-draft-discard-button")).not.toBeInTheDocument();
      expect(screen.getByTestId("expand-nearby-cities-checkbox")).not.toBeChecked();
      expect(screen.getByTestId("remote-ok-checkbox")).not.toBeChecked();
      expect(screen.queryAllByTestId("city-chip")).toHaveLength(0);
    });

    it("shows the restored-draft banner only when a draft was actually restored, and Discard reverts to the server snapshot", async () => {
      // A draft written directly (simulating a previous, unsaved visit),
      // for a DIFFERENT field than EMPTY_PREFERENCES' server values, so
      // Discard reverting to the server snapshot is a visible change.
      savePrefsDraft("user-1", {
        titleInclude: [],
        nearLocations: ["Drafted City"],
        remoteOk: true,
        expandNearbyCities: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
        minAnnualSalaryDraft: "",
        titlesTouched: false,
        titlesEmptiedByUser: false,
        newlyAddedTitles: [],
      });

      stubApi({ sessionUserId: "user-1" });
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByText("Drafted City")).toBeInTheDocument();
      expect(screen.getByTestId("remote-ok-checkbox")).toBeChecked();

      fireEvent.click(screen.getByTestId("prefs-draft-discard-button"));

      expect(screen.queryByTestId("prefs-draft-restored-banner")).not.toBeInTheDocument();
      expect(screen.queryByText("Drafted City")).not.toBeInTheDocument();
      expect(screen.getByTestId("remote-ok-checkbox")).not.toBeChecked();
      // Discarding must not resurrect the just-cleared draft on the very
      // next effect pass (see discardDraft's own comment on
      // persistArmedRef) -- confirmed directly against storage, not just
      // the banner, since the banner only ever reflects what the LOAD
      // effect found, not live persistence.
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("prunes newlyAddedTitles when its marked chip is removed, so the marker can't later reappear if the same title is typed back in by hand (ticket b5ab1b8 review F4, M3)", async () => {
      // The commit message's claim, pinned: the reviewer's mutation M3
      // (delete this prune) left 149/149 tests green before this test
      // existed.
      savePrefsDraft("user-1", {
        titleInclude: ["Ops Analyst"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
        minAnnualSalaryDraft: "",
        titlesTouched: true,
        titlesEmptiedByUser: false,
        newlyAddedTitles: [{ title: "Ops Analyst", fromResumeName: "Resume 1" }],
      });

      stubApi({ sessionUserId: "user-1" });
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByTestId("title-chip-note")).toHaveTextContent("· just added from Resume 1");

      fireEvent.click(screen.getByRole("button", { name: "Remove Ops Analyst" }));

      expect(screen.queryByTestId("title-chip-note")).not.toBeInTheDocument();
      // Persisted too, not just this render -- the pruned entry doesn't
      // survive into the next draft write.
      expect(loadPrefsDraft("user-1")?.newlyAddedTitles).toEqual([]);
    });

    it("resets newlyAddedTitles on Discard even though the chip itself survives, because the server's own titleInclude already contains that title (ticket b5ab1b8 review F4, M4)", async () => {
      // The commit message's other claim, pinned: the reviewer's mutation
      // M4 (delete this reset) also left 149/149 green before this test
      // existed. Server titleInclude deliberately already contains "Ops
      // Analyst" so the chip survives Discard regardless of this reset --
      // isolating the marker's own reset from the chip-removal path a
      // less careful test could ride on instead.
      savePrefsDraft("user-1", {
        titleInclude: ["Ops Analyst"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
        minAnnualSalaryDraft: "",
        titlesTouched: true,
        titlesEmptiedByUser: false,
        newlyAddedTitles: [{ title: "Ops Analyst", fromResumeName: "Resume 1" }],
      });

      stubApi({
        preferences: { ...EMPTY_PREFERENCES, titleInclude: ["Ops Analyst"], configured: true },
        sessionUserId: "user-1",
      });
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByTestId("title-chip-note")).toHaveTextContent("· just added from Resume 1");

      fireEvent.click(screen.getByTestId("prefs-draft-discard-button"));

      // The chip survives -- it's also the server's own titleInclude.
      expect(screen.getByText("Ops Analyst")).toBeInTheDocument();
      // But its marker is gone: discardDraft resets newlyAddedTitles to
      // the server snapshot's own `[]`, not merely titleInclude.
      expect(screen.queryByTestId("title-chip-note")).not.toBeInTheDocument();
    });

    it("restores and renders a draft whose newlyAddedTitles entries are malformed ([null, {}, a half-shaped object]) instead of crashing the page (ticket b5ab1b8 review F2)", async () => {
      // prefsDraft.ts validates newlyAddedTitles only at the "is it an
      // array" depth (shape-only, same as every other array field there)
      // -- a malformed ELEMENT is accepted by the validator. Before this
      // fix, chipNote's `.find((candidate) => candidate.title === value)`
      // and handleTitleChange's prune both read `entry.title` without a
      // null check and threw during render/update -- and because
      // PreferencesPage has no error boundary, that unmounted the whole
      // tree to a blank page, recurring on every reload since the bad
      // value lives in localStorage. Written directly to localStorage,
      // not via savePrefsDraft, since savePrefsDraft's own type doesn't
      // allow constructing this malformed a value.
      window.localStorage.setItem(
        "friendly-job-finder:prefs-draft:user-1",
        JSON.stringify({
          titleInclude: ["Ops Analyst"],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
          minAnnualSalaryUsd: null,
          minAnnualSalaryDraft: "",
          titlesTouched: true,
          newlyAddedTitles: [null, {}, { title: "Ops Analyst", fromResumeName: {} }],
        }),
      );

      // A THIRD site over this same malformed list -- re-review finding
      // F2(b): the merge branch's own state updater
      // (`...current.filter((entry) => !toAdd.includes(entry.title))`)
      // reads `entry.title` just as unguarded as chipNote and the prune
      // did, and throws the instant a later resume's titles actually
      // land and that branch runs -- moving the crash from page-load to
      // the-moment-titles-arrive rather than removing it. One mock
      // tracking call count: the mount-time poll answers the baseline
      // ["Ops Analyst"] (matching the restored draft, so the pre-fill
      // branch stays a no-op -- titleInclude is already non-empty and
      // titlesTouched is true), and the poll armed by the add below
      // answers a genuinely new title, "Business Analyst", so the merge
      // branch's `toAdd` is non-empty and that line actually runs over
      // the junk entries.
      let suggestionCalls = 0;
      const fetchMock = vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === SESSION_URL) {
          return Promise.resolve(
            jsonResponse({ user: { id: "user-1", email: "test@example.com" } }),
          );
        }
        if (url === RESUMES_URL && method === "GET") {
          return Promise.resolve(jsonResponse({ resumes: [] }));
        }
        if (url === RESUMES_URL && method === "POST") {
          return Promise.resolve(jsonResponse(makeResume({ id: "added-1", name: "Resume 1" })));
        }
        if (url === SUGGESTIONS_URL) {
          suggestionCalls += 1;
          const titles =
            suggestionCalls === 1 ? ["Ops Analyst"] : ["Ops Analyst", "Business Analyst"];
          return Promise.resolve(jsonResponse({ suggestedTitles: titles, pending: false }));
        }
        return Promise.resolve(
          jsonResponse({ ...EMPTY_PREFERENCES, titleInclude: ["Ops Analyst"] }),
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      render(<PreferencesPage />);

      // The page renders -- the crash this pins would instead leave
      // nothing in the DOM at all.
      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByText("Ops Analyst")).toBeInTheDocument();
      // The malformed entry's non-string fromResumeName falls back to the
      // same generic label the F1 fix uses, rather than interpolating
      // "[object Object]" into the note.
      expect(screen.getByTestId("title-chip-note")).toHaveTextContent(
        "· just added from a resume you just added",
      );

      // Add a resume and let its (genuinely new) title land -- this runs
      // the merge branch's own setNewlyAddedTitles updater over the same
      // malformed `current` list.
      const file = new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" });
      await waitFor(() => {
        expect(screen.getByTestId("add-resume-submit")).toBeInTheDocument();
      });
      fireEvent.change(screen.getByTestId("add-resume-file-input"), {
        target: { files: [file] },
      });
      fireEvent.click(screen.getByTestId("add-resume-submit"));

      // Still rendering, and the genuinely new title merged in -- not a
      // blank page from an uncaught TypeError in the merge branch.
      await waitFor(() => {
        expect(screen.getByText("Business Analyst")).toBeInTheDocument();
      });
      expect(screen.getByText("Ops Analyst")).toBeInTheDocument();

      // Removing a chip exercises handleTitleChange's prune over the
      // same malformed list without throwing either.
      fireEvent.click(screen.getByRole("button", { name: "Remove Ops Analyst" }));
      expect(screen.queryByText("Ops Analyst")).not.toBeInTheDocument();
    });

    it("does not persist a draft, and the resume-suggestions note still renders, when a first-time user's suggestions pre-fill titles and they type nothing (required fix 1)", async () => {
      // The exact scenario the reviewer reproduced end to end: a
      // first-time user (EMPTY_PREFERENCES, configured: false) whose
      // suggestions pre-fill the title chips, who never types anything
      // at all. Before this fix, the pre-fill effect's own
      // setTitleInclude tripped the already-armed auto-persist effect
      // (its first run was consumed by the "ready" commit), writing a
      // "draft" that was really just the machine pre-fill.
      stubApi({ suggestions: ["Backend Engineer"], sessionUserId: "user-1" });

      const firstMount = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByText("Backend Engineer")).toBeInTheDocument();
      });
      expect(screen.getByTestId("title-suggestions-note")).toBeInTheDocument();

      // The user types nothing at all. No draft should exist for them.
      expect(loadPrefsDraft("user-1")).toBeNull();

      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      // Same server answer on the next visit -- still nothing saved.
      stubApi({ suggestions: ["Backend Engineer"], sessionUserId: "user-1" });
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByText("Backend Engineer")).toBeInTheDocument();
      });
      // No false "Restored your unsaved changes" banner over changes the
      // user never made...
      expect(screen.queryByTestId("prefs-draft-restored-banner")).not.toBeInTheDocument();
      // ...and the chips' provenance is still correctly labelled as coming
      // from the resume, not mislabelled as a restored draft (which would
      // have suppressed this note, since titleInclude would be non-empty
      // for a reason unrelated to a fresh suggestions fetch).
      expect(screen.getByTestId("title-suggestions-note")).toBeInTheDocument();
    });

    it("treats a signed-in user with an empty-string id as having no signed-in user at all -- never writing an unscoped draft key (required fix 2)", async () => {
      stubApi({ sessionUserId: "" });
      render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Denver, CO" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });

      // No unscoped key (the bare DRAFT_KEY_PREFIX, with no user id
      // appended) was ever written -- confirmed against the real
      // localStorage keys, not just "no draft for user-1", since an
      // empty-string id would produce a DIFFERENT key than that one.
      expect(Object.keys(window.localStorage)).toHaveLength(0);
    });

    it("a restored draft with a non-empty titleInclude leaves Save enabled while suggestions are still in flight, and arriving suggestions never overwrite the restored titles (pins the bcbb1ee/4c74773 interaction)", async () => {
      savePrefsDraft("user-1", {
        titleInclude: ["Staff Engineer"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
        minAnnualSalaryDraft: "",
        titlesTouched: true,
        titlesEmptiedByUser: false,
        newlyAddedTitles: [],
      });

      let resolveSuggestions: (response: Response) => void = () => {};
      const suggestionsPromise = new Promise<Response>((r) => {
        resolveSuggestions = r;
      });
      stubApi({ sessionUserId: "user-1", suggestions: suggestionsPromise });

      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByText("Staff Engineer")).toBeInTheDocument();
      // The suggestions fetch is still unresolved at this point, yet Save
      // is already enabled: a restored, non-empty titleInclude makes
      // `suggestionsLoading` false from the very first render, exactly
      // like a saved or freshly-typed title already does -- the pre-fill
      // effect's own guard (titleInclude must be empty) means suggestions
      // could never reach the chips here anyway.
      expect(screen.getByTestId("save-preferences-button")).toBeEnabled();

      await act(async () => {
        resolveSuggestions(jsonResponse({ suggestedTitles: ["Backend Engineer"] }));
        await suggestionsPromise;
      });

      // Arriving suggestions do not overwrite the restored titles.
      expect(screen.getByText("Staff Engineer")).toBeInTheDocument();
      expect(screen.queryByText("Backend Engineer")).not.toBeInTheDocument();
      expect(screen.getByTestId("save-preferences-button")).toBeEnabled();
    });

    it("a restored draft with an EMPTY titleInclude and titlesTouched: false (never reached titles) still gates Save while suggestions are in flight, same as ticket 4c74773 requires with no draft at all", async () => {
      savePrefsDraft("user-1", {
        titleInclude: [],
        nearLocations: ["Austin, TX"],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
        minAnnualSalaryDraft: "",
        titlesTouched: false,
        titlesEmptiedByUser: false,
        newlyAddedTitles: [],
      });

      // Never resolves during this test -- same technique as the
      // ticket-4c74773 "renders the whole form immediately... gating
      // only Save" test above.
      stubApi({ sessionUserId: "user-1", suggestions: new Promise<Response>(() => {}) });

      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByText("Austin, TX")).toBeInTheDocument();
      expect(screen.getByTestId("save-preferences-button")).toBeDisabled();
    });

    it("preserves a DELIBERATELY emptied title list across reload, even though resume suggestions would otherwise refill it (bcbb1ee adversarial review's blocking finding)", async () => {
      // The reviewer's exact end-to-end repro: a first-time user
      // (EMPTY_PREFERENCES, configured: false) whose suggestions pre-fill
      // two chips, who removes BOTH of them on purpose, then types
      // something unrelated (arming auto-persist), then reloads.
      stubApi({
        suggestions: ["Backend Engineer", "Data Engineer"],
        sessionUserId: "user-1",
      });

      const firstMount = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByText("Backend Engineer")).toBeInTheDocument();
      });
      expect(screen.getByText("Data Engineer")).toBeInTheDocument();

      // Removes every chip -- they don't want either suggestion.
      fireEvent.click(screen.getByRole("button", { name: "Remove Backend Engineer" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove Data Engineer" }));
      expect(screen.queryAllByTestId("title-chip")).toHaveLength(0);

      // Types a city, which arms (and this time, fires) auto-persist.
      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Seattle, WA" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });

      const draft = loadPrefsDraft("user-1");
      expect(draft).not.toBeNull();
      expect(draft?.titleInclude).toEqual([]);
      // The premise of the whole bug: the draft alone cannot tell "never
      // reached titles" apart from "emptied them on purpose" unless this
      // is also true.
      expect(draft?.titlesTouched).toBe(true);

      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      // Reload: same never-saved server state and the SAME suggestions
      // still on offer -- the exact scenario where the bug resurrected
      // the deleted chips the instant suggestions re-arrived.
      stubApi({
        suggestions: ["Backend Engineer", "Data Engineer"],
        sessionUserId: "user-1",
      });
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByText("Seattle, WA")).toBeInTheDocument();

      // Save must not be stuck gated either -- a restored, deliberately-
      // touched draft disables the "finding title suggestions" gate from
      // the very first render, the same way an in-session touch already
      // does.
      expect(screen.getByTestId("save-preferences-button")).toBeEnabled();
      expect(screen.queryByTestId("title-suggestions-loading")).not.toBeInTheDocument();

      // Give the suggestions fetch (which still runs -- configured is
      // still false) every chance to resolve and reach the pre-fill
      // effect, and keep re-checking until it settles. Before the fix,
      // THIS is exactly where the deleted chips came back -- this assertion
      // would fail (and, unlike a one-shot assertion made immediately
      // after render, could not pass merely by running before the
      // suggestions fetch resolves).
      await waitFor(() => {
        expect(screen.queryAllByTestId("title-chip")).toHaveLength(0);
      });
      expect(screen.queryByText("Backend Engineer")).not.toBeInTheDocument();
      expect(screen.queryByText("Data Engineer")).not.toBeInTheDocument();
      // The chips' provenance note must not appear either -- nothing was
      // (re-)pre-filled from a resume this visit.
      expect(screen.queryByTestId("title-suggestions-note")).not.toBeInTheDocument();
    });

    it("an UNCOMMITTED keystroke in Job titles must not suppress resume suggestions across a reload (ticket d1cf7b0)", async () => {
      // The ticket's exact repro: a first-time user whose resume was
      // already uploaded (so suggestions are on offer the moment this
      // page loads -- EMPTY_PREFERENCES, configured: false) types a
      // single character into Job titles and deletes it, WITHOUT ever
      // committing a chip, then edits something unrelated (arming and
      // firing auto-persist), then reloads. Before this fix,
      // markTitlesTouched's keystroke-level `titlesTouched: true` was
      // the only signal the pre-fill guard and the suggestions retry
      // loop had, and a restored `titlesTouched: true` is
      // indistinguishable from a deliberately emptied list -- so the
      // resume's suggestions never arrived, silently and permanently,
      // for a user who did nothing but type and delete a typo.
      // Deferred, and deliberately never delivered during this first
      // mount: the whole point is that the keystroke happens WHILE an
      // analysis is still in flight (the ordinary case -- a resume
      // upload's analysis routinely outlasts the moment the user starts
      // typing), so nothing here depends on whether or when it
      // resolves. Letting it dangle, uncommitted, through `unmount()`
      // below is harmless -- the effect's own cleanup sets `cancelled`.
      const firstMountSuggestionsPromise = new Promise<Response>(() => {});
      stubApi({
        suggestions: firstMountSuggestionsPromise,
        sessionUserId: "user-1",
      });

      const firstMount = render(<PreferencesPage />);
      await waitFor(() => {
        expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
      });

      const titleInput = screen.getByTestId("title-chip-input");
      fireEvent.change(titleInput, { target: { value: "s" } });
      fireEvent.change(titleInput, { target: { value: "" } });
      // No chip was ever committed -- true unconditionally here, since
      // the suggestions fetch above hasn't even resolved yet.
      expect(screen.queryAllByTestId("title-chip")).toHaveLength(0);

      // Types a city, which arms (and this time, fires) auto-persist --
      // same technique as the deliberately-emptied test above.
      const cityInput = screen.getByTestId("city-chip-input");
      fireEvent.change(cityInput, { target: { value: "Seattle, WA" } });
      fireEvent.keyDown(cityInput, { key: "Enter" });

      const draft = loadPrefsDraft("user-1");
      expect(draft).not.toBeNull();
      expect(draft?.titleInclude).toEqual([]);
      // The premise of the whole bug: titlesTouched alone cannot tell
      // "touched but never committed anything" apart from "emptied a
      // real list on purpose" -- both wrote `titlesTouched: true` here.
      expect(draft?.titlesTouched).toBe(true);
      // The fix: the field that actually decides suppression correctly
      // records that nothing was ever committed, let alone deliberately
      // removed.
      expect(draft?.titlesEmptiedByUser).toBe(false);

      firstMount.unmount();
      window.history.pushState({}, "", "/preferences");
      stubApi({
        suggestions: ["Backend Engineer", "Data Engineer"],
        sessionUserId: "user-1",
      });
      render(<PreferencesPage />);

      await waitFor(() => {
        expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
      });
      expect(screen.getByText("Seattle, WA")).toBeInTheDocument();

      // THE BUG: before the fix, these suggestions never arrived, this
      // provenance note never rendered, and the chip count stayed 0
      // forever (not just transiently while the fetch was in flight).
      await waitFor(() => {
        expect(screen.queryAllByTestId("title-chip")).toHaveLength(2);
      });
      expect(screen.getByText("Backend Engineer")).toBeInTheDocument();
      expect(screen.getByText("Data Engineer")).toBeInTheDocument();
      expect(screen.getByTestId("title-suggestions-note")).toBeInTheDocument();
      // Save must not be stuck disabled either.
      expect(screen.getByTestId("save-preferences-button")).toBeEnabled();
    });

    describe("the four title-field states this ticket distinguishes (ticket d1cf7b0)", () => {
      async function renderReadyWithDraftPersistence(sessionUserId = "user-1") {
        stubApi({ sessionUserId });
        render(<PreferencesPage />);
        await waitFor(() => {
          expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
        });
      }

      it("never touched: both titlesTouched and titlesEmptiedByUser stay false", async () => {
        await renderReadyWithDraftPersistence();

        const cityInput = screen.getByTestId("city-chip-input");
        fireEvent.change(cityInput, { target: { value: "Seattle, WA" } });
        fireEvent.keyDown(cityInput, { key: "Enter" });

        const draft = loadPrefsDraft("user-1");
        expect(draft?.titleInclude).toEqual([]);
        expect(draft?.titlesTouched).toBe(false);
        expect(draft?.titlesEmptiedByUser).toBe(false);
      });

      it("touched but never committed a chip: titlesTouched goes true, titlesEmptiedByUser stays false", async () => {
        await renderReadyWithDraftPersistence();

        const titleInput = screen.getByTestId("title-chip-input");
        fireEvent.change(titleInput, { target: { value: "s" } });
        fireEvent.change(titleInput, { target: { value: "" } });

        const cityInput = screen.getByTestId("city-chip-input");
        fireEvent.change(cityInput, { target: { value: "Seattle, WA" } });
        fireEvent.keyDown(cityInput, { key: "Enter" });

        const draft = loadPrefsDraft("user-1");
        expect(draft?.titleInclude).toEqual([]);
        expect(draft?.titlesTouched).toBe(true);
        expect(draft?.titlesEmptiedByUser).toBe(false);
      });

      it("committed then emptied on purpose: both titlesTouched and titlesEmptiedByUser go true", async () => {
        await renderReadyWithDraftPersistence();

        const titleInput = screen.getByTestId("title-chip-input");
        fireEvent.change(titleInput, { target: { value: "Staff Engineer" } });
        fireEvent.keyDown(titleInput, { key: "Enter" });
        expect(screen.queryAllByTestId("title-chip")).toHaveLength(1);

        fireEvent.click(screen.getByRole("button", { name: "Remove Staff Engineer" }));
        expect(screen.queryAllByTestId("title-chip")).toHaveLength(0);

        const draft = loadPrefsDraft("user-1");
        expect(draft?.titleInclude).toEqual([]);
        expect(draft?.titlesTouched).toBe(true);
        expect(draft?.titlesEmptiedByUser).toBe(true);
      });

      it("committed and kept: titlesTouched goes true, titlesEmptiedByUser stays false (titleInclude is non-empty)", async () => {
        await renderReadyWithDraftPersistence();

        const titleInput = screen.getByTestId("title-chip-input");
        fireEvent.change(titleInput, { target: { value: "Staff Engineer" } });
        fireEvent.keyDown(titleInput, { key: "Enter" });

        const draft = loadPrefsDraft("user-1");
        expect(draft?.titleInclude).toEqual(["Staff Engineer"]);
        expect(draft?.titlesTouched).toBe(true);
        expect(draft?.titlesEmptiedByUser).toBe(false);
      });
    });

    it("a restored draft that never reached titles still unsticks Save via the wall-clock backstop when the suggestions request hangs forever (the blocking fix does not reintroduce a stuck gate)", async () => {
      // Proof, not argument, that restoring titlesTouched cannot defeat
      // ticket 4c74773's wall-clock backstop for the case it's supposed
      // to keep protecting: a draft that never touched titles at all
      // (titlesTouched: false, same as having no draft), combined with a
      // suggestions request that never settles (no AbortController, no
      // deadline of its own -- see the suggestions effect's own
      // gateBackstop comment). Fake timers at the same 600,000ms-plus
      // scale as the pre-existing non-draft backstop test.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        savePrefsDraft("user-1", {
          titleInclude: [],
          nearLocations: ["Austin, TX"],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
          minAnnualSalaryUsd: null,
          minAnnualSalaryDraft: "",
          titlesTouched: false,
          titlesEmptiedByUser: false,
          newlyAddedTitles: [],
        });

        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            if (url === SUGGESTIONS_URL) return new Promise<Response>(() => {});
            if (url === SESSION_URL) {
              return Promise.resolve(jsonResponse({ user: { id: "user-1", email: "a@test.com" } }));
            }
            return Promise.resolve(jsonResponse(EMPTY_PREFERENCES));
          }),
        );

        render(<PreferencesPage />);
        await waitFor(() => {
          expect(screen.getByTestId("prefs-draft-restored-banner")).toBeInTheDocument();
        });
        // Still gated, same as the no-draft case -- this draft's
        // titlesTouched is false, so nothing about restoring it should
        // have changed this.
        expect(screen.getByTestId("save-preferences-button")).toBeDisabled();

        const BOUND_MS = SUGGESTION_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(BOUND_MS * 15);
        });

        await waitFor(() => {
          expect(screen.getByTestId("save-preferences-button")).not.toBeDisabled();
        });
        expect(screen.queryByTestId("save-preferences-pending-reason")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
