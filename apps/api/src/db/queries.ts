import { randomUUID } from "node:crypto";
import {
  type ApplicationPreferences,
  type ApplicationStatus,
  type LevelFit,
  type MatchScoreComponents,
  type PostingClickSurface,
  type VoluntaryDisclosures,
  isApplicationStatus,
  isMatchScoreComponents,
} from "@friendly-job-finder/shared";
import type { PoolClient } from "pg";
import type { PostedSalaryRange } from "../applybot/fields/types.js";
import { openSecret, sealSecret } from "../crypto/secrets.js";
// Type-only, so this does NOT create a runtime import cycle with
// src/integrations/anthropic/usage.ts (which imports recordAiUsageEvent
// below as a value).
import type { AiUsageEvent } from "../integrations/anthropic/usage.js";
import type { ScoredJobFields } from "../matching/scoring.js";
import { MAX_SELECTED_RESUMES_FOR_SCORING } from "../resumes/config.js";
import { isExplicitlyNonUsd } from "../search/filter.js";
import { sameApplication } from "../validation/applicationMatchKey.js";
import { jobTitleKey } from "../validation/jobTitleKey.js";
import { getPool, isConnectionFailure } from "./client.js";
import type {
  Application,
  ApplicationOrigin,
  ApplicationResumeScore,
  GoogleConnection,
  GoogleTokens,
  PostingClick,
  Resume,
  SearchPreferences,
  SearchRun,
  SearchRunSourceResult,
  SearchRunTrigger,
  Session,
  StatusEvent,
  StatusEventSource,
  StoredApplicationPreferences,
  StoredVoluntaryDisclosures,
  TailoredResume,
  TailoredResumeOrigin,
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
  /** NULL when the title is unknown -- ticket a4a782c. See Application.role
   * in ./types.js for why it is NULL rather than a placeholder. */
  role: string | null;
  notes: string | null;
  job_url: string | null;
  /** Ticket ed55128. Provenance, not capability -- see ApplicationOrigin. */
  origin: ApplicationOrigin;
  created_at: Date;
  // The six match-scoring columns are GONE from this table as of ticket
  // 2b94cb8 -- see ApplicationResumeScoreRow below.
}

/**
 * Every ApplicationRow field, mapped to itself. Looks redundant (the row
 * type IS already snake_case, matching column names 1:1) but it is the
 * mechanism that matters: `as const satisfies Record<keyof ApplicationRow,
 * string>` makes the compiler reject this object if it is missing a key
 * ApplicationRow has, OR if it has a stray key ApplicationRow doesn't --
 * the same guard APPLICATION_PREFERENCES_COLUMNS below uses for
 * ApplicationPreferences. APPLICATION_SELECT, derived from this map, is
 * spliced into every applications SELECT/RETURNING below instead of each
 * writing out its own column list by hand.
 *
 * This is the direct fix for the bug found reviewing ticket f33049c:
 * ApplicationRow declared job_url, mapApplicationRow read row.job_url, but
 * listApplicationsForUser's hand-written SELECT never listed job_url --
 * and nothing caught that, because `pool.query<ApplicationRow>()`'s
 * generic is purely a cast; pg never checks it against the actual SQL
 * text sent over the wire. A query missing a column someone later adds
 * here would fail loudly instead -- `row.job_url` would be `undefined` at
 * runtime regardless, but now there is only ONE place a maintainer can
 * add a field to ApplicationRow without the compiler immediately
 * complaining that this map is incomplete.
 *
 * This closes the "added to ApplicationRow, forgot the SELECT" direction
 * at compile time. It does NOT by itself guarantee the live `applications`
 * table actually has every one of these columns (a migration could still
 * drift from this map) -- test/applications.test.ts's "schema drift
 * guards" describe block covers that half, against a real database.
 */
const APPLICATION_COLUMNS = {
  id: "id",
  user_id: "user_id",
  company: "company",
  role: "role",
  notes: "notes",
  job_url: "job_url",
  // Ticket ed55128. Five bytes on every dashboard read, unlike the
  // description column 1797700000000's header refused for the same list --
  // and the UI ticket that must stop offering "Tailor resume" on a
  // postingless row needs it there, so fetching it is the point rather
  // than overhead.
  origin: "origin",
  created_at: "created_at",
  // The six match-scoring columns (bde55f3, wired in here by 12f2508) were
  // DROPPED from `applications` by ticket 2b94cb8 and are not listed here
  // any more. They live in application_resume_scores, one row per
  // (application, resume) pair, read through
  // APPLICATION_RESUME_SCORE_COLUMNS below.
} as const satisfies Record<keyof ApplicationRow, string>;

const APPLICATION_SELECT = Object.values(APPLICATION_COLUMNS).join(", ");

/**
 * APPLICATION_SELECT with every column qualified to the alias `a` -- for the
 * one query here that joins another table and therefore cannot use the bare
 * list (listApplicationsWithCurrentStatus, ticket 904e7bc).
 *
 * Derived from the SAME map rather than written out, so it inherits
 * APPLICATION_COLUMNS' compile-time guarantee: a column added to
 * ApplicationRow and forgotten here is still a type error, in both spellings
 * at once.
 */
const APPLICATION_COLUMNS_PREFIXED = Object.values(APPLICATION_COLUMNS)
  .map((column) => `a.${column}`)
  .join(", ");

/**
 * One application_resume_scores row, as Postgres returns it (ticket
 * 2b94cb8, epic 2876bb5 child C). EVERY FIELD IS NON-NULLABLE, matching
 * the table: a row here IS a score, and "not scored" is the absence of a
 * row, not a row full of nulls (see the create-application-resume-scores
 * migration's header for the full argument). The reading side's nullable
 * shape -- one entry per CHECKED resume, scored or not -- is
 * ApplicationResumeScore in ./types.js, built by the LEFT JOIN in
 * listResumeScoresForApplications below.
 */
interface ApplicationResumeScoreRow {
  application_id: string;
  resume_id: string;
  match_score: number;
  /** The four sub-scores match_score was derived from (ticket 5d0c45f). */
  component_scores: MatchScoreComponents;
  rationale: string;
  level_fit: string;
  level_fit_note: string;
  strengths: string[];
  gaps: string[];
  scored_at: Date;
}

/**
 * Every ApplicationResumeScoreRow field, mapped to its column -- the same
 * `satisfies Record<keyof ..., string>` guard APPLICATION_COLUMNS and
 * RESUME_COLUMNS use, for the same reason (see APPLICATION_COLUMNS's own
 * comment: it makes a hand-written SELECT/RETURNING list that drifts from
 * the Row type fail to COMPILE rather than silently returning `undefined`).
 * Ticket 9758507 asked for this pattern on the applications queries; this
 * ticket extends it to the new table rather than leaving its queries
 * unguarded.
 *
 * As 9758507's own guard could not, this says nothing about whether the
 * REAL table has these columns -- test/application-resume-scores.test.ts's
 * "schema drift guards" block is the runtime half, querying
 * information_schema against a live database, exactly as
 * test/applications.test.ts and test/resume-management.test.ts already do
 * for their tables (a `satisfies` check ties the SELECT list to the Row
 * TYPE, which is not the same thing as the table -- the distinction
 * 63b9edb's review insisted on).
 */
const APPLICATION_RESUME_SCORE_COLUMNS = {
  application_id: "application_id",
  resume_id: "resume_id",
  match_score: "match_score",
  component_scores: "component_scores",
  rationale: "rationale",
  level_fit: "level_fit",
  level_fit_note: "level_fit_note",
  strengths: "strengths",
  gaps: "gaps",
  scored_at: "scored_at",
} as const satisfies Record<keyof ApplicationResumeScoreRow, string>;

/**
 * The score VALUE columns only -- everything except the
 * (application_id, resume_id) key -- each qualified with `alias`.
 *
 * Built by destructuring the map above with a rest spread, NOT by a
 * hand-written second list and NOT by a `filter` on string keys: a new
 * column added to ApplicationResumeScoreRow must be added to
 * APPLICATION_RESUME_SCORE_COLUMNS (the `satisfies` above forces that) and
 * then appears here automatically. The key columns are excluded because
 * the one query that needs these reads the pair from the LEFT JOIN's OUTER
 * side (the application and the resume), where they are never null, rather
 * than from the score row, where they are null for an unscored pair.
 */
function scoreValueColumns(alias: string): string {
  const { application_id: _a, resume_id: _r, ...values } = APPLICATION_RESUME_SCORE_COLUMNS;
  return Object.values(values)
    .map((column) => `${alias}.${column}`)
    .join(", ");
}

/** ApplicationResumeScoreRow's value columns as the LEFT JOIN sees them:
 * every one null together when the pair has no score row. */
type JoinedScoreRow = {
  application_id: string;
  resume_id: string;
  resume_name: string;
} & {
  [K in Exclude<keyof ApplicationResumeScoreRow, "application_id" | "resume_id">]:
    | ApplicationResumeScoreRow[K]
    | null;
};

interface StatusEventRow {
  id: string;
  application_id: string;
  status: string;
  detected_at: Date;
  source: string;
  raw_note: string | null;
}

interface GoogleOAuthTokenRow {
  user_id: string;
  google_subject: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string | null;
  access_token_expires_at: Date | null;
  scope: string;
  created_at: Date;
  updated_at: Date;
}

interface SessionRow {
  id: string;
  user_id: string;
  expires_at: Date;
  created_at: Date;
}

interface ResumeRow {
  id: string;
  user_id: string | null;
  name: string;
  file_name: string;
  content_type: string;
  file_size: number;
  selected_for_scoring: boolean;
  created_at: Date;
}

/**
 * Every ResumeRow field, mapped to itself -- same `satisfies
 * Record<keyof ResumeRow, string>` mechanism as APPLICATION_COLUMNS above
 * (see that constant's own comment for the full "why" -- in short: it
 * makes a hand-written SELECT/RETURNING list that drifts from ResumeRow
 * fail to COMPILE, instead of silently returning `undefined` for a column
 * a maintainer added to one but forgot on the other). Added by ticket
 * 63b9edb specifically because it just added two columns and did not want
 * to repeat f33049c's "SELECT list forgot a real column" bug for the
 * resumes table.
 *
 * Deliberately excludes suggested_titles/parsed_summary/file_bytes: those
 * are read through their own narrow, purpose-specific SELECTs
 * (findUnanalyzedLinkedResumeFile, findResumeTitleSuggestionsForUser,
 * findSelectedResumeFilesForUser below), never through ResumeRow/
 * mapResumeRow -- same as before this ticket.
 */
const RESUME_COLUMNS = {
  id: "id",
  user_id: "user_id",
  name: "name",
  file_name: "file_name",
  content_type: "content_type",
  file_size: "file_size",
  selected_for_scoring: "selected_for_scoring",
  created_at: "created_at",
} as const satisfies Record<keyof ResumeRow, string>;

const RESUME_SELECT = Object.values(RESUME_COLUMNS).join(", ");

interface SearchPreferencesRow {
  user_id: string;
  title_include: string[];
  near_locations: string[];
  remote_ok: boolean;
  expand_nearby_cities: boolean;
  data_sources: string[];
  min_annual_salary_usd: number | null;
  created_at: Date;
  updated_at: Date;
}

interface SearchRunRow {
  id: string;
  user_id: string;
  triggered_by: string;
  started_at: Date;
  completed_at: Date | null;
  source_results: Record<string, SearchRunSourceResult>;
  new_application_count: number;
  error: string | null;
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
    jobUrl: row.job_url,
    origin: row.origin,
    createdAt: row.created_at,
  };
}

/**
 * One (checked resume, this application's score) pair. `row` comes from
 * listResumeScoresForApplications's LEFT JOIN, so resume_id/resume_name
 * are always real and every score field is null together when the pair
 * has no score row yet -- see ApplicationResumeScore's doc comment in
 * ./types.js for that contract.
 */
function mapJoinedScoreRow(row: JoinedScoreRow): ApplicationResumeScore {
  return {
    resumeId: row.resume_id,
    resumeName: row.resume_name,
    matchScore: row.match_score,
    // component_scores is jsonb with NO CHECK constraint behind it (the
    // integer match_score beside it has one; a jsonb column cannot
    // practically have the equivalent) -- so unlike every other field
    // here, this one is SHAPE-CHECKED ON READ rather than trusted. A row
    // whose jsonb somehow is not four integers 0-100 reads as null, which
    // every reader already handles as "no components to show", instead of
    // reaching the UI as NaN or undefined inside a rendered number.
    // `row.component_scores` is null (not merely malformed) for the
    // ordinary unscored case -- the LEFT JOIN found no score row.
    components: isMatchScoreComponents(row.component_scores) ? row.component_scores : null,
    rationale: row.rationale,
    // level_fit is a plain `text` CHECK-constrained to the frozen
    // LEVEL_FITS list (see the create-application-resume-scores
    // migration) -- the CHECK is the actual enforcement; this cast only
    // tells TS what that constraint already guarantees about a non-null
    // value, same posture as mapStatusEventRow's `status as
    // ApplicationStatus` above.
    levelFit: row.level_fit as LevelFit | null,
    levelFitNote: row.level_fit_note,
    // strengths/gaps are jsonb -- pg parses jsonb into a real JS array on
    // read, no JSON.parse needed. Unlike the old nullable columns on
    // `applications`, a stored value here can never be a jsonb `null`
    // masquerading as a SQL NULL (the columns are NOT NULL and
    // saveJobScore only ever writes a real array), so a null here means
    // exactly one thing: the LEFT JOIN found no score row.
    strengths: row.strengths,
    gaps: row.gaps,
    scoredAt: row.scored_at,
  };
}

