import {
  type ApplicationPreferences,
  MAX_ANNUAL_SALARY_USD,
  MAX_TRAVEL_PERCENT,
  MAX_YEARS_OF_EXPERIENCE,
  SKILL_RATING_MAX,
  SKILL_RATING_MIN,
  type VoluntaryDisclosures,
} from "@friendly-job-finder/shared";

/**
 * Pure conversion between the application-preferences wire contract
 * (packages/shared ApplicationPreferences, ticket 048f161) and what the
 * form edits (ticket f92db7c). Kept out of the page component so the
 * round-trip and validation rules can be unit-tested directly.
 *
 * Text and number inputs always hold strings, so this is where "" becomes
 * null (the API's "not answered"), "100,000" becomes 100000, and the
 * skill-rating rows become the `{ name: rating }` map. Validation here
 * mirrors the API's own rules closely enough to catch the common mistakes
 * before a round trip, and names the field. The API still validates
 * everything itself; this is not the only check.
 */

/** Free-text fields: an empty (after trimming) input is sent as null. */
export const TEXT_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "email",
  "phone",
  "city",
  "linkedinUrl",
  "githubUrl",
  "currentLocation",
  "howDidYouHearAboutUs",
] as const satisfies readonly (keyof ApplicationPreferences)[];
export type TextField = (typeof TEXT_FIELDS)[number];

/**
 * Whole-number fields, each with the API's own inclusive range. Found
 * hardcoding its own two copies of MAX_ANNUAL_SALARY_USD (ticket 5284798's
 * grep for stale literals) -- fixed by importing the now-shared constant
 * rather than left as a fourth/fifth independent 10_000_000. Ticket 115414f
 * finished the set: maxTravelPercent and yearsOfExperience were the two
 * remaining hardcoded bounds (5284798 named them, deliberately left them),
 * so every bound here is now a shared import rather than a mix.
 */
export const INTEGER_FIELDS = {
  maxTravelPercent: { min: 0, max: MAX_TRAVEL_PERCENT },
  fixedSalaryAskUsd: { min: 0, max: MAX_ANNUAL_SALARY_USD },
  minAnnualSalaryUsd: { min: 0, max: MAX_ANNUAL_SALARY_USD },
  yearsOfExperience: { min: 0, max: MAX_YEARS_OF_EXPERIENCE },
} as const satisfies Partial<Record<keyof ApplicationPreferences, { min: number; max: number }>>;
export type IntegerField = keyof typeof INTEGER_FIELDS;

/** One editable skill row. `id` is only a stable React key, never sent. */
export interface SkillRow {
  id: number;
  name: string;
  /** "" while no rating is chosen, otherwise "0".."10". */
  rating: string;
}

export type ApplicationPreferencesForm = Omit<
  ApplicationPreferences,
  TextField | IntegerField | "skillRatings"
> & {
  [K in TextField | IntegerField]: string;
} & {
  skills: SkillRow[];
};

/** Human-readable label for every field, used in validation/API error messages. */
export const FIELD_LABELS: Record<keyof ApplicationPreferences, string> = {
  firstName: "First name",
  middleName: "Middle name",
  lastName: "Last name",
  email: "Email",
  phone: "Phone",
  city: "City",
  linkedinUrl: "LinkedIn URL",
  githubUrl: "GitHub URL",
  authorizedToWorkInUs: "Authorized to work in the US",
  requiresSponsorship: "Requires visa sponsorship",
  usCitizen: "US citizen",
  canStartImmediately: "Can start immediately",
  currentLocation: "Current location",
  willingToRelocate: "Willing to relocate",
  officeDaysOk: "In-office days OK",
  maxTravelPercent: "Most travel you'll accept",
  salaryAsk: "What to ask for when a range is posted",
  fixedSalaryAskUsd: "Fixed amount to ask for",
  minAnnualSalaryUsd: "Never under",
  optInNewsletters: "Newsletters",
  optInJobAlerts: "Job alerts",
  optInSms: "SMS messages",
  optInWhatsapp: "WhatsApp messages",
  hasOutsideBusiness: "Outside business",
  hasNonCompete: "Non-compete",
  hasGovernmentTiesOrConflicts: "Government ties or conflicts of interest",
  backgroundCheckConsent: "Background check consent",
  yearsOfExperience: "Years of experience",
  skillRatings: "Skill ratings",
  aiToolsUsed: "AI tools used",
  howDidYouHearAboutUs: "How did you hear about us?",
  resumeUploadConsent: "Resume upload consent",
  resumeChoiceConsent: "Resume choice consent",
  submissionMode: "Submission mode",
};

