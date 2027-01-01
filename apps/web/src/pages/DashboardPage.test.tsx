import {
  APPLICATION_STATUSES,
  type ApplicationResponse,
  type ApplicationResumeScoreResponse,
  type ApplicationStatusEventResponse,
  type EmailImportCandidateResponse,
  type EmailImportCreatedApplicationResponse,
  type EmailImportPendingCountResponse,
  type EmailImportScanResponse,
  type EmailImportUncertainCandidateResponse,
  type EmailStatusChoiceResponse,
  type EmailStatusUpdateResponse,
  type ListApplicationsResponse,
  type SearchRunSummaryResponse,
  type SearchStatusResponse,
} from "@friendly-job-finder/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LANDED_HIGHLIGHT_MS,
  ROW_LEAVE_MS,
  ROW_SETTLE_MS,
} from "@/components/dashboard/EmailToolsSection";
import { STATUS_ROW_ACCENT_CLASS } from "@/components/dashboard/statusVisuals";
import { UNKNOWN_ROLE_LABEL } from "@/lib/unknownRole";
import { FIRST_SEARCH_PREFS_SAVE_FLAG } from "@/pages/PreferencesPage";
import DashboardPage, {
  APPLYBOT_QUEUE_POLL_INTERVAL_MS,
  ApplicationRow,
  REQUEST_TIMEOUT_MS,
  SCORE_REFETCH_INTERVAL_MS,
  SCORE_REFETCH_TIMEOUT_MS,
  SEARCH_STATUS_POLL_DELAYS_MS,
} from "./DashboardPage.tsx";

// Ticket 028607b: ApplyBot's UI is gated behind APPLYBOT_UI_ENABLED
// (lib/features.ts), which shipped `false` from 2026-12-15 until ticket
// e5e0f10 flipped it to `true` on 2026-12-31. Every pre-existing test in
// this file exercises the ENABLED behaviour, so the flag is forced ON here
// by default -- that is what kept the then-hidden feature covered (and
// therefore not silently rotting) while it was off, and it still matches
// what the real constant now ships. The "ApplyBot hidden" describe at the
// bottom flips it off, to cover the constant's other value.
//
// Ticket 2dd48a2 removed the Gmail email-tools UI flag (originally named
// for a scaffold, ticket bc73c22; renamed by ticket 0022243 when the
// feature went real) -- the section it used to gate is fully integrated
// and ships to every real user now. The only remaining gate on that
// section is `lastSearchRun !== null`, which is not a flag and has
// nothing to mock here; see the "Gmail email tools on the dashboard"
// describe below.
const featureFlags = vi.hoisted(() => ({
  applybotUiEnabled: true,
}));
vi.mock("@/lib/features", () => ({
  get APPLYBOT_UI_ENABLED() {
    return featureFlags.applybotUiEnabled;
  },
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A single resumeScores entry, defaulting to "checked but not yet scored" (all nulls). */
function makeResumeScore(
  overrides: Partial<ApplicationResumeScoreResponse> = {},
): ApplicationResumeScoreResponse {
  return {
    resumeId: "resume-1",
    resumeName: "Resume",
    matchScore: null,
    components: null,
    rationale: null,
    levelFit: null,
    levelFitNote: null,
    strengths: null,
    gaps: null,
    scoredAt: null,
    ...overrides,
  };
}

/**
 * Ticket 5326e01 removed the six flat match-scoring fields
 * (matchScore/rationale/levelFit/levelFitNote/strengths/gaps) that used to
 * live directly on ApplicationResponse -- they now live only inside each
 * `resumeScores` entry (see that type in packages/shared). Most of this
 * file's fixtures care about exactly one checked resume, so this helper
 * keeps accepting the old `matchScore`/`rationale` shorthand and builds
 * the one-entry `resumeScores` array (plus the matching `bestMatchScore`)
 * from it, rather than making every call site spell out the full array --
 * a test convenience, not the real wire shape.
 *
 * `resumeScores`/`bestMatchScore` can still be passed explicitly (and win
 * over the shorthand) for tests that need more than one checked resume.
 * With neither the shorthand nor an explicit override, the default is "no
 * checked resumes" (an empty array, matching ApplicationResponse's own
 * documented default for a user with nothing checked) -- ResumeScoreBars
 * renders nothing at all for that case, same as before this ticket's
 * badge/rationale UI existed.
 */
function makeApplication(
  overrides: Partial<ApplicationResponse> & {
    matchScore?: number | null;
    rationale?: string | null;
  } = {},
): ApplicationResponse {
  const { matchScore, rationale, resumeScores, bestMatchScore, ...rest } = overrides;
  const usesShorthand = matchScore !== undefined;
  return {
    id: "app-1",
    company: "Acme Co",
    role: "Senior Widget Engineer",
    notes: null,
    // Null by default, matching most fixtures here that don't care about
    // the "Apply manually" button (ticket f33049c) -- tests for that button
    // override this explicitly.
    jobUrl: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    currentStatus: "applied",
    statusHistory: [],
    resumeScores:
      resumeScores ??
      (usesShorthand
        ? [makeResumeScore({ matchScore: matchScore ?? null, rationale: rationale ?? null })]
        : []),
    bestMatchScore: bestMatchScore ?? (usesShorthand ? (matchScore ?? null) : null),
    // Ticket 6b20ce5. Defaults match what every EXISTING fixture in this
    // file implicitly assumed before these fields existed: a scoreable,
    // search/manually-created row (`hasPosting: true`, `origin: "app"`).
    // The "no posting" / "imported" describe block below overrides both
    // explicitly -- that is the ONLY place in this file that should.
    hasPosting: true,
    origin: "app",
    // Ticket 3aa8f47: the default is "ApplyBot is not holding this
    // application", which is what every fixture in this file implicitly
    // assumed before the field existed -- the row's apply button stays
    // enabled. The "ApplyBot already has this row" describe block below
    // overrides it explicitly, and is the only place that should.
    activeApplyBotJob: null,
    // Ticket 843d8d9: the default is "ApplyBot's last run on this
    // application has nothing to report", which is what every fixture in
    // this file implicitly assumed before the field existed -- the row
    // renders no ApplyBot notice at all. The "ApplyBot's last run" describe
    // block below overrides it explicitly, and is the only place that
    // should.
    lastApplyBotOutcome: null,
    ...rest,
  };
}

describe("DashboardPage", () => {
  beforeEach(() => {
    featureFlags.applybotUiEnabled = true;
    window.history.pushState({}, "", "/dashboard");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.pushState({}, "", "/");
    // Tests in this file share one jsdom window (vitest's "jsdom"
    // environment resets per FILE, not per `it`) -- clear this one key so
    // a flag set by one test can't leak into the next.
    window.sessionStorage.removeItem(FIRST_SEARCH_PREFS_SAVE_FLAG);
  });

  it("redirects to the splash page instead of rendering dashboard content when signed out", async () => {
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

    render(<DashboardPage />);

    await waitFor(() => {
      expect(window.location.pathname).toBe("/");
    });

    // Replace, not push -- see router.tsx: an unasked-for redirect must not
    // leave "/dashboard" as a Back-able history entry.
    expect(replaceSpy).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("application-list")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-empty-state")).not.toBeInTheDocument();

    replaceSpy.mockRestore();
    pushSpy.mockRestore();
  });

  it("redirects to the splash page instead of rendering dashboard content when signed in but no resume is linked (ticket 95e99a7)", async () => {
    // apps/api/src/applications/routes.ts's requireResume answers exactly
    // this -- 403 resume_required -- for a signed-in user with no linked
    // resume. The dashboard gate has to treat it the same as a 401: back
    // to "/", where both halves of onboarding live.
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ error: "resume_required", message: "Upload a resume to continue." }, 403),
        ),
    );
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    render(<DashboardPage />);

    await waitFor(() => {
      expect(window.location.pathname).toBe("/");
    });

    expect(replaceSpy).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("application-list")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-empty-state")).not.toBeInTheDocument();

    replaceSpy.mockRestore();
    pushSpy.mockRestore();
  });

  it("shows a friendly empty state for a user with zero applications", async () => {
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    // Ticket 8ebc1ad: EmptyState's CTA now also depends on GET
    // /preferences' `configured` flag, resolved to a CONFIRMED `false`
    // here (not left to an implicit/undefined fallback) -- the new
    // three-way render condition treats anything other than a literal
    // `true` or `false` as "still loading" and shows neither CTA, so this
    // fixture must answer explicitly to keep exercising the "confirmed
    // unconfigured" path this test is actually about.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: false,
              titleInclude: [],
              nearLocations: [],
              remoteOk: false,
              dataSources: [],
            }),
          );
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
    });
    expect(screen.getByText(/nothing to show yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/lorem ipsum/i)).not.toBeInTheDocument();
    // Must not imply the 5-event statusHistory tail is a complete record.
    expect(screen.queryByText(/full history/i)).not.toBeInTheDocument();

    // The empty state's CTA into /preferences (ticket 6fd665c) -- a
    // reachable link, not a forced redirect: this page must still render
    // its own content rather than bouncing the user away.
    const cta = screen.getByTestId("preferences-cta");
    expect(cta).toBeInTheDocument();
    // Button's `asChild` merges its props (including this test id) onto the
    // single <a> child via Radix Slot, so `cta` IS the anchor itself here,
    // not a wrapper to drill into.
    expect(cta).toHaveAttribute("href", "/preferences");

    // Ticket 8ebc1ad: "Run search now" is gated on search preferences
    // being configured -- unconfigured here, so it must stay hidden.
    expect(screen.queryByTestId("run-search-now-button")).not.toBeInTheDocument();
  });

  it("does not show the /preferences CTA once the user has applications", async () => {
    const body: ListApplicationsResponse = {
      applications: [makeApplication({})],
      pagination: { limit: 20, offset: 0, total: 1 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("preferences-cta")).not.toBeInTheDocument();

    // Ticket 97bde9a: a direct "Preferences" header link, equal and
    // separate from "Settings", stays reachable even once the empty-state
    // CTA is gone (i.e. once the user has applications).
    expect(screen.getByTestId("preferences-link")).toHaveAttribute("href", "/preferences");
  });

  describe("search preferences gating (ticket 8ebc1ad)", () => {
    const EMPTY_APPLICATIONS: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };

    // Mirrors the real SearchPreferencesResponse shape (packages/shared's
    // `configured` field, ticket f1e686b) for the GET /preferences branch,
    // and falls back to `applicationsBody` for everything else (GET
    // /applications, /auth/session, /application-preferences, etc.) --
    // same single-fallback pattern this file already uses elsewhere.
    // `configured: "pending"` returns a promise that never resolves, to
    // exercise the "GET /preferences hasn't answered yet" tri-state.
    function mockFetchWithSearchPreferencesConfigured(
      applicationsBody: ListApplicationsResponse,
      configured: boolean | "pending",
    ) {
      return vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          if (configured === "pending") {
            return new Promise<Response>(() => {
              // Deliberately never resolves.
            });
          }
          return Promise.resolve(
            jsonResponse({
              configured,
              // Ticket c5a5100: non-empty when genuinely configured, so
              // this helper models a REAL configured user (one run.ts's
              // gate would actually search for), not the empty-list
              // misconfiguration that ticket is about -- that gets its
              // own dedicated describe/helper further down. `configured:
              // false` leaves these empty too, same as a user who never
              // saved anything; it doesn't matter either way since every
              // render site here hides "Run search now" whenever
              // `configured !== true`.
              titleInclude: configured === true ? ["Engineer"] : [],
              nearLocations: [],
              remoteOk: false,
              dataSources: configured === true ? ["greenhouse"] : [],
            }),
          );
        }
        return Promise.resolve(jsonResponse(applicationsBody));
      });
    }

    it("shows the 'Tell me what you're looking for' CTA and hides 'Run search now' when search preferences are unconfigured, with zero applications", async () => {
      vi.stubGlobal("fetch", mockFetchWithSearchPreferencesConfigured(EMPTY_APPLICATIONS, false));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
      });
      expect(screen.getByTestId("preferences-cta")).toBeInTheDocument();
      expect(screen.queryByTestId("run-search-now-button")).not.toBeInTheDocument();
    });

    it("shows 'Run search now', not the preferences CTA, when search preferences are configured but there are zero applications", async () => {
      vi.stubGlobal("fetch", mockFetchWithSearchPreferencesConfigured(EMPTY_APPLICATIONS, true));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
      expect(screen.queryByTestId("preferences-cta")).not.toBeInTheDocument();
      expect(screen.getByText(/try running a search/i)).toBeInTheDocument();
    });

    it("shows neither CTA -- not even the old 'Tell me what you're looking for' one -- while GET /preferences is still resolving (opus review, 8ebc1ad): a not-yet-loaded answer must never render as a confirmed false", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetchWithSearchPreferencesConfigured(EMPTY_APPLICATIONS, "pending"),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
      });
      // Neither CTA requires a confirmed answer that hasn't arrived yet --
      // showing "Tell me what you're looking for" here would be exactly the
      // flash this ticket exists to prevent, just gated on a different flag
      // than the one Nicole hit live.
      expect(screen.queryByTestId("preferences-cta")).not.toBeInTheDocument();
      expect(screen.queryByTestId("run-search-now-button")).not.toBeInTheDocument();
    });

    it("hides 'Run search now' when search preferences are unconfigured even though applications already exist", async () => {
      const withApplications: ListApplicationsResponse = {
        applications: [makeApplication({})],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", mockFetchWithSearchPreferencesConfigured(withApplications, false));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("run-search-now-button")).not.toBeInTheDocument();
    });

    it("shows 'Run search now' when search preferences are configured and applications already exist -- the pre-existing path this ticket must leave unaffected", async () => {
      const withApplications: ListApplicationsResponse = {
        applications: [makeApplication({})],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", mockFetchWithSearchPreferencesConfigured(withApplications, true));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
    });
  });

  describe("empty-preference 'Run search now' is distinguishable from a genuine zero-result search (ticket c5a5100)", () => {
    const EMPTY_APPLICATIONS: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };

    // A saved preferences row (configured: true) with whichever
    // title/source lists the test asks for -- unlike
    // mockFetchWithSearchPreferencesConfigured above, this lets each test
    // choose both lists independently, which is the whole point of this
    // describe: apps/api/src/search/run.ts's gate
    // (`titlePhrases.length > 0 && dataSources.length > 0`) fails
    // independently for either one, and the ticket is explicit that fixing
    // only one is fixing it "by halves".
    function mockFetchWithPreferenceLists(
      applicationsBody: ListApplicationsResponse,
      lists: { titleInclude: string[]; dataSources: string[] },
      extra: { lastRun?: SearchRunSummaryResponse } = {},
    ) {
      return vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              titleInclude: lists.titleInclude,
              nearLocations: [],
              remoteOk: false,
              dataSources: lists.dataSources,
            }),
          );
        }
        if (url.includes("/search/status")) {
          return Promise.resolve(jsonResponse({ running: false, lastRun: extra.lastRun ?? null }));
        }
        return Promise.resolve(jsonResponse(applicationsBody));
      });
    }

    it("disables 'Run search now' and names the job title as the reason when titleInclude is empty but dataSources is not", async () => {
      const fetchMock = mockFetchWithPreferenceLists(EMPTY_APPLICATIONS, {
        titleInclude: [],
        dataSources: ["greenhouse"],
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
      const reason = screen.getByTestId("search-preferences-empty-reason");
      expect(reason).toHaveTextContent(/job title/i);
      expect(reason).not.toHaveTextContent(/source/i);
      // The user must be able to reach the fix from here (ticket's
      // explicit requirement), not just be told something is wrong.
      expect(within(reason).getByRole("link")).toHaveAttribute("href", "/preferences");

      // Prevention, not just a disabled-looking button: an attempted click
      // must never reach POST /search/run. fireEvent on a genuinely
      // disabled <button> does not fire React's onClick (jsdom honors the
      // disabled attribute, same as a real browser), so this also proves
      // the `disabled` prop is doing real work, not just a visual class.
      fireEvent.click(screen.getByTestId("run-search-now-button"));
      await Promise.resolve();
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/search/run"))).toBe(
        false,
      );
    });

    it("disables 'Run search now' and names the source as the reason when dataSources is empty but titleInclude is not", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetchWithPreferenceLists(EMPTY_APPLICATIONS, {
          titleInclude: ["Engineer"],
          dataSources: [],
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
      const reason = screen.getByTestId("search-preferences-empty-reason");
      expect(reason).toHaveTextContent(/source/i);
      expect(reason).not.toHaveTextContent(/job title/i);
      expect(within(reason).getByRole("link")).toHaveAttribute("href", "/preferences");
    });

    it("names BOTH as missing when titleInclude and dataSources are both empty -- covering the two cases together, not by halves", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetchWithPreferenceLists(EMPTY_APPLICATIONS, {
          titleInclude: [],
          dataSources: [],
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
      const reason = screen.getByTestId("search-preferences-empty-reason");
      expect(reason).toHaveTextContent(/job title/i);
      expect(reason).toHaveTextContent(/source/i);
    });

    it("shows neither the disabled state nor the reason when both lists are populated -- the ordinary configured path", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetchWithPreferenceLists(EMPTY_APPLICATIONS, {
          titleInclude: ["Engineer"],
          dataSources: ["greenhouse"],
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
      expect(screen.queryByTestId("search-preferences-empty-reason")).not.toBeInTheDocument();
    });

    it("still reads as an ordinary successful search -- 'Found 0 new', no misconfiguration reason -- when both lists are populated and the last completed run genuinely found nothing (acceptance criterion: a real zero-result search must not look like the bug)", async () => {
      const lastRun: SearchRunSummaryResponse = {
        id: "11111111-1111-1111-1111-111111111111",
        triggeredBy: "manual",
        startedAt: new Date("2026-12-01T10:00:00Z").toISOString(),
        completedAt: new Date("2026-12-01T10:00:05Z").toISOString(),
        sources: {
          greenhouse: {
            foundCount: 4,
            matchedCount: 0,
            newCount: 0,
            failedCount: 0,
            postingErrors: [],
            error: null,
          },
        },
        newApplicationCount: 0,
        error: null,
      };
      vi.stubGlobal(
        "fetch",
        mockFetchWithPreferenceLists(
          EMPTY_APPLICATIONS,
          { titleInclude: ["Engineer"], dataSources: ["greenhouse"] },
          { lastRun },
        ),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("search-status-last-run")).toHaveTextContent(/found 0 new/i);
      });
      expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
      expect(screen.queryByTestId("search-preferences-empty-reason")).not.toBeInTheDocument();
    });
  });

  describe("'Run search now' prominence + one-time highlight (ticket 772ab97)", () => {
    const EMPTY_APPLICATIONS: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };

    function mockFetchConfiguredTrue() {
      return vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              // Ticket c5a5100: non-empty -- a genuinely configured user,
              // not the empty-list misconfiguration this file's dedicated
              // describe further down covers.
              titleInclude: ["Engineer"],
              nearLocations: [],
              remoteOk: false,
              dataSources: ["greenhouse"],
            }),
          );
        }
        return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
      });
    }

    it("is the modestly-prominent `default` button style at rest, not the old `outline` treatment", async () => {
      vi.stubGlobal("fetch", mockFetchConfiguredTrue());

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      const button = screen.getByTestId("run-search-now-button");
      // button.tsx's `default` variant is "bg-primary ..."; `outline` is
      // "border border-border bg-background ...". Asserting the former is
      // present (and the latter's bg is not) is enough to pin the variant
      // without over-specifying every class on a "don't perfect this"
      // ticket.
      expect(button).toHaveClass("bg-primary");
      expect(button).not.toHaveClass("bg-background");
    });

    it("shows the one-time highlight and consumes the flag when landing right after a first-ever preferences save", async () => {
      window.sessionStorage.setItem(FIRST_SEARCH_PREFS_SAVE_FLAG, "1");
      vi.stubGlobal("fetch", mockFetchConfiguredTrue());

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).toHaveAttribute(
        "data-highlighted",
        "true",
      );
      // Read-and-cleared: gone immediately, so nothing later in this visit
      // (or a refresh of this same URL) can replay it.
      expect(window.sessionStorage.getItem(FIRST_SEARCH_PREFS_SAVE_FLAG)).toBeNull();
    });

    it("shows no highlight on an ordinary visit where the first-save flag was never set", async () => {
      vi.stubGlobal("fetch", mockFetchConfiguredTrue());

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).not.toHaveAttribute("data-highlighted");
    });

    it("shows no highlight replay on a SECOND dashboard visit after the flag was already consumed once", async () => {
      window.sessionStorage.setItem(FIRST_SEARCH_PREFS_SAVE_FLAG, "1");
      vi.stubGlobal("fetch", mockFetchConfiguredTrue());

      const { unmount } = render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toHaveAttribute(
          "data-highlighted",
          "true",
        );
      });
      unmount();

      // A second mount -- e.g. the user navigates away and back -- with
      // the flag already gone from the first mount's read-and-clear.
      render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).not.toHaveAttribute("data-highlighted");
    });
  });

  it("renders a populated list with visually distinct status indicators", async () => {
    const body: ListApplicationsResponse = {
      applications: [
        makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        makeApplication({
          id: "2",
          company: "Globex",
          role: "Designer",
          currentStatus: "needs_action",
        }),
        makeApplication({
          id: "3",
          company: "Initech",
          role: "PM",
          currentStatus: "applied",
        }),
        makeApplication({
          id: "4",
          company: "Umbrella",
          role: "Analyst",
          currentStatus: "heard_back",
        }),
        makeApplication({
          id: "5",
          company: "Hooli",
          role: "Intern",
          currentStatus: "interviewing",
        }),
        makeApplication({ id: "6", company: "Soylent", role: "Lead", currentStatus: "offer" }),
        makeApplication({
          id: "7",
          company: "Massive Dynamic",
          role: "Architect",
          currentStatus: "rejected",
        }),
        makeApplication({ id: "8", company: "Stark", role: "Intern II", currentStatus: "closed" }),
        makeApplication({ id: "9", company: "Wayne", role: "Clerk", currentStatus: null }),
      ],
      pagination: { limit: 20, offset: 0, total: 9 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });

    const rows = screen.getAllByTestId("application-row");
    expect(rows).toHaveLength(9);

    const badges = screen.getAllByTestId("status-badge");
    expect(badges).toHaveLength(9);

    // Each status (including "no status yet") is visually distinguished --
    // the "visually distinguished by status category" acceptance criterion.
    // As of 2026-12-04, that distinction lives in a small leading dot
    // (badge.tsx's STATUS_DOT_CLASS), not in the pill's own className --
    // every status badge now renders the identical neutral pill (matching
    // Claude Duet's own legend structure), so asserting on `badge.className`
    // here would fail for the right reason (it's deliberately the same for
    // all nine) rather than catching a real regression. "No status yet"
    // renders no dot at all, which is itself distinct from every real
    // status (all of which do), hence the `?? "no-dot"` fallback.
    const dotClasses = badges.map(
      (badge) => badge.querySelector('[data-testid="status-dot"]')?.className ?? "no-dot",
    );
    expect(new Set(dotClasses).size).toBe(dotClasses.length);

    expect(screen.getByText("Acme")).toBeInTheDocument();
    // Ticket c811d4a (responsive, `cf8d191`): every status label below
    // now renders TWICE in jsdom -- once in the >=720px title-row copy,
    // once in the <720px actions-cluster copy (see that ticket's own doc
    // comments on `application-row-title-meta`/`application-row-actions`
    // in the component) -- jsdom never evaluates the `min-[720px]:`
    // classes that make only one of them actually paint in a real
    // browser, so both are always present here. `getAllByText` plus "at
    // least one" is what distinguishes "this label renders somewhere" (an
    // assertion this test still cares about) from "this label renders
    // exactly once" (not what this test is for -- the two-copy mechanism
    // itself is covered by its own dedicated tests).
    //
    // Superseded 2026-12-31 (ticket 6881563): this list used to assert
    // "Needs action" for the `needs_action` status -- that text is gone
    // from every rendered label as of this date, replaced by "Needs your
    // input" (Nicole's words; see STATUS_META's own dated comment in
    // DashboardPage.tsx for why). The stored value `needs_action` did not
    // change, only the human-readable label below.
    for (const label of [
      "Backlog",
      "Needs your input",
      "Applied",
      "Heard back",
      "Interviewing",
      "Offer",
      "Rejected",
      "Closed",
      "No status yet",
    ]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }

    // When the fetched page already holds every application the user has,
    // the subtitle must not claim a count it can't back up either way --
    // but it also has nothing to caveat here, so no "Showing X of Y".
    expect(screen.getByTestId("dashboard-subtitle").textContent).not.toMatch(/showing \d+ of/i);
  });

  describe("per-row error boundary (ticket 60ddc47)", () => {
    it("still renders sibling rows and the search box when one row's render throws", async () => {
      // Mirrors the real-world contract-drift crash this ticket exists for
      // (see ticket 9f4da16, fixed by commit 6d1d223): a missing/undefined
      // `resumeScores`
      // on ONE application makes ResumeScoreBars's `resumeScores.length`
      // throw during render. Cast through `unknown` because this is
      // deliberately an INVALID ApplicationResponse -- the whole point is
      // to simulate a web bundle that disagrees with the API about the
      // response shape, which TypeScript's own compile-time check cannot
      // guard against at runtime.
      const broken = {
        ...makeApplication({ id: "broken", company: "Broken Co", role: "Engineer" }),
        resumeScores: undefined,
      } as unknown as ApplicationResponse;

      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer" }),
          broken,
          makeApplication({ id: "2", company: "Globex", role: "Designer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 3 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      // React logs render-phase errors to console.error even when a
      // boundary catches them (component stack + "above error occurred
      // in" noise) -- expected and not itself a test failure. This also
      // lets the test assert the real error got logged somewhere, since
      // there's no error-reporting service wired up (ticket scope).
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });

      // The broken row is replaced by a quiet inline fallback, not a crash
      // that takes out the page.
      expect(screen.getByTestId("application-row-error")).toBeInTheDocument();

      // Sibling rows survive -- the acceptance criterion's exact wording:
      // a throw inside one row costs the user that row, not the page.
      expect(screen.getByText("Acme")).toBeInTheDocument();
      expect(screen.getByText("Globex")).toBeInTheDocument();
      expect(screen.getAllByTestId("application-row")).toHaveLength(2);

      // The rest of the dashboard -- search, nav -- is fully usable. This
      // is exactly what was broken before this ticket: the entire page
      // rendered as an empty <div />, so neither of these could be found.
      expect(screen.getByTestId("application-search")).toBeInTheDocument();
      expect(screen.getByTestId("settings-link")).toBeInTheDocument();

      // The real error is logged with enough detail to debug, not
      // swallowed silently. Pinned to ErrorBoundary's OWN
      // `componentDidCatch` call specifically (not just "console.error was
      // called at all," which React's own dev-mode render-error logging
      // would satisfy regardless of whether this boundary logs anything --
      // see ErrorBoundary.test.tsx for the empirical proof that a looser
      // assertion here does not actually pin this).
      expect(errorSpy).toHaveBeenCalledWith(
        "ErrorBoundary caught a render error:",
        expect.any(Error),
        expect.anything(),
      );

      errorSpy.mockRestore();
    });
  });

  it("shows a generic error state on a non-401 failure, without redirecting", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("shows a generic error state, without redirecting, when fetch itself rejects (offline/DNS/CORS)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("shows a generic error state, without redirecting, when the response body is not valid JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html>not json</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
    });
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("does not overclaim completeness when the page is truncated by pagination", async () => {
    const applications = Array.from({ length: 20 }, (_, i) =>
      makeApplication({ id: `app-${i}`, company: `Company ${i}`, role: "Engineer" }),
    );
    const body: ListApplicationsResponse = {
      applications,
      // The real total (57) is far larger than this page's 20 -- the
      // dashboard must say so, not claim this is "everything you're
      // tracking".
      pagination: { limit: 20, offset: 0, total: 57 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });

    expect(screen.getAllByTestId("application-row")).toHaveLength(20);
    const subtitle = screen.getByTestId("dashboard-subtitle").textContent ?? "";
    expect(subtitle).toMatch(/showing 20 of 57/i);
    expect(subtitle).not.toMatch(/everything/i);
  });

  it("keeps the subtitle in the SAME column element as the <h1> -- ticket 926e975, so its position can never again be set by the right column's height", async () => {
    // The bug this guards: the subtitle used to be a SIBLING of the whole
    // header row (both columns), rendered after it, so its vertical
    // position was set by whichever column was taller -- not by the
    // heading it belongs to. Moving it to be a DOM sibling of the <h1>,
    // inside the same left-column element, is what makes that structurally
    // impossible to regress, independent of any pixel measurement jsdom
    // can't perform (that part was verified in a real Chromium harness,
    // since deleted -- see DashboardPage.tsx's own comment on the move).
    const body: ListApplicationsResponse = {
      applications: [
        makeApplication({ id: "1", company: "Acme", role: "Engineer", matchScore: 80 }),
      ],
      pagination: { limit: 20, offset: 0, total: 1 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getAllByTestId("application-row")).toHaveLength(1);
    });

    const heading = screen.getByRole("heading", { level: 1, name: "Your applications" });
    const subtitle = screen.getByTestId("dashboard-subtitle");
    expect(subtitle.parentElement).toBe(heading.parentElement);
    expect(heading.parentElement).toContainElement(subtitle);
  });

  it("shows the time-of-day greeting with the signed-in user's derived display name when GET /auth/session succeeds", async () => {
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          return Promise.resolve(
            jsonResponse({ user: { id: "u1", email: "nicole@griesmeyer.org" } }),
          );
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-greeting")).toBeInTheDocument();
    });

    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening), Nicole\.$/i);
  });

  it("shows the greeting without a name when GET /auth/session fails, without erroring the whole page", async () => {
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          return Promise.resolve(new Response(null, { status: 401 }));
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-greeting")).toBeInTheDocument();
    });

    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening)\.$/i);
    expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
  });

  it("shows the greeting without a name, without erroring the page, when GET /auth/session returns a literal JSON null body", async () => {
    // A 200 with a `null` body is a real response shape a server can send;
    // response.json() resolves it to the JS value `null`, not an object.
    // getSession() returns {ok:true, data:null} in that case -- the bug
    // this guards is reaching into `.user` on that `null` without an
    // optional-chain on `.data` itself.
    const body: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          return Promise.resolve(
            new Response("null", { status: 200, headers: { "content-type": "application/json" } }),
          );
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-greeting")).toBeInTheDocument();
    });

    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening)\.$/i);
    expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
  });

  it("renders the already-successful applications list promptly even when GET /auth/session hangs indefinitely", async () => {
    const applications = [makeApplication({ id: "1", company: "Acme", role: "Engineer" })];
    const body: ListApplicationsResponse = {
      applications,
      pagination: { limit: 20, offset: 0, total: 1 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          // Never resolves -- simulates a hung/very slow /auth/session.
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(jsonResponse(body));
      }),
    );

    render(<DashboardPage />);

    // A short timeout on purpose: this is the regression this test exists
    // to catch -- if the applications list were still waiting on the
    // hung /auth/session call (e.g. a shared Promise.all), this would
    // still be on "Loading your dashboard..." well past this window.
    await waitFor(
      () => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      },
      { timeout: 300 },
    );

    // The greeting still renders (time-of-day only), just without a name --
    // /auth/session never got the chance to resolve.
    const greeting = screen.getByTestId("dashboard-greeting").textContent ?? "";
    expect(greeting).toMatch(/^good (morning|afternoon|evening)\.$/i);
  });

  it("redirects a signed-out visitor promptly even when GET /auth/session hangs indefinitely", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/auth/session")) {
          // Never resolves -- the redirect must not wait on this either.
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(new Response(null, { status: 401 }));
      }),
    );

    render(<DashboardPage />);

    await waitFor(
      () => {
        expect(window.location.pathname).toBe("/");
      },
      { timeout: 300 },
    );
  });

  it("shows the raw status instead of falsely claiming 'no status yet' for a status this build doesn't recognize", async () => {
    const body: ListApplicationsResponse = {
      applications: [
        makeApplication({
          id: "1",
          company: "FutureCo",
          role: "Engineer",
          // A status a newer apps/api might start returning before this
          // page's STATUS_META is updated to know about it.
          currentStatus: "withdrawn" as unknown as ApplicationResponse["currentStatus"],
        }),
      ],
      pagination: { limit: 20, offset: 0, total: 1 },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByTestId("application-list")).toBeInTheDocument();
    });

    // Ticket c811d4a (responsive, `cf8d191`): renders twice in jsdom (the
    // >=720px and <720px copies). One application, one status: pinned at
    // exactly 2 (not `toBeGreaterThan(0)`, which would also pass for a
    // stray third copy) -- opus re-review, non-blocking weakening #1.
    expect(screen.getAllByText("withdrawn").length).toBe(2);
    expect(screen.queryByText("No status yet")).not.toBeInTheDocument();
  });

  describe("row accent (ticket ce4e2a0)", () => {
    it("gives every status its own left-border + background tint accent, not just backlog", async () => {
      const body: ListApplicationsResponse = {
        applications: APPLICATION_STATUSES.map((status, index) =>
          makeApplication({
            id: `app-${index}`,
            company: `Company ${index}`,
            role: "Engineer",
            currentStatus: status,
          }),
        ),
        pagination: { limit: 20, offset: 0, total: APPLICATION_STATUSES.length },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(APPLICATION_STATUSES.length);
      });

      const rows = screen.getAllByTestId("application-row");
      const accentsSeen = new Set<string>();
      for (const status of APPLICATION_STATUSES) {
        const row = rows.find((candidate) => candidate.getAttribute("data-status") === status);
        expect(row, status).toBeDefined();

        // STATUS_ROW_ACCENT_CLASS[status] is itself "border-l-[#rrggbb]
        // bg-[#rrggbb]/5" -- both halves must actually be present on the
        // rendered row, in that status's own color, not backlog's.
        const [borderClass, bgClass] = STATUS_ROW_ACCENT_CLASS[status].split(" ");
        expect(row?.className, status).toContain(borderClass);
        expect(row?.className, status).toContain(bgClass);
        accentsSeen.add(STATUS_ROW_ACCENT_CLASS[status]);
      }

      // Every one of the 9 statuses (including not_interested, ticket
      // f1c6cc0's addition) got a genuinely distinct accent -- not all
      // nine collapsing onto backlog's #caa569.
      expect(accentsSeen.size).toBe(APPLICATION_STATUSES.length);
    });

    it("falls back to border-l-transparent, with no color tint, for a null status", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });

      const row = screen.getByTestId("application-row");
      expect(row.className).toContain("border-l-transparent");
      expect(row.className).not.toMatch(/border-l-\[#/);
      expect(row.className).not.toMatch(/bg-\[#/);
    });

    it("falls back to border-l-transparent, with no color tint, for a status this build doesn't recognize", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "FutureCo",
            role: "Engineer",
            // Same forward-compat scenario as the existing "shows the raw
            // status..." test above -- a status a newer apps/api might
            // return before this build's maps know about it.
            currentStatus: "withdrawn" as unknown as ApplicationResponse["currentStatus"],
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });

      const row = screen.getByTestId("application-row");
      expect(row.className).toContain("border-l-transparent");
      expect(row.className).not.toMatch(/border-l-\[#/);
      expect(row.className).not.toMatch(/bg-\[#/);
    });
  });

  describe("status filter pills", () => {
    it("filters the visible list to one status when its pill is clicked, and the 'All' pill returns to the unfiltered list", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "applied" }),
          makeApplication({
            id: "2",
            company: "Globex",
            role: "Designer",
            currentStatus: "offer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.click(screen.getByTestId("status-filter-offer"));

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Globex")).toBeInTheDocument();
      expect(screen.queryByText("Acme")).not.toBeInTheDocument();

      // The "All" pill is the way back to the unfiltered list.
      fireEvent.click(screen.getByTestId("status-filter-all"));

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      expect(screen.getByText("Acme")).toBeInTheDocument();
      expect(screen.getByText("Globex")).toBeInTheDocument();
    });

    it("blames the status filter, not search, for an empty result when no search text was typed", async () => {
      // Regression: clicking a status pill with zero matching applications,
      // with the search box untouched, must not claim "No applications
      // match your search" -- nothing was searched for. The empty result
      // here is entirely the filter's doing.
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "applied" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // "Offer" has zero matching applications in this dataset.
      fireEvent.click(screen.getByTestId("status-filter-offer"));

      await waitFor(() => {
        expect(screen.getByTestId("application-list-empty")).toBeInTheDocument();
      });
      const message = screen.getByTestId("application-list-empty").textContent ?? "";
      expect(message).not.toMatch(/search/i);
      expect(message).toMatch(/status/i);
    });
  });

  describe("All filter pill shows total count (ticket b3d2a7f)", () => {
    it("shows the total in parentheses matching status pills", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
          makeApplication({ id: "2", company: "Globex", role: "PM", currentStatus: "applied" }),
          makeApplication({
            id: "3",
            company: "Initech",
            role: "Designer",
            currentStatus: "offer",
          }),
          makeApplication({
            id: "4",
            company: "Umbrella",
            role: "Analyst",
            currentStatus: "rejected",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 4 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(4);
      });
      expect(screen.getByTestId("status-filter-all")).toHaveTextContent("All (4)");
      expect(screen.getByTestId("status-filter-backlog")).toHaveTextContent("Backlog (1)");
    });

    it("All pill aria-pressed flips correctly", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "applied" }),
          makeApplication({ id: "2", company: "Globex", role: "Designer", currentStatus: "offer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const allPill = screen.getByTestId("status-filter-all");
      expect(allPill).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(screen.getByTestId("status-filter-offer"));

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(allPill).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(allPill);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      expect(allPill).toHaveAttribute("aria-pressed", "true");
    });

    it("All total equals sum of per-status counts", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "A", role: "x", currentStatus: "backlog" }),
          makeApplication({ id: "2", company: "B", role: "y", currentStatus: "backlog" }),
          makeApplication({ id: "3", company: "C", role: "z", currentStatus: "applied" }),
          makeApplication({ id: "4", company: "D", role: "w", currentStatus: "heard_back" }),
          makeApplication({ id: "5", company: "E", role: "v", currentStatus: "interviewing" }),
          makeApplication({ id: "6", company: "F", role: "u", currentStatus: "interviewing" }),
          makeApplication({ id: "7", company: "G", role: "t", currentStatus: "offer" }),
          makeApplication({ id: "8", company: "H", role: "s", currentStatus: "rejected" }),
          makeApplication({ id: "9", company: "I", role: "r", currentStatus: "closed" }),
          makeApplication({ id: "10", company: "J", role: "q", currentStatus: "not_interested" }),
        ],
        pagination: { limit: 20, offset: 0, total: 10 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(10);
      });

      const statusNames = [
        "backlog",
        "needs_action",
        "applied",
        "heard_back",
        "interviewing",
        "offer",
        "rejected",
        "closed",
        "not_interested",
      ];
      let sumOfStatuses = 0;
      for (const status of statusNames) {
        const pillText = screen.getByTestId(`status-filter-${status}`).textContent ?? "";
        const match = pillText.match(/\((\d+)\)/);
        if (match) {
          sumOfStatuses += Number.parseInt(match[1], 10);
        }
      }

      const allPillText = screen.getByTestId("status-filter-all").textContent ?? "";
      const allTotalMatch = allPillText.match(/All \((\d+)\)/);
      expect(allTotalMatch).not.toBeNull();
      const allTotal = Number.parseInt(allTotalMatch?.[1] ?? "0", 10);

      expect(allTotal).toBe(sumOfStatuses);
      expect(allTotal).toBe(10);
    });
  });

  describe("pill counts reflect the full dataset, not the current filter/search", () => {
    it("keeps the pill counts unchanged while a status filter and a search are both active", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
          makeApplication({ id: "2", company: "Globex", role: "PM", currentStatus: "backlog" }),
          makeApplication({
            id: "3",
            company: "Initech",
            role: "Designer",
            currentStatus: "applied",
          }),
          makeApplication({
            id: "4",
            company: "Umbrella",
            role: "Analyst",
            currentStatus: "offer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 4 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(4);
      });

      // Baseline counts before touching the filter/search.
      expect(screen.getByTestId("status-filter-backlog").textContent).toMatch(/\(2\)/);
      expect(screen.getByTestId("status-filter-applied").textContent).toMatch(/\(1\)/);
      expect(screen.getByTestId("status-filter-offer").textContent).toMatch(/\(1\)/);

      // Narrow the visible list down to a single row via both a status
      // filter and a search term.
      fireEvent.click(screen.getByTestId("status-filter-backlog"));
      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "Acme" } });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // The pill labels must still report the FULL dataset's counts --
      // unaffected by the now-narrowed visible list.
      expect(screen.getByTestId("status-filter-backlog").textContent).toMatch(/\(2\)/);
      expect(screen.getByTestId("status-filter-applied").textContent).toMatch(/\(1\)/);
      expect(screen.getByTestId("status-filter-offer").textContent).toMatch(/\(1\)/);
    });
  });

  describe("search", () => {
    it("filters by company or role, case-insensitively, as the user types", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme Co", role: "Senior Engineer" }),
          makeApplication({ id: "2", company: "Globex", role: "Product Designer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      // Case-insensitive substring match against company...
      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "ACME" } });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Acme Co")).toBeInTheDocument();

      // ...and against role.
      fireEvent.change(screen.getByTestId("application-search"), {
        target: { value: "designer" },
      });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Globex")).toBeInTheDocument();
    });

    it("shows a no-match empty state when the search matches nothing", async () => {
      const body: ListApplicationsResponse = {
        applications: [makeApplication({ id: "1", company: "Acme Co", role: "Engineer" })],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      fireEvent.change(screen.getByTestId("application-search"), {
        target: { value: "no such company" },
      });

      await waitFor(() => {
        expect(screen.getByTestId("application-list-empty")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("application-row")).not.toBeInTheDocument();
    });

    it("treats a whitespace-only search as empty, showing everything rather than matching nothing", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme Co", role: "Engineer" }),
          makeApplication({ id: "2", company: "Globex", role: "Designer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "   " } });

      // Still both rows -- the trimmed query is empty, so this is not "no
      // match", it's "no search typed".
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      expect(screen.queryByTestId("application-list-empty")).not.toBeInTheDocument();
    });
  });

  describe("status filter and search combine with AND", () => {
    it("shows only applications that match BOTH the active status filter and the search term, not the union of either alone", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Acme Co",
            role: "Engineer",
            currentStatus: "applied",
          }),
          makeApplication({
            id: "2",
            company: "Globex",
            role: "Designer",
            currentStatus: "applied",
          }),
          makeApplication({
            id: "3",
            company: "Acme Industries",
            role: "PM",
            currentStatus: "offer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 3 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(3);
      });

      // Filter to "applied" (2 rows: Acme Co, Globex), then search "Acme"
      // (matches Acme Co among the applied rows, AND would also match
      // Acme Industries if the filter weren't actually applied). Only the
      // intersection -- Acme Co -- should remain.
      fireEvent.click(screen.getByTestId("status-filter-applied"));

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "acme" } });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Acme Co")).toBeInTheDocument();
      // Neither the search-only match (Acme Industries, wrong status) nor
      // the filter-only match (Globex, doesn't match "acme") should show.
      expect(screen.queryByText("Acme Industries")).not.toBeInTheDocument();
      expect(screen.queryByText("Globex")).not.toBeInTheDocument();
    });
  });

  describe("Settings and Preferences nav links (tickets 3e9fd91, 97bde9a)", () => {
    it("shows a settings nav link pointing to /settings, and no longer renders Gmail status inline", async () => {
      const body: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/auth/session")) {
            return Promise.resolve(
              jsonResponse({
                user: { id: "u1", email: "nicole@griesmeyer.org" },
                gmail: { connected: true, readonlyGranted: true },
              }),
            );
          }
          return Promise.resolve(jsonResponse(body));
        }),
      );

      render(<DashboardPage />);

      // Wait for /auth/session to have genuinely resolved and rendered --
      // asserted via the greeting actually showing the signed-in user's
      // derived name, not just the testid's presence (which is also true
      // of the pre-resolution, no-name placeholder state). Without this,
      // the Gmail-absence assertions below could pass for the wrong
      // reason: racing ahead of the mocked /auth/session promise rather
      // than genuinely checking the fully-loaded state (review finding on
      // this ticket's first round).
      await waitFor(() => {
        expect(screen.getByTestId("dashboard-greeting").textContent).toMatch(
          /^good (morning|afternoon|evening), Nicole\.$/i,
        );
      });

      // The relocation target: a visible nav link into the new
      // Settings page (ticket 3e9fd91), which now owns the Gmail
      // connect/disconnect control that used to render right here.
      expect(screen.getByTestId("settings-link")).toHaveAttribute("href", "/settings");

      // Ticket 97bde9a: Settings and Preferences are two separate, equal,
      // top-level links from the dashboard header, not nested. Ticket b40d691
      // renamed the visible text to "Search preferences" (the Application
      // preferences page is the other one).
      expect(screen.getByTestId("preferences-link")).toHaveAttribute("href", "/preferences");
      expect(screen.getByTestId("preferences-link")).toHaveTextContent(/^Search preferences$/);

      // Ticket ba1f32c: a third always-visible, top-level peer link to
      // Application preferences, so it is reachable without the nudge banner.
      expect(screen.getByTestId("application-preferences-link")).toHaveAttribute(
        "href",
        "/application-preferences",
      );
      expect(screen.getByTestId("application-preferences-link")).toHaveTextContent(
        /^ApplyBot preferences$/,
      );

      // The Gmail connect/disconnect control itself (ticket 3f76583)
      // must no longer render anywhere on the dashboard, even once
      // GET /auth/session has resolved with a fully-connected `gmail`.
      expect(screen.queryByTestId("gmail-status")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-connected")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-disconnect-button")).not.toBeInTheDocument();
    });

    it("shows the settings link even for a user with zero applications", async () => {
      const body: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
      });
      expect(screen.getByTestId("settings-link")).toHaveAttribute("href", "/settings");
      expect(screen.getByTestId("preferences-link")).toHaveAttribute("href", "/preferences");
    });

    it("shows the application preferences link even for a user with zero applications (ticket ba1f32c)", async () => {
      const body: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
      });
      expect(screen.getByTestId("application-preferences-link")).toHaveAttribute(
        "href",
        "/application-preferences",
      );
      // The nudge banner is gated on applications.length > 0, so it must be absent here.
      expect(screen.queryByTestId("application-preferences-nudge-cta")).not.toBeInTheDocument();
    });
  });

  describe('recruiter outreach entry point (ticket faa49d9, epic 7cb2f02; moved beside "Update from email" by ticket 733aaa1)', () => {
    // Full presence coverage (renders once, in the right row, opens/closes
    // the pane, label byte-identical, wrapping classes, flag-irrelevance)
    // now lives in "the recruiter-outreach entry, moved beside it (ticket
    // 733aaa1)" inside the "Gmail email tools on the dashboard" describe
    // below, because reaching the entry at all now requires the same
    // lastSearchRun fixture that section's own tests already build with
    // `makeGmailSectionSearchRun`/`mockFetchForGmailSection`. What stays
    // here is the one thing that describe can't show: the NEW absence this
    // move introduces for a user with zero applications.
    it("no longer renders anywhere for a user with zero applications, even once a search has completed -- ticket 733aaa1's move put it inside EmailToolsSection, and this page never renders that section in the empty state", async () => {
      const applicationsBody: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      const lastRun: SearchRunSummaryResponse = {
        id: "run-1",
        triggeredBy: "manual",
        startedAt: "2026-12-07T10:00:00.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        newApplicationCount: 0,
        sources: {},
        error: null,
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse({ running: false, lastRun }));
          }
          return Promise.resolve(jsonResponse(applicationsBody));
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
      });
      await act(async () => {
        await Promise.resolve();
      });

      // Before this ticket this control was unconditional -- reachable even
      // in the empty state (that was this test's own old behaviour). This
      // is a real behaviour change the ticket's own "one consequence she
      // has NOT been told" section does not name: moving the trigger inside
      // EmailToolsSection also makes it depend on `applications.length > 0`,
      // because that section only ever renders in the non-empty branch of
      // `applications.length === 0 ? <EmptyState /> : (...)`. Report this
      // to Nicole alongside the lastSearchRun consequence the ticket does
      // name.
      expect(screen.queryByTestId("recruiter-outreach-entry")).not.toBeInTheDocument();
      expect(screen.queryByTestId("email-tools-section")).not.toBeInTheDocument();
    });
  });

  describe("application preferences nudge (ticket 476f4a3)", () => {
    // Every test here mocks GET /application-preferences explicitly by URL
    // (apps/api/src/application-preferences/routes.ts's `configured` flag --
    // true exactly when findApplicationPreferences(userId) !== null) rather
    // than relying on the single-response-for-everything fetch mock other
    // tests in this file use, since that signal is exactly what this nudge
    // keys off and must not be left ambiguous here.
    function mockFetchWithConfigured(
      body: ListApplicationsResponse,
      configured: boolean,
    ): ReturnType<typeof vi.fn> {
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        // Checked before the generic "/application-preferences" match just
        // below, which it would otherwise also satisfy: every test using
        // this helper is about `configured`, not about dismissal, so this
        // always answers "never dismissed" (ticket df4a5db) -- otherwise
        // GET /application-preferences/nudge-dismissed would fall through
        // to `{ configured }`, which has no `dismissed` key, and the
        // nudge's `=== false` render check would never resolve true.
        if (url.includes("/application-preferences/nudge-dismissed")) {
          return Promise.resolve(jsonResponse({ dismissed: false }));
        }
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured }));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    // Ticket df4a5db's "No thanks" tests need the two new
    // /application-preferences/{nudge-dismissed,dismiss-nudge} routes
    // mocked distinctly from plain GET /application-preferences (and from
    // each other) -- unlike mockFetchWithConfigured above, which answers
    // every /application-preferences* URL identically and is deliberately
    // too coarse for that. Order matters below: both new URLs also contain
    // the substring "/application-preferences", so they're matched before
    // the generic fallback.
    function mockFetchForDismiss(
      body: ListApplicationsResponse,
      options: { configured: boolean; dismissed: boolean; dismissPostOk?: boolean },
    ): ReturnType<typeof vi.fn> {
      const { configured, dismissed, dismissPostOk = true } = options;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences/dismiss-nudge")) {
          return Promise.resolve(
            dismissPostOk
              ? jsonResponse({ dismissed: true })
              : jsonResponse({ error: "internal_error", message: "nope" }, 500),
          );
        }
        if (url.includes("/application-preferences/nudge-dismissed")) {
          return Promise.resolve(jsonResponse({ dismissed }));
        }
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured }));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    it("shows the nudge when applications exist and application preferences have never been configured", async () => {
      const body: ListApplicationsResponse = {
        applications: [makeApplication({})],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, false);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
      });
      expect(
        screen.getByText("Want me to apply for you? Configure your ApplyBot preferences."),
      ).toBeInTheDocument();
    });

    it("does not show the nudge once application preferences are configured", async () => {
      const body: ListApplicationsResponse = {
        applications: [makeApplication({})],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, true);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });
      // Flush the independent GET /application-preferences effect (fired
      // on the same mount, resolved by the same mocked fetch) so its
      // result has definitely been applied before asserting the nudge
      // never appears -- not just that it hasn't appeared YET.
      await act(async () => {});
      expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
    });

    it("does not show the nudge when applications.length === 0, even with preferences unconfigured -- that's EmptyState's territory", async () => {
      const body: ListApplicationsResponse = {
        applications: [],
        pagination: { limit: 20, offset: 0, total: 0 },
      };
      mockFetchWithConfigured(body, false);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-empty-state")).toBeInTheDocument();
      });
      await act(async () => {});
      expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      // EmptyState itself must render exactly as it always does -- this
      // nudge must not conflate with or alter EmptyState's own content.
      expect(screen.getByText(/nothing to show yet/i)).toBeInTheDocument();
    });

    it("never shows the nudge while GET /application-preferences is failing, even with applications loaded -- regression guard for the === false check (not a falsy check)", async () => {
      // This is the exact distinction applicationPreferencesConfigured's
      // three states (null/false/true) exist for: `null` must mean "not
      // loaded yet" OR "never going to load," not "treat as unconfigured."
      // If the render condition were ever "simplified" to a falsy check
      // (!applicationPreferencesConfigured instead of
      // applicationPreferencesConfigured === false), this is the scenario
      // that would regress -- a user whose GET /application-preferences
      // fails (500 here, but a network error/hang is the same null-forever
      // shape) would see the nudge PERMANENTLY, since `null` is falsy too.
      // Mutate the render condition to confirm this test actually catches
      // that before trusting it as a guard.
      const body: ListApplicationsResponse = {
        applications: [makeApplication({})],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({ error: "internal_error", message: "Something went wrong." }, 500),
          );
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });
      // Flush the independent GET /application-preferences effect (same
      // posture as the "already configured" test above) so its failure has
      // definitely been applied before asserting the nudge never appears.
      await act(async () => {});
      expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      // The application list itself must be entirely unaffected by that
      // failure -- it's a completely independent effect (see
      // DashboardPage.tsx's loadApplicationPreferencesConfigured comment).
      expect(screen.getAllByTestId("application-row")).toHaveLength(1);
    });

    it("never shows the nudge while GET /application-preferences never resolves, even with applications loaded", async () => {
      // Same regression as above, but for the "still in flight" shape of
      // `null` rather than the "permanently failed" shape -- both must
      // render identically (no nudge), which is exactly what `=== false`
      // guarantees and a falsy check would not.
      const body: ListApplicationsResponse = {
        applications: [makeApplication({})],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return new Promise<Response>(() => {
            // Deliberately never resolves.
          });
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });
      await act(async () => {});
      expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      expect(screen.getAllByTestId("application-row")).toHaveLength(1);
    });

    it("navigates to /application-preferences when the nudge's link is clicked", async () => {
      const body: ListApplicationsResponse = {
        applications: [makeApplication({})],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, false);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
      });

      const cta = screen.getByTestId("application-preferences-nudge-cta");
      expect(cta).toHaveAttribute("href", "/application-preferences");
      // Ticket ba1f32c: the persistent header link coexists with the nudge
      // CTA, under its own distinct testid.
      expect(screen.getByTestId("application-preferences-link")).toHaveAttribute(
        "href",
        "/application-preferences",
      );

      fireEvent.click(cta);

      await waitFor(() => {
        expect(window.location.pathname).toBe("/application-preferences");
      });
    });

    describe("'No thanks' dismissal (ticket df4a5db)", () => {
      it("reads 'ApplyBot preferences', matching the header link's exact wording", async () => {
        const body: ListApplicationsResponse = {
          applications: [makeApplication({})],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        mockFetchWithConfigured(body, false);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
        });
        expect(screen.getByTestId("application-preferences-nudge-cta")).toHaveTextContent(
          "ApplyBot preferences",
        );
      });

      it("has a second, visually secondary 'No thanks' action alongside the main CTA", async () => {
        const body: ListApplicationsResponse = {
          applications: [makeApplication({})],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        mockFetchWithConfigured(body, false);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
        });

        const dismissButton = screen.getByTestId("application-preferences-nudge-dismiss");
        expect(dismissButton).toHaveTextContent("No thanks");
        const ctaButton = screen.getByTestId("application-preferences-nudge-cta");
        // Lower emphasis than the main CTA: ghost (no border, no fill)
        // rather than outline's visible border -- see button.tsx's variants.
        expect(dismissButton.className).not.toContain("border");
        expect(ctaButton.className).toContain("border");
      });

      it("hides the nudge immediately when 'No thanks' is clicked, before the persist request resolves", async () => {
        const body: ListApplicationsResponse = {
          applications: [makeApplication({})],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        const fetchMock = mockFetchForDismiss(body, { configured: false, dismissed: false });

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
        });

        fireEvent.click(screen.getByTestId("application-preferences-nudge-dismiss"));

        // Synchronous: gone from the DOM in the same tick as the click,
        // not merely "about to be" once some promise settles.
        expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();

        await waitFor(() => {
          expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining("/application-preferences/dismiss-nudge"),
            expect.objectContaining({ method: "POST" }),
          );
        });

        // Still hidden after the persist request settles.
        await act(async () => {});
        expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      });

      it("stays hidden after the click even if the persist request fails -- it must not reappear and re-trigger a save", async () => {
        const body: ListApplicationsResponse = {
          applications: [makeApplication({})],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        mockFetchForDismiss(body, { configured: false, dismissed: false, dismissPostOk: false });

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
        });

        fireEvent.click(screen.getByTestId("application-preferences-nudge-dismiss"));
        expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();

        await act(async () => {});
        expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      });

      it("does not reappear on a later dashboard load once dismissed -- a fresh mount reading a server-persisted dismissal", async () => {
        // Simulates the "reload" half of the acceptance criteria: this is a
        // brand-new mount (no prior click in this test at all) whose GET
        // /application-preferences/nudge-dismissed already answers `true`,
        // exactly what a real reload after an earlier session's "No thanks"
        // would see from the server.
        const body: ListApplicationsResponse = {
          applications: [makeApplication({})],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        mockFetchForDismiss(body, { configured: false, dismissed: true });

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toBeInTheDocument();
        });
        // Flush the independent GET /application-preferences/nudge-dismissed
        // effect so its result has definitely been applied before asserting
        // the nudge never appears -- not just that it hasn't appeared yet.
        await act(async () => {});
        expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      });

      it("never flashes on for an already-dismissed user while GET /application-preferences/nudge-dismissed is still resolving -- regression guard for the === false check (not a falsy check), opus review", async () => {
        // Deliberately holds back ONLY the nudge-dismissed GET, not all
        // three parallel fetches together (the earlier "does not reappear
        // on a later dashboard load" test resolves everything at once,
        // which cannot catch a flash caused by THIS ONE fetch resolving
        // later than the other two -- exactly the bug the review found).
        const body: ListApplicationsResponse = {
          applications: [makeApplication({})],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        let resolveDismissed: ((response: Response) => void) | undefined;
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/application-preferences/nudge-dismissed")) {
            return new Promise<Response>((resolve) => {
              resolveDismissed = resolve;
            });
          }
          if (url.includes("/application-preferences")) {
            return Promise.resolve(jsonResponse({ configured: false }));
          }
          return Promise.resolve(jsonResponse(body));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        // The applications list and GET /application-preferences (configured:
        // false) have both resolved by now -- only nudge-dismissed is still
        // pending. If the render condition used a falsy check instead of
        // `=== false`, this is exactly when the nudge would wrongly appear
        // for a user who had already dismissed it.
        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toBeInTheDocument();
        });
        await act(async () => {});
        expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();

        // Resolving it as "already dismissed" must not make it appear
        // either -- it must never have shown, not even for one tick.
        resolveDismissed?.(jsonResponse({ dismissed: true }));
        await act(async () => {});
        expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      });

      it("a user who never clicks 'No thanks' keeps seeing the nudge every time the existing condition holds", async () => {
        const body: ListApplicationsResponse = {
          applications: [makeApplication({})],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        mockFetchForDismiss(body, { configured: false, dismissed: false });

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
        });
        await act(async () => {});
        expect(screen.getByTestId("application-preferences-nudge")).toBeInTheDocument();
      });
    });
  });

  describe("backlog prioritization", () => {
    it("renders backlog-status applications first, ahead of every other status, regardless of load order", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Applied Co", role: "A", currentStatus: "applied" }),
          makeApplication({
            id: "2",
            company: "Rejected Co",
            role: "B",
            currentStatus: "rejected",
          }),
          makeApplication({
            id: "3",
            company: "Backlog Co One",
            role: "C",
            currentStatus: "backlog",
          }),
          makeApplication({ id: "4", company: "Offer Co", role: "D", currentStatus: "offer" }),
          makeApplication({
            id: "5",
            company: "Backlog Co Two",
            role: "E",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 5 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(5);
      });

      const rows = screen.getAllByTestId("application-row");
      const companiesInOrder = rows.map((row) => row.textContent);

      // Both backlog applications come first (in their original relative
      // order), ahead of every non-backlog application (also in their
      // original relative order) -- not just "somewhere higher up".
      expect(companiesInOrder[0]).toContain("Backlog Co One");
      expect(companiesInOrder[1]).toContain("Backlog Co Two");
      expect(companiesInOrder[2]).toContain("Applied Co");
      expect(companiesInOrder[3]).toContain("Rejected Co");
      expect(companiesInOrder[4]).toContain("Offer Co");

      expect(rows[0]).toHaveAttribute("data-status", "backlog");
      expect(rows[1]).toHaveAttribute("data-status", "backlog");
    });
  });

  describe("match-score sorting (ticket 12f2508)", () => {
    it("defaults to best-match-first within the default 'All' status filter, with no user interaction (Nicole's follow-up comment)", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Low Score Co",
            role: "A",
            currentStatus: "applied",
            matchScore: 40,
          }),
          makeApplication({
            id: "2",
            company: "High Score Co",
            role: "B",
            currentStatus: "applied",
            matchScore: 92,
          }),
          makeApplication({
            id: "3",
            company: "Mid Score Co",
            role: "C",
            currentStatus: "applied",
            matchScore: 65,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 3 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(3);
      });

      // No click on the sort toggle, no status pill click -- this is the
      // page's own default landing state. The "Best match" sort option
      // must already be the active one.
      expect(screen.getByTestId("sort-order-score")).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("sort-order-recent")).toHaveAttribute("aria-pressed", "false");

      const companiesInOrder = screen
        .getAllByTestId("application-row")
        .map((row) => row.textContent);
      expect(companiesInOrder[0]).toContain("High Score Co");
      expect(companiesInOrder[1]).toContain("Mid Score Co");
      expect(companiesInOrder[2]).toContain("Low Score Co");
    });

    it("sorts a mix of scored and pending (null matchScore) applications with every pending one sinking below every scored one, never treated as a 0", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Pending Co One",
            role: "A",
            currentStatus: "applied",
            matchScore: null,
          }),
          makeApplication({
            id: "2",
            company: "Zero Score Co",
            role: "B",
            currentStatus: "applied",
            // A real, low (but not pending) score -- must still outrank
            // every pending row, proving null isn't being coerced to 0.
            matchScore: 0,
          }),
          makeApplication({
            id: "3",
            company: "High Score Co",
            role: "C",
            currentStatus: "applied",
            matchScore: 88,
          }),
          makeApplication({
            id: "4",
            company: "Pending Co Two",
            role: "D",
            currentStatus: "applied",
            matchScore: null,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 4 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(4);
      });

      const companiesInOrder = screen
        .getAllByTestId("application-row")
        .map((row) => row.textContent);
      expect(companiesInOrder[0]).toContain("High Score Co");
      expect(companiesInOrder[1]).toContain("Zero Score Co");
      // Both pending rows come after every scored row (in their original
      // relative order, since Array.prototype.sort is stable).
      expect(companiesInOrder[2]).toContain("Pending Co One");
      expect(companiesInOrder[3]).toContain("Pending Co Two");
    });

    it("keeps backlog-status rows ahead of non-backlog rows even when a non-backlog row scores higher", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "High Score Applied Co",
            role: "A",
            currentStatus: "applied",
            matchScore: 95,
          }),
          makeApplication({
            id: "2",
            company: "Low Score Backlog Co",
            role: "B",
            currentStatus: "backlog",
            matchScore: 10,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const companiesInOrder = screen
        .getAllByTestId("application-row")
        .map((row) => row.textContent);
      expect(companiesInOrder[0]).toContain("Low Score Backlog Co");
      expect(companiesInOrder[1]).toContain("High Score Applied Co");
    });

    it("switches to creation order (no score reordering) when the 'Newest' sort option is clicked, and back again", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Low Score Co",
            role: "A",
            currentStatus: "applied",
            matchScore: 40,
          }),
          makeApplication({
            id: "2",
            company: "High Score Co",
            role: "B",
            currentStatus: "applied",
            matchScore: 92,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      // Default: best match first.
      let companiesInOrder = screen.getAllByTestId("application-row").map((row) => row.textContent);
      expect(companiesInOrder[0]).toContain("High Score Co");

      fireEvent.click(screen.getByTestId("sort-order-recent"));

      await waitFor(() => {
        expect(screen.getByTestId("sort-order-recent")).toHaveAttribute("aria-pressed", "true");
      });

      // Back to the original (fetch) order -- "Low Score Co" was listed
      // first in the response body above.
      companiesInOrder = screen.getAllByTestId("application-row").map((row) => row.textContent);
      expect(companiesInOrder[0]).toContain("Low Score Co");
      expect(companiesInOrder[1]).toContain("High Score Co");

      fireEvent.click(screen.getByTestId("sort-order-score"));

      await waitFor(() => {
        expect(screen.getByTestId("sort-order-score")).toHaveAttribute("aria-pressed", "true");
      });

      companiesInOrder = screen.getAllByTestId("application-row").map((row) => row.textContent);
      expect(companiesInOrder[0]).toContain("High Score Co");
    });
  });

  describe("resume score bars (ticket 5326e01, epic 2876bb5 child F)", () => {
    it("renders a 'Scoring...' pending bar, not a blank/zero value, for a checked resume with a null matchScore", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Pending Co", role: "A", matchScore: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // A pending bar has no track/number pair at all (opus review,
      // Blocker 1 fix) -- it renders one spanning cell with the literal
      // pending wording instead, so there's no magnitude column for "0"
      // to ever leak into.
      expect(screen.queryByTestId("resume-score-bar-number")).not.toBeInTheDocument();
      expect(screen.getByTestId("resume-score-bar-pending").textContent).toBe("Scoring...");
      expect(screen.getByTestId("resume-score-bar-pending").textContent).not.toContain("0");
      // Not the winner -- there is no real score to win with.
      expect(screen.getByTestId("resume-score-bar-row")).toHaveAttribute("data-best", "false");
    });

    it("renders the real score -- including a real 0 -- as the winning (gold) bar, not a pending one, for a checked resume with a non-null matchScore", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Zero Score Co", role: "A", matchScore: 0 }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      expect(screen.getByTestId("resume-score-bar-number").textContent).toBe("0%");
      expect(screen.getByTestId("resume-score-bar-row")).toHaveAttribute("data-best", "true");
      // The winning fill is gold, not merely marked `data-best` (opus
      // review, M9: a build that painted EVERY bar gold passed every
      // test here before this line existed).
      expect(screen.getByTestId("resume-score-bar-fill")).toHaveClass("bg-[#caa569]");
    });

    it("renders no bars at all for an application with no checked resumes", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Nothing Checked Co",
            role: "A",
            resumeScores: [],
            bestMatchScore: null,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      expect(screen.queryByTestId("resume-score-bars")).not.toBeInTheDocument();
    });

    it("highlights the CHECKED resume whose score equals bestMatchScore gold, and renders every other bar muted -- epic decision 12", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Two Resumes Co",
            role: "A",
            resumeScores: [
              makeResumeScore({ resumeId: "r1", resumeName: "Senior Frontend", matchScore: 91 }),
              makeResumeScore({ resumeId: "r2", resumeName: "Eng Manager", matchScore: 64 }),
            ],
            bestMatchScore: 91,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      const rows = screen.getAllByTestId("resume-score-bar-row");
      expect(rows).toHaveLength(2);
      const [winnerRow, loserRow] = rows;
      expect(winnerRow).toHaveAttribute("data-best", "true");
      expect(loserRow).toHaveAttribute("data-best", "false");

      // The actual visual payload of decision 12 -- NOT just the
      // test-only `data-best` marker (opus review, M9): the winning fill
      // is the app's gold, every other fill is the single muted hue, and
      // nothing paints every bar the same color.
      const fills = screen.getAllByTestId("resume-score-bar-fill");
      expect(fills[0]).toHaveClass("bg-[#caa569]");
      expect(fills[0]).not.toHaveClass("bg-[#5d574f]");
      expect(fills[1]).toHaveClass("bg-[#5d574f]");
      expect(fills[1]).not.toHaveClass("bg-[#caa569]");
    });

    it("picks the FIRST resume as the winner on a tied score, matching apps/api's bestScore() tie-break -- not merely whichever `find` happens to land on last (epic decision 12)", async () => {
      // Without a fixture where two checked resumes are genuinely tied at
      // the top, ResumeScoreBars' own "first match wins" comment (see its
      // winnerId derivation) is unguarded: Array.prototype.find already
      // returns the first match, so this only fails if that call is ever
      // changed to something order-insensitive (opus review, M6).
      //
      // Opus review (round 1, ticket b1c1c02): the resumeIds here are
      // DELIBERATELY chosen so that "newest"'s id sorts AFTER "oldest"'s id
      // alphabetically ("zzz-newest-resume" > "aaa-oldest-resume") -- the
      // previous ids ("newest"/"oldest") happened to sort the OTHER way,
      // so this test passed even during the one review round where
      // ResumeScoreBars' display tie-break was (incorrectly) keyed on
      // `resumeId` ascending, purely by alphabetical coincidence with
      // those specific strings. These ids make that coincidence
      // impossible: this only passes if the winner is actually derived
      // from array order (the server's own tie-break, mirrored via
      // `sortResumeScoresForDisplay`'s original-index key), not from
      // `resumeId` sorting.
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Tied Co",
            role: "A",
            resumeScores: [
              makeResumeScore({
                resumeId: "zzz-newest-resume",
                resumeName: "Newest Resume",
                matchScore: 80,
              }),
              makeResumeScore({
                resumeId: "aaa-oldest-resume",
                resumeName: "Oldest Resume",
                matchScore: 80,
              }),
            ],
            bestMatchScore: 80,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      const rows = screen.getAllByTestId("resume-score-bar-row");
      expect(rows).toHaveLength(2);
      const [newestRow, oldestRow] = rows;
      expect(newestRow).toHaveAttribute("data-best", "true");
      expect(oldestRow).toHaveAttribute("data-best", "false");

      // The gold fill, not just the data-best marker -- the winner and the
      // TOP bar must be the same bar (ticket b1c1c02's handover finding 1:
      // a `resumeId`-keyed tie-break painted the gold fill on the BOTTOM
      // bar of a tied pair).
      const fills = screen.getAllByTestId("resume-score-bar-fill");
      expect(fills[0]).toHaveClass("bg-[#caa569]");
      expect(fills[1]).toHaveClass("bg-[#5d574f]");
    });

    describe("display order tracks matchScore, best first (ticket b1c1c02)", () => {
      it("orders the bars by matchScore, highest first, regardless of the order resumeScores arrives in over the wire", async () => {
        const body: ListApplicationsResponse = {
          applications: [
            makeApplication({
              id: "1",
              company: "Three Resumes Co",
              role: "A",
              resumeScores: [
                makeResumeScore({ resumeId: "r1", resumeName: "Mid", matchScore: 40 }),
                makeResumeScore({ resumeId: "r2", resumeName: "Top", matchScore: 92 }),
                makeResumeScore({ resumeId: "r3", resumeName: "Low", matchScore: 65 }),
              ],
              bestMatchScore: 92,
            }),
          ],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(1);
        });

        const names = screen.getAllByTestId("resume-name-label").map((el) => el.textContent);
        expect(names).toEqual(["Top", "Low", "Mid"]);
      });

      it("sinks an unscored (pending) resume to the bottom, never ranking it below a real score of 0 as if it were a worse fit", async () => {
        const body: ListApplicationsResponse = {
          applications: [
            makeApplication({
              id: "1",
              company: "Zero And Pending Co",
              role: "A",
              resumeScores: [
                makeResumeScore({ resumeId: "r1", resumeName: "Pending", matchScore: null }),
                makeResumeScore({ resumeId: "r2", resumeName: "ZeroScore", matchScore: 0 }),
              ],
              bestMatchScore: 0,
            }),
          ],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(1);
        });

        // A real (if low) score of 0 is a genuine fit signal; "pending" is
        // not a fit signal at all and must never rank below it, implying
        // "worse than a 0% fit" for a resume no one has scored yet.
        const names = screen.getAllByTestId("resume-name-label").map((el) => el.textContent);
        expect(names).toEqual(["ZeroScore", "Pending"]);
        expect(screen.getByTestId("resume-score-bar-number").textContent).toBe("0%");
      });

      it("keeps a stable order across re-renders when two resumes are tied at the same score, and puts the gold winner on the TOP bar, not just the right name", async () => {
        // Opus review (round 1, ticket b1c1c02) ran this exact fixture
        // through a data-best probe and found the gold fill on row 2
        // while row 1 (the top bar) was muted -- two identical-length
        // bars, and the gold one was the lower one. That happened because
        // the first version's tie-break (`resumeId` ascending) disagreed
        // with `winnerId`'s own tie-break (first entry in the ORIGINAL,
        // server-given order -- apps/api's queries.ts:1105, `ORDER BY
        // a.id, r.created_at DESC, r.id DESC`): "r-alpha" < "r-zebra"
        // alphabetically, but Zebra is the one listed FIRST in
        // `resumeScores` below (i.e. the one the server -- and therefore
        // `winnerId` -- treats as "newest"/first-among-equals).
        //
        // The fix ties display order to the entry's OWN INDEX in the
        // original array (see sortResumeScoresForDisplay's doc comment),
        // so this test now asserts BOTH halves of "just look, don't
        // compare": the name order (names-only was all the previous
        // version of this test checked -- the gap that let the defect
        // above ship unguarded) AND that the gold fill lands on the same,
        // TOP row.
        const body: ListApplicationsResponse = {
          applications: [
            makeApplication({
              id: "1",
              company: "Tied Scores Co",
              role: "A",
              resumeScores: [
                makeResumeScore({ resumeId: "r-zebra", resumeName: "Zebra", matchScore: 70 }),
                makeResumeScore({ resumeId: "r-alpha", resumeName: "Alpha", matchScore: 70 }),
              ],
              bestMatchScore: 70,
            }),
          ],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(1);
        });

        // Tie-break is each entry's ORIGINAL INDEX -- Zebra was listed
        // FIRST in `resumeScores` above, so it stays first here, matching
        // the server's own order and `winnerId`'s own pick.
        const namesBefore = screen.getAllByTestId("resume-name-label").map((el) => el.textContent);
        expect(namesBefore).toEqual(["Zebra", "Alpha"]);

        // The gold winner is the TOP bar, not merely "a correctly-labelled
        // bar somewhere on the card" -- the exact property the handover
        // finding showed missing.
        let rows = screen.getAllByTestId("resume-score-bar-row");
        expect(rows[0]).toHaveAttribute("data-best", "true");
        expect(rows[1]).toHaveAttribute("data-best", "false");
        let fills = screen.getAllByTestId("resume-score-bar-fill");
        expect(fills[0]).toHaveClass("bg-[#caa569]");
        expect(fills[0]).not.toHaveClass("bg-[#5d574f]");
        expect(fills[1]).toHaveClass("bg-[#5d574f]");
        expect(fills[1]).not.toHaveClass("bg-[#caa569]");

        // Force ResumeScoreBars to re-render with the exact same (still
        // tied) data -- opening the rationale disclosure re-renders the
        // whole card without touching any score -- and confirm neither the
        // order nor the gold placement shuffled between renders.
        fireEvent.click(screen.getByTestId("resume-score-rationale-toggle"));
        await waitFor(() => {
          expect(screen.getByTestId("resume-score-rationale")).toBeInTheDocument();
        });

        const namesAfter = screen.getAllByTestId("resume-name-label").map((el) => el.textContent);
        expect(namesAfter).toEqual(namesBefore);
        rows = screen.getAllByTestId("resume-score-bar-row");
        expect(rows[0]).toHaveAttribute("data-best", "true");
        expect(rows[1]).toHaveAttribute("data-best", "false");
        fills = screen.getAllByTestId("resume-score-bar-fill");
        expect(fills[0]).toHaveClass("bg-[#caa569]");
        expect(fills[1]).toHaveClass("bg-[#5d574f]");
      });

      it("floats a resume scored AFTER first paint to the top the moment it beats the current leader, with no reload -- ticket b1c1c02's fourth acceptance criterion", async () => {
        // This is b1c1c02's real acceptance criterion, and only observable
        // at all because the score refetch loop (8535a56) exists: before it
        // merged, a score written after first paint never reached the
        // screen, so there was nothing to re-order in response to. A
        // fixture that is already fully scored at mount would pass a much
        // weaker test than this one -- see ResumeScoreBars.tsx's
        // sortResumeScoresForDisplay for the ordering logic itself, and its
        // own "sorted client-side, deliberately" doc comment for why this
        // never asks the SERVER to order by score (ticket b1c1c02's
        // handover warning from that loop's own reviewer).
        //
        // This test drives that loop with fake timers, and it sits here,
        // with its b1c1c02 siblings, rather than next to the loop's own
        // tests. It used to be pinned down there to dodge ticket bfd78bd --
        // a fake-timer test anywhere in a file wedged Framer Motion's
        // frameloop, so every later `toBeVisible()` assertion in that file
        // failed on a stuck `opacity: 0`. That is fixed at the harness
        // level now (see src/test/setup.ts), so test placement no longer
        // has to work around it.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const resumeAIsLeading: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Two Resumes Co",
                role: "Engineer",
                resumeScores: [
                  makeResumeScore({ resumeId: "resume-a", resumeName: "Resume A", matchScore: 60 }),
                  makeResumeScore({
                    resumeId: "resume-b",
                    resumeName: "Resume B",
                    matchScore: null,
                  }),
                ],
                bestMatchScore: 60,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };
          // Resume B has now scored, and beats Resume A -- exactly what
          // this loop's next tick delivers.
          const resumeBOvertakes: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Two Resumes Co",
                role: "Engineer",
                resumeScores: [
                  makeResumeScore({ resumeId: "resume-a", resumeName: "Resume A", matchScore: 60 }),
                  makeResumeScore({
                    resumeId: "resume-b",
                    resumeName: "Resume B",
                    matchScore: 88,
                    scoredAt: "2026-12-16T01:00:00.000Z",
                  }),
                ],
                bestMatchScore: 88,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: [],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: [],
                }),
              );
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse({ running: false, lastRun: null } satisfies SearchStatusResponse),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
              // Call 1: mount, Resume A leads and Resume B is still
              // pending. Call 2: this loop's own first tick -- Resume B's
              // score has landed and now beats Resume A.
              return Promise.resolve(
                jsonResponse(applicationsCallCount < 2 ? resumeAIsLeading : resumeBOvertakes),
              );
            }
            return Promise.resolve(jsonResponse(resumeAIsLeading));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getAllByTestId("resume-name-label")).toHaveLength(2);
          });

          // Before the late score lands: Resume A is the only real score,
          // so it renders first; Resume B's pending bar sinks to the
          // bottom, not ranked as a loser.
          let names = screen.getAllByTestId("resume-name-label").map((el) => el.textContent);
          expect(names).toEqual(["Resume A", "Resume B"]);
          let rows = screen.getAllByTestId("resume-score-bar-row");
          expect(rows[0]).toHaveAttribute("data-best", "true");
          expect(rows[1]).toHaveAttribute("data-best", "false");
          expect(applicationsCallCount).toBe(1);

          // Advance past this loop's first tick -- Resume B's score lands
          // here.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS + 500);
          });

          // Resume B now leads and floats to the top, with NO reload --
          // the actual acceptance criterion this ticket exists to meet.
          await waitFor(() => {
            names = screen.getAllByTestId("resume-name-label").map((el) => el.textContent);
            expect(names).toEqual(["Resume B", "Resume A"]);
          });
          rows = screen.getAllByTestId("resume-score-bar-row");
          expect(rows[0]).toHaveAttribute("data-best", "true");
          expect(rows[1]).toHaveAttribute("data-best", "false");
          expect(applicationsCallCount).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("keeps the rationale for every checked resume hidden until the disclosure is opened, then shows all of them, then hides them again", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Scored Co",
            role: "A",
            resumeScores: [
              makeResumeScore({
                resumeId: "r1",
                resumeName: "Senior Frontend",
                matchScore: 87,
                rationale: "Strong backend overlap; missing recent Kubernetes experience.",
              }),
              makeResumeScore({ resumeId: "r2", resumeName: "Eng Manager", matchScore: null }),
            ],
            bestMatchScore: 87,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      expect(screen.queryByTestId("resume-score-rationale")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("resume-score-rationale-toggle"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-score-rationale")).toBeInTheDocument();
      });
      // BOTH checked resumes' rationale show, not just the winner's (epic
      // decision 10) -- the pending one reads "Scoring...", same wording
      // as its bar, never blank or "no rationale".
      const rationaleRows = screen.getAllByTestId("resume-score-rationale-row");
      expect(rationaleRows).toHaveLength(2);
      expect(rationaleRows[0].textContent).toBe(
        "Senior Frontend: Strong backend overlap; missing recent Kubernetes experience.",
      );
      expect(rationaleRows[1].textContent).toBe("Eng Manager: Scoring...");

      fireEvent.click(screen.getByTestId("resume-score-rationale-toggle"));

      await waitFor(() => {
        expect(screen.queryByTestId("resume-score-rationale")).not.toBeInTheDocument();
      });
    });

    /**
     * TICKET 5d0c45f, AND THE CONSTRAINT THAT CAME WITH IT.
     *
     * Nicole set the rule directly when she raised clutter: the dashboard
     * CARD keeps the total as its only number. The four sub-scores and
     * the "what is missing" list are allowed to exist only inside the
     * already-collapsed "Why these scores" disclosure.
     *
     * Both halves of that are asserted here, and the FIRST half is the
     * one that fails if someone later "improves" this by surfacing a
     * breakdown on the card: with the disclosure shut, not one component
     * row and not one gaps line is in the DOM. The second half proves
     * they are reachable at all, which is the other way this could be
     * wrong.
     */
    it("keeps the sub-scores and the missing-text out of the card entirely, surfacing both only inside the collapsed 'Why these scores' disclosure (ticket 5d0c45f)", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Diagnostic Co",
            role: "A",
            resumeScores: [
              makeResumeScore({
                resumeId: "r1",
                resumeName: "Senior Frontend",
                matchScore: 81,
                components: {
                  skillsMatch: 90,
                  experienceDepth: 75,
                  domainFit: 70,
                  keywordCoverage: 55,
                },
                rationale: "Strong backend overlap; missing recent Kubernetes experience.",
                gaps: ["No Kubernetes in production", "No payments domain"],
              }),
            ],
            bestMatchScore: 81,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // THE CARD AT REST. The total is on it (as the bar's own number) and
      // nothing else is -- no component rows, no missing-text, and none of
      // the component VALUES anywhere in the rendered card, which is the
      // check that catches a breakdown rendered under some other testid.
      expect(screen.queryByTestId("resume-score-components")).not.toBeInTheDocument();
      expect(screen.queryByTestId("resume-score-gaps")).not.toBeInTheDocument();
      const card = screen.getAllByTestId("application-row")[0];
      expect(card.textContent).toContain("81%");
      expect(card.textContent).not.toContain("Keyword coverage");
      expect(card.textContent).not.toContain("No Kubernetes in production");

      fireEvent.click(screen.getByTestId("resume-score-rationale-toggle"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-score-components")).toBeInTheDocument();
      });
      // All four dimensions, in MATCH_SCORE_COMPONENT_KEYS order, each
      // with its own number -- not a sum, not a re-derivation.
      const componentRows = screen.getAllByTestId("resume-score-component");
      expect(componentRows.map((row) => row.textContent)).toEqual([
        "Skills 90",
        "Experience depth 75",
        "Domain fit 70",
        "Keyword coverage 55",
      ]);
      // The "what is missing" half, which nothing surfaced before this
      // ticket (the rationale sentence beside it always did).
      expect(screen.getByTestId("resume-score-gaps").textContent).toBe(
        "Missing: No Kubernetes in production; No payments domain",
      );

      fireEvent.click(screen.getByTestId("resume-score-rationale-toggle"));

      await waitFor(() => {
        expect(screen.queryByTestId("resume-score-components")).not.toBeInTheDocument();
      });
    });

    it("shows no component rows and no missing-text for a resume that has not scored yet -- not four zeroes (ticket 5d0c45f)", async () => {
      // The null-vs-zero rule the bars themselves follow, applied to the
      // breakdown: four zeroes would be a claim about a measurement that
      // has not happened.
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Pending Co",
            role: "A",
            resumeScores: [makeResumeScore({ resumeId: "r1", resumeName: "Pending" })],
            bestMatchScore: null,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      fireEvent.click(screen.getByTestId("resume-score-rationale-toggle"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-score-rationale")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("resume-score-components")).not.toBeInTheDocument();
      expect(screen.queryByTestId("resume-score-gaps")).not.toBeInTheDocument();
    });

    it("centres the score-bar label and the rationale toggle, reserves the toggle's longer string's width so it holds its horizontal position across both button states, and leaves the rationale prose and bar-grid cells left/right-aligned as before -- ticket 845838f", async () => {
      // Ticket 845838f centred TWO elements: this toggle, and the
      // per-card "How well did your resume(s) score against this job?"
      // label. Ticket 01c4324 briefly pulled that label out to a single
      // list-level header (left-aligned, not centred); ticket 03840dc
      // reverted that after Nicole saw the header live and asked for the
      // per-card, centred version back. So both of this ticket's original
      // targets are live again -- the label and the toggle.
      //
      // jsdom does no layout, so it cannot see the pixel claim that
      // matters most here (the toggle's `getBoundingClientRect().left`
      // staying put across the text swap) -- that was verified by
      // rendering the real component in Chromium with real compiled
      // Tailwind (`left` was 118 before the click, 118 after opening,
      // and 118 after closing again; width was a constant 107px in all
      // three states). This test only pins the CLASS-LEVEL mechanism
      // (`text-center` on the label, `min-w-[107px] self-center
      // text-center` on the toggle, present and unchanged across both of
      // the toggle's text states) and the exclusions, not the pixels.
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Centered Co",
            role: "A",
            resumeScores: [
              makeResumeScore({
                resumeId: "r1",
                resumeName: "Senior Frontend",
                matchScore: 91,
                rationale: "Strong backend overlap; missing recent Kubernetes experience.",
              }),
              makeResumeScore({ resumeId: "r2", resumeName: "Eng Manager", matchScore: 64 }),
            ],
            bestMatchScore: 91,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // IN: the two elements Nicole asked to centre.
      const label = screen.getByTestId("resume-score-label");
      expect(label).toHaveClass("text-center");
      // Ticket 01c4324's own suite pinned the label's treatment at the
      // class level in the OTHER direction (toHaveClass("text-sm"),
      // not.toHaveClass("uppercase"), not.toHaveClass("text-center")) --
      // the header's treatment, not the card's. Reverting 01c4324
      // (ticket 03840dc) without restoring the card's OWN class-level
      // pins left the exact mistake this ticket exists to prevent --
      // the label going back to text-sm sentence case -- passing every
      // test in this file. These two lines are that guard, confirmed by
      // mutation: dropping either one lets a text-sm/non-uppercase
      // regression through green.
      expect(label).toHaveClass("text-[10px]");
      expect(label).toHaveClass("uppercase");
      expect(label).not.toHaveClass("text-sm");

      const toggle = screen.getByTestId("resume-score-rationale-toggle");
      expect(toggle).toHaveClass("text-center");
      expect(toggle).toHaveClass("self-center");
      expect(toggle).not.toHaveClass("self-start");
      expect(toggle).not.toHaveClass("text-left");
      // The width-reservation mechanism this ticket's hazard requires:
      // a fixed min-width sized to the longer of the two strings, so the
      // box's content-hugged width -- and therefore its centred
      // position -- cannot change when the text inside it swaps.
      expect(toggle).toHaveClass("min-w-[107px]");
      expect(toggle.textContent).toBe("Why these scores");

      // Every interaction property the button had before must survive:
      // aria-expanded, the hover underline, and the focus-visible ring.
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveClass("hover:underline");
      expect(toggle).toHaveClass("focus-visible:ring-1");
      expect(toggle).toHaveClass("focus-visible:ring-ring");

      fireEvent.click(toggle);
      await waitFor(() => {
        expect(screen.getByTestId("resume-score-rationale")).toBeInTheDocument();
      });

      // Same element, same classes (including the same min-width), just
      // different text -- the reservation does not depend on which
      // string is currently rendered.
      expect(toggle.textContent).toBe("Hide resume rationale");
      expect(toggle).toHaveClass("min-w-[107px]");
      expect(toggle).toHaveClass("text-center");
      expect(toggle).toHaveClass("self-center");
      expect(toggle).toHaveAttribute("aria-expanded", "true");

      // OUT: the rationale prose stays left-aligned (no text-center) --
      // the longest text on the card, and the thing Nicole was most
      // explicit about NOT centring.
      for (const row of screen.getAllByTestId("resume-score-rationale-row")) {
        expect(row).not.toHaveClass("text-center");
      }

      // OUT: the bar grid is untouched by this ticket -- names stay
      // left-aligned, scores stay right-aligned (never centred).
      for (const nameLabel of screen.getAllByTestId("resume-name-label")) {
        expect(nameLabel).toHaveClass("text-left");
        expect(nameLabel).not.toHaveClass("text-center");
      }
      for (const number of screen.getAllByTestId("resume-score-bar-number")) {
        expect(number).toHaveClass("text-right");
        expect(number).not.toHaveClass("text-center");
      }
    });

    it("has no rationale disclosure at all for an application with no checked resumes", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Pending Co",
            role: "A",
            resumeScores: [],
            bestMatchScore: null,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      expect(screen.queryByTestId("resume-score-rationale-toggle")).not.toBeInTheDocument();
      expect(screen.queryByTestId("resume-score-rationale")).not.toBeInTheDocument();
    });

    it("carries the full resume name via the title attribute AND a tap, with the tap tooltip properly wired to aria-controls -- epic decision 11 plus the PM's touch caveat", async () => {
      // NOTE on scope: this is jsdom, which does not lay out or clip text
      // -- it cannot verify that the name's VISIBLE text actually
      // truncates via CSS at a given width. That part (confirmed correct
      // against the real compiled Tailwind in Chromium by the opus
      // review, at both 375px and 1280px) is NOT re-asserted here; this
      // test covers only what jsdom actually can: the two full-name
      // affordances (hover's title, tap's revealed tooltip) and the
      // aria-controls wiring between them.
      const longName = "Senior Full-stack Platform Engineering Resume";
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Long Name Co",
            role: "A",
            resumeScores: [
              makeResumeScore({ resumeId: "r1", resumeName: longName, matchScore: 50 }),
            ],
            bestMatchScore: 50,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      const label = screen.getByTestId("resume-name-label");
      // Hover: the native title attribute always carries the full name,
      // regardless of how the visible text truncates via CSS.
      expect(label).toHaveAttribute("title", longName);
      // The tooltip element exists in the DOM from the start (so
      // aria-controls below always references something real) but is
      // not VISIBLE until tapped -- `hidden`, not conditionally mounted.
      expect(screen.getByTestId("resume-name-full")).not.toBeVisible();
      expect(label).toHaveAttribute("aria-controls", screen.getByTestId("resume-name-full").id);
      expect(label).toHaveAttribute("aria-expanded", "false");

      // Tap (fireEvent.click fires for a touch tap just as for a mouse
      // click): reveals the full name even though hover doesn't exist on
      // a phone.
      fireEvent.click(label);
      await waitFor(() => {
        expect(screen.getByTestId("resume-name-full")).toBeVisible();
      });
      expect(screen.getByTestId("resume-name-full").textContent).toBe(longName);
      expect(label).toHaveAttribute("aria-expanded", "true");

      // Tapping again hides it.
      fireEvent.click(label);
      await waitFor(() => {
        expect(screen.getByTestId("resume-name-full")).not.toBeVisible();
      });
    });

    it("labels the section when exactly ONE resume is checked -- ticket 36edbc2, so a first-time user can tell what the bar measures without hovering or expanding", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Solo Resume Co",
            role: "A",
            resumeScores: [
              makeResumeScore({ resumeId: "r1", resumeName: "Latest Impact", matchScore: 78 }),
            ],
            bestMatchScore: 78,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      const label = screen.getByTestId("resume-score-label");
      // The exact string, not a loose substring match -- opus review:
      // a mutation to "Bananas resume(s) wombat job plz" passed every
      // `toContain` assertion here, 120/120. The wording is Nicole's own,
      // dictated verbatim, and is the one thing this ticket shipped that
      // a loose match left unpinned. `uppercase` is CSS-only, so
      // `textContent` is the sentence-case source string, not what's
      // visually rendered.
      expect(label.textContent).toBe("How well did your resume(s) score against this job?");
    });

    it("also renders the label on a card with TWO checked resumes -- the PM's explicit ruling over this ticket's first-cut 'only while exactly one checked' guard, kept so the 'resume(s)' wording never goes dead in the plural case and the card's shape never changes out from under a user who is still learning what the bars mean", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Two Resumes Co",
            role: "A",
            resumeScores: [
              makeResumeScore({ resumeId: "r1", resumeName: "Senior Frontend", matchScore: 91 }),
              makeResumeScore({ resumeId: "r2", resumeName: "Eng Manager", matchScore: 64 }),
            ],
            bestMatchScore: 91,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      const label = screen.getByTestId("resume-score-label");
      expect(label.textContent).toContain("resume(s)");
    });

    it("renders the bar track and fill thinner than the mockup's original 9px, with a radius scaled to match (ticket 36edbc2) -- never shrinking the name/score text alongside it", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Thin Bar Co", role: "A", matchScore: 78 }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      // Height: inside the ticket's 4-6px target band, down from 9px.
      expect(screen.getByTestId("resume-score-bar-track")).toHaveClass("h-[5px]");
      expect(screen.getByTestId("resume-score-bar-track")).not.toHaveClass("h-[9px]");
      // Radius scaled down with the height so a 4-6px bar doesn't read as
      // a pill (2px radius on a 9px bar was ~22% of the height; the same
      // 2px on 5px would be 40%+, so it has to shrink too).
      expect(screen.getByTestId("resume-score-bar-track")).toHaveClass("rounded-[1px]");
      expect(screen.getByTestId("resume-score-bar-fill")).toHaveClass("rounded-r-[1px]");
      expect(screen.getByTestId("resume-score-bar-fill")).not.toHaveClass("rounded-r-sm");
      // HARD CONSTRAINT: the resume name and score text did not shrink.
      expect(screen.getByTestId("resume-name-label")).toHaveClass("text-[11px]");
      expect(screen.getByTestId("resume-score-bar-number")).toHaveClass("text-[11.5px]");
    });

    it("keeps only ONE resume's tap-tooltip open at a time -- opening a second row's closes whichever was already open", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Two Resumes Co",
            role: "A",
            resumeScores: [
              makeResumeScore({ resumeId: "r1", resumeName: "Senior Frontend", matchScore: 91 }),
              makeResumeScore({ resumeId: "r2", resumeName: "Eng Manager", matchScore: 64 }),
            ],
            bestMatchScore: 91,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });

      const [firstLabel, secondLabel] = screen.getAllByTestId("resume-name-label");
      const [firstTooltip, secondTooltip] = screen.getAllByTestId("resume-name-full");

      fireEvent.click(firstLabel);
      await waitFor(() => {
        expect(firstTooltip).toBeVisible();
      });
      expect(secondTooltip).not.toBeVisible();

      // Opening the SECOND row's tooltip closes the first -- never both
      // open together (opus review, Required 3: measured two overlapping
      // 26px-tall absolute popovers when this was per-row state).
      fireEvent.click(secondLabel);
      await waitFor(() => {
        expect(secondTooltip).toBeVisible();
      });
      expect(firstTooltip).not.toBeVisible();
    });
  });

  describe("row footprint stability (ticket 12f2508, Bars UI ticket 5326e01)", () => {
    it("renders a scored row's default (collapsed) DOM with the same row padding/structure as a row with nothing checked -- the rationale is absent, not merely hidden, until expanded", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Pending Co",
            role: "A",
            resumeScores: [],
            bestMatchScore: null,
          }),
          makeApplication({
            id: "2",
            company: "Scored Co",
            role: "B",
            matchScore: 87,
            rationale: "Strong backend overlap; missing recent Kubernetes experience.",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const rows = screen.getAllByTestId("application-row");
      const pendingRow = rows.find((row) => row.textContent?.includes("Pending Co")) as HTMLElement;
      const scoredRow = rows.find((row) => row.textContent?.includes("Scored Co")) as HTMLElement;

      // Both rows keep the exact same row-level padding/layout classes --
      // adding the bars block did not change the row container's own box
      // model. Both fixtures share the same (unoverridden) currentStatus,
      // so their outer className should be byte-identical -- the only
      // difference between the two rows is whether a bars block renders
      // INSIDE the row, not the row container itself.
      expect(pendingRow.className).toContain("py-2");
      expect(pendingRow.className).toContain("pl-3");
      expect(pendingRow.className).toContain("pr-2");
      expect(scoredRow.className).toBe(pendingRow.className);
      // Neither row renders the rationale disclosure's content by
      // default -- the scored row's rationale is collapsed, not merely
      // visually hidden: the node itself doesn't exist until the toggle
      // is clicked (see the describe block above for that interaction).
      expect(within(pendingRow).queryByTestId("resume-score-rationale")).not.toBeInTheDocument();
      expect(within(scoredRow).queryByTestId("resume-score-rationale")).not.toBeInTheDocument();
      // The row with NOTHING checked renders exactly one child (the top
      // company/role/buttons/badges row) -- ResumeScoreBars returns null
      // for an empty resumeScores, so no second child is added at all.
      // The scored row gets a second child, the bars block.
      expect(pendingRow.children).toHaveLength(1);
      expect(scoredRow.children).toHaveLength(2);
    });

    it("only grows the clicked row's own DOM when its rationale disclosure is expanded -- sibling rows are unaffected", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Scored Co One",
            role: "A",
            matchScore: 70,
            rationale: "Rationale one.",
          }),
          makeApplication({
            id: "2",
            company: "Scored Co Two",
            role: "B",
            matchScore: 80,
            rationale: "Rationale two.",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const rows = screen.getAllByTestId("application-row");
      const rowOne = rows.find((row) => row.textContent?.includes("Scored Co One")) as HTMLElement;
      const rowTwo = rows.find((row) => row.textContent?.includes("Scored Co Two")) as HTMLElement;

      fireEvent.click(within(rowOne).getByTestId("resume-score-rationale-toggle"));

      await waitFor(() => {
        expect(within(rowOne).getByTestId("resume-score-rationale")).toBeInTheDocument();
      });
      expect(within(rowTwo).queryByTestId("resume-score-rationale")).not.toBeInTheDocument();
      // Both rows still have exactly the same two top-level children
      // (top row + bars block) -- the rationale disclosure grows INSIDE
      // the bars block (a child of the second child), not a new direct
      // child of the row itself.
      expect(rowOne.children).toHaveLength(2);
      expect(rowTwo.children).toHaveLength(2);
    });
  });

  describe("'no score, no sweep' honesty message (ticket 00dbaee)", () => {
    // Nicole, immediately after a migration cleared every stored score:
    // "yikes the dashboard all say scoring." The dashboard LEFT JOINs
    // scores, so a pair with no row says "Scoring...", which reads as
    // work-in-progress -- but sweepMissingScores only ever runs from
    // POST /search/run, so that can be a lie that sits there forever.
    // These tests pin the NEW, additive `no-score-no-sweep` message this
    // ticket adds -- see `noScoreAndNoSweep`'s own doc comment in
    // DashboardPage.tsx for exactly what each of its four conditions is
    // for.
    function preferencesResponse(overrides: { configured?: boolean } = {}) {
      return jsonResponse({
        configured: overrides.configured ?? true,
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        dataSources: [],
      });
    }

    function statusResponse(overrides: Partial<SearchStatusResponse> = {}): SearchStatusResponse {
      return { running: false, lastRun: null, ...overrides };
    }

    it("shows the honest message, not the generic stalled one, for a wholesale unscored dashboard with no search running -- and does not replace the per-row 'Scoring...' text", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Pending Co", role: "A", matchScore: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(preferencesResponse());
        }
        if (url.includes("/search/status")) {
          return Promise.resolve(jsonResponse(statusResponse()));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("no-score-no-sweep")).toBeInTheDocument();
      });
      // Additive, not a replacement: the per-row pending copy is
      // untouched -- a genuinely in-flight sweep for THIS pair could
      // still land a real score any moment, and the per-row wording
      // keeps saying so.
      expect(screen.getByTestId("resume-score-bar-pending")).toHaveTextContent("Scoring...");
      expect(screen.queryByTestId("score-refetch-stalled")).not.toBeInTheDocument();
    });

    it("stays silent while a sweep is genuinely in flight (GET /search/status reports one running at mount)", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Pending Co", role: "A", matchScore: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(preferencesResponse());
        }
        if (url.includes("/search/status")) {
          // The mount-time check itself finds one already running --
          // same signal `searchPolling`'s own doc comment describes for
          // a run triggered from another tab/session.
          return Promise.resolve(jsonResponse(statusResponse({ running: true })));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("no-score-no-sweep")).not.toBeInTheDocument();
    });

    it("stays silent for a PARTIAL pending pair -- most of the dashboard already has real scores, only this one is new", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Scored Co", role: "A", matchScore: 90 }),
          makeApplication({ id: "2", company: "New Co", role: "B", matchScore: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(preferencesResponse());
        }
        if (url.includes("/search/status")) {
          return Promise.resolve(jsonResponse(statusResponse()));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
      // The PM's own call (see `hasAnyRealScore`'s doc comment): a
      // handful of fresh pairs alongside a dashboard that's mostly
      // scored is the normal "a search just found new jobs" shape, not
      // the wholesale, nothing's-happening one -- it doesn't get this
      // message.
      expect(screen.queryByTestId("no-score-no-sweep")).not.toBeInTheDocument();
    });

    it("stays silent when search preferences aren't configured yet -- the 'Run search now' button this message points at isn't even on the page", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Pending Co", role: "A", matchScore: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(preferencesResponse({ configured: false }));
        }
        if (url.includes("/search/status")) {
          return Promise.resolve(jsonResponse(statusResponse()));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("run-search-now-button")).not.toBeInTheDocument();
      expect(screen.queryByTestId("no-score-no-sweep")).not.toBeInTheDocument();
    });

    /**
     * Advances fake timers in chunks, each flushed through its own
     * `act()` -- same reason the 8535a56/aea524a describe blocks each
     * define their own copy of this (see either one's own comment): a
     * single multi-hundred-thousand-ms jump lets React's own
     * effect-flush scheduling fall arbitrarily far behind the fake
     * clock. This test crosses SCORE_REFETCH_TIMEOUT_MS (600,000ms), so
     * it needs the same precaution.
     */
    async function advanceInChunks(totalMs: number, chunkMs: number) {
      let advanced = 0;
      while (advanced < totalMs) {
        const step = Math.min(chunkMs, totalMs - advanced);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(step);
        });
        advanced += step;
      }
    }

    it("still shows the generic scoreRefetchStalled message for a PARTIAL dashboard whose straggler never resolves -- this ticket's wholesale-only gate must not swallow that existing guard (review finding, ticket aea524a)", async () => {
      // This is the one case `noScoreAndNoSweep` is deliberately gated
      // OUT of (hasAnyRealScore is true here), so the pre-existing
      // aea524a message -- the one that exists so a genuinely wedged
      // score refetch doesn't go silent -- has to be the thing that
      // still renders once this straggler's own episode gives up.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const scored = makeApplication({
          id: "1",
          company: "Scored Co",
          role: "A",
          matchScore: 90,
        });
        const stragglerDead = makeApplication({
          id: "2",
          company: "Straggler Co",
          role: "B",
          matchScore: null,
        });
        const body: ListApplicationsResponse = {
          applications: [scored, stragglerDead],
          pagination: { limit: 20, offset: 0, total: 2 },
        };
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(preferencesResponse());
          }
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse(statusResponse()));
          }
          return Promise.resolve(jsonResponse(body));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
        });
        // Confirmed NOT the wholesale case from the very start, same as
        // the "stays silent for a PARTIAL pending pair" test above.
        expect(screen.queryByTestId("no-score-no-sweep")).not.toBeInTheDocument();
        expect(screen.queryByTestId("score-refetch-stalled")).not.toBeInTheDocument();

        // Let the straggler's episode run its full ten-minute course and
        // expire -- same proof shape as the 8535a56/aea524a describe
        // blocks' own "dead pair" tests.
        await advanceInChunks(
          SCORE_REFETCH_TIMEOUT_MS + 5 * SCORE_REFETCH_INTERVAL_MS,
          SCORE_REFETCH_INTERVAL_MS,
        );

        // THE GUARD THIS TEST EXISTS TO PROTECT: with a real score
        // already on the page, `hasAnyRealScore` is true, so
        // `no-score-no-sweep` correctly stays silent -- and the generic
        // message takes over, exactly as it did before this ticket.
        expect(screen.getByTestId("score-refetch-stalled")).toBeInTheDocument();
        expect(screen.queryByTestId("no-score-no-sweep")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("header layout: title and actions cluster are independent (tickets d2449cf, 43d44d0, ad1d910)", () => {
    /**
     * jsdom does not run layout, so this suite cannot assert the actual
     * pixel claims ("no horizontal page scroll at any real width", "the
     * actions cluster wraps identically regardless of the title's
     * length") -- those are real-browser claims (d2449cf/43d44d0 measured
     * the predecessor design directly in a throwaway Chromium harness,
     * since deleted; ad1d910 is open about jsdom's own limitation here,
     * per ticket 611091f). What this suite CAN and does assert is the
     * STRUCTURE that claim depends on:
     *
     *  - The title (`application-row-title`) and the actions cluster
     *    (`application-row-actions`) are both DIRECT children of one
     *    `flex-col` container -- stacked, not two items sharing a flex
     *    ROW. Before ad1d910 they shared a row (`justify-between`,
     *    `items-start`), so the actions cluster's available width was
     *    the row's width MINUS whatever the title's own rendered width
     *    took on that line -- which is exactly why otherwise-identical
     *    cards wrapped their buttons differently depending on the job
     *    title's length (Nicole's screenshot: a short title fit five
     *    buttons on one line, two long titles pushed two of them onto a
     *    visible second row). Stacking removes that dependency: the
     *    actions cluster now always gets the container's FULL width,
     *    regardless of the title.
     *  - That holds for a SHORT title and a LONG, multi-line title
     *    alike -- the structural test below renders both and asserts
     *    the same container shape for each, which is what guarantees
     *    (by construction, not by measurement) that the wrap point
     *    cannot depend on title length any more.
     *  - The INNER `flex-wrap` on the actions div, with no `shrink-0`,
     *    is what actually lets its own children wrap once they don't
     *    fit -- unchanged by ad1d910, and now has MORE room to work
     *    with than it did sharing a row with the title, which can only
     *    help the existing narrow-viewport overflow fixes (d2449cf,
     *    and the unrelated d399571 elsewhere on this page), never hurt
     *    them.
     *  - `break-words` + `min-w-0` together on the company and role
     *    spans is what lets a long, unbroken token wrap WITHIN the
     *    title's own line instead of overflowing it -- unchanged by
     *    ad1d910 (`min-w-0` alone only removes the automatic minimum
     *    size; it doesn't make an unbreakable word breakable).
     *  - The 44px-at-narrow/36px-at-`sm` touch-target classes on every
     *    action button, untouched by either ticket.
     *  - Every button stays a DIRECT child of the actions cluster div,
     *    not nested in a wrapper of their own. This guards the test gap
     *    an opus review found in d2449cf's own suite: an "ordinary
     *    tidying refactor" that groups the buttons into their own nested
     *    `<div className="flex items-center gap-2">` passes every
     *    class-level assertion above while reintroducing overflow,
     *    because the new nested div has no `flex-wrap`/`min-w-0` of its
     *    own and so pins a width floor equal to the buttons' combined
     *    unwrapped width.
     *  - Ticket c811d4a, DECIDED 2026-12-29 (`cf8d191`) as a RESPONSIVE
     *    split: "AND the badge" above is no longer true unconditionally.
     *    At >=720px the badge (and, when present, the tailored-résumé
     *    icon) sit on the TITLE row instead, and this cluster's direct
     *    children are buttons only. Below 720px they are BACK in this
     *    cluster, behind a restored `showActionsBadgeBreak` forced
     *    break, exactly as `main` had them before this ticket. jsdom
     *    never evaluates the `min-[720px]:` classes that pick one of the
     *    two for a real browser, so both copies are always literally
     *    present here -- see the dedicated tests below for each side of
     *    the breakpoint, and the `-narrow` testid suffix on the copy
     *    that lives in this cluster.
     *
     * None of this re-measures layout this test runner cannot perform --
     * it is a guard against a future edit silently reverting one of the
     * specific classes/structure the Chromium measurement already
     * verified, or reintroducing the title/actions row-sharing ad1d910
     * removed.
     */
    function headerDivs(row: HTMLElement) {
      const titleDiv = within(row).getByTestId("application-row-title");
      const actionsDiv = within(row).getByTestId("application-row-actions");
      const headerDiv = actionsDiv.parentElement as HTMLElement;
      expect(titleDiv.parentElement).toBe(headerDiv);
      return { headerDiv, titleDiv, actionsDiv };
    }

    it("left-justifies the actions cluster -- Nicole's own words, 'Let's left justify the buttons now' (ticket cardlayout, was justify-end)", () => {
      const application = makeApplication({ id: "1", company: "Acme", role: "Engineer" });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const { actionsDiv } = headerDivs(screen.getByTestId("application-row"));
      const classes = actionsDiv.className.split(/\s+/);
      expect(classes).toContain("justify-start");
      expect(classes).not.toContain("justify-end");
    });

    it("stacks the title and the actions cluster in a flex-col -- no shared row, no justify-between/items-start on the pair", () => {
      const application = makeApplication({ id: "1", company: "Acme", role: "Engineer" });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const { headerDiv } = headerDivs(screen.getByTestId("application-row"));
      const classes = headerDiv.className.split(/\s+/);
      expect(classes).toContain("flex-col");
      expect(classes).not.toContain("justify-between");
      expect(classes).not.toContain("items-start");
      // Exactly two children: the title row, then the actions row.
      expect(headerDiv.children.length).toBe(2);
    });

    it("gives the actions cluster the SAME container structure for a short, one-line title and a long, multi-line title -- the structural guarantee that the wrap point cannot depend on title length (ticket ad1d910)", () => {
      const shortTitle = makeApplication({
        id: "short",
        company: "Wealthfront",
        role: "Backend Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      const longTitle = makeApplication({
        id: "long",
        company: "Palantir Technologies",
        role: "Software Engineer, Internship - Production Infrastructure",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });

      const { rerender } = render(
        <ApplicationRow
          application={shortTitle}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const shortShape = headerDivs(screen.getByTestId("application-row"));
      const shortHeaderClasses = shortShape.headerDiv.className;
      const shortActionsClasses = shortShape.actionsDiv.className;

      rerender(
        <ApplicationRow
          application={longTitle}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const longShape = headerDivs(screen.getByTestId("application-row"));

      // Same container classes regardless of title length -- the actions
      // cluster's own layout rules do not change based on what the title
      // looks like, which is what makes its wrapping independent of it.
      expect(longShape.headerDiv.className).toBe(shortHeaderClasses);
      expect(longShape.actionsDiv.className).toBe(shortActionsClasses);
      // And the title itself really did render multiple words that can
      // wrap onto more than one line -- not a no-op "long" fixture.
      expect(screen.getByText(/Production Infrastructure/)).toBeInTheDocument();
    });

    it("renders the title with its OWN flex-wrap, and BOTH min-w-0 and break-words on both the company and role spans, so a long token wraps within the column instead of overflowing it", () => {
      // opus review (d2449cf): `break-words` alone (without `min-w-0` on
      // the spans themselves) is INERT here -- `overflow-wrap: break-word`
      // does not change a flex item's automatic minimum size, so a span
      // couldn't shrink below its unbroken word's width no matter what.
      // Only adding `min-w-0` to the spans (which overrides the automatic
      // minimum outright) lets the company/role actually wrap inside
      // their column. Both classes have to be on the SAME span --
      // `min-w-0` makes the box shrinkable below its word's width,
      // `break-words` makes the now-shrunk box wrap the text instead of
      // letting it overflow past the edge.
      const application = makeApplication({ id: "1", company: "Acme", role: "Engineer" });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const companySpan = screen.getByText("Acme");
      const roleSpan = screen.getByText("Engineer");
      const titleDiv = companySpan.parentElement as HTMLElement;
      expect(roleSpan.parentElement).toBe(titleDiv);
      const titleClasses = titleDiv.className.split(/\s+/);
      expect(titleClasses).toContain("flex-wrap");
      expect(titleClasses).toContain("min-w-0");
      const companyClasses = companySpan.className.split(/\s+/);
      const roleClasses = roleSpan.className.split(/\s+/);
      expect(companyClasses).toContain("min-w-0");
      expect(companyClasses).toContain("break-words");
      expect(roleClasses).toContain("min-w-0");
      expect(roleClasses).toContain("break-words");
    });

    it("renders the actions cluster (buttons, plus -- below 720px -- its own narrow copy of the badge) with flex-wrap and WITHOUT shrink-0 -- shrink-0 is what pinned it to an unwrapped, overflowing width", () => {
      // backlog + a jobUrl renders all three status-independent action
      // elements (apply-manually, apply-for-me, not-interested) alongside
      // the badge -- the worst-case, widest cluster this header ever has
      // to fit.
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const { actionsDiv } = headerDivs(screen.getByTestId("application-row"));
      const classes = actionsDiv.className.split(/\s+/);
      expect(classes).toContain("flex-wrap");
      expect(classes).not.toContain("shrink-0");
      // All three buttons are still present -- this is a wrapping fix,
      // not a content-removal one.
      expect(screen.getByTestId("apply-manually-button")).toBeInTheDocument();
      expect(screen.getByTestId("apply-for-me-button")).toBeInTheDocument();
      expect(screen.getByTestId("not-interested-button")).toBeInTheDocument();
      // The CANONICAL (>=720px) badge lives on the title row, not here --
      // see the dedicated tests further down for both copies.
      expect(screen.getByTestId("status-badge")).toBeInTheDocument();
      expect(screen.getByTestId("status-badge").parentElement).not.toBe(actionsDiv);
    });

    it("keeps every button as a DIRECT child of the actions cluster div, not nested in a wrapper of their own, in all FOUR (hasPosting, jobUrl) shapes (ticket 43d44d0's test-gap fix, re-scoped by c811d4a's responsive split, re-derived by c0e33b2)", () => {
      // The gap an opus review found in d2449cf's own suite: an ordinary
      // tidying refactor -- group the buttons into their own
      // `<div className="flex items-center gap-2">` inside the actions
      // cluster -- passes every assertion above (the actionsDiv itself
      // keeps flex-wrap/no shrink-0) while reintroducing overflow in real
      // Chromium, because the new nested div has no flex-wrap or min-w-0
      // of its own and so pins a width floor equal to the buttons'
      // combined unwrapped width.
      //
      // Ticket c811d4a, DECIDED 2026-12-29 (`cf8d191`): the CANONICAL
      // (>=720px) badge lives on the title row, not here -- see
      // `application-row-title-meta`'s own tests below. But below 720px
      // the badge (and the break span that protects the buttons from it)
      // are back in THIS cluster, exactly as `main` had them before this
      // ticket -- jsdom never evaluates `min-[720px]:`, so that narrow
      // copy is always present here too, and is included in the flat
      // direct-child counts below under its own `-narrow` testid.
      //
      // ---- RE-DERIVED FOR TICKET c0e33b2 (2026-12-30) ----
      //
      // WITHDRAWN, because it was this guard's headline and a reader will
      // remember it: b42b56b asserted that `showTailorResume` and
      // `showJobDescription` are "exact complements", so that a non-terminal
      // row renders exactly one of the pair and "the cluster's child count is
      // now INDEPENDENT of `hasPosting`". `c0e33b2` gives the description
      // button back to hand-described rows (`hasPosting` with no `jobUrl`),
      // so that is false in both halves: such a row renders BOTH, and the
      // count does depend on `hasPosting`.
      //
      // So the count is enumerated per SHAPE rather than claimed as an
      // invariant. The cluster's ten possible children, from its own JSX:
      //
      //   actionError span                 absent  (no failed action)
      //   apply-for-me-toast span          absent  (no ApplyBot message)
      //   apply-manually-button            iff jobUrl is an http(s) URL
      //   apply-for-me-button              PRESENT (backlog, flag mocked on)
      //   not-interested-button            PRESENT (backlog is dismissible)
      //   tailor-resume-button             iff hasPosting
      //   job-description-button           iff !hasPosting || jobUrl == null
      //   actions-badge-break span         PRESENT (any button trips it)
      //   tailored-resume-indicator-narrow absent  (tailoredResume null --
      //                                             this test is synchronous
      //                                             and mocks no fetch)
      //   status-badge-narrow              PRESENT (unconditional)
      //
      // which gives, on a `backlog` row:
      //
      //   hasPosting | jobUrl | manual tailor jd | total
      //   -----------+--------+------------------+------
      //   true       | url    |   y     y     n  |  6
      //   false      | url    |   y     n     y  |  6
      //   true       | null   |   n     y     y  |  6
      //   false      | null   |   n     n     y  |  5
      //
      // The 5 is NOT this ticket's doing and is worth saying so: `main`
      // renders 5 there too (`jobUrl: null` drops "Apply manually" and
      // `hasPosting: false` drops "Tailor resume", leaving the same one
      // description button). What changed is the third row, where b42b56b
      // rendered one of the pair and this renders both -- and where the
      // dropped "Apply manually" is why the total lands on 6 again rather
      // than 7. Each shape's expectation below is DERIVED from its own
      // present-button list, not written as a second literal.
      const base = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      const { rerender } = render(
        <ApplicationRow
          application={base}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      // Belt-and-suspenders against a variant that nests through MULTIPLE
      // nested wrapper divs rather than just one: no element strictly
      // between a button and the actions cluster div, in every shape, plus
      // the two non-button children the responsive split puts here.
      const checkShape = (
        shape: Partial<ApplicationResponse>,
        present: string[],
        absent: string[],
      ) => {
        rerender(
          <ApplicationRow
            application={{ ...base, ...shape }}
            applicationPreferencesConfigured={true}
            onMarkedNotInterested={() => {}}
            onStatusConflict={async () => {}}
          />,
        );
        const label = JSON.stringify(shape);
        const actions = headerDivs(screen.getByTestId("application-row")).actionsDiv;
        for (const testId of [...present, "actions-badge-break", "status-badge-narrow"]) {
          expect(screen.getByTestId(testId), `${label} ${testId}`).toBeInTheDocument();
          expect(screen.getByTestId(testId).parentElement, `${label} ${testId}`).toBe(actions);
        }
        for (const testId of absent) {
          expect(screen.queryByTestId(testId), `${label} ${testId}`).not.toBeInTheDocument();
        }
        // The CANONICAL badge is on the title row, never here.
        expect(screen.getByTestId("status-badge").parentElement, label).not.toBe(actions);
        expect(actions.children.length, label).toBe(present.length + 2);
        return actions.children.length;
      };

      const alwaysOn = ["apply-for-me-button", "not-interested-button"];
      const withUrl = [...alwaysOn, "apply-manually-button"];
      expect(
        checkShape(
          { hasPosting: true },
          [...withUrl, "tailor-resume-button"],
          ["job-description-button"],
        ),
      ).toBe(6);
      expect(
        checkShape(
          { hasPosting: false },
          [...withUrl, "job-description-button"],
          ["tailor-resume-button"],
        ),
      ).toBe(6);
      // THE SHAPE THIS TICKET ADDS: both of the pair, and it is the one that
      // keeps `job-description-button` inside this guard at all. Dropping it
      // from the has-a-posting case (where b42b56b no longer rendered it)
      // without re-asserting it somewhere would have silently returned the
      // cluster to the pre-43d44d0 gap for the one button b42b56b owned -- a
      // wrapper div around it would pass every other assertion here.
      expect(
        checkShape(
          { hasPosting: true, jobUrl: null },
          [...alwaysOn, "tailor-resume-button", "job-description-button"],
          ["apply-manually-button"],
        ),
      ).toBe(6);
      expect(
        checkShape(
          { hasPosting: false, jobUrl: null },
          [...alwaysOn, "job-description-button"],
          ["tailor-resume-button", "apply-manually-button"],
        ),
      ).toBe(5);

      // This test is synchronous and does not mock fetch, so it asserts
      // "not rendered *before data arrives*" -- true regardless of the
      // move, and would stay true if reverted. The real pin for the
      // "indicator absent" case is the pre-existing test around line
      // 13682 that mocks a 404 and awaits act(), which genuinely pins
      // the no-résumé outcome.
      expect(screen.queryByTestId("tailored-resume-indicator")).not.toBeInTheDocument();
      expect(screen.queryByTestId("tailored-resume-indicator-narrow")).not.toBeInTheDocument();
    });

    it("places the tailored-resume download icon as a FLAT sibling in the title-row meta cluster (>=720px), immediately before the status badge, and not in its own trailing container at the bottom of the card -- with a matching flat narrow copy restored in the actions cluster for <720px (ticket cardlayout/c811d4a, Nicole's own words: 'I don't want it just sitting by itself in the left-hand bottom corner')", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            id: "tr-1",
            applicationId: "1",
            resumeId: "resume-1",
            fileName: "acme-tailored.docx",
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            fileSize: 1234,
            createdAt: "2026-12-18T00:00:00.000Z",
            matchScore: null,
            approvedChanges: [],
          }),
        ),
      );
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const { actionsDiv } = headerDivs(screen.getByTestId("application-row"));
      const titleMeta = screen.getByTestId("application-row-title-meta");
      const indicator = await screen.findByTestId("tailored-resume-indicator");
      // Flat: the indicator is a DIRECT child of the title-row meta
      // cluster, same as the badge -- not nested inside a wrapper that
      // also holds the badge (that would reintroduce 43d44d0's overflow
      // bug for a combined icon+badge width floor). It is NOT a
      // descendant of the actions cluster -- that is true of the
      // CANONICAL (>=720px) copy unconditionally.
      expect(indicator.parentElement).toBe(titleMeta);
      expect(actionsDiv.contains(indicator)).toBe(false);
      const badge = screen.getByTestId("status-badge");
      expect(badge.parentElement).toBe(titleMeta);
      // Immediately before the badge -- no element between them.
      expect(indicator.nextElementSibling).toBe(badge);
      expect(Array.from(titleMeta.children).length).toBe(2);
      // Ticket c811d4a, DECIDED 2026-12-29 (`cf8d191`): below 720px the
      // icon and badge are back in the actions cluster too, under their
      // own `-narrow` testids -- jsdom evaluates no media query at all, so
      // both the canonical (>=720px) copies and these narrow ones are
      // always present in the test DOM, which is why this count includes
      // children a real browser would be hiding.
      //
      // 7 -- RE-DERIVED AGAIN for ticket c0e33b2 (2026-12-30), not carried
      // over from b42b56b's own re-derivation of it, and it lands on the same
      // number for a different reason. WITHDRAWN from the derivation that
      // stood here: "exactly ONE of tailor-resume/job-description". Since
      // c0e33b2 a row can render both (a posting, no `jobUrl`) or neither (no
      // posting, terminal), so the pair contributes 0, 1 or 2 and the count
      // has to name THIS fixture's shape.
      //
      // THIS FIXTURE is `hasPosting: true` (makeApplication's default) with an
      // explicit `jobUrl`, which is the search-sourced shape -- the one row of
      // the four that Nicole asked to stay clean. So:
      //
      //   apply-manually-button            PRESENT (backlog + an http jobUrl)
      //   apply-for-me-button              PRESENT (backlog, flag mocked on)
      //   not-interested-button            PRESENT (backlog is dismissible)
      //   tailor-resume-button             PRESENT (hasPosting)
      //   job-description-button           absent  (a posting AND a jobUrl --
      //                                             asserted below, not left
      //                                             implicit)
      //   actions-badge-break span         PRESENT (any button trips it)
      //   tailored-resume-indicator-narrow PRESENT (this test mocks the
      //                                             tailored-résumé fetch and
      //                                             awaits it -- the one child
      //                                             the previous test lacks)
      //   status-badge-narrow              PRESENT (unconditional)
      //
      // = 7, which is the previous test's first shape (6) plus the narrow
      // icon's own single-element wrapper.
      expect(actionsDiv.children.length).toBe(7);
      expect(screen.queryByTestId("job-description-button")).not.toBeInTheDocument();
      expect(screen.getByTestId("tailor-resume-button").parentElement).toBe(actionsDiv);
      const narrowIndicator = screen.getByTestId("tailored-resume-indicator-narrow");
      const narrowBadge = screen.getByTestId("status-badge-narrow");
      expect(narrowIndicator.parentElement).toBe(actionsDiv);
      expect(narrowBadge.parentElement).toBe(actionsDiv);
      expect(narrowIndicator.nextElementSibling).toBe(narrowBadge);
    });

    it("[>=720px] gives the title row a real justify-between split -- a shrinkable, flex-wrap text block and a fixed-width, shrink-0 meta cluster, visible only at min-[720px] -- which is what keeps the badge/icon from ever colliding with the title or overflowing the document, without needing a forced line break (ticket c811d4a)", () => {
      // The title row's own version of "don't let these two collide" is
      // structural, not a forced break: real-Chromium measurement (see
      // this ticket's own doc comment on `application-row-title` in the
      // component) showed the text block shrinks via its own
      // `flex-wrap`/`min-w-0` while the meta cluster's `shrink-0` holds
      // its width fixed, at 320/375/720/1280px, with her longest real
      // title, a synthetic worst-plausible title, and an unbreakable long
      // token -- never overlapping, never overflowing. jsdom cannot
      // re-run that measurement; what it CAN and does assert is the
      // class-level mechanism that measurement depends on, including the
      // `hidden`/`min-[720px]:flex` pair that makes this copy specific to
      // >=720px.
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const { actionsDiv } = headerDivs(screen.getByTestId("application-row"));
      // The actions cluster's first child is the first BUTTON -- nothing
      // ever precedes it, for any button count. Ticket c811d4a, DECIDED
      // 2026-12-29 (`cf8d191`): below 720px the break span and a narrow
      // badge copy ARE restored into this same cluster (see the dedicated
      // tests for that side), so -- unlike the unconditional one-row
      // design this replaces -- `actions-badge-break` is correctly
      // PRESENT here, not absent; F5 (adversarial review `c583131`): use
      // `getByTestId`, which throws if the canonical badge does not
      // exist, rather than `queryByTestId`, which would pass just as
      // happily if the badge were deleted outright.
      expect(actionsDiv.firstElementChild).toBe(screen.getByTestId("apply-manually-button"));
      expect(screen.getByTestId("actions-badge-break")).toBeInTheDocument();
      expect(screen.getByTestId("status-badge").parentElement).not.toBe(actionsDiv);

      const titleRow = screen.getByTestId("application-row-title");
      const titleText = screen.getByTestId("application-row-title-text");
      const titleMeta = screen.getByTestId("application-row-title-meta");
      expect(titleRow.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["justify-between", "items-start"]),
      );
      expect(Array.from(titleRow.children)).toEqual([titleText, titleMeta]);
      expect(titleText.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["flex-wrap", "min-w-0"]),
      );
      const titleMetaClasses = titleMeta.className.split(/\s+/);
      expect(titleMetaClasses).toEqual(expect.arrayContaining(["shrink-0"]));
      expect(titleMetaClasses).not.toContain("flex-wrap");
      // The responsive mechanism itself: invisible below 720px, a real
      // flex sibling at and above it.
      expect(titleMetaClasses).toContain("hidden");
      expect(titleMetaClasses).toContain("min-[720px]:flex");
    });

    it("[<720px] restores main's exact pre-ticket actions-cluster markup -- the forced break, then the icon, then the badge, each additionally carrying ONLY a min-[720px]:hidden class, with the title row holding just the two text spans (ticket c811d4a, DECIDED 2026-12-29, `cf8d191`)", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            id: "tr-1",
            applicationId: "1",
            resumeId: "resume-1",
            fileName: "acme-tailored.docx",
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            fileSize: 1234,
            createdAt: "2026-12-18T00:00:00.000Z",
            matchScore: null,
            approvedChanges: [],
          }),
        ),
      );
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const { actionsDiv } = headerDivs(screen.getByTestId("application-row"));
      await screen.findByTestId("tailored-resume-indicator-narrow");

      // The title row below 720px is EXACTLY main's: the two spans are
      // the title-text wrapper's only children (that wrapper itself adds
      // nothing visible below 720px -- the title ROW's own `justify-between
      // items-start` has no effect with only one participating child,
      // since the meta cluster is `hidden` there; see the test above).
      const titleText = screen.getByTestId("application-row-title-text");
      expect(Array.from(titleText.children).map((el) => el.tagName)).toEqual(["SPAN", "SPAN"]);

      // The actions cluster's own trailing elements, in main's exact
      // order, each with exactly ONE class added relative to main
      // (`min-[720px]:hidden`), proven by diffing the class list against
      // what main shipped:
      const breakSpan = screen.getByTestId("actions-badge-break");
      expect(breakSpan.className.split(/\s+/).sort()).toEqual(
        ["h-0", "basis-full", "min-[720px]:hidden"].sort(),
      );
      const narrowIcon = screen.getByTestId("tailored-resume-indicator-narrow");
      expect(narrowIcon.className.split(/\s+/).sort()).toEqual(
        ["flex", "min-[720px]:hidden"].sort(),
      );
      const narrowLink = screen.getByTestId("tailored-resume-download-link-narrow");
      // main's own link classes, byte-for-byte -- no `min-[720px]:` on
      // the link itself, only on its wrapper div above.
      expect(narrowLink.className).toBe(
        "inline-flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground",
      );
      const narrowBadge = screen.getByTestId("status-badge-narrow");
      expect(narrowBadge.className.split(/\s+/).sort()).toEqual(
        [
          "inline-flex",
          "items-center",
          "gap-1.5",
          "rounded-full",
          "px-2.5",
          "py-0.5",
          "text-xs",
          "font-semibold",
          "whitespace-nowrap",
          "bg-secondary",
          "text-secondary-foreground",
          "shrink-0",
          "min-[720px]:hidden",
        ].sort(),
      );
      // Order matches main: break, then icon, then badge, all flat
      // children of the same actions cluster, with the five buttons
      // ahead of them (unchanged from the >=720px test above).
      const trailing = Array.from(actionsDiv.children).slice(-3);
      expect(trailing).toEqual([breakSpan, narrowIcon, narrowBadge]);
    });

    it("keeps the canonical (>=720px) and narrow (<720px) tailored-résumé links in sync on everything but size and testid -- opus re-review, non-blocking weakening #2: nothing else pins these two copies together, so an edit to one is invisible to the suite", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            id: "tr-1",
            applicationId: "1",
            resumeId: "resume-1",
            fileName: "acme-tailored.docx",
            contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            fileSize: 1234,
            createdAt: "2026-12-18T00:00:00.000Z",
            matchScore: null,
            approvedChanges: [],
          }),
        ),
      );
      render(
        <ApplicationRow
          application={makeApplication({ id: "1", jobUrl: "https://example.com/job" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const canonicalLink = await screen.findByTestId("tailored-resume-download-link");
      const narrowLink = screen.getByTestId("tailored-resume-download-link-narrow");

      // Same destination and the same accessible/visible identity --
      // both are the "download tailored résumé" control, not two
      // independently-drifting controls.
      expect(narrowLink.getAttribute("href")).toBe(canonicalLink.getAttribute("href"));
      expect(narrowLink.getAttribute("title")).toBe(canonicalLink.getAttribute("title"));
      expect(narrowLink.querySelector(".sr-only")?.textContent).toBe(
        canonicalLink.querySelector(".sr-only")?.textContent,
      );
      expect(narrowLink.hasAttribute("download")).toBe(canonicalLink.hasAttribute("download"));

      // Same icon: both svgs carry the same `aria-hidden` and the same
      // two path shapes.
      const canonicalSvg = canonicalLink.querySelector("svg");
      const narrowSvg = narrowLink.querySelector("svg");
      expect(narrowSvg?.getAttribute("aria-hidden")).toBe(
        canonicalSvg?.getAttribute("aria-hidden"),
      );
      const pathData = (svg: SVGElement | null | undefined) =>
        Array.from(svg?.querySelectorAll("path") ?? []).map((p) => p.getAttribute("d"));
      expect(pathData(narrowSvg)).toEqual(pathData(canonicalSvg));

      // Same hover treatment. The two links' OWN classes differ only in
      // size (`h-6 w-6` canonical vs `h-7 w-7` narrow) -- every other
      // class, including the hover pair, matches exactly.
      const canonicalClasses = new Set(canonicalLink.className.split(/\s+/));
      const narrowClasses = new Set(narrowLink.className.split(/\s+/));
      for (const shared of [
        "inline-flex",
        "items-center",
        "justify-center",
        "rounded-full",
        "text-muted-foreground",
        "hover:bg-secondary",
        "hover:text-foreground",
      ]) {
        expect(canonicalClasses.has(shared)).toBe(true);
        expect(narrowClasses.has(shared)).toBe(true);
      }
      expect(canonicalClasses.has("h-6") && canonicalClasses.has("w-6")).toBe(true);
      expect(narrowClasses.has("h-7") && narrowClasses.has("w-7")).toBe(true);
    });

    it("gives every action button a 44px-tall touch target below the `sm` breakpoint, reverting to the original 36px (`h-9`) height at `sm` and up -- 1280px must render exactly as it did before this ticket", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      for (const testId of [
        "apply-manually-button",
        "apply-for-me-button",
        "not-interested-button",
      ]) {
        const classes = screen.getByTestId(testId).className.split(/\s+/);
        expect(classes).toContain("h-11");
        expect(classes).toContain("sm:h-9");
      }
    });

    it("keeps each button's full accessible name (text content) -- not icon-only -- regardless of viewport, since jsdom renders one DOM for every width", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("apply-manually-button")).toHaveAccessibleName("Open job page");
      expect(screen.getByTestId("apply-for-me-button")).toHaveAccessibleName("Apply with ApplyBot");
      expect(screen.getByTestId("not-interested-button")).toHaveAccessibleName("Not interested");
    });
  });

  describe("'Tailor resume' hidden on terminal statuses (ticket 0483591)", () => {
    // Nicole: "you dont need to offer tailor resume on things like 'not
    // interested' status." Tailoring is preparation for applying, so
    // offering it on an application she's already ruled out is an action
    // with no outcome. The PM's own stated default widened this from just
    // "not_interested" to the whole terminal class -- "rejected" and
    // "closed" are equally pointless to tailor towards, and cost nothing
    // to include today since neither has any real rows yet.
    it.each(["not_interested", "rejected", "closed"] as const)(
      "hides the button outright (not merely disabled) for status %s",
      (status) => {
        const application = makeApplication({
          id: "1",
          company: "Acme",
          role: "Engineer",
          currentStatus: status,
          jobUrl: "https://example.com/job",
        });
        render(
          <ApplicationRow
            application={application}
            applicationPreferencesConfigured={true}
            onMarkedNotInterested={() => {}}
            onStatusConflict={async () => {}}
          />,
        );
        // Hidden, not disabled -- a disabled button with no explanation is
        // the exact defect ticket 4c74773 is about, so this checks for
        // absence from the DOM entirely, not a `disabled` attribute.
        expect(screen.queryByTestId("tailor-resume-button")).not.toBeInTheDocument();
      },
    );

    it.each(["backlog", "needs_action", "applied", "heard_back", "interviewing", "offer"] as const)(
      "still offers the button for the non-terminal status %s",
      (status) => {
        const application = makeApplication({
          id: "1",
          company: "Acme",
          role: "Engineer",
          currentStatus: status,
          jobUrl: "https://example.com/job",
        });
        render(
          <ApplicationRow
            application={application}
            applicationPreferencesConfigured={true}
            onMarkedNotInterested={() => {}}
            onStatusConflict={async () => {}}
          />,
        );
        expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument();
      },
    );

    it("still offers the button when there is no status yet (null is not terminal)", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: null,
        jobUrl: "https://example.com/job",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument();
    });
  });

  describe("hasPosting capability / origin provenance (ticket 6b20ce5)", () => {
    // ed55128's "both wrong directions" rule, carried into the UI: `origin`
    // must never answer "can this be scored or tailored", and `hasPosting`
    // must never answer "where did this come from". These tests assert
    // both fields independently, against fixtures that deliberately put
    // them in the "surprising" combination each direction needs.

    it("never shows a pending 'Scoring...' bar for an application with no posting, even with checked-but-unscored resumes (the never-finishing-score defect)", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        hasPosting: false,
        resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
        bestMatchScore: null,
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.queryByTestId("resume-score-bar-pending")).not.toBeInTheDocument();
      expect(screen.queryByTestId("resume-score-bars")).not.toBeInTheDocument();
    });

    it("still shows the pending bar for an application that HAS a posting (a genuinely in-flight score, unaffected by this ticket)", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        hasPosting: true,
        resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
        bestMatchScore: null,
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
    });

    it("does not offer 'Tailor resume' on an application with no posting, even on a non-terminal status (the 409 dead-end)", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
        hasPosting: false,
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.queryByTestId("tailor-resume-button")).not.toBeInTheDocument();
    });

    it("still offers 'Tailor resume' on an application that HAS a posting (unaffected by this ticket)", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
        hasPosting: true,
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument();
    });

    it("derives both the missing score state and the hidden tailor button from hasPosting, NOT from origin -- a hand-typed ('app') row with no posting is unscoreable too", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
        origin: "app",
        hasPosting: false,
        resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.queryByTestId("resume-score-bar-pending")).not.toBeInTheDocument();
      expect(screen.queryByTestId("tailor-resume-button")).not.toBeInTheDocument();
      // And no provenance label either -- "app" is not "email".
      expect(screen.queryByTestId("application-provenance")).not.toBeInTheDocument();
    });

    it("derives scoreability from hasPosting, NOT from origin -- an imported ('email') row a later search upgraded IS scoreable and tailorable", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        jobUrl: "https://example.com/job",
        origin: "email",
        hasPosting: true,
        resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: 72 })],
        bestMatchScore: 72,
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("resume-score-bar-number")).toHaveTextContent("72%");
      expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument();
      // Still shows provenance -- `origin` never changes on an upgrade (ed55128).
      expect(screen.getByTestId("application-provenance")).toHaveTextContent("Added from email");
    });

    it("shows 'Added from email' provenance for an origin:'email' row", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        origin: "email",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("application-provenance")).toHaveTextContent("Added from email");
    });

    it("shows no provenance label for an origin:'app' row", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        origin: "app",
      });
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.queryByTestId("application-provenance")).not.toBeInTheDocument();
    });

    it("never says WHY scoring/tailoring are unavailable -- the provenance label is the only copy this ticket adds, and it never mentions posting/score/tailor", () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
        origin: "email",
        hasPosting: false,
        resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
      });
      const { container } = render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const text = container.textContent ?? "";
      expect(text).toContain("Added from email");
      expect(text.toLowerCase()).not.toContain("posting");
      expect(text.toLowerCase()).not.toContain("score");
    });
  });

  describe("'Not interested' button (ticket f1c6cc0)", () => {
    function makeDismissEvent(
      overrides: Partial<ApplicationStatusEventResponse> = {},
    ): ApplicationStatusEventResponse {
      return {
        id: "evt-1",
        status: "not_interested",
        detectedAt: "2026-01-02T00:00:00.000Z",
        source: "manual",
        rawNote: null,
        ...overrides,
      };
    }

    it("shows the button only on backlog/needs_action rows, not on any other status", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Backlog Co", role: "A", currentStatus: "backlog" }),
          makeApplication({
            id: "2",
            company: "Needs Co",
            role: "B",
            currentStatus: "needs_action",
          }),
          makeApplication({ id: "3", company: "Applied Co", role: "C", currentStatus: "applied" }),
          makeApplication({
            id: "4",
            company: "Rejected Co",
            role: "D",
            currentStatus: "rejected",
          }),
          makeApplication({ id: "5", company: "No Status Co", role: "E", currentStatus: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 5 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(5);
      });

      // Exactly the two eligible rows get the button -- not one short, not
      // leaking onto an ineligible row.
      expect(screen.getAllByTestId("not-interested-button")).toHaveLength(2);

      const rows = screen.getAllByTestId("application-row");
      const rowByCompany = (company: string) =>
        rows.find((row) => row.textContent?.includes(company));

      expect(
        within(rowByCompany("Backlog Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).toBeInTheDocument();
      expect(
        within(rowByCompany("Needs Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).toBeInTheDocument();
      expect(
        within(rowByCompany("Applied Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).not.toBeInTheDocument();
      expect(
        within(rowByCompany("Rejected Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).not.toBeInTheDocument();
      expect(
        within(rowByCompany("No Status Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).not.toBeInTheDocument();
    });

    it("calls POST /applications/:id/not-interested and updates the row's badge on success, hiding the button afterward", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "app-1",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/not-interested")) {
          return Promise.resolve(jsonResponse(makeDismissEvent()));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      // Ticket c811d4a (responsive, `cf8d191`): renders twice in jsdom (the
      // >=720px and <720px copies). One application row: pinned at
      // exactly 2, not merely "at least one" (opus re-review, non-blocking
      // weakening #1) -- see the dedicated responsive tests for the
      // two-copy mechanism itself.
      expect(screen.getAllByText("Backlog").length).toBe(2);

      // Before the dismiss: pills reflect one backlog application.
      expect(screen.getByTestId("status-filter-backlog")).toHaveTextContent("Backlog (1)");
      expect(screen.getByTestId("status-filter-not_interested")).toHaveTextContent(
        "Not interested (0)",
      );

      fireEvent.click(screen.getByTestId("not-interested-button"));

      await waitFor(() => {
        // One application row: pinned at exactly 2 copies (opus
        // re-review, non-blocking weakening #1), not merely "at least
        // one".
        expect(screen.getAllByText("Not interested").length).toBe(2);
      });
      // The row itself is unambiguously updated -- badge text changed, and
      // the button that triggered it is gone (no longer an eligible row).
      expect(screen.queryByText("Backlog")).not.toBeInTheDocument();
      expect(screen.queryByTestId("not-interested-button")).not.toBeInTheDocument();

      // After the dismiss: the pill counts actually moved, not just the
      // row's own badge.
      expect(screen.getByTestId("status-filter-backlog")).toHaveTextContent("Backlog (0)");
      expect(screen.getByTestId("status-filter-not_interested")).toHaveTextContent(
        "Not interested (1)",
      );

      // The actual request really went to the new endpoint, POST, for this
      // application's id -- not inferred purely from the UI outcome above.
      const dismissCall = fetchMock.mock.calls.find((call) => {
        const url = typeof call[0] === "string" ? call[0] : call[0].toString();
        return url.includes("/not-interested");
      });
      expect(dismissCall).toBeDefined();
      expect(String(dismissCall?.[0])).toContain("/applications/app-1/not-interested");
      expect((dismissCall?.[1] as RequestInit | undefined)?.method).toBe("POST");
    });

    it("shows an inline error and leaves the row unchanged (button still there) when the endpoint call fails", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "app-1",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };

      // handleNotInterested's "status changed elsewhere -- refreshing..."
      // message (what `not-interested-error` below asserts on) is only
      // shown for the DURATION of the 409's own dismiss-conflict refetch
      // (onStatusConflict) -- its `finally` clears the message the instant
      // that refetch settles (see DashboardPage.tsx). Resolving that
      // refetch immediately, as this test used to, makes whether a
      // `waitFor` poll actually observes the message before it's cleared
      // again a pure microtask-timing race rather than a guaranteed
      // outcome -- it was found to flip to failing (reliably, not flaky)
      // once another test earlier in this same file exercised a real
      // caught render error (ticket 60ddc47's own error-boundary test),
      // which is enough to perturb the DEV-mode scheduling this race
      // depended on. Holding this refetch open (same pattern as the
      // "refetch-vs-refetch ordering" tests above, e.g. `resolveRequestA`)
      // removes the race instead of just reshuffling it.
      let resolveRefetch: (() => void) | undefined;
      const refetchPromise = new Promise<Response>((resolve) => {
        resolveRefetch = () => resolve(jsonResponse(body));
      });
      let applicationsCallCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/not-interested")) {
            return Promise.resolve(
              jsonResponse({ error: "ineligible_status", message: "nope" }, 409),
            );
          }
          if (url.includes("/applications") && !url.includes("/tailored-resume")) {
            applicationsCallCount += 1;
            // Call 1: the page's initial load. Call 2: the dismiss-conflict
            // refetch triggered by the click below -- held open.
            if (applicationsCallCount === 1) {
              return Promise.resolve(jsonResponse(body));
            }
            return refetchPromise;
          }
          return Promise.resolve(jsonResponse(body));
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("not-interested-button"));

      await waitFor(() => {
        expect(screen.getByTestId("not-interested-error")).toBeInTheDocument();
      });
      // Must not silently look like it worked: still Backlog, button still
      // offered. Ticket c811d4a (responsive, `cf8d191`): renders twice in
      // jsdom (the >=720px and <720px copies). One application row:
      // pinned at exactly 2 (opus re-review, non-blocking weakening #1).
      expect(screen.getAllByText("Backlog").length).toBe(2);
      expect(screen.getByTestId("not-interested-button")).toBeInTheDocument();

      // Let the held-open refetch resolve so nothing is left in flight
      // once the test ends, and confirm the message really is transient
      // (clears once the refetch settles), not stuck.
      resolveRefetch?.();
      await waitFor(() => {
        expect(screen.queryByTestId("not-interested-error")).not.toBeInTheDocument();
      });
    });

    it("on a 409, refetches the application list instead of leaving a dead-end retry -- the button disappears once the refetch shows the app is no longer eligible", async () => {
      // Simulates the actual race the 409 means: by the time this click
      // landed, the application had already moved to "applied" elsewhere
      // (another tab, an email-derived update, ...). A plain retry of the
      // same POST would just 409 again forever; what should actually
      // happen is the list re-fetching and the row updating to match.
      let applicationsCallCount = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/not-interested")) {
          return Promise.resolve(
            jsonResponse({ error: "ineligible_status", message: "nope" }, 409),
          );
        }
        applicationsCallCount += 1;
        const currentStatus = applicationsCallCount === 1 ? "backlog" : "applied";
        const refetchedBody: ListApplicationsResponse = {
          applications: [
            makeApplication({ id: "app-1", company: "Acme", role: "Engineer", currentStatus }),
          ],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        return Promise.resolve(jsonResponse(refetchedBody));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("not-interested-button")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("not-interested-button"));

      // The refetch happened (a second GET /applications beyond the
      // initial page load) and the row now reflects the server's current
      // state: "Applied", no dismiss button -- no longer eligible, so
      // nothing left inviting a retry that could only ever 409 again.
      // Ticket c811d4a (responsive, `cf8d191`): renders twice in jsdom (the
      // >=720px and <720px copies). One application row: pinned at
      // exactly 2 (opus re-review, non-blocking weakening #1).
      await waitFor(() => {
        expect(screen.getAllByText("Applied").length).toBe(2);
      });
      expect(applicationsCallCount).toBeGreaterThanOrEqual(2);
      expect(screen.queryByTestId("not-interested-button")).not.toBeInTheDocument();
    });
  });

  describe("refetchApplications request-ordering guard (ticket 0d3604f)", () => {
    it("discards an older, out-of-order refetch response instead of letting it overwrite a newer one -- e.g. un-reverting a dismissal that happened in between", async () => {
      // Reproduces da2262c's opus review finding: two overlapping
      // refetchApplications() calls -- here, both triggered by a
      // "Not interested" 409 (ineligible_status) conflict refetch, the
      // same mechanism the periodic mid-run refetch would also race
      // against -- where the one issued FIRST (request A) resolves
      // SECOND, after a later request (request B) has already applied
      // fresher state. Without a sequence guard, A's stale response would
      // land last and overwrite B's newer state.
      const initialApplications: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "app-1",
            company: "Acme Co",
            role: "Engineer",
            currentStatus: "backlog",
          }),
          makeApplication({
            id: "app-2",
            company: "Globex Co",
            role: "Designer",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };

      // Request A's eventual response: STALE -- as if nothing happened
      // since the moment A was issued. If applied, this would wrongly
      // revert app-1 back to "Backlog" after B has already corrected it.
      let resolveRequestA: (() => void) | undefined;
      const requestAPromise = new Promise<Response>((resolve) => {
        resolveRequestA = () => resolve(jsonResponse(initialApplications));
      });

      // Request B's response: the fresh, correct state -- app-1 has since
      // moved to "not_interested" (e.g. picked up elsewhere, same as the
      // existing 409-conflict tests' "another tab, an email-derived
      // update" scenario), app-2 is still "backlog".
      const freshApplications: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "app-1",
            company: "Acme Co",
            role: "Engineer",
            currentStatus: "not_interested",
          }),
          makeApplication({
            id: "app-2",
            company: "Globex Co",
            role: "Designer",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };

      let applicationsCallCount = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/not-interested")) {
          return Promise.resolve(
            jsonResponse({ error: "ineligible_status", message: "nope" }, 409),
          );
        }
        if (url.includes("/applications") && !url.includes("/tailored-resume")) {
          applicationsCallCount += 1;
          // Call 1: the page's initial load.
          if (applicationsCallCount === 1) {
            return Promise.resolve(jsonResponse(initialApplications));
          }
          // Call 2: request A -- app-1's dismiss-conflict refetch, issued
          // first. Held open so its (stale) response can be made to
          // arrive LAST, after request B's.
          if (applicationsCallCount === 2) {
            return requestAPromise;
          }
          // Call 3: request B -- app-2's dismiss-conflict refetch, issued
          // second but resolves immediately (first).
          return Promise.resolve(jsonResponse(freshApplications));
        }
        return Promise.resolve(new Response(null, { status: 401 }));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const rowByCompany = (company: string) =>
        screen.getAllByTestId("application-row").find((row) => row.textContent?.includes(company));

      // Issue request A: click app-1's "Not interested" button.
      fireEvent.click(
        within(rowByCompany("Acme Co") as HTMLElement).getByTestId("not-interested-button"),
      );
      await waitFor(() => {
        expect(applicationsCallCount).toBe(2);
      });

      // Issue request B, while A is still unresolved: click app-2's
      // "Not interested" button.
      fireEvent.click(
        within(rowByCompany("Globex Co") as HTMLElement).getByTestId("not-interested-button"),
      );
      await waitFor(() => {
        expect(applicationsCallCount).toBe(3);
      });

      // B resolves first, applying the fresh state: app-1 now shows
      // "Not interested".
      await waitFor(() => {
        expect(
          within(rowByCompany("Acme Co") as HTMLElement).getByTestId("status-badge"),
        ).toHaveTextContent("Not interested");
      });
      expect(
        within(rowByCompany("Acme Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).not.toBeInTheDocument();

      // Now resolve A -- the OLDER request -- out of order, after B has
      // already landed.
      resolveRequestA?.();
      await waitFor(() => {
        expect(applicationsCallCount).toBe(3);
      });
      // Flush the resolved-but-stale response's own promise chain
      // (listApplications' fetch -> .json() -> refetchApplications'
      // sequence check) so a would-be regression has every chance to
      // apply before the assertion below runs.
      await act(async () => {
        await requestAPromise;
        await Promise.resolve();
        await Promise.resolve();
      });

      // The guard must have discarded request A's stale response: app-1
      // must still show "Not interested", NOT reverted back to "Backlog".
      expect(
        within(rowByCompany("Acme Co") as HTMLElement).getByTestId("status-badge"),
      ).toHaveTextContent("Not interested");
      expect(
        within(rowByCompany("Acme Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).not.toBeInTheDocument();
    });

    it("does not let a refetch that was already in flight BEFORE a different application's dismissal overwrite that dismissal once it resolves (opus re-review finding: the ticket's actual originally-reported scenario)", async () => {
      // This reproduces the reviewer's own repro of the ORIGINAL ticket
      // scenario, which the test above does not cover: that one races two
      // refetches against each other. Here, the second operation is NOT a
      // refetch at all -- it's a successful dismissal that updates
      // `applications` directly via `setApplications` inside
      // `handleMarkedNotInterested`, without ever calling
      // `refetchApplications`. A refetch issued BEFORE that dismissal (held
      // open here, as if a 409 conflict on a DIFFERENT application is still
      // pending) must still be treated as stale once it finally resolves,
      // even though no newer *refetch* was ever issued -- only a newer
      // local change.
      const initialApplications: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "app-1",
            company: "Acme Co",
            role: "Engineer",
            currentStatus: "backlog",
          }),
          makeApplication({
            id: "app-2",
            company: "Globex Co",
            role: "Designer",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };

      // The held-open refetch's eventual response: a snapshot taken before
      // app-2's dismissal happened, so both rows are still "backlog" --
      // exactly as stale, relative to app-2's dismissal, as request A was
      // relative to request B in the test above.
      let resolveHeldOpenRefetch: (() => void) | undefined;
      const heldOpenRefetchPromise = new Promise<Response>((resolve) => {
        resolveHeldOpenRefetch = () => resolve(jsonResponse(initialApplications));
      });

      let applicationsCallCount = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/applications/app-1/not-interested")) {
          // app-1's dismiss attempt 409s (ineligible_status), triggering
          // its own conflict refetch -- the request this test holds open.
          return Promise.resolve(
            jsonResponse({ error: "ineligible_status", message: "nope" }, 409),
          );
        }
        if (url.includes("/applications/app-2/not-interested")) {
          // app-2's dismiss attempt succeeds for real -- this is the
          // direct local-update path (handleMarkedNotInterested), which
          // never calls refetchApplications.
          return Promise.resolve(
            jsonResponse({
              id: "evt-app-2",
              status: "not_interested",
              detectedAt: "2026-01-02T00:00:00.000Z",
              source: "manual",
              rawNote: null,
            } satisfies ApplicationStatusEventResponse),
          );
        }
        if (url.includes("/applications") && !url.includes("/tailored-resume")) {
          applicationsCallCount += 1;
          // Call 1: the page's initial load.
          if (applicationsCallCount === 1) {
            return Promise.resolve(jsonResponse(initialApplications));
          }
          // Call 2: app-1's 409-conflict refetch. Held open so it resolves
          // only once this test explicitly lets it, AFTER app-2's direct
          // local dismissal has already landed.
          return heldOpenRefetchPromise;
        }
        return Promise.resolve(new Response(null, { status: 401 }));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const rowByCompany = (company: string) =>
        screen.getAllByTestId("application-row").find((row) => row.textContent?.includes(company));

      // Issue the held-open refetch: click app-1's "Not interested"
      // button, which 409s and kicks off its conflict refetch.
      fireEvent.click(
        within(rowByCompany("Acme Co") as HTMLElement).getByTestId("not-interested-button"),
      );
      await waitFor(() => {
        expect(applicationsCallCount).toBe(2);
      });

      // While that refetch is still unresolved, successfully dismiss the
      // OTHER application (app-2) via the direct local-update path.
      fireEvent.click(
        within(rowByCompany("Globex Co") as HTMLElement).getByTestId("not-interested-button"),
      );
      await waitFor(() => {
        expect(
          within(rowByCompany("Globex Co") as HTMLElement).getByTestId("status-badge"),
        ).toHaveTextContent("Not interested");
      });
      expect(
        within(rowByCompany("Globex Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).not.toBeInTheDocument();
      // Confirms this really did go through the direct-update path, not a
      // refetch: no additional GET /applications was issued for it.
      expect(applicationsCallCount).toBe(2);

      // NOW let the refetch that was already in flight BEFORE the
      // dismissal resolve, with its stale (both-still-backlog) data.
      resolveHeldOpenRefetch?.();
      await act(async () => {
        await heldOpenRefetchPromise;
        await Promise.resolve();
        await Promise.resolve();
      });

      // The stale refetch must have been discarded: app-2 must still show
      // "Not interested", NOT reverted back to "Backlog".
      expect(
        within(rowByCompany("Globex Co") as HTMLElement).getByTestId("status-badge"),
      ).toHaveTextContent("Not interested");
      expect(
        within(rowByCompany("Globex Co") as HTMLElement).queryByTestId("not-interested-button"),
      ).not.toBeInTheDocument();
    });
  });

  describe("initial load sequence guard (ticket 88b54a3)", () => {
    function statusResponse(overrides: Partial<SearchStatusResponse> = {}): SearchStatusResponse {
      return { running: false, lastRun: null, ...overrides };
    }

    it("does not let the slow initial load overwrite fresher data a same-tick completion refetch already applied (opus's 0d3604f-review repro: a newly found application silently disappearing until a manual reload)", async () => {
      // Reproduces the exact scenario from the ticket: the dashboard mounts
      // while a search run from elsewhere is already in progress. The
      // mount-time GET /search/status sees running:true and starts the
      // poll loop; the poll loop's very first (immediate, no-delay) tick
      // then sees running:false and fires the completion refetch
      // (da2262c), which resolves FAST with the post-run data (2
      // applications, including the one the run just found). The
      // component's own very first load (loadApplications), kicked off at
      // mount at the same time as the first GET /search/status, is held
      // open here so it resolves LAST, with the pre-run (stale, 1
      // application) snapshot it actually fetched -- without the guard,
      // applying that now-stale response would silently revert the
      // fresher, already-applied completion-refetch data.
      const staleInitialSnapshot: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "existing", company: "Existing Co", role: "Engineer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const freshSnapshot: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "existing", company: "Existing Co", role: "Engineer" }),
          makeApplication({ id: "new-1", company: "Brand New Co", role: "Found By Search" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      const completedRun: SearchRunSummaryResponse = {
        id: "run-1",
        triggeredBy: "scheduled",
        startedAt: "2026-12-07T10:00:00.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        newApplicationCount: 1,
        sources: {},
        error: null,
      };

      // Call 1 (mount-time loadSearchStatus): a run is already going.
      // Call 2 (poll loop's own immediate first tick): the run just
      // finished -- this is what fires the completion refetch.
      const statusSequence: SearchStatusResponse[] = [
        statusResponse({ running: true, lastRun: null }),
        statusResponse({ running: false, lastRun: completedRun }),
      ];
      let statusCallIndex = 0;

      let resolveInitialLoad: (() => void) | undefined;
      const initialLoadPromise = new Promise<Response>((resolve) => {
        resolveInitialLoad = () => resolve(jsonResponse(staleInitialSnapshot));
      });

      let applicationsCallCount = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/search/status")) {
          const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
          statusCallIndex += 1;
          return Promise.resolve(jsonResponse(next));
        }
        if (url.includes("/applications") && !url.includes("/tailored-resume")) {
          applicationsCallCount += 1;
          // Call 1: the component's very first load (loadApplications) --
          // held open so it resolves LAST, after the completion refetch
          // below.
          if (applicationsCallCount === 1) {
            return initialLoadPromise;
          }
          // Call 2: the completion refetch (da2262c), fired by the poll
          // loop's first tick -- resolves immediately, with the fresher
          // post-run data.
          return Promise.resolve(jsonResponse(freshSnapshot));
        }
        return Promise.resolve(new Response(null, { status: 401 }));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      // Let the completion refetch be issued (and, given it resolves
      // immediately while the initial load stays held open, fully applied)
      // before the stale initial load is allowed to resolve.
      await waitFor(() => {
        expect(applicationsCallCount).toBe(2);
      });

      // NOW let the slow initial load resolve, with its stale, pre-run
      // snapshot -- out of order, after the fresher completion-refetch
      // data already landed.
      resolveInitialLoad?.();

      // The page must not get stuck on "Loading your dashboard..." just
      // because the data-apply step is skipped.
      await waitFor(() => {
        expect(screen.queryByTestId("dashboard-greeting")).toBeInTheDocument();
      });

      // The guard must have discarded the stale initial load: the fresher,
      // post-run data (2 applications, including the newly found one)
      // must still be what's rendered, not reverted to the pre-run
      // 1-application snapshot.
      await waitFor(() => {
        expect(screen.getByText("Brand New Co")).toBeInTheDocument();
      });
      expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      expect(screen.getByText("Existing Co")).toBeInTheDocument();
    });

    it("applies the initial load normally when nothing else raced it -- the new guard must not suppress the common case", async () => {
      const applicationsResponse: ListApplicationsResponse = {
        applications: [makeApplication({ id: "1", company: "Acme Co", role: "Engineer" })],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse(statusResponse()));
          }
          if (url.includes("/applications") && !url.includes("/tailored-resume")) {
            return Promise.resolve(jsonResponse(applicationsResponse));
          }
          return Promise.resolve(new Response(null, { status: 401 }));
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByText("Acme Co")).toBeInTheDocument();
      });
      expect(screen.getAllByTestId("application-row")).toHaveLength(1);
    });

    it("still applies the initial load's own valid data once it resolves, even though a completion refetch was ISSUED and then FAILED while it was in flight -- a refetch that was merely issued, not actually applied, must not suppress it", async () => {
      // This is the mirror image of the first test above: there, a refetch
      // that actually SUCCEEDED (and was applied) correctly suppresses the
      // slower, now-stale initial load. Here, a refetch is issued during
      // that same window but FAILS (a non-OK response) -- since it was
      // never actually applied to `applications` state, it must NOT
      // suppress the initial load once ITS OWN (perfectly valid, not
      // stale) response finally comes back. This is exactly what
      // distinguishes the correct `lastAppliedSequenceRef`-based guard from
      // two incorrect-but-plausible implementations: (1) naively comparing
      // `refetchSequenceRef.current === issuedAtSequence` (that ref is
      // bumped the instant the refetch is ISSUED, regardless of outcome, so
      // this would wrongly see "something changed" and suppress the
      // initial load), and (2) writing `lastAppliedSequenceRef` before
      // checking `result.ok` in `refetchApplications` (that would wrongly
      // mark this failed refetch as "applied").
      const initialLoadSnapshot: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "existing", company: "Existing Co", role: "Engineer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const completedRun: SearchRunSummaryResponse = {
        id: "run-1",
        triggeredBy: "scheduled",
        startedAt: "2026-12-07T10:00:00.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        newApplicationCount: 0,
        sources: {},
        error: null,
      };

      // Call 1 (mount-time loadSearchStatus): a run is already going.
      // Call 2 (poll loop's own immediate first tick): the run just
      // finished -- this is what fires the completion refetch.
      const statusSequence: SearchStatusResponse[] = [
        statusResponse({ running: true, lastRun: null }),
        statusResponse({ running: false, lastRun: completedRun }),
      ];
      let statusCallIndex = 0;

      let resolveInitialLoad: (() => void) | undefined;
      const initialLoadPromise = new Promise<Response>((resolve) => {
        resolveInitialLoad = () => resolve(jsonResponse(initialLoadSnapshot));
      });

      let applicationsCallCount = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/search/status")) {
          const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
          statusCallIndex += 1;
          return Promise.resolve(jsonResponse(next));
        }
        if (url.includes("/applications") && !url.includes("/tailored-resume")) {
          applicationsCallCount += 1;
          // Call 1: the component's very first load (loadApplications) --
          // held open so it resolves LAST, after the completion refetch
          // below is issued and fails.
          if (applicationsCallCount === 1) {
            return initialLoadPromise;
          }
          // Call 2: the completion refetch (da2262c), fired by the poll
          // loop's first tick -- resolves immediately, but with a FAILURE
          // (not a fresher snapshot). It must never be applied to state,
          // and it must not suppress the initial load either.
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        return Promise.resolve(new Response(null, { status: 401 }));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      // Let the completion refetch be issued -- and resolve, as a failure
      // -- before the initial load (still held open) is allowed to
      // resolve.
      await waitFor(() => {
        expect(applicationsCallCount).toBe(2);
      });

      // NOW let the initial load resolve, with its own valid data.
      resolveInitialLoad?.();

      // The page must not get stuck on "Loading your dashboard...".
      await waitFor(() => {
        expect(screen.queryByTestId("dashboard-greeting")).toBeInTheDocument();
      });

      // The initial load's own valid data must have been applied normally
      // -- the failed refetch must not have suppressed it.
      await waitFor(() => {
        expect(screen.getByText("Existing Co")).toBeInTheDocument();
      });
      expect(screen.getAllByTestId("application-row")).toHaveLength(1);
    });
  });

  describe("'Apply with ApplyBot' button (ticket ae8519d, relabelled 143a3ec)", () => {
    // Same reasoning/shape as the application-preferences-nudge describe's
    // own helper above: GET /application-preferences's `configured` flag
    // is exactly the signal this button's enabled/disabled state depends
    // on, so every test here mocks it explicitly by URL rather than
    // relying on the single-response-for-everything fetch mock other
    // describe blocks in this file use.
    function mockFetchWithConfigured(
      body: ListApplicationsResponse,
      configured: boolean,
    ): ReturnType<typeof vi.fn> {
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured }));
        }
        // GET /applybot/jobs/queue (ticket b3235ef): DashboardPage's own
        // mount-time fetch for the calm queue display/isApplyBotBusy.
        // Answered explicitly, empty, rather than falling through to
        // `body` below -- a ListApplicationsResponse has neither
        // `queuedCount` nor `runningCount`, so it would just read as a
        // malformed body and leave `applyBotQueue` null either way, but
        // tests in THIS describe block are about the button, not the
        // queue display, so giving it a real, valid "nothing queued"
        // answer keeps that effect boring and out of their way.
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(jsonResponse({ queuedCount: 0, runningCount: 0 }));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    it("renders disabled when application preferences aren't configured", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, false);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).toBeInTheDocument();
      });
      expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
    });

    it("renders enabled once application preferences are configured", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, true);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });
    });

    it("labels the button 'Apply with ApplyBot' by default, and not the old 'Apply for me'", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, true);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(
          /^Apply with ApplyBot$/,
        );
      });
      expect(screen.queryByText("Apply for me")).not.toBeInTheDocument();
    });

    it("switches the same button's label to 'Add to ApplyBot queue' when isApplyBotBusy is true, and defaults to not-busy", async () => {
      const application = makeApplication({
        id: "1",
        company: "Acme",
        role: "Engineer",
        currentStatus: "backlog",
      });
      const { rerender } = render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(/^Apply with ApplyBot$/);

      rerender(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          isApplyBotBusy={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(
        /^Add to ApplyBot queue$/,
      );
    });

    it("clicking while enabled POSTs the real enqueue route and shows a calm confirmation, with no navigation and no change to the row's own status", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = mockFetchWithConfigured(body, true);
      fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(jsonResponse({ queuedCount: 0, runningCount: 0 }));
        }
        if (url.includes("/applybot-jobs")) {
          return Promise.resolve(jsonResponse({ status: "enqueued", jobId: "job-1" }, 201));
        }
        return Promise.resolve(jsonResponse(body));
      });

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });
      const pathBeforeClick = window.location.pathname;

      fireEvent.click(screen.getByTestId("apply-for-me-button"));

      await waitFor(() => {
        const enqueueCalls = fetchMock.mock.calls.filter((call) =>
          String(call[0]).includes("/applybot-jobs"),
        );
        expect(enqueueCalls).toHaveLength(1);
      });
      const [url, init] = fetchMock.mock.calls.find((call) =>
        String(call[0]).includes("/applybot-jobs"),
      ) as [string, RequestInit];
      expect(url).toBe("/api/applications/1/applybot-jobs");
      expect(init.method).toBe("POST");

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-toast")).toBeInTheDocument();
      });
      // Calm confirmation, not the old scaffolding's "coming soon" --
      // and not phrased as an alarm either.
      expect(screen.getByTestId("apply-for-me-toast")).toHaveTextContent(
        "Added to ApplyBot's queue.",
      );

      // No navigation triggered by the click.
      expect(window.location.pathname).toBe(pathBeforeClick);
      // The row's own status is untouched -- still "Backlog": this button
      // enqueues a job, it does not itself change the application. Ticket
      // c811d4a (responsive, `cf8d191`): renders twice in jsdom (the
      // >=720px and <720px copies). One application row: pinned at
      // exactly 2 (opus re-review, non-blocking weakening #1).
      expect(screen.getAllByText("Backlog").length).toBe(2);
      expect(screen.getByTestId("apply-for-me-button")).toBeInTheDocument();
    });

    it("a successful enqueue triggers an immediate re-check of the page's own queue status, not just a wait for the next poll", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = mockFetchWithConfigured(body, true);
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(jsonResponse({ queuedCount: 0, runningCount: 0 }));
        }
        if (url.includes("/applybot-jobs")) {
          return Promise.resolve(jsonResponse({ status: "enqueued", jobId: "job-1" }, 201));
        }
        return Promise.resolve(jsonResponse(body));
      });

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });
      const queueCallsBeforeClick = fetchMock.mock.calls.filter((call) =>
        String(call[0]).includes("/applybot/jobs/queue"),
      ).length;

      fireEvent.click(screen.getByTestId("apply-for-me-button"));

      await waitFor(() => {
        const queueCallsAfterClick = fetchMock.mock.calls.filter((call) =>
          String(call[0]).includes("/applybot/jobs/queue"),
        ).length;
        expect(queueCallsAfterClick).toBeGreaterThan(queueCallsBeforeClick);
      });
    });

    it("409 needs_human shows a message pointing at 'Needs your input', not a generic failure", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = mockFetchWithConfigured(body, true);
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(jsonResponse({ queuedCount: 0, runningCount: 0 }));
        }
        if (url.includes("/applybot-jobs")) {
          return Promise.resolve(
            jsonResponse({ error: "needs_human", message: "stuck", jobId: "job-1" }, 409),
          );
        }
        return Promise.resolve(jsonResponse(body));
      });

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });

      fireEvent.click(screen.getByTestId("apply-for-me-button"));

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-toast")).toBeInTheDocument();
      });
      expect(screen.getByTestId("apply-for-me-toast")).toHaveTextContent(/needs your input/i);
    });

    it("409 needs_human_unknown_submit (past the submit boundary) renders the HONEST copy on screen -- not the pre-submit sentence, and not silently (review re-check, b3235ef)", async () => {
      // THE DEFECT THIS PINS: a first review round gave this case a
      // distinct, honest MESSAGE at the HTTP layer (verified by an
      // apps/api test asserting `body.message`), but both needs_human
      // cases still shared the SAME `error` code -- so
      // enqueueApplyBotJob's result had no field this handler could
      // branch on to tell them apart, and handleApplyWithApplyBot
      // substituted its OWN hardcoded "Needs your input" sentence
      // regardless of which case the server actually reported. The
      // assertion that would have caught it lived one layer below the
      // defect (on the parsed `message` string, never on the DOM) --
      // this test asserts the RENDERED text instead, using the real
      // response body verbatim (the exact code and message
      // apps/api/src/applications/routes.ts now sends for this case),
      // the same way the reviewer that found the original gap did.
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = mockFetchWithConfigured(body, true);
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(jsonResponse({ queuedCount: 0, runningCount: 0 }));
        }
        if (url.includes("/applybot-jobs")) {
          return Promise.resolve(
            jsonResponse(
              {
                error: "needs_human_unknown_submit",
                message:
                  "A previous ApplyBot attempt for this application may or may not have gone through, and ApplyBot can't tell -- this application can't be queued again until that's resolved, which isn't possible from the dashboard yet.",
                jobId: "job-1",
              },
              409,
            ),
          );
        }
        return Promise.resolve(jsonResponse(body));
      });

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });

      fireEvent.click(screen.getByTestId("apply-for-me-button"));

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-toast")).toBeInTheDocument();
      });
      // The one thing the original bug got wrong, checked on the ACTUAL
      // rendered DOM text, not on a parsed result object: this must NOT
      // be the pre-submit sentence, which names a section that provably
      // does not contain this job.
      expect(screen.getByTestId("apply-for-me-toast")).not.toHaveTextContent(/needs your input/i);
      // And it must be the real, honest copy -- not a generic failure
      // either (that would also fail to say "needs your input", but for
      // the wrong reason).
      expect(screen.getByTestId("apply-for-me-toast")).toHaveTextContent(
        /isn't sure whether a previous attempt/i,
      );
    });

    it("a network/server failure shows a plain retry message, not a false success", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = mockFetchWithConfigured(body, true);
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(jsonResponse({ queuedCount: 0, runningCount: 0 }));
        }
        if (url.includes("/applybot-jobs")) {
          return Promise.resolve(
            jsonResponse({ error: "application_not_found", message: "gone" }, 404),
          );
        }
        return Promise.resolve(jsonResponse(body));
      });

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });

      fireEvent.click(screen.getByTestId("apply-for-me-button"));

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-toast")).toBeInTheDocument();
      });
      expect(screen.getByTestId("apply-for-me-toast")).not.toHaveTextContent(/added/i);
      expect(screen.getByTestId("apply-for-me-toast")).toHaveTextContent(/try again/i);
    });

    it("disables the button for the duration of the request, re-enabling once it settles", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = mockFetchWithConfigured(body, true);
      let resolveEnqueue: ((response: Response) => void) | undefined;
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(jsonResponse({ queuedCount: 0, runningCount: 0 }));
        }
        if (url.includes("/applybot-jobs")) {
          return new Promise<Response>((resolve) => {
            resolveEnqueue = resolve;
          });
        }
        return Promise.resolve(jsonResponse(body));
      });

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });

      fireEvent.click(screen.getByTestId("apply-for-me-button"));

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
      });

      resolveEnqueue?.(jsonResponse({ status: "enqueued", jobId: "job-1" }, 201));

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });
    });

    it("clicking while disabled does nothing -- the toast never appears (standard disabled-button behavior)", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, false);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
      });

      fireEvent.click(screen.getByTestId("apply-for-me-button"));
      await act(async () => {});
      expect(screen.queryByTestId("apply-for-me-toast")).not.toBeInTheDocument();
    });

    it("shows on backlog/needs_action rows only, mirroring where 'Not interested' already shows (not on an applied row)", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Backlog Co", role: "A", currentStatus: "backlog" }),
          makeApplication({ id: "2", company: "Applied Co", role: "B", currentStatus: "applied" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      mockFetchWithConfigured(body, true);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const rows = screen.getAllByTestId("application-row");
      const rowByCompany = (company: string) =>
        rows.find((row) => row.textContent?.includes(company));

      expect(
        within(rowByCompany("Backlog Co") as HTMLElement).queryByTestId("apply-for-me-button"),
      ).toBeInTheDocument();
      expect(
        within(rowByCompany("Applied Co") as HTMLElement).queryByTestId("apply-for-me-button"),
      ).not.toBeInTheDocument();
    });

    it("shows on a needs_action row too -- the other member of APPLY_FOR_ME_STATUSES, not just backlog", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Needs Action Co",
            role: "A",
            currentStatus: "needs_action",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      mockFetchWithConfigured(body, true);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });

      expect(screen.getByTestId("apply-for-me-button")).toBeInTheDocument();
    });

    it("stays disabled when GET /application-preferences fails (500) -- the null/loading-state case must never render as enabled", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({ error: "internal_error", message: "Something went wrong." }, 500),
          );
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).toBeInTheDocument();
      });
      // Flush the independent GET /application-preferences effect so its
      // failure has definitely been applied before asserting.
      await act(async () => {});
      expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
    });

    it("stays disabled while GET /application-preferences never resolves -- the still-in-flight case must never render as enabled", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return new Promise<Response>(() => {
            // Deliberately never resolves.
          });
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).toBeInTheDocument();
      });
      await act(async () => {});
      expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
    });

    it("auto-clears the 'coming soon' toast after its timeout, and clears the row's pending toast timer on unmount", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const body: ListApplicationsResponse = {
          applications: [
            makeApplication({
              id: "1",
              company: "Acme",
              role: "Engineer",
              currentStatus: "backlog",
            }),
          ],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        mockFetchWithConfigured(body, true);

        const { unmount } = render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
        });

        fireEvent.click(screen.getByTestId("apply-for-me-button"));

        await waitFor(() => {
          expect(screen.getByTestId("apply-for-me-toast")).toBeInTheDocument();
        });

        // The toast is self-dismissing -- it must not sit on screen forever.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4000);
        });
        expect(screen.queryByTestId("apply-for-me-toast")).not.toBeInTheDocument();

        // Click again so a toast timer is pending, then unmount. The row's
        // cleanup effect must clearTimeout that pending timer, so unmounting
        // removes exactly one fake timer. (React 18 no longer warns about
        // late state updates, so a console-error check cannot detect a
        // missing clearTimeout.) Compare counts rather than expecting 0,
        // since unrelated fake timers may still be pending in this render.
        fireEvent.click(screen.getByTestId("apply-for-me-button"));
        await waitFor(() => {
          expect(screen.getByTestId("apply-for-me-toast")).toBeInTheDocument();
        });
        const timersBeforeUnmount = vi.getTimerCount();

        unmount();

        expect(vi.getTimerCount()).toBe(timersBeforeUnmount - 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("fetches GET /application-preferences exactly once even with multiple application rows rendered (no per-row fetch)", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "A", currentStatus: "backlog" }),
          makeApplication({ id: "2", company: "Beta", role: "B", currentStatus: "needs_action" }),
          makeApplication({ id: "3", company: "Gamma", role: "C", currentStatus: "backlog" }),
        ],
        pagination: { limit: 20, offset: 0, total: 3 },
      };
      const fetchMock = mockFetchWithConfigured(body, true);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(3);
      });
      await waitFor(() => {
        for (const button of screen.getAllByTestId("apply-for-me-button")) {
          expect(button).not.toBeDisabled();
        }
      });

      // Matched on the exact URL, not a substring: ticket df4a5db added a
      // SEPARATE GET /application-preferences/nudge-dismissed fetch (its
      // own effect, unrelated to this button), which also contains the
      // substring "/application-preferences" and would otherwise be
      // miscounted here as a second call to the endpoint this test is
      // actually about.
      const preferencesCalls = fetchMock.mock.calls.filter(
        (call) => String(call[0]) === "/api/application-preferences",
      );
      expect(preferencesCalls).toHaveLength(1);
    });
  });

  describe("ApplyBot queue display and busy wiring (ticket b3235ef, child #7)", () => {
    function mockFetchWithQueue(
      body: ListApplicationsResponse,
      queueResponses: readonly {
        queuedCount: number;
        runningCount: number;
        // Ticket c7b29e1: optional, defaults to `[]` -- every existing
        // caller of this helper predates `applicationIds` and is testing
        // the GLOBAL busy wiring, not any particular row's own state.
        applicationIds?: string[];
      }[],
    ): ReturnType<typeof vi.fn> {
      let call = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          const response = queueResponses[Math.min(call, queueResponses.length - 1)];
          call += 1;
          return Promise.resolve(jsonResponse({ applicationIds: [], ...response }));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    /*
      Ticket 78a59aa note on this describe's expected strings. The queue
      line gained a THIRD element, "N waiting on you", because a
      `needs_human` job is counted as neither queued nor running and the
      line therefore read "empty" while a card for that job sat on screen.
      Every assertion below reads ", 0 waiting on you." for the same
      reason: `mockFetchWithQueue` does not script GET
      /applybot/jobs/needs-input at all, so that read falls through to the
      applications body, has no `jobs` array, and is decoded as a FAILURE
      -- which ApplyBotNeedsInputSection folds into "nothing paused" and
      so reports as 0. That is the documented failure posture (see
      LoadState and `onPausedCountChange`), not an accident of this
      helper: a failed read renders no cards, so it must also count no
      cards, or the line and the cards would disagree again on the one
      path where comparing them is hardest. The running/queued numbers
      these tests are actually about are unchanged.
    */

    const oneApplicationBody: ListApplicationsResponse = {
      applications: [
        makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
      ],
      pagination: { limit: 20, offset: 0, total: 1 },
    };

    it("renders nothing until the queue status has loaded", async () => {
      // Never resolves -- the display must not render a wrong guess while
      // still in flight, same "null is not a real answer" posture as every
      // other tri-state value on this page.
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(jsonResponse(oneApplicationBody));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      await act(async () => {});
      expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
    });

    it("hides the whole panel -- container, border and text -- once loaded, when nothing is queued or running and nothing is waiting (ticket 774e67a)", async () => {
      // Ticket 774e67a superseded the old "ApplyBot queue is empty." text:
      // Nicole asked for the whole red panel to disappear rather than say
      // so, for anyone not using ApplyBot. Asserted by absence, not by
      // empty text.
      mockFetchWithQueue(oneApplicationBody, [{ queuedCount: 0, runningCount: 0 }]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      await act(async () => {});

      expect(screen.queryByTestId("applybot-queue")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
      // Hidden must not read as "busy" either: the row's button stays on
      // the idle label.
      expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(/^Apply with ApplyBot$/);
    });

    /*
      Ticket 774e67a acceptance criteria: "each of the three counts
      non-zero on its own -> the panel renders with today's text. Three
      separate tests -- a gate written against the wrong count passes two
      of them." These three isolate RUNNING, QUEUED and WAITING ON YOU in
      turn, each with the other two held at zero, so a hide condition that
      checks the wrong count (or only two of the three) fails exactly one
      of them rather than surviving all three.
    */
    it("RUNNING alone is non-zero: the panel renders with today's text (ticket 774e67a acceptance)", async () => {
      mockFetchWithQueue(oneApplicationBody, [{ queuedCount: 0, runningCount: 1 }]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 1 running, 0 queued, 0 waiting on you.",
        );
      });
      expect(screen.getByTestId("applybot-queue")).toBeInTheDocument();
    });

    it("QUEUED alone is non-zero: the panel renders with today's text (ticket 774e67a acceptance)", async () => {
      mockFetchWithQueue(oneApplicationBody, [{ queuedCount: 1, runningCount: 0 }]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
        );
      });
      expect(screen.getByTestId("applybot-queue")).toBeInTheDocument();
    });

    it("WAITING ON YOU alone is non-zero: the panel renders with today's text, not hidden despite an empty queue (ticket 774e67a acceptance)", async () => {
      // queuedCount/runningCount both zero -- only a paused job (reported
      // through GET /applybot/jobs/needs-input, per b3235ef/78a59aa) makes
      // the total non-zero here. This is the exact case the ticket calls
      // out by name: hiding on `running + queued === 0` alone would hide
      // the panel while a job is waiting on her input.
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(
            jsonResponse({ queuedCount: 0, runningCount: 0, applicationIds: [] }),
          );
        }
        if (url.includes("/applybot/jobs/needs-input")) {
          return Promise.resolve(
            jsonResponse({
              jobs: [
                {
                  jobId: "job-774e67a",
                  applicationId: "1",
                  summary: "ApplyBot needs one answer before it can fill this application in.",
                  pausedAt: "2026-12-31T00:00:00.000Z",
                  questions: [
                    {
                      id: "q-1",
                      ordinal: 1,
                      questionText: "How many years of Kubernetes experience do you have?",
                      controlKind: "text",
                      options: null,
                      structural: false,
                      answer: null,
                      answeredAt: null,
                    },
                  ],
                  plan: null,
                },
              ],
            }),
          );
        }
        return Promise.resolve(jsonResponse(oneApplicationBody));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 0 running, 0 queued, 1 waiting on you.",
        );
      });
      expect(screen.getByTestId("applybot-queue")).toBeInTheDocument();
    });

    it("shows queued and running counts, and flips EVERY row's button to the busy label -- the global half of the asymmetry", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "backlog" }),
          makeApplication({
            id: "2",
            company: "Globex",
            role: "Designer",
            currentStatus: "needs_action",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      mockFetchWithQueue(body, [{ queuedCount: 2, runningCount: 1 }]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 1 running, 2 queued, 0 waiting on you.",
        );
      });
      // Neither row's OWN application has anything to do with this queue
      // in this test (no per-application state was ever set up) -- both
      // buttons still read busy, because the rule is global.
      for (const button of screen.getAllByTestId("apply-for-me-button")) {
        expect(button).toHaveTextContent(/^Add to ApplyBot queue$/);
      }
    });

    it("disables and relabels ONLY the row whose own application is in applicationIds, leaving a different row on the global busy label (ticket c7b29e1)", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "queued-app",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
          }),
          makeApplication({
            id: "other-app",
            company: "Globex",
            role: "Designer",
            currentStatus: "backlog",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      mockFetchWithQueue(body, [
        { queuedCount: 1, runningCount: 0, applicationIds: ["queued-app"] },
      ]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
        );
      });

      const queuedRow = screen.getByText("Acme").closest('[data-testid="application-row"]');
      const otherRow = screen.getByText("Globex").closest('[data-testid="application-row"]');
      if (!queuedRow || !otherRow) throw new Error("expected both rows to render");

      const queuedButton = within(queuedRow as HTMLElement).getByTestId("apply-for-me-button");
      // Ticket 3aa8f47 replaced this label's wording ("Added to ApplyBot
      // queue.") with the reason the button is disabled. The queue
      // endpoint is now the FASTER of two sources rather than the only one
      // -- it still cannot say more than "queued or running" -- and
      // "Already queued" is true for a row queued an hour ago as well as
      // one queued a second ago, which the old past-tense sentence was
      // not: Nicole's report was about rows queued long before the page
      // loaded. See applyBotRowBlockedReason on DashboardPage.
      expect(queuedButton).toHaveTextContent("Already queued");
      expect(queuedButton).toBeDisabled();

      // The courtesy label is per-application; the OTHER row still reads
      // the global busy label (b3235ef's own rule), not disabled, and NOT
      // the already-queued sentence -- it was never queued.
      const otherButton = within(otherRow as HTMLElement).getByTestId("apply-for-me-button");
      expect(otherButton).toHaveTextContent(/^Add to ApplyBot queue$/);
      expect(otherButton).not.toBeDisabled();
    });

    it("QUEUED ALONE (nothing running yet) also counts as busy -- not just runningCount > 0", async () => {
      // Review fix (b3235ef, FIX 3): the test above has BOTH counts
      // non-zero, so a mutant that changes isApplyBotBusy's definition to
      // `runningCount > 0` (dropping the `queuedCount` half) survives it
      // unnoticed -- runningCount alone is already positive there. This
      // fixture has queuedCount: 1, runningCount: 0, which is exactly the
      // case that definition gets wrong: a user who already has something
      // waiting its turn is "busy" by Nicole's own rule even before the
      // worker claims it (see isApplyBotBusy's own comment on
      // DashboardPage for why "queued OR running" is the deliberate
      // choice, not just "running").
      mockFetchWithQueue(oneApplicationBody, [{ queuedCount: 1, runningCount: 0 }]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
        );
      });
      expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(
        /^Add to ApplyBot queue$/,
      );
    });

    it("polls while non-empty and stops the instant a fetch comes back empty", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fetchMock = mockFetchWithQueue(oneApplicationBody, [
          { queuedCount: 1, runningCount: 0 },
          { queuedCount: 0, runningCount: 0 },
        ]);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
          );
        });
        const queueCalls = () =>
          fetchMock.mock.calls.filter((call) => String(call[0]).includes("/applybot/jobs/queue"))
            .length;
        expect(queueCalls()).toBe(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
        });
        // Ticket 774e67a: a drain to zero now hides the panel entirely
        // rather than switching its text to "ApplyBot queue is empty."
        await waitFor(() => {
          expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
        });
        expect(queueCalls()).toBe(2);

        // Must NOT schedule a third poll now that it has read empty --
        // the acceptance criterion's own "stops when empty," checked by
        // waiting well past another interval and confirming nothing fired.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS * 3);
        });
        expect(queueCalls()).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    /*
      Ticket 774e67a: "per ad215d8, a failed read leaves the poll dead
      holding stale counts -- decide whether a failed read hides or
      holds, and say why." `refreshApplyBotQueue`'s own `!result.ok`
      branch (DashboardPage.tsx, above the render block this ticket
      touches) already answers this, unchanged by this ticket: on a
      failure it returns without calling `setApplyBotQueue`, so whatever
      was last known -- including a real, non-zero reading -- stays on
      screen. HOLD, not hide: a transient 500 is not evidence the queue
      actually drained, and hiding on it would make a hiccup look
      indistinguishable from the bot genuinely finishing. This test pins
      that the queue display on DashboardPage inherits that behaviour,
      not just the api-layer function (api.test.ts already covers the
      `ok: false` shapes on their own).
    */
    it("a failed poll HOLDS the last known non-zero counts rather than hiding the panel (ad215d8, ticket 774e67a)", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let call = 0;
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/application-preferences")) {
            return Promise.resolve(jsonResponse({ configured: true }));
          }
          if (url.includes("/applybot/jobs/queue")) {
            call += 1;
            // First read: one job queued, so the poll schedules a second
            // tick. Second read: a server error.
            if (call === 1) {
              return Promise.resolve(
                jsonResponse({ queuedCount: 1, runningCount: 0, applicationIds: [] }),
              );
            }
            return Promise.resolve(jsonResponse({ error: "boom" }, 500));
          }
          return Promise.resolve(jsonResponse(oneApplicationBody));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
          );
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
        });

        // The failed read must not blank the panel, hide it, or switch it
        // to "empty" -- it holds the last real counts.
        expect(screen.getByTestId("applybot-queue")).toBeInTheDocument();
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears its pending poll timer on unmount -- does not keep polling after the page is gone", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        mockFetchWithQueue(oneApplicationBody, [{ queuedCount: 1, runningCount: 0 }]);

        const { unmount } = render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
          );
        });
        const timersBeforeUnmount = vi.getTimerCount();
        expect(timersBeforeUnmount).toBeGreaterThan(0);

        unmount();

        expect(vi.getTimerCount()).toBeLessThan(timersBeforeUnmount);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the display's own JSX guard hides it when the flag flips off mid-session -- not just the effect that feeds it (review FIX 4)", async () => {
      // Review (b3235ef, FIX 4, optional): removing `APPLYBOT_UI_ENABLED
      // &&` from the queue display's JSX survived every other test here,
      // because the mount effect ALSO checks the flag and never
      // populates `applyBotQueue` while it's off -- so with the flag off
      // from the start, the effect guard alone already keeps the display
      // from ever appearing. That's real defence in depth, but it means
      // nothing here was pinning the JSX guard SPECIFICALLY. This test
      // flips the flag off AFTER `applyBotQueue` is already populated
      // (the mount effect runs once and never re-runs on a flag change,
      // so that state does not clear itself) -- the only thing that can
      // still hide the display at that point is the JSX guard itself.
      mockFetchWithQueue(oneApplicationBody, [{ queuedCount: 1, runningCount: 0 }]);

      const { rerender } = render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
        );
      });

      featureFlags.applybotUiEnabled = false;
      rerender(<DashboardPage />);

      expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
    });

    /**
     * SUPERSEDES c7b29e1's "sits after the application list" assertion
     * (ticket 78a59aa). That placement is why Nicole could not find the
     * queue at all: below the whole application list, it was several
     * screens down on any real dashboard. Her c7b29e1 words were "I want
     * it right aligned, like, with the rest of the stuff, like, with the
     * search. You can put it under the search results, the apply bot
     * queue, or whatever" -- the alignment is the firm half and the "or
     * whatever" marks the rest permissive, so `text-right` is kept and
     * only the position moves.
     */
    it("is right-aligned, bordered, and sits ABOVE the application list -- findable without scrolling (ticket 78a59aa, superseding c7b29e1's placement)", async () => {
      mockFetchWithQueue(oneApplicationBody, [{ queuedCount: 1, runningCount: 0 }]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toBeInTheDocument();
      });
      const queueStatus = screen.getByTestId("applybot-queue-status");
      expect(queueStatus.className.split(/\s+/)).toContain("text-right");

      // A BOUNDARY, not a bare paragraph. The old line had nothing to
      // recognise as "the queue display" even once you reached it.
      const panelClasses = screen.getByTestId("applybot-queue").className.split(/\s+/);
      expect(panelClasses).toContain("border");
      expect(panelClasses).toContain("rounded-lg");

      // Above the application list in document order -- the fix for
      // findability. Pinned as a position, not a pixel count, because
      // that is the property that was wrong.
      const applicationList = screen.getByTestId("application-list");
      expect(
        queueStatus.compareDocumentPosition(applicationList) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // And immediately above "Needs your input" when that is on screen
      // too -- the two surfaces that used to contradict each other now sit
      // together. (Nothing is paused in this test, so only the ordering
      // against the list is checked here; the paired case is pinned in
      // the paused-job describe below.)
    });
  });

  /**
   * TICKET 3aa8f47: a row ApplyBot already has does not offer to apply.
   *
   * Nicole, dogfooding with three jobs queued: "the other 3 are still
   * allowing me to apply with apply bot... those should be disabled
   * whenever any of them are involved in the apply bot." The press answered
   * 409 and looked like nothing happening.
   *
   * These read the state off `application.activeApplyBotJob` -- the field
   * GET /applications now carries -- with the QUEUE endpoint reporting an
   * empty queue throughout, deliberately: the queue endpoint can only ever
   * report `queued`/`running`, so leaving it empty here is what proves the
   * row's own field is doing the work rather than c7b29e1's older,
   * narrower source.
   *
   * GET /applybot/jobs/needs-input is scripted to an empty list in every
   * case, including the paused ones. The cards that section renders are
   * explicitly out of this ticket's scope; what is being pinned is the ROW.
   */
  describe("the row stops offering ApplyBot once ApplyBot has it (ticket 3aa8f47)", () => {
    type ActiveJob = NonNullable<ApplicationResponse["activeApplyBotJob"]>;

    function mockFetchForRows(
      applications: readonly ApplicationResponse[],
    ): ReturnType<typeof vi.fn> {
      const body: ListApplicationsResponse = {
        applications: [...applications],
        pagination: { limit: 20, offset: 0, total: applications.length },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(
            jsonResponse({ queuedCount: 0, runningCount: 0, applicationIds: [] }),
          );
        }
        if (url.includes("/applybot/jobs/needs-input")) {
          return Promise.resolve(jsonResponse({ jobs: [] }));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    function rowWithJob(activeApplyBotJob: ActiveJob | null): ApplicationResponse {
      return makeApplication({
        id: "held-app",
        company: "Held Co",
        role: "Engineer",
        // backlog, so the button is RENDERED at all -- `showApplyForMe` is
        // still gated on the application's status, which this ticket does
        // not change.
        currentStatus: "backlog",
        activeApplyBotJob,
      });
    }

    async function renderAndReadButton(activeApplyBotJob: ActiveJob | null): Promise<HTMLElement> {
      mockFetchForRows([rowWithJob(activeApplyBotJob)]);
      render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      // The queue read resolves asynchronously and feeds the same button;
      // flush it so no assertion below races a pending first read. This
      // describe's `mockFetchForRows` always answers the queue 0/0 with
      // nothing paused (ticket 774e67a note above this describe), so the
      // queue panel itself never renders here -- there is no testid left
      // to wait on for that settle, only the flush.
      await act(async () => {});
      return screen.getByTestId("apply-for-me-button");
    }

    it("QUEUED: disabled, and says it is already queued", async () => {
      const button = await renderAndReadButton({ status: "queued", pastSubmitBoundary: false });

      expect(button).toBeDisabled();
      expect(button).toHaveTextContent("Already queued");
      // Not the idle offer, which is the thing Nicole was being shown.
      expect(button).not.toHaveTextContent("Apply with ApplyBot");
    });

    it("RUNNING: disabled, and says ApplyBot is working on it", async () => {
      const button = await renderAndReadButton({ status: "running", pastSubmitBoundary: false });

      expect(button).toBeDisabled();
      expect(button).toHaveTextContent("ApplyBot is working on this");
      expect(button).not.toHaveTextContent("Apply with ApplyBot");
    });

    it("RUNNING mid-submission still reads as working on it: the boundary flag is not consulted for a running job", async () => {
      // `pastSubmitBoundary` is about PHASE, and a `running` job past
      // beginApplyJobSubmit really does carry `true` -- measured on the wire
      // and pinned in apps/api/test/applications.test.ts, after this
      // ticket's third review found both of the field's doc comments
      // claiming it could not happen. The copy is unaffected because the
      // switch answers on `running` before it ever reads the flag, and this
      // is what keeps that true: a reader that branched on the flag first
      // would say "stopped on this one" about a job that is mid-submit and
      // going fine.
      const button = await renderAndReadButton({ status: "running", pastSubmitBoundary: true });

      expect(button).toBeDisabled();
      expect(button).toHaveTextContent("ApplyBot is working on this");
      expect(button).not.toHaveTextContent("stopped");
    });

    it("NEEDS_HUMAN pre-submit: disabled, and points at the input it is waiting for", async () => {
      const button = await renderAndReadButton({
        status: "needs_human",
        pastSubmitBoundary: false,
      });

      expect(button).toBeDisabled();
      expect(button).toHaveTextContent("ApplyBot needs your input");
      expect(button).not.toHaveTextContent("Apply with ApplyBot");
    });

    it("NEEDS_HUMAN past the submit boundary: disabled, and does NOT claim it is waiting on an answer", async () => {
      // The two needs_human cases are the same `status` and differ only in
      // `pastSubmitBoundary`. This one appears in no list anywhere -- there
      // is nothing to answer -- so copy that sent the user to "Needs your
      // input" would be a dead end, which is exactly the bug b3235ef's
      // review caught at the enqueue route's error codes. What this state
      // should SAY and OFFER is ticket 8d6db9b's subject (Nicole has
      // written that copy); all this ticket owes it is that the row stop
      // offering an action whose only outcome is a 409.
      const button = await renderAndReadButton({
        status: "needs_human",
        pastSubmitBoundary: true,
      });

      expect(button).toBeDisabled();
      expect(button).toHaveTextContent("ApplyBot stopped on this one");
      expect(button).not.toHaveTextContent("needs your input");
      expect(button).not.toHaveTextContent("Apply with ApplyBot");
    });

    it("NO active job: enabled, and reads exactly as it did before this ticket -- the regression a naive gate causes", async () => {
      // A terminal job (failed/cancelled/succeeded) arrives here as `null`
      // for the same reason: it is outside the one-active-per-application
      // index, so the application is genuinely re-enqueueable. That the
      // server really does send null for those is pinned in apps/api's
      // test/applications.test.ts against the live index definition.
      const button = await renderAndReadButton(null);

      expect(button).not.toBeDisabled();
      expect(button).toHaveTextContent(/^Apply with ApplyBot$/);
    });

    it("disables, never HIDES -- the button is still on the row", async () => {
      // Nicole said "disabled", and bfd1536 is the precedent: a button that
      // VANISHES from a row she queued thirty seconds ago reads as the row
      // losing a capability rather than as the state it is in.
      const button = await renderAndReadButton({ status: "queued", pastSubmitBoundary: false });

      expect(button).toBeInTheDocument();
      expect(screen.getAllByTestId("apply-for-me-button")).toHaveLength(1);
    });

    it("pressing it is not merely discouraged but impossible: no enqueue request is sent", async () => {
      const fetchMock = mockFetchForRows([
        rowWithJob({ status: "queued", pastSubmitBoundary: false }),
      ]);
      render(<DashboardPage />);
      // Ticket 774e67a: this describe's queue is always 0/0 with nothing
      // paused, so the panel is hidden -- wait on the row, then flush.
      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      await act(async () => {});

      const button = screen.getByTestId("apply-for-me-button");
      fireEvent.click(button);
      await act(async () => {});

      expect(
        fetchMock.mock.calls.filter((call) => String(call[0]).includes("/applybot-jobs")),
      ).toHaveLength(0);
    });

    it("ONLY the row ApplyBot has: a sibling row with no job keeps its enabled button", async () => {
      // The regression a page-wide gate would cause. Nicole was adding a
      // FOURTH application to the queue when she noticed this -- the row
      // she wanted must stay pressable.
      mockFetchForRows([
        makeApplication({
          id: "held-app",
          company: "Held Co",
          role: "Engineer",
          currentStatus: "backlog",
          activeApplyBotJob: { status: "queued", pastSubmitBoundary: false },
        }),
        makeApplication({
          id: "free-app",
          company: "Free Co",
          role: "Designer",
          currentStatus: "backlog",
          activeApplyBotJob: null,
        }),
      ]);
      render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const heldRow = screen.getByText("Held Co").closest('[data-testid="application-row"]');
      const freeRow = screen.getByText("Free Co").closest('[data-testid="application-row"]');
      if (!heldRow || !freeRow) throw new Error("expected both rows to render");

      expect(within(heldRow as HTMLElement).getByTestId("apply-for-me-button")).toBeDisabled();
      const freeButton = within(freeRow as HTMLElement).getByTestId("apply-for-me-button");
      expect(freeButton).not.toBeDisabled();
      expect(freeButton).toHaveTextContent(/^Apply with ApplyBot$/);
    });

    it("NO N+1: the ApplyBot request count is the same for five held rows as for one", async () => {
      // The client half of this ticket's hard constraint. The state rides
      // the list response every row already came from, so a page of held
      // rows costs the same number of requests as a page with one -- which
      // is the defect ticket de88709 exists to undo for the tailored-resume
      // pill, not to repeat here.
      const oneHeldRow = mockFetchForRows([
        rowWithJob({ status: "queued", pastSubmitBoundary: false }),
      ]);
      const { unmount } = render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
      });
      const requestsForOneRow = oneHeldRow.mock.calls.filter((call) =>
        String(call[0]).includes("applybot"),
      ).length;
      unmount();

      const fiveHeldRows = mockFetchForRows(
        ["a", "b", "c", "d", "e"].map((id) =>
          makeApplication({
            id: `held-${id}`,
            company: `Held ${id.toUpperCase()} Co`,
            role: "Engineer",
            currentStatus: "backlog",
            activeApplyBotJob: { status: "queued", pastSubmitBoundary: false },
          }),
        ),
      );
      render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getAllByTestId("apply-for-me-button")).toHaveLength(5);
      });
      await waitFor(() => {
        for (const button of screen.getAllByTestId("apply-for-me-button")) {
          expect(button).toBeDisabled();
        }
      });
      const requestsForFiveRows = fiveHeldRows.mock.calls.filter((call) =>
        String(call[0]).includes("applybot"),
      ).length;

      expect(requestsForFiveRows).toBe(requestsForOneRow);
      // And no request names an individual application: that is the shape a
      // per-row read would have.
      for (const call of fiveHeldRows.mock.calls) {
        expect(String(call[0])).not.toMatch(/\/applications\/[^/]+\/applybot/);
      }
    });

    /*
      THE JOB LEAVING THE QUEUE (review fix on this ticket).

      Making the list response authoritative introduced a regression: nothing
      on this page refetches `/applications` when an ApplyBot job FINISHES.
      `refetchApplications` is driven only by the search-status poll loop and
      the job-description dialog, so a row whose job failed sat disabled
      reading "already queued" until a manual reload -- where before this
      ticket the queue read alone drove the button and the retry path (job
      fails, button comes back, press again) worked within one poll interval.
      On her own dev data that is the COMMON path: failure at `navigating` is
      the normal outcome, not an edge case.

      AND THE COPY MAKES IT WORSE, not just the disabled state. Nicole
      confirmed "Already queued" as this label (2026-12-30: "That's a nice
      improvement, actually"), which is a claim about the PRESENT -- so a row
      whose job has already failed does not merely sit inert, it asserts
      something false about where that application is. A stale disabled
      button is a lost capability; a stale sentence is a wrong answer.

      The fix is page-level on purpose. "Let the row trust the queue" is the
      one-line version and it is wrong: the queue reports queued/running only,
      so an id disappearing from it means EITHER terminal (enable) OR
      `needs_human` (must stay disabled), and the row cannot tell which. The
      queue read therefore triggers a REFETCH of the authoritative list and
      the list answers. These four tests pin both directions of that, plus
      the two ways the refetch must NOT fire.
    */
    describe("when a job leaves the queue while the page is open", () => {
      /**
       * Scripts BOTH reads: `bodies` is consumed one per GET
       * /applications?limit=1000 (the last entry repeats), `queue` one per
       * GET /applybot/jobs/queue. Scripting the list is the whole point --
       * a refetch has to be able to come back with something different from
       * what the page loaded with.
       */
      function mockFetchScripted(
        bodies: readonly ListApplicationsResponse[],
        queue: readonly { queuedCount: number; runningCount: number; applicationIds: string[] }[],
      ): { fetchMock: ReturnType<typeof vi.fn>; listCalls: () => number } {
        let listRead = 0;
        let queueRead = 0;
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/application-preferences")) {
            return Promise.resolve(jsonResponse({ configured: true }));
          }
          if (url.includes("/applybot/jobs/queue")) {
            const next = queue[Math.min(queueRead, queue.length - 1)];
            queueRead += 1;
            return Promise.resolve(jsonResponse(next));
          }
          if (url.includes("/applybot/jobs/needs-input")) {
            return Promise.resolve(jsonResponse({ jobs: [] }));
          }
          if (url === "/api/applications?limit=1000") {
            const next = bodies[Math.min(listRead, bodies.length - 1)];
            listRead += 1;
            return Promise.resolve(jsonResponse(next));
          }
          // Per-row reads this ticket does not exercise (the tailored-resume
          // GET). Matched AFTER the list URL above so it can never be
          // mistaken for one -- both contain "/applications".
          return Promise.resolve(jsonResponse({}, 404));
        });
        vi.stubGlobal("fetch", fetchMock);
        return {
          fetchMock,
          listCalls: () =>
            fetchMock.mock.calls.filter(
              (call) => String(call[0]) === "/api/applications?limit=1000",
            ).length,
        };
      }

      function bodyWith(activeApplyBotJob: ActiveJob | null): ListApplicationsResponse {
        return {
          applications: [
            makeApplication({
              id: "held-app",
              company: "Held Co",
              role: "Engineer",
              currentStatus: "backlog",
              activeApplyBotJob,
            }),
          ],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
      }

      const STILL_QUEUED = { queuedCount: 1, runningCount: 0, applicationIds: ["held-app"] };
      const QUEUE_EMPTY = { queuedCount: 0, runningCount: 0, applicationIds: [] as string[] };

      it("THE REGRESSION: the job fails, the queue drops it, and the button comes back enabled without a reload", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const { listCalls } = mockFetchScripted(
            // The refetch is what sees the job is gone. A failed job is
            // outside the one-active-per-application index, so apps/api
            // answers `null` for it -- pinned there against the live index.
            [bodyWith({ status: "queued", pastSubmitBoundary: false }), bodyWith(null)],
            [STILL_QUEUED, QUEUE_EMPTY],
          );

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
            );
          });
          expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
          expect(listCalls()).toBe(1);

          await act(async () => {
            await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
          });

          await waitFor(() => {
            expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
          });
          expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(
            /^Apply with ApplyBot$/,
          );
          // Exactly one extra list read -- the departure's own refetch.
          expect(listCalls()).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("THE TRAP: the job PAUSED rather than finished, so the button stays disabled -- and says the right thing", async () => {
        // This is why the row must not read the queue directly. The id
        // leaves the queue identically in both cases; only the refetched
        // list distinguishes "terminal, go ahead" from "paused, an enqueue
        // still 409s". A row that treated "absent from the queue" as "free"
        // would put the 409 button back on exactly the rows this ticket
        // exists to disable.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const { listCalls } = mockFetchScripted(
            [
              bodyWith({ status: "queued", pastSubmitBoundary: false }),
              bodyWith({ status: "needs_human", pastSubmitBoundary: false }),
            ],
            [STILL_QUEUED, QUEUE_EMPTY],
          );

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
            );
          });

          await act(async () => {
            await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
          });
          await waitFor(() => {
            expect(listCalls()).toBe(2);
          });

          const button = screen.getByTestId("apply-for-me-button");
          expect(button).toBeDisabled();
          expect(button).toHaveTextContent("ApplyBot needs your input");
          expect(button).not.toHaveTextContent("Apply with ApplyBot");
        } finally {
          vi.useRealTimers();
        }
      });

      it("ONLY ON A DEPARTURE: a queue that keeps reporting the same application never refetches the list", async () => {
        // The cost control. This list is fetched with ?limit=1000, and the
        // queue polls every 5s for as long as anything is queued -- a
        // refetch per tick would be twelve full-list reads a minute for the
        // whole time ApplyBot is working.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const { fetchMock, listCalls } = mockFetchScripted(
            [bodyWith({ status: "queued", pastSubmitBoundary: false })],
            [STILL_QUEUED],
          );

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
            );
          });
          expect(listCalls()).toBe(1);

          await act(async () => {
            await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS * 4);
          });

          // The poll really did run -- otherwise this asserts nothing.
          const queueCalls = fetchMock.mock.calls.filter((call) =>
            String(call[0]).includes("/applybot/jobs/queue"),
          ).length;
          expect(queueCalls).toBeGreaterThanOrEqual(4);
          expect(listCalls()).toBe(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it("ONLY ON A DEPARTURE: a queue that GAINS an application does not refetch either -- the queue read already disables that row", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const { listCalls } = mockFetchScripted(
            [
              {
                applications: [
                  makeApplication({
                    id: "held-app",
                    company: "Held Co",
                    role: "Engineer",
                    currentStatus: "backlog",
                    activeApplyBotJob: { status: "queued", pastSubmitBoundary: false },
                  }),
                  makeApplication({
                    id: "second-app",
                    company: "Second Co",
                    role: "Designer",
                    currentStatus: "backlog",
                    activeApplyBotJob: null,
                  }),
                ],
                pagination: { limit: 20, offset: 0, total: 2 },
              },
            ],
            [
              STILL_QUEUED,
              { queuedCount: 2, runningCount: 0, applicationIds: ["held-app", "second-app"] },
            ],
          );

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
            );
          });

          await act(async () => {
            await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
          });
          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 2 queued, 0 waiting on you.",
            );
          });

          expect(listCalls()).toBe(1);
          // The newly-queued row is disabled anyway, from the queue read
          // itself (ticket c7b29e1) -- which is why a gain needs no refetch.
          const secondRow = screen
            .getByText("Second Co")
            .closest('[data-testid="application-row"]');
          if (!secondRow) throw new Error("expected the second row to render");
          expect(
            within(secondRow as HTMLElement).getByTestId("apply-for-me-button"),
          ).toBeDisabled();
        } finally {
          vi.useRealTimers();
        }
      });

      it("THE BASELINE ADVANCES: a job queued while the page is open, then finished, unsticks its own row too", async () => {
        // Found by mutation, not by reading: freezing the previous-read
        // snapshot at the FIRST read survives every other test here, because
        // in all of them the departure happens on read 2 and so the baseline
        // never needed to move. It fails only on a three-read sequence --
        // and that sequence is the ordinary one for her, since she queues
        // jobs one after another while the dashboard stays open.
        //
        // read 1: just "held-app" queued.
        // read 2: "second-app" joins it (a gain -- no refetch).
        // read 3: "second-app" is gone (a loss MEASURED AGAINST READ 2, which
        //         a baseline stuck at read 1 cannot see at all).
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const held = makeApplication({
            id: "held-app",
            company: "Held Co",
            role: "Engineer",
            currentStatus: "backlog",
            activeApplyBotJob: { status: "queued", pastSubmitBoundary: false },
          });
          const secondQueued = makeApplication({
            id: "second-app",
            company: "Second Co",
            role: "Designer",
            currentStatus: "backlog",
            activeApplyBotJob: { status: "queued", pastSubmitBoundary: false },
          });
          const secondFinished = makeApplication({
            id: "second-app",
            company: "Second Co",
            role: "Designer",
            currentStatus: "backlog",
            activeApplyBotJob: null,
          });
          const { listCalls } = mockFetchScripted(
            [
              {
                applications: [held, secondQueued],
                pagination: { limit: 20, offset: 0, total: 2 },
              },
              {
                applications: [held, secondFinished],
                pagination: { limit: 20, offset: 0, total: 2 },
              },
            ],
            [
              STILL_QUEUED,
              { queuedCount: 2, runningCount: 0, applicationIds: ["held-app", "second-app"] },
              STILL_QUEUED,
            ],
          );

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
            );
          });
          // Read 2: the gain. Still exactly one list read.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
          });
          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 2 queued, 0 waiting on you.",
            );
          });
          expect(listCalls()).toBe(1);

          // Read 3: the loss, relative to read 2.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
          });
          await waitFor(() => {
            expect(listCalls()).toBe(2);
          });

          const secondRow = screen
            .getByText("Second Co")
            .closest('[data-testid="application-row"]');
          if (!secondRow) throw new Error("expected the second row to render");
          const secondButton = within(secondRow as HTMLElement).getByTestId("apply-for-me-button");
          await waitFor(() => {
            expect(secondButton).not.toBeDisabled();
          });
          // "Add to ApplyBot queue", not "Apply with ApplyBot": the OTHER
          // row's job is still queued, so the bot is still busy and
          // b3235ef's GLOBAL label applies to this freed row -- which is
          // the whole asymmetry that ticket settled. What matters here is
          // that it is enabled and no longer claims to be queued itself.
          expect(secondButton).toHaveTextContent(/^Add to ApplyBot queue$/);
          expect(secondButton).not.toHaveTextContent("Already queued");
          // The row that never left the queue is untouched by any of this.
          const heldRow = screen.getByText("Held Co").closest('[data-testid="application-row"]');
          if (!heldRow) throw new Error("expected the held row to render");
          expect(within(heldRow as HTMLElement).getByTestId("apply-for-me-button")).toBeDisabled();
        } finally {
          vi.useRealTimers();
        }
      });

      /*
        THE SIBLING HOLE, by the one path the queue poll cannot observe
        (second review fix on this ticket).

        A `needs_human` job is counted as NEITHER queued nor running, so it
        never appears in `applicationIds` -- which means the departure hook
        above has no membership to lose and literally cannot see that job
        end. The resolutions live in "Needs your input" instead: "End this
        application" (abandon) and "Resume". Before this branch the row was
        enabled either way, so abandoning left it correctly pressable; with
        the list made authoritative it stayed disabled, asserting a pause
        that had ended.

        THE QUEUE IS EMPTY AND UNCHANGING IN THESE TESTS, on purpose and not
        as a simplification: `{queuedCount: 0, runningCount: 0,
        applicationIds: []}` is what the queue genuinely reports while a job
        is paused. It also means the queue poll does not even reschedule, so
        the departure hook cannot fire and anything that happens here is the
        paused-count hook or nothing. That isolation IS the hole.
      */
      describe("when a card is resolved from Needs your input", () => {
        /** One paused job, as GET /applybot/jobs/needs-input returns it. */
        const pausedJob = {
          jobId: "job-1",
          applicationId: "held-app",
          summary: "ApplyBot needs one answer before it can fill this application in.",
          pausedAt: "2026-12-30T12:00:00.000Z",
          questions: [
            {
              id: "q-1",
              ordinal: 1,
              questionText: "How many years of Kubernetes experience do you have?",
              controlKind: "text",
              options: null,
              structural: false,
              answer: null,
              answeredAt: null,
            },
          ],
          plan: null,
        };

        /**
         * `bodies` is consumed one per GET /applications?limit=1000 (last
         * entry repeats), `needsInput` one per GET
         * /applybot/jobs/needs-input. POST .../abandon answers 200 the way
         * apps/api does.
         */
        function mockFetchForResolution(
          bodies: readonly ListApplicationsResponse[],
          needsInput: readonly { jobs: unknown[] }[],
        ): { fetchMock: ReturnType<typeof vi.fn>; listCalls: () => number } {
          let listRead = 0;
          let needsInputRead = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/application-preferences")) {
              return Promise.resolve(jsonResponse({ configured: true }));
            }
            if (url.includes("/applybot/jobs/queue")) {
              // What the queue really says while a job is paused.
              return Promise.resolve(
                jsonResponse({ queuedCount: 0, runningCount: 0, applicationIds: [] }),
              );
            }
            if (url.includes("/applybot/jobs/needs-input")) {
              const next = needsInput[Math.min(needsInputRead, needsInput.length - 1)];
              needsInputRead += 1;
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/abandon")) {
              return Promise.resolve(jsonResponse({ status: "abandoned" }));
            }
            if (url === "/api/applications?limit=1000") {
              const next = bodies[Math.min(listRead, bodies.length - 1)];
              listRead += 1;
              return Promise.resolve(jsonResponse(next));
            }
            return Promise.resolve(jsonResponse({}, 404));
          });
          vi.stubGlobal("fetch", fetchMock);
          return {
            fetchMock,
            listCalls: () =>
              fetchMock.mock.calls.filter(
                (call) => String(call[0]) === "/api/applications?limit=1000",
              ).length,
          };
        }

        it("ENDING a paused application unsticks its row: the card goes, the list is refetched, the button comes back", async () => {
          const { fetchMock, listCalls } = mockFetchForResolution(
            [
              bodyWith({ status: "needs_human", pastSubmitBoundary: false }),
              // abandonApplyJob writes `cancelled`, which is outside the
              // one-active-per-application index -- so apps/api answers
              // null and the application is genuinely enqueueable again.
              // Pinned there against the live index definition.
              bodyWith(null),
            ],
            [{ jobs: [pausedJob] }, { jobs: [] }],
          );

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
          });
          expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
          expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(
            "ApplyBot needs your input",
          );
          expect(listCalls()).toBe(1);

          // The controls live behind the card's own Review toggle.
          fireEvent.click(screen.getByTestId("applybot-paused-job-toggle-job-1"));

          // THE REAL CONTROL, asserted by its own label before it is
          // clicked. The review that found this hole called it "I'm here,
          // go ahead" in prose -- that was ApplyBotPresenceControl, an INERT
          // prototype whose click could not resolve anything and would have
          // proven nothing here. Nicole has since removed it (`ca53c77`), so
          // there is no such button on this card at all. Abandon is "End
          // this application".
          const abandonButton = screen.getByTestId("applybot-abandon-job-1");
          expect(abandonButton).toHaveTextContent("End this application");

          await act(async () => {
            fireEvent.click(abandonButton);
          });

          // It really went to the server, so the card's disappearance is a
          // resolution and not a local UI trick.
          expect(
            fetchMock.mock.calls.filter((call) =>
              String(call[0]).includes("/applybot/jobs/job-1/abandon"),
            ),
          ).toHaveLength(1);
          await waitFor(() => {
            expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument();
          });

          // The count went 1 -> 0, so the list was re-read exactly once...
          await waitFor(() => {
            expect(listCalls()).toBe(2);
          });
          // ...and the row stopped claiming a pause that has ended.
          await waitFor(() => {
            expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
          });
          expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(
            /^Apply with ApplyBot$/,
          );
        });

        it("RESUMING restarts the dead queue poll, so the job's later ending is still seen -- and the queue line stops saying 'empty'", async () => {
          /*
            THE FOURTH EXIT, and it is a hook-DEATH rather than a new exit.
            Resume is the one resolution that puts the job back INTO the
            queue, and at that moment the poll is almost certainly dead: a
            `needs_human` job is in neither count, so the queue the page last
            read was empty, and `refreshApplyBotQueue` reschedules itself
            only while non-empty. Its only other callers are the mount effect
            and a press on the row's own button -- neither of which happens
            here. So without this fix the resumed job runs, fails (her common
            ending: 3 of 7 jobs failed at `navigating`), and NO queue read
            ever observes the departure: the hook two describes up goes
            blind and the row sits on "Already queued" until a reload.

            Pinned here as the thing that makes that impossible -- a SECOND
            queue read -- rather than by simulating the whole later failure,
            because the departure half is already pinned on its own. The
            second read is also what fixes a pre-existing defect for free:
            the queue line went on reporting the PAUSED reading after a
            resume had just put a job into the queue. Measured here rather
            than taken from the brief, which called that reading "ApplyBot
            queue is empty.": with a card on screen the line actually says
            "0 running, 0 queued, 1 waiting on you" (ticket 78a59aa's third
            element), and it is THAT which went stale -- still claiming
            nothing queued and one waiting, when the truth had become one
            queued and none waiting. The defect is the same; the sentence it
            wears is not.
          */
          let queueRead = 0;
          let listRead = 0;
          let needsInputRead = 0;
          const bodies = [
            bodyWith({ status: "needs_human", pastSubmitBoundary: false }),
            bodyWith({ status: "queued", pastSubmitBoundary: false }),
          ];
          const queue = [
            // Empty while the job is paused -- which is why the poll is dead.
            { queuedCount: 0, runningCount: 0, applicationIds: [] as string[] },
            // The resumed job, back in the queue.
            { queuedCount: 1, runningCount: 0, applicationIds: ["held-app"] },
          ];
          const needsInput = [{ jobs: [pausedJob] }, { jobs: [] as unknown[] }];
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/application-preferences")) {
              return Promise.resolve(jsonResponse({ configured: true }));
            }
            if (url.includes("/applybot/jobs/queue")) {
              const next = queue[Math.min(queueRead, queue.length - 1)];
              queueRead += 1;
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/applybot/jobs/needs-input")) {
              const next = needsInput[Math.min(needsInputRead, needsInput.length - 1)];
              needsInputRead += 1;
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/resume")) {
              return Promise.resolve(jsonResponse({ status: "resumed" }));
            }
            if (url === "/api/applications?limit=1000") {
              const next = bodies[Math.min(listRead, bodies.length - 1)];
              listRead += 1;
              return Promise.resolve(jsonResponse(next));
            }
            return Promise.resolve(jsonResponse({}, 404));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
          });
          // The premise: ONE queue read so far, and it found nothing -- so
          // no further poll is scheduled and nothing but this fix can cause
          // another read.
          expect(queueRead).toBe(1);
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 0 running, 0 queued, 1 waiting on you.",
          );

          fireEvent.click(screen.getByTestId("applybot-paused-job-toggle-job-1"));
          const resumeButton = screen.getByTestId("applybot-resume-job-1");
          expect(resumeButton).toHaveTextContent("Resume");

          await act(async () => {
            fireEvent.click(resumeButton);
          });

          expect(
            fetchMock.mock.calls.filter((call) =>
              String(call[0]).includes("/applybot/jobs/job-1/resume"),
            ),
          ).toHaveLength(1);

          // THE FIX: a second queue read, which is what keeps the departure
          // hook alive for this job's real ending.
          await waitFor(() => {
            expect(queueRead).toBeGreaterThanOrEqual(2);
          });
          // And the line tells the truth again.
          await waitFor(() => {
            expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
              "ApplyBot: 0 running, 1 queued, 0 waiting on you.",
            );
          });
          // The row went from the pause's words to the queue's, never to
          // "enabled" -- a resumed job is still ApplyBot's.
          const button = screen.getByTestId("apply-for-me-button");
          expect(button).toBeDisabled();
          expect(button).toHaveTextContent("Already queued");
        });

        it("THE FIRST REPORT is not a decrease: a load with nothing paused does not double-fetch the list", async () => {
          // null -> 0 is the first report, not a resolution. Treating "no
          // previous count" as a number to compare against (previous ?? N
          // for any N > 0) would add a second full-list read to every page
          // load where nothing is paused -- which is most of them.
          const { listCalls } = mockFetchForResolution([bodyWith(null)], [{ jobs: [] }]);

          render(<DashboardPage />);

          // Ticket 774e67a: queued/running/waiting are all zero here, so
          // the panel itself is hidden -- wait on the row instead of the
          // (absent) queue status line to know the page has settled.
          await waitFor(() => {
            expect(screen.getByTestId("application-row")).toBeInTheDocument();
          });
          await act(async () => {});
          expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();

          expect(listCalls()).toBe(1);
          expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
        });

        it("THE FIRST REPORT is not a decrease, with a card either: a load WITH a pause does not refetch", async () => {
          // The same rule from the other side -- null -> 1. Both first-report
          // shapes are pinned because a wrong baseline shows up as a refetch
          // in one of them and not the other.
          const { listCalls } = mockFetchForResolution(
            [bodyWith({ status: "needs_human", pastSubmitBoundary: false })],
            [{ jobs: [pausedJob] }],
          );

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
          });
          await act(async () => {});

          expect(listCalls()).toBe(1);
          expect(screen.getByTestId("apply-for-me-button")).toBeDisabled();
        });

        it("A NEW pause is a gain, not a resolution: the count going UP does not refetch", async () => {
          // 0 -> 1. The row's list value already says `needs_human` from
          // whatever read brought the pause to the page, so there is nothing
          // to go and re-read; refetching on an increase would turn every
          // new pause into an extra 1,000-row read.
          //
          // The needs-input re-read is driven by c348eaa's refresh token,
          // which the queue poll bumps -- so this one needs a non-empty
          // queue to tick at all, with `applicationIds` held EMPTY across
          // both reads so the departure hook cannot be what fires.
          vi.useFakeTimers({ shouldAdvanceTime: true });
          try {
            let needsInputRead = 0;
            const needsInput = [{ jobs: [] as unknown[] }, { jobs: [pausedJob] }];
            const queue = [
              { queuedCount: 0, runningCount: 1, applicationIds: [] as string[] },
              { queuedCount: 0, runningCount: 0, applicationIds: [] as string[] },
            ];
            let queueRead = 0;
            const body = bodyWith({ status: "needs_human", pastSubmitBoundary: false });
            const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
              const url = typeof input === "string" ? input : input.toString();
              if (url.includes("/application-preferences")) {
                return Promise.resolve(jsonResponse({ configured: true }));
              }
              if (url.includes("/applybot/jobs/queue")) {
                const next = queue[Math.min(queueRead, queue.length - 1)];
                queueRead += 1;
                return Promise.resolve(jsonResponse(next));
              }
              if (url.includes("/applybot/jobs/needs-input")) {
                const next = needsInput[Math.min(needsInputRead, needsInput.length - 1)];
                needsInputRead += 1;
                return Promise.resolve(jsonResponse(next));
              }
              if (url === "/api/applications?limit=1000") {
                return Promise.resolve(jsonResponse(body));
              }
              return Promise.resolve(jsonResponse({}, 404));
            });
            vi.stubGlobal("fetch", fetchMock);
            const listCalls = () =>
              fetchMock.mock.calls.filter(
                (call) => String(call[0]) === "/api/applications?limit=1000",
              ).length;

            render(<DashboardPage />);

            await waitFor(() => {
              expect(screen.getByTestId("applybot-queue-status")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument();
            expect(listCalls()).toBe(1);

            await act(async () => {
              await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
            });
            // The gain really happened -- otherwise this asserts nothing.
            await waitFor(() => {
              expect(screen.getByTestId("applybot-needs-input")).toBeInTheDocument();
            });

            expect(listCalls()).toBe(1);
          } finally {
            vi.useRealTimers();
          }
        });
      });

      it("THE FIRST READ is never a departure: a fresh page load with an empty queue does not double-fetch the list", async () => {
        // There is no previous read to have lost anything from, and the list
        // was just fetched, so it cannot be stale. Treating "no previous
        // read" as a departure would add a second full-list read to every
        // single page load.
        const { listCalls } = mockFetchScripted([bodyWith(null)], [QUEUE_EMPTY]);

        render(<DashboardPage />);

        // Ticket 774e67a: an empty queue with nothing waiting hides the
        // panel entirely, so wait on the row to know the page has settled.
        await waitFor(() => {
          expect(screen.getByTestId("application-row")).toBeInTheDocument();
        });
        await act(async () => {});
        expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();

        expect(listCalls()).toBe(1);
        expect(screen.getByTestId("apply-for-me-button")).not.toBeDisabled();
      });
    });
  });

  /**
   * TICKET 843d8d9 -- A FAILED APPLYBOT JOB'S OWN SENTENCE, ON THE ROW IT
   * BELONGS TO.
   *
   * THE DEFECT, measured on `main` before anything was built: a `failed`
   * job's `error` was rendered in NO screen at all.
   * GET /applybot/jobs/needs-input filters to paused pre-submit jobs,
   * GET /applybot/jobs/queue counts only `queued`/`running`, and the row's
   * `activeApplyBotJob` is scoped to ACTIVE_STATUSES
   * (`queued|running|needs_human`). `failed` is in none of those three
   * populations, so the sentence ApplyBot wrote explaining what went wrong
   * landed on a row nothing displayed. Nicole: "it just sorta disappeared."
   *
   * EVERY SENTENCE IN THESE FIXTURES IS INVENTED. None of Nicole's real
   * employers, answers or job rows appear here -- her ApplyBot rows are
   * personal data, and the one real sentence quoted in the ticket is
   * deliberately NOT reproduced. What is pinned is that whatever sentence
   * the server sends arrives on screen verbatim, which is a property of the
   * rendering, not of any particular text.
   *
   * THE QUEUE AND NEEDS-INPUT ENDPOINTS ANSWER EMPTY THROUGHOUT, on
   * purpose and for the same reason the 3aa8f47 block above does it: those
   * two are exactly the surfaces a `failed` job provably never reaches, so
   * leaving them empty is what proves the ROW is doing the work here.
   */
  describe("ApplyBot's last run, on the row it belongs to (ticket 843d8d9)", () => {
    type Outcome = NonNullable<ApplicationResponse["lastApplyBotOutcome"]>;

    /**
     * An invented failure sentence in the shape ApplyBot really writes --
     * a read-back mismatch, naming a field and stopping short of submit.
     * Long enough and specific enough that a truncating or summarising
     * renderer would be caught by the verbatim assertion below.
     */
    const FAILED_SENTENCE =
      "ApplyBot checked what it typed and found something different in Preferred pronouns: " +
      "the box holds 4 character(s) and ApplyBot typed 11. It stopped before submitting.";

    function mockFetchForRows(
      applications: readonly ApplicationResponse[],
    ): ReturnType<typeof vi.fn> {
      const body: ListApplicationsResponse = {
        applications: [...applications],
        pagination: { limit: 20, offset: 0, total: applications.length },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(
            jsonResponse({ queuedCount: 0, runningCount: 0, applicationIds: [] }),
          );
        }
        if (url.includes("/applybot/jobs/needs-input")) {
          return Promise.resolve(jsonResponse({ jobs: [] }));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    function rowWithOutcome(lastApplyBotOutcome: Outcome | null): ApplicationResponse {
      return makeApplication({
        id: "stopped-app",
        company: "Northwind Logistics",
        role: "Platform Engineer",
        // backlog, so the row's own ApplyBot button renders at all -- the
        // "this is not an action" test below needs it present to assert it
        // is unchanged.
        currentStatus: "backlog",
        lastApplyBotOutcome,
      });
    }

    async function renderRowWith(lastApplyBotOutcome: Outcome | null): Promise<void> {
      mockFetchForRows([rowWithOutcome(lastApplyBotOutcome)]);
      render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      // The queue read resolves asynchronously; flush it so nothing below
      // races a pending first read. An empty queue with nothing paused
      // hides the queue panel entirely (ticket 774e67a), so there is no
      // testid to wait on for that settle -- only the flush.
      await act(async () => {});
    }

    it("FAILED: the job's own sentence is on the application's row, verbatim", async () => {
      await renderRowWith({
        kind: "failed",
        error: FAILED_SENTENCE,
        finishedAt: "2026-12-31T21:00:00.000Z",
      });

      // THE ACCEPTANCE CRITERION, asserted on the exact full sentence
      // rather than on a recognisable fragment: a renderer that truncated
      // it, summarised it, or replaced it with a generic apology would
      // still pass a `toContain("ApplyBot")`, and all three are the failure
      // this ticket exists to prevent.
      expect(screen.getByTestId("applybot-last-run-sentence")).toHaveTextContent(FAILED_SENTENCE);

      // It is ON THE ROW, not in a panel elsewhere on the page -- the
      // sentence losing its application is how it got lost in the first
      // place.
      expect(screen.getByTestId("application-row")).toContainElement(
        screen.getByTestId("applybot-last-run"),
      );

      // And attributed, because `recordApplyJobError` stores whatever was
      // thrown: a navigation failure or a Playwright timeout arrives here
      // as a fragment that names nobody.
      expect(screen.getByTestId("applybot-last-run")).toHaveTextContent("Last ApplyBot run");
    });

    it("FAILED: shows what happened without offering a retry (ticket 8d6db9b's line)", async () => {
      await renderRowWith({
        kind: "failed",
        error: FAILED_SENTENCE,
        finishedAt: "2026-12-31T21:00:00.000Z",
      });

      // NOTHING INSIDE THE NOTICE IS PRESSABLE. "Showing what happened is
      // not the same as offering a retry" -- the notice is text, and this
      // asserts that structurally rather than by reading its copy.
      const notice = screen.getByTestId("applybot-last-run");
      expect(notice.querySelectorAll("button, a, input, select, textarea")).toHaveLength(0);

      // And the row's OWN ApplyBot button is exactly what it was before
      // this notice existed: enabled with the idle offer, because `failed`
      // is terminal and outside applybot_jobs_one_active_per_application,
      // so the application really is re-enqueueable. The notice neither
      // enables this nor disables it -- it is the same button the 3aa8f47
      // block above pins for a row with no active job.
      const button = screen.getByTestId("apply-for-me-button");
      expect(button).not.toBeDisabled();
      expect(button).not.toHaveTextContent("ApplyBot stopped on this one");
    });

    it("SUCCEEDED WITHOUT SUBMITTING: says nothing was sent, which the status alone does not", async () => {
      await renderRowWith({
        kind: "succeeded-without-submitting",
        error: null,
        finishedAt: "2027-01-01T04:00:00.000Z",
      });

      // The second half of the same confusion, and the half Nicole hit most
      // recently: a job that read a form, typed nothing, and marked itself
      // `succeeded` was indistinguishable on this screen from one that
      // really applied.
      expect(screen.getByTestId("applybot-last-run-sentence")).toHaveTextContent(
        "ApplyBot finished without submitting this application -- nothing was sent to the employer.",
      );
      expect(screen.getByTestId("applybot-last-run")).toHaveAttribute(
        "data-kind",
        "succeeded-without-submitting",
      );
    });

    it("NOTHING TO SAY: a row whose last run has nothing to report renders no notice at all", async () => {
      await renderRowWith(null);

      // The acceptance criterion's other half. `null` is what the server
      // sends for a row with no ApplyBot job, a queued or running one, a
      // paused one, a job stopped at the submit boundary (8d6db9b's state,
      // which this surface deliberately never describes), a cancelled one,
      // and a job that really did submit -- so this one assertion covers
      // every state a user who has never touched ApplyBot is in.
      expect(screen.queryByTestId("applybot-last-run")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-last-run-sentence")).not.toBeInTheDocument();
      // The row itself is untouched, so this is "no notice", not "no row".
      expect(screen.getByTestId("application-row")).toBeInTheDocument();
    });

    it("NOTHING TO SAY: a failed outcome that arrives with no sentence renders no empty notice", async () => {
      // Unreachable through the database --
      // `applybot_jobs_error_explains_status` requires a sentence on every
      // `failed` row -- but the wire type permits null, and the failure
      // mode if this were unguarded is a heading with nothing under it,
      // which reads as the app having lost the explanation. Pinned because
      // an invented fallback ("Something went wrong") would be exactly the
      // uninformative shrug this ticket replaces.
      await renderRowWith({ kind: "failed", error: null, finishedAt: null });

      expect(screen.queryByTestId("applybot-last-run")).not.toBeInTheDocument();
      expect(screen.getByTestId("application-row")).toBeInTheDocument();
    });

    it("APPLYBOT_UI_ENABLED = false: no ApplyBot sentence on any row", async () => {
      featureFlags.applybotUiEnabled = false;

      await renderRowWith({
        kind: "failed",
        error: FAILED_SENTENCE,
        finishedAt: "2026-12-31T21:00:00.000Z",
      });

      // Gated like every other ApplyBot surface on this page: with the flag
      // off there is no ApplyBot UI for this to belong to, and a lone
      // ApplyBot sentence beside a hidden ApplyBot button would be
      // unattributable.
      expect(screen.queryByTestId("applybot-last-run")).not.toBeInTheDocument();
      expect(screen.queryByText(FAILED_SENTENCE)).not.toBeInTheDocument();
    });

    it("the sentence lands on ITS OWN row when another application has nothing to report", async () => {
      mockFetchForRows([
        makeApplication({
          id: "quiet-app",
          company: "Quiet Co",
          role: "Data Engineer",
          currentStatus: "backlog",
          lastApplyBotOutcome: null,
        }),
        makeApplication({
          id: "stopped-app",
          company: "Northwind Logistics",
          role: "Platform Engineer",
          currentStatus: "backlog",
          lastApplyBotOutcome: {
            kind: "failed",
            error: FAILED_SENTENCE,
            finishedAt: "2026-12-31T21:00:00.000Z",
          },
        }),
      ]);
      render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      await act(async () => {});

      // EXACTLY ONE notice across two rows, and it is inside the row whose
      // job it was. A notice rendered once per page -- or once per row
      // regardless of the row -- would both pass a bare
      // `getByText(FAILED_SENTENCE)`.
      const notices = screen.getAllByTestId("applybot-last-run");
      expect(notices).toHaveLength(1);
      const rows = screen.getAllByTestId("application-row");
      const owner = rows.find((row) => row.textContent?.includes("Northwind Logistics"));
      expect(owner).toBeDefined();
      expect(owner).toContainElement(notices[0] ?? null);
    });

    /**
     * FIX 2 FROM THIS TICKET'S `fable` REVIEW -- the notice must never
     * outlive the only thing that can clear it.
     *
     * THE HOLE IT FOUND. The implementation argued that no dismiss control
     * was needed because the notice self-clears: the server reports the
     * LATEST job, so pressing "Apply with ApplyBot" again replaces it with
     * null. True -- and only WHERE THAT BUTTON EXISTS. It renders for
     * `backlog`/`needs_action` only (APPLY_FOR_ME_STATUSES), so on a row
     * moved to `applied`, `rejected` or `not_interested` the notice would
     * have stood forever with nothing on the row able to retire it. A lone
     * ApplyBot sentence beside a hidden ApplyBot button is the same
     * unattributable shape the flag-off test below pins, reached from the
     * other direction.
     *
     * PINNED AS A BICONDITIONAL, NOT AS A SECOND COPY OF THE LIST. The
     * assertion is "the notice is present exactly where the re-run button
     * is present", swept over every ApplicationStatus there is. Restating
     * `["backlog", "needs_action"]` here would pass just as well against a
     * notice that had drifted onto its own private set -- and drift is the
     * whole risk, since DISMISSIBLE_STATUSES' two aliases exist precisely
     * so a future ticket CAN split them. This way the test follows the
     * split instead of contradicting it.
     */
    describe("the notice never outlives its re-run button (review FIX 2)", () => {
      it("renders on exactly the statuses that still offer Apply with ApplyBot", async () => {
        // One row per status, every one of them carrying the same real
        // failure, so the ONLY thing that can differ between rows is the
        // status gate.
        mockFetchForRows(
          APPLICATION_STATUSES.map((currentStatus, index) =>
            makeApplication({
              id: `status-${currentStatus}`,
              company: `Fixture ${index} Ltd`,
              role: "Engineer",
              currentStatus,
              lastApplyBotOutcome: {
                kind: "failed",
                error: FAILED_SENTENCE,
                finishedAt: "2026-12-31T21:00:00.000Z",
              },
            }),
          ),
        );
        render(<DashboardPage />);
        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(
            APPLICATION_STATUSES.length,
          );
        });
        await act(async () => {});

        const rows = screen.getAllByTestId("application-row");
        const seen: Array<{ status: string; notice: boolean; button: boolean }> = [];
        for (const row of rows) {
          const status = row.getAttribute("data-status") ?? "none";
          seen.push({
            status,
            notice: within(row).queryByTestId("applybot-last-run") !== null,
            button: within(row).queryByTestId("apply-for-me-button") !== null,
          });
        }

        // THE BICONDITIONAL.
        for (const { status, notice, button } of seen) {
          expect(
            notice,
            `status ${status}: notice ${notice ? "shown" : "hidden"} but re-run button ${
              button ? "shown" : "hidden"
            }`,
          ).toBe(button);
        }

        // POSITIVE AND NEGATIVE CONTROLS, because a biconditional alone is
        // satisfied by a notice that renders NOWHERE (false === false for
        // every status). Both populations must be non-empty, and these are
        // the statuses they are non-empty for today.
        const shown = seen.filter((s) => s.notice).map((s) => s.status);
        const hidden = seen.filter((s) => !s.notice).map((s) => s.status);
        expect(shown.sort()).toEqual(["backlog", "needs_action"]);
        expect(hidden.length).toBeGreaterThan(0);
      });

      it("a row she has moved on from keeps no ApplyBot sentence", async () => {
        // The concrete case: she applied manually, marked it applied, and
        // the row must not go on reporting what ApplyBot did or did not do
        // with no way to retire the line.
        mockFetchForRows([
          makeApplication({
            id: "moved-on",
            company: "Northwind Logistics",
            role: "Platform Engineer",
            currentStatus: "applied",
            lastApplyBotOutcome: {
              kind: "succeeded-without-submitting",
              error: null,
              finishedAt: "2027-01-01T04:00:00.000Z",
            },
          }),
        ]);
        render(<DashboardPage />);
        await waitFor(() => {
          expect(screen.getByTestId("application-row")).toBeInTheDocument();
        });
        await act(async () => {});

        expect(screen.queryByTestId("applybot-last-run")).not.toBeInTheDocument();
        expect(screen.queryByTestId("apply-for-me-button")).not.toBeInTheDocument();
      });
    });
  });

  /**
   * Ticket c348eaa. Before this, a job that paused while the dashboard was
   * open was invisible until a reload, and BOTH halves of that were
   * measured on `main` before anything was built:
   *
   *   - GET /applybot/jobs/needs-input was called exactly ONCE, ever --
   *     ApplyBotNeedsInputSection fetched on mount and nothing re-ran it.
   *   - The queue poll made exactly TWO reads and then stopped: `1 running`,
   *     then `0 running / 0 queued`. It stops when the queue drains, and a
   *     `needs_human` job is counted as neither queued nor running, so it
   *     stopped on the very transition the user needed to hear about --
   *     leaving the display reading "ApplyBot queue is empty.", which reads
   *     exactly like "finished".
   *
   * These tests drive that transition through the server mock (what the
   * queue said on call 1 versus call 2, and what the paused list said on
   * call 1 versus call 2) rather than poking component state, because the
   * defect lived entirely in when each endpoint got asked.
   */
  describe("a job that pauses while the dashboard is open (ticket c348eaa)", () => {
    const oneApplicationBody: ListApplicationsResponse = {
      applications: [
        makeApplication({
          id: "app-1",
          company: "Acme",
          role: "Engineer",
          currentStatus: "backlog",
        }),
      ],
      pagination: { limit: 20, offset: 0, total: 1 },
    };

    /** One paused job on the wire, as GET /applybot/jobs/needs-input returns it. */
    const pausedJob = {
      jobId: "job-1",
      applicationId: "app-1",
      summary: "ApplyBot needs one answer before it can fill this application in.",
      pausedAt: "2026-12-29T12:00:00.000Z",
      questions: [
        {
          id: "q-1",
          ordinal: 1,
          questionText: "How many years of Kubernetes experience do you have?",
          controlKind: "text",
          options: null,
          structural: false,
          answer: null,
          answeredAt: null,
        },
      ],
      plan: null,
    };

    /**
     * Both ApplyBot reads an open dashboard makes, scripted per call: GET
     * /applybot/jobs/queue and GET /applybot/jobs/needs-input. Each list is
     * consumed in order and then sticks on its last entry, same shape as
     * `mockFetchWithQueue` above.
     */
    function mockFetchForPause(
      queueResponses: readonly { queuedCount: number; runningCount: number }[],
      needsInputResponses: readonly { jobs: unknown[] }[],
    ): ReturnType<typeof vi.fn> {
      let queueCall = 0;
      let needsInputCall = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          const response = queueResponses[Math.min(queueCall, queueResponses.length - 1)];
          queueCall += 1;
          return Promise.resolve(jsonResponse({ applicationIds: [], ...response }));
        }
        if (url.includes("/applybot/jobs/needs-input")) {
          const response =
            needsInputResponses[Math.min(needsInputCall, needsInputResponses.length - 1)];
          needsInputCall += 1;
          return Promise.resolve(jsonResponse(response));
        }
        return Promise.resolve(jsonResponse(oneApplicationBody));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    function callsTo(fetchMock: ReturnType<typeof vi.fn>, fragment: string): number {
      return fetchMock.mock.calls.filter((call) => String(call[0]).includes(fragment)).length;
    }

    it("surfaces the card for a job that pauses while the page is open, with no reload", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fetchMock = mockFetchForPause(
          [
            { queuedCount: 0, runningCount: 1 },
            { queuedCount: 0, runningCount: 0 },
          ],
          [{ jobs: [] }, { jobs: [pausedJob] }],
        );

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 1 running, 0 queued, 0 waiting on you.",
          );
        });
        // Nothing paused yet, and the paused list has been read exactly
        // once -- the mount fetch. Any later card has to come from a
        // SECOND read, which is the thing this ticket adds.
        await act(async () => {});
        expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument();
        expect(callsTo(fetchMock, "/applybot/jobs/needs-input")).toBe(1);

        // The job pauses: the next queue read reports nothing queued and
        // nothing running, because `needs_human` is counted as neither.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
        });

        await waitFor(() => {
          expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
        });
        expect(screen.getByTestId("applybot-needs-input")).toHaveTextContent("Needs your input");
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops re-reading the paused list once the queue has drained -- the refetch is bounded by the poll's own stop condition", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fetchMock = mockFetchForPause(
          [
            { queuedCount: 0, runningCount: 1 },
            { queuedCount: 0, runningCount: 0 },
          ],
          [{ jobs: [] }, { jobs: [pausedJob] }],
        );

        render(<DashboardPage />);

        // Wait for the first queue read to land before advancing: the poll
        // timer does not exist until it resolves.
        await waitFor(() => {
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 1 running, 0 queued, 0 waiting on you.",
          );
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
        });
        await waitFor(() => {
          expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
        });
        expect(callsTo(fetchMock, "/applybot/jobs/queue")).toBe(2);
        expect(callsTo(fetchMock, "/applybot/jobs/needs-input")).toBe(2);

        // An unbounded poll is a different defect, not a fix. Nothing here
        // invents a new stop condition: the refetch is driven by the queue
        // read, and the queue read already stops the instant the queue
        // comes back empty -- so both go quiet together, forever, with the
        // card still on screen.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS * 6);
        });
        expect(callsTo(fetchMock, "/applybot/jobs/queue")).toBe(2);
        expect(callsTo(fetchMock, "/applybot/jobs/needs-input")).toBe(2);
        expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not re-read the paused list at all on a quiet dashboard -- one read per load when nothing is happening", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // The queue read is held open until the section has mounted and
        // made its OWN read. That ordering is the whole point: the
        // mount-time queue read deliberately does not bump the token,
        // because the section fetched concurrently with it and a second
        // read of the same endpoint milliseconds later cannot tell anyone
        // anything new. Let the queue win the race instead and this test
        // passes whether or not that skip exists -- the section would
        // simply mount with the already-bumped token and read once anyway.
        let releaseQueue: (() => void) | undefined;
        let needsInputCalls = 0;
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/application-preferences")) {
            return Promise.resolve(jsonResponse({ configured: true }));
          }
          if (url.includes("/applybot/jobs/queue")) {
            return new Promise<Response>((resolve) => {
              releaseQueue = () =>
                resolve(jsonResponse({ queuedCount: 0, runningCount: 0, applicationIds: [] }));
            });
          }
          if (url.includes("/applybot/jobs/needs-input")) {
            needsInputCalls += 1;
            return Promise.resolve(jsonResponse({ jobs: [] }));
          }
          return Promise.resolve(jsonResponse(oneApplicationBody));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        await waitFor(() => expect(needsInputCalls).toBe(1));
        await act(async () => {
          releaseQueue?.();
        });
        // Ticket 774e67a: queued/running/waiting are all zero, so the
        // panel is hidden rather than reading "ApplyBot queue is empty." --
        // the `act` above already flushed the resolved read and its state
        // update, which is all this test needs before advancing timers.
        expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS * 6);
        });

        // One read of each, and the page stays quiet.
        expect(needsInputCalls).toBe(1);
        expect(callsTo(fetchMock, "/applybot/jobs/queue")).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the cards on screen when a refetch fails, rather than blanking the section", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let needsInputCall = 0;
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/application-preferences")) {
            return Promise.resolve(jsonResponse({ configured: true }));
          }
          if (url.includes("/applybot/jobs/queue")) {
            return Promise.resolve(
              jsonResponse({ queuedCount: 0, runningCount: 1, applicationIds: [] }),
            );
          }
          if (url.includes("/applybot/jobs/needs-input")) {
            needsInputCall += 1;
            // First read succeeds, every later one 500s.
            return Promise.resolve(
              needsInputCall === 1
                ? jsonResponse({ jobs: [pausedJob] })
                : jsonResponse({ error: "boom" }, 500),
            );
          }
          return Promise.resolve(jsonResponse(oneApplicationBody));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
        });

        // The queue stays non-empty, so the poll keeps ticking and the
        // paused list keeps being re-read -- and keeps failing. A hiccup
        // must not make the card vanish and silently reappear: that is the
        // "pretty unsettling" this section exists to avoid (633c31a).
        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS * 3);
        });
        expect(needsInputCall).toBeGreaterThan(1);
        expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /**
   * Ticket 78a59aa. Nicole, dogfooding on 2026-12-29: "now I don't see the
   * apply bot queue anywhere ... if that feature flag is on, shouldn't I
   * always have a good concept of the apply bot queue visually?"
   *
   * TWO defects behind that, and these tests cover the second one. The
   * first was placement and weight (see the placement test in the queue
   * display describe above). The second is that
   * `getApplyBotQueueStatusForUser` is `status IN ('queued', 'running')`
   * and a `needs_human` job is NEITHER -- so while a job sat waiting for
   * her answer the line read "ApplyBot queue is empty." with the card for
   * that exact job a few pixels below it.
   *
   * MEASURED ON `main` BEFORE BUILDING, not inferred: rendering with one
   * paused job on the wire and the queue reporting 0/0 produced the
   * paused-job card AND "ApplyBot queue is empty." at the same time.
   *
   * These drive both endpoints through the server mock, the same way
   * c348eaa's tests do, because the number the line shows has to come from
   * what the section actually fetched -- deriving it any other way is how
   * the two could disagree again.
   */
  describe("a job waiting on the user is part of the queue (ticket 78a59aa)", () => {
    const oneApplicationBody: ListApplicationsResponse = {
      applications: [
        makeApplication({
          id: "app-1",
          company: "Acme",
          role: "Engineer",
          currentStatus: "backlog",
        }),
      ],
      pagination: { limit: 20, offset: 0, total: 1 },
    };

    function makePausedJob(jobId: string): unknown {
      return {
        jobId,
        applicationId: "app-1",
        summary: "ApplyBot needs one answer before it can fill this application in.",
        pausedAt: "2026-12-29T12:00:00.000Z",
        questions: [
          {
            id: `q-${jobId}`,
            ordinal: 1,
            questionText: "How many years of Kubernetes experience do you have?",
            controlKind: "text",
            options: null,
            structural: false,
            answer: null,
            answeredAt: null,
          },
        ],
        plan: null,
      };
    }

    /** Both ApplyBot reads, scripted per call and then sticking on the last entry. */
    function mockFetchWithPausedJobs(
      queueResponses: readonly { queuedCount: number; runningCount: number }[],
      needsInputResponses: readonly { jobs: unknown[] }[],
    ): ReturnType<typeof vi.fn> {
      let queueCall = 0;
      let needsInputCall = 0;
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          const response = queueResponses[Math.min(queueCall, queueResponses.length - 1)];
          queueCall += 1;
          return Promise.resolve(jsonResponse({ applicationIds: [], ...response }));
        }
        if (url.includes("/applybot/jobs/needs-input")) {
          const response =
            needsInputResponses[Math.min(needsInputCall, needsInputResponses.length - 1)];
          needsInputCall += 1;
          return Promise.resolve(jsonResponse(response));
        }
        if (url.includes("/applybot/jobs/") && url.includes("/resume")) {
          return Promise.resolve(jsonResponse({ status: "resumed" }));
        }
        return Promise.resolve(jsonResponse(oneApplicationBody));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    it("does not say the queue is empty while a job is waiting on the user -- THE defect this ticket turns on", async () => {
      // Exactly the state measured on `main`: nothing queued, nothing
      // running, one job paused on a question. `main` rendered the card
      // and "ApplyBot queue is empty." simultaneously.
      mockFetchWithPausedJobs(
        [{ queuedCount: 0, runningCount: 0 }],
        [{ jobs: [makePausedJob("job-1")] }],
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
      });
      const queueStatus = screen.getByTestId("applybot-queue-status");
      expect(queueStatus).toHaveTextContent("ApplyBot: 0 running, 0 queued, 1 waiting on you.");
      // The sentence that was false. Asserted as an absence as well as a
      // presence, because "empty" is the specific word that lied.
      expect(queueStatus).not.toHaveTextContent("empty");

      // And the two surfaces that contradicted each other now sit
      // together: the queue immediately above the cards it describes.
      const needsInput = screen.getByTestId("applybot-needs-input");
      expect(
        screen.getByTestId("applybot-queue").compareDocumentPosition(needsInput) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it("counts running, queued and waiting-on-you as three separate things in one line", async () => {
      mockFetchWithPausedJobs(
        [{ queuedCount: 2, runningCount: 1 }],
        [{ jobs: [makePausedJob("job-1"), makePausedJob("job-2")] }],
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 1 running, 2 queued, 2 waiting on you.",
        );
      });
      // queuedCount/runningCount are NOT redefined (c348eaa deliberately
      // did not redefine them either) -- the paused jobs are a third
      // number, and "busy" still means the bot is moving. Both rows'
      // buttons read busy here because 1 running + 2 queued is genuinely
      // busy, which is the pre-existing global rule, unchanged.
      for (const button of screen.getAllByTestId("apply-for-me-button")) {
        expect(button).toHaveTextContent(/^Add to ApplyBot queue$/);
      }
    });

    it("a paused job alone does not make the bot read as busy -- the third element is a count, not a redefinition", async () => {
      mockFetchWithPausedJobs(
        [{ queuedCount: 0, runningCount: 0 }],
        [{ jobs: [makePausedJob("job-1")] }],
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent("waiting on you");
      });
      // `isApplyBotBusy` answers "is the bot moving right now", and a job
      // stalled on a question means it is NOT. If the paused count had
      // been folded into queuedCount/runningCount instead of added
      // alongside them, this button would read busy.
      expect(screen.getByTestId("apply-for-me-button")).toHaveTextContent(/^Apply with ApplyBot$/);
    });

    it("a genuinely empty queue (nothing running, queued or waiting) now disappears entirely -- ticket 774e67a supersedes 633c31a's 'say so in words' for this panel", async () => {
      // 633c31a's "distinguish nothing-ran from nothing-happened" is why
      // the panel used to stay up and say "ApplyBot queue is empty." even
      // with nothing in the queue. Nicole, 2026-12-31, asked for exactly
      // that to go: "hide the whole red panel and the text ... unnecessary
      // clutter ... especially if people aren't using ApplyBot." So this
      // test now pins the opposite of what it used to: absence, not text.
      mockFetchWithPausedJobs([{ queuedCount: 0, runningCount: 0 }], [{ jobs: [] }]);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      await act(async () => {});

      expect(screen.queryByTestId("applybot-queue")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument();
    });

    it("renders nothing at all until the paused count is known too -- no flash of a false 'empty'", async () => {
      // The queue answers immediately with something NON-ZERO (queued: 1);
      // the paused list never resolves. If the `applyBotPausedCount !==
      // null` half of the guard were ever dropped, the sum below would
      // compute with `applyBotPausedCount` coerced to 0 (or, in a looser
      // refactor, simply omitted) and the panel would render "0 running, 1
      // queued, null waiting on you." while the paused read is still in
      // flight -- a wrong, premature reading, not the old (now-deleted)
      // "ApplyBot queue is empty." sentence this test used to guard
      // against. A ZERO queue fixture here cannot tell the two halves of
      // the guard apart: `applyBotQueue !== null` alone already hides the
      // panel when every count is zero (ticket 774e67a's own gate), so
      // dropping the paused half on top of that reddens nothing. Only a
      // non-zero queue isolates it (opus review fix, ticket 774e67a).
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: true }));
        }
        if (url.includes("/applybot/jobs/queue")) {
          return Promise.resolve(
            jsonResponse({ queuedCount: 1, runningCount: 0, applicationIds: [] }),
          );
        }
        if (url.includes("/applybot/jobs/needs-input")) {
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(jsonResponse(oneApplicationBody));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      await act(async () => {});
      expect(screen.queryByTestId("applybot-queue")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
    });

    it("a job that pauses while the page is open enters the line too, with no reload", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // c348eaa's own transition, read through the queue line this time:
        // the poll's LAST tick is the one that observes the pause, because
        // a needs_human job is what drains the counts to zero. Before this
        // ticket that tick is exactly where the line went silent.
        mockFetchWithPausedJobs(
          [
            { queuedCount: 0, runningCount: 1 },
            { queuedCount: 0, runningCount: 0 },
          ],
          [{ jobs: [] }, { jobs: [makePausedJob("job-1")] }],
        );

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 1 running, 0 queued, 0 waiting on you.",
          );
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(APPLYBOT_QUEUE_POLL_INTERVAL_MS);
        });

        await waitFor(() => {
          expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
            "ApplyBot: 0 running, 0 queued, 1 waiting on you.",
          );
        });
        expect(screen.getByTestId("applybot-paused-job-job-1")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("takes a resumed job back out of the line -- the count follows the cards in both directions", async () => {
      mockFetchWithPausedJobs(
        [{ queuedCount: 0, runningCount: 0 }],
        [{ jobs: [makePausedJob("job-1")] }],
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("applybot-queue-status")).toHaveTextContent(
          "ApplyBot: 0 running, 0 queued, 1 waiting on you.",
        );
      });

      fireEvent.click(screen.getByTestId("applybot-paused-job-toggle-job-1"));
      fireEvent.click(screen.getByTestId("applybot-resume-job-1"));

      // A resume removes the card locally, with no refetch -- so the line
      // has to follow that local removal, not a fresh server read. If it
      // were sourced from the queue endpoint it would still be reading
      // "1 waiting on you" with no card under it.
      await waitFor(() => {
        expect(screen.queryByTestId("applybot-paused-job-job-1")).not.toBeInTheDocument();
      });
      // Ticket 774e67a: once the count the resume just zeroed out locally
      // settles, the whole panel disappears rather than switching to
      // "ApplyBot queue is empty." -- same local-state following, new
      // outcome. Read immediately after the waitFor above resolves, same
      // timing discipline as before this ticket: `handleApplyBotPausedCount
      // Change`'s decrease branch (DashboardPage.tsx) restarts the queue
      // poll on exactly this transition, and this mock's queue/needs-input
      // arrays are both single-entry (sticking forever), so letting a
      // SECOND `waitFor` elapse here gives that restarted poll's response
      // time to land and re-report the same stale "still paused" reading --
      // a race in this test's mock, not a reflection of the real server.
      expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
      expect(screen.queryByTestId("applybot-queue")).not.toBeInTheDocument();
    });
  });

  describe("'Apply manually' button (ticket f33049c)", () => {
    it("renders as a real link that opens the job URL in a new tab, with noopener/noreferrer", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
            jobUrl: "https://jobs.example.com/acme/engineer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      const link = await screen.findByTestId("apply-manually-button");
      // A real <a>, not a button with a JS click handler -- verified via
      // the rendered element's own attributes, not just that a handler ran.
      expect(link.tagName).toBe("A");
      expect(link).toHaveAttribute("href", "https://jobs.example.com/acme/engineer");
      expect(link).toHaveAttribute("target", "_blank");
      // Both tokens required, in either order -- rel is a space-separated
      // attribute, not a single fixed string.
      const rel = link.getAttribute("rel")?.split(/\s+/) ?? [];
      expect(rel).toContain("noopener");
      expect(rel).toContain("noreferrer");
    });

    it("does not render when the application has no job URL", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
            jobUrl: null,
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("apply-manually-button")).not.toBeInTheDocument();
    });

    it("shows on a backlog row (not yet applied) but not on an applied row, even though both have a job URL", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Backlog Co",
            role: "A",
            currentStatus: "backlog",
            jobUrl: "https://jobs.example.com/1",
          }),
          makeApplication({
            id: "2",
            company: "Applied Co",
            role: "B",
            currentStatus: "applied",
            jobUrl: "https://jobs.example.com/2",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      const rows = screen.getAllByTestId("application-row");
      const rowByCompany = (company: string) =>
        rows.find((row) => row.textContent?.includes(company));

      expect(
        within(rowByCompany("Backlog Co") as HTMLElement).queryByTestId("apply-manually-button"),
      ).toBeInTheDocument();
      expect(
        within(rowByCompany("Applied Co") as HTMLElement).queryByTestId("apply-manually-button"),
      ).not.toBeInTheDocument();
    });

    it("shows on a needs_action row too -- the other member of APPLY_MANUALLY_STATUSES, not just backlog", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Needs Action Co",
            role: "A",
            currentStatus: "needs_action",
            jobUrl: "https://jobs.example.com/1",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-manually-button")).toBeInTheDocument();
      });
    });

    it("does not render when jobUrl is a javascript: URL (opus review, security finding) -- an otherwise-eligible row must not become a clickable script link", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
            jobUrl: "javascript:alert(document.cookie)",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("apply-manually-button")).not.toBeInTheDocument();
    });

    it("does not render for other non-http(s) schemes either (data:, vbscript:) -- the check is an allowlist of http(s), not a blocklist of javascript: alone", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "Data URL Co",
            role: "A",
            currentStatus: "backlog",
            jobUrl: "data:text/html,<script>alert(1)</script>",
          }),
          makeApplication({
            id: "2",
            company: "VBScript Co",
            role: "B",
            currentStatus: "backlog",
            jobUrl: "vbscript:msgbox(1)",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });
      expect(screen.queryByTestId("apply-manually-button")).not.toBeInTheDocument();
    });

    it("does not render when jobUrl is set but the row has no status yet (currentStatus: null) -- a URL alone isn't enough, the row must also be eligible", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "1",
            company: "No Status Co",
            role: "A",
            currentStatus: null,
            jobUrl: "https://jobs.example.com/1",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      expect(screen.queryByTestId("apply-manually-button")).not.toBeInTheDocument();
    });

    it("disappears once the row is marked 'Not interested' -- the row moves out of APPLY_MANUALLY_STATUSES, same as it leaving DISMISSIBLE_STATUSES", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({
            id: "app-1",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
            jobUrl: "https://jobs.example.com/acme/engineer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const dismissEvent: ApplicationStatusEventResponse = {
        id: "evt-1",
        status: "not_interested",
        detectedAt: "2026-01-02T00:00:00.000Z",
        source: "manual",
        rawNote: null,
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/not-interested")) {
          return Promise.resolve(jsonResponse(dismissEvent));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("apply-manually-button")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("not-interested-button"));

      // Ticket c811d4a (responsive, `cf8d191`): renders twice in jsdom (the
      // >=720px and <720px copies). One application row: pinned at
      // exactly 2 (opus re-review, non-blocking weakening #1).
      await waitFor(() => {
        expect(screen.getAllByText("Not interested").length).toBe(2);
      });
      expect(screen.queryByTestId("apply-manually-button")).not.toBeInTheDocument();
    });
  });

  describe("'Open job page' records a click without blocking navigation (ticket 2533436, Part 1)", () => {
    function makeSingleApplicationBody(): ListApplicationsResponse {
      return {
        applications: [
          makeApplication({
            id: "app-1",
            company: "Acme",
            role: "Engineer",
            currentStatus: "backlog",
            jobUrl: "https://jobs.example.com/acme/engineer",
          }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
    }

    it("fires POST /applications/:id/posting-clicks with surface=dashboard_row on click", async () => {
      const body = makeSingleApplicationBody();
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/posting-clicks")) {
          return Promise.resolve(jsonResponse({}, 201));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      const link = await screen.findByTestId("apply-manually-button");

      fireEvent.click(link);

      await waitFor(() => {
        const clickCalls = fetchMock.mock.calls.filter((call) =>
          String(call[0]).includes("/posting-clicks"),
        );
        expect(clickCalls).toHaveLength(1);
      });
      const [url, init] = fetchMock.mock.calls.find((call) =>
        String(call[0]).includes("/posting-clicks"),
      ) as [string, RequestInit];
      expect(url).toBe("/api/applications/app-1/posting-clicks");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ surface: "dashboard_row" });
    });

    // THE PROPERTY THE TICKET MOST CARES ABOUT: clicking the link must
    // still navigate -- i.e. the click's default action must not be
    // prevented -- REGARDLESS of whether the posting-click POST succeeds
    // or fails. `fireEvent.click`'s return value is exactly
    // `element.dispatchEvent(event)`'s: `false` if (and only if) the
    // event is cancelable (a click is) and some handler called
    // `preventDefault()`. This component's onClick never does, so this
    // must read `true` in every case below -- including the two where the
    // click-recording request itself fails, which is the scenario the
    // ticket calls out by name ("losing a click to a failed request is
    // acceptable... Navigation must happen even if the POST fails").
    //
    // CORRECTED after review (ticket 2533436): the `notPrevented` check
    // alone does not distinguish "the failure path was exercised and did
    // not block navigation" from "recordPostingClick was never called at
    // all" -- the reviewer proved this by mutating it to a no-op and
    // watching all three tests below still pass (only the earlier "fires
    // POST" test failed). So each test now ALSO asserts the mocked fetch
    // was actually invoked with the posting-clicks URL -- synchronously
    // checkable because `fetch(...)` is evaluated before the `await`
    // inside recordPostingClick suspends, so the call is already recorded
    // by the time `fireEvent.click` returns. That is what makes "does not
    // block navigation when the request REJECTS/answers 500" a claim
    // about THAT scenario, rather than a tautology true of any onClick
    // that touches nothing.
    it("does not block navigation when the posting-click request succeeds", async () => {
      const body = makeSingleApplicationBody();
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/posting-clicks")) {
          return Promise.resolve(jsonResponse({}, 201));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      const link = await screen.findByTestId("apply-manually-button");

      const notPrevented = fireEvent.click(link);

      expect(notPrevented).toBe(true);
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/posting-clicks"))).toBe(
        true,
      );
    });

    it("does not block navigation when the posting-click fetch REJECTS (offline, DNS, the API down)", async () => {
      const body = makeSingleApplicationBody();
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/posting-clicks")) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      const link = await screen.findByTestId("apply-manually-button");

      const notPrevented = fireEvent.click(link);

      expect(notPrevented).toBe(true);
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/posting-clicks"))).toBe(
        true,
      );
    });

    it("does not block navigation when the posting-click request answers a 500", async () => {
      const body = makeSingleApplicationBody();
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/posting-clicks")) {
          return Promise.resolve(jsonResponse({ error: "internal_error", message: "nope" }, 500));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      const link = await screen.findByTestId("apply-manually-button");

      const notPrevented = fireEvent.click(link);

      expect(notPrevented).toBe(true);
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/posting-clicks"))).toBe(
        true,
      );
    });

    it("still carries the real job URL as href -- this is an onClick side effect, not a redirect", async () => {
      const body = makeSingleApplicationBody();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/posting-clicks")) {
            return Promise.resolve(jsonResponse({}, 201));
          }
          return Promise.resolve(jsonResponse(body));
        }),
      );

      render(<DashboardPage />);
      const link = await screen.findByTestId("apply-manually-button");

      fireEvent.click(link);

      // The href is unchanged by the click, exactly as a plain external
      // link's would be -- nothing rewrote it to point at apps/api.
      expect(link).toHaveAttribute("href", "https://jobs.example.com/acme/engineer");
    });
  });

  describe("Run search now (ticket 8d8d3d1, epic c8d2314)", () => {
    const EMPTY_APPLICATIONS: ListApplicationsResponse = {
      applications: [],
      pagination: { limit: 20, offset: 0, total: 0 },
    };

    function makeSearchRun(
      overrides: Partial<SearchRunSummaryResponse> = {},
    ): SearchRunSummaryResponse {
      return {
        id: "run-1",
        triggeredBy: "manual",
        startedAt: "2026-12-07T10:00:00.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        newApplicationCount: 0,
        sources: {},
        error: null,
        ...overrides,
      };
    }

    function statusResponse(overrides: Partial<SearchStatusResponse> = {}): SearchStatusResponse {
      return { running: false, lastRun: null, ...overrides };
    }

    it("disables the button with a spinner immediately on click -- before the POST resolves -- while the rest of the dashboard stays interactive", async () => {
      let resolveRun: (() => void) | undefined;
      const runPromise = new Promise<Response>((resolve) => {
        resolveRun = () => resolve(jsonResponse({ started: true }, 202));
      });
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Acme", role: "Engineer", currentStatus: "applied" }),
          makeApplication({ id: "2", company: "Globex", role: "Designer", currentStatus: "offer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              titleInclude: ["Engineer"],
              nearLocations: [],
              remoteOk: false,
              dataSources: ["greenhouse"],
            }),
          );
        }
        if (url.includes("/search/run")) return runPromise;
        if (url.includes("/search/status")) {
          return Promise.resolve(jsonResponse(statusResponse()));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.click(screen.getByTestId("run-search-now-button"));

      // Disabled + spinner immediately -- no awaiting the POST's response.
      expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
      expect(screen.getByTestId("run-search-now-spinner")).toBeInTheDocument();
      // But the request genuinely fired.
      const runCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/search/run"));
      expect(runCall).toBeDefined();
      expect((runCall?.[1] as RequestInit | undefined)?.method).toBe("POST");

      // The rest of the dashboard -- status filter pills, the search box --
      // stays fully interactive while the search is in flight.
      fireEvent.click(screen.getByTestId("status-filter-offer"));
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Globex")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("status-filter-all"));
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      });

      fireEvent.change(screen.getByTestId("application-search"), { target: { value: "acme" } });
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByText("Acme")).toBeInTheDocument();

      // Let the pending request resolve so nothing is left dangling.
      resolveRun?.();
      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
      });
    });

    it("shows the last search's trigger type and timestamp even before the user has clicked anything this session", async () => {
      const lastRun = makeSearchRun({
        triggeredBy: "scheduled",
        startedAt: "2026-12-05T08:30:00.000Z",
        newApplicationCount: 0,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: ["Engineer"],
                nearLocations: [],
                remoteOk: false,
                dataSources: ["greenhouse"],
              }),
            );
          }
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse(statusResponse({ lastRun })));
          }
          return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
      });
      expect(screen.getByTestId("search-status-last-run").textContent).toMatch(/scheduled/i);
      expect(screen.getByTestId("search-status-last-run").textContent).toMatch(/found 0 new/i);
      expect(screen.queryByTestId("search-status-failed-sources")).not.toBeInTheDocument();
    });

    it("shows nothing extra when a completed run had no source failures", async () => {
      const lastRun = makeSearchRun({
        newApplicationCount: 3,
        sources: {
          lever: {
            foundCount: 5,
            matchedCount: 3,
            newCount: 3,
            failedCount: 0,
            postingErrors: [],
            error: null,
          },
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: ["Engineer"],
                nearLocations: [],
                remoteOk: false,
                dataSources: ["greenhouse"],
              }),
            );
          }
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse(statusResponse({ lastRun })));
          }
          return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("search-status-last-run").textContent).toMatch(/found 3 new/i);
      });
      // No failures -- nothing extra, not even an empty "0 failures" line.
      expect(screen.queryByTestId("search-status-failed-sources")).not.toBeInTheDocument();
    });

    it("shows a compact failed-sources list, naming only the sources that actually failed, when some did", async () => {
      const lastRun = makeSearchRun({
        newApplicationCount: 1,
        sources: {
          lever: {
            foundCount: 5,
            matchedCount: 3,
            newCount: 1,
            failedCount: 0,
            postingErrors: [],
            error: null,
          },
          workable: {
            foundCount: 0,
            matchedCount: 0,
            newCount: 0,
            failedCount: 0,
            postingErrors: [],
            error: "fetch_failed",
          },
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: ["Engineer"],
                nearLocations: [],
                remoteOk: false,
                dataSources: ["greenhouse"],
              }),
            );
          }
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse(statusResponse({ lastRun })));
          }
          return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
        }),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("search-status-failed-sources")).toBeInTheDocument();
      });
      const text = screen.getByTestId("search-status-failed-sources").textContent ?? "";
      expect(text).toMatch(/workable/i);
      expect(text).not.toMatch(/lever/i);
    });

    it("adds newly found applications to the list without a manual reload once a completed run reports them", async () => {
      const initialApplications: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "existing", company: "Existing Co", role: "Engineer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const refreshedApplications: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "existing", company: "Existing Co", role: "Engineer" }),
          makeApplication({ id: "new-1", company: "Brand New Co", role: "Found By Search" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      const completedRun = makeSearchRun({ newApplicationCount: 1 });
      // First GET /search/status (mount) says nothing running; after the
      // click, the first poll check catches it mid-run, and the second
      // catches it completed.
      const statusSequence: SearchStatusResponse[] = [
        statusResponse({ running: false, lastRun: null }),
        statusResponse({ running: true, lastRun: null }),
        statusResponse({ running: false, lastRun: completedRun }),
      ];
      let statusCallIndex = 0;
      let applicationsCallCount = 0;

      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              titleInclude: ["Engineer"],
              nearLocations: [],
              remoteOk: false,
              dataSources: ["greenhouse"],
            }),
          );
        }
        if (url.includes("/search/run")) {
          return Promise.resolve(jsonResponse({ started: true }, 202));
        }
        if (url.includes("/search/status")) {
          const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
          statusCallIndex += 1;
          return Promise.resolve(jsonResponse(next));
        }
        if (url.includes("/applications") && !url.includes("/tailored-resume")) {
          applicationsCallCount += 1;
          return Promise.resolve(
            jsonResponse(applicationsCallCount === 1 ? initialApplications : refreshedApplications),
          );
        }
        return Promise.resolve(new Response(null, { status: 401 }));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByText("Existing Co")).toBeInTheDocument();
      });
      expect(screen.queryByText("Brand New Co")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("run-search-now-button"));

      await waitFor(
        () => {
          expect(screen.getByText("Brand New Co")).toBeInTheDocument();
        },
        { timeout: 5000 },
      );
      expect(applicationsCallCount).toBeGreaterThanOrEqual(2);
      // The run completed -- the button re-enables and the status area
      // reflects it.
      expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
      expect(screen.getByTestId("search-status-last-run").textContent).toMatch(/found 1 new/i);
    });

    it("handles a 409 (search already running, e.g. from another tab/session) gracefully: polls instead of showing an error", async () => {
      const completedRun = makeSearchRun({ newApplicationCount: 2 });
      const statusSequence: SearchStatusResponse[] = [
        statusResponse({ running: false, lastRun: null }),
        statusResponse({ running: true, lastRun: null }),
        statusResponse({ running: false, lastRun: completedRun }),
      ];
      let statusCallIndex = 0;

      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              titleInclude: ["Engineer"],
              nearLocations: [],
              remoteOk: false,
              dataSources: ["greenhouse"],
            }),
          );
        }
        if (url.includes("/search/run")) {
          return Promise.resolve(
            jsonResponse({ error: "search_already_running", message: "already running" }, 409),
          );
        }
        if (url.includes("/search/status")) {
          const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
          statusCallIndex += 1;
          return Promise.resolve(jsonResponse(next));
        }
        return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("run-search-now-button"));

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
      });
      expect(screen.queryByTestId("search-trigger-error")).not.toBeInTheDocument();

      await waitFor(
        () => {
          expect(screen.getByTestId("search-status-last-run").textContent).toMatch(/found 2 new/i);
        },
        { timeout: 5000 },
      );
      expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
      expect(screen.queryByTestId("search-trigger-error")).not.toBeInTheDocument();
    });

    it("shows an inline error, and re-enables the button, when the trigger fails for a reason other than 'already running'", async () => {
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              titleInclude: ["Engineer"],
              nearLocations: [],
              remoteOk: false,
              dataSources: ["greenhouse"],
            }),
          );
        }
        if (url.includes("/search/run")) {
          return Promise.resolve(new Response(null, { status: 500 }));
        }
        if (url.includes("/search/status")) {
          return Promise.resolve(jsonResponse(statusResponse()));
        }
        return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId("run-search-now-button"));

      await waitFor(() => {
        expect(screen.getByTestId("search-trigger-error")).toBeInTheDocument();
      });
      expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
    });

    it("polls boundedly -- stops and re-enables the button at the established schedule's limit, rather than polling forever, when a run never completes", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // First call (on mount) says nothing is running; every call after
        // that (all from the click-triggered poll loop) says one still is,
        // and never flips to false -- the run never completes.
        const statusSequence: SearchStatusResponse[] = [
          statusResponse({ running: false, lastRun: null }),
          statusResponse({ running: true, lastRun: null }),
        ];
        let statusCallCount = 0;

        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: ["Engineer"],
                nearLocations: [],
                remoteOk: false,
                dataSources: ["greenhouse"],
              }),
            );
          }
          if (url.includes("/search/run")) {
            return Promise.resolve(jsonResponse({ started: true }, 202));
          }
          if (url.includes("/search/status")) {
            const next = statusSequence[Math.min(statusCallCount, statusSequence.length - 1)];
            statusCallCount += 1;
            return Promise.resolve(jsonResponse(next));
          }
          return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
        });
        // The mount-time check above is the one call so far.
        expect(statusCallCount).toBe(1);

        fireEvent.click(screen.getByTestId("run-search-now-button"));

        await waitFor(() => {
          expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
        });

        const totalDelayMs = SEARCH_STATUS_POLL_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(totalDelayMs + 5000);
        });

        await waitFor(() => {
          expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
        });

        // Exactly the mount check, plus one immediate poll check and one
        // more per scheduled retry -- never more, however long the run
        // actually keeps going server-side.
        expect(statusCallCount).toBe(1 + (1 + SEARCH_STATUS_POLL_DELAYS_MS.length));

        // Nothing here claims the run completed -- no status area at all,
        // since lastRun was never non-null.
        expect(screen.queryByTestId("search-status")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    describe("8d8d3d1 re-review fixes", () => {
      it("starts the button disabled (with the spinner), not just after a click, when GET /search/status already reports a run in progress on mount", async () => {
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: ["Engineer"],
                nearLocations: [],
                remoteOk: false,
                dataSources: ["greenhouse"],
              }),
            );
          }
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse(statusResponse({ running: true, lastRun: null })));
          }
          return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
        });
        expect(screen.getByTestId("run-search-now-spinner")).toBeInTheDocument();

        // Nothing was clicked -- this is purely the mount-time status
        // check finding a run already in progress (most plausibly another
        // tab/session for this account) and starting its own poll loop.
        const runCall = fetchMock.mock.calls.find((call) =>
          String(call[0]).includes("/search/run"),
        );
        expect(runCall).toBeUndefined();
      });

      it("stops polling and fires no further requests once unmounted mid-poll (the generation-based cancellation mechanism)", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              // Always reports a run in progress -- this test is about
              // unmounting stopping the poll loop, not the run completing
              // on its own.
              return Promise.resolve(
                jsonResponse(statusResponse({ running: true, lastRun: null })),
              );
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          vi.stubGlobal("fetch", fetchMock);

          // Ticket f75fcd9: count requests to THIS poll loop's own endpoint
          // only, not the page's total request count. The total is fragile
          // by construction -- DashboardPage fires several OTHER one-shot
          // mount-time fetches (session, preferences, the applybot queue,
          // ApplyBotNeedsInputSection's own needs-input check, ...) whose
          // React-effect flush timing relative to this test's `waitFor` is
          // not something this test is about, and is not even stable
          // across identical runs (ApplyBotNeedsInputSection's passive
          // effect has been observed to flush either before the snapshot
          // below or as a side effect of `unmount()` itself forcing a final
          // flush of still-pending effects). Any one of those -- including
          // one none of today's four tickets touch -- can shift the
          // absolute total by exactly one and fail this test for a reason
          // that has nothing to do with whether polling actually stopped.
          // Scoping to `/search/status` makes the assertion about the one
          // thing this test exists to guard: this endpoint, specifically,
          // gets no further requests once unmounted.
          function searchStatusCallCount() {
            return fetchMock.mock.calls.filter(([input]) =>
              String(input).includes("/search/status"),
            ).length;
          }

          const { unmount } = render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          });

          const searchStatusCallsAtUnmount = searchStatusCallCount();
          expect(searchStatusCallsAtUnmount).toBeGreaterThan(0);

          unmount();

          // Advance well past several scheduled poll delays (and the
          // pending setTimeout the poll loop was waiting on when it was
          // unmounted) -- if cancellation weren't working, this would
          // fire more /search/status calls.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(120000);
          });

          expect(searchStatusCallCount()).toBe(searchStatusCallsAtUnmount);
        } finally {
          vi.useRealTimers();
        }
      });

      it("loads the last run and the button correctly re-enables after a completed run when rendered inside React's own <StrictMode> (regression test for the unmountedRef StrictMode bug)", async () => {
        const lastRun = makeSearchRun({ newApplicationCount: 4 });
        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: ["Engineer"],
                nearLocations: [],
                remoteOk: false,
                dataSources: ["greenhouse"],
              }),
            );
          }
          if (url.includes("/search/run")) {
            return Promise.resolve(jsonResponse({ started: true }, 202));
          }
          if (url.includes("/search/status")) {
            return Promise.resolve(jsonResponse(statusResponse({ running: false, lastRun })));
          }
          return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(
          <StrictMode>
            <DashboardPage />
          </StrictMode>,
        );

        // Bug #1 regression: under the old sticky `unmountedRef` boolean,
        // StrictMode's dev-only mount -> cleanup -> remount cycle flipped
        // it to `true` on the phantom first cleanup and never reset it --
        // so the REAL (second) mount's own mount-time GET /search/status
        // response was discarded by `loadSearchStatus`'s
        // `unmountedRef.current` check, and this would never appear.
        await waitFor(() => {
          expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
        });
        expect(screen.getByTestId("search-status-last-run").textContent).toMatch(/found 4 new/i);

        // Also exercises the click path under StrictMode: under the old
        // bug, handleRunSearchNow returned right after
        // `await runSearchNow()` without ever calling
        // `setSearchTriggering(false)` (because `unmountedRef.current`
        // was permanently `true`) -- the button would stay
        // disabled/spinning forever, no poll loop, no refetch.
        fireEvent.click(screen.getByTestId("run-search-now-button"));
        expect(screen.getByTestId("run-search-now-button")).toBeDisabled();

        await waitFor(() => {
          expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
        });
      });

      it("shows a 'Search failed' line, not a normal-looking empty summary, when the last completed run had a run-level failure", async () => {
        const lastRun = makeSearchRun({ newApplicationCount: 0, error: "user_deleted_mid_run" });
        vi.stubGlobal(
          "fetch",
          vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(jsonResponse(statusResponse({ lastRun })));
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          }),
        );

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
        });
        const text = screen.getByTestId("search-status-last-run").textContent ?? "";
        expect(text).toMatch(/search failed/i);
        // Must not ALSO claim "Found 0 new" -- that would read as a
        // normal, successful, empty run rather than a run that failed
        // outright.
        expect(text).not.toMatch(/found 0 new/i);
      });

      it("resolves the click-before-mount-status-check race with only one poll loop, not two, and no duplicate refetches", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          let resolveMountStatus: (() => void) | undefined;
          // Deliberately resolves with `running: true` -- the exact shape
          // that WOULD start a second poll loop (via its own
          // `startPollLoop` call) if the single-flight guard weren't
          // there. A `running: false` response wouldn't exercise the
          // guard at all (loadSearchStatus only ever calls
          // `startPollLoop` when `running` is true), so it wouldn't
          // actually distinguish the fix from its absence.
          const mountStatusPromise = new Promise<Response>((resolve) => {
            resolveMountStatus = () =>
              resolve(jsonResponse(statusResponse({ running: true, lastRun: null })));
          });

          const completedRun = makeSearchRun({ newApplicationCount: 2 });
          // Calls after the (deliberately held-open) mount-time check
          // belong to the click's own poll loop: first "still running",
          // then "completed".
          const pollSequence: SearchStatusResponse[] = [
            statusResponse({ running: true, lastRun: null }),
            statusResponse({ running: false, lastRun: completedRun }),
          ];
          let statusCallCount = 0;
          let applicationsCallCount = 0;

          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/run")) {
              return Promise.resolve(jsonResponse({ started: true }, 202));
            }
            if (url.includes("/search/status")) {
              statusCallCount += 1;
              if (statusCallCount === 1) {
                // The mount-time check -- deliberately held open so the
                // click below fires, and its own poll loop takes over,
                // BEFORE this ever resolves.
                return mountStatusPromise;
              }
              const next = pollSequence[Math.min(statusCallCount - 2, pollSequence.length - 1)];
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
          });
          // The mount-time check has fired (and is being held open) but
          // has not resolved yet.
          expect(statusCallCount).toBe(1);

          fireEvent.click(screen.getByTestId("run-search-now-button"));

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          });
          // The click's own loop has made its first (immediate) check.
          expect(statusCallCount).toBe(2);

          // Now let the stale mount-time response resolve, well after the
          // click's own loop has already taken over -- this is the exact
          // race: a slow mount-time response arriving after a newer loop
          // is already authoritative. Under the single-flight guard this
          // is a no-op; without it, this starts a SECOND loop (the
          // mutation this test must catch).
          resolveMountStatus?.();
          await act(async () => {
            // Flush the microtasks loadSearchStatus's resumed
            // continuation needs (its own await, then any state
            // updates/second `startPollLoop` call) before advancing
            // timers below.
            await Promise.resolve();
            await Promise.resolve();
          });

          // Advance past the click's own loop's scheduled retry delay --
          // its only remaining scheduled work. If a second, duplicate
          // loop were also running (the bug this guards against), it
          // would ALSO have made its own immediate check by now (no
          // delay before a loop's first check), inflating both counts
          // below.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(SEARCH_STATUS_POLL_DELAYS_MS[0] + 500);
          });

          await waitFor(() => {
            expect(screen.getByTestId("search-status-last-run").textContent).toMatch(
              /found 2 new/i,
            );
          });
          expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();

          // Exactly one poll loop ran end-to-end: the held mount check
          // (1) + the click's own loop's two checks (2) = 3 total
          // /search/status calls -- not more, which a second, duplicate
          // loop (one started by the click, one by the stale mount
          // response) would produce.
          expect(statusCallCount).toBe(3);
          // One load on mount, one refetch once the run completed -- not
          // a second, redundant refetch from a duplicate loop.
          expect(applicationsCallCount).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps the button disabled through the entire post-completion refetch, not just until the run is known to be done (8d8d3d1 second re-review, finding #1)", async () => {
        const initialApplications: ListApplicationsResponse = {
          applications: [
            makeApplication({ id: "existing", company: "Existing Co", role: "Engineer" }),
          ],
          pagination: { limit: 20, offset: 0, total: 1 },
        };
        const refreshedApplications: ListApplicationsResponse = {
          applications: [
            makeApplication({ id: "existing", company: "Existing Co", role: "Engineer" }),
            makeApplication({ id: "new-1", company: "Brand New Co", role: "Found By Search" }),
          ],
          pagination: { limit: 20, offset: 0, total: 2 },
        };
        const completedRun = makeSearchRun({ newApplicationCount: 1 });

        // Held open deliberately: this is the exact window the bug lives
        // in -- between "the poll loop knows the run is done" and "the
        // post-completion refetch has actually resolved."
        let resolveRefetch: (() => void) | undefined;
        const refetchPromise = new Promise<Response>((resolve) => {
          resolveRefetch = () => resolve(jsonResponse(refreshedApplications));
        });

        let runCallCount = 0;
        let statusCallCount = 0;
        let applicationsCallCount = 0;

        const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: ["Engineer"],
                nearLocations: [],
                remoteOk: false,
                dataSources: ["greenhouse"],
              }),
            );
          }
          if (url.includes("/search/run")) {
            runCallCount += 1;
            return Promise.resolve(jsonResponse({ started: true }, 202));
          }
          if (url.includes("/search/status")) {
            statusCallCount += 1;
            // Call 1 is the mount-time check (nothing running yet). Call 2
            // is the click's own poll loop finding the run ALREADY
            // complete on its first, immediate check -- the simplest shape
            // that reaches the completion branch without needing fake
            // timers. Any later call (the re-enabled button's own fresh
            // click, at the end of this test) gets the same "already
            // done" shape.
            if (statusCallCount === 1) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            return Promise.resolve(
              jsonResponse(statusResponse({ running: false, lastRun: completedRun })),
            );
          }
          if (url.includes("/applications") && !url.includes("/tailored-resume")) {
            applicationsCallCount += 1;
            // Call 1 is the page's initial load, which resolves right
            // away. Call 2 (and any later call) is the post-completion
            // refetch inside pollSearchStatus -- held open so this test
            // can observe the window between "run known done" and "refetch
            // actually finished."
            if (applicationsCallCount === 1) {
              return Promise.resolve(jsonResponse(initialApplications));
            }
            return refetchPromise;
          }
          return Promise.resolve(new Response(null, { status: 401 }));
        });
        vi.stubGlobal("fetch", fetchMock);

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByText("Existing Co")).toBeInTheDocument();
        });

        fireEvent.click(screen.getByTestId("run-search-now-button"));

        // The run is reported complete, and the status line updates
        // immediately -- preserved from before this fix, since
        // `setLastSearchRun` still runs before the refetch, not after.
        await waitFor(() => {
          expect(screen.getByTestId("search-status-last-run").textContent).toMatch(/found 1 new/i);
        });
        expect(applicationsCallCount).toBe(2);
        expect(runCallCount).toBe(1);

        // THE RACE: the button must stay disabled for the entire refetch
        // above, not just up to the point the run was known to be done --
        // `pollLoopActiveRef` isn't released until the `finally` block,
        // AFTER this same refetch, so releasing the button any earlier
        // reopens a window where a click fires a REAL second
        // POST /search/run while `startPollLoop` silently no-ops against
        // the still-held guard: a genuine server-side run with nothing on
        // screen to show it.
        expect(screen.getByTestId("run-search-now-button")).toBeDisabled();

        fireEvent.click(screen.getByTestId("run-search-now-button"));
        // No-op: the button is still disabled and the guard is still held,
        // so neither a second run nor a second poll/status check happens.
        expect(runCallCount).toBe(1);
        expect(statusCallCount).toBe(2);

        // Only once the held-open refetch actually resolves should the
        // button re-enable and the guard release.
        resolveRefetch?.();

        await waitFor(() => {
          expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
        });
        expect(screen.getByText("Brand New Co")).toBeInTheDocument();

        // Now that the guard has genuinely released, a fresh click starts
        // exactly one new run -- not zero (stuck forever) and not an
        // orphaned extra from the earlier, blocked click sneaking through
        // once the guard opened.
        fireEvent.click(screen.getByTestId("run-search-now-button"));
        await waitFor(() => {
          expect(runCallCount).toBe(2);
        });
      });
    });

    describe("live-updates the application list while a run is in progress (ticket da2262c)", () => {
      it("refetches the application list at least once while GET /search/status reports running: true across multiple poll ticks, not only at the final completion tick", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              // Always reports a run in progress -- the mount-time check
              // itself finds this and starts the poll loop with no click
              // needed (same shape as the "fires no further requests once
              // unmounted mid-poll" test above), so this test is purely
              // about what happens WHILE that loop keeps ticking.
              return Promise.resolve(
                jsonResponse(statusResponse({ running: true, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          });
          // Just the page's own initial-mount-time load so far -- the poll
          // loop's first (immediate) tick deliberately does not also
          // refetch applications (see APPLICATIONS_REFETCH_EVERY_N_POLLS's
          // doc comment: nothing has had time to change yet at that exact
          // instant).
          const callsAtMount = applicationsCallCount;
          expect(callsAtMount).toBe(1);

          // Advance past the loop's first two scheduled retries (attempt 1
          // and attempt 2) while the run keeps reporting `running: true`
          // the whole time -- attempt 2 is this cadence's first periodic
          // refetch point.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(
              SEARCH_STATUS_POLL_DELAYS_MS[0] + SEARCH_STATUS_POLL_DELAYS_MS[1] + 500,
            );
          });

          // More than just the initial load -- a genuine mid-run refetch
          // happened while the status was still `running: true`, not only
          // at some eventual completion tick (there isn't one in this
          // test -- the run never completes).
          expect(applicationsCallCount).toBeGreaterThan(callsAtMount);

          // GET /search/status itself must still be the ONLY thing
          // driving this -- no second, independent polling timer was
          // introduced. (Covered structurally by this test even passing
          // at all: the new refetch only ever fires from inside
          // pollSearchStatus's own loop.)
        } finally {
          vi.useRealTimers();
        }
      });

      it("does not double-fetch the application list right at the exact tick a run finishes, even when that tick would otherwise also be a periodic in-progress refetch point", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const completedRun = makeSearchRun({ newApplicationCount: 3 });
          // Call 1 (mount): nothing running. Calls 2 and 3 (the click's own
          // poll loop, attempts 0 and 1): still running. Call 4 (attempt 2
          // -- an EVEN, non-zero attempt, i.e. exactly the tick that would
          // otherwise trigger this ticket's periodic in-progress refetch):
          // the run has just finished. This is deliberately the same
          // attempt number the periodic refetch would fire on, to prove
          // the completion branch's own refetch (pre-existing, 8d8d3d1)
          // and the new periodic one don't BOTH fire for that one tick.
          const statusSequence: SearchStatusResponse[] = [
            statusResponse({ running: false, lastRun: null }),
            statusResponse({ running: true, lastRun: null }),
            statusResponse({ running: true, lastRun: null }),
            statusResponse({ running: false, lastRun: completedRun }),
          ];
          let statusCallIndex = 0;
          let applicationsCallCount = 0;

          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/run")) {
              return Promise.resolve(jsonResponse({ started: true }, 202));
            }
            if (url.includes("/search/status")) {
              const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
              statusCallIndex += 1;
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
          });
          expect(applicationsCallCount).toBe(1);

          fireEvent.click(screen.getByTestId("run-search-now-button"));

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          });

          await act(async () => {
            await vi.advanceTimersByTimeAsync(
              SEARCH_STATUS_POLL_DELAYS_MS[0] + SEARCH_STATUS_POLL_DELAYS_MS[1] + 500,
            );
          });

          await waitFor(() => {
            expect(screen.getByTestId("search-status-last-run").textContent).toMatch(
              /found 3 new/i,
            );
          });
          expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();

          // Exactly 2: the initial mount-time load, plus ONE completion
          // refetch -- not a second, redundant one from the periodic
          // in-progress mechanism firing on the very same tick.
          expect(applicationsCallCount).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("stops refetching the application list once unmounted mid-run, same cancellation mechanism the status poll loop itself already uses", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              // Always reports a run in progress -- this test is about
              // unmounting stopping the NEW periodic refetch, not the run
              // completing on its own (same posture as the pre-existing
              // "fires no further requests once unmounted mid-poll" test
              // above, but asserting on GET /applications specifically).
              return Promise.resolve(
                jsonResponse(statusResponse({ running: true, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          vi.stubGlobal("fetch", fetchMock);

          const { unmount } = render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          });

          // Let the loop genuinely pass its first periodic refetch point
          // (attempt 2) WHILE STILL MOUNTED, so the later assertion is a
          // real test of cancellation stopping something that was
          // actually happening -- not just an absence of activity that
          // was never going to happen in this window anyway.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(
              SEARCH_STATUS_POLL_DELAYS_MS[0] + SEARCH_STATUS_POLL_DELAYS_MS[1] + 500,
            );
          });
          const callsBeforeUnmount = applicationsCallCount;
          expect(callsBeforeUnmount).toBeGreaterThan(1);

          unmount();

          // Advance well past several more scheduled periodic-refetch
          // points -- if the new refetch didn't respect the same
          // generation-based cancellation the status poll loop already
          // uses, this would fire more GET /applications calls.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(120000);
          });

          expect(applicationsCallCount).toBe(callsBeforeUnmount);
        } finally {
          vi.useRealTimers();
        }
      });

      it("does no post-refetch work once unmounted while a periodic refetch is itself still in flight (the generation check after its await, not just the next poll timer)", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          let statusCallCount = 0;
          let applicationsCallCount = 0;
          // Held open: the periodic in-progress refetch's response is not
          // delivered until the test says so, which is after unmount.
          let resolvePeriodicRefetch: (() => void) | undefined;
          const periodicRefetchResponse = new Promise<Response>((resolve) => {
            resolvePeriodicRefetch = () => resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              statusCallCount += 1;
              return Promise.resolve(
                jsonResponse(statusResponse({ running: true, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
              // Call 1 is the page's own mount-time load and resolves
              // normally. Call 2 is the first periodic in-progress refetch
              // (attempt 2) and stays pending.
              return applicationsCallCount === 1
                ? Promise.resolve(jsonResponse(EMPTY_APPLICATIONS))
                : periodicRefetchResponse;
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          vi.stubGlobal("fetch", fetchMock);

          const { unmount } = render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          });

          // Advance to attempt 2, where the periodic refetch fires and then
          // hangs. Confirm it really is in flight before unmounting.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(
              SEARCH_STATUS_POLL_DELAYS_MS[0] + SEARCH_STATUS_POLL_DELAYS_MS[1] + 500,
            );
          });
          expect(applicationsCallCount).toBe(2);

          unmount();
          const statusCallsAtUnmount = statusCallCount;
          const applicationsCallsAtUnmount = applicationsCallCount;
          const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

          // The in-flight refetch now resolves AFTER unmount. Its
          // post-await generation check must stop the loop from scheduling
          // another poll timer or doing any further work.
          await act(async () => {
            resolvePeriodicRefetch?.();
            await vi.advanceTimersByTimeAsync(100);
          });
          expect(setTimeoutSpy).not.toHaveBeenCalled();
          setTimeoutSpy.mockRestore();

          // Then advance well past every remaining poll and refetch point.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(120000);
          });

          expect(statusCallCount).toBe(statusCallsAtUnmount);
          expect(applicationsCallCount).toBe(applicationsCallsAtUnmount);
        } finally {
          vi.useRealTimers();
        }
      });

      it("renders a newly found application in the list WHILE the run is still in progress (button still disabled), proving the periodic refetch's data is applied, not merely fetched", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          let applicationsCallCount = 0;
          const midRunApplications: ListApplicationsResponse = {
            applications: [
              makeApplication({ id: "mid-run-1", company: "Mid-Run Co", role: "Found Mid Run" }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              // Run never completes during this test, so the only way the
              // new row can appear is via the periodic in-progress refetch.
              return Promise.resolve(
                jsonResponse(statusResponse({ running: true, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
              // Call 1 (mount) is empty. The periodic refetch (call 2+)
              // returns the new row.
              return Promise.resolve(
                jsonResponse(applicationsCallCount === 1 ? EMPTY_APPLICATIONS : midRunApplications),
              );
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          });
          expect(screen.queryByText("Mid-Run Co")).not.toBeInTheDocument();

          await act(async () => {
            await vi.advanceTimersByTimeAsync(
              SEARCH_STATUS_POLL_DELAYS_MS[0] + SEARCH_STATUS_POLL_DELAYS_MS[1] + 500,
            );
          });

          // The new row is visible in the list...
          await waitFor(() => {
            expect(screen.getByText("Mid-Run Co")).toBeInTheDocument();
          });
          expect(applicationsCallCount).toBeGreaterThanOrEqual(2);
          // ...while the run is still shown as in progress.
          expect(screen.getByTestId("run-search-now-button")).toBeDisabled();
          expect(screen.getByTestId("run-search-now-spinner")).toBeInTheDocument();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    describe("score refetch loop: keeps refetching while scores are outstanding, independent of the search run (ticket 8535a56)", () => {
      /** Every test below uses this for GET /preferences. */
      function preferencesResponse() {
        return jsonResponse({
          configured: true,
          titleInclude: ["Engineer"],
          nearLocations: [],
          remoteOk: false,
          dataSources: ["greenhouse"],
        });
      }

      /**
       * Advances fake timers by `totalMs`, but in `chunkMs`-sized steps,
       * each inside its own `act()`. Only the 600,000ms-scale backstop
       * test below needs this -- every other test here advances a small
       * handful of SCORE_REFETCH_INTERVAL_MS ticks in one single
       * `vi.advanceTimersByTimeAsync` call, same as every other poll-loop
       * test in this file. A single multi-hundred-thousand-ms jump in one
       * call, with `shouldAdvanceTime: true`, lets React's own effect-flush
       * scheduling (itself timer-based, and therefore itself inside this
       * same fake clock) fall arbitrarily far behind a tight loop's
       * repeated `setApplications` calls -- observed directly in this
       * test as a `useEffect` run clocking in tens of SECONDS after the
       * `setApplications` call that should have triggered it. Smaller
       * chunks, each flushed via its own `act()`, keep React's effects
       * caught up with the fake clock throughout.
       */
      async function advanceInChunks(totalMs: number, chunkMs: number) {
        let advanced = 0;
        while (advanced < totalMs) {
          const step = Math.min(chunkMs, totalMs - advanced);
          await act(async () => {
            await vi.advanceTimersByTimeAsync(step);
          });
          advanced += step;
        }
      }

      it("shows a score written AFTER the search run completes, with no reload -- pollSearchStatus's own loop has already stopped by then", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const completedRun = makeSearchRun({ newApplicationCount: 0 });
          // Mirrors the ticket's own dogfooding evidence exactly: the run
          // completes while the (application, resume) pair is STILL
          // unscored (matchScore: null) -- scoring is a separate process
          // that outlives the run, so the completion refetch's own
          // response can perfectly well still show "Scoring...".
          const unscored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [
                  makeResumeScore({ resumeId: "r1", resumeName: "Resume A", matchScore: null }),
                ],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };
          // The SAME pair, now scored -- what the loop this ticket adds
          // must pick up on its own, with no reload.
          const scored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [
                  makeResumeScore({
                    resumeId: "r1",
                    resumeName: "Resume A",
                    matchScore: 87,
                    scoredAt: "2026-12-16T01:00:00.000Z",
                  }),
                ],
                bestMatchScore: 87,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          const statusSequence: SearchStatusResponse[] = [
            statusResponse({ running: true, lastRun: null }), // mount-time check
            statusResponse({ running: true, lastRun: null }), // pollSearchStatus attempt 0
            statusResponse({ running: false, lastRun: completedRun }), // attempt 1: run finishes
          ];
          let statusCallIndex = 0;
          let applicationsCallCount = 0;

          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
              statusCallIndex += 1;
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
              // Call 1: the page's own mount-time load. Call 2:
              // pollSearchStatus's completion refetch, issued the instant
              // the run is found finished. Both still unscored -- matching
              // the ticket's evidence that scoring lags run completion.
              // Call 3+ is this ticket's own new loop, by which point the
              // pair has scored.
              return Promise.resolve(jsonResponse(applicationsCallCount <= 2 ? unscored : scored));
            }
            return Promise.resolve(jsonResponse(unscored));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });

          // Advance past pollSearchStatus's attempt-0 wait so attempt 1
          // finds the run finished -- its own completion refetch fires
          // here, and the pair is STILL unscored at this exact moment.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(SEARCH_STATUS_POLL_DELAYS_MS[0] + 500);
          });

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
          });
          // The run is over, pollSearchStatus's own loop has stopped (the
          // button re-enabled proves it), and the score is STILL shown as
          // pending -- exactly the moment Nicole was looking at.
          expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          expect(applicationsCallCount).toBe(2);

          // Advance past this ticket's OWN loop's first tick --
          // SCORE_REFETCH_INTERVAL_MS, nothing to do with
          // SEARCH_STATUS_POLL_DELAYS_MS or pollSearchStatus at all.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS + 500);
          });

          // The score appears with NO reload -- this is the ticket's core
          // acceptance criterion, not the weaker "already scored at mount"
          // case.
          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-number")).toHaveTextContent("87%");
          });
          expect(screen.queryByTestId("resume-score-bar-pending")).not.toBeInTheDocument();
          expect(applicationsCallCount).toBe(3);

          // And it stops polling once scored -- advancing well past
          // several more would-be ticks makes no further requests.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS * 5);
          });
          expect(applicationsCallCount).toBe(3);
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps polling as long as ANY checked pair remains unscored, and stops only once every pair has a score", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const oneScoredOnePending: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-a",
                company: "A Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: 70 })],
                bestMatchScore: 70,
              }),
              makeApplication({
                id: "app-b",
                company: "B Co",
                role: "Designer",
                resumeScores: [makeResumeScore({ resumeId: "r2", matchScore: null })],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 2 },
          };
          const bothScored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-a",
                company: "A Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: 70 })],
                bestMatchScore: 70,
              }),
              makeApplication({
                id: "app-b",
                company: "B Co",
                role: "Designer",
                resumeScores: [makeResumeScore({ resumeId: "r2", matchScore: 55 })],
                bestMatchScore: 55,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 2 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
              // Call 1 (mount) and call 2 (this loop's first tick) still
              // show app-b unscored. Call 3 (second tick) is fully scored.
              return Promise.resolve(
                jsonResponse(applicationsCallCount < 3 ? oneScoredOnePending : bothScored),
              );
            }
            return Promise.resolve(jsonResponse(oneScoredOnePending));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getAllByTestId("resume-score-bar-pending")).toHaveLength(1);
          });
          expect(applicationsCallCount).toBe(1);

          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS + 500);
          });
          // One pair still outstanding -- the loop must keep going, not
          // stop just because SOME pair scored.
          expect(applicationsCallCount).toBe(2);
          expect(screen.getAllByTestId("resume-score-bar-pending")).toHaveLength(1);

          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS + 500);
          });
          // Now every pair is scored -- the loop stops.
          await waitFor(() => {
            expect(screen.queryByTestId("resume-score-bar-pending")).not.toBeInTheDocument();
          });
          expect(applicationsCallCount).toBe(3);

          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS * 10);
          });
          expect(applicationsCallCount).toBe(3);
        } finally {
          vi.useRealTimers();
        }
      });

      it("never starts the loop at all when every checked pair is already scored at mount (no search run involved)", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const fullyScored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: 92 })],
                bestMatchScore: 92,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(fullyScored));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-number")).toHaveTextContent("92%");
          });
          expect(applicationsCallCount).toBe(1);

          // A fully-scored dashboard must never poll on its own -- ticket
          // 8535a56's explicit "do not leave a permanent poll loop running
          // on an idle dashboard" requirement.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS * 20);
          });
          expect(applicationsCallCount).toBe(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it("stops making further requests once unmounted mid-loop, same cancellation mechanism the rest of this page already uses", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const stillUnscored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(stillUnscored));
          });
          vi.stubGlobal("fetch", fetchMock);

          const { unmount } = render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });

          // Let the loop genuinely tick at least once while still mounted.
          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS + 500);
          });
          const callsBeforeUnmount = applicationsCallCount;
          expect(callsBeforeUnmount).toBeGreaterThan(1);

          unmount();

          await act(async () => {
            await vi.advanceTimersByTimeAsync(SCORE_REFETCH_INTERVAL_MS * 10);
          });

          expect(applicationsCallCount).toBe(callsBeforeUnmount);
        } finally {
          vi.useRealTimers();
        }
      });

      it("gives up after SCORE_REFETCH_TIMEOUT_MS with an instant-answering (zero-latency) /applications, even if a pair never resolves", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const neverScored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            // Every single response, forever, still shows the pair
            // unscored -- this is the "scoring failed and will never be
            // retried" edge case the backstop exists for.
            return Promise.resolve(jsonResponse(neverScored));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });
          expect(applicationsCallCount).toBe(1);

          // Advance past the full wall-clock backstop plus a healthy
          // buffer -- nothing in this test ever resolves the score, so
          // only the backstop itself can be what eventually stops this.
          // In chunks -- see advanceInChunks' own doc comment for why a
          // single ~10-minute jump here is the wrong tool.
          await advanceInChunks(
            SCORE_REFETCH_TIMEOUT_MS + 5 * SCORE_REFETCH_INTERVAL_MS,
            SCORE_REFETCH_INTERVAL_MS,
          );

          const callsAfterBackstop = applicationsCallCount;
          // Genuinely polled many times across that ten-minute window --
          // this is not a loop that happened to never start.
          expect(callsAfterBackstop).toBeGreaterThan(50);
          // Still shown as pending -- the backstop gives up silently, it
          // never fabricates a score.
          expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();

          // Advance a long way further -- well past where an unbounded
          // loop would have made many more calls. The count must not
          // move again: this is the actual proof the loop cannot run
          // forever, not merely an argument that it shouldn't.
          await advanceInChunks(600_000, SCORE_REFETCH_INTERVAL_MS);

          expect(applicationsCallCount).toBe(callsAfterBackstop);
        } finally {
          vi.useRealTimers();
        }
      });

      it("gives up after SCORE_REFETCH_TIMEOUT_MS with a REALISTIC, non-zero-latency /applications -- the one configuration a zero-latency mock can never exercise", async () => {
        // Adversarial review on this ticket's first merge attempt rejected
        // it for exactly the gap this test closes: every test above
        // answers `/applications` via `Promise.resolve(...)`, which
        // resolves in the SAME microtask turn it's awaited in -- the
        // episode's deadline can only ever be checked while the loop is
        // SLEEPING between ticks, never while a refetch is actually in
        // flight. A real backend answers after a nonzero delay, and a
        // deadline that expires DURING that delay is the specific
        // sequence the first (REJECTED) implementation got wrong: its
        // function-local backstop bounded one loop run, and the loop
        // run's OWN completion -- which only happens once that in-flight
        // refetch resolves -- is what let a brand new loop run (with, in
        // that version, a brand new backstop) start right back up again.
        //
        // LATENCY_MS = 4000 is not an arbitrary round number: the
        // reviewer's own derivation is that this reproduces deterministically
        // whenever `600000 mod (SCORE_REFETCH_INTERVAL_MS + LATENCY_MS) >
        // SCORE_REFETCH_INTERVAL_MS` -- true for 4000 (600000 mod 9000 =
        // 6000 > 5000) -- i.e. the 600,000ms deadline lands inside a
        // refetch's own in-flight window on a predictable cycle, not by
        // chance.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const LATENCY_MS = 4000;
          const neverScored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
              // The load-bearing difference from every other test in this
              // file: a REAL (fake-timer-driven) delay before resolving,
              // not `Promise.resolve(...)`. This is what lets the episode
              // deadline fall while this exact request is still in flight.
              return new Promise<Response>((resolve) => {
                setTimeout(() => resolve(jsonResponse(neverScored)), LATENCY_MS);
              });
            }
            return new Promise<Response>((resolve) => {
              setTimeout(() => resolve(jsonResponse(neverScored)), LATENCY_MS);
            });
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          // Fine-grained chunks throughout -- matching the reviewer's own
          // reproduction exactly, so this test cannot be dismissed as
          // measuring an artefact of a coarse advance the way the first
          // round's termination test was.
          await advanceInChunks(LATENCY_MS + 500, 500);
          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });
          expect(applicationsCallCount).toBe(1);

          // Advance well past the episode's own deadline plus a buffer.
          await advanceInChunks(
            SCORE_REFETCH_TIMEOUT_MS + 10 * (SCORE_REFETCH_INTERVAL_MS + LATENCY_MS),
            1000,
          );

          const callsAfterDeadline = applicationsCallCount;
          // Genuinely polled many times across that window -- not a loop
          // that happened to never start.
          expect(callsAfterDeadline).toBeGreaterThan(20);
          expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();

          // Advance a long way further. THIS is the assertion the first
          // (REJECTED) implementation failed under this exact latency: the
          // call count must not move again. Any further growth here means
          // the episode re-armed itself instead of ending.
          await advanceInChunks(600_000, 1000);

          expect(applicationsCallCount).toBe(callsAfterDeadline);
        } finally {
          vi.useRealTimers();
        }
      });

      it("re-arms a fresh episode for a genuinely new pair even after an old, never-scoring pair's episode expired -- the probe-2 fix (ticket 8535a56 round 2)", async () => {
        // Round 1's fix cleared scorePollDeadlineRef only when
        // hasOutstandingScores went false -- but a pair that never
        // scores (scoring failure, queue backlog, rate-limit, not just
        // "formally unscorable") keeps that true FOREVER, so the
        // deadline was armed once, expired, and then just sat there,
        // non-null. A LATER search run finding a genuinely different
        // unscored pair arrived while that stale, expired deadline was
        // still in place, and maybeStartScorePollLoop correctly refused
        // to start a loop for an EXPIRED deadline -- except that
        // deadline had nothing to do with the new pair. Net effect:
        // Nicole's bug, recreated, for the rest of the mount. This test
        // is PROBE2 from review round 2, inverted to the fixed
        // expectation.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const deadApp = makeApplication({
            id: "app-dead",
            company: "Dead Co",
            role: "Never Scores",
            resumeScores: [makeResumeScore({ resumeId: "r-dead", matchScore: null })],
            bestMatchScore: null,
          });
          const newAppUnscored = makeApplication({
            id: "app-new",
            company: "New Co",
            role: "Fresh Pair",
            resumeScores: [makeResumeScore({ resumeId: "r-new", matchScore: null })],
            bestMatchScore: null,
          });
          const newAppScored = makeApplication({
            id: "app-new",
            company: "New Co",
            role: "Fresh Pair",
            resumeScores: [
              makeResumeScore({
                resumeId: "r-new",
                matchScore: 87,
                scoredAt: "2026-12-16T02:00:00.000Z",
              }),
            ],
            bestMatchScore: 87,
          });

          let currentApplications: ListApplicationsResponse = {
            applications: [deadApp],
            pagination: { limit: 20, offset: 0, total: 1 },
          };
          let applicationsCallCount = 0;
          let statusCallIndex = 0;
          const completedRun = makeSearchRun({ newApplicationCount: 1 });
          // Mount-time check finds nothing running; the immediate,
          // no-delay check right after the click already finds the run
          // finished (a fast run) -- no need to model an in-progress tick
          // for what this test is actually about.
          const statusSequence: SearchStatusResponse[] = [
            statusResponse({ running: false, lastRun: null }),
            statusResponse({ running: false, lastRun: completedRun }),
          ];

          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/run")) {
              return Promise.resolve(jsonResponse({ started: true }, 202));
            }
            if (url.includes("/search/status")) {
              const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
              statusCallIndex += 1;
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(currentApplications));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });
          expect(applicationsCallCount).toBe(1);

          // PROBE2 step 1: let the dead pair's episode run its full
          // 10-minute course and expire (same proof shape as the
          // termination tests above).
          await advanceInChunks(
            SCORE_REFETCH_TIMEOUT_MS + 5 * SCORE_REFETCH_INTERVAL_MS,
            SCORE_REFETCH_INTERVAL_MS,
          );
          const callsAfterDeadExpiry = applicationsCallCount;
          expect(callsAfterDeadExpiry).toBeGreaterThan(50);
          // Ticket aea524a: the episode genuinely ending (its deadline
          // passing with the pair still unscored) is exactly the case
          // `scoreRefetchStalled` exists for. Ticket 00dbaee then narrowed
          // what this specific fixture shows: a single dead pair with NO
          // real score anywhere on the page, and no search ever
          // triggered, is exactly the WHOLESALE "no score and no sweep"
          // case that ticket's own `no-score-no-sweep` message now covers
          // more honestly ("nothing is currently scoring them") than the
          // generic "having trouble checking" copy did -- so THIS is the
          // one that renders, not `score-refetch-stalled`, even though
          // the deadline genuinely did expire underneath it.
          expect(screen.getByTestId("no-score-no-sweep")).toBeInTheDocument();
          expect(screen.queryByTestId("score-refetch-stalled")).not.toBeInTheDocument();

          // PROBE2 step 2: confirmed stopped, on its own, before anything
          // else happens.
          await advanceInChunks(5 * SCORE_REFETCH_INTERVAL_MS, SCORE_REFETCH_INTERVAL_MS);
          expect(applicationsCallCount).toBe(callsAfterDeadExpiry);

          // PROBE2 step 3: the user runs another search. It finds a
          // genuinely new application with its own unscored pair. This is
          // exactly where review round 2's reproduction landed: the stale,
          // expired deadline from the dead pair's episode was still set,
          // so the fix MUST be observed re-arming here, not refusing.
          currentApplications = {
            applications: [deadApp, newAppUnscored],
            pagination: { limit: 20, offset: 0, total: 2 },
          };
          fireEvent.click(screen.getByTestId("run-search-now-button"));

          await waitFor(() => {
            expect(screen.getByTestId("search-status-last-run").textContent).toMatch(
              /found 1 new/i,
            );
          });
          await waitFor(() => {
            expect(screen.getAllByTestId("resume-score-bar-pending")).toHaveLength(2);
          });
          // Ticket aea524a: a genuinely new, freshly-armed episode clears
          // the PRIOR episode's stalled flag -- it has no bearing on
          // whether THIS one will stall too, and this one hasn't had the
          // chance to yet.
          expect(screen.queryByTestId("score-refetch-stalled")).not.toBeInTheDocument();
          const callsAfterNewRun = applicationsCallCount;

          // PROBE2 step 4: the new pair's score lands. On the REJECTED
          // round-2 code this never appears (PROBE2's "new score visible:
          // false"). On the fix, this is a plain late-score case again --
          // it must show up with no reload.
          currentApplications = {
            applications: [deadApp, newAppScored],
            pagination: { limit: 20, offset: 0, total: 2 },
          };
          await advanceInChunks(SCORE_REFETCH_INTERVAL_MS + 500, SCORE_REFETCH_INTERVAL_MS);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-number")).toHaveTextContent("87%");
          });
          expect(applicationsCallCount).toBeGreaterThan(callsAfterNewRun);
          // The dead pair's own badge is untouched by any of this.
          expect(screen.getAllByTestId("resume-score-bar-pending")).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it("a dead pair permanently baked into the episode baseline does not stop a LATER, re-armed episode from terminating on its own schedule", async () => {
        // The fix stores the full current key set (dead pair included) as
        // the new baseline whenever it re-arms, specifically so the dead
        // pair never AGAIN looks like "new" and re-arms by itself (see
        // scorePollEpisodeKeysRef's own doc comment). This test is the
        // other direction of that same guarantee: the dead pair's
        // permanent presence in the baseline must not somehow keep a
        // SECOND episode (armed for a different, ALSO-never-resolving
        // pair) running past ITS OWN deadline either -- the bound still
        // has to terminate once nothing further is genuinely new.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const deadApp = makeApplication({
            id: "app-dead",
            company: "Dead Co",
            role: "Never Scores",
            resumeScores: [makeResumeScore({ resumeId: "r-dead", matchScore: null })],
            bestMatchScore: null,
          });
          const alsoDeadApp = makeApplication({
            id: "app-also-dead",
            company: "Also Dead Co",
            role: "Also Never Scores",
            resumeScores: [makeResumeScore({ resumeId: "r-also-dead", matchScore: null })],
            bestMatchScore: null,
          });

          let currentApplications: ListApplicationsResponse = {
            applications: [deadApp],
            pagination: { limit: 20, offset: 0, total: 1 },
          };
          let applicationsCallCount = 0;
          let statusCallIndex = 0;
          const completedRun = makeSearchRun({ newApplicationCount: 1 });
          const statusSequence: SearchStatusResponse[] = [
            statusResponse({ running: false, lastRun: null }),
            statusResponse({ running: false, lastRun: completedRun }),
          ];

          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/run")) {
              return Promise.resolve(jsonResponse({ started: true }, 202));
            }
            if (url.includes("/search/status")) {
              const next = statusSequence[Math.min(statusCallIndex, statusSequence.length - 1)];
              statusCallIndex += 1;
              return Promise.resolve(jsonResponse(next));
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(currentApplications));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });

          // First episode (the dead pair alone) runs its course and
          // expires.
          await advanceInChunks(
            SCORE_REFETCH_TIMEOUT_MS + 5 * SCORE_REFETCH_INTERVAL_MS,
            SCORE_REFETCH_INTERVAL_MS,
          );
          const callsAfterFirstExpiry = applicationsCallCount;
          await advanceInChunks(5 * SCORE_REFETCH_INTERVAL_MS, SCORE_REFETCH_INTERVAL_MS);
          expect(applicationsCallCount).toBe(callsAfterFirstExpiry);

          // A second search finds another pair that ALSO never resolves.
          // This re-arms a second episode with baseline {dead, also-dead}.
          currentApplications = {
            applications: [deadApp, alsoDeadApp],
            pagination: { limit: 20, offset: 0, total: 2 },
          };
          fireEvent.click(screen.getByTestId("run-search-now-button"));

          await waitFor(() => {
            expect(screen.getByTestId("search-status-last-run").textContent).toMatch(
              /found 1 new/i,
            );
          });
          await waitFor(() => {
            expect(screen.getAllByTestId("resume-score-bar-pending")).toHaveLength(2);
          });
          const callsAfterSecondRun = applicationsCallCount;

          // The second episode's own full 10 minutes, plus a buffer --
          // NEITHER pair ever resolves, and nothing else introduces a new
          // key. The dead pair's permanent membership in the baseline
          // must not prevent THIS episode from ending on schedule.
          await advanceInChunks(
            SCORE_REFETCH_TIMEOUT_MS + 5 * SCORE_REFETCH_INTERVAL_MS,
            SCORE_REFETCH_INTERVAL_MS,
          );
          const callsAfterSecondExpiry = applicationsCallCount;
          expect(callsAfterSecondExpiry).toBeGreaterThan(callsAfterSecondRun + 50);

          // Confirmed stopped: advancing further makes no more calls.
          await advanceInChunks(5 * SCORE_REFETCH_INTERVAL_MS, SCORE_REFETCH_INTERVAL_MS);
          expect(applicationsCallCount).toBe(callsAfterSecondExpiry);
        } finally {
          vi.useRealTimers();
        }
      });

      it("never starts (or stalls) the score-poll loop for an application with no posting -- it is never 'outstanding' (ticket 6b20ce5)", async () => {
        // Before this ticket's fix to outstandingScoreKeys, an
        // application with no posting snapshot had every checked
        // resume's matchScore permanently null -- indistinguishable, to
        // this loop, from a pair that is merely SLOW. That armed a real
        // episode for a pair that was never going to resolve, which
        // eventually expires and shows "score-refetch-stalled" (a false
        // "having trouble" message for a row that was never going to
        // score in the first place). The fix is that such a row
        // contributes NO outstanding keys at all, so no episode ever
        // starts: this test proves that by advancing well past both the
        // ordinary poll interval and the stall backstop and finding no
        // extra /applications calls and no stalled message.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const unscoreable: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                hasPosting: false,
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
            }
            return Promise.resolve(jsonResponse(unscoreable));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(applicationsCallCount).toBe(1);
          });
          // ResumeScoreBars' own hasPosting guard: no pending bar at all.
          expect(screen.queryByTestId("resume-score-bar-pending")).not.toBeInTheDocument();

          await advanceInChunks(
            SCORE_REFETCH_TIMEOUT_MS + 5 * SCORE_REFETCH_INTERVAL_MS,
            SCORE_REFETCH_INTERVAL_MS,
          );

          // No poll loop ever started, so no further /applications calls
          // happened beyond the initial mount-time load.
          expect(applicationsCallCount).toBe(1);
          // And no false "having trouble" message either.
          expect(screen.queryByTestId("score-refetch-stalled")).not.toBeInTheDocument();
        } finally {
          vi.useRealTimers();
        }
      });

      it("picks up a late score correctly when rendered inside React's own <StrictMode> (regression test for this loop's generation/cleanup machinery, mirroring the existing StrictMode test for pollSearchStatus above)", async () => {
        // Review round 2 measured (not merely reasoned about) that
        // today's StrictMode behavior is correct: 2 mount-time
        // /applications loads (one per StrictMode's phantom-mount,
        // cleanup, real-remount cycle -- see generationRef's own doc
        // comment for that mechanic), one score-loop tick picks up the
        // late score, the loop stops, no double-armed or reset deadline.
        // But the review flagged that safety as INCIDENTAL: nothing
        // starts a score-poll loop during the phantom window only
        // because `applications` is still `[]` there (the mount-time
        // GET /applications hasn't resolved yet) -- if some future
        // change ever seeds `applications` with an outstanding pair
        // SYNCHRONOUSLY at initial render, the phantom mount's own
        // cleanup (which clears `scorePollTimerRef`, same as the
        // existing generation-tracking effect does for `pollTimerRef`)
        // would cancel a real, already-pending sleep -- its `resolve`
        // then never fires, `pollOutstandingScores` sits suspended on
        // that `await` forever, `finally` never runs, and
        // `scorePollActiveRef` stays `true` for the rest of the mount,
        // silently killing this feature in dev. This test pins TODAY's
        // correct behavior as a regression guard, the same way the
        // existing StrictMode test above (line ~5183) pins
        // `pollSearchStatus`'s own history with this exact class of bug.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const unscored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };
          const scored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [
                  makeResumeScore({
                    resumeId: "r1",
                    matchScore: 92,
                    scoredAt: "2026-12-16T03:00:00.000Z",
                  }),
                ],
                bestMatchScore: 92,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(preferencesResponse());
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse(statusResponse({ running: false, lastRun: null })),
              );
            }
            if (url.includes("/applications") && !url.includes("/tailored-resume")) {
              applicationsCallCount += 1;
              // StrictMode mounts this component's effects twice in dev
              // (phantom mount, cleanup, real remount) -- calls 1 and 2
              // are both mount-time loads (one per pass), both still
              // unscored; call 3+ is the score loop's own refetch, by
              // which point the pair has scored.
              return Promise.resolve(jsonResponse(applicationsCallCount <= 2 ? unscored : scored));
            }
            return Promise.resolve(jsonResponse(unscored));
          });
          vi.stubGlobal("fetch", fetchMock);

          render(
            <StrictMode>
              <DashboardPage />
            </StrictMode>,
          );

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });
          expect(applicationsCallCount).toBe(2);

          // The score loop's own first tick. If the phantom mount's
          // cleanup had cancelled a timer belonging to an already-started
          // real loop, this would never fire and the score would never
          // appear -- the exact failure mode this test exists to catch.
          await advanceInChunks(SCORE_REFETCH_INTERVAL_MS + 500, SCORE_REFETCH_INTERVAL_MS);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-number")).toHaveTextContent("92%");
          });
          expect(screen.queryByTestId("resume-score-bar-pending")).not.toBeInTheDocument();

          // And it stops -- same termination proof as every other test
          // in this file, now also confirmed under StrictMode.
          await advanceInChunks(5 * SCORE_REFETCH_INTERVAL_MS, SCORE_REFETCH_INTERVAL_MS);
          expect(applicationsCallCount).toBe(3);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    describe("request timeouts on the dashboard's poll loops (ticket aea524a)", () => {
      /**
       * Simulates a request that never answers on its own -- the exact
       * shape a real hung backend produces against a `fetch` carrying an
       * `AbortSignal`: the returned promise settles ONLY if/when `signal`
       * fires its `abort` event (matching real `fetch`'s own contract,
       * which rejects with an AbortError-shaped exception the instant its
       * signal aborts), and otherwise never settles at all. Used for every
       * call this suite wants to "hang" -- a call made with no signal at
       * all (api.ts's `timeoutSignal` returns `undefined` when no
       * `timeoutMs` is passed) hangs with no way to ever resolve, which is
       * deliberately true to the pre-aea524a defect this whole describe
       * exists to disprove: this file's own fetch mock has no choice but
       * to leave such a call dangling forever, same as the request itself
       * would.
       */
      function hangingResponse(signal: AbortSignal | null | undefined): Promise<Response> {
        return new Promise<Response>((_resolve, reject) => {
          if (!signal) return;
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
            return;
          }
          signal.addEventListener("abort", () => {
            reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }

      /** Same shape as the score-refetch-loop describe's own helper above. */
      function preferencesResponse() {
        return jsonResponse({
          configured: true,
          titleInclude: ["Engineer"],
          nearLocations: [],
          remoteOk: false,
          dataSources: ["greenhouse"],
        });
      }

      /** Same chunked-advance helper as the score-refetch-loop describe above (see its own doc comment there for why a single multi-hundred-thousand-ms jump is the wrong tool). */
      async function advanceInChunks(totalMs: number, chunkMs: number) {
        let advanced = 0;
        while (advanced < totalMs) {
          const step = Math.min(chunkMs, totalMs - advanced);
          await act(async () => {
            await vi.advanceTimersByTimeAsync(step);
          });
          advanced += step;
        }
      }

      it("a hung GET /search/status does not wedge pollSearchStatus's single-flight ref for the rest of the mount -- it times out, tells the user, and a LATER click starts a fresh loop with no remount (ticket aea524a)", async () => {
        // Before this ticket: getSearchStatus() carried no AbortSignal at
        // all, so a hung response left pollSearchStatus's `await` (and
        // therefore pollLoopActiveRef) suspended for the rest of the
        // mount's lifetime -- the button would stay disabled/spinning
        // forever, with no way back short of a reload. This test proves
        // that is no longer true, at the 600,000ms scale the house
        // discipline requires: it advances a fake clock a full ten
        // minutes PAST the point this loop should have recovered, then
        // demonstrates the ref is genuinely free by starting a second,
        // real search from the same mount.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const empty: ListApplicationsResponse = {
            applications: [],
            pagination: { limit: 20, offset: 0, total: 0 },
          };
          const completedRun = {
            id: "run-1",
            triggeredBy: "manual" as const,
            startedAt: "2026-12-16T00:00:00.000Z",
            completedAt: "2026-12-16T00:00:05.000Z",
            newApplicationCount: 0,
            sources: {},
            error: null,
          };

          // Toggled from false -> true partway through the test, once the
          // recovery click should see a WORKING /search/status.
          let searchStatusHealthy = false;
          let searchStatusCallCount = 0;
          const fetchMock = vi
            .fn()
            .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
              const url = typeof input === "string" ? input : input.toString();
              if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                return Promise.resolve(preferencesResponse());
              }
              if (url.includes("/search/run")) {
                return Promise.resolve(jsonResponse({ started: true }, 202));
              }
              if (url.includes("/search/status")) {
                searchStatusCallCount += 1;
                if (searchStatusHealthy) {
                  return Promise.resolve(
                    jsonResponse(statusResponse({ running: false, lastRun: completedRun })),
                  );
                }
                // Every unhealthy call hangs unless its own signal aborts --
                // this covers BOTH the mount-time loadSearchStatus() call
                // and pollSearchStatus's own call, both of which now carry
                // REQUEST_TIMEOUT_MS's signal (ticket bb983f4 gave the
                // mount-time one its own signal too, where before it had
                // none and would have hung forever, unobserved by this
                // test). Both time out on the same advance below; the
                // mount-time one surfaces as `search-status-load-error`,
                // which this test doesn't assert on either way, only on
                // `search-status-uncertain` from the poll loop it clicked.
                return hangingResponse(init?.signal);
              }
              if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                return Promise.resolve(jsonResponse(empty));
              }
              return Promise.resolve(jsonResponse(empty));
            });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).toBeInTheDocument();
          });

          fireEvent.click(screen.getByTestId("run-search-now-button"));
          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-spinner")).toBeInTheDocument();
          });
          const callsAtClick = searchStatusCallCount;
          // The click's own startPollLoop issues pollSearchStatus's first
          // getSearchStatus() immediately -- it's already in flight, hung,
          // by the time the spinner shows.
          expect(callsAtClick).toBeGreaterThanOrEqual(1);

          // Advance past REQUEST_TIMEOUT_MS -- the hung request's own
          // AbortSignal.timeout fires, fetch rejects, getSearchStatus()
          // resolves `{ ok: false, status: 0 }` instead of hanging
          // forever. pollSearchStatus's existing `!result.ok` branch then
          // stops the loop and surfaces searchStatusUncertain.
          await advanceInChunks(REQUEST_TIMEOUT_MS + 2000, 1000);

          await waitFor(() => {
            expect(screen.getByTestId("search-status-uncertain")).toBeInTheDocument();
          });
          expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
          // Exactly one getSearchStatus() call was made for this hang --
          // the loop stopped on the FIRST failure rather than retrying
          // against the same hanging mock (pollSearchStatus has no retry
          // policy; it stops on any failed status check).
          expect(searchStatusCallCount).toBe(callsAtClick);

          // THE 600,000ms-SCALE PROOF: advance a full ten minutes further.
          // Nothing re-wedges, nothing fires again on its own -- nothing
          // SHOULD, the loop already stopped -- and critically the ref it
          // released stays released; it is not merely coincidentally
          // `false` right now.
          await advanceInChunks(600_000, 5000);
          expect(searchStatusCallCount).toBe(callsAtClick);
          expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();

          // RECOVERY, not just "the ref happens to read false": a second,
          // real click -- ten minutes and one hang later, same mount, no
          // remount -- starts a genuine new loop and runs it to a normal
          // completion. This is the acceptance criterion itself: "release
          // the single-flight refs on that failure path, so the loop can
          // recover rather than needing a remount."
          searchStatusHealthy = true;
          fireEvent.click(screen.getByTestId("run-search-now-button"));
          await waitFor(() => {
            expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
          });
          await waitFor(() => {
            expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
          });
        } finally {
          vi.useRealTimers();
        }
      });

      it("a hung GET /applications does not wedge pollOutstandingScores's single-flight ref for the rest of the mount -- every attempt times out, the loop keeps ticking, and it still gives up (visibly) on its own SCORE_REFETCH_TIMEOUT_MS schedule (ticket aea524a)", async () => {
        // Before this ticket: listApplications() carried no AbortSignal at
        // all, so a hung /applications response left pollOutstandingScores
        // suspended on its VERY FIRST refetch -- scorePollActiveRef never
        // cleared, and the loop never reached a second tick, let alone its
        // own SCORE_REFETCH_TIMEOUT_MS checkpoint. Every /applications
        // call this test's mock answers (after the FIRST, the mount-time
        // load) hangs unless its own signal aborts -- proving the loop
        // survives not merely one hang but EVERY attempt it ever makes,
        // for the entire 600,000ms episode, and still ends on schedule
        // rather than being stuck forever on attempt #1. Branches on call
        // ORDER, not signal presence (ticket bb983f4 gave the mount-time
        // call a signal too -- see that call's own comment below), so
        // this test only cares that the FIRST call succeeds promptly and
        // every one after it hangs.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const unscored: ListApplicationsResponse = {
            applications: [
              makeApplication({
                id: "app-1",
                company: "Acme Co",
                role: "Engineer",
                resumeScores: [makeResumeScore({ resumeId: "r1", matchScore: null })],
                bestMatchScore: null,
              }),
            ],
            pagination: { limit: 20, offset: 0, total: 1 },
          };

          let applicationsCallCount = 0;
          let signaledApplicationsCallCount = 0;
          const fetchMock = vi
            .fn()
            .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
              const url = typeof input === "string" ? input : input.toString();
              if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                return Promise.resolve(preferencesResponse());
              }
              if (url.includes("/search/status")) {
                return Promise.resolve(
                  jsonResponse(statusResponse({ running: false, lastRun: null })),
                );
              }
              if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                applicationsCallCount += 1;
                if (applicationsCallCount === 1) {
                  // The mount-time loadApplications() call: answers
                  // normally so the page actually has the unscored pair
                  // to poll on in the first place. It carries
                  // REQUEST_TIMEOUT_MS's signal too as of ticket bb983f4,
                  // but that's irrelevant here -- it resolves immediately,
                  // well inside budget.
                  return Promise.resolve(jsonResponse(unscored));
                }
                // Every one of pollOutstandingScores's own refetches (via
                // refetchApplications, which DOES pass REQUEST_TIMEOUT_MS)
                // hangs unless aborted.
                signaledApplicationsCallCount += 1;
                return hangingResponse(init?.signal);
              }
              return Promise.resolve(jsonResponse(unscored));
            });
          vi.stubGlobal("fetch", fetchMock);

          render(<DashboardPage />);

          await waitFor(() => {
            expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          });
          expect(signaledApplicationsCallCount).toBe(0);

          // The loop's first tick (SCORE_REFETCH_INTERVAL_MS) issues its
          // first signaled refetch, which hangs for REQUEST_TIMEOUT_MS
          // before timing out; the loop then sleeps ANOTHER
          // SCORE_REFETCH_INTERVAL_MS before its second attempt -- so
          // reaching attempt #2 needs two interval-sleeps plus the first
          // attempt's own timeout, not just one of each.
          await advanceInChunks(
            2 * SCORE_REFETCH_INTERVAL_MS + REQUEST_TIMEOUT_MS + 3000,
            SCORE_REFETCH_INTERVAL_MS,
          );
          // Proof this did not wedge on attempt #1: a second attempt has
          // already happened by now.
          expect(signaledApplicationsCallCount).toBeGreaterThanOrEqual(2);
          expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          expect(screen.queryByTestId("score-refetch-stalled")).not.toBeInTheDocument();

          // THE 600,000ms-SCALE PROOF: advance well past the episode's own
          // deadline. Every single attempt across this entire window hung
          // -- if timing out one attempt only deferred the wedge instead
          // of genuinely curing it, the call count would have frozen long
          // before this point. It does not: dozens of attempts happen.
          await advanceInChunks(
            SCORE_REFETCH_TIMEOUT_MS + 5 * (SCORE_REFETCH_INTERVAL_MS + REQUEST_TIMEOUT_MS),
            SCORE_REFETCH_INTERVAL_MS,
          );
          const callsAfterDeadline = signaledApplicationsCallCount;
          expect(callsAfterDeadline).toBeGreaterThan(15);
          // Still honestly pending -- the deadline gives up, it never
          // fabricates a score.
          expect(screen.getByTestId("resume-score-bar-pending")).toBeInTheDocument();
          // THE OTHER ACCEPTANCE CRITERION: the user learns something
          // happened, instead of this just going quiet the way it did
          // before aea524a. Ticket 00dbaee: this fixture is a single
          // unscored pair with no real score anywhere on the page and no
          // search ever triggered -- the WHOLESALE "no score and no
          // sweep" case, so the message that actually renders is
          // `no-score-no-sweep` (see that constant's own doc comment),
          // not the generic `score-refetch-stalled` this test originally
          // pinned.
          await waitFor(() => {
            expect(screen.getByTestId("no-score-no-sweep")).toBeInTheDocument();
          });
          expect(screen.queryByTestId("score-refetch-stalled")).not.toBeInTheDocument();

          // And the bound is real, not a pause: advance a long way
          // further and confirm the loop has genuinely stopped, not just
          // gone quiet for a while.
          await advanceInChunks(600_000, SCORE_REFETCH_INTERVAL_MS);
          expect(signaledApplicationsCallCount).toBe(callsAfterDeadline);
        } finally {
          vi.useRealTimers();
        }
      });

      describe("mount-time load errors (ticket bb983f4)", () => {
        /**
         * The two tests above (aea524a) proved the POLL loops recover from a
         * hang. These prove the follow-up ticket's actual deliverable: the
         * two MOUNT-TIME, one-shot loads (`loadApplications`,
         * `loadSearchStatus`) now also carry `REQUEST_TIMEOUT_MS`, and a
         * hang there produces a VISIBLE, user-pressable retry rather than
         * either a permanently stuck "Loading your dashboard..." spinner
         * (before this ticket, `/applications`) or permanent silence
         * (before this ticket, `/search/status`).
         */
        it("a hung GET /applications at mount replaces the page with a visible error and a working retry -- proven at the 600,000ms scale, not just past REQUEST_TIMEOUT_MS", async () => {
          vi.useFakeTimers({ shouldAdvanceTime: true });
          try {
            const empty: ListApplicationsResponse = {
              applications: [],
              pagination: { limit: 20, offset: 0, total: 0 },
            };
            const oneRow: ListApplicationsResponse = {
              applications: [
                makeApplication({ id: "app-1", company: "Acme Co", role: "Engineer" }),
              ],
              pagination: { limit: 20, offset: 0, total: 1 },
            };

            // Toggled false -> true once the retry click should see a
            // WORKING /applications.
            let applicationsHealthy = false;
            let applicationsCallCount = 0;
            const fetchMock = vi
              .fn()
              .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                  return Promise.resolve(preferencesResponse());
                }
                if (url.includes("/search/status")) {
                  return Promise.resolve(
                    jsonResponse(statusResponse({ running: false, lastRun: null })),
                  );
                }
                if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                  applicationsCallCount += 1;
                  if (applicationsHealthy) {
                    return Promise.resolve(jsonResponse(oneRow));
                  }
                  // Hangs unless its own signal aborts -- exercises the
                  // signal `loadApplications` now carries (ticket bb983f4).
                  return hangingResponse(init?.signal);
                }
                return Promise.resolve(jsonResponse(empty));
              });
            vi.stubGlobal("fetch", fetchMock);

            render(<DashboardPage />);

            // Still genuinely "loading" well before REQUEST_TIMEOUT_MS --
            // this isn't an immediate failure, it's a real hang that only
            // the timeout resolves.
            await waitFor(() => {
              expect(screen.getByText("Loading your dashboard...")).toBeInTheDocument();
            });

            // THE 600,000ms-SCALE PROOF: advance a full ten minutes, not
            // merely past REQUEST_TIMEOUT_MS (15s) -- proving the timeout
            // itself fires and resolves the hang, rather than this test
            // merely outlasting a request that was never actually going to
            // answer on its own.
            await advanceInChunks(600_000, 5000);

            await waitFor(() => {
              expect(screen.getByTestId("dashboard-error")).toBeInTheDocument();
            });
            expect(screen.getByTestId("dashboard-retry-button")).toBeInTheDocument();
            // Exactly one call for the entire ten-minute hang -- the
            // timeout resolved it once, nothing retried on its own.
            expect(applicationsCallCount).toBe(1);

            // RECOVERY: the backend comes back healthy, and a real click on
            // the SAME mount -- no remount, no reload -- re-fetches and
            // renders the recovered data.
            applicationsHealthy = true;
            fireEvent.click(screen.getByTestId("dashboard-retry-button"));

            await waitFor(() => {
              expect(screen.getByTestId("application-list")).toBeInTheDocument();
            });
            expect(screen.getAllByTestId("application-row")).toHaveLength(1);
            expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
            expect(applicationsCallCount).toBe(2);
          } finally {
            vi.useRealTimers();
          }
        });

        it("a hung GET /search/status at mount shows a small inline error with a working retry WITHOUT blanking the rest of the dashboard -- proven at the 600,000ms scale", async () => {
          vi.useFakeTimers({ shouldAdvanceTime: true });
          try {
            const oneRow: ListApplicationsResponse = {
              applications: [
                makeApplication({ id: "app-1", company: "Acme Co", role: "Engineer" }),
              ],
              pagination: { limit: 20, offset: 0, total: 1 },
            };
            const completedRun = makeSearchRun({ newApplicationCount: 2 });

            // Toggled false -> true once the retry click should see a
            // WORKING /search/status.
            let searchStatusHealthy = false;
            let searchStatusCallCount = 0;
            const fetchMock = vi
              .fn()
              .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                  return Promise.resolve(preferencesResponse());
                }
                if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                  return Promise.resolve(jsonResponse(oneRow));
                }
                if (url.includes("/search/status")) {
                  searchStatusCallCount += 1;
                  if (searchStatusHealthy) {
                    return Promise.resolve(
                      jsonResponse(statusResponse({ running: false, lastRun: completedRun })),
                    );
                  }
                  // Hangs unless its own signal aborts -- exercises the
                  // signal `loadSearchStatus` now carries (ticket bb983f4).
                  return hangingResponse(init?.signal);
                }
                return Promise.resolve(jsonResponse(oneRow));
              });
            vi.stubGlobal("fetch", fetchMock);

            render(<DashboardPage />);

            // The rest of the dashboard is NOT blocked by the hang: the
            // applications list renders promptly, long before the hung
            // /search/status call ever resolves.
            await waitFor(() => {
              expect(screen.getByTestId("application-list")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();

            // THE 600,000ms-SCALE PROOF, same discipline as the
            // /applications test above.
            await advanceInChunks(600_000, 5000);

            await waitFor(() => {
              expect(screen.getByTestId("search-status-load-error")).toBeInTheDocument();
            });
            expect(screen.getByTestId("search-status-retry-button")).not.toBeDisabled();
            expect(screen.getByTestId("search-status-retry-button")).toHaveTextContent("Retry");
            // The page-level error state never showed -- this is the
            // argued choice (search status is optional to a useful
            // dashboard) actually holding.
            expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();
            expect(screen.getByTestId("application-list")).toBeInTheDocument();
            expect(searchStatusCallCount).toBe(1);

            // RECOVERY: the backend comes back healthy, and a real click on
            // the SAME mount -- no remount, no reload -- re-fetches and
            // renders the recovered status line, clearing the error.
            searchStatusHealthy = true;
            fireEvent.click(screen.getByTestId("search-status-retry-button"));

            await waitFor(() => {
              expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();
            expect(searchStatusCallCount).toBe(2);
          } finally {
            vi.useRealTimers();
          }
        });

        it("a mount-time load that is slow but answers well within REQUEST_TIMEOUT_MS renders normally for BOTH /applications and /search/status, with neither error state shown", async () => {
          vi.useFakeTimers({ shouldAdvanceTime: true });
          try {
            const oneRow: ListApplicationsResponse = {
              applications: [
                makeApplication({ id: "app-1", company: "Acme Co", role: "Engineer" }),
              ],
              pagination: { limit: 20, offset: 0, total: 1 },
            };
            const completedRun = makeSearchRun({ newApplicationCount: 4 });
            // Comfortably inside the 15s budget, but not instant either --
            // this is the "healthy but slow" case the ticket's acceptance
            // criteria explicitly distinguishes from a genuine hang.
            const SLOW_MS = REQUEST_TIMEOUT_MS - 5000;

            // Races the delay against `signal`, same as `hangingResponse`
            // above -- NOT a plain `setTimeout`-only mock, because that
            // would resolve "successfully" regardless of whether the
            // caller's own AbortSignal fired first, making this test blind
            // to a mutant that shortens the mount-time timeout budget
            // below SLOW_MS. Racing the two properly is what makes this
            // test actually pin "a REAL REQUEST_TIMEOUT_MS budget, not a
            // too-short one, is what's applied here."
            function slowResponse(
              body: unknown,
              signal: AbortSignal | null | undefined,
            ): Promise<Response> {
              return new Promise<Response>((resolve, reject) => {
                const timer = setTimeout(() => resolve(jsonResponse(body)), SLOW_MS);
                if (!signal) return;
                if (signal.aborted) {
                  clearTimeout(timer);
                  reject(
                    signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
                  );
                  return;
                }
                signal.addEventListener("abort", () => {
                  clearTimeout(timer);
                  reject(
                    signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
                  );
                });
              });
            }

            const fetchMock = vi
              .fn()
              .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                  return Promise.resolve(preferencesResponse());
                }
                if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                  return slowResponse(oneRow, init?.signal);
                }
                if (url.includes("/search/status")) {
                  return slowResponse(
                    statusResponse({ running: false, lastRun: completedRun }),
                    init?.signal,
                  );
                }
                return Promise.resolve(jsonResponse(oneRow));
              });
            vi.stubGlobal("fetch", fetchMock);

            render(<DashboardPage />);

            await waitFor(() => {
              expect(screen.getByText("Loading your dashboard...")).toBeInTheDocument();
            });

            await advanceInChunks(SLOW_MS + 2000, 1000);

            await waitFor(() => {
              expect(screen.getByTestId("application-list")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("dashboard-error")).not.toBeInTheDocument();

            await waitFor(() => {
              expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();
          } finally {
            vi.useRealTimers();
          }
        });

        it("clears the stale search-status load error the moment a LATER search status is successfully obtained via the poll loop, not just via its own retry (review fix)", async () => {
          // Reproduces the reviewer's probe: the mount-time load fails, the
          // user clicks "Run search now" (the obvious next action, right
          // above the tiny error) instead of the error's own retry link,
          // and the backend answers that click successfully. Before the
          // fix, `setSearchStatusLoadFailed(false)` existed at only ONE
          // call site (this effect's own success path) -- a success
          // reached through `pollSearchStatus` instead never cleared it,
          // so the stale error rendered forever, one line below the real,
          // successful status line that contradicted it.
          vi.useFakeTimers({ shouldAdvanceTime: true });
          try {
            const oneRow: ListApplicationsResponse = {
              applications: [
                makeApplication({ id: "app-1", company: "Acme Co", role: "Engineer" }),
              ],
              pagination: { limit: 20, offset: 0, total: 1 },
            };
            const completedRun = makeSearchRun({ newApplicationCount: 2 });

            const fetchMock = vi
              .fn()
              .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                  return Promise.resolve(preferencesResponse());
                }
                if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                  return Promise.resolve(jsonResponse(oneRow));
                }
                if (url.includes("/search/run")) {
                  return Promise.resolve(jsonResponse({ started: true }, 202));
                }
                if (url.includes("/search/status")) {
                  // The mount-time call (this effect's first, un-polled
                  // request) hangs; everything after it -- the click's own
                  // poll -- answers immediately and successfully.
                  return hangingResponse(init?.signal);
                }
                return Promise.resolve(jsonResponse(oneRow));
              });
            vi.stubGlobal("fetch", fetchMock);

            render(<DashboardPage />);

            await waitFor(() => {
              expect(screen.getByTestId("application-list")).toBeInTheDocument();
            });

            // Step 1: the mount-time load times out -- the error appears.
            await advanceInChunks(600_000, 5000);
            await waitFor(() => {
              expect(screen.getByTestId("search-status-load-error")).toBeInTheDocument();
            });

            // Step 2: swap the mock so the NEXT /search/status call (the
            // click's own, via pollSearchStatus) succeeds immediately.
            fetchMock.mockImplementation((input: RequestInfo | URL) => {
              const url = typeof input === "string" ? input : input.toString();
              if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                return Promise.resolve(preferencesResponse());
              }
              if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                return Promise.resolve(jsonResponse(oneRow));
              }
              if (url.includes("/search/run")) {
                return Promise.resolve(jsonResponse({ started: true }, 202));
              }
              if (url.includes("/search/status")) {
                return Promise.resolve(
                  jsonResponse(statusResponse({ running: false, lastRun: completedRun })),
                );
              }
              return Promise.resolve(jsonResponse(oneRow));
            });

            // Step 3: the obvious click -- NOT the error's own retry link.
            fireEvent.click(screen.getByTestId("run-search-now-button"));

            // Step 4: both facts hold at once -- the real status line
            // appears, AND the stale error is gone. A regression here
            // would stack both in the same column, as the reviewer's probe
            // demonstrated.
            await waitFor(() => {
              expect(screen.getByTestId("search-status-last-run")).toHaveTextContent("Found 2 new");
            });
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();
          } finally {
            vi.useRealTimers();
          }
        });

        it("shows ONLY searchStatusUncertain, never both error rows at once, when a poll started after a load failure also fails (review fix)", async () => {
          // Same click as the test above, except the backend stays DOWN:
          // `startPollLoop` clears `searchStatusUncertain` the instant the
          // click starts a new loop, then that loop's own first
          // `getSearchStatus()` times out and sets `searchStatusUncertain`
          // back to true -- while nothing clears `searchStatusLoadFailed`,
          // since this attempt never succeeded either. Decided:
          // `searchStatusUncertain` wins (it's the fresher signal, and
          // describes the thing the user just did) -- pinned here.
          vi.useFakeTimers({ shouldAdvanceTime: true });
          try {
            const oneRow: ListApplicationsResponse = {
              applications: [
                makeApplication({ id: "app-1", company: "Acme Co", role: "Engineer" }),
              ],
              pagination: { limit: 20, offset: 0, total: 1 },
            };

            const fetchMock = vi
              .fn()
              .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                  return Promise.resolve(preferencesResponse());
                }
                if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                  return Promise.resolve(jsonResponse(oneRow));
                }
                if (url.includes("/search/run")) {
                  return Promise.resolve(jsonResponse({ started: true }, 202));
                }
                if (url.includes("/search/status")) {
                  // EVERY /search/status call hangs -- mount's own, and
                  // every one the poll loop ever makes after the click.
                  return hangingResponse(init?.signal);
                }
                return Promise.resolve(jsonResponse(oneRow));
              });
            vi.stubGlobal("fetch", fetchMock);

            render(<DashboardPage />);

            await waitFor(() => {
              expect(screen.getByTestId("application-list")).toBeInTheDocument();
            });

            // The mount-time load times out -- the error appears, alone.
            await advanceInChunks(600_000, 5000);
            await waitFor(() => {
              expect(screen.getByTestId("search-status-load-error")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("search-status-uncertain")).not.toBeInTheDocument();

            // Click "Run search now" -- still down. `startPollLoop` clears
            // `searchStatusUncertain` synchronously; the flag this test
            // cares about (`searchStatusLoadFailed`) has nothing clearing
            // it yet, so briefly ONLY the load-error row is up, which is
            // correct: nothing new has happened yet.
            fireEvent.click(screen.getByTestId("run-search-now-button"));
            await waitFor(() => {
              expect(screen.getByTestId("search-status-load-error")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("search-status-uncertain")).not.toBeInTheDocument();

            // The click's own poll attempt now also times out --
            // `searchStatusUncertain` goes true. THE COLLISION: both flags
            // are now true at once. Only one row may render.
            await advanceInChunks(600_000, 5000);
            await waitFor(() => {
              expect(screen.getByTestId("search-status-uncertain")).toBeInTheDocument();
            });
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();
          } finally {
            vi.useRealTimers();
          }
        });

        it("does NOT show the stale load error when a LATER click's status check succeeds and finishes BEFORE the mount-time request's own timeout fires (reverse-ordering review fix)", async () => {
          // The reviewer's probe for the ordering FIX 1 left open. FIX 1
          // closed failure -> success (mount fails first, a later success
          // clears it). This is the REVERSE: the mount-time
          // loadSearchStatus is STILL IN FLIGHT (hung, not yet timed out)
          // when the user clicks "Run search now" -- ordinary, since the
          // status area is blank and nothing tells them to wait. The
          // click's own pollSearchStatus call succeeds immediately and
          // renders the real status line. ONLY THEN does the mount
          // request's own REQUEST_TIMEOUT_MS fire. Before the fix, nothing
          // stopped that timeout from writing `searchStatusLoadFailed(true)`
          // afterward -- producing the identical stacked-row defect, just
          // reached through the other ordering. A guard on
          // `pollLoopActiveRef` alone does not fix this: that poll loop
          // has already finished and released the ref (a single completed
          // run) by the time the mount call's timeout fires.
          vi.useFakeTimers({ shouldAdvanceTime: true });
          try {
            const oneRow: ListApplicationsResponse = {
              applications: [
                makeApplication({ id: "app-1", company: "Acme Co", role: "Engineer" }),
              ],
              pagination: { limit: 20, offset: 0, total: 1 },
            };
            const completedRun = makeSearchRun({ newApplicationCount: 2 });

            // Call #1 to /search/status is the mount-time load -- hangs
            // until its own signal aborts. Every call after that is the
            // click's own poll (and any live-update refetch it triggers)
            // -- answers immediately and successfully.
            let searchStatusCallCount = 0;
            const fetchMock = vi
              .fn()
              .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.includes("/preferences") && !url.includes("/application-preferences")) {
                  return Promise.resolve(preferencesResponse());
                }
                if (url.includes("/applications") && !url.includes("/tailored-resume")) {
                  return Promise.resolve(jsonResponse(oneRow));
                }
                if (url.includes("/search/run")) {
                  return Promise.resolve(jsonResponse({ started: true }, 202));
                }
                if (url.includes("/search/status")) {
                  searchStatusCallCount += 1;
                  if (searchStatusCallCount === 1) {
                    return hangingResponse(init?.signal);
                  }
                  return Promise.resolve(
                    jsonResponse(statusResponse({ running: false, lastRun: completedRun })),
                  );
                }
                return Promise.resolve(jsonResponse(oneRow));
              });
            vi.stubGlobal("fetch", fetchMock);

            render(<DashboardPage />);

            await waitFor(() => {
              expect(screen.getByTestId("application-list")).toBeInTheDocument();
            });
            // Mount-time load is still hung at this point -- no time has
            // been advanced yet, so REQUEST_TIMEOUT_MS has not fired.
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();

            // The click happens INSIDE the mount call's still-open timeout
            // window -- this is the ordering the fix is about.
            fireEvent.click(screen.getByTestId("run-search-now-button"));

            // The click's own status check succeeds and finishes FIRST --
            // the real status line appears while the mount call is still
            // hanging, unresolved.
            await waitFor(() => {
              expect(screen.getByTestId("search-status-last-run")).toHaveTextContent("Found 2 new");
            });
            expect(screen.getByTestId("run-search-now-button")).not.toBeDisabled();
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();

            // NOW the mount-time request's own REQUEST_TIMEOUT_MS fires --
            // proven at the 600,000ms scale, not just past the 15s budget.
            await advanceInChunks(600_000, 5000);

            // THE REGRESSION: without the fix, this write of
            // `searchStatusLoadFailed(true)` happens unconditionally, and
            // the stale error renders directly beside the real, already-
            // successful status line above it.
            expect(screen.queryByTestId("search-status-load-error")).not.toBeInTheDocument();
            expect(screen.getByTestId("search-status-last-run")).toHaveTextContent("Found 2 new");
          } finally {
            vi.useRealTimers();
          }
        });
      });
    });

    describe("header right column fits a 375px viewport (ticket cdc84e2)", () => {
      /**
       * jsdom cannot measure real layout (no box model), so these assert
       * the MECHANISM that fixes the overflow, not the pixel outcome
       * itself. The pixel claim -- 436/375 (successful run), 436/375
       * (failed sources), 498/375 (uncertain status), 367/320 (trigger
       * error, no prior run) on `main`, all 320/320-414/414 on this
       * branch, 1280px byte-identical before/after for this column's
       * container rect and every one of settings-link, preferences-link,
       * application-preferences-link, run-search-now-button,
       * search-status, and search-status-failed-sources -- rests on a
       * real Chromium measurement (a throwaway harness in the
       * scratchpad, deleted before commit), reported separately, not on
       * anything this test runs.
       *
       * KNOWN HOLE (opus review on this ticket, confirmed by building
       * both and re-measuring): these are presence/absence assertions on
       * TODAY's classes, so they are blind to a future ADDITIVE class
       * that wins in the cascade without removing the one being
       * asserted. Two concrete mutations both pass every test below
       * (and the full suite) while reintroducing the original bug:
       *
       *   1. Adding `min-w-fit` alongside `min-w-0` on the outer right
       *      column. `toContain("min-w-0")` still passes -- the string
       *      is still there -- but Tailwind emits `min-w-fit` later in
       *      the stylesheet, so it wins. Measured: 429/320, 429/360,
       *      429/375, 429/414 -- the original bug, verbatim. This is a
       *      plausible real edit, not a contrived one: the 640-768px
       *      band above wraps the status line to two lines, and "stop
       *      that line from wrapping" is exactly the kind of tweak that
       *      reaches for `min-w-fit`.
       *   2. Adding `shrink-0` to the LEFT column (the sibling of the
       *      column these tests inspect). Nothing here asserts anything
       *      about the left column, so this passes clean. Measured:
       *      445/320 -- WORSE than the bug this ticket fixed, because
       *      the right column can no longer absorb any of the shrink
       *      either. Also a plausible edit: ticket 43d44d0 made exactly
       *      this kind of "stop the heading from shrinking" change next
       *      door, on the card row.
       *
       * A jsdom test can't close this hole (it has no box model, so it
       * can't tell "wins in the cascade" from "present in the string"),
       * and that limit is exactly why the Chromium measurement above is
       * the real guard, not these assertions. Noting the shape here so
       * whoever next edits either column knows what a green suite does
       * and doesn't cover.
       */
      it("removes shrink-0 from the right column and whitespace-nowrap from its three links, with min-w-0 down the chain, so the column can actually shrink/wrap instead of pinning its own max-content width", async () => {
        const lastRun = makeSearchRun({ newApplicationCount: 3 });
        vi.stubGlobal(
          "fetch",
          vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(jsonResponse(statusResponse({ lastRun })));
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          }),
        );

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
        });

        const settingsLink = screen.getByTestId("settings-link");
        const preferencesLink = screen.getByTestId("preferences-link");
        const applicationPreferencesLink = screen.getByTestId("application-preferences-link");
        const linksWrapper = settingsLink.parentElement as HTMLElement;
        expect(preferencesLink.parentElement).toBe(linksWrapper);
        expect(applicationPreferencesLink.parentElement).toBe(linksWrapper);
        const outerColumn = linksWrapper.parentElement as HTMLElement;

        const outerColumnClasses = outerColumn.className.split(/\s+/);
        expect(outerColumnClasses).not.toContain("shrink-0");
        expect(outerColumnClasses).toContain("min-w-0");
        expect(outerColumnClasses).toContain("flex-col");
        expect(outerColumnClasses).toContain("items-end");

        expect(linksWrapper.className.split(/\s+/)).toContain("min-w-0");

        for (const link of [settingsLink, preferencesLink, applicationPreferencesLink]) {
          const classes = link.className.split(/\s+/);
          expect(classes).not.toContain("whitespace-nowrap");
        }

        // The button-and-status wrapper (a sibling of linksWrapper, both
        // children of outerColumn) gets the same min-w-0 treatment.
        const searchStatus = screen.getByTestId("search-status");
        const buttonAndStatusWrapper = searchStatus.parentElement as HTMLElement;
        expect(buttonAndStatusWrapper.parentElement).toBe(outerColumn);
        expect(buttonAndStatusWrapper.className.split(/\s+/)).toContain("min-w-0");

        // Content-removal was explicitly out of scope -- all three links,
        // the button, and the status line are still present with their
        // real text, not hidden or replaced with an icon.
        expect(settingsLink).toHaveTextContent("Settings");
        expect(preferencesLink).toHaveTextContent("Search preferences");
        expect(applicationPreferencesLink).toHaveTextContent("ApplyBot preferences");
        expect(screen.getByTestId("run-search-now-button")).toHaveTextContent("Run search now");
      });

      it("gives the three links and the Run-search-now button a 44px-tall touch target below the sm breakpoint only (same h-11 sm:h-9 idiom d2449cf used on the card-row buttons), so 1280px keeps its pre-ticket height", async () => {
        const lastRun = makeSearchRun({ newApplicationCount: 3 });
        vi.stubGlobal(
          "fetch",
          vi.fn().mockImplementation((input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: ["Engineer"],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: ["greenhouse"],
                }),
              );
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(jsonResponse(statusResponse({ lastRun })));
            }
            return Promise.resolve(jsonResponse(EMPTY_APPLICATIONS));
          }),
        );

        render(<DashboardPage />);

        await waitFor(() => {
          expect(screen.getByTestId("search-status-last-run")).toBeInTheDocument();
        });

        for (const testId of [
          "settings-link",
          "preferences-link",
          "application-preferences-link",
        ]) {
          const classes = screen.getByTestId(testId).className.split(/\s+/);
          expect(classes).toContain("min-h-11");
          expect(classes).toContain("sm:min-h-0");
        }

        const buttonClasses = screen.getByTestId("run-search-now-button").className.split(/\s+/);
        expect(buttonClasses).toContain("h-11");
        expect(buttonClasses).toContain("sm:h-9");
      });
    });
  });

  describe("ApplyBot hidden (ticket 028607b, APPLYBOT_UI_ENABLED = false)", () => {
    beforeEach(() => {
      featureFlags.applybotUiEnabled = false;
    });

    function mockUnconfiguredUser(body: ListApplicationsResponse): ReturnType<typeof vi.fn> {
      // Exactly the state in which every ApplyBot surface WOULD show with
      // the flag on: applications exist, preferences unconfigured, nudge
      // not dismissed.
      const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/application-preferences/nudge-dismissed")) {
          return Promise.resolve(jsonResponse({ dismissed: false }));
        }
        if (url.includes("/application-preferences")) {
          return Promise.resolve(jsonResponse({ configured: false }));
        }
        return Promise.resolve(jsonResponse(body));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    it("renders no ApplyBot surface on the dashboard", async () => {
      const body: ListApplicationsResponse = {
        applications: [makeApplication({ id: "1", currentStatus: "backlog" })],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      const fetchMock = mockUnconfiguredUser(body);

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-row")).toBeInTheDocument();
      });
      // Let the preferences GETs settle so absence is not just "not loaded yet".
      await waitFor(() => {
        expect(screen.getByTestId("preferences-link")).toBeInTheDocument();
      });
      await act(async () => {
        await Promise.resolve();
      });

      // 1. the card button
      expect(screen.queryByTestId("apply-for-me-button")).not.toBeInTheDocument();
      // 2. the card's confirmation line
      expect(screen.queryByTestId("apply-for-me-toast")).not.toBeInTheDocument();
      // 3. the nudge card
      expect(screen.queryByTestId("application-preferences-nudge")).not.toBeInTheDocument();
      // 4. the nudge's CTA
      expect(screen.queryByTestId("application-preferences-nudge-cta")).not.toBeInTheDocument();
      // 5. the header link
      expect(screen.queryByTestId("application-preferences-link")).not.toBeInTheDocument();
      // 6. the calm queue display (ticket b3235ef)
      expect(screen.queryByTestId("applybot-queue-status")).not.toBeInTheDocument();
      // 7. and its surrounding panel (ticket 78a59aa) -- a SEPARATE
      //    element from the status line it wraps, and the one that now
      //    carries the border, the background and the page position. The
      //    status line vanishing does not prove the panel did.
      //
      //    MEASURED LIMIT OF THIS ASSERTION, found by mutating the panel's
      //    own `APPLYBOT_UI_ENABLED &&` guard away: this test still
      //    passes. It is the same defence in depth the mid-session
      //    flip test above was written for -- with the flag off the queue
      //    effect never fetches, so `applyBotQueue` stays null and the
      //    panel cannot render whatever its JSX guard says. That test,
      //    which flips the flag AFTER the state is populated, is what
      //    actually kills that mutant (confirmed: it is the only failure).
      //    Keep this line anyway -- it pins the surface list, which is
      //    what this test is for -- but do not read it as covering the
      //    guard.
      expect(screen.queryByTestId("applybot-queue")).not.toBeInTheDocument();
      // 8. the paused-jobs section (ticket b1f1a40). Gated by the same
      //    flag, and from ticket 78a59aa it is also what feeds the queue
      //    panel its paused count -- so with the flag off that wire must
      //    not exist either, in both directions.
      expect(screen.queryByTestId("applybot-needs-input")).not.toBeInTheDocument();
      // And by accessible name, not just test id.
      expect(screen.queryByRole("button", { name: /apply with applybot/i })).toBeNull();
      expect(screen.queryByRole("link", { name: /applybot preferences/i })).toBeNull();
      // Nothing anywhere on the page mentions ApplyBot by name -- the
      // catch-all for a surface nobody thought to list above (ticket
      // 78a59aa: "no ApplyBot affordance of ANY kind"). Scoped to the
      // rendered text, so it cannot be satisfied by an element that is
      // merely hidden.
      expect(document.body.textContent ?? "").not.toMatch(/applybot/i);
      // Non-ApplyBot neighbours are untouched.
      expect(screen.getByTestId("settings-link")).toBeInTheDocument();
      expect(screen.getByTestId("preferences-link")).toBeInTheDocument();
      // With the flag off there is nothing to feed the queue display, so
      // it must never even fetch -- not just hide once loaded. Both
      // ApplyBot reads an open dashboard makes, not only the queue one:
      // ticket 78a59aa made the needs-input read feed the queue panel, so
      // a leak of EITHER would put a number on screen.
      for (const endpoint of ["/applybot/jobs/queue", "/applybot/jobs/needs-input"]) {
        expect(fetchMock.mock.calls.some((call) => String(call[0]).includes(endpoint))).toBe(false);
      }
    });

    it("hides the confirmation line even if the toast state had been set", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(jsonResponse({ status: "enqueued", jobId: "job-1" }, 201)),
      );
      const application = makeApplication({ id: "1", currentStatus: "backlog" });
      const props = {
        application,
        applicationPreferencesConfigured: true,
        onMarkedNotInterested: () => {},
        onStatusConflict: async () => {},
      };
      featureFlags.applybotUiEnabled = true;
      const { rerender } = render(<ApplicationRow {...props} />);
      fireEvent.click(screen.getByTestId("apply-for-me-button"));
      await waitFor(() => {
        expect(screen.getByTestId("apply-for-me-toast")).toBeInTheDocument();
      });

      featureFlags.applybotUiEnabled = false;
      rerender(<ApplicationRow {...props} />);
      expect(screen.queryByTestId("apply-for-me-toast")).not.toBeInTheDocument();
      expect(screen.queryByTestId("apply-for-me-button")).not.toBeInTheDocument();
    });
  });

  /**
   * Ticket 7b83601 moved the Gmail status-check/import preview
   * (GmailScaffoldSection, ticket bc73c22) from a standalone-only page onto
   * the real dashboard. Ticket c8c57e9 then (a) deleted that standalone
   * page and its test file -- GmailScaffoldPage.test.tsx's 15 state tests
   * live HERE now, driven through the real dashboard mount instead of the
   * deleted wrapper page, so nothing was dropped -- and (b) stripped the
   * component's rendered output down to two buttons and the result
   * underneath, removing the banner/preamble entirely, and (c) added a
   * second, independent gate: neither button renders until
   * `lastSearchRun !== null`. This describe proves all three: the WIRING
   * (present in the right place only once the gate is satisfied,
   * completely absent when it is not), the gate itself, the
   * absence of any scaffold/mock/fake/preview/banner text, and the
   * component's own state machine (the honest "no changes first" /
   * "unsure" rotation, and the import approve/reject/create flow).
   */
  describe("Gmail email tools on the dashboard (ticket 7b83601; ticket c8c57e9 trim + search gate; ticket 0022243 made the import half real; ticket 2dd48a2 removed the UI flag)", () => {
    const GMAIL_SECTION_TEST_IDS = [
      "dashboard-gmail-scaffold",
      "email-tools-section",
      // ONE button as of ticket 904e7bc (Nicole's decision, 2026-12-22):
      // "Update from email" replaced both "Import applications from email"
      // and "Update job statuses from email".
      "gmail-email-update-button",
      // Ticket 733aaa1 (epic 7cb2f02): the recruiter-outreach entry point
      // moved from the header links column into this section's row, so it
      // now shares this section's gate for the first time. Its presence
      // is asserted in detail in the "recruiter-outreach entry, moved
      // beside it (ticket 733aaa1)" tests below; its ABSENCE before a
      // search has run is covered here, same as every other id in this
      // list.
      "recruiter-outreach-entry",
      // NOT "gmail-email-update-helper" (removed here, review fix,
      // ticket 9f87110): since that ticket moved the helper text into a
      // closed-by-default tooltip, its absence is already implied by the
      // whole section being absent (the gate test below only ever
      // asserts absence over this list) -- keeping it here asserted nothing
      // this array's own entries didn't already cover, and the old comment
      // ("the copy is as much the deliverable as the button is") no longer
      // matches what this list is for. The copy's own verbatim-text
      // assertion lives in "the helper tooltip (ticket 9f87110)" below.
    ] as const;

    /**
     * c8c57e9's headline acceptance criterion ("no banner text, no
     * 'scaffold'/'mock'/'fake'/'preview' string in the rendered DOM").
     * Checked against `document.body.textContent`, i.e. what is actually on
     * screen -- not against the source, and not against attributes (the
     * `gmail-*-section`/`dashboard-gmail-scaffold` test ids are deliberately
     * NOT in scope; they are invisible to a user).
     *
     * Review fix (c8c57e9 adversarial review): this lived inline in the
     * initial-state test only, which meant every state reachable by
     * CLICKING a button was unchecked -- putting "Preview:" back on the
     * done-state "Start over" button passed the entire suite. Hoisted here
     * so every state can assert it, and asserted in all of them below.
     */
    const BANNED_NARRATION = [/scaffold/i, /\bmock\b/i, /\bfake\b/i, /preview/i] as const;

    function expectNoBannedNarration(whichState: string) {
      const onScreen = document.body.textContent ?? "";
      for (const banned of BANNED_NARRATION) {
        expect(onScreen, `banned narration on screen in the ${whichState} state`).not.toMatch(
          banned,
        );
      }
    }

    /** One completed search run's summary -- shape GET /search/status's `lastRun` reports. */
    function makeGmailSectionSearchRun(
      overrides: Partial<SearchRunSummaryResponse> = {},
    ): SearchRunSummaryResponse {
      return {
        id: "run-1",
        triggeredBy: "manual",
        startedAt: "2026-12-07T10:00:00.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        newApplicationCount: 1,
        sources: {},
        error: null,
        ...overrides,
      };
    }

    /** One POST /email-import/scan or /email-import/scan/resume response body. */
    function makeScanResponse(
      overrides: Partial<EmailImportScanResponse> = {},
    ): EmailImportScanResponse {
      return {
        scanId: "scan-1",
        windowStart: "2026-09-01T00:00:00.000Z",
        windowEnd: "2026-12-07T10:00:00.000Z",
        lookbackDays: 90,
        rows: [],
        createdApplications: [],
        createdCount: 0,
        uncertainRows: [],
        uncertainCount: 0,
        notApplicationCount: 0,
        approvedCount: 0,
        applicationDeletedCount: 0,
        dismissedCount: 0,
        alreadyTrackedCount: 0,
        threadGroupedCount: 0,
        skippedCount: 0,
        outOfWindowCount: 0,
        examinedCount: 0,
        oldestReceivedAt: null,
        remaining: 0,
        moreToList: false,
        capped: false,
        complete: true,
        senderDomains: [],
        statusUpdates: [],
        statusChoices: [],
        statusUnchangedCount: 0,
        ...overrides,
      };
    }

    /** One already-applied status update inside a scan response's
     * `statusUpdates` (ticket 904e7bc). */
    function makeStatusUpdate(
      overrides: Partial<EmailStatusUpdateResponse> = {},
    ): EmailStatusUpdateResponse {
      return {
        messageId: "msg-1",
        applicationId: "app-1",
        company: "Dropbox",
        role: "Product Manager",
        status: "rejected",
        ...overrides,
      };
    }

    /** One ambiguous status email inside a scan response's `statusChoices`. */
    function makeStatusChoice(
      overrides: Partial<EmailStatusChoiceResponse> = {},
    ): EmailStatusChoiceResponse {
      return {
        messageId: "msg-choice-1",
        company: "Affirm",
        role: null,
        sender: "no-reply@affirm.example",
        receivedAt: "2026-12-03T00:00:00.000Z",
        status: "rejected",
        candidates: [
          {
            applicationId: "app-a",
            company: "Affirm",
            role: "Backend Engineer",
            currentStatus: "applied",
          },
          {
            applicationId: "app-b",
            company: "Affirm",
            role: "Staff Engineer",
            currentStatus: "interviewing",
          },
        ],
        ...overrides,
      };
    }

    /**
     * One row inside `rows` -- which, since the inversion (ticket 762db9a),
     * is NORMALLY EMPTY and renders nowhere. Kept as a fixture precisely so
     * the test below can prove that: a scan carrying leftover `rows` must not
     * put a single one of them on screen.
     */
    function makeImportCandidate(
      overrides: Partial<EmailImportCandidateResponse> = {},
    ): EmailImportCandidateResponse {
      return {
        id: "cand-1",
        company: "Stripe",
        role: "Backend Engineer",
        sender: "careers@stripe.com",
        senderDomain: "stripe.com",
        receivedAt: "2026-12-03T00:00:00.000Z",
        category: "application_confirmation",
        applicationConfidence: 92,
        suggestedStatus: "applied",
        ...overrides,
      };
    }

    /**
     * ONE APPLICATION THE SCAN ITSELF CREATED (ticket 762db9a) -- the output
     * of an inverted import, and what this panel actually renders.
     *
     * `applicationId` is the handle removal uses (DELETE /applications/:id),
     * which is why it, not `messageId`, is what the created list is keyed on.
     */
    function makeCreatedApplication(
      overrides: Partial<EmailImportCreatedApplicationResponse> = {},
    ): EmailImportCreatedApplicationResponse {
      return {
        messageId: "msg-1",
        applicationId: "app-1",
        company: "Stripe",
        role: "Backend Engineer",
        status: "applied",
        ...overrides,
      };
    }

    /**
     * ONE EMAIL THE SCAN READ AND DELIBERATELY DID NOT ACT ON (ticket
     * 762db9a). `company` is NULLABLE here and nowhere else, because
     * `no_company` -- the extraction found no employer at all -- is one of
     * the two ways into this bucket.
     */
    function makeUncertainRow(
      overrides: Partial<EmailImportUncertainCandidateResponse> = {},
    ): EmailImportUncertainCandidateResponse {
      return {
        id: "unc-1",
        company: "Ramp",
        role: null,
        sender: "talent@ramp.example",
        senderDomain: "ramp.example",
        receivedAt: "2026-12-04T00:00:00.000Z",
        category: "application_confirmation",
        applicationConfidence: 55,
        reason: "low_confidence",
        ...overrides,
      };
    }

    /**
     * `lastRun` is the one thing most tests below vary (null -- never
     * searched; a completed run, possibly with zero new applications).
     * Every other endpoint gets a boring, successful response so the rest
     * of the dashboard mounts normally and isn't itself the reason
     * anything is/isn't on screen.
     *
     * `handlers` (ticket 0022243) answers the REAL email-import endpoints:
     * a scan/resume step reaching fetch with no `onScanStep` configured, or
     * an approve reaching fetch with no `onApprove` configured, throws
     * immediately rather than falling through to the applications-list
     * catch-all -- a silent wrong-shape body there would otherwise surface
     * as a confusing downstream assertion failure instead of a clear "this
     * test forgot to configure a handler".
     */
    function mockFetchForGmailSection(
      lastRun: SearchRunSummaryResponse | null,
      handlers: {
        onScanStep?: () => Promise<Response>;
        onApprove?: (candidateId: string) => Promise<Response>;
        /** POST /email-import/candidates/:id/status (ticket 904e7bc). */
        onPickStatus?: (candidateId: string, applicationId: string) => Promise<Response>;
        /** GET /email-import/pending-count (ticket 8cbe57b). Defaults to a
         * boring 0 -- "every other endpoint gets a boring, successful
         * response" extends to this one too, since most tests below have
         * nothing to say about the global pending count. */
        onPendingCount?: () => Promise<Response>;
        /**
         * GET /applications?limit=1000 (ticket f2cee54). Defaults to the
         * catch-all's single boring application. Pass this to vary the list
         * ACROSS reads, which is the only way to observe that the dashboard
         * refetched rather than merely rendered what it had on mount.
         */
        onListApplications?: () => Promise<Response>;
        /**
         * DELETE /applications/:id (ticket 945e806), the one-click removal of
         * a created row. Defaults to a boring success, like `onPendingCount`
         * -- a test with nothing to say about the delete still needs it not to
         * fall through to the catch-all (a 200 with an applications body would
         * read as success anyway, but only by accident).
         */
        onDeleteApplication?: (applicationId: string) => Promise<Response>;
      } = {},
    ) {
      const applicationsBody: ListApplicationsResponse = {
        applications: [makeApplication({ id: "1", currentStatus: "applied" })],
        pagination: { limit: 20, offset: 0, total: 1 },
      };
      return vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();

        if (url.includes("/email-import/pending-count")) {
          const respond =
            handlers.onPendingCount ??
            (() =>
              Promise.resolve(
                jsonResponse({ pendingCount: 0 } satisfies EmailImportPendingCountResponse),
              ));
          return respond();
        }
        if (url.includes("/email-import/candidates/") && url.includes("/status")) {
          if (!handlers.onPickStatus) {
            throw new Error(
              "mockFetchForGmailSection: a status pick reached fetch with no onPickStatus handler configured",
            );
          }
          const match = /\/email-import\/candidates\/([^/]+)\/status/.exec(url);
          const sent = JSON.parse(String(init?.body ?? "{}")) as { applicationId?: string };
          return handlers.onPickStatus(
            match ? decodeURIComponent(match[1]) : "",
            sent.applicationId ?? "",
          );
        }
        // DELETE /applications/:id -- the method is what distinguishes this
        // from the per-row tailored-resume GET on the same prefix.
        if (
          url.includes("/applications/") &&
          String(init?.method ?? "GET").toUpperCase() === "DELETE"
        ) {
          const match = /\/applications\/([^/?]+)/.exec(url);
          const respond = handlers.onDeleteApplication ?? (() => Promise.resolve(jsonResponse({})));
          return respond(match ? decodeURIComponent(match[1]) : "");
        }
        // GET /applications?limit=1000 -- the dashboard's own list. The `?` is
        // load-bearing: it is what separates the LIST read from every
        // `/applications/<id>/...` read the catch-all also answers.
        if (url.includes("/applications?") && handlers.onListApplications) {
          return handlers.onListApplications();
        }
        if (url.includes("/email-import/candidates/") && url.includes("/approve")) {
          if (!handlers.onApprove) {
            throw new Error(
              "mockFetchForGmailSection: an approve call reached fetch with no onApprove handler configured",
            );
          }
          const match = /\/email-import\/candidates\/([^/]+)\/approve/.exec(url);
          return handlers.onApprove(match ? decodeURIComponent(match[1]) : "");
        }
        if (url.includes("/email-import/scan")) {
          if (!handlers.onScanStep) {
            throw new Error(
              "mockFetchForGmailSection: a scan step reached fetch with no onScanStep handler configured",
            );
          }
          return handlers.onScanStep();
        }
        if (url.includes("/search/status")) {
          return Promise.resolve(
            jsonResponse({ running: false, lastRun } satisfies SearchStatusResponse),
          );
        }
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              titleInclude: [],
              nearLocations: [],
              remoteOk: false,
              dataSources: [],
            }),
          );
        }
        // Catch-all (applications list, the per-row tailored-resume check,
        // the nudge-dismissed check, etc.) -- the same "a 200 with an
        // unrecognized shape reads as 'nothing'" pattern already relied on
        // elsewhere in this file (see the tailored-resume describe below).
        return Promise.resolve(jsonResponse(applicationsBody));
      });
    }

    /** A FIFO queue of scan-step outcomes -- consumed one per
     * POST /email-import/scan or /email-import/scan/resume call, in the
     * order this test expects them to happen. Throws if the component asks
     * for more steps than the test queued, which is the point: an
     * unexpected extra call is a bug worth seeing, not silently 200ing. */
    function queuedScanSteps(
      steps: ReadonlyArray<
        | { ok: true; overrides?: Partial<EmailImportScanResponse> }
        | { ok: false; status: number; error: string; message?: string }
      >,
    ): () => Promise<Response> {
      const queue = [...steps];
      return async () => {
        const step = queue.shift();
        if (!step) {
          throw new Error(
            "queuedScanSteps: ran out of queued responses -- the component asked for more scan steps than this test expected",
          );
        }
        if (step.ok) return jsonResponse(makeScanResponse(step.overrides));
        return jsonResponse(
          { error: step.error, message: step.message ?? step.error },
          step.status,
        );
      };
    }

    /** Same idea as queuedScanSteps, for POST .../candidates/:id/approve. */
    function queuedApprove(
      entries: ReadonlyArray<{ status: number; body: unknown }>,
    ): (candidateId: string) => Promise<Response> {
      const queue = [...entries];
      return async () => {
        const entry = queue.shift();
        if (!entry) {
          throw new Error("queuedApprove: ran out of queued responses");
        }
        return jsonResponse(entry.body, entry.status);
      };
    }

    /**
     * Like queuedScanSteps, but each step's response is held open until
     * the test explicitly calls `resolveNext` -- needed whenever a test
     * has to observe an INTERMEDIATE step's render before the next one
     * starts. queuedScanSteps resolves every step immediately, and every
     * `await` in the component's own stepping loop is still a genuine
     * microtask yield -- but with nothing slowing any step down, all of
     * them can settle inside the SAME microtask flush, before the test's
     * own `await waitFor(...)` ever gets a turn to poll the DOM. That is
     * not hypothetical: it is exactly what happened the first time the
     * capped-note and multi-step-progress tests below were written against
     * queuedScanSteps -- both raced straight through to the final
     * `complete: true` step and never observed the intermediate one.
     */
    function gatedScanSteps(): {
      onScanStep: () => Promise<Response>;
      resolveNext: (
        outcome:
          | { ok: true; overrides?: Partial<EmailImportScanResponse> }
          | { ok: false; status: number; error: string; message?: string },
      ) => void;
    } {
      const pending: Array<(response: Response) => void> = [];
      return {
        onScanStep: () =>
          new Promise<Response>((resolve) => {
            pending.push(resolve);
          }),
        resolveNext: (outcome) => {
          const resolve = pending.shift();
          if (!resolve) {
            throw new Error("gatedScanSteps: no step is currently waiting to be resolved");
          }
          if (outcome.ok) {
            resolve(jsonResponse(makeScanResponse(outcome.overrides)));
            return;
          }
          resolve(
            jsonResponse(
              { error: outcome.error, message: outcome.message ?? outcome.error },
              outcome.status,
            ),
          );
        },
      };
    }

    it("renders none of this section's buttons -- including the recruiter-outreach entry moved here by ticket 733aaa1 -- when the user has never completed a search run (ticket c8c57e9's gate -- the first thing a freshly nuked account will hit; the only gate left since ticket 2dd48a2 removed the flag)", async () => {
      vi.stubGlobal("fetch", mockFetchForGmailSection(null));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });
      await act(async () => {
        await Promise.resolve();
      });

      for (const testId of GMAIL_SECTION_TEST_IDS) {
        expect(screen.queryByTestId(testId)).not.toBeInTheDocument();
      }
      expect(screen.getByTestId("status-filter-pills")).toBeInTheDocument();
    });

    it("renders ONE button, with Nicole's label, in the right place, once a completed search run exists -- and no banner/scaffold/mock/fake/preview text anywhere, and no permanent helper paragraph", async () => {
      vi.stubGlobal("fetch", mockFetchForGmailSection(makeGmailSectionSearchRun()));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-gmail-scaffold")).toBeInTheDocument();
      });

      const pills = screen.getByTestId("status-filter-pills");
      const gmailSection = screen.getByTestId("dashboard-gmail-scaffold");
      const list = screen.getByTestId("application-list");

      // TICKET 904e7bc: the two buttons collapsed into one. Asserted as text
      // and not only by test id -- the approved copy IS the deliverable here,
      // and a test that only looked up data-testid would not notice it
      // changing (review fix, c8c57e9, which this inherits).
      const updateButton = screen.getByTestId("gmail-email-update-button");
      expect(updateButton).toHaveTextContent("Update from email");

      // ...and the retired labels are GONE, not merely unasserted. Both were
      // chosen by Nicole herself at the time ("Import applications from
      // email" on 2026-12-20) and are explicitly retired by her 2026-12-22
      // decision, so leaving either on screen would be shipping a label she
      // has since replaced.
      const onScreen = document.body.textContent ?? "";
      expect(onScreen).not.toContain("Import applications from email");
      expect(onScreen).not.toContain("Update job statuses from email");
      expect(screen.queryByTestId("gmail-manual-check-button")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-import-scan-button")).not.toBeInTheDocument();

      // THE HELPER TEXT moved from a permanent paragraph into a hover/focus
      // tooltip (ticket 9f87110 -- Nicole: "i envisioned it being a hover
      // helper, instead of in the dashboard. just for declutter"). It is
      // genuinely ABSENT from the default render, not merely hidden by CSS
      // -- that is what makes this a real declutter rather than a cosmetic
      // one. The verbatim-copy assertion that used to live here moved into
      // the dedicated tooltip tests below (not deleted -- see "the helper
      // tooltip (ticket 9f87110)").
      expect(screen.queryByTestId("gmail-email-update-helper")).not.toBeInTheDocument();

      // TICKET 8ccf4ac ("the buttons are still too bright... black with
      // white text"): `secondary` is the dark-surface/light-token pair she
      // is describing, and button.tsx's `buttonVariants` only puts
      // `bg-secondary` on that variant. Carried forward unchanged onto the
      // one button that remains.
      expect(updateButton).toHaveClass("bg-secondary");

      // Nothing but the button and its helper until it is clicked: no result
      // line, no found list, no choices.
      expect(screen.queryByTestId("gmail-check-status-line")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-import-found")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gmail-status-choices")).not.toBeInTheDocument();

      // TICKET e0eaaf8 acceptance criterion: no batch/create button
      // anywhere in the import flow, in any state.
      expect(screen.queryByTestId("gmail-import-create-button")).not.toBeInTheDocument();

      // DOM order proves placement in the spot the ticket named: the Gmail
      // section renders BEFORE the status filter pills, which render before
      // the card list. None of the three contains any of the others, so
      // compareDocumentPosition returns the single
      // DOCUMENT_POSITION_FOLLOWING bit with nothing else set.
      expect(gmailSection.compareDocumentPosition(pills)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(pills.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

      // THE WHOLE ASK (Nicole: "I didn't want the brown panel ... the
      // whole scaffolding warning"): none of this narration is on screen
      // anywhere, inside the section or out.
      expectNoBannedNarration("initial");
    });

    /**
     * THE RECRUITER-OUTREACH ENTRY, MOVED BESIDE IT (ticket 733aaa1, epic
     * 7cb2f02). Nicole, having looked at the merged faa49d9 prototype on her
     * own dashboard: "I intended for it to be a button, though, right to the
     * right of the other one involving email updates." It used to be a text
     * link in DashboardPage's header links column, rendered unconditionally;
     * it is now a `<Button>` inside this section's one-(now-two-)button row,
     * which means it shares this section's `lastSearchRun !== null` gate for
     * the first time -- that absence is covered by the GMAIL_SECTION_TEST_IDS
     * gate test above. These tests cover its presence once the gate is open.
     */
    describe("the recruiter-outreach entry, moved beside it (ticket 733aaa1)", () => {
      it('renders as a Button immediately to the right of "Update from email", in the same row, exactly once in the whole document, with the byte-identical label', async () => {
        vi.stubGlobal("fetch", mockFetchForGmailSection(makeGmailSectionSearchRun()));

        render(<DashboardPage />);

        const updateButton = await screen.findByTestId("gmail-email-update-button");

        // Exactly once -- not "present", a COUNT. getAllByTestId throws if
        // there are zero matches and returns every match if there is more
        // than one, so this fails loudly in both directions: it would catch
        // the old header-column control still being rendered alongside the
        // new one just as readily as it would catch the new one being
        // missing entirely.
        const entries = screen.getAllByTestId("recruiter-outreach-entry");
        expect(entries).toHaveLength(1);
        const entry = entries[0];

        expect(entry.tagName).toBe("BUTTON");
        // Byte-identical to the label she approved on faa49d9 -- she did not
        // ask for new copy. Strict equality, not toHaveTextContent's
        // whitespace-normalizing match, so a stray leading/trailing space
        // would fail this.
        expect(entry.textContent).toBe("Find and email old recruiters");

        // It no longer renders in the header links column: it is inside
        // this section now, not a sibling of it.
        const section = screen.getByTestId("email-tools-section");
        expect(within(section).getByTestId("recruiter-outreach-entry")).toBe(entry);
        expect(screen.queryByTestId("application-preferences-link")).toBeInTheDocument();

        // "Immediately to the right of" Update from email, in the same row:
        // DOM order has it following the update button, and both buttons
        // share the same parent element (the row container), so this is a
        // sibling relationship, not merely "somewhere later in the section".
        expect(updateButton.compareDocumentPosition(entry)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(entry.parentElement).toBe(updateButton.parentElement);

        // Same control as before: opens/closes the same pane.
        expect(screen.queryByTestId("recruiter-outreach-pane")).not.toBeInTheDocument();
        fireEvent.click(entry);
        expect(screen.getByTestId("recruiter-outreach-pane")).toBeInTheDocument();
        fireEvent.click(screen.getByTestId("close-recruiter-outreach-pane"));
        expect(screen.queryByTestId("recruiter-outreach-pane")).not.toBeInTheDocument();
      });

      it("puts both buttons in a row that wraps rather than overflowing at 320px -- asserts the wrapping classes only; jsdom evaluates no media query and measures no width, so this is not proof of the rendered width", async () => {
        vi.stubGlobal("fetch", mockFetchForGmailSection(makeGmailSectionSearchRun()));

        render(<DashboardPage />);

        const updateButton = await screen.findByTestId("gmail-email-update-button");
        const row = updateButton.parentElement;
        expect(row).not.toBeNull();
        expect(row).toHaveClass("flex");
        expect(row).toHaveClass("flex-wrap");
      });

      it("is irrelevant to APPLYBOT_UI_ENABLED -- renders the same with the flag off, which never gated this control", async () => {
        featureFlags.applybotUiEnabled = false;
        vi.stubGlobal("fetch", mockFetchForGmailSection(makeGmailSectionSearchRun()));

        render(<DashboardPage />);

        await screen.findByTestId("gmail-email-update-button");
        expect(screen.getAllByTestId("recruiter-outreach-entry")).toHaveLength(1);
        // Confirms the flag really was off for this render, so the assertion
        // above isn't vacuous.
        expect(screen.queryByTestId("application-preferences-link")).not.toBeInTheDocument();
      });
    });

    /**
     * THE HELPER TOOLTIP (ticket 9f87110). Nicole: "i envisioned it being a
     * hover helper, instead of in the dashboard. just for declutter can we
     * do it that way." The permanent paragraph is gone (asserted above);
     * these tests are where its old assertions moved to, plus the two new
     * accessibility criteria the ticket added because a hover-only
     * affordance is invisible to keyboard and touch users.
     *
     * jsdom has no layout engine, so nothing here can assert the tooltip's
     * on-screen position or that it looks right -- that is a real gap and
     * needs Nicole's own eye on the running app, not a test substitute.
     */
    describe("the helper tooltip (ticket 9f87110)", () => {
      beforeEach(() => {
        vi.stubGlobal("fetch", mockFetchForGmailSection(makeGmailSectionSearchRun()));
      });

      it("reveals Nicole's approved helper text, verbatim, on keyboard focus of the button -- reachable with no pointer at all", async () => {
        render(<DashboardPage />);
        const button = await screen.findByTestId("gmail-email-update-button");

        // Closed by default -- the paragraph really is gone, not just
        // visually collapsed.
        expect(screen.queryByTestId("gmail-email-update-helper")).not.toBeInTheDocument();

        fireEvent.focus(button);

        await waitFor(() => {
          expect(screen.getByTestId("gmail-email-update-helper")).toBeInTheDocument();
        });
        // THE TEXT, VERBATIM -- this is the assertion that used to sit on
        // the permanent paragraph. `toHaveTextContent` normalises
        // whitespace, so JSX line-wrapping is not what this is sensitive
        // to; a changed word is.
        expect(screen.getByTestId("gmail-email-update-helper")).toHaveTextContent(
          "We'll look through your recent email for job applications you've made and any updates on ones you're already tracking.",
        );
        // Review fix (9f87110 adversarial review): c8c57e9 hoisted this
        // check specifically so every REACHABLE state asserts it, not just
        // the ones already written when it was hoisted. The tooltip being
        // open is a newly reachable state and was skipped here originally.
        expectNoBannedNarration("tooltip-open/focus");

        fireEvent.blur(button);
        await waitFor(() => {
          expect(screen.queryByTestId("gmail-email-update-helper")).not.toBeInTheDocument();
        });
      });

      /**
       * THE ACTUAL ASK, NOT JUST THE ACCESSIBLE FALLBACK (review fix,
       * 9f87110 adversarial review). The keyboard-focus test above proves
       * the text is reachable with no pointer at all, but Nicole asked for
       * a HOVER helper by name, and nothing was exercising that path --
       * hover-open could regress to nothing and every other test here would
       * stay green.
       *
       * jsdom's synthetic PointerEvent carries no `pointerType` (it reads
       * as `""`, not `"mouse"`), and Radix only special-cases
       * `pointerType === "touch"` to skip the hover-open handler -- so a
       * plain `pointerMove` takes the same code path a real mouse does.
       * Radix's `TooltipProvider` default `delayDuration` is 700ms; fake
       * timers make that deterministic instead of a real 700ms+ sleep in
       * the suite.
       */
      it("reveals the same helper text on pointer hover, after Radix's open delay -- the behaviour Nicole actually asked for", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          render(<DashboardPage />);
          const button = await screen.findByTestId("gmail-email-update-button");

          expect(screen.queryByTestId("gmail-email-update-helper")).not.toBeInTheDocument();

          fireEvent.pointerMove(button);

          // Not yet -- still inside the delay.
          expect(screen.queryByTestId("gmail-email-update-helper")).not.toBeInTheDocument();

          await act(async () => {
            await vi.advanceTimersByTimeAsync(800);
          });

          expect(screen.getByTestId("gmail-email-update-helper")).toBeInTheDocument();
          expect(screen.getByTestId("gmail-email-update-helper")).toHaveTextContent(
            "We'll look through your recent email for job applications you've made and any updates on ones you're already tracking.",
          );
          // Radix's own open-by-hover state attribute, and the same
          // aria-describedby wiring the focus path gets -- hover is not a
          // second, lesser implementation of this.
          expect(button).toHaveAttribute("data-state", "delayed-open");
          expect(button.getAttribute("aria-describedby")).toBe(
            screen.getByTestId("gmail-email-update-helper").id,
          );
          expectNoBannedNarration("tooltip-open/hover");
        } finally {
          vi.useRealTimers();
        }
      });

      it("wires the tooltip to the button via aria-describedby while it is open, so a screen reader announces it unprompted", async () => {
        render(<DashboardPage />);
        const button = await screen.findByTestId("gmail-email-update-button");

        // Not wired at all before anything has opened it.
        expect(button).not.toHaveAttribute("aria-describedby");

        fireEvent.focus(button);

        let describedById: string | null = null;
        await waitFor(() => {
          describedById = button.getAttribute("aria-describedby");
          expect(describedById).toBeTruthy();
        });

        const helper = screen.getByTestId("gmail-email-update-helper");
        // The id the button points at IS the tooltip content's own id --
        // this is the actual wiring a screen reader follows, not just two
        // attributes that happen to both be present.
        expect(helper.id).toBe(describedById);
        expectNoBannedNarration("tooltip-open/aria-describedby-check");
      });
    });

    it("still renders the button when the completed run found zero new applications -- 'has searched' is not 'search found something'", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetchForGmailSection(makeGmailSectionSearchRun({ newApplicationCount: 0 })),
      );

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("dashboard-gmail-scaffold")).toBeInTheDocument();
      });
      expect(screen.getByTestId("gmail-email-update-button")).toBeInTheDocument();
    });

    /**
     * TICKET 0022243 made this real (the import button's fixtures are gone --
     * every test here drives the real apps/api/src/email/import/routes.ts
     * contract through a mocked fetch, via queuedScanSteps above). TICKET
     * 216a3b6 INVERTED IT, and these tests were rewritten wholesale rather
     * than adjusted, because the flow they described no longer exists:
     *
     *  - The scan CREATES applications (ticket 762db9a, the API half); it
     *    does not offer candidates. There is no Approve button, no Reject
     *    button, no per-row decision -- `expectNoApprovalControls` asserts
     *    that as a property of the screen rather than as a missing test.
     *  - `rows` is normally EMPTY and is rendered nowhere. Reading it as
     *    "Found 0 possible applications" while the backend wrote to her
     *    tracker is the exact defect that held 762db9a at the review gate.
     *  - A REPORT replaces the approval gate as Nicole's oversight (ticket
     *    633c31a, absorbing a3c9527 and 9eed4e5), and the dashboard's own
     *    list refreshes itself (ticket f2cee54).
     *
     * The tests this replaced are accounted for on the ticket. Of the
     * mechanics, everything that survived the inversion is still asserted
     * here (the stepping walk and its scanId, cancellation on Done, the
     * capped note, re-consent versus a generic failure, the swallowed 409,
     * the spinner, the pending count); what went with the gate are the
     * approve, skip and un-skip tests, which have no control left to click.
     */
    describe("the inverted email import (ticket 216a3b6, epic 4ac17ee)", () => {
      async function renderWithImportMocks(handlers: {
        onScanStep?: () => Promise<Response>;
        onApprove?: (candidateId: string) => Promise<Response>;
        /** GET /email-import/pending-count (ticket 8cbe57b). */
        onPendingCount?: () => Promise<Response>;
        /** GET /applications?limit=1000 (ticket f2cee54's refresh). */
        onListApplications?: () => Promise<Response>;
        /** DELETE /applications/:id (ticket 945e806, one-click removal). */
        onDeleteApplication?: (applicationId: string) => Promise<Response>;
      }) {
        vi.stubGlobal("fetch", mockFetchForGmailSection(makeGmailSectionSearchRun(), handlers));
        render(<DashboardPage />);
        const scanButton = await screen.findByTestId("gmail-email-update-button");
        return scanButton;
      }

      /**
       * One line of the report, by the population it is about. The report is
       * a list of `data-population`-tagged lines rather than a prose
       * paragraph precisely so each population can be asserted (and found to
       * be ABSENT) on its own -- the old single-paragraph summary was how
       * `alreadyTrackedCount` managed to be on the wire and unread for days
       * (ticket a3c9527).
       */
      function reportLine(population: string): HTMLElement | null {
        return document.querySelector<HTMLElement>(
          `[data-testid="gmail-import-report-line"][data-population="${population}"]`,
        );
      }

      /**
       * THE HEADLINE ACCEPTANCE CRITERION: no per-row approval exists
       * anywhere in the create path. Asserted as the ABSENCE of every
       * control the old gate had, on a screen that has just created things
       * -- the state where an approval control would be if one survived.
       */
      function expectNoApprovalControls() {
        expect(screen.queryByTestId("gmail-import-approve-button")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-reject-button")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-found")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-found-item")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-create-button")).not.toBeInTheDocument();
        // The copy, not just the ids: "Found N possible applications" was the
        // panel's own reading of `rows`, which 762db9a makes normally empty.
        expect(document.body.textContent ?? "").not.toContain("possible application");
      }

      it("shows what the scan created, with no approval control anywhere", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 5,
                createdCount: 2,
                createdApplications: [
                  makeCreatedApplication(),
                  makeCreatedApplication({
                    messageId: "msg-2",
                    applicationId: "app-2",
                    company: "Notion",
                    role: "Senior Engineer",
                    status: "rejected",
                  }),
                ],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        expect(screen.getByTestId("gmail-import-scanning")).toBeInTheDocument();

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(screen.queryByTestId("gmail-import-scanning")).not.toBeInTheDocument();

        expect(screen.getByTestId("gmail-import-report")).toHaveAttribute(
          "data-outcome",
          "created",
        );
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "2 applications added.",
        );
        // Her words, and the reason they are not "remove anything we got
        // wrong": a row can be correct and still unwanted.
        expect(screen.getByTestId("gmail-import-report-action")).toHaveTextContent(
          "Remove anything you don't want tracked.",
        );

        const items = screen.getAllByTestId("gmail-import-created-item");
        expect(items).toHaveLength(2);
        expect(items[0]).toHaveTextContent("Stripe -- Backend Engineer");
        expect(items[0]).toHaveTextContent("Added as Applied");
        expect(items[1]).toHaveTextContent("Notion -- Senior Engineer");
        expect(items[1]).toHaveTextContent("Added as Rejected");
        // Every row can be removed, and that is the only control on it.
        expect(screen.getAllByTestId("gmail-import-remove-button")).toHaveLength(2);
        expectNoApprovalControls();
      });

      /**
       * THE BUG THAT HELD 762db9a AT THE GATE, pinned from the web side.
       *
       * `rows` keeps its old derivation and is NORMALLY EMPTY after an
       * inverted scan; mid-scan it holds confident candidates that have not
       * been created yet (the create phase runs when the walk completes).
       * Either way it is not something she can act on, and the old component
       * -- which read ONLY `data.rows` -- would have rendered a non-empty
       * `rows` as a list of approvable candidates and an empty one as "Found
       * 0 possible applications" while the backend wrote to her tracker.
       *
       * So: a complete scan carrying BOTH a non-empty `rows` and real
       * creations must render the creations and nothing at all from `rows`.
       */
      it("renders nothing from `rows`, even when the server still reports some", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 9,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
                rows: [
                  makeImportCandidate({ id: "cand-left-over", company: "Linear" }),
                  makeImportCandidate({ id: "cand-left-over-2", company: "Vercel" }),
                ],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        expect(screen.getAllByTestId("gmail-import-created-item")).toHaveLength(1);
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "1 application added.",
        );
        // `rows`' own companies appear nowhere: the panel neither offers them
        // nor counts them as "found".
        const panel = screen.getByTestId("email-tools-section");
        expect(panel).not.toHaveTextContent("Linear");
        expect(panel).not.toHaveTextContent("Vercel");
        expectNoApprovalControls();
      });

      /**
       * "A SCAN THAT CREATES NOTHING SAYS SO IN WORDS, distinguishably from
       * one that did not run" -- ticket 633c31a's defect, which is the one
       * Nicole actually reported: after four hours of importing she could not
       * tell an import that did a lot from one that did nothing at all.
       *
       * The distinction is structural, not a 0 in a counter: no scan means NO
       * REPORT, and a scan that created nothing says "No applications added."
       * plus how many emails it read.
       */
      it("says 'No applications added.' in words, and renders no report at all before any scan has run", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            { ok: true, overrides: { complete: true, examinedCount: 6 } },
          ]),
        });

        // A scan that did not run: nothing, not a report full of zeroes.
        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toBeInTheDocument();
        });
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-report-headline")).not.toBeInTheDocument();

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        expect(screen.getByTestId("gmail-import-report")).toHaveAttribute(
          "data-outcome",
          "no_changes",
        );
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "No applications added.",
        );
        // "Nothing to do" versus "nothing happened" -- the distinction she
        // could not make at all without this number.
        expect(reportLine("examined")).toHaveTextContent("6 emails read.");
        // Nothing to remove, so no instruction to remove it.
        expect(screen.queryByTestId("gmail-import-report-action")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-created-list")).not.toBeInTheDocument();
      });

      it("says so when the window held no mail at all, rather than '0 emails read'", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            { ok: true, overrides: { complete: true, examinedCount: 0 } },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(reportLine("examined")).toHaveTextContent("No emails to read in this window.");
      });

      it("uses singular wording for exactly one created application and one email read", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 1,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "1 application added.",
        );
        expect(reportLine("examined")).toHaveTextContent("1 email read.");
      });

      // ------------------------------------------------------------------
      // TICKET a4a782c: an application whose job title is UNKNOWN is created
      // like any other, and the row must not read as "Affirm -- " with a
      // value that failed to load. Retitling it is ticket 20429b6, not this.
      // ------------------------------------------------------------------
      it("names an unknown job title in words on a created row, and keeps two from one company as two rows", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 2,
                createdCount: 2,
                createdApplications: [
                  makeCreatedApplication({
                    messageId: "m-a",
                    applicationId: "app-a",
                    company: "Affirm",
                    role: null,
                  }),
                  makeCreatedApplication({
                    messageId: "m-b",
                    applicationId: "app-b",
                    company: "Affirm",
                    role: null,
                  }),
                ],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getAllByTestId("gmail-import-created-item")).toHaveLength(2);
        });

        // Two rows, not one -- the merge trap, as the user would see it.
        for (const item of screen.getAllByTestId("gmail-import-created-item")) {
          expect(item).toHaveTextContent("Affirm");
          expect(item).toHaveTextContent(UNKNOWN_ROLE_LABEL);
        }
      });

      /**
       * ======================================================================
       * THE REPORT (ticket 633c31a, absorbing a3c9527 and 9eed4e5)
       * ======================================================================
       */

      /**
       * ----------------------------------------------------------------
       * REPORT ORDER (ticket 085ff79): CREATIONS LEAD, OR STATUSES DO
       * ----------------------------------------------------------------
       *
       * Her own rule, reasoned out loud from her real run: zero of 144
       * existing applications created, one rejection landed, and the
       * fixed order put the least informative line first --
       * "No applications added." ahead of the rejection. Crude on
       * purpose: `createdCount > 0` decides it, nothing more.
       *
       * Asserted BY POSITION, inside the report's own rendered text, not
       * by presence -- a test that only checked both lines existed would
       * pass with the bug intact.
       */
      it("leaves the headline first when something was created, even alongside a status change", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 5,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
                statusUpdates: [makeStatusUpdate()],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        const text = screen.getByTestId("gmail-import-report").textContent ?? "";
        const headlineIndex = text.indexOf("1 application added.");
        const statusIndex = text.indexOf("Status changed on Dropbox -- Product Manager.");
        expect(headlineIndex).toBeGreaterThanOrEqual(0);
        expect(statusIndex).toBeGreaterThanOrEqual(0);
        expect(headlineIndex).toBeLessThan(statusIndex);
        expectNoBannedNarration("report-order/created-leads");
      });

      it("promotes the status line above 'No applications added.' when nothing was created", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: { complete: true, examinedCount: 5, statusUpdates: [makeStatusUpdate()] },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        const text = screen.getByTestId("gmail-import-report").textContent ?? "";
        const headlineIndex = text.indexOf("No applications added.");
        const statusIndex = text.indexOf("Status changed on Dropbox -- Product Manager.");
        expect(headlineIndex).toBeGreaterThanOrEqual(0);
        expect(statusIndex).toBeGreaterThanOrEqual(0);
        expect(statusIndex).toBeLessThan(headlineIndex);
        expectNoBannedNarration("report-order/statuses-lead");
      });

      it("leaves 'No applications added.' first when there is no status update to lead with", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            { ok: true, overrides: { complete: true, examinedCount: 5 } },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        const text = screen.getByTestId("gmail-import-report").textContent ?? "";
        const headlineIndex = text.indexOf("No applications added.");
        const examinedIndex = text.indexOf("5 emails read.");
        expect(headlineIndex).toBeGreaterThanOrEqual(0);
        expect(examinedIndex).toBeGreaterThanOrEqual(0);
        expect(headlineIndex).toBeLessThan(examinedIndex);
        expect(reportLine("statuses")).toBeNull();
        expectNoBannedNarration("report-order/no-status-unchanged");
      });

      /**
       * TICKET a3c9527, fixed. `alreadyTrackedCount` has been on the wire
       * since 0022243 and NO production file in apps/web read it, which is
       * why a steady-state re-scan -- one that recognised every single email
       * correctly -- reported "Found 0 possible applications". A perfect
       * result rendered as a broken one.
       */
      it("reports what was already tracked instead of reading as 'found nothing'", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: { complete: true, examinedCount: 12, alreadyTrackedCount: 4 },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        expect(reportLine("already-tracked")).toHaveTextContent("4 already on your list.");
        expect(reportLine("examined")).toHaveTextContent("12 emails read.");
        expectNoApprovalControls();
      });

      it("says nothing about already-tracked mail when there was none", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            { ok: true, overrides: { complete: true, examinedCount: 3 } },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(reportLine("already-tracked")).toBeNull();
        expect(reportLine("uncertain")).toBeNull();
        expect(reportLine("statuses")).toBeNull();
        expect(reportLine("status-unchanged")).toBeNull();
        expect(reportLine("skipped")).toBeNull();
      });

      /**
       * NICOLE'S FEEDBACK ITEM 7, carried into the report: "lets be specific
       * about which job application is updated... Idk what to do if many are
       * updated, that might make a mess." Named up to
       * NAME_UPDATED_APPLICATIONS_UP_TO; counted beyond it, with the names in
       * a list underneath rather than dropped -- "which applications they
       * touched" is this ticket's acceptance criterion, and a bare count of
       * four does not answer it.
       *
       * This is also the half she specifically missed: "i wasnt aware that
       * thered be no updates, so i didnt monitor the statuses section."
       */
      it("names ONE updated application in the report rather than counting it", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: { complete: true, examinedCount: 4, statusUpdates: [makeStatusUpdate()] },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        expect(screen.getByTestId("gmail-import-report")).toHaveAttribute(
          "data-outcome",
          "updated",
        );
        expect(reportLine("statuses")).toHaveTextContent(
          "Status changed on Dropbox -- Product Manager.",
        );
        // Not the thing she complained about.
        expect(reportLine("statuses")).not.toHaveTextContent("1 application");
        expectNoBannedNarration("report/updated-one");
      });

      /**
       * THE THRESHOLD, FROM BOTH SIDES (NAME_UPDATED_APPLICATIONS_UP_TO = 3).
       * Written as one test per boundary rather than a loop, because the two
       * sides assert OPPOSITE things and a loop would hide which side broke.
       */
      it("names three updated applications -- the last count that still gets named inline", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 9,
                statusUpdates: [
                  makeStatusUpdate({ messageId: "m1", applicationId: "a1" }),
                  makeStatusUpdate({
                    messageId: "m2",
                    applicationId: "a2",
                    company: "Stripe",
                    role: "Backend Engineer",
                  }),
                  makeStatusUpdate({
                    messageId: "m3",
                    applicationId: "a3",
                    company: "Acme",
                    role: null,
                  }),
                ],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        expect(reportLine("statuses")).toHaveTextContent(
          "Status changed on Dropbox -- Product Manager, Stripe -- Backend Engineer and Acme -- Unknown role.",
        );
        expect(reportLine("statuses")).not.toHaveTextContent("3 statuses changed");
        expect(screen.queryByTestId("gmail-import-status-updates")).not.toBeInTheDocument();
      });

      it("counts four updated applications at a glance and keeps their names one click away", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 12,
                statusUpdates: [
                  makeStatusUpdate({ messageId: "m1", applicationId: "a1" }),
                  makeStatusUpdate({ messageId: "m2", applicationId: "a2", company: "Stripe" }),
                  makeStatusUpdate({ messageId: "m3", applicationId: "a3", company: "Acme" }),
                  makeStatusUpdate({ messageId: "m4", applicationId: "a4", company: "Notion" }),
                ],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        // At a glance: the count, which is what she asked for past three.
        const details = screen.getByTestId("gmail-import-status-updates");
        expect(within(details).getByText("4 statuses changed.")).toBeInTheDocument();
        // Collapsed, so it is not the "mess" she objected to...
        expect(details).not.toHaveAttribute("open");
        // ...but the names are there, which is this ticket's own criterion:
        // "statuses changed and WHICH APPLICATIONS they touched".
        const named = screen.getAllByTestId("gmail-import-status-update-item");
        expect(named).toHaveLength(4);
        expect(named[0]).toHaveTextContent("Dropbox -- Product Manager is now Rejected.");
        expect(named[3]).toHaveTextContent("Notion -- Product Manager is now Rejected.");
        expect(named.map((item) => item.getAttribute("data-application-id"))).toEqual([
          "a1",
          "a2",
          "a3",
          "a4",
        ]);
      });

      /**
       * `statusUnchangedCount` has been on the wire since 904e7bc, read by
       * nothing, and 762db9a's review flagged it specifically: a rejection
       * arriving for an application already in a terminal status is REFUSED
       * as an illegal transition, counted here, and was reported to her
       * nowhere at all.
       */
      it("reports the status emails that changed nothing", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: { complete: true, examinedCount: 6, statusUnchangedCount: 2 },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(reportLine("status-unchanged")).toHaveTextContent(
          "2 status emails changed nothing.",
        );
      });

      /**
       * THE UNCERTAIN POPULATION (ticket 762db9a's standing assumption,
       * baked into the API): classified, counted, and deliberately NOT
       * created. The epic's words: "keep them as a short 'N emails we
       * weren't sure about' list she can open if she wants", because an
       * uncertain row is the app asserting something it does not believe --
       * the one place a human decision actually buys something.
       *
       * `company` is NULLABLE on this population alone, because `no_company`
       * (the extraction failed to find an employer) is one of the two ways
       * in, so the list has to render a missing COMPANY as well as a missing
       * role.
       */
      it("surfaces the uncertain emails as their own list, creates none of them, and names a missing company in words", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 20,
                uncertainCount: 2,
                uncertainRows: [
                  makeUncertainRow(),
                  makeUncertainRow({
                    id: "unc-2",
                    company: null,
                    role: null,
                    sender: "noreply@unknown.example",
                    reason: "no_company",
                  }),
                ],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });

        expect(screen.getByTestId("gmail-import-report")).toHaveAttribute("data-outcome", "unsure");
        const uncertain = screen.getByTestId("gmail-import-uncertain");
        expect(
          within(uncertain).getByText("2 emails weren't clear enough to add."),
        ).toBeInTheDocument();
        // A list she can OPEN -- closed by default, so it is never in the way.
        expect(uncertain).not.toHaveAttribute("open");

        const rows = screen.getAllByTestId("gmail-import-uncertain-item");
        expect(rows).toHaveLength(2);
        expect(rows[0]).toHaveTextContent("Ramp -- Unknown role");
        expect(rows[1]).toHaveTextContent("Unknown company -- Unknown role");

        // NOT CREATED: none of them is a created row, and none of them has
        // anything to remove -- which is the whole assumption under test.
        expect(screen.queryByTestId("gmail-import-created-list")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-remove-button")).not.toBeInTheDocument();
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "No applications added.",
        );
      });

      it("uses singular wording for exactly one uncertain email", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 4,
                uncertainCount: 1,
                uncertainRows: [makeUncertainRow()],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(screen.getByTestId("gmail-import-uncertain")).toHaveTextContent(
          "1 email wasn't clear enough to add.",
        );
      });

      // ------------------------------------------------------------------
      // TICKET c62e5f7's rows, carried forward. Nothing on this screen can
      // skip or un-skip one any more (there is no row to skip), but the
      // button's parenthetical still counts them, so the line stays: a count
      // this panel's own numbers cannot account for is the exact confusion
      // the report exists to remove.
      // ------------------------------------------------------------------
      it("names the rows skipped under the old flow, singular and plural", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            { ok: true, overrides: { complete: true, examinedCount: 5, dismissedCount: 1 } },
            { ok: true, overrides: { complete: true, examinedCount: 5, dismissedCount: 2 } },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(reportLine("skipped")).toHaveTextContent("1 you skipped earlier isn't shown.");

        // Collapse, then scan again for the plural -- one test rather than
        // two, because the only thing that differs is the word.
        fireEvent.click(scanButton);
        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(reportLine("skipped")).toHaveTextContent("2 you skipped earlier aren't shown.");
        });
      });

      /**
       * ======================================================================
       * THE LIST BELOW REFRESHES (ticket f2cee54), AND REMOVAL IS ONE CLICK
       * ======================================================================
       */

      /**
       * TICKET f2cee54, AND THE ACCEPTANCE CRITERION THIS TICKET PINS:
       * "created applications appear in the list below WITHOUT A RELOAD".
       *
       * Nicole, live: "i have to refresh to see the new applications in the
       * searchable app section below, which isn't ideal." The root cause was
       * `<EmailToolsSection />` rendered with NO PROPS AT ALL, so there was
       * no channel by which this page could learn anything had happened.
       *
       * MUTATION-PINNED: deleting the `onApplicationsChanged()` call from
       * `applyStepResponse` leaves the component's own panel entirely
       * correct -- report, created rows, remove buttons, all of it -- and
       * fails exactly here, because the dashboard's list below never learns
       * the row exists. Nothing else in the suite notices, which is why this
       * test asserts on `application-row` (the dashboard's list) rather than
       * on anything inside the import panel.
       */
      it("puts a created application into the list below with no reload", async () => {
        const created = makeApplication({
          id: "app-new",
          company: "Stripe",
          role: "Backend Engineer",
          origin: "email",
          hasPosting: false,
          currentStatus: "applied",
        });
        let listCalls = 0;
        const scanButton = await renderWithImportMocks({
          onListApplications: async () => {
            listCalls += 1;
            // The scan has not run yet on the first read; everything after
            // it is the world the scan just made.
            const applications =
              listCalls === 1
                ? [makeApplication({ id: "1", company: "Acme Co" })]
                : [makeApplication({ id: "1", company: "Acme Co" }), created];
            return jsonResponse({
              applications,
              pagination: { limit: 20, offset: 0, total: applications.length },
            } satisfies ListApplicationsResponse);
          },
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 3,
                createdCount: 1,
                createdApplications: [
                  makeCreatedApplication({
                    applicationId: "app-new",
                    company: "Stripe",
                    role: "Backend Engineer",
                  }),
                ],
              },
            },
          ]),
        });

        // One row before the scan: the dashboard as she left it.
        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(1);
        });

        fireEvent.click(scanButton);

        // THE CLAIM: the list below gains the row, with no reload and no
        // navigation -- the same mounted component throughout.
        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(2);
        });
        expect(screen.getByTestId("application-list")).toHaveTextContent("Stripe");
        expect(listCalls).toBeGreaterThan(1);
      });

      /**
       * THE SECOND OF f2cee54's THREE CASES, which its own scope note asked
       * about and nothing had wired: "a status update changing an
       * application's status... has the same wiring gap and the same
       * symptom." The scan applies status changes server-side with no asking,
       * so the row below moves without her touching anything -- and used to
       * keep its old status until a reload.
       */
      it("refreshes the list below when the scan changed a status, even though it created nothing", async () => {
        let listCalls = 0;
        const scanButton = await renderWithImportMocks({
          onListApplications: async () => {
            listCalls += 1;
            const status = listCalls === 1 ? "applied" : "rejected";
            return jsonResponse({
              applications: [makeApplication({ id: "app-1", currentStatus: status })],
              pagination: { limit: 20, offset: 0, total: 1 },
            } satisfies ListApplicationsResponse);
          },
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 3,
                statusUpdates: [makeStatusUpdate({ applicationId: "app-1" })],
              },
            },
          ]),
        });

        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toHaveTextContent("Applied");
        });

        fireEvent.click(scanButton);

        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toHaveTextContent("Rejected");
        });
        expect(listCalls).toBeGreaterThan(1);
      });

      /**
       * REMOVAL IS ONE CLICK AND NO DIALOG. This is the action the whole
       * inversion rests on: the epic accepted "a misclassification writes
       * directly into her tracker" specifically because removal had become
       * cheap. A confirmation here would be the app asking her to confirm
       * undoing its own guess.
       *
       * It goes through the ordinary DELETE /applications/:id (945e806), so
       * `application_deleted_at` applies and the email is not re-offered --
       * which is why nothing bespoke exists for this path.
       */
      it("removes a created application in one click, with no confirmation dialog, and drops it from the list below", async () => {
        const deleted: string[] = [];
        const scanButton = await renderWithImportMocks({
          onDeleteApplication: async (applicationId) => {
            deleted.push(applicationId);
            return jsonResponse({}, 200);
          },
          // KEYED ON THE DELETE, NOT ON A CALL COUNT, and that is the whole
          // reason this test pins anything. The scan itself fires a refresh
          // (it created a row), so a list that changed on its SECOND read
          // would already read as removed before she clicked anything --
          // deleting the removal's own `onApplicationsChanged()` call would
          // then leave this test green. Answering from the server's actual
          // state means only the removal's own refetch can produce one row.
          onListApplications: async () => {
            const applications =
              deleted.length === 0
                ? [
                    makeApplication({ id: "1", company: "Acme Co" }),
                    makeApplication({ id: "app-1", company: "Stripe", origin: "email" }),
                  ]
                : [makeApplication({ id: "1", company: "Acme Co" })];
            return jsonResponse({
              applications,
              pagination: { limit: 20, offset: 0, total: applications.length },
            } satisfies ListApplicationsResponse);
          },
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 3,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
        });
        // Both rows are on the dashboard before she removes one, so the
        // single row asserted at the end is a CHANGE and not the starting
        // state.
        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(2);
        });

        fireEvent.click(screen.getByTestId("gmail-import-remove-button"));

        // NO DIALOG. Not "a dialog that gets dismissed" -- none is ever
        // mounted, which is the difference between cheap and ceremonious.
        expect(screen.queryByTestId("delete-application-dialog")).not.toBeInTheDocument();
        expect(screen.queryByTestId("confirm-delete-application")).not.toBeInTheDocument();

        await waitFor(() => {
          expect(deleted).toEqual(["app-1"]);
        });
        expect(screen.getByTestId("gmail-import-created-item")).toHaveAttribute(
          "data-removal",
          "removed",
        );
        expect(screen.getByTestId("gmail-import-created-status")).toHaveAttribute(
          "data-status",
          "removed",
        );
        // The row is gone from the dashboard list too -- f2cee54's third case.
        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(1);
        });
        // The headline is a REPORT and does not tick down as she tidies: she
        // must still be able to tell an import that did a lot from one that
        // did nothing, which a decrementing count would destroy.
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "1 application added.",
        );
      });

      /**
       * A FAILED REMOVAL MUST NOT LOOK LIKE A DONE ONE. The inverse of the
       * criterion above, and the more dangerous half: a row that looked gone
       * and was not would be this screen lying about the one record she uses
       * to know what is real.
       */
      it("shows a failed removal on the row and leaves it retryable", async () => {
        let attempts = 0;
        const scanButton = await renderWithImportMocks({
          onDeleteApplication: async () => {
            attempts += 1;
            if (attempts === 1) {
              return jsonResponse({ error: "internal_error" }, 500);
            }
            return jsonResponse({}, 200);
          },
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 3,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
        });

        fireEvent.click(screen.getByTestId("gmail-import-remove-button"));
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toHaveAttribute(
            "data-removal",
            "error",
          );
        });
        expect(screen.getByTestId("gmail-import-created-status")).toHaveTextContent(
          "Couldn't remove this one just now",
        );
        expect(screen.getByTestId("gmail-import-created-item")).not.toHaveTextContent("Removed.");

        // Still one click away from succeeding.
        fireEvent.click(screen.getByTestId("gmail-import-remove-button"));
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toHaveAttribute(
            "data-removal",
            "removed",
          );
        });
        expect(attempts).toBe(2);
        expectNoBannedNarration("created/removal-failed");
      });

      /**
       * A 404 IS NOT AN ERROR here, the same posture the row's own delete
       * path used before ticket 99caad6 removed it: the end state she asked
       * for is the end state she has, so complaining about an application
       * that is already gone would be noise.
       */
      it("treats a 404 removal as already gone rather than as a failure", async () => {
        const scanButton = await renderWithImportMocks({
          onDeleteApplication: async () => jsonResponse({ error: "application_not_found" }, 404),
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                examinedCount: 3,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
        });

        fireEvent.click(screen.getByTestId("gmail-import-remove-button"));
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toHaveAttribute(
            "data-removal",
            "removed",
          );
        });
        expect(screen.getByTestId("gmail-import-created-status")).toHaveTextContent("Removed.");
      });

      /**
       * THE SOFT DEPARTURE (ticket 8cbe57b, Nicole's phrase "disappear
       * softly"), now carrying the action that replaced approval. jsdom has
       * no layout and cannot see a fade or a collapsing max-height, so what
       * this asserts is the mechanism the fade is KEYED ON (`data-leaving`,
       * ROW_SETTLE_MS, ROW_LEAVE_MS) and the row's actual departure once both
       * have elapsed -- the visual softness itself needs a human's eye on a
       * real browser.
       */
      it("keeps a removed row visible long enough to read 'Removed.', then lets it leave", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const scanButton = await renderWithImportMocks({
            onDeleteApplication: async () => jsonResponse({}, 200),
            onScanStep: queuedScanSteps([
              {
                ok: true,
                overrides: {
                  complete: true,
                  examinedCount: 3,
                  createdCount: 1,
                  createdApplications: [makeCreatedApplication()],
                },
              },
            ]),
          });

          await act(async () => {
            fireEvent.click(scanButton);
            await vi.advanceTimersByTimeAsync(0);
          });
          await waitFor(() => {
            expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
          });

          fireEvent.click(screen.getByTestId("gmail-import-remove-button"));
          await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
          });
          // Fully visible, "Removed." and all -- not yet leaving. Settling
          // BEFORE fading is the whole reason this is two timers: a row with
          // no prior frame at full opacity never visibly fades.
          expect(screen.getByTestId("gmail-import-created-item")).not.toHaveAttribute(
            "data-leaving",
            "true",
          );
          expect(screen.getByTestId("gmail-import-created-item")).toHaveTextContent("Removed.");

          await act(async () => {
            await vi.advanceTimersByTimeAsync(ROW_SETTLE_MS);
          });
          expect(screen.getByTestId("gmail-import-created-item")).toHaveAttribute(
            "data-leaving",
            "true",
          );

          await act(async () => {
            await vi.advanceTimersByTimeAsync(ROW_LEAVE_MS);
          });
          expect(screen.queryByTestId("gmail-import-created-item")).not.toBeInTheDocument();
          // The report survives the row: what the scan did is still on
          // screen once the thing it did has been tidied away.
          expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
            "1 application added.",
          );
        } finally {
          vi.useRealTimers();
        }
      });

      /**
       * THE BRIEF HIGHLIGHT Nicole liked in the `120b610` prototype -- and
       * the thing it is NOT. She rejected the prototype's "5 more just
       * landed" pop-up as "pretty unsettling", the app narrating its activity
       * at her; a row that is visibly new for a moment on the screen she is
       * already looking at is the opposite of that. So this asserts both: the
       * highlight exists, it decays on its own, and nothing appears that has
       * to be dismissed.
       */
      it("highlights a just-landed row briefly, then lets it settle, with nothing to dismiss", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const scanButton = await renderWithImportMocks({
            onScanStep: queuedScanSteps([
              {
                ok: true,
                overrides: {
                  complete: true,
                  examinedCount: 3,
                  createdCount: 1,
                  createdApplications: [makeCreatedApplication()],
                },
              },
            ]),
          });

          await act(async () => {
            fireEvent.click(scanButton);
            await vi.advanceTimersByTimeAsync(0);
          });
          await waitFor(() => {
            expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
          });
          expect(screen.getByTestId("gmail-import-created-item")).toHaveAttribute(
            "data-landed",
            "true",
          );
          // NOT AN ANNOUNCEMENT: no alert, and nothing that has to be
          // acknowledged before she can get on with it.
          expect(screen.queryByRole("alert")).not.toBeInTheDocument();
          expect(document.body.textContent ?? "").not.toContain("just landed");

          await act(async () => {
            await vi.advanceTimersByTimeAsync(LANDED_HIGHLIGHT_MS);
          });
          expect(screen.getByTestId("gmail-import-created-item")).not.toHaveAttribute(
            "data-landed",
            "true",
          );
          // It settles in as an ordinary row; it does not leave.
          expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
        } finally {
          vi.useRealTimers();
        }
      });

      /**
       * ======================================================================
       * THE WALK ITSELF -- unchanged mechanics, honest about creating nothing
       * until it finishes (ticket 762db9a's review fix).
       * ======================================================================
       */

      /**
       * THE ACCEPTANCE CRITERION: "a multi-step scan completes through
       * repeated calls and shows progress", plus the inversion's own
       * addition -- NOTHING IS CREATED UNTIL THE LAST STEP, because a thread
       * whose messages straddle a step boundary lost its job title when each
       * step created. So the in-flight state must say "still reading,
       * nothing added yet" and the batch must arrive all at once, which is
       * also what the prototype Nicole approved showed.
       */
      it("keeps stepping, creates nothing until the last step, and carries the scanId forward", async () => {
        // A raw mock, not mockFetchForGmailSection/gatedScanSteps, because
        // this test also has to inspect each request's own body (to prove
        // the scanId the FIRST response returned gets carried into every
        // later /scan/resume call) -- something neither helper's
        // `onScanStep` signature exposes. Still gated per-step (manual
        // resolvers, not auto-resolving) for the same reason gatedScanSteps
        // exists: nothing here may race ahead of the test's own assertions.
        const pendingSteps: Array<(response: Response) => void> = [];
        const sentScanIds: Array<string | undefined> = [];
        let call = 0;
        const fetchMock = vi
          .fn()
          .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/email-import/scan")) {
              const sent = JSON.parse(String(init?.body ?? "{}")) as { scanId?: string };
              sentScanIds.push(sent.scanId);
              call += 1;
              return new Promise<Response>((resolve) => {
                pendingSteps.push(resolve);
              });
            }
            if (url.includes("/search/status")) {
              return Promise.resolve(
                jsonResponse({
                  running: false,
                  lastRun: makeGmailSectionSearchRun(),
                } satisfies SearchStatusResponse),
              );
            }
            if (url.includes("/preferences") && !url.includes("/application-preferences")) {
              return Promise.resolve(
                jsonResponse({
                  configured: true,
                  titleInclude: [],
                  nearLocations: [],
                  remoteOk: false,
                  dataSources: [],
                }),
              );
            }
            return Promise.resolve(
              jsonResponse({
                applications: [makeApplication({ id: "1", currentStatus: "applied" })],
                pagination: { limit: 20, offset: 0, total: 1 },
              } satisfies ListApplicationsResponse),
            );
          });
        vi.stubGlobal("fetch", fetchMock);
        render(<DashboardPage />);
        const scanButton = await screen.findByTestId("gmail-email-update-button");

        function resolveNextStep(overrides: Partial<EmailImportScanResponse>) {
          const resolve = pendingSteps.shift();
          if (!resolve) throw new Error("no scan step is currently waiting to be resolved");
          resolve(jsonResponse(makeScanResponse(overrides)));
        }

        fireEvent.click(scanButton);

        resolveNextStep({
          scanId: "scan-9",
          complete: false,
          examinedCount: 25,
          remaining: 10,
          // Confident candidates the create phase has NOT reached yet. The
          // old component rendered exactly this as approvable rows.
          rows: [makeImportCandidate({ id: "cand-1" })],
        });

        // After the FIRST step: honest about what has happened, which is
        // nothing. No report yet -- a half-walked count must not read as the
        // answer -- and no created rows.
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-progress")).toBeInTheDocument();
        });
        expect(screen.getByTestId("gmail-import-progress")).toHaveTextContent(
          "25 emails read so far, nothing added yet",
        );
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-created-item")).not.toBeInTheDocument();

        resolveNextStep({
          scanId: "scan-9",
          complete: false,
          examinedCount: 50,
          remaining: 5,
          rows: [makeImportCandidate({ id: "cand-1" })],
        });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-progress")).toHaveTextContent("50 emails");
        });
        expect(screen.queryByTestId("gmail-import-created-item")).not.toBeInTheDocument();

        resolveNextStep({
          scanId: "scan-9",
          complete: true,
          examinedCount: 55,
          remaining: 0,
          createdCount: 2,
          createdApplications: [
            makeCreatedApplication(),
            makeCreatedApplication({
              messageId: "msg-2",
              applicationId: "app-2",
              company: "Notion",
              role: "Senior Engineer",
            }),
          ],
        });

        // After the THIRD (final) step: the whole batch lands together, the
        // report appears, the progress line is gone.
        await waitFor(() => {
          expect(screen.queryByTestId("gmail-import-progress")).not.toBeInTheDocument();
        });
        expect(screen.getAllByTestId("gmail-import-created-item")).toHaveLength(2);
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "2 applications added.",
        );
        expect(reportLine("examined")).toHaveTextContent("55 emails read.");
        expect(call).toBe(3);
        // The first call starts a brand-new scan (no scanId sent); every
        // call after that must carry the FIRST response's scanId forward,
        // never a fresh one.
        expect(sentScanIds).toEqual([undefined, "scan-9", "scan-9"]);
      });

      /**
       * `capped: true` must say "there is more" WHILE THERE STILL IS, and
       * that is the only state it can honestly say it in (216a3b6's
       * adversarial review, fix 3).
       *
       * THE PREVIOUS VERSION OF THIS TEST PINNED A STATE THE SERVER CANNOT
       * PRODUCE. It asserted the note on a `{complete: true, capped: true}`
       * response; `capped` means Gmail handed back a listing page with a
       * continuation token, and `isEmailImportScanComplete` requires that
       * token to be NULL, so the two are mutually exclusive on the real wire.
       * A fixture can assert anything; the server cannot send that.
       *
       * So the note belongs to the in-flight state, where "keep this open and
       * it'll keep going" is simply true -- and must be GONE once the walk
       * stops, which is the half that makes this a test rather than a
       * rendering.
       */
      it("shows a 'there's more mail' note while a capped walk is still running, and drops it once the walk stops", async () => {
        const gated = gatedScanSteps();
        const scanButton = await renderWithImportMocks({ onScanStep: gated.onScanStep });

        fireEvent.click(scanButton);

        gated.resolveNext({
          ok: true,
          overrides: { complete: false, capped: true, examinedCount: 25 },
        });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-capped-note")).toBeInTheDocument();
        });
        expect(screen.getByTestId("gmail-import-capped-note")).toHaveTextContent(
          "more mail in this window than one pass could check",
        );
        // Still visibly in progress -- capped must not look finished.
        expect(screen.getByTestId("gmail-import-progress")).toBeInTheDocument();
        // ...and the report is still withheld: a half-walked count must not
        // read as the answer.
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();

        gated.resolveNext({
          ok: true,
          overrides: { complete: true, capped: false, examinedCount: 30 },
        });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(screen.queryByTestId("gmail-import-capped-note")).not.toBeInTheDocument();
      });

      /**
       * THE MID-WALK FAILURE SHAPE, probed by 216a3b6's adversarial review and
       * pinned here. It found three lies on one screen at once:
       *
       *   Couldn't check your inbox just now. Nothing was lost -- try again.
       *   No applications added.                      <- reads as a CONCLUSION
       *   Status changed on Dropbox -- Product Manager.
       *   25 emails read.
       *   There's more mail ... it'll keep going.     <- it will not
       *   Done
       *
       * with `data-outcome="updated"` and NO list refetch -- so "Status
       * changed on Dropbox" sat above a dashboard row still showing the old
       * status, which is `f2cee54`'s own bug class reappearing in the failure
       * path.
       *
       * The populations themselves are TRUE and stay: verdicts are persisted
       * step by step and the status pass runs every step, so hiding the report
       * would throw away the oversight it exists to provide. What changes is
       * the claim it makes.
       */
      it("labels the report partial when the walk dies mid-way, stops concluding, and still refreshes the list for statuses it already applied", async () => {
        const gated = gatedScanSteps();
        let listCalls = 0;
        const scanButton = await renderWithImportMocks({
          onScanStep: gated.onScanStep,
          onListApplications: async () => {
            listCalls += 1;
            return jsonResponse({
              applications: [
                makeApplication({
                  id: "app-1",
                  currentStatus: listCalls === 1 ? "applied" : "rejected",
                }),
              ],
              pagination: { limit: 20, offset: 0, total: 1 },
            } satisfies ListApplicationsResponse);
          },
        });

        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toHaveTextContent("Applied");
        });

        fireEvent.click(scanButton);

        // One good step: it reads 25 emails, applies a status, and reports
        // that it is NOT finished.
        gated.resolveNext({
          ok: true,
          overrides: {
            complete: false,
            capped: true,
            examinedCount: 25,
            statusUpdates: [makeStatusUpdate({ applicationId: "app-1" })],
          },
        });
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-progress")).toBeInTheDocument();
        });

        // ...and then the next one dies.
        gated.resolveNext({ ok: false, status: 502, error: "gmail_unavailable" });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-error")).toBeInTheDocument();
        });

        // 1. NOT A SETTLED ACCOUNT. Neither the attribute nor the headline
        //    claims the scan reached a conclusion.
        const report = screen.getByTestId("gmail-import-report");
        expect(report).toHaveAttribute("data-partial", "true");
        expect(report).toHaveAttribute("data-outcome", "partial");
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "The scan stopped partway. This is only what it got to.",
        );
        expect(report).not.toHaveTextContent("No applications added.");

        // TICKET 085ff79 PIN: the partial headline still leads even though a
        // real status change sits in the same report. This is not the "No
        // applications added." case that ticket's ordering swap applies to
        // -- the scan never reached a conclusion, so promoting the status
        // line above a not-a-conclusion headline would read as a settled
        // account again, exactly what 216a3b6's review removed. Positional,
        // not presence: dropping the `!reportIsPartial` guard leaves every
        // other test here green.
        const partialText = report.textContent ?? "";
        expect(partialText.indexOf("The scan stopped partway.")).toBeLessThan(
          partialText.indexOf("Status changed on Dropbox -- Product Manager."),
        );

        // 2. THE CAPPED PROMISE IS GONE. Nothing will keep going; the walk
        //    stopped.
        expect(screen.queryByTestId("gmail-import-capped-note")).not.toBeInTheDocument();

        // 3. What it DID do is still on screen, because all of it is true --
        //    this is the oversight the report exists for.
        expect(
          document.querySelector(
            '[data-testid="gmail-import-report-line"][data-population="statuses"]',
          ),
        ).toHaveTextContent("Status changed on Dropbox -- Product Manager.");
        expect(
          document.querySelector(
            '[data-testid="gmail-import-report-line"][data-population="examined"]',
          ),
        ).toHaveTextContent("25 emails read.");

        // 4. AND THE LIST BELOW LEARNED ABOUT IT. The completion branch never
        //    ran, so the failure branch has to do the notification -- without
        //    it the row keeps its old status under a report naming the new
        //    one.
        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toHaveTextContent("Rejected");
        });
        expect(listCalls).toBeGreaterThan(1);
        expectNoBannedNarration("report/partial");
      });

      /**
       * Re-consent (GoogleReauthRequiredError -> `google_reauth_required`)
       * has to render differently from any other failure, because it means
       * something specific ("reconnect your mailbox") that a transient
       * Gmail 502 does not.
       */
      it("renders re-consent distinctly from a generic failure, with a reconnect link", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            { ok: false, status: 409, error: "google_reauth_required" },
          ]),
        });

        fireEvent.click(scanButton);

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-reconsent")).toBeInTheDocument();
        });
        expect(screen.queryByTestId("gmail-import-error")).not.toBeInTheDocument();
        const link = screen.getByTestId("gmail-import-reconsent-link");
        expect(link).toHaveAttribute("href", expect.stringContaining("/auth/google"));
        expectNoBannedNarration("reconsent");
      });

      it("renders a generic failure distinctly from re-consent, with no reconnect link", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([{ ok: false, status: 502, error: "gmail_unavailable" }]),
        });

        fireEvent.click(scanButton);

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-error")).toBeInTheDocument();
        });
        expect(screen.queryByTestId("gmail-import-reconsent")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-reconsent-link")).not.toBeInTheDocument();
        expectNoBannedNarration("import-error");
      });

      /**
       * 409 scan_already_running is a race (a double-click on Import before
       * React's own `disabled` commits, or a step racing a second click
       * that slipped through), not a server complaint -- it must be
       * swallowed completely: no error banner, button clickable again.
       */
      it("swallows a 409 scan_already_running silently, leaving the button clickable again", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            { ok: false, status: 409, error: "scan_already_running" },
            {
              ok: true,
              overrides: {
                complete: true,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);

        await waitFor(() => {
          expect(scanButton).toBeEnabled();
        });
        expect(screen.queryByTestId("gmail-import-error")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-reconsent")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        expect(scanButton).toHaveTextContent("Update from email");

        // The retry is a normal click, not special-cased recovery.
        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
      });

      it("disables the button and shows its spinner while the first scan step is in flight", async () => {
        let resolveStep: (response: Response) => void = () => {};
        const stepPromise = new Promise<Response>((resolve) => {
          resolveStep = resolve;
        });
        const scanButton = await renderWithImportMocks({
          onScanStep: () => stepPromise,
        });

        fireEvent.click(scanButton);
        expect(scanButton).toBeDisabled();
        expect(screen.getByTestId("gmail-import-spinner")).toBeInTheDocument();

        await act(async () => {
          resolveStep(jsonResponse(makeScanResponse({ complete: true })));
          await stepPromise;
        });

        await waitFor(() => {
          expect(scanButton).toBeEnabled();
        });
        expect(screen.queryByTestId("gmail-import-spinner")).not.toBeInTheDocument();
      });

      /**
       * ADVERSARIAL REVIEW FIX (ticket 0022243), carried forward unchanged in
       * substance. The stepping loop's cancellation mechanism --
       * `scanGenerationRef`, checked after every await -- had no test:
       * deleting the check outright left the whole apps/web suite green.
       * Without it, clicking "Done" mid-scan clears the panel and then the
       * step already in flight puts it straight back, and the loop keeps
       * spending steps on a scan the user has dismissed.
       */
      it("stops stepping when 'Done' is clicked mid-scan -- a step resolving afterwards must not repopulate the cleared panel or start another", async () => {
        const gated = gatedScanSteps();
        let stepCalls = 0;
        const scanButton = await renderWithImportMocks({
          onScanStep: () => {
            stepCalls += 1;
            return gated.onScanStep();
          },
        });

        fireEvent.click(scanButton);
        gated.resolveNext({ ok: true, overrides: { complete: false, examinedCount: 25 } });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-progress")).toBeInTheDocument();
        });
        // The second step is already in flight by the time the first
        // render lands -- that in-flight step is what this test is about.
        await waitFor(() => {
          expect(stepCalls).toBe(2);
        });

        fireEvent.click(screen.getByTestId("gmail-import-done-button"));
        expect(screen.queryByTestId("gmail-import-progress")).not.toBeInTheDocument();

        // ...and now it answers, with creations the user never saw.
        await act(async () => {
          gated.resolveNext({
            ok: true,
            overrides: {
              complete: false,
              examinedCount: 50,
              createdCount: 1,
              createdApplications: [makeCreatedApplication()],
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(screen.queryByTestId("gmail-import-created-item")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-progress")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-scanning")).not.toBeInTheDocument();
        // No third step: the loop stopped, it did not merely stop rendering.
        expect(stepCalls).toBe(2);
        expect(scanButton).toBeEnabled();
        expect(scanButton).toHaveTextContent("Update from email");
      });

      it("'Done' clears the import state, and a fresh click starts a brand-new scan", async () => {
        const scanButton = await renderWithImportMocks({
          onScanStep: queuedScanSteps([
            {
              ok: true,
              overrides: {
                complete: true,
                createdCount: 1,
                createdApplications: [makeCreatedApplication()],
              },
            },
            {
              ok: true,
              overrides: {
                complete: true,
                createdCount: 1,
                createdApplications: [
                  makeCreatedApplication({
                    messageId: "msg-2",
                    applicationId: "app-2",
                    company: "Linear",
                    role: "Engineer",
                  }),
                ],
              },
            },
          ]),
        });

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
        });
        expect(screen.getByTestId("gmail-import-created-item")).toHaveTextContent("Stripe");

        fireEvent.click(screen.getByTestId("gmail-import-done-button"));
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-created-item")).not.toBeInTheDocument();
        expect(scanButton).toBeEnabled();
        expect(scanButton).toHaveTextContent("Update from email");

        fireEvent.click(scanButton);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toBeInTheDocument();
        });
        // A brand-new scan, not a resume of whatever "Done" cleared -- this
        // is the SECOND queued step's row, not the first's, and the count
        // restarted rather than accumulating across presses.
        expect(screen.getByTestId("gmail-import-created-item")).toHaveTextContent("Linear");
        expect(screen.getByTestId("gmail-import-report-headline")).toHaveTextContent(
          "1 application added.",
        );
      });

      it("keeps every reachable import state free of scaffold/mock/fake/preview narration", async () => {
        const gated = gatedScanSteps();
        const scanButton = await renderWithImportMocks({
          onScanStep: gated.onScanStep,
          onDeleteApplication: async () => jsonResponse({}, 200),
        });

        fireEvent.click(scanButton);
        expectNoBannedNarration("scanning");

        gated.resolveNext({ ok: true, overrides: { complete: false, examinedCount: 25 } });
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-progress")).toBeInTheDocument();
        });
        expectNoBannedNarration("stepping");

        gated.resolveNext({
          ok: true,
          overrides: {
            complete: true,
            capped: true,
            examinedCount: 30,
            createdCount: 1,
            uncertainCount: 1,
            uncertainRows: [makeUncertainRow()],
            alreadyTrackedCount: 2,
            statusUnchangedCount: 1,
            dismissedCount: 1,
            statusUpdates: [makeStatusUpdate()],
            createdApplications: [makeCreatedApplication()],
          },
        });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expectNoBannedNarration("report/everything");

        fireEvent.click(screen.getByTestId("gmail-import-remove-button"));
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-created-item")).toHaveAttribute(
            "data-removal",
            "removed",
          );
        });
        expectNoBannedNarration("created/removed");

        fireEvent.click(screen.getByTestId("gmail-import-done-button"));
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        expectNoBannedNarration("post-done/idle");
      });

      /**
       * TICKET 8cbe57b, Nicole's dogfood feedback: a pending count on the
       * button that "could have the total pending in the parens" and
       * survives pressing Done or leaving before sorting. It outlives the
       * inversion with a NARROWER meaning rather than a broken one: with the
       * scan deciding every confident candidate, what it counts is the
       * ambiguous choices and the rows she skipped under the old flow.
       */
      describe("the pending count on the button (ticket 8cbe57b)", () => {
        /**
         * THE CASE SHE NAMED: "if they do hit done or leave before sorting."
         * No scan has EVER run in this test -- the count has to come from
         * somewhere that is not any scan response (none exists), which is the
         * entire reason GET /email-import/pending-count exists at all.
         */
        it("shows the server's pending count on the button before any scan has ever run, in her exact format", async () => {
          vi.stubGlobal(
            "fetch",
            mockFetchForGmailSection(makeGmailSectionSearchRun(), {
              onPendingCount: async () =>
                jsonResponse({ pendingCount: 39 } satisfies EmailImportPendingCountResponse),
            }),
          );

          render(<DashboardPage />);
          const button = await screen.findByTestId("gmail-email-update-button");

          await waitFor(() => {
            expect(button).toHaveTextContent("Update from email (39)");
          });
          expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        });

        it("shows no parenthetical at all for a confirmed zero -- not '(0)'", async () => {
          vi.stubGlobal(
            "fetch",
            mockFetchForGmailSection(makeGmailSectionSearchRun(), {
              onPendingCount: async () =>
                jsonResponse({ pendingCount: 0 } satisfies EmailImportPendingCountResponse),
            }),
          );

          render(<DashboardPage />);
          const button = await screen.findByTestId("gmail-email-update-button");

          // There is no event to `waitFor` here distinguishing "read zero"
          // from "hasn't read yet" (both render the same bare label), so
          // this settles on the catch-all's own completion instead.
          await waitFor(() => {
            expect(screen.getByTestId("application-list")).toBeInTheDocument();
          });
          expect(button).toHaveTextContent("Update from email");
          expect(button.textContent ?? "").not.toContain("(0)");
          expect(button.textContent ?? "").not.toContain("(");
        });
      });
    });

    /**
     * TICKET 904e7bc, the status half of the one button. These drive the real
     * contract through a mocked fetch exactly as the import half above does;
     * the RULES they report on (which application an email is about, whether a
     * transition is legal, auto versus ask) are the API's and are tested
     * against a real database in apps/api/test/email-status-updates.test.ts.
     * What is tested here is what Nicole SEES.
     *
     * THE AMBIGUOUS CHOICES SURVIVED THE INVERSION (ticket 216a3b6) and are
     * not the approval gate it removed: the gate asked her to confirm a change
     * the system was always going to make, whereas a choice asks for knowledge
     * the system does not have -- which of several applications at one
     * employer an email is about.
     */
    describe("status updates from email (ticket 904e7bc)", () => {
      async function renderAndScan(
        handlers: {
          onScanStep?: () => Promise<Response>;
          onApprove?: (candidateId: string) => Promise<Response>;
          onPickStatus?: (candidateId: string, applicationId: string) => Promise<Response>;
          /** GET /email-import/pending-count (ticket 8cbe57b). */
          onPendingCount?: () => Promise<Response>;
          /** GET /applications?limit=1000 (ticket f2cee54's refresh). */
          onListApplications?: () => Promise<Response>;
        },
        overrides: Partial<EmailImportScanResponse>,
      ) {
        vi.stubGlobal(
          "fetch",
          mockFetchForGmailSection(makeGmailSectionSearchRun(), {
            onScanStep: queuedScanSteps([
              { ok: true, overrides: { complete: true, ...overrides } },
            ]),
            ...handlers,
          }),
        );
        render(<DashboardPage />);
        const button = await screen.findByTestId("gmail-email-update-button");
        fireEvent.click(button);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        return button;
      }

      /**
       * NICOLE'S AUTO-VERSUS-ASK RULE, on the ask side: an email matching
       * several applications surfaces as a choice and CHANGES NOTHING until
       * she picks. The "changes nothing" half is asserted the only way a
       * client can assert it -- no request was made.
       */
      it("surfaces an ambiguous status email as a choice, and sends nothing until she picks", async () => {
        const onPickStatus = vi.fn();
        await renderAndScan(
          { onPickStatus },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        const choice = screen.getByTestId("gmail-status-choice");
        expect(choice).toHaveAttribute("data-decision", "pending");
        expect(choice).toHaveTextContent("Nothing has changed yet");
        // Both candidates are offered, each naming its CURRENT status so she
        // can tell them apart.
        const candidates = within(choice).getAllByTestId("gmail-status-choice-candidate-button");
        expect(candidates).toHaveLength(2);
        expect(candidates[0]).toHaveTextContent("Affirm -- Backend Engineer (Applied)");
        expect(candidates[1]).toHaveTextContent("Affirm -- Staff Engineer (Interviewing)");

        // THE WHOLE CLAIM: nothing has been applied.
        expect(onPickStatus).not.toHaveBeenCalled();
        // And the report does not claim otherwise -- a choice is a question,
        // not a change.
        expect(screen.getByTestId("gmail-import-report")).toHaveAttribute(
          "data-outcome",
          "no_changes",
        );
        // It IS named in the report, though, so a question cannot sit
        // unnoticed below a long list of created rows.
        expect(
          document.querySelector(
            '[data-testid="gmail-import-report-line"][data-population="choices"]',
          ),
        ).toHaveTextContent("1 email needs you to pick which application it's about.");
        expectNoBannedNarration("choice/pending");
      });

      it("applies the picked application -- and only that one -- when she chooses, and refreshes the list below", async () => {
        const onPickStatus = vi
          .fn()
          .mockImplementation(async (_candidateId: string, applicationId: string) =>
            jsonResponse({
              updated: true,
              applicationId,
              company: "Affirm",
              role: "Staff Engineer",
              status: "rejected",
            }),
          );
        let listCalls = 0;
        await renderAndScan(
          {
            onPickStatus,
            onListApplications: async () => {
              listCalls += 1;
              return jsonResponse({
                applications: [
                  makeApplication({
                    id: "app-b",
                    company: "Affirm",
                    role: "Staff Engineer",
                    currentStatus: listCalls === 1 ? "interviewing" : "rejected",
                  }),
                ],
                pagination: { limit: 20, offset: 0, total: 1 },
              } satisfies ListApplicationsResponse);
            },
          },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        const choice = screen.getByTestId("gmail-status-choice");
        const candidates = within(choice).getAllByTestId("gmail-status-choice-candidate-button");
        fireEvent.click(candidates[1]);

        await waitFor(() => {
          expect(choice).toHaveAttribute("data-decision", "picked");
        });
        expect(onPickStatus).toHaveBeenCalledTimes(1);
        expect(onPickStatus).toHaveBeenCalledWith("msg-choice-1", "app-b");
        expect(within(choice).getByTestId("gmail-status-choice-result")).toHaveTextContent(
          "Affirm -- Staff Engineer is now Rejected",
        );
        // No un-pick: the buttons are gone once it is settled.
        expect(
          within(choice).queryByTestId("gmail-status-choice-candidate-button"),
        ).not.toBeInTheDocument();
        // Ticket f2cee54's second case again, reached by HER action rather
        // than by the scan's: the row below moved, with no reload.
        await waitFor(() => {
          expect(screen.getByTestId("application-list")).toHaveTextContent("Rejected");
        });
        expectNoBannedNarration("choice/picked");
      });

      /**
       * ADVERSARIAL REVIEW FIX, ticket 8cbe57b: the pending count includes
       * `statusChoices` server-side, and picking sets `status_applied_at`,
       * which removes this message from `statusChoices` on the server. Before
       * this fix, handlePickStatusChoice touched only `choiceDecisions` --
       * the button kept its pre-pick count until the next scan or reload even
       * though she had just resolved the only thing left to decide about this
       * email.
       */
      it("decrements the pending count once she picks -- the server's count just dropped too", async () => {
        const onPickStatus = vi
          .fn()
          .mockImplementation(async (_candidateId: string, applicationId: string) =>
            jsonResponse({
              updated: true,
              applicationId,
              company: "Affirm",
              role: "Staff Engineer",
              status: "rejected",
            }),
          );
        const button = await renderAndScan(
          {
            onPickStatus,
            onPendingCount: async () =>
              jsonResponse({ pendingCount: 5 } satisfies EmailImportPendingCountResponse),
          },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        await waitFor(() => {
          expect(button).toHaveTextContent("Update from email (5)");
        });

        const choice = screen.getByTestId("gmail-status-choice");
        fireEvent.click(within(choice).getAllByTestId("gmail-status-choice-candidate-button")[1]);

        await waitFor(() => {
          expect(choice).toHaveAttribute("data-decision", "picked");
        });
        expect(button).toHaveTextContent("Update from email (4)");
      });

      /**
       * ADVERSARIAL REVIEW FIX, ticket 8cbe57b: a scan's completion fires its
       * own `refreshPendingCount` (so newly-discovered work is reflected),
       * with no generation guard against a decrement landing WHILE that read
       * is still in flight. Without the fix, this sequence reads "(5) -> pick
       * -> (4) -> the stale pre-pick read resolves -> back to (5)" -- the
       * count ticking UP right after she made a decision, which is the one
       * direction this number must never move on its own.
       *
       * Reproduced by leaving the scan-completion read deliberately
       * unanswered until AFTER the pick has already decremented, then
       * answering it with the number the server genuinely held before that
       * pick -- proving the stale answer is discarded rather than merely
       * "hasn't arrived yet".
       */
      it("a pending-count read still in flight when she picks does not undo that decrement once it resolves", async () => {
        const pendingResolvers: Array<(response: Response) => void> = [];
        vi.stubGlobal(
          "fetch",
          mockFetchForGmailSection(makeGmailSectionSearchRun(), {
            onPendingCount: () =>
              new Promise<Response>((resolve) => {
                pendingResolvers.push(resolve);
              }),
            onScanStep: queuedScanSteps([
              {
                ok: true,
                overrides: {
                  complete: true,
                  examinedCount: 3,
                  statusChoices: [makeStatusChoice()],
                },
              },
            ]),
            onPickStatus: async (_candidateId: string, applicationId: string) =>
              jsonResponse({
                updated: true,
                applicationId,
                company: "Affirm",
                role: "Staff Engineer",
                status: "rejected",
              }),
          }),
        );
        render(<DashboardPage />);
        const button = await screen.findByTestId("gmail-email-update-button");

        // The mount-time read -- answered right away.
        await waitFor(() => {
          expect(pendingResolvers).toHaveLength(1);
        });
        const mountRead = pendingResolvers.shift();
        if (!mountRead) throw new Error("mount-time pending-count read never reached fetch");
        mountRead(jsonResponse({ pendingCount: 5 } satisfies EmailImportPendingCountResponse));
        await waitFor(() => {
          expect(button).toHaveTextContent("Update from email (5)");
        });

        // Run the scan to completion. Its own completion fires a SECOND
        // pending-count read -- left deliberately unanswered.
        fireEvent.click(button);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-status-choice")).toBeInTheDocument();
        });
        await waitFor(() => {
          expect(pendingResolvers).toHaveLength(1);
        });

        // Pick WHILE that second read is still in flight.
        const choice = screen.getByTestId("gmail-status-choice");
        fireEvent.click(within(choice).getAllByTestId("gmail-status-choice-candidate-button")[1]);
        await waitFor(() => {
          expect(button).toHaveTextContent("Update from email (4)");
        });

        // NOW the stale read answers, with the number the server actually
        // held at the moment it was asked -- before this pick.
        const staleRead = pendingResolvers.shift();
        if (!staleRead) throw new Error("the scan-completion pending-count read never fired");
        staleRead(jsonResponse({ pendingCount: 5 } satisfies EmailImportPendingCountResponse));
        await act(async () => {
          await Promise.resolve();
        });

        // It must have been discarded as stale, not applied.
        expect(button).toHaveTextContent("Update from email (4)");
      });

      it("reports a refused transition on the choice itself, without pretending anything changed", async () => {
        const onPickStatus = async () =>
          jsonResponse(
            {
              error: "status_change_refused",
              message: "That application's status can't be changed by this email.",
            },
            409,
          );
        await renderAndScan(
          { onPickStatus },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        const choice = screen.getByTestId("gmail-status-choice");
        fireEvent.click(within(choice).getAllByTestId("gmail-status-choice-candidate-button")[0]);

        await waitFor(() => {
          expect(choice).toHaveAttribute("data-decision", "error");
        });
        expect(within(choice).getByTestId("gmail-status-choice-result")).toHaveTextContent(
          "can't be changed by this email",
        );
        // Still retryable -- the candidates are still there.
        expect(within(choice).getAllByTestId("gmail-status-choice-candidate-button")).toHaveLength(
          2,
        );
        expectNoBannedNarration("choice/refused");
      });

      /**
       * THE ESCAPE, and the one remaining call to the approve endpoint. An
       * untitled rejection at a known employer becomes a choice, so "none of
       * these" has to stay reachable or there would be no way to record an
       * application she never tracked -- the silent-merge direction ticket
       * a4a782c forbids.
       *
       * IT IS NOT THE APPROVAL GATE ticket 216a3b6 removed: the scan did not
       * want to create this, she does.
       */
      it("offers 'none of these' on an ambiguous choice, which adds a new application and refreshes the list below", async () => {
        const onApprove = vi.fn().mockImplementation(async (candidateId: string) =>
          jsonResponse(
            {
              created: true,
              application: {
                id: "app-new",
                company: "Affirm",
                role: null,
                origin: "email",
                createdAt: "2026-12-22T00:00:00.000Z",
              },
              status: "rejected",
              candidateId,
            },
            201,
          ),
        );
        let listCalls = 0;
        const button = await renderAndScan(
          {
            onApprove,
            onPendingCount: async () =>
              jsonResponse({ pendingCount: 5 } satisfies EmailImportPendingCountResponse),
            onListApplications: async () => {
              listCalls += 1;
              const applications =
                listCalls === 1
                  ? [makeApplication({ id: "1", company: "Acme Co" })]
                  : [
                      makeApplication({ id: "1", company: "Acme Co" }),
                      makeApplication({ id: "app-new", company: "Affirm", role: null }),
                    ];
              return jsonResponse({
                applications,
                pagination: { limit: 20, offset: 0, total: applications.length },
              } satisfies ListApplicationsResponse);
            },
          },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        await waitFor(() => {
          expect(button).toHaveTextContent("Update from email (5)");
        });

        const choice = screen.getByTestId("gmail-status-choice");
        fireEvent.click(within(choice).getByTestId("gmail-status-choice-new-button"));

        await waitFor(() => {
          expect(within(choice).getByTestId("gmail-status-choice-added")).toBeInTheDocument();
        });
        expect(onApprove).toHaveBeenCalledWith("msg-choice-1");
        expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveTextContent(
          "Added as a new application",
        );
        // Settled: the candidate buttons are gone, so a stray click cannot
        // then try to apply a status to a message that has just created a row.
        expect(
          within(choice).queryByTestId("gmail-status-choice-candidate-button"),
        ).not.toBeInTheDocument();
        // And the list below gained it, with no reload.
        await waitFor(() => {
          expect(screen.getAllByTestId("application-row")).toHaveLength(2);
        });
        // The pending count drops too (review item 1.3 -- the pick path's
        // decrement was tested and this one was not): this message is decided,
        // which is exactly what removes it from the server's own pending set.
        expect(button).toHaveTextContent("Update from email (4)");
        expectNoBannedNarration("choice/added-new");
      });

      /**
       * THE FALSE SUCCESS 216a3b6's ADVERSARIAL REVIEW CAUGHT, pinned.
       *
       * `approveEmailImportCandidate` answers `ok: true` with
       * `created: FALSE` for `already_tracked`/`already_approved` -- the
       * route's own ruling that "it's already there" is the thing the user
       * wanted to be true rather than an error. The inverted UI's first
       * version branched on `result.ok` alone, so a dedupe hit or a stale
       * double-press rendered **"Added as a new application."** for a create
       * that did not happen -- a success claim on the one create path the
       * inversion left standing.
       *
       * The per-row flow HAD a test for exactly this assertion ("renders an
       * already-tracked duplicate without the Imported badge or any no-posting
       * claim") and it was removed with the gate, which is how the behaviour
       * moved out from under its only pin.
       */
      it("never claims 'added' when the server says the application was already there", async () => {
        const onApprove = vi
          .fn()
          .mockImplementation(async () =>
            jsonResponse(
              { created: false, reason: "already_tracked", applicationId: "app-b" },
              200,
            ),
          );
        let listCalls = 0;
        const button = await renderAndScan(
          {
            onApprove,
            onPendingCount: async () =>
              jsonResponse({ pendingCount: 5 } satisfies EmailImportPendingCountResponse),
            onListApplications: async () => {
              listCalls += 1;
              return jsonResponse({
                applications: [makeApplication({ id: "1", company: "Acme Co" })],
                pagination: { limit: 20, offset: 0, total: 1 },
              } satisfies ListApplicationsResponse);
            },
          },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        await waitFor(() => {
          expect(button).toHaveTextContent("Update from email (5)");
        });
        const listCallsBefore = listCalls;

        const choice = screen.getByTestId("gmail-status-choice");
        fireEvent.click(within(choice).getByTestId("gmail-status-choice-new-button"));

        await waitFor(() => {
          expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveAttribute(
            "data-status",
            "already",
          );
        });
        expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveTextContent(
          "Already tracked -- this one's already on your list.",
        );
        // THE WHOLE CLAIM: never the create label for a create that did not
        // happen.
        expect(choice).not.toHaveTextContent("Added as a new application");

        // Settled either way -- the choice IS decided, so the candidate
        // buttons go and the server's pending count drops with them.
        expect(
          within(choice).queryByTestId("gmail-status-choice-candidate-button"),
        ).not.toBeInTheDocument();
        expect(button).toHaveTextContent("Update from email (4)");

        // NO REFRESH: nothing changed, so there is nothing for the list below
        // to learn. (Asserted after the count, which is the only event this
        // path produces -- by then any refetch would have been issued.)
        expect(listCalls).toBe(listCallsBefore);
        expect(onApprove).toHaveBeenCalledTimes(1);
        expectNoBannedNarration("choice/already-tracked");
      });

      /**
       * The other outcome of the same shape: `already_approved` rather than
       * `already_tracked`. One word apart on the wire and one sentence apart
       * on screen, and both are "not a create".
       */
      it("says 'Already added.' when the server reports the candidate was already approved", async () => {
        await renderAndScan(
          {
            onApprove: async () =>
              jsonResponse(
                { created: false, reason: "already_approved", applicationId: "app-b" },
                200,
              ),
          },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        const choice = screen.getByTestId("gmail-status-choice");
        fireEvent.click(within(choice).getByTestId("gmail-status-choice-new-button"));

        await waitFor(() => {
          expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveAttribute(
            "data-status",
            "already",
          );
        });
        expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveTextContent(
          "Already added.",
        );
        expect(choice).not.toHaveTextContent("Added as a new application");
      });

      /**
       * THE 409 SWALLOW ON THE ADD PATH (review item 1.2 -- it lost its only
       * pin with the removed per-row tests). `scan_already_running` is a race,
       * not a server complaint: the button simply becomes clickable again, and
       * no error is shown for something there is nothing to tell her about.
       */
      it("swallows a 409 scan_already_running on 'none of these', leaving the button clickable again", async () => {
        let attempts = 0;
        await renderAndScan(
          {
            onApprove: async () => {
              attempts += 1;
              if (attempts === 1) {
                return jsonResponse({ error: "scan_already_running", message: "running" }, 409);
              }
              return jsonResponse(
                {
                  created: true,
                  application: {
                    id: "app-new",
                    company: "Affirm",
                    role: null,
                    origin: "email",
                    createdAt: "2026-12-22T00:00:00.000Z",
                  },
                  status: "rejected",
                },
                201,
              );
            },
          },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        const choice = screen.getByTestId("gmail-status-choice");
        const addButton = within(choice).getByTestId("gmail-status-choice-new-button");
        fireEvent.click(addButton);

        await waitFor(() => {
          expect(attempts).toBe(1);
        });
        // Nothing said, nothing claimed, and the control is live again.
        expect(within(choice).queryByTestId("gmail-status-choice-added")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-error")).not.toBeInTheDocument();
        await waitFor(() => {
          expect(within(choice).getByTestId("gmail-status-choice-new-button")).toBeEnabled();
        });

        // The retry is a normal click, not special-cased recovery.
        fireEvent.click(within(choice).getByTestId("gmail-status-choice-new-button"));
        await waitFor(() => {
          expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveAttribute(
            "data-status",
            "added",
          );
        });
        expect(attempts).toBe(2);
      });

      it("shows an 'add it as a new application' failure on the choice, and leaves it retryable", async () => {
        await renderAndScan(
          {
            onApprove: async () =>
              jsonResponse(
                { error: "candidate_not_found", message: "No such email-import candidate." },
                404,
              ),
          },
          { examinedCount: 3, statusChoices: [makeStatusChoice()] },
        );

        const choice = screen.getByTestId("gmail-status-choice");
        fireEvent.click(within(choice).getByTestId("gmail-status-choice-new-button"));

        await waitFor(() => {
          expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveAttribute(
            "data-status",
            "error",
          );
        });
        expect(within(choice).getByTestId("gmail-status-choice-added")).toHaveTextContent(
          "isn't available to import anymore",
        );
        // Never "Added as a new application" for a create the server refused.
        expect(choice).not.toHaveTextContent("Added as a new application");
        expect(within(choice).getByTestId("gmail-status-choice-new-button")).toBeEnabled();
        expectNoBannedNarration("choice/add-failed");
      });

      /**
       * COLLAPSE ON A SECOND CLICK, carried over from ticket 260d8e7 and now
       * on the single button. Asserted with a one-step queue: a second scan
       * would ask for a second step and `queuedScanSteps` throws when it runs
       * out, so this test fails loudly if the click re-scans instead of
       * collapsing.
       */
      it("collapses the result on a second click rather than paying for another scan", async () => {
        const button = await renderAndScan(
          {},
          { examinedCount: 4, statusUpdates: [makeStatusUpdate()] },
        );

        expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();

        fireEvent.click(button);

        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();
        expect(screen.queryByTestId("gmail-import-created-item")).not.toBeInTheDocument();
        expect(button).toBeEnabled();
        expect(button).toHaveTextContent("Update from email");
        // The helper tooltip still labels the button after collapsing a
        // result -- it is not a result itself, so collapsing one must not
        // tear down the other. Ticket 9f87110 moved this out of a permanent
        // paragraph into a tooltip, so "stays" now means "still reachable",
        // checked by actually opening it via focus rather than by finding it
        // already on screen.
        fireEvent.focus(button);
        await waitFor(() => {
          expect(screen.getByTestId("gmail-email-update-helper")).toBeInTheDocument();
        });
        expectNoBannedNarration("collapsed");
      });

      it("shows no report while the scan is still stepping -- a half-walked count must not read as the answer", async () => {
        const gated = gatedScanSteps();
        vi.stubGlobal(
          "fetch",
          mockFetchForGmailSection(makeGmailSectionSearchRun(), { onScanStep: gated.onScanStep }),
        );
        render(<DashboardPage />);
        const button = await screen.findByTestId("gmail-email-update-button");

        fireEvent.click(button);
        gated.resolveNext({
          ok: true,
          overrides: { complete: false, examinedCount: 25, statusUpdates: [makeStatusUpdate()] },
        });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-progress")).toBeInTheDocument();
        });
        expect(screen.queryByTestId("gmail-import-report")).not.toBeInTheDocument();

        gated.resolveNext({
          ok: true,
          overrides: { complete: true, examinedCount: 40, statusUpdates: [makeStatusUpdate()] },
        });

        await waitFor(() => {
          expect(screen.getByTestId("gmail-import-report")).toBeInTheDocument();
        });
        expect(
          document.querySelector(
            '[data-testid="gmail-import-report-line"][data-population="statuses"]',
          ),
        ).toHaveTextContent("Status changed on Dropbox -- Product Manager.");
      });
    });
  });

  /**
   * Ticket da7ec2e: only the WIRING between a row's button and the dialog
   * (one dialog instance, owned by DashboardPage, opened/closed by state) --
   * the dialog's own behaviour (resume pick, suggestions, approve/reject,
   * the 409 recovery path) is covered directly in
   * TailoredResumeDialog.test.tsx, not duplicated here.
   */
  describe("tailored-resume entry point (ticket da7ec2e)", () => {
    function mockFetchWithOneApplicationAndNoResumes() {
      const body = {
        applications: [makeApplication({ id: "1", company: "Acme Co", currentStatus: "backlog" })],
        pagination: { total: 1, limit: 1000, offset: 0 },
      };
      return vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/resumes") && !url.includes("selected-for-scoring")) {
          return Promise.resolve(jsonResponse({ resumes: [] }));
        }
        if (url.includes("/preferences") && !url.includes("/application-preferences")) {
          return Promise.resolve(
            jsonResponse({
              configured: true,
              titleInclude: [],
              nearLocations: [],
              remoteOk: false,
              dataSources: [],
            }),
          );
        }
        return Promise.resolve(jsonResponse(body));
      });
    }

    it("opens the dialog for the clicked row's own application, and closes it", async () => {
      vi.stubGlobal("fetch", mockFetchWithOneApplicationAndNoResumes());

      render(<DashboardPage />);
      await waitFor(() => expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument());

      expect(screen.queryByTestId("tailored-resume-dialog")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("tailor-resume-button"));

      expect(screen.getByTestId("tailored-resume-dialog")).toBeInTheDocument();
      expect(screen.getByText("Tailor resume for Acme Co")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("close-tailored-resume-dialog"));
      expect(screen.queryByTestId("tailored-resume-dialog")).not.toBeInTheDocument();
    });
  });

  /**
   * TICKET b42b56b: the job-description entry point.
   *
   * Two halves, and they are deliberately separate. The BUTTON's own rules
   * (who gets one, what it says, what it does NOT put on the card) are row
   * claims and are made against ApplicationRow directly. The WIRING -- one
   * page-owned dialog, opened by the clicked row's own application, and a
   * refetch after a save -- is made against the whole page, the same split
   * ticket da7ec2e's block just above uses. The dialog's own behaviour lives
   * in JobDescriptionDialog.test.tsx and is not duplicated here.
   */
  describe("job-description entry point (ticket b42b56b)", () => {
    it("offers the button on all three of the shapes Nicole chose, on NEITHER of the search-sourced one's, and says ADD or EDIT to match (DECIDED 2026-12-30, ticket `c0e33b2`)", () => {
      // HER DECISION, in her words: "show the button on rows with no posting
      // AND on rows she described by hand." The second half has no clean
      // signal, so the predicate uses `jobUrl == null` as a proxy -- see
      // `showJobDescription`'s own doc comment for the four shapes, which
      // writer makes each one, and what the proxy misses.
      //
      // WITHDRAWN, b42b56b's own headline here: "it renders in exactly one
      // state, so there is no second width to vary against." It renders in
      // three of the four shapes now, which is why the label is asserted in
      // both of its forms below rather than as one string.
      //
      // `label: null` means the button is absent. The fourth shape is the one
      // she asked to stay clean: a posting AND a URL, which is what live
      // search writes (both in one transaction) and what her 14 search-origin
      // rows are. Zero new controls there -- the half of b42b56b's decision
      // this ticket leaves untouched.
      const shapes: {
        hasPosting: boolean;
        jobUrl: string | null | undefined;
        label: string | null;
        tailor: boolean;
      }[] = [
        { hasPosting: false, jobUrl: null, label: "Add job description", tailor: false },
        {
          hasPosting: false,
          jobUrl: "https://example.com/job",
          label: "Add job description",
          tailor: false,
        },
        { hasPosting: true, jobUrl: null, label: "Edit job description", tailor: true },
        {
          hasPosting: true,
          jobUrl: "https://example.com/job",
          label: null,
          tailor: true,
        },
        // A stale or malformed cached response, which should read as "no URL"
        // rather than as "present": `== null` (loose) in the predicate, for
        // the same reason `showApplyManually` uses `!= null`. Keeping the
        // edit path is the only honest direction for a field that should be
        // `string | null` and arrived as neither.
        { hasPosting: true, jobUrl: undefined, label: "Edit job description", tailor: true },
      ];
      for (const shape of shapes) {
        const { unmount } = render(
          <ApplicationRow
            application={{
              ...makeApplication({
                id: "1",
                company: "Widgetworks",
                currentStatus: "applied",
                hasPosting: shape.hasPosting,
              }),
              jobUrl: shape.jobUrl as string | null,
            }}
            applicationPreferencesConfigured={true}
            onMarkedNotInterested={() => {}}
            onStatusConflict={async () => {}}
          />,
        );
        const label = `${shape.hasPosting} / ${shape.jobUrl}`;
        // The label says which of the two actions this is -- "Add" on a row
        // with nothing stored, "Edit" on the row that already has what it
        // typed. A single fixed label would tell someone they are adding a
        // description to a row that has one.
        expect(screen.queryByTestId("job-description-button")?.textContent ?? null, label).toBe(
          shape.label,
        );
        // AND, on the hand-described row, it sits BESIDE "Tailor resume"
        // rather than in its slot -- both actions are genuinely available
        // there, which is the property b42b56b's complement gate traded away.
        expect(screen.queryByTestId("tailor-resume-button") !== null, label).toBe(shape.tailor);
        unmount();
      }
    });

    it("hides it on a TERMINAL row, where there is nothing left to score for", () => {
      for (const status of ["not_interested", "rejected", "closed"] as const) {
        const { unmount } = render(
          <ApplicationRow
            application={makeApplication({ id: status, currentStatus: status, hasPosting: false })}
            applicationPreferencesConfigured={true}
            onMarkedNotInterested={() => {}}
            onStatusConflict={async () => {}}
          />,
        );
        expect(screen.queryByTestId("job-description-button"), status).not.toBeInTheDocument();
        unmount();
      }
    });

    it("renders NO description text on the card -- the card is what this ticket deliberately does not change", () => {
      const { container } = render(
        <ApplicationRow
          application={makeApplication({
            id: "1",
            company: "Widgetworks",
            currentStatus: "applied",
            // `hasPosting: false` since the 2026-12-30 reopened scope -- this
            // test asserts the BUTTON is in the flat cluster and no text is on
            // the card, and the button only exists in that state now.
            hasPosting: false,
          })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      // Nothing that could hold or display posting text.
      expect(container.querySelector("textarea")).toBeNull();
      expect(screen.queryByTestId("job-description-textarea")).not.toBeInTheDocument();
      expect(screen.queryByTestId("job-description-dialog")).not.toBeInTheDocument();
      // And the button sits in the SAME flat actions cluster as every other
      // one, not in a new container of its own (ticket 43d44d0's invariant).
      const actions = screen.getByTestId("application-row-actions");
      expect(screen.getByTestId("job-description-button").parentElement).toBe(actions);
    });

    it("[>=720px] keeps the canonical badge on the title row regardless of whether this is the ONLY button on the row -- e270207's fix, re-scoped by c811d4a's responsive split, on the commonest shape in her tracker", () => {
      // An 'applied' row with no posting and no URL: Not-interested,
      // Apply-for-me, Apply-manually and Tailor-resume are all off, so the
      // actions cluster has exactly this one button. The CANONICAL
      // (>=720px) badge lives on the title row, structurally independent
      // of how many buttons (even just one) render here.
      render(
        <ApplicationRow
          application={makeApplication({
            id: "1",
            currentStatus: "applied",
            jobUrl: null,
            hasPosting: false,
          })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.getByTestId("job-description-button")).toBeInTheDocument();
      // Ticket c811d4a, DECIDED 2026-12-29 (`cf8d191`): below 720px the
      // break span is back -- this one button is enough to trip
      // `showActionsBadgeBreak`, exactly as it would on `main`. See the
      // dedicated <720px test just below for that restored copy; this
      // test is about the >=720px (canonical) side only.
      expect(screen.getByTestId("actions-badge-break")).toBeInTheDocument();
      // The canonical badge is on the title row's meta cluster, not a
      // sibling of this lone button.
      expect(screen.getByTestId("status-badge").parentElement).toBe(
        screen.getByTestId("application-row-title-meta"),
      );
      expect(screen.getByTestId("job-description-button").parentElement).toBe(
        screen.getByTestId("application-row-actions"),
      );
      // REQUIRED FIX 1 (opus re-review, F3): this cluster carries a real
      // button, so `showActionsBadgeBreak` is true and the cluster itself
      // must NOT carry `min-[720px]:hidden` -- only the terminal,
      // zero-button case does. Pinned here so the F3 fix cannot flip to
      // hiding every actions cluster at >=720px, buttons included.
      expect(screen.getByTestId("application-row-actions").className.split(/\s+/)).not.toContain(
        "min-[720px]:hidden",
      );
    });

    it("[<720px] restores the break span and the narrow badge copy into the actions cluster for this same one-button row -- the exact case e270207 was written for", () => {
      render(
        <ApplicationRow
          application={makeApplication({
            id: "1",
            currentStatus: "applied",
            jobUrl: null,
            hasPosting: false,
          })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      const actionsDiv = screen.getByTestId("application-row-actions");
      const breakSpan = screen.getByTestId("actions-badge-break");
      const narrowBadge = screen.getByTestId("status-badge-narrow");
      expect(breakSpan.parentElement).toBe(actionsDiv);
      expect(narrowBadge.parentElement).toBe(actionsDiv);
      // The lone button, then the break, then the narrow badge -- flat,
      // in that order, matching main's e270207 layout exactly.
      expect(Array.from(actionsDiv.children)).toEqual([
        screen.getByTestId("job-description-button"),
        breakSpan,
        narrowBadge,
      ]);
    });

    it("[>=720px] leaves a terminal row's geometry exactly as it was apart from the badge's position -- no button, and the canonical badge still renders on the title row (ticket c811d4a)", () => {
      render(
        <ApplicationRow
          application={makeApplication({
            id: "1",
            currentStatus: "not_interested",
            jobUrl: null,
            hasPosting: false,
          })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );
      expect(screen.queryByTestId("job-description-button")).not.toBeInTheDocument();
      // No break span: on a terminal row with zero buttons, there is
      // nothing for it to protect, on `main` or here -- unchanged by this
      // ticket at any width.
      expect(screen.queryByTestId("actions-badge-break")).not.toBeInTheDocument();
      // Ticket c811d4a, DECIDED 2026-12-29 (`cf8d191`): below 720px the
      // narrow badge copy is still this cluster's one child (matching
      // `main`, which also always rendered the badge here).
      //
      // CORRECTED by the opus re-review's REQUIRED FIX 1: an earlier
      // version of this comment claimed the narrow badge's own
      // `min-[720px]:hidden` was what kept this cluster from contributing
      // dead `gap` space to the title-row stack at >=720px. Measured and
      // false: a `display:flex` element whose only children are
      // `display:none` is still itself a participating flex item of the
      // OUTER `flex flex-col gap-2` -- gapDead was 8, not 0, on exactly
      // this terminal-row case. The real fix is the cluster's OWN
      // `min-[720px]:hidden`, applied below when `showActionsBadgeBreak`
      // is false (there are no buttons to show at that width either); see
      // that conditional class, and the real-Chromium gapDead-before/
      // gapDead-after measurement, in this ticket's git-bug comment.
      expect(screen.getByTestId("application-row-actions").children.length).toBe(1);
      expect(screen.getByTestId("application-row-actions").className.split(/\s+/)).toContain(
        "min-[720px]:hidden",
      );
      expect(screen.getByTestId("status-badge-narrow").parentElement).toBe(
        screen.getByTestId("application-row-actions"),
      );
      expect(screen.getByTestId("status-badge")).toBeInTheDocument();
      expect(screen.getByTestId("status-badge").parentElement).toBe(
        screen.getByTestId("application-row-title-meta"),
      );
    });

    it("hands the clicked row's OWN application to the page, not just an id", () => {
      const application = makeApplication({
        id: "row-7",
        company: "Widgetworks",
        currentStatus: "applied",
        hasPosting: false,
      });
      const onEditJobDescription = vi.fn();
      render(
        <ApplicationRow
          application={application}
          applicationPreferencesConfigured={true}
          onEditJobDescription={onEditJobDescription}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      fireEvent.click(screen.getByTestId("job-description-button"));

      expect(onEditJobDescription).toHaveBeenCalledTimes(1);
      expect(onEditJobDescription).toHaveBeenCalledWith(application);
    });

    // ---- the page-level wiring ----

    function mockFetchForJobDescription(options: { onPut?: () => void } = {}) {
      const listBody = () => ({
        applications: [
          makeApplication({
            id: "1",
            company: "Widgetworks",
            currentStatus: "applied",
            origin: "email",
            hasPosting: false,
          }),
        ],
        pagination: { total: 1, limit: 1000, offset: 0 },
      });
      const calls: string[] = [];
      return {
        calls,
        fetchMock: vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          calls.push(`${init?.method ?? "GET"} ${url}`);
          if (url.includes("/job-description")) {
            if (init?.method === "PUT") {
              options.onPut?.();
              return Promise.resolve(
                jsonResponse({ applicationId: "1", hasPosting: true, description: "Pasted." }),
              );
            }
            return Promise.resolve(
              jsonResponse({ applicationId: "1", hasPosting: false, description: null }),
            );
          }
          if (url.includes("/resumes") && !url.includes("selected-for-scoring")) {
            return Promise.resolve(jsonResponse({ resumes: [] }));
          }
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: [],
                nearLocations: [],
                remoteOk: false,
                dataSources: [],
              }),
            );
          }
          return Promise.resolve(jsonResponse(listBody()));
        }),
      };
    }

    it("opens ONE page-owned dialog for the clicked row's own application, and closes it", async () => {
      const { fetchMock } = mockFetchForJobDescription();
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      await waitFor(() => expect(screen.getByTestId("job-description-button")).toBeInTheDocument());
      expect(screen.queryByTestId("job-description-dialog")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("job-description-button"));

      expect(screen.getByTestId("job-description-dialog")).toBeInTheDocument();
      expect(screen.getByText("Job description for Widgetworks")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("close-job-description-dialog"));
      expect(screen.queryByTestId("job-description-dialog")).not.toBeInTheDocument();
    });

    it("REFETCHES the applications after a save -- hasPosting has changed, and that field gates Tailor resume and the score bars", async () => {
      let putSeen = false;
      const { calls, fetchMock } = mockFetchForJobDescription({
        onPut: () => {
          putSeen = true;
        },
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      await waitFor(() => expect(screen.getByTestId("job-description-button")).toBeInTheDocument());
      fireEvent.click(screen.getByTestId("job-description-button"));
      await waitFor(() => expect(screen.getByTestId("job-description-textarea")).toBeEnabled());

      const listCallsBefore = calls.filter((call) =>
        call.includes("GET /api/applications?"),
      ).length;
      fireEvent.change(screen.getByTestId("job-description-textarea"), {
        target: { value: "Pasted." },
      });
      fireEvent.click(screen.getByTestId("save-job-description"));

      await waitFor(() => {
        expect(
          calls.filter((call) => call.includes("GET /api/applications?")).length,
        ).toBeGreaterThan(listCallsBefore);
      });
      expect(putSeen).toBe(true);
      // The dialog closed itself on the way out.
      expect(screen.queryByTestId("job-description-dialog")).not.toBeInTheDocument();
    });

    // ---- THE EDIT PATH, AND THE STACKING THAT IS GONE (ticket `c0e33b2`) ----
    //
    // FIVE tests follow, replacing four of b42b56b's. (CORRECTED by the
    // fable review of c0e33b2: this comment said "these four ... one for
    // one", written before the Close-works test was appended below. Getting
    // a count wrong in a comment is the exact thing this ticket's own brief
    // said not to do, so it is corrected here rather than quietly.) Its own
    // were:
    // "reaches the editor from INSIDE the tailoring dialog", "leaves the
    // tailoring dialog MOUNTED underneath", the Escape scenario-A test, and
    // "still swallows Escape on the tailoring dialog's OWN backdrop". All
    // four described a stacking Nicole did not ask for -- "i dont see a need
    // to have an edit job desc in the tailoring flow" -- and three of the
    // five below carry forward what was worth keeping from them: the edit path
    // itself, a5ad779's restore-on-close on the real invoker (which the
    // scenario-A test was the only place to exercise), and the duplicate-key
    // guard, re-aimed at the one path that can still mount both dialogs.

    function mockFetchForHandDescribedRow(
      options: { alreadyDescribed?: string; resumes?: { id: string; name: string }[] } = {},
    ) {
      // The shape this ticket exists for: an email-imported row with no
      // posting and no URL, which the user then describes by hand. The SAVE
      // flips `hasPosting` to true and touches `job_url` not at all, so the
      // row stays (true, null) afterwards -- that is the hand-described
      // shape, and it is where b42b56b's `!hasPosting` gate erased its own
      // button.
      // `alreadyDescribed` starts the row at the END of that sequence --
      // (hasPosting: true, jobUrl: null) -- which is the only shape that
      // offers the tailoring dialog and a description button at once, and so
      // the only shape the last two tests below can be written against.
      let saved: string | null = options.alreadyDescribed ?? null;
      const calls: string[] = [];
      const row = () =>
        makeApplication({
          id: "1",
          company: "Widgetworks",
          currentStatus: "applied",
          origin: "email",
          jobUrl: null,
          hasPosting: saved !== null,
        });
      return {
        calls,
        get saved() {
          return saved;
        },
        fetchMock: vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          calls.push(`${init?.method ?? "GET"} ${url}`);
          if (url.includes("/job-description")) {
            if (init?.method === "PUT") {
              // Invented text, as this ticket's PRIVACY note requires --
              // never a real captured posting.
              saved = JSON.parse(String(init?.body ?? "{}")).description ?? "";
              return Promise.resolve(
                jsonResponse({ applicationId: "1", hasPosting: true, description: saved }),
              );
            }
            return Promise.resolve(
              jsonResponse({ applicationId: "1", hasPosting: saved !== null, description: saved }),
            );
          }
          if (url.includes("/tailored-resume/suggestions")) {
            // Answered so that pressing "pick a resume" lands in a real
            // phase rather than an error state -- `skipped` is the cheapest
            // honest one, and costs no suggestion fixtures.
            return Promise.resolve(
              jsonResponse({
                applicationId: "1",
                resumeId: "resume-1",
                status: "skipped",
                skippedReason: "empty_job_description",
                positioning: null,
                suggestions: [],
                refusals: [],
              }),
            );
          }
          if (url.includes("/resumes") && !url.includes("selected-for-scoring")) {
            return Promise.resolve(jsonResponse({ resumes: options.resumes ?? [] }));
          }
          if (url.includes("/preferences") && !url.includes("/application-preferences")) {
            return Promise.resolve(
              jsonResponse({
                configured: true,
                titleInclude: [],
                nearLocations: [],
                remoteOk: false,
                dataSources: [],
              }),
            );
          }
          return Promise.resolve(
            jsonResponse({
              applications: [row()],
              pagination: { total: 1, limit: 1000, offset: 0 },
            }),
          );
        }),
      };
    }

    it("still offers an edit path on a HAND-DESCRIBED row after the save that created its posting -- end to end, which is the whole point of this ticket", async () => {
      // THE HOLE THIS CLOSES, and the reason it is pinned end to end rather
      // than at the predicate: `hasPosting` means "has a posting row" and the
      // save CREATES one, so under b42b56b's `!hasPosting` gate the button
      // disappeared the moment it was used and a bad paste could not be
      // fixed. Everything here is one real sequence -- add, save, refetch,
      // edit -- because that is the sequence that was broken.
      const { fetchMock } = mockFetchForHandDescribedRow();
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      await waitFor(() => expect(screen.getByTestId("job-description-button")).toBeInTheDocument());
      expect(screen.getByTestId("job-description-button").textContent).toBe("Add job description");

      fireEvent.click(screen.getByTestId("job-description-button"));
      await waitFor(() => expect(screen.getByTestId("job-description-textarea")).toBeEnabled());
      fireEvent.change(screen.getByTestId("job-description-textarea"), {
        target: { value: "We are hiring a widget calibrator." },
      });
      fireEvent.click(screen.getByTestId("save-job-description"));

      // The refetch lands, the row is now (hasPosting: true, jobUrl: null),
      // and THE BUTTON IS STILL THERE -- now saying what it would do.
      await waitFor(() =>
        expect(screen.getByTestId("job-description-button").textContent).toBe(
          "Edit job description",
        ),
      );
      // And it still opens the editor, on what was actually stored: an empty
      // box here would be a new description, not an edit of the existing one.
      fireEvent.click(screen.getByTestId("job-description-button"));
      await waitFor(() =>
        expect(screen.getByTestId("job-description-textarea")).toHaveValue(
          "We are hiring a widget calibrator.",
        ),
      );
      // Tailoring became available on the same save, and is offered BESIDE
      // the edit path rather than instead of it.
      expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument();
    });

    it("returns focus to the card's own button when the editor closes (ticket a5ad779's restore-on-close, on the real invoker rather than a synthetic one)", async () => {
      // CARRIED OVER from b42b56b's scenario-A test, which a5ad779's review
      // had made the only place the real React-tree invoker was exercised --
      // both restore-on-close tests in JobDescriptionDialog.test.tsx hand-
      // focus a synthetic button appended to document.body. The invoker is
      // now the card's own button instead of the dialog header's.
      //
      // `.focus()` before the click simulates a keyboard activation
      // (Enter/Space): jsdom does not focus a button on click the way Chrome
      // and Firefox do (`611091f`), so without it the dialog would capture
      // `document.body` as the previously-focused element and restore THAT.
      const { fetchMock } = mockFetchForHandDescribedRow();
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      await waitFor(() => expect(screen.getByTestId("job-description-button")).toBeInTheDocument());
      const invoker = screen.getByTestId("job-description-button");
      invoker.focus();
      fireEvent.click(invoker);

      const editor = await screen.findByTestId("job-description-dialog");
      // Focus moved INTO the editor on open (a5ad779), so Escape fired on
      // whatever is actually focused reaches the editor's own backdrop.
      expect(editor.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });

      expect(screen.queryByTestId("job-description-dialog")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(screen.getByTestId("job-description-button"));
    });

    it("offers NO way to reach the editor from inside the tailoring dialog -- established by pressing EVERY control in it, not by asserting one testid is missing", async () => {
      // "Prove the stacking is gone rather than asserting it", per the
      // ticket: a `queryByTestId("edit-job-description-button")` assertion
      // would pass just as happily if the control were renamed. So this
      // renders the page fresh for each button the tailoring dialog
      // contains, presses it, and asserts the editor never mounts -- on the
      // hand-described row, the only shape that offers the tailoring dialog
      // and a description button at once, so the row any surviving path
      // would survive on.
      const open = async () => {
        const { fetchMock } = mockFetchForHandDescribedRow({
          alreadyDescribed: "We are hiring a widget calibrator.",
          // One resume, so the picker renders a real control and this sweep
          // is not just pressing "Close".
          resumes: [{ id: "resume-1", name: "Frontend Resume" }],
        });
        vi.stubGlobal("fetch", fetchMock);
        render(<DashboardPage />);
        await waitFor(() => expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument());
        fireEvent.click(screen.getByTestId("tailor-resume-button"));
        // The dialog fetches its own resume list on mount; without this the
        // sweep would read the picker's controls before they exist and
        // quietly press only "Close".
        await screen.findByTestId("pick-resume-button");
        return screen.getByTestId("tailored-resume-dialog");
      };

      const dialog = await open();
      const labels = Array.from(dialog.querySelectorAll("button")).map(
        (button) => button.textContent ?? "",
      );
      // NOT VACUOUS, and this is the assertion that keeps it honest: there is
      // more than one thing to press (Close, and the resume the picker
      // offers), and the editor is not already open before anything is.
      expect(labels).toEqual(expect.arrayContaining(["Close", "Frontend Resume"]));
      expect(screen.queryByTestId("job-description-dialog")).not.toBeInTheDocument();
      cleanup();

      for (const label of labels) {
        const reopened = await open();
        const button = Array.from(reopened.querySelectorAll("button")).find(
          (candidate) => (candidate.textContent ?? "") === label,
        );
        expect(button, label).toBeDefined();
        (button as HTMLElement).focus();
        fireEvent.click(button as HTMLElement);
        expect(screen.queryByTestId("job-description-dialog"), label).not.toBeInTheDocument();
        cleanup();
      }

      // SCOPE, stated rather than implied: this sweeps the picker phase's
      // controls, which is every control the dialog offers before a resume is
      // chosen. The later phases are swept for the same thing in
      // TailoredResumeDialog.test.tsx ("offers nothing in the LATER phases
      // either"), which can drive them without a page's worth of mocks.
    });

    it("keeps the two dialogs' React keys distinct on the one path that can still mount both at once", async () => {
      // THE KEY PREFIXES ARE KEPT, and this is the measurement behind that:
      // the ticket asked for them to be confirmed unnecessary rather than
      // assumed, and they are not. `c0e33b2` removed the path that OFFERED
      // both dialogs at once, not the possibility -- this page has no focus
      // trap (`045b797`, finding 1), and a hand-described row now carries
      // both buttons, so a keyboard user can leave the open dialog and
      // activate the editor on the SAME application id. Bare keys then
      // collide, React warns that children "may be duplicated and/or
      // omitted", and nothing visible breaks, which is why this needs an
      // assertion. jsdom cannot drive a real Tab sequence, so `.focus()` plus
      // a click stands in for "a keyboard user got here", as a5ad779's own
      // tests do. The prefixes die the day `045b797` lands a trap.
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const { fetchMock } = mockFetchForHandDescribedRow({
        alreadyDescribed: "We are hiring a widget calibrator.",
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      await waitFor(() => expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument());
      fireEvent.click(screen.getByTestId("tailor-resume-button"));
      expect(screen.getByTestId("tailored-resume-dialog")).toBeInTheDocument();

      // Behind the backdrop, reached by keyboard rather than by pointer.
      const cardButton = screen.getByTestId("job-description-button");
      cardButton.focus();
      fireEvent.click(cardButton);

      expect(await screen.findByTestId("job-description-dialog")).toBeInTheDocument();
      expect(screen.getByTestId("tailored-resume-dialog")).toBeInTheDocument();
      expect(
        consoleError.mock.calls
          .map((args) => String(args[0]))
          .filter((m) => m.includes("same key")),
      ).toEqual([]);
      consoleError.mockRestore();
    });

    it("leaves the tailoring dialog's own Close button WORKING while the editor is open -- the dead control 045b797 measured is gone with the guard", async () => {
      // 045b797's second finding, by probe: with the editor open, the
      // tailoring dialog's Close was "present, enabled, keyboard-reachable
      // and does nothing", because b42b56b's `onClose` guard
      // (`if (jobDescriptionApplication) return;`) swallowed the close to
      // protect an Opus-funded suggestion set underneath. `c0e33b2` removed
      // the guard with the stacking it served; this pins that the control
      // works again in the one state that can still reach it.
      const { fetchMock } = mockFetchForHandDescribedRow({
        alreadyDescribed: "We are hiring a widget calibrator.",
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<DashboardPage />);
      await waitFor(() => expect(screen.getByTestId("tailor-resume-button")).toBeInTheDocument());
      fireEvent.click(screen.getByTestId("tailor-resume-button"));
      const cardButton = screen.getByTestId("job-description-button");
      cardButton.focus();
      fireEvent.click(cardButton);
      await screen.findByTestId("job-description-dialog");

      fireEvent.click(screen.getByTestId("close-tailored-resume-dialog"));

      expect(screen.queryByTestId("tailored-resume-dialog")).not.toBeInTheDocument();
      // The editor is untouched by that press -- closing the one underneath
      // is not a reason to close the one on top.
      expect(screen.getByTestId("job-description-dialog")).toBeInTheDocument();
    });
  });

  /**
   * TICKET 900a49f -- the only thing left of that ticket's whole scope
   * (nearly all of it was already built/merged, per that ticket's own
   * scope-down comment #5). Today a tailored resume is a thing Nicole
   * catches at the moment TailoredResumeDialog generates it -- close that
   * dialog and it's unreachable even though it's stored. These tests cover
   * ApplicationRow's own GET /applications/:id/tailored-resume check, which
   * is what makes it reachable afterward: on the card, with a download that
   * works after a reload (a plain `<a href>`, not dialog state).
   */
  describe("tailored resume indicator on the job card (ticket 900a49f)", () => {
    function tailoredResumeRecord(
      overrides: Partial<{
        id: string;
        fileName: string;
        matchScore: number | null;
      }> = {},
    ) {
      return {
        id: "tr-1",
        applicationId: "1",
        resumeId: "resume-1",
        fileName: "acme-tailored.docx",
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileSize: 1234,
        createdAt: "2026-12-18T00:00:00.000Z",
        matchScore: null,
        approvedChanges: [],
        ...overrides,
      };
    }

    it("shows nothing when no tailored resume exists for this application -- the ordinary case for most rows", async () => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            jsonResponse({ error: "tailored_resume_not_found", message: "none" }, 404),
          ),
      );
      render(
        <ApplicationRow
          application={makeApplication({ id: "1" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      // Let the mount-time GET resolve before asserting its absence.
      await act(async () => {});
      expect(screen.queryByTestId("tailored-resume-indicator")).not.toBeInTheDocument();
    });

    it("shows ONE compact icon control, not a pill plus a link, with a working download href and an accessible name reachable without hover (ticket bfd1536)", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(tailoredResumeRecord())));
      render(
        <ApplicationRow
          application={makeApplication({ id: "1" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      const indicator = await screen.findByTestId("tailored-resume-indicator");
      // ONE control inside the indicator wrapper, not two (a pill and a
      // link) -- the link IS the whole control now.
      expect(indicator.children.length).toBe(1);

      const link = screen.getByTestId("tailored-resume-download-link");
      expect(link).toHaveAttribute(
        "href",
        expect.stringContaining("/applications/1/tailored-resume/file"),
      );
      // A plain anchor -- works after a reload or in a later session,
      // unlike dialog state, because it isn't any.
      expect(link.tagName).toBe("A");
      // Ticket 8b352c9's trap: no `download` attribute. "acme-tailored.docx"
      // above is the STALE stored name from before 3387ba3 -- the server's
      // Content-Disposition on the file route carries the real,
      // differentiated `<Company>-<Role>.docx` name, and nothing this
      // component has gives it that real name to put in a `download`
      // attribute truthfully. Pinned here so this trap cannot come back
      // silently.
      expect(link).not.toHaveAttribute("download");
      // THE ACCESSIBILITY ACCEPTANCE CRITERION: the control's accessible
      // name is asserted directly via role+name, not merely "does some
      // element with this testid exist" -- an icon-only control can pass
      // a bare existence check while being completely unlabelled for
      // anyone not hovering it with a mouse. Ticket c811d4a (responsive,
      // `cf8d191`): a second link with the SAME accessible name (the
      // <720px narrow copy) is also in the jsdom tree, so this must
      // query among all matches and find the canonical one specifically,
      // not assume there is only one.
      const accessibleLinks = screen.getAllByRole("link", { name: "Download tailored résumé" });
      expect(accessibleLinks).toContain(link);
      // The tooltip is a MOUSE-ONLY bonus on top of that accessible name,
      // not the only way to learn what this control does.
      expect(link).toHaveAttribute("title", "Download tailored résumé");
      // REQUIRED FIX 2 (opus re-review): F2 (first review, `c583131`)
      // found this wide link at `h-7 w-7` (28px) against the title row's
      // 24px line box (`text-base`'s default 1.5 line height under
      // `items-start`), so a tailored row's title line sat 4px taller
      // than a plain row's -- the narrow (<720px) copy was pinned
      // byte-for-byte against this exact regression, but this canonical
      // link never was, so the fix could silently revert here. `h-6 w-6`
      // is the 24px match; pin it.
      expect(link.className).toBe(
        "inline-flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground",
      );
    });

    it("renders no match-score anywhere -- the pill that used to show one is gone, and nothing invents a replacement (ticket bfd1536)", async () => {
      // `tailored_resumes.match_score` is never written today (known gap,
      // e974eb6's review), so the collapsed control never had a score to
      // show either way -- asserted here with a non-null score from the
      // server, specifically to prove this isn't passing by accident
      // because the fixture happened to be null.
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(jsonResponse(tailoredResumeRecord({ matchScore: 88 }))),
      );
      render(
        <ApplicationRow
          application={makeApplication({ id: "1" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      const indicator = await screen.findByTestId("tailored-resume-indicator");
      expect(indicator.textContent ?? "").not.toMatch(/%/);
      expect(indicator.textContent ?? "").not.toMatch(/\d/);
    });

    it("disables the 'Tailor resume' button once a tailored resume exists, so the button itself carries the done-ness (ticket bfd1536)", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(tailoredResumeRecord())));
      render(
        <ApplicationRow
          application={makeApplication({ id: "1", currentStatus: "backlog" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      await screen.findByTestId("tailored-resume-indicator");
      // Still rendered (not hidden -- that gate is `showTailorResume`'s own
      // terminal-status rule, untouched), just disabled.
      expect(screen.getByTestId("tailor-resume-button")).toBeDisabled();
    });

    it("leaves the 'Tailor resume' button enabled while no tailored resume exists yet", async () => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            jsonResponse({ error: "tailored_resume_not_found", message: "none" }, 404),
          ),
      );
      render(
        <ApplicationRow
          application={makeApplication({ id: "1", currentStatus: "backlog" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      await act(async () => {});
      expect(screen.getByTestId("tailor-resume-button")).not.toBeDisabled();
    });

    it("treats a 200 response with no recognizable tailored-resume shape the same as 'none exists', rather than rendering a broken indicator", async () => {
      // Exactly the shape several existing tests' fetch mocks fall back to
      // for any unmatched URL in this file (the applications-list body) --
      // this is the defence against that catch-all being mistaken for a
      // real tailored-resume record just because the status was 200.
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(jsonResponse({ applications: [], pagination: { total: 0 } })),
      );
      render(
        <ApplicationRow
          application={makeApplication({ id: "1" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      await act(async () => {});
      expect(screen.queryByTestId("tailored-resume-indicator")).not.toBeInTheDocument();
    });

    it("re-checks when tailoredResumeRefreshSignal changes, picking up a resume generated after this row first mounted", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ error: "tailored_resume_not_found", message: "none" }, 404),
        )
        .mockResolvedValueOnce(jsonResponse(tailoredResumeRecord({ matchScore: 70 })));
      vi.stubGlobal("fetch", fetchMock);

      const { rerender } = render(
        <ApplicationRow
          application={makeApplication({ id: "1" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
          tailoredResumeRefreshSignal={0}
        />,
      );

      await act(async () => {});
      expect(screen.queryByTestId("tailored-resume-indicator")).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // DashboardPage bumps this signal on every tailoring-dialog close --
      // this simulates that without mounting the whole page.
      rerender(
        <ApplicationRow
          application={makeApplication({ id: "1" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
          tailoredResumeRefreshSignal={1}
        />,
      );

      await screen.findByTestId("tailored-resume-indicator");
      // Ticket c811d4a (responsive, `cf8d191`): two accessible matches now
      // exist in jsdom (the >=720px and <720px copies) -- `getAllByRole`
      // is the correct query here, not a weakening.
      expect(
        screen.getAllByRole("link", { name: "Download tailored résumé" }).length,
      ).toBeGreaterThan(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("[>=720px] renders the canonical indicator and badge as the only two children of the title-row meta cluster on a terminal-status row, sharing that row's line (ticket c811d4a)", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(tailoredResumeRecord())));
      render(
        <ApplicationRow
          application={makeApplication({
            id: "1",
            currentStatus: "not_interested",
            jobUrl: null,
            hasPosting: false,
          })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      const indicator = await screen.findByTestId("tailored-resume-indicator");
      const badge = screen.getByTestId("status-badge");
      const titleMeta = within(screen.getByTestId("application-row")).getByTestId(
        "application-row-title-meta",
      );

      // The canonical indicator and badge are the title row's meta
      // cluster's only two children, sharing that row's line.
      expect(titleMeta.children.length).toBe(2);
      expect(indicator.parentElement).toBe(titleMeta);
      expect(badge.parentElement).toBe(titleMeta);
      // Indicator immediately precedes the badge with no element between.
      expect(indicator.nextElementSibling).toBe(badge);
    });

    it("[<720px] restores the narrow indicator+badge pair as the actions cluster's only two children on this same terminal-status row, and the cluster itself carries the F3 dead-space fix (opus re-review, REQUIRED FIX 1) since `showActionsBadgeBreak` is false on this terminal row", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(tailoredResumeRecord())));
      render(
        <ApplicationRow
          application={makeApplication({
            id: "1",
            currentStatus: "not_interested",
            jobUrl: null,
            hasPosting: false,
          })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      const narrowIndicator = await screen.findByTestId("tailored-resume-indicator-narrow");
      const narrowBadge = screen.getByTestId("status-badge-narrow");
      const actionsDiv = within(screen.getByTestId("application-row")).getByTestId(
        "application-row-actions",
      );
      // main always rendered the badge (and, with a tailored résumé, the
      // icon) here even on a terminal row with zero buttons -- restored
      // exactly, as this cluster's only two children.
      expect(actionsDiv.children.length).toBe(2);
      expect(narrowIndicator.parentElement).toBe(actionsDiv);
      expect(narrowBadge.parentElement).toBe(actionsDiv);
      expect(narrowIndicator.nextElementSibling).toBe(narrowBadge);
      // Both children carry `min-[720px]:hidden` -- that only zeroes out
      // their own box and this cluster's OWN internal `gap-2` between
      // them, which was never the dead-space problem. The actual F3 fix
      // is the cluster DIV itself also carrying `min-[720px]:hidden`
      // (applied whenever `showActionsBadgeBreak` is false, as it is on
      // this terminal row) -- without it, a `display:flex` cluster whose
      // only children are `display:none` still participates in the
      // OUTER `flex flex-col gap-2`'s layout and the 8px gap still lands.
      // See the real-Chromium gapDead-before (8) / gapDead-after (0)
      // measurement in this ticket's git-bug comment, which jsdom cannot
      // reproduce.
      expect(actionsDiv.className.split(/\s+/)).toContain("min-[720px]:hidden");
      expect(narrowIndicator.className.split(/\s+/)).toContain("min-[720px]:hidden");
      expect(narrowBadge.className.split(/\s+/)).toContain("min-[720px]:hidden");
    });
  });
  // ------------------------------------------------------------------
  // TICKET a4a782c: AN APPLICATION WHOSE JOB TITLE IS UNKNOWN.
  //
  // `role` is nullable now, because the email import can be certain an
  // application was made and certain of the employer while the email never
  // names a title -- 42 of the 53 messages Nicole's real import could not
  // resolve. Those rows reach this page, so the page has to say so in words
  // rather than render a gap that reads as a layout bug.
  // ------------------------------------------------------------------
  describe("an unknown job title (ticket a4a782c)", () => {
    it("names the unknown title in words instead of rendering an empty space", () => {
      render(
        <ApplicationRow
          application={makeApplication({ id: "1", company: "Affirm", role: null })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      const role = screen.getByTestId("application-role");
      // THE ASSERTION: words, not emptiness. A blank span, an em dash or a
      // "--" would each pass a "does not crash" test and fail this one.
      expect(role).toHaveTextContent(UNKNOWN_ROLE_LABEL);
      expect(role.textContent?.trim()).not.toBe("");
      // Marked for anything that needs to find these rows, and so the
      // difference between "unknown" and "a user typed that title" survives
      // into the DOM rather than only in the database.
      expect(role).toHaveAttribute("data-role-unknown", "true");
      // The company is still rendered normally -- the row is identifiable.
      expect(screen.getByTestId("application-row")).toHaveTextContent("Affirm");
    });

    it("leaves a row that HAS a title exactly as it was, with no unknown marker", () => {
      render(
        <ApplicationRow
          application={makeApplication({ id: "1", company: "Affirm", role: "Staff Engineer" })}
          applicationPreferencesConfigured={true}
          onMarkedNotInterested={() => {}}
          onStatusConflict={async () => {}}
        />,
      );

      const role = screen.getByTestId("application-role");
      expect(role).toHaveTextContent("Staff Engineer");
      expect(role).not.toHaveTextContent(UNKNOWN_ROLE_LABEL);
      expect(role).not.toHaveAttribute("data-role-unknown");
    });

    it("renders TWO unknown-title rows for one company as two rows, not one", async () => {
      // The UI half of the merge trap. The api is what prevents the merge
      // (see apps/api/test/email-import.test.ts), but if the list collapsed
      // them -- a key collision, a dedupe-on-render -- the effect on Nicole
      // would be identical, so it is asserted here too.
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Affirm", role: null }),
          makeApplication({ id: "2", company: "Affirm", role: null }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);

      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });
      expect(screen.getAllByTestId("application-row")).toHaveLength(2);
      expect(screen.getAllByTestId("application-role")).toHaveLength(2);
      for (const role of screen.getAllByTestId("application-role")) {
        expect(role).toHaveTextContent(UNKNOWN_ROLE_LABEL);
      }
    });

    it("finds unknown-title rows through the search box, which is how she finds the ones to fill in", async () => {
      const body: ListApplicationsResponse = {
        applications: [
          makeApplication({ id: "1", company: "Affirm", role: null }),
          makeApplication({ id: "2", company: "Stripe", role: "Backend Engineer" }),
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(body)));

      render(<DashboardPage />);
      await waitFor(() => {
        expect(screen.getByTestId("application-list")).toBeInTheDocument();
      });

      const box = screen.getByLabelText("Search applications by company or role");
      fireEvent.change(box, { target: { value: "unknown" } });

      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByTestId("application-row")).toHaveTextContent("Affirm");

      // And a search that matches the real title does NOT pull in the
      // unknown-title row with it -- the label is matchable, not a wildcard.
      fireEvent.change(box, { target: { value: "backend" } });
      await waitFor(() => {
        expect(screen.getAllByTestId("application-row")).toHaveLength(1);
      });
      expect(screen.getByTestId("application-row")).toHaveTextContent("Stripe");
    });
  });
});
