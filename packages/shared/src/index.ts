/**
 * Status of a single job application, as tracked by the dashboard.
 *
 * Ordered as a funnel -- "backlog" through "not_interested" -- rather than
 * alphabetically or by when each value was added, since the
 * dashboard/future UI may want to render stages in sequence. Preserve this
 * order if the set ever changes again.
 *
 * - "backlog": found, not started yet (also absorbs "shortlisted").
 * - "needs_action": in progress, blocked on the applicant's input/permission.
 * - "applied": submitted, no response yet.
 * - "heard_back": got a response, not yet characterized further.
 * - "interviewing": at least one interview stage is in progress.
 * - "offer": an offer has been extended.
 * - "rejected": explicitly rejected after applying -- by the EMPLOYER, not
 *   the applicant.
 * - "closed": the posting itself closed/expired before the applicant could
 *   apply.
 * - "not_interested" (ticket f1c6cc0): the APPLICANT declined a "backlog"
 *   or "needs_action" item before ever applying -- distinct from both
 *   "rejected" (employer-initiated, post-application) and "closed"
 *   (posting-initiated); this one is user-initiated and pre-application.
 *   Like "rejected"/"closed", a dead end, not activity -- excluded from
 *   StatusFunnel's FUNNEL_STATUSES and StatusSummary's grid for the same
 *   reason those two are (see those components' own doc comments).
 *   Withdrawing an application you've ALREADY applied to is a distinct,
 *   harder question this status does not cover -- deferred, not solved
 *   here.
 */
export type ApplicationStatus =
  | "backlog"
  | "needs_action"
  | "applied"
  | "heard_back"
  | "interviewing"
  | "offer"
  | "rejected"
  | "closed"
  | "not_interested";

export const APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  "backlog",
  "needs_action",
  "applied",
  "heard_back",
  "interviewing",
  "offer",
  "rejected",
  "closed",
  "not_interested",
];

export function isApplicationStatus(value: string): value is ApplicationStatus {
  return (APPLICATION_STATUSES as readonly string[]).includes(value);
}

/**
 * How a candidate's seniority sits against the level a posting is written
 * for, one of the fields a per-(user, job) Claude scoring call returns
 * (epic 9e55f38; see apps/api/src/matching/scoring.ts). Lives here, not
 * local to apps/api, for the same reason StatusEventSource below does:
 * applications.level_fit (see the add-match-scoring-columns-to-applications
 * migration) will surface on GET /applications once a later ticket in the
 * epic adds it to ApplicationResponse, and apps/web needs a type to
 * consume that without duplicating the enum.
 *
 * Ported from the reference app's own LevelFit
 * (.reference/llm-job-search-orchestrator, ticket b182bde there) --
 * judged by the scoring call SEPARATELY from matchScore: "well_matched"
 * is not "a high score", it is "the posting's stated level and this
 * candidate's level agree".
 */
export type LevelFit = "underqualified" | "well_matched" | "overqualified";

export const LEVEL_FITS: readonly LevelFit[] = ["underqualified", "well_matched", "overqualified"];

export function isLevelFit(value: string): value is LevelFit {
  return (LEVEL_FITS as readonly string[]).includes(value);
}

/**
 * Provenance of a status event: did a person log it by hand ("manual"), did
 * it come from parsing an email ("email"), or did the app's own live job
 * search find the posting and record it ("search" -- ticket 615f83c; always
 * a "backlog" event, the first one on an application that search created).
 * Lives here rather than local to apps/api because it is part of GET
 * /applications's public response shape (see ApplicationStatusEventResponse
 * below) -- apps/web depends only on this package, not on apps/api, so a
 * type the web app needs to consume the API's response has to live where
 * apps/web can actually import it.
 *
 * Mirrors the status_events.source CHECK constraint (see apps/api's
 * add-search-to-status-events-source migration). Adding a value here does
 * NOT widen that constraint -- it needs its own migration, as "search" did.
 */
export type StatusEventSource = "manual" | "email" | "search";