/**
 * True only for an absolute http: or https: URL. Used both to validate the
 * LinkedIn/GitHub fields before saving and, separately, before ever
 * rendering a stored value as a clickable link: a `javascript:` (or
 * `data:`, `vbscript:`, ...) URL must never become an href, whatever the
 * API accepted (git-bug f92db7c review note from 048f161 -- defense in
 * depth, not reliance on the API's checks).
 */
export function isSafeHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  return url.protocol === "http:" || url.protocol === "https:";
}

let nextSkillRowId = 1;

/** A fresh, blank skill row with a unique React key. */
export function newSkillRow(name = "", rating = ""): SkillRow {
  const row = { id: nextSkillRowId, name, rating };
  nextSkillRowId += 1;
  return row;
}

/** Loaded preferences -> form state. Skills are listed alphabetically (the API does not keep order). */
export function toForm(prefs: ApplicationPreferences): ApplicationPreferencesForm {
  const text = Object.fromEntries(TEXT_FIELDS.map((key) => [key, prefs[key] ?? ""])) as Record<
    TextField,
    string
  >;
  const integers = Object.fromEntries(
    (Object.keys(INTEGER_FIELDS) as IntegerField[]).map((key) => [
      key,
      prefs[key] === null ? "" : String(prefs[key]),
    ]),
  ) as Record<IntegerField, string>;
  const skills = Object.entries(prefs.skillRatings)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, rating]) => newSkillRow(name, String(rating)));

  return {
    ...text,
    ...integers,
    authorizedToWorkInUs: prefs.authorizedToWorkInUs,
    requiresSponsorship: prefs.requiresSponsorship,
    usCitizen: prefs.usCitizen,
    canStartImmediately: prefs.canStartImmediately,
    willingToRelocate: prefs.willingToRelocate,
    officeDaysOk: prefs.officeDaysOk,
    salaryAsk: prefs.salaryAsk,
    optInNewsletters: prefs.optInNewsletters,
    optInJobAlerts: prefs.optInJobAlerts,
    optInSms: prefs.optInSms,
    optInWhatsapp: prefs.optInWhatsapp,
    hasOutsideBusiness: prefs.hasOutsideBusiness,
    hasNonCompete: prefs.hasNonCompete,
    hasGovernmentTiesOrConflicts: prefs.hasGovernmentTiesOrConflicts,
    backgroundCheckConsent: prefs.backgroundCheckConsent,
    skills,
    aiToolsUsed: [...prefs.aiToolsUsed],
    resumeUploadConsent: prefs.resumeUploadConsent,
    resumeChoiceConsent: prefs.resumeChoiceConsent,
    submissionMode: prefs.submissionMode,
  };
}

export type FromFormResult =
  | { ok: true; value: ApplicationPreferences }
  | { ok: false; field: keyof ApplicationPreferences; message: string };

function parseInteger(raw: string, field: IntegerField): number | null | string {
  const { min, max } = INTEGER_FIELDS[field];
  // Thousands separators and a leading "$" are what people actually type
  // into a salary box; "40%" likewise for travel. Strip them, nothing else.
  const cleaned = raw.replace(/[\s,$%]/g, "");
  if (cleaned === "") return null;
  if (!/^\d+$/.test(cleaned)) return `${FIELD_LABELS[field]} must be a whole number.`;
  const value = Number(cleaned);
  if (value < min || value > max) {
    return `${FIELD_LABELS[field]} must be from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}.`;
  }
  return value;
}

