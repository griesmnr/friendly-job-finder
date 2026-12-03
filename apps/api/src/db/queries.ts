import type { ApplicationStatus } from "@friendly-job-finder/shared";
import { pool } from "./client.js";
import type { Application, StatusEvent, StatusEventSource, User } from "./types.js";

// Raw row shapes as Postgres returns them (snake_case columns), kept
// private to this module -- callers only ever see the camelCase domain
// types from ./types.js.

interface UserRow {
  id: string;
  email: string;
  created_at: Date;
}

interface ApplicationRow {
  id: string;
  user_id: string;
  company: string;
  role: string;
  notes: string | null;
  created_at: Date;
}

interface StatusEventRow {
  id: string;
  application_id: string;
  status: string;
  detected_at: Date;
  source: string;
  raw_note: string | null;
}

function mapUserRow(row: UserRow): User {
  return { id: row.id, email: row.email, createdAt: row.created_at };
}

function mapApplicationRow(row: ApplicationRow): Application {
  return {
    id: row.id,
    userId: row.user_id,
    company: row.company,
    role: row.role,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

function mapStatusEventRow(row: StatusEventRow): StatusEvent {
  return {
    id: row.id,
    applicationId: row.application_id,
    // The DB's CHECK constraint (see the status_events migration) is the
    // actual enforcement; this cast just tells TS what that constraint
    // already guarantees about rows that made it into the table.
    status: row.status as ApplicationStatus,
    detectedAt: row.detected_at,
    source: row.source as StatusEventSource,
    rawNote: row.raw_note,
  };
}

export async function createUser(email: string): Promise<User> {
  // Normalized to lowercase before insert (and so before the `users.email`
  // unique constraint ever sees it) so "Nicole@Example.com" and
  // "nicole@example.com" collide as the same account -- relevant because
  // the upcoming magic-link ticket will create/find users by email, and
  // email addresses are conventionally case-insensitive. This is the only
  // place users get inserted right now, so normalizing here is enough;
  // if a second insert path appears later, it needs the same normalization
  // (or this should move to a DB-level `lower(email)` unique index/check
  // instead of relying on every caller to remember).
  const normalizedEmail = email.trim().toLowerCase();
  if (normalizedEmail === "") {
    throw new Error("email must not be empty");
  }

  const result = await pool.query<UserRow>(
    "INSERT INTO users (email) VALUES ($1) RETURNING id, email, created_at",
    [normalizedEmail],
  );
  return mapUserRow(result.rows[0]);
}

export interface CreateApplicationInput {
  userId: string;
  company: string;
  role: string;
  notes?: string | null;
}

export async function createApplication(input: CreateApplicationInput): Promise<Application> {
  const result = await pool.query<ApplicationRow>(
    `INSERT INTO applications (user_id, company, role, notes)
     VALUES ($1, $2, $3, $4)
     RETURNING id, user_id, company, role, notes, created_at`,
    [input.userId, input.company, input.role, input.notes ?? null],
  );
  return mapApplicationRow(result.rows[0]);
}

export interface AddStatusEventInput {
  applicationId: string;
  status: ApplicationStatus;
  source: StatusEventSource;
  /** Defaults to the DB's now() when omitted. */
  detectedAt?: Date;
  rawNote?: string | null;
}

export async function addStatusEvent(input: AddStatusEventInput): Promise<StatusEvent> {
  const result = await pool.query<StatusEventRow>(
    `INSERT INTO status_events (application_id, status, source, detected_at, raw_note)
     VALUES ($1, $2, $3, COALESCE($4, now()), $5)
     RETURNING id, application_id, status, detected_at, source, raw_note`,
    [
      input.applicationId,
      input.status,
      input.source,
      input.detectedAt ?? null,
      input.rawNote ?? null,
    ],
  );
  return mapStatusEventRow(result.rows[0]);
}

/**
 * An application's status history, oldest first.
 *
 * Ordered by detected_at ascending, with id ascending as a tiebreaker.
 * detected_at is the "when did this status actually happen" timestamp
 * (which a future email-derived event could backdate), so it's the
 * meaningful primary order; id is a bigserial (see the migration), so it
 * reflects insertion order and breaks ties deterministically when two
 * events share the same detected_at -- which is common for manually-logged
 * events created back-to-back in the same request or test.
 */
export async function getApplicationStatusHistory(applicationId: string): Promise<StatusEvent[]> {
  const result = await pool.query<StatusEventRow>(
    `SELECT id, application_id, status, detected_at, source, raw_note
     FROM status_events
     WHERE application_id = $1
     ORDER BY detected_at ASC, id ASC`,
    [applicationId],
  );
  return result.rows.map(mapStatusEventRow);
}
