import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * resumes: the storage this app's resume-upload step actually writes to
 * (ticket 95e99a7). Replaces the old POST /onboarding/resume stub, which
 * accepted and discarded the file entirely.
 *
 * WHY A TABLE, NOT OBJECT STORAGE. This is the first real file-storage
 * decision in the project. Object storage (S3-alike) earns its keep when
 * you need a CDN-fronted public URL, when blobs are large/numerous enough
 * that a row-store's I/O path is the bottleneck, or when something outside
 * this one process needs direct access to the bytes. None of that is true
 * here: resumes are capped at 10MB (see src/resumes/config.ts), nothing
 * serves them back over HTTP (no read/download route exists -- parsing is
 * explicitly out of scope per the ticket, so the only consumer of the bytes
 * today is "store them"), and this app already has exactly one datastore to
 * operate and back up. A bytea column is strictly less infrastructure for
 * an identical correctness guarantee at this scale; revisit if resume
 * volume or a parsing pipeline ever makes that tradeoff different.
 *
 * WHY user_id IS NULLABLE, UNLIKE EVERY OTHER user-owned table IN THIS
 * SCHEMA. Resume upload is pre-auth by design (see SplashPage.tsx's own
 * reasoning, and the ticket's comment #2): a visitor uploads a resume
 * BEFORE any account exists, so at INSERT time there is no user_id to
 * write. The row starts anonymous and is linked to a real user later, in
 * the Google OAuth callback, once sign-in actually produces a user_id (see
 * linkResumeToUser in src/db/queries.ts). An anonymous upload that never
 * completes sign-in stays unlinked forever -- an accepted, documented gap
 * (no cleanup job exists for it yet; see that same callback's comment).
 *
 * WHY correlation_token_hash, NOT A SEQUENTIAL/GUESSABLE ID. The row is
 * reachable (by the OAuth callback) using only this value, read back out of
 * an HttpOnly cookie rather than carried in a URL or request body a caller
 * could tamper with directly -- but a cookie's VALUE is still something a
 * client fully controls when it makes a request (HttpOnly only blocks
 * JavaScript from reading it via document.cookie; it does not stop a client
 * from sending an arbitrary Cookie header). If this id were sequential, an
 * attacker could simply set their own cookie to a guessed/adjacent value and
 * have a DIFFERENT visitor's uploaded resume linked to their account on
 * sign-in. Storing only a SHA-256 hash of a 256-bit random token (the exact
 * construction src/auth/tokens.ts already uses for session tokens) makes
 * that unguessable, and hashing it here follows the same "never store the
 * bearer value itself" rule the sessions table follows for the same reason.
 *
 * No expiry/TTL column: the token's validity window lives entirely in the
 * COOKIE's Max-Age (src/resumes/config.ts's RESUME_TOKEN_TTL_MS) -- once
 * the browser stops sending it, the row is simply unreachable by anyone,
 * which is all "short-lived correlation token" has to mean here. The row
 * itself persists regardless (an orphaned anonymous upload is expected, not
 * a bug -- see above), so there is deliberately no DB-level expiry to
 * enforce.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("resumes", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    // SHA-256 hex digest of the random correlation token carried in the
    // fjf_resume_token cookie (src/resumes/config.ts). Never the raw token
    // itself -- see this file's header comment.
    correlation_token_hash: {
      type: "text",
      notNull: true,
      unique: true,
    },
    // Null until the Google OAuth callback links this upload to the real
    // signed-in user (src/db/queries.ts's linkResumeToUser). ON DELETE
    // CASCADE matches every other user-owned table in this schema.
    user_id: {
      type: "uuid",
      notNull: false,
      references: "users",
      onDelete: "CASCADE",
    },
    file_name: {
      type: "text",
      notNull: true,
    },
    content_type: {
      type: "text",
      notNull: true,
    },
    // Bytes, as reported by the multipart upload -- informational only
    // (nothing enforces it against file_bytes' actual length); the real
    // enforcement of the 10MB cap is @fastify/multipart's limits.fileSize
    // (src/app.ts) and the route's own bodyLimit, both checked before a row
    // is ever inserted.
    file_size: {
      type: "integer",
      notNull: true,
    },
    file_bytes: {
      type: "bytea",
      notNull: true,
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  // Supports the dashboard gate's "does this signed-in user have a linked
  // resume" query (findUserHasResume in src/db/queries.ts), which runs on
  // every dashboard-gating request (GET /applications) -- see
  // src/resumes/routes.ts's requireResume.
  pgm.createIndex("resumes", "user_id");
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("resumes");
}
