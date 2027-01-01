import {
  type ApplicationPreferences,
  MAX_ANNUAL_SALARY_USD,
  MAX_TRAVEL_PERCENT,
  MAX_YEARS_OF_EXPERIENCE,
} from "@friendly-job-finder/shared";
import { describe, expect, it } from "vitest";
import {
  type ApplicationPreferencesForm,
  NO_DISCLOSURES,
  disclosuresEqual,
  fromForm,
  hasAnyDisclosure,
  isSafeHttpUrl,
  newSkillRow,
  normalizeText,
  toForm,
} from "./applicationPreferencesForm.ts";

const FULL: ApplicationPreferences = {
  firstName: "Nicole",
  middleName: "M",
  lastName: "Example",
  email: "nicole@example.com",
  phone: "555-0100",
  city: "Portland, OR",
  linkedinUrl: "https://www.linkedin.com/in/example",
  githubUrl: "https://github.com/example",
  authorizedToWorkInUs: true,
  requiresSponsorship: false,
  usCitizen: true,
  canStartImmediately: true,
  currentLocation: "Portland, OR",
  willingToRelocate: false,
  officeDaysOk: true,
  maxTravelPercent: 40,
  salaryAsk: "fixed_amount",
  fixedSalaryAskUsd: 140000,
  minAnnualSalaryUsd: 100000,
  optInNewsletters: false,
  optInJobAlerts: true,
  optInSms: false,
  optInWhatsapp: true,
  hasOutsideBusiness: false,
  hasNonCompete: false,
  hasGovernmentTiesOrConflicts: false,
  backgroundCheckConsent: true,
  yearsOfExperience: 12,
  skillRatings: { Python: 7, TypeScript: 8 },
  aiToolsUsed: ["Claude", "Copilot"],
  howDidYouHearAboutUs: "LinkedIn",
  resumeUploadConsent: true,
  resumeChoiceConsent: true,
  submissionMode: "submit_on_behalf",
};

const EMPTY: ApplicationPreferences = {
  firstName: null,
  middleName: null,
  lastName: null,
  email: null,
  phone: null,
  city: null,
  linkedinUrl: null,
  githubUrl: null,
  authorizedToWorkInUs: null,
  requiresSponsorship: null,
  usCitizen: null,
  canStartImmediately: null,
  currentLocation: null,
  willingToRelocate: null,
  officeDaysOk: null,
  maxTravelPercent: null,
  salaryAsk: null,
  fixedSalaryAskUsd: null,
  minAnnualSalaryUsd: null,
  optInNewsletters: false,
  optInJobAlerts: false,
  optInSms: false,
  optInWhatsapp: false,
  hasOutsideBusiness: null,
  hasNonCompete: null,
  hasGovernmentTiesOrConflicts: null,
  backgroundCheckConsent: false,
  yearsOfExperience: null,
  skillRatings: {},
  aiToolsUsed: [],
  howDidYouHearAboutUs: null,
  resumeUploadConsent: false,
  resumeChoiceConsent: false,
  submissionMode: "prep_only",
};

function withForm(patch: Partial<ApplicationPreferencesForm>): ApplicationPreferencesForm {
  return { ...toForm(EMPTY), ...patch };
}

describe("toForm / fromForm round trip", () => {
  it("returns every field unchanged for fully-answered preferences", () => {
    expect(fromForm(toForm(FULL))).toEqual({ ok: true, value: FULL });
  });

  it("keeps null (not answered) as null, not false or empty string, for empty preferences", () => {
    const form = toForm(EMPTY);
    expect(form.firstName).toBe("");
    expect(form.maxTravelPercent).toBe("");
    expect(form.authorizedToWorkInUs).toBeNull();
    expect(fromForm(form)).toEqual({ ok: true, value: EMPTY });
  });

  it("produces exactly the ApplicationPreferences keys (the PUT rejects unknown keys)", () => {
    const result = fromForm(toForm(FULL));
    if (!result.ok) throw new Error("expected ok");
    expect(Object.keys(result.value).sort()).toEqual(Object.keys(FULL).sort());
  });

  it("lists skills alphabetically", () => {
    const form = toForm({ ...FULL, skillRatings: { Zig: 1, Ada: 2 } });
    expect(form.skills.map((row) => row.name)).toEqual(["Ada", "Zig"]);
  });
});

