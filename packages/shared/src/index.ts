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

export interface ApplicationResponse {
  id: string;
  company: string;
  role: string;
  notes: string | null;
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
  /** Which of DATA_SOURCE_IDS are enabled. Empty is allowed -- it means none yet. */
  dataSources: DataSourceId[];
  /**
   * True iff the signed-in user has a previously-saved preferences row --
   * same `findSearchPreferences(userId) !== null` concept as GET
   * /auth/session's `preferencesConfigured` (apps/api/src/auth/routes.ts,
   * ticket b2c6b89), just scoped to this response and shorter since it's
   * already implied we're talking about preferences here. Lets
   * apps/web's PreferencesPage tell a genuinely first-time save (no row
   * existed when the page loaded) from a returning user re-saving
   * already-configured preferences (ticket 910924a).
   */
  configured: boolean;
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
