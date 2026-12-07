import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * voluntary_disclosures: a user's answers to the voluntary
 * self-identification questions on job applications (race, gender, veteran
 * status, disability status, pronouns). One row per user. Ticket 048f161,
 * epic c02e645.
 *
 * THIS IS SENSITIVE PERSONAL DATA, collected for real from day one. Any user
 * may give a real answer, not only "decline" (Nicole's correction on
 * c02e645). The handling decisions, made by Nicole on 2026-12-07 (git-bug
 * 048f161 comment), are:
 *
 *  - SEPARATE TABLE. These answers are not columns on
 *    application_preferences, so nothing that reads or writes ordinary
 *    preferences touches them. They have their own query functions and
 *    their own endpoints (/application-preferences/voluntary-disclosures).
 *  - INDEPENDENTLY DELETABLE. A user can wipe this row without touching the
 *    rest of their application preferences: deleteVoluntaryDisclosures
 *    (src/db/queries.ts) and DELETE /application-preferences/
 *    voluntary-disclosures. That really deletes the row (no soft delete, no
 *    "cleared" flag). Deleting the user (scripts/reset-user.ts, or any
 *    future account deletion) removes it too, through ON DELETE CASCADE.
 *  - NOT ENCRYPTED AT REST, for v1. That matches the rest of this app:
 *    nothing else is encrypted at rest except the Google OAuth tokens,
 *    which are credentials. This is an explicit v1-only decision. Revisit it
 *    (encryption, access auditing) before this app serves anyone beyond
 *    Nicole and friends.
 *
 * The FK goes to users, not to application_preferences. Each table can then
 * be saved or deleted without the other existing first, and saving
 * disclosures does not make application preferences count as "configured".
 *
 * COLUMNS. Each answer is a NULLABLE text with a CHECK listing exactly the
 * allowed choices. 'decline_to_answer' is one real choice among the others,
 * never a default. NULL means "not answered", which is different from
 * declining. The choices are copied from RACE_OPTIONS etc. in
 * packages/shared/src/index.ts as they were when this migration was
 * written. A migration must not import them, because it has to keep
 * meaning the same thing later. test/application-preferences.test.ts
 * checks that every shared option is accepted here.
 *
 * Changing a list later means a new migration that drops and re-adds that
 * CHECK, plus the matching change to the shared list.
 */
const OPTIONS = {
  race: [
    "american_indian_or_alaska_native",
    "asian",
    "black_or_african_american",
    "hispanic_or_latino",
    "native_hawaiian_or_other_pacific_islander",
    "white",
    "two_or_more_races",
    "decline_to_answer",
  ],
  gender: ["female", "male", "non_binary", "decline_to_answer"],
  veteran_status: ["protected_veteran", "not_a_protected_veteran", "decline_to_answer"],
  disability_status: ["has_disability", "no_disability", "decline_to_answer"],
  pronouns: ["she_her", "he_him", "they_them", "decline_to_answer"],
} as const;

function oneOf(column: keyof typeof OPTIONS): { type: "text"; check: string } {
  return {
    type: "text",
    check: `${column} IN (${OPTIONS[column].map((option) => `'${option}'`).join(", ")})`,
  };
}

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("voluntary_disclosures", {
    user_id: {
      type: "uuid",
      primaryKey: true,
      references: "users",
      onDelete: "CASCADE",
    },
    race: oneOf("race"),
    gender: oneOf("gender"),
    veteran_status: oneOf("veteran_status"),
    disability_status: oneOf("disability_status"),
    pronouns: oneOf("pronouns"),
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    updated_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("voluntary_disclosures");
}
