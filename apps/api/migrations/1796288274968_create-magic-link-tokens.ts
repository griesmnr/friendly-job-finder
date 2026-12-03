import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("magic_link_tokens", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    user_id: {
      type: "uuid",
      notNull: true,
      references: "users",
      onDelete: "CASCADE",
    },
    // The SHA-256 hex digest of the emailed token, NEVER the token itself.
    // The raw token exists only in the process that generated it and in the
    // email that carries it; a read of this table (dump, backup, replica,
    // SQL injection elsewhere) therefore yields nothing that can be
    // replayed against /auth/verify.
    //
    // Plain SHA-256 rather than bcrypt/argon2 on purpose: a slow KDF buys
    // resistance to guessing a LOW-entropy secret, and these tokens are 32
    // bytes from crypto.randomBytes (256 bits of entropy), so there is no
    // guessing attack to slow down -- while a slow hash on the verify path
    // would be a free denial-of-service lever for anyone who can hit the
    // route. Unique so a digest collision/duplicate insert is a hard error
    // rather than two rows claiming the same token, and so lookups by
    // digest use the index.
    token_hash: {
      type: "text",
      notNull: true,
      unique: true,
    },
    expires_at: {
      type: "timestamptz",
      notNull: true,
    },
    // Single-use marker. NULL means "not used yet"; a timestamp means the
    // token has been spent (or was invalidated by a newer link request) and
    // must never verify again. Kept as a nullable timestamp rather than a
    // boolean so the audit question "when was this link used" is answerable.
    consumed_at: {
      type: "timestamptz",
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  // Supports "invalidate this user's other outstanding links" on each new
  // magic-link request (see queries.ts's invalidateUserMagicLinkTokens).
  pgm.createIndex("magic_link_tokens", "user_id");

  // TODO(future ticket): a periodic sweep deleting rows past expires_at.
  // Nothing here depends on them being gone -- an expired row can never
  // verify, that's enforced in the consume query -- so this is housekeeping
  // for table size, not correctness.
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("magic_link_tokens");
}
