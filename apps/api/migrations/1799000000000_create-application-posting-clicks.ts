import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * application_posting_clicks: PART 1 OF "DID THE USER APPLY THROUGH US?"
 * (ticket 2533436).
 *
 * -----------------------------------------------------------------------
 * WHY THIS EXISTS, AND WHY IT IS A SEPARATE TICKET FROM THE CORRELATION
 * -----------------------------------------------------------------------
 *
 * Nicole: "i think its a combo of them clicking the url button from our
 * app, and then the email saying applied. then we know its our app. so we
 * might want to start recording the clicks?" The correlation logic (a time
 * window, matching against a confirmation email, what counts as "close
 * enough") is a real design question with real judgment calls, and ticket
 * 2533436's own body splits it out as Part 2, deliberately unspecified
 * until Nicole answers "what is the signal for?" -- analytics tolerates a
 * rough signal; a user-facing "you applied through us" claim does not.
 *
 * Part 1 is this table, and it is NOT gated on that answer, because
 * **unrecorded clicks are unrecoverable**. Every day this table doesn't
 * exist is a day of evidence that can never be reconstructed afterward --
 * unlike almost everything else in this schema, there is no source of
 * truth to backfill from later. That is the entire argument for building
 * this before the thing that will eventually read it.
 *
 * `applications.origin` ("app" | "email", migration 1798000000000) does
 * NOT answer this and must not be overloaded to: it records how the ROW
 * was created, not whether the product drove the application. A row with
 * origin='email' may well be one she started here -- clicked the posting,
 * applied, got a confirmation, and the importer created the row from the
 * mail. This table asks a different axis entirely.
 *
 * -----------------------------------------------------------------------
 * CHEAP AND APPEND-ONLY, ON PURPOSE
 * -----------------------------------------------------------------------
 *
 * No update path, no delete path -- nothing in src/db/queries.ts writes
 * anything to this table but a single INSERT (recordPostingClick). A click
 * is a fact about a moment; there is nothing about it to ever revise. This
 * is enforced by what the application code does, the same way (for
 * example) ai_usage_events (1797600000000) is append-only -- there is no
 * schema-level REVOKE here, consistent with how every other table in this
 * project is write-gated by its own queries module rather than by grants.
 *
 * Recording is fire-and-forget by design (see src/applications/routes.ts
 * and apps/web's onClick handler): losing a click to a failed request is
 * accepted, deliberately, rather than adding retries or a queue for a
 * signal whose whole value proposition is being cheap to capture.
 *
 * -----------------------------------------------------------------------
 * COLUMNS
 * -----------------------------------------------------------------------
 *
 * `user_id` is a DIRECT foreign key to `users`, not reached only through
 * `application_id` -- same shape as `applybot_jobs` (1797000000000), and
 * for the same reason: a click must be attributable to who clicked even if
 * nothing yet ties it to one of their applications (see `posting_url`
 * below), and scripts/reset-user.ts's per-user accounting is simplest and
 * most exact when a table carries its own user_id rather than reaching the
 * user only through a nullable parent.
 *
 * `application_id` is NULLABLE and ON DELETE CASCADE. The ticket's own
 * scope says "which application and/or posting URL" -- today's one caller
 * (the dashboard's "Open job page" link) always has an application, but a
 * future surface (the ticket names live search results as a likely next
 * one) may have a posting with no application row yet. CASCADE, not SET
 * NULL: unlike email_import_messages's classifier verdict (1798300000000),
 * which is expensive to reproduce and specifically protected from
 * disappearing when an application is deleted, a click record has no
 * recomputation cost and is only ever meaningful attached to the
 * application it was about -- once that application is gone, so is
 * whatever this click would have been evidence for.
 *
 * `posting_url` is NULLABLE TEXT, captured from the application's
 * `job_url` AT CLICK TIME (see recordPostingClick) rather than joined on
 * read -- so a click's record of what was clicked survives even a later
 * edit to the application's own URL. It carries no FK and no format check:
 * same posture as `applications.job_url` itself, which is untrusted
 * ingested data (see DashboardPage.tsx's own comment on that field).
 *
 * THE CHECK BELOW requires at least one of `application_id` /
 * `posting_url` to be non-null -- a click that identifies neither is not a
 * click record of anything.
 *
 * `surface` (text, NOT NULL, non-empty) is WHERE the click happened --
 * "dashboard_row" today, with "live search result" named as a likely
 * future value. NO VALUE-LIST CHECK, deliberately, for the exact reason
 * 1797600000000_create-ai-usage-events's `feature` column has none: the
 * closed set lives in TypeScript (PostingClickSurface in
 * packages/shared/src/index.ts), where a typo is a compile error. A CHECK
 * here would be a second copy an applied migration can never update, so
 * the day a new surface ships, every click from it would 23514 instead of
 * recording -- exactly the outcome this table exists to avoid for the
 * event it is supposed to be capturing.
 *
 * `clicked_at` defaults to now() at INSERT time -- there is no client-
 * supplied timestamp to trust instead, and shouldn't be: a click handler
 * that fires a POST and does not await it (ticket 2533436's own
 * requirement) has no reliable client clock reason to send one anyway.
 *
 * -----------------------------------------------------------------------
 * INDEXES
 * -----------------------------------------------------------------------
 *
 * (user_id, clicked_at DESC): the only read Part 1 itself ever needs is
 * none at all (there is no UI, out of scope by the ticket) -- but Part 2's
 * correlation pass will want "this user's recent clicks", and bigserial id
 * alone gives no way to bound by time cheaply.
 *
 * (application_id, clicked_at DESC): Part 2's other likely access path,
 * "did this application get a click". Not a partial index excluding NULL
 * application_id -- the table is tiny (one click is one HTTP request a
 * human actually made), and a plain index needs no extra reasoning about
 * whether a future query ever looks for NULL.
 *
 * bigserial id, not uuid, matching status_events/ai_usage_events: there is
 * no cross-service reference to this table that would want an
 * unguessable, pre-generable id, and the insertion-ordered tiebreak is
 * occasionally useful (ties at the same `clicked_at` millisecond).
 */

const TABLE = "application_posting_clicks";
const IDENTIFIES_SOMETHING_CHECK = `${TABLE}_identifies_something_check`;
const SURFACE_CHECK = `${TABLE}_surface_not_blank_check`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(TABLE, {
    id: { type: "bigserial", primaryKey: true },
    user_id: { type: "uuid", notNull: true, references: "users", onDelete: "CASCADE" },
    application_id: { type: "uuid", references: "applications", onDelete: "CASCADE" },
    posting_url: { type: "text" },
    surface: { type: "text", notNull: true },
    clicked_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
  });

  // At least one of the two must say what was clicked. Named explicitly
  // rather than left to createTable's auto-generated name, for the same
  // "tell the reader which rule they broke" reason ai_usage_events names
  // its own error_name check.
  pgm.addConstraint(TABLE, IDENTIFIES_SOMETHING_CHECK, {
    check: "application_id IS NOT NULL OR posting_url IS NOT NULL",
  });

  // Non-empty, not a value list -- see the header for why a value list
  // would be wrong here.
  pgm.addConstraint(TABLE, SURFACE_CHECK, {
    check: "length(btrim(surface)) > 0",
  });

  pgm.createIndex(TABLE, ["user_id", { name: "clicked_at", sort: "DESC" }]);
  pgm.createIndex(TABLE, ["application_id", { name: "clicked_at", sort: "DESC" }]);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Drops the table and both indexes. Recorded clicks are NOT recoverable
  // afterward and are not backfillable from anywhere else -- see the
  // header's "unrecorded clicks are unrecoverable" argument for why that
  // is accepted here the same way it is for ai_usage_events.
  pgm.dropTable(TABLE);
}
