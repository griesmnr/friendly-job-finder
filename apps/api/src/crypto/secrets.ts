import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Authenticated encryption for secrets this service has to STORE and later
 * READ BACK -- today that means exactly one thing: the Google OAuth
 * access/refresh tokens in `google_oauth_tokens`.
 *
 * Why this is not hashing. Every other credential in this codebase (session
 * tokens; previously magic-link tokens) is stored as a SHA-256 digest,
 * because the server only ever needs to answer "does the value you just
 * presented match the one I issued" -- see src/auth/tokens.ts. A Google
 * refresh token is the opposite problem: it is a long-lived bearer
 * credential ISSUED BY SOMEONE ELSE that we must be able to recover in
 * plaintext to present to Google. A digest cannot be presented, so hashing
 * is simply not applicable. The remaining choice is "plaintext in the
 * database" or "encrypted with a key that does not live in the database",
 * and a refresh token is a password-equivalent (it mints access tokens to
 * the user's mailbox until the user revokes it), so it gets the latter.
 *
 * What this protects against, stated honestly: an attacker who obtains the
 * DATABASE CONTENTS BUT NOT THE KEY -- a stolen backup or dump, a read
 * replica, a SQL-injection read elsewhere in the app, a decommissioned
 * disk, a support engineer with psql access. It does NOT protect against an
 * attacker who gets code execution in the API process or reads its
 * environment, because that attacker has the key by definition. There is no
 * cheap construction that would, short of a KMS/HSM holding the key out of
 * process -- which is the upgrade path if this app ever warrants it, and
 * would replace this module's two functions without touching their callers.
 *
 * AES-256-GCM, not AES-CBC or a bare stream cipher: GCM is authenticated,
 * so a ciphertext that has been truncated, bit-flipped or swapped in from
 * another row fails to decrypt loudly instead of yielding plausible
 * garbage that then gets sent to Google as if it were a token. The
 * additional authenticated data (see `context` below) is what makes
 * "swapped in from another row" detectable rather than merely unlikely.
 */

/** Thrown when the encryption key is absent or unusable. Maps to a clear 500. */
export class SecretEncryptionNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretEncryptionNotConfiguredError";
  }
}

/**
 * Thrown when a stored envelope cannot be decrypted: wrong key, tampered
 * ciphertext, or a context that does not match the one it was sealed with.
 *
 * Deliberately carries no detail about WHICH of those it was and never
 * echoes any part of the envelope -- the message ends up in a log line.
 */
export class SecretDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretDecryptionError";
  }
}

/** Env var holding the 32-byte key, base64 (or base64url) encoded. */
export const SECRET_ENCRYPTION_KEY_ENV = "SECRET_ENCRYPTION_KEY";

const KEY_BYTES = 32; // AES-256
const IV_BYTES = 12; // GCM's standard nonce size; anything else is a footgun
const TAG_BYTES = 16;

/**
 * Envelope version prefix. Present so a future key rotation or algorithm
 * change can be rolled out by writing "v2." envelopes while still reading
 * "v1." ones, rather than by a migration that has to decrypt every row with
 * the old key and re-encrypt it in one shot.
 */
const ENVELOPE_VERSION = "v1";

/**
 * Reads and validates the key. Called at encrypt/decrypt time, never at
 * import or server start: the same lazy-configuration contract the Postgres
 * pool (src/db/client.ts) and the Google OAuth client
 * (src/integrations/google/config.ts) follow, so a machine that has never
 * configured any of this still boots, builds, serves every other route and
 * passes the suite.
 */
function readKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env[SECRET_ENCRYPTION_KEY_ENV]?.trim();
  if (raw === undefined || raw === "") {
    throw new SecretEncryptionNotConfiguredError(
      `${SECRET_ENCRYPTION_KEY_ENV} is not set, so Google OAuth tokens cannot be stored or read. Generate one with "openssl rand -base64 32" and set it (see .env.example). Every other route works without it, so the server starts regardless.`,
    );
  }

  // Buffer's "base64" decoder accepts base64url input too (it is tolerant
  // of -/_ and missing padding), so one decode covers both documented
  // spellings. It is also tolerant of outright garbage -- it decodes what
  // it can and silently ignores the rest -- which is exactly why the byte
  // length is checked below instead of trusted.
  const key = Buffer.from(raw, "base64");
  if (key.length !== KEY_BYTES) {
    throw new SecretEncryptionNotConfiguredError(
      `${SECRET_ENCRYPTION_KEY_ENV} must decode to exactly ${KEY_BYTES} bytes (AES-256), but decoded to ${key.length}. Generate a correct one with "openssl rand -base64 32" -- see .env.example.`,
    );
  }
  return key;
}

/**
 * Throws SecretEncryptionNotConfiguredError unless a usable key is present.
 *
 * Exists so a route can establish "we will be able to store what comes
 * back" up front instead of discovering it halfway through a multi-step
 * handler -- specifically so GET /auth/google can refuse BEFORE sending
 * someone to Google's consent screen, rather than after they have granted
 * mailbox access. The key itself is deliberately not returned: no caller
 * outside this module has any business holding it.
 */
export function assertSecretEncryptionConfigured(env: NodeJS.ProcessEnv = process.env): void {
  readKey(env);
}

/**
 * Seals `plaintext` into a self-describing, storable string.
 *
 * `context` is bound into the ciphertext as GCM additional authenticated
 * data: it is NOT secret and is NOT stored, it is recomputed by the caller
 * at decrypt time, and decryption fails if it differs. Callers pass
 * something that identifies the row the value belongs in (see
 * googleTokenContext in src/db/queries.ts), which means a ciphertext lifted
 * out of one user's row and pasted into another's cannot be decrypted --
 * so an attacker with DB WRITE access cannot graft their own Google grant
 * onto a victim's account, or vice versa.
 */
export function sealSecret(
  plaintext: string,
  context: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (context === "") {
    throw new Error("sealSecret requires a non-empty context");
  }
  const key = readKey(env);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/** Opens an envelope produced by sealSecret with the same `context`. */
export function openSecret(
  envelope: string,
  context: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (context === "") {
    throw new Error("openSecret requires a non-empty context");
  }
  const key = readKey(env);

  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) {
    // No part of the envelope goes in the message: this is logged, and even
    // a ciphertext is not something to paste into a log line.
    throw new SecretDecryptionError(
      `stored secret is not a ${ENVELOPE_VERSION} envelope and cannot be read`,
    );
  }

  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new SecretDecryptionError("stored secret has a malformed nonce or authentication tag");
  }

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // final() throws when the tag does not verify -- wrong key, tampered
    // ciphertext, or a context mismatch. Which one it was is deliberately
    // not reported: it is of no use to a legitimate caller and it would
    // turn this into an oracle.
    throw new SecretDecryptionError(
      "stored secret could not be decrypted (wrong key, altered data, or it belongs to a different record)",
    );
  }
}

/**
 * Constant-time string comparison, for comparing a value a caller supplied
 * against one we issued (the OAuth `state` nonce).
 *
 * Lengths are compared first and in the clear, which does leak length --
 * unavoidable, and irrelevant here because both sides are fixed-length
 * base64url of 32 random bytes.
 */
export function secretEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}