describe("fromForm normalising and validation", () => {
  it("trims text and turns whitespace-only text into null", () => {
    const result = fromForm(withForm({ firstName: "  Nicole ", city: "   " }));
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.firstName).toBe("Nicole");
    expect(result.value.city).toBeNull();
  });

  it("turns newlines, tabs and other control characters into single spaces (the API 400s any of them)", () => {
    const result = fromForm(
      withForm({
        howDidYouHearAboutUs: "A friend\ntold me\r\n\r\n  about it\n",
        city: "Portland,\tOR",
        firstName: "\tNicole\u0007",
        aiToolsUsed: ["Claude\tCode", "\n"],
        skills: [newSkillRow("Type\nScript", "8")],
      }),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.howDidYouHearAboutUs).toBe("A friend told me about it");
    expect(result.value.city).toBe("Portland, OR");
    expect(result.value.firstName).toBe("Nicole");
    expect(result.value.aiToolsUsed).toEqual(["Claude Code"]);
    expect(result.value.skillRatings).toEqual({ "Type Script": 8 });
    // Nothing the API's CONTROL_CHARACTER_PATTERN would reject survives.
    // (JSON escapes most control characters as \n, \t, \u00XX; DEL is left raw.)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the API's own pattern.
    expect(JSON.stringify(result.value)).not.toMatch(/[\u0000-\u001f\u007f]|\\[nrtbf]|\\u00[01]/);
  });

  it("normalizeText collapses control-character runs and surrounding whitespace, and trims", () => {
    expect(normalizeText("a \n\t b")).toBe("a b");
    expect(normalizeText("a\u007fb")).toBe("a b");
    expect(normalizeText("\n\n")).toBe("");
    expect(normalizeText("  plain  text ")).toBe("plain  text");
  });

  it("accepts '$100,000' and '40%' as whole numbers", () => {
    const result = fromForm(withForm({ minAnnualSalaryUsd: "$100,000", maxTravelPercent: "40%" }));
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.minAnnualSalaryUsd).toBe(100000);
    expect(result.value.maxTravelPercent).toBe(40);
  });

  it.each([
    ["maxTravelPercent", "101"],
    ["maxTravelPercent", "12.5"],
    ["yearsOfExperience", "81"],
    ["yearsOfExperience", "ten"],
    ["minAnnualSalaryUsd", "-5"],
    // Ticket 5284798: this file hardcoded its own two copies of
    // MAX_ANNUAL_SALARY_USD (now imported from packages/shared) and had no
    // test at all asserting the boundary -- added alongside the fix.
    ["minAnnualSalaryUsd", String(MAX_ANNUAL_SALARY_USD + 1)],
    ["fixedSalaryAskUsd", String(MAX_ANNUAL_SALARY_USD + 1)],
  ] as const)("rejects %s = %s, naming the field", (field, raw) => {
    const result = fromForm(withForm({ [field]: raw }));
    expect(result).toMatchObject({ ok: false, field });
  });

  it("accepts exactly MAX_ANNUAL_SALARY_USD for minAnnualSalaryUsd and fixedSalaryAskUsd -- the cap is inclusive", () => {
    const result = fromForm(
      withForm({
        salaryAsk: "fixed_amount",
        minAnnualSalaryUsd: String(MAX_ANNUAL_SALARY_USD),
        fixedSalaryAskUsd: String(MAX_ANNUAL_SALARY_USD),
      }),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.minAnnualSalaryUsd).toBe(MAX_ANNUAL_SALARY_USD);
    expect(result.value.fixedSalaryAskUsd).toBe(MAX_ANNUAL_SALARY_USD);
  });

  // Ticket 115414f: finishing 5284798's set (MAX_YEARS_OF_EXPERIENCE and
  // MAX_TRAVEL_PERCENT, now also in packages/shared). The it.each table
  // above already asserted one-over-the-cap rejected for both fields (101,
  // 81) but neither boundary's exactly-at-the-cap ACCEPTED case was ever
  // asserted here -- the same gap 5284798 fixed for salary.
  it("accepts exactly MAX_TRAVEL_PERCENT and MAX_YEARS_OF_EXPERIENCE -- the cap is inclusive", () => {
    const result = fromForm(
      withForm({
        maxTravelPercent: String(MAX_TRAVEL_PERCENT),
        yearsOfExperience: String(MAX_YEARS_OF_EXPERIENCE),
      }),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.maxTravelPercent).toBe(MAX_TRAVEL_PERCENT);
    expect(result.value.yearsOfExperience).toBe(MAX_YEARS_OF_EXPERIENCE);
  });

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,hi",
    "linkedin.com/in/example",
    "ftp://example.com",
  ])("rejects a non-http(s) LinkedIn/GitHub URL: %s", (url) => {
    expect(fromForm(withForm({ linkedinUrl: url }))).toMatchObject({
      ok: false,
      field: "linkedinUrl",
    });
    expect(fromForm(withForm({ githubUrl: url }))).toMatchObject({
      ok: false,
      field: "githubUrl",
    });
  });

  it("builds the skill map from rows, ignoring an untouched blank row", () => {
    const result = fromForm(
      withForm({ skills: [newSkillRow(" Python ", "7"), newSkillRow("", "")] }),
    );
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.skillRatings).toEqual({ Python: 7 });
  });

  it("rejects a skill named __proto__ with a clear message (the API's JSON parser 400s it unnamed)", () => {
    expect(fromForm(withForm({ skills: [newSkillRow(" __proto__ ", "3")] }))).toMatchObject({
      ok: false,
      field: "skillRatings",
      message: expect.stringContaining("__proto__"),
    });
  });

  it.each([
    ["a named skill without a rating", [newSkillRow("Python", "")]],
    ["a rating without a name", [newSkillRow("  ", "5")]],
    ["the same skill twice", [newSkillRow("Python", "7"), newSkillRow("Python ", "3")]],
  ])("rejects %s", (_label, skills) => {
    expect(fromForm(withForm({ skills }))).toMatchObject({ ok: false, field: "skillRatings" });
  });
});

