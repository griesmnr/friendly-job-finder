import type {
  ApplicationPreferences,
  ApplicationStatus,
  LevelFit,
  MatchScoreComponents,
  PostingClickSurface,
  StatusEventSource,
  VoluntaryDisclosures,
} from "@friendly-job-finder/shared";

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

/**
 * WHERE AN APPLICATION CAME FROM (ticket ed55128, epic c7015f7 section 1).
 * Mirrors the applications_origin_check CHECK constraint -- see migration
 * 1798000000000's header, which carries the full argument; the short version:
 *
 *  - "app": the app or its user put this record here. Live search
 *    (createApplicationFromSearch), the user's own POST /applications
 *    (createApplication), or the tracker import. DELIBERATELY COARSE: no
 *    finer value is true of every row that existed before the column did,
 *    and the search-vs-manual split can still be derived later from
 *    status_events.source if anything ever needs it.
 *  - "email": found by scanning the user's mailbox (epic c7015f7's importer).
 *
 * THIS IS PROVENANCE, NOT CAPABILITY. It does not say whether an application
 * can be scored or tailored -- that is `EXISTS (SELECT 1 FROM
 * application_postings WHERE application_id = ...)`, which is already false
 * for every hand-typed application too, and which an upgraded imported
 * application makes TRUE while keeping origin = 'email' forever. Reading this
 * column to decide what a row can do is wrong in both directions at once;
 * the migration header spells out how.
 *
 * Lives here rather than in packages/shared because nothing on the wire
 * carries it yet: GET /applications's response shape is untouched by this
 * ticket, and the UI treatment of imported rows is its own ticket. When that
 * ticket needs it client-side, it moves to packages/shared the way
 * StatusEventSource did -- and adding a value here still does not widen the
 * CHECK, which needs its own migration.
 */
export type ApplicationOrigin = "app" | "email";

export const APPLICATION_ORIGINS: readonly ApplicationOrigin[] = ["app", "email"];

export function isApplicationOrigin(value: string): value is ApplicationOrigin {
  return (APPLICATION_ORIGINS as readonly string[]).includes(value);
}

export interface Application {
  id: string;
  userId: string;
  company: string;
  /**
   * The job title, or NULL when the application is known but its title is
   * not (ticket a4a782c, migration 1798200000000).
   *
   * NULL is reachable from exactly one place: the email import, where the
   * classifier can be certain an application was made and certain of the
   * employer while the email never names a job title -- 42 of the 53
   * unresolved messages on Nicole's real import, seventeen at confidence
   * 100. Tracking those is worth more than their titles are. A searched or
   * manually-created application always has one.
   *
   * It is NULL and not a placeholder deliberately: see the migration header
   * for the full argument, but the short form is that a placeholder is equal
   * to itself and would MERGE two no-role applications at one employer under
   * the dedup rule, and is indistinguishable from a user who typed that
   * exact title. Compare roles only through sameApplication in
   * src/validation/applicationMatchKey.ts, which refuses to match a null
   * against anything.
   */
  role: string | null;
  notes: string | null;
  /**
   * The posting's original URL, or null when the source had none (the
   * tracker-import script's "NO_URL" case -- see
   * apps/api/scripts/import-tracker.ts). Originally used only as a match
   * key for that script; as of ticket f33049c it's also read by
   * apps/web's "Apply manually" button (DashboardPage.tsx), which opens it
   * in a new tab -- treat it as untrusted external data (it comes from
   * job-board fetchers and the tracker import, unvalidated by scheme) if
   * anything else here starts rendering or redirecting on it too.
   */
  jobUrl: string | null;
  /** See ApplicationOrigin above: provenance, never capability. */
  origin: ApplicationOrigin;
  createdAt: Date;
  // NO MATCH-SCORING FIELDS HERE ANY MORE (ticket 2b94cb8, epic 2876bb5).
  // matchScore/rationale/levelFit/levelFitNote/strengths/gaps used to live
  // on this type, mirroring six nullable columns on `applications`. They
  // now live in their own table, one row per (application, resume) pair --
  // see ApplicationResumeScore below and the
  // create-application-resume-scores migration. An application has N
  // scores, one per resume the user has checked for scoring, not one.
}

