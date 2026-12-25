import {
  DATA_SOURCE_IDS,
  type DataSourceId,
  type SearchPreferencesResponse,
  type SuggestedTitlesResponse,
  isDataSourceId,
} from "@friendly-job-finder/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { requireSession } from "../auth/session.js";
import {
  findDismissedJobTitleKeys,
  findResumeTitleSuggestionsForUser,
  findSearchPreferences,
  recordSeenJobTitles,
  upsertSearchPreferences,
} from "../db/queries.js";
import { MAX_SUGGESTED_TITLES, type ResumeAnalysisScheduler } from "../resumes/analysis.js";
import { nearbyCityExpansionWarnings } from "../search/nearbyCities.js";
import { CONTROL_CHARACTER_PATTERN, MAX_ENTRY_LENGTH } from "../validation/constants.js";
import { jobTitleKey } from "../validation/jobTitleKey.js";

// GET/PUT /preferences: the "search helper" half of onboarding step 3
// (ticket 6fd665c). Pure preference capture -- no search execution, no
// adapters run from here. A minimum-salary field (min_salary) was in
// ticket 6fd665c's original body but was removed from scope in a
// follow-up comment before any of this was built (git-bug 6fd665c, comment
// #1) -- it was deliberately absent from this file until it was
// reintroduced, by design, as its own ticket: minAnnualSalaryUsd below is
// ticket a452d00 (epic 550f649's child 1, storage + API only -- no
// filtering logic yet, child 2, and no UI yet, child 3).

/**
 * What GET /preferences answers for a user who has never saved anything
 * yet -- everything except `configured`, which toResponse adds (`false`
 * here, `true` once a row exists) rather than hard-coding into this
 * constant, same split application-preferences/routes.ts's
 * DEFAULT_APPLICATION_PREFERENCES uses for the same field.
 */
const DEFAULT_PREFERENCES: Omit<SearchPreferencesResponse, "configured"> = {
  titleInclude: [],
  nearLocations: [],
  remoteOk: false,
  expandNearbyCities: false,
  nearbyCityWarnings: [],
  dataSources: [],
  minAnnualSalaryUsd: null,
};

/**
 * Per-array cap for titleInclude/nearLocations/dataSources (MAX_ENTRY_LENGTH,
 * the per-entry cap, moved to src/validation/constants.ts in ticket f24cbd3
 * -- see that module for why).
 *
 * Round-4 adversarial review on this ticket got a 200 back for a
 * 50,000-entry array -- there was no limit at all before this. This number
 * is deliberately generous rather than tight (nobody's real list of target
 * cities or job titles comes close), but it caps how much one request can
 * force this app to store and echo back on every later GET. dataSources is
 * also capped by MAX_ENTRIES_PER_LIST even though DATA_SOURCE_IDS only has
 * 9 members (ticket 865a655 added the 9th, himalayas) -- isDataSourceId
 * rejects anything else anyway, so this
 * specific cap is mostly belt-and-suspenders there, but it keeps one rule
 * instead of a special case per field.
 */
const MAX_ENTRIES_PER_LIST = 50;

/**
 * How many title suggestions GET /preferences/suggested-titles will offer
 * at once, now that it answers with the UNION across every analyzed
 * resume rather than one resume's stored list (ticket fcd575c, epic
 * 2876bb5 decision 5 -- see findResumeTitleSuggestionsForUser in
 * src/db/queries.ts for the union's own reasoning and ordering).
 *
 * A CAP IS REQUIRED HERE, not a nicety. src/resumes/analysis.ts's
 * sanitizeTitles/mergeTitleSuggestions already cap each RESUME's stored
 * list at MAX_SUGGESTED_TITLES (8) on the way in, but nothing caps how
 * many resumes one user may upload -- so
 * the union itself is unbounded, and an unbounded answer is one the
 * client cannot even save: apps/web pre-fills these straight into the
 * title chips, and PUT /preferences rejects a titleInclude of more than
 * MAX_ENTRIES_PER_LIST (50) entries. Seven resumes with no titles in
 * common would hand the user a chip field that 400s on save.
 *
 * TWICE MAX_SUGGESTED_TITLES, deliberately expressed as that product so
 * it tracks:
 *  - LARGER than one resume's worth, because a cap of exactly
 *    MAX_SUGGESTED_TITLES would be reached by a single resume whose
 *    analysis returned a full slate, and then a second resume's
 *    genuinely new title could never be offered at all -- which is the
 *    specific thing decision 5 asks for. Two full resumes' worth fit
 *    with nothing dropped, which is the scenario this ticket exists for.
 *  - FAR BELOW MAX_ENTRIES_PER_LIST, so a fully pre-filled field is
 *    always saveable and still leaves the user plenty of room to add
 *    their own titles alongside ours.
 *
 * When the cap DOES bind (three or more resumes with little overlap),
 * findResumeTitleSuggestionsForUser's oldest-resume-first order decides
 * who loses: the titles already on the user's screen are kept and the
 * newest resume's surplus is dropped, rather than the reverse.
 */