/**
 * The wire contract for GET /applications (apps/api/src/applications/routes.ts).
 *
 * Defined here, not in apps/api, specifically so apps/web can type its fetch
 * calls against the exact shape the API returns instead of guessing at or
 * duplicating it -- the whole reason the dashboard API and the dashboard
 * page are separate tickets.
 */
export interface ApplicationStatusEventResponse {
  id: string;
  status: ApplicationStatus;
  /** ISO 8601 timestamp string (JSON has no Date type). */
  detectedAt: string;
  source: StatusEventSource;
  rawNote: string | null;
}

/**
 * One checked resume's score for one application, on the wire (epic
 * 2876bb5). Moved here from apps/api/src/applications/routes.ts by ticket
 * 5326e01 (child F, the Bars dashboard card) -- see that ticket's comment
 * on ApplicationResponse's `resumeScores` field below for why this had to
 * live where apps/web can import it, and the epic's "REQUIREMENT FOR
 * CHILDREN B AND E" note (recorded against ResumeSummaryResponse/
 * ListResumesResponse) for the same rule applied earlier to the resume
 * types.
 *
 * ONE ENTRY PER RESUME THE USER HAS CHECKED FOR SCORING, scored or not --
 * see ApplicationResponse.resumeScores for the contract.
 */
export interface ApplicationResumeScoreResponse {
  resumeId: string;
  /** The user's own label for the resume (resumes.name). May need truncating to fit a bar -- epic decision 11. */
  resumeName: string;
  /** 0-100, or null when this resume has not scored this job yet. NEVER read as falsy: 0 is a real score. */
  matchScore: number | null;
  rationale: string | null;
  levelFit: LevelFit | null;
  levelFitNote: string | null;
  strengths: string[] | null;
  gaps: string[] | null;
  /** ISO 8601, or null when this pair is not scored yet. */
  scoredAt: string | null;
}

export interface ApplicationResponse {
  id: string;
  company: string;
  role: string;
  notes: string | null;
  /**
   * The posting's original URL, or null when there isn't one (e.g. a
   * manually-entered row with no source posting -- see
   * apps/api/src/db/types.ts's Application.jobUrl, which this mirrors).
   * Ticket f33049c: the dashboard's "Apply manually" button opens this in
   * a new tab, and only renders at all when this is non-null.
   */
  jobUrl: string | null;
  /** ISO 8601 timestamp string. */
  createdAt: string;
  /** The most recently detected status, or null if no status events have been logged yet. */
  currentStatus: ApplicationStatus | null;
  /**
   * The application's most recent status events, oldest first. Truncated to
   * a short tail (see STATUS_HISTORY_LIMIT in apps/api/src/applications/routes.ts)
   * rather than the full history -- there is currently no way to tell from
   * this array alone whether it is the complete history or a truncated one.
   */
  statusHistory: ApplicationStatusEventResponse[];
  /**
   * EXACTLY the resumes the user currently has checked for scoring
   * (resumes.selected_for_scoring, at most 3 -- epic decision 1), newest
   * upload first, each with this job's score against it or nulls if that
   * pair has not been scored yet.
   *
   * No second round trip is needed to render the Bars card (ticket
   * 5326e01): the checked set, each resume's display name, and each score
   * all arrive here. An empty array means the user has nothing checked.
   *
   * A score for a resume the user has since UNCHECKED is not included
   * (and not deleted -- re-checking brings it back). See
   * listResumeScoresForApplications in apps/api/src/db/queries.ts.
   *
   * THE SIX FLAT MATCH-SCORING FIELDS THIS TYPE USED TO CARRY (matchScore,
   * rationale, levelFit, levelFitNote, strengths, gaps -- epic 9e55f38,
   * ticket 12f2508) ARE GONE as of ticket 5326e01. Ticket 2b94cb8 kept them
   * as a derived compatibility shim (the winning checked resume's values)
   * specifically so apps/web's existing reader kept working until this
   * ticket, which owns apps/web, could update every reader to
   * `resumeScores`/`bestMatchScore` instead and retire the shim. There is
   * no remaining consumer of the flat six.
   */
  resumeScores: ApplicationResumeScoreResponse[];
  /**
   * The highest matchScore among `resumeScores`, or null if none of them
   * is scored -- epic decision 3's sort key (`GET /applications?sort=
   * best_match`), and the value the Bars card (ticket 5326e01) uses to
   * decide which bar brightens to gold (epic decision 12). NEVER a falsy
   * check: 0 is a real, winning score. This used to be byte-identical to
   * the flat `matchScore` field removed above; now that that field is
   * gone, this is the one place that value lives.
   */
  bestMatchScore: number | null;
}

