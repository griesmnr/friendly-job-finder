import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Makes applications_user_id_job_url_idx UNIQUE (ticket 615f83c, live-search
 * epic c8d2314).
 *
 * WHY. The epic's v1 deduplication decision is "rely on the existing job_url
 * unique index per user -- re-running search never double-creates a row for
 * the same posting". But the index add-job-url-to-applications created is a
 * plain btree, not a unique one: that migration deliberately left uniqueness
 * to the tracker-import script's own match-before-insert logic. A plain
 * index cannot stop a duplicate, so "insert, and treat a unique violation as
 * already-exists" had nothing to violate. Live search is the first writer
 * where that matters: it inserts unattended, it can be re-run at any time,
 * and two runs for one user can overlap (a double-clicked button, or a
 * manual run landing on a future scheduled one). A SELECT-then-INSERT check
 * in application code races in exactly that overlap; a unique index does
 * not -- Postgres resolves it inside the INSERT, which is what lets
 * createApplicationFromSearch (src/db/queries.ts) use
 * `ON CONFLICT ... DO NOTHING` as its whole dedup story.
 *
 * SAME NAME, SAME PARTIAL PREDICATE. Kept as applications_user_id_job_url_idx
 * with `WHERE job_url IS NOT NULL` so the index's meaning is unchanged apart
 * from uniqueness, and so the ON CONFLICT clause can infer it by its columns
 * plus that predicate. The predicate is what keeps URL-less applications
 * (the tracker import's NO_URL entries) exempt: any number of them may share
 * a NULL job_url, exactly as before. Postgres would treat NULLs as distinct
 * anyway, but excluding them keeps the index small and the intent explicit.
 *
 * WHAT THIS DOES NOT DEDUPE. Exact text equality only, per the epic's v1
 * scope: the same posting reached via two URLs (tracking parameters, an
 * apply-URL vs. a description-URL, the same job on two job boards) is still
 * two rows. Fuzzy/cross-source dedup is explicitly deferred (epic c8d2314).
 *
 * EXISTING DATA. up() FAILS (and, with node-pg-migrate's single
 * transaction, changes nothing) if any user already has two applications
 * with the same job_url. It deliberately does not pick a survivor and delete
 * the other: which of two real rows to keep is a data decision for a human.
 * Checked read-only against the dev database before this was written: zero
 * such pairs. The only other job_url writer, scripts/import-tracker.ts, looks
 * up by URL before it inserts or backfills one, so it never produces a
 * duplicate on its own -- this index turns that convention into a guarantee.
 *
 * down() is a true inverse: dropping uniqueness can never fail on data.
 */
const INDEX_NAME = "applications_user_id_job_url_idx";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.dropIndex("applications", ["user_id", "job_url"], { name: INDEX_NAME });
  pgm.createIndex("applications", ["user_id", "job_url"], {
    name: INDEX_NAME,
    unique: true,
    where: "job_url IS NOT NULL",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropIndex("applications", ["user_id", "job_url"], { name: INDEX_NAME });
  pgm.createIndex("applications", ["user_id", "job_url"], {
    name: INDEX_NAME,
    where: "job_url IS NOT NULL",
  });
}
