// --------------------------------------------------------------------------
// Operator tool: deletes ONE user, found by exact email, and everything that
// belongs to them (ticket 2b61ad8). Exists so Nicole can re-run onboarding
// on her own account as if she were a brand-new visitor.
//
// No HTTP endpoint, no scheduling, never imported by the app. It is run by
// hand, only when Nicole asks for it, against whatever Postgres the
// POSTGRES_* env vars point at (src/db/config.ts), same as migrate.ts and
// import-tracker.ts.
//
//   tsx scripts/reset-user.ts <email>             # DRY RUN: preview only, no writes
//   tsx scripts/reset-user.ts <email> --confirm   # really delete
//
// SAFETY SHAPE, mirroring eval-resume-titles.ts's --live:
//
//  - Dry run is the default. Without the exact flag --confirm, the work runs
//    inside a READ ONLY transaction, so Postgres itself rejects any write,
//    not just this code's good intentions. Any other unrecognised flag is a
//    usage error rather than a silent dry run, so a typo such as --confrim
//    is reported instead of looking like a run that did nothing.
//  - The email must match a users.email value EXACTLY (byte-for-byte, no
//    trimming, case folding or LIKE). The app stores emails trimmed and
//    lowercased (normalizeEmail in src/db/queries.ts); if the given text
//    only matches after that normalisation, the script says so and stops.
//    It never acts on the normalised form itself.
//  - Zero matches or more than one match is an error, with no changes.
//    users.email is UNIQUE (migrations/1796284891589_create-users.ts), so
//    more than one should be impossible; if it ever happens it needs a
//    person to investigate, not a script to delete all of them.
//
// WHAT GETS DELETED. Only the users row is deleted explicitly. Everything
// else goes through the schema's ON DELETE CASCADE foreign keys, checked
// against the migrations when this was written:
//
//   applications.user_id        -> users  CASCADE  (..._create-applications.ts)
//   status_events.application_id-> applications CASCADE (..._create-status-events.ts)
//   sessions.user_id            -> users  CASCADE  (..._create-sessions.ts)
//   google_oauth_tokens.user_id -> users  CASCADE  (..._create-google-oauth-tokens.ts)
//   search_preferences.user_id  -> users  CASCADE  (..._create-search-preferences.ts)
//   seen_job_titles.user_id     -> users  CASCADE  (..._create-seen-job-titles.ts)
//   resumes.user_id             -> users  CASCADE  (..._create-resumes.ts)
//   search_runs.user_id         -> users  CASCADE  (..._create-search-runs.ts)
//   application_preferences.user_id -> users CASCADE (..._create-application-preferences.ts)
//   voluntary_disclosures.user_id   -> users CASCADE (..._create-voluntary-disclosures.ts)
//   applybot_jobs.user_id           -> users CASCADE (..._create-applybot-jobs.ts)
//   applybot_jobs.application_id    -> applications CASCADE (same migration)
//   applybot_job_plans.user_id      -> users CASCADE
//                                       (..._applybot-pause-resume.ts)
//   applybot_job_plans.(job_id, user_id) -> applybot_jobs (id, user_id) CASCADE
//                                       (same migration)
//   applybot_job_questions.user_id  -> users CASCADE (same migration)
//   applybot_job_questions.(job_id, user_id) -> applybot_jobs (id, user_id)
//                                       CASCADE (same migration)
//   application_resume_scores.application_id -> applications CASCADE
//                                       (..._create-application-resume-scores.ts)
//   application_resume_scores.resume_id      -> resumes CASCADE (same migration)
//   application_postings.application_id      -> applications CASCADE
//                                       (..._create-application-postings.ts)
//   tailored_resumes.application_id          -> applications CASCADE
//                                       (..._create-tailored-resumes.ts)
//   tailored_resumes.resume_id               -> resumes CASCADE (same migration)
//   tailored_resume_score_ceilings.application_id -> applications CASCADE
//                            (..._tailored-resume-offered-edits-ceiling.ts)
//   tailored_resume_score_ceilings.resume_id -> resumes CASCADE (same migration)
//   email_import_scans.user_id               -> users CASCADE
//                                       (..._create-email-import-scans.ts)
//   email_import_messages.user_id            -> users CASCADE (same migration)
//   email_import_messages.scan_id            -> email_import_scans CASCADE
//                                       (same migration)
//   email_import_messages.application_id     -> applications CASCADE
//                                       (same migration)
//   applybot_saved_answers.user_id            -> users CASCADE
//                                       (..._applybot-saved-answers.ts)
//   applybot_saved_answer_uses.saved_answer_id -> applybot_saved_answers
//                                       CASCADE (same migration)
//   applybot_saved_answer_uses.application_id -> applications CASCADE
//                                       (same migration)
//   application_posting_clicks.user_id        -> users CASCADE
//                                       (..._create-application-posting-clicks.ts)
//   application_posting_clicks.application_id -> applications SET NULL
//                                       (1799100000000_posting-click-retention.ts,
//                                       ticket 579a412 -- see below)
//
// application_posting_clicks (ticket 2533436, Part 1) carries its own
// user_id, like applybot_jobs above, so the user path is direct; its
// application_id is a SECOND, redundant route to the same deletion, not
// the only one, same shape as applybot_jobs.application_id.
//
// **CORRECTED by ticket 579a412: this key is no longer CASCADE.** It
// shipped as CASCADE in 1799000000000_create-application-posting-clicks.ts
// on the reasoning that a click record has no recomputation cost and is
// only ever meaningful attached to the application it was about -- but
// Nicole decided ("we should probably save the record") that a click is
// evidence that cannot be reconstructed and should outlive the application
// it points at, same posture as email_import_messages.application_id
// above. 1799100000000_posting-click-retention.ts made `posting_url`
// mandatory at insert (so an orphaned row stays self-describing) and only
// then swapped the FK to SET NULL -- see that migration's header for why
// the swap alone, without the NOT NULL, would make
// DELETE /applications/:id fail outright on this table's own CHECK.
//
// application_resume_scores (ticket 2b94cb8) is the one table here that
// reaches the user through TWO parents and has no user_id of its own: a
// match score belongs to an (application, resume) pair, both of which are
// the user's. Deleting the user cascades into applications and resumes, and
// each of those cascades into this table -- so a score row is removed by
// either path, and both FKs have to be declared below or
// assertExpectedForeignKeys refuses to run at all.
//
// tailored_resumes (ticket 64d0d83) is the same shape, for the same reason:
// a tailored attempt belongs to an (application, source resume) pair, both
// of which are the user's, and it has no user_id of its own either.
//
// applybot_job_plans and applybot_job_questions (ticket a7c7578) are a shape
// no other table here has: each carries its own user_id AND a COMPOSITE
// foreign key (job_id, user_id) -> applybot_jobs (id, user_id). The
// composite one is deliberate -- it is what makes a plan or a question
// unable to name a different owner than the job it belongs to, so scoping a
// read by user_id is provably scoping it to the job's owner rather than
// merely conventionally. For THIS script it means two things: the user path
// is direct (so the counts below are plain `WHERE user_id = $1`, no
// join-through-a-parent), and the composite key shows up in the live catalog
// as TWO rows -- `<table>.job_id -> applybot_jobs` and
// `<table>.user_id -> applybot_jobs` -- because assertExpectedForeignKeys
// renders one line per referencing COLUMN. All three lines per table have to
// be declared below or it refuses to run at all.
//
// email_import_messages (ticket d558d48) is the first table here with THREE
// parents, and unlike the two above it DOES carry its own user_id -- so the
// user path is direct and the other two (its scan, and the application an
// approved row created) are additional routes to the same deletion rather
// than the only ones. Nothing is reached twice that would not have been
// reached once; what the extra FKs mean for the counts is nothing, and what
// they mean for the lists below is that all three have to be declared or
// assertExpectedForeignKeys refuses to run.
//
// Its application_id key is the one foreign key here that does NOT cascade
// (ON DELETE SET NULL since migration 1798300000000, ticket 945e806) -- see
// EXPECTED_SET_NULL_FOREIGN_KEYS for why, and why it changes nothing about
// what this script deletes or counts.
//
// (magic_link_tokens also cascaded but was dropped by
// 1796316189146_drop-magic-link-tokens.ts.) Anonymous resume uploads that
// were never linked to a user have user_id NULL and are not touched.
//
// The script does not trust that list on faith at run time.
// assertExpectedForeignKeys reads the live catalog first and refuses to run,
// dry run included, if any foreign key into these tables differs from it.
// For example, a new table referencing users would otherwise either be
// deleted without appearing in the counts or block the delete. After the
// delete, still inside the same transaction, it recounts and rolls
// everything back if anything belonging to the user is left.
//
// LOCKING, so the counts printed are exactly what the delete removed.
// Before counting, lockUserData takes FOR UPDATE on EVERY row the delete
// will remove -- parents first, with one deliberate exception noted below
// -- so no other transaction can add or remove one of them between the
// count and the delete:
//
//  - Inserting a child row (or re-pointing one at this user's data) makes
//    Postgres's foreign-key check take FOR KEY SHARE on the referenced
//    parent row, which conflicts with FOR UPDATE, so it waits. The users
//    row alone is NOT enough: a status_events insert references an
//    applications row, not the users row, so the user's applications rows
//    are locked too. (The strength matters: FOR NO KEY UPDATE would not
//    conflict with FOR KEY SHARE and would not block that insert.)
//  - Deleting a child row (logout deleting a session, disconnecting Google)
//    takes no lock on the parent at all, so locking the parent cannot stop
//    it. Nor does an UPDATE that leaves the foreign key alone (a live search
//    closing its search_runs row). Each of the user's own rows in every
//    table is locked as well, which makes those writes wait.
//
// A transaction that already holds one of those locks makes lockUserData
// wait for it to finish; the count statements run after that, so they see
// its result.
//
// Two orderings are doing work in there and they are not the same thing.
// TABLE order (parents before children) is what keeps a concurrent
// FK-checking insert blocking on a parent this transaction already holds
// instead of racing it. ROW order within each table (ticket f4cfe8d) is
// what keeps this script from deadlocking against the APP locking the same
// rows -- the app's own sites order by id, so these do too. See
// lockUserData's doc comment; the row ordering looks like decoration from
// inside either call site alone, which is why it is spelled out at both.
//
// TABLE order is a property of a PAIR of sites in exactly the same way, and
// ticket 0539b7f is the measured proof: both halves of that deadlock ordered
// their rows correctly, and the cycle was between TABLES -- approve held
// email_import_messages and wanted `users` (its INSERT INTO applications
// checks that FK), while this script held `users` and was walking down to
// email_import_messages. See the comment at findExactlyOneUser's call in
// resetUser for which half was changed and why it was not this one.
//
// WHICH IS WHY "PARENTS FIRST" IS A CONVENTION AND NOT A GUARANTEE (ticket
// d09a192, measured as 40P01 too). Parents-first is correct for THIS site
// considered alone, and it is still what every pair here follows but one.
// But if the application reaches the same two tables CHILD THEN PARENT,
// following the convention here is exactly what inverts the pair -- and that
// is what happened to email_import_messages / email_import_scans, because
// re-pointing a message's `scan_id` locks the message row and then FK-checks
// the scan row. Those two are now locked CHILD FIRST, deliberately; see
// EMAIL_IMPORT_TABLES for the full argument. Before adding a table here,
// look at what the APP does with it, not only at where it sits in the
// cascade.
// --------------------------------------------------------------------------

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { closePool, getPool } from "../src/db/client.js";
import { normalizeEmail } from "../src/db/queries.js";