export interface ApplicationsPagination {
  limit: number;
  offset: number;
  /** Total applications the user has, independent of this page's limit/offset. */
  total: number;
}

export interface ListApplicationsResponse {
  applications: ApplicationResponse[];
  pagination: ApplicationsPagination;
}

/**
 * The 8 job-source adapters a user's search preferences (ticket 6fd665c)
 * can select from. Names/ids only -- no adapter code lives in this app yet;
 * these ids match the reference repo's apps/api/src/sources/registry.ts
 * exactly (llm-job-search-orchestrator), so whichever future ticket ports
 * an adapter can key straight off this list instead of inventing an id.
 *
 * Ordered to match that registry's own listing order, not alphabetically --
 * no behavior depends on the order, but keeping it recognizable against the
 * source of truth makes a future diff against that repo easier to read.
 */
export type DataSourceId =
  | "usajobs"
  | "greenhouse"
  | "lever"
  | "ashby"
  | "smartrecruiters"
  | "workable"
  | "recruitee"
  | "rippling";

export const DATA_SOURCE_IDS: readonly DataSourceId[] = [
  "usajobs",
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "workable",
  "recruitee",
  "rippling",
];

export function isDataSourceId(value: string): value is DataSourceId {
  return (DATA_SOURCE_IDS as readonly string[]).includes(value);
}

/**
 * The wire contract for GET /preferences and PUT /preferences
 * (apps/api/src/preferences/routes.ts) -- a user's current search
 * preferences. Pure preference capture (ticket 6fd665c): no search
 * execution, no min_salary (removed from this ticket's scope in a
 * follow-up comment on git-bug 6fd665c -- deferred to its own later
 * ticket, not implemented here).
 */
