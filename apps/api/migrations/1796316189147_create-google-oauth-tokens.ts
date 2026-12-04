import type { ColumnDefinitions, MigrationBuilder } from "node-pg-migrate";

export const shorthands: ColumnDefinitions | undefined = undefined;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("google_oauth_tokens", {
    // user_id IS the primary key, not a separate uuid id with a unique
    // constraint on user_id: a user has exactly one Google grant, because
    // the grant is how they sign in. Making that a primary key rather than
    // a convention means the "one row per user" upsert
    // (ON CONFLICT (user_id)) has an index to conflict on, and a bug that
    // tried to insert a second grant for someone fails at the database
    // instead of silently leaving two rows where later reads pick one at
    // random.
    user_id: {
      type: "uuid",
      primaryKey: true,
      references: "users",
      onDelete: "CASCADE",
    },

    // Google's `sub` claim: the stable, never-reused identifier for the
    // Google account. Stored because the email address is NOT stable --
    // people rename Google Workspace accounts -- so this is the only
    // durable link between a row here and the Google account it came from,
    // and the thing a future "your Google address changed" fix would key
    // on.
    //
    // Deliberately NOT unique. A unique constraint reads like a safety
    // property but would turn the "user changed their Google email
    // address" case into a constraint violation at sign-in time, i.e. a
    // hard sign-in failure, rather than something a future ticket can
    // reconcile. Nothing today looks a row up by subject.
    google_subject: {
      type: "text",
      notNull: true,
    },

    // Both token columns hold AES-256-GCM ENVELOPES produced by
    // src/crypto/secrets.ts ("v1.<iv>.<tag>.<ciphertext>", base64url),
    // never the token itself -- the column names say so, so that a plain
    // SELECT by someone unfamiliar with this code cannot be misread as
    // "here are the tokens".
    //
    // Why encrypted rather than hashed, which is what sessions.token_hash
    // does: a session token is something we ISSUED and only ever need to
    // RECOGNISE, so a digest is enough and is strictly safer. A Google
    // refresh token is a credential issued to us BY GOOGLE that we have to
    // recover in plaintext and present back to Google, so a digest is not
    // an option. See src/crypto/secrets.ts for exactly which attacker this
    // does and does not stop (the one who has the database but not
    // SECRET_ENCRYPTION_KEY).
    access_token_encrypted: {
      type: "text",
      notNull: true,
    },

    // Nullable. Google issues a refresh token only when the authorization
    // request asked for offline access AND it decided to mint one -- it
    // omits it on a repeat authorization unless consent is re-prompted
    // (which this app does ask for). A row with an access token and no
    // refresh token is therefore a real, expected state: usable now,
    // unusable in an hour, needing the user to sign in again. The upsert in
    // src/db/queries.ts never overwrites a stored refresh token with NULL.
    refresh_token_encrypted: {
      type: "text",
    },

    // When the ACCESS token stops working, computed from Google's
    // expires_in at the moment of exchange. Nullable because expires_in is
    // optional in RFC 6749 §5.1; a null means "assume it may already be
    // dead and refresh before use". The refresh token's own lifetime is not
    // stored because Google does not state one -- it lives until the user
    // or Google revokes it.
    access_token_expires_at: {
      type: "timestamptz",
    },

    // The scopes Google says it ACTUALLY granted, which can be narrower
    // than the ones requested: Google's consent screen lets a user untick
    // individual non-required permissions, so someone can sign in and
    // withhold gmail.readonly. Storing what was granted (rather than
    // assuming the request list) is what lets the future sync worker tell
    // "no mail to read" apart from "not allowed to read the mail" and
    // prompt for re-consent instead of failing obscurely.
    scope: {
      type: "text",
      notNull: true,
    },

    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    // Bumped by the upsert on every sign-in, so "when did we last get a
    // fresh grant for this user" is answerable -- the question anyone
    // debugging a stale-token problem asks first.
    updated_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  // No index on user_id: it is the primary key, which already has one.
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("google_oauth_tokens");
}
