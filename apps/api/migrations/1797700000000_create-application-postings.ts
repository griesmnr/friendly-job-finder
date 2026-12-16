import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * application_postings: THE SCORING INPUTS A POSTING CARRIED WHEN LIVE
 * SEARCH FIRST SAW IT (ticket 50c8135).
 *
 * -----------------------------------------------------------------------
 * WHY THIS TABLE EXISTS -- READ THIS FIRST, IT IS THE WHOLE TICKET
 * -----------------------------------------------------------------------
 *
 * Ticket 50c8135 asks for a pass that finds (application, checked resume)
 * pairs with no row in application_resume_scores and scores them. On main
 * before this migration, THAT PASS IS NOT IMPLEMENTABLE AT ALL, for a
 * reason the ticket does not mention: scoring a job needs the job's own
 * DESCRIPTION (src/matching/scoring.ts's buildJobSuffix sends it, and it
 * is the bulk of the prompt), and nothing anywhere in this schema stored
 * it.
 *
 * `applications` holds id, user_id, company, role, notes, job_url,
 * created_at -- the user's own tracked application, deliberately a
 * different concept from the raw posting (see src/sources/types.ts's
 * header). The NormalizedJob a search run holds in memory, description
 * included, was handed straight to the scorer and then dropped on the
 * floor. And no source adapter can fetch one posting back by URL --
 * JobSource (src/sources/types.ts) exposes exactly one method,
 * `search(criteria)`, which lists a board; there is no fetch-by-URL
 * anywhere, and a posting that has since closed is gone from the board
 * entirely.
 *
 * So "re-score a pair that has no row" needs the description to have been
 * KEPT at creation time. That is this table, and it is why 50c8135 could
 * not be a pure read-side pass.
 *
 * THE CONSEQUENCE, STATED PLAINLY RATHER THAN BURIED: applications created
 * BEFORE this migration have no row here and can never be re-scored. The
 * re-score pass skips them (its query INNER JOINs this table), so they
 * keep whatever pending bars they have until the user's data is reset.
 * That is not a choice this migration makes -- the inputs those scores
 * would need were never recorded. See src/search/missingScores.ts.
 *
 * -----------------------------------------------------------------------
 * WHY A SIDE TABLE AND NOT COLUMNS ON `applications`
 * -----------------------------------------------------------------------
 *
 * Two reasons, both concrete:
 *
 *  1. THE DASHBOARD READ. Every query in src/db/queries.ts that returns
 *     Application rows splices in APPLICATION_SELECT, which is derived
 *     from APPLICATION_COLUMNS and compile-tied to ApplicationRow -- so a
 *     description column on `applications` would have to be added there
 *     too, and would then be fetched by every dashboard load, for every
 *     application, to serve a background pass that reads it at most once
 *     per pair. A 1:1 side table keeps those reads byte-for-byte
 *     unchanged.
 *  2. THEY ARE DIFFERENT THINGS. `applications` is the user's own record,
 *     editable by them; this is an immutable snapshot of what a source
 *     said on one day. Mixing them invites a future "the user edited the
 *     description" shape that must not exist.
 *
 * -----------------------------------------------------------------------
 * WHAT IS STORED, AND WHAT IS DELIBERATELY NOT
 * -----------------------------------------------------------------------
 *
 * Exactly the fields the scoring prompt reads (src/matching/scoring.ts's
 * buildJobSuffix) that `applications` does not already carry. The prompt
 * reads seven: title, company, location, locationType, payType,
 * commitment, description. `applications.role` IS the posting's title and
 * `applications.company` IS its company (createApplicationFromSearch
 * writes them from the same NormalizedJob fields), so those two are read
 * from the parent row instead of duplicated here -- see
 * findUnscoredScorePairsForUser's SELECT.
 *
 * NOT STORED: externalId, dataSource, postedAt, salaryRange, or anything
 * else on NormalizedJob. The prompt does not read them, so storing them
 * would make this a general posting archive -- a bigger promise than the
 * one feature that needs it, and one nothing would keep accurate.
 *
 * NO CHECK CONSTRAINTS ON THE THREE ENUM COLUMNS (location_type, pay_type,
 * commitment), on purpose, and this is the same argument
 * 1797600000000_create-ai-usage-events made for its own `feature` column.
 * Those three closed sets live in TypeScript (NormalizedJob,
 * src/sources/types.ts). A CHECK here would be a SECOND copy that an
 * applied migration can never update -- so the day a new source adapter
 * reports a value the set does not have yet, the INSERT below would raise
 * 23514 inside createApplicationFromSearch's transaction and the
 * APPLICATION ITSELF would fail to be created. A posting lost because a
 * snapshot column was fussy is a far worse outcome than a snapshot with an
 * unrecognized value in it -- which the read side already handles: it maps
 * anything it does not recognize to "not stated", exactly what
 * buildJobSuffix prints for an absent value anyway.
 *
 * description IS NOT NULL, AND MAY BE EMPTY. NormalizedJob.description is
 * a required string that some sources legitimately leave blank, and a
 * blank description is still scorable -- the live run would have scored it
 * the same way. Keeping it NOT NULL makes "a row exists here" mean exactly
 * "this application can be re-scored", with no third state.
 *
 * -----------------------------------------------------------------------
 * KEY, CASCADE, INDEXES
 * -----------------------------------------------------------------------
 *
 * application_id is the PRIMARY KEY, not just a foreign key: one snapshot
 * per application, written once inside the same transaction that creates
 * the application (createApplicationFromSearch), never updated. That makes
 * the primary-key index the only index this table needs -- every read is
 * either "the snapshot for this application" or a join from `applications`
 * on exactly that column, and the cascade below uses it too.
 *
 * ON DELETE CASCADE, like every other child of `applications`. NOTE FOR
 * WHOEVER RUNS IT: scripts/reset-user.ts refuses to run at all when a
 * foreign key into user data is not in its own expected list
 * (assertExpectedForeignKeys), so that script is updated in the same
 * ticket as this migration. A migration that adds this table without that
 * change breaks `pnpm reset-user` outright.
 */

const TABLE = "application_postings";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(TABLE, {
    application_id: {
      type: "uuid",
      primaryKey: true,
      references: "applications",
      onDelete: "CASCADE",
    },
    /** Plain text, already HTML-stripped by the source adapter, NUL
     * characters removed by createApplicationFromSearch (Postgres text
     * cannot hold a NUL byte). May be the empty string -- see the header. */
    description: { type: "text", notNull: true },
    /** The three optional, free-text-or-enum fields buildJobSuffix prints
     * as "not stated" when the source had no value to offer. NULL here
     * means exactly that. */
    location: { type: "text" },
    location_type: { type: "text" },
    pay_type: { type: "text" },
    commitment: { type: "text" },
    /**
     * When this snapshot was taken, i.e. when live search first saw the
     * posting. Equal to the parent application's created_at today, to
     * within one transaction -- kept anyway because it is the honest
     * answer to "how stale is the text we would re-score against", which
     * created_at only answers by coincidence. Never updated.
     */
    captured_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Drops the table and its primary-key index. The snapshots are NOT
  // recoverable afterwards and are not backfillable from anywhere -- the
  // descriptions only ever existed in the source responses that produced
  // them (see the header). Rolling this back therefore permanently ends
  // the re-score pass's ability to heal anything created while it was
  // applied.
  pgm.dropTable(TABLE);
}
