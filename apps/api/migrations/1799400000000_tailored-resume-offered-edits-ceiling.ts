import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * THE OFFERED-EDITS CEILING (ticket 6809999): somewhere honest to keep the
 * one score this flow already measures and currently throws away.
 *
 * Nicole, 2026-12-29: "I think we should put the score that they would have
 * gotten if they accepted all of the edits that we offered. And we should
 * save that. And then when we're in ApplyBot, it'll know a close enough
 * score."
 *
 * -----------------------------------------------------------------------
 * THIS IS NOT `match_score`, AND THAT IS THE WHOLE POINT OF THE NAME
 * -----------------------------------------------------------------------
 *
 * `tailored_resumes.match_score` (1797800000000) means ONE thing: this
 * file, scored. It has never been written -- `e974eb6`'s recorded gap, and
 * why `bfd1536` collapsed the "Tailored, N%" pill into a bare icon -- and
 * the score-projection route's own header says why a projection must not be
 * written there:
 *
 *   "STORES NOTHING. The document it scores exists only in memory and the
 *   number describes a hypothetical: `tailored_resumes.match_score` is for
 *   a file that actually exists, and writing this there would make a number
 *   about a document the user may never generate look like a property of
 *   one they did."
 *
 * That reasoning is untouched by this migration. `match_score` keeps its
 * meaning and keeps being unwritten; re-scoring the produced file is still
 * its own, more expensive ticket. What this migration adds is a SECOND,
 * differently-named column whose name says what it actually holds.
 *
 * `offered_edits_ceiling_score` is NOT a measurement of the row's own file.
 * It is the score the scorer gave a document built from EVERY edit this app
 * offered for that application+resume pair. The user generally accepts a
 * SUBSET, so the file this row points at is usually a document the ceiling
 * OVERSTATES. A reader comparing it with a measured score is comparing a
 * best case against an actual.
 *
 * -----------------------------------------------------------------------
 * WHY A CEILING AND NOT THE EXACT DOCUMENT'S SCORE: COST, HER DECISION
 * -----------------------------------------------------------------------
 *
 * The obvious objection -- score the file we actually produced, then it IS
 * a measurement -- was put to her and declined on cost, 2026-12-29:
 *
 *   "It's just that I didn't want to spend another tailoring call or
 *   another LLM call, excuse me, on figuring out what the new resume
 *   actually scores against the job description. It's just these tailoring
 *   calls are already expensive. That's why I said good enough also."
 *
 * She is right about the arithmetic. The generate route spends NOTHING on
 * scoring today; the only scoring calls in the whole tailoring flow are the
 * score-projection route's two (the all-edits document and the unmodified
 * baseline, since `ff3402d`). The ceiling is therefore already computed and
 * already paid for, and storing it costs zero additional calls. Scoring the
 * approved subset instead would need a THIRD call per generate, because the
 * approved subset is a DIFFERENT document from the one already scored.
 *
 * And a third call would buy a noisy number, not a true one: `35868e6`
 * measured this scorer fifteen times over byte-identical bytes and 32% of
 * pairings show a DROP on a document that did not change (SCORE_NOISE_FLOOR,
 * packages/shared). Paying more for a differently-wrong number is the worst
 * of both.
 *
 * THE CONSEQUENCE, RECORDED RATHER THAN CORRECTED FOR: under `0c08b43`'s
 * highest-score pre-selection, a ceiling competing against the base
 * resumes' MEASURED scores is systematically favourable to the tailored
 * option. Nicole chose that trade knowingly, on cost. The honest name and
 * this comment are the mitigation; do not quietly add a correction factor.
 *
 * -----------------------------------------------------------------------
 * WHY A SECOND TABLE: THE NUMBER IS MEASURED IN ONE REQUEST AND NEEDED IN
 * THE NEXT
 * -----------------------------------------------------------------------
 *
 * The ceiling is produced by POST .../tailored-resume/score-projection and
 * has to land on a row that only exists after POST .../tailored-resume.
 * Nothing can bridge those two requests today -- src/resumes/
 * tailored-routes.ts's header says so in as many words ("NOTHING IS
 * PERSISTED BETWEEN THE TWO POSTs ... it has nowhere to live without a new
 * table, and this ticket adds no migration"). This IS that new table, and
 * it is deliberately the smallest version of it: ONE measured number and
 * the fingerprints of the edit set it describes. It is NOT the persisted
 * review session that header contemplates -- no suggestion text, no
 * replacement text, no anchors, nothing that could reconstruct a document.
 *
 * The alternative -- let the client POST the number back to the generate
 * route -- was rejected, but not on the threat model an earlier version of
 * this comment claimed. The suggestion TEXT already round-trips through
 * the client (that header's acknowledged statelessness, harmless because a
 * user editing their own resume is not a threat to themselves), and a
 * client-asserted score is not meaningfully worse: the client IS the user,
 * the pre-selection is among their OWN files, ApplyBot pauses on the resume
 * question rather than submitting, and the user can already pick any file
 * they like. Forging your own ceiling harms only you. The real reasons are
 * quieter:
 *  - A column whose comment says "measured by us" can only honestly make
 *    that claim if we are the ones who measured it.
 *  - The fingerprint-coverage check in `ceilingScoreToStore`
 *    (src/resumes/tailored-routes.ts) depends on having a fingerprint set
 *    the client did NOT author alongside the number -- a client that
 *    supplies both the score and the list of edits it claims to cover could
 *    make "every approved change is covered by the stored ceiling" true by
 *    construction, which would make the check decorative rather than real.
 *
 * WHY ONE ROW PER (application, resume) AND NOT PER PROJECTION: the pair is
 * the only key BOTH requests can compute. The generate request carries the
 * approved SUBSET, so it cannot hash its way back to a projection of the
 * full set. Re-projecting overwrites in place (`measured_at` is the one
 * meaningful timestamp, same reasoning as application_resume_scores'
 * `scored_at`), because an older ceiling for the same pair is strictly
 * staler than a newer one.
 *
 * `offered_suggestions` IS WHAT KEEPS THE COPY HONEST. Without it, generate
 * would copy the latest ceiling for the pair whatever it was measured over
 * -- including a projection of a completely different suggestion set, from
 * before the user re-requested suggestions against an edited resume. It
 * holds one opaque fingerprint per offered edit (see
 * `suggestionFingerprint` in src/resumes/tailored-routes.ts), so the
 * generate path can verify every change going into the file was one of the
 * edits the ceiling covers, and store NULL when it cannot. jsonb, not
 * text[], for the same reason `approved_changes` is jsonb: this schema
 * keeps structured values in jsonb and nothing at the database level has an
 * opinion about the shape.
 *
 * NO user_id: a row belongs to a user through `applications.user_id` and
 * `resumes.user_id`, exactly like `tailored_resumes` and
 * `application_resume_scores`. Both foreign keys CASCADE, so both have to
 * be declared in scripts/reset-user.ts's EXPECTED_CASCADE_FOREIGN_KEYS or
 * assertExpectedForeignKeys refuses to run at all -- that list is updated
 * by this same ticket.
 *
 * -----------------------------------------------------------------------
 * INDEXES
 * -----------------------------------------------------------------------
 *
 * The composite primary key already covers `application_id` as its leading
 * column, so only `resume_id` needs its own index -- Postgres does not
 * index the referencing side of a foreign key, and without it every
 * `DELETE FROM resumes` (including every cascading user delete
 * scripts/reset-user.ts performs) would seq-scan this table per deleted
 * row. Identical to application_resume_scores' single `resume_id` index,
 * for the identical reason.
 */

