import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * seen_job_titles: the job titles this user has ALREADY MET -- offered to
 * her by GET /preferences/suggested-titles, or saved by her own hand in
 * search_preferences.title_include -- and, for each, whether she has
 * since REMOVED it. Ticket 43b1ee8, child 1 of design ticket df070c1.
 *
 * -----------------------------------------------------------------------
 * WHY THIS TABLE EXISTS AT ALL
 * -----------------------------------------------------------------------
 *
 * Nicole's rule, decided on df070c1 and quoted there: "if they've
 * deliberately deleted Project Manager, you're absolutely right that that
 * shouldn't do it." A title the user has ever removed is never
 * auto-offered again -- whether it arrived as one of our suggestions or
 * she typed it herself. ONE rule, no provenance column, deliberately
 * ("lets not make weird math for ourselves until such time as we really
 * feel the need to later").
 *
 * Today that guarantee is achieved by NEVER ASKING AGAIN rather than by
 * remembering: ticket f1e686b made apps/web stop even fetching
 * suggestions once a search_preferences row exists, and nothing anywhere
 * in the schema records WHICH titles a user cleared (verified across all
 * 27 migrations before this one). df070c1's design deliberately breaks
 * never-ask-again -- new titles from a newly uploaded resume will arrive
 * directly in the chip field, even for a user who has already curated it
 * -- which turns the recording from a nicety into the thing that keeps
 * the feature from undoing the user's own decisions.
 *
 * -----------------------------------------------------------------------
 * WHY IT RECORDS "SEEN", NOT JUST "DISMISSED"
 * -----------------------------------------------------------------------
 *
 * A dismissal cannot be derived from the save alone, because PUT
 * /preferences is a whole-document write: the server receives the titles
 * the user KEPT and never hears about the ones she removed. Two cases
 * make that fatal, and this table's shape is the answer to both.
 *
 *  1. THE FIRST SAVE. Diffing the incoming titleInclude against the
 *     PREVIOUSLY SAVED row works for every save except the first -- where
 *     there is no previous row -- and the first save is exactly when a
 *     user deletes suggested chips she does not want: suggestions
 *     auto-fill the field client-side, she removes two, she saves, and the
 *     server sees a titleInclude that simply never contained them.
 *     Solved by the rows GET /preferences/suggested-titles writes here
 *     when it SERVES a title: at her first save those rows already exist,
 *     so the two she removed are visible as "seen, and not in what she
 *     just saved".
 *
 *  2. A TITLE THAT ARRIVED AFTER SHE SAVED IS NOT A DISMISSAL. The
 *     cheaper fix for (1) -- diffing against the union of every
 *     resumes.suggested_titles -- marks as dismissed any title whose
 *     resume analysis finished after her save: a title she was never
 *     shown and never rejected, suppressed permanently and invisibly.
 *     That is the same class of bug as the one this ticket fixes, pointing
 *     the other way. A row here is written only when a title is actually
 *     SERVED to her (or saved by her), so a title analyzed after her last
 *     save has no row, is not dismissed, and is still offered.
 *
 * Both halves therefore depend on the same question -- what was actually
 * PRESENTED? -- and on recording the answer at the moment it happens
 * rather than reconstructing it later from state that keeps changing.
 * See findDismissedJobTitleKeys/recordSeenJobTitles/upsertSearchPreferences
 * in src/db/queries.ts for the three statements that maintain it, and
 * src/preferences/routes.ts for the ordering that makes the 16-title cap
 * apply AFTER the subtraction.
 *
 * -----------------------------------------------------------------------
 * SHAPE
 * -----------------------------------------------------------------------
 *
 * PRIMARY KEY (user_id, title_key). One row per (user, title) pair, updated
 * in place -- not an append-only log of offer/removal events. "Was this
 * title ever removed?" is the only question anything asks, and current
 * state answers it; a history would need a reader that reduces it back to
 * this same boolean. No surrogate id, same as search_preferences /
 * application_preferences / application_resume_scores, which are likewise
 * addressed only by their key.
 *
 * KEYED ON A NORMALISED FORM, NOT ON THE TITLE TEXT, and that is this
 * table's second load-bearing decision. The first version of this ticket
 * keyed on the exact text; the fable review dismissed one spelling, had a
 * second resume suggest another, and watched every variant come back --
 * case ("Software Engineer" vs "software engineer", which the real
 * analysis pipeline produces across two resumes, since
 * mergeTitleSuggestions only dedupes case-insensitively WITHIN one
 * resume), a trailing period, a curly versus straight apostrophe, an
 * accent, NFC versus NFD, a doubled space. `title_key` is
 * jobTitleKey(title) (src/validation/jobTitleKey.ts, where the full fold
 * and its one deliberate narrowing are documented), computed in the
 * application rather than by a generated column or expression index
 * because the fold needs Unicode normalisation and accent stripping that
 * Postgres cannot do without the `unaccent` extension.
 *
 * `title` is kept ALONGSIDE the key and is DISPLAY/DEBUG ONLY -- nothing
 * reads it to make a decision. It is the FIRST spelling this user met
 * (every insert here is ON CONFLICT ... DO NOTHING or DO UPDATE of
 * dismissed_at alone, so an existing row's title is never rewritten),
 * which is what makes a row legible to a human: "software engineer" as a
 * key is not something anyone was ever shown.
 *
 * NOT unique on (user_id, title): two spellings of one title are ONE row,
 * which is the whole point. And the key is per-user, so two users may each
 * have their own row for the same title.
 *
 * `dismissed_at` NULL means "seen and not removed" (she has it, or has not
 * decided yet); non-NULL means REMOVED and never to be auto-offered
 * again. The invariant upsertSearchPreferences maintains -- absent a
 * concurrent suggestions GET, see that function's comment for what a race
 * with one does and does not do -- is exactly: after any save,
 * dismissed_at IS NULL for the key of every title in the saved
 * titleInclude and IS NOT NULL for every other row of this user's. So
 * re-adding a dismissed title by typing it herself un-dismisses it (she
 * changed her mind, and this table never contradicts her saved row), and
 * removing it again dismisses it again.
 *
 * `first_seen_at` is for human inspection only -- nothing reads it. It is
 * worth a column anyway: this table is the record of what the app showed
 * someone, and "when did she first meet this title?" is the question
 * anyone debugging a wrongly-suppressed or wrongly-offered chip will ask
 * first. Named first_seen_at, not created_at, because the row is NOT
 * rewritten when the title is served again (the insert is ON CONFLICT DO
 * NOTHING), so the timestamp really is the first time, and there is no
 * second updated_at column that would only ever restate dismissed_at.
 *
 * NO CHECK CONSTRAINTS ON `title` OR `title_key`, and that is a decision,
 * not an omission. Rows here are written while SERVING a GET, from values
 * that came out of resumes.suggested_titles -- so a CHECK is a 500 on the
 * suggestions endpoint waiting for the first malformed stored value (a
 * row written outside saveResumeAnalysis, the case
 * findResumeTitleSuggestionsForUser already documents handling). The
 * validity rule is enforced where it can fail safely instead: the route
 * records only titles PUT /preferences itself would accept verbatim (see
 * isRecordableTitle there), which also keeps a pathological 10,000-
 * character title out of this table's btree index, where it would exceed
 * the maximum index-entry size and fail the INSERT.
 *
 * NO EXTRA INDEX. Every read is "this user's rows" (`WHERE user_id = $1`,
 * optionally `AND dismissed_at IS NOT NULL`), and user_id LEADS the
 * primary key, so the PK's own index serves them -- including the foreign
 * key's cascade, which Postgres does not index automatically but which is
 * also keyed by user_id here. Nothing looks a row up by `title`, so that
 * column needs no index of its own.
 *
 * NO BACKFILL, and nothing to backfill: "which titles did this user
 * dismiss?" has no honest answer anywhere in the existing schema -- that
 * absence is the entire reason this ticket exists. Every user starts with
 * no rows, which reads as "nothing dismissed yet", the correct state for
 * both a brand-new user and an existing one. Consistent with Nicole's
 * standing no-backfill preference (epic 2876bb5 decision 4).
 *
 * down() drops the table, so every dismissal recorded since it was
 * applied is discarded -- the honest consequence, same as every other
 * create-table migration here. Going down and back up leaves users with
 * "nothing dismissed", i.e. previously-removed titles become offerable
 * again.
 */

const TABLE = "seen_job_titles";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(
    TABLE,
    {
      user_id: {
        type: "uuid",
        notNull: true,
        references: "users",
        onDelete: "CASCADE",
      },
      /**
       * jobTitleKey(title) -- what every statement matches on. See
       * src/validation/jobTitleKey.ts and this file's header.
       */
      title_key: { type: "text", notNull: true },
      /** Display/debug only: the first spelling this user met. */
      title: { type: "text", notNull: true },
      /** Human inspection only; nothing reads it. See the header. */
      first_seen_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
      /** NULL = seen and not removed. Non-NULL = removed, never auto-offer again. */
      dismissed_at: { type: "timestamptz" },
    },
    {
      constraints: {
        // The (user, normalised title) pair IS the key, and user_id leads
        // it so the PK's index serves every read and the FK cascade -- see
        // the header.
        primaryKey: ["user_id", "title_key"],
      },
    },
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable(TABLE);
}
