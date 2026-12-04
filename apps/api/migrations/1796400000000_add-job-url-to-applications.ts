import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Adds applications.job_url, needed by the tracker-import script (ticket
 * 36e2c49) to match an incoming export entry against an existing
 * application without relying on fuzzy company/role text.
 *
 * Nullable: plenty of real entries have no URL at all (the tracker's own
 * "NO_URL" sentinel, per tracker-export-README.md) -- those applications
 * are matched by (company, role) instead, so forcing a value here would
 * mean inventing one. No UNIQUE constraint for the same reason creating
 * NULL-vs-NULL headaches would buy nothing: Postgres already treats
 * distinct NULLs as non-equal under a unique index, so it wouldn't stop
 * two no-URL applications coexisting anyway, and the real invariant ("no
 * URL repeats across the export", per the field guide) is enforced by the
 * import script's own match-before-insert logic, scoped per user, not by
 * the schema.
 *
 * The partial index only covers rows that actually have a URL, since
 * that's the only case the import script looks up by job_url -- a NO_URL
 * app is always looked up by (company, role), never by this column.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn("applications", {
    job_url: {
      type: "text",
    },
  });

  pgm.createIndex("applications", ["user_id", "job_url"], {
    name: "applications_user_id_job_url_idx",
    where: "job_url IS NOT NULL",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropIndex("applications", ["user_id", "job_url"], {
    name: "applications_user_id_job_url_idx",
  });
  pgm.dropColumn("applications", "job_url");
}