const WHITESPACE = /\s/;

/** Same character class as the regex `[\u0000-\u001f\u007f]`, without a regex. */
function isControlCharacter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 0x1f || code === 0x7f;
}

/**
 * Any run of control characters (newline, carriage return, tab, ...),
 * together with the whitespace around it, becomes one space; then the
 * result is trimmed. The API rejects every text field containing a control
 * character (CONTROL_CHARACTER_PATTERN, /[\u0000-\u001f\u007f]/) with a
 * 400, but people naturally press Enter in the "How did you hear about
 * us?" textarea and paste tabs or line breaks into any field -- and the
 * error the user would then see does not say a line break was the
 * problem. So these never reach the API (f92db7c fable review).
 *
 * Implemented as a single linear pass rather than one regex: the original
 * `\s*[ctrl]+\s*` pattern backtracks quadratically on a long run of plain
 * whitespace with no control character (ec5d28d). Output is identical.
 */
export function normalizeText(value: string): string {
  const out: string[] = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    // End of the whitespace run starting at i. Control characters such as \t
    // and \n are whitespace too, so the run can contain control characters.
    let j = i;
    while (j < n && WHITESPACE.test(value[j] as string)) j += 1;
    // The regex's leading \s* gives back characters until it sits just before
    // the LAST control character in [i, j]; that is where the match's control
    // run starts. No control character in [i, j] means no match here.
    let p = -1;
    for (let q = Math.min(j, n - 1); q >= i; q -= 1) {
      if (isControlCharacter(value[q] as string)) {
        p = q;
        break;
      }
    }
    if (p !== -1) {
      let k = p;
      while (k < n && isControlCharacter(value[k] as string)) k += 1;
      while (k < n && WHITESPACE.test(value[k] as string)) k += 1;
      out.push(" ");
      i = k;
    } else {
      // Copy through the whitespace run, always advancing at least one character.
      const end = Math.max(j, i + 1);
      out.push(value.slice(i, end));
      i = end;
    }
  }
  return out.join("").trim();
}

