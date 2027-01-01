import {
  type ApplicationPreferences,
  type ApplicationPreferencesNudgeDismissedResponse,
  type ApplicationPreferencesResponse,
  DISABILITY_STATUS_OPTIONS,
  GENDER_OPTIONS,
  MAX_ANNUAL_SALARY_USD,
  MAX_TRAVEL_PERCENT,
  MAX_YEARS_OF_EXPERIENCE,
  PRONOUN_OPTIONS,
  RACE_OPTIONS,
  SALARY_ASKS,
  SKILL_RATING_MAX,
  SKILL_RATING_MIN,
  SUBMISSION_MODES,
  VETERAN_STATUS_OPTIONS,
  type VoluntaryDisclosures,
  isSalaryAsk,
  isSubmissionMode,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requireSession } from "../auth/session.js";
import {
  deleteVoluntaryDisclosures,
  dismissApplicationPreferencesNudge,
  findApplicationPreferences,
  findApplicationPreferencesNudgeDismissed,
  findVoluntaryDisclosures,
  upsertApplicationPreferences,
  upsertVoluntaryDisclosures,
} from "../db/queries.js";
import type { StoredApplicationPreferences } from "../db/types.js";
import { CONTROL_CHARACTER_PATTERN, MAX_ENTRY_LENGTH } from "../validation/constants.js";
import { scrubDatabaseError } from "./db-errors.js";

// --------------------------------------------------------------------------
// Application preferences (ticket 048f161, epic c02e645): the answers a
// future apply assistant would put on job applications. These routes only
// store and return them. Nothing here, or anywhere else yet, applies to or
// submits anything.
//
//   GET    /application-preferences
//   PUT    /application-preferences
//   GET    /application-preferences/voluntary-disclosures
//   PUT    /application-preferences/voluntary-disclosures
//   DELETE /application-preferences/voluntary-disclosures
//   GET    /application-preferences/nudge-dismissed
//   POST   /application-preferences/dismiss-nudge
//
// The last two (ticket df4a5db) are unrelated to the preferences data
// itself: they back the dashboard's ApplicationPreferencesNudge card's
// "No thanks" button, a one-way per-user flag (users.
// application_preferences_nudge_dismissed) that permanently suppresses
// that nudge once set. They live in this file, as their own sub-resource,
// rather than as fields folded into GET/PUT /application-preferences above,
// because that full-replace contract (every key required, unknown keys
// rejected) is the wrong shape for a flag that is set exactly once, by its
// own action, and is otherwise never part of what a client "saves".
// Same pattern as /preferences (src/preferences/routes.ts): one row per
// user, GET never 404s (an unsaved user gets the defaults), PUT is a full
// replace in which every key is required, and every field is validated
// before anything is written. A PUT body with a key this API does not know
// is REJECTED, not ignored. That turns a typo, a snake_case key, or a
// disclosure field sent to the wrong endpoint into a 400, instead of a 200
// that silently saved something other than what the client meant.
//
// VOLUNTARY DISCLOSURES (race, gender, veteran, disability, pronouns) are
// sensitive personal data. Nicole decided on 2026-12-07 (git-bug 048f161
// comment) that they get their own table, their own endpoints and their own
// DELETE, and that they are not encrypted at rest for v1. The full
// reasoning is on migrations/1796800000005_create-voluntary-disclosures.ts.
// What that means for this file:
//
//  - The main GET/PUT never read or write disclosures, and the main PUT
//    rejects a disclosure key (see above), so the two cannot get mixed up.
//  - DELETE removes the disclosures row only. Application preferences are
//    untouched.
//  - Every response from these routes is sent with `Cache-Control:
//    no-store` (as the auth routes already do), so a browser or proxy does
//    not keep a copy of this personal data.
//  - Request bodies never reach the logs: the app's request serializer
//    (src/app.ts) logs only method, URL, host and IP. Validation also runs
//    BEFORE any write. That matters because a Postgres CHECK violation's
//    DETAIL contains the entire failing row, and that row must never end up
//    in an error log.
//  - If a database error happens anyway (a bug, or schema drift between
//    the route's checks and the table's CHECKs), every DB call here is
//    wrapped so that only a scrubbed summary (SQLSTATE and constraint,
//    table and column NAMES; see ./db-errors.ts) is logged or returned.
//    The raw pg error, with its detail/where/message, never is.
// --------------------------------------------------------------------------

