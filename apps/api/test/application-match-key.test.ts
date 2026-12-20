import { describe, expect, it } from "vitest";
import { applicationMatchKey, companyKey, roleKey } from "../src/validation/applicationMatchKey.js";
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