function mapGoogleConnectionRow(row: GoogleOAuthTokenRow): GoogleConnection {
  return {
    userId: row.user_id,
    googleSubject: row.google_subject,
    hasRefreshToken: row.refresh_token_encrypted !== null,
    accessTokenExpiresAt: row.access_token_expires_at,
    scope: row.scope,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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

function mapResumeRow(row: ResumeRow): Resume {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    fileName: row.file_name,
    contentType: row.content_type,
    fileSize: row.file_size,
    selectedForScoring: row.selected_for_scoring,
    createdAt: row.created_at,
  };
}

function mapSearchPreferencesRow(row: SearchPreferencesRow): SearchPreferences {
  return {
    userId: row.user_id,
    // pg parses a Postgres text[] column into a real JS array already (no
    // manual `{a,b}` string parsing needed) -- but a NULL array element is
    // technically possible if a row were ever written outside
    // upsertSearchPreferences, so this does not assume every entry is a
    // string beyond what TypeScript already believes from the column type.
    titleInclude: row.title_include,
    nearLocations: row.near_locations,
    remoteOk: row.remote_ok,
    expandNearbyCities: row.expand_nearby_cities,
    dataSources: row.data_sources,
    minAnnualSalaryUsd: row.min_annual_salary_usd,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSearchRunRow(row: SearchRunRow): SearchRun {
  return {
    id: row.id,
    userId: row.user_id,
    // The CHECK constraint is the enforcement; see mapStatusEventRow.
    triggeredBy: row.triggered_by as SearchRunTrigger,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    // jsonb is parsed by pg already. Only ever written by finishSearchRun.
    sourceResults: row.source_results,
    newApplicationCount: row.new_application_count,
    error: row.error,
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
 * same normalization". Sign-in IS that second path
 * (findOrCreateUserByEmail below), so the rule now lives in one function
 * that every read and write path calls, rather than being duplicated.
 * A DB-level `lower(email)` unique index remains the stronger fix if
 * inserts ever happen from outside this module.
 *
 * Still correct now that the address comes from Google's `email` claim
 * rather than from a form: Google returns addresses in whatever case the
 * account was created with, so without this the same person signing in
 * before and after a Workspace rename could end up with two rows.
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
 * The sign-in path: there is no separate sign-up, so the first Google
 * callback for a verified address creates the account and every later one
 * finds it.
 *
 * `ON CONFLICT ... DO UPDATE` with a no-op SET rather than the more obvious
 * SELECT-then-INSERT, or `DO NOTHING` + a second SELECT: both of those have
 * a race where two concurrent sign-ins for a brand-new address either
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

/**
 * The additional-authenticated-data label a stored Google token is sealed
 * with (see src/crypto/secrets.ts).
 *
 * It binds each ciphertext to BOTH the user it belongs to and the column it
 * lives in, so an attacker with database write access cannot move a
 * ciphertext between rows or between columns and have it decrypt: pasting
 * user A's refresh-token envelope into user B's row, or into B's access
 * token column, makes it undecryptable rather than making it B's
 * credential. Not secret, not stored -- recomputed here on both the seal
 * and the open.
 */
function googleTokenContext(userId: string, field: "access_token" | "refresh_token"): string {
  return `google_oauth_tokens:${field}:${userId}`;
}

export interface UpsertGoogleOAuthTokenInput {
  userId: string;
  /** Google's `sub` claim for the account that granted access. */
  googleSubject: string;
  /** PLAINTEXT access token. Sealed here; it never reaches the database as-is. */
  accessToken: string;
  /** PLAINTEXT refresh token, or null when Google issued none this time. */
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
  /** Space-delimited list of what Google actually granted. */
  scope: string;
}

/**
 * Stores (or replaces) a user's Google grant, encrypting both tokens on the
 * way in.
 *
 * Encryption happens HERE rather than at the route, so there is exactly one
 * place in the codebase that knows the at-rest format and no caller can
 * accidentally write a plaintext token by forgetting a step. The route hands
 * this function the tokens it got from Google and never sees a ciphertext.
 *
 * `refresh_token_encrypted` is COALESCEd rather than overwritten on
 * conflict, and that is the important line in this statement. Google does
 * not reissue a refresh token on every authorization -- it returns one on a
 * fresh grant, and otherwise only when consent is re-prompted. Writing
 * EXCLUDED.refresh_token_encrypted unconditionally would mean that the
 * first sign-in where Google happens to omit one silently destroys the
 * stored long-lived credential, and the symptom (background sync stops
 * working an hour after each sign-in) would appear nowhere near the cause.
 * Keeping the existing value is always at least as useful: a refresh token
 * stays valid until it is revoked.
 */
export async function upsertGoogleOAuthToken(
  input: UpsertGoogleOAuthTokenInput,
): Promise<GoogleConnection> {
  const accessTokenEncrypted = sealSecret(
    input.accessToken,
    googleTokenContext(input.userId, "access_token"),
  );
  const refreshTokenEncrypted =
    input.refreshToken === null
      ? null
      : sealSecret(input.refreshToken, googleTokenContext(input.userId, "refresh_token"));

  const result = await getPool().query<GoogleOAuthTokenRow>(
    `INSERT INTO google_oauth_tokens
       (user_id, google_subject, access_token_encrypted, refresh_token_encrypted,
        access_token_expires_at, scope)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE SET
       google_subject = EXCLUDED.google_subject,
       access_token_encrypted = EXCLUDED.access_token_encrypted,
       refresh_token_encrypted = COALESCE(
         EXCLUDED.refresh_token_encrypted,
         google_oauth_tokens.refresh_token_encrypted
       ),
       access_token_expires_at = EXCLUDED.access_token_expires_at,
       scope = EXCLUDED.scope,
       updated_at = now()
     RETURNING user_id, google_subject, access_token_encrypted, refresh_token_encrypted,
               access_token_expires_at, scope, created_at, updated_at`,
    [
      input.userId,
      input.googleSubject,
      accessTokenEncrypted,
      refreshTokenEncrypted,
      input.accessTokenExpiresAt,
      input.scope,
    ],
  );
  return mapGoogleConnectionRow(result.rows[0]);
}

/**
 * A user's Google grant WITHOUT the tokens -- enough to answer "is Gmail
 * connected and with what scopes", which is all any caller needs today.
 *
 * Nothing is decrypted here, deliberately: a read that does not need
 * plaintext should not be able to produce it, and this is the function the
 * rest of the app is expected to use.
 */
export async function findGoogleConnection(userId: string): Promise<GoogleConnection | null> {
  const result = await getPool().query<GoogleOAuthTokenRow>(
    `SELECT user_id, google_subject, access_token_encrypted, refresh_token_encrypted,
            access_token_expires_at, scope, created_at, updated_at
     FROM google_oauth_tokens
     WHERE user_id = $1`,
    [userId],
  );
  return result.rows.length > 0 ? mapGoogleConnectionRow(result.rows[0]) : null;
}

/**
 * Decrypts and returns a user's Google tokens.
 *
 * The ONLY caller today is the disconnect route, which has to present the
 * real refresh token to Google's revoke endpoint. Kept as a separate,
 * explicitly-named function rather than a field on findGoogleConnection so
 * that producing plaintext credentials is always a deliberate call someone
 * can grep for -- and so a future route that merely wants to show
 * connection status cannot pick them up by accident.
 *
 * Throws SecretDecryptionError (from src/crypto/secrets.ts) if the stored
 * envelope does not open -- a rotated or wrong SECRET_ENCRYPTION_KEY, or
 * tampered rows. That is deliberately NOT swallowed into a null: "there is
 * no grant" and "there is a grant we can no longer read" need different
 * handling, and conflating them would make a key misconfiguration look like
 * a user who simply never connected Gmail.
 */
export async function readGoogleTokens(userId: string): Promise<GoogleTokens | null> {
  const result = await getPool().query<
    Pick<
      GoogleOAuthTokenRow,
      "access_token_encrypted" | "refresh_token_encrypted" | "access_token_expires_at"
    >
  >(
    `SELECT access_token_encrypted, refresh_token_encrypted, access_token_expires_at
     FROM google_oauth_tokens
     WHERE user_id = $1`,
    [userId],
  );
  if (result.rows.length === 0) {
    return null;
  }
  const row = result.rows[0];
  return {
    accessToken: openSecret(row.access_token_encrypted, googleTokenContext(userId, "access_token")),
    refreshToken:
      row.refresh_token_encrypted === null
        ? null
        : openSecret(row.refresh_token_encrypted, googleTokenContext(userId, "refresh_token")),
    // Read in the SAME statement as the tokens on purpose -- see the field's
    // comment in src/db/types.ts.
    accessTokenExpiresAt: row.access_token_expires_at,
  };
}

export interface UpdateGoogleAccessTokenInput {
  userId: string;
  /** PLAINTEXT access token, freshly minted by Google. Sealed here. */
  accessToken: string;
  accessTokenExpiresAt: Date | null;
  /**
   * PLAINTEXT replacement refresh token, when Google rotated it, else null.
   * Null LEAVES THE STORED ONE ALONE rather than clearing it -- see below.
   */
  refreshToken: string | null;
}

/**
 * Writes back a refreshed access token, leaving the rest of the grant alone.
 *
 * Returns the updated connection, or null when there is no longer a row for
 * this user -- which is a real, reachable state: the user can disconnect
 * Gmail (DELETE) in the window between a refresh reading their tokens and
 * writing the new one back. The caller treats that null as "the grant is
 * gone", and NOT as something to retry.
 *
 * An UPDATE, deliberately, where upsertGoogleOAuthToken is an INSERT ... ON
 * CONFLICT. An upsert here would RESURRECT the row of a user who had just
 * disconnected -- re-creating a Gmail grant they explicitly revoked, from a
 * token exchange that was already in flight. The `WHERE user_id = $1` that
 * matches nothing is the whole protection, so this must never be "simplified"
 * into the upsert next door. google_subject and scope are not touched for the
 * same reason: a refresh is not a new grant and has nothing new to say about
 * either.
 *
 * `refresh_token_encrypted` is COALESCEd exactly as the upsert COALESCEs it,
 * for exactly the same reason: Google normally omits a refresh token from a
 * refresh response, and writing that absence over the stored credential would
 * destroy the only thing keeping this grant alive -- visibly an hour later,
 * nowhere near the cause.
 */
export async function updateGoogleAccessToken(
  input: UpdateGoogleAccessTokenInput,
): Promise<GoogleConnection | null> {
  const accessTokenEncrypted = sealSecret(
    input.accessToken,
    googleTokenContext(input.userId, "access_token"),
  );
  const refreshTokenEncrypted =
    input.refreshToken === null
      ? null
      : sealSecret(input.refreshToken, googleTokenContext(input.userId, "refresh_token"));

  const result = await getPool().query<GoogleOAuthTokenRow>(
    `UPDATE google_oauth_tokens
        SET access_token_encrypted = $2,
            refresh_token_encrypted = COALESCE($3, refresh_token_encrypted),
            access_token_expires_at = $4,
            updated_at = now()
      WHERE user_id = $1
     RETURNING user_id, google_subject, access_token_encrypted, refresh_token_encrypted,
               access_token_expires_at, scope, created_at, updated_at`,
    [input.userId, accessTokenEncrypted, refreshTokenEncrypted, input.accessTokenExpiresAt],
  );
  return result.rows.length > 0 ? mapGoogleConnectionRow(result.rows[0]) : null;
}

/**
 * Forgets a user's stored Google tokens. Returns true if a row was deleted.
 *
 * Local only: it does not tell Google anything. The disconnect route calls
 * Google's revoke endpoint first and then this, in that order -- see the
 * route for why it deletes even when the revoke call fails.
 */
export async function deleteGoogleOAuthToken(userId: string): Promise<boolean> {
  const result = await getPool().query("DELETE FROM google_oauth_tokens WHERE user_id = $1", [
    userId,
  ]);
  return (result.rowCount ?? 0) > 0;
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
 * session or it has expired. Expiry is checked in SQL, not compared in
 * Node, so an expired session can never be resurrected by a wrong clock in
 * the API process.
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
  /**
   * NULLABLE, like the column and like Application.role (./types.ts), and
   * widened from `string` by ticket 9ca9c30 -- the first typecheck of
   * `test/` found three callers already passing null through it. A role-less
   * application is a real product state since ticket a4a782c (see
   * src/email/import/scan.ts: an email whose title could not be read is
   * offered and rendered as an explicit unknown), the INSERT below passes
   * this value straight to a nullable column, and nothing narrows it on the
   * way, so the old `string` was simply a type that lied.
   */
  role: string | null;
  notes?: string | null;
  /** The posting's URL, or omitted/null when there isn't one (see Application.jobUrl). */
  jobUrl?: string | null;
  /**
   * Ticket ed55128. Defaults to 'app', which is what every caller that
   * existed before this ticket means: POST /applications and the tracker
   * import both put the row there on the user's behalf. The email importer
   * (epic c7015f7) passes 'email'.
   *
   * Passed through as an explicit column value rather than relying on the
   * column default, so a caller that means 'email' says so in one place and
   * TypeScript can check it against ApplicationOrigin -- the DEFAULT 'app' in
   * the migration exists for the rows that were already there, not as the
   * mechanism this function depends on.
   */
  origin?: ApplicationOrigin;
}

export async function createApplication(input: CreateApplicationInput): Promise<Application> {
  const result = await getPool().query<ApplicationRow>(
    `INSERT INTO applications (user_id, company, role, notes, job_url, origin)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${APPLICATION_SELECT}`,
    [
      input.userId,
      input.company,
      input.role,
      input.notes ?? null,
      input.jobUrl ?? null,
      input.origin ?? "app",
    ],
  );
  return mapApplicationRow(result.rows[0]);
}

/**
 * EVERY APPLICATION OF THIS USER'S THAT THE EMAIL IMPORT WOULD CONSIDER THE
 * SAME APPLICATION as the (company, role) it is about to create -- ticket
 * ed55128, the SEARCH-THEN-IMPORT direction of the dedup rule.
 *
 * THE RULE: a match is equality of companyKey(company) AND roleKey(role)
 * (src/validation/applicationMatchKey.ts, where the whole rule and every
 * fold it applies are written out). Nothing fuzzier, nothing looser.
 *
 * THE POLICY THIS SERVES, stated here because the caller is a later ticket:
 * the importer creates a row ONLY when this returns empty. One match or five,
 * the answer is the same -- already tracked, create nothing -- and that is
 * deliberately NOT the ambiguity handling createApplicationFromSearch uses.
 * The difference is that this direction never has to PICK a row: it is
 * deciding whether to INSERT, and there is no wrong row to mutate. Several
 * matches do not make "this is already in the tracker" less true.
 *
 * DELIBERATELY UNFILTERED BY origin AND BY job_url, which is the whole point
 * of this direction. The row an incoming email collides with is typically one
 * live search created, so it HAS a job_url and origin = 'app' --
 * findApplicationsWithoutJobUrlByCompanyAndRole (the tracker import's
 * matcher) cannot see it, because that one is restricted to `job_url IS NULL`
 * for 36e2c49's own reasons. This is the complement, not a duplicate of it.
 *
 * ORDERED OLDEST FIRST so the caller's "already tracked as ..." message names
 * the application the user has had longest, and so the result is stable
 * across repeat scans -- which are the normal case, not a backfill (Nicole,
 * 2026-12-20).
 *
 * THE CANDIDATE SCAN IS BY user_id ALONE and the key comparison happens in
 * process. No narrower SQL prefilter is possible without dropping real
 * matches; see applicationMatchKey.ts's header for why, and for the stored-key
 * column that is the answer if this ever gets hot.
 *
 * `company` and `role` MUST BE THE SAME VALIDATED STRINGS the caller would
 * hand createApplication -- there is no typeof guard here, unlike
 * createApplicationFromSearch's (whose inputs come straight off a job
 * board's JSON). An importer that has not yet decided a company and a role
 * is the "unsure" case epic c7015f7 rules out: it creates nothing, so it
 * has no reason to ask this question at all.
 *
 * AN UNKNOWN ROLE MATCHES NOTHING, SO IT ALWAYS CREATES (ticket a4a782c).
 * `role` is nullable now, because the classifier can be sure an application
 * was made and sure of the employer while naming no title. Passing null
 * returns EMPTY without a query -- which, given the policy above (create
 * only when this is empty), means every no-role email creates a row, and two
 * no-role emails from the SAME employer create TWO rows. That is the
 * deliberate answer, not an oversight: the 42 such messages on Nicole's real
 * import span 31 companies, so eleven share an employer with another, and
 * letting one absent title match another would collapse those pairs into
 * single rows -- a silent merge, the one direction this rule may never err
 * in. See sameApplication in src/validation/applicationMatchKey.ts, which
 * holds the refusal, and this file's companion call site in
 * createApplicationFromSearch, which honours it from the other side.
 *
 * `executor` (ticket d558d48, the first caller) runs the read on a caller's
 * own transaction client instead of a fresh pooled connection. The approve
 * path needs that: it decides whether to INSERT inside a transaction that
 * has already locked the candidate row, and a read on a DIFFERENT connection
 * would be answered from a snapshot that cannot see what that transaction is
 * holding. Defaulted, so every existing caller is unchanged -- and the RULE
 * itself (applicationMatchKey, applied below) is identical either way, which
 * is the point: there is one dedup rule in this codebase, not two.
 */
export async function findApplicationMatchesForEmailImport(
  userId: string,
  company: string,
  role: string | null,
  executor: Pick<PoolClient, "query"> = getPool(),
): Promise<Application[]> {
  // An unknown role matches nothing -- not even another unknown role. Short
  // of the query entirely rather than relying on sameApplication to reject
  // every candidate one at a time, so the refusal is visible here and not
  // only in the predicate. See this function's doc comment.
  if (role === null) return [];
  const result = await executor.query<ApplicationRow>(
    `SELECT ${APPLICATION_SELECT}
     FROM applications
     WHERE user_id = $1
     ORDER BY created_at ASC, id ASC`,
    [userId],
  );
  return result.rows
    .filter((row) => sameApplication(company, role, row.company, row.role))
    .map(mapApplicationRow);
}

/** One application plus the status it currently sits at (ticket 904e7bc). */
export interface ApplicationWithCurrentStatus {
  application: Application;
  /** NULL only if an application somehow has no status_events row at all.
   * Every creator in this codebase writes one with its INSERT, so this is a
   * "cannot happen" that is nonetheless typed rather than asserted -- the
   * status-update rule has to say what it does with such a row, and a
   * non-null assertion here would make that decision invisible. */
  currentStatus: ApplicationStatus | null;
}

/**
 * EVERY APPLICATION THIS USER HAS, WITH ITS CURRENT STATUS, IN ONE QUERY
 * (ticket 904e7bc) -- the candidate set the email status-update rule matches
 * against.
 *
 * -----------------------------------------------------------------------
 * WHY THE WHOLE SET, AND WHY IT IS NOT AN N+1
 * -----------------------------------------------------------------------
 *
 * The status direction has to answer "WHICH application is this email about",
 * not "is there one" -- so it needs the candidates themselves, and it needs
 * each one's status in order to decide whether the change the email implies
 * is even legal. Done per message, that is two queries per email and a scan
 * reads dozens; done this way it is one query per scan step, matched in
 * process against every message. Same arithmetic, and the same conclusion,
 * as findApplicationMatchesForEmailImport's own "the candidate scan is by
 * user_id alone": a user holds tens to low hundreds of applications, and the
 * keys cannot be compared in SQL at all (applicationMatchKey.ts's header).
 *
 * THE LATERAL IS THE SAME "MOST RECENT" DERIVATION the rest of this file
 * uses -- `detected_at DESC, id DESC`, which is exactly
 * getApplicationStatusHistory's `detected_at ASC, id ASC` read from the other
 * end, and exactly what markApplicationNotInterested locks and reads. Three
 * spellings of one ordering would be three chances to disagree about which
 * event is current, so test/email-status-updates.test.ts asserts this one
 * against getCurrentApplicationStatus directly, over a history written OUT OF
 * ORDER -- the only arrangement in which a wrong ORDER BY and a right one
 * give different answers.
 *
 * ORDERED OLDEST FIRST, matching findApplicationMatchesForEmailImport, so a
 * choice list the user is shown is stable across the repeat scans that are
 * this feature's normal case rather than reshuffling between presses.
 *
 * `executor` for the same reason that function has one: the apply path reads
 * this inside a transaction that already holds a row lock, and a read on a
 * different connection would be answered from a snapshot that cannot see it.
 */
export async function listApplicationsWithCurrentStatus(
  userId: string,
  executor: Pick<PoolClient, "query"> = getPool(),
): Promise<ApplicationWithCurrentStatus[]> {
  const result = await executor.query<ApplicationRow & { current_status: string | null }>(
    `SELECT ${APPLICATION_COLUMNS_PREFIXED}, latest.status AS current_status
     FROM applications a
     LEFT JOIN LATERAL (
       SELECT e.status
       FROM status_events e
       WHERE e.application_id = a.id
       ORDER BY e.detected_at DESC, e.id DESC
       LIMIT 1
     ) latest ON true
     WHERE a.user_id = $1
     ORDER BY a.created_at ASC, a.id ASC`,
    [userId],
  );
  return result.rows.map((row) => ({
    application: mapApplicationRow(row),
    // Re-narrowed rather than cast: the column is plain `text` with a CHECK
    // constraint, so a status added to the database by a migration this
    // build does not know about must read as "no usable status" instead of
    // silently becoming an ApplicationStatus the funnel rule then ranks.
    currentStatus:
      row.current_status !== null && isApplicationStatus(row.current_status)
        ? row.current_status
        : null,
  }));
}

/**
 * Finds an existing application for this user by its exact job URL --
 * the primary match key the tracker-import script (ticket 36e2c49) uses
 * when an export entry has a real URL, per the field guide's "no url is
 * duplicated" guarantee. Returns null rather than throwing on "no match";
 * a genuine duplicate (two rows sharing a URL for one user) is not
 * possible through createApplication's own matching logic, but this
 * still returns only the first row if that invariant is ever violated by
 * hand, rather than erroring on a situation the caller didn't cause.
 */
export async function findApplicationByJobUrl(
  userId: string,
  jobUrl: string,
): Promise<Application | null> {
  const result = await getPool().query<ApplicationRow>(
    `SELECT ${APPLICATION_SELECT}
     FROM applications
     WHERE user_id = $1 AND job_url = $2
     LIMIT 1`,
    [userId, jobUrl],
  );
  return result.rows.length > 0 ? mapApplicationRow(result.rows[0]) : null;
}

/**
 * The posting's own scoring inputs, as createApplicationFromSearch stores
 * them in `application_postings` (ticket 50c8135). Every field comes
 * straight off the NormalizedJob the caller already has in memory; see
 * that migration's header for why these and not the rest of it, and
 * ScorableJob in src/matching/scoring.ts for the type that fixes the set.
 *
 * `title` and `company` are NOT here: the application row's own `role` and
 * `company` are written from the same two NormalizedJob fields, so the
 * re-score path reads them from there instead of storing a second copy
 * that could disagree.
 */
export interface SearchPostingSnapshotInput {
  /** May be the empty string -- some sources state no description. */
  description: string;
  location?: string | null;
  /** NormalizedJob's three closed enums, stored as plain text and
   * re-validated on read -- see the migration header's "NO CHECK
   * CONSTRAINTS" section. */
  locationType?: string | null;
  payType?: string | null;
  commitment?: string | null;
  /**
   * `NormalizedJob.salaryRange`'s min/max/currency (ticket 13990ad), or
   * `null`/absent when the source stated none. Deliberately NOT the whole
   * `NormalizedJob["salaryRange"]` shape -- `interval` is not carried; see
   * migration `1798800000000`'s header for why. `min`/`max` are stored
   * exactly as the adapter produced them (not necessarily whole dollars).
   *
   * CORRECTED (opus review, same ticket): an earlier version of this
   * comment claimed sanitization here was "numeric-shape only" because
   * currency is "never free text from a third party" -- both halves were
   * wrong. `currency` IS free text off a third-party payload (every
   * adapter does `typeof x === "string" ? x : undefined`, no further
   * validation), so it goes through `nullableSnapshotText` at the write
   * site below, same as every sibling column on this table. And the shape
   * guard is not the table's CHECK constraints -- it is
   * `insertPostingSnapshot`'s own `sanitizeSalaryRangeForStorage`, which
   * degrades a non-finite, negative, or backwards (`min > max`) range to
   * absent BEFORE the INSERT, so the CHECKs become a never-reached
   * invariant rather than a live failure mode. Letting malformed adapter
   * output reach the CHECKs directly turned a bad range into a lost
   * application (23514 inside `createApplicationFromSearch`'s
   * transaction, rolling back the whole insert) -- precisely the "an
   * unrecognized value fails the whole INSERT" hazard migration
   * `1797700000000`'s header already named for this exact table.
   */
  salaryRange?: { min: number; max: number; currency?: string } | null;
}

/**
 * One posting-snapshot text column's value, sanitized (ticket 50c8135).
 * `null` for anything that is not a non-empty string once
 * toJsonbSafeText has run over it (which removes NUL, the one character
 * Postgres text cannot hold, and replaces lone surrogates): these columns
 * are nullable precisely because "the source
 * stated nothing" is the common case, and an empty string would be a
 * second, indistinguishable spelling of it (buildJobSuffix prints both as
 * "not stated"). Accepts `unknown` rather than `string | null | undefined`
 * on purpose -- the values originate in third-party JSON, and
 * src/search/run.ts already guards company/role/job_url with the same
 * `typeof` check rather than trusting the declared type.
 */
function nullableSnapshotText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const sanitized = toJsonbSafeText(value);
  return sanitized === "" ? null : sanitized;
}

/**
 * Sanitizes `SearchPostingSnapshotInput.salaryRange` AT THE WRITE BOUNDARY
 * (opus review of ticket 13990ad, fixing a ship-blocking defect this
 * function's first version had). Returns the triple to bind into the
 * INSERT -- `[null, null, null]` for "write nothing", which is the ONLY
 * way a malformed or absent range reaches the database.
 *
 * WHY THIS EXISTS AT ALL: no source adapter validates `min <= max` --
 * ashby.ts, lever.ts, himalayas.ts, recruitee.ts, usajobs.ts and
 * rippling.ts all pass the upstream payload's numbers straight through
 * after nothing stronger than a `typeof` check. Measured: a fake source
 * returning `{ min: 190_000, max: 150_000, currency: "USD" }` through the
 * real `runJobSearch` hit the table's own `_order_check` CHECK constraint
 * (SQLSTATE 23514), which `isPostingDataError` classifies as the
 * posting's fault, which rolls back `createApplicationFromSearch`'s whole
 * transaction -- a malformed range from ANY adapter was silently losing
 * the entire application, not just the salary field. Migration
 * `1797700000000`'s header already named this exact hazard for this exact
 * table ("the INSERT below would raise 23514 ... and the APPLICATION
 * ITSELF would fail to be created"); the CHECK constraints added by
 * `1798800000000` reproduced it instead of heeding it.
 *
 * THE RULE: a range is written only when it is a pair of FINITE,
 * NON-NEGATIVE numbers with `min <= max`. Anything else -- NaN/Infinity
 * (unreachable from real JSON today, but `plan.ts`'s bound checks
 * (`amount < floor`, `< 0`, `> max`) are all false for NaN, so a
 * non-finite range would otherwise fill `NaN` into a real form field),
 * negative, or backwards -- degrades to EXACTLY the same "absent" state
 * as a source that stated no range at all. That is not a loss of
 * information worth preserving: this ticket's own design is that an
 * absent range is the honest answer (`salary_no_posting_range`), so a
 * range too broken to trust is the same honest answer, not a reason to
 * lose the application.
 *
 * `currency` goes through `nullableSnapshotText`, same as every sibling
 * column on this table -- it is free text off a third-party payload
 * (every adapter does `typeof x === "string" ? x : undefined`, no
 * further validation), not a value this app controls the shape of.
 * Measured: `currency: "US\u0000D"` (a NUL byte, which third-party JSON can
 * legally encode as `\u0000`) reached the database as a raw string containing a NUL
 * byte and failed with Postgres's own encoding error (SQLSTATE 22021),
 * which also matches `isPostingDataError` -- the same lost-application
 * failure mode as the ordering bug, just via the currency column instead
 * of the numeric ones. `nullableSnapshotText` also maps `""` to `null`,
 * which matters here specifically: an empty-string currency must not
 * silently degrade an otherwise-good USD range to an ask, and treating ""
 * as "no currency stated" (same as every other adapter that sends no
 * currency field) is what keeps that range usable.
 *
 * Only called with a range that already has min/max present (both or
 * neither, by `SearchPostingSnapshotInput.salaryRange`'s own shape) --
 * `currency` alone with no range cannot be constructed from that type, so
 * the table's currency-requires-range CHECK stays a never-reached
 * invariant on this path too.
 */
function sanitizeSalaryRangeForStorage(
  salaryRange: SearchPostingSnapshotInput["salaryRange"],
): readonly [min: number | null, max: number | null, currency: string | null] {
  if (salaryRange === null || salaryRange === undefined) return [null, null, null];
  const { min, max, currency } = salaryRange;
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < 0 || min > max) {
    return [null, null, null];
  }
  return [min, max, nullableSnapshotText(currency)];
}

/**
 * Writes ticket 50c8135's posting snapshot for one application, inside the
 * caller's transaction. Extracted when ticket ed55128 gave
 * createApplicationFromSearch a second place that needs exactly the same
 * six sanitized values -- the upgrade path -- so the two cannot drift into
 * snapshotting different things.
 *
 * `onConflictMerge` is the ONE difference between the two call sites and
 * each passes it (or doesn't) for a documented reason; see
 * createApplicationFromSearch.
 *
 * CORRECTED 2026-12-29, ticket 8232a6d: this used to be `ifAbsent`,
 * compiling to `ON CONFLICT (application_id) DO NOTHING` -- which, at the
 * one call site that passed it, protected the user's hand-typed
 * `description` (the thing `b42b56b`'s mutant B pins) but did so by
 * discarding the REST of the posting too: `location`, `location_type`,
 * `pay_type`, `commitment` and `salary_range_*` stayed null on the
 * existing row even when the posting that triggered the conflict carried
 * every one of them. That was lossy for no reason -- nothing about those
 * columns needed protecting, because a hand-described row
 * (`saveApplicationJobDescriptionForUser`) never writes them, they are
 * left null. See that function's own doc comment.
 *
 * Now a real `DO UPDATE`: every column except `description` and
 * `captured_at` is filled from the incoming posting only where the
 * existing row lacks it, except `salary_range_currency`, which is filled
 * based on whether a numeric range exists, following whichever side the
 * numbers came from. `description` is not in the SET list at all --
 * not "coalesced the other way", simply never touched -- which is what
 * keeps the user's text immune regardless of what the incoming posting
 * says.
 *
 * `captured_at` is likewise left out of the SET list. On its own terms,
 * that is right for this path: the column's documented purpose is "how
 * stale is the text we would re-score against", and this merge never
 * changes the description, only fills structured fields describing the
 * same document, so there is nothing fresher to date. That reasoning does
 * NOT need migration `1797700000000`'s `captured_at` column doc comment in
 * `up()`, which calls this column "never updated" -- `saveApplicationJobDescriptionForUser`'s own doc
 * comment already overrides that for its path (it DOES bump `captured_at`,
 * deliberately, on an edit, "against that header's 'Never updated'"),
 * so citing the migration as authority here would lean on a comment the
 * codebase has already declared stale. [CORRECTED 2026-12-29, ticket
 * 8232a6d review-fix: the previous version of this paragraph cited that
 * migration comment as though it still held, and asserted the two
 * definitions of `captured_at` do not conflict after this merge. They do:
 * the migration also defines the column as "when this snapshot was
 * taken", and a row that went through this merge can hold structured
 * fields captured later than that timestamp while `captured_at` stays
 * where the description last changed it. Leaving `captured_at` alone here
 * is the better of two imperfect options, not a clean fit for either
 * definition -- after this merge the column describes the description
 * only, not the row as a whole.]
 *
 * `salary_range_min/max/currency` are filled the same way as everything
 * else above for min and max -- plain `COALESCE(existing, incoming)` --
 * but NOT for currency, which uses
 *
 *     CASE WHEN application_postings.salary_range_min IS NULL
 *          THEN EXCLUDED.salary_range_currency
 *          ELSE application_postings.salary_range_currency END
 *
 * instead of a bare `COALESCE(existing, incoming)`. [CORRECTED 2026-12-29,
 * ticket 8232a6d review-fix: a bare COALESCE on currency shipped in the
 * first version of this function, on the claim below that it was safe
 * because the triple is always whole on both sides. That claim is false.
 * `sanitizeSalaryRangeForStorage` writes a range with NO currency
 * whenever the source states a range but not a currency -- the documented
 * USAJOBS case (migration `1798800000000`'s `salary_range_currency` column
 * doc comment in `up()`) -- and the table's
 * own CURRENCY_CHECK is one-directional
 * (`currency IS NULL OR min IS NOT NULL`, forbidding currency without a
 * range, not the reverse), so nothing in the schema rules that shape out
 * either. A bare COALESCE on currency next to plain COALESCE on min/max
 * could then pair an EXISTING range with an INCOMING currency that never
 * described it: existing 100000-120000/NULL (read downstream as USD)
 * merged with an incoming 80000-90000/GBP would store 100000/120000/GBP
 * -- bounds from one posting, currency from another, silently flipping
 * `findPostedSalaryRangeForApplication` from a usable USD range to
 * `salary_no_posting_range`. Not reachable today, because the merge fires
 * only when `UPDATE applications SET job_url = $1 WHERE job_url IS NULL`
 * affects a row, and every application the search create path makes
 * carries a non-empty `job_url` (enforced around line 1507). So no row
 * that `insertPostingSnapshot` populated directly can ever be an upgrade
 * target -- and the upgrade sets `job_url`, so it cannot fire twice either.
 * But that reachability argument is exactly the kind of thing that stops
 * being true the day a third writer is added, so the CASE above removes the
 * hazard instead of resting on it.]
 *
 * What the CASE preserves, and is worth keeping stated: the merge can
 * never violate any of the four salary CHECK constraints. min/max coalesce
 * from two sides each already individually paired (both null or both set,
 * by the pair CHECK), and a currency can only ever arrive alongside
 * numbers -- either the existing row's own numbers (currency kept) or
 * EXCLUDED's own numbers (currency taken from EXCLUDED only when EXCLUDED
 * is also supplying the numbers) -- never a currency with no corresponding
 * range on its own side. Worth stating explicitly: `sanitizeSalaryRangeForStorage`
 * exists precisely because a CHECK violation (23514) here used to destroy
 * whole applications, and this merge must not reopen that path.
 */
async function insertPostingSnapshot(
  client: PoolClient,
  applicationId: string,
  posting: SearchPostingSnapshotInput,
  opts: { onConflictMerge?: boolean } = {},
): Promise<void> {
  // Sanitized BEFORE the INSERT, not left to the CHECK constraints --
  // see sanitizeSalaryRangeForStorage's own comment for why a malformed
  // range reaching the database at all was losing whole applications.
  const [salaryRangeMin, salaryRangeMax, salaryRangeCurrency] = sanitizeSalaryRangeForStorage(
    posting.salaryRange,
  );
  await client.query(
    `INSERT INTO application_postings
       (application_id, description, location, location_type, pay_type, commitment,
        salary_range_min, salary_range_max, salary_range_currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ${
       opts.onConflictMerge === true
         ? `ON CONFLICT (application_id) DO UPDATE SET
              location = COALESCE(application_postings.location, EXCLUDED.location),
              location_type = COALESCE(application_postings.location_type, EXCLUDED.location_type),
              pay_type = COALESCE(application_postings.pay_type, EXCLUDED.pay_type),
              commitment = COALESCE(application_postings.commitment, EXCLUDED.commitment),
              salary_range_min = COALESCE(application_postings.salary_range_min, EXCLUDED.salary_range_min),
              salary_range_max = COALESCE(application_postings.salary_range_max, EXCLUDED.salary_range_max),
              salary_range_currency = CASE WHEN application_postings.salary_range_min IS NULL
                                         THEN EXCLUDED.salary_range_currency
                                         ELSE application_postings.salary_range_currency END`
         : ""
     }`,
    [
      applicationId,
      // NOT NULL in the schema: "no description" is stored as the empty
      // string, which is what NormalizedJob itself uses for a posting
      // whose source stated none.
      nullableSnapshotText(posting.description) ?? "",
      nullableSnapshotText(posting.location),
      nullableSnapshotText(posting.locationType),
      nullableSnapshotText(posting.payType),
      nullableSnapshotText(posting.commitment),
      salaryRangeMin,
      salaryRangeMax,
      salaryRangeCurrency,
    ],
  );
}

/**
 * The posting's salary range for ApplyBot's §4.4 posting-relative salary
 * answers (`salaryAskFill` in src/applybot/fields/plan.ts), or `null` when
 * there is nothing usable -- ticket 13990ad.
 *
 * `null` covers THREE distinct cases, all of which are the honest "ask the
 * user" answer rather than a bug:
 *
 *  1. No `application_postings` row at all (an import or hand-added
 *     application -- `origin` 'email' never upgraded, or 'app').
 *  2. A row exists but the source stated no salary range (`salary_range_min`
 *     IS NULL, which the pairing CHECK guarantees means `_max` is too).
 *  3. A range IS stored, but its currency is EXPLICITLY not USD. This
 *     function does no currency conversion -- `PostedSalaryRange` is
 *     USD-only (`minUsd`/`maxUsd`) -- so treating e.g. a Himalayas GBP
 *     range as dollars would be a wrong number, not a missing one.
 *     `isExplicitlyNonUsd` (src/search/filter.ts) draws the same line the
 *     salary-filter feature already draws for the identical reason:
 *     absent/unspecified currency (USAJOBS) counts as USD, only an
 *     EXPLICITLY different code blocks it.
 *
 * Returns the numbers as stored, un-annualized: `salaryAskFill` does its
 * own arithmetic (min/mid/max) and bound checks against them directly, and
 * this ticket does not change that -- see migration `1798800000000`'s
 * header for why `interval` is not even stored.
 */
export async function findPostedSalaryRangeForApplication(
  applicationId: string,
): Promise<PostedSalaryRange | null> {
  const result = await getPool().query<{
    salary_range_min: string | null;
    salary_range_max: string | null;
    salary_range_currency: string | null;
  }>(
    `SELECT salary_range_min, salary_range_max, salary_range_currency
       FROM application_postings
      WHERE application_id = $1`,
    [applicationId],
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  if (row.salary_range_min === null || row.salary_range_max === null) return null;
  if (isExplicitlyNonUsd(row.salary_range_currency ?? undefined)) return null;

  // node-postgres returns `numeric` as a string, to avoid silently losing
  // precision to floating point -- parsed here, at the one place this
  // value crosses back into application code.
  return { minUsd: Number(row.salary_range_min), maxUsd: Number(row.salary_range_max) };
}

/**
 * The employer name for ONE application -- ticket `0974a0b`, which exists
 * because `f4caf89`'s own parent ticket claimed "the employer name reaches
 * the planner already" and that was measured false: `FillPlanInput` has no
 * employer field and nothing under `applybot/` received one before this.
 *
 * SAME SHAPE AS `findPostedSalaryRangeForApplication` ABOVE, deliberately --
 * one application id in, one application-scoped value out, `null` when the
 * application row itself is gone (it never should be, for a question that
 * was asked about it, but a deleted row is more honest than asserting).
 * `applications.company` is `NOT NULL` at the schema level, so the only
 * `null` this returns is "no such application", which `classifyQuestionReuse`
 * (fields/reuse.ts) already treats as an honest `undecided` rather than a
 * silent pass -- see that function's own `employerName` comment.
 */
export async function findCompanyNameForApplication(
  applicationId: string,
): Promise<string | null> {
  const result = await getPool().query<{ company: string }>(
    `SELECT company FROM applications WHERE id = $1`,
    [applicationId],
  );
  return result.rows.length > 0 ? result.rows[0].company : null;
}

export interface CreateApplicationFromSearchInput {
  userId: string;
  company: string;
  role: string;
  /** Required and non-empty: a URL-less posting cannot be deduplicated, so
   * live search never creates one (see runJobSearch). */
  jobUrl: string;
  /** Stored on the initial status event. */
  rawNote: string;
  /**
   * REQUIRED, not optional, and that is the point (ticket 50c8135): an
   * application created by live search without its scoring snapshot can
   * never be re-scored, and the gap would be invisible -- it renders as a
   * pending bar that no later pass can clear. Making it part of the input
   * means a future second live-search call site cannot forget it.
   */
  posting: SearchPostingSnapshotInput;
}

/**
 * Creates an application found by live search (ticket 615f83c) together
 * with its first status event, 'backlog' with source 'search' -- or does
 * nothing and returns null when this user already has an application with
 * this exact job_url.
 *
 * -----------------------------------------------------------------------
 * UPGRADE IN PLACE (ticket ed55128): WHAT NULL MEANS NOW
 * -----------------------------------------------------------------------
 *
 * There is a third outcome as of ed55128, and it also returns null. Before
 * inserting, this looks for ONE application of this user's that the email
 * importer created, that has no job_url, and whose (company, role) matches
 * this posting under the dedup rule in
 * src/validation/applicationMatchKey.ts. If it finds exactly one, it
 * UPGRADES that row instead of inserting a new one: writes this posting's
 * job_url onto it and gives it the application_postings snapshot it never
 * had.
 *
 * WHY UPGRADE RATHER THAN DEDUPE-AWAY OR DUPLICATE. The imported row and
 * this posting are the same application, and this posting carries exactly
 * the two things the imported row lacks -- a URL and a snapshot. Both are
 * ADDITIVE: the target has job_url IS NULL and no posting row, so writing
 * them conflicts with nothing and overwrites nothing. Everything the user
 * actually owns -- her notes, her status events, her created_at, the fact
 * that she applied in March -- survives untouched, which a delete-and-
 * recreate would destroy and a duplicate would split in half (one row with
 * her real history, one fresh 'backlog' row, which is precisely the
 * duplicate problem she is escaping between Claude Duet and this app).
 *
 * And it is the USEFUL answer, not merely the tidy one: the upgraded
 * application now has a posting, so it becomes scoreable and tailorable,
 * because that capability is the presence of an application_postings row
 * (findUnscoredScorePairsForUser and the tailoring read path both INNER JOIN
 * it) and nothing else. A second-class row stops being second-class.
 *
 * ORIGIN IS NOT CHANGED BY AN UPGRADE. The row stays origin = 'email'
 * forever: where it came from did not change when what it knows did. See
 * ApplicationOrigin in ./types.js -- a reader that wants to know what a row
 * can DO must join application_postings, never read origin.
 *
 * EXACTLY ONE CANDIDATE, OR NO UPGRADE. Two matching imported rows means we
 * cannot know which one this posting belongs to, and mutating the wrong one
 * silently attaches a URL to an application it is not about. So the
 * ambiguous case upgrades nothing and falls through to the ordinary INSERT,
 * which produces a visible extra row the user can delete -- the rule errs
 * toward duplicates over merges, for the reasons set out in
 * applicationMatchKey.ts.
 *
 * SCOPED TO origin = 'email' ON PURPOSE. A URL-less MANUAL application is
 * not upgraded, even when it matches. 36e2c49's second review round
 * established that a URL-less row may deliberately be a referral or a
 * "heard from someone" note for a DIFFERENT opening at the same company and
 * title (tracker-export-README.md's Zillow collision), and made "a URL-less
 * entry can only ever match a URL-less row" an invariant to stop exactly
 * that merge. Restricting the upgrade to rows the importer created leaves
 * that invariant alone and means this ticket changes the behaviour of NO row
 * that exists today -- every pre-existing row is origin = 'app'.
 *
 * NO STATUS EVENT IS ADDED BY AN UPGRADE, and that is deliberate: the
 * imported application already has its own status history, which may well be
 * 'applied' or further. Appending a 'backlog' event would re-open an
 * application the user has already sent.
 *
 * THE RACE IS CLOSED BY THE UPDATE'S OWN PREDICATE, not by the SELECT. Two
 * overlapping runs can both read the same candidate; the `AND job_url IS
 * NULL` on the UPDATE means only one of them can claim it (Postgres
 * serialises the two on that single row and re-evaluates the predicate for
 * the loser, who sees zero rows affected and falls through to the insert
 * path, where the unique index finishes the job). No FOR UPDATE, no
 * multi-row lock, and therefore no lock-ordering deadlock between two runs
 * for the same user.
 *
 * THE UPDATE CAN ALSO LOSE TO THE UNIQUE INDEX, which the predicate does
 * not cover (fable review of ed55128): if this user ALREADY tracks this
 * job_url on some other row, writing it onto the candidate raises
 * unique_violation -- an UPDATE has no ON CONFLICT. That is handled with a
 * savepoint at the call site below, and resolves the same way the insert
 * path resolves a known URL: already tracked, return null, the imported row
 * stays URL-less as a visible duplicate. See the inline comment for how the
 * situation arises and why it must not surface as a failed posting.
 *
 * DEDUP IS THE INSERT ITSELF. `ON CONFLICT ... DO NOTHING` against the
 * UNIQUE applications_user_id_job_url_idx (made unique by the
 * make-applications-job-url-unique migration), not a findApplicationByJobUrl
 * check first: a check-then-insert lets two overlapping runs both see "not
 * there" and both insert. The conflict target names the index's columns
 * AND its partial predicate, which is how Postgres infers a partial unique
 * index. This is the "treat a unique violation as already exists" rule, in
 * the form that does not abort the transaction: a raised unique_violation
 * would poison the BEGIN block, ON CONFLICT simply returns zero rows.
 *
 * ONE TRANSACTION for all three rows, so an application never exists
 * without its backlog event. The dashboard shows an application with no
 * events as having no status at all, and a later run would not repair
 * that, because the URL is already taken. Any error rolls all of them back
 * and is rethrown.
 *
 * THE THIRD ROW IS THE POSTING SNAPSHOT (ticket 50c8135), in the SAME
 * transaction and for the same reason: "this application exists" and "this
 * application can be re-scored later" must not be able to disagree. A
 * best-effort insert after the COMMIT would create applications that look
 * normal and are permanently unscoreable -- exactly the invisible,
 * never-clearing pending bar 50c8135 exists to stop. The cost of that
 * choice, stated: a snapshot insert that fails takes the application with
 * it, and that posting is recorded as a failed posting by runJobSearch
 * instead of tracked. The only realistic failure was a NUL byte in the
 * source's text (Postgres text rejects one outright), which is why every
 * snapshot text field below goes through toJsonbSafeText -- the same
 * sanitizer this file already applies to source-derived strings, and the
 * `text` half of its contract, not just the jsonb half. Past that, a
 * failure here means the database is gone, which would have failed the
 * application insert too.
 */
export async function createApplicationFromSearch(
  input: CreateApplicationFromSearchInput,
): Promise<Application | null> {
  if (input.jobUrl.trim() === "") {
    throw new Error("createApplicationFromSearch requires a non-empty jobUrl");
  }
  const client = await getPool().connect();
  // See isConnectionFailure's doc comment (ticket 32b0e78): a client whose
  // query timed out must be destroyed, not returned to the idle set.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");

    // ---- ed55128: upgrade an imported application in place, if there is
    // exactly one this posting unambiguously belongs to. See this
    // function's doc comment for every part of why. ----
    //
    // THE typeof GUARD IS NOT DEAD CODE, however the declared types read.
    // company/role originate in third-party JSON and reach this function
    // with whatever an adapter actually produced -- src/search/run.ts
    // guards both with exactly this check before passing them on (and
    // nullableSnapshotText below accepts `unknown` for the same stated
    // reason), and a real adapter reporting a null company is in
    // test/search-run.test.ts. The dedup rule is defined over text: a
    // non-string company or role has no match key, so there is nothing to
    // compare it to. Skipping straight to the insert leaves such a value
    // behaving exactly as it did before this ticket -- Postgres decides,
    // and the failure is that posting's own, not the run's.
    if (typeof input.company === "string" && typeof input.role === "string") {
      const candidates = await client.query<ApplicationRow>(
        `SELECT ${APPLICATION_SELECT}
         FROM applications
         WHERE user_id = $1 AND job_url IS NULL AND origin = $2
         ORDER BY created_at ASC, id ASC`,
        [input.userId, "email" satisfies ApplicationOrigin],
      );
      // sameApplication, not a key comparison, because a candidate's role can
      // be NULL as of ticket a4a782c and an unknown role matches nothing.
      // THE CONSEQUENCE, WHICH IS THIS TICKET'S "a real role arrives later"
      // CASE: a search that finds a genuine title for an employer that
      // already has an unknown-role imported row does NOT upgrade that row.
      // It inserts its own, and the two sit side by side. That is right and
      // not merely safe -- nothing here knows the found posting is the job
      // the untitled email was about, the employer may well have several
      // openings (Affirm appears eleven times in Nicole's real export), and
      // upgrading would write this posting's URL and snapshot onto an
      // application it may not describe, silently and unrecoverably. A
      // visible second row is the recoverable error.
      const matches = candidates.rows.filter((row) =>
        sameApplication(input.company, input.role, row.company, row.role),
      );
      if (matches.length === 1) {
        // The predicate, not the read above, is what makes this safe
        // against an overlapping run: the loser of that race affects zero
        // rows and falls through to the ordinary insert below.
        //
        // THE SAVEPOINT IS FOR THE OTHER WAY THIS UPDATE CAN FAIL (fable
        // review of ed55128): this user may ALREADY track input.jobUrl on
        // a different row. The INSERT below absorbs that with ON CONFLICT
        // DO NOTHING; an UPDATE has no such clause, so writing the URL onto
        // the candidate raises 23505 against applications_user_id_job_url_idx
        // -- which inside this BEGIN block would poison the transaction and
        // reach runJobSearch as a failed posting (class 23, so
        // isPostingDataError files it as the posting's own fault) on EVERY
        // run from then on, for a posting that is in fact tracked. How it
        // arises: a searched row holds URL X under one title; the board or
        // the confirmation email later renders the same posting under
        // another; the importer, unable to match the searched row under the
        // new title, creates an imported row for it; the next run finds X
        // under the new title and picks that imported row as its candidate.
        // Rolling back to the savepoint lets the transaction continue to
        // the insert path, which gives the honest answer -- already
        // tracked, null -- and leaves the imported row URL-less as the
        // rule's deliberate, visible duplicate rather than a silent merge.
        await client.query("SAVEPOINT ed55128_upgrade");
        let claimedCount = 0;
        try {
          const claimed = await client.query(
            "UPDATE applications SET job_url = $1 WHERE id = $2 AND job_url IS NULL",
            [input.jobUrl, matches[0].id],
          );
          claimedCount = claimed.rowCount ?? 0;
        } catch (err) {
          if ((err as { code?: unknown }).code !== "23505") throw err;
          await client.query("ROLLBACK TO SAVEPOINT ed55128_upgrade");
        }
        if (claimedCount === 1) {
          await insertPostingSnapshot(client, matches[0].id, input.posting, {
            // Unlike the create path below, this application_id is NOT one
            // this transaction just made, so a snapshot could already
            // exist. This comment used to add "an application with a
            // posting but no URL is not a shape anything writes today" --
            // TICKET b42b56b MADE THAT FALSE and is the reason this
            // branch now matters in practice rather than in theory: PUT
            // /applications/:id/job-description
            // (saveApplicationJobDescriptionForUser, below) writes exactly
            // that shape, a hand-typed description on an email-imported
            // row that has no job_url, and the modal case for this branch
            // is now live search later finding the posting for one of
            // those. Absorbing the conflict keeps the URL upgrade, which
            // is the half that cannot be recovered any other way, instead
            // of failing the whole posting over a snapshot we would only
            // be re-stating.
            //
            // FIXED 2026-12-29, ticket 8232a6d (this comment used to record this as
            // a known gap: `ON CONFLICT DO NOTHING` left the structured
            // fields null forever even when the incoming posting carried
            // them). `onConflictMerge` now fills location, location_type,
            // pay_type, commitment and salary_range_* from the incoming
            // posting wherever the existing row has them null: numeric
            // bounds coalesce per column, while currency is taken from
            // whichever side the numbers came from, via a CASE on
            // `salary_range_min`. Never touches `description` or
            // `captured_at` -- see insertPostingSnapshot's own doc comment
            // for why both are excluded from the SET list rather than coalesced.
            onConflictMerge: true,
          });
          await client.query("COMMIT");
          // Not a NEW application: the user already had this one, and the
          // caller counts what it returns as newly created. Scoring for
          // the pair it just became eligible for is picked up by the
          // re-score sweep (src/search/missingScores.ts), which selects
          // precisely "has a posting, has no score row".
          return null;
        }
      }
    }

    const inserted = await client.query<ApplicationRow>(
      `INSERT INTO applications (user_id, company, role, job_url, origin)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, job_url) WHERE job_url IS NOT NULL DO NOTHING
       RETURNING ${APPLICATION_SELECT}`,
      [input.userId, input.company, input.role, input.jobUrl, "app" satisfies ApplicationOrigin],
    );
    if (inserted.rows.length === 0) {
      await client.query("ROLLBACK");
      return null;
    }
    const application = mapApplicationRow(inserted.rows[0]);
    const status: ApplicationStatus = "backlog";
    const source: StatusEventSource = "search";
    await client.query(
      `INSERT INTO status_events (application_id, status, source, raw_note)
       VALUES ($1, $2, $3, $4)`,
      [application.id, status, source, input.rawNote],
    );
    // Ticket 50c8135's posting snapshot -- see this function's doc comment
    // for why it is in this transaction. No ON CONFLICT clause on purpose:
    // the application_id is the one this transaction just inserted, so a
    // conflict here would mean a snapshot for an application that did not
    // exist a statement ago, which is a bug worth the raised error rather
    // than something to absorb. (The ed55128 upgrade path above passes
    // onConflictMerge for the opposite reason -- see there.)
    await insertPostingSnapshot(client, application.id, input.posting);
    await client.query("COMMIT");
    return application;
  } catch (err) {
    // Decided from the ORIGINAL error first; if it is already a connection
    // failure the ROLLBACK below is skipped (it cannot succeed on a dead
    // socket), and if ROLLBACK itself fails with one instead, THAT decides
    // the release -- see src/applications/delete.ts's deleteApplication for
    // the full reasoning (ticket 32b0e78) and isConnectionFailure's doc
    // comment for the rule. A failed ROLLBACK must not mask the original
    // error as the one THROWN, which is why it is still `err` below.
    if (isConnectionFailure(err)) {
      releaseError = err;
    } else {
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        if (isConnectionFailure(rollbackErr)) {
          releaseError = rollbackErr;
        }
      });
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

/**
 * Whether a ScoredJobFields holds a real, complete score. ScoredJobFields
 * documents "there is no partial-credit shape where, say, matchScore is set
 * but levelFit is null" (src/matching/scoring.ts) -- this is the runtime
 * check of that contract, at the one boundary where it stops being a
 * convention and starts being a NOT NULL column.
 */
function isCompleteScore(score: ScoredJobFields): boolean {
  return (
    score.matchScore !== null &&
    score.components !== null &&
    score.rationale !== null &&
    score.levelFit !== null &&
    score.levelFitNote !== null &&
    score.strengths !== null &&
    score.gaps !== null
  );
}

function isEmptyScore(score: ScoredJobFields): boolean {
  return (
    score.matchScore === null &&
    score.components === null &&
    score.rationale === null &&
    score.levelFit === null &&
    score.levelFitNote === null &&
    score.strengths === null &&
    score.gaps === null
  );
}

/**
 * Stores ONE (application, resume) pair's match-scoring result -- ticket
 * 2b94cb8, epic 2876bb5 child C. Called from src/search/run.ts's
 * dispatchScoring once a ScoreJobFn call resolves, never on the request
 * path that created the application, only from the detached scoring task
 * fired after it.
 *
 * `resumeId` IS NEW TO THIS FUNCTION, and is the whole point of the
 * ticket: a score is no longer a property of an application (six nullable
 * columns on `applications`, migration 1796800000006) but of the PAIR, so
 * the same job can carry one score per resume the user scores it against
 * and the dashboard can say which resume fits best. The caller passes the
 * resume its `scoreJob` was built from -- see JobSearchDeps.scoreJobResumeId
 * in src/search/run.ts.
 *
 * UPSERT, NOT APPEND: ON CONFLICT on the (application_id, resume_id)
 * primary key overwrites in place and refreshes scored_at. Re-scoring a
 * pair replaces that pair's score; it never accumulates a history (the
 * ticket's own "one score per pair, not an append-only log").
 *
 * AN ALL-NULL SCORE WRITES NOTHING, and that is deliberate. UNSCORED
 * (src/matching/scoring.ts) -- every field null -- is what today's
 * disabledScoreJob stub resolves with, and what a real scorer resolves
 * with when it gives up (e.g. the stored resume bytes are not a PDF). The
 * old columns' "write six nulls over six nulls" was already a no-op by its
 * own admission; with a child table, "not scored" is the ABSENCE of a row,
 * so the equivalent of that no-op is to insert nothing at all. Writing a
 * row of nulls instead would need every one of these columns to be
 * nullable and would give readers a second, redundant way to spell
 * "pending" (see the migration header).
 *
 * A PARTIALLY-null score THROWS, rather than being silently dropped or
 * silently half-written. Nothing produces one today (parseScoringResponse
 * validates all six, and the two "gave up" paths return all-null), but
 * ScoredJobFields's TYPE permits it, and the alternatives are both worse:
 * writing it is impossible (NOT NULL columns would raise a raw 23502 from
 * Postgres), and skipping it quietly would discard a real, paid-for
 * Anthropic result with no trace. dispatchScoring swallows this the same
 * way it swallows any other failure, leaving the pair unscored -- but the
 * error names the problem for whoever is reading a stack trace.
 *
 * strengths/gaps are passed as JSON strings and cast to jsonb, same reason
 * as saveResumeAnalysis's suggested_titles below: pg would serialize a JS
 * array parameter as a Postgres ARRAY literal, not valid jsonb. The old
 * jsonbOrNull helper and the "a jsonb `null` is not a SQL NULL" hazard it
 * existed for (adversarial review finding on bde55f3) are both gone with
 * the nullable columns: these two columns are NOT NULL, so there is no
 * null branch left to get wrong.
 *
 * A VANISHED application OR resume raises a foreign-key violation (23503),
 * not a silent no-op -- the old UPDATE simply matched zero rows if the
 * application had been deleted mid-scoring. Either way the score is lost
 * and dispatchScoring moves on; the difference is only that this one is
 * loud enough to see in a stack trace.
 */
export async function saveJobScore(
  applicationId: string,
  resumeId: string,
  score: ScoredJobFields,
): Promise<void> {
  if (isEmptyScore(score)) return;
  if (!isCompleteScore(score)) {
    throw new Error(
      "saveJobScore: a ScoredJobFields must be either entirely null (UNSCORED, which stores nothing) or entirely populated; refusing to store a partial score",
    );
  }
  await getPool().query(
    `INSERT INTO application_resume_scores
       (application_id, resume_id, match_score, component_scores, rationale, level_fit, level_fit_note, strengths, gaps)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9::jsonb)
     ON CONFLICT (application_id, resume_id) DO UPDATE
       SET match_score = EXCLUDED.match_score,
           component_scores = EXCLUDED.component_scores,
           rationale = EXCLUDED.rationale,
           level_fit = EXCLUDED.level_fit,
           level_fit_note = EXCLUDED.level_fit_note,
           strengths = EXCLUDED.strengths,
           gaps = EXCLUDED.gaps,
           scored_at = now()`,
    [
      applicationId,
      resumeId,
      score.matchScore,
      // Same JSON.stringify-and-cast treatment as strengths/gaps below,
      // for the same reason: pg would send a plain JS object as a record
      // literal, not as jsonb.
      JSON.stringify(score.components),
      score.rationale,
      score.levelFit,
      score.levelFitNote,
      JSON.stringify(score.strengths),
      JSON.stringify(score.gaps),
    ],
  );
}

/**
 * "BEST SCORE ACROSS THE USER'S CHECKED RESUMES", as SQL -- epic 2876bb5
 * decision 3, the dashboard's sort key: a job ranks by its strongest
 * resume match, which is also what surfaces which resume fits best.
 *
 * A correlated subquery, not a JOIN, so it can drop straight into an ORDER
 * BY without changing the row set or forcing every column in
 * APPLICATION_SELECT to be table-qualified.
 *
 * `max()` over zero rows is NULL, which is exactly the "pending/unscored"
 * signal -- and `DESC NULLS LAST` at the use site is what makes pending
 * sink BELOW every real score INCLUDING 0. Postgres's default for DESC is
 * NULLS FIRST, so omitting `NULLS LAST` would float every unscored
 * application to the top: the null-vs-zero distinction ticket 12f2508
 * established (matchScore's valid range includes 0, so a falsy check
 * would wrongly conflate a real 0 with "not scored") expressed in SQL
 * rather than in a comparator.
 *
 * SCOPED TO CHECKED RESUMES ONLY (`r.selected_for_scoring`), per decision
 * 3's wording, and to resumes belonging to THIS application's own owner
 * (`r.user_id = applications.user_id`). The second condition is belt and
 * braces -- a score row can only be created for a pair the scoring path
 * built from one user's own resume -- but it means no conceivable bad row
 * in application_resume_scores could make one user's resume influence
 * another user's ordering.
 *
 * THIS IS THE FIRST READ OF `selected_for_scoring` ANYWHERE IN THE APP
 * (63b9edb added the column and its write path; its reviewer grepped and
 * found no readers). Which makes epic decision 9 / ticket 2d37e3f (a
 * user's first resume is auto-selected at link time) load-bearing from
 * here on: with nothing checked, this subquery is NULL for every row and
 * the dashboard has no scores to show.
 */
const BEST_CHECKED_MATCH_SCORE_SQL = `(
  SELECT max(s.match_score)
  FROM application_resume_scores s
  JOIN resumes r ON r.id = s.resume_id
  WHERE s.application_id = applications.id
    AND r.user_id = applications.user_id
    AND r.selected_for_scoring
)`;

/**
 * Every CHECKED resume's score for each of `applicationIds`, keyed by
 * application id -- the dashboard's per-resume score payload (ticket
 * 2b94cb8; child F renders it as one bar per resume, epic decision 8).
 *
 * ONE QUERY FOR THE WHOLE PAGE, not one per application: GET /applications
 * already pays one getApplicationStatusHistory per row, and this ticket
 * declined to add a second N+1 next to it.
 *
 * A LEFT JOIN FROM THE CHECKED RESUMES, not from the score rows. The
 * result therefore has one entry per (application, checked resume) pair
 * whether or not it has ever been scored -- a checked-but-unscored resume
 * comes back with every score field null (see ApplicationResumeScore's
 * contract) so the UI can draw a pending bar for it. Driving the query the
 * other way (from existing scores) would make "checked but not yet scored"
 * indistinguishable from "not checked", and the caller would need a second
 * round trip to GET /resumes to tell them apart -- which the ticket's
 * acceptance criteria rule out.
 *
 * SCORES FOR UNCHECKED RESUMES ARE NOT RETURNED AT ALL, and are not
 * deleted either: unchecking a resume hides its scores, re-checking it
 * brings them straight back (`WHERE r.selected_for_scoring`). That follows
 * decision 3's "across checked resumes" and decision 8's "one bar per
 * checked resume" -- the wire shape is exactly the checked set, so the UI
 * never has to filter.
 *
 * USER-SCOPED IN THE SQL (`a.user_id = $1`, plus `r.user_id = a.user_id`),
 * not filtered afterwards -- the same posture as listApplicationsForUser.
 * An application id belonging to someone else simply yields no entries
 * rather than leaking that user's resume names.
 *
 * ORDER within each application: the user's own resume order, newest
 * upload first (`r.created_at DESC, r.id DESC`), matching
 * listResumesForUser -- NOT score order. A resume's bar must not jump
 * around from card to card, which is the same reasoning behind epic
 * decision 12's "one bar colour, identity carried by the label".
 */
export async function listResumeScoresForApplications(
  userId: string,
  applicationIds: readonly string[],
): Promise<Map<string, ApplicationResumeScore[]>> {
  const byApplication = new Map<string, ApplicationResumeScore[]>();
  if (applicationIds.length === 0) return byApplication;

  const result = await getPool().query<JoinedScoreRow>(
    `SELECT a.id AS application_id, r.id AS resume_id, r.name AS resume_name,
            ${scoreValueColumns("s")}
     FROM applications a
     JOIN resumes r ON r.user_id = a.user_id AND r.selected_for_scoring
     LEFT JOIN application_resume_scores s
       ON s.application_id = a.id AND s.resume_id = r.id
     WHERE a.user_id = $1 AND a.id = ANY($2::uuid[])
     ORDER BY a.id, r.created_at DESC, r.id DESC`,
    [userId, [...applicationIds]],
  );

  for (const row of result.rows) {
    const scores = byApplication.get(row.application_id);
    if (scores === undefined) {
      byApplication.set(row.application_id, [mapJoinedScoreRow(row)]);
    } else {
      scores.push(mapJoinedScoreRow(row));
    }
  }
  return byApplication;
}

/**
 * Finds existing NO-JOB-URL applications for this user matching
 * (company, role) case- and whitespace-insensitively -- the only
 * fallback match the tracker-import script uses for an entry with no
 * URL of its own, whether that entry is matching normally or checking
 * whether it's really an entry that used to be NO_URL and just gained a
 * real link (ticket 36e2c49's review fix #3). Returns every match
 * rather than just the first: the caller treats more than one as
 * ambiguous and skips the entry (see tracker-export-README.md's
 * Zillow-collision warning) instead of guessing which one an incoming
 * entry actually refers to.
 *
 * Deliberately restricted to `job_url IS NULL` rather than matching ANY
 * application on (company, role) -- a URL-less entry matching an
 * application that already has a (different) URL used to be exactly how
 * two distinct jobs with the same company+role (one posted with a link,
 * one tracked as a referral/"heard from" note without one -- the shape
 * tracker-export-README.md's Zillow warning describes) could get
 * silently merged into one row (ticket 36e2c49's second review round).
 * Holding this as a DB-level invariant -- a URL-less entry can only ever
 * match a URL-less existing row -- is defense in depth alongside the
 * import script's own within-batch collision scan; it does not by
 * itself prevent two URL-less entries in the SAME incoming batch from
 * colliding with each other, since neither exists in the database yet
 * when both are being matched.
 *
 * AN UNKNOWN-ROLE ROW IS NEVER MATCHED HERE, and that is already correct
 * without a change (ticket a4a782c, verified rather than assumed): `role` is
 * nullable now, and `lower(btrim(NULL)) = lower(btrim($3))` evaluates to NULL
 * rather than true, so a tracker entry carrying a real title cannot absorb an
 * application whose title is unknown. That is the same direction
 * sameApplication errs in -- a near-match is a miss -- so do NOT "fix" this
 * with COALESCE or an IS NOT DISTINCT FROM: either would let one tracker
 * entry claim an untitled row it may have nothing to do with. The
 * accompanying assertion is in test/application-dedup.test.ts.
 */
export async function findApplicationsWithoutJobUrlByCompanyAndRole(
  userId: string,
  company: string,
  role: string,
): Promise<Application[]> {
  const result = await getPool().query<ApplicationRow>(
    `SELECT ${APPLICATION_SELECT}
     FROM applications
     WHERE user_id = $1
       AND job_url IS NULL
       AND lower(btrim(company)) = lower(btrim($2))
       AND lower(btrim(role)) = lower(btrim($3))`,
    [userId, company, role],
  );
  return result.rows.map(mapApplicationRow);
}

/**
 * Sets an application's job_url -- used by the tracker-import script to
 * backfill a URL onto a previously NO_URL application once the tracker
 * export gives it one (ticket 36e2c49's review fix #3), rather than
 * creating a duplicate application for the same job.
 */
export async function updateApplicationJobUrl(
  applicationId: string,
  jobUrl: string,
): Promise<void> {
  await getPool().query("UPDATE applications SET job_url = $1 WHERE id = $2", [
    jobUrl,
    applicationId,
  ]);
}

/**
 * Overwrites an application's notes column outright. Exists as a thin,
 * named primitive for the rare case that really does call for a full
 * replace; the tracker-import script itself now goes through
 * mergeTrackerNotes (scripts/import-tracker.ts) before calling this, so a
 * status-change import never destroys notes someone wrote by hand or a
 * richer note an earlier sync left behind (ticket 36e2c49's review fix
 * #2 -- a plain overwrite here used to erase exactly that).
 */
export async function updateApplicationNotes(
  applicationId: string,
  notes: string | null,
): Promise<void> {
  await getPool().query("UPDATE applications SET notes = $1 WHERE id = $2", [notes, applicationId]);
}

/**
 * The status of an application's most recently detected status event, or
 * null if it has none yet. Thin wrapper over getApplicationStatusHistory
 * (same ordering) rather than its own query, so "what counts as most
 * recent" can never drift between the two call sites.
 */
export async function getCurrentApplicationStatus(
  applicationId: string,
): Promise<ApplicationStatus | null> {
  const history = await getApplicationStatusHistory(applicationId);
  return history.length > 0 ? history[history.length - 1].status : null;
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

/** Statuses a 'not_interested' status_events row is allowed to be added from. See markApplicationNotInterested. */
const DISMISSIBLE_STATUSES: readonly ApplicationStatus[] = ["backlog", "needs_action"];

export type MarkApplicationNotInterestedResult =
  | { ok: true; event: StatusEvent }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "ineligible_status"; currentStatus: ApplicationStatus | null };

/**
 * Marks one of `userId`'s own applications 'not_interested', with source
 * 'manual' -- ticket f1c6cc0, and this app's FIRST USER-TRIGGERED (not
 * email-inferred, not search-inferred) status change: the button click
 * itself, not the source value, is what's new here. source='manual'
 * is NOT a reliable "the user did this" signal in general -- every one of
 * the 140 real status_events rows that predate this ticket also carries
 * source='manual', because the historical tracker import (ticket 36e2c49)
 * wrote them that way; it predates this app having any user-triggered
 * action at all, and is indistinguishable from one by source alone. The
 * actual distinguishing mechanism, good for THIS status value specifically
 * (not a general fix for source='manual'): the import never wrote
 * 'not_interested' -- that status didn't exist until this migration -- so
 * a status_events row with status = 'not_interested' can only have been
 * written by this function. Telling "user dismissed it" apart from
 * "imported" for any OTHER status would need something more than source
 * alone (e.g. a dedicated source value, or a column recording which code
 * path wrote the row) -- out of scope here, and not something this ticket
 * needed to add. Restricted to applications CURRENTLY in 'backlog' or
 * 'needs_action' (pre-apply stages): anything else (already applied,
 * rejected, closed, already dismissed, ...) is reported back as
 * `ineligible_status` rather than written. Withdrawing an application
 * you've ALREADY applied to is a distinct, harder question this function
 * does not attempt -- see the ApplicationStatus doc comment in
 * packages/shared.
 *
 * Scoped to `userId` the same way findApplicationByJobUrl is: a
 * nonexistent id and another user's id both answer `not_found`, never
 * distinguishing the two -- this must never leak whether some OTHER
 * user's application id exists.
 *
 * Runs as one transaction with `SELECT ... FOR UPDATE` on the applications
 * row, so two concurrent requests against the SAME application can't both
 * read "eligible" and both insert a status_events row: the second blocks
 * on the row lock until the first's transaction commits (or rolls back),
 * then re-reads status under its own snapshot and is correctly rejected
 * once the first has already moved it to 'not_interested'. (Postgres's
 * MVCC means a plain, lock-free check-then-insert here could otherwise let
 * both requests see the same pre-change status and both write a row.)
 *
 * The new row's detected_at is GREATEST(now(), the current latest event's
 * detected_at), not a bare now(): getApplicationStatusHistory and
 * getCurrentApplicationStatus both order by detected_at (then id) to find
 * "the latest" status. If the existing latest event happens to carry a
 * future detected_at (an email-derived event detected ahead of real time,
 * or hand-entered test/import data), stamping this new row with a plain
 * now() would insert it BEFORE that future row in sort order -- it would
 * still read back 200 here, but the application's reported status would
 * silently revert to the pre-dismiss one, either immediately (another
 * read, same snapshot) or the moment real time catches up to that future
 * timestamp. GREATEST() guarantees this row always sorts as the newest
 * regardless of what the prior latest event's timestamp was -- but only
 * because the comparison is computed entirely inside the INSERT statement
 * below, via a correlated subquery against status_events, so Postgres
 * compares its own full (microsecond) precision timestamp values
 * directly. Earlier this was computed by passing historyResult's
 * detected_at (already read back into a JS `Date`, which is
 * millisecond-precision) into the INSERT as a parameter -- that
 * round-trip truncated any sub-millisecond digits Postgres actually
 * stored, so a stored timestamp like ...30.413828 came back as
 * ...30.413000, and GREATEST() could then compare as LESS than the real
 * stored value, letting the new row sort BEFORE it after all. Computing
 * the subquery in SQL avoids the round-trip entirely. This is safe under
 * the same FOR UPDATE lock discussed above: nothing can insert a newer
 * status_events row for this application between the SELECT above and
 * this INSERT, so the subquery's max(detected_at) is the same row
 * historyResult already read.
 *
 * FORWARD POINTER for whoever designs the email-monitoring epic later
 * (it doesn't exist yet, so there is nothing to wire up today): this does
 * not, and currently cannot, stop an email-inferred status_events row from
 * landing on a dismissed application afterward. Whether 'not_interested'
 * should suppress further email-derived events -- and whether a later one
 * should be allowed to override it -- is a question for that epic, not
 * this one.
 */
export async function markApplicationNotInterested(
  userId: string,
  applicationId: string,
): Promise<MarkApplicationNotInterestedResult> {
  const client = await getPool().connect();
  // See isConnectionFailure's doc comment (ticket 32b0e78): a client whose
  // query timed out must be destroyed, not returned to the idle set.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");

    const appResult = await client.query<{ id: string }>(
      "SELECT id FROM applications WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [applicationId, userId],
    );
    if (appResult.rows.length === 0) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "not_found" };
    }

    const historyResult = await client.query<StatusEventRow>(
      `SELECT id, application_id, status, detected_at, source, raw_note
       FROM status_events
       WHERE application_id = $1
       ORDER BY detected_at DESC, id DESC
       LIMIT 1`,
      [applicationId],
    );
    const currentStatus: ApplicationStatus | null =
      historyResult.rows.length > 0 ? (historyResult.rows[0].status as ApplicationStatus) : null;

    if (currentStatus === null || !DISMISSIBLE_STATUSES.includes(currentStatus)) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "ineligible_status", currentStatus };
    }

    const inserted = await client.query<StatusEventRow>(
      `INSERT INTO status_events (application_id, status, source, detected_at)
       VALUES (
         $1,
         'not_interested',
         'manual',
         GREATEST(
           now(),
           (SELECT max(detected_at) FROM status_events WHERE application_id = $1)
         )
       )
       RETURNING id, application_id, status, detected_at, source, raw_note`,
      [applicationId],
    );
    await client.query("COMMIT");
    return { ok: true, event: mapStatusEventRow(inserted.rows[0]) };
  } catch (err) {
    // See src/applications/delete.ts's deleteApplication for the full
    // reasoning (ticket 32b0e78) and isConnectionFailure's doc comment for
    // the rule: decide from the ORIGINAL error first; skip ROLLBACK when it
    // is already a connection failure, otherwise let a ROLLBACK that fails
    // with ONE decide instead. A failed ROLLBACK must not mask the original
    // error as the one THROWN, which is why it is still `err` below.
    if (isConnectionFailure(err)) {
      releaseError = err;
    } else {
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        if (isConnectionFailure(rollbackErr)) {
          releaseError = rollbackErr;
        }
      });
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