type FieldResult<T> = { ok: true; value: T } | { ok: false; message: string };
type Parser<T> = (raw: unknown, field: string) => FieldResult<T>;

/** Longest URL accepted (LinkedIn/GitHub profile links). */
const MAX_URL_LENGTH = 500;
/** Longest free-text answer accepted ("How did you hear about us?"). */
const MAX_LONG_TEXT_LENGTH = 1000;
/** Most skills or AI tools in one list. */
const MAX_LIST_ENTRIES = 50;
/** Longest skill or AI tool name. */
const MAX_NAME_LENGTH = 100;

// MAX_ANNUAL_SALARY_USD (bound on fixedSalaryAskUsd/minAnnualSalaryUsd
// below) moved to packages/shared by ticket 5284798 -- see its doc comment
// there. Previously exported from here (ticket af70329) so ApplyBot's fill
// plan (fields/plan.ts) could share the same value without a fourth copy;
// submission/index.ts now imports it from @friendly-job-finder/shared
// directly instead.
// MAX_YEARS_OF_EXPERIENCE and MAX_TRAVEL_PERCENT (bounds on
// yearsOfExperience/maxTravelPercent below) moved to packages/shared by
// ticket 115414f, finishing the set 5284798 named but left -- see their
// doc comments there.

/** Deliberately loose: something@something.tld, no spaces. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

/**
 * Checks a required string that has already been trimmed: well-formed
 * Unicode, non-empty, at most `maxLength` characters, no control characters.
 *
 * Well-formed means no lone UTF-16 surrogate (e.g. "a\ud800", which
 * JSON.parse accepts from a "\ud800" escape). Without this check such a
 * string fails two different ways further down: as a skill_ratings KEY it
 * makes Postgres reject the jsonb with a raw 500 (22P02), and in a text
 * column pg silently stores it as U+FFFD, so the saved value is not what
 * was sent. Every text field goes through here, so every one gets a 400.
 */
function checkText(value: string, field: string, maxLength: number): string | null {
  if (!value.isWellFormed()) return `${field} must be valid Unicode text.`;
  if (value === "") return `${field} must not be empty.`;
  if (value.length > maxLength) return `${field} must be at most ${maxLength} characters.`;
  if (CONTROL_CHARACTER_PATTERN.test(value)) return `${field} must not contain control characters.`;
  return null;
}

/**
 * A nullable free-text answer. The key must be present. `null`, or a string
 * that is empty after trimming, means "not answered" and is stored as null.
 */
function optionalText(maxLength: number): Parser<string | null> {
  return (raw, field) => {
    if (raw === undefined) return fail(`${field} is required (use null for no answer).`);
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== "string") return fail(`${field} must be a string or null.`);
    const trimmed = raw.trim();
    if (trimmed === "") return { ok: true, value: null };
    const problem = checkText(trimmed, field, maxLength);
    return problem === null ? { ok: true, value: trimmed } : fail(problem);
  };
}

const optionalEmail: Parser<string | null> = (raw, field) => {
  const result = optionalText(MAX_ENTRY_LENGTH)(raw, field);
  if (result.ok && result.value !== null && !EMAIL_SHAPE.test(result.value)) {
    return fail(`${field} must look like an email address.`);
  }
  return result;
};

/** Starts with http:// or https://. Case-insensitive, since URL schemes are. */
const HTTP_URL_PREFIX = /^https?:\/\//i;

