import { describe, expect, it } from "vitest";
import {
  applicationMatchKey,
  companyKey,
  roleKey,
  sameApplication,
} from "../src/validation/applicationMatchKey.js";
import { jobTitleKey } from "../src/validation/jobTitleKey.js";

// --------------------------------------------------------------------------
// Ticket ed55128, epic c7015f7 section 2: the unit-level half of the dedup
// rule. No database -- these are pure functions, and test/application-dedup
// .test.ts is the half that proves the rule is actually APPLIED, against a
// real Postgres, in both orders of the Stripe case.
//
// WHY THIS FILE IS A TABLE OF PAIRS rather than a list of expected strings:
// the rule is "the two keys are EXACTLY EQUAL", so what matters is which
// spellings agree and which do not. Asserting the exact key text would also
// pin down the fold's internal spelling, which is not a promise this module
// makes (nothing stores a key -- see applicationMatchKey.ts's header).
//
// The DIFFERENT table is the more important one. Every fold that makes two
// spellings agree is also a chance to merge two genuinely different
// applications, and a wrong merge silently loses one of them; see that same
// header on which way the rule errs.
// --------------------------------------------------------------------------

/** Company spellings that MUST key the same, named as the divergence they represent. */
const SAME_COMPANY: Array<[name: string, a: string, b: string]> = [
  ["case", "Stripe", "stripe"],
  // The one this ticket exists for: a board writes the registered name and
  // an email says the brand.
  ["legal suffix with comma and period", "Stripe, Inc.", "Stripe"],
  ["legal suffix, bare", "Stripe Inc", "Stripe"],
  ["legal suffix, shouted", "STRIPE INC.", "Stripe"],
  ["LLC", "Basecamp LLC", "Basecamp"],
  ["Ltd", "Monzo Ltd", "Monzo"],
  ["Limited spelled out", "Monzo Limited", "Monzo"],
  ["GmbH", "Zalando GmbH", "Zalando"],
  // Stacked forms are ordinary, so the strip repeats.
  ["stacked Co Ltd", "Toyota Motor Co Ltd", "Toyota Motor"],
  ["ampersand vs the word", "Johnson & Johnson", "Johnson and Johnson"],
  // Apostrophes are DELETED, not spaced -- a space would produce
  // "trader joe s" and match neither spelling.
  ["apostrophe", "Trader Joe's", "Trader Joes"],
  ["curly apostrophe", "Trader Joe’s", "Trader Joes"],
  // Periods are deleted while other punctuation becomes a space. Both rows
  // below hold only because those two characters are treated differently.
  ["acronym periods", "I.B.M.", "IBM"],
  ["abbreviation period", "St. Jude", "St Jude"],
  ["hyphen vs space", "Hewlett-Packard", "Hewlett Packard"],
  ["slash vs space", "Thomson/Reuters", "Thomson Reuters"],
  ["accent", "Café Corp", "Cafe"],
  ["NFC vs NFD", "Caf\u00e9", "Cafe\u0301"],
  ["doubled internal space", "Big  Bank", "Big Bank"],
  ["surrounding whitespace", "  Stripe  ", "Stripe"],
];

/** Company spellings that MUST NOT key the same: folding must not become merging. */
const DIFFERENT_COMPANY: Array<[name: string, a: string, b: string]> = [
  ["a real extra word is a different company", "Stripe", "Stripe Technologies"],
  ["Holdings is part of a name, not a legal form", "Acme", "Acme Holdings"],
  ["Group is part of a name", "Acme", "Acme Group"],
  ["Labs is part of a name", "Acme", "Acme Labs"],
  ["a leading article is kept", "The Information", "Information"],
  ["one letter apart", "Stripe", "Striped"],
  ["a different company entirely", "Stripe", "Square"],
  // The suffix strip never runs the key down to nothing, so a company
  // actually named for a legal form keeps its identity.
  ["a company named Co is not every company", "Co", "Ltd"],
];

