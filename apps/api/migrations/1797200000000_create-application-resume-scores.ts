import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * application_resume_scores: ONE match score per (application, resume)
 * pair. Ticket 2b94cb8, epic 2876bb5 (child C -- children D and E build on
 * this shape).
 *
 * -----------------------------------------------------------------------
 * WHY A CHILD TABLE, NOT MORE COLUMNS ON `applications`
 * -----------------------------------------------------------------------
 *
 * Nicole's own framing (epic 2876bb5, 2026-12-09) is the whole argument:
 * the reference app showed the same job once PER RESUME, so jobs appeared
 * duplicated in the list. One `applications` row with N scores hanging off
 * it dedupes the job AND tells you which resume fits best. Six columns on
 * `applications` (migration 1796800000006, ticket bde55f3) can hold
 * exactly one score per application, which is precisely what multiple
 * resumes breaks -- so those six columns are DROPPED below and their
 * contents move here, keyed by resume.
 *
 * KEY: the composite PRIMARY KEY (application_id, resume_id) IS the
 * "unique on the pair" constraint the ticket asks for -- one score per
 * pair, overwritten in place (see saveJobScore's ON CONFLICT ... DO
 * UPDATE in src/db/queries.ts), never an append-only log of every scoring
 * attempt. No surrogate `id` column: there is nothing a surrogate key
 * would buy here, and this table is addressed only by its pair, the same
 * way search_preferences/application_preferences/voluntary_disclosures are
 * each keyed by their own `user_id` alone.
 *
 * BOTH FKs ON DELETE CASCADE: deleting an application, or deleting a
 * resume, removes its scores. A score is derived data about a (job,
 * resume) pair and is meaningless once either side is gone. NOTE for
 * whoever adds a resume-delete route (none exists today): that delete now
 * silently discards that resume's scores, which is correct, but it is also
 * the first operation in this app that destroys scoring work a real
 * Anthropic call paid for.
 *
 * -----------------------------------------------------------------------
 * EVERY SCORE COLUMN IS `NOT NULL` -- "not scored" IS THE ABSENCE OF A ROW
 * -----------------------------------------------------------------------
 *
 * The six columns on `applications` were all nullable, together, because
 * the application row has to exist whether or not it has ever been scored
 * -- "all six null" was the only way that table could say "pending" (see
 * 1796800000006's header, and Application's doc comment in src/db/
 * types.ts). A child table does not have that problem: a pair with no row
 * is unscored, a pair with a row is scored, and there is exactly one
 * representation of each. Making these columns nullable would reintroduce
 * a SECOND way to say "pending" (a row of nulls) that readers would then
 * have to handle on top of the missing-row case, for no gain.
 *
 * What this means for the write path: saveJobScore (src/db/queries.ts)
 * writes NOTHING for an all-null ScoredJobFields -- which is exactly what
 * today's disabledScoreJob stub and a scorer that gave up both resolve
 * with (UNSCORED, src/matching/scoring.ts). That was already a no-op
 * against the old columns ("writing nulls back is a harmless no-op
 * today", per saveJobScore's own previous comment); here it is an
 * explicit early return instead of an UPDATE that changed nothing.
 *
 * `level_fit_note` is NOT NULL but may be the EMPTY STRING: the scoring
 * schema asks for an empty string when level_fit is 'well_matched' (see
 * SCORING_SCHEMA in src/matching/scoring.ts). Deliberately not
 * CHECK-constrained to be non-empty, for that reason.
 *
 * -----------------------------------------------------------------------
 * THE TWO CHECK CONSTRAINTS, AND THE FROZEN LEVEL-FIT LIST
 * -----------------------------------------------------------------------
 *
 * Both CHECKs carry across from 1796800000006, minus its `IS NULL OR`
 * escape hatches (the columns are NOT NULL now):
 *
 *  - application_resume_scores_level_fit_check: level_fit IN (...).
 *  - application_resume_scores_match_score_check: 0 <= match_score <= 100.
 *    matchScore's documented range is 0-100, so a value outside it is bad
 *    data -- and, unlike before, "not yet scored" is no longer a value
 *    this column has to be able to express.
 *
 * THE LEVEL-FIT LIST IS A FROZEN LITERAL IN THIS FILE, not an import of
 * packages/shared's LEVEL_FITS. node-pg-migrate never re-runs an applied
 * migration, so this file has to keep meaning the same thing forever: if
 * LEVEL_FITS ever gains or loses a value, a database that already ran
 * this migration keeps the constraint written here, while a database
 * migrated from scratch afterwards would get a DIFFERENT one -- the two
 * would silently disagree. Changing the allowed list means a new
 * migration that drops and re-adds this CHECK, exactly as
 * status_events_status_check has already been widened twice
 * (1796800000001, 1796800000003). This is the same discipline
 * 1796800000005_create-voluntary-disclosures.ts states explicitly ("A
 * migration must not import them, because it has to keep meaning the same
 * thing later").
 *
 * WORTH KNOWING, because this ticket was told to follow 1796800000006's
 * discipline and that file's own header DESCRIBES this discipline
 * accurately but does not follow it: 1796800000006 imports LEVEL_FITS
 * from packages/shared and interpolates it, even while its comment says
 * the list is "frozen into THIS file ... not re-derived if that constant
 * ever changes later". The comment describes the intent; the code does
 * the opposite. This file does what that comment says. The existing
 * migration is left alone -- it is already applied to the live dev
 * database, and editing an applied migration is its own hazard --
 * especially since this migration DROPS the columns that constraint
 * guards, so the discrepancy stops being reachable on any database that
 * runs this one. test/db.test.ts's "in sync with packages/shared's
 * LEVEL_FITS" guard is retargeted onto this table's constraint by this
 * ticket, so the frozen literal below cannot drift from the shared
 * constant unnoticed either.
 *
 * -----------------------------------------------------------------------
 * INDEXES
 * -----------------------------------------------------------------------
 *
 * The composite PK's index covers every read this ticket adds: both the
 * dashboard's "scores for these applications, for this user's checked
 * resumes" batch read (application_id is the leading column -- see
 * listResumeScoresForApplications) and the ORDER BY subquery behind "best
 * score across checked resumes" (epic decision 3), which is also keyed by
 * application_id.
 *
 * NO PARTIAL INDEX on `resumes (user_id) WHERE selected_for_scoring`.
 * Ticket 2b94cb8's comment required this be evaluated and written down
 * either way rather than left unconsidered; the answer is no, and the case
 * is stronger here than it was when ticket 63b9edb's review first deferred
 * the question. Three reasons. The dashboard join
 * (`r.user_id = a.user_id AND r.selected_for_scoring`) touches ONE user's
 * resumes once per request -- at most a handful of rows, already reachable
 * through the existing `resumes_user_id_index` with a cheap filter on top.
 * The ORDER BY subquery reaches `resumes` BY PRIMARY KEY
 * (`r.id = s.resume_id`), where an index on the flag cannot help at all.
 * And child D's "which resumes are selected?" runs once per SEARCH RUN,
 * not once per job, so the fan-out does not change the arithmetic. Revisit
 * only if a single user ever accumulates hundreds of resumes -- the cap on
 * SELECTED resumes is 3 (epic decision 1), but storage is unlimited, so
 * that is the shape to watch for.
 *
 * ONE extra index, on resume_id alone: Postgres does NOT automatically
 * index the referencing side of a foreign key, and `resume_id` is not the
 * PK's leading column, so without it every `DELETE FROM resumes` (and
 * every user delete that cascades into resumes -- scripts/reset-user.ts,
 * which Nicole runs routinely) would seq-scan this whole table per deleted
 * resume to enforce the cascade. `application_id` needs no such index: it
 * already leads the PK.
 *
 * -----------------------------------------------------------------------
 * NO BACKFILL. THE SIX COLUMNS ARE DROPPED AND THEIR CONTENTS DISCARDED.
 * -----------------------------------------------------------------------
 *
 * Epic 2876bb5 decision 4, Nicole verbatim: "i also dont want to bother
 * with backfill tasks." She nukes her own user routinely (scripts/
 * reset-user.ts) and walks the new-user flow on purpose, so there is
 * nothing worth attributing to a resume and nothing worth re-scoring.
 *
 * THE PREMISE WAS VERIFIED BEFORE WRITING THIS, not assumed -- the
 * decision was made on the belief that there is nothing to lose, so this
 * migration's author read the live `jobsearch` database first
 * (2026-12-09, immediately before writing this file), the same way
 * 1797100000000's author verified `SELECT count(*) FROM resumes` before
 * relying on a NOT NULL with no default:
 *
 *   SELECT count(*) FROM applications WHERE match_score IS NOT NULL;  -- 0
 *   -- and, more broadly, zero rows with ANY of the six set:          -- 0
 *   -- in fact: 0 applications and 0 users at all; 2 unlinked resumes.
 *
 * NOTE THE EXPIRY on that decision, recorded in the epic: it holds only
 * while Nicole is the only user. She intends friends to be using this
 * within weeks, after which dropping scored data without a backfill stops
 * being free.
 *
 * ONE MIGRATION, NOT TWO (create-then-drop): node-pg-migrate runs each
 * migration in its own transaction, and this is one move, not two
 * independent changes. Splitting it would leave a committed intermediate
 * state in which both shapes exist and nothing says which one is
 * authoritative.
 *
 * down() is symmetrical and equally backfill-free: it re-creates the six
 * nullable columns and both original constraints (every row's scores come
 * back as NULL, i.e. "not yet scored") and drops this table. Going down
 * and back up therefore DISCARDS every score, which is the honest
 * consequence of a no-backfill move in either direction.
 */

