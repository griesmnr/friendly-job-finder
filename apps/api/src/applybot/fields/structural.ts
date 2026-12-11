import type { ApplyBotPolarity, ApplyBotPreferenceKey } from "@friendly-job-finder/shared";
import type { ControlKind, InventoryControl, StructuralClaim } from "./types.js";
import {
  ELIGIBILITY_COMPOUND_MARKERS,
  ELIGIBILITY_NEGATION_MARKERS,
  NOT_RESUME_FILE_PHRASES,
  RESUME_PHRASES,
  labelMatches,
  normalizeForOptionMatch,
  normalizeLabel,
} from "./vocabulary.js";

/**
 * Layer 3: structural mapping (design docs/applybot-form-filling.md §3).
 *
 * An ALLOWLIST over the inventory: it claims a control's preference key, or
 * it claims nothing. It never produces a value and it can never cause a
 * fill on its own -- a claim becomes a fill only if layer 4 independently
 * agrees (§3.1). "A control only layer 3 claims is Ask."
 *
 * WHY THIS LIVES IN THIS TICKET AT ALL, since adapters are child #4's:
 * the agreement rule needs two readings, and a reading that only exists
 * inside an adapter cannot be tested without a browser. So the generic
 * reading lives here, pure, and child #4 passes its per-vendor claim in as
 * `adapterClaim` -- where, per §3, the adapter rule claims only when a
 * semantic check on the label agrees with it.
 *
 * THE PRIMARY FAILURE MODE THIS FILE IS (§3.1): "layer 3 claims a field it
 * should have left for layer 4 or for the user", and it is MORE dangerous
 * than the model layer because it is confident and silent. Two properties
 * keep it bounded: it only reads the VISIBLE label (plus the page's own
 * attributes as data, never as identity), and nothing it claims is ever
 * filled unaccompanied.
 */

interface StructuralRule {
  key: ApplyBotPreferenceKey;
  /**
   * Set for the keys that answer a yes/no question, which are the only
   * ones that can have a polarity (design §3's named exception).
   */
  boolean?: boolean;
  /**
   * The three eligibility keys, where design §3.1 rule 2 applies: a
   * general negation marker makes the claim `negated` (which asks), and a
   * compound marker makes the rule claim NOTHING -- a question asking
   * about more than the one thing we store cannot be answered from it.
   */
  eligibility?: boolean;
  /**
   * Phrases that DISQUALIFY this rule even when a `direct` phrase matched.
   * Checked first, and the reason they are safe: a disqualified rule
   * claims nothing, so the control is unclaimed and -- if required -- goes
   * to the user, rather than being answered from a neighbouring
   * question's stored value. "Have you ever FAILED a background check?" is
   * not the question `backgroundCheckConsent` answers.
   */
  exclude?: readonly string[];
  /** Checked BEFORE `direct`: a match here claims the key as negated. */
  negated?: readonly string[];
  direct?: readonly string[];
  /** The whole normalized label must equal one of these. */
  exact?: readonly string[];
  /** `autocomplete` values, matched as a prefix. */
  autocomplete?: readonly string[];
  /** Tokens in the page's own `id`/`name`. Data, not identity. */
  domTokens?: readonly string[];
  kinds?: readonly ControlKind[];
}

/**
 * ORDERED, first match wins. The order is the rule: a more specific
 * question is listed before the broader one that would also match it.
 *
 * The two places that ordering is load-bearing:
 *
 *  - `minAnnualSalaryUsd` before `salaryAsk`, so "Minimum acceptable
 *    salary" is never claimed as the ask. (The floor is Ask-only either
 *    way -- see §4.1's own note -- but a claim that named the wrong key
 *    would put the wrong question in front of the user.)
 *  - `firstName` / `lastName` / `middleName` before `fullName`, so "First
 *    Name" is not read as a full-name control.
 *
 * Where two rules genuinely both describe a label ("Are you authorised to
 * work in the US without sponsorship?" is both an authorisation and a
 * sponsorship question), first-match makes the claim deterministic and the
 * agreement rule does the rest: layer 4 reading it the other way is a
 * disagreement, which is an Ask.
 */
