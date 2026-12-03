import { createHash, randomBytes } from "node:crypto";

/**
 * Bearer-token generation and hashing, shared by magic links and sessions.
 *
 * Both are the same kind of secret -- an unguessable string that whoever
 * holds it can present to become a user -- so they get the same treatment:
 * generated from the OS CSPRNG, stored only as a digest, never logged.
 */

/**
 * 32 bytes = 256 bits of entropy from the OS CSPRNG.
 *
 * Not Math.random(), not a uuid: v4 uuids carry 122 bits and, more to the
 * point, some uuid versions are partly derived from clock and node values,
 * which is a terrible property for a credential. base64url so the value is
 * safe both in a query string (magic link) and in a cookie value (session)
 * with no percent-encoding in between to get wrong.
 */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * SHA-256 hex digest. This is what goes in the database; the argument never
 * does.
 *
 * On why not bcrypt/argon2 -- the usual rule "hash credentials with a slow
 * KDF" exists because human passwords have little entropy, so an attacker
 * holding the hashes can guess them; slowing each guess is the only defence.
 * These tokens are 256 random bits, so there is no guess to slow down (the
 * search space is not traversable at any speed), while a deliberately slow
 * hash on the verify path would hand anyone who can call the route a cheap
 * way to burn the server's CPU. Fast digest of a high-entropy secret is the
 * correct construction here, and it is also what makes the lookup a plain
 * indexed equality match.
 *
 * No HMAC-with-a-pepper either: a keyed hash protects a LOW-entropy input
 * against offline guessing by an attacker who stole the database but not
 * the key. With 256-bit random inputs there is nothing to guess, so the
 * pepper would add a secret to manage and rotate (and an undocumented env
 * var) in exchange for no additional resistance.
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