/** Title spellings that MUST key the same. */
const SAME_ROLE: Array<[name: string, a: string, b: string]> = [
  ["case", "Backend Engineer", "backend engineer"],
  // The real divergence between a board's rendering and a classifier's
  // reading of an email: the same qualifier, different punctuation.
  ["parenthetical vs comma qualifier", "Engineer (Senior)", "Engineer, Senior"],
  ["dash vs comma qualifier", "Engineer - Senior", "Engineer, Senior"],
  ["slash", "Engineer/Scientist", "Engineer Scientist"],
  ["trailing period", "Backend Engineer.", "Backend Engineer"],
  ["apostrophe", "Developer's Advocate", "Developers Advocate"],
  ["accent", "Chef de Cuisine", "Chef de Cuisíne"],
];

/** Title spellings that MUST NOT key the same. */
const DIFFERENT_ROLE: Array<[name: string, a: string, b: string]> = [
  // THE ONE THAT MATTERS MOST. If qualifiers were stripped rather than
  // turned into words, these two postings would be one application.
  ["a qualifier is not noise", "Engineer (Senior)", "Engineer (Junior)"],
  ["a seniority prefix is a different title", "Backend Engineer", "Senior Backend Engineer"],
  // Stated as a KNOWN consequence of the rule rather than a wish: the rule
  // compares normalised strings, not meaning. These are almost certainly
  // the same job and will be tracked as two applications.
  ["reordered words are NOT matched (deliberate)", "Backend Engineer", "Engineer, Backend"],
  ["a different discipline", "Backend Engineer", "Frontend Engineer"],
  // NICOLE'S MEASURED PREFIX COLLISIONS (ticket ed55128, comment #1): three
  // real pairs from her tracker, each within ONE company, where the shorter
  // title is a strict prefix of the longer. Any startsWith / includes /
  // normalised-substring rule merges each pair and loses a real
  // application. These are the regression tests the ticket names.
  ["prefix collision 1: a trailing qualifier", "Staff Engineer", "Staff Engineer, Automation"],
  [
    "prefix collision 2: a trailing team",
    "Senior Software Engineer",
    "Senior Software Engineer, Agentic AI",
  ],
  [
    "prefix collision 3: a trailing team with a colon",
    "Senior Backend Engineer",
    "Senior Backend Engineer, Core DevOps: Artifact Central",
  ],
  // '+' and '#' survive the fold (fable review of ed55128). Before that,
  // all three of these keyed to "c developer".
  ["C++ is not C", "C++ Developer", "C Developer"],
  ["C# is not C++", "C# Developer", "C++ Developer"],
];

/**
 * The three measured prefix pairs again, used by the test below that proves
 * the hazard is REAL at the key level -- the long key does start with the
 * short key -- so that exact equality, and nothing weaker, is what keeps
 * them apart.
 */
const PREFIX_PAIRS: Array<[short: string, long: string]> = [
  ["Staff Engineer", "Staff Engineer, Automation"],
  ["Senior Software Engineer", "Senior Software Engineer, Agentic AI"],
  ["Senior Backend Engineer", "Senior Backend Engineer, Core DevOps: Artifact Central"],
];

/**
 * The 11-role company shape (ticket ed55128, comment #1: one real employer
 * appears eleven times in Nicole's export, every row a different role).
 * Synthetic titles; the point is that company-only dedup would collapse all
 * eleven to one and the composite key must keep eleven.
 */
const ELEVEN_ROLES: readonly string[] = [
  "Staff Software Engineer, Backend",
  "Staff Software Engineer, Platform",
  "Senior Software Engineer, Payments",
  "Senior Software Engineer, Risk",
  "Senior Software Engineer, Identity",
  "Software Engineer, Growth",
  "Software Engineer, Merchant Tools",
  "Engineering Manager, Checkout",
  "Engineering Manager, Data Platform",
  "Principal Engineer",
  "Principal Engineer, Infrastructure",
];

