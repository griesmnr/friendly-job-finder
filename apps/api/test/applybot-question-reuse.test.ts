import { describe, expect, it } from "vitest";
import {
  type QuestionReuseClassification,
  classifyQuestionReuse,
  employerNeedles,
} from "../src/applybot/fields/reuse.js";
import type { ControlKind, InventoryControl } from "../src/applybot/fields/types.js";
import {
  COMPANY_SPECIFIC_ANSWER_PHRASES,
  isOwnWordsControl,
} from "../src/applybot/fields/vocabulary.js";

// --------------------------------------------------------------------------
// Saved-answer reuse classification (ticket f4caf89, child of d27018f).
//
// EVERY EMPLOYER NAME AND EVERY QUESTION IN THIS FILE IS INVENTED. Nicole's
// real posting and her real answers are personal data and do not belong in a
// test file -- d27018f's notes say so explicitly. What is preserved from her
// evidence is the SHAPE of each of the six questions a real posting asked
// her, and the verdict her own table assigns to each shape.
//
// "NORTHGALE ROBOTICS" IS NOT A REAL COMPANY and is used throughout as the
// employer the application belongs to.
//
// WHAT MAKES AN ASSERTION HERE FALSIFIABLE. Every verdict assertion also
// pins the `reason`, which names the LAYER that fired. A verdict-only
// assertion passes when the right answer arrives for the wrong reason --
// "Why are you interested in <employer>?" is caught by layer 1, and would
// still be withheld from the checkbox by the free-prose rule if layer 1 were
// deleted, so a verdict-only test could not tell the two apart. The mutation
// battery in this ticket's report depends on that distinction.
// --------------------------------------------------------------------------

const EMPLOYER = "Northgale Robotics";

function ctrl(
  visibleLabel: string,
  kind: ControlKind = "text",
  extra: Partial<InventoryControl> = {},
): InventoryControl {
  return {
    controlId: "c1",
    kind,
    required: false,
    visibleLabel,
    ...extra,
  };
}

/** Every classification this file produces, for the cross-cutting invariant below. */
const produced: QuestionReuseClassification[] = [];

function classify(
  control: InventoryControl,
  employerName: string | null = EMPLOYER,
): QuestionReuseClassification {
  const result = classifyQuestionReuse(control, employerName);
  produced.push(result);
  return result;
}

describe("the six question shapes from Nicole's own posting (d27018f's table)", () => {
  // The four her table calls reusable. Each is a short, structured answer
  // about the CANDIDATE, which is why saving it is the "intelligent
  // learning" she asked for rather than a surprise.
  it("classifies how-did-you-hear as reusable", () => {
    const result = classify(ctrl("How did you hear about us?", "select"));
    expect(result.verdict).toBe("reusable");
    expect(result.reason).toBe("no_company_signal");
    expect(result.reusableAcrossEmployers).toBe(true);
  });

  it("classifies highest-education as reusable", () => {
    const result = classify(ctrl("Highest Education Completed?", "select"));
    expect(result.verdict).toBe("reusable");
    expect(result.reusableAcrossEmployers).toBe(true);
  });

  it("classifies major-field-of-study as reusable", () => {
    const result = classify(ctrl("What was your major field of study?"));
    expect(result.verdict).toBe("reusable");
    expect(result.reusableAcrossEmployers).toBe(true);
  });

  it("classifies able-to-interview-in-a-named-language as reusable", () => {
    const result = classify(ctrl("Would you be able to interview in Portuguese?", "radio_group"));
    expect(result.verdict).toBe("reusable");
    expect(result.reusableAcrossEmployers).toBe(true);
  });

  // The two her table calls company-specific. Both self-identify by naming
  // the employer, which is the whole reason layer 1 exists -- "this catches
  // BOTH of her real cases for free".
  it("classifies currently-a-client-of-<employer> as company-specific, by layer 1", () => {
    const result = classify(ctrl("Are you currently a Northgale Robotics client?", "radio_group"));
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("employer_name_in_question");
    expect(result.reusableAcrossEmployers).toBe(false);
  });

  it("classifies why-interested-in-<employer> as company-specific, by layer 1 and not by the prose rule", () => {
    // Deliberately a `textarea`, which is also the free-prose shape. Layer 1
    // must win, so the reason is the employer's name and not an abstention:
    // this pins the ORDER of the two rules, not just the verdict.
    const result = classify(ctrl("Why are you interested in Northgale Robotics?", "textarea"));
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("employer_name_in_question");
  });
});

