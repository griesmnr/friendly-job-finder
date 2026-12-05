import type { SearchPreferencesResponse } from "@friendly-job-finder/shared";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PreferencesPage from "./PreferencesPage.tsx";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const EMPTY_PREFERENCES: SearchPreferencesResponse = {
  titleInclude: [],
  nearLocations: [],
  remoteOk: false,
  dataSources: [],
};

const SUGGESTIONS_URL = "/api/preferences/suggested-titles";

/**
 * Stubs fetch for the page's two on-mount requests, routed by URL:
 * GET /preferences answers `preferences`, and GET
 * /preferences/suggested-titles answers `suggestions` -- a title list
 * (wrapped as the real response shape), a ready-made Response, or a
 * Promise for one (to hold the suggestion fetch open). A fresh Response
 * is built per call, since a body can only be read once.
 */
function stubApi(
  options: {
    preferences?: SearchPreferencesResponse;
    suggestions?: string[] | Response | Promise<Response>;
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
    return Promise.resolve(jsonResponse(preferences));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("PreferencesPage", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/preferences");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.pushState({}, "", "/");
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

  it("loads and renders a user's previously saved preferences", async () => {
    const saved: SearchPreferencesResponse = {
      titleInclude: ["Staff Engineer"],
      nearLocations: ["Seattle, WA"],
      remoteOk: true,
      dataSources: ["greenhouse", "lever"],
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

  it("starts from all-empty defaults for a user who has never saved any", async () => {
    stubApi();

    render(<PreferencesPage />);

    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("title-chip")).not.toBeInTheDocument();
    expect(screen.getByTestId("remote-ok-checkbox")).not.toBeChecked();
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
          dataSources: [],
        }),
      ),
    );

    fireEvent.click(screen.getByTestId("save-preferences-button"));

    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-status")).toHaveTextContent("Saved.");
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/preferences");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      titleInclude: ["Staff Engineer"],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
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
      dataSources: ["usajobs"],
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
      expect(screen.getByTestId("save-preferences-status")).toHaveTextContent("Saved.");
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).dataSources).toEqual([]);
  });

  it("shows an error message instead of crashing when save fails", async () => {
    stubApi();

    render(<PreferencesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-button")).toBeInTheDocument();
    });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));
    fireEvent.click(screen.getByTestId("save-preferences-button"));

    await waitFor(() => {
      expect(screen.getByTestId("save-preferences-status")).toHaveTextContent(
        /something went wrong/i,
      );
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
        expect(screen.getByTestId("save-preferences-status")).toHaveTextContent("Saved.");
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

    it("renders the whole form immediately while suggestions are still loading, with the loading state only in the title field", async () => {
      // Never resolves during this test.
      stubApi({ suggestions: new Promise<Response>(() => {}) });

      await renderReady();

      expect(screen.getByTestId("city-chip-input")).toBeInTheDocument();
      expect(screen.getByTestId("remote-ok-checkbox")).toBeInTheDocument();
      expect(screen.getByTestId("data-source-checkbox-greenhouse")).toBeInTheDocument();
      expect(screen.getByTestId("title-chip-input")).toBeInTheDocument();
      expect(screen.getByTestId("save-preferences-button")).toBeEnabled();

      const loading = screen.getByTestId("title-suggestions-loading");
      expect(screen.getByTestId("title-card")).toContainElement(loading);
      expect(screen.queryByText("Loading your preferences...")).not.toBeInTheDocument();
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

    it("pre-fills correctly when suggestions arrive BEFORE the preferences load", async () => {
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
          return preferencesPromise;
        }),
      );

      render(<PreferencesPage />);
      await waitFor(() => expect(suggestionsFetched).toHaveBeenCalled());
      await act(async () => {
        resolvePreferences(jsonResponse(EMPTY_PREFERENCES));
        await preferencesPromise;
      });

      await waitFor(() => {
        expect(chipTexts()).toEqual(["Backend Engineer"]);
      });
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

    it("renders the job titles field at the bottom of the form, after every other field and just before Save", async () => {
      stubApi();
      await renderReady();

      const titleCard = screen.getByTestId("title-card");
      const follows = (earlier: HTMLElement, later: HTMLElement) =>
        Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

      expect(follows(screen.getByTestId("city-chip-input"), titleCard)).toBe(true);
      expect(follows(screen.getByTestId("remote-ok-checkbox"), titleCard)).toBe(true);
      expect(follows(screen.getByTestId("data-source-checkbox-usajobs"), titleCard)).toBe(true);
      expect(follows(titleCard, screen.getByTestId("save-preferences-button"))).toBe(true);
      // Nothing else between the title card and the save row.
      expect(titleCard.nextElementSibling).toContainElement(
        screen.getByTestId("save-preferences-button"),
      );
    });
  });
});