interface PostingClickRow {
  id: string;
  application_id: string;
  posting_url: string;
  surface: string;
  clicked_at: Date;
}

function mapPostingClickRow(row: PostingClickRow): PostingClick {
  return {
    id: row.id,
    applicationId: row.application_id,
    postingUrl: row.posting_url,
    // The DB's CHECK constraint (see the migration) only rules out blank
    // strings, not an unrecognized surface -- the closed set lives in
    // TypeScript, exactly as the migration's header explains for why there
    // is no DB-level value-list CHECK. This cast tells TS what the API
    // route's own validation already guarantees about every row this
    // process has ever written; it is not itself the enforcement.
    surface: row.surface as PostingClickSurface,
    clickedAt: row.clicked_at,
  };
}

export type RecordPostingClickResult =
  | { ok: true; click: PostingClick }
  | { ok: false; reason: "not_found" }
  // Ticket 579a412: the application exists and is this user's, but it has
  // no `job_url` to capture a `posting_url` from -- and since
  // 1799100000000_posting-click-retention.ts, `posting_url` is mandatory,
  // so there is nothing self-describing this click could ever be. Distinct
  // from `not_found` so the route can answer something other than 404 --
  // the application IS there, there is just nothing to record a click
  // against.
  | { ok: false; reason: "no_posting_url" };