const MAX_UNION_SUGGESTED_TITLES = MAX_SUGGESTED_TITLES * 2;

/**
 * Generous upper bound on `minAnnualSalaryUsd`. Reused as-is from
 * application-preferences/routes.ts's identically-named, identically-
 * reasoned MAX_ANNUAL_SALARY_USD ("It only exists to reject garbage") --
 * same value, same unit (whole US dollars/year), same column convention
 * (see the add-min-annual-salary-usd-to-search-preferences migration).
 * It also keeps a huge value (e.g. Number.MAX_SAFE_INTEGER) from ever
 * reaching the database, where the column is a 4-byte Postgres `integer`
 * (max ~2.1 billion) -- without this cap, a value JS can represent but
 * Postgres cannot would fail the INSERT/UPDATE and leak a raw "integer out
 * of range" error as a 500, the same class of bug this file's other
 * caps/CONTROL_CHARACTER_PATTERN (now src/validation/constants.ts) checks
 * exist to avoid.
 */
const MAX_ANNUAL_SALARY_USD = 10_000_000;

type FieldResult<T> = { ok: true; value: T } | { ok: false; message: string };

function badRequest(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(400).send({ error, message });
}

/**
 * Validates that a PUT body is a genuine JSON object -- not missing, not
 * `null`, not an array, not a bare string (what Fastify hands back for a
 * `text/plain` content-type, since it only JSON-parses
 * `application/json`) -- before any individual field is even looked at.
 *
 * This single check is what round-4 adversarial review's worst finding
 * needed: previously the route did `request.body ?? {}` and then read
 * each field independently with "missing means empty" semantics, so a
 * literal `null` body, a `[]` body, a plain-text body, or a body using
 * snake_case keys all slipped through this check's old absence, got
 * treated as "every field omitted", and SAVED THE USER'S REAL PREFERENCES
 * OVER WITH ALL-EMPTY DEFAULTS -- a 200, with no error, destroying
 * whatever was there before. Nothing below this function runs, and
 * nothing reaches the database, until the body is confirmed to be a real
 * object to begin with.
 */
function parseBody(raw: unknown): FieldResult<Record<string, unknown>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      message:
        "Request body must be a JSON object with titleInclude, nearLocations, remoteOk, expandNearbyCities, and dataSources (and, optionally, minAnnualSalaryUsd).",
    };
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

/**
 * Validates `titleInclude`/`nearLocations`: a required array of
 * non-empty strings, each at most MAX_ENTRY_LENGTH characters and free of
 * control characters, with at most MAX_ENTRIES_PER_LIST entries.
 *
 * REQUIRED, not "omitted means empty" -- that leniency is exactly what let
 * a wrong-shaped body (e.g. snake_case keys, where titleInclude is simply
 * never present) sail through as "the user wants this field cleared"
 * instead of being rejected as the malformed request it actually is (see
 * parseBody's comment for the full story). savePreferences in
 * apps/web/src/lib/api.ts already always sends the complete desired
 * state, so no legitimate caller is affected by dropping the "omitted"
 * leniency.
 *
 * Entries are trimmed and deduped (after trimming) -- round-4 review
 * showed `["Seattle", "Seattle", " Seattle "]` being stored as three
 * separate rows worth of the same city after trimming, which both wastes
 * storage and, on the web side, risks two chips sharing one React key
 * (see PreferencesPage.tsx's ChipInput). Case-SENSITIVE dedup only
 * ("Seattle" vs "seattle" stays two entries) -- this is deliberately not
 * trying to be a fuzzy/case-insensitive matcher, only to stop exact,
 * byte-identical repeats.
 */