const TABLE = "tailored_resumes";
const CEILING_COLUMN = "offered_edits_ceiling_score";
const CEILING_CHECK = `${TABLE}_${CEILING_COLUMN}_check`;

const CARRIER = "tailored_resume_score_ceilings";
const CARRIER_SCORE_CHECK = `${CARRIER}_ceiling_score_check`;

/**
 * Deliberately long, and deliberately NOT a summary. Anyone who reads this
 * column out of `\d+ tailored_resumes` without the migration header in
 * front of them gets the one thing that matters: it is not this file's
 * score, and it is a best case.
 */
const CEILING_COLUMN_COMMENT =
  "NOT A SCORE OF THIS ROW'S FILE. The score the scorer gave a document built from EVERY edit offered for this application+resume pair (ticket 6809999) -- a CEILING. The user usually accepts a subset, so the file this row points at generally scores LOWER than this. Never compare it with a measured score as if it were one -- except in ticket 0c08b43, which ranks resumes against each other and deliberately does compare this ceiling against other resumes' measured scores; that consumer labels the number as a projection and states its own tie rule, which is what makes the comparison deliberate rather than the bug this sentence otherwise warns about. The measurement of this file would be match_score, which is deliberately still never written.";

const CARRIER_COMMENT =
  "The offered-edits ceiling measured by POST /applications/:id/tailored-resume/score-projection, kept only so the next request (generate) can copy it onto the tailored_resumes row it creates (ticket 6809999). One row per (application, resume); overwritten by each new projection. Holds NO document, suggestion or replacement text -- only the score and one opaque fingerprint per offered edit.";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(TABLE, {
    [CEILING_COLUMN]: {
      type: "integer",
      // NULL is a first-class value here and always will be: her four
      // existing rows predate this and are deliberately not backfilled
      // (they have no stored suggestion set to project from), a user can
      // generate without ever asking for a projection, and a ceiling
      // measured over a different suggestion set is refused rather than
      // copied. Every reader has to handle its absence.
      notNull: false,
      comment: CEILING_COLUMN_COMMENT,
    },
  });

  // Named, separate addConstraint -- same convention as this table's own
  // ORIGIN/MATCH_SCORE checks and every other named CHECK in this schema.
  // Same range and the same `IS NULL OR` escape hatch match_score uses,
  // because NULL means the same kind of thing: there is no number.
  pgm.addConstraint(TABLE, CEILING_CHECK, {
    check: `${CEILING_COLUMN} IS NULL OR (${CEILING_COLUMN} >= 0 AND ${CEILING_COLUMN} <= 100)`,
  });

  pgm.createTable(
    CARRIER,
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
      // NOT NULL: a row exists only because a scoring call produced a
      // number. A failed or disabled projection writes nothing at all --
      // the absence of a row is how "no ceiling for this pair" is said,
      // which is application_resume_scores' discipline rather than
      // tailored_resumes'.
      ceiling_score: { type: "integer", notNull: true },
      // One opaque fingerprint per offered edit -- see the header. Not the
      // edits themselves.
      offered_suggestions: { type: "jsonb", notNull: true },
      // Named measured_at, not created_at: the row is overwritten in place
      // on every re-projection, so there is only one meaningful timestamp
      // -- how fresh this ceiling is. Same reasoning as
      // application_resume_scores.scored_at.
      measured_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
    {
      comment: CARRIER_COMMENT,
      constraints: {
        // The pair IS the key -- see the header's "WHY ONE ROW PER
        // (application, resume)".
        primaryKey: ["application_id", "resume_id"],
      },
    },
  );

  pgm.addConstraint(CARRIER, CARRIER_SCORE_CHECK, {
    // No `IS NULL OR` here, unlike the column above: this one is NOT NULL,
    // so there is no null case to let through.
    check: "ceiling_score >= 0 AND ceiling_score <= 100",
  });

  // Foreign-key cascade support only -- see the header's INDEXES section.
  pgm.createIndex(CARRIER, "resume_id");
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Dropping the carrier takes its CHECK, its primary key and its
  // resume_id index with it. Dropping the column takes its CHECK with it.
  // Nothing to preserve either direction: every value here is a cache of a
  // number that can be re-measured by re-opening the tailoring dialog, and
  // a `tailored_resumes` row's own meaning does not depend on it.
  pgm.dropTable(CARRIER);
  pgm.dropColumns(TABLE, [CEILING_COLUMN]);
}
