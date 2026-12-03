/**
 * Status of a single job application, as tracked by the dashboard.
 *
 * - "applied": submitted, no response yet.
 * - "interviewing": at least one interview stage is in progress.
 * - "offer": an offer has been extended.
 * - "rejected": the application was declined or closed without an offer.
 */
export type ApplicationStatus = "applied" | "interviewing" | "offer" | "rejected";

export const APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  "applied",
  "interviewing",
  "offer",
  "rejected",
];

export function isApplicationStatus(value: string): value is ApplicationStatus {
  return (APPLICATION_STATUSES as readonly string[]).includes(value);
}