export const USAGE = "Usage: tsx scripts/reset-user.ts <email> [--confirm]";

/** A problem with how the script was invoked or what it was pointed at. Nothing was changed. */
export class ResetUserError extends Error {}

export interface ResetUserArgs {
  email: string;
  confirm: boolean;
}

/**
 * Parses argv (process.argv.slice(2)). Exactly one positional email is
 * required; --confirm is the only flag. A bare "--" (which `pnpm run`
 * forwards) is ignored.
 */
export function parseResetUserArgs(argv: readonly string[]): ResetUserArgs {
  let confirm = false;
  const positionals: string[] = [];
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg === "--confirm") {
      confirm = true;
    } else if (arg.startsWith("-")) {
      throw new ResetUserError(`Unknown option "${arg}". The only option is --confirm. ${USAGE}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length === 0) {
    throw new ResetUserError(`An email address is required. ${USAGE}`);
  }
  if (positionals.length > 1) {
    throw new ResetUserError(
      `Expected exactly one email address, got ${positionals.length}: ${positionals.map((p) => JSON.stringify(p)).join(", ")}. ${USAGE}`,
    );
  }
  const email = positionals[0];
  if (email.trim() === "") {
    throw new ResetUserError(`The email address must not be empty. ${USAGE}`);
  }
  return { email, confirm };
}

/** Row counts for everything that belongs to one user. Every value is an exact count. */
export interface UserDataCounts {
  applications: number;
  statusEvents: number;
  /** Per-resume match scores (ticket 2b94cb8) -- reached via applications, like statusEvents. */
  applicationResumeScores: number;
  /**
   * The posting text each search-found application was created from
   * (ticket 50c8135) -- one row per application created by live search,
   * reached via applications. Applications created any other way
   * (the tracker import, a manual add) have none, so this count is
   * normally at or below `applications` rather than equal to it.
   */
  applicationPostings: number;
  /**
   * Tailored-resume attempts (ticket 64d0d83) -- reached via applications,
   * like applicationResumeScores above; no write path exists yet (no
   * endpoint, no UI, no AI call -- see that ticket's scope), so this is
   * normally 0.
   */
  tailoredResumes: number;
  resumes: number;
  searchPreferences: number;
  /**
   * Job titles this user has been offered or has saved, with whether she
   * removed each one (ticket 43b1ee8) -- written both by GET
   * /preferences/suggested-titles and by every preferences save.
   */
  seenJobTitles: number;
  searchRuns: number;
  applicationPreferences: number;
  voluntaryDisclosures: number;
  applybotJobs: number;
  /**
   * ApplyBot fill plans (ticket a7c7578): what the bot DECIDED to put in
   * each control of one application's form. Normally 0 -- nothing writes
   * this table yet (no fill step has landed) -- and the most
   * identity-dense row in this list when it is not: a plan is a second copy
   * of the user's name, phone, email and eligibility answers, indexed by
   * employer. See the migration's RETENTION paragraph.
   */
  applybotJobPlans: number;
  /**
   * Questions a paused ApplyBot job is waiting on (ticket a7c7578), one row
   * each, with the user's answer once they give one.
   */
  applybotJobQuestions: number;
  /**
   * Answers the user asked to keep for future applications (ticket
   * 6aff263) -- one row per question they ticked "save this answer for
   * future applications" beside. Keyed by user and question text, and
   * reused on whatever the user applies to next.
   *
   * (An earlier wording called these "the only rows in this list that
   * outlive every application", which the `fable` review of 6aff263
   * correctly refuted: several of the counts above outlive applications
   * too. What is true of these and of nothing else here is that no other
   * table in the list cascades into them.)
   */
  applybotSavedAnswers: number;
  /**
   * Which applications actually filled a form from one of those answers
   * (ticket 6aff263) -- one row per (saved answer, application), which is
   * what makes the usage count the preferences section shows "once per
   * application" rather than once per planning pass.
   */
  applybotSavedAnswerUses: number;
  /** Email-import scans (ticket d558d48) -- one per press of "Import
   * applications from email", however many requests it took to finish. */
  emailImportScans: number;
  /**
   * One row per message of this user's mailbox that has ever been read and
   * classified (ticket d558d48). Normally the largest count here after
   * status_events, and the only one that represents money already spent:
   * deleting these means a future scan pays to classify the same mail
   * again.
   */
  emailImportMessages: number;
  sessions: number;
  googleOAuthTokens: number;
  /**
   * Recorded clicks on a posting link (ticket 2533436, Part 1). Carries its
   * own user_id, like applybotJobs above, so this is a direct count, not
   * reached through `applications`. Append-only, and normally small --
   * one row per real click a human made, nothing synthetic writes it.
   */
  applicationPostingClicks: number;
}

export interface ResetUserResult {
  mode: "dry-run" | "deleted";
  user: { id: string; email: string };
  /** In a dry run, what would be deleted; with --confirm, what was deleted. */
  counts: UserDataCounts;
}

/**
 * Every foreign key that points into the user's data, as
 * "child_table.column -> parent_table", all ON DELETE CASCADE. See the
 * header for which migration created each one.
 */
export const EXPECTED_CASCADE_FOREIGN_KEYS: readonly string[] = [
  "application_posting_clicks.user_id -> users",
  "application_preferences.user_id -> users",
  "application_postings.application_id -> applications",
  "application_resume_scores.application_id -> applications",
  "application_resume_scores.resume_id -> resumes",
  // Ticket a7c7578's two tables. THREE entries each, not two: `user_id`
  // cascades to `users` directly, and the COMPOSITE key
  // (job_id, user_id) -> applybot_jobs (id, user_id) is rendered one line
  // per referencing column by assertExpectedForeignKeys. See the header.
  "applybot_job_plans.job_id -> applybot_jobs",
  "applybot_job_plans.user_id -> applybot_jobs",
  "applybot_job_plans.user_id -> users",
  "applybot_job_questions.job_id -> applybot_jobs",
  "applybot_job_questions.user_id -> applybot_jobs",
  "applybot_job_questions.user_id -> users",
  "applybot_jobs.application_id -> applications",
  "applybot_jobs.user_id -> users",
  // Ticket 6aff263's two saved-answer tables (migration 1800000000000).
  // THREE entries, because `applybot_saved_answer_uses` has two parents:
  // the saved answer it counts a use of, and the application that used it.
  // `applybot_saved_answers` itself carries `user_id` directly, like
  // `applybot_jobs` above.
  "applybot_saved_answer_uses.application_id -> applications",
  "applybot_saved_answer_uses.saved_answer_id -> applybot_saved_answers",
  "applybot_saved_answers.user_id -> users",
  "applications.user_id -> users",
  // Ticket d558d48's two email-import tables. `email_import_messages` has
  // THREE parents (its user, its scan, and -- once approved -- the
  // application it created); see that migration's header on the sharp edge
  // of the scan_id one. Two of the three cascade -- the third is in
  // EXPECTED_SET_NULL_FOREIGN_KEYS below.
  "email_import_messages.scan_id -> email_import_scans",
  "email_import_messages.user_id -> users",
  "email_import_scans.user_id -> users",
  "google_oauth_tokens.user_id -> users",
  "resumes.user_id -> users",
  "search_preferences.user_id -> users",
  "search_runs.user_id -> users",
  "seen_job_titles.user_id -> users",
  "sessions.user_id -> users",
  "status_events.application_id -> applications",
  "tailored_resumes.application_id -> applications",
  "tailored_resumes.resume_id -> resumes",
  // Ticket 6809999's offered-edits ceiling cache (migration
  // 1799400000000). Same two-parent shape as tailored_resumes and
  // application_resume_scores, so both halves are declared. It is NOT in
  // USER_DATA_TABLES below and does not need to be: that list names the
  // PARENT tables this check scans for inbound keys, and nothing references
  // this one. Its rows go when either parent does.
  "tailored_resume_score_ceilings.application_id -> applications",
  "tailored_resume_score_ceilings.resume_id -> resumes",
  "voluntary_disclosures.user_id -> users",
];

/**
 * The foreign keys into user data that are deliberately NOT ON DELETE
 * CASCADE. Three now, not two -- `application_posting_clicks.application_id`
 * joined this list under ticket 579a412; the other two are both on the same
 * table and both decisions with a ticket behind them.
 *
 * `email_import_messages.application_id` became ON DELETE SET NULL in
 * migration 1798300000000 (ticket 945e806), because cascading destroyed the
 * classifier verdict that was paid for to find the application -- so
 * deleting an application made the next scan re-fetch that email, pay to
 * classify it a second time, and offer the same row straight back. See that
 * migration's header for the full argument.
 *
 * `email_import_messages.status_application_id` arrived ON DELETE SET NULL in
 * migration 1798500000000 (ticket 904e7bc), for exactly that reason applied to
 * the other thing an email can do to the tracker: move an existing
 * application's status. Cascading would delete the row recording that this
 * email has already had its say, and the next scan would then apply the same
 * rejection a second time.
 *
 * `application_posting_clicks.application_id` became ON DELETE SET NULL in
 * migration 1799100000000 (ticket 579a412): Nicole decided a recorded click
 * is evidence that cannot be reconstructed and should outlive the
 * application it points at, the same posture as the two above. Unlike
 * them, there was a real obstacle -- an orphaned row with a NULL
 * `application_id` and a NULL `posting_url` identifies nothing and trips
 * this table's own CHECK -- so that migration also made `posting_url`
 * mandatory at insert before touching the FK. See that migration's header.
 *
 * NEITHER OF THE FIRST TWO CHANGES ANYTHING FOR THIS SCRIPT.
 * `email_import_messages` carries its own `user_id` with a direct CASCADE
 * to `users`, so every one of this user's message rows is still removed by
 * deleting the user; both of those were only ever an additional route to
 * the same deletion. `application_posting_clicks` is the same shape, via
 * ITS OWN direct `user_id -> users` CASCADE (still in
 * EXPECTED_CASCADE_FOREIGN_KEYS above) -- so this one doesn't change
 * anything for this script either. The counts below are unaffected for
 * the same reason, for all three.
 *
 * Kept as its own list rather than by softening the check: anything else that
 * stops cascading is still drift, and this script still refuses to run on it.
 */
export const EXPECTED_SET_NULL_FOREIGN_KEYS: readonly string[] = [
  "application_posting_clicks.application_id -> applications",
  "email_import_messages.application_id -> applications",
  "email_import_messages.status_application_id -> applications",
];

const USER_DATA_TABLES = [
  "users",
  "applications",
  "status_events",
  "application_resume_scores",
  // Ticket 50c8135's posting snapshots. Reaches the user through
  // `applications` only, like status_events.
  "application_postings",
  // Ticket 64d0d83's tailored-resume attempts. Reaches the user through
  // TWO parents, like application_resume_scores above.
  "tailored_resumes",
  "resumes",
  "search_preferences",
  "seen_job_titles",
  "search_runs",
  "application_preferences",
  "voluntary_disclosures",
  "applybot_jobs",
  // Ticket a7c7578's two ApplyBot tables, both children of applybot_jobs --
  // listed AFTER it, parents first, matching the FOR UPDATE order below.
  "applybot_job_plans",
  "applybot_job_questions",
  // Ticket 6aff263's saved answers and their per-application usage rows.
  // Listed parent-first, like the applybot_jobs group above. The answer
  // text is the user's own words, kept deliberately OUTSIDE any one
  // application so that a future one can reuse it.
  //
  // WHY THEY HAVE TO BE LISTED, stated precisely -- corrected by the
  // `fable` review of 6aff263, which said so of an earlier wording: these
  // are NOT "the only rows here that outlive every application"
  // (`application_preferences`, `voluntary_disclosures`, `resumes`,
  // `search_preferences`, `sessions` and `google_oauth_tokens` all do, and
  // the first two are reused on every application). The true reason is
  // narrower: NOTHING ELSE IN THIS LIST CASCADES INTO THEM. Their only
  // inbound path is `users`, so an unlisted pair would simply never be
  // counted or locked.
  "applybot_saved_answers",
  "applybot_saved_answer_uses",
  // Ticket d558d48's email-import scans, and the per-message verdicts that
  // hang off them. Listed BEFORE sessions only to keep the printed order
  // roughly "biggest/most interesting first"; nothing depends on it.
  "email_import_scans",
  "email_import_messages",
  "sessions",
  "google_oauth_tokens",
  // Ticket 2533436's click log, carrying its own user_id like
  // applybot_jobs above -- the user path is direct.
  "application_posting_clicks",
];

/**
 * Refuses to go on unless the foreign keys into the user's data are exactly
 * EXPECTED_CASCADE_FOREIGN_KEYS plus EXPECTED_SET_NULL_FOREIGN_KEYS, with
 * each one's ON DELETE action being the one its list names. Without this, the
 * printed counts could silently leave out a table added later -- and a key
 * that quietly stopped cascading would leave rows behind that the recount at
 * the end would then (correctly) refuse the whole delete over, with no
 * explanation of which key changed.
 */
async function assertExpectedForeignKeys(client: PoolClient): Promise<void> {
  const result = await client.query<{ fk: string; on_delete: string }>(
    `SELECT format('%s.%s -> %s', child.relname, att.attname, parent.relname) AS fk,
            con.confdeltype::text AS on_delete
     FROM pg_constraint con
     JOIN pg_class child ON child.oid = con.conrelid
     JOIN pg_class parent ON parent.oid = con.confrelid
     JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
     WHERE con.contype = 'f'
       AND parent.relname = ANY ($1::text[])
       AND pg_catalog.pg_table_is_visible(parent.oid)
     ORDER BY 1`,
    [USER_DATA_TABLES],
  );
  const found = result.rows.map((row) => row.fk);
  // 'c' is CASCADE and 'n' is SET NULL, per pg_constraint.confdeltype. Each
  // key is checked against the action ITS OWN list promises, so a cascading
  // key that silently became SET NULL is caught just as loudly as the
  // reverse -- which is the point of keeping two lists rather than one list
  // and a relaxed check.
  const wrongAction = result.rows
    .filter((row) =>
      EXPECTED_SET_NULL_FOREIGN_KEYS.includes(row.fk)
        ? row.on_delete !== "n"
        : row.on_delete !== "c",
    )
    .map((row) => row.fk);
  const expected = [...EXPECTED_CASCADE_FOREIGN_KEYS, ...EXPECTED_SET_NULL_FOREIGN_KEYS].sort();
  const unexpected = found.filter((fk) => !expected.includes(fk));
  const missing = expected.filter((fk) => !found.includes(fk));
  if (unexpected.length > 0 || missing.length > 0 || wrongAction.length > 0) {
    throw new ResetUserError(
      [
        "Refusing to run: the database's foreign keys into user data are not the ones this script was written for, so its counts (or the delete itself) would not be trustworthy. Nothing was changed.",
        unexpected.length > 0 ? `  Unexpected: ${unexpected.join("; ")}` : "",
        missing.length > 0 ? `  Missing: ${missing.join("; ")}` : "",
        wrongAction.length > 0 ? `  Wrong ON DELETE action: ${wrongAction.join("; ")}` : "",
        "Update EXPECTED_CASCADE_FOREIGN_KEYS / EXPECTED_SET_NULL_FOREIGN_KEYS and the counts in scripts/reset-user.ts to match the migrations, then re-run.",
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  }
}

/**
 * Locks FOR UPDATE every row the delete of `userId` will remove (the users
 * row must already be locked). See the header's LOCKING section for why
 * each one is needed and why it must be FOR UPDATE.
 *
 * THE TABLE ORDER BELOW IS "PARENTS FIRST" WITH ONE DELIBERATE EXCEPTION,
 * and the exception is the point (ticket d09a192): parents-first is a
 * convention about this site alone, and it is only SAFE when the app does
 * not reach the same two tables child-then-parent. Where it does -- a
 * statement that locks a child row and then FK-checks the parent it is being
 * re-pointed at -- obeying the convention here is precisely what creates the
 * inversion. See EMAIL_IMPORT_TABLES.
 *
 * EVERY MULTI-ROW LOCK HERE CARRIES AN EXPLICIT ORDER BY (ticket f4cfe8d),
 * and that is the point of them rather than tidiness. A lock order is only
 * a property of a PAIR of transactions: it protects nothing unless the
 * OTHER site that locks the same rows agrees on it. Without an ORDER BY,
 * Postgres is free to lock a user's rows in whatever order the plan
 * happens to produce -- scan order, which can differ between two
 * concurrent statements -- so this script and the app can each hold a row
 * the other is waiting for. That is the exact defect ticket 63b9edb's
 * review REPRODUCED in setSelectedResumesForScoring (four concurrent PUTs
 * gave [200, 200, 200, 500] with a genuine 40P01), and it was reintroduced
 * here the moment a second site locked the same table unordered. Nicole
 * runs this script against her own account with the dev server live, which
 * is precisely the interleaving required.
 *
 * So: when adding a table here, give it a deterministic ORDER BY on its
 * primary key, and do not delete an existing one as redundant -- redundant
 * is what it looks like from inside one call site, which is the only place
 * you can't see the bug from. The single-row-per-user tables say so
 * inline instead, because for those there is no order to get wrong.
 *
 * The ORDER BY also has to be the same KEY at both sites, not merely
 * present at both; `id` is used everywhere a table has one, matching
 * src/db/queries.ts.
 */
/**
 * THE TWO EMAIL-IMPORT TABLES, AS AN ORDERED PAIR, spliced into
 * `userOwnedTables` below. They are lifted out of that list for one reason:
 * their relative order is load-bearing (ticket d09a192, see the comment on
 * the entries) and `betweenEmailImportTableLocksForTest` has to fire between
 * them. Deriving the hook's position from `[0]` of this constant is what
 * stops the two from drifting apart -- a hook pinned to a table NAME would
 * still compile if someone reordered the list, and would then silently fire
 * at a point where there is nothing to reproduce.
 */
const EMAIL_IMPORT_TABLES: [table: string, orderBy: string | null][] = [
  // email_import_messages BEFORE email_import_scans -- CHILD BEFORE PARENT,
  // and it is the ONE pair in this function that is deliberately not
  // "parents first" (ticket d09a192). Do not "fix" it back.
  //
  // PARENTS FIRST IS NOT AUTOMATICALLY SAFE. It is the conventional
  // discipline and every other pair here follows it, but it is a convention
  // about ONE site, and a lock order is a property of a PAIR of sites -- the
  // same thing this function's doc comment says about ROW order, said about
  // TABLE order. The application re-points `email_import_messages.scan_id`
  // CHILD THEN PARENT in a single autocommit statement: it takes a tuple
  // lock on the existing message row, and then its foreign-key check wants
  // FOR KEY SHARE on the NEW email_import_scans row. Two writers do that --
  // recordEmailImportVerdict's `ON CONFLICT DO UPDATE SET scan_id` and
  // claimExaminedMessages's `UPDATE ... SET scan_id` (both in
  // src/email/import/store.ts) -- so following the convention HERE was what
  // guaranteed the inversion, and it was measured as 40P01.
  //
  // WHY THE FIX IS THIS END OF THE PAIR AND NOT THE APPLICATION'S (0539b7f
  // went the other way, on purpose; this is the difference):
  //
  //  - It fixes BOTH writers at once, and the one that matters most.
  //    claimExaminedMessages has the identical shape and runs on every scan
  //    step that re-lists an already-examined message -- the "re-scanning is
  //    free" path, i.e. the common case -- where recordEmailImportVerdict's
  //    conflict branch is the rare one. Fixing the application end means
  //    taking the parent's lock first in TWO places, each of which is a
  //    single autocommit statement today and would have to become a
  //    multi-statement transaction to hold a lock at all; one of them is the
  //    per-message hot path.
  //  - Nothing else in the repo locks these two in the other order. Every
  //    other site that touches a message row (approveEmailImportCandidate,
  //    applyEmailImportStatusUpdate, deleteApplication) touches no scan row
  //    at all, so child-first here inverts against nothing.
  //  - Parents-first was buying nothing on THIS pair. What it buys elsewhere
  //    is a concurrent FK-checking INSERT blocking on a parent this
  //    transaction already holds (see the header's LOCKING section) -- but
  //    BOTH of these tables carry `user_id -> users`, and the users row is
  //    locked FOR UPDATE before anything else, so every insert into either
  //    one already blocks there regardless of this pair's order. Contrast
  //    status_events, which has no user_id of its own and genuinely needs its
  //    `applications` parent locked first.
  //  - Unlike 0539b7f's option, this does NOT move the `users` lock. All
  //    three of that ticket's reasons for leaving this file alone (the
  //    printed counts matching what the delete removed, and the pairing with
  //    linkPendingResumeToUser and setSelectedResumesForScoring) attach to
  //    the users row being first, which is untouched here. See the comment
  //    at findExactlyOneUser's call below.
  //
  // The ROW order (`id`) is unchanged and is matched by the app:
  // approveEmailImportCandidate takes the whole thread `ORDER BY id ASC` for
  // exactly that reason. Same key, same direction.
  //
  // THE ROW ORDER WAS NEVER THE PROBLEM WITH THAT PAIR EITHER (ticket
  // 0539b7f): approve also wanted the `users` row, through the FK check on
  // its INSERT INTO applications, and wanted it while already holding these
  // rows -- so it deadlocked against this script's users lock with both
  // sites ordering their rows identically. Approve now takes
  // `users FOR KEY SHARE` first.
  ["email_import_messages", "id"],
  // Both tables carry their own user_id, so neither needs the
  // join-through-a-parent treatment status_events and
  // application_resume_scores get.
  ["email_import_scans", "id"],
];

async function lockUserData(
  client: PoolClient,
  userId: string,
  betweenEmailImportTableLocksForTest?: () => Promise<void>,
): Promise<void> {
  // Applications before status_events: parents first, matching the order
  // the cascade itself works through.
  await client.query("SELECT 1 FROM applications WHERE user_id = $1 ORDER BY id FOR UPDATE", [
    userId,
  ]);
  await client.query(
    `SELECT 1 FROM status_events se
       JOIN applications a ON a.id = se.application_id
       WHERE a.user_id = $1
       ORDER BY se.id
       FOR UPDATE OF se`,
    [userId],
  );
  // search_runs: an in-flight live search closes its row with an UPDATE
  // (finishSearchRun), which takes no lock on the users row, so only this
  // row lock makes it wait instead of racing the count. The same goes for
  // the user deleting just their voluntary_disclosures row
  // (deleteVoluntaryDisclosures) or re-saving application preferences:
  // neither takes a lock on the users row.
  // seen_job_titles is locked IMMEDIATELY AFTER search_preferences, and
  // that ordering is deliberate: upsertSearchPreferences (ticket 43b1ee8)
  // writes those two tables in ONE transaction, search_preferences first,
  // so acquiring them in the same order here means that save and this
  // reset can never each hold what the other is waiting for. Same
  // lock-order reasoning as application_resume_scores below.
  // [table, the column to lock its rows in order of, or null when the table
  // holds AT MOST ONE row per user]. Only these constant names are ever
  // spliced into SQL; the user id goes in as a bind parameter. See this
  // function's doc comment for why the ordering is load-bearing and the
  // nulls are spelled out rather than left blank.
  const userOwnedTables: [table: string, orderBy: string | null][] = [
    // resumes: the table ticket f4cfe8d is actually about -- the app locks
    // these same rows in setSelectedResumesForScoring and
    // linkPendingResumeToUser (src/db/queries.ts), both `ORDER BY id`.
    ["resumes", "id"],
    // PRIMARY KEY (user_id): one row per user, so there is no second row
    // to invert an order against.
    ["search_preferences", null],
    // PRIMARY KEY (user_id, title_key) -- no id column, so title_key is
    // what makes this deterministic. upsertSearchPreferences is the other
    // writer (ticket 43b1ee8); it reaches these rows through INSERT ...
    // ON CONFLICT and DELETE rather than an explicit FOR UPDATE, so there
    // is no second ORDER BY to match today, and this one is what any
    // future explicit lock has to agree with.
    ["seen_job_titles", "title_key"],
    ["search_runs", "id"],
    // PRIMARY KEY (user_id) -- one row per user, as above.
    ["application_preferences", null],
    ["voluntary_disclosures", null],
    ["applybot_jobs", "id"],
    // Ticket a7c7578's plan and question tables, IMMEDIATELY AFTER their
    // applybot_jobs parent, and that order is load-bearing for the same
    // reason application_resume_scores is locked after both of its parents:
    // pauseApplyJobForQuestions (src/applybot/jobs.ts) updates the
    // applybot_jobs row and THEN inserts the question rows, whose FK check
    // wants FOR KEY SHARE on that same applybot_jobs row. With the parent
    // already held FOR UPDATE here, such an insert blocks on the parent
    // while holding nothing this transaction still needs. Taking either of
    // these BEFORE applybot_jobs would leave the window where that insert
    // holds a child row and waits on the parent while this transaction
    // waits on the child -- the inversion ticket d09a192 measured as 40P01.
    //
    // Both carry their own user_id (see the header on the composite key),
    // so neither needs the join-through-a-parent form status_events and
    // application_resume_scores use. PRIMARY KEY (job_id) on the plans
    // table and (id) on the questions table are what each is ordered by.
    ["applybot_job_plans", "job_id"],
    ["applybot_job_questions", "id"],
    // Ticket 6aff263. Carries its own user_id, like applybot_jobs above,
    // so it locks directly. Its CHILD (applybot_saved_answer_uses) has no
    // user_id and is locked through this parent further down, after it --
    // same lock-ordering reasoning as application_resume_scores.
    ["applybot_saved_answers", "id"],
    // Ticket d558d48's two email-import tables, as an ordered pair. See
    // EMAIL_IMPORT_TABLES above -- their relative order is load-bearing and
    // is spelled out there rather than here.
    ...EMAIL_IMPORT_TABLES,
    ["sessions", "id"],
    // PRIMARY KEY (user_id) -- one row per user, as above.
    ["google_oauth_tokens", null],
    // Ticket 2533436's click log. Carries its own user_id, like
    // applybot_jobs above, so no join-through-a-parent form is needed. Its
    // only write path (recordPostingClick) FK-checks `applications`,
    // already locked FOR UPDATE before this loop even starts (this
    // function's very first statement), so there is no ordering concern
    // here the way there is for application_resume_scores/tailored_resumes/
    // application_postings below -- same reasoning as applybot_jobs.
    ["application_posting_clicks", "id"],
  ];
  for (const [table, orderBy] of userOwnedTables) {
    await client.query(
      `SELECT 1 FROM ${table} WHERE user_id = $1${orderBy === null ? "" : ` ORDER BY ${orderBy}`} FOR UPDATE`,
      [userId],
    );
    // TESTS ONLY (ticket d09a192). Fires with the FIRST of the two
    // email-import tables held and the second not yet taken, whichever way
    // round the pair is -- the one window in which this script is half way
    // through that pair. A no-op whenever the option is unset, which is
    // always in production. See resetUser's option doc.
    if (table === EMAIL_IMPORT_TABLES[0][0]) await betweenEmailImportTableLocksForTest?.();
  }

  // application_resume_scores (ticket 2b94cb8) has no user_id of its own --
  // same situation as status_events above, so it is locked through its
  // applications parent the same way. One row lock covers it even though
  // this table has TWO parents: every score row the delete will remove has
  // an application_id belonging to this user, because a score's resume and
  // its application always share an owner (see
  // listResumeScoresForApplications's own `r.user_id = a.user_id`).
  //
  // LOCKED LAST, AFTER BOTH ITS PARENTS, and that ordering is deliberate:
  // an app-side INSERT into this table (saveJobScore) makes Postgres take
  // FOR KEY SHARE on the referenced applications row AND the referenced
  // resumes row. With both parents already locked FOR UPDATE above, such an
  // insert blocks on a parent while holding nothing this transaction still
  // needs. Locking the child BEFORE `resumes` would instead leave a window
  // where that insert could hold the resumes row's KEY SHARE and wait on
  // the applications row, while this transaction waits on the resumes row
  // -- a lock-order inversion, i.e. a deadlock, of exactly the shape ticket
  // 63b9edb's review found in setSelectedResumesForScoring.
  await client.query(
    `SELECT 1 FROM application_resume_scores ars
       JOIN applications a ON a.id = ars.application_id
       WHERE a.user_id = $1
       ORDER BY ars.application_id, ars.resume_id
       FOR UPDATE OF ars`,
    [userId],
  );

  // tailored_resumes (ticket 64d0d83) has no user_id of its own either,
  // and the exact same two-parent shape as application_resume_scores
  // above -- so it is LOCKED LAST, AFTER BOTH ITS PARENTS, for the same
  // deadlock-avoidance reason spelled out there. No write path exists yet
  // for this table (no endpoint, no UI -- see that ticket's scope), so
  // there is no app-side insert today that this ordering has to protect
  // against; it is written this way anyway so that whenever one is added,
  // it slots into an already-correct lock order instead of requiring
  // another look at this function.
  await client.query(
    `SELECT 1 FROM tailored_resumes tr
       JOIN applications a ON a.id = tr.application_id
       WHERE a.user_id = $1
       ORDER BY tr.id
       FOR UPDATE OF tr`,
    [userId],
  );

  // applybot_saved_answer_uses (ticket 6aff263) has no user_id of its own
  // and has TWO parents -- the saved answer and the application -- so it is
  // LOCKED LAST, AFTER BOTH, exactly like application_resume_scores above
  // and for the identical deadlock reason: the app-side insert
  // (`recordSavedAnswerUses`, called from `fill`) makes Postgres take FOR
  // KEY SHARE on the referenced `applybot_saved_answers` row AND the
  // referenced `applications` row, and both are already held FOR UPDATE by
  // the time this runs, so such an insert blocks on a parent while holding
  // nothing this transaction still needs.
  //
  // JOINED THROUGH THE SAVED ANSWER rather than through `applications`,
  // matching `countUserData`: every usage row has a saved answer, and a
  // usage row whose application is gone has cascaded away already. See
  // that query's own comment.
  await client.query(
    `SELECT 1 FROM applybot_saved_answer_uses u
       JOIN applybot_saved_answers sa ON sa.id = u.saved_answer_id
       WHERE sa.user_id = $1
       ORDER BY u.saved_answer_id, u.application_id
       FOR UPDATE OF u`,
    [userId],
  );

  // application_postings (ticket 50c8135) has no user_id either and
  // reaches the user through `applications` alone, so it is locked through
  // that parent the same way status_events is. AFTER its only parent, same
  // lock-ordering reasoning as application_resume_scores above: an
  // app-side INSERT here (createApplicationFromSearch) takes FOR KEY SHARE
  // on the referenced applications row, so with that row already locked
  // FOR UPDATE such an insert blocks on a parent while holding nothing
  // this transaction still needs.
  await client.query(
    `SELECT 1 FROM application_postings ap
       JOIN applications a ON a.id = ap.application_id
       WHERE a.user_id = $1
       ORDER BY ap.application_id
       FOR UPDATE OF ap`,
    [userId],
  );
}

async function countUserData(client: PoolClient, userId: string): Promise<UserDataCounts> {
  const result = await client.query<{
    applications: number;
    status_events: number;
    application_resume_scores: number;
    application_postings: number;
    tailored_resumes: number;
    resumes: number;
    search_preferences: number;
    seen_job_titles: number;
    search_runs: number;
    application_preferences: number;
    voluntary_disclosures: number;
    applybot_jobs: number;
    applybot_job_plans: number;
    applybot_job_questions: number;
    applybot_saved_answers: number;
    applybot_saved_answer_uses: number;
    email_import_scans: number;
    email_import_messages: number;
    sessions: number;
    google_oauth_tokens: number;
    application_posting_clicks: number;
  }>(
    `SELECT
       (SELECT count(*) FROM applications WHERE user_id = $1)::int AS applications,
       (SELECT count(*) FROM status_events se
          JOIN applications a ON a.id = se.application_id
          WHERE a.user_id = $1)::int AS status_events,
       (SELECT count(*) FROM application_resume_scores ars
          JOIN applications a ON a.id = ars.application_id
          WHERE a.user_id = $1)::int AS application_resume_scores,
       (SELECT count(*) FROM application_postings ap
          JOIN applications a ON a.id = ap.application_id
          WHERE a.user_id = $1)::int AS application_postings,
       (SELECT count(*) FROM tailored_resumes tr
          JOIN applications a ON a.id = tr.application_id
          WHERE a.user_id = $1)::int AS tailored_resumes,
       (SELECT count(*) FROM resumes WHERE user_id = $1)::int AS resumes,
       (SELECT count(*) FROM search_preferences WHERE user_id = $1)::int AS search_preferences,
       (SELECT count(*) FROM seen_job_titles WHERE user_id = $1)::int AS seen_job_titles,
       (SELECT count(*) FROM search_runs WHERE user_id = $1)::int AS search_runs,
       (SELECT count(*) FROM application_preferences WHERE user_id = $1)::int AS application_preferences,
       (SELECT count(*) FROM voluntary_disclosures WHERE user_id = $1)::int AS voluntary_disclosures,
       (SELECT count(*) FROM applybot_jobs WHERE user_id = $1)::int AS applybot_jobs,
       (SELECT count(*) FROM applybot_job_plans WHERE user_id = $1)::int AS applybot_job_plans,
       (SELECT count(*) FROM applybot_job_questions WHERE user_id = $1)::int AS applybot_job_questions,
       (SELECT count(*) FROM applybot_saved_answers WHERE user_id = $1)::int AS applybot_saved_answers,
       -- Counted through the SAVED ANSWER, not through applications.
       -- Both parents reach this user, but only one of them reaches every
       -- row: a usage row whose application has since been deleted is gone
       -- already (its FK cascades), while a usage row always has its saved
       -- answer. Joining the answer therefore counts exactly what the
       -- delete will remove. (No backticks in here: this comment sits
       -- inside a template literal, and one would end it -- which it did,
       -- once, and vitest then reported the whole file as 0 tests.)
       --
       -- WHAT IS PINNED AND WHAT IS NOT, measured: mutating this count to
       -- 0 now fails two tests (ticket 6aff263's review fix, F1), but
       -- swapping the join to go through applications instead SURVIVES,
       -- because a seeded user's usage row still has its application, so
       -- both joins return the same number. The two differ only for a
       -- usage row whose application was deleted -- which cannot exist,
       -- since that FK cascades. So the join choice is a correctness
       -- argument about a state the schema forbids, not a behaviour a test
       -- can distinguish; it is written this way to match the lock below.
       -- (And note, for the second time in this one file: NO BACKTICKS.
       -- Adding this very note with one around a table name ended the
       -- template literal and broke the build.)
       (SELECT count(*) FROM applybot_saved_answer_uses u
          JOIN applybot_saved_answers sa ON sa.id = u.saved_answer_id
          WHERE sa.user_id = $1)::int AS applybot_saved_answer_uses,
       (SELECT count(*) FROM email_import_scans WHERE user_id = $1)::int AS email_import_scans,
       (SELECT count(*) FROM email_import_messages WHERE user_id = $1)::int AS email_import_messages,
       (SELECT count(*) FROM sessions WHERE user_id = $1)::int AS sessions,
       (SELECT count(*) FROM google_oauth_tokens WHERE user_id = $1)::int AS google_oauth_tokens,
       (SELECT count(*) FROM application_posting_clicks WHERE user_id = $1)::int AS application_posting_clicks`,
    [userId],
  );
  const row = result.rows[0];
  return {
    applications: row.applications,
    statusEvents: row.status_events,
    applicationResumeScores: row.application_resume_scores,
    applicationPostings: row.application_postings,
    tailoredResumes: row.tailored_resumes,
    resumes: row.resumes,
    searchPreferences: row.search_preferences,
    seenJobTitles: row.seen_job_titles,
    searchRuns: row.search_runs,
    applicationPreferences: row.application_preferences,
    voluntaryDisclosures: row.voluntary_disclosures,
    applybotJobs: row.applybot_jobs,
    applybotJobPlans: row.applybot_job_plans,
    applybotJobQuestions: row.applybot_job_questions,
    applybotSavedAnswers: row.applybot_saved_answers,
    applybotSavedAnswerUses: row.applybot_saved_answer_uses,
    emailImportScans: row.email_import_scans,
    emailImportMessages: row.email_import_messages,
    sessions: row.sessions,
    googleOAuthTokens: row.google_oauth_tokens,
    applicationPostingClicks: row.application_posting_clicks,
  };
}

/** Finds the single user whose email is exactly `email`, or throws. */
async function findExactlyOneUser(
  client: PoolClient,
  email: string,
  lockForDelete: boolean,
): Promise<{ id: string; email: string }> {
  const result = await client.query<{ id: string; email: string }>(
    `SELECT id::text AS id, email FROM users WHERE email = $1${lockForDelete ? " FOR UPDATE" : ""}`,
    [email],
  );
  if (result.rows.length === 1) {
    return result.rows[0];
  }
  if (result.rows.length > 1) {
    throw new ResetUserError(
      `${result.rows.length} users have the email ${JSON.stringify(email)} (ids: ${result.rows.map((r) => r.id).join(", ")}). users.email is supposed to be UNIQUE, so this needs investigating by hand. Refusing to delete any of them. Nothing was changed.`,
    );
  }

  let hint = "";
  let normalized: string | null = null;
  try {
    normalized = normalizeEmail(email);
  } catch {
    // Empty after trimming; parseResetUserArgs already rejects that.
  }
  if (normalized !== null && normalized !== email) {
    const near = await client.query("SELECT 1 FROM users WHERE email = $1", [normalized]);
    if (near.rows.length > 0) {
      hint = ` A user with ${JSON.stringify(normalized)} exists (the app stores emails trimmed and lowercased). This script only acts on an exact match, so re-run with that value if it is the account you mean.`;
    }
  }
  throw new ResetUserError(
    `No user has the email ${JSON.stringify(email)} (exact match).${hint} Nothing was changed.`,
  );
}

function totalOf(counts: UserDataCounts): number {
  return Object.values(counts).reduce((sum, n) => sum + n, 0);
}

/**
 * Previews (confirm: false) or performs (confirm: true) the deletion of the
 * one user whose email is exactly `email`. Takes the pool as a parameter so
 * tests can drive it directly; the CLI passes the app's own pool.
 */
export async function resetUser(
  pool: Pool,
  email: string,
  options: {
    confirm: boolean;
    /**
     * TESTS ONLY. With --confirm, called after the rows are locked and
     * counted and before the delete, so a test can attempt a concurrent
     * write in that window. The CLI never sets it.
     */
    afterCountForTest?: () => Promise<void>;
    /**
     * TESTS ONLY, and it exists for ONE test (ticket 0539b7f). With
     * --confirm, called after the `users` row is locked FOR UPDATE and
     * BEFORE lockUserData takes anything else, which is the only window in
     * which this script is half way through its lock sequence. The CLI never
     * sets it.
     *
     * Why a second hook rather than reusing afterCountForTest: by the time
     * that one runs, every row this script will touch is already locked, so
     * a concurrent transaction can only block on it -- it can never be the
     * other half of a wait-for CYCLE. Reproducing 0539b7f's deadlock against
     * the REAL approve path needs this script holding the users row and not
     * yet holding email_import_messages, and this is the only way to stop it
     * there. Without it the test would have to hand-copy the two statements
     * that form this end of the cycle, which would make the test a copy of
     * the premise rather than a check on this file.
     */
    afterUserRowLockForTest?: () => Promise<void>;
    /**
     * TESTS ONLY, and it exists for ONE test (ticket d09a192). With
     * --confirm, called from inside lockUserData with the FIRST of the two
     * email-import tables locked and the SECOND not yet taken. The CLI never
     * sets it.
     *
     * Why a THIRD hook rather than either of the two above:
     * afterCountForTest runs when every row is already locked, so a
     * concurrent transaction can only block on this one and can never close
     * a cycle; afterUserRowLockForTest runs when only the `users` row is
     * held, and the statement this test races
     * (recordEmailImportVerdict's ON CONFLICT DO UPDATE SET scan_id) does
     * NOT re-check the users foreign key -- user_id is unchanged, so
     * Postgres skips that RI check -- which means it sails straight past a
     * held users row and never contends at all. The cycle d09a192 is about
     * lives strictly between the two email-import table locks, and this is
     * the only way to stop the script there.
     */
    betweenEmailImportTableLocksForTest?: () => Promise<void>;
  },
): Promise<ResetUserResult> {
  const client = await pool.connect();
  try {
    if (!options.confirm) {
      // READ ONLY: Postgres rejects any write in this transaction.
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        await assertExpectedForeignKeys(client);
        const user = await findExactlyOneUser(client, email, false);
        const counts = await countUserData(client, user.id);
        return { mode: "dry-run", user, counts };
      } finally {
        await client.query("ROLLBACK");
      }
    }

    await client.query("BEGIN");
    try {
      await assertExpectedForeignKeys(client);
      // THE USERS ROW IS LOCKED FIRST, HERE (the `true` is `lockForDelete`),
      // AND THAT IS HALF OF A PAIR (ticket 0539b7f).
      //
      // A lock order is a property of a PAIR of sites, not of one -- the same
      // thing lockUserData's doc comment says about row order, said about
      // TABLE order, and it is why this comment exists at a line that looks
      // like nothing. Taking `users FOR UPDATE` before anything else is what
      // makes every FK-checking insert for this user block on a row this
      // transaction already holds instead of racing the counts (see the
      // header's LOCKING section), and it is correct on its own terms.
      //
      // It was still half of a measured deadlock. approveEmailImportCandidate
      // (src/email/import/store.ts) locked the thread's
      // email_import_messages rows and then INSERTed into `applications`,
      // whose FK check wants FOR KEY SHARE on this very row -- so approve
      // held messages and wanted users while this script held users and was
      // on its way down to messages in lockUserData's table loop. Reproduced
      // as 40P01.
      //
      // THE FIX LANDED AT THE OTHER SITE, NOT THIS ONE, and the reasoning is
      // recorded here so that nobody "simplifies" this half later: approve
      // now takes `users FOR KEY SHARE` before its thread lock, so it waits
      // here, holding nothing. Moving THIS lock later instead would have
      // fixed that one pair and broken three -- the counts would no longer be
      // what the delete removes (an insert could land between locking
      // `applications` and locking `users`), and users-then-X is the order
      // linkPendingResumeToUser and setSelectedResumesForScoring also take
      // (ticket f4cfe8d), so inverting it here would put this script on the
      // wrong side of every one of them.
      //
      // So: the users row stays first in this file, and any NEW site that
      // locks one of this user's rows and may touch another of their tables
      // takes the users row before it. That rule is the thing that stops this
      // recurring; the test is test/reset-user.test.ts's
      // "approve + reset-user" case.
      //
      // THE RULE IS NOT THE WHOLE STORY, though, and ticket d09a192 is the
      // proof: a second measured 40P01 needed no `users` lock at all. An
      // `ON CONFLICT DO UPDATE` that re-points a foreign key does not
      // re-check the keys it left alone, so it walks straight past this row
      // and cycles against lockUserData's TABLE order instead. That one was
      // fixed inside lockUserData (see EMAIL_IMPORT_TABLES), not here.
      const user = await findExactlyOneUser(client, email, true);
      await options.afterUserRowLockForTest?.();
      await lockUserData(client, user.id, options.betweenEmailImportTableLocksForTest);
      const counts = await countUserData(client, user.id);
      await options.afterCountForTest?.();

      const deleted = await client.query("DELETE FROM users WHERE id = $1", [user.id]);
      if (deleted.rowCount !== 1) {
        throw new Error(
          `Expected to delete exactly 1 users row, deleted ${deleted.rowCount}. Rolled back.`,
        );
      }
      const leftover = await countUserData(client, user.id);
      if (totalOf(leftover) !== 0) {
        throw new Error(
          `Rows belonging to user ${user.id} remained after the delete (${JSON.stringify(leftover)}), so the cascade did not do what this script expects. Rolled back; nothing was changed.`,
        );
      }

      await client.query("COMMIT");
      return { mode: "deleted", user, counts };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    client.release();
  }
}

export function formatResult(result: ResetUserResult): string {
  const { counts } = result;
  const rows = [
    ["users", 1],
    ["applications", counts.applications],
    ["status_events", counts.statusEvents],
    ["application_resume_scores", counts.applicationResumeScores],
    ["application_postings", counts.applicationPostings],
    ["tailored_resumes", counts.tailoredResumes],
    ["resumes", counts.resumes],
    ["search_preferences", counts.searchPreferences],
    ["seen_job_titles", counts.seenJobTitles],
    ["search_runs", counts.searchRuns],
    ["application_preferences", counts.applicationPreferences],
    ["voluntary_disclosures", counts.voluntaryDisclosures],
    ["applybot_jobs", counts.applybotJobs],
    ["applybot_job_plans", counts.applybotJobPlans],
    ["applybot_job_questions", counts.applybotJobQuestions],
    ["applybot_saved_answers", counts.applybotSavedAnswers],
    ["applybot_saved_answer_uses", counts.applybotSavedAnswerUses],
    ["email_import_scans", counts.emailImportScans],
    ["email_import_messages", counts.emailImportMessages],
    ["sessions", counts.sessions],
    ["google_oauth_tokens", counts.googleOAuthTokens],
    ["application_posting_clicks", counts.applicationPostingClicks],
  ] as const;
  const table = rows.map(([name, n]) => `  ${name.padEnd(24)} ${n}`);
  if (result.mode === "dry-run") {
    return [
      "DRY RUN: nothing was changed.",
      `User: ${result.user.email} (id ${result.user.id})`,
      "Would delete:",
      ...table,
      "Re-run with --confirm to delete this user and all of the rows above.",
    ].join("\n");
  }
  return [
    `DELETED user ${result.user.email} (id ${result.user.id}).`,
    "Rows deleted:",
    ...table,
  ].join("\n");
}

/**
 * Decides whether this file is the program's entry point (run as the CLI)
 * rather than merely imported (by the tests). Takes its inputs as
 * parameters so the tests can exercise every branch; the real call passes
 * import.meta.main, process.argv[1] and this module's own path.
 *
 * Primary answer: import.meta.main (Node >= 22.18 / 24.2). Node's own ESM
 * loader sets it to true on exactly one module, the one it actually loaded
 * as the entry point, AFTER every resolution step has run, tsx's included.
 * So it is right for any spelling tsx accepts and runs as this file: the
 * real path, a symlink to the file or to a directory above it, no extension
 * (`tsx scripts/reset-user`) or the .js spelling of the .ts file
 * (`tsx scripts/reset-user.js`). There is no list of spellings to keep up
 * to date, because it never looks at the spelling at all.
 *
 * Comparing process.argv[1] with this file's path, which is what this did
 * before, cannot work in general: argv[1] is the path as TYPED (made
 * absolute), and for the last two spellings above it names no file at all,
 * because only tsx's resolver knows they mean reset-user.ts. That made
 * `--confirm` silently do nothing and exit 0.
 *
 * Fallback, only for a Node too old to set import.meta.main: realpath both
 * sides. If argv[1] is an existing file it decides the answer (a different
 * file, such as the vitest runner, means "imported"). If argv[1] names no
 * existing file, the answer is unknowable without re-implementing tsx's
 * resolver, so this THROWS rather than guessing, and the caller exits
 * non-zero: a run that does nothing must never look like a success.
 */
export function isEntryPoint(
  importMetaMain: unknown,
  argv1: string | undefined,
  modulePath: string,
): boolean {
  if (typeof importMetaMain === "boolean") return importMetaMain;
  if (argv1 === undefined) return false;
  let invoked: string;
  try {
    invoked = realpathSync(argv1);
  } catch {
    throw new ResetUserError(
      `Could not tell whether reset-user is being run as a script: this Node (${process.version}) does not set import.meta.main, and ${JSON.stringify(argv1)} is not an existing file to compare with. Nothing was changed. Run it as \`tsx scripts/reset-user.ts <email> [--confirm]\` (the exact .ts path), or use Node >= 22.18.`,
    );
  }
  return invoked === realpathSync(modulePath);
}

// Runs the CLI only when executed directly, not when tests import this file.
let runAsCli = false;
try {
  runAsCli = isEntryPoint(import.meta.main, process.argv[1], fileURLToPath(import.meta.url));
} catch (err) {
  console.error(err instanceof ResetUserError ? err.message : err);
  process.exitCode = 1;
}
if (runAsCli) {
  try {
    const args = parseResetUserArgs(process.argv.slice(2));
    const result = await resetUser(getPool(), args.email, { confirm: args.confirm });
    console.log(formatResult(result));
  } catch (err) {
    console.error(err instanceof ResetUserError ? err.message : err);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
