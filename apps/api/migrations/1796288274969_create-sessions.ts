import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("sessions", {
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
    // Same rule as magic_link_tokens.token_hash: the SHA-256 digest of the
    // opaque session token, never the token. The token itself lives only in
    // the user's cookie. See apps/api/src/auth/session.ts for why this is a
    // server-side session rather than a JWT.
    token_hash: {
      type: "text",
      notNull: true,
      unique: true,
    },
    expires_at: {
      type: "timestamptz",
      notNull: true,
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  // Supports future "sign out everywhere" / "list my sessions" work, and
  // makes the ON DELETE CASCADE from users an index scan rather than a seq
  // scan.
  pgm.createIndex("sessions", "user_id");
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("sessions");
}
