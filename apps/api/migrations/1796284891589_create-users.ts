import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

export async function up(pgm: MigrationBuilder): Promise<void> {
  // gen_random_uuid() is a core Postgres function since v13 (no pgcrypto
  // extension needed) -- fine for the postgres:16-alpine image this project
  // targets.
  pgm.createTable("users", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    // Auth-adjacent shape for the future magic-link ticket: just an email
    // identity and a timestamp for now. Deliberately no token/session
    // columns here -- those belong to that ticket, not this one.
    email: {
      type: "text",
      notNull: true,
      unique: true,
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("users");
}