describe("layer 1: the employer's own name in the question text", () => {
  it("matches case-insensitively", () => {
    expect(classify(ctrl("Are you a NORTHGALE customer?", "radio_group")).reason).toBe(
      "employer_name_in_question",
    );
    expect(classify(ctrl("are you a northgale customer?", "radio_group")).reason).toBe(
      "employer_name_in_question",
    );
  });

  it("matches when the application row carries a legal suffix the form omits", () => {
    for (const stored of [
      "Northgale Robotics, Inc.",
      "Northgale Robotics Inc",
      "Northgale Robotics LLC",
      "Northgale Robotics Corporation",
    ]) {
      const result = classify(ctrl("Are you currently a Northgale client?", "radio_group"), stored);
      expect(result.verdict).toBe("company_specific");
      expect(result.reason).toBe("employer_name_in_question");
    }
  });

  it("matches the name used possessively", () => {
    const result = classify(
      ctrl("What appeals to you about Northgale's product line?", "textarea"),
    );
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("employer_name_in_question");
  });

  it("matches the name ANYWHERE, in a question that is not about the company at all", () => {
    // d27018f's criterion: "A question that contains the employer name
    // ANYWHERE classifies company-specific regardless of phrasing." This one
    // reads like a durable skills question and is still withheld.
    const result = classify(ctrl("How many years have you used Northgale Studio?", "number"));
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("employer_name_in_question");
  });

  it("matches on one token of a multi-word name", () => {
    const result = classify(ctrl("Have you applied to Northgale before?", "radio_group"));
    expect(result.reason).toBe("employer_name_in_question");
    expect(result.matched).toBe("northgale");
  });

  it("does not match the name as a fragment inside an ordinary word", () => {
    // The word-boundary rule `labelMatches` applies is what rules out the
    // naive-substring failure. "position" contains "ion"; a substring match
    // would classify every question on this employer's form.
    const result = classify(ctrl("What is your position on relocation?"), "Ion");
    expect(result.verdict).toBe("reusable");
  });

  it("ACCEPTS the whole-word collision on a generic company name -- it costs one click", () => {
    // Not a defect: an employer genuinely called "Box" loses the save
    // checkbox on a question that has nothing to do with it. The asymmetry
    // says this is the cheap direction, and this test exists so that
    // "accepted" is recorded as behaviour rather than assumed.
    const result = classify(ctrl("Please check this box to continue", "checkbox"), "Box");
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("employer_name_in_question");
    expect(result.matched).toBe("box");
  });

  it("derives needles from the stored name: full name plus significant tokens, legal form stripped", () => {
    expect(employerNeedles("Northgale Robotics, Inc.").sort()).toEqual(
      ["northgale robotics", "northgale", "robotics"].sort(),
    );
    // Short names keep their FULL name as a needle even below the token floor.
    expect(employerNeedles("HP")).toEqual(["hp"]);
    // Grammar words never become needles on their own.
    expect(employerNeedles("The Home Depot").sort()).toEqual(
      ["the home depot", "home", "depot"].sort(),
    );
    // Nothing to match on at all -- this is what makes layer 1 report that
    // it could not run, rather than that the question was clean.
    expect(employerNeedles(null)).toEqual([]);
    expect(employerNeedles("   ")).toEqual([]);
  });
});

describe("layer 2: the generically-phrased company question layer 1 cannot see", () => {
  const cases: Array<[string, string]> = [
    ["Why do you want to work here?", "work here"],
    ["What made you decide to join us?", "join us"],
    ["What interests you about this role?", "this role"],
    ["Why this company over the others you are considering?", "this company"],
    ["What would you bring to our team?", "our team"],
    ["Which part of our mission resonates with you?", "our mission"],
  ];

  for (const [label, phrase] of cases) {
    it(`classifies "${label}" as company-specific on "${phrase}"`, () => {
      const result = classify(ctrl(label, "textarea"));
      expect(result.verdict).toBe("company_specific");
      expect(result.reason).toBe("company_specific_phrase");
      expect(result.matched).toBe(phrase);
    });
  }

  it("fires even when the employer name is unknown, because it does not need one", () => {
    const result = classify(ctrl("Why do you want to work here?", "textarea"), null);
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("company_specific_phrase");
  });

  it("does not fire on the reusable shape that merely says 'us'", () => {
    // "How did you hear about us?" is the trap: it names the employer by
    // pronoun and is still reusable, because the ANSWER ("LinkedIn") is
    // about the candidate's channel, not the company.
    const result = classify(ctrl("How did you hear about us?", "select"));
    expect(result.verdict).toBe("reusable");
  });

  it("covers every phrase in the shipped list", () => {
    // Pins the list against a silent addition that nothing exercises.
    expect([...COMPANY_SPECIFIC_ANSWER_PHRASES].sort()).toEqual(cases.map(([, p]) => p).sort());
  });
});