/**
 * A nullable profile link (LinkedIn, GitHub). Must start with http:// or
 * https://, so a javascript:, data: or vbscript: value is refused instead of
 * being stored as a "URL".
 */
const optionalHttpUrl: Parser<string | null> = (raw, field) => {
  const result = optionalText(MAX_URL_LENGTH)(raw, field);
  if (result.ok && result.value !== null && !HTTP_URL_PREFIX.test(result.value)) {
    return fail(`${field} must be an http:// or https:// URL.`);
  }
  return result;
};

/** A yes/no answer that may be unanswered: true, false or null. */
const optionalBoolean: Parser<boolean | null> = (raw, field) => {
  if (raw === undefined) return fail(`${field} is required (use null for no answer).`);
  if (raw === null || typeof raw === "boolean") return { ok: true, value: raw };
  return fail(`${field} must be true, false or null.`);
};

/** An opt-in or consent: a real boolean, never null. */
const requiredBoolean: Parser<boolean> = (raw, field) => {
  if (raw === undefined) return fail(`${field} is required.`);
  if (typeof raw === "boolean") return { ok: true, value: raw };
  return fail(`${field} must be true or false.`);
};

/** A whole number in [min, max], or null for no answer. */
function optionalInteger(min: number, max: number): Parser<number | null> {
  return (raw, field) => {
    if (raw === undefined) return fail(`${field} is required (use null for no answer).`);
    if (raw === null) return { ok: true, value: null };
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
      return fail(`${field} must be a whole number from ${min} to ${max}, or null.`);
    }
    return { ok: true, value: raw };
  };
}

/** A list of names (AI tools used): trimmed, de-duplicated, may be empty. */
const nameList: Parser<string[]> = (raw, field) => {
  if (raw === undefined) return fail(`${field} is required.`);
  if (!Array.isArray(raw)) return fail(`${field} must be an array of strings.`);
  if (raw.length > MAX_LIST_ENTRIES) {
    return fail(`${field} must have at most ${MAX_LIST_ENTRIES} entries.`);
  }
  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") return fail(`${field} must be an array of strings.`);
    const trimmed = entry.trim();
    const problem = checkText(trimmed, `${field} entries`, MAX_NAME_LENGTH);
    if (problem !== null) return fail(problem);
    if (!values.includes(trimmed)) values.push(trimmed);
  }
  return { ok: true, value: values };
};

/**
 * Skill name -> whole-number rating, e.g. { "Python": 7 }. Names are
 * trimmed. Two names that are the same after trimming are REJECTED rather
 * than merged, because there would be no right answer for which rating
 * wins.
 *
 * Epic c02e645 says the assistant must "never claim skills not actually
 * used". That is deliberately NOT checked here or in the database: nothing
 * on the server can tell whether a rating reflects real use. It belongs to
 * the form (ticket f92db7c, the application-preferences page), which can
 * warn the user or ask them to confirm. See the migration header for
 * 1796800000004.
 */
const skillRatings: Parser<Record<string, number>> = (raw, field) => {
  if (raw === undefined) return fail(`${field} is required.`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return fail(`${field} must be an object mapping skill names to ratings.`);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_LIST_ENTRIES) {
    return fail(`${field} must have at most ${MAX_LIST_ENTRIES} skills.`);
  }
  // A null-prototype object, so a skill literally named "__proto__" is
  // stored as an ordinary key, not treated as the object's prototype.
  const ratings: Record<string, number> = Object.create(null);
  for (const [name, rating] of entries) {
    const trimmed = name.trim();
    const problem = checkText(trimmed, `${field} skill names`, MAX_NAME_LENGTH);
    if (problem !== null) return fail(problem);
    if (Object.hasOwn(ratings, trimmed)) {
      return fail(`${field} lists "${trimmed}" more than once.`);
    }
    if (
      typeof rating !== "number" ||
      !Number.isInteger(rating) ||
      rating < SKILL_RATING_MIN ||
      rating > SKILL_RATING_MAX
    ) {
      return fail(
        `${field} ratings must be whole numbers from ${SKILL_RATING_MIN} to ${SKILL_RATING_MAX}.`,
      );
    }
    ratings[trimmed] = rating;
  }
  return { ok: true, value: { ...ratings } };
};