/**
 * Records one click on `applicationId`'s posting link, as `userId` --
 * ticket 2533436, Part 1. Append-only: this is the ONLY function in this
 * module that writes to application_posting_clicks, and there is no
 * update or delete counterpart.
 *
 * Scoped to `userId` the same way markApplicationNotInterested is: a
 * nonexistent application id and one that belongs to another user both
 * answer `not_found`, identically -- this must never leak whether some
 * OTHER user's application id exists. `posting_url` is captured from the
 * application's OWN `job_url` column in the same statement (a correlated
 * read, not a value the caller supplies) -- see the migration's header for
 * why a click's record of what was clicked should not depend on a later
 * edit to the application's URL, and PostingClickResponse's caller
 * (src/applications/routes.ts) never has to trust a client-supplied URL at
 * all.
 *
 * ONE INSERT, not a transaction with an explicit row lock: unlike
 * markApplicationNotInterested, there is no read-modify-write here to
 * protect against a concurrent second write -- two concurrent clicks on
 * the same application are two genuine, independent events, and both
 * should record.
 *
 * THE OWNERSHIP CHECK AND THE INSERT ARE NOT FULLY ATOMIC, though, and an
 * earlier version of this comment claimed otherwise -- corrected after the
 * adversarial review of ticket 2533436 probed it directly (held an
 * uncommitted DELETE of the application, fired this INSERT, committed the
 * DELETE): the SELECT's WHERE clause does stop a row that is ALREADY gone
 * from matching, but it cannot stop a DELETE that commits in the window
 * between this statement reading the row and the same statement's foreign
 * key check validating it, and that window is real even though the SELECT
 * and the INSERT are one SQL statement -- it raises 23503 on
 * application_posting_clicks_application_id_fkey. Nothing is ever
 * inserted on that path (confirmed by the review: zero rows), so the
 * SECURITY property this function exists for still holds without
 * exception; what does not hold is "there is no window", and the caller
 * (src/applications/routes.ts) is the one that turns that 23503 into the
 * same 404 `application_not_found` the ordinary not_found case returns,
 * logging `err.code`/`err.constraint` on the way -- see that route's own
 * comment for why the race is handled there rather than here (it needs
 * the request-scoped logger, which nothing in this module has).
 *
 * NO JOB_URL AT ALL (ticket 579a412): the WHERE clause's
 * `a.job_url IS NOT NULL` keeps the INSERT itself from ever being attempted
 * against a row `posting_url` (now NOT NULL, since
 * 1799100000000_posting-click-retention.ts) could not accept -- there is no
 * fallback identifier to substitute, so the click is simply not recordable.
 * This answers the ticket's own question ("what happens when an application
 * has no job_url at all") with "not recordable", not "record it anyway with
 * some other identifier": `application_id` alone used to be enough before
 * this ticket, but it is exactly what stops identifying the click the
 * moment the application it belongs to is deleted, which is the whole
 * problem this ticket exists to fix. A second query disambiguates the zero-
 * rows case from plain not_found, so the route can answer something other
 * than a 404 for an application that really does exist.
 */
