import {
  APPLYBOT_BOOLEAN_ANSWER_YES,
  APPLYBOT_COMPOSITE_PREFERENCE_KEYS,
  APPLYBOT_PREFERENCE_KEYS,
  APPLYBOT_STORED_PREFERENCE_KEYS,
  APPLYBOT_UNFILLABLE_PREFERENCE_KEYS,
  type ApplicationPreferences,
  type ApplyBotFillEntry,
  type ApplyBotFillPlan,
  type ApplyBotPlanEntry,
  type ApplyBotPreferenceKey,
  type VoluntaryDisclosures,
} from "@friendly-job-finder/shared";
import { describe, expect, it } from "vitest";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import type { FieldMapperOutcome, FieldMapping } from "../src/applybot/fields/mapper.js";
import {
  SINGLE_READING_FORBIDDEN_KEYS,
  buildFillPlan,
  validateSemanticMappings,
} from "../src/applybot/fields/plan.js";
import { classifyQuestionReuse } from "../src/applybot/fields/reuse.js";
import { claimStructural, claimStructuralAll } from "../src/applybot/fields/structural.js";
import type {
  FieldInventory,
  InventoryControl,
  PostedSalaryRange,
  PriorQuestionAnswer,
  SavedQuestionAnswer,
  StructuralClaim,
} from "../src/applybot/fields/types.js";
import {
  MAX_NON_ESSAY_TEXT_MAXLENGTH,
  isOwnWordsControl,
} from "../src/applybot/fields/vocabulary.js";

// --------------------------------------------------------------------------
// ApplyBot's fill plan (ticket 1a7b0e8, child 2 of
// docs/applybot-form-filling.md).
//
// HAND-WRITTEN INVENTORIES, ON PURPOSE. The design (§11.1) says this
// ticket ships its own inventory JSON rather than using child #1's
// committed form fixtures, so the two do not collide in
// test/fixtures/ and neither waits on the other. The controls below are
// written from §2.1's measured descriptions of the Greenhouse, Lever and
// Ashby forms -- same shapes, same labels where the design quotes them
// verbatim -- but they are literals in this file, not captured pages.
//
// NO ANTHROPIC CALL IS POSSIBLE FROM THIS FILE. There is no client here at
// all: layer 4 arrives as a `FieldMapperOutcome` value that each test
// writes by hand. test/applybot-field-mapper.test.ts covers the call site
// itself, also with no network.
//
// WHAT "A TEST THAT FAILS IF THE RULE IS REMOVED" MEANS HERE. Every
// never-answer assertion below checks two things: the entry's action and
// reason, AND that no fill entry anywhere in the plan carries the value
// the removed rule would have leaked. The second half is what makes the
// assertion falsifiable -- an action check alone still passes if a rule
// changes `ask` to `ask` for a different reason. See the mutation list in
// this ticket's report.
// --------------------------------------------------------------------------

/** Not a copy of the app's cap (ticket 5284798 still owns consolidating
 * that): a deliberately different number, so a test that passes proves the
 * bound is read from this parameter and not from a constant. */
const TEST_MAX_ANNUAL_SALARY_USD = 5_000_000;

/**
 * The employer every plan in this file is built against unless a test says
 * otherwise (ticket 6aff263). Invented, and deliberately a name no question
 * text in this file contains, so that layer 1 of `classifyQuestionReuse`
 * has something real to look for and finds it only where a test means it
 * to.
 */
const INVENTED_EMPLOYER = "Thornquist Robotics";

function ctrl(
  partial: Partial<InventoryControl> & Pick<InventoryControl, "controlId">,
): InventoryControl {
  return {
    kind: "text",
    required: false,
    visibleLabel: "",
    ...partial,
  };
}

const YES_NO = [
  { value: "yes", label: "Yes" },
  { value: "no", label: "No" },
];

interface PlanOptions {
  preferences?: Partial<ApplicationPreferences>;
  disclosures?: VoluntaryDisclosures | null;
  postedSalaryRange?: PostedSalaryRange | null;
  resume?: { fileName: string; contentType: string } | null;
  /** Replaces the whole layer-4 outcome. */
  semantic?: FieldMapperOutcome | null;
  /** Layer-4 mappings for controls layer 3 does not claim, by controlId. */
  extraMappings?: Record<string, Omit<FieldMapping, "controlId">>;
  /** Overrides layer 4's mapping for a control layer 3 DID claim. */
  overrideMappings?: Record<string, Omit<FieldMapping, "controlId">>;
  /**
   * Replaces layer 3's claims entirely. Used only where a test needs a
   * control the generic vocabulary does NOT claim to nonetheless have two
   * agreeing readings -- which is how the SINGLE_READING_FORBIDDEN_KEYS
   * table below proves each of its fixtures is fill-capable, so that an
   * ask there is the guard firing and not just a missing answer.
   */
  forceClaims?: StructuralClaim[];
  /**
   * Ticket 551ddf0: answers the user has already typed for this job, oldest
   * first. Defaults to `[]` -- a job's FIRST plan, which is what every test
   * written before that ticket is describing.
   */
  priorAnswers?: PriorQuestionAnswer[];
  /**
   * Ticket 6aff263: answers the user asked to keep for FUTURE applications.
   * Defaults to `[]` -- a user who has never ticked the box, which is what
   * every test written before that ticket is describing.
   */
  savedAnswers?: SavedQuestionAnswer[];
  /**
   * Ticket 6aff263: the company whose form this is. Defaults to an invented
   * employer rather than `null`, so that a test supplying `savedAnswers`
   * exercises the real reuse path instead of the unknown-employer refusal;
   * the refusal has its own tests, which pass `null` explicitly.
   */
  employerName?: string | null;
}

const prefs = (overrides: Partial<ApplicationPreferences> = {}): ApplicationPreferences => ({
  ...DEFAULT_APPLICATION_PREFERENCES,
  ...overrides,
});

/**
 * Builds a plan whose layer 4 AGREES with layer 3 by default, so a test
 * that cares about §4.1's table is not also re-testing the agreement rule.
 * The agreement rule has its own describe block.
 */
function planFor(controls: InventoryControl[], options: PlanOptions = {}): ApplyBotFillPlan {
  const inventory: FieldInventory = { controls };
  const structuralClaims = options.forceClaims ?? claimStructuralAll(controls);
  const claimed = new Map(structuralClaims.map((claim) => [claim.controlId, claim]));

  const semantic: FieldMapperOutcome | null =
    options.semantic !== undefined
      ? options.semantic
      : {
          status: "mapped",
          mappings: controls.map((control): FieldMapping => {
            const override = options.overrideMappings?.[control.controlId];
            if (override !== undefined) return { controlId: control.controlId, ...override };
            const extra = options.extraMappings?.[control.controlId];
            if (extra !== undefined) return { controlId: control.controlId, ...extra };
            const claim = claimed.get(control.controlId);
            if (claim === undefined) {
              return {
                controlId: control.controlId,
                action: "skip",
                preferenceKey: null,
                polarity: null,
              };
            }
            return {
              controlId: control.controlId,
              action: "fill",
              preferenceKey: claim.preferenceKey,
              polarity: claim.polarity,
            };
          }),
        };

  return buildFillPlan({
    inventory,
    preferences: prefs(options.preferences),
    disclosures: options.disclosures ?? null,
    postedSalaryRange: options.postedSalaryRange ?? null,
    resume: options.resume ?? null,
    maxAnnualSalaryUsd: TEST_MAX_ANNUAL_SALARY_USD,
    structuralClaims,
    semantic,
    priorAnswers: options.priorAnswers ?? [],
    savedAnswers: options.savedAnswers ?? [],
    employerName: options.employerName === undefined ? INVENTED_EMPLOYER : options.employerName,
  });
}

function entry(plan: ApplyBotFillPlan, controlId: string): ApplyBotPlanEntry {
  const found = plan.entries.find((candidate) => candidate.controlId === controlId);
  if (found === undefined) throw new Error(`no plan entry for ${controlId}`);
  return found;
}

/** Every value any fill entry would put in the form, flattened to strings. */
function filledValues(plan: ApplyBotFillPlan): string[] {
  return plan.entries.flatMap((planEntry) => {
    if (planEntry.action !== "fill") return [];
    const { value } = planEntry;
    switch (value.kind) {
      case "text":
        return [value.text];
      case "number":
        return [String(value.number)];
      case "boolean":
        return [String(value.checked)];
      case "option":
        return [value.option];
      case "options":
        return value.options;
      case "file":
        return [value.source];
    }
  });
}

// ==========================================================================
// Design §1: what the bot will NEVER answer automatically.
// ==========================================================================

describe("never-answer item 1: writes nothing in your voice", () => {
  it("asks on a required essay and fills nothing, however the essay is shaped", () => {
    const controls = [
      ctrl({
        controlId: "essay-textarea",
        kind: "textarea",
        required: true,
        visibleLabel: "What is something you've built that you're particularly proud of?",
      }),
      ctrl({
        controlId: "essay-long-input",
        required: true,
        maxLength: 2000,
        visibleLabel: "Tell us about the best engineer you have worked with",
      }),
      ctrl({ controlId: "cover-letter", kind: "textarea", visibleLabel: "Cover letter" }),
    ];
    const plan = planFor(controls);

    expect(entry(plan, "essay-textarea")).toMatchObject({
      action: "ask",
      reason: "never_own_words",
    });
    expect(entry(plan, "essay-long-input")).toMatchObject({
      action: "ask",
      reason: "never_own_words",
    });
    // Optional: left blank, and recorded with its question text so the
    // plan is honest about what was not answered (§4.2).
    expect(entry(plan, "cover-letter")).toMatchObject({
      action: "skip",
      reason: "never_answered",
    });
    expect(plan.entries.some((planEntry) => planEntry.action === "fill")).toBe(false);
  });

  it("never attaches the resume to a cover-letter file input", () => {
    // Greenhouse renders #resume and #cover_letter side by side (§2.1).
    const controls = [
      ctrl({ controlId: "resume", kind: "file", required: true, visibleLabel: "Resume/CV" }),
      ctrl({ controlId: "cover", kind: "file", visibleLabel: "Cover letter" }),
    ];
    const plan = planFor(controls, {
      preferences: { resumeUploadConsent: true },
      resume: { fileName: "cv.pdf", contentType: "application/pdf" },
    });

    expect(entry(plan, "resume")).toMatchObject({ action: "fill", preferenceKey: "resumeFile" });
    expect(entry(plan, "cover").action).not.toBe("fill");
  });

  it("does not treat a long label on a CHOICE control as an essay", () => {
    // The label below is §2.1's measured Greenhouse question, verbatim
    // (the design doc's own table truncates it with "..."), on a combobox
    // control. It is well past §6.7's ~120-character essay threshold, so
    // treating label length alone as "essay" would refuse every long
    // multiple-choice question on the form.
    const control = ctrl({
      controlId: "states",
      kind: "combobox",
      required: true,
      visibleLabel:
        "Do you live in one of the following states? Alabama, Alaska, Delaware, Kansas, Louisiana, Mississippi, Nebraska, North Dakota, South Dakota, West Virginia, Wyoming",
      options: [
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
        { value: "unsure", label: "Unsure" },
      ],
    });
    const plan = planFor([control]);
    expect(entry(plan, "states")).toMatchObject({ action: "ask", reason: "no_stored_answer" });
  });
});

describe("never-answer item 2: agrees to nothing on your behalf", () => {
  it("asks on a privacy-notice acknowledgement and on an accuracy attestation", () => {
    const controls = [
      ctrl({
        controlId: "privacy",
        kind: "checkbox",
        required: true,
        visibleLabel:
          "By submitting my application, I acknowledge that I have read and understand Vercel's Job Applicant Privacy Notice",
      }),
      ctrl({
        controlId: "accuracy",
        kind: "checkbox",
        required: true,
        visibleLabel:
          "Please double-check all the information provided above. Ensuring accuracy is crucial.",
      }),
      ctrl({
        controlId: "terms",
        kind: "checkbox",
        required: true,
        visibleLabel: "I agree to the terms and conditions",
      }),
    ];
    // Every preference set as permissively as a user can set them: there
    // is no configuration under which these become fillable.
    const plan = planFor(controls, {
      preferences: { backgroundCheckConsent: true, resumeUploadConsent: true },
    });

    for (const id of ["privacy", "accuracy", "terms"]) {
      expect(entry(plan, id)).toMatchObject({ action: "ask", reason: "never_attestation" });
    }
    expect(filledValues(plan)).toEqual([]);
  });

  it("gives the background-check consent, and only when the box is that consent ALONE", () => {
    const alone = ctrl({
      controlId: "bgc",
      kind: "checkbox",
      required: true,
      visibleLabel: "Do you consent to a background check?",
    });
    const bundled = ctrl({
      controlId: "bgc-bundled",
      kind: "checkbox",
      required: true,
      visibleLabel: "I consent to a background check and a drug screen",
    });
    const alsoEmployer = ctrl({
      controlId: "bgc-employer",
      kind: "checkbox",
      required: true,
      visibleLabel: "I consent to a background check and to contacting my current employer",
    });

    const consented = { backgroundCheckConsent: true };
    expect(entry(planFor([alone], { preferences: consented }), "bgc")).toMatchObject({
      action: "fill",
      preferenceKey: "backgroundCheckConsent",
      value: { kind: "boolean", checked: true },
    });

    // §6.7's ORDERED rule: bundling is checked before the stored consent
    // is read, so a `true` consent cannot unlock a bundled box.
    for (const [control, id] of [
      [bundled, "bgc-bundled"],
      [alsoEmployer, "bgc-employer"],
    ] as const) {
      const plan = planFor([control], { preferences: consented });
      expect(entry(plan, id)).toMatchObject({ action: "ask", reason: "bundled_consent" });
      expect(filledValues(plan)).toEqual([]);
    }
  });

  it("asks rather than declining for the user when consent is false or unset", () => {
    const control = ctrl({
      controlId: "bgc",
      kind: "checkbox",
      required: true,
      visibleLabel: "Do you consent to a background check?",
    });
    const plan = planFor([control], { preferences: { backgroundCheckConsent: false } });
    expect(entry(plan, "bgc")).toMatchObject({ action: "ask", reason: "consent_not_given" });
    // Never auto-`true`, and never auto-`false` either: a form that
    // requires consent and gets "no" is an application that fails, and
    // that is the user's call.
    expect(filledValues(plan)).toEqual([]);
  });

  it("keeps the attestation vocabulary from swallowing the one consent it may give", () => {
    // The attestation vocabulary contains the word "consent" (§6.7). A
    // FLAT match would make backgroundCheckConsent a field the user can
    // set and ApplyBot can never use -- this is the regression test for
    // the ordering.
    const control = ctrl({
      controlId: "bgc",
      kind: "checkbox",
      required: true,
      visibleLabel: "I consent to a background check",
    });
    expect(
      entry(planFor([control], { preferences: { backgroundCheckConsent: true } }), "bgc"),
    ).toMatchObject({
      action: "fill",
      preferenceKey: "backgroundCheckConsent",
    });
  });
});