/**
 * One of the user's CHECKED resumes (resumes.selected_for_scoring) paired
 * with this application's score against it -- ticket 2b94cb8, epic
 * 2876bb5's structural change.
 *
 * READ THE NULL CONTRACT CAREFULLY, it is the whole point of this type:
 *
 *  - An entry EXISTS for every resume the user currently has checked,
 *    whether or not that pair has ever been scored. That is what lets the
 *    dashboard render one bar per checked resume (epic decision 8: Bars)
 *    including the not-yet-scored ones, without a second round trip to
 *    find out what the checked set even is.
 *  - Every score field (and scoredAt) is null TOGETHER when this pair
 *    has no row in application_resume_scores yet: scoring has not run, or
 *    it ran and gave up. That is "pending", and it is the ONLY null state
 *    -- the table's own columns are all NOT NULL, so a stored score is
 *    never partially null (see the migration's header).
 *  - NEVER treat matchScore as falsy-means-unscored. 0 is a real,
 *    valid score (the range is 0-100), and `!matchScore` would conflate a
 *    genuine 0 with pending -- the exact distinction ticket 12f2508
 *    established for the dashboard's sort and badge, preserved here.
 */
export interface ApplicationResumeScore {
  resumeId: string;
  /** The user's own label for this resume (resumes.name, ticket 63b9edb). */
  resumeName: string;
  /** 0-100, or null when this pair is not scored yet. Derived from `components`. */
  matchScore: number | null;
  /**
   * The four sub-scores `matchScore` was derived from (ticket 5d0c45f),
   * or null when this pair is not scored yet.
   *
   * Null for one further reason the other fields here cannot be: this is
   * read out of a jsonb column with no CHECK behind it, so
   * mapJoinedScoreRow shape-checks it and maps a malformed value to null
   * rather than passing it on. "Null" therefore means "nothing to show
   * here", which is how every reader already treats it.
   */
  components: MatchScoreComponents | null;
  rationale: string | null;
  levelFit: LevelFit | null;
  levelFitNote: string | null;
  strengths: string[] | null;
  gaps: string[] | null;
  /** When this score was produced; null when this pair is not scored yet. */
  scoredAt: Date | null;
}

/**
 * A user's Google grant, WITHOUT the tokens themselves.
 *
 * This is the type everything that merely wants to know "is Gmail
 * connected, and with what permissions" gets back. It deliberately carries
 * no token material at all -- `hasRefreshToken` is a boolean, not the
 * token -- following the same rule the old magic-link row type followed:
 * the less a credential travels through application code, response bodies
 * and log lines, the smaller the chance of it ending up somewhere it
 * shouldn't. The one caller that genuinely needs plaintext tokens (revoking
 * a grant) asks for them explicitly through readGoogleTokens().
 */
