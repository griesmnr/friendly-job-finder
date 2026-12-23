import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

const APPLICATIONS = "applications";
const MESSAGES = "email_import_messages";
const APPLICATION_FIELDS_CHECK = `${MESSAGES}_application_fields_check`;

/**
 * AN APPLICATION MAY NOW HAVE AN UNKNOWN ROLE (ticket a4a782c).
 *
 * -----------------------------------------------------------------------
 * WHAT THIS IS FIXING, WITH THE NUMBER THAT MOTIVATED IT
 * -----------------------------------------------------------------------
 *
 * Measured on Nicole's real import, 2026-12-22 (ticket 1c6551f): of 53
 * messages reported as "couldn't be matched confidently", 42 were
 * `uncertain_reason = 'no_role'` -- the classifier was CONFIDENT the email
 * was an application (80-100, seventeen at exactly 100) and knew the
 * employer, and could not produce a job title. Only 9 of the 53 were below
 * the confidence threshold at all. So 42 real applications became tally
 * marks for want of a string nobody needs in order to track them.
 *
 * -----------------------------------------------------------------------
 * CHANGE 1: applications.role DROPS NOT NULL -- NULLABLE, NOT A PLACEHOLDER
 * -----------------------------------------------------------------------
 *
 * The cheap alternative was a placeholder string ("Unknown role") written
 * into a column that stays NOT NULL. It is rejected for two reasons, and
 * the first one is a correctness reason rather than a taste one:
 *
 *  1. A PLACEHOLDER IS EQUAL TO ITSELF, and the dedup rule
 *     (src/validation/applicationMatchKey.ts) is equality of
 *     (companyKey, roleKey). Two no-role emails from the same employer --
 *     eleven of the 42 share a company with another -- would key
 *     IDENTICALLY and the importer would create ONE row for TWO
 *     applications. That is a silent MERGE, the single direction ed55128's
 *     rule is forbidden to err in, because a wrong duplicate is a visible
 *     extra row while a wrong merge destroys an application she made and
 *     leaves no trace. Making the placeholder per-row unique (a uuid in the
 *     title) buys the distinctness back only by writing a lie into a column
 *     the UI renders.
 *
 *  2. NULL IS DISTINGUISHABLE FROM A TITLE SOMEONE TYPED, and a placeholder
 *     is not. Nothing stops a user naming an application "Unknown role";
 *     with a placeholder, code that wants to render the absence honestly has
 *     to sniff for a magic string and would sweep her literal title in with
 *     it. With NULL the absence is in the type, so TypeScript names every
 *     site that has to decide what to do about it -- which is how the three
 *     render sites and both dedup call sites in this diff were found rather
 *     than guessed at.
 *
 * The honest cost of nullable, stated rather than discovered: every reader
 * of `role` now handles null, and the two that compare roles must refuse to
 * match a null against anything (see sameApplication, which is the rule).
 *
 * EFFECT ON EXISTING ROWS: NONE. Dropping NOT NULL is a pure widening -- it
 * is a catalog change, it rewrites no rows, every existing role stays
 * exactly the string it is, and no backfill is needed or performed. Nothing
 * that INSERTs a role today has to change.
 *
 * -----------------------------------------------------------------------
 * CHANGE 2: email_import_messages' application-fields CHECK keeps COMPANY
 * -----------------------------------------------------------------------
 *
 * The old constraint was c7015f7's rule at the storage layer: an
 * `application` verdict must carry BOTH a company and a role. Half of that
 * rule survives and half of it is what this ticket overturns. The company
 * half is kept and still enforced in SQL: `uncertain_reason = 'no_company'`
 * (2 of Nicole's 53) stays uncertain, because without an employer there is
 * no row to create -- an application to nobody is not a tracker entry.
 *
 * -----------------------------------------------------------------------
 * CHANGE 3: THE DATA REWRITE -- WHY THIS MIGRATION IS NOT CATALOG-ONLY
 * -----------------------------------------------------------------------
 *
 * This is the part that actually recovers Nicole's 42, and leaving it out
 * would have made this ticket's headline claim false while every test
 * passed.
 *
 * `email_import_messages` is keyed (user_id, gmail_message_id) precisely so
 * a re-scan NEVER re-classifies a message it has already paid for -- that is
 * 1798100000000's whole second reason for existing. Her 42 messages already
 * hold `verdict = 'uncertain', uncertain_reason = 'no_role'`, so changing
 * decideFromReading changes what the classifier would decide about mail it
 * has not read yet and nothing whatsoever about hers. The stored verdict is
 * policy output, this ticket changes the policy, and the stored output has
 * to be brought with it or the fix only applies to the future.
 *
 * So: every stored row that was refused ONLY for the missing role, and that
 * named an employer, is re-decided as the `application` verdict the current
 * policy would give it. The WHERE clause is exactly the predicate that
 * produced the refusal, so this re-decides nothing else: `low_confidence`
 * and `no_company` rows are untouched, and no company-less row is promoted.
 *
 * No confidence re-check is needed or possible from here, and none is
 * written: `no_role` is only ever produced on the >= threshold branch of
 * decideFromReading, so "confidently an application" is already implied by
 * the reason code -- it is the same basis every stored `application` verdict
 * in the table has.
 *
 * It rewrites verdicts and NOTHING else -- no application is created here.
 * Approval stays a thing the user does, one row at a time, through
 * approve-one; this migration only puts the row back in front of her.
 *
 * -----------------------------------------------------------------------
 * DOWN: REVERSIBLE, AND IT REFUSES RATHER THAN DESTROYS
 * -----------------------------------------------------------------------
 *
 * Re-imposing NOT NULL on a column that now holds NULLs cannot be done
 * without either inventing titles or deleting applications. So the down
 * migration CHECKS FIRST and raises a named error naming the count, instead
 * of either doing something destructive or emitting Postgres's own
 * `column "role" contains null values`, which says nothing about what to do.
 * An operator who genuinely wants to roll back must first decide what those
 * applications' titles are -- which is a product decision, not a migration's
 * to make.
 *
 * With no unknown-role applications present the round trip is clean: the
 * verdict rewrite is reversed by its own exact inverse (`application` plus
 * `role IS NULL` is precisely the set this migration created, since the old
 * CHECK made that combination unstorable), the CHECK is restored, and NOT
 * NULL goes back on.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.alterColumn(APPLICATIONS, "role", { notNull: false });

  pgm.dropConstraint(MESSAGES, APPLICATION_FIELDS_CHECK);
  pgm.addConstraint(MESSAGES, APPLICATION_FIELDS_CHECK, {
    check: "verdict <> 'application' OR company IS NOT NULL",
  });

  // Change 3. The predicate IS decideFromReading's old refusal, inverted.
  pgm.sql(`
    UPDATE ${MESSAGES}
       SET verdict = 'application',
           uncertain_reason = NULL,
           updated_at = now()
     WHERE verdict = 'uncertain'
       AND uncertain_reason = 'no_role'
       AND company IS NOT NULL
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // THE REFUSAL. Two shapes make this rollback impossible without data loss,
  // and both are reported by name with their counts rather than left to
  // Postgres to complain about obliquely further down.
  pgm.sql(`
    DO $$
    DECLARE
      unknown_roles bigint;
      approved_unknowns bigint;
    BEGIN
      SELECT count(*) INTO unknown_roles FROM ${APPLICATIONS} WHERE role IS NULL;
      SELECT count(*) INTO approved_unknowns
        FROM ${MESSAGES}
       WHERE verdict = 'application' AND role IS NULL AND application_id IS NOT NULL;
      IF unknown_roles > 0 OR approved_unknowns > 0 THEN
        RAISE EXCEPTION
          'a4a782c down: % application(s) have an unknown role and % approved import message(s) created one; re-imposing role NOT NULL would require inventing or deleting them. Decide what those titles are first.',
          unknown_roles, approved_unknowns;
      END IF;
    END
    $$;
  `);

  // The exact inverse of the up rewrite. `verdict = 'application' AND role IS
  // NULL` is precisely the set up() created: the old CHECK restored below
  // made that combination unstorable, so no such row predates this
  // migration. The guard above has already established none of them was
  // approved, so none of them carries an application_id that the restored
  // CHECK would reject.
  pgm.sql(`
    UPDATE ${MESSAGES}
       SET verdict = 'uncertain',
           uncertain_reason = 'no_role',
           updated_at = now()
     WHERE verdict = 'application'
       AND role IS NULL
  `);

  pgm.dropConstraint(MESSAGES, APPLICATION_FIELDS_CHECK);
  pgm.addConstraint(MESSAGES, APPLICATION_FIELDS_CHECK, {
    check: "verdict <> 'application' OR (company IS NOT NULL AND role IS NOT NULL)",
  });

  pgm.alterColumn(APPLICATIONS, "role", { notNull: true });
}