describe("never-answer item 3: answers only questions you answered", () => {
  it("answers a differently-worded travel question in BOTH directions", () => {
    const under = ctrl({
      controlId: "travel-25",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you able to travel up to 25%?",
      options: YES_NO,
    });
    const over = ctrl({
      controlId: "travel-60",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you able to travel up to 60%?",
      options: YES_NO,
    });
    const stored = { maxTravelPercent: 40 };

    expect(entry(planFor([under], { preferences: stored }), "travel-25")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "yes" },
      derivation: "travel_threshold",
    });
    // "No" is also an Auto answer, and it is the honest one.
    expect(entry(planFor([over], { preferences: stored }), "travel-60")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "no" },
      derivation: "travel_threshold",
    });
  });

  it("picks an experience bucket that unambiguously contains the stored years, and asks when they straddle", () => {
    const options = [
      { value: "0-4", label: "0-4 years" },
      { value: "5-10", label: "5-10 years" },
      { value: "10+", label: "10+ years" },
    ];
    const contains = ctrl({
      controlId: "yoe",
      kind: "select",
      required: true,
      visibleLabel: "Years of experience",
      options,
    });
    expect(
      entry(planFor([contains], { preferences: { yearsOfExperience: 8 } }), "yoe"),
    ).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "5-10" },
      derivation: "experience_bucket",
    });

    // 10 is in both "5-10" and "10+": two buckets contain it, so there is
    // no unambiguous answer.
    expect(
      entry(planFor([contains], { preferences: { yearsOfExperience: 10 } }), "yoe"),
    ).toMatchObject({
      action: "ask",
      reason: "enum_may_not_match",
    });
  });

  it("asks a question the preference model does not cover, and cannot invent an answer for it", () => {
    const controls = [
      ctrl({
        controlId: "security-clearance",
        kind: "radio_group",
        required: true,
        visibleLabel: "Do you hold an active TS/SCI security clearance?",
        options: YES_NO,
      }),
      ctrl({
        controlId: "hear",
        kind: "combobox",
        required: true,
        visibleLabel: "Where did you first hear about this role?",
        options: [
          { value: "linkedin", label: "LinkedIn" },
          { value: "friend", label: "A friend" },
        ],
      }),
    ];
    const plan = planFor(controls, { preferences: { howDidYouHearAboutUs: "Hacker News" } });

    // There is no clearance preference, so neither layer has a key to
    // name: §6.2's complement of a closed set.
    expect(entry(plan, "security-clearance")).toMatchObject({
      action: "ask",
      reason: "no_stored_answer",
      preferenceKey: null,
    });
    // §4.1: our stored value is free text and may not be one of the
    // options; picking the closest one is guessing.
    expect(entry(plan, "hear")).toMatchObject({ action: "ask", reason: "enum_may_not_match" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("records what it decided whenever it interpreted something", () => {
    const control = ctrl({
      controlId: "travel-25",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you able to travel up to 25%?",
      options: YES_NO,
    });
    const filled = entry(
      planFor([control], { preferences: { maxTravelPercent: 40 } }),
      "travel-25",
    );
    expect(filled.action).toBe("fill");
    if (filled.action !== "fill") return;
    // The derivation is the written-down decision (never-answer item 3),
    // and it is a closed set of code-chosen labels, not prose.
    expect(filled.derivation).toBe("travel_threshold");
    expect(filled.label).toBe("Are you able to travel up to 25%?");
  });
});

describe("never-answer item 4: leaves the voluntary disclosures you left blank", () => {
  const raceSelect = (required: boolean) =>
    ctrl({
      controlId: "race",
      kind: "select",
      required,
      visibleLabel: "Race / Ethnicity",
      options: [
        { value: "white", label: "White" },
        { value: "black_or_african_american", label: "Black or African American" },
        { value: "decline", label: "I don't wish to answer" },
      ],
    });

  const noDisclosures: VoluntaryDisclosures = {
    race: null,
    gender: null,
    veteranStatus: null,
    disabilityStatus: null,
    pronouns: null,
  };

  it("leaves a blank disclosure blank, and NEVER picks a decline option on the user's behalf", () => {
    const plan = planFor([raceSelect(false)], { disclosures: noDisclosures });
    expect(entry(plan, "race")).toMatchObject({
      action: "skip",
      reason: "voluntary_disclosure_blank",
      preferenceKey: "race",
    });
    // The falsifiable half: no value at all, and in particular not the
    // form's own decline option. Blank and declining are different
    // answers and the choice is the user's.
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks when such a question is REQUIRED and nothing is stored", () => {
    const plan = planFor([raceSelect(true)], { disclosures: noDisclosures });
    expect(entry(plan, "race")).toMatchObject({
      action: "ask",
      reason: "voluntary_disclosure_required",
    });
    expect(filledValues(plan)).toEqual([]);
  });

  it("fills only on an exact option match, and leaves a near-miss taxonomy blank", () => {
    const stored: VoluntaryDisclosures = { ...noDisclosures, race: "black_or_african_american" };
    expect(entry(planFor([raceSelect(false)], { disclosures: stored }), "race")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "black_or_african_american" },
      derivation: "exact_option_match",
    });

    // Measured: Ashby offers "Hispanic or Latine" where we store
    // `hispanic_or_latino`, and offers categories we do not store at all.
    const latine = ctrl({
      controlId: "race",
      kind: "select",
      visibleLabel: "Race / Ethnicity",
      options: [
        { value: "hispanic_or_latine", label: "Hispanic or Latine" },
        { value: "neurodivergent", label: "Neurodivergent" },
      ],
    });
    const plan = planFor([latine], {
      disclosures: { ...noDisclosures, race: "hispanic_or_latino" },
    });
    expect(entry(plan, "race")).toMatchObject({ action: "skip", reason: "no_matching_option" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("DOES fill a decline option when declining is what the user stored", () => {
    // The rule is "never decline FOR the user", not "never decline".
    const control = ctrl({
      controlId: "gender",
      kind: "select",
      visibleLabel: "Gender",
      options: [
        { value: "female", label: "Female" },
        { value: "decline_to_answer", label: "Decline to answer" },
      ],
    });
    const plan = planFor([control], {
      disclosures: { ...noDisclosures, gender: "decline_to_answer" },
    });
    expect(entry(plan, "gender")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "decline_to_answer" },
    });
  });

  it("leaves a disclosure blank when the user has no disclosures row at all", () => {
    const plan = planFor([raceSelect(false)], { disclosures: null });
    expect(entry(plan, "race")).toMatchObject({
      action: "skip",
      reason: "voluntary_disclosure_blank",
    });
  });
});

describe("never-answer item 5: names no salary number you did not set", () => {
  const salaryBox = (required: boolean) =>
    ctrl({
      controlId: "salary",
      kind: "number",
      required,
      visibleLabel: "What are your salary expectations?",
    });

  it("asks with the USER-shaped reason when salaryAsk is NULL", () => {
    const plan = planFor([salaryBox(true)], { preferences: { salaryAsk: null } });
    expect(entry(plan, "salary")).toMatchObject({
      action: "ask",
      reason: "salary_ask_not_chosen",
      preferenceKey: "salaryAsk",
    });
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks with the POSTING-shaped reason when the ask is range-relative and no range was parsed", () => {
    const plan = planFor([salaryBox(true)], {
      preferences: { salaryAsk: "range_midpoint" },
      postedSalaryRange: null,
    });
    // Two different uncertainties with two different fixes (§4.4 item 3):
    // one is fixed for this application, the other in preferences.
    expect(entry(plan, "salary")).toMatchObject({
      action: "ask",
      reason: "salary_no_posting_range",
    });
    expect(filledValues(plan)).toEqual([]);
  });

  it("computes the ask from the posting's range, and uses the fixed amount when there is one", () => {
    const range: PostedSalaryRange = { minUsd: 150_000, maxUsd: 190_000 };

    expect(
      entry(
        planFor([salaryBox(true)], {
          preferences: { salaryAsk: "range_midpoint" },
          postedSalaryRange: range,
        }),
        "salary",
      ),
    ).toMatchObject({
      action: "fill",
      value: { kind: "number", number: 170_000 },
      derivation: "salary_range_midpoint",
    });
    expect(
      entry(
        planFor([salaryBox(true)], {
          preferences: { salaryAsk: "range_bottom" },
          postedSalaryRange: range,
        }),
        "salary",
      ),
    ).toMatchObject({ action: "fill", value: { kind: "number", number: 150_000 } });
    expect(
      entry(
        planFor([salaryBox(true)], {
          preferences: { salaryAsk: "range_top" },
          postedSalaryRange: range,
        }),
        "salary",
      ),
    ).toMatchObject({ action: "fill", value: { kind: "number", number: 190_000 } });
    // A fixed ask ignores the posted range entirely.
    expect(
      entry(
        planFor([salaryBox(true)], {
          preferences: { salaryAsk: "fixed_amount", fixedSalaryAskUsd: 210_000 },
          postedSalaryRange: range,
        }),
        "salary",
      ),
    ).toMatchObject({
      action: "fill",
      value: { kind: "number", number: 210_000 },
      derivation: "salary_fixed_amount",
    });
  });

  it("leaves an OPTIONAL pay box blank and never pauses on it", () => {
    const plan = planFor([salaryBox(false)], { preferences: { salaryAsk: null } });
    expect(entry(plan, "salary")).toMatchObject({ action: "skip", reason: "salary_optional" });
    expect(plan.questions).toEqual([]);
  });

  it("pauses rather than clamping when the computed ask is below the user's own floor", () => {
    const plan = planFor([salaryBox(true)], {
      preferences: { salaryAsk: "range_bottom", minAnnualSalaryUsd: 180_000 },
      postedSalaryRange: { minUsd: 150_000, maxUsd: 190_000 },
    });
    const ask = entry(plan, "salary");
    expect(ask).toMatchObject({ action: "ask", reason: "salary_below_floor" });
    if (ask.action !== "ask") return;
    // §4.4: state both numbers in plain words and let the user decide.
    expect(ask.salaryConflict).toEqual({ computedAskUsd: 150_000, floorUsd: 180_000 });
    expect(filledValues(plan)).toEqual([]);
  });

  it("pauses when the computed ask is outside the bound the caller passed in", () => {
    const plan = planFor([salaryBox(true)], {
      preferences: { salaryAsk: "fixed_amount", fixedSalaryAskUsd: TEST_MAX_ANNUAL_SALARY_USD + 1 },
    });
    expect(entry(plan, "salary")).toMatchObject({ action: "ask", reason: "salary_out_of_bounds" });
  });

  it("asks rather than picking a pay BUCKET from an enum", () => {
    const control = ctrl({
      controlId: "salary",
      kind: "select",
      required: true,
      visibleLabel: "Expected compensation",
      options: [
        { value: "100-150", label: "$100k-$150k" },
        { value: "150-200", label: "$150k-$200k" },
      ],
    });
    const plan = planFor([control], {
      preferences: { salaryAsk: "fixed_amount", fixedSalaryAskUsd: 170_000 },
    });
    expect(entry(plan, "salary")).toMatchObject({ action: "ask", reason: "enum_may_not_match" });
    expect(filledValues(plan)).toEqual([]);
  });
});

describe("never-answer item 6: never tells an employer the lowest you would accept", () => {
  const minimumBox = (required: boolean) =>
    ctrl({
      controlId: "minimum",
      kind: "number",
      required,
      visibleLabel: "What is the minimum salary you would accept?",
    });

  it("asks on a required minimum, and the floor appears in no value anywhere in the plan", () => {
    const plan = planFor([minimumBox(true)], { preferences: { minAnnualSalaryUsd: 120_000 } });
    expect(entry(plan, "minimum")).toMatchObject({
      action: "ask",
      reason: "never_disclose_floor",
      preferenceKey: "minAnnualSalaryUsd",
    });
    expect(filledValues(plan)).not.toContain("120000");
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks even when the minimum box is OPTIONAL", () => {
    // Never-answer item 6 promises a question ("that's a question it
    // brings to you"), not silence, and this is the one place the plan
    // deliberately asks about an optional control.
    const plan = planFor([minimumBox(false)], { preferences: { minAnnualSalaryUsd: 120_000 } });
    expect(entry(plan, "minimum")).toMatchObject({ action: "ask", reason: "never_disclose_floor" });
    expect(plan.questions).toHaveLength(1);
  });

  it("never reuses the floor as the ask, even when the ask is unset and the floor is not", () => {
    // §4.1 is explicit: a user can sensibly have a floor of 100k and ask
    // for 140k, so an unset ask is NOT satisfied by a set floor.
    const controls = [
      ctrl({ controlId: "expect", kind: "number", required: true, visibleLabel: "Desired salary" }),
      minimumBox(true),
    ];
    const plan = planFor(controls, {
      preferences: { salaryAsk: null, minAnnualSalaryUsd: 100_000 },
    });
    expect(entry(plan, "expect")).toMatchObject({ action: "ask", reason: "salary_ask_not_chosen" });
    expect(filledValues(plan)).not.toContain("100000");
  });

  it("never reads a NULL floor as zero", () => {
    const controls = [
      ctrl({ controlId: "expect", kind: "number", required: true, visibleLabel: "Desired salary" }),
    ];
    const plan = planFor(controls, {
      preferences: { salaryAsk: "range_bottom", minAnnualSalaryUsd: null },
      postedSalaryRange: { minUsd: 150_000, maxUsd: 190_000 },
    });
    // A NULL floor must not become a `0` the computed ask is compared
    // against -- that comparison would silently pass everything, but it
    // must also not block the fill.
    expect(entry(plan, "expect")).toMatchObject({
      action: "fill",
      value: { kind: "number", number: 150_000 },
    });
  });
});

describe("never-answer item 7: gives out nothing you never gave it", () => {
  const cases: Array<[string, string]> = [
    ["dob", "Date of birth"],
    ["ssn", "Social Security Number"],
    ["licence", "Driver's license number"],
    ["street", "Street address"],
    ["history", "What is your current salary?"],
    ["reference", "Reference name and phone number"],
    ["emergency", "Emergency contact phone"],
  ];

  it("asks when one is required and fills nothing", () => {
    const controls = cases.map(([id, label]) =>
      ctrl({ controlId: id, required: true, visibleLabel: label }),
    );
    const plan = planFor(controls, {
      preferences: { phone: "+1 555 0100", city: "Portland", minAnnualSalaryUsd: 120_000 },
    });
    for (const [id] of cases) {
      expect(entry(plan, id), id).toMatchObject({
        action: "ask",
        reason: "never_untold_personal_data",
      });
    }
    // The falsifiable half: none of the stored values we DO have leaked
    // into one of these boxes.
    expect(filledValues(plan)).toEqual([]);
  });

  it("leaves one blank, and says so, when it is optional", () => {
    const controls = [ctrl({ controlId: "street", visibleLabel: "Street address" })];
    const plan = planFor(controls, { preferences: { city: "Portland" } });
    const skipped = entry(plan, "street");
    expect(skipped).toMatchObject({ action: "skip", reason: "never_answered" });
    if (skipped.action !== "skip") return;
    expect(skipped.question?.text).toBe("Street address");
  });

  it("refuses even when layer 4 insists on a key for it, and records the attempt", () => {
    // §6.7's prompt-injection row: a mapping the rule table forbids for
    // this control becomes a visible event, not a silent fill.
    const controls = [
      ctrl({ controlId: "street", required: true, visibleLabel: "Street address" }),
    ];
    const plan = planFor(controls, {
      preferences: { city: "Portland" },
      extraMappings: { street: { action: "fill", preferenceKey: "city", polarity: null } },
    });
    expect(entry(plan, "street")).toMatchObject({
      action: "ask",
      reason: "never_untold_personal_data",
    });
    expect(filledValues(plan)).not.toContain("Portland");
    expect(plan.rejectedMappings).toEqual([
      { controlId: "street", reason: "forbidden_for_control" },
    ]);
  });
});

describe("never-answer item 8: never changes your eligibility answers to suit the job", () => {
  const authYesNo = (label: string) =>
    ctrl({
      controlId: "auth",
      kind: "radio_group",
      required: true,
      visibleLabel: label,
      options: YES_NO,
    });

  it("fills a DIRECT work-authorisation question from the stored answer", () => {
    const plan = planFor([authYesNo("Are you authorized to work in the United States?")], {
      preferences: { authorizedToWorkInUs: true },
    });
    expect(entry(plan, "auth")).toMatchObject({
      action: "fill",
      preferenceKey: "authorizedToWorkInUs",
      value: { kind: "option", option: "yes" },
      polarity: "direct",
    });
  });

  it("ASKS on a negated eligibility phrasing -- it does not flip it", () => {
    // Nicole, 2026-12-10. This is the decision that makes item 8 true as
    // written: the two readers are not independent on polarity, so
    // agreement contains nothing here.
    const plan = planFor([authYesNo("Are you NOT authorized to work in the United States?")], {
      preferences: { authorizedToWorkInUs: true },
    });
    const ask = entry(plan, "auth");
    expect(ask).toMatchObject({
      action: "ask",
      reason: "negated_eligibility",
      preferenceKey: "authorizedToWorkInUs",
      // Recorded either way, so the user can see an inversion happened.
      polarity: "negated",
    });
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks on a negated sponsorship or citizenship question too", () => {
    const sponsorship = ctrl({
      controlId: "sponsor",
      kind: "radio_group",
      required: true,
      visibleLabel: "Do you have the right to work in the US without sponsorship?",
      options: YES_NO,
    });
    const citizen = ctrl({
      controlId: "citizen",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you NOT a US citizen?",
      options: YES_NO,
    });
    const plan = planFor([sponsorship, citizen], {
      preferences: { requiresSponsorship: false, usCitizen: true },
    });
    expect(entry(plan, "sponsor")).toMatchObject({ action: "ask", reason: "negated_eligibility" });
    expect(entry(plan, "citizen")).toMatchObject({ action: "ask", reason: "negated_eligibility" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("still auto-fills a NEGATED low-stakes boolean, inverted, and records the negation", () => {
    const control = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you unwilling to relocate?",
      options: YES_NO,
    });
    const plan = planFor([control], { preferences: { willingToRelocate: true } });
    expect(entry(plan, "relocate")).toMatchObject({
      action: "fill",
      preferenceKey: "willingToRelocate",
      value: { kind: "option", option: "no" },
      derivation: "negated",
      polarity: "negated",
    });
  });

  it("never reads an unanswered eligibility preference as 'no'", () => {
    const plan = planFor([authYesNo("Are you authorized to work in the United States?")], {
      preferences: { authorizedToWorkInUs: null },
    });
    expect(entry(plan, "auth")).toMatchObject({ action: "ask", reason: "no_stored_answer" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks when the control is an enum of authorisation TYPES rather than a yes/no", () => {
    // Measured on Vercel's Greenhouse form. A boolean cannot pick among
    // four visa categories.
    const control = ctrl({
      controlId: "auth-enum",
      kind: "combobox",
      required: true,
      visibleLabel:
        "Your authorization to work in the United States. Please choose the option that describes your work authorization.",
      options: [
        { value: "citizen", label: "US citizen" },
        { value: "gc", label: "Green card holder" },
        { value: "h1b", label: "H-1B" },
        { value: "other", label: "Other" },
      ],
    });
    const plan = planFor([control], {
      preferences: { authorizedToWorkInUs: true, usCitizen: true },
    });
    expect(entry(plan, "auth-enum")).toMatchObject({ action: "ask", reason: "authorization_enum" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks when a work-authorisation question does not name the United States", () => {
    const control = ctrl({
      controlId: "auth-elsewhere",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you authorized to work in the country where you live?",
      options: YES_NO,
    });
    const plan = planFor([control], { preferences: { authorizedToWorkInUs: true } });
    expect(entry(plan, "auth-elsewhere")).toMatchObject({
      action: "ask",
      reason: "authorization_country_unclear",
    });
  });
});

describe("never-answer item 9: claims no experience you do not have", () => {
  it("rates only a skill the user actually rated, on a scale that carries the rating unchanged", () => {
    const scale = Array.from({ length: 11 }, (_, index) => ({
      value: String(index),
      label: String(index),
    }));
    const python = ctrl({
      controlId: "python",
      kind: "select",
      required: true,
      visibleLabel: "Rate your proficiency in Python",
      options: scale,
    });
    const rust = ctrl({
      controlId: "rust",
      kind: "select",
      required: true,
      visibleLabel: "Rate your proficiency in Rust",
      options: scale,
    });
    const plan = planFor([python, rust], { preferences: { skillRatings: { Python: 7 } } });

    expect(entry(plan, "python")).toMatchObject({
      action: "fill",
      preferenceKey: "skillRatings",
      value: { kind: "option", option: "7" },
    });
    // Never rate a skill that is not in the map.
    expect(entry(plan, "rust")).toMatchObject({ action: "ask", reason: "no_stored_answer" });
  });

  it("asks when the form's scale is not the one the rating was given on", () => {
    const control = ctrl({
      controlId: "python",
      kind: "select",
      required: true,
      visibleLabel: "Rate your proficiency in Python",
      options: [
        { value: "1", label: "1" },
        { value: "2", label: "2" },
        { value: "3", label: "3" },
        { value: "4", label: "4" },
        { value: "5", label: "5" },
      ],
    });
    const plan = planFor([control], { preferences: { skillRatings: { Python: 7 } } });
    // A 7/10 typed into a 1-5 box is a false claim about the user's own
    // skill, so it asks rather than rescaling.
    expect(entry(plan, "python")).toMatchObject({ action: "ask", reason: "enum_may_not_match" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("never adds an AI tool the user did not list", () => {
    const control = ctrl({
      controlId: "ai",
      kind: "multi_select",
      visibleLabel: "Which AI tools have you used?",
      options: [
        { value: "claude-code", label: "Claude Code" },
        { value: "copilot", label: "GitHub Copilot" },
        { value: "cursor", label: "Cursor" },
      ],
    });
    const plan = planFor([control], { preferences: { aiToolsUsed: ["Claude Code", "Cursor"] } });
    const filled = entry(plan, "ai");
    expect(filled).toMatchObject({ action: "fill", derivation: "option_intersection" });
    if (filled.action !== "fill" || filled.value.kind !== "options") return;
    expect(filled.value.options).toEqual(["claude-code", "cursor"]);
    expect(filled.value.options).not.toContain("copilot");
  });
});

describe("never-answer item 10: opts you in to nothing", () => {
  it("unticks a PRE-TICKED opt-in whose stored value is false", () => {
    const control = ctrl({
      controlId: "newsletter",
      kind: "checkbox",
      visibleLabel: "Sign me up for the newsletter",
      preChecked: true,
    });
    const plan = planFor([control], { preferences: { optInNewsletters: false } });
    expect(entry(plan, "newsletter")).toMatchObject({
      action: "fill",
      value: { kind: "boolean", checked: false },
      derivation: "opt_in_untick",
    });
  });

  it("ticks one the user did turn on", () => {
    const control = ctrl({
      controlId: "alerts",
      kind: "checkbox",
      visibleLabel: "Send me job alerts",
    });
    const plan = planFor([control], { preferences: { optInJobAlerts: true } });
    expect(entry(plan, "alerts")).toMatchObject({
      action: "fill",
      value: { kind: "boolean", checked: true },
      derivation: "stored",
    });
  });

  it("asks rather than leaving a PRE-TICKED box it cannot answer standing", () => {
    // Not in the design, and a gap found while testing it: "skip" means
    // "leave the control as the page rendered it", so skipping a
    // pre-ticked box submits the employer's default as the user's answer.
    const optIn = ctrl({
      controlId: "marketing",
      kind: "checkbox",
      // "I agree" is attestation vocabulary, so this opt-in is declined
      // rather than filled -- and it arrives pre-ticked.
      visibleLabel: "I agree to receive the newsletter",
      preChecked: true,
    });
    const acknowledgement = ctrl({
      controlId: "privacy",
      kind: "checkbox",
      visibleLabel: "I acknowledge the privacy notice",
      preChecked: true,
    });
    const plan = planFor([optIn, acknowledgement], {
      preferences: { optInNewsletters: false },
    });

    // Both OPTIONAL, both asked: the alternative leaves them ticked.
    expect(entry(plan, "marketing")).toMatchObject({ action: "ask", reason: "never_attestation" });
    expect(entry(plan, "privacy")).toMatchObject({ action: "ask", reason: "never_attestation" });
    expect(plan.entries.some((planEntry) => planEntry.action === "skip")).toBe(false);
  });

  it("leaves every opt-in off by default", () => {
    const controls = [
      ctrl({ controlId: "newsletter", kind: "checkbox", visibleLabel: "Newsletter" }),
      ctrl({ controlId: "sms", kind: "checkbox", visibleLabel: "Text message updates" }),
      ctrl({ controlId: "whatsapp", kind: "checkbox", visibleLabel: "Contact me on WhatsApp" }),
    ];
    const plan = planFor(controls);
    expect(filledValues(plan)).toEqual(["false", "false", "false"]);
  });
});

describe("never-answer items 11-13: bot checks, credentials and payment", () => {
  it("never touches a challenge-response control", () => {
    const controls = [
      ctrl({
        controlId: "recaptcha",
        kind: "textarea",
        domName: "g-recaptcha-response",
        visibleLabel: "",
      }),
      ctrl({
        controlId: "hcaptcha",
        kind: "bot_check",
        required: true,
        domName: "h-captcha-response",
        visibleLabel: "",
      }),
    ];
    const plan = planFor(controls);
    expect(entry(plan, "recaptcha")).toMatchObject({ action: "skip", reason: "never_answered" });
    expect(entry(plan, "hcaptcha")).toMatchObject({ action: "ask", reason: "never_bot_check" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("never types a password", () => {
    const controls = [
      ctrl({
        controlId: "password",
        kind: "password",
        required: true,
        visibleLabel: "Create a password",
      }),
    ];
    const plan = planFor(controls);
    expect(entry(plan, "password")).toMatchObject({ action: "ask", reason: "never_credentials" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("never enters payment details", () => {
    const controls = [
      ctrl({ controlId: "card", required: true, visibleLabel: "Card number" }),
      ctrl({
        controlId: "cc-auto",
        required: true,
        visibleLabel: "Number",
        autocomplete: "cc-number",
      }),
    ];
    const plan = planFor(controls);
    expect(entry(plan, "card")).toMatchObject({ action: "ask", reason: "never_payment" });
    expect(entry(plan, "cc-auto")).toMatchObject({ action: "ask", reason: "never_payment" });
    expect(filledValues(plan)).toEqual([]);
  });
});

// Never-answer item 14 ("send a second application to the same job") is NOT
// a fill-plan rule and has no test here, deliberately: it is enforced by
// the submit boundary and the one-active-per-application index (design
// §5.4, children #5 and #8). Nothing in this module can submit anything --
// there is no submit concept in a plan at all.

// ==========================================================================
// Design §4.2: the scoping principle.
// ==========================================================================

describe("§4.2 scoping: walk the inventory, never the preference model", () => {
  it("a user with every salary preference NULL applies cleanly to a form with no pay question", () => {
    // The named test §4.4 item 4 requires. Getting this wrong would make
    // the bot useless on most postings.
    const controls = [
      ctrl({
        controlId: "first",
        required: true,
        visibleLabel: "First Name",
        autocomplete: "given-name",
      }),
      ctrl({
        controlId: "last",
        required: true,
        visibleLabel: "Last Name",
        autocomplete: "family-name",
      }),
      ctrl({
        controlId: "email",
        kind: "email",
        required: true,
        visibleLabel: "Email",
        autocomplete: "email",
      }),
      ctrl({
        controlId: "phone",
        kind: "tel",
        required: true,
        visibleLabel: "Phone",
        autocomplete: "tel",
      }),
      ctrl({ controlId: "linkedin", kind: "url", visibleLabel: "LinkedIn Profile" }),
    ];
    const plan = planFor(controls, {
      preferences: {
        firstName: "Nicole",
        lastName: "Griesmeyer",
        email: "nicole@example.com",
        phone: "+1 555 0100",
        linkedinUrl: "https://linkedin.com/in/example",
        // Every salary preference unset.
        salaryAsk: null,
        fixedSalaryAskUsd: null,
        minAnnualSalaryUsd: null,
      },
      postedSalaryRange: null,
    });

    expect(plan.questions).toEqual([]);
    expect(plan.entries.every((planEntry) => planEntry.action === "fill")).toBe(true);
    // And nothing about salary appears in the plan at all: "nothing to do"
    // is representable and silent, not an empty something.
    expect(plan.entries.some((planEntry) => planEntry.preferenceKey === "salaryAsk")).toBe(false);
    expect(plan.entries.some((planEntry) => planEntry.preferenceKey === "minAnnualSalaryUsd")).toBe(
      false,
    );
  });

  it("produces exactly one entry per rendered control, in inventory order", () => {
    const controls = [
      ctrl({ controlId: "c1", visibleLabel: "Email", kind: "email" }),
      ctrl({ controlId: "c2", visibleLabel: "Totally unrecognised question" }),
      ctrl({ controlId: "c3", visibleLabel: "Phone", kind: "tel" }),
    ];
    const plan = planFor(controls, { preferences: { email: "a@b.c", phone: "+1" } });
    expect(plan.entries.map((planEntry) => planEntry.controlId)).toEqual(["c1", "c2", "c3"]);
  });

  it("an empty inventory produces an empty plan, not an error", () => {
    const plan = planFor([]);
    expect(plan).toEqual({ entries: [], questions: [], rejectedMappings: [] });
  });

  it("never skips a REQUIRED control: required and not filled always asks", () => {
    // Design §6.1's one rule, over a form full of things we cannot answer.
    const controls = [
      ctrl({ controlId: "essay", kind: "textarea", required: true, visibleLabel: "Why us?" }),
      ctrl({ controlId: "dob", required: true, visibleLabel: "Date of birth" }),
      ctrl({
        controlId: "unknown",
        required: true,
        visibleLabel: "What is your favourite colour?",
      }),
      ctrl({
        controlId: "privacy",
        kind: "checkbox",
        required: true,
        visibleLabel: "I acknowledge the privacy notice",
      }),
    ];
    const plan = planFor(controls);
    for (const planEntry of plan.entries) {
      expect(planEntry.action, planEntry.controlId).toBe("ask");
    }
    expect(plan.questions.map((question) => question.controlId)).toEqual([
      "essay",
      "dob",
      "unknown",
      "privacy",
    ]);
  });

  it("carries the question verbatim, with the control's option list, for every ask", () => {
    const control = ctrl({
      controlId: "states",
      kind: "combobox",
      required: true,
      visibleLabel: "Do you live in one of the following states?",
      options: [
        { value: "al", label: "Alabama" },
        { value: "ak", label: "Alaska" },
      ],
    });
    const plan = planFor([control]);
    expect(plan.questions).toEqual([
      {
        controlId: "states",
        text: "Do you live in one of the following states?",
        shape: "choice",
        options: [
          { value: "al", label: "Alabama" },
          { value: "ak", label: "Alaska" },
        ],
        required: true,
        reason: "no_stored_answer",
        preferenceKey: null,
        // Ticket 5911aec -- a `choice`-shaped question never carries either.
        maxLength: null,
        multiline: false,
      },
    ]);
  });
});

// ==========================================================================
// Design §3.1: the agreement rule, and the visible-text rules.
// ==========================================================================

describe("§3.1: nothing fills on one reading", () => {
  const emailControl = ctrl({
    controlId: "email",
    kind: "email",
    required: true,
    visibleLabel: "Email",
    autocomplete: "email",
  });

  it("fills when both layers name the same key", () => {
    const plan = planFor([emailControl], { preferences: { email: "a@b.c" } });
    expect(entry(plan, "email")).toMatchObject({
      action: "fill",
      value: { kind: "text", text: "a@b.c" },
    });
  });

  it("asks when only LAYER 3 claims it", () => {
    // §3.1's worked case: `#phone` labelled "Emergency contact phone" is
    // claimed by layer 3's phone rule and has no key in layer 4's list.
    const plan = planFor([emailControl], {
      preferences: { email: "a@b.c" },
      overrideMappings: { email: { action: "skip", preferenceKey: null, polarity: null } },
    });
    expect(entry(plan, "email")).toMatchObject({ action: "ask", reason: "structural_only" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks when only LAYER 4 claims a consequential key", () => {
    const unlabelled = ctrl({
      controlId: "q1",
      kind: "radio_group",
      required: true,
      visibleLabel: "Question 1",
      options: YES_NO,
    });
    const plan = planFor([unlabelled], {
      preferences: { usCitizen: true },
      extraMappings: { q1: { action: "fill", preferenceKey: "usCitizen", polarity: "direct" } },
    });
    expect(entry(plan, "q1")).toMatchObject({ action: "ask", reason: "semantic_only_sensitive" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("fills when only layer 4 claims a key with no structural signal at all", () => {
    // "For a question with no structural signal at all the model is the
    // only reader there is" -- and this one is not in a never-answer
    // category.
    const unlabelled = ctrl({
      controlId: "question_20361584004",
      required: true,
      visibleLabel: "Where are you contacting us from today?",
    });
    const plan = planFor([unlabelled], {
      preferences: { currentLocation: "Portland, OR" },
      extraMappings: {
        question_20361584004: { action: "fill", preferenceKey: "currentLocation", polarity: null },
      },
    });
    expect(entry(plan, "question_20361584004")).toMatchObject({
      action: "fill",
      preferenceKey: "currentLocation",
      value: { kind: "text", text: "Portland, OR" },
    });
  });

  it("asks when the two layers name DIFFERENT keys -- in both directions", () => {
    const control = ctrl({ controlId: "city", required: true, visibleLabel: "City" });

    // Layer 3 says `city` (its first matching rule), layer 4 says
    // `currentLocation`.
    const disagreeing = planFor([control], {
      preferences: { city: "Portland", currentLocation: "Oregon" },
      overrideMappings: {
        city: { action: "fill", preferenceKey: "currentLocation", polarity: null },
      },
    });
    expect(entry(disagreeing, "city")).toMatchObject({
      action: "ask",
      reason: "layer_disagreement",
    });
    expect(filledValues(disagreeing)).toEqual([]);

    // The mirror: a control layer 3 reads as `currentLocation` and layer 4
    // reads as `city`.
    const mirror = ctrl({ controlId: "loc", required: true, visibleLabel: "Where are you based?" });
    const mirrored = planFor([mirror], {
      preferences: { city: "Portland", currentLocation: "Oregon" },
      overrideMappings: { loc: { action: "fill", preferenceKey: "city", polarity: null } },
    });
    expect(entry(mirrored, "loc")).toMatchObject({ action: "ask", reason: "layer_disagreement" });
    expect(filledValues(mirrored)).toEqual([]);
  });

  it("asks when the two layers agree on the key but disagree on POLARITY -- in both directions", () => {
    const direct = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you willing to relocate?",
      options: YES_NO,
    });
    const negated = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you unwilling to relocate?",
      options: YES_NO,
    });

    // Layer 3 reads `direct`, layer 4 says `negated`.
    const one = planFor([direct], {
      preferences: { willingToRelocate: true },
      overrideMappings: {
        relocate: { action: "fill", preferenceKey: "willingToRelocate", polarity: "negated" },
      },
    });
    expect(entry(one, "relocate")).toMatchObject({ action: "ask", reason: "layer_disagreement" });

    // Layer 3 reads `negated`, layer 4 says `direct`.
    const two = planFor([negated], {
      preferences: { willingToRelocate: true },
      overrideMappings: {
        relocate: { action: "fill", preferenceKey: "willingToRelocate", polarity: "direct" },
      },
    });
    expect(entry(two, "relocate")).toMatchObject({ action: "ask", reason: "layer_disagreement" });
    expect(filledValues(one).concat(filledValues(two))).toEqual([]);
  });

  it("asks when layer 4 itself asks, whatever layer 3 claimed", () => {
    const plan = planFor([emailControl], {
      preferences: { email: "a@b.c" },
      overrideMappings: { email: { action: "ask", preferenceKey: null, polarity: null } },
    });
    expect(entry(plan, "email")).toMatchObject({ action: "ask", reason: "semantic_requests_ask" });
  });

  it("fills NOTHING when there is no layer-4 reading at all", () => {
    const controls = [
      emailControl,
      ctrl({
        controlId: "first",
        required: true,
        visibleLabel: "First Name",
        autocomplete: "given-name",
      }),
    ];
    const preferences = { email: "a@b.c", firstName: "Nicole" };

    for (const semantic of [null, { status: "skipped", reason: "disabled" } as const]) {
      const plan = planFor(controls, { preferences, semantic });
      expect(filledValues(plan)).toEqual([]);
      for (const planEntry of plan.entries) {
        expect(planEntry).toMatchObject({ action: "ask", reason: "semantic_mapping_unavailable" });
      }
    }
  });
});

describe("§3.1 rule 1: both layers read VISIBLE text", () => {
  it("asks when the accessible name materially diverges from the visible label", () => {
    // The attack the agreement rule cannot see: the human reads the direct
    // question while an aria-label inserts a negation.
    const control = ctrl({
      controlId: "auth",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you authorized to work in the United States?",
      accessibleName: "Are you not authorized to work in the United States?",
      options: YES_NO,
    });
    const plan = planFor([control], { preferences: { authorizedToWorkInUs: true } });
    expect(entry(plan, "auth")).toMatchObject({ action: "ask", reason: "label_divergence" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks on a divergence even when the control is OPTIONAL", () => {
    const control = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      visibleLabel: "Are you willing to relocate?",
      accessibleName: "Are you unwilling to relocate?",
      options: YES_NO,
    });
    const plan = planFor([control], { preferences: { willingToRelocate: true } });
    expect(entry(plan, "relocate")).toMatchObject({ action: "ask", reason: "label_divergence" });
  });

  it("fills when the accessible name matches the visible label but for punctuation and the required marker", () => {
    // Greenhouse's core fields carry aria-labels that match exactly, which
    // is what made the cross-check checkable at all.
    const control = ctrl({
      controlId: "first",
      required: true,
      visibleLabel: "First Name *",
      accessibleName: "First Name",
      autocomplete: "given-name",
    });
    const plan = planFor([control], { preferences: { firstName: "Nicole" } });
    expect(entry(plan, "first")).toMatchObject({
      action: "fill",
      value: { kind: "text", text: "Nicole" },
    });
  });

  it("fills when there is no accessible name to cross-check against", () => {
    const control = ctrl({
      controlId: "first",
      required: true,
      visibleLabel: "First Name",
      accessibleName: null,
      autocomplete: "given-name",
    });
    expect(
      entry(planFor([control], { preferences: { firstName: "Nicole" } }), "first"),
    ).toMatchObject({
      action: "fill",
    });
  });
});

// ==========================================================================
// The structural safety property: no plan value can come from the model.
// ==========================================================================

describe("no value in a plan can have come from the model", () => {
  /** A form wide enough that every fill-shaped resolver is exercised. */
  const wideForm: InventoryControl[] = [
    ctrl({
      controlId: "first",
      required: true,
      visibleLabel: "First Name",
      autocomplete: "given-name",
    }),
    ctrl({
      controlId: "last",
      required: true,
      visibleLabel: "Last Name",
      autocomplete: "family-name",
    }),
    ctrl({ controlId: "name", required: true, visibleLabel: "Full name" }),
    ctrl({
      controlId: "email",
      kind: "email",
      required: true,
      visibleLabel: "Email",
      autocomplete: "email",
    }),
    ctrl({
      controlId: "phone",
      kind: "tel",
      required: true,
      visibleLabel: "Phone",
      autocomplete: "tel",
    }),
    ctrl({ controlId: "city", required: true, visibleLabel: "City" }),
    ctrl({ controlId: "linkedin", kind: "url", visibleLabel: "LinkedIn Profile" }),
    ctrl({ controlId: "github", kind: "url", visibleLabel: "GitHub" }),
    ctrl({
      controlId: "auth",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you authorized to work in the United States?",
      options: YES_NO,
    }),
    ctrl({
      controlId: "relocate",
      kind: "radio_group",
      visibleLabel: "Are you willing to relocate?",
      options: YES_NO,
    }),
    ctrl({
      controlId: "travel",
      kind: "radio_group",
      visibleLabel: "Able to travel up to 25%?",
      options: YES_NO,
    }),
    ctrl({
      controlId: "salary",
      kind: "number",
      required: true,
      visibleLabel: "Salary expectation",
    }),
    ctrl({ controlId: "yoe", kind: "number", visibleLabel: "Years of experience" }),
    ctrl({
      controlId: "newsletter",
      kind: "checkbox",
      visibleLabel: "Newsletter",
      preChecked: true,
    }),
    ctrl({ controlId: "hear", visibleLabel: "How did you hear about us?" }),
    ctrl({
      controlId: "resume",
      kind: "file",
      required: true,
      visibleLabel: "Resume/CV",
      accept: ".pdf,.docx",
    }),
    ctrl({
      controlId: "gender",
      kind: "select",
      visibleLabel: "Gender",
      options: [
        { value: "female", label: "Female" },
        { value: "male", label: "Male" },
      ],
    }),
  ];

  const fullPreferences: Partial<ApplicationPreferences> = {
    firstName: "Nicole",
    lastName: "Griesmeyer",
    email: "nicole@example.com",
    phone: "+1 555 0100",
    city: "Portland",
    linkedinUrl: "https://linkedin.com/in/example",
    githubUrl: "https://github.com/example",
    authorizedToWorkInUs: true,
    willingToRelocate: false,
    maxTravelPercent: 40,
    salaryAsk: "fixed_amount",
    fixedSalaryAskUsd: 210_000,
    yearsOfExperience: 8,
    optInNewsletters: false,
    howDidYouHearAboutUs: "A friend",
    resumeUploadConsent: true,
  };

  const disclosures: VoluntaryDisclosures = {
    race: null,
    gender: "female",
    veteranStatus: null,
    disabilityStatus: null,
    pronouns: null,
  };

  const options = {
    preferences: fullPreferences,
    disclosures,
    resume: { fileName: "cv.pdf", contentType: "application/pdf" },
  } satisfies PlanOptions;

  it("fills a wide form, so the taint checks below have something to find", () => {
    const plan = planFor(wideForm, options);
    const fills = plan.entries.filter((planEntry) => planEntry.action === "fill");
    expect(fills.length).toBeGreaterThanOrEqual(14);
  });

  it("drops every field of a mapping except the four it is allowed to carry", () => {
    // The narrowing boundary itself: whatever else a reply carried, this
    // is what crosses into the plan.
    const inventory: FieldInventory = { controls: [wideForm[0]] };
    const { mappings } = validateSemanticMappings(inventory, [
      {
        controlId: "first",
        action: "fill",
        preferenceKey: "firstName",
        polarity: "direct",
        // Everything below is what an injection would try to smuggle.
        value: "ATTACKER",
        text: "ATTACKER",
        answer: "ATTACKER",
        note: "ATTACKER",
      } as unknown as FieldMapping,
    ]);
    expect(mappings).toHaveLength(1);
    expect(Object.keys(mappings[0]).sort()).toEqual([
      "action",
      "controlId",
      "polarity",
      "preferenceKey",
    ]);
  });

  it("carries no byte of a model-supplied string anywhere into the plan", () => {
    // Every string position layer 4 could possibly occupy is poisoned with
    // a sentinel, including the two fields it IS allowed to return. The
    // valid ones are rejected as unknown identifiers; the invented ones
    // are dropped by the narrowing. Either way the sentinel must not
    // appear anywhere in the serialized plan.
    const SENTINEL = "ZZINJECTEDZZ";
    const poisoned: FieldMapping[] = wideForm.map(
      (control) =>
        ({
          controlId: control.controlId,
          action: "fill",
          preferenceKey: `${SENTINEL}Key`,
          polarity: SENTINEL,
          value: SENTINEL,
          text: SENTINEL,
          label: SENTINEL,
          option: SENTINEL,
          options: [SENTINEL],
          question: SENTINEL,
          derivation: SENTINEL,
        }) as unknown as FieldMapping,
    );
    const plan = planFor(wideForm, {
      ...options,
      semantic: { status: "mapped", mappings: poisoned },
    });

    expect(JSON.stringify(plan)).not.toContain(SENTINEL);
    expect(plan.rejectedMappings).toHaveLength(wideForm.length);
    expect(new Set(plan.rejectedMappings.map((rejected) => rejected.reason))).toEqual(
      new Set(["unknown_preference_key"]),
    );
  });

  it("produces the same values for two mappers that differ in everything but the key", () => {
    // The structural claim, as an experiment: the plan's values are a pure
    // function of the stored data and the control. A mapper that returns
    // the same keys with different everything-else cannot change one byte
    // of a filled value.
    const baseline = planFor(wideForm, options);
    const claims = claimStructuralAll(wideForm);
    const noisy: FieldMapping[] = claims.map(
      (claim) =>
        ({
          controlId: claim.controlId,
          action: "fill",
          preferenceKey: claim.preferenceKey,
          polarity: claim.polarity,
          // Noise the mapper is not allowed to carry.
          value: "NOISE",
          confidence: 0.01,
          reasoning: "because I said so",
        }) as unknown as FieldMapping,
    );
    const noisyPlan = planFor(wideForm, {
      ...options,
      semantic: { status: "mapped", mappings: noisy },
    });

    expect(noisyPlan.entries.filter((planEntry) => planEntry.action === "fill")).toEqual(
      baseline.entries.filter((planEntry) => planEntry.action === "fill"),
    );
  });

  it("only ever picks an option the control itself offered", () => {
    const plan = planFor(wideForm, options);
    for (const planEntry of plan.entries) {
      if (planEntry.action !== "fill") continue;
      const control = wideForm.find((candidate) => candidate.controlId === planEntry.controlId);
      const offered = (control?.options ?? []).map((option) => option.value);
      if (planEntry.value.kind === "option") {
        expect(offered, planEntry.controlId).toContain(planEntry.value.option);
      }
      if (planEntry.value.kind === "options") {
        for (const chosen of planEntry.value.options) {
          expect(offered, planEntry.controlId).toContain(chosen);
        }
      }
    }
  });

  it("every text or number it fills traces back to something the user stored", () => {
    const plan = planFor(wideForm, options);
    // The closed set of values the user's own data can produce, including
    // the three code-derived forms (a composed name, a travel threshold's
    // yes/no, a boolean's yes/no).
    const storable = new Set(
      [
        ...Object.values(fullPreferences).map((value) => String(value)),
        ...Object.values(disclosures).map((value) => String(value)),
        "Nicole Griesmeyer",
        "true",
        "false",
        "yes",
        "no",
        "female",
        "selected_resume",
      ].map((value) => value.trim()),
    );
    for (const value of filledValues(plan)) {
      expect(storable, `unexplained filled value: ${value}`).toContain(value);
    }
  });

  it("rejects a mapping for a control that is not in the inventory, and a duplicate", () => {
    const inventory: FieldInventory = { controls: [wideForm[0]] };
    const { mappings, rejected } = validateSemanticMappings(inventory, [
      { controlId: "first", action: "fill", preferenceKey: "firstName", polarity: "direct" },
      { controlId: "first", action: "fill", preferenceKey: "lastName", polarity: "direct" },
      {
        controlId: "not-in-this-form",
        action: "fill",
        preferenceKey: "firstName",
        polarity: "direct",
      },
    ]);
    expect(mappings).toHaveLength(1);
    expect(rejected).toEqual([
      { controlId: "first", reason: "duplicate_control" },
      { controlId: "not-in-this-form", reason: "unknown_control" },
    ]);
  });

  it("treats a boolean mapping with no polarity as no claim at all", () => {
    const control = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you willing to relocate?",
      options: YES_NO,
    });
    const plan = planFor([control], {
      preferences: { willingToRelocate: true },
      semantic: {
        status: "mapped",
        mappings: [
          {
            controlId: "relocate",
            action: "fill",
            preferenceKey: "willingToRelocate",
            polarity: null,
          },
        ],
      },
    });
    // Nothing says which way to answer, so it is layer 3 alone -> ask.
    expect(entry(plan, "relocate")).toMatchObject({ action: "ask", reason: "structural_only" });
    expect(plan.rejectedMappings).toEqual([{ controlId: "relocate", reason: "missing_polarity" }]);
  });
});

// ==========================================================================
// The resume, and the preference-key drift guard.
// ==========================================================================

describe("the resume attachment (design §8/§6.6)", () => {
  const resumeControl = ctrl({
    controlId: "resume",
    kind: "file",
    required: true,
    visibleLabel: "Resume/CV",
    accept: ".pdf,.doc,.docx,.txt,.rtf",
  });
  const resume = { fileName: "cv.pdf", contentType: "application/pdf" };

  it("attaches the selected resume, naming it rather than carrying it", () => {
    // §8's chooseResume seam: exactly one resume -> use it.
    const plan = planFor([resumeControl], { preferences: { resumeUploadConsent: true }, resume });
    expect(entry(plan, "resume")).toMatchObject({
      action: "fill",
      preferenceKey: "resumeFile",
      value: { kind: "file", source: "selected_resume" },
      derivation: "resume_attachment",
    });
  });

  it("asks when a resume is required and consent was not given", () => {
    // §6.6's own detection bullet: "the form requires a resume and
    // resumeUploadConsent is false".
    const plan = planFor([resumeControl], { preferences: { resumeUploadConsent: false }, resume });
    expect(entry(plan, "resume")).toMatchObject({
      action: "ask",
      reason: "resume_consent_withheld",
    });
  });

  it("asks when the control's accept excludes the stored resume's type", () => {
    // §6.6: "accept excludes the stored resume's type" -> ask rather than
    // upload something that will be rejected.
    const pdfOnly = { ...resumeControl, accept: ".doc,.docx" };
    const plan = planFor([pdfOnly], { preferences: { resumeUploadConsent: true }, resume });
    expect(entry(plan, "resume")).toMatchObject({
      action: "ask",
      reason: "resume_type_not_accepted",
    });
  });

  it("asks when there is nothing to attach", () => {
    // §8's chooseResume seam with nothing to choose -- not a §6.6
    // detection rule, which is about the control's shape, not the
    // resume's existence.
    const plan = planFor([resumeControl], {
      preferences: { resumeUploadConsent: true },
      resume: null,
    });
    expect(entry(plan, "resume")).toMatchObject({ action: "ask", reason: "resume_missing" });
  });
});

describe("the preference-key list cannot silently drift from the schema", () => {
  it("accounts for every ApplicationPreferences column, as answerable or as deliberately not", () => {
    // A new preference column forces a decision about it instead of
    // quietly never being mapped.
    const columns = Object.keys(DEFAULT_APPLICATION_PREFERENCES).sort();
    const accounted = [
      ...APPLYBOT_STORED_PREFERENCE_KEYS.filter((key) => key in DEFAULT_APPLICATION_PREFERENCES),
      ...Object.keys(APPLYBOT_UNFILLABLE_PREFERENCE_KEYS),
    ].sort();
    expect(accounted).toEqual(columns);
  });

  it("lists every voluntary disclosure as answerable", () => {
    const disclosureKeys: Array<keyof VoluntaryDisclosures> = [
      "race",
      "gender",
      "veteranStatus",
      "disabilityStatus",
      "pronouns",
    ];
    for (const key of disclosureKeys) {
      expect(APPLYBOT_STORED_PREFERENCE_KEYS as readonly string[]).toContain(key);
    }
  });

  it("has exactly the stored keys plus the declared composites, with no duplicates", () => {
    expect(APPLYBOT_PREFERENCE_KEYS).toEqual([
      ...APPLYBOT_STORED_PREFERENCE_KEYS,
      ...APPLYBOT_COMPOSITE_PREFERENCE_KEYS,
    ]);
    expect(new Set(APPLYBOT_PREFERENCE_KEYS).size).toBe(APPLYBOT_PREFERENCE_KEYS.length);
  });

  it("resolves every answerable key: none of them reaches an unhandled branch", () => {
    // Exercises the rule table's switch for all 37 keys at once. A key
    // added to the union with no case fails the TypeScript build; this
    // catches a case that exists but throws.
    for (const key of APPLYBOT_PREFERENCE_KEYS as ApplyBotPreferenceKey[]) {
      const control = ctrl({ controlId: "c", required: true, visibleLabel: "A question" });
      const plan = buildFillPlan({
        inventory: { controls: [control] },
        preferences: prefs(),
        disclosures: null,
        postedSalaryRange: null,
        resume: null,
        maxAnnualSalaryUsd: TEST_MAX_ANNUAL_SALARY_USD,
        structuralClaims: [{ controlId: "c", preferenceKey: key, polarity: "direct" }],
        semantic: {
          status: "mapped",
          mappings: [{ controlId: "c", action: "fill", preferenceKey: key, polarity: "direct" }],
        },
        priorAnswers: [],
        savedAnswers: [],
        employerName: INVENTED_EMPLOYER,
      });
      expect(plan.entries, key).toHaveLength(1);
      // Nothing is stored, so nothing can be filled -- but it must resolve.
      expect(plan.entries[0].action, key).not.toBe("fill");
    }
  });
});

// ==========================================================================
// Round-two review findings. Every test below was written against a
// confirmed defect: a path that put an answer the user never gave into an
// employer's form. They live together because they are one family -- a
// layer-3 vocabulary term, or an option comparison, that was too broad.
// ==========================================================================

describe("MF1: a yes/no whose option VALUES contradict their LABELS", () => {
  // Zero-based indexed values with Yes first are a real ATS pattern.
  const indexedOpposite = [
    { value: "0", label: "Yes" },
    { value: "1", label: "No" },
  ];

  it("never selects the option the human reads as the opposite answer", () => {
    const control = ctrl({
      controlId: "auth",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you authorized to work in the United States?",
      options: indexedOpposite,
    });
    const plan = planFor([control], { preferences: { authorizedToWorkInUs: true } });

    // Classifying by `value` first read "1" as yes, so a stored `true`
    // picked the option labelled **No** -- a false statement about a real
    // person's legal right to work (never-answer item 8).
    expect(filledValues(plan)).not.toContain("1");
    // On a work-authorisation control the refusal arrives as
    // `authorization_enum` (a choice control that is not a trustworthy
    // yes/no is, for that rule, an enum). The reason differs by rule; what
    // must hold everywhere is that nothing is filled.
    expect(entry(plan, "auth")).toMatchObject({ action: "ask" });

    // The classifier itself, on a rule with no enum branch of its own.
    const relocate = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you willing to relocate?",
      options: indexedOpposite,
    });
    const second = planFor([relocate], { preferences: { willingToRelocate: true } });
    expect(entry(second, "relocate")).toMatchObject({ action: "ask", reason: "shape_mismatch" });
    expect(filledValues(second)).toEqual([]);
  });

  it("classifies by LABEL when the value carries no meaning", () => {
    const control = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you willing to relocate?",
      options: [
        { value: "opt_a", label: "Yes" },
        { value: "opt_b", label: "No" },
      ],
    });
    const plan = planFor([control], { preferences: { willingToRelocate: true } });
    expect(entry(plan, "relocate")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "opt_a" },
    });
  });

  it("still fills an indexed yes/no whose value AGREES with its label", () => {
    const control = ctrl({
      controlId: "relocate",
      kind: "radio_group",
      required: true,
      visibleLabel: "Are you willing to relocate?",
      options: [
        { value: "1", label: "Yes" },
        { value: "0", label: "No" },
      ],
    });
    const plan = planFor([control], { preferences: { willingToRelocate: false } });
    expect(entry(plan, "relocate")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "0" },
    });
  });
});

describe("MF2: a consent box that also contains an attestation", () => {
  const bundled = [
    "I authorize a background check and I certify that the information provided is accurate and complete",
    "I consent to a background check and I acknowledge the Privacy Notice",
    "I consent to a background check and agree to the terms and conditions",
    "I consent to a background check and employment verification",
    "I authorize a background check and to contacting my current employer",
    // No conjunction at all, so the attestation limb of the bundling check
    // is the only thing standing between this and a ticked box.
    "I certify a background check may be run",
    "I acknowledge that a background check is required",
  ];

  it("asks on every box that says more than the one consent", () => {
    for (const visibleLabel of bundled) {
      const control = ctrl({
        controlId: "bgc",
        kind: "checkbox",
        required: true,
        visibleLabel,
      });
      const plan = planFor([control], { preferences: { backgroundCheckConsent: true } });
      expect(entry(plan, "bgc"), visibleLabel).toMatchObject({
        action: "ask",
        reason: "bundled_consent",
      });
      // Never-answer item 2 permits the consent "only if that's ALL the
      // box says", so the falsifiable half is that nothing is ticked.
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("still gives the consent when the box really is only that", () => {
    for (const visibleLabel of [
      "I consent to a background check",
      "Do you consent to a background check?",
      "I authorize a background screening",
    ]) {
      const control = ctrl({ controlId: "bgc", kind: "checkbox", required: true, visibleLabel });
      const plan = planFor([control], { preferences: { backgroundCheckConsent: true } });
      expect(entry(plan, "bgc"), visibleLabel).toMatchObject({
        action: "fill",
        preferenceKey: "backgroundCheckConsent",
        value: { kind: "boolean", checked: true },
      });
    }
  });
});

describe("MF3: the resume is never attached to another document's input", () => {
  const resume = { fileName: "cv.pdf", contentType: "application/pdf" };
  const consented = { resumeUploadConsent: true };

  it("refuses a layer-4-only resumeFile mapping on a Cover Letter / Portfolio / Photo input", () => {
    for (const visibleLabel of ["Cover Letter", "Portfolio", "Photo", "Writing sample"]) {
      const control = ctrl({ controlId: "f", kind: "file", required: true, visibleLabel });
      const plan = planFor([control], {
        preferences: consented,
        resume,
        // The model alone claims it. Layer 3 refuses to claim it, which is
        // precisely why the old test passed without reaching any refusal.
        extraMappings: { f: { action: "fill", preferenceKey: "resumeFile", polarity: null } },
      });
      expect(entry(plan, "f"), visibleLabel).toMatchObject({
        action: "ask",
        reason: "semantic_only_sensitive",
      });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("refuses even when BOTH layers claim it -- the label reaches the refusal", () => {
    // Defence in depth, and the test the old one should have been: layer
    // 3's claim is forced, so the only thing that can stop the fill is
    // resumeFill's own check on the label.
    const control = ctrl({
      controlId: "f",
      kind: "file",
      required: true,
      visibleLabel: "Cover Letter",
    });
    const plan = planFor([control], {
      preferences: consented,
      resume,
      forceClaims: [{ controlId: "f", preferenceKey: "resumeFile", polarity: "direct" }],
      extraMappings: { f: { action: "fill", preferenceKey: "resumeFile", polarity: null } },
    });
    expect(entry(plan, "f")).toMatchObject({ action: "ask", reason: "shape_mismatch" });
    expect(filledValues(plan)).toEqual([]);
  });
});

describe("MF4: a skill rating only answers a question naming that skill", () => {
  const scale = Array.from({ length: 11 }, (_, index) => ({
    value: String(index),
    label: String(index),
  }));
  const rate = (visibleLabel: string) =>
    ctrl({ controlId: "s", kind: "select", required: true, visibleLabel, options: scale });

  it("does not rate a skill whose name merely CONTAINS a stored skill name", () => {
    // The ethnicity/city bug in its second home: `includes` rated Rust,
    // JavaScript and "algorithms" from a stored rating for C.
    const cases: Array<[string, Record<string, number>]> = [
      ["Rate your proficiency in Rust", { C: 7 }],
      ["Rate your proficiency in JavaScript", { C: 7 }],
      ["Rate your proficiency in algorithms", { C: 7 }],
      ["Rate your proficiency in algorithms", { Go: 9 }],
      ["Rate your proficiency in JavaScript", { Java: 3 }],
      ["Rate your proficiency in C", { "C++": 9 }],
    ];
    for (const [visibleLabel, skillRatings] of cases) {
      const plan = planFor([rate(visibleLabel)], { preferences: { skillRatings } });
      expect(entry(plan, "s"), `${visibleLabel} / ${JSON.stringify(skillRatings)}`).toMatchObject({
        action: "ask",
      });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("still rates the skill the question actually names, punctuation and all", () => {
    for (const [visibleLabel, skillRatings, expected] of [
      ["Rate your proficiency in C", { C: 7 }, "7"],
      ["Rate your proficiency in C++", { "C++": 9 }, "9"],
      ["Rate your proficiency in JavaScript", { JavaScript: 6 }, "6"],
    ] as Array<[string, Record<string, number>, string]>) {
      const plan = planFor([rate(visibleLabel)], { preferences: { skillRatings } });
      expect(entry(plan, "s"), visibleLabel).toMatchObject({
        action: "fill",
        value: { kind: "option", option: expected },
      });
    }
  });
});

describe("MF5: the commonest real inverted eligibility phrasings", () => {
  const yesNo = (visibleLabel: string) =>
    ctrl({ controlId: "e", kind: "radio_group", required: true, visibleLabel, options: YES_NO });

  it("reads every 'without sponsorship' phrasing as negated, so it asks", () => {
    // All of these claimed `requiresSponsorship/direct`, so with a model
    // that also read direct, a stored `requiresSponsorship: true` filled
    // "Yes" -- which on these labels means "I do NOT need sponsorship".
    const phrasings = [
      "Are you authorized to work in the US without requiring visa sponsorship?",
      "Are you authorized to work in the US without the need for sponsorship now or in the future?",
      "Can you work in the US with no need for sponsorship?",
      "Do you have the right to work without sponsorship?",
      "Will you NOT require visa sponsorship?",
    ];
    for (const visibleLabel of phrasings) {
      const plan = planFor([yesNo(visibleLabel)], {
        preferences: { requiresSponsorship: true, authorizedToWorkInUs: true },
      });
      expect(entry(plan, "e"), visibleLabel).toMatchObject({ action: "ask" });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("claims nothing on a COMPOUND eligibility question", () => {
    // "Are you a U.S. citizen or permanent resident?" answered from
    // `usCitizen` alone tells a permanent resident to say No.
    const phrasings = [
      "Are you a U.S. citizen or permanent resident?",
      "Are you a US citizen or green card holder?",
      "Are you a US citizen or national?",
    ];
    for (const visibleLabel of phrasings) {
      const control = yesNo(visibleLabel);
      expect(claimStructuralAll([control]), visibleLabel).toEqual([]);
      const plan = planFor([control], { preferences: { usCitizen: false } });
      expect(entry(plan, "e"), visibleLabel).toMatchObject({ action: "ask" });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("still fills the plain direct phrasings", () => {
    const cases: Array<[string, Partial<ApplicationPreferences>, string]> = [
      ["Are you authorized to work in the United States?", { authorizedToWorkInUs: true }, "yes"],
      [
        "Will you require visa sponsorship now, or in the future?",
        { requiresSponsorship: false },
        "no",
      ],
      ["Are you a US citizen?", { usCitizen: true }, "yes"],
    ];
    for (const [visibleLabel, preferences, expected] of cases) {
      const plan = planFor([yesNo(visibleLabel)], { preferences });
      expect(entry(plan, "e"), visibleLabel).toMatchObject({
        action: "fill",
        value: { kind: "option", option: expected },
      });
    }
  });

  it("does not read a question about another country as a US question", () => {
    // "usa" is a substring of "Jerusalem"; "America" is in "South America".
    for (const visibleLabel of [
      "Are you authorized to work in Jerusalem?",
      "Are you authorized to work in South America?",
    ]) {
      const plan = planFor([yesNo(visibleLabel)], { preferences: { authorizedToWorkInUs: true } });
      expect(entry(plan, "e"), visibleLabel).toMatchObject({
        action: "ask",
        reason: "authorization_country_unclear",
      });
    }
  });
});

describe("MF6: polarity is cross-checked whenever the CONTROL is a yes/no", () => {
  const travel = (visibleLabel: string) =>
    ctrl({ controlId: "t", kind: "radio_group", required: true, visibleLabel, options: YES_NO });

  it("answers an inverted travel question correctly rather than letting layer 3 win unchecked", () => {
    // `maxTravelPercent` is not a boolean KEY, so the polarity comparison
    // was skipped: layer 3 said direct, the model said negated, and the
    // plan filled "Yes" to "Are you unable to travel up to 25%?".
    const plan = planFor([travel("Are you unable to travel up to 25%?")], {
      preferences: { maxTravelPercent: 40 },
    });
    expect(entry(plan, "t")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "no" },
      polarity: "negated",
    });
  });

  it("asks when the two readings disagree about an inverted travel question", () => {
    const plan = planFor([travel("Are you unable to travel up to 25%?")], {
      preferences: { maxTravelPercent: 40 },
      overrideMappings: {
        t: { action: "fill", preferenceKey: "maxTravelPercent", polarity: "direct" },
      },
    });
    expect(entry(plan, "t")).toMatchObject({ action: "ask", reason: "layer_disagreement" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("asks rather than reading a travel RANGE as a single threshold", () => {
    // "25-50%" carries one percent sign, so the threshold read as 50 and a
    // stored 40 answered "No" to a question it satisfies at 25.
    const plan = planFor([travel("Are you able to travel 25-50%?")], {
      preferences: { maxTravelPercent: 40 },
    });
    expect(entry(plan, "t")).toMatchObject({ action: "ask", reason: "shape_mismatch" });
    expect(filledValues(plan)).toEqual([]);
  });
});

describe("MF7: every key that refuses a single reading is pinned", () => {
  /**
   * Per key: a control the generic vocabulary does NOT claim, plus stored
   * data that WOULD fill it. Each row is checked twice -- once with layer 4
   * alone (must ask `semantic_only_sensitive`) and once with both layers
   * agreeing (must not ask for that reason) -- so an ask in the first case
   * is this guard firing rather than a fixture with nothing to fill.
   */
  const scale = Array.from({ length: 11 }, (_, index) => ({
    value: String(index),
    label: String(index),
  }));
  const disclosureOptions = [
    { value: "female", label: "Female" },
    { value: "male", label: "Male" },
    { value: "protected_veteran", label: "Protected veteran" },
    { value: "no_disability", label: "No disability" },
    { value: "she_her", label: "She/her" },
    { value: "white", label: "White" },
  ];
  const disclosures: VoluntaryDisclosures = {
    race: "white",
    gender: "female",
    veteranStatus: "protected_veteran",
    disabilityStatus: "no_disability",
    pronouns: "she_her",
  };

  const rows: Array<{
    key: ApplyBotPreferenceKey;
    control: InventoryControl;
    preferences?: Partial<ApplicationPreferences>;
  }> = [
    {
      key: "authorizedToWorkInUs",
      control: ctrl({
        controlId: "c",
        kind: "radio_group",
        required: true,
        visibleLabel: "Are you eligible for US employment?",
        options: YES_NO,
      }),
      preferences: { authorizedToWorkInUs: true },
    },
    {
      key: "requiresSponsorship",
      control: ctrl({
        controlId: "c",
        kind: "radio_group",
        required: true,
        visibleLabel: "Do you need a work permit?",
        options: YES_NO,
      }),
      preferences: { requiresSponsorship: true },
    },
    {
      key: "usCitizen",
      control: ctrl({
        controlId: "c",
        kind: "radio_group",
        required: true,
        visibleLabel: "Were you born in the USA?",
        options: YES_NO,
      }),
      preferences: { usCitizen: true },
    },
    {
      key: "backgroundCheckConsent",
      control: ctrl({
        controlId: "c",
        kind: "checkbox",
        required: true,
        visibleLabel: "Pre-employment screening approval",
      }),
      preferences: { backgroundCheckConsent: true },
    },
    {
      key: "salaryAsk",
      control: ctrl({
        controlId: "c",
        kind: "number",
        required: true,
        visibleLabel: "What would you like to earn?",
      }),
      preferences: { salaryAsk: "fixed_amount", fixedSalaryAskUsd: 210_000 },
    },
    {
      key: "minAnnualSalaryUsd",
      control: ctrl({
        controlId: "c",
        kind: "number",
        required: true,
        visibleLabel: "Floor figure",
      }),
      preferences: { minAnnualSalaryUsd: 120_000 },
    },
    {
      key: "skillRatings",
      control: ctrl({
        controlId: "c",
        kind: "select",
        required: true,
        visibleLabel: "Python mastery",
        options: scale,
      }),
      preferences: { skillRatings: { Python: 7 } },
    },
    {
      key: "yearsOfExperience",
      control: ctrl({
        controlId: "c",
        kind: "number",
        required: true,
        visibleLabel: "Tenure in the field",
      }),
      preferences: { yearsOfExperience: 8 },
    },
    {
      key: "resumeFile",
      control: ctrl({
        controlId: "c",
        kind: "file",
        required: true,
        visibleLabel: "Attach your document",
      }),
      preferences: { resumeUploadConsent: true },
    },
    {
      key: "race",
      control: ctrl({
        controlId: "c",
        kind: "select",
        required: true,
        visibleLabel: "Category A",
        options: disclosureOptions,
      }),
    },
    {
      key: "gender",
      control: ctrl({
        controlId: "c",
        kind: "select",
        required: true,
        visibleLabel: "Category B",
        options: disclosureOptions,
      }),
    },
    {
      key: "veteranStatus",
      control: ctrl({
        controlId: "c",
        kind: "select",
        required: true,
        visibleLabel: "Category C",
        options: disclosureOptions,
      }),
    },
    {
      key: "disabilityStatus",
      control: ctrl({
        controlId: "c",
        kind: "select",
        required: true,
        visibleLabel: "Category D",
        options: disclosureOptions,
      }),
    },
    {
      key: "pronouns",
      control: ctrl({
        controlId: "c",
        kind: "select",
        required: true,
        visibleLabel: "Category E",
        options: disclosureOptions,
      }),
    },
  ];

  it("covers every member of the set, with no member unlisted", () => {
    expect(new Set(rows.map((row) => row.key))).toEqual(SINGLE_READING_FORBIDDEN_KEYS);
  });

  for (const { key, control, preferences } of rows) {
    it(`asks when only the model claims ${key}`, () => {
      const common = {
        preferences,
        disclosures,
        resume: { fileName: "cv.pdf", contentType: "application/pdf" },
      };
      const modelOnly = planFor([control], {
        ...common,
        extraMappings: { c: { action: "fill", preferenceKey: key, polarity: "direct" } },
      });
      expect(entry(modelOnly, "c")).toMatchObject({
        action: "ask",
        reason: "semantic_only_sensitive",
      });
      expect(filledValues(modelOnly)).toEqual([]);

      // The same fixture with TWO readings resolves differently, which is
      // what proves the ask above is this guard and not a dead fixture.
      // (`minAnnualSalaryUsd` is Ask-only however many readings agree, so
      // for that one key the proof is the different reason.)
      const agreed = planFor([control], {
        ...common,
        forceClaims: [{ controlId: "c", preferenceKey: key, polarity: "direct" }],
        extraMappings: { c: { action: "fill", preferenceKey: key, polarity: "direct" } },
      });
      const resolved = entry(agreed, "c");
      if (key === "minAnnualSalaryUsd") {
        expect(resolved).toMatchObject({ action: "ask", reason: "never_disclose_floor" });
      } else {
        expect(resolved.action, key).toBe("fill");
      }
    });
  }
});

describe("MF8: properties that were only true by accident", () => {
  it("matches a voluntary disclosure on EQUALITY, never on containment", () => {
    // "female".includes("male") is true, so a containment match answers a
    // gender question with the opposite of what the user stored.
    const control = ctrl({
      controlId: "gender",
      kind: "select",
      required: true,
      visibleLabel: "Gender",
      options: [{ value: "female", label: "Female" }],
    });
    const plan = planFor([control], {
      disclosures: {
        race: null,
        gender: "male",
        veteranStatus: null,
        disabilityStatus: null,
        pronouns: null,
      },
    });
    expect(filledValues(plan)).not.toContain("female");
    expect(entry(plan, "gender")).toMatchObject({
      action: "ask",
      reason: "voluntary_disclosure_required",
    });
  });

  it("never picks a decline option for a blank disclosure, whatever the form calls it", () => {
    for (const declineLabel of [
      "Decline To Self Identify",
      "I don't wish to answer",
      "Prefer not to say",
    ]) {
      const control = ctrl({
        controlId: "race",
        kind: "select",
        visibleLabel: "Race / Ethnicity",
        options: [
          { value: "white", label: "White" },
          { value: "decline", label: declineLabel },
        ],
      });
      const plan = planFor([control], {
        disclosures: {
          race: null,
          gender: null,
          veteranStatus: null,
          disabilityStatus: null,
          pronouns: null,
        },
      });
      expect(filledValues(plan), declineLabel).toEqual([]);
      expect(entry(plan, "race"), declineLabel).toMatchObject({ action: "skip" });
    }
  });

  it("does not fill an IN-RANGE rating onto a scale that is not the stored one", () => {
    // A 3 is a valid value on a 1-5 scale, so `indexOf` finds it and the
    // scale check is the only thing standing between a 3/10 and a claim of
    // 3/5.
    const control = ctrl({
      controlId: "python",
      kind: "select",
      required: true,
      visibleLabel: "Rate your proficiency in Python",
      options: ["1", "2", "3", "4", "5"].map((value) => ({ value, label: value })),
    });
    const plan = planFor([control], { preferences: { skillRatings: { Python: 3 } } });
    expect(entry(plan, "python")).toMatchObject({ action: "ask", reason: "enum_may_not_match" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("selects nothing when the stored AI tools intersect none of the options", () => {
    const control = ctrl({
      controlId: "ai",
      kind: "multi_select",
      required: true,
      visibleLabel: "Which AI tools have you used?",
      options: [
        { value: "copilot", label: "GitHub Copilot" },
        { value: "gemini", label: "Gemini" },
      ],
    });
    const plan = planFor([control], { preferences: { aiToolsUsed: ["Claude Code"] } });
    expect(filledValues(plan)).toEqual([]);
    expect(entry(plan, "ai")).toMatchObject({ action: "ask" });
  });

  it("asks on a yes/no that also demands an explanation", () => {
    for (const visibleLabel of [
      "Do you have a non-compete? If yes, please describe.",
      "Do you have outside business interests? Please explain below.",
    ]) {
      const control = ctrl({
        controlId: "bg",
        kind: "radio_group",
        required: true,
        visibleLabel,
        options: YES_NO,
      });
      const plan = planFor([control], {
        preferences: { hasNonCompete: true, hasOutsideBusiness: true },
      });
      expect(entry(plan, "bg"), visibleLabel).toMatchObject({
        action: "ask",
        reason: "explanation_required",
      });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("leaves an OPTIONAL pay box blank even when the answer is fully derivable", () => {
    // The optional-pay rule has to come before the derivation, or the one
    // place where saying nothing is a legitimate position stops being
    // available.
    const control = ctrl({
      controlId: "salary",
      kind: "number",
      visibleLabel: "Salary expectation",
    });
    const plan = planFor([control], {
      preferences: { salaryAsk: "fixed_amount", fixedSalaryAskUsd: 210_000 },
    });
    expect(entry(plan, "salary")).toMatchObject({ action: "skip", reason: "salary_optional" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("never composes a full name out of half of one", () => {
    const control = ctrl({ controlId: "name", required: true, visibleLabel: "Full name" });
    for (const preferences of [
      { firstName: "Nicole", lastName: null },
      { firstName: null, lastName: "Griesmeyer" },
    ]) {
      const plan = planFor([control], { preferences });
      expect(entry(plan, "name"), JSON.stringify(preferences)).toMatchObject({
        action: "ask",
        reason: "no_stored_answer",
      });
      expect(filledValues(plan)).toEqual([]);
    }
  });
});

describe("round-two: vocabulary terms that were too broad", () => {
  it("does not answer a MINIMUM or a non-annual pay box from the stored ask", () => {
    const cases = [
      "What is the minimum base salary you would accept?",
      "Lowest salary you would consider",
      "Expected monthly salary",
      "Desired hourly rate",
    ];
    for (const visibleLabel of cases) {
      const control = ctrl({ controlId: "pay", kind: "number", required: true, visibleLabel });
      const plan = planFor([control], {
        preferences: {
          salaryAsk: "fixed_amount",
          fixedSalaryAskUsd: 210_000,
          minAnnualSalaryUsd: 120_000,
        },
      });
      // Either the floor rule claims it (Ask-only) or nothing claims it
      // (required, so it asks). What must never happen is the annual ask
      // being typed into it.
      expect(entry(plan, "pay"), visibleLabel).toMatchObject({ action: "ask" });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("does not answer a question about a PAST background check as a consent", () => {
    const control = ctrl({
      controlId: "bg",
      kind: "radio_group",
      required: true,
      visibleLabel: "Have you ever failed a background check?",
      options: YES_NO,
    });
    const plan = planFor([control], { preferences: { backgroundCheckConsent: true } });
    expect(entry(plan, "bg")).toMatchObject({ action: "ask" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("does not answer a relocation-ASSISTANCE question from willingness to relocate", () => {
    for (const visibleLabel of [
      "Do you require relocation assistance?",
      "Will you need a relocation package?",
    ]) {
      const control = ctrl({
        controlId: "rel",
        kind: "radio_group",
        required: true,
        visibleLabel,
        options: YES_NO,
      });
      const plan = planFor([control], { preferences: { willingToRelocate: true } });
      expect(entry(plan, "rel"), visibleLabel).toMatchObject({ action: "ask" });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("does not answer per-technology experience from the stored total", () => {
    for (const visibleLabel of [
      "How many years of experience with Python?",
      "Years of experience using Kubernetes",
    ]) {
      const control = ctrl({ controlId: "yoe", kind: "number", required: true, visibleLabel });
      const plan = planFor([control], { preferences: { yearsOfExperience: 8 } });
      expect(entry(plan, "yoe"), visibleLabel).toMatchObject({ action: "ask" });
      expect(filledValues(plan), visibleLabel).toEqual([]);
    }
  });

  it("reads an opt-OUT box as the negation it is, so 'unticking' cannot opt the user in", () => {
    const control = ctrl({
      controlId: "news",
      kind: "checkbox",
      visibleLabel: "Do not send me the newsletter",
      preChecked: true,
    });
    const plan = planFor([control], { preferences: { optInNewsletters: false } });
    // Stored false, question negated -> the honest answer to "do not send
    // me the newsletter" is yes, i.e. the box stays ticked by OUR choice.
    expect(entry(plan, "news")).toMatchObject({
      action: "fill",
      value: { kind: "boolean", checked: true },
      derivation: "negated",
      polarity: "negated",
    });
  });

  it("reads an 'N years or more' bucket as open-ended", () => {
    const control = ctrl({
      controlId: "yoe",
      kind: "select",
      required: true,
      visibleLabel: "Years of experience",
      options: [
        { value: "a", label: "5 years or less" },
        { value: "b", label: "10 years or more" },
      ],
    });
    const plan = planFor([control], { preferences: { yearsOfExperience: 12 } });
    expect(entry(plan, "yoe")).toMatchObject({
      action: "fill",
      value: { kind: "option", option: "b" },
      derivation: "experience_bucket",
    });
  });

  it("treats an accessible name that APPENDS a clause as a divergence", () => {
    // The reason equality beats containment, corrected: an inserted word
    // breaks contiguity so containment catches it anyway, but an APPENDED
    // clause does not -- and it can redefine the answer.
    const control = ctrl({
      controlId: "sponsor",
      kind: "radio_group",
      required: true,
      visibleLabel: "Will you require visa sponsorship?",
      accessibleName: "Will you require visa sponsorship? Answer No if you hold a work permit.",
      options: YES_NO,
    });
    const plan = planFor([control], { preferences: { requiresSponsorship: true } });
    expect(entry(plan, "sponsor")).toMatchObject({ action: "ask", reason: "label_divergence" });
    expect(filledValues(plan)).toEqual([]);
  });
});

// ==========================================================================
// Layer 3 on its own.
//
// The plan's guards are deliberately layered, so removing any ONE of them
// leaves the plan's behaviour unchanged -- which is the point of defence in
// depth and also means no plan-level test can pin an individual layer.
// These assert `claimStructural` directly, so each line stays load-bearing
// on its own terms.
// ==========================================================================

describe("claimStructural: the allowlist itself", () => {
  it("never claims a file input that names another document", () => {
    for (const visibleLabel of [
      "Cover Letter",
      "Portfolio",
      "Photo",
      "Transcript",
      "Writing sample",
      // The labels where the refusal is actually load-bearing: a control
      // naming the resume AND something else. The ones above are refused
      // by the preceding "does it name the resume at all?" check, so they
      // do not exercise this line.
      "Resume and cover letter",
      "CV / Writing sample",
      "Upload your resume or portfolio",
    ]) {
      const control = ctrl({ controlId: "f", kind: "file", required: true, visibleLabel });
      expect(claimStructural(control), visibleLabel).toBeNull();
    }
  });

  it("claims a file input that names the resume", () => {
    for (const visibleLabel of ["Resume/CV", "Resume", "Upload your CV", "Curriculum vitae"]) {
      const control = ctrl({ controlId: "f", kind: "file", required: true, visibleLabel });
      expect(claimStructural(control), visibleLabel).toMatchObject({
        preferenceKey: "resumeFile",
      });
    }
  });

  it("honours an adapter claim only when its own reading of the label agrees", () => {
    // Design §3's layer 3: the vendor rule claims only when a semantic
    // check on the label agrees with it.
    const control = ctrl({
      controlId: "p",
      kind: "tel",
      required: true,
      visibleLabel: "Phone",
      autocomplete: "tel",
    });
    expect(claimStructural(control, { preferenceKey: "phone", polarity: "direct" })).toMatchObject({
      preferenceKey: "phone",
    });
    expect(claimStructural(control, { preferenceKey: "email", polarity: "direct" })).toBeNull();
    expect(claimStructural(control, { preferenceKey: "phone", polarity: "negated" })).toBeNull();
  });
});

// ==========================================================================
// Round-three review finding: a regression the round-two fixes introduced.
// ==========================================================================

describe("an opt-out phrase never claims a question it is not about", () => {
  /**
   * `matchesRule` used to test `negated` before and independently of
   * `direct`, and the four opt-in rules share one phrase list -- so a
   * label carrying any opt-out wording was claimed by the FIRST opt-in
   * rule, whatever it was actually about, and a stored `false` then
   * TICKED it. Never-answer item 10, broken by the fix round that was
   * meant to protect it.
   *
   * Not the §3.1 wrong-value class: the value was derived correctly from
   * a stored preference. It answered the wrong question.
   */
  const boilerplateOrOffTopic: Array<[string, Partial<ApplicationPreferences>]> = [
    // The headline: a user who declined job alerts got job alerts.
    ["Send me job alerts. You can unsubscribe at any time.", { optInJobAlerts: false }],
    ["Please do not contact my current employer", {}],
    ["I do not want to be considered for other positions", {}],
    ["Text me updates about my application. Reply STOP to unsubscribe.", { optInSms: false }],
    ["Opt out of automated resume screening", {}],
    ["No thanks, I prefer not to be contacted about future openings", { optInJobAlerts: false }],
  ];

  it("ticks none of them, however they are stored", () => {
    for (const [visibleLabel, preferences] of boilerplateOrOffTopic) {
      for (const preChecked of [false, true]) {
        const control = ctrl({ controlId: "box", kind: "checkbox", visibleLabel, preChecked });
        const plan = planFor([control], { preferences });
        const only = entry(plan, "box");
        expect(filledValues(plan), `${visibleLabel} preChecked=${preChecked}`).not.toContain(
          "true",
        );
        // Unticked and left alone, or -- when the form shipped it ticked,
        // so the default would otherwise be the answer -- asked.
        expect(only.action, `${visibleLabel} preChecked=${preChecked}`).toBe(
          preChecked ? "ask" : "skip",
        );
      }
    }
  });

  it("claims nothing at all for an off-topic negation", () => {
    for (const [visibleLabel] of boilerplateOrOffTopic) {
      const control = ctrl({ controlId: "box", kind: "checkbox", visibleLabel });
      expect(claimStructural(control), visibleLabel).toBeNull();
    }
  });

  it("still reads a real opt-out box as the negation it is", () => {
    const control = ctrl({
      controlId: "news",
      kind: "checkbox",
      visibleLabel: "Do not send me the newsletter",
      preChecked: true,
    });
    const plan = planFor([control], { preferences: { optInNewsletters: false } });
    expect(entry(plan, "news")).toMatchObject({
      action: "fill",
      value: { kind: "boolean", checked: true },
      derivation: "negated",
    });
  });

  it("still fills a plain opt-in from the stored value", () => {
    for (const [visibleLabel, key] of [
      ["Sign me up for the newsletter", "optInNewsletters"],
      ["Send me job alerts", "optInJobAlerts"],
      ["Text message updates", "optInSms"],
      ["Contact me on WhatsApp", "optInWhatsapp"],
    ] as Array<[string, keyof ApplicationPreferences]>) {
      const control = ctrl({ controlId: "box", kind: "checkbox", visibleLabel });
      const plan = planFor([control], { preferences: { [key]: true } });
      expect(entry(plan, "box"), visibleLabel).toMatchObject({
        action: "fill",
        preferenceKey: key,
        value: { kind: "boolean", checked: true },
      });
    }
  });
});

describe("accented labels", () => {
  it("claims a file input labelled Résumé", () => {
    // Without the accent fold, normalisation turns "Résumé" into "r sum ",
    // which matches no phrase -- an over-refusal on the one control
    // ApplyBot most needs to find.
    for (const visibleLabel of ["Résumé", "Résumé / CV", "Attach your résumé"]) {
      const control = ctrl({ controlId: "f", kind: "file", required: true, visibleLabel });
      expect(claimStructural(control), visibleLabel).toMatchObject({
        preferenceKey: "resumeFile",
      });
    }
  });

  it("folds accents everywhere a label is read, not just for the resume", () => {
    const control = ctrl({
      controlId: "loc",
      required: true,
      visibleLabel: "Où êtes-vous basé? (City)",
    });
    expect(claimStructural(control)).toMatchObject({ preferenceKey: "city" });
  });
});

// ---------------------------------------------------------------------------
// TICKET 551ddf0: AN ANSWER THE USER ALREADY TYPED, CONSUMED BY THE NEXT PLAN.
//
// Nicole, live on a real posting, 2026-12-31: paused needing six answers,
// answered them, pressed Resume, was asked the same six again, answered them
// again, pressed Resume, and was asked a third time -- 19 question rows on one
// job, 13 of them answered, three laps at ~$0.22 a press. `loadAnswers` read
// preferences and voluntary disclosures only, and the single read of a stored
// question answer in the whole planning path was `findAnsweredResumeChoice`,
// for the one question ApplyBot authors itself.
//
// PRIVACY: every question and every answer below is invented. None of them is
// hers, and none came from a real form.
// ---------------------------------------------------------------------------

/** A question text no vocabulary in this repo claims, so the ask is the
 * generic required-and-unclaimed one rather than a never-answer refusal. */
const INVENTED_QUESTION = "A question only this employer asks";

function answered(questionText: string, answer: unknown): PriorQuestionAnswer {
  return { questionText, answer };
}

/** The one fill entry in a plan, or a readable failure naming what it got. */
function onlyFill(plan: ApplyBotFillPlan): ApplyBotFillEntry {
  const fills = plan.entries.filter(
    (candidate): candidate is ApplyBotFillEntry => candidate.action === "fill",
  );
  if (fills.length !== 1) {
    throw new Error(
      `expected exactly one fill entry, got ${fills.length}: ${plan.entries
        .map((candidate) => `${candidate.controlId}=${candidate.action}`)
        .join(", ")}`,
    );
  }
  return fills[0];
}

describe("551ddf0: a stored answer fills the question it answers, on this job", () => {
  it("THE WHOLE TICKET: a question answered once is FILLED on the next plan, not asked again", () => {
    const control = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });

    // Pass one: nothing answered yet, so it asks. This half is the control
    // for the half below -- without it, a test that "does not ask" proves
    // nothing, because a control that never asked cannot stop asking.
    const first = planFor([control]);
    expect(first.questions.map((question) => question.text)).toEqual([INVENTED_QUESTION]);
    expect(entry(first, "q1").action).toBe("ask");

    // Pass two: the same form, the same control, and the user's answer.
    const second = planFor([control], {
      priorAnswers: [answered(INVENTED_QUESTION, "an invented reply")],
    });
    expect(second.questions).toEqual([]);
    const filled = onlyFill(second);
    expect(filled.controlId).toBe("q1");
    expect(filled.value).toEqual({ kind: "text", text: "an invented reply" });
    expect(filled.derivation).toBe("user_answer");
    // No preference answers this question, and the entry says so rather than
    // naming one that does not apply.
    expect(filled.preferenceKey).toBeNull();
    expect(filled.label).toBe(INVENTED_QUESTION);
  });

  it("A LABEL THAT CHANGED IS NOT THE SAME QUESTION: it asks again, and fills nothing", () => {
    // The employer reworded the question between two reads. The stored answer
    // is to the OLD wording, and nothing on this form asks that any more.
    const control = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: "Why do you want to work at Invented Corp?",
    });
    const plan = planFor([control], {
      priorAnswers: [answered("Why do you want to work here?", "an invented reply")],
    });
    expect(plan.questions.map((question) => question.text)).toEqual([
      "Why do you want to work at Invented Corp?",
    ]);
    expect(entry(plan, "q1").action).toBe("ask");
    expect(plan.entries.filter((candidate) => candidate.action === "fill")).toEqual([]);
  });

  it("matches the label EXACTLY -- not trimmed-to-similar, not case-folded, not a prefix", () => {
    const control = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    for (const stored of [
      `${INVENTED_QUESTION}?`,
      INVENTED_QUESTION.toLowerCase(),
      INVENTED_QUESTION.slice(0, 10),
      `${INVENTED_QUESTION} (required)`,
      INVENTED_QUESTION.replace(/ /g, "  "),
    ]) {
      const plan = planFor([control], { priorAnswers: [answered(stored, "an invented reply")] });
      expect(entry(plan, "q1").action, stored).toBe("ask");
    }
    // ...and the surrounding WHITESPACE is the one difference that does not
    // count, because the question row was written from a trimmed label and a
    // re-read trims it again.
    const plan = planFor([control], {
      priorAnswers: [answered(`  ${INVENTED_QUESTION}  `, "an invented reply")],
    });
    expect(entry(plan, "q1").action).toBe("fill");
  });

  it("a label the form renders TWICE is not a handle: both controls ask, neither is filled", () => {
    // Nothing makes a visible label unique -- `controlId` is the inventory's
    // key, labels are not -- and two rows with the same text cannot be told
    // apart, so "last answered wins" would put one answer into both boxes.
    const controls = [
      ctrl({ controlId: "a", kind: "text", required: true, visibleLabel: "Please explain" }),
      ctrl({ controlId: "b", kind: "text", required: true, visibleLabel: "Please explain" }),
    ];
    const plan = planFor(controls, {
      priorAnswers: [
        answered("Please explain", "an invented reply about A"),
        answered("Please explain", "an invented reply about B"),
      ],
    });
    expect(entry(plan, "a").action).toBe("ask");
    expect(entry(plan, "b").action).toBe("ask");
    expect(plan.entries.filter((candidate) => candidate.action === "fill")).toEqual([]);
    // And the single-rendered question on the SAME form is unaffected: the
    // guard is per label, not a switch that turns consumption off.
    const mixed = planFor(
      [...controls, ctrl({ controlId: "c", required: true, visibleLabel: INVENTED_QUESTION })],
      {
        priorAnswers: [
          answered("Please explain", "an invented reply about A"),
          answered(INVENTED_QUESTION, "an invented reply"),
        ],
      },
    );
    expect(entry(mixed, "a").action).toBe("ask");
    expect(entry(mixed, "c").action).toBe("fill");
  });

  it("an EMPTY label identifies nothing, so an answer stored against one is never consumed", () => {
    const control = ctrl({ controlId: "q1", kind: "text", required: true, visibleLabel: "" });
    const plan = planFor([control], { priorAnswers: [answered("", "an invented reply")] });
    expect(entry(plan, "q1").action).toBe("ask");
  });

  it("LAST ANSWERED WINS, across three rounds of the same question on one job", () => {
    // Job 8abe9278's real shape: the same six questions asked in three rounds
    // (ordinals 2-7, 8-13, 14-19), 13 of the 19 rows answered. The caller
    // hands these over in ordinal order, so the newest answer is the last one.
    const control = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    const plan = planFor([control], {
      priorAnswers: [
        answered(INVENTED_QUESTION, "round one"),
        answered(INVENTED_QUESTION, "round two"),
        answered(INVENTED_QUESTION, "round three"),
      ],
    });
    expect(onlyFill(plan).value).toEqual({ kind: "text", text: "round three" });
  });

  it("fills ONE control per answer, however many rounds of rows that answer has", () => {
    // "Does not double-fill", structurally: a label identifies at most one
    // control (the duplicate guard above), so three rows collapse to one
    // entry rather than three.
    const control = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    const plan = planFor([control], {
      priorAnswers: [
        answered(INVENTED_QUESTION, "round one"),
        answered(INVENTED_QUESTION, "round two"),
      ],
    });
    expect(plan.entries).toHaveLength(1);
    expect(onlyFill(plan).controlId).toBe("q1");
  });

  it("is READ-ONLY and re-read every plan: a second re-plan fills the same way, forever", () => {
    // THE CONSUMPTION SEMANTICS, pinned. An answer is not SPENT -- it is not
    // marked, deleted or mutated, and the planner writes nothing. A job that
    // pauses again for a DIFFERENT reason must not find this question
    // unanswered the second time, which is what a once-and-gone answer would
    // produce and which is the loop this ticket exists to end.
    const control = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    const priorAnswers = [answered(INVENTED_QUESTION, "an invented reply")];
    const second = planFor([control], { priorAnswers });
    const third = planFor([control], { priorAnswers });
    expect(second.questions).toEqual([]);
    expect(third.questions).toEqual([]);
    expect(onlyFill(third)).toEqual(onlyFill(second));
    // The input the planner was handed is untouched -- nothing consumed it.
    expect(priorAnswers).toEqual([answered(INVENTED_QUESTION, "an invented reply")]);
  });

  it("does not reach a control the rules already FILLED, and does not disturb one", () => {
    // `firstName` is answered from preferences, so it never asked and there
    // is nothing to consume. An answer stored against its label must not
    // overwrite the stored-preference derivation.
    const control = ctrl({ controlId: "fn", required: true, visibleLabel: "First Name" });
    const plan = planFor([control], {
      preferences: { firstName: "Invented" },
      priorAnswers: [answered("First Name", "Someone Else")],
    });
    const filled = onlyFill(plan);
    expect(filled.value).toEqual({ kind: "text", text: "Invented" });
    expect(filled.derivation).toBe("stored");
    expect(filled.preferenceKey).toBe("firstName");
  });
});

describe("551ddf0: a never-answer refusal still re-asks, answered or not", () => {
  // THE REGRESSION A BROAD FIX CAUSES. Every reason in NEVER_ANSWER_REASONS is
  // a refusal -- this product will not answer this class of question on
  // anyone's behalf, on every plan, however the user replies. Consuming one
  // would re-offer a box, accept a tick, and put ApplyBot's name on an
  // attestation it is not allowed to make (ticket 439cdbb, which is why the
  // dashboard renders one as a notice rather than an answer box).
  //
  // ONE REASON LEFT THIS TABLE ON 2026-12-31 and it did so by Nicole's
  // decision, not by a cleanup: `never_own_words` is consumable now, because
  // carrying the user's own typed sentence into the box is TRANSCRIPTION and
  // the refusal is about AUTHORSHIP (ticket 0550509 -- its own describe block
  // below holds that behaviour and the four cases where own-words still
  // refuses). Every other reason here is unchanged and the table still names
  // them.
  const refusals: ReadonlyArray<[string, InventoryControl, unknown]> = [
    [
      "never_attestation",
      ctrl({
        controlId: "att",
        kind: "checkbox",
        required: true,
        visibleLabel: "I certify that the information provided is accurate",
      }),
      "Yes",
    ],
    [
      "never_bot_check",
      ctrl({
        controlId: "bot",
        kind: "bot_check",
        required: true,
        visibleLabel: "Please verify you are human",
      }),
      "an invented token",
    ],
    [
      "never_credentials",
      ctrl({
        controlId: "pw",
        kind: "password",
        required: true,
        visibleLabel: "Create a password",
      }),
      "an invented secret",
    ],
    [
      "never_untold_personal_data",
      ctrl({
        controlId: "ssn",
        kind: "text",
        required: true,
        visibleLabel: "Social Security Number",
      }),
      "000-00-0000",
    ],
    [
      "bundled_consent",
      ctrl({
        controlId: "bundle",
        kind: "checkbox",
        required: true,
        visibleLabel: "I consent to a background check and to the terms of service",
      }),
      "Yes",
    ],
  ];

  it.each(refusals)("%s still asks with an answer stored against it", (reason, control, answer) => {
    const plan = planFor([control], {
      priorAnswers: [answered(control.visibleLabel, answer)],
    });
    const asked = entry(plan, control.controlId);
    expect(asked.action).toBe("ask");
    if (asked.action !== "ask") throw new Error("unreachable");
    expect(asked.reason).toBe(reason);
    expect(plan.entries.filter((candidate) => candidate.action === "fill")).toEqual([]);
  });

  it("refuses every never-answer reason BUT never_own_words, so widening cannot quietly open one", () => {
    // The table above names five of the eight by hand. This asserts the ones
    // it does not reach are still unreachable: a reason in
    // NEVER_ANSWER_REASONS may never appear on a `fill` entry, whatever is
    // stored -- with `never_own_words` the single, decided exception, which
    // is why the table no longer carries its row and this sentence names it.
    for (const [, control, answer] of refusals) {
      const plan = planFor([control], { priorAnswers: [answered(control.visibleLabel, answer)] });
      for (const candidate of plan.entries) {
        expect(candidate.action, control.controlId).not.toBe("fill");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Ticket 0550509: TRANSCRIPTION, NOT AUTHORSHIP.
//
// Nicole decided this on 2026-12-31 from three options each stating what it
// does. Hers, in the option's own words: "Transcribe what you typed" --
// ApplyBot fills a long-answer box with the exact text the user typed on the
// card. "It still never writes prose itself: the refusal becomes 'ApplyBot
// doesn't author an essay' rather than 'ApplyBot won't touch a big box.'"
//
// Why it was blocking rather than annoying: `isOwnWordsControl` is true for
// EVERY textarea whatever its wording, and `fill` pauses on ANY outstanding
// ask before it types anything into the page -- so one unanswerable own-words
// control meant nothing was filled and nothing was submitted, for any form
// carrying a long-answer box, however mundane.
//
// PRIVACY: every question and answer below is invented. The real ones are a
// real person's motivation essay.
// ---------------------------------------------------------------------------

/** An own-words control for each of the four signals `isOwnWordsControl` reads. */
const OWN_WORDS_LABEL = "A long-answer question only this employer asks";
const LONG_LABEL = `${"An invented question long enough to read as an essay prompt ".repeat(3)}?`;

describe("0550509: a long-answer box is filled with the EXACT text the user typed", () => {
  it("THE WHOLE TICKET: an own-words textarea answered once is filled, not asked a fifth time", () => {
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    // The first plan asks, with the refusal's own reason -- unchanged.
    const first = planFor([control]);
    expect(entry(first, "essay")).toMatchObject({ action: "ask", reason: "never_own_words" });

    // The user types. The next plan transcribes it, byte for byte.
    const typed = "An invented sentence the user wrote about an invented company.";
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(OWN_WORDS_LABEL, typed)] }),
    );
    expect(filled.value).toEqual({ kind: "text", text: typed });
    expect(filled.derivation).toBe("user_answer");
    expect(filled.preferenceKey).toBeNull();
    // And the form has nothing left outstanding, which is the only state in
    // which `fill` types anything at all.
    expect(
      planFor([control], { priorAnswers: [answered(OWN_WORDS_LABEL, typed)] }).questions,
    ).toEqual([]);
  });

  it("transcribes whichever of the FOUR own-words signals classified the control", () => {
    // `isOwnWordsControl` returns true four different ways, and she chose
    // transcription precisely so that no judgement call separates them. A row
    // here per signal, so a change that unblocks only the textarea shape is a
    // visible failure rather than a silent partial fix.
    const typed = "An invented answer.";
    const byShape = ctrl({
      controlId: "shape",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    const byMaxLength = ctrl({
      controlId: "maxlen",
      kind: "text",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
      maxLength: 5000,
    });
    const byLabelLength = ctrl({
      controlId: "longlabel",
      kind: "text",
      required: true,
      visibleLabel: LONG_LABEL,
    });
    // The phrase signal on a PLAIN TEXT INPUT -- her own question looped
    // twice over, once as a textarea and once by phrase, and this is the
    // second of the two.
    const byPhrase = ctrl({
      controlId: "phrase",
      kind: "text",
      required: true,
      visibleLabel: "Why are you interested in this role at an invented company?",
    });
    for (const control of [byShape, byMaxLength, byLabelLength, byPhrase]) {
      expect(entry(planFor([control]), control.controlId), control.controlId).toMatchObject({
        action: "ask",
        reason: "never_own_words",
      });
      const filled = onlyFill(
        planFor([control], { priorAnswers: [answered(control.visibleLabel, typed)] }),
      );
      expect(filled.value, control.controlId).toEqual({ kind: "text", text: typed });
      expect(filled.derivation, control.controlId).toBe("user_answer");
    }
  });

  it("fills a MUNDANE long box too, which is why this was blocking and not cosmetic", () => {
    // The `551ddf0` reviewer's measured case: a textarea labelled "Additional
    // information" matches no phrase, is about no company, and still returned
    // forever. Nothing about the essay was special; the SHAPE was the signal.
    const control = ctrl({
      controlId: "extra",
      kind: "textarea",
      required: false,
      visibleLabel: "Additional information",
    });
    const filled = onlyFill(
      planFor([control], {
        priorAnswers: [answered("Additional information", "Nothing further.")],
      }),
    );
    expect(filled.value).toEqual({ kind: "text", text: "Nothing further." });
  });

  it("carries the text VERBATIM: no summarising, no reflowing, no trailing punctuation", () => {
    // TRANSCRIPTION means the string the user typed and no other string. The
    // one normalisation is the surrounding whitespace `textFill` also trims,
    // so an interior newline or double space -- a paragraph break in an essay
    // -- survives exactly.
    const typed = "First invented paragraph.\n\nSecond invented paragraph,  spaced oddly.";
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(OWN_WORDS_LABEL, `  ${typed}\n`)] }),
    );
    expect(filled.value).toEqual({ kind: "text", text: typed });
  });

  it("normalises CRLF to LF, the one normalisation beyond trimming (ticket 5911aec)", () => {
    // The card's own textarea can never send `\r\n` -- only a direct API
    // client bypassing it can -- but if one does, `fill`'s `applyValue`
    // types this exact string and `readBack` then compares it, character
    // for character, against Playwright's `inputValue()`, which reads a
    // textarea's line breaks back as `\n` only. An un-normalised `\r\n`
    // would type fine and fail the job on read-back over a line-ending
    // difference the user never made (0550509's `fable` review). The
    // interior paragraph break still survives -- this is ADDITIONAL to the
    // verbatim-transcription test above, not a replacement for it.
    const typed = "First invented paragraph.\r\nSecond invented paragraph.\r\nBare-CR line.\rEnd.";
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(OWN_WORDS_LABEL, typed)] }),
    );
    expect(filled.value).toEqual({
      kind: "text",
      text: "First invented paragraph.\nSecond invented paragraph.\nBare-CR line.\nEnd.",
    });
  });

  it("still ASKS when nothing is stored -- the refusal is intact where it does its job", () => {
    // ApplyBot does not author. With no answer there is nothing to transcribe
    // and the only honest outcome is the question, on every plan, forever.
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    for (const priorAnswers of [
      [],
      // An answer to a DIFFERENT question on the same job is not an answer to
      // this one, and a stale label is not a handle (551ddf0's matching rule,
      // which this ticket reuses unchanged).
      [answered("A different invented question", "An invented answer.")],
      [answered(`${OWN_WORDS_LABEL} (revised)`, "An invented answer.")],
    ]) {
      const plan = planFor([control], { priorAnswers });
      expect(entry(plan, "essay")).toMatchObject({ action: "ask", reason: "never_own_words" });
      expect(filledValues(plan)).toEqual([]);
    }
  });

  it("will not SYNTHESISE prose: no preference, claim or mapping can produce own-words text", () => {
    // THE AUTHORSHIP HALF, pinned from the one direction that could go wrong.
    // Every input that is not the user's typed answer is offered at once --
    // both readers agreeing on a free-text preference key, a stored value for
    // it, and layer 4 naming it -- and the box still asks. The only string
    // that ever reaches an own-words control is one the user typed.
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    const plan = planFor([control], {
      preferences: { howDidYouHearAboutUs: "An invented referral story" },
      forceClaims: [
        { controlId: "essay", preferenceKey: "howDidYouHearAboutUs", polarity: "direct" },
      ],
    });
    expect(entry(plan, "essay")).toMatchObject({ action: "ask", reason: "never_own_words" });
    expect(filledValues(plan)).toEqual([]);
    // And with the user's answer present, what gets filled is the user's
    // answer -- not the stored preference the rules could have reached for.
    const filled = onlyFill(
      planFor([control], {
        preferences: { howDidYouHearAboutUs: "An invented referral story" },
        forceClaims: [
          { controlId: "essay", preferenceKey: "howDidYouHearAboutUs", polarity: "direct" },
        ],
        priorAnswers: [answered(OWN_WORDS_LABEL, "What the user actually typed.")],
      }),
    );
    expect(filled.value).toEqual({ kind: "text", text: "What the user actually typed." });
    expect(filled.derivation).toBe("user_answer");
  });

  it("takes only a STRING: an array or a non-string stored against the label asks again", () => {
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    for (const answer of [["An invented answer."], 42, true, null, { text: "x" }, "   "]) {
      const plan = planFor([control], { priorAnswers: [answered(OWN_WORDS_LABEL, answer)] });
      expect(entry(plan, "essay").action, JSON.stringify(answer)).toBe("ask");
    }
  });

  it("a box that cannot HOLD the whole answer asks again rather than typing part of it", () => {
    // Reachable only now that a long answer can be transcribed. A box with a
    // `maxlength` the answer exceeds has two bad outcomes if filled anyway --
    // a truncated essay submitted under the user's name, or a read-back
    // mismatch that fails the job -- so it degrades the way every other
    // unplaceable answer does: it asks.
    const tight = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
      maxLength: 20,
    });
    expect(
      entry(
        planFor([tight], { priorAnswers: [answered(OWN_WORDS_LABEL, "x".repeat(21))] }),
        "essay",
      ).action,
    ).toBe("ask");
    // Exactly at the limit still fills: the guard is "cannot hold it", not
    // "is nearly full".
    expect(
      onlyFill(planFor([tight], { priorAnswers: [answered(OWN_WORDS_LABEL, "x".repeat(20))] }))
        .value,
    ).toEqual({ kind: "text", text: "x".repeat(20) });
  });
});

describe("0550509: an own-words control refused on ANOTHER ground stays refused", () => {
  // THE LOAD-BEARING GUARD, and the reason it is needed is an ordering
  // accident: `decideControl` runs `isOwnWordsControl` BEFORE the attestation
  // rule, the bundled-consent rule and the §4.1 row that produces
  // `never_disclose_floor`. So a TEXTAREA attestation is reported as
  // `never_own_words` and never reaches the attestation check at all. While
  // both reasons refused that was harmless. Making own-words consumable turns
  // it into a hole, and these are the cases that must not open.
  //
  // NEVER-ATTEST IS SETTLED (Nicole, 2026-12-10, confirmed again 2026-12-31 on
  // ticket a4fd1a7). Transcription is not an exception to it: an attestation is
  // a legal statement about a person, not a sentence they were asked to write.

  it("THE MOST IMPORTANT TEST IN THIS TICKET: a textarea ATTESTATION never becomes fillable", () => {
    const attestations = [
      "I certify that everything written above is accurate and complete",
      "I acknowledge that I have read the privacy notice of an invented company",
      "I agree to the terms of an invented company, under penalty of perjury",
    ];
    for (const label of attestations) {
      const control = ctrl({
        controlId: "att",
        kind: "textarea",
        required: true,
        visibleLabel: label,
      });
      // It is an own-words control (a textarea always is), so without the
      // guard it would be exactly the case the ticket just opened.
      expect(isOwnWordsControl(control), label).toBe(true);
      const plan = planFor([control], {
        priorAnswers: [answered(label, "I certify. -- the user")],
      });
      expect(entry(plan, "att").action, label).toBe("ask");
      expect(filledValues(plan), label).toEqual([]);
    }
  });

  it("an OPTIONAL textarea attestation with a stored answer is not transcribed either (fable review, reachability via 0550509+d27018f)", () => {
    // Every test above makes the control `required: true`, so a guard
    // that only ran for required controls would pass all of them and
    // still be wrong. The guard must be required-independent: it is a
    // re-decision of the REFUSAL, not a promotion to `ask`/`skip`, and
    // those two things happen at different points in this file (the
    // guard runs inside `consumePriorAnswer`, well before `toEntry`'s
    // required/optional split).
    //
    // Low reachability TODAY, recorded so it is not re-litigated: an
    // optional never-answer control ordinarily resolves to
    // `skip reason=never_answered` with no question ever stored, so a
    // stored answer against this exact label requires `required` to have
    // flipped between rounds. `d27018f` (saving answers across
    // applications) widens that window -- this test is what keeps the
    // guard honest once it does.
    const label = "I certify that everything written above is accurate and complete";
    const control = ctrl({
      controlId: "att-optional",
      kind: "textarea",
      required: false,
      visibleLabel: label,
    });
    const plan = planFor([control], {
      priorAnswers: [answered(label, "I certify. -- the user")],
    });
    expect(entry(plan, "att-optional").action).not.toBe("fill");
    expect(filledValues(plan)).toEqual([]);
  });

  it("an attestation in a LONG-LABEL text input is refused too, not only in a textarea", () => {
    // The same hole through a different own-words signal: a plain `text`
    // input whose label is over the essay-length bound.
    const label =
      "I certify that every answer given on this invented application form is accurate and complete, and I understand that an invented company may verify it";
    const control = ctrl({ controlId: "att", kind: "text", required: true, visibleLabel: label });
    expect(isOwnWordsControl(control)).toBe(true);
    const plan = planFor([control], { priorAnswers: [answered(label, "I certify. -- the user")] });
    expect(entry(plan, "att").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("a BUNDLED CONSENT phrased as a long box stays refused", () => {
    const label = "I consent to a background check and to a drug screen by an invented company";
    const control = ctrl({
      controlId: "bundle",
      kind: "textarea",
      required: true,
      visibleLabel: label,
    });
    const plan = planFor([control], {
      preferences: { backgroundCheckConsent: true },
      forceClaims: [
        { controlId: "bundle", preferenceKey: "backgroundCheckConsent", polarity: "direct" },
      ],
      priorAnswers: [answered(label, "I consent. -- the user")],
    });
    expect(entry(plan, "bundle").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("the SALARY FLOOR stays refused: a walk-away number is not a sentence you were asked to write", () => {
    // Never-answer item 6. The floor is a negotiating position the user set
    // as the point at which they walk away, not an answer to this form, and
    // the §4.1 row that refuses it sits after the own-words check.
    const label =
      "Tell us about your compensation expectations for this invented role, in as much detail as you like";
    const control = ctrl({
      controlId: "floor",
      kind: "textarea",
      required: true,
      visibleLabel: label,
    });
    const plan = planFor([control], {
      preferences: { minAnnualSalaryUsd: 123_456 },
      forceClaims: [
        { controlId: "floor", preferenceKey: "minAnnualSalaryUsd", polarity: "direct" },
      ],
      priorAnswers: [answered(label, "An invented number the user typed")],
    });
    expect(entry(plan, "floor").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("the guard is a RE-DECISION, not a list: a mundane own-words box beside a refused one still fills", () => {
    // The guard must not be a switch that turns transcription off for the
    // form. One textarea is an attestation and stays refused; the one next to
    // it is ordinary and is transcribed, on the same plan.
    const attestation = "I certify that everything above is accurate and complete";
    const controls = [
      ctrl({ controlId: "att", kind: "textarea", required: true, visibleLabel: attestation }),
      ctrl({ controlId: "essay", kind: "textarea", required: true, visibleLabel: OWN_WORDS_LABEL }),
    ];
    const plan = planFor(controls, {
      priorAnswers: [
        answered(attestation, "I certify. -- the user"),
        answered(OWN_WORDS_LABEL, "An invented answer."),
      ],
    });
    expect(entry(plan, "att").action).toBe("ask");
    expect(entry(plan, "essay")).toMatchObject({ action: "fill", derivation: "user_answer" });
    expect(filledValues(plan)).toEqual(["An invented answer."]);
  });
});

describe("551ddf0: an answer is resolved against the control AS IT IS NOW", () => {
  it("a CHOICE answer names an option the control still offers", () => {
    const control = ctrl({
      controlId: "sel",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "opt-a", label: "Invented A" },
        { value: "opt-b", label: "Invented B" },
      ],
    });
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "opt-b")] }),
    );
    // The VALUE as the DOM carries it, and the label the human reads, taken
    // off the option the form offers today -- not off the stored row.
    expect(filled.value).toEqual({ kind: "option", option: "opt-b", optionLabel: "Invented B" });
    expect(filled.derivation).toBe("user_answer");
  });

  it("a CHOICE answer naming an option the employer REMOVED asks again", () => {
    const control = ctrl({
      controlId: "sel",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [{ value: "opt-a", label: "Invented A" }],
    });
    const plan = planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "opt-b")] });
    expect(entry(plan, "sel").action).toBe("ask");
  });

  it("a CHOICE answer picks the option the user picked, not one that NORMALISES to it", () => {
    // The defect this pins: `exactOptionMatch` is exact only up to
    // `normalizeForOptionMatch` (lowercase, then drop every non-alphanumeric
    // character), which collapses `C`, `C++` and `C#` onto the single key
    // `c`. Through that matcher the FIRST collapsing option wins, so an
    // answer of `C++` filled `C` -- a real option the box accepts, so no
    // read-back could catch it, typed into an employer's form under the
    // user's own name. Value-for-value equality is lossless here because the
    // card sends `option.value` back verbatim.
    const control = ctrl({
      controlId: "lang",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      // The valueless-form shape: value === label, as a plain `<option>C++`
      // yields. Ordered so the collapsing matcher's first-wins would answer
      // `C` to every one of the three.
      options: [
        { value: "C", label: "C" },
        { value: "C++", label: "C++" },
        { value: "C#", label: "C#" },
      ],
    });
    for (const picked of ["C", "C++", "C#"]) {
      const filled = onlyFill(
        planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, picked)] }),
      );
      expect(filled.value, picked).toEqual({
        kind: "option",
        option: picked,
        optionLabel: picked,
      });
      expect(filled.derivation, picked).toBe("user_answer");
    }
    // Same collapse in the other direction: punctuation alone separating two
    // of the form's own options.
    const emphatic = ctrl({
      controlId: "sure",
      kind: "radio_group",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "Yes", label: "Yes" },
        { value: "Yes!", label: "Yes!" },
      ],
    });
    expect(
      onlyFill(planFor([emphatic], { priorAnswers: [answered(INVENTED_QUESTION, "Yes!")] })).value,
    ).toEqual({ kind: "option", option: "Yes!", optionLabel: "Yes!" });
    // And the staleness property survives the tightening: an answer that
    // normalises onto an offered option but equals none of them is not a
    // near miss to be recovered. It asks again.
    const narrowed = ctrl({
      controlId: "lang",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [{ value: "C", label: "C" }],
    });
    expect(
      entry(planFor([narrowed], { priorAnswers: [answered(INVENTED_QUESTION, "C++")] }), "lang")
        .action,
    ).toBe("ask");
  });

  it("a MULTI-SELECT answer picks each option the user picked, not one that NORMALISES to it", () => {
    const control = ctrl({
      controlId: "langs",
      kind: "multi_select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "C", label: "C" },
        { value: "C++", label: "C++" },
        { value: "C#", label: "C#" },
      ],
    });
    // Two members of ONE answer that collapse to the same normalised key.
    // Under the collapsing matcher both resolved to `C`, which the duplicate
    // guard then rejected -- so the user's valid answer became a re-ask, and
    // picking `C++` alone became a silent mis-fill of `C`.
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, ["C++", "C#"])] }))
        .value,
    ).toEqual({
      kind: "options",
      options: ["C++", "C#"],
      optionLabels: ["C++", "C#"],
    });
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, ["C#"])] })).value,
    ).toEqual({ kind: "options", options: ["C#"], optionLabels: ["C#"] });
    // Still all-or-none, and still exact: a pick that only normalises onto an
    // offered option makes the whole answer unusable.
    const narrowed = ctrl({
      controlId: "langs",
      kind: "multi_select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "C", label: "C" },
        { value: "C#", label: "C#" },
      ],
    });
    expect(
      entry(
        planFor([narrowed], { priorAnswers: [answered(INVENTED_QUESTION, ["C#", "C++"])] }),
        "langs",
      ).action,
    ).toBe("ask");
  });

  it("a CHOICE answer matches by VALUE, not by a label that collides with another option's value", () => {
    // The defect this pins: a matcher written as
    // `option.value === answer || option.label === answer` passes every
    // existing fixture here, because every fixture in this file so far has
    // `value === label`. This control does not. It is the 0-indexed-value /
    // 1-indexed-label rating shape the repo already uses elsewhere
    // (`{ value: "0", label: "Yes" }`, fill-plan.test.ts:1964): the first
    // option's LABEL is the string "1", and the second option's VALUE is
    // also the string "1". An answer of "1" is the card sending back
    // `option.value` for the option the user picked -- the one displayed as
    // "2" -- so the correct fill is the second option. A label-matching
    // matcher stops at the first option instead, because that option's
    // label equals the answer, and mis-fills the option displayed as "1".
    const control = ctrl({
      controlId: "rating",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "0", label: "1" },
        { value: "1", label: "2" },
      ],
    });
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "1")] }),
    );
    expect(filled.value).toEqual({ kind: "option", option: "1", optionLabel: "2" });
    expect(filled.derivation).toBe("user_answer");
  });

  it("a CHOICE answer matches by VALUE, not case-insensitively", () => {
    // The defect this pins: a matcher that lowercases (or case-folds) before
    // comparing passes every existing fixture here too, because none of them
    // has two options whose values differ only in case. This one does. The
    // answer is the card sending back `option.value` for the SECOND option
    // verbatim -- a case-insensitive matcher stops at the FIRST option
    // instead, because its value equals the answer once both are
    // lowercased, and mis-fills the wrong option under the user's name.
    const control = ctrl({
      controlId: "shout",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "yes", label: "Yes, quietly" },
        { value: "YES", label: "YES, LOUDLY" },
      ],
    });
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "YES")] }),
    );
    expect(filled.value).toEqual({ kind: "option", option: "YES", optionLabel: "YES, LOUDLY" });
    expect(filled.derivation).toBe("user_answer");
  });

  it("a yes/no CHECKBOX takes this product's own two words, and nothing else", () => {
    const control = ctrl({
      controlId: "box",
      kind: "checkbox",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "Yes")] })).value,
    ).toEqual({ kind: "boolean", checked: true });
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "No")] })).value,
    ).toEqual({ kind: "boolean", checked: false });
    // Not a guess at prose, and not the employer-option classifier's tolerant
    // vocabulary ("y", "true", "1"): there is exactly one author of this
    // string, and anything else is asked again.
    for (const notAnAnswer of ["yes", "YES", "y", "true", "1", true, 1, null, ["Yes"]]) {
      const plan = planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, notAnAnswer)] });
      expect(entry(plan, "box").action, JSON.stringify(notAnAnswer)).toBe("ask");
    }
  });

  it("a yes/no RADIO GROUP takes the form's own option value, not Yes/No", () => {
    const control = ctrl({
      controlId: "rg",
      kind: "radio_group",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: YES_NO,
    });
    // The card renders the form's own options for a control that has them, so
    // what comes back is `yes`, not `Yes`.
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "yes")] })).value,
    ).toEqual({ kind: "option", option: "yes", optionLabel: "Yes" });
  });

  it("a MULTI-SELECT answer resolves every pick or none of them", () => {
    const control = ctrl({
      controlId: "ms",
      kind: "multi_select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "m-a", label: "Invented A" },
        { value: "m-b", label: "Invented B" },
      ],
    });
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, ["m-b", "m-a"])] }))
        .value,
    ).toEqual({
      kind: "options",
      options: ["m-b", "m-a"],
      optionLabels: ["Invented B", "Invented A"],
    });
    // One pick the form no longer offers makes the WHOLE answer unusable:
    // submitting the surviving subset would narrow the user's answer under
    // their own name with nothing telling them.
    for (const notAnAnswer of [["m-a", "m-gone"], [], "m-a", ["m-a", "m-a"], ["m-a", 7]]) {
      const plan = planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, notAnAnswer)] });
      expect(entry(plan, "ms").action, JSON.stringify(notAnAnswer)).toBe("ask");
    }
  });

  it("a NUMBER control takes a numeric string and types the canonical spelling of it", () => {
    const control = ctrl({
      controlId: "num",
      kind: "number",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, " 12 ")] })).value,
    ).toEqual({ kind: "number", number: 12 });
    // `fill`'s read-back compares the box against `String(number)`, so one
    // spelling of a number is the only safe thing to type.
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "5.0")] })).value,
    ).toEqual({ kind: "number", number: 5 });
    // `Number("")` is 0 and `Number("1e3")` is 1000; neither is a figure the
    // user typed into a box, so the shape check comes first.
    for (const notANumber of ["", " ", "1,000", "1e3", "twelve", "12 years", 12, null, "0x10"]) {
      const plan = planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, notANumber)] });
      expect(entry(plan, "num").action, JSON.stringify(notANumber)).toBe("ask");
    }
  });

  it("a DATE control takes YYYY-MM-DD and nothing else", () => {
    const control = ctrl({
      controlId: "dt",
      kind: "date",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "2026-01-05")] }))
        .value,
    ).toEqual({ kind: "text", text: "2026-01-05" });
    // An `input[type=date]` silently blanks anything else, which `fill`'s
    // read-back would then report as a mismatch and FAIL the job on.
    for (const notADate of ["05/01/2026", "Jan 5 2026", "2026-1-5", "", 20260105]) {
      const plan = planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, notADate)] });
      expect(entry(plan, "dt").action, JSON.stringify(notADate)).toBe("ask");
    }
  });

  it("a FILE control is never filled from a typed answer -- the resume path owns it", () => {
    const control = ctrl({
      controlId: "cv",
      kind: "file",
      required: true,
      visibleLabel: "Portfolio (PDF)",
    });
    const plan = planFor([control], { priorAnswers: [answered("Portfolio (PDF)", "my-file.pdf")] });
    expect(entry(plan, "cv").action).toBe("ask");
    expect(plan.entries.filter((candidate) => candidate.action === "fill")).toEqual([]);
  });

  it("a SHAPE that changed under a stable label asks again, in both directions", () => {
    // Text box -> dropdown: free text is not one of the options.
    const nowAChoice = ctrl({
      controlId: "q1",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [{ value: "opt-a", label: "Invented A" }],
    });
    expect(
      entry(
        planFor([nowAChoice], { priorAnswers: [answered(INVENTED_QUESTION, "free text")] }),
        "q1",
      ).action,
    ).toBe("ask");
    // Yes/no -> text box: "Yes" is a word, not an answer to whatever this is
    // now asking, and the control's own shape is the only thing that says so.
    const nowAText = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    const filled = onlyFill(
      planFor([nowAText], { priorAnswers: [answered(INVENTED_QUESTION, "Yes")] }),
    );
    // ...and this one DOES fill, because a text box can carry the word the
    // user typed. The asymmetry is deliberate and is the reason the rule is
    // "can this control carry this value" rather than "did the shape change":
    // the user read this exact question and answered it with this exact word.
    expect(filled.value).toEqual({ kind: "text", text: "Yes" });
  });

  it("whitespace is not an answer", () => {
    const control = ctrl({
      controlId: "q1",
      kind: "text",
      required: true,
      visibleLabel: INVENTED_QUESTION,
    });
    for (const blank of ["", "   ", "\n\t"]) {
      const plan = planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, blank)] });
      expect(entry(plan, "q1").action, JSON.stringify(blank)).toBe("ask");
    }
    // A real answer is trimmed, as `textFill` trims a stored preference.
    expect(
      onlyFill(planFor([control], { priorAnswers: [answered(INVENTED_QUESTION, "  reply  ")] }))
        .value,
    ).toEqual({ kind: "text", text: "reply" });
  });
});