/**
 * Shared by the four opt-in rules. An opt-OUT box is the same question
 * asked in the negative, and these are the phrasings that reliably mean
 * it: a negated verb bound to the subject of the question.
 *
 * "unsubscribe" and "opt out" are NOT here, and that is the second half of
 * this round's fix. Requiring the rule's own topic to match as well (see
 * `matchesRule`) is necessary but not sufficient: "Send me job alerts. You
 * can unsubscribe at any time." matches the job-alerts topic AND carries
 * "unsubscribe", so it would still have been read as a negation and ticked
 * for a user who declined job alerts. Those two words appear in trailing
 * boilerplate at least as often as in a real opt-out box, and there is no
 * way to tell which from a label alone -- so they are disqualifiers
 * (`exclude`) instead, and such a control is simply not claimed.
 */
const OPT_OUT_PHRASES = [
  "do not send",
  "don't send",
  "do not contact",
  "don't contact",
  "do not want",
  "don't want",
  "do not sign me up",
  "do not add me",
  "not receive",
  "no thanks",
] as const;

/**
 * Wording that could be a genuine opt-out box or could be boilerplate
 * attached to a direct opt-in. Unclaimable either way: an unclaimed
 * optional checkbox is left as it is, and if it ARRIVES TICKED the
 * pre-ticked rule asks -- which is exactly the case where the form's
 * default would otherwise become an answer the user never gave.
 */
const OPT_OUT_AMBIGUOUS_PHRASES = ["unsubscribe", "opt out", "stop receiving"] as const;

