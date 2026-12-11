import type { ApplyBotPolarity, ApplyBotPreferenceKey } from "@friendly-job-finder/shared";
import type { ControlKind, InventoryControl, StructuralClaim } from "./types.js";
import {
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
export const STRUCTURAL_RULES: readonly StructuralRule[] = [
  {
    key: "requiresSponsorship",
    boolean: true,
    negated: [
      "without sponsorship",
      "without visa sponsorship",
      "without requiring sponsorship",
      "not require sponsorship",
      "not require visa sponsorship",
      "no sponsorship",
      "right to work without",
    ],
    direct: ["sponsorship", "sponsor you", "require a visa", "visa support"],
  },
  {
    key: "authorizedToWorkInUs",
    boolean: true,
    negated: [
      "not authorized to work",
      "not authorised to work",
      "not legally authorized",
      "not legally authorised",
      "not eligible to work",
    ],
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
    negated: ["not a us citizen", "not a u.s. citizen", "non us citizen"],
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
  { key: "maxTravelPercent", direct: ["travel"] },
  {
    key: "minAnnualSalaryUsd",
    direct: [
      "minimum salary",
      "minimum acceptable",
      "minimum compensation",
      "minimum annual",
      "minimum rate",
      "lowest salary",
      "lowest you would accept",
      "lowest you'd accept",
      "salary floor",
      "walk away",
    ],
  },
  {
    key: "salaryAsk",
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
    direct: ["background check", "background screening", "background investigation"],
  },
  { key: "optInNewsletters", boolean: true, direct: ["newsletter", "mailing list"] },
  {
    key: "optInJobAlerts",
    boolean: true,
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
  { key: "optInSms", boolean: true, direct: ["sms", "text message", "by text"] },
  { key: "optInWhatsapp", boolean: true, direct: ["whatsapp"] },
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
  { key: "gender", direct: ["gender", "sex "] },
  { key: "veteranStatus", direct: ["veteran", "military service"] },
  { key: "disabilityStatus", direct: ["disability", "disabled"] },
  { key: "pronouns", direct: ["pronoun"] },
];

/** The keys whose answer is a yes/no, i.e. the ones that can be negated. */
export const BOOLEAN_PREFERENCE_KEYS: ReadonlySet<ApplyBotPreferenceKey> = new Set(
  STRUCTURAL_RULES.filter((rule) => rule.boolean === true).map((rule) => rule.key),
);

function matchesRule(control: InventoryControl, rule: StructuralRule): ApplyBotPolarity | null {
  if (rule.kinds !== undefined && !rule.kinds.includes(control.kind)) return null;

  if (rule.negated !== undefined && labelMatches(control.visibleLabel, rule.negated)) {
    return "negated";
  }
  if (rule.direct !== undefined && labelMatches(control.visibleLabel, rule.direct)) {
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
      // Only a boolean question has a polarity; everything else is
      // "direct" because there is no second value to flip to.
      polarity: rule.boolean === true ? polarity : "direct",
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
