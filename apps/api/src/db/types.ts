import type { ApplicationStatus, StatusEventSource } from "@friendly-job-finder/shared";

// Re-exported so existing local imports (`from "./types.js"`) keep working
// unchanged -- the definition itself now lives in packages/shared because
// it is part of GET /applications's public response shape and apps/web
// (which does not depend on apps/api) needs to be able to import it.
export type { StatusEventSource };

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
 * A single-use, time-limited magic-link token record.
 *
 * Deliberately has NO token/token_hash field even though the column exists:
 * callers never need the digest back (they either supply a token to consume
 * or they supplied the digest to create the row), and the less the hash
 * travels through application code, request bodies and log lines, the
 * smaller the chance of it ending up somewhere it shouldn't. The raw token
 * is of course never anywhere near this type.
 */
export interface MagicLinkToken {
  id: string;
  userId: string;
  expiresAt: Date;
  /** null until the token is spent or invalidated by a newer link request. */
  consumedAt: Date | null;
  createdAt: Date;
}

/** A server-side session, keyed in the DB by the hash of the cookie's token. */
export interface Session {
  id: string;
  userId: string;
  expiresAt: Date;
  createdAt: Date;
}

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
