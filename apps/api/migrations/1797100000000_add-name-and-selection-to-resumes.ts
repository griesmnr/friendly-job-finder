import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Ticket 63b9edb (epic 2876bb5, child A -- the foundation two later
 * children depend on): two columns on `resumes`, covering the first two
 * of the epic's eight 2026-12-09 decisions.
 *
 * -----------------------------------------------------------------------
 * `name` text NOT NULL -- decision 2: naming is REQUIRED but PREFILLED
 * from the filename and editable.
 * -----------------------------------------------------------------------
 *
 * `file_name` (already on this table) is what the browser called the
 * file, not a label the user chose -- there was no user-chosen name for
 * ANY resume before this ticket, because v1 assumed exactly one resume
 * per user (epic 2876bb5 comment #1, 2026-12-06: "assume a user has
 * exactly one resume -- no naming"). With multiple resumes becoming real,
 * a name is how a user tells them apart.
 *
 * NO DEFAULT, deliberately. The epic explicitly rejects inventing a
 * backfill task (comment #4: "i also dont want to bother with backfill
 * tasks"), and a plain NOT NULL with no default is only viable on a table
 * that currently holds zero rows -- ADD COLUMN ... NOT NULL against a
 * non-empty table with no default fails outright. This migration's
 * author verified `SELECT count(*) FROM resumes` against the real
 * `jobsearch` database immediately before writing it and got 0 (Nicole's
 * dev database was freshly migrated on 2026-12-09, per the ticket). If
 * that read had come back nonzero, the right fix would have been
 * deriving a name from each row's existing file_name (the same
 * deriveResumeName() helper the upload route now uses for every NEW row,
 * via src/resumes/name.ts) in a one-time UPDATE before this ADD COLUMN --
 * NOT a default value baked into the schema, and NOT skipping the
 * verification and hoping. See src/resumes/name.ts for that helper and
 * src/db/queries.ts's createAnonymousResumeUpload for how it's applied
 * going forward.
 *
 * Every write path is covered without a column default:
 *  - createAnonymousResumeUpload (the only INSERT into this table) always
 *    resolves a name before writing -- an explicitly-given, validated one,
 *    or deriveResumeName(file_name) as a prefilled default -- via
 *    resolveResumeName(). See that function's doc comment for why this is
 *    the LOWER-LAYER backstop (every caller gets a non-null name,
 *    including a future one that forgets to pass it), not the only
 *    enforcement: POST /onboarding/resume (the one HTTP caller today)
 *    validates an explicitly-sent name itself and 400s a malformed one
 *    before this column ever sees it.
 *
 * -----------------------------------------------------------------------
 * `selected_for_scoring` boolean NOT NULL DEFAULT false -- decision 1: at
 * most 3 resumes selected for scoring at a time; storage is unlimited.
 * -----------------------------------------------------------------------
 *
 * A BOOLEAN COLUMN ON `resumes`, NOT A JOIN TABLE. Argued both ways,
 * because the ticket asks for that explicitly:
 *
 *   FOR a join table (e.g. `resume_scoring_selections(user_id,
 *   resume_id)`): it's the more "normalized" shape for a many-to-many-
 *   shaped concept, and it would make "is resume X selected" a row's
 *   presence/absence rather than a column's value -- arguably cleaner if
 *   selection ever needed its own metadata (selected_at, selected_by) or
 *   if a resume could be selected by someone OTHER than its owner.
 *
 *   FOR the boolean column (what this migration actually does): selection
 *   here is not many-to-many at all -- it's a 1:1 property of a resume
 *   the user already owns ("is MY OWN resume currently one of the ones I
 *   scored against"), never cross-user, never many-resumes-to-many-
 *   anything-else. A join table's entire value proposition is modeling a
 *   relationship between two independent entities; there is no second
 *   independent entity here, just a flag on a row this table already
 *   owns. A join table would ALSO reintroduce exactly the kind of extra
 *   round trip / extra JOIN this project avoided elsewhere for the same
 *   reason (see the resumes migration's own "table, not object storage"
 *   reasoning) for zero expressiveness this feature actually needs: the
 *   cap-of-3 check becomes `COUNT(*) FROM resumes WHERE user_id = $1 AND
 *   selected_for_scoring` -- one column, one WHERE clause -- instead of a
 *   COUNT against a second table joined back to the first to confirm
 *   ownership. If "who selected it" or "when" ever becomes a real
 *   question, THAT is the point to introduce a join table (or an audit
 *   table); it is not a question today, and speculative modeling for it
 *   now is exactly the kind of complexity a boolean column was chosen to
 *   avoid.
 *
 * DEFAULT false, so every existing (today: zero) and future row starts
 * unselected rather than needing a value picked for it. Deliberately NOT
 * set to true for a user's only/newest resume anywhere in this ticket --
 * scoring and "what a brand-new single-resume user sees" are both out of
 * this ticket's explicit scope (see the ticket's "Out" section: "Anything
 * touching match scoring... is child C"), so this migration does not
 * presume an answer to a product question nobody has decided yet. The
 * cap itself (MAX_SELECTED_RESUMES_FOR_SCORING = 3, src/resumes/
 * config.ts) is enforced by PUT /resumes/selected-for-scoring
 * (src/resumes/routes.ts) and, redundantly, by setSelectedResumesForScoring
 * (src/db/queries.ts) -- never only by this column's absence of a CHECK
 * constraint, which Postgres has no clean way to express per-user anyway
 * (a CHECK can't aggregate across rows).
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns("resumes", {
    name: {
      type: "text",
      notNull: true,
    },
    selected_for_scoring: {
      type: "boolean",
      notNull: true,
      default: false,
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumns("resumes", ["name", "selected_for_scoring"]);
}