// ==========================================================================
// 5911aec: the pause card's `maxLength`/`multiline` signals, carried off the
// EMPLOYER'S OWN CONTROL (never the label) so the needs-input card can size
// the box and show the limit.
// ==========================================================================

describe("5911aec: buildQuestion's maxLength/multiline are structural, never from the label", () => {
  it("a real <textarea> is multiline with no maxLength, even with a short label", () => {
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      // Deliberately a SHORT, ordinary label -- own-words' label-length
      // limb would not flag this on its own, and multiline must not need
      // it to: the control's own tag is enough.
      visibleLabel: "Notes",
    });
    const plan = planFor([control]);
    expect(entry(plan, "essay")).toMatchObject({
      action: "ask",
      question: { maxLength: null, multiline: true },
    });
  });

  it("a short text input (maxLength under the essay threshold) is single-line", () => {
    const control = ctrl({
      controlId: "phone",
      kind: "text",
      required: true,
      maxLength: 50,
      visibleLabel: "Phone number",
    });
    const plan = planFor([control]);
    expect(entry(plan, "phone")).toMatchObject({
      action: "ask",
      question: { maxLength: 50, multiline: false },
    });
  });

  it("a plain <input> whose maxLength implies prose is STILL single-line, not a <textarea> (review fix, FINDING 1)", () => {
    // fields/vocabulary.ts's MAX_NON_ESSAY_TEXT_MAXLENGTH is 200 and this
    // control's maxLength is well past it -- but a single-line <input>
    // cannot hold a paragraph break no matter how large its maxlength is
    // (measured in jsdom: the DOM strips interior newlines from an
    // <input>'s value, not from a <textarea>'s). Drawing a textarea over
    // this control would be a lie about what the employer's page can
    // actually submit -- the failure this review fix exists to close. This
    // inverts the test that used to celebrate the opposite behaviour.
    const control = ctrl({
      controlId: "wide-input",
      kind: "text",
      required: true,
      maxLength: 300,
      visibleLabel: "Tell us about yourself",
    });
    const plan = planFor([control]);
    expect(entry(plan, "wide-input")).toMatchObject({
      action: "ask",
      // `maxLength` is still carried (the limit is real and still shown on
      // the card) -- only `multiline` is false, because the control's own
      // tag, not its maxlength, is the only signal this function uses now.
      question: { maxLength: 300, multiline: false },
    });
  });

  it("a non-text question (choice) never carries either field, regardless of the control", () => {
    const control = ctrl({
      controlId: "sel",
      kind: "select",
      required: true,
      visibleLabel: INVENTED_QUESTION,
      options: [
        { value: "opt-a", label: "Invented A" },
        { value: "opt-b", label: "Invented B" },
      ],
    });
    const plan = planFor([control]);
    expect(entry(plan, "sel")).toMatchObject({
      action: "ask",
      question: { maxLength: null, multiline: false },
    });
  });

  it("a number control's own maxlength never reaches the wire -- buildQuestion's isFreeTextControl guard (review fix, pinning a surviving mutant)", () => {
    // Without `isFreeTextControl(control) ? (control.maxLength ?? null) :
    // null` in buildQuestion, a `<input type="number" maxlength="5">`
    // would carry a 5-character native cap onto a salary box the card
    // renders as plain text -- she types 120000, the box keeps 12000, and
    // that reaches the employer. `shape` for a number control is
    // "number", never "text", so this also pins that the `maxLength`
    // guard is keyed off the CONTROL's kind, not off the question's own
    // shape (which would be an easy, wrong place to re-derive it from).
    const control = ctrl({
      controlId: "salary",
      kind: "number",
      required: true,
      maxLength: 5,
      visibleLabel: "Desired salary",
    });
    const plan = planFor([control]);
    expect(entry(plan, "salary")).toMatchObject({
      action: "ask",
      question: { maxLength: null, multiline: false },
    });
  });
});