describe("companyKey (ticket ed55128)", () => {
  for (const [name, a, b] of SAME_COMPANY) {
    it(`treats these as the same company: ${name}`, () => {
      expect(companyKey(a)).toBe(companyKey(b));
    });
  }

  for (const [name, a, b] of DIFFERENT_COMPANY) {
    it(`keeps these apart: ${name}`, () => {
      expect(companyKey(a)).not.toBe(companyKey(b));
    });
  }

  it("never returns the empty string for an all-punctuation name, and keeps two such names apart", () => {
    // Same guard, same reason, as jobTitleKey's: an empty key would
    // collapse every degenerate name onto one key and dedup them all
    // together.
    expect(companyKey("...")).not.toBe("");
    expect(companyKey("...")).not.toBe(companyKey("!!!"));
  });

  it("does not erase a name written in a script with no Latin letters", () => {
    // The strip is a punctuation denylist, not an [a-z0-9] allowlist -- an
    // allowlist would key every CJK company name to "" and merge them all.
    expect(companyKey("株式会社サイバー")).not.toBe("");
    expect(companyKey("株式会社サイバー")).not.toBe(companyKey("Другая Компания"));
  });
});

describe("roleKey (ticket ed55128)", () => {
  for (const [name, a, b] of SAME_ROLE) {
    it(`treats these as the same title: ${name}`, () => {
      expect(roleKey(a)).toBe(roleKey(b));
    });
  }

  for (const [name, a, b] of DIFFERENT_ROLE) {
    it(`keeps these apart: ${name}`, () => {
      expect(roleKey(a)).not.toBe(roleKey(b));
    });
  }

  it("the prefix hazard is real at the key level: each long key STARTS WITH its short key, and only exact equality keeps them apart", () => {
    // This test pins the structural premise: the longer normalised key does
    // start with the shorter one, so only exact equality separates them.
    // Regression coverage for a startsWith/includes mutation at the call
    // sites lives in application-dedup.test.ts, not here.
    for (const [short, long] of PREFIX_PAIRS) {
      expect(roleKey(long).startsWith(roleKey(short))).toBe(true);
      expect(roleKey(long)).not.toBe(roleKey(short));
    }
  });

  it("eleven distinct roles at one company are eleven distinct keys (company-only dedup would make them one)", () => {
    const keys = new Set(ELEVEN_ROLES.map((role) => applicationMatchKey("Elevenfold", role)));
    expect(keys.size).toBe(11);
    // And they DO share the company half -- the eleven are split by role
    // alone, which is the composite key doing exactly its job.
    expect(new Set(ELEVEN_ROLES.map(() => companyKey("Elevenfold"))).size).toBe(1);
  });

  it("is a WIDER fold than seen_job_titles' title_key, deliberately -- the two are not interchangeable", () => {
    // jobTitleKey keeps internal punctuation (test/job-title-key.test.ts
    // asserts "R.N. Supervisor" and "RN Supervisor" stay apart, because a
    // title the user typed is hers to punctuate). This key compares a job
    // board's rendering against a classifier's reading of an email, which
    // have no reason to agree on a period or a hyphen -- so here they fold.
    // Asserted rather than described so the divergence is deliberate on
    // record and cannot be "fixed" by accident in either direction.
    expect(jobTitleKey("R.N. Supervisor")).not.toBe(jobTitleKey("RN Supervisor"));
    expect(roleKey("R.N. Supervisor")).toBe(roleKey("RN Supervisor"));
  });
});

describe("applicationMatchKey (ticket ed55128)", () => {
  it("is equal exactly when both halves are equal", () => {
    expect(applicationMatchKey("Stripe, Inc.", "Backend Engineer")).toBe(
      applicationMatchKey("stripe", "backend engineer"),
    );
    expect(applicationMatchKey("Stripe", "Backend Engineer")).not.toBe(
      applicationMatchKey("Stripe", "Frontend Engineer"),
    );
    expect(applicationMatchKey("Stripe", "Backend Engineer")).not.toBe(
      applicationMatchKey("Square", "Backend Engineer"),
    );
  });

  it("cannot be confused by a word moving across the company/role boundary", () => {
    // A plain concatenation or a space separator would make these two the
    // same key. The separator is what stops "Stripe Backend" + "Engineer"
    // from colliding with "Stripe" + "Backend Engineer".
    expect(applicationMatchKey("Stripe Backend", "Engineer")).not.toBe(
      applicationMatchKey("Stripe", "Backend Engineer"),
    );
  });
});