function parseStringList(raw: unknown, fieldName: string): FieldResult<string[]> {
  if (raw === undefined) {
    return { ok: false, message: `${fieldName} is required.` };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: `${fieldName} must be an array of strings.` };
  }
  if (raw.length > MAX_ENTRIES_PER_LIST) {
    return {
      ok: false,
      message: `${fieldName} must have at most ${MAX_ENTRIES_PER_LIST} entries.`,
    };
  }

  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return { ok: false, message: `${fieldName} must be an array of strings.` };
    }
    const trimmed = entry.trim();
    // Lone UTF-16 surrogates (not well-formed Unicode, e.g. the literal
    // string produced by a JSON "\ud800" escape -- JSON.parse accepts it
    // even though it is not valid text). Ticket d76418e: 048f161 found and
    // fixed the identical gap in application-preferences/routes.ts's
    // checkText -- such a string either reaches Postgres and gets rejected
    // with a raw 500, or (for a plain text/array column, as title_include
    // and near_locations are) gets silently stored as U+FFFD, so the saved
    // value is not what was sent. Checked before the length cap below so a
    // malformed entry is reported as malformed, not as "too long" by
    // coincidence of how .length counts an unpaired surrogate.
    if (!trimmed.isWellFormed()) {
      return { ok: false, message: `${fieldName} entries must be valid Unicode text.` };
    }
    if (trimmed === "") {
      return { ok: false, message: `${fieldName} entries must not be empty.` };
    }
    if (trimmed.length > MAX_ENTRY_LENGTH) {
      return {
        ok: false,
        message: `${fieldName} entries must be at most ${MAX_ENTRY_LENGTH} characters.`,
      };
    }
    if (CONTROL_CHARACTER_PATTERN.test(trimmed)) {
      return { ok: false, message: `${fieldName} entries must not contain control characters.` };
    }
    if (!values.includes(trimmed)) {
      values.push(trimmed);
    }
  }
  return { ok: true, value: values };
}

/**
 * Whether a title the suggestions endpoint is about to serve may be
 * RECORDED in seen_job_titles (ticket 43b1ee8) -- true exactly when PUT
 * /preferences would accept it VERBATIM, which is checked by running
 * parseStringList itself rather than restating its rules, so the two can
 * never drift apart.
 *
 * Two reasons this filter exists at all, both about titles that only
 * reach us from a resumes row written outside saveResumeAnalysis (the
 * malformed-stored-value case findResumeTitleSuggestionsForUser already
 * documents -- everything sanitizeTitles stores is already trimmed,
 * whitespace-normalised, control-character-free and within
 * MAX_ENTRY_LENGTH, so it passes this unchanged):
 *
 *  - A title PUT /preferences would REJECT (or silently trim) can never
 *    come back in an incoming titleInclude, so recording it would create
 *    a seen row that the very next save dismisses and that nothing can
 *    ever un-dismiss.
 *  - A pathological title (say 10,000 characters) would exceed Postgres's
 *    maximum btree index-entry size in seen_job_titles' primary key and
 *    fail the INSERT -- i.e. 500 the suggestions endpoint. The table
 *    deliberately carries no CHECK constraints for the same reason (see
 *    its migration's header); this is where that rule is enforced, on a
 *    path where failing it costs nothing.
 *
 * THE RESIDUAL, stated rather than hidden: such a title is still OFFERED
 * (this ticket does not change what the union answers) but is not
 * recorded, so removing it is not remembered and it can be offered again.
 * That is strictly better than the alternatives above, and it is
 * unreachable for any resume this app itself analyzed.
 */
function isRecordableTitle(title: string): boolean {
  const result = parseStringList([title], "title");
  return result.ok && result.value.length === 1 && result.value[0] === title;
}

/** Validates `remoteOk`: a required, real boolean. */
function parseRemoteOk(raw: unknown): FieldResult<boolean> {
  if (raw === undefined) {
    return { ok: false, message: "remoteOk is required." };
  }
  if (typeof raw !== "boolean") {
    return { ok: false, message: "remoteOk must be a boolean." };
  }
  return { ok: true, value: raw };
}

/**
 * Validates `expandNearbyCities`: a required, real boolean (ticket
 * eb99ac9, epic d62da24).
 *
 * Ticket 9cdd004 made this field OPTIONAL-with-default-false as a
 * deliberate, narrow, temporary exception to parseBody's "every field is
 * required, missing is never read as a default" rule (see parseBody's own
 * comment for why that rule exists for titleInclude/nearLocations/
 * remoteOk/dataSources) -- at the time, apps/web's PreferencesPage, the
 * one real caller of PUT /preferences, had no checkbox UI yet and so never
 * sent this field; requiring it strictly then would have 400'd every save
 * that client made. Ticket eb99ac9 is that checkbox UI: PreferencesPage
 * now always sends this field (apps/web/src/lib/api.ts's
 * SavePreferencesInput requires it), so the exception's own stated
 * condition for staying lenient no longer holds, and leaving it lenient
 * past that point would mean a malformed/wrong-shaped body that happens to
 * omit this field keeps being silently read as "false" instead of being
 * rejected as the malformed request it actually is -- exactly the class of
 * bug parseBody's own comment describes for the OTHER fields. Required
 * again now, same as every other field here.
 *
 * A non-boolean value (a typo, a stray `"false"` string) still 400s rather
 * than being silently coerced, same spirit as every other field here.
 */