describe("salaryAsk / fixedSalaryAskUsd (ticket a2830b9)", () => {
  it("rejects 'fixed_amount' with no amount, naming fixedSalaryAskUsd", () => {
    const result = fromForm(withForm({ salaryAsk: "fixed_amount", fixedSalaryAskUsd: "" }));
    expect(result).toMatchObject({ ok: false, field: "fixedSalaryAskUsd" });
  });

  it("accepts 'fixed_amount' with an amount", () => {
    const result = fromForm(withForm({ salaryAsk: "fixed_amount", fixedSalaryAskUsd: "140000" }));
    expect(result).toMatchObject({
      ok: true,
      value: { salaryAsk: "fixed_amount", fixedSalaryAskUsd: 140000 },
    });
  });

  it.each(["range_bottom", "range_midpoint", "range_top"] as const)(
    "ignores a stray fixedSalaryAskUsd when salaryAsk is %s, rather than sending it",
    (salaryAsk) => {
      const result = fromForm(withForm({ salaryAsk, fixedSalaryAskUsd: "140000" }));
      expect(result).toMatchObject({ ok: true, value: { salaryAsk, fixedSalaryAskUsd: null } });
    },
  );

  it("ignores a stray fixedSalaryAskUsd when salaryAsk is null", () => {
    const result = fromForm(withForm({ salaryAsk: null, fixedSalaryAskUsd: "140000" }));
    expect(result).toMatchObject({ ok: true, value: { salaryAsk: null, fixedSalaryAskUsd: null } });
  });
});

/** The original implementation, kept only as the behavioural oracle for the tests below. */
const LEGACY_NORMALIZE = (value: string): string => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the original pattern, as the oracle.
  const legacyPattern = /\s*[\u0000-\u001f\u007f]+\s*/g;
  return value.replace(legacyPattern, " ").trim();
};

describe("normalizeText performance (ec5d28d)", () => {
  it.each([
    ["100,000 consecutive spaces", " ".repeat(100_000), ""],
    ["100,000 spaces then a newline", `${" ".repeat(100_000)}\n`, ""],
    [
      "text, 100,000 spaces, then a control character",
      `a${" ".repeat(100_000)}b\u0001`,
      `a${" ".repeat(100_000)}b`,
    ],
  ])("normalizes %s well under 100ms", (_label, input, expected) => {
    const start = performance.now();
    const result = normalizeText(input);
    const elapsed = performance.now() - start;
    expect(result).toBe(expected);
    expect(elapsed).toBeLessThan(100);
  });
});

describe("normalizeText matches the original regex exactly", () => {
  it.each([
    "a \n\t b",
    "plain  text",
    "\n\n",
    "    x   y\u0001 \u0002 z\u007f  ",
    "\u0001\u0002 \u0003",
    "a\n   \u0001b",
    "a\u0001 \u0002b",
    "",
    "   ",
  ])("on %j", (input) => {
    expect(normalizeText(input)).toBe(LEGACY_NORMALIZE(input));
  });

  it("agrees on 3,000 seeded random strings built from tricky characters", () => {
    const alphabet = ["a", " ", "\t", "\n", "\r", "\u000b", "\u0001", "\u007f", " ", " ", "﻿", "b"];
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let run = 0; run < 3000; run += 1) {
      const length = next() % 25;
      let input = "";
      for (let index = 0; index < length; index += 1) {
        input += alphabet[next() % alphabet.length];
      }
      expect(normalizeText(input), JSON.stringify(input)).toBe(LEGACY_NORMALIZE(input));
    }
  });
});

describe("isSafeHttpUrl", () => {
  it.each(["https://github.com/x", "http://example.com", "  https://example.com  "])(
    "accepts %s",
    (url) => {
      expect(isSafeHttpUrl(url)).toBe(true);
    },
  );

  it.each(["javascript:alert(1)", " javascript:alert(1)", "data:,x", "vbscript:x", "", "foo"])(
    "rejects %s",
    (url) => {
      expect(isSafeHttpUrl(url)).toBe(false);
    },
  );
});

describe("disclosure helpers", () => {
  it("compares all five fields and detects any answer", () => {
    expect(disclosuresEqual(NO_DISCLOSURES, { ...NO_DISCLOSURES })).toBe(true);
    expect(disclosuresEqual(NO_DISCLOSURES, { ...NO_DISCLOSURES, pronouns: "she_her" })).toBe(
      false,
    );
    expect(hasAnyDisclosure(NO_DISCLOSURES)).toBe(false);
    expect(hasAnyDisclosure({ ...NO_DISCLOSURES, race: "decline_to_answer" })).toBe(true);
  });
});
