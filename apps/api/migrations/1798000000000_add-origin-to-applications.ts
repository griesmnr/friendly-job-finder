import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const TABLE = "applications";
const COLUMN = "origin";
const CHECK_NAME = `${TABLE}_${COLUMN}_check`;

/**
 * applications.origin: WHERE THIS APPLICATION CAME FROM (ticket ed55128,
 * epic c7015f7 section 1).
 *
 * -----------------------------------------------------------------------
 * WHAT THIS DOES TO EXISTING ROWS -- READ THIS FIRST
 * -----------------------------------------------------------------------
 *
 * Every existing row becomes origin = 'app', inside this migration, in one
 * statement, automatically. There is NO backfill pass, NO data migration,
 * NO operational step on deploy, and NOTHING left for a later ticket to
 * refill. `NOT NULL DEFAULT 'app'` on a constant default is a catalog-only
 * change in Postgres 11+ (no table rewrite), so the value is correct for
 * every pre-existing row the instant the column exists.
 *
 * That claim is stated this flatly on purpose. Migration 1797900000000's
 * header had to be corrected for implying a refill was automatic when it
 * needed every user to run a search first; this one has no equivalent
 * footnote, and the paragraph above is the whole story.
 *
 * THE ONE THING THAT IS NOT AUTOMATIC is not about existing rows at all:
 * nothing writes 'email' yet, because the email importer (epic c7015f7's
 * other children) does not exist. Until it lands, every row in this column
 * reads 'app', which is accurate rather than pending.
 *
 * -----------------------------------------------------------------------
 * WHY THE DEFAULT IS A COARSE 'app' AND NOT 'search' OR 'manual'
 * -----------------------------------------------------------------------
 *
 * Because no finer value is TRUE of every existing row. Today's rows were
 * created three ways -- live search (createApplicationFromSearch), the
 * user's own POST /applications (createApplication), and the one-operator
 * tracker import (scripts/import-tracker.ts) -- so a default of 'search'
 * would mislabel the manual ones and a default of 'manual' would mislabel
 * the searched ones. 'app' is the one statement that holds for all of them:
 * this record exists because the app or its user put it there, not because
 * something went looking through the user's mailbox.
 *
 * THE ALTERNATIVE WAS CONSIDERED AND REJECTED. A three-value set
 * (search/manual/email) could be derived: only createApplicationFromSearch
 * ever writes a status_events row with source = 'search' (verified across
 * src/, 2026-12-20), and it writes one in the same transaction as the
 * application, so `EXISTS (... source = 'search')` is an exact marker of
 * search origin. That derivation is a data migration, which this ticket
 * explicitly rules out -- and the evidence it would read does not decay, so
 * a later ticket that genuinely needs search-vs-manual can widen this CHECK
 * and derive the split then, from the same rows, with nothing lost by
 * waiting. Guessing now would bake in a provenance value nobody could
 * trust later; this repo has refused fabricated backfills twice before
 * (see 1797700000000 on externalId and 1797900000000 on score components)
 * and refuses one again here.
 *
 * So 'app' being coarse is the DECISION, not a TODO.
 *
 * -----------------------------------------------------------------------
 * WHAT THIS COLUMN IS NOT: IT DOES NOT SAY WHAT AN APPLICATION CAN DO
 * -----------------------------------------------------------------------
 *
 * The epic frames imported applications as second-class because scoring and
 * tailoring both need an `application_postings` snapshot and an
 * email-discovered application has none. That is true. But it is NOT a new
 * two-tier model and it is NOT what this column records, for a reason worth
 * stating where someone will find it:
 *
 *   A MANUALLY CREATED APPLICATION HAS NO POSTING EITHER. createApplication
 *   writes exactly one row, to `applications`. Only
 *   createApplicationFromSearch writes an application_postings row. So on
 *   `main` today, before this migration, every hand-typed application is
 *   already unscoreable and untailorable -- findUnscoredScorePairsForUser
 *   and the tailoring read path both INNER JOIN application_postings.
 *
 * The two tiers therefore split on "has a posting snapshot", not on origin,
 * and they already existed. Any reader asking "can this be scored or
 * tailored?" must answer it with `EXISTS (SELECT 1 FROM application_postings
 * WHERE application_id = ...)` and must NOT answer it with `origin <>
 * 'email'`. Doing the latter would be wrong in both directions at once: it
 * would call a postingless manual application capable, and it would call an
 * UPGRADED imported application incapable (see the upgrade rule in
 * src/db/queries.ts -- an imported application that later gains a posting
 * keeps origin = 'email' forever, because where it came from does not
 * change when what it knows does).
 *
 * origin is provenance: for display ("found in your email"), for the dedup
 * rule's conservative scoping, and for audit. Capability is a join.
 *
 * -----------------------------------------------------------------------
 * SHAPE
 * -----------------------------------------------------------------------
 *
 * `text` with a CHECK, matching tailored_resumes.origin (1797800000000) and
 * status_events.source (1796800000001) -- not a Postgres enum type, which
 * this schema uses nowhere and which makes widening a DDL event on a type
 * rather than a constraint.
 *
 * A CHECK IS SAFE HERE, unlike application_postings' three enum columns and
 * ai_usage_events.feature, which deliberately have none. Those hold values
 * that originate in THIRD-PARTY data (a job board's locationType), where a
 * CHECK turns an unrecognized value into a failed INSERT that costs a real
 * posting. This column's value is chosen by our own writers from a set our
 * own code closes, exactly like status_events.source -- so the constraint
 * can only fail on our own bug, which is what a constraint is for.
 *
 * Adding a value to ApplicationOrigin in src/db/types.ts does NOT widen
 * this CHECK; that needs its own migration, as 'search' did for
 * status_events.source.
 *
 * NO INDEX, deliberately. Both readers of this column filter by user first:
 * the upgrade lookup is `user_id = $1 AND job_url IS NULL AND origin =
 * 'email'` and the import lookup is `user_id = $1`, both served by the
 * existing applications_user_id_idx. A two-value column is also near-useless
 * as an index leading term. If the email importer ever makes the
 * origin-filtered scan hot, the fix is the stored match-key column discussed
 * in src/validation/applicationMatchKey.ts, not an index on this.
 *
 * -----------------------------------------------------------------------
 * DOWN
 * -----------------------------------------------------------------------
 *
 * A true inverse of the SCHEMA: the column and its CHECK go, leaving
 * `applications` in exactly the seven-column shape it had before. It cannot
 * be an inverse of the DATA, and the honest consequence is narrow: after a
 * down-then-up, every row -- including ones the importer had marked 'email'
 * -- reads 'app' again. Those applications are not lost or altered in any
 * other way; only the knowledge that they came from a mailbox is, and
 * nothing in the schema can reconstruct it (an imported application has no
 * job_url and no posting, which is also true of a manual one). Dropping this
 * column can never fail on data.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns(TABLE, {
    [COLUMN]: {
      type: "text",
      notNull: true,
      // The default is what makes every pre-existing row correct with no
      // backfill -- see the header. It also keeps createApplication's and
      // createApplicationFromSearch's INSERTs working unchanged for any
      // writer that does not name the column.
      default: "app",
      comment:
        "Provenance, not capability: 'app' = created by live search, by the user, or by the tracker import; 'email' = found by scanning the user's mailbox. Whether an application can be scored/tailored is the presence of an application_postings row, NOT this column. See the migration header.",
    },
  });
  pgm.addConstraint(TABLE, CHECK_NAME, {
    check: `${COLUMN} IN ('app', 'email')`,
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // dropColumns takes the CHECK and the default with it; naming the
  // constraint separately would fail on the second statement because the
  // first already removed it.
  pgm.dropColumns(TABLE, [COLUMN]);
}
