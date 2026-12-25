import { describe, expect, it } from "vitest";
import { createConfiguredSources } from "../src/search/sources.js";

// --------------------------------------------------------------------------
// createConfiguredSources (ticket 395fabc): a pure function over an env
// object, no database and no network -- same testing discipline as each
// adapter's own createXSourceFromEnv "lazy-fail contract" tests (e.g.
// apps/api/test/sources/... and usajobs.ts's own suite).
// --------------------------------------------------------------------------

describe("createConfiguredSources", () => {
  // himalayas (ticket 865a655) needs no env var at all -- see
  // src/sources/himalayas.ts's createHimalayasSourceFromEnv and
  // src/search/sources.ts's own registration comment for why it is
  // therefore present REGARDLESS of what env is passed, unlike the other
  // 8 sources below. Every expectation in this file that used to assert
  // "{}" or an exact sorted key list now includes it.

  it("returns a registry containing ONLY himalayas when no other job-source env vars are set", () => {
    const sources = createConfiguredSources({});
    expect(Object.keys(sources)).toEqual(["himalayas"]);
    expect(sources.himalayas?.dataSource).toBe("himalayas");
  });

  it("includes exactly the sources whose env vars are set, plus himalayas, and no others", () => {
    const sources = createConfiguredSources({
      GREENHOUSE_BOARD_TOKENS: "stripe,airbnb",
      LEVER_COMPANIES: "netflix",
      // USAJOBS needs BOTH vars -- leave USER_AGENT unset so it stays absent.
      USAJOBS_API_KEY: "key-only",
    });

    expect(Object.keys(sources).sort()).toEqual(["greenhouse", "himalayas", "lever"]);
    expect(sources.greenhouse?.dataSource).toBe("greenhouse");
    expect(sources.lever?.dataSource).toBe("lever");
  });

  it("configures a source only when ALL of its required env vars are present (USAJOBS needs both)", () => {
    const sources = createConfiguredSources({
      USAJOBS_API_KEY: "key",
      USAJOBS_USER_AGENT: "me@example.com",
    });

    expect(sources.usajobs?.dataSource).toBe("usajobs");
  });

  it("configures every source when every env var is set", () => {
    const sources = createConfiguredSources({
      GREENHOUSE_BOARD_TOKENS: "stripe",
      LEVER_COMPANIES: "netflix",
      ASHBY_BOARD_NAMES: "notion",
      SMARTRECRUITERS_COMPANIES: "BoschGroup",
      RIPPLING_COMPANIES: "acme",
      RECRUITEE_COMPANIES: "bunq",
      WORKABLE_COMPANIES: "figma",
      USAJOBS_API_KEY: "key",
      USAJOBS_USER_AGENT: "me@example.com",
    });

    expect(Object.keys(sources).sort()).toEqual([
      "ashby",
      "greenhouse",
      "himalayas",
      "lever",
      "recruitee",
      "rippling",
      "smartrecruiters",
      "usajobs",
      "workable",
    ]);
  });

  it("never throws, whatever the env contains -- a misconfigured source is just absent", () => {
    expect(() =>
      createConfiguredSources({
        GREENHOUSE_BOARD_TOKENS: "",
        LEVER_COMPANIES: "   ",
        USAJOBS_API_KEY: "only-one-of-two",
      }),
    ).not.toThrow();
  });

  describe("himalayas (ticket 865a655)", () => {
    it("is present with completely empty env", () => {
      expect(createConfiguredSources({}).himalayas?.dataSource).toBe("himalayas");
    });

    it("is present whether or not HIMALAYAS_API_KEY is set -- it is optional, not a gate", () => {
      expect(createConfiguredSources({}).himalayas).toBeDefined();
      expect(
        createConfiguredSources({ HIMALAYAS_API_KEY: "hml_test" }).himalayas,
      ).toBeDefined();
      expect(createConfiguredSources({ HIMALAYAS_API_KEY: "" }).himalayas).toBeDefined();
    });
  });
});
