import type { ApplicationStatus } from "@friendly-job-finder/shared";
import { getPool } from "./client.js";
import type {
  Application,
  MagicLinkToken,
  Session,
  StatusEvent,
  StatusEventSource,
  User,
} from "./types.js";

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

interface MagicLinkTokenRow {
  id: string;
  user_id: string;
  expires_at: Date;
  consumed_at: Date | null;
  created_at: Date;
}

interface SessionRow {
  id: string;
  user_id: string;
  expires_at: Date;
  created_at: Date;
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

function mapMagicLinkTokenRow(row: MagicLinkTokenRow): MagicLinkToken {
  return {
    id: row.id,
    userId: row.user_id,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

function mapSessionRow(row: SessionRow): Session {
  return {
    id: row.id,
    userId: row.user_id,
    expiresAt: row.expires_at,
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

/**
 * Lowercases and trims an email before it is stored or looked up, so that
 * "Nicole@Example.com" and "nicole@example.com" are the same account --
 * email addresses are conventionally case-insensitive, and the
 * `users.email` unique constraint is a plain btree on the stored text, so
 * it only collides if callers normalize first.
 *
 * The original note on createUser said "this is the only place users get
 * inserted right now... if a second insert path appears later, it needs the
 * same normalization". Magic-link sign-in IS that second path
 * (findOrCreateUserByEmail below), so the rule now lives in one function
 * that every read and write path calls, rather than being duplicated.
 * A DB-level `lower(email)` unique index remains the stronger fix if
 * inserts ever happen from outside this module.
 */
export function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (normalized === "") {
    throw new Error("email must not be empty");
  }
  return normalized;
}

export async function createUser(email: string): Promise<User> {
  const result = await getPool().query<UserRow>(
    "INSERT INTO users (email) VALUES ($1) RETURNING id, email, created_at",
    [normalizeEmail(email)],
  );
  return mapUserRow(result.rows[0]);
}

export async function findUserByEmail(email: string): Promise<User | null> {
  const result = await getPool().query<UserRow>(
    "SELECT id, email, created_at FROM users WHERE email = $1",
    [normalizeEmail(email)],
  );
  return result.rows.length > 0 ? mapUserRow(result.rows[0]) : null;
}

/**
 * The magic-link sign-in path: there is no separate sign-up, so the first
 * link request for an address creates the account and every later one finds
 * it.
 *
 * `ON CONFLICT ... DO UPDATE` with a no-op SET rather than the more obvious
 * SELECT-then-INSERT, or `DO NOTHING` + a second SELECT: both of those have
 * a race where two concurrent link requests for a brand-new address either
 * both try to insert (one gets a unique violation, so one sign-in request
 * fails for no good reason) or the follow-up SELECT runs on a snapshot
 * taken before the other transaction committed and finds no row at all.
 * The upsert is a single statement, so Postgres resolves the conflict
 * internally and both callers get the row.
 *
 * Cost of the no-op update, stated honestly: it writes a new row version
 * on every sign-in request, so these rows accumulate dead tuples for
 * autovacuum to reclaim. At one write per sign-in attempt that is
 * irrelevant here; it would be worth revisiting if this ever became a
 * high-frequency path.
 */
export async function findOrCreateUserByEmail(email: string): Promise<User> {
  const result = await getPool().query<UserRow>(
    `INSERT INTO users (email) VALUES ($1)
     ON CONFLICT (email) DO UPDATE SET email = users.email
     RETURNING id, email, created_at`,
    [normalizeEmail(email)],
  );
  return mapUserRow(result.rows[0]);
}

export interface CreateMagicLinkTokenInput {
  userId: string;
  /** SHA-256 digest of the token. The raw token must never be passed here. */
  tokenHash: string;
  expiresAt: Date;
}

export async function createMagicLinkToken(
  input: CreateMagicLinkTokenInput,
): Promise<MagicLinkToken> {
  const result = await getPool().query<MagicLinkTokenRow>(
    `INSERT INTO magic_link_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)
     RETURNING id, user_id, expires_at, consumed_at, created_at`,
    [input.userId, input.tokenHash, input.expiresAt],
  );
  return mapMagicLinkTokenRow(result.rows[0]);
}

/**
 * Marks every still-unspent magic link for a user as consumed, so that
 * requesting a new link leaves exactly one valid link outstanding.
 *
 * Returns how many were invalidated. The visible trade-off: if a user asks
 * for a second link and then clicks the FIRST email, that click fails and
 * they have to use the newer one. That is the usual behaviour for this kind
 * of sign-in and it is the right side to err on -- the alternative is an
 * account accumulating several simultaneously-valid bearer credentials,
 * each sitting in an inbox, every time someone impatiently clicks "send me
 * a link" twice.
 */
export async function invalidateUserMagicLinkTokens(userId: string): Promise<number> {
  const result = await getPool().query(
    "UPDATE magic_link_tokens SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL",
    [userId],
  );
  return result.rowCount ?? 0;
}

/**
 * Is this token currently usable -- known, unspent and unexpired -- WITHOUT
 * spending it?
 *
 * Read-only by design. It backs the confirmation page GET /auth/verify
 * renders, which must be safe for anything that merely fetches the URL
 * (mail-security link scanners prefetch every link in a message). Only the
 * POST that a human submits calls consumeMagicLinkToken.
 *
 * The answer is advisory: it can go stale between this call and the
 * consume, so nothing may treat `true` as permission. The consume is still
 * the single atomic authority on whether the token is spent.
 */
export async function isMagicLinkTokenPending(tokenHash: string): Promise<boolean> {
  const result = await getPool().query(
    `SELECT 1
     FROM magic_link_tokens
     WHERE token_hash = $1
       AND consumed_at IS NULL
       AND expires_at > now()`,
    [tokenHash],
  );
  return result.rows.length > 0;
}

/**
 * Spends a magic-link token, returning the user it belongs to, or null if
 * the token is unknown, already spent, or expired.
 *
 * The check and the spend are ONE statement on purpose. A read-then-write
 * version ("select it, see that consumed_at is null, update it") lets two
 * requests carrying the same token both pass the read before either writes,
 * so a single-use token gets used twice -- exactly the property this is
 * supposed to guarantee. Here Postgres takes a row lock for the UPDATE and
 * re-evaluates `consumed_at IS NULL` against the committed row, so the
 * second caller matches no rows and gets null.
 *
 * `expires_at > now()` is evaluated by the database rather than compared in
 * Node, so expiry does not depend on the API container's clock agreeing
 * with whatever clock wrote the row.
 */
export async function consumeMagicLinkToken(tokenHash: string): Promise<{ userId: string } | null> {
  const result = await getPool().query<{ user_id: string }>(
    `UPDATE magic_link_tokens
     SET consumed_at = now()
     WHERE token_hash = $1
       AND consumed_at IS NULL
       AND expires_at > now()
     RETURNING user_id`,
    [tokenHash],
  );
  return result.rows.length > 0 ? { userId: result.rows[0].user_id } : null;
}

export interface CreateSessionInput {
  userId: string;
  /** SHA-256 digest of the session token. The raw token must never be passed here. */
  tokenHash: string;
  expiresAt: Date;
}

export async function createSession(input: CreateSessionInput): Promise<Session> {
  const result = await getPool().query<SessionRow>(
    `INSERT INTO sessions (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)
     RETURNING id, user_id, expires_at, created_at`,
    [input.userId, input.tokenHash, input.expiresAt],
  );
  return mapSessionRow(result.rows[0]);
}

/**
 * Resolves a session token digest to its owner, or null if there is no such
 * session or it has expired. Expiry is checked in SQL (same reasoning as
 * consumeMagicLinkToken) so an expired session can never be resurrected by
 * a wrong clock in the API process.
 */
export async function findSessionUser(tokenHash: string): Promise<User | null> {
  const result = await getPool().query<UserRow>(
    `SELECT users.id, users.email, users.created_at
     FROM sessions
     JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = $1
       AND sessions.expires_at > now()`,
    [tokenHash],
  );
  return result.rows.length > 0 ? mapUserRow(result.rows[0]) : null;
}

/** Revokes one session (sign-out). Returns true if a row was actually deleted. */
export async function deleteSession(tokenHash: string): Promise<boolean> {
  const result = await getPool().query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
  return (result.rowCount ?? 0) > 0;
}

export interface CreateApplicationInput {
  userId: string;
  company: string;
  role: string;
  notes?: string | null;
}

export async function createApplication(input: CreateApplicationInput): Promise<Application> {
  const result = await getPool().query<ApplicationRow>(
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
  const result = await getPool().query<StatusEventRow>(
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
  const result = await getPool().query<StatusEventRow>(
    `SELECT id, application_id, status, detected_at, source, raw_note
     FROM status_events
     WHERE application_id = $1
     ORDER BY detected_at ASC, id ASC`,
    [applicationId],
  );
  return result.rows.map(mapStatusEventRow);
}

export interface ListApplicationsForUserOptions {
  limit: number;
  offset: number;
}

export interface ApplicationsPage {
  applications: Application[];
  /** Total number of applications the user has, independent of this page's limit/offset. */
  total: number;
}

/**
 * One user's applications, newest-created first, for the dashboard list
 * (GET /applications). Scoped by user_id in the WHERE clause -- not filtered
 * after the fact -- so this is the one place that has to be right for one
 * user never to see another's applications.
 *
 * `id DESC` is a tiebreaker for rows sharing a created_at (ids are uuids, so
 * this is not chronological, only a stable total order), the same role
 * `id ASC` plays in getApplicationStatusHistory's ORDER BY -- without it,
 * two applications created in the same request could change relative order
 * between pages as Postgres's plan varies.
 *
 * The count query runs unpaginated (ignores limit/offset) so callers can
 * build "page X of Y" / "N total" without a second round trip later.
 */
export async function listApplicationsForUser(
  userId: string,
  options: ListApplicationsForUserOptions,
): Promise<ApplicationsPage> {
  const [rowsResult, countResult] = await Promise.all([
    getPool().query<ApplicationRow>(
      `SELECT id, user_id, company, role, notes, created_at
       FROM applications
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [userId, options.limit, options.offset],
    ),
    getPool().query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM applications WHERE user_id = $1",
      [userId],
    ),
  ]);
  return {
    applications: rowsResult.rows.map(mapApplicationRow),
    total: Number(countResult.rows[0].count),
  };
}
