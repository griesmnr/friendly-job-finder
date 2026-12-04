/**
 * Status of a single job application, as tracked by the dashboard.
 *
 * Ordered as a funnel -- "backlog" through "closed" -- rather than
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
 * - "rejected": explicitly rejected after applying.
 * - "closed": the posting closed/expired before the applicant could apply.
 */
export type ApplicationStatus =
  | "backlog"
  | "needs_action"
  | "applied"
  | "heard_back"
  | "interviewing"
  | "offer"
  | "rejected"
  | "closed";

export const APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  "backlog",
  "needs_action",
  "applied",
  "heard_back",
  "interviewing",
  "offer",
  "rejected",
  "closed",
];

export function isApplicationStatus(value: string): value is ApplicationStatus {
  return (APPLICATION_STATUSES as readonly string[]).includes(value);
}

/**
 * Provenance of a status event: did a person log it by hand, or did it come
 * from parsing an email. Lives here rather than local to apps/api because it
 * is part of GET /applications's public response shape (see
 * ApplicationStatusEventResponse below) -- apps/web depends only on this
 * package, not on apps/api, so a type the web app needs to consume the API's
 * response has to live where apps/web can actually import it.
 */
export type StatusEventSource = "manual" | "email";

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