const submissionMode: Parser<ApplicationPreferences["submissionMode"]> = (raw, field) => {
  if (raw === undefined) return fail(`${field} is required.`);
  if (isSubmissionMode(raw)) return { ok: true, value: raw };
  return fail(`${field} must be one of: ${SUBMISSION_MODES.join(", ")}.`);
};

/**
 * The four-way salary-ask choice (ticket a2830b9), or null for "not yet
 * chosen". Unlike submissionMode, this field is nullable -- there is no
 * cautious default to fall back to, since each of the four options is a
 * real, different instruction to the bot.
 */
const salaryAsk: Parser<ApplicationPreferences["salaryAsk"]> = (raw, field) => {
  if (raw === undefined) return fail(`${field} is required (use null for no answer).`);
  if (raw === null) return { ok: true, value: null };
  if (isSalaryAsk(raw)) return { ok: true, value: raw };
  return fail(`${field} must be one of: ${SALARY_ASKS.join(", ")}, or null.`);
};

/**
 * One parser per ApplicationPreferences field. The `satisfies` clause makes
 * the compiler reject a field without a parser, so every field is always
 * validated. This map's keys are also exactly the keys a PUT body may
 * contain.
 */
const APPLICATION_PREFERENCES_PARSERS = {
  firstName: optionalText(MAX_ENTRY_LENGTH),
  middleName: optionalText(MAX_ENTRY_LENGTH),
  lastName: optionalText(MAX_ENTRY_LENGTH),
  email: optionalEmail,
  phone: optionalText(MAX_ENTRY_LENGTH),
  city: optionalText(MAX_ENTRY_LENGTH),
  linkedinUrl: optionalHttpUrl,
  githubUrl: optionalHttpUrl,
  authorizedToWorkInUs: optionalBoolean,
  requiresSponsorship: optionalBoolean,
  usCitizen: optionalBoolean,
  canStartImmediately: optionalBoolean,
  currentLocation: optionalText(MAX_ENTRY_LENGTH),
  willingToRelocate: optionalBoolean,
  officeDaysOk: optionalBoolean,
  maxTravelPercent: optionalInteger(0, MAX_TRAVEL_PERCENT),
  salaryAsk,
  fixedSalaryAskUsd: optionalInteger(0, MAX_ANNUAL_SALARY_USD),
  minAnnualSalaryUsd: optionalInteger(0, MAX_ANNUAL_SALARY_USD),
  optInNewsletters: requiredBoolean,
  optInJobAlerts: requiredBoolean,
  optInSms: requiredBoolean,
  optInWhatsapp: requiredBoolean,
  hasOutsideBusiness: optionalBoolean,
  hasNonCompete: optionalBoolean,
  hasGovernmentTiesOrConflicts: optionalBoolean,
  backgroundCheckConsent: requiredBoolean,
  yearsOfExperience: optionalInteger(0, MAX_YEARS_OF_EXPERIENCE),
  skillRatings,
  aiToolsUsed: nameList,
  howDidYouHearAboutUs: optionalText(MAX_LONG_TEXT_LENGTH),
  resumeUploadConsent: requiredBoolean,
  resumeChoiceConsent: requiredBoolean,
  submissionMode,
} satisfies { [K in keyof ApplicationPreferences]: Parser<ApplicationPreferences[K]> };

const APPLICATION_PREFERENCES_KEYS = Object.keys(
  APPLICATION_PREFERENCES_PARSERS,
) as (keyof ApplicationPreferences)[];

/**
 * What GET answers for a user who has never saved application preferences:
 * nothing answered, every opt-in and consent off, and the cautious
 * submission mode.
 */
