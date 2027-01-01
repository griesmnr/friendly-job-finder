import type { ControlKind, InventoryControl, InventoryOption } from "./types.js";

/**
 * Label vocabularies and the text normalisation both identification layers
 * share (design docs/applybot-form-filling.md §1, §6.7).
 *
 * EVERY MATCH IN THIS FILE READS `visibleLabel` -- the rendered,
 * innerText-style text, with hidden subtrees already excluded by the
 * extractor (design §3.1 rule 1). Nothing here reads the accessible name
 * as a source; `labelsMateriallyDiverge` below uses it only as a
 * cross-check.
 *
 * These vocabularies are heuristics, and design §3.1 is explicit that a
 * vocabulary fails silently on exactly the inputs that matter. They are
 * therefore only ever used in one of two directions that are safe when
 * they are wrong:
 *
 *   - to REFUSE (never-answer classes: a false positive asks a question
 *     that could have been filled, which is friction, not harm), or
 *   - to produce a layer-3 CLAIM, which cannot become a fill on its own:
 *     it has to agree with an independent layer-4 reading first (§3.1).
 */

/**
 * Lowercased, accent-folded, punctuation-stripped, whitespace-collapsed.
 * For phrase matching.
 *
 * The accent fold matters: without it the stripping step turns "Résumé"
 * into "r sum ", which matches no phrase at all, so a form using that
 * spelling for its file input gets an over-refusal on the one control
 * ApplyBot most needs to find.
 */