/** The `applications` columns this migration retires (migration 1796800000006). */
const RETIRED_APPLICATION_COLUMNS = [
  "match_score",
  "rationale",
  "level_fit",
  "level_fit_note",
  "strengths",
  "gaps",
] as const;

const RETIRED_LEVEL_FIT_CONSTRAINT = "applications_level_fit_check";
const RETIRED_MATCH_SCORE_CONSTRAINT = "applications_match_score_check";

const TABLE = "application_resume_scores";
const LEVEL_FIT_CONSTRAINT_NAME = `${TABLE}_level_fit_check`;
const MATCH_SCORE_CONSTRAINT_NAME = `${TABLE}_match_score_check`;

/**
 * packages/shared's LEVEL_FITS as it stood when this migration was
 * written, FROZEN -- deliberately a literal, never an import. See this
 * file's header for why, at length.
 */
const LEVEL_FITS_AS_OF_THIS_MIGRATION = [
  "underqualified",
  "well_matched",
  "overqualified",
] as const;

function levelFitCheck(column: string, values: readonly string[]): string {
  return `${column} IN (${values.map((value) => `'${value}'`).join(", ")})`;
}

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(
    TABLE,
    {
      application_id: {
        type: "uuid",
        notNull: true,
        references: "applications",
        onDelete: "CASCADE",
      },
      resume_id: {
        type: "uuid",
        notNull: true,
        references: "resumes",
        onDelete: "CASCADE",
      },
      match_score: { type: "integer", notNull: true },
      rationale: { type: "text", notNull: true },
      level_fit: { type: "text", notNull: true },
      /** May be the empty string -- see the header. */
      level_fit_note: { type: "text", notNull: true },
      strengths: { type: "jsonb", notNull: true },
      gaps: { type: "jsonb", notNull: true },
      /**
       * When this score was produced. Named scored_at, not created_at/
       * updated_at: a row is overwritten in place when a pair is
       * re-scored (saveJobScore's ON CONFLICT ... DO UPDATE sets this to
       * now()), so there is only ever one meaningful timestamp here --
       * how fresh this score is. The UI can say "scored 3 days ago"
       * without a second column that would always equal it.
       */
      scored_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
    {
      constraints: {
        // The pair IS the key -- see the header.
        primaryKey: ["application_id", "resume_id"],
      },
    },
  );

  // Separate addConstraint calls, not an inline `check` on the columns
  // above, so each CHECK gets a predictable, greppable name -- same
  // reasoning as 1796800000006 and every other named CHECK in this schema.
  pgm.addConstraint(TABLE, LEVEL_FIT_CONSTRAINT_NAME, {
    check: levelFitCheck("level_fit", LEVEL_FITS_AS_OF_THIS_MIGRATION),
  });
  pgm.addConstraint(TABLE, MATCH_SCORE_CONSTRAINT_NAME, {
    check: "match_score >= 0 AND match_score <= 100",
  });

  // Foreign-key cascade support only -- see the header's INDEXES section.
  pgm.createIndex(TABLE, "resume_id");

  // ---- and now the retirement, in the same transaction ----
  pgm.dropConstraint("applications", RETIRED_MATCH_SCORE_CONSTRAINT);
  pgm.dropConstraint("applications", RETIRED_LEVEL_FIT_CONSTRAINT);
  pgm.dropColumns("applications", [...RETIRED_APPLICATION_COLUMNS]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // 1796800000006's shape, restored exactly: six NULLABLE columns, no
  // defaults, both original CHECK names. No backfill in this direction
  // either -- every application comes back "not yet scored".
  pgm.addColumns("applications", {
    match_score: { type: "integer", notNull: false },
    rationale: { type: "text", notNull: false },
    level_fit: { type: "text", notNull: false },
    level_fit_note: { type: "text", notNull: false },
    strengths: { type: "jsonb", notNull: false },
    gaps: { type: "jsonb", notNull: false },
  });
  pgm.addConstraint("applications", RETIRED_LEVEL_FIT_CONSTRAINT, {
    check: levelFitCheck("level_fit", LEVEL_FITS_AS_OF_THIS_MIGRATION),
  });
  pgm.addConstraint("applications", RETIRED_MATCH_SCORE_CONSTRAINT, {
    check: "match_score IS NULL OR (match_score >= 0 AND match_score <= 100)",
  });

  pgm.dropTable(TABLE);
}
