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

/** Lowercased, punctuation-stripped, whitespace-collapsed. For phrase matching. */
export function normalizeLabel(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[^a-z0-9'%.\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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
 * Comparison is strict equality of the normalized strings, not containment.
 * Containment would be defeated by exactly the attack this exists to catch:
 * `aria-label="Are you not authorised to work in the US?"` over a visible
 * "Are you authorised to work in the US?" contains the visible text as a
 * subsequence, so a lenient check passes it and both readers take the
 * accessible name's polarity while the human reads the opposite question.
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
export const RESUME_PHRASES = ["resume", "résumé", "cv", "curriculum vitae"] as const;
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

/** Free-text kinds. The only kinds a stored string can be typed into. */
const FREE_TEXT_KINDS: readonly ControlKind[] = ["text", "textarea", "email", "tel", "url"];

export function isFreeTextControl(control: InventoryControl): boolean {
  return FREE_TEXT_KINDS.includes(control.kind);
}

const CHOICE_KINDS: readonly ControlKind[] = ["radio_group", "select", "combobox", "multi_select"];

export function isChoiceControl(control: InventoryControl): boolean {
  return CHOICE_KINDS.includes(control.kind);
}

const AFFIRMATIVE_OPTION_VALUES = ["yes", "y", "true", "1"];
const NEGATIVE_OPTION_VALUES = ["no", "n", "false", "0"];

function classifyYesNoOption(option: InventoryOption): "yes" | "no" | null {
  for (const candidate of [option.value, option.label]) {
    const normalized = normalizeForOptionMatch(candidate);
    if (AFFIRMATIVE_OPTION_VALUES.includes(normalized)) return "yes";
    if (NEGATIVE_OPTION_VALUES.includes(normalized)) return "no";
  }
  return null;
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
  return classified.includes("yes") && classified.includes("no");
}

/**
 * The option a boolean answer picks on a choice control, or null for a
 * checkbox (where the answer is the tick itself).
 */
export function yesNoOptionFor(control: InventoryControl, answer: boolean): string | null {
  const wanted = answer ? "yes" : "no";
  for (const option of control.options ?? []) {
    if (classifyYesNoOption(option) === wanted) return option.value;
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
  const orMore = normalized.match(/(\d{1,2})\s*(?:or more|and above|or above)/);
  if (orMore !== null) return { min: Number.parseInt(orMore[1], 10), max: null };
  const under = normalized.match(/(?:less than|under|fewer than)\s*(\d{1,2})/);
  if (under !== null) return { min: 0, max: Number.parseInt(under[1], 10) - 1 };
  const exact = normalized.match(/^(\d{1,2})\s*(?:year|yr)/);
  if (exact !== null) {
    const value = Number.parseInt(exact[1], 10);
    return { min: value, max: value };
  }
  return null;
}
