import type { ApplicationStatus } from "@friendly-job-finder/shared";

export interface User {
  id: string;
  email: string;
  createdAt: Date;
}

export interface Application {
  id: string;
  userId: string;
  company: string;
  role: string;
  notes: string | null;
  createdAt: Date;
}

/**
 * Provenance of a status event: did a person log it by hand, or did it come
 * from parsing an email. Kept local to apps/api -- unlike ApplicationStatus,
 * the ticket for this table doesn't ask for this list to live in
 * packages/shared, and nothing outside apps/api needs it (yet).
 */
export type StatusEventSource = "manual" | "email";

export interface StatusEvent {
  // status_events.id is a bigserial, not a uuid (see the migration) so that
  // insertion order is a meaningful ORDER BY tiebreaker. pg returns int8
  // columns as strings by default to avoid precision loss outside
  // Number.MAX_SAFE_INTEGER, so this is a numeric-looking string, not a number.
  id: string;
  applicationId: string;
  status: ApplicationStatus;
  detectedAt: Date;
  source: StatusEventSource;
  rawNote: string | null;
}