export interface SearchPreferencesResponse {
  /**
   * True iff the user has a previously-saved search_preferences ROW, even
   * one whose titleInclude is currently empty (ticket f1e686b). This is a
   * DIFFERENT consumer of the same name and the same underlying "saved row
   * exists" signal as ApplicationPreferencesResponse.configured below --
   * ticket 910924a's original naming convention, reused rather than
   * reinvented. It is NOT a revival of ticket 910924a's own
   * search-preferences `configured` flag, which ticket 95b350a removed
   * (that one drove a save-redirect special case; every successful save
   * still redirects regardless of this flag). apps/web's PreferencesPage
   * reads this once, at load, to distinguish "never saved anything" from
   * "saved an intentionally empty titleInclude" -- only the latter must
   * never see title suggestions pre-filled or even fetched again (design
   * ticket 56050f5): an intentionally-empty saved list means the user
   * already made their own call on titles.
   */
  configured: boolean;
  /**
   * Title phrases that qualify; a posting needs ANY one of them (whole-word,
   * case-insensitive; apps/api/src/search/filter.ts). EMPTY MEANS LIVE
   * SEARCH MATCHES NOTHING: no job source is even queried. It does NOT mean
   * "no restriction" (unlike nearLocations below), because every match
   * becomes a real backlog application, and "any title" would fill the
   * tracker with every posting on every selected board. Live search is the
   * only consumer of this field; preferences storage and the preferences
   * page just save and show the list as given.
   */
  titleInclude: string[];
  /** Place names that qualify. Empty means no restriction. */
  nearLocations: string[];
  /** Accept confirmed-remote roles anywhere. */
  remoteOk: boolean;
  /**
   * Opt-in "include nearby cities" (ticket 9cdd004, epic d62da24). FALSE IS
   * THE DEFAULT AND MEANS STRICT: when false, nearLocations matches only
   * the literal place names given (unchanged from before this field
   * existed -- see apps/api/src/search/filter.ts's JobMatchCriteria
   * comment for the explicit byte-identical-when-off guarantee). When
   * true, nearLocations is additionally expanded to postings within
   * apps/api/src/search/nearbyCities.ts's NEARBY_CITY_RADIUS_MILES
   * (currently 60 miles, straight-line) of a listed place, even one that
   * never names that place literally (e.g. nearLocations ["Seattle"]
   * matching a "Bellevue, WA" posting). Has no effect at all when
   * nearLocations is empty, same as remoteOk's own "no restriction"
   * fallback above.
   */
  expandNearbyCities: boolean;
  /**
   * Reasons "include nearby cities" could not expand one or more
   * nearLocations entries, for the preferences UI to show next to the
   * checkbox (epic d62da24's "NEVER SILENT" requirement -- a user typing
   * an unrecognized or ambiguous city must see why the checkbox did
   * nothing for it, not get a silent no-op). Sourced from
   * apps/api/src/search/nearbyCities.ts's nearbyCityExpansionWarnings, one
   * call per nearLocations entry, concatenated in nearLocations' own
   * order. ALWAYS EMPTY when expandNearbyCities is false -- nothing was
   * attempted, so there is nothing to warn about, same as nearLocations
   * itself having no effect when the checkbox is unchecked. A later ticket
   * (eb99ac9) decides how this is actually DISPLAYED; this field's job is
   * only to not lose the warnings between the matching engine and the
   * wire.
   */
  nearbyCityWarnings: string[];
  /** Which of DATA_SOURCE_IDS are enabled. Empty is allowed -- it means none yet. */
  dataSources: DataSourceId[];
  /**
   * Minimum-salary threshold, whole US dollars per year, or `null` for "no
   * minimum set" (ticket a452d00, epic 550f649's child 1 -- storage + API;
   * UI wired up by child 3, ticket addb227). `null` is the normal state for
   * most users, not an error state -- same "absence means no restriction"
   * posture as nearLocations being empty.
   *
   * REQUIRED, like every other field on this response. It was briefly
   * optional (`?`) so apps/web could keep type-checking before this ticket
   * existed; now that PreferencesPage actually reads and writes it, every
   * caller must carry it through -- most importantly, PUT /preferences
   * REPLACES THE WHOLE ROW (no partial update), so a save that omits this
   * field silently clears a user's saved minimum to null. See
   * PreferencesPage.tsx's handleSave for how every save includes it, even
   * ones triggered by unrelated field edits.
   */
  minAnnualSalaryUsd: number | null;
}

/**
 * The wire contract for GET /preferences/suggested-titles
 * (apps/api/src/preferences/routes.ts, ticket c025609): job titles
 * inferred from the signed-in user's most recent resume, for the
 * preferences page to pre-fill as title chips.
 *
 * `suggestedTitles` is always an array, never null: "no resume", "not
 * analyzed yet", "analysis failed" and "nothing to suggest" all answer
 * `[]`.
 */
export interface SuggestedTitlesResponse {
  suggestedTitles: string[];
  /**
   * True while the latest resume's analysis is still running, i.e.
   * suggestions may still arrive -- the preferences page re-asks (for a
   * bounded time) while this is true. False means `suggestedTitles` is
   * final.
   */
  pending: boolean;
}

// --------------------------------------------------------------------------
// Live search execution (ticket 395fabc, epic c8d2314): POST /search/run
// (a fire-and-forget trigger) and GET /search/status (is a search running
// right now, plus the most recent COMPLETED run's summary) --
// apps/api/src/search/routes.ts. These mirror the shapes
// apps/api/src/db/types.ts already defines for the execution engine itself
// (ticket 615f83c): SearchRun, SearchRunSourceResult, SearchRunPostingError.
// --------------------------------------------------------------------------