function parseExpandNearbyCities(raw: unknown): FieldResult<boolean> {
  if (raw === undefined) {
    return { ok: false, message: "expandNearbyCities is required." };
  }
  if (typeof raw !== "boolean") {
    return { ok: false, message: "expandNearbyCities must be a boolean." };
  }
  return { ok: true, value: raw };
}

/**
 * Validates `dataSources`: a required array of known adapter ids
 * (DATA_SOURCE_IDS), deduped, with at most MAX_ENTRIES_PER_LIST entries.
 * An EMPTY array is explicitly valid -- per the ticket's acceptance
 * criteria, "selecting zero sources" must not crash or be rejected; what
 * zero sources means downstream is deferred to whoever builds search
 * execution. An UNKNOWN id, by contrast, is rejected outright: silently
 * dropping it would make a typo'd/stale client-side id look like it saved
 * successfully when it didn't.
 */
function parseDataSources(raw: unknown): FieldResult<DataSourceId[]> {
  if (raw === undefined) {
    return { ok: false, message: "dataSources is required." };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "dataSources must be an array." };
  }
  if (raw.length > MAX_ENTRIES_PER_LIST) {
    return { ok: false, message: `dataSources must have at most ${MAX_ENTRIES_PER_LIST} entries.` };
  }

  const values: DataSourceId[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !isDataSourceId(entry)) {
      return {
        ok: false,
        message: `dataSources entries must be one of: ${DATA_SOURCE_IDS.join(", ")}.`,
      };
    }
    if (!values.includes(entry)) {
      values.push(entry);
    }
  }
  return { ok: true, value: values };
}

/**
 * Validates `minAnnualSalaryUsd`: a minimum-salary threshold, whole US
 * dollars per year (ticket a452d00, epic 550f649's child 1).
 *
 * DELIBERATELY the one field on this endpoint that is NOT required --
 * every other parser in this file rejects `undefined` outright (see
 * parseBody's comment for why: a missing required field must 400, not be
 * silently read as a default). This field is the opposite case on
 * purpose: "never set" is the normal, permanent state for most users, not
 * a malformed-request signal, so both `undefined` (omitted, as every
 * caller before this ticket -- including apps/web's current
 * PreferencesPage, which has no UI for this field yet, child 3 -- already
 * sends) and `null` (explicitly cleared) are accepted and stored as the
 * same SQL NULL ("no minimum set"; see SearchPreferences.minAnnualSalaryUsd's
 * comment in src/db/types.ts). A non-null value must be a real, whole,
 * non-negative number at or below MAX_ANNUAL_SALARY_USD -- the same shape
 * application-preferences/routes.ts's optionalInteger(0,
 * MAX_ANNUAL_SALARY_USD) already enforces for the one other field storing
 * this same kind of value, reused here rather than reinvented.
 */
function parseMinAnnualSalaryUsd(raw: unknown): FieldResult<number | null> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_ANNUAL_SALARY_USD) {
    return {
      ok: false,
      message: `minAnnualSalaryUsd must be a non-negative whole number of at most ${MAX_ANNUAL_SALARY_USD}, or null.`,
    };
  }
  return { ok: true, value: raw };
}

/**
 * Builds the GET/PUT /preferences response. `preferences === null` means
 * no row exists yet (GET only -- PUT's `saved` argument is always a real
 * row); `configured` is set from that exact same null check (ticket
 * f1e686b), mirroring application-preferences/routes.ts's toResponse and
 * ticket 910924a's original `configured` naming convention. A saved row
 * with an EMPTY titleInclude still gets `configured: true` -- the whole
 * point of this ticket is that an empty array alone can no longer be read
 * as "never saved" (see SearchPreferencesResponse.configured's comment in
 * packages/shared).
 */