describe("undecided is a real third answer, and it is NEVER reported as reusable", () => {
  it("is undecided when there is no usable employer name to run layer 1 against", () => {
    // The application row's `company` can be null -- a failed email-import
    // reading lands `no_company`. Without a name, "Are you currently a
    // client?" cannot be told from "Are you currently a <employer> client?".
    const result = classify(ctrl("Are you currently a client?", "radio_group"), null);
    expect(result.verdict).toBe("undecided");
    expect(result.reason).toBe("employer_name_unknown");
    expect(result.reusableAcrossEmployers).toBe(false);
    expect(result.verdict).not.toBe("reusable");
  });

  it("is undecided when the stored employer name normalizes to nothing", () => {
    const result = classify(ctrl("Highest Education Completed?", "select"), "   ");
    expect(result.verdict).toBe("undecided");
    expect(result.reason).toBe("employer_name_unknown");
    expect(result.reusableAcrossEmployers).toBe(false);
  });

  it("is undecided on free prose with no company signal -- layer 3's deferred job", () => {
    // Matches no curated phrase and names no employer, and its answer is
    // still about exactly one company. Offering a default-checked save box
    // here is the harm d27018f is designed against.
    const result = classify(ctrl("What excites you most about this opportunity?", "textarea"));
    expect(result.verdict).toBe("undecided");
    expect(result.reason).toBe("free_prose_needs_a_reading");
    expect(result.reusableAcrossEmployers).toBe(false);
    expect(result.verdict).not.toBe("reusable");
  });

  it("is undecided when there is no question text for either layer to read", () => {
    const result = classify(ctrl("   "));
    expect(result.verdict).toBe("undecided");
    expect(result.reason).toBe("no_question_text");
    expect(result.reusableAcrossEmployers).toBe(false);
  });

  it("reaches all three undecided reasons", () => {
    // A reason that cannot be produced is a dead branch pretending to be a
    // rule. This asserts the set, not the individual cases above.
    const reasons = new Set(
      [
        classify(ctrl("Are you currently a client?", "radio_group"), null),
        classify(ctrl("What excites you most about this opportunity?", "textarea")),
        classify(ctrl("")),
      ].map((result) => result.reason),
    );
    expect(reasons).toEqual(
      new Set(["employer_name_unknown", "free_prose_needs_a_reading", "no_question_text"]),
    );
  });
});

describe("the signature's guard rail", () => {
  it("keeps reusableAcrossEmployers in step with verdict on every classification this file produced", () => {
    // The field is redundant with `verdict` on purpose: it is what makes the
    // careless `verdict !== company_specific` caller safe. This asserts the
    // two cannot drift, across every value produced by every test above.
    //
    // One representative of each verdict is classified here as well, so this
    // test does not depend on which tests ran before it.
    classify(ctrl("Highest Education Completed?", "select"));
    classify(ctrl("Are you currently a Northgale Robotics client?", "radio_group"));
    classify(ctrl("Are you currently a client?", "radio_group"), null);
    expect(produced.length).toBeGreaterThan(20);
    for (const result of produced) {
      expect(result.reusableAcrossEmployers).toBe(result.verdict === "reusable");
    }
    // And that all three verdicts actually occur in that population, so the
    // loop is not vacuously true over one verdict.
    expect(new Set(produced.map((r) => r.verdict))).toEqual(
      new Set(["reusable", "company_specific", "undecided"]),
    );
  });

  it("never reports undecided or company_specific as reusable", () => {
    for (const result of produced) {
      if (result.verdict !== "reusable") expect(result.reusableAcrossEmployers).toBe(false);
    }
  });
});

describe("orthogonal to the own-words refusal -- the two mechanisms must not be merged", () => {
  it("classifies an own-words question as reusable when its answer is about the candidate", () => {
    // `isOwnWordsControl` says the USER must write this (ApplyBot does not
    // author prose in her voice). This classification says the ANSWER is
    // reusable. Both are true at once, which is exactly what f4caf89 means
    // by orthogonal -- and a merged list could not express it.
    const control = ctrl("Tell us about the highest degree you completed");
    expect(isOwnWordsControl(control)).toBe(true);
    const result = classify(control);
    expect(result.verdict).toBe("reusable");
    expect(result.reusableAcrossEmployers).toBe(true);
  });

  it("classifies a company-specific question that is NOT own-words", () => {
    const control = ctrl("Are you currently a Northgale Robotics client?", "radio_group");
    expect(isOwnWordsControl(control)).toBe(false);
    expect(classify(control).verdict).toBe("company_specific");
  });
});

describe("what the classification deliberately does not read", () => {
  it("ignores captured option text, which is ANSWER text and not question text", () => {
    // "this role" inside an option is the user's channel for hearing about
    // the job, not a company-specific question. Scanning options would hand
    // layer 2 the answer to classify.
    const result = classify(
      ctrl("How did you hear about us?", "select", {
        options: [
          { value: "friend", label: "A friend told me about this role" },
          { value: "board", label: "A job board" },
        ],
      }),
    );
    expect(result.verdict).toBe("reusable");
  });

  it("ignores accessibleName, which this directory uses only as a cross-check", () => {
    const result = classify(
      ctrl("What was your major field of study?", "text", {
        accessibleName: "Why do you want to work at Northgale Robotics?",
      }),
    );
    expect(result.verdict).toBe("reusable");
  });
});