export const STRUCTURAL_RULES: readonly StructuralRule[] = [
  {
    key: "requiresSponsorship",
    boolean: true,
    eligibility: true,
    direct: ["sponsorship", "sponsor you", "require a visa", "visa support"],
  },
  {
    key: "authorizedToWorkInUs",
    boolean: true,
    eligibility: true,
    direct: [
      "authorized to work",
      "authorised to work",
      "authorization to work",
      "authorisation to work",
      "work authorization",
      "work authorisation",
      "legally eligible to work",
      "eligible to work",
    ],
  },
  {
    key: "usCitizen",
    boolean: true,
    eligibility: true,
    direct: ["us citizen", "u.s. citizen", "united states citizen", "citizenship status"],
  },
  {
    key: "canStartImmediately",
    boolean: true,
    negated: ["unable to start immediately", "cannot start immediately"],
    direct: [
      "start immediately",
      "available immediately",
      "when can you start",
      "earliest start date",
      "start date",
      "notice period",
    ],
  },
  {
    key: "willingToRelocate",
    boolean: true,
    // "Do you require relocation ASSISTANCE?" is a question about the
    // employer's budget, not about whether the user will move; answering
    // it from `willingToRelocate` says yes to paying for something.
    exclude: ["assistance", "package", "support", "reimburse", "stipend", "cost", "expenses"],
    negated: ["unwilling to relocate", "not willing to relocate", "unable to relocate"],
    direct: ["relocate", "relocation", "willing to move"],
  },
  {
    key: "officeDaysOk",
    boolean: true,
    negated: ["unable to work from the office", "unable to come into the office"],
    direct: [
      "from the office",
      "in the office",
      "in office",
      "onsite",
      "on site",
      "on-site",
      "days a week",
      "days per week",
    ],
  },
  {
    key: "maxTravelPercent",
    // A negated travel question reaches a yes/no control, so the polarity
    // has to be read here even though the KEY is not a boolean one -- see
    // `agree()` in plan.ts, which compares polarity whenever the CONTROL
    // can carry a boolean.
    negated: [
      "unable to travel",
      "not able to travel",
      "cannot travel",
      "can't travel",
      "unwilling to travel",
      "not willing to travel",
      "no travel",
    ],
    direct: ["travel"],
  },
  {
    // BEFORE salaryAsk, and widened: the floor and the ask are different
    // questions (§4.1), and a phrasing that lands on neither rule becomes
    // an ask rather than a wrong fill -- which is what salaryAsk's
    // `exclude` below guarantees.
    key: "minAnnualSalaryUsd",
    direct: [
      "minimum salary",
      "minimum base salary",
      "minimum base",
      "minimum acceptable",
      "minimum acceptable salary",
      "minimum compensation",
      "minimum annual",
      "minimum rate",
      "minimum pay",
      "minimum you would accept",
      "minimum you'd accept",
      "lowest salary",
      "lowest base",
      "lowest you would accept",
      "lowest you'd accept",
      "least you would accept",
      "salary floor",
      "walk away",
    ],
  },
  {
    key: "salaryAsk",
    // What the user asks for is an ANNUAL figure, and it is not their
    // floor, their current pay or their history. Any of these words means
    // the box asks a different question, so the rule claims nothing and a
    // required box becomes a question for the user. Without this, "What is
    // the minimum base salary you would accept?" fills the ASK into a
    // minimum box, and "Expected monthly salary" fills an annual figure
    // into a monthly one.
    exclude: [
      "minimum",
      "lowest",
      "least",
      "accept",
      "acceptable",
      "consider",
      "monthly",
      "weekly",
      "hourly",
      "daily",
      "per hour",
      "per month",
      "per week",
      "per day",
      "floor",
      "walk away",
    ],
    direct: [
      "salary expectation",
      "expected salary",
      "desired salary",
      "salary requirement",
      "compensation expectation",
      "expected compensation",
      "desired compensation",
      "expected rate",
      "desired rate",
      "pay expectation",
      "salary",
      "compensation",
    ],
  },
  {
    key: "backgroundCheckConsent",
    boolean: true,
    // "Have you EVER FAILED a background check?" is a question about the
    // user's history, which we do not store, not a request for consent.
    exclude: ["ever", "failed", "fail", "history", "previously", "result", "been convicted"],
    direct: ["background check", "background screening", "background investigation"],
  },
  // The four opt-ins carry curated negated phrases because the stakes run
  // the other way from an eligibility question: a missed negation on "Do
  // NOT send me the newsletter" means "unticking" the box opts the user
  // IN (never-answer item 10).
  {
    key: "optInNewsletters",
    boolean: true,
    exclude: OPT_OUT_AMBIGUOUS_PHRASES,
    negated: OPT_OUT_PHRASES,
    direct: ["newsletter", "mailing list"],
  },
  {
    key: "optInJobAlerts",
    boolean: true,
    exclude: OPT_OUT_AMBIGUOUS_PHRASES,
    negated: OPT_OUT_PHRASES,
    direct: [
      "job alert",
      "similar jobs",
      "similar roles",
      "future opportunities",
      "future roles",
      "talent community",
      "talent network",
      "keep me informed",
    ],
  },
  {
    key: "optInSms",
    boolean: true,
    exclude: OPT_OUT_AMBIGUOUS_PHRASES,
    negated: OPT_OUT_PHRASES,
    direct: ["sms", "text message", "by text"],
  },
  {
    key: "optInWhatsapp",
    boolean: true,
    exclude: OPT_OUT_AMBIGUOUS_PHRASES,
    negated: OPT_OUT_PHRASES,
    direct: ["whatsapp"],
  },
  {
    key: "hasNonCompete",
    boolean: true,
    direct: ["non compete", "noncompete", "restrictive covenant"],
  },
  {
    key: "hasOutsideBusiness",
    boolean: true,
    direct: ["outside business", "other business interest", "side business", "outside employment"],
  },
  {
    key: "hasGovernmentTiesOrConflicts",
    boolean: true,
    direct: [
      "government ties",
      "government official",
      "conflict of interest",
      "politically exposed",
    ],
  },
  {
    key: "yearsOfExperience",
    // We store ONE total; "years of experience with Python" asks about one
    // technology, and filling the total there overstates it.
    exclude: [
      "experience with",
      "experience in",
      "experience using",
      "years with",
      "years in",
      "years using",
      "experience of using",
    ],
    direct: ["years of experience", "years experience", "how many years", "yrs of experience"],
  },
  {
    key: "skillRatings",
    direct: ["rate your proficiency", "proficiency in", "rate your skill", "skill level"],
  },
  { key: "aiToolsUsed", direct: ["ai tools", "which ai", "ai assistants", "ai coding"] },
  {
    key: "howDidYouHearAboutUs",
    direct: [
      "how did you hear",
      "where did you hear",
      "where did you first hear",
      "how did you find",
      "how you heard",
      "referral source",
    ],
  },
  { key: "linkedinUrl", direct: ["linkedin"], domTokens: ["linkedin"] },
  { key: "githubUrl", direct: ["github"], domTokens: ["github"] },
  {
    key: "email",
    direct: ["email", "e mail"],
    autocomplete: ["email"],
    kinds: ["email", "text"],
  },
  {
    key: "phone",
    direct: ["phone", "telephone", "mobile number", "cell number"],
    autocomplete: ["tel"],
    kinds: ["tel", "text", "number"],
  },
  {
    key: "firstName",
    direct: ["first name", "given name", "forename"],
    autocomplete: ["given-name"],
  },
  {
    key: "lastName",
    direct: ["last name", "surname", "family name"],
    autocomplete: ["family-name"],
  },
  {
    key: "middleName",
    direct: ["middle name", "middle initial"],
    autocomplete: ["additional-name"],
  },
  {
    key: "fullName",
    direct: ["full name", "your name", "legal name"],
    exact: ["name"],
    autocomplete: ["name"],
    kinds: ["text"],
  },
  { key: "city", direct: ["city", "town"] },
  {
    key: "currentLocation",
    direct: [
      "current location",
      "where are you based",
      "where do you live",
      "where are you located",
      "location",
      "based in",
      "country",
    ],
  },
  { key: "race", direct: ["race", "ethnicity", "ethnic"] },
  { key: "gender", direct: ["gender", "sex"] },
  { key: "veteranStatus", direct: ["veteran", "military service"] },
  { key: "disabilityStatus", direct: ["disability", "disabled"] },
  { key: "pronouns", direct: ["pronoun"] },
];

