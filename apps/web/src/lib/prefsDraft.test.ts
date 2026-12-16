import { afterEach, describe, expect, it, vi } from "vitest";

import { clearPrefsDraft, loadPrefsDraft, savePrefsDraft } from "@/lib/prefsDraft";

/** A complete, valid draft -- every test below starts from a copy of this. */
function makeDraft() {
  return {
    titleInclude: ["Staff Engineer"],
    nearLocations: ["Seattle, WA"],
    remoteOk: true,
    expandNearbyCities: false,
    dataSources: ["greenhouse" as const],
    minAnnualSalaryUsd: 120_000,
    minAnnualSalaryDraft: "120,000",
    titlesTouched: true,
  };
}

describe("prefsDraft", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("round-trips a valid draft exactly, keyed per user id", () => {
    savePrefsDraft("user-1", makeDraft());
    expect(loadPrefsDraft("user-1")).toEqual(makeDraft());
    // A different user id never sees it (the privacy requirement this
    // module exists for, exercised end to end in PreferencesPage.test.tsx
    // -- this just pins the underlying key scoping that makes it possible).
    expect(loadPrefsDraft("user-2")).toBeNull();
  });

  it("treats corrupt (non-JSON) localStorage content as no draft, not a thrown error", () => {
    window.localStorage.setItem("friendly-job-finder:prefs-draft:user-1", "{not valid json at all");
    expect(() => loadPrefsDraft("user-1")).not.toThrow();
    expect(loadPrefsDraft("user-1")).toBeNull();
  });

  it("treats a non-object JSON value (a string, a number, an array, null) as no draft", () => {
    for (const value of ['"just a string"', "42", "[]", "null", "true"]) {
      window.localStorage.setItem("friendly-job-finder:prefs-draft:user-1", value);
      expect(loadPrefsDraft("user-1")).toBeNull();
    }
  });

  it("rejects a draft missing a required field (dataSources), rather than silently restoring a partial one", () => {
    const { dataSources, ...withoutDataSources } = makeDraft();
    window.localStorage.setItem(
      "friendly-job-finder:prefs-draft:user-1",
      JSON.stringify(withoutDataSources),
    );
    expect(loadPrefsDraft("user-1")).toBeNull();
  });

  it("rejects a draft missing titlesTouched (bcbb1ee review fix) -- an old-shape draft from before this field existed must not be partially restored", () => {
    const { titlesTouched, ...withoutTitlesTouched } = makeDraft();
    window.localStorage.setItem(
      "friendly-job-finder:prefs-draft:user-1",
      JSON.stringify(withoutTitlesTouched),
    );
    expect(loadPrefsDraft("user-1")).toBeNull();
  });

  it("rejects a draft whose titlesTouched is the wrong type", () => {
    window.localStorage.setItem(
      "friendly-job-finder:prefs-draft:user-1",
      JSON.stringify({ ...makeDraft(), titlesTouched: "true" }),
    );
    expect(loadPrefsDraft("user-1")).toBeNull();
  });

  it("rejects a draft whose array fields are not arrays, and whose boolean fields are not booleans", () => {
    expect(
      (() => {
        window.localStorage.setItem(
          "friendly-job-finder:prefs-draft:user-1",
          JSON.stringify({ ...makeDraft(), titleInclude: "Staff Engineer" }),
        );
        return loadPrefsDraft("user-1");
      })(),
    ).toBeNull();

    expect(
      (() => {
        window.localStorage.setItem(
          "friendly-job-finder:prefs-draft:user-1",
          JSON.stringify({ ...makeDraft(), remoteOk: "yes" }),
        );
        return loadPrefsDraft("user-1");
      })(),
    ).toBeNull();
  });

  it("accepts minAnnualSalaryUsd as either null or a number, rejects anything else", () => {
    window.localStorage.setItem(
      "friendly-job-finder:prefs-draft:user-1",
      JSON.stringify({ ...makeDraft(), minAnnualSalaryUsd: null }),
    );
    expect(loadPrefsDraft("user-1")).not.toBeNull();

    window.localStorage.setItem(
      "friendly-job-finder:prefs-draft:user-1",
      JSON.stringify({ ...makeDraft(), minAnnualSalaryUsd: "120000" }),
    );
    expect(loadPrefsDraft("user-1")).toBeNull();
  });

  it("never writes or reads an unscoped key for an empty-string user id -- draftKey's own guard, not just a caller's", () => {
    savePrefsDraft("", makeDraft());
    // No key at all was written, not even the bare prefix.
    expect(Object.keys(window.localStorage)).toHaveLength(0);
    expect(loadPrefsDraft("")).toBeNull();

    // clearPrefsDraft("") must not throw, and must not touch a real
    // user's draft that happens to already exist.
    savePrefsDraft("user-1", makeDraft());
    clearPrefsDraft("");
    expect(loadPrefsDraft("user-1")).not.toBeNull();
  });

  it("clearPrefsDraft removes exactly the given user's draft and leaves others untouched", () => {
    savePrefsDraft("user-1", makeDraft());
    savePrefsDraft("user-2", makeDraft());

    clearPrefsDraft("user-1");

    expect(loadPrefsDraft("user-1")).toBeNull();
    expect(loadPrefsDraft("user-2")).not.toBeNull();
  });

  it("treats every localStorage failure (getItem, setItem, removeItem all throwing) as a no-op/no-draft, never throwing back at the caller", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });

    expect(() => savePrefsDraft("user-1", makeDraft())).not.toThrow();
    expect(() => loadPrefsDraft("user-1")).not.toThrow();
    expect(loadPrefsDraft("user-1")).toBeNull();
    expect(() => clearPrefsDraft("user-1")).not.toThrow();

    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
    removeItemSpy.mockRestore();
  });
});
