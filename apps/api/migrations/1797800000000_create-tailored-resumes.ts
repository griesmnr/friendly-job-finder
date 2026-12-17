import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * tailored_resumes: the data model for epic 491aaa0's tailored-resume
 * flow (ticket 64d0d83). NO endpoint, NO UI, NO AI call and NO .docx
 * handling exist yet -- this is only the shape those land into.
 *
 * -----------------------------------------------------------------------
 * ONE ROW PER ATTEMPT, WITH THE CURRENT ONE IDENTIFIABLE -- NOT A COLUMN
 * ON `applications`
 * -----------------------------------------------------------------------
 *
 * Per open question 6 (ticket ccec216): v1 shows ONE current tailored
 * resume per application (the icon on the job card, "Tailored, 88%"), but
 * Nicole deferred repeat-tailoring ("try a tighter version" producing a
 * second attempt, or a user tailoring the same application twice) as an
 * edge case rather than a never. A column on `applications` can only ever
 * hold one value, so choosing that shape now would make repeat-tailoring
 * an actual schema migration later -- the expensive kind to retrofit,
 * per the ticket. A child table with an `is_current` flag costs nothing
 * extra today (v1's write path sets it true on every insert) and already
 * has somewhere to put a second attempt the day that question is answered
 * differently.
 *
 * -----------------------------------------------------------------------
 * A ROW BELONGS TO A USER THROUGH TWO PARENTS -- application_id AND
 * resume_id, BOTH ON DELETE CASCADE
 * -----------------------------------------------------------------------
 *
 * Same shape as application_resume_scores (1797200000000, ticket
 * 2b94cb8), the closest analogue, and the same consequence for
 * scripts/reset-user.ts: deleting a user cascades into both `applications`
 * and `resumes`, and each of those cascades into this table, so BOTH
 * foreign keys have to appear in EXPECTED_CASCADE_FOREIGN_KEYS or
 * assertExpectedForeignKeys refuses to run at all (exactly what ticket
 * 2b94cb8 hit). That list is updated by this same ticket.
 *
 * Unlike application_resume_scores, the parents are not also the primary
 * key: a (application_id, resume_id) pair here is not unique by itself --
 * the same application can be re-tailored from the same resume more than
 * once (that is the whole point of "try a tighter version" and of
 * repeat-tailoring above) -- so this table gets a surrogate `id` instead,
 * and application_id/resume_id are both plain, fully-indexed FK columns
 * (see INDEXES below).
 *
 * -----------------------------------------------------------------------
 * approved_changes: DELIBERATELY SHAPE-FREE jsonb, NOT NULL ONLY WHEN
 * origin = 'generated'
 * -----------------------------------------------------------------------
 *
 * The ticket requires recording "the approved changes" so "try a tighter
 * version" can rerun them and a developer report can include them --
 * without knowing yet whether v1 is substitution-only or also supports
 * insertion (epic 491aaa0, "Still open"; sibling tickets ee665fb, da7ec2e,
 * 900a49f, 9b5435b, 4ba2795 are blocked on that answer). A substitution
 * change and an insertion change are not the same shape (one names what
 * it replaces, the other only an anchor and new text), so this column
 * carries plain jsonb with NO shape asserted at the database level --
 * not an array-of-objects CHECK, not a discriminator column, nothing that
 * would make one of the two answers fit better than the other. Whichever
 * shape the AI-generation ticket picks, it is free to write any JSON
 * value here; nothing in this migration has an opinion about it.
 *
 * NULLABLE, because origin = 'uploaded' rows (the "fix it myself" path --
 * download, edit in Word, upload a replacement) are not the output of
 * rerunning any approved-changes list; there may be none to attach. A
 * table CHECK (tailored_resumes_generated_requires_changes, below) ties
 * the one real invariant to `origin` instead: a GENERATED attempt, by
 * construction, always came from some approved-changes list, so that
 * column is NOT NULL exactly then.
 *
 * -----------------------------------------------------------------------
 * THE FILE ITSELF: bytea, SAME SHAPE AS `resumes`, NOT A SECOND STORAGE
 * STORY
 * -----------------------------------------------------------------------
 *
 * Per the ticket's note, this is the first place after `resumes`
 * (1796600000000) that needs to store file bytes, and the instruction was
 * to follow that table's answer rather than invent a second one, or stop
 * and raise it if it does not extend. It extends cleanly: the same
 * reasoning `resumes`' header gives for bytea over object storage (no
 * CDN-fronted public URL needed, nothing outside this one process reads
 * the bytes, one datastore to operate and back up, Railway-simple) applies
 * unchanged to a generated or uploaded tailored resume -- there is no
 * download route yet either (out of this ticket's scope), and whatever
 * serves "download at any time" later can read this column exactly the
 * way a future resume-download route would read `resumes.file_bytes`.
 * Flagging this in the report anyway, as instructed, since it is a
 * product-shaped question even though the technical answer was a clean
 * "yes, the existing approach extends."
 *
 * file_name/content_type/file_size/file_bytes are NOT NULL: see "ONE ROW
 * PER ATTEMPT" above -- a row is only ever written once an attempt
 * actually HAS a resulting file (after generate, or at upload time), never
 * for an in-progress review the user has not generated yet. That earlier,
 * in-progress state (which suggestions are pending approval) is scoped to
 * the review-UI ticket and is not persisted here at all.
 *
 * -----------------------------------------------------------------------
 * match_score: NULLABLE, NOT application_resume_scores' shape
 * -----------------------------------------------------------------------
 *
 * The ticket's note suggested reusing application_resume_scores' shape
 * and scorer rather than inventing a parallel score column, if that fits.
 * It does not fit, for a concrete reason: application_resume_scores is
 * PRIMARY KEY (application_id, resume_id) -- ONE score per existing-resume
 * pair, overwritten in place. A tailored resume is a NEW derived file for
 * that same pair, scored separately from (and generally higher than) the
 * pre-tailoring score for that pair; reusing that table would mean either
 * colliding with the untailored score under the same key, or changing
 * that table's key shape to include which attempt produced the score --
 * a bigger change to an already-shipped table than this ticket should
 * make unilaterally. So this is its own nullable `match_score` column,
 * reusing only the value's RANGE check (0-100, matchScore's documented
 * range) -- not application_resume_scores' "absence of a row means
 * unscored" discipline, because here the row's existence is driven by
 * having a FILE, not by having a SCORE. A freshly generated or uploaded
 * attempt exists before "re-score the final version" (epic step, its own
 * sibling ticket) has run against it, so NULL has to be able to mean
 * "not yet (re-)scored" the same way the pre-multi-resume `applications`
 * columns (1796800000006) used NULL for "not yet scored" -- this column's
 * CHECK is written the same way theirs was, with the `IS NULL OR` escape
 * hatch application_resume_scores deliberately dropped (see that
 * migration's header) because ITS row-existence story let it drop it and
 * this table's does not.
 *
 * -----------------------------------------------------------------------
 * origin: 'generated' | 'uploaded' -- a frozen two-value literal, not
 * imported from anywhere
 * -----------------------------------------------------------------------
 *
 * Whether the file was produced by us or is the user's own replacement
 * upload ("fix it myself"). Only two values exist in the epic spec and
 * neither is expected to grow, but it is still written as a literal CHECK
 * in this file, never derived from a shared constant that could change
 * meaning out from under an already-applied migration -- same discipline
 * application_resume_scores' header spells out at length for level_fit.
 *
 * -----------------------------------------------------------------------
 * is_current: boolean, DEFAULT true, with the invariant enforced by a
 * PARTIAL UNIQUE INDEX -- the partial-index reasoning this ticket's notes
 * ask to be recorded here
 * -----------------------------------------------------------------------
 *
 * "One CURRENT tailored resume per application" is a cross-row invariant
 * (at most one `is_current = true` row per application_id), which a
 * column-level CHECK cannot express (a CHECK cannot see other rows). The
 * same shape applybot_jobs (1797000000000) already uses for "at most one
 * running job per user" is used here: a UNIQUE index on application_id
 * with a partial WHERE is_current, named explicitly rather than left to
 * Postgres's auto-naming. That makes "mark a new attempt current" and
 * "the previous attempt is still marked current" mutually exclusive at
 * the database level -- a caller that inserts a new current attempt
 * without first flipping the old one's is_current to false gets a unique
 * violation, not two silently-current rows. (The flip-then-insert
 * sequencing itself is the write path's job -- no write path exists yet,
 * this ticket is schema only.)
 *
 * *** THE TRAP THIS CREATES, FOR WHOEVER WRITES THAT SEQUENCING: THIS IS
 * AN INDEX, NOT A CONSTRAINT -- `pg_constraint` holds no row for it, only
 * this table's `t_pkey` does -- so it CANNOT be declared or made
 * DEFERRABLE the way a UNIQUE constraint could be. Every check happens
 * row-by-row, immediately, in whatever order Postgres happens to process
 * rows within one statement -- which means the single most idiomatic way
 * to express "make attempt N the current one",
 *
 *   UPDATE tailored_resumes SET is_current = (id = $newId)
 *     WHERE application_id = $app;
 *
 * is NOT SAFE and is not merely untested -- ticket 64d0d83's adversarial
 * review ran it directly against this exact index and it failed with a
 * duplicate-key violation, because the row being set to true was
 * processed before the row being set to false, so both were briefly
 * true at once within the same statement. A single UPDATE cannot be
 * reordered or deferred around this; the ONLY safe pattern is TWO
 * statements in one transaction -- set every existing row for the
 * application to is_current = false first, THEN set (or insert) the new
 * current row -- so the index never sees two true rows at the same time,
 * only "one true, then zero, then one true again". Whoever writes the
 * real write path: use two statements, not a clever one-liner. ***
 *
 * DEFAULT true, not false: unlike applybot_jobs' status (which starts
 * 'queued' and is promoted later by a worker), every known write path for
 * this table -- a freshly generated attempt, a freshly uploaded
 * replacement -- is, at the moment of insert, intended to BE the current
 * one for its application. A default of false would make every writer
 * repeat that same true in an explicit column list for no benefit; the
 * partial unique index is what actually enforces the one-at-a-time
 * invariant, not this default.
 *
 * NO PARTIAL INDEX on resume_id, mirroring application_resume_scores'
 * explicit "no partial index" finding for the opposite reason that
 * finding gave: there is no per-resume cardinality cap analogous to
 * selected-for-scoring resumes here, and the only reads this ticket's
 * scope anticipates (the job card's current attempt, a cascade through
 * either parent) are already covered by the plain application_id/
 * resume_id indexes below plus the partial unique one above. Revisit if a
 * "attempts for this resume, across applications" view ever becomes real.
 *
 * -----------------------------------------------------------------------
 * INDEXES
 * -----------------------------------------------------------------------
 *
 * Unlike application_resume_scores (whose composite PRIMARY KEY already
 * covers application_id), this table has a surrogate `id`, so NEITHER
 * foreign-key column is covered by the primary key's own index. Both get
 * a plain index: Postgres does not automatically index the referencing
 * side of a foreign key, so without them every `DELETE FROM applications`
 * or `DELETE FROM resumes` (and every user delete that cascades into
 * either -- scripts/reset-user.ts, which Nicole runs routinely) would
 * seq-scan this whole table per deleted row to enforce the cascade. The
 * partial unique index above also has application_id as its leading
 * column but only indexes `is_current` rows, so it cannot stand in for
 * the full index the cascade needs.
 */