/** The keys whose answer is a yes/no, i.e. the ones that can be negated. */
export const BOOLEAN_PREFERENCE_KEYS: ReadonlySet<ApplyBotPreferenceKey> = new Set(
  STRUCTURAL_RULES.filter((rule) => rule.boolean === true).map((rule) => rule.key),
);

/**
 * `null` means the rule does not claim this control. `"negated"` means it
 * claims it, phrased in the negative (design §3's named exception).
 */
function matchesRule(control: InventoryControl, rule: StructuralRule): ApplyBotPolarity | null {
  if (rule.kinds !== undefined && !rule.kinds.includes(control.kind)) return null;

  // Disqualifiers first: a rule that must not claim this label claims
  // nothing, whatever else matches.
  if (rule.exclude !== undefined && labelMatches(control.visibleLabel, rule.exclude)) {
    return null;
  }

  // §3.1 rule 2, on the three eligibility keys only. These are the
  // questions where being confidently wrong is a false statement about
  // someone's legal status, and where the agreement rule offers least --
  // both layers read the same label, so neither is independent on
  // polarity.
  if (rule.eligibility === true) {
    if (labelMatches(control.visibleLabel, ELIGIBILITY_COMPOUND_MARKERS)) {
      // "Are you a U.S. citizen OR PERMANENT RESIDENT?" asks about more
      // than the one boolean we store. Claim nothing.
      return null;
    }
    const matchesEligibility =
      (rule.direct !== undefined && labelMatches(control.visibleLabel, rule.direct)) ||
      (rule.negated !== undefined && labelMatches(control.visibleLabel, rule.negated));
    if (!matchesEligibility) return null;
    return labelMatches(control.visibleLabel, ELIGIBILITY_NEGATION_MARKERS) ? "negated" : "direct";
  }

  const matchesDirect =
    rule.direct !== undefined && labelMatches(control.visibleLabel, rule.direct);

  // A NEGATION IS A MODIFIER ON THIS RULE'S OWN QUESTION, NEVER A CLAIM OF
  // ITS OWN. This used to check `negated` first and independently, so any
  // label carrying a negation phrase was claimed by the FIRST rule whose
  // negated list held it -- regardless of what the label was about. The
  // opt-in rules share one phrase list, so "Please do not contact my
  // current employer" was claimed as `optInNewsletters` negated, and a
  // stored `false` then TICKED it. The value was derived correctly from a
  // stored preference; it answered the wrong question.
  if (matchesDirect && rule.negated !== undefined) {
    if (labelMatches(control.visibleLabel, rule.negated)) return "negated";
  }
  if (matchesDirect) {
    return "direct";
  }
  if (rule.exact?.includes(normalizeLabel(control.visibleLabel)) === true) {
    return "direct";
  }
  const autocomplete = (control.autocomplete ?? "").toLowerCase().trim();
  if (
    autocomplete !== "" &&
    rule.autocomplete !== undefined &&
    rule.autocomplete.some((token) => autocomplete === token || autocomplete.endsWith(` ${token}`))
  ) {
    return "direct";
  }
  if (rule.domTokens !== undefined) {
    const haystack = normalizeForOptionMatch(
      [control.domId ?? "", control.domName ?? ""].join(" "),
    );
    if (
      haystack !== "" &&
      rule.domTokens.some((token) => haystack.includes(normalizeForOptionMatch(token)))
    ) {
      return "direct";
    }
  }
  return null;
}