// --------------------------------------------------------------------------
// TICKET a4a782c: sameApplication, and the one rule that cannot be expressed
// as a key.
//
// The unit-level half of the merge trap. test/application-dedup.test.ts
// proves the two CALL SITES honour it against a real Postgres and
// test/email-import.test.ts proves two such emails reach the dashboard as two
// rows; this file pins the predicate itself, because every one of those
// depends on the first line of its body.
// --------------------------------------------------------------------------
describe("sameApplication: an unknown role matches nothing (ticket a4a782c)", () => {
  it("is false for two UNKNOWN roles at the SAME company -- the merge trap", () => {
    // THE ASSERTION THE WHOLE TICKET TURNS ON. The 42 no-role messages on
    // Nicole's real import span 31 companies, so eleven share an employer
    // with another. If this were true, those eleven pairs would collapse into
    // single rows and the applications they stand for would never be created
    // -- silently, with the count reading as a success.
    expect(sameApplication("Affirm", null, "Affirm", null)).toBe(false);
    // Including when the two spellings of the company agree under the fold,
    // which is the form the collision would actually take in her data.
    expect(sameApplication("Affirm, Inc.", null, "affirm", null)).toBe(false);
    // And when the two strings are character-for-character identical, since
    // "they are the same text" is the intuition that produces the bug.
    expect(sameApplication("Affirm", null, "Affirm", null)).toBe(false);
  });

  it("is false in BOTH directions between an unknown role and a real one", () => {
    expect(sameApplication("Affirm", null, "Affirm", "Staff Engineer")).toBe(false);
    expect(sameApplication("Affirm", "Staff Engineer", "Affirm", null)).toBe(false);
  });

  it("is false even against the literal string a placeholder would have used", () => {
    // The reason the column is NULL and not "Unknown role": a placeholder is
    // ordinary text, equal to itself, and would match both another
    // placeholder and a user who typed that exact title.
    expect(sameApplication("Affirm", null, "Affirm", "Unknown role")).toBe(false);
    // Two rows that genuinely CARRY that title as text do match each other --
    // which is exactly why it must not be used as a stand-in for absence.
    expect(sameApplication("Affirm", "Unknown role", "Affirm", "unknown role")).toBe(true);
  });

  it("agrees with applicationMatchKey whenever both roles are present", () => {
    // The predicate must not be a second, divergent copy of the rule: with
    // two real roles it IS the key comparison, fold for fold.
    const pairs: Array<[string, string, string, string]> = [
      ["Stripe, Inc.", "Backend Engineer", "stripe", "backend engineer"],
      ["Stripe", "Backend Engineer", "Stripe", "Frontend Engineer"],
      ["Stripe", "Backend Engineer", "Square", "Backend Engineer"],
      ["Healthie", "Staff Engineer", "Healthie", "Staff Engineer, Automation"],
      ["Acme", "C++ Developer", "Acme", "C Developer"],
      ["Stripe Backend", "Engineer", "Stripe", "Backend Engineer"],
    ];
    for (const [aCompany, aRole, bCompany, bRole] of pairs) {
      expect(sameApplication(aCompany, aRole, bCompany, bRole)).toBe(
        applicationMatchKey(aCompany, aRole) === applicationMatchKey(bCompany, bRole),
      );
    }
  });

  it("is reflexive for a real role and never for an absent one", () => {
    expect(sameApplication("Affirm", "Staff Engineer", "Affirm", "Staff Engineer")).toBe(true);
    expect(sameApplication("Affirm", null, "Affirm", null)).toBe(false);
  });
});
