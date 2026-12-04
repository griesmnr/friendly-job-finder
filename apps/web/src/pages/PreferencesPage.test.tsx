import type { SearchPreferencesResponse } from "@friendly-job-finder/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(saved)));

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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));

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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));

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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));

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
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ ...EMPTY_PREFERENCES, titleInclude: ["Engineer"] })),
    );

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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));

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
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse({ ...EMPTY_PREFERENCES, dataSources: ["greenhouse"] })),
    );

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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(EMPTY_PREFERENCES)));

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
});