export async function recordPostingClick(
  userId: string,
  applicationId: string,
  surface: PostingClickSurface,
): Promise<RecordPostingClickResult> {
  const result = await getPool().query<PostingClickRow>(
    `INSERT INTO application_posting_clicks (user_id, application_id, posting_url, surface)
     SELECT a.user_id, a.id, a.job_url, $3
     FROM applications a
     WHERE a.id = $2 AND a.user_id = $1 AND a.job_url IS NOT NULL
     RETURNING id, application_id, posting_url, surface, clicked_at`,
    [userId, applicationId, surface],
  );
  if (result.rows.length > 0) {
    return { ok: true, click: mapPostingClickRow(result.rows[0]) };
  }
  const exists = await getPool().query<{ one: number }>(
    "SELECT 1 AS one FROM applications WHERE id = $1 AND user_id = $2",
    [applicationId, userId],
  );
  if (exists.rows.length === 0) {
    return { ok: false, reason: "not_found" };
  }
  return { ok: false, reason: "no_posting_url" };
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

/**
 * How listApplicationsForUser orders a page (ticket 2b94cb8).
 *
 *  - "recent": newest-created first. The behaviour before this ticket, and
 *    still the default, so no existing caller changes meaning.
 *  - "best_match": epic 2876bb5 decision 3 -- best score across the user's
 *    CHECKED resumes first, pending/unscored last. See
 *    BEST_CHECKED_MATCH_SCORE_SQL for the expression and for why
 *    `NULLS LAST` (not a falsy check) is what keeps a real score of 0
 *    above "not scored".
 */
export type ApplicationSortOrder = "recent" | "best_match";

export const APPLICATION_SORT_ORDERS: readonly ApplicationSortOrder[] = ["recent", "best_match"];

export interface ListApplicationsForUserOptions {
  limit: number;
  offset: number;
  /** Defaults to "recent" -- the ordering this function had before ticket 2b94cb8. */
  sort?: ApplicationSortOrder;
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
 *
 * `options.sort` (ticket 2b94cb8) adds "best_match" -- epic 2876bb5
 * decision 3's "best score across checked resumes" -- IN SQL, which is the
 * point: the dashboard's existing best-match sort (ticket 12f2508) runs in
 * the browser over whatever page it happens to be holding, so it cannot
 * order rows it has not fetched. `created_at DESC, id DESC` stays the
 * tiebreaker underneath it, so applications with equal (or no) scores keep
 * a stable total order rather than drifting between pages as the plan
 * varies -- and SORTING IS THE ONLY DIFFERENCE between the two modes: the
 * row set and the count are identical.
 */
export async function listApplicationsForUser(
  userId: string,
  options: ListApplicationsForUserOptions,
): Promise<ApplicationsPage> {
  const orderBy =
    (options.sort ?? "recent") === "best_match"
      ? `${BEST_CHECKED_MATCH_SCORE_SQL} DESC NULLS LAST, created_at DESC, id DESC`
      : "created_at DESC, id DESC";
  const [rowsResult, countResult] = await Promise.all([
    getPool().query<ApplicationRow>(
      `SELECT ${APPLICATION_SELECT}
       FROM applications
       WHERE user_id = $1
       ORDER BY ${orderBy}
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

/**
 * Which of `applicationIds` (scoped to `userId`) have a saved
 * `application_postings` snapshot -- ticket 6b20ce5's batched read for GET
 * /applications's `hasPosting` capability field, ONE query for the whole
 * page rather than a per-row EXISTS.
 *
 * THIS IS THE CAPABILITY CHECK ITSELF (see ApplicationOrigin's doc comment
 * in ./types.js and ApplicationResponse.hasPosting in packages/shared):
 * membership in the returned set is defined by the presence of an
 * application_postings row, nothing else. It deliberately does not read
 * `origin` -- an application this function reports as having no posting
 * may be origin 'app' (hand-typed) or 'email' (imported and never
 * upgraded); both are equally unscoreable, and this function does not
 * care which.
 *
 * USER-SCOPED IN THE SQL (`a.user_id = $1`, via the JOIN, same as
 * listApplicationsForUser/listResumeScoresForApplications above), not
 * filtered afterwards -- an id belonging to a different user simply
 * cannot appear in the result.
 *
 * Returns an empty Set for an empty `applicationIds` without querying --
 * same short-circuit listResumeScoresForApplications uses, and for the
 * same reason: `= ANY($2::uuid[])` against an empty array is well-defined
 * (matches nothing) but not worth a round trip for a page with no rows.
 */
export async function findApplicationIdsWithPostings(
  userId: string,
  applicationIds: readonly string[],
): Promise<Set<string>> {
  if (applicationIds.length === 0) return new Set();

  const result = await getPool().query<{ application_id: string }>(
    `SELECT p.application_id
     FROM application_postings p
     JOIN applications a ON a.id = p.application_id
     WHERE a.user_id = $1 AND p.application_id = ANY($2::uuid[])`,
    [userId, [...applicationIds]],
  );
  return new Set(result.rows.map((row) => row.application_id));
}

export interface UpsertSearchPreferencesInput {
  userId: string;
  titleInclude: string[];
  nearLocations: string[];
  remoteOk: boolean;
  expandNearbyCities: boolean;
  dataSources: string[];
  /** See SearchPreferences.minAnnualSalaryUsd's comment in ./types.ts. */
  minAnnualSalaryUsd: number | null;
}

/**
 * Saves (or replaces) a user's search preferences -- a single
 * current-state row per user, not history. `ON CONFLICT (user_id)` works
 * here (rather than a SELECT-then-INSERT-or-UPDATE) for the same
 * concurrent-request reason findOrCreateUserByEmail above uses an upsert:
 * one statement, Postgres resolves the race, every caller gets a
 * consistent row back. Every column is overwritten unconditionally
 * (unlike upsertGoogleOAuthToken's COALESCEd refresh_token) -- this route
 * always sends the complete desired state (see
 * src/preferences/routes.ts), so there is nothing here that should ever
 * survive from the previous row instead of what was just submitted,
 * including a deliberate "clear this back to empty" save.
 *
 * ----------------------------------------------------------------------
 * EVERY SAVE ALSO RECORDS WHICH TITLES THE USER REMOVED (ticket 43b1ee8)
 * ----------------------------------------------------------------------
 *
 * Saving search preferences IS the moment a title dismissal happens, so
 * the two writes are one operation here rather than something the route
 * is trusted to remember afterwards. All three statements run in ONE
 * TRANSACTION: a save that stored the user's titles but failed to record
 * what she removed would quietly re-offer a title she deleted, which is
 * the exact bug ticket 43b1ee8 exists to close.
 *
 * The two extra statements maintain seen_job_titles' invariant (see
 * 1797500000000_create-seen-job-titles.ts for why the table exists, and
 * why it is keyed on jobTitleKey(title) rather than on the title text):
 *
 *  1. Every title in this save is present and NOT dismissed. This is what
 *     makes re-adding a dismissed title by typing it herself work -- she
 *     changed her mind, and this table must never contradict her saved
 *     row. If she removes it again later, statement 2 dismisses it again.
 *
 *  2. Every OTHER title this user has seen -- offered to her by GET
 *     /preferences/suggested-titles, or saved by her in an earlier save --
 *     is dismissed.
 *
 * THEIR ORDER DOES NOT MATTER, and nothing here should be read as relying
 * on it: statement 1 acts on exactly the keys being saved and statement 2
 * on exactly the keys that are not (`title_key <> ALL`), so the two row
 * sets are DISJOINT. Swapping them changes nothing -- verified as a
 * mutation in the fable review, which the test suite correctly does not
 * fail. "Her latest decision wins" comes from those disjoint predicates,
 * not from the sequence.
 *
 * NEITHER STATEMENT NEEDS THE PREVIOUSLY SAVED ROW. The obvious shape for
 * "what did she remove?" is a diff against the previous title_include,
 * but it is blind on the FIRST save, where there is no previous row and a
 * user deleting suggested chips she does not want is the single likeliest
 * thing to be happening. Both cases are covered by the two statements
 * above, because every earlier save already left its own titles here as
 * rows, and so did every suggestion the user was served.
 *
 * WHAT MAKES TWO CONCURRENT SAVES SAFE is not that, though -- it is
 * statement 0, the search_preferences upsert itself. `INSERT ... ON
 * CONFLICT (user_id)` takes that user's search_preferences row lock before
 * this transaction touches seen_job_titles at all, so two saves for one
 * user serialise there and the second one's statements run against the
 * first one's committed result. That is structural, not luck: the fable
 * review ran 20 concurrent rounds with 0 invariant violations.
 *
 * A CONCURRENT SUGGESTIONS GET IS THE ONE THING THE INVARIANT DOES NOT
 * SURVIVE, and it is better said than discovered. recordSeenJobTitles
 * (that route's serve-time write) is its own transaction and takes no lock
 * this one holds, so across the fable review's 20 rounds of a save racing
 * a serve:
 * 17 times its insert landed before statement 2 and those just-served
 * titles were dismissed by a save made while they were still in flight;
 * 3 times it landed after and they stayed non-dismissed while the saved
 * row said something else. Neither outcome can produce a title that is
 * saved AND dismissed at once, and the second self-corrects on the next
 * save; the first is the serve-time residual this ticket already
 * documents, reached through a race instead of through a keystroke.
 *
 * `title_key <> ALL($2)` in statement 2 is deliberately correct for an
 * EMPTY titleInclude: `x <> ALL('{}')` is true, so a save that clears
 * every chip dismisses everything this user has seen -- "cleared stays
 * cleared" (ticket f1e686b), now recorded per title instead of inferred
 * from the mere existence of a row, and strictly LESS suppressive than
 * what it replaces, which silenced suggestions forever including titles
 * that arrived later.
 *
 * Titles are deduped BY KEY before statement 1, by titlesByKey below:
 * `ON CONFLICT ... DO UPDATE` raises "cannot affect row a second time" if
 * one statement's input names the same row twice, and parseStringList
 * (src/preferences/routes.ts) dedupes titleInclude only EXACTLY -- so a
 * user who saves both "Software Engineer" and "software engineer" really
 * can hand this function two titles with one key. Not insurance: a live
 * 500 without it.
 */
export async function upsertSearchPreferences(
  input: UpsertSearchPreferencesInput,
): Promise<SearchPreferences> {
  const { keys, titles } = titlesByKey(input.titleInclude);
  const client = await getPool().connect();
  // See isConnectionFailure's doc comment (ticket 32b0e78): a client whose
  // query timed out must be destroyed, not returned to the idle set.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await client.query<SearchPreferencesRow>(
      `INSERT INTO search_preferences (user_id, title_include, near_locations, remote_ok, expand_nearby_cities, data_sources, min_annual_salary_usd)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id) DO UPDATE SET
       title_include = EXCLUDED.title_include,
       near_locations = EXCLUDED.near_locations,
       remote_ok = EXCLUDED.remote_ok,
       expand_nearby_cities = EXCLUDED.expand_nearby_cities,
       data_sources = EXCLUDED.data_sources,
       min_annual_salary_usd = EXCLUDED.min_annual_salary_usd,
       updated_at = now()
     RETURNING user_id, title_include, near_locations, remote_ok, expand_nearby_cities, data_sources, min_annual_salary_usd, created_at, updated_at`,
      [
        input.userId,
        input.titleInclude,
        input.nearLocations,
        input.remoteOk,
        input.expandNearbyCities,
        input.dataSources,
        input.minAnnualSalaryUsd,
      ],
    );

    // 1. What she kept: seen, and not dismissed. The WHERE on the
    //    conflict path keeps this from rewriting rows that are already
    //    un-dismissed, which is the common case (nothing changed) -- and
    //    it is also why an existing row's `title` stays the first
    //    spelling this user met rather than being churned to her latest
    //    one. Nothing reads that column to make a decision.
    await client.query(
      `INSERT INTO seen_job_titles (user_id, title_key, title)
       SELECT $1, pair.title_key, pair.title
         FROM unnest($2::text[], $3::text[]) AS pair(title_key, title)
       ON CONFLICT (user_id, title_key) DO UPDATE SET dismissed_at = NULL
       WHERE seen_job_titles.dismissed_at IS NOT NULL`,
      [input.userId, keys, titles],
    );
    // 2. Everything else she has ever seen: dismissed. Already-dismissed
    //    rows keep their original dismissed_at rather than being bumped
    //    on every later save -- the timestamp means "when she removed
    //    it", and she removed it once.
    await client.query(
      `UPDATE seen_job_titles
          SET dismissed_at = now()
        WHERE user_id = $1
          AND dismissed_at IS NULL
          AND title_key <> ALL($2::text[])`,
      [input.userId, keys],
    );

    await client.query("COMMIT");
    return mapSearchPreferencesRow(result.rows[0]);
  } catch (err) {
    // See src/applications/delete.ts's deleteApplication for the full
    // reasoning (ticket 32b0e78) and isConnectionFailure's doc comment for
    // the rule: decide from the ORIGINAL error first; skip ROLLBACK when it
    // is already a connection failure, otherwise let a ROLLBACK that fails
    // with one decide instead. Same posture as linkPendingResumeToUser
    // below either way: a failed ROLLBACK must not mask the original error
    // as the one THROWN.
    if (isConnectionFailure(err)) {
      releaseError = err;
    } else {
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        if (isConnectionFailure(rollbackErr)) {
          releaseError = rollbackErr;
        }
      });
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

/**
 * Pairs each title with its jobTitleKey, dropping any title whose key a
 * previous one already claimed -- so the two parallel arrays the
 * seen_job_titles statements unnest always name each row at most once (see
 * upsertSearchPreferences' comment for the 500 that prevents), and the
 * `title` stored for a key is the FIRST spelling in the input.
 */
function titlesByKey(input: string[]): { keys: string[]; titles: string[] } {
  const keys: string[] = [];
  const titles: string[] = [];
  const claimed = new Set<string>();
  for (const title of input) {
    const key = jobTitleKey(title);
    if (claimed.has(key)) continue;
    claimed.add(key);
    keys.push(key);
    titles.push(title);
  }
  return { keys, titles };
}

/**
 * The KEYS (jobTitleKey, src/validation/jobTitleKey.ts) of the titles this
 * user has REMOVED and must never be auto-offered again -- ticket 43b1ee8,
 * the read half of seen_job_titles (see
 * 1797500000000_create-seen-job-titles.ts for the table's full reasoning).
 * A Set because its one caller (GET /preferences/suggested-titles) only
 * ever asks "is this one dismissed?", once per candidate title.
 *
 * KEYS, NOT TITLES, and the caller must key its candidates the same way:
 * that is what makes dismissing "Software Engineer" also suppress
 * "software engineer", "Software Engineer." and "Café Manager" versus
 * "Cafe Manager" -- every one of which the fable review resurrected
 * against an exact-text version of this table, the case-only variant
 * straight out of the real analysis pipeline.
 *
 * ORDER IS NOT SPECIFIED and no caller may depend on one: this answers a
 * membership question, and the suggestions endpoint's own ordering comes
 * from the union (oldest resume first), not from here.
 */
export async function findDismissedJobTitleKeys(userId: string): Promise<Set<string>> {
  const result = await getPool().query<{ title_key: string }>(
    "SELECT title_key FROM seen_job_titles WHERE user_id = $1 AND dismissed_at IS NOT NULL",
    [userId],
  );
  return new Set(result.rows.map((row) => row.title_key));
}

/**
 * Records that these titles have been PRESENTED to this user -- ticket
 * 43b1ee8, the write GET /preferences/suggested-titles performs for the
 * titles it is about to answer with.
 *
 * THIS IS THE LOAD-BEARING HALF of "a title she removed is never
 * auto-added again", and the reason it happens at serve time rather than
 * being reconstructed at save time: PUT /preferences hears only which
 * titles the user KEPT, so the only way to know she removed one is to
 * have recorded that she was shown it. Reconstructing it later from the
 * union of resumes.suggested_titles instead would mark as dismissed every
 * title whose resume analysis finished AFTER her last save -- titles she
 * was never shown and never rejected, suppressed permanently and
 * invisibly. See the migration's header for both traps in full.
 *
 * ON CONFLICT DO NOTHING, in both directions:
 *  - first_seen_at keeps meaning the FIRST time, so re-serving the same
 *    title (the suggestions endpoint is polled while an analysis runs) is
 *    a no-op rather than a timestamp bump.
 *  - a DISMISSED row is never resurrected by being served again. The
 *    route never serves a dismissed title in the first place, so this is
 *    belt-and-braces -- but it is the belt that keeps a future caller of
 *    this function from quietly un-dismissing someone's decision.
 *
 * Keyed and deduped by titlesByKey, like upsertSearchPreferences above.
 * The deduping matters even though DO NOTHING tolerates a repeated pair
 * (so, unlike the save path, there is no 500 to avoid here): the union
 * really can serve two spellings of one title -- two resumes, each
 * dedupeing only within itself -- and they must land on ONE row, so that
 * removing what she saw suppresses both spellings and the `title` kept
 * for display is the first one she was shown.
 *
 * An EMPTY list writes nothing and makes no round trip -- the normal case
 * for a user with no resume, who hits this endpoint on every visit to the
 * preferences page.
 */
export async function recordSeenJobTitles(userId: string, input: string[]): Promise<void> {
  const { keys, titles } = titlesByKey(input);
  if (keys.length === 0) return;
  await getPool().query(
    `INSERT INTO seen_job_titles (user_id, title_key, title)
     SELECT $1, pair.title_key, pair.title
       FROM unnest($2::text[], $3::text[]) AS pair(title_key, title)
     ON CONFLICT (user_id, title_key) DO NOTHING`,
    [userId, keys, titles],
  );
}

/**
 * A user's saved search preferences, or null if they have never saved any
 * yet. Null (not a row of empty defaults) is the right return here even
 * though the table's own defaults ARE all-empty -- GET /preferences is the
 * one place that decides "no row" and "a row saved with everything empty"
 * should render the same way to a client, and that is a route-layer
 * decision (src/preferences/routes.ts), not something this query should
 * paper over by fabricating a row that was never written.
 */
export async function findSearchPreferences(userId: string): Promise<SearchPreferences | null> {
  const result = await getPool().query<SearchPreferencesRow>(
    `SELECT user_id, title_include, near_locations, remote_ok, expand_nearby_cities, data_sources, min_annual_salary_usd, created_at, updated_at
     FROM search_preferences
     WHERE user_id = $1`,
    [userId],
  );
  return result.rows.length > 0 ? mapSearchPreferencesRow(result.rows[0]) : null;
}

const SEARCH_RUN_COLUMNS = `id, user_id, triggered_by, started_at, completed_at, source_results,
            new_application_count, error`;

/**
 * Opens a search run (ticket 615f83c): inserts the row with completed_at
 * NULL, which is what marks it as in flight. started_at is the database's
 * now(), the same clock finishSearchRun's completed_at uses.
 */
export async function createSearchRun(
  userId: string,
  triggeredBy: SearchRunTrigger,
): Promise<SearchRun> {
  const result = await getPool().query<SearchRunRow>(
    `INSERT INTO search_runs (user_id, triggered_by)
     VALUES ($1, $2)
     RETURNING ${SEARCH_RUN_COLUMNS}`,
    [userId, triggeredBy],
  );
  return mapSearchRunRow(result.rows[0]);
}

export interface FinishSearchRunInput {
  sourceResults: Record<string, SearchRunSourceResult>;
  newApplicationCount: number;
  /** A run-level failure, or null for a run that completed. */
  error: string | null;
}

/**
 * Closes a search run: records its outcome and sets completed_at. Only
 * closes a run that is still open (`completed_at IS NULL`), so a run's
 * recorded outcome can never be overwritten by a second call. Returns the
 * closed row, or null if there was no open run with that id.
 *
 * source_results is passed as a JSON string and cast, for the same reason
 * as saveResumeAnalysis: pg would not serialize an object parameter as
 * jsonb on its own.
 *
 * SANITIZED HERE, in one pass, right before the save: every string in
 * source_results (values AND keys, at any depth, so a field added later is
 * covered without anyone remembering to) and the run-level error go
 * through toJsonbSafeText. Much of that text is not ours (adapter error
 * messages, upstream response bodies, posting URLs), and if this UPDATE
 * failed the run would stay "in flight" forever.
 */
export async function finishSearchRun(
  runId: string,
  input: FinishSearchRunInput,
): Promise<SearchRun | null> {
  const result = await getPool().query<SearchRunRow>(
    `UPDATE search_runs
     SET completed_at = now(),
         source_results = $2::jsonb,
         new_application_count = $3,
         error = $4
     WHERE id = $1 AND completed_at IS NULL
     RETURNING ${SEARCH_RUN_COLUMNS}`,
    [
      runId,
      JSON.stringify(sanitizeForJsonb(input.sourceResults)),
      input.newApplicationCount,
      input.error === null ? null : toJsonbSafeText(input.error),
    ],
  );
  return result.rows.length > 0 ? mapSearchRunRow(result.rows[0]) : null;
}

/** A lone UTF-16 surrogate: a high one not followed by a low one, or a low one not preceded by a high one. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Makes a string storable in Postgres jsonb (and text): removes NUL
 * (U+0000), which jsonb rejects as "unsupported Unicode escape sequence"
 * and text rejects outright, and replaces each lone surrogate with U+FFFD,
 * since jsonb rejects the escape JSON.stringify writes for one ("invalid
 * input syntax for type json"). Every other string is returned unchanged.
 */
export function toJsonbSafeText(text: string): string {
  return text.replaceAll("\u0000", "").replace(LONE_SURROGATE, "\uFFFD");
}

/** Deep copy of a JSON-shaped value with toJsonbSafeText applied to every string, object keys included. */
function sanitizeForJsonb(value: unknown): unknown {
  if (typeof value === "string") return toJsonbSafeText(value);
  if (Array.isArray(value)) return value.map(sanitizeForJsonb);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [toJsonbSafeText(key), sanitizeForJsonb(inner)]),
    );
  }
  return value;
}

/** One search run by id, or null. */
export async function findSearchRun(runId: string): Promise<SearchRun | null> {
  const result = await getPool().query<SearchRunRow>(
    `SELECT ${SEARCH_RUN_COLUMNS} FROM search_runs WHERE id = $1`,
    [runId],
  );
  return result.rows.length > 0 ? mapSearchRunRow(result.rows[0]) : null;
}

/**
 * This user's most recently COMPLETED search run (ticket 395fabc),
 * or null if they have never completed one. "Completed" means
 * `completed_at IS NOT NULL`, which finishSearchRun sets whether the run
 * ended cleanly or with a run-level error (see its own comment) -- both
 * are a real, reportable outcome; only a run still genuinely in flight
 * (or one abandoned by a process crash before it could close its row,
 * which then stays open forever -- see runJobSearch's comment) is
 * excluded. Ordered by completed_at, not started_at, and id as a
 * tiebreaker for two rows closing in the same instant: "most recent" for
 * a status report means "finished most recently", and this makes no
 * assumption that runs can't overlap even though
 * src/search/scheduler.ts's in-process tracking means at most one is ever
 * in flight per user today.
 *
 * Deliberately does NOT report whether a run is in flight right now --
 * GET /search/status answers that from the in-process SearchScheduler
 * (src/search/scheduler.ts), the same choice and reasoning as
 * findResumeTitleSuggestionsForUser/ResumeAnalysisScheduler above: a run
 * abandoned mid-flight by a process restart is exactly as dead as the
 * process that started it, and a DB-only "is completed_at still null"
 * check would report it as eternally running instead.
 */
export async function findLatestCompletedSearchRunForUser(
  userId: string,
): Promise<SearchRun | null> {
  const result = await getPool().query<SearchRunRow>(
    `SELECT ${SEARCH_RUN_COLUMNS} FROM search_runs
     WHERE user_id = $1 AND completed_at IS NOT NULL
     ORDER BY completed_at DESC, id DESC
     LIMIT 1`,
    [userId],
  );
  return result.rows.length > 0 ? mapSearchRunRow(result.rows[0]) : null;
}

export interface CreateAnonymousResumeUploadInput {
  /** SHA-256 digest of the random correlation token. The raw token must never be passed here. */
  correlationTokenHash: string;
  fileName: string;
  contentType: string;
  fileBytes: Buffer;
  /**
   * Optional: the caller's chosen name, already trimmed and validated if
   * it came from an HTTP request -- see src/resumes/routes.ts, which
   * validates an EXPLICITLY-sent `name` field itself (and 400s a
   * malformed one) before ever calling in here, and which ALWAYS passes
   * an explicit name for its own real callers (the literal "Resume 1"
   * default for a pre-auth upload that omitted `name` -- epic 2876bb5
   * decision 2, revised 2026-12-09 to drop filename inference entirely;
   * see src/resumes/name.ts's doc comment for the history).
   *
   * Omitted or blank here still falls back to FALLBACK_RESUME_NAME below
   * -- not because any real product path still needs that fallback (it
   * doesn't: routes.ts never omits it), but because this function has
   * other callers that don't care what a resume is named at all (test
   * fixtures setting up an unrelated scenario) and must not be forced to
   * invent one just to satisfy the table's NOT NULL `name` column.
   */
  name?: string;
}

/**
 * What a resume is called when a caller of createAnonymousResumeUpload
 * doesn't supply a name at all. NOT the product-facing "Resume 1" default
 * (that's assigned by src/resumes/routes.ts for the real pre-auth upload
 * path, which always passes an explicit name) -- this is purely the
 * data-integrity backstop for the OTHER callers of this function, mostly
 * test fixtures that create a resume row to set up some unrelated
 * scenario and don't care what it's called.
 */
const FALLBACK_RESUME_NAME = "Resume";

/**
 * Stores a resume uploaded by an anonymous (not-yet-signed-in) visitor.
 * `user_id` starts null -- see linkResumeToUser below for how it gets
 * filled in, and the resumes migration's header comment for why that's the
 * right shape rather than requiring a user_id up front.
 */
export async function createAnonymousResumeUpload(
  input: CreateAnonymousResumeUploadInput,
): Promise<Resume> {
  const trimmedName = input.name?.trim();
  const name = trimmedName !== undefined && trimmedName !== "" ? trimmedName : FALLBACK_RESUME_NAME;
  // Belt-and-suspenders, not the primary mechanism (see the parameter's
  // own doc comment above): the fallback line just above is written to
  // always produce a non-empty string, but `name` is this table's one
  // NOT NULL invariant, so a regression there fails LOUDLY here rather
  // than silently reaching a raw Postgres NOT NULL violation.
  if (name.trim() === "") {
    throw new Error("createAnonymousResumeUpload: resolved resume name must not be empty");
  }

  const result = await getPool().query<ResumeRow>(
    `INSERT INTO resumes (correlation_token_hash, file_name, content_type, file_size, file_bytes, name)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${RESUME_SELECT}`,
    [
      input.correlationTokenHash,
      input.fileName,
      input.contentType,
      input.fileBytes.length,
      input.fileBytes,
      name,
    ],
  );
  return mapResumeRow(result.rows[0]);
}

/**
 * The "this correlation token hash names a still-PENDING (unlinked)
 * upload" predicate, shared (ticket 5069124) by
 * findPendingResumeByCorrelationTokenHash and
 * renamePendingResumeByCorrelationTokenHash below, specifically so the
 * second of those could reuse the first's exact WHERE clause instead of
 * writing a second hand-written predicate that could drift from it. `$1`
 * is always the correlation token hash in any query that interpolates
 * this.
 *
 * NOT shared by every pre-auth, cookie-authenticated lookup on `resumes`
 * -- an earlier version of this comment claimed that, and it's wrong:
 * linkPendingResumeToUser (below, in its own UPDATE) independently hand-
 * writes the same logical condition as `WHERE correlation_token_hash =
 * $2 AND user_id IS NULL`, with its parameter numbers the other way
 * around because that query's $1 is userId. It predates this constant,
 * runs inside its own transaction/lock (see that function's own "WHY A
 * TRANSACTION AND A LOCK" comment) for reasons specific to linking, and
 * was deliberately left alone here rather than refactored as a drive-by
 * on an already-reviewed, security-sensitive function this ticket didn't
 * touch. So: three copies of this predicate exist today, two of them
 * sharing this constant. Keep linkPendingResumeToUser's in sync by hand
 * if this one ever changes, or fold it in properly as its own ticket.
 */
const PENDING_RESUME_WHERE = "correlation_token_hash = $1 AND user_id IS NULL";

/**
 * Whether a PENDING (unlinked) anonymous upload exists for this correlation
 * token hash -- the gate GET /auth/google checks before starting a Google
 * sign-in at all (see src/auth/routes.ts): no resume on file for this
 * browser, no sign-in.
 *
 * `AND user_id IS NULL` is load-bearing, not decorative -- this function's
 * name promises "pending", and before this fix (adversarial review on
 * ticket 95e99a7, round 1) it didn't check that at all: it matched a
 * resume row regardless of whether it had already been linked to someone.
 * That meant the resume cookie from a sign-in that already completed could
 * be presented to GET /auth/google AGAIN and still pass -- letting someone
 * start a second sign-in off a resume that was never (re-)uploaded for it.
 * Once a resume is linked, its cookie must count as spent for THIS check:
 * a returning user with a stale (or otherwise still-held) resume cookie is
 * expected to upload again, same as any other visitor with no resume on
 * file -- see SplashPage.tsx / auth/routes.ts for why that's an accepted
 * product decision, not a gap to route around here.
 */
export async function findPendingResumeByCorrelationTokenHash(
  correlationTokenHash: string,
): Promise<Resume | null> {
  const result = await getPool().query<ResumeRow>(
    `SELECT ${RESUME_SELECT}
     FROM resumes
     WHERE ${PENDING_RESUME_WHERE}`,
    [correlationTokenHash],
  );
  return result.rows.length > 0 ? mapResumeRow(result.rows[0]) : null;
}

/**
 * Renames the PENDING (unlinked) resume identified by this correlation
 * token hash -- the query layer for PATCH /onboarding/resume/name (ticket
 * 5069124, epic 2876bb5 decision 2's second revision). Touches ONLY the
 * `name` column, in a single UPDATE guarded by the exact same
 * PENDING_RESUME_WHERE predicate findPendingResumeByCorrelationTokenHash
 * uses above -- not a separate "find, then update" pair, so there is no
 * window between a check and a write for a concurrent link to slip into,
 * and no second hand-written predicate that could drift from the first.
 *
 * Returns the updated row, or null if nothing matched -- a missing cookie,
 * a garbage/forged token, a token whose row has already been linked to a
 * user, and a token for a real but different pending row are all exactly
 * this same "no match" outcome. The route above must not (and does not)
 * try to tell these apart in its response: see that route's doc comment
 * for why collapsing them is the point, not an oversight.
 */
export async function renamePendingResumeByCorrelationTokenHash(
  correlationTokenHash: string,
  name: string,
): Promise<Resume | null> {
  if (name.trim() === "") {
    // Same belt-and-suspenders posture as renameResume's own guard below
    // -- should be unreachable given the route's validateResumeName call,
    // but this column's NOT NULL/non-blank invariant must never silently
    // go blank through this path either.
    throw new Error("renamePendingResumeByCorrelationTokenHash: name must not be empty");
  }
  const result = await getPool().query<ResumeRow>(
    `UPDATE resumes SET name = $2
     WHERE ${PENDING_RESUME_WHERE}
     RETURNING ${RESUME_SELECT}`,
    [correlationTokenHash, name],
  );
  return result.rows.length > 0 ? mapResumeRow(result.rows[0]) : null;
}

/**
 * Links an anonymous upload to the real user it belongs to, once the Google
 * OAuth callback knows who that is. Returns true if a row was actually
 * linked.
 *
 * Linking is also the moment a user's FIRST resume gets checked for
 * scoring (ticket 2d37e3f) -- see linkPendingResumeToUser below, which
 * this delegates to, for why that rule lives in the link UPDATE and
 * nowhere else.
 *
 * `AND user_id IS NULL` is the important clause, for two reasons:
 *
 *  1. Idempotency/safety against a forged or replayed cookie value. The
 *     resumes migration's header comment explains why the correlation token
 *     has to be unguessable in the first place; this clause is the other
 *     half of that defence. If a token has already been linked to someone,
 *     a second callback presenting that same (guessed, stolen, or
 *     legitimately reused) token cannot re-link it to a different account --
 *     the UPDATE simply matches zero rows instead of silently moving
 *     someone else's resume.
 *  2. It's what makes this safe to call unconditionally -- the callback
 *     does not need to first check "is this still unlinked" in a separate
 *     round trip that could race with a concurrent callback for the same
 *     token.
 */
export async function linkResumeToUser(
  correlationTokenHash: string,
  userId: string,
): Promise<boolean> {
  return (await linkPendingResumeToUser(correlationTokenHash, userId)) !== null;
}

/**
 * linkResumeToUser, but returning the id of the resume it linked (or null
 * if it linked nothing). Same single UPDATE, same `AND user_id IS NULL`
 * guarantees -- see linkResumeToUser's comment.
 *
 * The OAuth callback uses this one, because the id is what starts resume
 * analysis (ticket c025609). Because the UPDATE is atomic and only ever
 * matches a still-unlinked row, a given resume yields a non-null id here
 * AT MOST ONCE, ever: a replayed or retried callback, or two concurrent
 * callbacks for the same cookie, get null. That is what makes "one
 * analysis per linked resume" hold without any extra locking.
 *
 * ----------------------------------------------------------------------
 * AUTO-SELECTING A USER'S FIRST RESUME FOR SCORING (ticket 2d37e3f, epic
 * 2876bb5 decision 9). Nicole, verbatim: "The first resume will be there
 * the first time with it checked." Without it a brand-new user has zero
 * resumes selected, listResumeScoresForApplications (above) returns an
 * empty set for every application, and the dashboard shows no match
 * scores at all -- in exactly the new-user flow she walks most often.
 *
 * WHY HERE, and not at insert time. createAnonymousResumeUpload inserts a
 * resume with `user_id` NULL during the pre-auth splash upload; the row
 * only gains a user in the Google OAuth callback, through this function.
 * So "is this the user's FIRST resume?" is not merely awkward at insert
 * time, it is unanswerable -- there is no user to count resumes for. This
 * is the first moment the question has a meaning.
 *
 * WHY `NOT EXISTS` RATHER THAN "is this their only resume". It makes the
 * rule idempotent and self-healing: a user who has resumes but none
 * selected (anyone who onboarded before this ticket, or who unchecked
 * everything) gets their next linked resume checked, instead of being
 * stuck with a permanently unscored dashboard.
 *
 * ON THE 3-RESUME CAP (decision 1), stated precisely rather than
 * generously: this condition respects the cap SERIALLY -- with nothing
 * else writing at the same time it can only ever take a user's checked
 * count from 0 to 1, never add a fourth. It does NOT guarantee the cap
 * under concurrency BY ITSELF, and that was measured, not assumed: this
 * transaction's serialisation comes entirely from the users row, so it
 * holds only against callers that ALSO take it. A user who has 3 resumes
 * with none checked, saves a PUT checking all three, and at the same
 * moment completes a sign-in that links a 4th upload could end up with
 * four checked -- this UPDATE's `NOT EXISTS` snapshot predates the PUT's
 * commit. The adversarial review's stress test hit it in 146 of 150
 * rounds once arranged for.
 *
 * CLOSED by ticket f4cfe8d, which gave setSelectedResumesForScoring the
 * same users-row lock -- so the PUT path now contends on this very row and
 * the two ARE serialised against each other. That is the whole of the fix,
 * and it only works while both functions keep taking it: users-then-
 * resumes is the universal lock order in this file, and dropping it from
 * either side brings this window back.
 *
 * WHY IT INHERITS THE AUTH PATH'S TWO EXISTING PROTECTIONS instead of
 * re-checking anything itself:
 *  - Ticket 3d76870: the callback calls this ONLY with the resume token
 *    the gate validated for THIS attempt. A leftover cookie on the
 *    already-signed-in ("session") path never reaches here, so nothing
 *    can be auto-selected onto an account the cookie was not for.
 *  - Ticket 8749d39: a re-grant/reconnect has `attemptResumeToken ===
 *    null`, so this function is not called at all -- nothing links, and
 *    the condition below never runs.
 * Both are pinned by HTTP-level tests in test/auth.test.ts rather than
 * left as reasoning: those two bugs shipped once already.
 *
 * WHY A TRANSACTION AND A LOCK, when the ticket's recommended shape was a
 * single statement. A single statement is NOT enough, measured rather
 * than reasoned about: under Postgres's default READ COMMITTED, each
 * statement evaluates its subqueries against one snapshot taken when the
 * statement starts, so two callbacks for the SAME user carrying DIFFERENT
 * correlation tokens (two browsers, two pre-auth uploads, one Google
 * account) both see "nothing selected yet" and both set
 * selected_for_scoring -- reproduced against a real Postgres, two
 * selected rows out of two. They do not contend on a row lock, because
 * each one's UPDATE matches a different resume, and neither row is
 * visible to the other as belonging to this user yet (both are still
 * `user_id IS NULL` in the other's snapshot). The only row both
 * transactions have in common is the USERS row, so that is what
 * serialises them: the second callback blocks on the lock, and its UPDATE
 * -- a new statement, therefore a new snapshot -- then sees the first
 * one's committed selection and leaves selected_for_scoring false.
 *
 * FOR NO KEY UPDATE, not FOR UPDATE: it self-conflicts (which is the
 * mutual exclusion wanted here) but does not conflict with the FOR KEY
 * SHARE lock any insert/update of a row REFERENCING this user takes to
 * validate its foreign key. FOR UPDATE would block unrelated concurrent
 * writes that merely point at the same user (a resume insert, an
 * application insert) for the length of this transaction, for no benefit.
 *
 * On lock ordering, since setSelectedResumesForScoring below documents a
 * real deadlock in this same table: this transaction takes the users row
 * FIRST and only then a resumes row, and the resumes row it takes is
 * always a still-unlinked one (`user_id IS NULL`), which is the one kind
 * of row setSelectedResumesForScoring's `WHERE user_id = $1` lock set can
 * never contain. So there is no pair of transactions holding what the
 * other wants. Since ticket f4cfe8d, setSelectedResumesForScoring takes
 * the users row first too, and scripts/reset-user.ts's lockUserData
 * already did -- users-then-resumes is the order all three agree on, and
 * each of them depends on the other two keeping it.
 * (Separately, and NOT involving this transaction: the adversarial review
 * of ticket 2d37e3f found a pre-existing same-user deadlock between two
 * concurrent setSelectedResumesForScoring calls, reproducible on main
 * with this function absent from the cycle -- fixed by that same f4cfe8d
 * lock, see that function's own comment.)
 * ----------------------------------------------------------------------
 */
export async function linkPendingResumeToUser(
  correlationTokenHash: string,
  userId: string,
): Promise<string | null> {
  const client = await getPool().connect();
  // See isConnectionFailure's doc comment (ticket 32b0e78): a client whose
  // query timed out must be destroyed, not returned to the idle set.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");
    // Serialises concurrent callbacks for THIS user, and only this user --
    // see the "WHY A TRANSACTION AND A LOCK" note above. Deliberately not
    // conditional on anything: a missing users row (the FK would reject the
    // UPDATE below anyway) simply locks nothing.
    await client.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);
    const result = await client.query<{ id: string }>(
      `UPDATE resumes
          SET user_id = $1,
              selected_for_scoring = NOT EXISTS (
                SELECT 1 FROM resumes already
                WHERE already.user_id = $1 AND already.selected_for_scoring
              )
        WHERE correlation_token_hash = $2 AND user_id IS NULL
        RETURNING id`,
      [userId, correlationTokenHash],
    );
    await client.query("COMMIT");
    return result.rows.length > 0 ? result.rows[0].id : null;
  } catch (err) {
    // See src/applications/delete.ts's deleteApplication for the full
    // reasoning (ticket 32b0e78) and isConnectionFailure's doc comment for
    // the rule: decide from the ORIGINAL error first; skip ROLLBACK when it
    // is already a connection failure, otherwise let a ROLLBACK that fails
    // with one decide instead. Same posture as createApplicationFromSearch
    // above either way: a failed ROLLBACK must not mask the original error
    // as the one THROWN.
    if (isConnectionFailure(err)) {
      releaseError = err;
    } else {
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        if (isConnectionFailure(rollbackErr)) {
          releaseError = rollbackErr;
        }
      });
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

/**
 * Whether a signed-in user has ANY resume linked to them yet -- the
 * dashboard gate (requireResume, src/resumes/routes.ts). A real query
 * against current state, run on every request that needs it, deliberately
 * not a cached/one-time flag set at sign-in: see ticket 95e99a7's
 * acceptance criteria for why (a user who later lost their only linked
 * resume, if that ever becomes possible, must be re-gated rather than
 * waved through on stale information).
 */
export async function userHasResume(userId: string): Promise<boolean> {
  const result = await getPool().query<{ exists: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM resumes WHERE user_id = $1) AS exists",
    [userId],
  );
  return result.rows[0].exists;
}

/**
 * Whether a user row still exists, right now. A real query against current
 * state (same EXISTS pattern as userHasResume above), not an inference from
 * some other symptom: see runJobSearch's final finishSearchRun close
 * (ticket 01b6a85, opus review fix) for why inferring "the user is gone"
 * from a side effect, rather than checking it directly, was the bug.
 */
export async function userExists(userId: string): Promise<boolean> {
  const result = await getPool().query<{ exists: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM users WHERE id = $1) AS exists",
    [userId],
  );
  return result.rows[0].exists;
}

/**
 * The bytes resume analysis needs, for a LINKED resume that has not been
 * analyzed yet -- or null if the resume does not exist, is still
 * anonymous, or already has either analysis column filled in.
 *
 * The "still unanalyzed" condition is a second, independent guard against
 * paying for the same resume twice (the first is linkPendingResumeToUser
 * returning an id only once). The "linked" condition keeps analysis tied to
 * a signed-in user: an anonymous upload is never sent to the API.
 */
export async function findUnanalyzedLinkedResumeFile(
  resumeId: string,
): Promise<{ contentType: string; fileBytes: Buffer } | null> {
  const result = await getPool().query<{ content_type: string; file_bytes: Buffer }>(
    `SELECT content_type, file_bytes
     FROM resumes
     WHERE id = $1
       AND user_id IS NOT NULL
       AND suggested_titles IS NULL
       AND parsed_summary IS NULL`,
    [resumeId],
  );
  if (result.rows.length === 0) return null;
  return { contentType: result.rows[0].content_type, fileBytes: result.rows[0].file_bytes };
}

/**
 * Stores one resume's analysis result (ticket c025609; see
 * src/resumes/analysis.ts). Written by id: analysis starts in the OAuth
 * callback, right after linkPendingResumeToUser links the row.
 *
 * suggested_titles is passed as a JSON string and cast, rather than
 * handing pg the array: pg serializes a JS array parameter as a Postgres
 * ARRAY literal, which is not valid jsonb.
 */
export async function saveResumeAnalysis(
  resumeId: string,
  analysis: { suggestedTitles: string[]; summary: string },
): Promise<void> {
  await getPool().query(
    "UPDATE resumes SET suggested_titles = $2::jsonb, parsed_summary = $3 WHERE id = $1",
    [resumeId, JSON.stringify(analysis.suggestedTitles), analysis.summary],
  );
}

/**
 * TITLE SUGGESTIONS ACROSS EVERY ONE OF THIS USER'S LINKED RESUMES --
 * ticket fcd575c, epic 2876bb5 decision 5. A pure read of whatever is
 * already stored: it never triggers or waits on analysis, which is what
 * lets GET /preferences/suggested-titles answer immediately.
 *
 *  - suggestedTitles: the UNION of every analyzed resume's stored titles,
 *    deduped (exact, case-sensitive -- the same posture
 *    preferences/routes.ts's parseStringList takes for the user's own
 *    chips), in OLDEST-RESUME-FIRST order. Uncapped here; the route caps
 *    how many it will actually offer (MAX_UNION_SUGGESTED_TITLES).
 *  - unanalyzedResumeIds: the ids of this user's resumes with no stored
 *    result, so the route can ask the scheduler whether any of them is
 *    still running (the `pending` flag). Oldest first, same order.
 *
 * REPLACES findLatestResumeAnalysisForUser, AND THAT REPLACEMENT IS THE
 * SECOND HALF OF THIS TICKET. The old query read exactly one row --
 * `ORDER BY created_at DESC, id DESC LIMIT 1` -- and justified it with
 * "if the newest resume failed analysis, falling back to an older
 * resume's titles would pre-fill chips describing a resume the user has
 * since replaced". That reasoning was written when one sign-in linked
 * exactly one upload and a second resume meant a REPLACEMENT. Once
 * POST /resumes exists (ticket 0c56e1f), resumes ACCUMULATE, and the
 * same single-row read became a regression with a measured, user-visible
 * consequence: a first-time user whose first resume HAS been analyzed,
 * who then adds a second one, got `{suggestedTitles: [], pending: false}`
 * back -- the chips from the analyzed first resume DISAPPEARED, because
 * the newest row was the only one consulted and it has not been analyzed
 * yet. Not "no new chips": existing chips vanished.
 *
 * WHY A UNION rather than "the latest ANALYZED resume" (the other
 * candidate fix). Nicole's decision 5, in her words: "on a second resume
 * we should run the chips thing again. And any new ones that come, we
 * should add them [...] I bet most of them will be the same." ADD, not
 * replace -- and "most will be the same" is why the common case has to
 * look deliberate: a second resume that produces the same titles changes
 * this answer not at all, because the dedupe absorbs it. "Latest
 * analyzed" would instead swap one resume's titles out for another's the
 * moment the second analysis landed, which is the one thing she asked it
 * not to do.
 *
 * OLDEST FIRST, not newest first, for exactly that reason: a newly
 * analyzed resume's genuinely new titles APPEND to the end, and the
 * titles already on the user's screen keep their position. Newest-first
 * would reshuffle the whole chip field every time an analysis landed,
 * which reads as a replacement even when nothing was removed.
 *
 * NO "analyzed" FILTER IN SQL. Every row for this user is read and
 * classified in JS, because both halves of the answer are needed: the
 * analyzed rows supply the titles, and the UNANALYZED ones are exactly
 * what `pending` is computed from. One query, not two.
 *
 * A MALFORMED STORED VALUE (not an array of strings -- only reachable
 * for a row written outside saveResumeAnalysis) contributes NO titles,
 * but its resume still counts as ANALYZED, not pending: something was
 * stored, so nothing is coming. Same judgement the function this
 * replaces made.
 */
export async function findResumeTitleSuggestionsForUser(
  userId: string,
): Promise<{ suggestedTitles: string[]; unanalyzedResumeIds: string[] }> {
  const result = await getPool().query<{
    id: string;
    suggested_titles: unknown;
    has_summary: boolean;
  }>(
    `SELECT id, suggested_titles, parsed_summary IS NOT NULL AS has_summary
     FROM resumes
     WHERE user_id = $1
     ORDER BY created_at ASC, id ASC`,
    [userId],
  );

  const suggestedTitles: string[] = [];
  const unanalyzedResumeIds: string[] = [];
  for (const row of result.rows) {
    const titles = row.suggested_titles;
    if (titles === null && !row.has_summary) {
      unanalyzedResumeIds.push(row.id);
      continue;
    }
    if (!Array.isArray(titles) || !titles.every((title) => typeof title === "string")) {
      continue;
    }
    for (const title of titles as string[]) {
      if (!suggestedTitles.includes(title)) suggestedTitles.push(title);
    }
  }
  return { suggestedTitles, unanalyzedResumeIds };
}

/**
 * EVERY RESUME A SEARCH RUN MUST SCORE AGAINST -- epic 2876bb5 child D
 * (ticket de908d2), the fan-out's one new read: the raw file bytes of each
 * resume this user has CHECKED for scoring (`selected_for_scoring`), newest
 * upload first, as an array that is EMPTY when nothing is checked.
 *
 * REPLACES findLatestResumeFileForUser, and that replacement IS this
 * ticket. The scheduler used to bind "whichever resume was uploaded most
 * recently", regardless of selection, while the dashboard only ever
 * displays scores for CHECKED resumes (decision 3, see
 * BEST_CHECKED_MATCH_SCORE_SQL and listResumeScoresForApplications above).
 * So on main before this ticket a score could be computed, paid for, and
 * then never shown -- the most recent upload and the checked one are
 * routinely different rows once a user has more than one resume. Reading
 * exactly the set the dashboard reads is what closes that gap, and it is
 * why there is no "latest resume" query left in this file for a future
 * caller to pick up by mistake.
 *
 * SAME ORDERING as listResumesForUser / listResumeScoresForApplications
 * (`created_at DESC, id DESC`), so the resumes a run scores arrive in the
 * same order the dashboard draws their bars in, and -- with the LIMIT below
 * -- the same run scores the same three resumes every time rather than a
 * set that reshuffles per query plan.
 *
 * HARD-LIMITED TO MAX_SELECTED_RESUMES_FOR_SCORING (3, epic decision 1),
 * which is a COST control at the one place cost is actually spent, not a
 * duplicate of a validation rule. The cap is already enforced twice on the
 * write path (PUT /resumes/selected-for-scoring and
 * setSelectedResumesForScoring below), but linkPendingResumeToUser's own
 * doc comment documents a race -- measured at 146 of 150 rounds, and since
 * ticket f4cfe8d closed by the users-row lock both write paths now take --
 * that could leave a user with FOUR checked resumes: auto-select's `NOT
 * EXISTS` snapshot predated a concurrent PUT's commit. This LIMIT stays
 * regardless, and is not made redundant by that fix: it is the one place
 * the money is actually spent, so it is where a cap breached by ANY future
 * path (not just that one) has to stop costing 4x. The worst case stays
 * the predictable 3x decision 1 promised whatever the checked set says.
 *
 * THE VISIBLE CONSEQUENCE, stated rather than hidden -- and note WHICH
 * resume loses out, because it is not the obvious one. The LIMIT keeps the
 * NEWEST three (ORDER BY created_at DESC, id DESC above), and in f4cfe8d's
 * race the accidentally auto-selected resume IS the newest -- it is the
 * upload that just linked. So the resume dropped from scoring is the
 * user's OLDEST DELIBERATELY CHECKED one, not the accidental fourth.
 * listResumeScoresForApplications does NOT limit (it returns one entry per
 * checked resume), so that resume renders as a pending bar.
 *
 * AND IT IS NOT FULLY SELF-HEALING, which an earlier version of this
 * comment claimed. The user's next preferences save heals the DISPLAY --
 * the checked set comes back under the cap, so the pending bar goes away.
 * It does not heal the DATA: nothing re-scores an existing application
 * (only newly created ones dispatch), so if the dropped resume is still
 * checked after that save, every application created during the race
 * window keeps a permanently pending bar for it. A re-score pass for
 * (application, checked resume) pairs with no row closes that, and now
 * exists: ticket 50c8135, src/search/missingScores.ts, which runs at the
 * end of every search run. Note what it can and cannot reach -- only
 * applications that have a row in `application_postings`, i.e. ones live
 * search created after that table existed. Still strictly better than
 * silently paying for a fourth score.
 *
 * NO FILTER ON ANALYSIS STATE, same as the query this replaces: scoring
 * and title-suggestion analysis read the same bytes for two unrelated
 * purposes. createScoreJob's own looksLikePdf check
 * (src/matching/scoring.ts) is what decides whether a given resume's bytes
 * are scoreable at all; this query's only job is "find the right rows".
 *
 * NO PARTIAL INDEX on `resumes (user_id) WHERE selected_for_scoring`,
 * re-confirmed here now that this ticket's access pattern exists for real
 * rather than in prospect: this runs ONCE PER SEARCH RUN, not once per job
 * or once per (job, resume) pair, and it reads one user's handful of rows
 * through the existing `resumes_user_id_index`. See
 * migrations/1797200000000_create-application-resume-scores.ts's INDEXES
 * section, which evaluated and declined it with exactly this access
 * pattern in mind.
 */
export async function findSelectedResumeFilesForUser(
  userId: string,
): Promise<Array<{ resumeId: string; fileBytes: Buffer }>> {
  const result = await getPool().query<{ id: string; file_bytes: Buffer }>(
    `SELECT id, file_bytes
     FROM resumes
     WHERE user_id = $1 AND selected_for_scoring
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [userId, MAX_SELECTED_RESUMES_FOR_SCORING],
  );
  return result.rows.map((row) => ({ resumeId: row.id, fileBytes: row.file_bytes }));
}

/**
 * ONE (application, checked resume) PAIR WITH NO SCORE ROW, plus the
 * posting text needed to score it (ticket 50c8135). Returned by
 * findUnscoredScorePairsForUser below; consumed by sweepMissingScores in
 * src/search/missingScores.ts.
 */
export interface UnscoredScorePair {
  applicationId: string;
  resumeId: string;
  /**
   * The posting's scoring fields, assembled from the application row
   * (title/company) and its application_postings snapshot
   * (description/location/locationType/payType/commitment).
   *
   * THE THREE ENUM FIELDS ARE `string`, NOT src/matching/scoring.ts's
   * ScorableJob's narrower unions, and that is deliberate rather than
   * laziness: their columns carry no CHECK constraint (see that
   * migration's header for why that is the right call), so this layer
   * genuinely cannot promise more than "whatever text is in the column".
   * Narrowing them -- and deciding what an unrecognized value means -- is
   * the scoring side's job, in src/search/missingScores.ts's
   * toScorableJob, which is also where this shape and ScorableJob are
   * checked against each other by the compiler.
   */
  posting: {
    /**
     * NULL when the application has no known role. `applications.role` has
     * been nullable since migration 1798200000000 (the email importer
     * records an application whose role it could not resolve rather than
     * inventing one), but this field was typed `string` against
     * `a.role AS title` until ticket b42b56b -- a lie the compiler could
     * not catch and the scoring prompt rendered as the literal `Title:
     * null`. See ScorableJob's `title` in src/matching/scoring.ts.
     */
    title: string | null;
    company: string;
    description: string;
    location?: string;
    locationType?: string;
    payType?: string;
    commitment?: string;
  };
}

/**
 * WHICH OF THIS USER'S APPLICATIONS THE PAIR QUERY CONSIDERS -- a
 * two-branch union, not two optional fields, because the two callers need
 * mutually exclusive bounds and the combination of both (or of neither)
 * is meaningless. Expressed so the COMPILER refuses those two states
 * rather than a comment asking callers not to produce them; same posture
 * as src/search/missingScores.ts's `Record<<union>, true>` enum tables.
 *
 * `createdBefore` (ticket 50c8135) is the POST-RUN BACKLOG branch and
 * `applicationId` (ticket 8c8a3f8) is the ONE-APPLICATION branch; see each
 * field below.
 */
export type FindUnscoredScorePairsOptions = {
  /**
   * Hard cap on returned rows -- the cost control. Every row is one
   * Anthropic call if the caller scores it, so this is the one number
   * that bounds a sweep's spend. See MISSING_SCORE_SWEEP_CAP in
   * src/search/missingScores.ts for the chosen value and its arithmetic.
   */
  limit: number;
} & (
  | {
      /**
       * Only applications created STRICTLY BEFORE this instant are
       * considered, and this is a correctness requirement rather than a
       * filter for taste. The caller is a search run that has just finished
       * (src/search/scheduler.ts): its own newly-created applications already
       * have a scoring call dispatched for every checked resume, which is
       * typically still queued behind the shared concurrency limiter and so
       * has written no row yet. Without this bound every one of those pairs
       * looks "missing" to the query below and would be scored a SECOND time
       * -- paid for twice, with the second answer overwriting the first.
       *
       * Pass the run's own `startedAt`, which comes from the DATABASE clock
       * (createSearchRun's `started_at` default), so it is comparable to
       * `applications.created_at` (also the database clock) with no
       * API-vs-database clock skew to get wrong.
       */
      createdBefore: Date;
      applicationId?: undefined;
    }
  | {
      /**
       * ONE application of this user's, by id -- ticket 8c8a3f8's
       * score-on-save path, where the row in question already existed and
       * the user has just given it a job description.
       *
       * WHY THIS IS NOT `createdBefore` WITH A CLOCK VALUE, which was the
       * obvious reuse and is wrong. `createdBefore` exists to keep a
       * finishing search run from re-scoring the applications it just
       * created and is still scoring (see the other branch). A save has no
       * run behind it and creates no application, so there is nothing for
       * that bound to exclude -- and supplying one anyway would mean
       * comparing an API-clock `new Date()` against a DATABASE-clock
       * `applications.created_at`. Under any forward skew of the API clock
       * relative to Postgres, an application created moments ago would
       * compare as created AFTER "now" and the save would silently score
       * nothing. A bound with no job to do, that can only fail closed and
       * invisibly, is worse than no bound: so this branch omits it.
       *
       * Double-scoring is excluded here by the two mechanisms that do not
       * depend on a clock at all -- the `NOT EXISTS` below (a pair with a
       * row is never returned) and src/matching/scoringClaims.ts (a pair
       * another dispatcher is mid-call on is skipped, not scored).
       *
       * STILL SCOPED BY `user_id` as well, in the same WHERE: this narrows
       * an owner's own set, it does not replace the ownership check.
       */
      applicationId: string;
      createdBefore?: undefined;
    }
);

export interface UnscoredScorePairsResult {
  /**
   * How many pairs MATCH, before `limit` was applied -- so a caller can
   * report "healing 60 of 204 missing pairs" and price the whole backlog,
   * not just this batch. Comes from a `count(*) OVER ()` window on the
   * same scan, which Postgres evaluates before the LIMIT, rather than a
   * second COUNT query that could see a different snapshot.
   */
  totalPairs: number;
  /** At most `limit` of them, newest application first. */
  pairs: UnscoredScorePair[];
}

/**
 * EVERY (APPLICATION, CHECKED RESUME) PAIR OF THIS USER'S THAT HAS NO ROW
 * IN application_resume_scores AND CAN STILL BE SCORED -- ticket 50c8135's
 * read side.
 *
 * WHAT MAKES A PAIR "MISSING" rather than merely unscored: the ABSENCE of
 * an application_resume_scores row. That table has no "pending" or
 * "failed" state by design (see its migration's header: a row IS a score),
 * and the dashboard's own read, listResumeScoresForApplications above,
 * drives its LEFT JOIN from the checked resumes rather than from the score
 * rows -- so a missing row is exactly what renders as a pending bar. This
 * query is that same pending-bar set, from the other side.
 *
 * THE CHECKED SET IS COMPUTED THE SAME WAY findSelectedResumeFilesForUser
 * COMPUTES IT, deliberately duplicated as a subquery rather than passed in
 * as a list of ids: same WHERE (`selected_for_scoring`), same ORDER BY
 * (`created_at DESC, id DESC`), same LIMIT (MAX_SELECTED_RESUMES_FOR_SCORING,
 * epic decision 1). If those two ever disagree, a sweep either pays for a
 * score the dashboard will not display, or skips a bar it could have
 * cleared -- so they are kept side by side in this file, one screen apart,
 * and the LIMIT is applied here too for the same "cap the thing that
 * spends money" reason that query's own comment gives.
 *
 * INNER JOIN ON application_postings, WHICH IS WHY SOME PAIRS ARE
 * UNREACHABLE. A pair can only be scored if the posting text survives, and
 * it only survives for applications created after that table existed (see
 * 1797700000000_create-application-postings.ts's header). Applications
 * created before it have no snapshot, are therefore not returned here, and
 * keep their pending bars permanently -- not a filter this query chose,
 * but the shape of data that was never recorded. Expressed as a JOIN
 * rather than a `WHERE EXISTS` because the snapshot's columns are needed
 * in the SELECT anyway.
 *
 * NOT FILTERED BY APPLICATION STATUS. A pair is missing whether its
 * application sits in backlog, is marked not_interested, or is already
 * applied-to: the dashboard draws score bars for all of them (see
 * listApplicationsForUser), so excluding any would leave a bar that
 * nothing can ever clear. The cap, not a status filter, is what bounds
 * the spend.
 *
 * ORDERED NEWEST APPLICATION FIRST, matching the dashboard's own default
 * order, so when the cap truncates a large backlog the pairs that get
 * healed first are the ones the user is most likely to be looking at. The
 * `r.id` tiebreak only makes the order total; it carries no meaning.
 *
 * TWO SCOPES, ONE QUERY (ticket 8c8a3f8). `options` is a union: either
 * `createdBefore` (this user's whole backlog, bounded in time -- the
 * post-run sweep) or `applicationId` (exactly one of their applications --
 * the score-on-save path). Both branches keep `a.user_id = $1`, the
 * `NOT EXISTS`, the posting JOIN and the checked-resume subquery
 * unchanged, so neither can reach a pair the other could not: the second
 * branch is strictly a narrowing of the first's row set, minus the time
 * bound that has no meaning without a run behind it (see that field's own
 * comment). ONE application can yield at most
 * MAX_SELECTED_RESUMES_FOR_SCORING rows, because the CROSS JOIN's subquery
 * is itself LIMITed -- which is what makes "one call per checked resume
 * and nothing else" a property of this statement rather than of its
 * caller's cap.
 */
export async function findUnscoredScorePairsForUser(
  userId: string,
  options: FindUnscoredScorePairsOptions,
): Promise<UnscoredScorePairsResult> {
  // ONE PARAMETER SLOT, TWO MEANINGS -- $3 is either the time bound or the
  // application id, never both and never neither, which is exactly what
  // FindUnscoredScorePairsOptions's union makes the compiler enforce.
  // Interpolating only this fixed pair of literal predicates (never a
  // caller-supplied string) keeps the statement parameterized: the id
  // itself still travels as $3, not as SQL text.
  const [scopePredicate, scopeValue]: [string, Date | string] =
    options.applicationId === undefined
      ? ["a.created_at < $3", options.createdBefore]
      : ["a.id = $3", options.applicationId];

  const result = await getPool().query<{
    total_pairs: string;
    application_id: string;
    resume_id: string;
    // Nullable: see UnscoredScorePair.posting.title (ticket b42b56b).
    title: string | null;
    company: string;
    description: string;
    location: string | null;
    location_type: string | null;
    pay_type: string | null;
    commitment: string | null;
  }>(
    `SELECT count(*) OVER () AS total_pairs,
            a.id AS application_id,
            r.id AS resume_id,
            a.role AS title,
            a.company AS company,
            p.description AS description,
            p.location AS location,
            p.location_type AS location_type,
            p.pay_type AS pay_type,
            p.commitment AS commitment
       FROM applications a
       JOIN application_postings p ON p.application_id = a.id
       CROSS JOIN (
         SELECT id
           FROM resumes
          WHERE user_id = $1 AND selected_for_scoring
          ORDER BY created_at DESC, id DESC
          LIMIT $2
       ) r
      WHERE a.user_id = $1
        AND ${scopePredicate}
        AND NOT EXISTS (
          SELECT 1
            FROM application_resume_scores s
           WHERE s.application_id = a.id
             AND s.resume_id = r.id
        )
      ORDER BY a.created_at DESC, a.id DESC, r.id
      LIMIT $4`,
    [userId, MAX_SELECTED_RESUMES_FOR_SCORING, scopeValue, options.limit],
  );

  return {
    totalPairs: result.rows.length === 0 ? 0 : Number(result.rows[0].total_pairs),
    pairs: result.rows.map((row) => ({
      applicationId: row.application_id,
      resumeId: row.resume_id,
      posting: {
        title: row.title,
        company: row.company,
        description: row.description,
        // NULL means "the source stated nothing", and the scoring prompt's
        // own fallback for that is the field being absent -- so these are
        // mapped to `undefined`, not to empty strings, which would print
        // as an empty "Location: " line instead of "not stated".
        ...(row.location === null ? {} : { location: row.location }),
        ...(row.location_type === null ? {} : { locationType: row.location_type }),
        ...(row.pay_type === null ? {} : { payType: row.pay_type }),
        ...(row.commitment === null ? {} : { commitment: row.commitment }),
      },
    })),
  };
}

// --------------------------------------------------------------------------
// Resume management (ticket 63b9edb, epic 2876bb5 child A): list/rename/
// select-for-scoring, for a SIGNED-IN user's own resumes. Every function
// below takes `userId` and filters on it in the SQL itself -- the same
// per-user ownership pattern every other per-user lookup in this file
// already uses (see e.g. markApplicationNotInterested's `WHERE id = $1
// AND user_id = $2`), not a new one invented for this ticket. A resume
// that exists but belongs to someone else is indistinguishable, at this
// layer, from one that does not exist at all -- src/resumes/routes.ts
// maps both to the same 404, same posture as every other per-resource
// route in this app.
// --------------------------------------------------------------------------

export interface CreateResumeForUserInput {
  /** The SIGNED-IN user this resume belongs to, taken from the session -- never from the request body. */
  userId: string;
  fileName: string;
  contentType: string;
  fileBytes: Buffer;
  /**
   * Required, and already trimmed and validated by the caller --
   * validateResumeName in src/resumes/name.ts, which POST /resumes runs
   * before ever calling in here. Deliberately NOT optional, unlike
   * createAnonymousResumeUploadInput's own `name`: that function's
   * fallback exists for callers with no session and no opinion (mostly
   * test fixtures), whereas every caller of this one has a session, which
   * is exactly what makes a required name cheap (epic 2876bb5 decision 2
   * as revised -- no filename inference anywhere, and numbering like
   * "Resume 2" is the client's job, not this layer's).
   */
  name: string;
}

/**
 * What goes in resumes.correlation_token_hash for a resume uploaded by an
 * ALREADY-SIGNED-IN user (POST /resumes, ticket 0c56e1f). There is no
 * correlation token on that path at all: the column exists to carry an
 * anonymous upload across the trip to Google's consent screen (see the
 * create-resumes migration's header comment), and a signed-in upload has
 * nothing to correlate -- it knows its user_id at INSERT time.
 *
 * The column is NOT NULL and UNIQUE, so the row still needs a value.
 * Deliberately a per-row random sentinel rather than either of the two
 * alternatives:
 *
 *  - NOT a migration making the column nullable. That is a schema change
 *    against a live dev database for a column whose only reader
 *    (findPendingResumeByCorrelationTokenHash) already filters
 *    `user_id IS NULL` and so can never see these rows anyway. The
 *    ticket's own scope is "a new insert that writes user_id", not a
 *    schema change.
 *  - NOT hashToken(generateToken()). That would also be unguessable, but
 *    it would be INDISTINGUISHABLE from a real pending-upload hash. This
 *    value's "authenticated-upload:" prefix is not valid SHA-256 hex, so
 *    no value a client can put in the fjf_resume_token cookie can ever
 *    hash to it -- the row is unreachable through the pre-auth linking
 *    path by CONSTRUCTION, not merely because that path's queries also
 *    require `user_id IS NULL`. Two independent reasons, and the stored
 *    value says plainly in `psql` which path created the row.
 *
 * randomUUID() (not a constant) because the column is UNIQUE: a fixed
 * sentinel would let exactly one signed-in upload ever succeed, and the
 * second would fail on the unique index.
 */
function authenticatedUploadCorrelationValue(): string {
  return `authenticated-upload:${randomUUID()}`;
}

/**
 * Stores a resume for an ALREADY-SIGNED-IN user: the authenticated
 * counterpart to createAnonymousResumeUpload (ticket 0c56e1f, epic
 * 2876bb5). `user_id` is written at INSERT time, so there is no pending
 * row, no correlation cookie and no later linking step -- the resume is
 * owned by `userId` from the moment it exists, and shows up in that
 * user's own GET /resumes immediately.
 *
 * `selected_for_scoring` is left to the column default (false): a newly
 * added resume arrives UNSELECTED, deliberately. Selection is explicit,
 * via setSelectedResumesForScoring below, which is where the 3-resume cap
 * (epic 2876bb5 decision 1) lives -- auto-selecting here would have to
 * either silently exceed that cap or silently deselect something the user
 * chose. Ticket 2d37e3f's "a user's FIRST resume is selected by default"
 * (decision 9) is a LINK-TIME rule in the OAuth callback
 * (linkPendingResumeToUser) and deliberately does not apply here: a user
 * reaching this function already has a session, and therefore already
 * went through that flow.
 */
export async function createResumeForUser(input: CreateResumeForUserInput): Promise<Resume> {
  if (input.name.trim() === "") {
    // Same belt-and-suspenders posture as createAnonymousResumeUpload's
    // and renameResume's own guards: unreachable given POST /resumes'
    // validation, but `name` is this table's one NOT NULL invariant and a
    // regression upstream must fail loudly here rather than store a blank
    // name.
    throw new Error("createResumeForUser: name must not be empty");
  }

  const result = await getPool().query<ResumeRow>(
    `INSERT INTO resumes (correlation_token_hash, user_id, file_name, content_type, file_size, file_bytes, name)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${RESUME_SELECT}`,
    [
      authenticatedUploadCorrelationValue(),
      input.userId,
      input.fileName,
      input.contentType,
      input.fileBytes.length,
      input.fileBytes,
      input.name.trim(),
    ],
  );
  return mapResumeRow(result.rows[0]);
}

/**
 * A signed-in user's own resumes, most recently uploaded first -- same
 * ordering convention as listApplicationsForUser. Never includes another
 * user's rows, and never includes file_bytes (see Resume's own doc
 * comment in ./types.ts for why that never leaves this module at all).
 */
export async function listResumesForUser(userId: string): Promise<Resume[]> {
  const result = await getPool().query<ResumeRow>(
    `SELECT ${RESUME_SELECT}
     FROM resumes
     WHERE user_id = $1
     ORDER BY created_at DESC, id DESC`,
    [userId],
  );
  return result.rows.map(mapResumeRow);
}

/**
 * Renames one of `userId`'s own resumes. `name` is trusted here to already
 * be validated (non-empty after trimming, well-formed Unicode, within the
 * length cap, no control characters) -- see validateResumeName in
 * src/resumes/name.ts, which PATCH /resumes/:id runs before ever calling
 * this -- same trust boundary as every other write in this file (routes
 * validate, queries persist).
 *
 * Returns null if no resume with that id exists for THIS user -- whether
 * because the id doesn't exist at all, or because it belongs to someone
 * else, is deliberately indistinguishable here (see this section's header
 * comment).
 */
export async function renameResume(
  userId: string,
  resumeId: string,
  name: string,
): Promise<Resume | null> {
  if (name.trim() === "") {
    // Same belt-and-suspenders posture as createAnonymousResumeUpload's
    // own guard -- should be unreachable given the route's validation,
    // but a resume's name must never silently go blank through this path
    // either.
    throw new Error("renameResume: name must not be empty");
  }
  const result = await getPool().query<ResumeRow>(
    `UPDATE resumes SET name = $3
     WHERE id = $1 AND user_id = $2
     RETURNING ${RESUME_SELECT}`,
    [resumeId, userId, name],
  );
  return result.rows.length > 0 ? mapResumeRow(result.rows[0]) : null;
}

export type SetSelectedResumesForScoringResult =
  | { ok: true; resumes: Resume[] }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "too_many_selected"; count: number };

/**
 * Sets the FULL set of `userId`'s resumes currently selected for scoring
 * -- a full replace (every id in `resumeIds` ends up selected, every other
 * resume this user owns ends up NOT selected), not a merge/append. Mirrors
 * PUT /preferences's own "PUT replaces, it doesn't merge" contract.
 *
 * Enforces epic 2876bb5 decision 1 (at most 3 resumes selected for scoring
 * at a time) AGAIN here, redundantly with PUT /resumes/selected-for-
 * scoring's own check in src/resumes/routes.ts -- same reasoning as
 * createAnonymousResumeUpload's name guard above: the route is the
 * primary enforcement (it's what can shape a clear 400 naming "3"), this
 * is the backstop that makes the cap hold for any OTHER caller too,
 * present or future, not just the one HTTP route that exists today. Takes
 * `resumeIds` already de-duplicated by the caller -- see the route for
 * why de-duplication happens before the cap check, not after.
 *
 * Ownership is verified BEFORE anything is written: if any id in
 * `resumeIds` does not exist, or exists but belongs to a different user,
 * the whole call fails with `not_found` and nothing is changed -- a
 * client can never cause another user's resume to become selected (it is
 * never even reachable by this function's own UPDATE, which is scoped to
 * `WHERE user_id = $1` regardless), nor can it partially apply a
 * selection it asked for.
 *
 * LOCKS THE USER'S WHOLE ROW SET, IN ONE FIXED ORDER (`ORDER BY id`) --
 * NOT just the client-ordered subset named in `resumeIds`. Opus review on
 * ticket 63b9edb reproduced a real deadlock with the earlier version,
 * which locked only `SELECT id FROM resumes WHERE id = ANY($1) AND
 * user_id = $2 FOR UPDATE`: four concurrent PUTs for one user with 6
 * resumes gave `[200, 200, 200, 500]`, the 500 being a genuine Postgres
 * `40P01 deadlock detected`. The mechanism is a textbook lock-order
 * inversion -- request A names `[r1,r2,r3]` and locks those, then its
 * UPDATE (`WHERE user_id = $2`, unconditionally touching every row the
 * user owns) needs `[r4,r5,r6]` too; request B names `[r4,r5,r6]` first
 * and needs `[r1,r2,r3]` next. Two transactions each holding what the
 * other needs, in opposite orders, is exactly what FOR UPDATE's deadlock
 * detector exists to catch -- and it does, by killing one of them.
 * Locking every one of the user's rows up front, always in the same
 * (id-ascending) order, makes that ordering impossible to invert: any two
 * concurrent requests for the same user acquire the identical lock
 * sequence, so neither can be waiting on a lock the other already holds
 * while also holding one the other wants. (Different users never
 * contend at all -- the lock set is scoped to `WHERE user_id = $1`.)
 * See test/resume-management.test.ts's concurrency regression test,
 * which reproduces the exact scenario above and fails under the old
 * locking.
 *
 * AND THEN TAKES THE USERS ROW FIRST, BEFORE ANY OF THAT (ticket f4cfe8d).
 * The ORDER BY above fixed the order rows are LOCKED in; it did not close
 * the gap between the lock and the UPDATE, whose `WHERE user_id = $2` row
 * set is NOT limited to what was locked. The fable review of ticket
 * 2d37e3f measured what is left: a resumes row for this user appearing
 * mid-transaction (between the SELECT and the UPDATE) that sorts before
 * the already-locked ones deadlocks two concurrent calls for ONE user in
 * 11 of 120 rounds -- the second call locks the new row first, waits on an
 * old one, while the first call's UPDATE wants the new row. Same review
 * measured a second consequence of the same gap: a PUT selecting 3
 * resumes concurrent with a sign-in linking a 4th ends with 4 selected in
 * 146 of 150 rounds, because the link's `NOT EXISTS` snapshot predates
 * this transaction's commit -- i.e. epic 2876bb5 decision 1's 3-resume
 * cap, a real Anthropic cost control, is not absolutely enforced under
 * concurrency without this.
 *
 * Both close because the users row is the ONE row every such pair has in
 * common, so taking it first serialises them. The 11/120 deadlock HAS BEEN
 * reachable in production since 2026-12-10: `createResumeForUser`
 * (queries.ts:3341, wired to `POST /resumes` at routes.ts:916) inserts a
 * resumes row with a non-null user_id, and it landed in `0c78aaf` at
 * 13:02 that day. Two concurrent selection PUTs racing that commit is all
 * it takes. When the claim above was first written (ticket f4cfe8d
 * comment #1), `createAnonymousResumeUpload` was genuinely the only
 * INSERT INTO resumes and always wrote `user_id NULL`, which made the race
 * unreachable at the time -- that stopped being true two days later and
 * the claim was carried forward into this comment without being
 * re-checked (see comment #4 on that ticket). Both races were real and
 * measured against a real Postgres regardless.
 *
 * THE INVARIANT THIS ESTABLISHES, which is why neither this line nor the
 * ORDER BY above is removable noise: users-then-resumes is now the
 * universal lock order for this user's data -- here, in
 * linkPendingResumeToUser above, and in scripts/reset-user.ts's
 * lockUserData. Three call sites have to AGREE on an order for any of
 * them to be safe; one of them dropping it reintroduces the deadlock for
 * all of them.
 *
 * FOR NO KEY UPDATE, not FOR UPDATE, verified empirically by that review:
 * it self-conflicts (so two concurrent calls here serialise, which is the
 * whole point) while NOT blocking the FOR KEY SHARE lock an
 * FK-referencing insert for this user takes. FOR UPDATE would block those
 * inserts for the length of this transaction for no benefit; FOR KEY
 * SHARE would not serialise and both races return.
 */
export async function setSelectedResumesForScoring(
  userId: string,
  resumeIds: string[],
): Promise<SetSelectedResumesForScoringResult> {
  if (resumeIds.length > MAX_SELECTED_RESUMES_FOR_SCORING) {
    return { ok: false, reason: "too_many_selected", count: resumeIds.length };
  }

  const client = await getPool().connect();
  // See isConnectionFailure's doc comment (ticket 32b0e78): a client whose
  // query timed out must be destroyed, not returned to the idle set.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");

    // The users row FIRST, then resumes -- the order linkPendingResumeToUser
    // and scripts/reset-user.ts's lockUserData also take them in. Three call
    // sites must agree on this for any of them to be deadlock-free; see the
    // "AND THEN TAKES THE USERS ROW FIRST" note above for the two races this
    // closes and the measurements behind them. Not conditional on anything:
    // a missing users row simply locks nothing (the UPDATE below could not
    // have matched any of that user's resumes either).
    await client.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);

    const owned = await client.query<{ id: string }>(
      // ORDER BY id: every caller locks this user's rows in the same
      // sequence. See the deadlock note above -- this is not decoration.
      "SELECT id FROM resumes WHERE user_id = $1 ORDER BY id FOR UPDATE",
      [userId],
    );
    const ownedIds = new Set(owned.rows.map((row) => row.id));
    if (!resumeIds.every((id) => ownedIds.has(id))) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "not_found" };
    }

    await client.query(
      "UPDATE resumes SET selected_for_scoring = (id = ANY($1::uuid[])) WHERE user_id = $2",
      [resumeIds, userId],
    );

    const result = await client.query<ResumeRow>(
      `SELECT ${RESUME_SELECT} FROM resumes WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
      [userId],
    );
    await client.query("COMMIT");
    return { ok: true, resumes: result.rows.map(mapResumeRow) };
  } catch (err) {
    // See src/applications/delete.ts's deleteApplication for the full
    // reasoning (ticket 32b0e78) and isConnectionFailure's doc comment for
    // the rule: decide from the ORIGINAL error first; skip ROLLBACK when it
    // is already a connection failure, otherwise let a ROLLBACK that fails
    // with one decide instead. This site's ROLLBACK previously had no
    // masking guard at all (unlike every other site in this file) --
    // review fix 2026-12-24 adds one here too, for the same reason: a
    // failed ROLLBACK must not mask the original error as the one THROWN.
    if (isConnectionFailure(err)) {
      releaseError = err;
    } else {
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        if (isConnectionFailure(rollbackErr)) {
          releaseError = rollbackErr;
        }
      });
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

// --------------------------------------------------------------------------
// Application preferences and voluntary disclosures (ticket 048f161).
//
// Two tables, two separate sets of functions, and neither set touches the
// other's table. Voluntary disclosures are sensitive personal data and are
// kept apart on purpose: see
// migrations/1796800000005_create-voluntary-disclosures.ts.
// --------------------------------------------------------------------------

/**
 * Every ApplicationPreferences field and the application_preferences column
 * that stores it. `satisfies` makes the compiler reject a field with no
 * column (or a stray extra key), so the SQL below, which is built from this
 * map, cannot silently drop a field. Only these constant names are ever
 * spliced into SQL; every value goes in as a bind parameter.
 */
const APPLICATION_PREFERENCES_COLUMNS = {
  firstName: "first_name",
  middleName: "middle_name",
  lastName: "last_name",
  email: "email",
  phone: "phone",
  city: "city",
  linkedinUrl: "linkedin_url",
  githubUrl: "github_url",
  authorizedToWorkInUs: "authorized_to_work_in_us",
  requiresSponsorship: "requires_sponsorship",
  usCitizen: "us_citizen",
  canStartImmediately: "can_start_immediately",
  currentLocation: "current_location",
  willingToRelocate: "willing_to_relocate",
  officeDaysOk: "office_days_ok",
  maxTravelPercent: "max_travel_percent",
  salaryAsk: "salary_ask",
  fixedSalaryAskUsd: "fixed_salary_ask_usd",
  minAnnualSalaryUsd: "min_annual_salary_usd",
  optInNewsletters: "opt_in_newsletters",
  optInJobAlerts: "opt_in_job_alerts",
  optInSms: "opt_in_sms",
  optInWhatsapp: "opt_in_whatsapp",
  hasOutsideBusiness: "has_outside_business",
  hasNonCompete: "has_non_compete",
  hasGovernmentTiesOrConflicts: "has_government_ties_or_conflicts",
  backgroundCheckConsent: "background_check_consent",
  yearsOfExperience: "years_of_experience",
  skillRatings: "skill_ratings",
  aiToolsUsed: "ai_tools_used",
  howDidYouHearAboutUs: "how_did_you_hear_about_us",
  resumeUploadConsent: "resume_upload_consent",
  resumeChoiceConsent: "resume_choice_consent",
  submissionMode: "submission_mode",
} as const satisfies Record<keyof ApplicationPreferences, string>;

const APPLICATION_PREFERENCES_KEYS = Object.keys(
  APPLICATION_PREFERENCES_COLUMNS,
) as (keyof ApplicationPreferences)[];

const APPLICATION_PREFERENCES_SELECT = [
  "user_id",
  ...APPLICATION_PREFERENCES_KEYS.map((key) => APPLICATION_PREFERENCES_COLUMNS[key]),
  "created_at",
  "updated_at",
].join(", ");

type ApplicationPreferencesRow = Record<string, unknown> & {
  user_id: string;
  created_at: Date;
  updated_at: Date;
};

function mapApplicationPreferencesRow(
  row: ApplicationPreferencesRow,
): StoredApplicationPreferences {
  const fields: Record<string, unknown> = {};
  for (const key of APPLICATION_PREFERENCES_KEYS) {
    fields[key] = row[APPLICATION_PREFERENCES_COLUMNS[key]];
  }
  // pg already parses jsonb into an object and text[] into an array, and
  // returns integer/boolean/text columns as number/boolean/string/null, so
  // every column value is the wire type as-is. The table's CHECKs (see its
  // migration) guarantee the ranges and the submission_mode values.
  return {
    ...(fields as unknown as ApplicationPreferences),
    userId: row.user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Saves (or replaces) a user's application preferences: one current-state
 * row per user, every column overwritten, same as upsertSearchPreferences
 * and for the same reasons (one statement, so concurrent saves cannot race
 * into a duplicate; the route always sends the complete desired state).
 * The caller (src/application-preferences/routes.ts) must already have
 * validated every field. Never touches voluntary_disclosures.
 */
export async function upsertApplicationPreferences(
  userId: string,
  preferences: ApplicationPreferences,
): Promise<StoredApplicationPreferences> {
  const columns = APPLICATION_PREFERENCES_KEYS.map((key) => APPLICATION_PREFERENCES_COLUMNS[key]);
  const values = APPLICATION_PREFERENCES_KEYS.map((key) =>
    // Stringified explicitly: pg would turn a JS object into JSON anyway,
    // but being explicit keeps it from ever being sent as anything else.
    key === "skillRatings" ? JSON.stringify(preferences.skillRatings) : preferences[key],
  );
  const placeholders = APPLICATION_PREFERENCES_KEYS.map(
    (key, i) => `$${i + 2}${key === "skillRatings" ? "::jsonb" : ""}`,
  );
  const result = await getPool().query<ApplicationPreferencesRow>(
    `INSERT INTO application_preferences (user_id, ${columns.join(", ")})
     VALUES ($1, ${placeholders.join(", ")})
     ON CONFLICT (user_id) DO UPDATE SET
       ${columns.map((column) => `${column} = EXCLUDED.${column}`).join(",\n       ")},
       updated_at = now()
     RETURNING ${APPLICATION_PREFERENCES_SELECT}`,
    [userId, ...values],
  );
  return mapApplicationPreferencesRow(result.rows[0]);
}

/**
 * A user's saved application preferences, or null if they have never saved
 * any. `!== null` IS the "configured" signal for application preferences
 * (epic c02e645: the dashboard nudge and the "Apply for me" button key off
 * it). It is unrelated to search preferences, and saving voluntary
 * disclosures alone does not make it true.
 */
export async function findApplicationPreferences(
  userId: string,
): Promise<StoredApplicationPreferences | null> {
  const result = await getPool().query<ApplicationPreferencesRow>(
    `SELECT ${APPLICATION_PREFERENCES_SELECT} FROM application_preferences WHERE user_id = $1`,
    [userId],
  );
  return result.rows.length > 0 ? mapApplicationPreferencesRow(result.rows[0]) : null;
}

interface VoluntaryDisclosuresRow {
  user_id: string;
  race: string | null;
  gender: string | null;
  veteran_status: string | null;
  disability_status: string | null;
  pronouns: string | null;
  created_at: Date;
  updated_at: Date;
}

const VOLUNTARY_DISCLOSURES_SELECT =
  "user_id, race, gender, veteran_status, disability_status, pronouns, created_at, updated_at";

function mapVoluntaryDisclosuresRow(row: VoluntaryDisclosuresRow): StoredVoluntaryDisclosures {
  // Casts, not re-validation: the table's CHECKs only admit the listed
  // options (see its migration).
  return {
    userId: row.user_id,
    race: row.race as VoluntaryDisclosures["race"],
    gender: row.gender as VoluntaryDisclosures["gender"],
    veteranStatus: row.veteran_status as VoluntaryDisclosures["veteranStatus"],
    disabilityStatus: row.disability_status as VoluntaryDisclosures["disabilityStatus"],
    pronouns: row.pronouns as VoluntaryDisclosures["pronouns"],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Saves (or replaces) a user's voluntary disclosures. Every column is
 * overwritten. Does not require, create or touch an application_preferences
 * row.
 */
export async function upsertVoluntaryDisclosures(
  userId: string,
  disclosures: VoluntaryDisclosures,
): Promise<StoredVoluntaryDisclosures> {
  const result = await getPool().query<VoluntaryDisclosuresRow>(
    `INSERT INTO voluntary_disclosures (user_id, race, gender, veteran_status, disability_status, pronouns)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE SET
       race = EXCLUDED.race,
       gender = EXCLUDED.gender,
       veteran_status = EXCLUDED.veteran_status,
       disability_status = EXCLUDED.disability_status,
       pronouns = EXCLUDED.pronouns,
       updated_at = now()
     RETURNING ${VOLUNTARY_DISCLOSURES_SELECT}`,
    [
      userId,
      disclosures.race,
      disclosures.gender,
      disclosures.veteranStatus,
      disclosures.disabilityStatus,
      disclosures.pronouns,
    ],
  );
  return mapVoluntaryDisclosuresRow(result.rows[0]);
}

/** A user's saved voluntary disclosures, or null if they have none. */
export async function findVoluntaryDisclosures(
  userId: string,
): Promise<StoredVoluntaryDisclosures | null> {
  const result = await getPool().query<VoluntaryDisclosuresRow>(
    `SELECT ${VOLUNTARY_DISCLOSURES_SELECT} FROM voluntary_disclosures WHERE user_id = $1`,
    [userId],
  );
  return result.rows.length > 0 ? mapVoluntaryDisclosuresRow(result.rows[0]) : null;
}

/**
 * Permanently deletes a user's voluntary disclosures row, and nothing else:
 * their application_preferences row is left exactly as it was. Returns
 * whether a row existed. A real DELETE, not a soft delete, so the answers
 * are gone from the table (Nicole, git-bug 048f161 comment, 2026-12-07:
 * "a user can wipe just this sub-table").
 */
export async function deleteVoluntaryDisclosures(userId: string): Promise<boolean> {
  const result = await getPool().query("DELETE FROM voluntary_disclosures WHERE user_id = $1", [
    userId,
  ]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Whether userId has permanently dismissed the dashboard's
 * ApplicationPreferencesNudge via "No thanks" (ticket df4a5db) --
 * users.application_preferences_nudge_dismissed. Independent of
 * findApplicationPreferences: a user can dismiss this without ever saving
 * application preferences, and saving them later does not change it.
 * `false` for a userId with no users row too (there is no caller that can
 * reach this without an already-authenticated, already-existing user, but
 * treating a missing row as "not dismissed" is the same fail-open posture
 * the rest of this file uses for every other "has this user done X yet"
 * check).
 */
export async function findApplicationPreferencesNudgeDismissed(userId: string): Promise<boolean> {
  const result = await getPool().query<{ application_preferences_nudge_dismissed: boolean }>(
    "SELECT application_preferences_nudge_dismissed FROM users WHERE id = $1",
    [userId],
  );
  return result.rows.length > 0 ? result.rows[0].application_preferences_nudge_dismissed : false;
}

/**
 * Permanently dismisses the dashboard's ApplicationPreferencesNudge for
 * userId. Idempotent: dismissing an already-dismissed nudge is a no-op, not
 * an error, so the route can call this without first checking.
 */
export async function dismissApplicationPreferencesNudge(userId: string): Promise<void> {
  await getPool().query(
    "UPDATE users SET application_preferences_nudge_dismissed = true WHERE id = $1",
    [userId],
  );
}

/**
 * One row in ai_usage_events: what one Anthropic API call consumed (ticket
 * 838fca8). Called by createDbUsageRecorder
 * (src/integrations/anthropic/usage.ts), which wraps it in its own
 * catch-and-log -- so a failure here NEVER reaches resume analysis or
 * match scoring. This function itself is an ordinary query and rejects
 * normally; it is the recorder's job, not this file's, to swallow that.
 *
 * NO DOLLARS ARE WRITTEN, and there is no column for them. Cost is derived
 * on read from these token counts and the human-maintained price table in
 * src/integrations/anthropic/pricing.ts -- see the migration's header for
 * why a stored dollar figure would silently become a lie.
 *
 * Token counts are floored at 0 and rounded, because they come from a JSON
 * response rather than from this app: a negative or fractional count would
 * otherwise be a raw 23514/22P02 from Postgres on a path whose whole
 * purpose is to be unobtrusive.
 */
export async function recordAiUsageEvent(event: AiUsageEvent): Promise<void> {
  const count = (value: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  await getPool().query(
    `INSERT INTO ai_usage_events
       (occurred_at, feature, model, outcome, error_name,
        input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      event.occurredAt,
      event.feature,
      event.model,
      event.outcome,
      event.outcome === "ok" ? null : event.errorName,
      count(event.inputTokens),
      count(event.outputTokens),
      count(event.cacheCreationInputTokens),
      count(event.cacheReadInputTokens),
    ],
  );
}