/**
 * The warnings to surface for a saved row's nearLocations, given its
 * expandNearbyCities setting (ticket 9cdd004, epic d62da24's "NEVER
 * SILENT" requirement). `[]` whenever expandNearbyCities is false --
 * nothing was attempted, so there is nothing to report, same as
 * nearLocations itself having no effect when the checkbox is off. One
 * nearbyCityExpansionWarnings call per nearLocations entry when it is
 * true, concatenated in nearLocations' own order -- see that function's
 * doc comment (apps/api/src/search/nearbyCities.ts) for what it reports
 * and why, including the per-segment fix (ticket 9cdd004 comment #1) that
 * makes a partially-ambiguous multi-city entry still surface a warning for
 * its unresolved part.
 */
function computeNearbyCityWarnings(nearLocations: string[], expandNearbyCities: boolean): string[] {
  if (!expandNearbyCities) return [];
  return nearLocations.flatMap((phrase) => nearbyCityExpansionWarnings(phrase));
}

function toResponse(
  preferences: {
    titleInclude: string[];
    nearLocations: string[];
    remoteOk: boolean;
    expandNearbyCities: boolean;
    dataSources: string[];
    minAnnualSalaryUsd: number | null;
  } | null,
): SearchPreferencesResponse {
  if (preferences === null) {
    return { ...DEFAULT_PREFERENCES, configured: false };
  }
  return {
    titleInclude: preferences.titleInclude,
    nearLocations: preferences.nearLocations,
    remoteOk: preferences.remoteOk,
    expandNearbyCities: preferences.expandNearbyCities,
    nearbyCityWarnings: computeNearbyCityWarnings(
      preferences.nearLocations,
      preferences.expandNearbyCities,
    ),
    // Cast, not re-validated: every value that reaches a stored row either
    // came from parseDataSources above (this same request) or from an
    // earlier save that itself went through parseDataSources, so it is
    // already known-good. See SearchPreferences.dataSources's comment in
    // db/types.ts for the one way this invariant could in principle be
    // violated (a row written outside this module).
    dataSources: preferences.dataSources as DataSourceId[],
    minAnnualSalaryUsd: preferences.minAnnualSalaryUsd,
    configured: true,
  };
}

export interface PreferencesRouteOptions {
  /** Answers "is this resume's analysis still running?" for the `pending` flag. */
  resumeAnalysis: Pick<ResumeAnalysisScheduler, "isAnalyzing">;
}

