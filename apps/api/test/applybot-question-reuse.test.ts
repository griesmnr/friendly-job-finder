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

  it("matches a dot-suffixed stored name against its bare form in the question", () => {
    // "THORNBECK.COM" IS NOT A REAL COMPANY. `normalizeLabel` keeps ".", and
    // the tokeniser strips dots only at token EDGES, so this name used to
    // produce the single needle "thornbeck.com" -- and this question, which
    // names the employer in plain words, came back `reusable` with a
    // default-checked save box. The pre-dot token is now its own needle.
    const result = classify(ctrl("Are you a Thornbeck customer?", "radio_group"), "Thornbeck.com");
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("employer_name_in_question");
    expect(result.matched).toBe("thornbeck");
  });

  it("still matches the dot-suffixed name written out in full", () => {
    // The pre-dot needle is an ADDITION, not a replacement: a form that
    // spells the domain out must keep matching.
    const result = classify(
      ctrl("Have you ordered from Thornbeck.com before?", "radio_group"),
      "Thornbeck.com",
    );
    expect(result.reason).toBe("employer_name_in_question");
    expect(result.matched).toBe("thornbeck.com");
  });

  it("matches on a THREE-letter name token -- MIN_NAME_TOKEN_LENGTH is pinned at 3", () => {
    // "ZEL HARDWARE" IS NOT A REAL COMPANY. This is the floor constant's only
    // guard, and it is here because 3 -> 4 survived the first mutation battery
    // green. At 4, "zel" is dropped, "hardware" does not appear, the full-name
    // needle "zel hardware" does not appear -- and this question, which names
    // the employer outright, comes back `reusable` with the save box offered
    // default-checked. That is the expensive direction, so the floor gets a
    // test rather than a comment.
    const result = classify(ctrl("Are you a Zel Rewards member?", "radio_group"), "Zel Hardware");
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("employer_name_in_question");
    expect(result.matched).toBe("zel");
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
    // A dot INSIDE a token yields BOTH the written form and the bare name.
    expect(employerNeedles("Thornbeck.com").sort()).toEqual(["thornbeck.com", "thornbeck"].sort());
    // Only the part before the FIRST dot, and still subject to the token
    // floor -- a bare TLD is not identity and never becomes a needle.
    expect(employerNeedles("Zel Hardware").sort()).toEqual(
      ["zel hardware", "zel", "hardware"].sort(),
    );
    // Nothing to match on at all -- this is what makes layer 1 report that
    // it could not run, rather than that the question was clean.
    expect(employerNeedles(null)).toEqual([]);
    expect(employerNeedles("   ")).toEqual([]);
  });
});