/** One posting a search run could not save -- mirrors
 * apps/api/src/db/types.ts's SearchRunPostingError. */
export interface SearchRunPostingErrorResponse {
  jobUrl: string;
  error: string;
}

/** One data source's outcome within a run's summary -- mirrors
 * apps/api/src/db/types.ts's SearchRunSourceResult. A failed source can
 * still have non-zero counts: postings fetched before the failure are
 * kept. */
export interface SearchRunSourceResultResponse {
  foundCount: number;
  matchedCount: number;
  newCount: number;
  failedCount: number;
  postingErrors: SearchRunPostingErrorResponse[];
  /** null when this source's fetch succeeded. */
  error: string | null;
}

/** What started a search run. 'manual' is the only value POST /search/run
 * itself can produce today; 'scheduled' is a schema placeholder for a
 * later automatic-runs preference (epic c8d2314) -- see
 * apps/api/src/db/types.ts's SearchRunTrigger. */
export type SearchRunTriggerResponse = "manual" | "scheduled";

/** One completed search run's summary, as GET /search/status's `lastRun` reports it. */
export interface SearchRunSummaryResponse {
  id: string;
  triggeredBy: SearchRunTriggerResponse;
  /** ISO 8601 timestamp string. */
  startedAt: string;
  /** ISO 8601 timestamp string -- always set, since this run is COMPLETED. */
  completedAt: string;
  newApplicationCount: number;
  /** Keyed by data source id. */
  sources: Record<string, SearchRunSourceResultResponse>;
  /**
   * A run-level failure (e.g. the database went away mid-run); per-source
   * failures live inside `sources` instead, and do not set this. null for
   * a run that completed without a run-level failure.
   */
  error: string | null;
}

/**
 * The wire contract for GET /search/status (apps/api/src/search/routes.ts,
 * ticket 395fabc): whether a search is running right now for the
 * signed-in user, plus their most recent COMPLETED run's summary.
 *
 * `running` comes from an in-process tracker
 * (apps/api/src/search/scheduler.ts), not the database -- same choice,
 * same reasoning, as SuggestedTitlesResponse.pending above: after a
 * process restart, a run that was genuinely abandoned reports `false`
 * rather than "running" forever.
 */
export interface SearchStatusResponse {
  running: boolean;
  /** null if this user has never completed a search run. */
  lastRun: SearchRunSummaryResponse | null;
}

/**
 * The wire contract for POST /search/run's 202 response: the search has
 * started in the background and has NOT finished by the time this is
 * sent. Poll GET /search/status to learn when it finishes and what it
 * found. A 409 (search already running for this user) is returned instead
 * when one already is; its body is `{ error: "search_already_running",
 * message: string }`, the same `{ error, message }` shape every other 4xx
 * in this app uses (see apps/api/src/preferences/routes.ts's badRequest).
 */
export interface SearchTriggerResponse {
  started: true;
}

// --------------------------------------------------------------------------
// Application preferences (ticket 048f161, epic c02e645): the answers a
// future apply assistant would put on a job application. STORED ONLY:
// nothing in this app reads these to apply, submit or fill anything yet.
// --------------------------------------------------------------------------

/**
 * "Prep the application but let me submit it myself" vs. "submit it on my
 * behalf". Stored as a dormant preference: nothing acts on either value
 * yet (epic c02e645).
 */
export type SubmissionMode = "prep_only" | "submit_on_behalf";

export const SUBMISSION_MODES: readonly SubmissionMode[] = ["prep_only", "submit_on_behalf"];

export function isSubmissionMode(value: unknown): value is SubmissionMode {
  return typeof value === "string" && (SUBMISSION_MODES as readonly string[]).includes(value);
}