/**
 * One model's recorded token totals across a SAMPLE of recent calls for
 * one feature (ticket 50c8135). Grouped by model because the four token
 * kinds are priced per model (src/integrations/anthropic/pricing.ts) and a
 * feature can legitimately be served by more than one -- every call sends
 * `fallbacks: "default"`, so a refused request can be answered by a
 * different model at different prices.
 */
export interface RecentFeatureUsage {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

/**
 * WHAT ONE CALL OF THIS FEATURE HAS RECENTLY COST, IN TOKENS -- the input
 * to "what will this sweep cost before it starts" (ticket 50c8135, using
 * the accounting ticket 838fca8 already records rather than inventing a
 * second one).
 *
 * A SAMPLE OF THE MOST RECENT `sampleSize` SUCCESSFUL CALLS, not all of
 * history and not a time window. Three reasons, in order of how much they
 * matter:
 *
 *  1. The estimate has to track what scoring costs NOW. Prompt shape,
 *     model, thinking effort and cache behaviour have all changed inside
 *     this project's lifetime; a lifetime average would quote a price the
 *     feature no longer charges.
 *  2. A time window ("the last 7 days") answers nothing for a user who
 *     has not run a search this week -- the common case for exactly the
 *     user whose backlog needs sweeping.
 *  3. It is bounded work on a table that only grows.
 *
 * outcome = 'ok' ONLY. An 'error' row is recorded with zero tokens (see
 * the ai_usage_events migration), which is the honest number for a failed
 * call but would drag a per-call average toward zero and understate the
 * estimate.
 *
 * NO user_id FILTER, because ai_usage_events has no user_id column -- see
 * that migration's "NO user_id COLUMN" section. So this is a per-call
 * average across every user's scoring calls on this server, which is the
 * right shape anyway: the thing being averaged is what one (resume, job)
 * scoring call costs, and that does not vary by whose resume it is.
 *
 * Returns an empty array when nothing has been recorded yet. Callers must
 * treat that as "no estimate available", never as zero dollars -- the same
 * distinction pricing.ts's usdForTokensOrNull draws for an unpriced model.
 */
export async function findRecentFeatureUsage(
  feature: string,
  sampleSize: number,
): Promise<RecentFeatureUsage[]> {
  const result = await getPool().query<{
    model: string;
    calls: number;
    input_tokens: string;
    output_tokens: string;
    cache_creation_input_tokens: string;
    cache_read_input_tokens: string;
  }>(
    `SELECT model,
            count(*)::int AS calls,
            sum(input_tokens) AS input_tokens,
            sum(output_tokens) AS output_tokens,
            sum(cache_creation_input_tokens) AS cache_creation_input_tokens,
            sum(cache_read_input_tokens) AS cache_read_input_tokens
       FROM (
         SELECT model, input_tokens, output_tokens,
                cache_creation_input_tokens, cache_read_input_tokens
           FROM ai_usage_events
          WHERE feature = $1 AND outcome = 'ok'
          ORDER BY occurred_at DESC, id DESC
          LIMIT $2
       ) recent
      GROUP BY model
      ORDER BY model`,
    [feature, sampleSize],
  );
  // sum() over integer columns returns bigint, which pg hands back as a
  // string to avoid a silent precision loss past 2^53. These totals are
  // token counts over at most `sampleSize` rows, nowhere near that, so
  // Number() is safe here -- but the cast has to be deliberate, not an
  // implicit one that would have concatenated strings in the arithmetic
  // that follows.
  return result.rows.map((row) => ({
    model: row.model,
    calls: row.calls,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cacheCreationInputTokens: Number(row.cache_creation_input_tokens),
    cacheReadInputTokens: Number(row.cache_read_input_tokens),
  }));
}

// --------------------------------------------------------------------------
// Tailored resumes (ticket e974eb6, epic 491aaa0): the reads the two
// tailoring endpoints need, and the one write that creates a row in
// `tailored_resumes` (ticket 64d0d83's table).
//
// EVERY FUNCTION BELOW TAKES `userId` AND FILTERS ON IT IN THE SQL, and
// that is this ticket's security property rather than a style choice:
// `tailored_resumes` has no user_id column of its own -- a row belongs to a
// user only through `applications.user_id` (and `resumes.user_id`) -- so a
// query here that forgot the join would hand one user another user's job
// posting, resume bytes, or tailored file. Same per-user ownership pattern
// as markApplicationNotInterested and the resume-management section above,
// and the same posture at the route: "belongs to someone else" and "does
// not exist" are the same 404.
// --------------------------------------------------------------------------

/**
 * The job description to tailor TOWARDS, for one of `userId`'s own
 * applications.
 *
 * Returns null when the application does not exist for this user.
 * `jobDescription` is null when it exists but has no `application_postings`
 * snapshot -- a distinct outcome, and a real one: applications created
 * before that table existed have no description and never will (see
 * findUnscoredScorePairsForUser's own note on the same join), so the route
 * refuses those explicitly instead of spending the most expensive call in
 * the app on an empty posting.
 */
export async function findTailoringJobDescriptionForUser(
  userId: string,
  applicationId: string,
): Promise<{ applicationId: string; jobDescription: string | null } | null> {
  const result = await getPool().query<{ id: string; description: string | null }>(
    `SELECT a.id AS id, p.description AS description
       FROM applications a
       LEFT JOIN application_postings p ON p.application_id = a.id
      WHERE a.id = $1 AND a.user_id = $2`,
    [applicationId, userId],
  );
  if (result.rows.length === 0) return null;
  return {
    applicationId: result.rows[0].id,
    jobDescription: result.rows[0].description,
  };
}

/**
 * SAVES A JOB DESCRIPTION THE USER TYPED (or pasted) ONTO ONE OF THEIR OWN
 * APPLICATIONS -- ticket b42b56b, and the one write in this file that puts
 * a human's text into `application_postings`.
 *
 * -----------------------------------------------------------------------
 * WHY THIS TABLE, WHICH IS THE WHOLE TICKET
 * -----------------------------------------------------------------------
 *
 * Nicole's own decision, 2026-12-29: "the regular apps dont show JDs, so
 * these ones dont need to either... wherever we store the others, lets just
 * do that." The others are here. And this is not merely the matching
 * convention -- it IS the payoff: scoring and tailoring are gated on the
 * PRESENCE OF A ROW IN THIS TABLE and nothing else
 * (findUnscoredScorePairsForUser INNER JOINs it,
 * findTailoringJobDescriptionForUser LEFT JOINs it and 409s on a null,
 * findApplicationIdsWithPostings answers `hasPosting` from it). An
 * email-imported application has no row here, which is exactly what
 * `c7015f7`'s two-tier split means in storage terms. Writing one promotes
 * it. The storage choice and the promotion are the same fact.
 *
 * -----------------------------------------------------------------------
 * WHAT THIS MAKES TRUE THAT MIGRATION 1797700000000 SAID WAS NOT
 * -----------------------------------------------------------------------
 *
 * That migration's header argues against a description column on
 * `applications` partly because "Mixing them invites a future 'the user
 * edited the description' shape that must not exist", and describes this
 * table as "an immutable snapshot of what a source said on one day...
 * written once ... never updated". This function is that shape, placed
 * where Nicole asked for it rather than where that header forbade it --
 * so state the delta plainly instead of leaving a reader to find the
 * contradiction:
 *
 *  - A row here no longer means "a source said this on this day". It means
 *    "this is the posting text we hold for this application", which is what
 *    every reader of it actually wants and what every reader already does
 *    with it. No reader distinguishes the two, and none has to: the scoring
 *    prompt and the tailoring prompt send the text, not its provenance.
 *  - `captured_at` IS updated here, against that header's "Never updated".
 *    Its documented purpose is "how stale is the text we would re-score
 *    against", and leaving a years-old timestamp beside text typed a minute
 *    ago answers that question wrongly. Updating it keeps the column honest
 *    at the cost of making the comment stale; the comment is corrected
 *    here rather than silently diverged from.
 *
 * -----------------------------------------------------------------------
 * WHAT IT DOES NOT TOUCH, AND WHY THAT MATTERS
 * -----------------------------------------------------------------------
 *
 * ONLY `description` AND `captured_at`. location/location_type/pay_type/
 * commitment/salary_range_* are left exactly as they are -- NULL on a row
 * this function creates, untouched on a row live search created. A user
 * pasting a description is answering one question, and inventing values
 * for six others from the same paste is the fabrication
 * `ScorableJob`'s own doc comment refuses on the read side.
 *
 * NO STATUS EVENT, NO `origin` CHANGE. Same reasoning the ed55128 upgrade
 * path gives for both: where a row came from did not change when what it
 * knows did, and appending an event would rewrite a history the user owns.
 *
 * NOTHING IS RE-SCORED HERE. The application becomes a candidate for the
 * re-score sweep (src/search/missingScores.ts, "has a posting, has no score
 * row"), which runs after the user's next search. Scoring on save is
 * deliberately out of this ticket's scope -- it spends money on a schedule
 * nobody asked for.
 *
 * -----------------------------------------------------------------------
 * SHAPE, OWNERSHIP AND THE CONFLICT
 * -----------------------------------------------------------------------
 *
 * `INSERT ... SELECT ... WHERE a.user_id = $2`, not a check-then-insert:
 * ownership is enforced inside the one statement, so an id belonging to
 * someone else cannot be written to at all and reports exactly the same
 * `not_found` as an id that does not exist (same posture as
 * markApplicationNotInterested and every other per-user write here). A
 * foreign-key violation (23503) is therefore unreachable by a wrong user
 * and reachable only by the delete-concurrently race, which the caller
 * maps to the same 404 -- see the route.
 *
 * `ON CONFLICT (application_id) DO UPDATE` is what makes EDITING work, and
 * editing is an acceptance criterion in its own right ("a user who pastes
 * the wrong thing can fix it"), not a bonus. It is also the only path by
 * which a live-search snapshot's description is ever overwritten; that is
 * intended -- the user looking at the row is a better authority on what
 * the posting says than a scrape from an arbitrary earlier day.
 *
 * THE TEXT IS SANITIZED, NOT TRUSTED. toJsonbSafeText strips NUL (which
 * Postgres `text` cannot hold at all) and replaces lone surrogates, exactly
 * as every source-derived snapshot string in this file already is -- a
 * pasted description is third-party text that arrived through a recruiter's
 * email or an employer's page, and `fdeb402` already paid for learning what
 * an unsanitized NUL costs on the import path. LENGTH is the caller's
 * business (see the route's MAX_JOB_DESCRIPTION_LENGTH); this layer's job
 * is the characters Postgres itself refuses.
 *
 * IT IS NEVER LOGGED, HERE OR ANYWHERE. A job description that arrived by
 * email is third-party content and the thread around it carries a
 * recruiter's name and signature. Nothing in this function logs, and the
 * route logs only the application id and the length.
 */
export async function saveApplicationJobDescriptionForUser(
  userId: string,
  applicationId: string,
  description: string,
): Promise<{ ok: true } | { ok: false; reason: "not_found" }> {
  const result = await getPool().query(
    `INSERT INTO application_postings (application_id, description)
     SELECT a.id, $3
       FROM applications a
      WHERE a.id = $1 AND a.user_id = $2
     ON CONFLICT (application_id) DO UPDATE
        SET description = EXCLUDED.description,
            captured_at = now()`,
    [applicationId, userId, toJsonbSafeText(description)],
  );
  return (result.rowCount ?? 0) === 1 ? { ok: true } : { ok: false, reason: "not_found" };
}

/**
 * One of `userId`'s own resumes WITH ITS BYTES, for the tailoring round
 * trip. Null when it does not exist for this user.
 *
 * Separate from listResumesForUser rather than a flag on it, for the
 * reason Resume's own doc comment gives: file_bytes leaves this module
 * only where a caller genuinely needs the file, so an ordinary list never
 * drags N resumes through memory.
 */
export async function findResumeFileForUser(
  userId: string,
  resumeId: string,
): Promise<{ id: string; name: string; fileName: string; fileBytes: Buffer } | null> {
  const result = await getPool().query<{
    id: string;
    name: string;
    file_name: string;
    file_bytes: Buffer;
  }>(
    `SELECT id, name, file_name, file_bytes
       FROM resumes
      WHERE id = $1 AND user_id = $2`,
    [resumeId, userId],
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return { id: row.id, name: row.name, fileName: row.file_name, fileBytes: row.file_bytes };
}

/**
 * Everything the SCORE PROJECTION needs for one (application, resume)
 * pair of `userId`'s (ticket 218d9d9): the posting snapshot to score
 * BOTH documents against.
 *
 * ==========================================================================
 * THE BEFORE NUMBER USED TO BE READ HERE. TICKET ff3402d TOOK IT OUT.
 * ==========================================================================
 *
 * This function used to join `application_resume_scores` and return that
 * row's `match_score` and `component_scores` as the projection's "before",
 * under a comment that said in capitals "THE BEFORE NUMBER IS READ, NEVER
 * RECOMPUTED" and justified it as keeping the endpoint to one AI call.
 * That was the defect ticket ff3402d exists to fix, and the saving was
 * real but was being paid for by the user:
 *
 *  - The stored row is a SINGLE SAMPLE of a non-deterministic judge, taken
 *    at some earlier moment, and the projected number is another single
 *    sample taken now. The dialog rendered the pair as a delta and
 *    attributed all of it to the user's edits. 35868e6 measured the scorer
 *    fifteen times over byte-identical bytes: 32% of pairings show a drop
 *    on a document that did not change (see SCORE_NOISE_FLOOR in
 *    packages/shared for the whole table).
 *  - The stored row can also predate a prompt, a rubric, a model or a
 *    weighting change -- 5d0c45f replaced the holistic `matchScore` with
 *    four weighted components mid-project -- so the two numbers need not
 *    even have been produced by the same scorer.
 *
 * So the route now scores the ORIGINAL document itself, in the same
 * request and through the same client as the tailored one, and this
 * function answers only the question it can answer from the database.
 * `saveJobScore`'s rows still exist and the dashboard still reads them;
 * they are simply not the tailoring dialog's "before" any more.
 *
 * THE SAME POSTING FIELDS BOTH SCORING CALLS SEE, which is what makes the
 * two numbers comparable: `a.role`/`a.company` plus the
 * `application_postings` snapshot, assembled exactly as
 * findUnscoredScorePairsForUser above assembles them, and returned in that
 * function's own loosely-typed `posting` shape so the one narrowing
 * function (src/search/missingScores.ts's toScorableJob) serves both. A
 * LEFT JOIN, not an inner one: an application with no snapshot must be
 * distinguishable from an application that is not this user's, because the
 * route answers the first with 409 and the second with 404.
 *
 * OWNERSHIP IS ON THE APPLICATION (`a.user_id = $1`). The second ownership
 * clause this function used to carry -- `r.user_id = $1` on a `resumes`
 * join -- existed ONLY to stop another user's resumeId reaching that
 * user's stored score through the score join. With the score join gone
 * there is nothing for it to protect, and nothing here reads the resume at
 * all: the route fetches the bytes through findResumeFileForUser, which
 * filters by user and 404s, and no caller can get resume-derived data out
 * of this function. The `resumeId` PARAMETER went with it for the same
 * reason -- a function that takes an id it never reads invites the next
 * reader to assume something about that id was checked here.
 */
export async function findScoreProjectionInputsForUser(
  userId: string,
  applicationId: string,
): Promise<{
  applicationId: string;
  /** Null when the application has no `application_postings` snapshot. */
  posting: UnscoredScorePair["posting"] | null;
} | null> {
  const result = await getPool().query<{
    application_id: string;
    // Nullable: see UnscoredScorePair.posting.title (ticket b42b56b).
    title: string | null;
    company: string;
    description: string | null;
    location: string | null;
    location_type: string | null;
    pay_type: string | null;
    commitment: string | null;
  }>(
    `SELECT a.id AS application_id,
            a.role AS title,
            a.company AS company,
            p.description AS description,
            p.location AS location,
            p.location_type AS location_type,
            p.pay_type AS pay_type,
            p.commitment AS commitment
       FROM applications a
       LEFT JOIN application_postings p ON p.application_id = a.id
      WHERE a.id = $2 AND a.user_id = $1`,
    [userId, applicationId],
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    applicationId: row.application_id,
    posting:
      row.description === null
        ? null
        : {
            title: row.title,
            company: row.company,
            description: row.description,
            // NULL means "the source stated nothing" -- mapped to absent,
            // not to "", for the reason findUnscoredScorePairsForUser's
            // own comment gives (the prompt prints "not stated").
            ...(row.location === null ? {} : { location: row.location }),
            ...(row.location_type === null ? {} : { locationType: row.location_type }),
            ...(row.pay_type === null ? {} : { payType: row.pay_type }),
            ...(row.commitment === null ? {} : { commitment: row.commitment }),
          },
  };
}

// --------------------------------------------------------------------------
// The offered-edits ceiling carrier (`tailored_resume_score_ceilings`,
// migration 1799400000000, ticket 6809999).
//
// WHY A TABLE AT ALL: the number is measured by the score-projection
// request and needed by the NEXT request (generate), which is the one that
// creates the row it belongs on. See the migration's header -- it also
// records why the client is not trusted to carry the number back, and why
// the fingerprints are stored alongside it.
//
// SAME OWNERSHIP POSTURE AS THE REST OF THIS SECTION: neither function
// trusts its caller to have checked anything. `userId` is filtered on in
// SQL, through BOTH parents, so a write cannot create a row for someone
// else's application and a read cannot return one.
// --------------------------------------------------------------------------

/**
 * One offered-edit, as stored in `offered_suggestions`: an opaque
 * fingerprint, never the edit itself. Produced by `suggestionFingerprint`
 * in src/resumes/tailored-routes.ts, which owns its definition -- this
 * layer only moves the strings.
 */
export type OfferedSuggestionFingerprint = string;

export interface SaveTailoredScoreCeilingInput {
  userId: string;
  applicationId: string;
  resumeId: string;
  /** 0-100, as the scorer returned it. Never null: no number, no row. */
  ceilingScore: number;
  /** One per edit the scored document was built from. */
  offeredSuggestions: readonly OfferedSuggestionFingerprint[];
}

/**
 * Records the ceiling the score-projection request just measured, so the
 * generate request that follows can copy it onto the row it creates.
 *
 * OVERWRITES IN PLACE for a pair that already has one -- an older ceiling
 * for the same (application, resume) is strictly staler, and the generate
 * path's fingerprint check (not recency) is what decides whether the stored
 * one actually describes the file being written.
 *
 * `INSERT ... SELECT` RATHER THAN `INSERT ... VALUES`, so ownership of BOTH
 * parents is a condition of the write itself: the row materialises only if
 * `applications` and `resumes` each have a row with that id AND this
 * user's. A mismatched pair writes nothing and returns false, which the
 * caller treats the way every other not-found in this section is treated.
 * Nothing here can be made to point at another user's application.
 *
 * Returns whether a row was written. The caller logs rather than fails on
 * false: a missing ceiling costs a label, and the projection the user asked
 * for is already in hand.
 */
export async function saveTailoredScoreCeiling(
  input: SaveTailoredScoreCeilingInput,
): Promise<boolean> {
  const result = await getPool().query(
    `INSERT INTO tailored_resume_score_ceilings
       (application_id, resume_id, ceiling_score, offered_suggestions, measured_at)
     SELECT a.id, r.id, $4, $5::jsonb, now()
       FROM applications a, resumes r
      WHERE a.id = $2 AND a.user_id = $1
        AND r.id = $3 AND r.user_id = $1
     ON CONFLICT (application_id, resume_id) DO UPDATE
        SET ceiling_score = EXCLUDED.ceiling_score,
            offered_suggestions = EXCLUDED.offered_suggestions,
            measured_at = EXCLUDED.measured_at`,
    [
      input.userId,
      input.applicationId,
      input.resumeId,
      input.ceilingScore,
      JSON.stringify([...input.offeredSuggestions]),
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export interface TailoredScoreCeiling {
  /** 0-100. */
  ceilingScore: number;
  /**
   * The fingerprints of every edit the scored document was built from.
   * Typed as the strings this app writes; the column asserts no shape, so
   * a non-string entry from some other writer is filtered out on read
   * rather than trusted -- an unrecognisable fingerprint can only ever fail
   * to match, which is the safe direction.
   */
  offeredSuggestions: OfferedSuggestionFingerprint[];
}

/**
 * The ceiling last measured for one of `userId`'s own (application, resume)
 * pairs, or null when there is none.
 *
 * Null is the ordinary case, not an error: the user may have generated
 * without ever opening the projection dialog.
 */
export async function findTailoredScoreCeiling(
  userId: string,
  applicationId: string,
  resumeId: string,
): Promise<TailoredScoreCeiling | null> {
  const result = await getPool().query<{
    ceiling_score: number;
    offered_suggestions: unknown;
  }>(
    `SELECT c.ceiling_score, c.offered_suggestions
       FROM tailored_resume_score_ceilings c
       JOIN applications a ON a.id = c.application_id
       JOIN resumes r ON r.id = c.resume_id
      WHERE c.application_id = $2 AND c.resume_id = $3
        AND a.user_id = $1 AND r.user_id = $1`,
    [userId, applicationId, resumeId],
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  const offered = Array.isArray(row.offered_suggestions) ? row.offered_suggestions : [];
  return {
    ceilingScore: row.ceiling_score,
    offeredSuggestions: offered.filter((entry): entry is string => typeof entry === "string"),
  };
}

/** Every column of the row shape below, in order. Listed once: the insert
 * selects them bare, the ownership-joined read prefixes each with the
 * table alias, and neither can drift from the other. `file_bytes` is
 * deliberately absent -- see TailoredResume's doc comment. */
const TAILORED_RESUME_COLUMNS = [
  "id",
  "application_id",
  "resume_id",
  "origin",
  "file_name",
  "content_type",
  "file_size",
  "match_score",
  // NOT a second spelling of match_score -- see TailoredResume's doc
  // comment and migration 1799400000000's header (ticket 6809999).
  "offered_edits_ceiling_score",
  "is_current",
  "created_at",
  "approved_changes",
] as const;
const TAILORED_RESUME_SELECT = TAILORED_RESUME_COLUMNS.join(", ");

interface TailoredResumeRow {
  id: string;
  application_id: string;
  resume_id: string;
  origin: string;
  file_name: string;
  content_type: string;
  file_size: number;
  match_score: number | null;
  offered_edits_ceiling_score: number | null;
  is_current: boolean;
  created_at: Date;
  approved_changes: unknown;
}

function mapTailoredResumeRow(row: TailoredResumeRow): TailoredResume {
  return {
    id: row.id,
    applicationId: row.application_id,
    resumeId: row.resume_id,
    origin: row.origin as TailoredResumeOrigin,
    fileName: row.file_name,
    contentType: row.content_type,
    fileSize: row.file_size,
    matchScore: row.match_score,
    offeredEditsCeilingScore: row.offered_edits_ceiling_score,
    isCurrent: row.is_current,
    createdAt: row.created_at,
    approvedChanges: row.approved_changes,
  };
}

export interface InsertTailoredResumeInput {
  userId: string;
  applicationId: string;
  resumeId: string;
  origin: TailoredResumeOrigin;
  fileName: string;
  contentType: string;
  fileBytes: Buffer;
  /** Written to the shape-free jsonb column. See TailoredResume.approvedChanges. */
  approvedChanges: unknown;
  /**
   * The offered-edits CEILING to freeze onto this row, or null when there
   * is none to freeze (ticket 6809999). REQUIRED, not optional-with-a-null-
   * default: `match_score` is the column this could be mistaken for, and a
   * caller that forgets this one must be told by the compiler rather than
   * silently writing the honest-looking NULL that makes a missing projection
   * indistinguishable from a refused one.
   *
   * NEVER `match_score`. That column means "this file, scored", has never
   * been written, and this ticket pins that it stays unwritten -- see
   * TailoredResume.offeredEditsCeilingScore and migration 1799400000000.
   */
  offeredEditsCeilingScore: number | null;
}

/**
 * Stores a tailored file as the application's CURRENT attempt, and returns
 * the row. Null when the application is no longer one of `userId`'s own
 * (deleted, or never theirs) -- the same not-found outcome the route maps
 * to a 404.
 *
 * TWO STATEMENTS IN ONE TRANSACTION, NOT ONE CLEVER UPDATE, and this is the
 * trap the migration's header spells out at length:
 * `tailored_resumes_one_current_per_application` is a partial unique INDEX,
 * not a constraint, so it cannot be deferred and is checked row by row in
 * whatever order Postgres happens to process them. `UPDATE ... SET
 * is_current = (id = $new)` therefore fails with a duplicate key -- ticket
 * 64d0d83's reviewer ran exactly that against this exact index. Clearing
 * every existing row first and inserting afterwards means the index never
 * sees two true rows at once.
 *
 * The ownership check is `SELECT ... FOR UPDATE` on the APPLICATION row
 * rather than a plain SELECT, and it does double duty: it is the
 * authorisation check, and it serialises two concurrent generates for the
 * same application, which would otherwise race between the clear and the
 * insert and surface as a unique violation to whichever lost.
 */
export async function insertCurrentTailoredResume(
  input: InsertTailoredResumeInput,
): Promise<TailoredResume | null> {
  const client = await getPool().connect();
  // See isConnectionFailure's doc comment (ticket 32b0e78): a client whose
  // query timed out must be destroyed, not returned to the idle set.
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");

    const owned = await client.query<{ id: string }>(
      "SELECT id FROM applications WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [input.applicationId, input.userId],
    );
    if (owned.rows.length === 0) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query(
      "UPDATE tailored_resumes SET is_current = false WHERE application_id = $1 AND is_current",
      [input.applicationId],
    );

    const inserted = await client.query<TailoredResumeRow>(
      // `match_score` IS ABSENT FROM THIS COLUMN LIST ON PURPOSE and is the
      // only write path this table has: that is what "match_score is never
      // written" means operationally (ticket e974eb6's gap, pinned by
      // 6809999). `offered_edits_ceiling_score` is a DIFFERENT column with
      // a different meaning -- see InsertTailoredResumeInput's field.
      `INSERT INTO tailored_resumes
         (application_id, resume_id, origin, approved_changes, file_name, content_type,
          file_size, file_bytes, offered_edits_ceiling_score, is_current)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, true)
       RETURNING ${TAILORED_RESUME_SELECT}`,
      [
        input.applicationId,
        input.resumeId,
        input.origin,
        JSON.stringify(input.approvedChanges),
        input.fileName,
        input.contentType,
        input.fileBytes.length,
        input.fileBytes,
        input.offeredEditsCeilingScore,
      ],
    );
    await client.query("COMMIT");
    return mapTailoredResumeRow(inserted.rows[0]);
  } catch (err) {
    // See src/applications/delete.ts's deleteApplication for the full
    // reasoning (ticket 32b0e78) and isConnectionFailure's doc comment for
    // the rule: decide from the ORIGINAL error first; skip ROLLBACK when it
    // is already a connection failure, otherwise let a ROLLBACK that fails
    // with one decide instead. A failed ROLLBACK must not mask the
    // original error as the one THROWN, which is why it is still `err`
    // below.
    if (isConnectionFailure(err)) {
      releaseError = err;
    } else {
      await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
        if (isConnectionFailure(rollbackErr)) {
          releaseError = rollbackErr;
        }
      });
    }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

/**
 * The current tailored attempt for one of `userId`'s own applications,
 * without its bytes. Null when there is none, or when the application is
 * not theirs.
 */
export async function findCurrentTailoredResumeForUser(
  userId: string,
  applicationId: string,
): Promise<TailoredResume | null> {
  const result = await getPool().query<TailoredResumeRow>(
    `SELECT ${TAILORED_RESUME_COLUMNS.map((column) => `t.${column}`).join(", ")}
       FROM tailored_resumes t
       JOIN applications a ON a.id = t.application_id
      WHERE t.application_id = $1 AND a.user_id = $2 AND t.is_current`,
    [applicationId, userId],
  );
  return result.rows.length > 0 ? mapTailoredResumeRow(result.rows[0]) : null;
}

/**
 * The same row's FILE, for the download route. Same ownership join.
 *
 * Also returns the owning application's `company` and `role` (ticket
 * 3387ba3) -- not because the file needs them, but because the download
 * route's Content-Disposition filename does: the stored `file_name` is the
 * same string for every tailoring attempt made against one resume (see
 * `tailoredFileName` in tailored-routes.ts), which is exactly why Nicole
 * cannot tell her downloads apart. `role` is nullable (ticket a4a782c --
 * an email-imported application can be certain of the employer and never
 * learn a title); `company` is NOT NULL at the column but is still
 * defended against being empty in tailored-routes.ts, since nothing
 * enforces non-empty and an imported row is the path most likely to carry
 * unusual data.
 */
export async function findCurrentTailoredResumeFileForUser(
  userId: string,
  applicationId: string,
): Promise<{
  fileName: string;
  contentType: string;
  fileBytes: Buffer;
  company: string;
  role: string | null;
} | null> {
  const result = await getPool().query<{
    file_name: string;
    content_type: string;
    file_bytes: Buffer;
    company: string;
    role: string | null;
  }>(
    `SELECT t.file_name, t.content_type, t.file_bytes, a.company, a.role
       FROM tailored_resumes t
       JOIN applications a ON a.id = t.application_id
      WHERE t.application_id = $1 AND a.user_id = $2 AND t.is_current`,
    [applicationId, userId],
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    fileName: row.file_name,
    contentType: row.content_type,
    fileBytes: row.file_bytes,
    company: row.company,
    role: row.role,
  };
}

/**
 * ONE SPECIFIC tailored attempt's FILE, by its own `tailored_resumes.id`,
 * for ApplyBot's attach path (ticket `a15cda7`).
 *
 * This is the function that made a tailored resume attachable at all. Until
 * it existed, submission/index.ts's `loadResumeFile` could resolve only
 * `resumes.id`, so a user who answered the resume question with the file
 * tailored for the posting -- the option offered FIRST, and often the
 * recommended one -- reached ./applybot/submission/fill.ts's attach step
 * with an id that is not in that table, and the job failed pre-submit with
 * her answers already typed into the employer's live form.
 *
 * BY ID, NOT BY `is_current`, and the distinction is the whole reason this
 * is not `findCurrentTailoredResumeFileForUser` (above) with a different
 * return shape:
 *
 *  - WHICH row to send is decided in submission/index.ts, by equality
 *    against the stored answer, and that decision already requires the
 *    current row (`answeredResumeChoice`). Re-deciding it here would put
 *    the staleness rule in two places, and the second copy would be the one
 *    with no test naming it.
 *  - The id is what makes "the file she chose" checkable. The
 *    application-scoped query answers "whatever is current NOW", which is a
 *    different question and the wrong one once a plan has been recorded
 *    naming an id.
 *
 * SCOPED TO THE APPLICATION AS WELL AS THE USER, with both in the SQL. The
 * user clause is this section's security property (see its header: a
 * `tailored_resumes` row belongs to a user only through
 * `applications.user_id`). The APPLICATION clause is a second, narrower
 * one that matters for a reason peculiar to this table: a tailored resume
 * is written AGAINST one posting and its text names that employer, so
 * attaching one of this user's own tailored files to a DIFFERENT
 * employer's form would send a document mentioning the wrong company.
 * Nothing can currently ask for that -- the answer is matched against this
 * application's own current attempt -- so the clause is defence in depth
 * rather than a fix; it costs one indexed comparison and removes a whole
 * class of future caller error.
 *
 * Returns the content type from the SAME ROW as the bytes, which is why
 * this needs one query where the base-resume path needs two: a tailored
 * attempt is immutable once written (a retailoring is a new row that
 * supersedes it), so there is no "replaced between plan and fill" case to
 * re-read it for.
 */
export async function findTailoredResumeFileForUser(
  userId: string,
  applicationId: string,
  tailoredResumeId: string,
): Promise<{ fileName: string; contentType: string; fileBytes: Buffer } | null> {
  const result = await getPool().query<{
    file_name: string;
    content_type: string;
    file_bytes: Buffer;
  }>(
    `SELECT t.file_name, t.content_type, t.file_bytes
       FROM tailored_resumes t
       JOIN applications a ON a.id = t.application_id
      WHERE t.id = $1 AND t.application_id = $2 AND a.user_id = $3`,
    [tailoredResumeId, applicationId, userId],
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    fileName: row.file_name,
    contentType: row.content_type,
    fileBytes: row.file_bytes,
  };
}