describe("layer 2: the generically-phrased company question layer 1 cannot see", () => {
  // `kind` is part of each case because it decides what the WRONG answer
  // would have been. On a `radio_group` the phrase list is the only thing
  // standing between the question and a default-checked save box; on a
  // `textarea` the free-prose rule would catch it anyway, so a textarea case
  // cannot show that the phrase itself is load-bearing. Every inflection and
  // addition below is therefore a short, structured control.
  const cases: Array<[string, string, ControlKind]> = [
    // Nicole's six.
    ["Why do you want to work here?", "work here", "textarea"],
    ["What made you decide to join us?", "join us", "textarea"],
    ["What interests you about this role?", "this role", "textarea"],
    ["Why this company over the others you are considering?", "this company", "textarea"],
    ["What would you bring to our team?", "our team", "textarea"],
    ["Which part of our mission resonates with you?", "our mission", "textarea"],

    // HER "work here", CONJUGATED. `labelMatches` allows only a trailing "s"
    // on the whole phrase, so each of these was measured `reusable` /
    // `no_company_signal` against the shipped module -- her own phrase,
    // offering the save box on an answer about one employer.
    ["Do you know anyone who works here?", "works here", "radio_group"],
    ["Have you worked here before?", "worked here", "radio_group"],
    ["Are you currently working here?", "working here", "radio_group"],

    // The same pronoun trick in the other words a form uses for itself. All
    // measured `reusable` before being added.
    ["Why are you interested in this position?", "this position", "text"],
    ["What attracted you to this job?", "this job", "text"],
    ["What excites you most about this opportunity?", "this opportunity", "text"],
    ["Do you have any relatives employed at our company?", "our company", "radio_group"],
    ["Do you have any connection with us?", "with us", "radio_group"],
    ["Why do you want to work for us?", "for us", "text"],
    ["Have you ever been employed by us?", "by us", "radio_group"],

    // THE SIBLINGS OF THE BLOCK ABOVE, and the two commonest pre-screen
    // questions in ATS flows are in here: "Are you a current or former
    // employee?" and "Have you worked for this employer before?". All
    // measured `reusable` / `no_company_signal` before being added -- a
    // saved "yes" offered default-checked and carried to the next employer.
    ["Have you worked for this employer before?", "this employer", "radio_group"],
    ["Have you previously been employed at this organization?", "this organization", "radio_group"],
    ["Have you previously been employed at this organisation?", "this organisation", "radio_group"],
    ["Have you previously been employed at this firm?", "this firm", "radio_group"],
    ["Have you previously been employed with our organization?", "our organization", "radio_group"],
    ["Have you previously been employed with our organisation?", "our organisation", "radio_group"],
    ["Are you currently employed here?", "employed here", "radio_group"],
    ["Have you applied here before?", "applied here", "radio_group"],
    ["Have you ever interviewed here?", "interviewed here", "radio_group"],
    ["Are you a current employee?", "current employee", "radio_group"],
    ["Are you a former employee?", "former employee", "radio_group"],
    // Employment-status synonyms, measured `reusable` before being added.
    ["Are you a present employee?", "present employee", "radio_group"],
    ["Are you an existing employee?", "existing employee", "radio_group"],

    // THE ADJECTIVE-PAIR FAMILY: "current employee" / "former employee"
    // above anchor on the noun, and these are the same pre-screen question
    // in the phrasings that anchor on the adjective pair instead. All
    // measured `reusable` / `no_company_signal` before being added.
    ["Are you a current or former team member?", "current or former", "radio_group"],
    ["Are you a former or current intern here?", "former or current", "radio_group"],
    ["Are you a current or previous contractor?", "current or previous", "radio_group"],
    ["Are you a current or past vendor?", "current or past", "radio_group"],
    ["Are you applying as an internal candidate?", "internal candidate", "radio_group"],
    ["Is this an internal applicant posting?", "internal applicant", "radio_group"],

    // THE PREPOSITIONAL COMPANY FORMS, narrower than bare "the company"
    // (which stays out -- see the bound test below). All measured
    // `reusable` / `no_company_signal` before being added.
    ["Were you terminated by the company?", "by the company", "radio_group"],
    ["How long have you worked for the company?", "for the company", "text"],
    ["How long have you been at the company?", "at the company", "text"],
    ["What is your tenure with the company?", "with the company", "text"],
    ["Have you ever applied to the company before?", "to the company", "radio_group"],
    ["What do you know about the company?", "about the company", "text"],

    // Bare "our", the catch-all this list's header promises, and the one
    // sibling noun ("location") worth its own entry.
    ["Have you ever worked at any of our locations?", "our", "radio_group"],
    ["Is this location convenient for your commute?", "this location", "radio_group"],
  ];

  for (const [label, phrase, kind] of cases) {
    it(`classifies "${label}" as company-specific on "${phrase}"`, () => {
      const result = classify(ctrl(label, kind));
      expect(result.verdict).toBe("company_specific");
      expect(result.reason).toBe("company_specific_phrase");
      expect(result.matched).toBe(phrase);
    });
  }

  it("keeps 'about us' OUT: the save box still appears on how-did-you-hear", () => {
    // Her table calls this one reusable, and the additions above were chosen
    // so as not to touch it. Stated twice on purpose -- once here against the
    // phrase list and once in the describe below against layer 2 as a whole --
    // because this is the single assertion that says an added phrase went too
    // far. If a new entry turns this red, the entry is wrong, not this test.
    const result = classify(ctrl("How did you hear about us?", "select"));
    expect(result.verdict).toBe("reusable");
    expect(result.reusableAcrossEmployers).toBe(true);
  });

  it("keeps 'the company' OUT: a question about company culture in the abstract stays reusable", () => {
    // The second bound on the additions, and the one that rests on
    // measurement rather than on her table. "the company" was the obvious
    // next entry beside "this company", and it fires on this question --
    // whose answer is about the CANDIDATE's preferences and is perfectly
    // reusable. "this"/"our"/"here" can only mean the employer whose form
    // the user is standing in; "the company" can mean any company.
    //
    // `text`, not `textarea`, DELIBERATELY: on a textarea the free-prose
    // rule withholds the box regardless, so a textarea case could not tell
    // the phrase list's absence from the prose rule's presence.
    const result = classify(ctrl("Describe the company culture you thrive in", "text"));
    expect(result.verdict).toBe("reusable");
    expect(result.reason).toBe("no_company_signal");
  });

  it("catches the commonest phrasing of all, where only 'former employee' is contiguous", () => {
    // "Are you a current or former employee?" is the single most common
    // shape in this family, and "current employee" does NOT appear in it --
    // "or former" splits the two words. It is caught by the OTHER entry, so
    // this pins that the pair is listed as a pair and not collapsed into
    // one "current employee" entry that would miss this question entirely.
    const result = classify(ctrl("Are you a current or former employee?", "radio_group"));
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("company_specific_phrase");
    expect(result.matched).toBe("former employee");
  });

  it("catches the slash variant that tests punctuation normalization", () => {
    // A mutation that changes normalizeLabel's punctuation replacement from
    // " " to "" would fuse "current/former" into "currentformer" and break
    // the lookbehind on "former employee". This case pins that the
    // punctuation-to-space conversion is load-bearing, independent of the
    // other pinning in the file.
    const result = classify(ctrl("Are you a current/former employee?", "radio_group"));
    expect(result.verdict).toBe("company_specific");
    expect(result.reason).toBe("company_specific_phrase");
    expect(result.matched).toBe("former employee");
  });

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
    //
    // THIS FIXTURE USED TO BE "What excites you most about this opportunity?"
    // and was changed when "this opportunity" entered the phrase list: that
    // question is now caught one layer earlier, by name, and its case lives in
    // the layer-2 table above. The rule under test here is unchanged and still
    // reachable -- it is what catches an essay prompt that names NOTHING, and
    // this is one.
    const result = classify(ctrl("What would your first ninety days look like?", "textarea"));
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
        classify(ctrl("What would your first ninety days look like?", "textarea")),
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
