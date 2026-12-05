import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Adds the two columns resume analysis (ticket c025609, design e2887a7)
 * writes to, once per uploaded resume:
 *
 *  - suggested_titles: a jsonb array of job-title strings inferred from
 *    the resume, which the preferences page pre-fills as title chips.
 *  - parsed_summary: a short distilled summary of the resume. Nothing
 *    reads it yet. It exists so a future job-matching feature does not
 *    have to re-read every resume from scratch. It is deliberately NOT the
 *    raw extracted text, and NOT a structured skills/seniority breakdown
 *    (deferred per e2887a7's resolution).
 *
 * BOTH NULLABLE, NO BACKFILL. Null is a normal state, not an error:
 * a resume uploaded before this migration, one whose analysis failed or
 * timed out, one that is unreadable (e.g. a scanned image with nothing
 * legible), one that is not a PDF, or one uploaded while ANTHROPIC_API_KEY
 * is unset all simply have nulls here. The UI treats null exactly like
 * "no suggestions", which is the behaviour from before this ticket.
 *
 * jsonb rather than text[] for suggested_titles, as the ticket specifies:
 * it is model output stored as one opaque value per row, never queried
 * element-wise, and jsonb keeps "null = never analyzed" distinct from
 * "[] = analyzed, nothing to suggest" without any array-NULL subtleties.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumns("resumes", {
    suggested_titles: {
      type: "jsonb",
      notNull: false,
    },
    parsed_summary: {
      type: "text",
      notNull: false,
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumns("resumes", ["suggested_titles", "parsed_summary"]);
}