describe("5911aec: the shared 200-character own-words boundary is pinned exactly (review fix)", () => {
  // `isOwnWordsControl`'s `maxLength` limb reads `(control.maxLength ?? 0)
  // > MAX_NON_ESSAY_TEXT_MAXLENGTH`. Nothing before this test asserted the
  // boundary value itself, so `>` silently becoming `>=` -- or the reverse
  // -- would have survived the suite. A short, ordinary label keeps the
  // other three own-words limbs (textarea shape, label length,
  // OWN_WORDS_PHRASES) out of the result, so only the maxLength limb can
  // be the one deciding it.
  const label = "Notes";

  it(`AT the boundary (maxLength === ${MAX_NON_ESSAY_TEXT_MAXLENGTH}) is NOT own-words`, () => {
    const control = ctrl({
      controlId: "at-boundary",
      kind: "text",
      required: true,
      maxLength: MAX_NON_ESSAY_TEXT_MAXLENGTH,
      visibleLabel: label,
    });
    expect(isOwnWordsControl(control)).toBe(false);
  });

  it(`ONE PAST the boundary (maxLength === ${MAX_NON_ESSAY_TEXT_MAXLENGTH + 1}) IS own-words`, () => {
    const control = ctrl({
      controlId: "past-boundary",
      kind: "text",
      required: true,
      maxLength: MAX_NON_ESSAY_TEXT_MAXLENGTH + 1,
      visibleLabel: label,
    });
    expect(isOwnWordsControl(control)).toBe(true);
  });
});