/** Form state -> the complete PUT body, or the first problem found. */
export function fromForm(form: ApplicationPreferencesForm): FromFormResult {
  const text = {} as Record<TextField, string | null>;
  for (const key of TEXT_FIELDS) {
    const normalized = normalizeText(form[key]);
    text[key] = normalized === "" ? null : normalized;
  }
  for (const key of ["linkedinUrl", "githubUrl"] as const) {
    const value = text[key];
    if (value !== null && !isSafeHttpUrl(value)) {
      return {
        ok: false,
        field: key,
        message: `${FIELD_LABELS[key]} must be a full web address starting with https:// (or http://).`,
      };
    }
  }

  const integers = {} as Record<IntegerField, number | null>;
  for (const key of Object.keys(INTEGER_FIELDS) as IntegerField[]) {
    const parsed = parseInteger(form[key], key);
    if (typeof parsed === "string") return { ok: false, field: key, message: parsed };
    integers[key] = parsed;
  }

  // The fixed-amount value only means anything when "fixed amount" is the
  // chosen salary ask. Any stray typed value left over from a previous
  // selection is ignored (set to null) rather than sent, so switching away
  // from "fixed amount" always clears it coherently even if the page
  // itself hadn't already cleared the input.
  if (form.salaryAsk !== "fixed_amount") {
    integers.fixedSalaryAskUsd = null;
  } else if (integers.fixedSalaryAskUsd === null) {
    return {
      ok: false,
      field: "fixedSalaryAskUsd",
      message: `${FIELD_LABELS.fixedSalaryAskUsd} is required when asking for a fixed amount.`,
    };
  }

  // A Map, then Object.fromEntries, so no skill name can ever touch the
  // result's prototype (belt and braces with the "__proto__" check below).
  const ratings = new Map<string, number>();
  for (const row of form.skills) {
    const name = normalizeText(row.name);
    if (name === "" && row.rating === "") continue; // an untouched blank row
    if (name === "") {
      return { ok: false, field: "skillRatings", message: "Each rated skill needs a name." };
    }
    if (row.rating === "") {
      return {
        ok: false,
        field: "skillRatings",
        message: `Give "${name}" a rating from ${SKILL_RATING_MIN} to ${SKILL_RATING_MAX}, or remove it.`,
      };
    }
    if (name === "__proto__") {
      // Fastify's JSON body parser rejects any body containing a
      // "__proto__" key (prototype-poisoning protection) with a 400 that
      // names no field, so the user would only see "something went wrong".
      // Say why here instead.
      return {
        ok: false,
        field: "skillRatings",
        message: '"__proto__" can\'t be used as a skill name.',
      };
    }
    if (ratings.has(name)) {
      return { ok: false, field: "skillRatings", message: `"${name}" is listed more than once.` };
    }
    ratings.set(name, Number(row.rating));
  }
  const skillRatings: Record<string, number> = Object.fromEntries(ratings);

  return {
    ok: true,
    value: {
      firstName: text.firstName,
      middleName: text.middleName,
      lastName: text.lastName,
      email: text.email,
      phone: text.phone,
      city: text.city,
      linkedinUrl: text.linkedinUrl,
      githubUrl: text.githubUrl,
      authorizedToWorkInUs: form.authorizedToWorkInUs,
      requiresSponsorship: form.requiresSponsorship,
      usCitizen: form.usCitizen,
      canStartImmediately: form.canStartImmediately,
      currentLocation: text.currentLocation,
      willingToRelocate: form.willingToRelocate,
      officeDaysOk: form.officeDaysOk,
      maxTravelPercent: integers.maxTravelPercent,
      salaryAsk: form.salaryAsk,
      fixedSalaryAskUsd: integers.fixedSalaryAskUsd,
      minAnnualSalaryUsd: integers.minAnnualSalaryUsd,
      optInNewsletters: form.optInNewsletters,
      optInJobAlerts: form.optInJobAlerts,
      optInSms: form.optInSms,
      optInWhatsapp: form.optInWhatsapp,
      hasOutsideBusiness: form.hasOutsideBusiness,
      hasNonCompete: form.hasNonCompete,
      hasGovernmentTiesOrConflicts: form.hasGovernmentTiesOrConflicts,
      backgroundCheckConsent: form.backgroundCheckConsent,
      yearsOfExperience: integers.yearsOfExperience,
      skillRatings,
      // Normalized like every other text; an entry left empty is dropped
      // (the API rejects empty entries; it de-duplicates on its own).
      aiToolsUsed: form.aiToolsUsed.map(normalizeText).filter((tool) => tool !== ""),
      howDidYouHearAboutUs: text.howDidYouHearAboutUs,
      resumeUploadConsent: form.resumeUploadConsent,
      resumeChoiceConsent: form.resumeChoiceConsent,
      submissionMode: form.submissionMode,
    },
  };
}

export const NO_DISCLOSURES: VoluntaryDisclosures = {
  race: null,
  gender: null,
  veteranStatus: null,
  disabilityStatus: null,
  pronouns: null,
};

export const DISCLOSURE_KEYS = [
  "race",
  "gender",
  "veteranStatus",
  "disabilityStatus",
  "pronouns",
] as const satisfies readonly (keyof VoluntaryDisclosures)[];

export function disclosuresEqual(a: VoluntaryDisclosures, b: VoluntaryDisclosures): boolean {
  return DISCLOSURE_KEYS.every((key) => a[key] === b[key]);
}

export function hasAnyDisclosure(d: VoluntaryDisclosures): boolean {
  return DISCLOSURE_KEYS.some((key) => d[key] !== null);
}