/**
 * What ApplyBot should ask for when a posting shows a salary RANGE
 * (ticket a2830b9, replacing the old yes/no "ask for the midpoint?"):
 * the bottom of the range, its midpoint, the top of the range, or a
 * fixed amount the user names separately (see
 * ApplicationPreferences.fixedSalaryAskUsd). This is a different
 * question from `minAnnualSalaryUsd` ("Never under"): that one is a
 * walk-away FLOOR, this one is what the bot actively asks for -- see
 * that field's own doc comment.
 */
export type SalaryAsk = "range_bottom" | "range_midpoint" | "range_top" | "fixed_amount";

export const SALARY_ASKS: readonly SalaryAsk[] = [
  "range_bottom",
  "range_midpoint",
  "range_top",
  "fixed_amount",
];

export function isSalaryAsk(value: unknown): value is SalaryAsk {
  return typeof value === "string" && (SALARY_ASKS as readonly string[]).includes(value);
}

/** Skill ratings are whole numbers in this inclusive range (e.g. Python 7/10). */
export const SKILL_RATING_MIN = 0;
export const SKILL_RATING_MAX = 10;

/**
 * The wire contract for PUT /application-preferences
 * (apps/api/src/application-preferences/routes.ts), and the body of what
 * GET answers.
 *
 * PUT is a full replace: EVERY key below must be present (same rule as PUT
 * /preferences, and for the same reason: a missing key must never be read
 * as "clear this"). Nullable fields use `null` to mean "not answered", which
 * is deliberately different from `false`: an unanswered "Are you authorized
 * to work in the US?" must never be read by a future apply assistant as
 * "No". Strings are trimmed, and a string that is empty after trimming is
 * stored as `null`.
 *
 * Booleans are phrased positively ("requiresSponsorship", not
 * "noSponsorship") so `true` always means "yes" to the question as written.
 *
 * Voluntary disclosures (race, gender, veteran, disability, pronouns) are
 * NOT here: they live in their own table and their own endpoints (see
 * VoluntaryDisclosures below).
 */
export interface ApplicationPreferences {
  // Basics
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  linkedinUrl: string | null;
  githubUrl: string | null;

  // Eligibility
  authorizedToWorkInUs: boolean | null;
  requiresSponsorship: boolean | null;
  usCitizen: boolean | null;
  canStartImmediately: boolean | null;

  // Location
  currentLocation: string | null;
  willingToRelocate: boolean | null;
  officeDaysOk: boolean | null;
  /** Most travel the user accepts, as a whole percentage 0-100 (e.g. 40). */
  maxTravelPercent: number | null;

  // Pay
  /**
   * What to ask for when a salary RANGE is posted. Null means "not yet
   * chosen" -- there is no default, and the UI must show no selection
   * rather than guessing. Not backfilled from the old
   * `acceptsPostedSalaryMidpoint` boolean this field replaced: `false`
   * there meant "don't ask for the midpoint", which does not say which of
   * the other three answers the user would actually want.
   */
  salaryAsk: SalaryAsk | null;
  /**
   * The amount to ask for when `salaryAsk` is "fixed_amount". Null
   * whenever salaryAsk is anything else (including null). Deliberately a
   * SEPARATE field from `minAnnualSalaryUsd` below -- conflating them
   * would silently change the meaning of both: "Never under" is a
   * walk-away FLOOR, while this is what the bot actively ASKS FOR. A user
   * can sensibly have a floor of 100k and ask for 140k.
   */
  fixedSalaryAskUsd: number | null;
  /**
   * "Never under $X": annual, whole US dollars. This is NOT the same
   * field as search_preferences.min_annual_salary_usd (ticket a452d00):
   * that one filters which postings the user ever SEES; this one tells
   * ApplyBot the floor it must never accept. Same number in both places
   * is a plausible coincidence, not a given -- they are stored, labeled
   * and validated completely independently.
   */
  minAnnualSalaryUsd: number | null;

  // Opt-ins: always a real boolean, false unless the user turns it on.
  optInNewsletters: boolean;
  optInJobAlerts: boolean;
  optInSms: boolean;
  optInWhatsapp: boolean;