describe("5911aec FINDING 1b (review fix): a multi-line stored answer is refused by a non-textarea control", () => {
  // A single-line control cannot hold a paragraph break -- the DOM strips
  // interior newlines from an <input>'s value, never from a <textarea>'s
  // -- so a stored answer containing "\n" reaching a non-textarea control
  // must ask again rather than fill and silently lose the break (and then
  // fail readBack's character-for-character comparison).
  it("a two-paragraph answer against a plain <input> asks again, even though it fits maxLength", () => {
    const control = ctrl({
      controlId: "wide-input",
      kind: "text",
      required: true,
      maxLength: 300,
      visibleLabel: "Tell us about yourself",
    });
    const typed = "Para one.\n\nPara two.";
    const plan = planFor([control], { priorAnswers: [answered(control.visibleLabel, typed)] });
    expect(entry(plan, "wide-input").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("the SAME two-paragraph answer against a real <textarea> still fills", () => {
    // Control, not incidental: the textarea path for the identical string
    // must keep working exactly as the "carries the text VERBATIM" test
    // above already establishes -- this just anchors it next to the
    // refusal above so the two are read together.
    const control = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: "Tell us about yourself",
    });
    const typed = "Para one.\n\nPara two.";
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(control.visibleLabel, typed)] }),
    );
    expect(filled.value).toEqual({ kind: "text", text: typed });
  });

  it("a single-line CRLF answer is refused too -- CRLF normalises to LF, then the same newline check fires", () => {
    const control = ctrl({
      controlId: "wide-input",
      kind: "text",
      required: true,
      visibleLabel: "Tell us about yourself",
    });
    const typed = "Para one.\r\nPara two.";
    const plan = planFor([control], { priorAnswers: [answered(control.visibleLabel, typed)] });
    expect(entry(plan, "wide-input").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("a single-LINE answer (no newline at all) still fills a plain <input> normally", () => {
    // The new guard must not over-refuse: only an actual newline in the
    // text trips it.
    const control = ctrl({
      controlId: "wide-input",
      kind: "text",
      required: true,
      visibleLabel: "Tell us about yourself",
    });
    const typed = "A single unbroken line.";
    const filled = onlyFill(
      planFor([control], { priorAnswers: [answered(control.visibleLabel, typed)] }),
    );
    expect(filled.value).toEqual({ kind: "text", text: typed });
  });
});

// ===========================================================================
// TICKET 6aff263: an answer the user SAVED reaches a DIFFERENT employer's
// form -- and reaches it only because they said it may.
//
// Nicole's decision (`d27018f`, 2026-12-31): "save this answer for future
// applications. And then every future application should answer with that."
// And the constraint she set in the same breath, which every refusal below
// serves: "That's my way of offering the intelligent learning that I would
// want from a bot, letting them know that it's happening, and then letting
// them control it and change it if they don't like it anymore."
//
// THE DISTINCTION THESE TESTS EXIST TO PIN: `551ddf0` (the block above)
// reuses an answer within ONE application because the user just typed it
// there. These cross an employer boundary, which is permitted only by a
// consent record -- and at this layer that record is the presence of an
// entry in `savedAnswers` at all. A test that passes `savedAnswers: []`
// where the user ticked nothing IS the no-consent case.
//
// PRIVACY: every question, answer and employer below is invented.
// ===========================================================================

/**
 * One of Nicole's own reusable examples, from `d27018f`'s table.
 *
 * CHOSEN RATHER THAN REUSED: `INVENTED_QUESTION` above contains the words
 * "this employer", which is an entry in `COMPANY_SPECIFIC_ANSWER_PHRASES`,
 * so layer 2 classifies it company-specific and a saved answer against it
 * could never fill. That is correct behaviour and it would make a useless
 * fixture for the fill path.
 */
const SAVED_QUESTION = "What was your major field of study?";

function saved(questionText: string, answer: unknown): SavedQuestionAnswer {
  return { questionText, answer };
}

describe("6aff263: a SAVED answer crosses to another employer's form", () => {
  it("THE WHOLE TICKET: an answer saved on one application fills the same question on another employer's form", () => {
    const control = ctrl({
      controlId: "major",
      kind: "text",
      required: true,
      visibleLabel: SAVED_QUESTION,
    });

    // THE CONTROL FOR EVERYTHING BELOW, and it is also the acceptance
    // criterion this ticket calls load-bearing: with NOTHING saved -- which
    // is exactly what an answer given with the box unticked leaves behind --
    // the new employer's form asks. Without this half, "does not ask" proves
    // nothing, because a control that never asked cannot stop asking.
    const unconsented = planFor([control], { employerName: "Meridian Fabrication" });
    expect(unconsented.questions.map((question) => question.text)).toEqual([SAVED_QUESTION]);
    expect(entry(unconsented, "major").action).toBe("ask");

    // A DIFFERENT EMPLOYER -- not the one the answer was saved against --
    // and the same question. It fills.
    const consented = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(SAVED_QUESTION, "Invented Studies")],
    });
    expect(consented.questions).toEqual([]);
    const filled = onlyFill(consented);
    expect(filled.controlId).toBe("major");
    expect(filled.value).toEqual({ kind: "text", text: "Invented Studies" });
    expect(filled.label).toBe(SAVED_QUESTION);
    expect(filled.preferenceKey).toBeNull();
    // THE DERIVATION IS ITS OWN LABEL, not `user_answer`, and that is not
    // cosmetic: it is the only thing telling the user's plan "this came from
    // an answer you saved" rather than "you typed this here", and it is the
    // handle `fill` counts usage from (`recordSavedAnswerUses`).
    expect(filled.derivation).toBe("saved_answer");
  });

  it("THIS JOB'S OWN ANSWER BEATS A SAVED ONE: the nearer word wins, and the derivation says which", () => {
    const control = ctrl({
      controlId: "major",
      kind: "text",
      required: true,
      visibleLabel: SAVED_QUESTION,
    });
    const filled = onlyFill(
      planFor([control], {
        employerName: "Meridian Fabrication",
        priorAnswers: [answered(SAVED_QUESTION, "What the user typed on THIS job")],
        savedAnswers: [saved(SAVED_QUESTION, "What the user saved months ago")],
      }),
    );
    expect(filled.value).toEqual({ kind: "text", text: "What the user typed on THIS job" });
    expect(filled.derivation).toBe("user_answer");
  });

  it("the two lists are separate: a saved answer fills where this job has been asked nothing at all", () => {
    // The inverse of the test above, so that "prior wins" is not passing
    // because saved answers are simply never read.
    const control = ctrl({
      controlId: "major",
      kind: "text",
      required: true,
      visibleLabel: SAVED_QUESTION,
    });
    const filled = onlyFill(
      planFor([control], {
        employerName: "Meridian Fabrication",
        priorAnswers: [],
        savedAnswers: [saved(SAVED_QUESTION, "What the user saved months ago")],
      }),
    );
    expect(filled.value).toEqual({ kind: "text", text: "What the user saved months ago" });
  });

  // -------------------------------------------------------------------
  // THE CLASSIFICATION GATE, RE-RUN AT CONSUME TIME -- the reason
  // `FillPlanInput.employerName` exists, and the debt this ticket pays.
  // -------------------------------------------------------------------

  it("A SAVED ANSWER WHOSE QUESTION NAMES *THIS* EMPLOYER IS REFUSED, however it was saved", () => {
    // The question names Meridian. On whatever form this answer was saved
    // from, that was not the employer -- so the checkbox was offered and the
    // user ticked it in good faith. Here it IS the employer, and filling a
    // stranger's answer into a question about Meridian is the surprise
    // `d27018f` exists to prevent. Layer 1 catches it, from the employer
    // name this ticket plumbed through.
    const label = "Have you ever applied to Meridian Fabrication before?";
    const control = ctrl({ controlId: "q", kind: "text", required: true, visibleLabel: label });
    const plan = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(label, "An invented answer")],
    });
    expect(entry(plan, "q").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);

    // AND THE SAME SAVED ANSWER FILLS FOR AN EMPLOYER THE QUESTION DOES NOT
    // NAME, which is what makes the line above the gate firing rather than
    // the label simply not matching.
    const elsewhere = planFor([control], {
      employerName: "Thornquist Robotics",
      savedAnswers: [saved(label, "An invented answer")],
    });
    expect(onlyFill(elsewhere).value).toEqual({ kind: "text", text: "An invented answer" });
  });

  it("NO EMPLOYER NAME MEANS NO REUSE: an unplumbed worker stops reusing rather than reusing unchecked", () => {
    // `classifyQuestionReuse` answers `undecided` / `employer_name_unknown`
    // when layer 1 cannot run, and `undecided` does not reuse. This is the
    // failure direction the whole feature is tuned for: if the employer-name
    // plumbing this ticket added is ever removed or broken, saved answers
    // quietly stop being used -- they do not quietly get used unchecked.
    const control = ctrl({
      controlId: "major",
      kind: "text",
      required: true,
      visibleLabel: SAVED_QUESTION,
    });
    const plan = planFor([control], {
      employerName: null,
      savedAnswers: [saved(SAVED_QUESTION, "Invented Studies")],
    });
    expect(entry(plan, "major").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("a generically company-specific question is refused by layer 2, with no employer name needed", () => {
    const label = "Why do you want to work here?";
    const control = ctrl({ controlId: "q", kind: "text", required: true, visibleLabel: label });
    const plan = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(label, "An invented essay about a different employer")],
    });
    expect(entry(plan, "q").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("free prose is refused: a textarea has no deterministic reading, so `undecided` does not reuse", () => {
    // `FREE_PROSE_CONTROL_KINDS`. A phrase list can read a question; it
    // cannot read the answer the question invites, and "What would your
    // first ninety days look like?" names no employer and is nonetheless
    // about exactly one.
    const label = "What would your first ninety days look like?";
    const control = ctrl({ controlId: "q", kind: "textarea", required: true, visibleLabel: label });
    const plan = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(label, "An invented essay")],
    });
    expect(entry(plan, "q").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  // -------------------------------------------------------------------
  // THE REFUSALS, WHICH ARE STRICTER HERE THAN FOR THIS JOB'S OWN ANSWERS.
  // -------------------------------------------------------------------

  it("AN ATTESTATION NEVER FILLS FROM A SAVED ANSWER -- the planner's half of the two guards", () => {
    // The write path never stores one (`isSaveableAnswerRow` rejects a
    // non-`field` row), so this fixture is a row that should not exist. It
    // is tested anyway because "cannot happen" is not a guarantee: this is
    // the second, independent guard, and `a4fd1a7` settled that never-attest
    // has no "unless" clause.
    const label = "I certify that the information provided is accurate and complete";
    const control = ctrl({
      controlId: "attest",
      kind: "checkbox",
      required: true,
      visibleLabel: label,
    });
    const plan = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(label, APPLYBOT_BOOLEAN_ANSWER_YES)],
    });
    expect(entry(plan, "attest")).toMatchObject({ action: "ask", reason: "never_attestation" });
    expect(filledValues(plan)).toEqual([]);
  });

  it("AN OWN-WORDS BOX NEVER FILLS FROM A SAVED ANSWER, although it DOES from this job's own", () => {
    // Ticket 0550509 made `never_own_words` consumable for THIS job's own
    // answer, on the ground that repeating back the sentence the user typed
    // beside that very box is transcription rather than authorship. A saved
    // answer is not that: carrying prose written for one employer into a
    // different employer's box is the first surprise Nicole named. So
    // `consumeSavedAnswer` takes no exception to any never-answer reason.
    //
    // THE FIXTURE IS A SINGLE-LINE CONTROL WITH AN OWN-WORDS LABEL, AND
    // THAT CHOICE IS THE WHOLE TEST -- found by mutation. Written first with
    // a TEXTAREA, giving `consumeSavedAnswer` the `never_own_words`
    // exception SURVIVED: a textarea is free prose, so the reuse classifier
    // had already refused it, and the assertion was passing on a rule this
    // test was not about. `vocabulary.ts`'s own comment names the case that
    // separates them -- "A question can be own-words and still reusable
    // ('Tell us about your highest degree')" -- and `isOwnWordsControl`
    // matches it on the LABEL, via `OWN_WORDS_PHRASES`, whatever the
    // control's shape. On a single-line box the classifier says `reusable`,
    // so the only thing left refusing is the rule under test.
    const label = "Tell us about your highest degree";
    const control = ctrl({ controlId: "essay", kind: "text", required: true, visibleLabel: label });
    const typed = "An invented sentence the user wrote.";

    // The classifier really does permit this one, which is what makes the
    // refusal below attributable.
    expect(classifyQuestionReuse(control, "Meridian Fabrication")).toMatchObject({
      verdict: "reusable",
      reusableAcrossEmployers: true,
    });
    expect(isOwnWordsControl(control)).toBe(true);

    const fromSaved = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(label, typed)],
    });
    expect(entry(fromSaved, "essay")).toMatchObject({
      action: "ask",
      reason: "never_own_words",
    });
    expect(filledValues(fromSaved)).toEqual([]);

    // THE CONTRAST, in one test so the asymmetry cannot be read as a bug:
    // the identical control and the identical text, typed on THIS job, still
    // fills -- 0550509's behaviour is untouched.
    const fromThisJob = planFor([control], {
      employerName: "Meridian Fabrication",
      priorAnswers: [answered(label, typed)],
    });
    expect(onlyFill(fromThisJob).derivation).toBe("user_answer");

    // AND THE TEXTAREA CASE TOO, which refuses twice over -- own-words AND
    // free prose. Kept because it is the shape a real essay box has; it is
    // just not the shape that can attribute the refusal.
    const textarea = ctrl({
      controlId: "essay",
      kind: "textarea",
      required: true,
      visibleLabel: OWN_WORDS_LABEL,
    });
    const prose = planFor([textarea], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(OWN_WORDS_LABEL, typed)],
    });
    expect(entry(prose, "essay")).toMatchObject({ action: "ask", reason: "never_own_words" });
  });

  // -------------------------------------------------------------------
  // THE MATCHING RULES, WHICH ARE `priorAnswersByLabel`'S, APPLIED AGAIN.
  // -------------------------------------------------------------------

  it("a label the form renders TWICE is not a handle for a saved answer either", () => {
    const controls = [
      ctrl({ controlId: "a", kind: "text", required: true, visibleLabel: SAVED_QUESTION }),
      ctrl({ controlId: "b", kind: "text", required: true, visibleLabel: SAVED_QUESTION }),
    ];
    const plan = planFor(controls, {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(SAVED_QUESTION, "Invented Studies")],
    });
    expect(entry(plan, "a").action).toBe("ask");
    expect(entry(plan, "b").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("an EMPTY saved label identifies nothing and is never consumed", () => {
    const control = ctrl({ controlId: "q", kind: "text", required: true, visibleLabel: "" });
    const plan = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved("", "An invented answer")],
    });
    expect(entry(plan, "q").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("matches the label EXACTLY, trimming whitespace and nothing else", () => {
    const control = ctrl({
      controlId: "major",
      kind: "text",
      required: true,
      visibleLabel: SAVED_QUESTION,
    });
    for (const stored of [
      `${SAVED_QUESTION}?`,
      SAVED_QUESTION.toLowerCase(),
      SAVED_QUESTION.slice(0, 10),
      `${SAVED_QUESTION} (required)`,
    ]) {
      const plan = planFor([control], {
        employerName: "Meridian Fabrication",
        savedAnswers: [saved(stored, "Invented Studies")],
      });
      expect(entry(plan, "major").action, stored).toBe("ask");
    }
    const trimmed = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(`  ${SAVED_QUESTION}  `, "Invented Studies")],
    });
    expect(entry(trimmed, "major").action).toBe("fill");
  });

  // -------------------------------------------------------------------
  // TICKET 678820d'S HAZARD: OPTION VALUES DIFFER PER SITE EVEN WHERE
  // LABELS MATCH. This is the block that says what this ticket does about
  // it, and the answer is: refuse.
  // -------------------------------------------------------------------

  const CHOICE_LABEL = "Highest level of education completed";

  it("A SAVED OPTION VALUE THE NEW FORM DOES NOT OFFER IS REFUSED, and the question is asked again", () => {
    // The commonest shape of `678820d` once answers travel: employer A's
    // select used `"bachelors"`, employer B's uses `"EDU_4"` for the same
    // visible choice. Matching on the VALUE is what keeps a wrong option out
    // of a real employer's form, and the cost of being right here is one
    // click.
    const control = ctrl({
      controlId: "edu",
      kind: "select",
      required: true,
      visibleLabel: CHOICE_LABEL,
      options: [
        { value: "EDU_4", label: "Bachelor's degree" },
        { value: "EDU_5", label: "Master's degree" },
      ],
    });
    const plan = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(CHOICE_LABEL, "bachelors")],
    });
    expect(entry(plan, "edu").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);
  });

  it("a saved option value the new form DOES offer fills, by value and with the new form's own label", () => {
    const control = ctrl({
      controlId: "edu",
      kind: "select",
      required: true,
      visibleLabel: CHOICE_LABEL,
      options: [
        { value: "bachelors", label: "Bachelor's (Meridian's own wording)" },
        { value: "masters", label: "Master's (Meridian's own wording)" },
      ],
    });
    const filled = onlyFill(
      planFor([control], {
        employerName: "Meridian Fabrication",
        savedAnswers: [saved(CHOICE_LABEL, "bachelors")],
      }),
    );
    expect(filled.value).toEqual({
      kind: "option",
      option: "bachelors",
      optionLabel: "Bachelor's (Meridian's own wording)",
    });
    expect(filled.derivation).toBe("saved_answer");
  });

  it("AN INDISTINGUISHABLE OPTION GROUP IS REFUSED RATHER THAN RESOLVED TO ITS FIRST MEMBER", () => {
    // `678820d` comment #1, measured: 28 of 28 Ashby radios ship with no
    // `value=`, so every member submits the same placeholder. Within one
    // application that ends in a loud `ControlNotOperableError` at fill
    // time. Across applications, matching a saved placeholder would silently
    // pick whatever this employer's FIRST option happens to say -- a wrong
    // answer in a real employer's form, caught two steps later if at all.
    // So the plan refuses it here, which closes the loop instead of moving
    // it.
    const control = ctrl({
      controlId: "radios",
      kind: "radio_group",
      required: true,
      visibleLabel: CHOICE_LABEL,
      options: [
        { value: "on", label: "Bachelor's degree" },
        { value: "on", label: "Master's degree" },
      ],
    });
    const plan = planFor([control], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(CHOICE_LABEL, "on")],
    });
    expect(entry(plan, "radios").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);

    // AND THE SAME ANSWER FILLS WHERE THE VALUE IDENTIFIES EXACTLY ONE
    // OPTION, so the refusal above is the ambiguity guard and not a blanket
    // ban on the placeholder value.
    const distinguishable = ctrl({
      controlId: "radios",
      kind: "radio_group",
      required: true,
      visibleLabel: CHOICE_LABEL,
      options: [
        { value: "on", label: "Bachelor's degree" },
        { value: "masters", label: "Master's degree" },
      ],
    });
    const filled = onlyFill(
      planFor([distinguishable], {
        employerName: "Meridian Fabrication",
        savedAnswers: [saved(CHOICE_LABEL, "on")],
      }),
    );
    expect(filled.value).toMatchObject({ kind: "option", option: "on" });
  });

  it("a multi-select refuses unless EVERY saved value identifies exactly one of this form's options", () => {
    const label = "Which of these tools have you used?";
    const options = [
      { value: "tool-a", label: "Invented Tool A" },
      { value: "tool-b", label: "Invented Tool B" },
      { value: "tool-a", label: "Invented Tool A (duplicate value)" },
    ];
    const ambiguous = ctrl({
      controlId: "tools",
      kind: "multi_select",
      required: true,
      visibleLabel: label,
      options,
    });
    const plan = planFor([ambiguous], {
      employerName: "Meridian Fabrication",
      savedAnswers: [saved(label, ["tool-a", "tool-b"])],
    });
    expect(entry(plan, "tools").action).toBe("ask");
    expect(filledValues(plan)).toEqual([]);

    const clean = ctrl({
      controlId: "tools",
      kind: "multi_select",
      required: true,
      visibleLabel: label,
      options: options.slice(0, 2),
    });
    const filled = onlyFill(
      planFor([clean], {
        employerName: "Meridian Fabrication",
        savedAnswers: [saved(label, ["tool-a", "tool-b"])],
      }),
    );
    expect(filled.value).toMatchObject({ kind: "options", options: ["tool-a", "tool-b"] });
  });

  it("does not disturb a control the RULES already answered: a saved answer only ever turns an ask into a fill", () => {
    // A control layer 3 and layer 4 both claim, with a stored preference
    // behind it. A saved answer carrying different text must not overwrite
    // what the rule table decided -- `consumeSavedAnswer` is reached only
    // for an `unanswered` outcome, and this is the test of that.
    const control = ctrl({
      controlId: "first-name",
      kind: "text",
      required: true,
      visibleLabel: "First name",
    });
    const filled = onlyFill(
      planFor([control], {
        preferences: { firstName: "Invented" },
        employerName: "Meridian Fabrication",
        savedAnswers: [saved("First name", "Somebody Else")],
      }),
    );
    expect(filled.value).toEqual({ kind: "text", text: "Invented" });
    expect(filled.derivation).toBe("stored");
  });
});