export const DEFAULT_APPLICATION_PREFERENCES: ApplicationPreferences = {
  firstName: null,
  middleName: null,
  lastName: null,
  email: null,
  phone: null,
  city: null,
  linkedinUrl: null,
  githubUrl: null,
  authorizedToWorkInUs: null,
  requiresSponsorship: null,
  usCitizen: null,
  canStartImmediately: null,
  currentLocation: null,
  willingToRelocate: null,
  officeDaysOk: null,
  maxTravelPercent: null,
  salaryAsk: null,
  fixedSalaryAskUsd: null,
  minAnnualSalaryUsd: null,
  optInNewsletters: false,
  optInJobAlerts: false,
  optInSms: false,
  optInWhatsapp: false,
  hasOutsideBusiness: null,
  hasNonCompete: null,
  hasGovernmentTiesOrConflicts: null,
  backgroundCheckConsent: false,
  yearsOfExperience: null,
  skillRatings: {},
  aiToolsUsed: [],
  howDidYouHearAboutUs: null,
  resumeUploadConsent: false,
  // ASK, for a user who has never saved. Ticket 17cb833 pins this
  // direction: not consenting is both the safe answer and exactly
  // today's behaviour, so an existing user keeps what they had.
  resumeChoiceConsent: false,
  submissionMode: "prep_only",
};

const VOLUNTARY_DISCLOSURE_OPTIONS = {
  race: RACE_OPTIONS,
  gender: GENDER_OPTIONS,
  veteranStatus: VETERAN_STATUS_OPTIONS,
  disabilityStatus: DISABILITY_STATUS_OPTIONS,
  pronouns: PRONOUN_OPTIONS,
} as const satisfies Record<keyof VoluntaryDisclosures, readonly string[]>;

const VOLUNTARY_DISCLOSURE_KEYS = Object.keys(
  VOLUNTARY_DISCLOSURE_OPTIONS,
) as (keyof VoluntaryDisclosures)[];

const NO_DISCLOSURES: VoluntaryDisclosures = {
  race: null,
  gender: null,
  veteranStatus: null,
  disabilityStatus: null,
  pronouns: null,
};

/**
 * The cross-field half of the fixed-amount rule that the per-field
 * parsers above can't see on their own: `fixedSalaryAskUsd` must be
 * present when `salaryAsk` is "fixed_amount" and absent otherwise. The
 * table's own CHECK (migration 1797400000000) enforces the same rule as a
 * backstop, but a violation there would surface as an opaque 500 via
 * databaseFailure -- this gives the real 400, naming the field, before
 * anything reaches the database. Returns null when the pair is coherent.
 */
function salaryAskCoherenceProblem(
  salaryAskValue: ApplicationPreferences["salaryAsk"],
  fixedSalaryAskUsd: ApplicationPreferences["fixedSalaryAskUsd"],
): string | null {
  if (salaryAskValue === "fixed_amount" && fixedSalaryAskUsd === null) {
    return 'fixedSalaryAskUsd is required when salaryAsk is "fixed_amount".';
  }
  if (salaryAskValue !== "fixed_amount" && fixedSalaryAskUsd !== null) {
    return 'fixedSalaryAskUsd must be null unless salaryAsk is "fixed_amount".';
  }
  return null;
}

function badRequest(reply: FastifyReply, message: string, field?: string): FastifyReply {
  return reply
    .code(400)
    .send({ error: "invalid_body", message, ...(field === undefined ? {} : { field }) });
}

/**
 * A PUT body must be a JSON object with exactly `allowed` as its keys:
 * nothing missing (each field's parser reports that) and nothing extra
 * (reported here).
 */
