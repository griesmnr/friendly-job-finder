import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

/**
 * Drops magic_link_tokens.
 *
 * Magic-link sign-in (ticket a9eec01) was merged and then superseded by
 * Google-only sign-in (3036c3d): identity and Gmail access are now the same
 * grant, so there is no second login mechanism and nothing writes or reads
 * this table any more. Dropping it rather than leaving it behind, because an
 * orphaned table full of credential digests is a liability -- it shows up in
 * every backup and dump, and the next person to read the schema has to work
 * out whether it is live.
 *
 * Nothing in the live schema references it (it referenced users, not the
 * other way round), so this drop cannot cascade into anything.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("magic_link_tokens");
}

/**
 * Recreates the table exactly as 1796288274968_create-magic-link-tokens.ts
 * created it, so `migrate:down` really does restore the previous schema
 * rather than only claiming to. It restores the SHAPE, not the rows: the
 * data is gone with the drop, which is correct -- every row in it was a
 * single-use credential digest that expired within 20 minutes of being
 * issued, so there is nothing anyone could want back.
 */
export async function down(pgm: MigrationBuilder): Promise<void> {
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
    token_hash: {
      type: "text",
      notNull: true,
      unique: true,
    },
    expires_at: {
      type: "timestamptz",
      notNull: true,
    },
    consumed_at: {
      type: "timestamptz",
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  pgm.createIndex("magic_link_tokens", "user_id");
}