  // Background
  hasOutsideBusiness: boolean | null;
  hasNonCompete: boolean | null;
  hasGovernmentTiesOrConflicts: boolean | null;
  /** Consent: false unless the user explicitly gives it. */
  backgroundCheckConsent: boolean;

  // Experience
  /** Whole years. */
  yearsOfExperience: number | null;
  /**
   * Skill name -> whole-number rating SKILL_RATING_MIN..SKILL_RATING_MAX,
   * e.g. `{ "Python": 7 }`. A map rather than one field per skill so new
   * skills need no schema change. Key order is not preserved.
   */
  skillRatings: Record<string, number>;
  aiToolsUsed: string[];

  // Misc
  howDidYouHearAboutUs: string | null;
  /**
   * "I consent to you uploading my resume for me." A BLANKET grant: it
   * covers resumes already uploaded as well as later ones, not one resume
   * at a time (Nicole, git-bug 048f161 comment, 2026-12-07). False unless
   * the user explicitly gives it.
   */
  resumeUploadConsent: boolean;

  // Submission
  submissionMode: SubmissionMode;
}

/**
 * GET /application-preferences and PUT /application-preferences answer
 * this. `configured` is true once the user has saved application
 * preferences at least once (a row exists). Unsaved users get the defaults
 * with `configured: false`. This is the application-preferences signal for
 * the dashboard nudge and the "Apply for me" button (epic c02e645); it has
 * nothing to do with search preferences.
 */
export interface ApplicationPreferencesResponse extends ApplicationPreferences {
  configured: boolean;
}

/**
 * GET /application-preferences/nudge-dismissed, and what POST
 * /application-preferences/dismiss-nudge answers after setting it: whether
 * the signed-in user has permanently dismissed the dashboard's
 * ApplicationPreferencesNudge via its "No thanks" button (ticket df4a5db).
 * Deliberately a separate resource from ApplicationPreferencesResponse
 * above, not a field tacked onto it: this is independent of `configured` --
 * a user can dismiss the nudge without ever saving application
 * preferences, and the dismissal is never undone by saving them later (the
 * two conditions are OR'd, not coupled, by the dashboard's render check).
 * A user who has never dismissed it gets `{ dismissed: false }`, never a
 * 404.
 */
export interface ApplicationPreferencesNudgeDismissedResponse {
  dismissed: boolean;
}

// Voluntary disclosures. Each field is single-choice from a fixed list, and
// "decline_to_answer" is one real choice among the others, never a forced
// default. `null` means the user has not answered at all, which is not the
// same as declining. The lists follow the categories US employers' EEO,
// VEVRAA and Section 503 self-identification forms use.

export const RACE_OPTIONS = [
  "american_indian_or_alaska_native",
  "asian",
  "black_or_african_american",
  "hispanic_or_latino",
  "native_hawaiian_or_other_pacific_islander",
  "white",
  "two_or_more_races",
  "decline_to_answer",
] as const;
export type RaceOption = (typeof RACE_OPTIONS)[number];

export const GENDER_OPTIONS = ["female", "male", "non_binary", "decline_to_answer"] as const;
export type GenderOption = (typeof GENDER_OPTIONS)[number];

export const VETERAN_STATUS_OPTIONS = [
  "protected_veteran",
  "not_a_protected_veteran",
  "decline_to_answer",
] as const;
export type VeteranStatusOption = (typeof VETERAN_STATUS_OPTIONS)[number];

export const DISABILITY_STATUS_OPTIONS = [
  "has_disability",
  "no_disability",
  "decline_to_answer",
] as const;
export type DisabilityStatusOption = (typeof DISABILITY_STATUS_OPTIONS)[number];

export const PRONOUN_OPTIONS = ["she_her", "he_him", "they_them", "decline_to_answer"] as const;
export type PronounOption = (typeof PRONOUN_OPTIONS)[number];

/**
 * The wire contract for GET/PUT /application-preferences/voluntary-disclosures,
 * and what GET answers. Stored in its own table, separately from
 * ApplicationPreferences, and deletable on its own with DELETE on the same
 * path (Nicole, git-bug 048f161 comment, 2026-12-07). PUT is a full replace:
 * all five keys required, each one of its options or null.
 */
