import { describe, expect, it } from "vitest";
import { createConfiguredSources } from "../src/search/sources.js";

// --------------------------------------------------------------------------
// createConfiguredSources (ticket 395fabc): a pure function over an env
// object, no database and no network -- same testing discipline as each
// adapter's own createXSourceFromEnv "lazy-fail contract" tests (e.g.
// apps/api/test/sources/... and usajobs.ts's own suite).
// --------------------------------------------------------------------------

describe("createConfiguredSources", () => {
  it("returns an empty registry when no job-source env vars are set", () => {
    expect(createConfiguredSources({})).toEqual({});
  });

  it("includes exactly the sources whose env vars are set, and no others", () => {
    const sources = createConfiguredSources({
      GREENHOUSE_BOARD_TOKENS: "stripe,airbnb",
      LEVER_COMPANIES: "netflix",
      // USAJOBS needs BOTH vars -- leave USER_AGENT unset so it stays absent.
      USAJOBS_API_KEY: "key-only",
    });

    expect(Object.keys(sources).sort()).toEqual(["greenhouse", "lever"]);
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
});