const TABLE = "tailored_resumes";
const ORIGIN_CHECK = `${TABLE}_origin_check`;
const MATCH_SCORE_CHECK = `${TABLE}_match_score_check`;
const GENERATED_REQUIRES_CHANGES_CHECK = `${TABLE}_generated_requires_changes`;
const ONE_CURRENT_PER_APPLICATION_INDEX = `${TABLE}_one_current_per_application`;

/** The only two ways a row's file can have come to exist. Frozen here deliberately -- see the header. */
const ORIGINS = ["generated", "uploaded"] as const;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(TABLE, {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    application_id: {
      type: "uuid",
      notNull: true,
      references: "applications",
      onDelete: "CASCADE",
    },
    // The resume this attempt tailored FROM. Not unique with
    // application_id -- see the header's "a surrogate id, not a composite
    // key" note.
    resume_id: {
      type: "uuid",
      notNull: true,
      references: "resumes",
      onDelete: "CASCADE",
    },
    origin: { type: "text", notNull: true },
    // Shape-free on purpose -- see the header. Required only when
    // origin = 'generated' (enforced by GENERATED_REQUIRES_CHANGES_CHECK
    // below, not by NOT NULL).
    approved_changes: { type: "jsonb" },
    file_name: { type: "text", notNull: true },
    content_type: { type: "text", notNull: true },
    // Bytes, as reported by whatever produced the file -- informational
    // only, same caveat as resumes.file_size: nothing enforces it against
    // file_bytes' actual length.
    file_size: { type: "integer", notNull: true },
    file_bytes: { type: "bytea", notNull: true },
    // NULL = not yet (re-)scored. See the header for why this table
    // cannot use application_resume_scores' "no row = unscored" discipline.
    match_score: { type: "integer" },
    is_current: { type: "boolean", notNull: true, default: true },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  // Separate named addConstraint calls, not an inline `check` on the
  // columns above, so each CHECK gets a predictable, greppable name --
  // same convention as application_resume_scores and ai_usage_events.
  pgm.addConstraint(TABLE, ORIGIN_CHECK, {
    check: `origin IN (${ORIGINS.map((origin) => `'${origin}'`).join(", ")})`,
  });
  pgm.addConstraint(TABLE, MATCH_SCORE_CHECK, {
    check: "match_score IS NULL OR (match_score >= 0 AND match_score <= 100)",
  });
  pgm.addConstraint(TABLE, GENERATED_REQUIRES_CHANGES_CHECK, {
    check: "origin <> 'generated' OR approved_changes IS NOT NULL",
  });

  // Foreign-key cascade support for BOTH parents -- see the header's
  // INDEXES section for why neither is covered by the primary key here.
  pgm.createIndex(TABLE, "application_id");
  pgm.createIndex(TABLE, "resume_id");

  // The cross-row invariant this ticket asks for: at most one current
  // attempt per application. See the header's is_current section.
  pgm.createIndex(TABLE, "application_id", {
    name: ONE_CURRENT_PER_APPLICATION_INDEX,
    unique: true,
    where: "is_current",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Drops the table and every constraint/index on it, CHECKs and both
  // plain FK-support indexes and the partial unique index included. No
  // backfill story either direction: this ticket adds no write path, so
  // there is nothing yet stored here to lose.
  pgm.dropTable(TABLE);
}