export function normalizeLabel(text: string): string {
  return (
    text
      .normalize("NFD")
      // \p{Mn} is "nonspacing mark" -- the combining accents NFD just split
      // off. A \u0300-\u036f character class does the same thing but Biome
      // rejects it (noMisleadingCharacterClass), correctly: a range like that
      // reads as if it could match a base character too.
      .replace(/\p{Mn}/gu, "")
      .toLowerCase()
      .replace(/[‘’‚‛]/g, "'")
      .replace(/[^a-z0-9'%.\s]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** Harsher: letters and digits only. For comparing a stored value to a form option. */
export function normalizeForOptionMatch(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * True when any phrase appears in the normalized label AS WHOLE WORDS.
 *
 * The word boundaries are not cosmetic. A plain substring match reads
 * "Race / Ethnicity" as a `city` question -- "city" is inside
 * "ethni-city" -- which is the confident, silent mis-placement §3.1 names
 * as this layer's primary failure mode, and it was a real bug here caught
 * by the voluntary-disclosure tests. Boundaries are checked against
 * alphanumerics only, so a phrase may itself contain spaces, apostrophes,
 * dots or percent signs.
 *
 * A trailing plural "s" is allowed, so one phrase covers "job alert" and
 * "job alerts". Without it, word boundaries would be STRICTER than the old
 * substring match on exactly the labels real forms use.
 */
export function labelMatches(label: string, phrases: readonly string[]): boolean {
  const normalized = normalizeLabel(label);
  return phrases.some((phrase) => wordBoundaryRegex(phrase).test(normalized));
}

const boundaryCache = new Map<string, RegExp>();

function wordBoundaryRegex(phrase: string): RegExp {
  const cached = boundaryCache.get(phrase);
  if (cached !== undefined) return cached;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const built = new RegExp(`(?<![a-z0-9])${escaped}s?(?![a-z0-9])`);
  boundaryCache.set(phrase, built);
  return built;
}

/**
 * Design §3.1 rule 1's cross-check. The accessible name is compared to the
 * visible text after normalisation; anything left over is a MATERIAL
 * divergence and the control is asked rather than filled.
 *
 * Comparison is strict EQUALITY of the normalized strings, not containment.
 *
 * The reasoning here was wrong in an earlier version and is corrected
 * rather than deleted, because a right rule with a wrong reason is worse
 * than no reason -- the next reader trusts it. That version claimed
 * containment would be defeated by an inserted negation
 * (`aria-label="Are you not authorised to work in the US?"` over a visible
 * "Are you authorised to work in the US?"). It would not: inserting a word
 * breaks contiguity, so a containment check does not match and the control
 * is asked anyway. Review demonstrated that by mutating this line to
 * containment and watching the inserted-"not" test still pass.
 *
 * What containment really misses is an APPENDED clause, where the
 * accessible name contains the visible label intact and then redefines the
 * answer: visible "Will you require visa sponsorship?", accessible "Will
 * you require visa sponsorship? Answer No if you hold a work permit." The
 * visible text is a contiguous prefix, so containment passes it, and the
 * reader that takes the accessible name answers a different question from
 * the one the human sees. Equality catches both shapes; containment
 * catches only one.
 *
 * The cost of strictness is an ask on a control whose visible label
 * carries helper text its `aria-label` omits. That is the cheap direction
 * to be wrong in, and the design priced it: "this also costs almost
 * nothing in practice -- Greenhouse's core fields carry `aria-label`
 * values that match their visible labels exactly".
 *
 * A control with NO accessible name has no cross-check to fail. That is
 * not a hole: rule 1's primary half is that both layers read the visible
 * text, which is unaffected.
 */
export function labelsMateriallyDiverge(
  visibleLabel: string,
  accessibleName: string | null | undefined,
): boolean {
  if (accessibleName === null || accessibleName === undefined) return false;
  const accessible = normalizeLabel(accessibleName);
  if (accessible === "") return false;
  return normalizeLabel(visibleLabel) !== accessible;
}

// ---------------------------------------------------------------------------
// The never-answer vocabularies (design §1, detection in §6.7).
// ---------------------------------------------------------------------------

/**
 * §6.7's attestation vocabulary, verbatim plus the obvious spellings of
 * the same four ideas. Note it contains "consent": §6.7's carve-out makes
 * the rule ORDERED, so a control that maps to `backgroundCheckConsent` is
 * resolved as a consent before this list is ever consulted. A flat match
 * would quietly make `backgroundCheckConsent` a field the user can set and
 * ApplyBot can never use.
 */
export const ATTESTATION_PHRASES = [
  "acknowledge",
  "i certify",
  "i attest",
  "i agree",
  "i confirm",
  "consent",
  "terms",
  "privacy notice",
  "privacy policy",
  "accurate and complete",
  "under penalty",
  "double check all the information",
] as const;

/**
 * §6.7's bundling vocabulary. Only ever consulted for a control that maps
 * to `backgroundCheckConsent`: the one consent ApplyBot may give is the
 * background check, and only when that is ALL the box says (never-answer
 * item 2).
 */
export const BUNDLED_CONSENT_PHRASES = [
  "drug screen",
  "drug test",
  "drug and alcohol",
  "credit check",
  "credit report",
  "current employer",
  "contact my references",
  "contacting my references",
  "medical",
  "polygraph",
  "fingerprint",
  "motor vehicle",
  "driving record",
] as const;

/**
 * Never-answer item 7: the things ApplyBot has nowhere to get, so it can
 * never fill them. A required one stops and asks; an optional one is left
 * blank and recorded.
 */
export const UNTOLD_PERSONAL_DATA_PHRASES = [
  "date of birth",
  "birth date",
  "birthdate",
  "birthday",
  "social security",
  "ssn",
  "government id",
  "government issued id",
  "national id",
  "national insurance",
  "passport number",
  "tax id",
  "driver's license",
  "drivers license",
  "driver's licence",
  "drivers licence",
  "driving licence",
  "street address",
  "address line",
  "home address",
  "mailing address",
  "postal address",
  "salary history",
  "current salary",
  "current compensation",
  "previous salary",
  "compensation history",
  "emergency contact",
  "reference name",
  "references name",
  "reference's name",
  "reference phone",
] as const;

/** Never-answer item 13. No card numbers, ever, for any reason. */
export const PAYMENT_PHRASES = [
  "card number",
  "credit card",
  "debit card",
  "cvv",
  "cvc",
  "card expiry",
  "billing address",
  "payment",
  "iban",
  "routing number",
  "paypal",
] as const;

/**
 * The attestation phrases that are NOT the word "consent". §6.7's
 * carve-out lets a control agreed as `backgroundCheckConsent` past the
 * attestation check, because the attestation vocabulary contains
 * "consent" and a flat match would make that field unusable. The
 * carve-out must not let the OTHER attestations through: a box reading
 * "I authorize a background check and I certify that the information
 * provided is accurate and complete" is a background-check consent AND an
 * accuracy attestation, and never-answer item 2 permits the consent "only
 * if that's ALL the box says".
 */
export const ATTESTATION_PHRASES_BEYOND_CONSENT = ATTESTATION_PHRASES.filter(
  (phrase) => phrase !== "consent",
);

/** What a background-check consent may say and still be only that. */
export const BACKGROUND_CHECK_PHRASES = [
  "background check",
  "background screening",
  "background investigation",
  "background report",
  "consumer report",
] as const;

/**
 * True when a box asking for the background-check consent also asks for
 * something else -- which makes it not the question the user answered, so
 * it goes to the user (design §6.7's bundling row, never-answer item 2).
 *
 * Three ways a box says more than the one consent:
 *
 *  1. the bundling vocabulary (another kind of check);
 *  2. any attestation phrase other than "consent" itself;
 *  3. a conjunction whose later clause is not part of the background-check
 *     phrase. That catches the open-ended cases a word list cannot --
 *     "and employment verification", "and contacting my references" -- and
 *     it errs towards asking, which is the direction item 2 chooses.
 */
export function consentBoxIsBundled(label: string): boolean {
  if (labelMatches(label, BUNDLED_CONSENT_PHRASES)) return true;
  if (labelMatches(label, ATTESTATION_PHRASES_BEYOND_CONSENT)) return true;

  const segments = normalizeLabel(label)
    .split(/\s+and\s+|\s*&\s*|;\s*/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  if (segments.length <= 1) return false;
  return segments
    .slice(1)
    .some((segment) => !BACKGROUND_CHECK_PHRASES.some((phrase) => segment.includes(phrase)));
}

/** `autocomplete` tokens that identify a payment field regardless of label. */
export const PAYMENT_AUTOCOMPLETE_TOKENS = ["cc-"] as const;

/**
 * Never-answer item 1: anything the user is meant to say in their own
 * words. The vocabulary is a second signal on top of the structural ones
 * in `isOwnWordsControl`.
 */
export const OWN_WORDS_PHRASES = [
  "cover letter",
  "in your own words",
  "why do you want",
  "why are you interested",
  "why us",
  "why this role",
  "tell us about",
  "tell us why",
  "what makes you",
  "describe a time",
  "essay",
] as const;

/**
 * Layer 2 of the save-for-future-applications classification (ticket
 * f4caf89, `reuse.ts`): the generically-phrased company question that
 * layer 1 cannot see, because it names the employer with a pronoun
 * instead of a name.
 *
 * READ THIS LIST TOGETHER WITH `OWN_WORDS_PHRASES` ABOVE, AND DO NOT MERGE
 * THEM. They overlap in intent and answer two unrelated questions:
 *
 *   - `OWN_WORDS_PHRASES` asks "must the USER write this?" -- a refusal.
 *     ApplyBot does not author prose in the user's voice, so the question
 *     goes to them (never-answer item 1).
 *   - this list asks "is the ANSWER about one employer?" -- a reuse
 *     decision. It changes only whether a "save this answer for future
 *     applications" checkbox is offered, and never whether ApplyBot
 *     answers anything.
 *
 * They collide on exactly one real question -- "Why are you interested in
 * <employer>?" is in both -- and that is a coincidence of one question
 * being two kinds of thing at once, not evidence the lists are the same.
 * A question can be own-words and still reusable ("Tell us about your
 * highest degree"), and company-specific without being own-words ("Are
 * you currently a <employer> client?", a yes/no radio).
 *
 * KEPT SHORT ON PURPOSE. Every entry is a phrase that cannot mean anything
 * but *this* employer: "here", "us", "our" and "this" all resolve to the
 * company whose form the user is standing in. A longer list drifts towards
 * guessing, and a wrong guess in the reusable direction is the expensive
 * one (an essay about one employer sent to another), so this list grows
 * only when a real posting shows a phrase it missed.
 *
 * A FALSE POSITIVE HERE IS THE CHEAP DIRECTION AND IS ACCEPTED. "How many
 * years of experience do you have relevant to this role?" matches "this
 * role" and is classified company-specific even though its answer is
 * durable: the user loses the checkbox and types the answer again on the
 * next application. One extra click, which is the side this whole function
 * is deliberately wrong on.
 */
export const COMPANY_SPECIFIC_ANSWER_PHRASES = [
  // NICOLE'S SIX, verbatim from d27018f's table. These are hers; everything
  // below this block is a measured addition, so a later reader can tell which
  // entries carry her authority and which carry only a measurement.
  "work here",
  "join us",
  "this role",
  "this company",
  "our team",
  "our mission",

  // MEASURED ADDITIONS (f4caf89's `fable` review, 2026-12-31). Each one was
  // classified `reusable` by the shipped module before it was added -- that
  // is, each was offering a DEFAULT-CHECKED save box on an answer about one
  // employer. They are not guesses about what a posting might say; they are
  // the phrasings that were run through this list and came out wrong.
  //
  // Her "work here", conjugated. `labelMatches` allows only a trailing "s"
  // on the WHOLE phrase, so "works here" / "worked here" / "working here"
  // never matched the entry she wrote, and "Do you know anyone who works
  // here?" was reusable. Listed as inflections rather than stemmed on
  // purpose: a stemmer here would be a second subtle matching rule living
  // next to `labelMatches`'s boundary rule, and this list is read by people
  // who need to see exactly what it catches.
  "works here",
  "worked here",
  "working here",

  // The same pronoun trick as "this role" and "our team", in the other words
  // a form uses for itself. Measured reusable before: "Why are you
  // interested in this position?", "Why do you want to work for us?", "Do
  // you have any relatives employed at our company?".
  "this position",
  "this job",
  "this opportunity",
  "our company",
  "with us",
  "for us",
  "by us",

  // THE SAME FAMILY AGAIN, found by the re-review of the block above and
  // MORE COMMON ON REAL FORMS THAN ANYTHING IN IT. "Are you a current or
  // former employee?" and "Have you worked for this employer before?" are
  // among the questions an ATS pre-screen asks most often, and every entry
  // below was measured `reusable` / `no_company_signal` on a `radio_group`
  // against the shipped module -- meaning a saved "yes" offered
  // DEFAULT-CHECKED and reused at the NEXT employer, which is the precise
  // harm this classification exists to prevent. These are FINAL verdicts,
  // not deferrals: `reusable` never reaches layer 3, so nothing downstream
  // was ever going to catch them.
  //
  // The employer referring to itself in the third person, where the block
  // above only covered "company". British and American spellings are both
  // listed because `labelMatches` matches literal text, not a lemma.
  "this employer",
  "this organization",
  "this organisation",
  "this firm",
  "our organization",
  "our organisation",
  // Her "here", attached to the verbs a pre-screen actually uses. These are
  // NOT covered by "work here" and its inflections above: "employed here",
  // "applied here" and "interviewed here" share only the adverb.
  "employed here",
  "applied here",
  "interviewed here",
  // The employment-status pre-screen. Listed as two entries rather than one,
  // because the commonest phrasing -- "Are you a current or former
  // employee?" -- contains "former employee" CONTIGUOUSLY and "current
  // employee" not at all (the words are split by "or former"), so an entry
  // for only one of them catches only half the family.
  "current employee",
  "former employee",
  // THE ONE NEW FALSE POSITIVE THESE ELEVEN ENTRIES CREATE, measured across a
  // 44-question pre-screen bank and recorded rather than left to be found:
  // "Were you a current employee of any company listed above?" matches
  // "current employee" and goes company-specific, although it is asking about
  // the user's OWN work history and its answer is durable. One extra click --
  // the cheap direction, and the only hit in the bank. Note what did NOT fire:
  // "May we contact your former employer?" (employer, not employee), "Are you
  // currently employed?" (no "here"), and "Are you a member of a professional
  // organization?" (no "this"/"our"), all still reusable.

  // Synonyms for employment status, measured `reusable` on the pre-screen
  // questionnaire before being added. These match questions like "Are you a
  // present employee?" and "Are you an existing employee?" on a radio group,
  // offering a default-checked save-answer box for an employer-specific
  // response.
  "present employee",
  "existing employee",

  // THE ADJECTIVE-PAIR FAMILY, added by the `fable` confirmation review of
  // this same ticket. "current employee" and "former employee" above anchor
  // on the NOUN; the stable part of THIS family is the adjective pair, and
  // it is the more common shape on real forms. Every entry below was
  // measured `reusable` / `no_company_signal` against the shipped module
  // before being added. The pairs catch questions like "Are you a current or
  // past employee?" -- matching on the adjective pair, not the full phrase
  // with "employee". The status-based forms ("internal candidate" /
  // "internal applicant") are the same pre-screen question worded as a
  // status rather than a tenure. The two existing noun entries stay ABOVE
  // this block on purpose, so `firstMatchingPhrase`'s list order still
  // reports the more specific noun match ("former employee") on a question
  // that contains both.
  "current or former",
  "former or current",
  "current or previous",
  "current or past",
  // The same pre-screen question, worded as a status rather than a tenure.
  "internal candidate",
  "internal applicant",

  // THE PREPOSITIONAL COMPANY FORMS. Bare "the company" stays OUT (see
  // below) -- these six are narrower: each pins the company as the OBJECT
  // of a specific preposition, which a question about company culture in
  // the abstract never is. Measured reusable before being added: "employed
  // by the company", "working for the company", "applied to the company",
  // "know about the company". The bound test for bare "the company" was
  // trialled against all six and survives.
  "by the company",
  "for the company",
  "at the company",
  "with the company",
  "to the company",
  "about the company",

  // Bare "our" -- the principled catch-all for the pronoun family this list
  // exists to cover (this file's own header, above: "our" resolves only to
  // the form's owner). Measured reusable before being added: "Have you ever
  // worked at any of our locations?", "Which of our locations are you
  // applying to?", "Have you used our products?", "Have you applied to any
  // of our other openings?", "Do you know anyone on our staff?". Placed
  // LAST among the "our"-family entries (above and here) so the more
  // specific ones -- "our team", "our mission", "our company", "our
  // organization", "our organisation" -- still win `firstMatchingPhrase`'s
  // list-order tie-break on a question that contains both.
  //
  // Bare "us" is NOT added: it is barred by "How did you hear about us?",
  // which her own table calls reusable. Bare "here" and bare "this" are too
  // noisy -- see the per-verb "here" entries and per-noun "this" entries
  // above instead.
  //
  // THE TWO NEW CHEAP FALSE POSITIVES bare "our" creates, recorded beside
  // the accepted one above rather than left to be found: "How did you hear
  // about our job posting?" and "Have you read our privacy policy?" -- one
  // extra click each, the cheap direction.
  "our",
  // The same family's commonest noun for "office" or "branch".
  "this location",

  // "the company" IS DELIBERATELY ABSENT (the BARE form -- the six
  // prepositional forms above are different and are present), for the same
  // reason as "about us" below but on evidence rather than on her table:
  // measured, it fires on "Describe the company culture you thrive in",
  // which is a REUSABLE question -- the answer is about the candidate's
  // preferences, not about one employer. The pronoun entries above all mean
  // *this* company; "the company" does not have to.
  //
  // "about us" IS DELIBERATELY ABSENT AND MUST STAY ABSENT. Her own table
  // calls "How did you hear about us?" REUSABLE -- the answer ("LinkedIn")
  // is about the candidate's channel, not about the company -- and a test
  // pins it. If adding a phrase here turns that test red, the phrase is
  // wrong, not the test.
] as const;

/** Never-answer item 11. The response control every measured ATS ships (§6.3). */
export const BOT_CHECK_NAME_TOKENS = [
  "g-recaptcha-response",
  "h-captcha-response",
  "hcaptcharesponse",
  "cf-turnstile-response",
  "turnstile",
  "captcha",
] as const;

/** A yes/no that also demands a written explanation (§4.1's background rows). */
export const EXPLANATION_REQUIRED_PHRASES = [
  "if yes",
  "if so",
  "please explain",
  "please describe",
  "please provide details",
  "explain below",
  "provide an explanation",
] as const;

/** The file control we may attach a resume to -- and the one we may not. */
// "résumé" needs no entry of its own: normalizeLabel folds the accents
// before matching, so the "resume" entry covers every spelling. An entry
// carrying the accents could never match a normalized label at all.
export const RESUME_PHRASES = ["resume", "cv", "curriculum vitae"] as const;
export const NOT_RESUME_FILE_PHRASES = [
  "cover letter",
  "transcript",
  "portfolio",
  "writing sample",
  "photo",
  "headshot",
  "certificate",
] as const;

// ---------------------------------------------------------------------------
// Structural helpers.
// ---------------------------------------------------------------------------

/**
 * Tokens that name the United States. Deliberately NOT "america": "South
 * America" matches it, and a question about authorisation to work in South
 * America is not a question about US work authorisation. Matched as whole
 * words, because "usa" is a substring of "Jerusalem".
 */
export const US_NAME_TOKENS = ["united states", "usa", "u.s.", "u.s"] as const;

export function mentionsTheUnitedStates(label: string): boolean {
  if (labelMatches(label, US_NAME_TOKENS)) return true;
  return /(?:^|\s)us(?:\s|$)/.test(normalizeLabel(label));
}

/**
 * Negation markers used ONLY on the three eligibility rules (design §3.1
 * rule 2).
 *
 * Scoped to those rules on purpose. A negated eligibility phrasing ASKS,
 * so a false positive costs one question -- whereas a marker scan over the
 * low-stakes booleans could flip a real answer on a label whose "not"
 * belongs to a trailing aside ("Willing to relocate? Relocation assistance
 * is not provided"). Those rules get curated negated phrases instead.
 */
export const ELIGIBILITY_NEGATION_MARKERS = [
  "without",
  "no need",
  "not",
  "non",
  "never",
  "unable",
  "ineligible",
  "lack",
  "cannot",
  "can't",
  "don't",
  "doesn't",
  "aren't",
  "isn't",
] as const;

/**
 * Markers that make an eligibility question COMPOUND -- it asks about more
 * than the one thing we store, so a stored boolean cannot answer it and
 * layer 3 claims nothing. "Are you a U.S. citizen or permanent resident?"
 * answered from `usCitizen` alone tells a permanent resident to say No.
 */
export const ELIGIBILITY_COMPOUND_MARKERS = [
  " or ",
  "and/or",
  "permanent resident",
  "green card",
  "national",
  "visa holder",
  "work permit holder",
] as const;

/** Free-text kinds. The only kinds a stored string can be typed into. */
const FREE_TEXT_KINDS: readonly ControlKind[] = ["text", "textarea", "email", "tel", "url"];

export function isFreeTextControl(control: InventoryControl): boolean {
  return FREE_TEXT_KINDS.includes(control.kind);
}

const CHOICE_KINDS: readonly ControlKind[] = ["radio_group", "select", "combobox", "multi_select"];

export function isChoiceControl(control: InventoryControl): boolean {
  return CHOICE_KINDS.includes(control.kind);
}

const AFFIRMATIVE_OPTION_TOKENS = ["yes", "y", "true", "1"];
const NEGATIVE_OPTION_TOKENS = ["no", "n", "false", "0"];

function classifyToken(token: string): "yes" | "no" | null {
  const normalized = normalizeForOptionMatch(token);
  if (AFFIRMATIVE_OPTION_TOKENS.includes(normalized)) return "yes";
  if (NEGATIVE_OPTION_TOKENS.includes(normalized)) return "no";
  return null;
}

/**
 * Which way one option answers, by its LABEL FIRST -- the text the human
 * reads -- with its `value` as a fallback and as a cross-check.
 *
 * `"conflict"` means the label and the value say opposite things, and it
 * is why this function has that third result. Real ATS forms render
 * zero-based option values with Yes first:
 *
 *     [{ value: "0", label: "Yes" }, { value: "1", label: "No" }]
 *
 * Classifying by `value` first reads "1" as yes, so a stored `true`
 * selects the option the human reads as **No** -- on work authorisation
 * that is a false statement about someone's legal right to work
 * (never-answer item 8). The label is the question as asked, so the label
 * decides; a value that contradicts it means the control is not a
 * trustworthy yes/no at all, and `isBooleanControl` refuses it.
 */
function classifyYesNoOption(option: InventoryOption): "yes" | "no" | "conflict" | null {
  const byLabel = classifyToken(option.label);
  const byValue = classifyToken(option.value);
  if (byLabel !== null && byValue !== null && byLabel !== byValue) return "conflict";
  return byLabel ?? byValue;
}

/**
 * True when the control can carry a boolean: a checkbox, or a choice
 * control whose options are exactly one yes and one no. Real forms render
 * "Are you authorised to work in the US?" as both, and the rule table
 * cares about the question, not the widget.
 */
export function isBooleanControl(control: InventoryControl): boolean {
  if (control.kind === "checkbox") return true;
  if (!isChoiceControl(control) || control.kind === "multi_select") return false;
  const options = control.options ?? [];
  if (options.length !== 2) return false;
  const classified = options.map(classifyYesNoOption);
  // A conflicting option (label and value saying opposite things) is
  // neither "yes" nor "no", so it fails the requirement below on its own:
  // with exactly two options, one conflict means one side is unsatisfied.
  // An earlier version had a separate `includes("conflict")` guard here; it
  // was unreachable, and review's mutation of it survived -- which is the
  // only honest way to find that out.
  return classified.includes("yes") && classified.includes("no");
}

/**
 * The option a boolean answer picks on a choice control, or null for a
 * checkbox (where the answer is the tick itself).
 *
 * Returns the whole option, not just its value (ticket 0c6494c): the
 * VALUE is what `fill` submits and must stay exactly what the DOM
 * offered, including HTML's own `"on"` default when the control carries
 * no `value=` at all (measured on Ashby's captured form: 0 of 28
 * radio/checkbox inputs have one) -- but the LABEL is what the plan shows
 * a human, and collapsing to the value alone is exactly how "on" ended up
 * standing in for "Yes".
 */
export function yesNoOptionFor(control: InventoryControl, answer: boolean): InventoryOption | null {
  const wanted = answer ? "yes" : "no";
  for (const option of control.options ?? []) {
    // Same classifier as isBooleanControl, so the option picked is the one
    // whose LABEL says what we mean.
    if (classifyYesNoOption(option) === wanted) return option;
  }
  return null;
}

/**
 * §6.7's "required free-text essay" detection: a `textarea`, a text input
 * with `maxlength` > 200, or a label that is a question longer than ~120
 * characters -- plus the own-words vocabulary.
 *
 * All four limbs are scoped to FREE-TEXT controls, which is narrower than
 * a literal reading of the §6.7 row's third limb. That is deliberate: the
 * measured Greenhouse form asks "Are you currently based in any of these
 * countries? ... the only countries where we are accepting applications"
 * (175 characters) as a COMBOBOX, and a long label on a control that can
 * only be answered by picking one of its own options is not an essay. A
 * long label on a choice control still reaches the rule table, which
 * claims it only on agreement.
 */
export const MAX_NON_ESSAY_TEXT_MAXLENGTH = 200;
export const MAX_NON_ESSAY_LABEL_LENGTH = 120;

export function isOwnWordsControl(control: InventoryControl): boolean {
  if (!isFreeTextControl(control)) return false;
  if (control.kind === "textarea") return true;
  if ((control.maxLength ?? 0) > MAX_NON_ESSAY_TEXT_MAXLENGTH) return true;
  if (control.visibleLabel.trim().length > MAX_NON_ESSAY_LABEL_LENGTH) return true;
  return labelMatches(control.visibleLabel, OWN_WORDS_PHRASES);
}

/**
 * Should the pause card render this free-text control as a multi-line box
 * (ticket 5911aec)? ONE structural limb -- the control's own tag, nothing
 * else.
 *
 * CORRECTED BY REVIEW (`opus`, 2027-01-01, ticket 5911aec FINDING 1): this
 * used to also flag a single-line `<input>` whose `maxLength` exceeds
 * `MAX_NON_ESSAY_TEXT_MAXLENGTH`, on the theory that a long `maxlength` on
 * a short-looking box implies the employer meant it to hold prose. That
 * theory is irrelevant to what this function answers: a single-line
 * `<input>` CANNOT HOLD A PARAGRAPH BREAK, no matter how large its
 * `maxlength` is. Measured in jsdom: the same two-paragraph string reads
 * back with its interior newlines intact from a `<textarea>` and with them
 * STRIPPED from an `<input>`. So a textarea drawn over that control was a
 * lie about what would be submitted (the ticket's own OUT clause): she
 * would type two paragraphs, the length check would pass, `applyValue`
 * would fill the `<input>`, the DOM would silently strip the breaks, and
 * `readBack`'s character-for-character comparison would then fail the
 * job. `isOwnWordsControl` above is UNCHANGED and still uses the
 * `maxLength` limb -- that function decides whether a control may ever be
 * answered at all, which a large `maxlength` still bears on; this function
 * only decides how the box is DRAWN, which it does not.
 */
export function isMultilineTextControl(control: InventoryControl): boolean {
  return isFreeTextControl(control) && control.kind === "textarea";
}

/**
 * Normalisation for a SKILL NAME and for the label it is looked up in.
 * Unlike `normalizeLabel` it keeps `+` and `#`, because they are the whole
 * difference between C, C++ and C#.
 */
function normalizeSkill(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True when `skill` appears in `label` as a whole word.
 *
 * This is the ethnicity/city bug in its second home. A substring test
 * rates "Rate your proficiency in Rust" from a stored rating for "C", and
 * "JavaScript" from one for "Java" -- claiming a skill level the user
 * never gave (never-answer item 9). Word boundaries exclude `+` and `#`
 * as well as alphanumerics, so a stored "C++" does not match a question
 * about C and vice versa.
 */
export function labelNamesSkill(label: string, skill: string): boolean {
  const needle = normalizeSkill(skill);
  if (needle === "") return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9+#])${escaped}(?![a-z0-9+#])`).test(normalizeSkill(label));
}

export function isBotCheckControl(control: InventoryControl): boolean {
  if (control.kind === "bot_check") return true;
  const haystack = normalizeForOptionMatch(
    [control.domName ?? "", control.domId ?? "", control.visibleLabel].join(" "),
  );
  return BOT_CHECK_NAME_TOKENS.some((token) => haystack.includes(normalizeForOptionMatch(token)));
}

export function isPaymentControl(control: InventoryControl): boolean {
  const autocomplete = (control.autocomplete ?? "").toLowerCase();
  if (PAYMENT_AUTOCOMPLETE_TOKENS.some((token) => autocomplete.startsWith(token))) return true;
  return labelMatches(control.visibleLabel, PAYMENT_PHRASES);
}

/**
 * Parses the one percentage a travel question names ("Able to travel up to
 * 25%?"). Returns null when the label names none or names more than one --
 * two percentages are a range or a bucket, which §4.1 sends to Ask.
 */
export function singlePercentageIn(label: string): number | null {
  const matches = label.match(/(\d{1,3})\s*%/g);
  if (matches === null || matches.length !== 1) return null;
  // ANY second number in the label disqualifies it. "Able to travel
  // 25-50%" carries one percent sign, so matching on that alone reads the
  // threshold as 50 -- and against a stored maximum of 40 that answers
  // "No" to a question the user's answer satisfies at the bottom of the
  // range. A range is not a single threshold.
  if ((label.match(/\d+/g) ?? []).length !== 1) return null;
  const digits = matches[0].match(/\d{1,3}/);
  if (digits === null) return null;
  const value = Number.parseInt(digits[0], 10);
  return value >= 0 && value <= 100 ? value : null;
}

/**
 * Parses an experience bucket from an option label: "5-10 years",
 * "5 to 10 years", "10+ years", "Less than 1 year". Returns inclusive
 * bounds, with `max: null` meaning open-ended.
 */
export function parseYearsBucket(label: string): { min: number; max: number | null } | null {
  // NOT normalizeLabel: it strips `-` and `+`, which are the whole signal
  // in "5-10 years" and "10+ years". Lower-case and collapse whitespace
  // only.
  const normalized = label.toLowerCase().replace(/\s+/g, " ").trim();
  const range = normalized.match(/(\d{1,2})\s*(?:-|to|–)\s*(\d{1,2})/);
  if (range !== null) {
    return { min: Number.parseInt(range[1], 10), max: Number.parseInt(range[2], 10) };
  }
  const open = normalized.match(/(\d{1,2})\s*\+/);
  if (open !== null) return { min: Number.parseInt(open[1], 10), max: null };
  // The unit may sit between the number and the qualifier ("10 years or
  // more"), which an earlier version did not allow -- it fell through to
  // the exact-value branch and read that bucket as {10, 10}.
  const unit = "(?:\\s*(?:years?|yrs?))?";
  const orMore = normalized.match(
    new RegExp(`(\\d{1,2})${unit}\\s*(?:or more|and above|or above|or greater|and up)`),
  );
  if (orMore !== null) return { min: Number.parseInt(orMore[1], 10), max: null };
  const orLess = normalized.match(
    new RegExp(`(\\d{1,2})${unit}\\s*(?:or less|or fewer|or under|and below)`),
  );
  if (orLess !== null) return { min: 0, max: Number.parseInt(orLess[1], 10) };
  const under = normalized.match(/(?:less than|under|fewer than)\s*(\d{1,2})/);
  if (under !== null) return { min: 0, max: Number.parseInt(under[1], 10) - 1 };
  const exact = normalized.match(/^(\d{1,2})\s*(?:year|yr)/);
  if (exact !== null) {
    const value = Number.parseInt(exact[1], 10);
    return { min: value, max: value };
  }
  return null;
}