export interface GoogleConnection {
  userId: string;
  /** Google's stable `sub` claim for the account that granted access. */
  googleSubject: string;
  /** Whether a refresh token is stored, i.e. whether access can outlive the hour. */
  hasRefreshToken: boolean;
  /** null when Google did not say; treat as "may already be expired". */
  accessTokenExpiresAt: Date | null;
  /** Space-delimited list of what Google actually granted. */
  scope: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The decrypted tokens for one user's Google grant.
 *
 * Returned only by readGoogleTokens(), which exists for the two operations
 * that cannot be done without the real credential: telling Google to revoke
 * the grant, and exchanging the refresh token for a fresh access token
 * (src/integrations/google/access-token.ts). Nothing may log, serialise into
 * a response, or persist a value of this type.
 */
export interface GoogleTokens {
  accessToken: string;
  refreshToken: string | null;
  /**
   * When the access token above stops working, or null when Google never
   * said.
   *
   * Carried alongside the tokens -- rather than making the refresher do a
   * second read through findGoogleConnection -- because "is the cached token
   * still usable" has to be decided from the SAME row the token came from.
   * Two reads could straddle a concurrent refresh and pair a fresh expiry
   * with a stale token, which is the one mistake here that produces a 401 at
   * a moment the code has just decided everything is fine.
   *
   * A null means "assume it may already be dead": refresh before use.
   */
  accessTokenExpiresAt: Date | null;
}

/** A server-side session, keyed in the DB by the hash of the cookie's token. */
export interface Session {
  id: string;
  userId: string;
  expiresAt: Date;
  createdAt: Date;
}

/**
 * A user's current search preferences (ticket 6fd665c) -- a single
 * current-state row per user, not a history: saving twice overwrites in
 * place (see upsertSearchPreferences in ./queries.ts). A minimum-salary
 * field was deliberately removed from ticket 6fd665c's original scope
 * before implementation (git-bug 6fd665c, comment #1) and was not
 * represented here at all; it was reintroduced, by design, as its own
 * ticket (a452d00, epic 550f649) -- see minAnnualSalaryUsd below.
 */
export interface SearchPreferences {
  userId: string;
  titleInclude: string[];
  nearLocations: string[];
  remoteOk: boolean;
  /**
   * Opt-in "include nearby cities" (ticket 9cdd004, epic d62da24): when
   * true, src/search/filter.ts additionally expands nearLocations via
   * src/search/nearbyCities.ts's distance-based matcher. Defaults to
   * false, like every other column on this table -- see the
   * add-expand-nearby-cities-to-search-preferences migration.
   */
  expandNearbyCities: boolean;
  /**
   * Stored as plain text, not DataSourceId -- the DB has no way to enforce
   * that constraint (see the migration's comment), so a row could in
   * principle contain something stale if the known-id list ever shrank.
   * src/preferences/routes.ts is what guarantees every value written here
   * is a current DataSourceId; readers that need the narrower type cast at
   * that boundary, not here.
   */
  dataSources: string[];
  /**
   * Minimum-salary threshold, whole US dollars per year (ticket a452d00,
   * epic 550f649's child 1) -- same unit convention as
   * application_preferences.minAnnualSalaryUsd, the one other money field
   * in this codebase. `null` means "no minimum set", which is the normal
   * state for most rows (see the add-min-annual-salary-usd-to-search-
   * preferences migration's header) -- never a required field. Storage
   * only: nothing reads this to filter search results yet (child 2) and
   * apps/web does not surface it yet (child 3).
   */
  minAnnualSalaryUsd: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * An uploaded resume, WITHOUT the file bytes themselves.
 *
 * This is deliberately the only shape exposed outside src/db/queries.ts --
 * nothing today needs to read a resume's bytes back out (no download route
 * exists; see src/resumes/routes.ts), so there is no reason for the large
 * bytea payload to travel through application code any further than the
 * one INSERT that writes it. userId is null until the Google OAuth callback
 * links this upload to a real signed-in user (see linkResumeToUser).
 *
 * name and selectedForScoring (ticket 63b9edb, epic 2876bb5) are both
 * guaranteed non-null for every row, by this project's usual "the column
 * is NOT NULL, and the one write path that can create a row always
 * resolves a value before writing" pattern -- see the migration that
 * added them and createAnonymousResumeUpload's own comment.
 */
export interface Resume {
  id: string;
  userId: string | null;
  /** User-chosen (or filename-derived default) label -- see src/resumes/name.ts. Never empty. */
  name: string;
  fileName: string;
  contentType: string;
  fileSize: number;
  /** Whether this resume currently counts toward the user's own 3-resume scoring cap (MAX_SELECTED_RESUMES_FOR_SCORING, src/resumes/config.ts). */
  selectedForScoring: boolean;
  createdAt: Date;
}

/** What started a search run. Only "manual" is reachable today -- see the
 * create-search-runs migration for why "scheduled" already exists. */
export type SearchRunTrigger = "manual" | "scheduled";

/**
 * One data source's outcome within a search run (ticket 615f83c), stored in
 * search_runs.source_results keyed by data source id.
 *
 *  - foundCount: distinct postings the adapter returned, across every
 *    title-phrase query this run made against it (see runJobSearch).
 *  - matchedCount: how many of those passed the deterministic filter
 *    (src/search/filter.ts).
 *  - newCount: how many matches became NEW applications. matchedCount minus
 *    newCount is the matches that were not created: already tracked (same
 *    job_url), no job_url at all, already created earlier in this same run
 *    from another source, or failed (failedCount).
 *  - failedCount: matches the database rejected as data when creating the
 *    application (see isPostingDataError in src/search/run.ts). Each one is
 *    that posting's problem only: the rest of the source and the rest of
 *    the run carry on, and `error` stays null if the fetch itself worked.
 *  - postingErrors: what went wrong for the first few of those failures
 *    (capped; failedCount counts all of them), each with the posting's
 *    job_url (truncated) and a short reason.
 *  - error: null when the source's FETCH succeeded. Otherwise a short
 *    description of why it failed (adapter threw, timed out, or no adapter
 *    is configured). A failed source can still have non-zero counts:
 *    postings fetched before the failure are kept and processed.
 */
export interface SearchRunSourceResult {
  foundCount: number;
  matchedCount: number;
  newCount: number;
  failedCount: number;
  postingErrors: SearchRunPostingError[];
  error: string | null;
}

/** One posting live search could not save; see SearchRunSourceResult. */
export interface SearchRunPostingError {
  jobUrl: string;
  error: string;
}

/** A search_runs row. See the create-search-runs migration for the meaning
 * of each column, in particular completedAt/error as the run's state. */
export interface SearchRun {
  id: string;
  userId: string;
  triggeredBy: SearchRunTrigger;
  startedAt: Date;
  /** null while the run is in flight. */
  completedAt: Date | null;
  sourceResults: Record<string, SearchRunSourceResult>;
  newApplicationCount: number;
  /** A run-level failure; per-source failures live in sourceResults. */
  error: string | null;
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

/**
 * A user's saved application preferences (ticket 048f161): one
 * current-state row per user, overwritten in place on every save (see
 * upsertApplicationPreferences in ./queries.ts). The field meanings are the
 * wire contract's, documented on ApplicationPreferences in
 * packages/shared/src/index.ts. Voluntary disclosures are not part of this
 * record; see StoredVoluntaryDisclosures.
 */
export interface StoredApplicationPreferences extends ApplicationPreferences {
  userId: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A user's saved voluntary disclosures (ticket 048f161). Kept in their own
 * table, read and written only through their own query functions in
 * ./queries.ts. See migrations/1796800000005_create-voluntary-disclosures.ts
 * for how this data is handled and why.
 */
export interface StoredVoluntaryDisclosures extends VoluntaryDisclosures {
  userId: string;
  createdAt: Date;
  updatedAt: Date;
}

/** How a tailored_resumes row's file came to exist. Frozen in the
 * create-tailored-resumes migration's ORIGIN check -- see its header. */
export type TailoredResumeOrigin = "generated" | "uploaded";

/**
 * One tailored-resume attempt for an application (ticket 64d0d83's table,
 * written for the first time by ticket e974eb6's endpoints).
 *
 * `fileBytes` IS NOT HERE, for the same reason Resume omits it: the bytes
 * leave src/db/queries.ts only through the one function that exists to
 * serve them (findCurrentTailoredResumeFileForUser), so no ordinary read
 * of this record drags a whole .docx through the process.
 *
 * `approvedChanges` is the jsonb column, typed here as what this app
 * actually writes into it -- the approved TailoringSuggestions, BOTH
 * anchors and `placement` included, so a client can show that a change was
 * relocated rather than placed where asked (Nicole, 2026-12-17). The
 * column itself asserts no shape at all (see the migration's header), so
 * this type is a claim about our write path, not about the database: a row
 * written by some future path may not match it, which is why the read side
 * returns it as `unknown`-shaped JSON rather than casting.
 */
export interface TailoredResume {
  id: string;
  applicationId: string;
  resumeId: string;
  origin: TailoredResumeOrigin;
  fileName: string;
  contentType: string;
  fileSize: number;
  /** 0-100, or null when the tailored file has not been re-scored yet. */
  matchScore: number | null;
  /**
   * 0-100, or null -- and NOT a measurement of this row's file (ticket
   * 6809999). It is the score the scorer gave a document built from EVERY
   * edit this app offered for this (application, resume) pair, measured by
   * the score-projection request that preceded the generate and copied onto
   * this row at generate time. A CEILING: the user usually accepts a subset
   * of what was offered, so the file this row points at generally scores
   * lower than this.
   *
   * `matchScore` above is the field that would mean "this file, scored".
   * This is not it, they are not interchangeable, and a consumer that ranks
   * resumes by this is ranking a best case against other resumes' actuals
   * -- Nicole's knowing trade, on cost (the exact-document score needs an
   * extra scoring call per generate and the scorer has real run-to-run
   * variance). See the 1799400000000 migration's header for her words and
   * the arithmetic.
   *
   * NULL IS ROUTINE, not an error: her four pre-existing rows are not
   * backfilled, a user can generate without ever opening the projection,
   * and a ceiling measured over a different suggestion set is refused
   * rather than copied.
   */
  offeredEditsCeilingScore: number | null;
  isCurrent: boolean;
  createdAt: Date;
  /** Whatever was stored. Shape-free at the database level -- see above. */
  approvedChanges: unknown;
}

/**
 * One recorded click on a posting link (ticket 2533436, Part 1) --
 * append-only; see the application_posting_clicks migration's header for
 * the full design rationale. There is no update or delete path anywhere in
 * this module.
 */
export interface PostingClick {
  // application_posting_clicks.id is a bigserial, not a uuid (see the
  // migration), same reasoning as StatusEvent.id above: pg returns int8
  // columns as strings by default to avoid precision loss outside
  // Number.MAX_SAFE_INTEGER.
  id: string;
  // Nullable, and -- as of ticket 579a412 -- that is no longer only the
  // hypothetical "a future surface may record a posting with no
  // application row yet" case the original comment here named. Deleting
  // the application a click pointed at now SETs this NULL as the routine
  // result of a normal user action (the whole point of that ticket), so an
  // orphaned row is not hypothetical for any reader of this type, even
  // though recordPostingClick -- the only WRITE path Part 1 has -- still
  // always inserts a fresh row with one. Part 2's correlation logic reads
  // existing rows, not just fresh inserts, and must handle this null.
  applicationId: string | null;
  /** Captured from the application's job_url at click time; see the
   * migration's header for why this is not joined on read. Mandatory as of
   * 1799100000000_posting-click-retention.ts (ticket 579a412) -- every row
   * must stay self-describing once its application is gone, so
   * recordPostingClick refuses to create a row for an application with no
   * job_url rather than writing one with a null posting_url. */
  postingUrl: string;
  surface: PostingClickSurface;
  clickedAt: Date;
}
