import { afterEach, describe, expect, it, vi } from "vitest";

import { clearPrefsDraft, loadPrefsDraft, savePrefsDraft } from "@/lib/prefsDraft";

/**
 * A complete, valid draft -- every test below starts from a copy of this.
 * Every field here is deliberately set to a value DIFFERENT from that
 * field's default (see prefsDraft.ts's draftFieldDefaults()), so that the
 * plain round-trip test below ("round-trips a valid draft exactly") is
 * itself sufficient to catch a deleted per-field guard: if a field's guard
 * clause is removed, that field is silently skipped and ends up back at
 * its default, which would show up as a round-trip mismatch precisely
 * because this fixture never uses the default value for any field.
 */
function makeDraft() {
  return {
    titleInclude: ["Staff Engineer"],
    nearLocations: ["Seattle, WA"],
    remoteOk: true,
    expandNearbyCities: true,
    dataSources: ["greenhouse" as const],
    minAnnualSalaryUsd: 120_000,
    minAnnualSalaryDraft: "120,000",
    titlesTouched: true,
    titlesEmptiedByUser: true,
    newlyAddedTitles: [{ title: "Staff Engineer", fromResumeName: "Resume 2" }],
  };
}

const KEY_USER_1 = "friendly-job-finder:prefs-draft:user-1";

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
    window.localStorage.setItem(KEY_USER_1, "{not valid json at all");
    expect(() => loadPrefsDraft("user-1")).not.toThrow();
    expect(loadPrefsDraft("user-1")).toBeNull();
  });

  it("treats a non-object JSON value (a string, a number, a bare array, null) as no draft", () => {
    for (const value of ['"just a string"', "42", "[]", "null", "true"]) {
      window.localStorage.setItem(KEY_USER_1, value);
      expect(loadPrefsDraft("user-1")).toBeNull();
    }
  });

  describe("forward tolerance: a MISSING field restores with its default rather than discarding the draft (ticket db2bfa0)", () => {
    it("restores a draft literally serialised in the pre-titlesTouched shape (ticket bcbb1ee's predecessor shape), defaulting titlesTouched to false", () => {
      // Written as a literal JSON string of the OLD shape -- not derived
      // from the current PreferencesDraft type/makeDraft() -- so this
      // test actually exercises what a draft written by a previous
      // version of this module looks like, rather than tautologically
      // tracking whatever the type happens to be today.
      const oldShapeDraftJson =
        '{"titleInclude":["Staff Engineer"],"nearLocations":["Seattle, WA"],' +
        '"remoteOk":true,"expandNearbyCities":true,"dataSources":["greenhouse"],' +
        '"minAnnualSalaryUsd":120000,"minAnnualSalaryDraft":"120,000"}';
      window.localStorage.setItem(KEY_USER_1, oldShapeDraftJson);

      const restored = loadPrefsDraft("user-1");

      expect(restored).not.toBeNull();
      expect(restored?.titleInclude).toEqual(["Staff Engineer"]);
      expect(restored?.nearLocations).toEqual(["Seattle, WA"]);
      expect(restored?.remoteOk).toBe(true);
      expect(restored?.expandNearbyCities).toBe(true);
      expect(restored?.dataSources).toEqual(["greenhouse"]);
      expect(restored?.minAnnualSalaryUsd).toBe(120_000);
      expect(restored?.minAnnualSalaryDraft).toBe("120,000");
      // The field the old shape never had: defaulted, not left undefined
      // and not used to reject the draft.
      expect(restored?.titlesTouched).toBe(false);
      // titlesEmptiedByUser (ticket d1cf7b0) is ALSO missing from this
      // shape (it postdates titlesTouched itself). Its derivation
      // (titleInclude.length === 0 && titlesTouched) lands on `false`
      // here purely because titleInclude is non-empty -- see the
      // dedicated derivation tests below for the cases that actually
      // exercise titlesTouched's role in it.
      expect(restored?.titlesEmptiedByUser).toBe(false);
      expect(restored?.newlyAddedTitles).toEqual([]);
    });

    it("restores a draft literally serialised in the pre-newlyAddedTitles shape (ticket bcbb1ee's shape, before b5ab1b8 added this field), defaulting newlyAddedTitles to []", () => {
      // Same reasoning as the pre-titlesTouched fixture above: a literal
      // JSON string of the shape this module had immediately before this
      // ticket, not derived from today's PreferencesDraft/makeDraft().
      const preB5ab1b8DraftJson =
        '{"titleInclude":["Staff Engineer"],"nearLocations":["Seattle, WA"],' +
        '"remoteOk":true,"expandNearbyCities":true,"dataSources":["greenhouse"],' +
        '"minAnnualSalaryUsd":120000,"minAnnualSalaryDraft":"120,000",' +
        '"titlesTouched":true}';
      window.localStorage.setItem(KEY_USER_1, preB5ab1b8DraftJson);

      const restored = loadPrefsDraft("user-1");

      expect(restored).not.toBeNull();
      expect(restored?.titleInclude).toEqual(["Staff Engineer"]);
      expect(restored?.titlesTouched).toBe(true);
      // titlesEmptiedByUser (ticket d1cf7b0) is also missing from this
      // shape. Derived `false` here too, again because titleInclude is
      // non-empty -- see the dedicated derivation tests below.
      expect(restored?.titlesEmptiedByUser).toBe(false);
      // The field this shape never had: defaulted to "nothing is marked
      // newly added", not left undefined and not used to reject the draft
      // -- the whole point of the forward-tolerance policy this ticket
      // relies on (ticket db2bfa0).
      expect(restored?.newlyAddedTitles).toEqual([]);
    });

    describe("titlesEmptiedByUser (ticket d1cf7b0) restores DERIVED, not a constant, for a draft that predates the field", () => {
      it("derives true for an old-shape draft with an EMPTY titleInclude and titlesTouched: true -- the safe reading for a draft already in flight at deploy", () => {
        // A literal JSON string of the shape this module had immediately
        // before this ticket (titlesTouched and newlyAddedTitles exist,
        // titlesEmptiedByUser does not) -- not derived from today's
        // PreferencesDraft/makeDraft(), so this actually exercises what a
        // real pre-d1cf7b0 draft looks like. This is the ambiguous case
        // the module header comment and normalizePreferencesDraft's own
        // comment both call out: this shape cannot tell "committed a
        // chip then removed it on purpose" apart from "typed and deleted
        // a character, never committing one" -- both wrote exactly
        // titleInclude: [], titlesTouched: true under the old shape. The
        // derivation picks the SAFE reading (treat it as deliberate)
        // because the alternative -- a constant `false` -- would
        // resurrect every deliberately-emptied list already sitting in
        // a user's browser the moment this ships.
        const oldShapeDraftJson =
          '{"titleInclude":[],"nearLocations":["Seattle, WA"],' +
          '"remoteOk":true,"expandNearbyCities":true,"dataSources":["greenhouse"],' +
          '"minAnnualSalaryUsd":120000,"minAnnualSalaryDraft":"120,000",' +
          '"titlesTouched":true,"newlyAddedTitles":[]}';
        window.localStorage.setItem(KEY_USER_1, oldShapeDraftJson);

        const restored = loadPrefsDraft("user-1");

        expect(restored).not.toBeNull();
        expect(restored?.titleInclude).toEqual([]);
        expect(restored?.titlesTouched).toBe(true);
        expect(restored?.titlesEmptiedByUser).toBe(true);
      });

      it("derives false for an old-shape draft with an EMPTY titleInclude and titlesTouched: false -- a user who never reached titles at all", () => {
        const oldShapeDraftJson =
          '{"titleInclude":[],"nearLocations":["Seattle, WA"],' +
          '"remoteOk":true,"expandNearbyCities":true,"dataSources":["greenhouse"],' +
          '"minAnnualSalaryUsd":120000,"minAnnualSalaryDraft":"120,000",' +
          '"titlesTouched":false,"newlyAddedTitles":[]}';
        window.localStorage.setItem(KEY_USER_1, oldShapeDraftJson);

        const restored = loadPrefsDraft("user-1");

        expect(restored).not.toBeNull();
        expect(restored?.titleInclude).toEqual([]);
        expect(restored?.titlesTouched).toBe(false);
        // The OTHER wrong constant this derivation avoids: `true` here
        // would permanently suppress suggestions for every user who
        // never touched the title field at all, re-inflicting ticket
        // d1cf7b0's own bug via the default instead of via the
        // keystroke.
        expect(restored?.titlesEmptiedByUser).toBe(false);
      });

      it("a draft that DOES carry titlesEmptiedByUser keeps its own stored value, never overridden by the derivation", () => {
        // titleInclude is empty and titlesTouched is false -- which would
        // derive to `false` -- but the draft explicitly stored `true`
        // (how that could happen is this module's business, not this
        // test's; the point is that a PRESENT field's value always wins,
        // exactly like every other field this module round-trips).
        const currentShapeDraftJson =
          '{"titleInclude":[],"nearLocations":[],' +
          '"remoteOk":false,"expandNearbyCities":false,"dataSources":[],' +
          '"minAnnualSalaryUsd":null,"minAnnualSalaryDraft":"",' +
          '"titlesTouched":false,"titlesEmptiedByUser":true,"newlyAddedTitles":[]}';
        window.localStorage.setItem(KEY_USER_1, currentShapeDraftJson);

        const restored = loadPrefsDraft("user-1");

        expect(restored).not.toBeNull();
        expect(restored?.titlesEmptiedByUser).toBe(true);
      });
    });

    it("restores a draft missing EVERY field (an empty object) as the full set of defaults", () => {
      window.localStorage.setItem(KEY_USER_1, "{}");

      expect(loadPrefsDraft("user-1")).toEqual({
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
        minAnnualSalaryUsd: null,
        minAnnualSalaryDraft: "",
        titlesTouched: false,
        titlesEmptiedByUser: false,
        newlyAddedTitles: [],
      });
    });

    it("restores a draft missing only dataSources, defaulting it to an empty array, rather than discarding the whole draft", () => {
      const { dataSources: _dataSources, ...withoutDataSources } = makeDraft();
      window.localStorage.setItem(KEY_USER_1, JSON.stringify(withoutDataSources));

      const restored = loadPrefsDraft("user-1");

      expect(restored).not.toBeNull();
      expect(restored?.dataSources).toEqual([]);
      expect(restored?.titleInclude).toEqual(["Staff Engineer"]);
    });

    it("accepts a draft carrying unknown extra keys (a rollback, or a stale cached bundle from a NEWER shape), ignoring the unknown keys rather than rejecting the whole draft", () => {
      // Deliberately NOT derived from PreferencesDraft/makeDraft() -- this
      // is the other forward-compat direction from the old-shape fixture
      // above: a draft written by a FUTURE version of this module that
      // this version has never heard of.
      window.localStorage.setItem(
        KEY_USER_1,
        '{"titleInclude":["a"],"someFutureField":"x","version":7}',
      );

      const restored = loadPrefsDraft("user-1");

      expect(restored).not.toBeNull();
      expect(restored?.titleInclude).toEqual(["a"]);
      expect(restored).not.toHaveProperty("someFutureField");
      expect(restored).not.toHaveProperty("version");
    });
  });

  describe("still rejects the whole draft when a PRESENT field is the wrong type -- forward tolerance is about missing fields, not junk", () => {
    it("titleInclude present but not an array", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), titleInclude: "Staff Engineer" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("nearLocations present but not an array", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), nearLocations: "Seattle, WA" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("remoteOk present but not a boolean", () => {
      window.localStorage.setItem(KEY_USER_1, JSON.stringify({ ...makeDraft(), remoteOk: "yes" }));
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("expandNearbyCities present but not a boolean", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), expandNearbyCities: "yes" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("dataSources present but not an array", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), dataSources: "greenhouse" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("minAnnualSalaryDraft present but not a string", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), minAnnualSalaryDraft: 120_000 }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("titlesTouched present but not a boolean", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), titlesTouched: "true" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("titlesEmptiedByUser present but not a boolean", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), titlesEmptiedByUser: "true" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("newlyAddedTitles present but not an array", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), newlyAddedTitles: "Staff Engineer" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });

    it("minAnnualSalaryUsd accepts either null or a number, rejects anything else", () => {
      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), minAnnualSalaryUsd: null }),
      );
      expect(loadPrefsDraft("user-1")).not.toBeNull();

      window.localStorage.setItem(
        KEY_USER_1,
        JSON.stringify({ ...makeDraft(), minAnnualSalaryUsd: "120000" }),
      );
      expect(loadPrefsDraft("user-1")).toBeNull();
    });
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

  // Pins the F1 fix from this ticket's second review: draftFieldDefaults() is a
  // FACTORY, not a shared module-level constant. Under the constant form every
  // draft that omitted an array field received the SAME array instance, so one
  // user's mutation leaked into the next user's restored draft -- in the module
  // whose headline guarantee is that it never does that. Nothing else in the
  // suite catches a refactor back to the constant form: the reviewer restored
  // it and all 527 other tests stayed green, which is why this test exists.
  it("gives each restored draft its own arrays: mutating one user's restored draft never changes another's", () => {
    window.localStorage.setItem(KEY_USER_1, "{}");
    window.localStorage.setItem("friendly-job-finder:prefs-draft:user-2", "{}");

    const userOne = loadPrefsDraft("user-1");
    userOne?.nearLocations.push("Seattle, WA");

    expect(loadPrefsDraft("user-2")?.nearLocations).toEqual([]);
    expect(loadPrefsDraft("user-1")?.nearLocations).toEqual([]);
  });
});