export interface VoluntaryDisclosures {
  race: RaceOption | null;
  gender: GenderOption | null;
  veteranStatus: VeteranStatusOption | null;
  disabilityStatus: DisabilityStatusOption | null;
  pronouns: PronounOption | null;
}

// --------------------------------------------------------------------------
// Resumes (epic 2876bb5). These three moved here from
// apps/api/src/resumes/routes.ts by ticket 7dff538 (epic child E) -- see
// that ticket and the epic's "REQUIREMENT FOR CHILDREN B AND E" comment.
// Child A (63b9edb) deliberately defined them LOCALLY in routes.ts instead
// of here, because that ticket had no web caller and no permission to
// touch apps/web; the epic flagged that whichever of child B (splash
// upload) or child E (preferences picker) landed first would need a real
// web caller for these shapes and MUST move them here rather than
// re-declare them, to avoid the exact drift every other *Response type in
// apps/web/src/lib/api.ts already avoids by importing from this package.
// Child E landed the move.
// --------------------------------------------------------------------------

/**
 * The wire shape for a resume everywhere it's returned to a signed-in
 * client -- GET /resumes, PATCH /resumes/:id (the single resume acted on),
 * and PUT /resumes/selected-for-scoring (the whole updated list -- see
 * ListResumesResponse). Deliberately never includes file bytes (see
 * Resume's own doc comment in apps/api/src/db/types.ts). The field set is
 * unchanged from child A's original local declaration -- this move is a
 * relocation, not a redesign.
 */
export interface ResumeSummaryResponse {
  id: string;
  name: string;
  fileName: string;
  contentType: string;
  fileSize: number;
  selectedForScoring: boolean;
  createdAt: string;
}

/** The wire contract for GET /resumes and the 200 body of PUT /resumes/selected-for-scoring. */
export interface ListResumesResponse {
  resumes: ResumeSummaryResponse[];
}

/**
 * The 200 body of POST /onboarding/resume, the pre-auth upload step
 * (ticket 95e99a7). Folded into this move per the 7dff538 ticket's
 * decision-2-revision comment (carried over from the 7d905d5 review): left
 * alone, it would have become a third response contract living only in
 * apps/api while every sibling type here is shared with apps/web.
 */
export interface OnboardingResumeResponse {
  status: "received";
}

/**
 * The 200 body of PATCH /onboarding/resume/name (ticket 5069124, epic
 * 2876bb5 decision 2's second revision). Pre-auth, authenticated purely by
 * the `fjf_resume_token` cookie POST /onboarding/resume set -- see that
 * route and apps/api/src/resumes/routes.ts's doc comment on this one for
 * the mechanism. Deliberately narrower than ResumeSummaryResponse: the
 * caller already holds, in its own cookie, the only credential this row
 * has ever needed, and already knows the file it just uploaded, so there
 * is nothing to echo back here beyond the name that was actually saved.
 */
export interface OnboardingResumeNameResponse {
  name: string;
}

/**
 * Epic 2876bb5 decision 1: storage is unlimited, but at most this many of
 * a user's resumes may be SELECTED for scoring at once -- a real cost
 * control (scoring is one Anthropic call per job x resume), not a UI
 * nicety. Moved here from apps/api/src/resumes/config.ts (ticket 7dff538's
 * review fix, F2): that file re-exports it so its existing importers
 * (src/resumes/routes.ts, src/db/queries.ts) are unaffected, and
 * apps/web/src/pages/PreferencesPage.tsx imports it too, so the server's
 * enforced cap and the UI's disabled-checkbox cap can never drift apart --
 * the exact drift this epic's REQUIREMENT FOR CHILDREN B AND E comment
 * warned about for the *Response types above, just as true for this
 * number (worse, even: a drift here means either a real cost overrun or
 * a UI that blocks a selection the server would have allowed).
 */
export const MAX_SELECTED_RESUMES_FOR_SCORING = 3;