/**
 * The generic layer-3 reading of one control. `null` means unclaimed,
 * which is the normal and safe answer (§6.2: unclaimed by construction).
 *
 * `adapterClaim`, when child #4 supplies one, is honoured only if this
 * reading of the visible label AGREES with it -- design §3's layer 3:
 * "Claims a control only when the vendor rule *and* a semantic check on
 * the label agree". A vendor rule whose label check fails claims nothing,
 * which leaves the control to layer 4 or to the user.
 */
export function claimStructural(
  control: InventoryControl,
  adapterClaim?: Omit<StructuralClaim, "controlId"> | null,
): StructuralClaim | null {
  const generic = genericClaim(control);

  if (adapterClaim === undefined || adapterClaim === null) return generic;
  if (generic === null) return null;
  if (generic.preferenceKey !== adapterClaim.preferenceKey) return null;
  if (generic.polarity !== adapterClaim.polarity) return null;
  return generic;
}

function genericClaim(control: InventoryControl): StructuralClaim | null {
  // A file control may only ever be claimed as the resume, and only when
  // the label does not say it is some other document. Greenhouse renders a
  // cover-letter file input next to the resume one (§2.1); attaching a
  // resume to it would be a wrong file sent to a real employer.
  if (control.kind === "file") {
    if (!labelMatches(control.visibleLabel, RESUME_PHRASES)) return null;
    if (labelMatches(control.visibleLabel, NOT_RESUME_FILE_PHRASES)) return null;
    return { controlId: control.controlId, preferenceKey: "resumeFile", polarity: "direct" };
  }

  for (const rule of STRUCTURAL_RULES) {
    const polarity = matchesRule(control, rule);
    if (polarity === null) continue;
    return {
      controlId: control.controlId,
      preferenceKey: rule.key,
      // Carried for EVERY rule that reads a polarity, not only the
      // boolean-keyed ones. `maxTravelPercent` is the case that matters:
      // its key is a number, but "Are you unable to travel up to 25%?"
      // reaches a yes/no control, and `agree()` compares polarity whenever
      // the CONTROL can carry a boolean.
      polarity,
    };
  }
  return null;
}

/** The whole-inventory layer-3 reading. */
export function claimStructuralAll(
  controls: readonly InventoryControl[],
  adapterClaims?: ReadonlyMap<string, Omit<StructuralClaim, "controlId">>,
): StructuralClaim[] {
  const claims: StructuralClaim[] = [];
  for (const control of controls) {
    const claim = claimStructural(control, adapterClaims?.get(control.controlId) ?? null);
    if (claim !== null) claims.push(claim);
  }
  return claims;
}