export function registerPreferencesRoutes(
  app: FastifyInstance,
  options: PreferencesRouteOptions,
): void {
  /**
   * The signed-in user's current search preferences, or the all-empty
   * defaults if they have never saved any -- GET /preferences never 404s
   * for "no row yet", since "nothing configured" is a normal, expected
   * state for a brand-new user (see DEFAULT_PREFERENCES's comment).
   *
   * Carries a `configured` flag again (ticket f1e686b) -- this is NOT a
   * revival of ticket 910924a's save-redirect flag that 95b350a removed
   * (every successful save still redirects regardless of this value; that
   * distinction stays gone). It is a different consumer reusing the same
   * field name and the same underlying "a saved row exists" signal
   * (`preferences !== null`), per that ticket's original `configured`
   * naming convention -- the same one application-preferences/routes.ts
   * still follows. apps/web/src/pages/PreferencesPage.tsx reads it once,
   * at load, to tell "never saved anything" from "saved an intentionally
   * empty titleInclude": only the latter must never see title suggestions
   * pre-filled, or even fetched, again (design ticket 56050f5).
   */
  app.get("/preferences", { preHandler: requireSession }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;

    const preferences = await findSearchPreferences(user.id);
    return toResponse(preferences);
  });

  /**
   * Title suggestions inferred from the signed-in user's resumes (ticket
   * c025609; produced by src/resumes/analysis.ts, which now runs both at
   * sign-in and on an authenticated POST /resumes -- ticket fcd575c). A
   * separate route rather than a new field on GET /preferences so that the
   * preferences page can render the moment GET /preferences answers and
   * fill the title chips in afterwards -- this must never become
   * something the whole page waits on.
   *
   * Answers immediately with whatever is already stored. It never starts,
   * retries or waits for analysis.
   *
   * THE UNION ACROSS EVERY ANALYZED RESUME, capped at
   * MAX_UNION_SUGGESTED_TITLES -- not one resume's list (ticket fcd575c,
   * epic 2876bb5 decision 5). Until that ticket this read exactly the
   * NEWEST resume, which, once resumes could accumulate, meant adding an
   * un-analyzed second resume BLANKED the chips a user's analyzed first
   * resume had already produced. See findResumeTitleSuggestionsForUser in
   * src/db/queries.ts for the full reasoning, the ordering, and why a
   * union rather than "the latest analyzed resume".
   *
   * `pending` is true exactly when some resume of this user's has no
   * stored result yet AND that resume's analysis is running in this
   * process right now (ResumeAnalysisScheduler.isAnalyzing). That is the
   * case for a first-time user: the callback starts analysis and
   * redirects straight here, well before one Claude call over a PDF can
   * finish -- so without `pending` the page could not tell "not yet" from
   * "nothing to suggest", and would show blank chips (review finding).
   * The page re-asks, for a bounded time, while this is true. With more
   * than one resume it means "at least one analysis is still running",
   * and it can now be true ALONGSIDE a non-empty suggestedTitles: an
   * older resume's titles are already here while a newly added resume's
   * analysis is still in flight. apps/web's MOUNT-TIME loop still treats
   * that combination as a stable, finished answer and stops -- it only
   * keeps re-asking while titles are still EMPTY. But a loop armed by a
   * resume added ON the preferences page (ticket 5d018d4; see
   * PreferencesPage.tsx's loadSuggestions) polls straight through it,
   * re-asking for as long as `pending` stays true no matter how many
   * titles are already in the answer, bounded only by its own retry
   * schedule (SUGGESTION_RETRY_DELAYS_MS, 21 steps / ~41s). That is the
   * whole point of the change: a non-empty, `pending: true` answer
   * during a second resume's analysis means "still working", not
   * "done".
   *
   * Deliberately the in-process tracker and not a time-based guess ("null
   * and linked within the last N seconds"): with one API process it is
   * exact, and after a restart nothing is in flight, so `false` is the
   * correct answer -- the interrupted analysis is not coming. A
   * multi-process deployment would need this state in the database
   * instead.
   *
   * Session-only (no requireResume): an empty answer is the correct
   * response for a user with no resume, not a 403.
   *
   * Deliberately NOT changed by ticket f1e686b (never-reoffer-cleared-
   * titles): that ticket's fix is applied entirely client-side --
   * apps/web/src/pages/PreferencesPage.tsx now skips calling this route
   * at all once GET /preferences' `configured` is true, rather than this
   * route also having to look up search_preferences and short-circuit
   * itself. This route stays what it already was: an honest, stateless
   * answer to "what do this user's resume analyses say", independent of
   * whether search preferences were ever saved. One consumer (the
   * preferences page) already has the `configured` signal and controls
   * whether it asks; duplicating that check here would just be a second
   * place for the same decision to go stale.
   *
   * WHICH LEFT A CLEARED TITLE PROTECTED ONLY BY NEVER BEING ASKED, and
   * that is what ticket 43b1ee8 changes below. f1e686b stored nothing per
   * title: its guarantee was the coarse one above -- a saved
   * search_preferences row exists at all, so the client never asks again,
   * whatever the answer would have been. df070c1's design deliberately
   * breaks never-asking (new titles from a new resume will arrive
   * directly in the chip field of a user who has already curated it), so
   * the guarantee has to live in stored state instead. Three changes here:
   *
   *  - DISMISSED TITLES ARE SUBTRACTED from the union
   *    (findDismissedJobTitleKeys). A title this user has ever removed is
   *    never offered again, whether it arrived as a suggestion or she
   *    typed it herself -- one rule, no provenance tracking (df070c1).
   *
   *    THE SUBTRACTION MATCHES BY NORMALISED KEY (jobTitleKey), not by
   *    exact text, and that is the one thing here that is not symmetric
   *    with the union above it: fcd575c's union still dedupes EXACTLY, so
   *    it can still hold both "Software Engineer" and "software engineer"
   *    (two resumes, each dedupeing only within itself). Subtracting by
   *    key is what stops a title she deliberately deleted from coming
   *    back wearing a different spelling -- case, a trailing period, a
   *    curly apostrophe, an accent, NFD, a doubled space; the fable review
   *    resurrected every one of those against an exact-text match. See
   *    src/validation/jobTitleKey.ts.
   *
   *  - TITLES SHE ALREADY HAS ARE ALSO SUBTRACTED from the union (ticket
   *    edda5df), by the same jobTitleKey and for a related but distinct
   *    reason: MAX_UNION_SUGGESTED_TITLES was never meant to bound how
   *    many titles she may accumulate, only how many are thrown at her at
   *    once. Before this, a title she KEPT (saved in
   *    search_preferences.title_include) stayed in the union and went on
   *    consuming a cap slot forever -- not dismissed (no row is written
   *    for a title she keeps), just permanently in the way. A user
   *    holding 16 kept titles had all 16 slots occupied by titles she
   *    already had, so a newly analyzed resume's genuinely new 17th title
   *    was never reachable. THIS IS A PRE-EMPTIVE FIX: the silence is not
   *    user-visible today. b5ab1b8's client, which merges this answer into
   *    her chip field and highlights whatever is new, only runs for a user
   *    who is not yet `configured` -- and such a user has no saved
   *    title_include at all, so kept titles cannot have consumed her cap in
   *    that flow. It becomes user-visible when df070c1's child 2 lifts
   *    f1e686b's gate and starts serving suggestions to a CONFIGURED user,
   *    who does have saved titles: then "new" would always be empty and
   *    nothing would ever highlight -- indistinguishable from "this resume
   *    had nothing new to offer". Fixed now so that ticket inherits a
   *    working endpoint rather than a silent one.
   *
   *    "ALREADY HAS" MEANS HER SAVED title_include, NOT an unsaved
   *    client-side draft. The server has no visibility into chips she has
   *    added or removed in the browser but not yet saved -- there is no
   *    endpoint that reports a draft, and this ticket deliberately does
   *    not add one. Consequence: a title she is drafting-but-has-not-
   *    saved-yet can still be offered here as though she did not have it
   *    (it is, as far as the server knows, not yet hers), and a title she
   *    has drafted OUT (removed from the chip field, not yet saved) is
   *    still subtracted, because her last SAVE still has it. Either way
   *    this is a transient disagreement that resolves itself the moment
   *    she saves; it is no worse than the pre-existing gap where this
   *    route already has no idea what is in an unsaved draft for any
   *    other reason (e.g. dismissal only ever acts on saves, too).
   *
   *  - WHAT THIS ROUTE SERVES IS RECORDED as seen (recordSeenJobTitles),
   *    which is what later lets PUT /preferences tell "she removed this"
   *    from "she never saw this". Recording at serve time is the whole
   *    design decision; see recordSeenJobTitles and the
   *    1797500000000_create-seen-job-titles.ts header for the two traps
   *    that rule out reconstructing it at save time.
   *
   * ORDER MATTERS, AND THE CAP GOES LAST: subtract BOTH the dismissed
   * titles and the already-kept titles from the UNCAPPED union, then cap.
   * Capping first would let a title the user already dismissed OR already
   * has consume one of the MAX_UNION_SUGGESTED_TITLES slots and silently
   * cost her a genuinely new suggestion she has never seen -- capping
   * first is exactly how edda5df's bug happened. Only the post-cap list
   * is recorded, for the same reason in the other direction: a title the
   * cap dropped was never shown to her, so it must not count as seen, or
   * her next save would dismiss it.
   *
   * THE RECORDING IS AWAITED, not fire-and-forget: if it fails, this
   * route fails. A 500 here is a blank chip field (apps/web treats any
   * suggestions failure as "nothing to suggest"), which is visible and
   * recoverable by reloading; answering 200 with titles we failed to
   * record is the invisible failure -- the user removes one and it comes
   * back later, exactly the bug this ticket closes. Note it cannot
   * degrade a user who has nothing to be shown: an empty list writes
   * nothing at all.
   *
   * YES, THAT IS A WRITE ON A GET, deliberately. "These titles were
   * presented to this user" is a fact created by answering this request,
   * and nothing else in the system knows it happened. The alternative --
   * a separate endpoint the client calls to report what it rendered --
   * needs the client to be trusted and to not crash between the two
   * calls, and the client half does not exist yet (child 2). The write is
   * idempotent (ON CONFLICT DO NOTHING), so re-serving the same titles
   * costs one statement that changes nothing -- which is what keeps the
   * REPEATED polling this route is now subject to cheap rather than
   * free: a loop armed by a resume added on the preferences page
   * (ticket 5d018d4) polls through non-empty, `pending: true` answers
   * too, so this handler -- and this write with it -- can run up to 22
   * times for one added resume (the initial call plus
   * SUGGESTION_RETRY_DELAYS_MS's 21 retries), not once. Each of those
   * calls re-records the same already-seen titles, and DO NOTHING is
   * exactly why that costs nothing.
   */
  app.get("/preferences/suggested-titles", { preHandler: requireSession }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;

    const [{ suggestedTitles, unanalyzedResumeIds }, dismissedKeys, preferences] =
      await Promise.all([
        findResumeTitleSuggestionsForUser(user.id),
        findDismissedJobTitleKeys(user.id),
        findSearchPreferences(user.id),
      ]);
    // Titles she already has, keyed the same way dismissals are (ticket
    // edda5df). SAVED, not drafted: see the big comment above for why.
    const keptKeys = new Set((preferences?.titleInclude ?? []).map(jobTitleKey));
    // Subtract (dismissed, then kept) by KEY, THEN cap -- see the notes above.
    const offeredTitles = suggestedTitles
      .filter((title) => {
        const key = jobTitleKey(title);
        return !dismissedKeys.has(key) && !keptKeys.has(key);
      })
      .slice(0, MAX_UNION_SUGGESTED_TITLES);

    await recordSeenJobTitles(user.id, offeredTitles.filter(isRecordableTitle));

    const response: SuggestedTitlesResponse = {
      suggestedTitles: offeredTitles,
      pending: unanalyzedResumeIds.some((resumeId) => options.resumeAnalysis.isAnalyzing(resumeId)),
    };
    return response;
  });

  /**
   * Saves the signed-in user's search preferences, overwriting whatever
   * was there before in full -- this is a "current state" row, not
   * history (see upsertSearchPreferences in db/queries.ts), so saving
   * twice with different values is expected to replace, not merge or
   * append.
   *
   * EVERY validation below runs, and must pass, before
   * upsertSearchPreferences is ever called -- nothing partially-valid
   * reaches the database write path. See parseBody's comment for why that
   * ordering is the actual fix for this ticket's worst review finding
   * (a malformed body silently wiping real saved data instead of being
   * rejected).
   *
   * THIS IS ALSO WHERE A TITLE DISMISSAL IS RECORDED (ticket 43b1ee8),
   * because this is where one happens: a whole-document save that no
   * longer contains a title the user has seen IS her removing it. The
   * recording is not a separate call this route makes afterwards -- it is
   * part of upsertSearchPreferences' own transaction, so a save cannot
   * succeed while the dismissal it implies goes unrecorded. See that
   * function in src/db/queries.ts for the two statements and why neither
   * needs the previously-saved row (which is what makes the FIRST save
   * work, where there is no previous row to diff against). A validation
   * failure above records nothing, same as it stores nothing.
   */
  app.put<{ Body: unknown }>(
    "/preferences",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      const bodyResult = parseBody(request.body);
      if (!bodyResult.ok) {
        return badRequest(reply, "invalid_body", bodyResult.message);
      }
      const body = bodyResult.value;

      const titleIncludeResult = parseStringList(body.titleInclude, "titleInclude");
      if (!titleIncludeResult.ok) {
        return badRequest(reply, "invalid_title_include", titleIncludeResult.message);
      }
      const nearLocationsResult = parseStringList(body.nearLocations, "nearLocations");
      if (!nearLocationsResult.ok) {
        return badRequest(reply, "invalid_near_locations", nearLocationsResult.message);
      }
      const remoteOkResult = parseRemoteOk(body.remoteOk);
      if (!remoteOkResult.ok) {
        return badRequest(reply, "invalid_remote_ok", remoteOkResult.message);
      }
      const dataSourcesResult = parseDataSources(body.dataSources);
      if (!dataSourcesResult.ok) {
        return badRequest(reply, "invalid_data_sources", dataSourcesResult.message);
      }
      // Still validated last (now just for a stable, backward-compatible
      // error order, not because this field is any less required than the
      // others above -- see parseExpandNearbyCities's own comment): a
      // request that's invalid for some OTHER field still reports that
      // field's error first, same ordering as before this field existed.
      const expandNearbyCitiesResult = parseExpandNearbyCities(body.expandNearbyCities);
      if (!expandNearbyCitiesResult.ok) {
        return badRequest(reply, "invalid_expand_nearby_cities", expandNearbyCitiesResult.message);
      }
      // Validated last, same "stable error order" reasoning as
      // expandNearbyCities above -- also deliberately the only one of
      // these calls whose own result can be `ok: true` for an
      // undefined/omitted input (see parseMinAnnualSalaryUsd's comment).
      const minAnnualSalaryUsdResult = parseMinAnnualSalaryUsd(body.minAnnualSalaryUsd);
      if (!minAnnualSalaryUsdResult.ok) {
        return badRequest(reply, "invalid_min_annual_salary_usd", minAnnualSalaryUsdResult.message);
      }

      const saved = await upsertSearchPreferences({
        userId: user.id,
        titleInclude: titleIncludeResult.value,
        nearLocations: nearLocationsResult.value,
        remoteOk: remoteOkResult.value,
        expandNearbyCities: expandNearbyCitiesResult.value,
        dataSources: dataSourcesResult.value,
        minAnnualSalaryUsd: minAnnualSalaryUsdResult.value,
      });

      return toResponse(saved);
    },
  );
}
