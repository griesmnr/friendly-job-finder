import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * application_preferences: one row per user (ticket 048f161, epic c02e645).
 * These are the answers a future apply assistant would put on a job
 * application. Nothing reads them to apply or submit anything yet; this
 * table only stores them. It has the same shape as search_preferences:
 * user_id is the primary key, the row is overwritten in place on every save
 * (upsertApplicationPreferences in src/db/queries.ts), and it is not
 * history.
 *
 * "Is it configured?" is simply "does this user have a row"
 * (findApplicationPreferences(userId) !== null). There is no `configured`
 * column. That keeps the signal from drifting out of step with the data.
 *
 * Voluntary disclosures (race, gender, veteran, disability, pronouns) are
 * deliberately NOT in this table. They live in voluntary_disclosures
 * (the next migration) so that they can be deleted on their own.
 *
 * NOT IN THIS TABLE, ON PURPOSE: "which resume version to send" (excluded
 * by the one-resume decision on git-bug 2876bb5), and any "saved questions"
 * bank (deferred to the apply mechanism's own design pass).
 *
 * NULL vs. DEFAULT. Most answers are NULLABLE, and NULL means "the user has
 * not answered". That is different from false: an unanswered "Are you
 * authorized to work in the US?" must never be read as "No". Exceptions,
 * NOT NULL with a fixed default:
 *
 *  - the four opt_in_* columns and the two consents
 *    (background_check_consent, resume_upload_consent): default false.
 *    For consent and opt-ins, "never said yes" has to mean no.
 *  - resume_upload_consent is a BLANKET grant. It covers resumes already
 *    uploaded as well as later ones (Nicole, git-bug 048f161 comment,
 *    2026-12-07), so it is one boolean per user, not one per resume.
 *  - submission_mode: default 'prep_only', the cautious choice. A CHECK
 *    allows exactly 'prep_only' | 'submit_on_behalf'. It is a CHECK on text
 *    rather than a Postgres enum, same as search_runs.triggered_by and
 *    status_events.status: a CHECK can be replaced in one transaction, but
 *    a value cannot be removed from an enum at all.
 *  - skill_ratings and ai_tools_used: empty object / empty array.
 *
 * Booleans are phrased positively (requires_sponsorship, willing_to_relocate,
 * has_non_compete) so true always means "yes" to the question as written,
 * with no double negatives. The epic's wording maps like this: "no
 * sponsorship" = requires_sponsorship false, "no relocation" =
 * willing_to_relocate false, "no outside business / non-compete / government
 * ties" = the has_* columns false.
 *
 * Range CHECKs are here as well as in the route (src/application-preferences/
 * routes.ts). The route turns bad input into a clean 400 before anything
 * reaches the database; the CHECKs make sure a row written any other way
 * still cannot hold nonsense:
 *
 *  - years_of_experience: integer 0-80.
 *  - max_travel_percent: integer 0-100 (e.g. 40 for "up to 40% travel").
 *  - min_annual_salary_usd: integer >= 0, whole US dollars a year ("never
 *    under $X").
 *  - skill_ratings: jsonb object of skill name -> whole number 0-10, e.g.
 *    {"Python": 7}. A map rather than one column per skill, so a new skill
 *    is a new key and not a migration. The second CHECK uses a STRICT-mode
 *    jsonpath filter to reject any value that is not a whole number in
 *    range, including an array value such as {"Python": [7]} (see the
 *    comment on the CHECK itself for why lax mode would let that through).
 *
 *    What this column does NOT enforce, on purpose: epic c02e645's
 *    Experience group says the assistant must never claim a skill the user
 *    has not actually used. That is a truthfulness question, and no
 *    database constraint can check whether a rating reflects real use. It
 *    is handled in the form instead (ticket f92db7c, the application-
 *    preferences page), which is where the user can be warned or asked to
 *    confirm. This is a deliberate scoping decision (recorded on git-bug
 *    048f161), not an oversight.
 */
const SUBMISSION_MODES = ["prep_only", "submit_on_behalf"] as const;

export async function up(pgm: MigrationBuilder): Promise<void> {
  const text = { type: "text" } as const;
  const answer = { type: "boolean" } as const;
  const falseUnlessGiven = { type: "boolean", notNull: true, default: false } as const;

  pgm.createTable(
    "application_preferences",
    {
      user_id: {
        type: "uuid",
        primaryKey: true,
        references: "users",
        onDelete: "CASCADE",
      },

      // Basics
      first_name: text,
      middle_name: text,
      last_name: text,
      email: text,
      phone: text,
      city: text,
      linkedin_url: text,
      github_url: text,

      // Eligibility
      authorized_to_work_in_us: answer,
      requires_sponsorship: answer,
      us_citizen: answer,
      can_start_immediately: answer,

      // Location
      current_location: text,
      target_location: text,
      willing_to_relocate: answer,
      office_days_ok: answer,
      max_travel_percent: {
        type: "integer",
        check: "max_travel_percent BETWEEN 0 AND 100",
      },

      // Pay
      accepts_posted_salary_midpoint: answer,
      min_annual_salary_usd: {
        type: "integer",
        check: "min_annual_salary_usd >= 0",
      },

      // Opt-ins
      opt_in_newsletters: falseUnlessGiven,
      opt_in_job_alerts: falseUnlessGiven,
      opt_in_sms: falseUnlessGiven,
      opt_in_whatsapp: falseUnlessGiven,

      // Background
      has_outside_business: answer,
      has_non_compete: answer,
      has_government_ties_or_conflicts: answer,
      background_check_consent: falseUnlessGiven,

      // Experience
      years_of_experience: {
        type: "integer",
        check: "years_of_experience BETWEEN 0 AND 80",
      },
      skill_ratings: {
        type: "jsonb",
        notNull: true,
        default: pgm.func("'{}'::jsonb"),
      },
      ai_tools_used: {
        type: "text[]",
        notNull: true,
        default: pgm.func("'{}'::text[]"),
      },

      // Misc
      how_did_you_hear_about_us: text,
      resume_upload_consent: falseUnlessGiven,

      // Submission
      submission_mode: {
        type: "text",
        notNull: true,
        default: "prep_only",
        check: `submission_mode IN (${SUBMISSION_MODES.map((mode) => `'${mode}'`).join(", ")})`,
      },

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
    },
    {
      constraints: {
        check: [
          "jsonb_typeof(skill_ratings) = 'object'",
          // `strict` is required. In the default (lax) mode, jsonpath unwraps
          // arrays before the filter runs, so {"a":[5]}, {"a":[5,6]} and
          // even {"a":[]} would all pass. In strict mode an array value is
          // tested as an array, fails `@.type() != "number"`, and the row is
          // rejected. `silent => true` matters only when the value is not an
          // object at all (e.g. [7]): strict `$.*` would raise a jsonpath
          // error there, and silent turns that into NULL so that the CHECK
          // above rejects the row with an ordinary check violation (23514).
          `NOT jsonb_path_exists(skill_ratings, 'strict $.* ? (@.type() != "number" || @ < 0 || @ > 10 || @.floor() != @)', '{}', true)`,
        ],
      },
    },
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("application_preferences");
}