function checkBodyShape(
  raw: unknown,
  allowed: readonly string[],
): FieldResult<Record<string, unknown>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return fail("Request body must be a JSON object.");
  }
  const unknownKeys = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknownKeys.length > 0) {
    return fail(`Unknown field(s): ${unknownKeys.join(", ")}.`);
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

/**
 * Answers 500 for a database error from one of these routes, logging and
 * returning only the scrubbed summary. The raw error is deliberately not
 * passed to the logger or to Fastify (see ./db-errors.ts).
 */
function databaseFailure(
  request: FastifyRequest,
  reply: FastifyReply,
  operation: string,
  err: unknown,
): FastifyReply {
  const scrubbed = scrubDatabaseError(err);
  request.log.error({ db: scrubbed, operation }, "application preferences database error");
  return reply.code(500).send({
    error: "database_error",
    message: "The data could not be saved or loaded.",
    ...(scrubbed.constraint === null ? {} : { constraint: scrubbed.constraint }),
  });
}

function toResponse(stored: StoredApplicationPreferences | null): ApplicationPreferencesResponse {
  if (stored === null) {
    return { ...DEFAULT_APPLICATION_PREFERENCES, configured: false };
  }
  // Copies exactly the wire fields, so userId/createdAt/updatedAt never
  // reach the response.
  const fields: Record<string, unknown> = {};
  for (const key of APPLICATION_PREFERENCES_KEYS) {
    fields[key] = stored[key];
  }
  return { ...(fields as unknown as ApplicationPreferences), configured: true };
}

function toDisclosures(stored: VoluntaryDisclosures | null): VoluntaryDisclosures {
  if (stored === null) return NO_DISCLOSURES;
  return {
    race: stored.race,
    gender: stored.gender,
    veteranStatus: stored.veteranStatus,
    disabilityStatus: stored.disabilityStatus,
    pronouns: stored.pronouns,
  };
}

export function registerApplicationPreferencesRoutes(app: FastifyInstance): void {
  /**
   * The signed-in user's application preferences, or the defaults if they
   * have never saved any. `configured` is the signal for the dashboard
   * nudge and the "Apply for me" button (epic c02e645): true exactly when
   * a saved row exists (findApplicationPreferences !== null). It is not the
   * search-preferences `configured` flag that ticket 95b350a removed.
   */
  app.get("/application-preferences", { preHandler: requireSession }, async (request, reply) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;
    reply.header("cache-control", "no-store");
    try {
      return toResponse(await findApplicationPreferences(user.id));
    } catch (err) {
      return databaseFailure(request, reply, "load application preferences", err);
    }
  });

  /**
   * Saves the signed-in user's application preferences, replacing whatever
   * was there before. Every key of ApplicationPreferences is required and
   * nothing else is allowed. Every field is validated before the one write.
   * Voluntary disclosures are not accepted here; they have their own
   * endpoint.
   */
  app.put<{ Body: unknown }>(
    "/application-preferences",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      reply.header("cache-control", "no-store");

      const shape = checkBodyShape(request.body, APPLICATION_PREFERENCES_KEYS);
      if (!shape.ok) return badRequest(reply, shape.message);

      const parsed: Record<string, unknown> = {};
      for (const key of APPLICATION_PREFERENCES_KEYS) {
        const parser = APPLICATION_PREFERENCES_PARSERS[key] as Parser<unknown>;
        const result = parser(shape.value[key], key);
        if (!result.ok) return badRequest(reply, result.message, key);
        parsed[key] = result.value;
      }

      const coherenceProblem = salaryAskCoherenceProblem(
        parsed.salaryAsk as ApplicationPreferences["salaryAsk"],
        parsed.fixedSalaryAskUsd as ApplicationPreferences["fixedSalaryAskUsd"],
      );
      if (coherenceProblem !== null) {
        return badRequest(reply, coherenceProblem, "fixedSalaryAskUsd");
      }

      try {
        const saved = await upsertApplicationPreferences(
          user.id,
          parsed as unknown as ApplicationPreferences,
        );
        return toResponse(saved);
      } catch (err) {
        return databaseFailure(request, reply, "save application preferences", err);
      }
    },
  );

  /**
   * The signed-in user's voluntary disclosures, or all-null (nothing
   * answered) if they have none saved.
   */
  app.get(
    "/application-preferences/voluntary-disclosures",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      reply.header("cache-control", "no-store");
      try {
        return toDisclosures(await findVoluntaryDisclosures(user.id));
      } catch (err) {
        return databaseFailure(request, reply, "load voluntary disclosures", err);
      }
    },
  );

  /**
   * Saves the signed-in user's voluntary disclosures, replacing whatever was
   * there before. All five keys are required. Each is one of its listed
   * options ("decline_to_answer" is one real option among them) or null for
   * "not answered".
   */
  app.put<{ Body: unknown }>(
    "/application-preferences/voluntary-disclosures",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      reply.header("cache-control", "no-store");

      const shape = checkBodyShape(request.body, VOLUNTARY_DISCLOSURE_KEYS);
      if (!shape.ok) return badRequest(reply, shape.message);

      const parsed: Record<string, string | null> = {};
      for (const key of VOLUNTARY_DISCLOSURE_KEYS) {
        const raw = shape.value[key];
        const options: readonly string[] = VOLUNTARY_DISCLOSURE_OPTIONS[key];
        if (raw === undefined) {
          return badRequest(reply, `${key} is required (use null for no answer).`, key);
        }
        if (raw !== null && (typeof raw !== "string" || !options.includes(raw))) {
          return badRequest(reply, `${key} must be one of: ${options.join(", ")}, or null.`, key);
        }
        parsed[key] = raw;
      }

      try {
        const saved = await upsertVoluntaryDisclosures(
          user.id,
          parsed as unknown as VoluntaryDisclosures,
        );
        return toDisclosures(saved);
      } catch (err) {
        return databaseFailure(request, reply, "save voluntary disclosures", err);
      }
    },
  );

  /**
   * Permanently deletes the signed-in user's voluntary disclosures, and
   * only those: their application preferences are untouched. Answers 204
   * whether or not anything was saved, so the client can call it any time.
   */
  app.delete(
    "/application-preferences/voluntary-disclosures",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      reply.header("cache-control", "no-store");
      try {
        await deleteVoluntaryDisclosures(user.id);
      } catch (err) {
        return databaseFailure(request, reply, "delete voluntary disclosures", err);
      }
      return reply.code(204).send();
    },
  );

  /**
   * Whether the signed-in user has already clicked "No thanks" on the
   * dashboard's ApplicationPreferencesNudge (ticket df4a5db). Never 404s: a
   * user who has never dismissed it gets `{ dismissed: false }`, same
   * never-404 posture as GET /application-preferences above.
   */
  app.get(
    "/application-preferences/nudge-dismissed",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      reply.header("cache-control", "no-store");
      try {
        const response: ApplicationPreferencesNudgeDismissedResponse = {
          dismissed: await findApplicationPreferencesNudgeDismissed(user.id),
        };
        return response;
      } catch (err) {
        return databaseFailure(request, reply, "load application preferences nudge dismissed", err);
      }
    },
  );

  /**
   * Permanently dismisses the dashboard's ApplicationPreferencesNudge for
   * the signed-in user: it never shows again, even once
   * applicationPreferencesConfigured becomes true (configuring preferences
   * already independently stops it the usual way, via that condition).
   * Idempotent -- calling this on an already-dismissed user just confirms
   * dismissal again, it does not error.
   */
  app.post(
    "/application-preferences/dismiss-nudge",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      reply.header("cache-control", "no-store");
      try {
        await dismissApplicationPreferencesNudge(user.id);
      } catch (err) {
        return databaseFailure(request, reply, "dismiss application preferences nudge", err);
      }
      const response: ApplicationPreferencesNudgeDismissedResponse = { dismissed: true };
      return response;
    },
  );
}
