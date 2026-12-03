import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SECRET_ENCRYPTION_KEY_ENV,
  SecretDecryptionError,
  SecretEncryptionNotConfiguredError,
  assertSecretEncryptionConfigured,
  openSecret,
  sealSecret,
  secretEquals,
} from "../src/crypto/secrets.js";

// No database, no network: this file is about the envelope format and the
// key handling alone. Every function takes `env`, so nothing here mutates
// process.env.

const KEY = randomBytes(32).toString("base64");
const ENV = { [SECRET_ENCRYPTION_KEY_ENV]: KEY } as NodeJS.ProcessEnv;
const CONTEXT = "google_oauth_tokens:refresh_token:11111111-1111-1111-1111-111111111111";

/** A plausible Google refresh token, shaped like the real thing. */
const REFRESH_TOKEN = "1//04x-SeCrEt-ReFrEsH-vAlUe_nobody-should-ever-see-in-a-dump";

describe("sealSecret / openSecret", () => {
  it("round-trips a value", () => {
    const sealed = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);
    expect(openSecret(sealed, CONTEXT, ENV)).toBe(REFRESH_TOKEN);
  });

  it("produces an envelope that contains no part of the plaintext", () => {
    // The acceptance criterion stated directly: what goes to the database
    // must not be the token, in any encoding.
    const sealed = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);

    expect(sealed).not.toContain(REFRESH_TOKEN);
    expect(sealed).not.toContain("SeCrEt");
    expect(sealed).not.toContain(Buffer.from(REFRESH_TOKEN, "utf8").toString("base64url"));
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed.split(".")).toHaveLength(4);
  });

  it("produces a different envelope every time, so equal secrets are not recognisable as equal", () => {
    // A fresh random nonce per seal. Without it, two users who somehow
    // shared a token -- or the same user's token re-sealed -- would produce
    // identical ciphertext, which is information a dump should not carry.
    const first = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);
    const second = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);

    expect(first).not.toBe(second);
    expect(openSecret(first, CONTEXT, ENV)).toBe(openSecret(second, CONTEXT, ENV));
  });

  it("refuses an envelope sealed for a different record (AAD binding)", () => {
    // This is what stops someone with database WRITE access from grafting
    // one user's Google grant onto another user's row.
    const sealed = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);
    const otherUsersContext =
      "google_oauth_tokens:refresh_token:22222222-2222-2222-2222-222222222222";

    expect(() => openSecret(sealed, otherUsersContext, ENV)).toThrow(SecretDecryptionError);
  });

  it("refuses an envelope sealed for a different column of the same record", () => {
    const sealed = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);
    const accessTokenContext = CONTEXT.replace("refresh_token", "access_token");

    expect(() => openSecret(sealed, accessTokenContext, ENV)).toThrow(SecretDecryptionError);
  });

  it("refuses an envelope under a different key", () => {
    const sealed = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);
    const otherKeyEnv = {
      [SECRET_ENCRYPTION_KEY_ENV]: randomBytes(32).toString("base64"),
    } as NodeJS.ProcessEnv;

    expect(() => openSecret(sealed, CONTEXT, otherKeyEnv)).toThrow(SecretDecryptionError);
  });

  it("detects a tampered ciphertext instead of returning garbage", () => {
    // The reason for GCM rather than a bare stream cipher: a flipped bit
    // must fail loudly, not decrypt to a plausible-looking token that then
    // gets sent to Google.
    const sealed = sealSecret(REFRESH_TOKEN, CONTEXT, ENV);
    const parts = sealed.split(".");
    const bytes = Buffer.from(parts[3], "base64url");
    bytes[0] ^= 0x01;
    const tampered = [parts[0], parts[1], parts[2], bytes.toString("base64url")].join(".");

    expect(() => openSecret(tampered, CONTEXT, ENV)).toThrow(SecretDecryptionError);
  });

  it("rejects a malformed or foreign envelope without leaking it into the error message", () => {
    for (const bogus of ["", "not-an-envelope", "v2.a.b.c", "v1.only.three"]) {
      let message = "";
      try {
        openSecret(bogus, CONTEXT, ENV);
        expect.unreachable(`should have thrown for ${JSON.stringify(bogus)}`);
      } catch (err) {
        expect(err, bogus).toBeInstanceOf(SecretDecryptionError);
        message = (err as Error).message;
      }
      // An error message that pastes the stored value in is how ciphertext
      // (and, on the day someone stores the wrong thing, a plaintext
      // token) ends up in a log file.
      if (bogus !== "") {
        expect(message).not.toContain(bogus);
      }
    }
  });

  it("requires a non-empty context on both sides", () => {
    expect(() => sealSecret(REFRESH_TOKEN, "", ENV)).toThrow(/context/);
    expect(() => openSecret(sealSecret(REFRESH_TOKEN, CONTEXT, ENV), "", ENV)).toThrow(/context/);
  });

  it("handles an empty plaintext, since Google could in principle return one", () => {
    expect(openSecret(sealSecret("", CONTEXT, ENV), CONTEXT, ENV)).toBe("");
  });
});

describe("key configuration", () => {
  it("throws lazily, naming the variable and how to generate one, when the key is unset", () => {
    for (const env of [
      {},
      { [SECRET_ENCRYPTION_KEY_ENV]: "" },
      { [SECRET_ENCRYPTION_KEY_ENV]: "  " },
    ]) {
      expect(() => assertSecretEncryptionConfigured(env as NodeJS.ProcessEnv)).toThrow(
        SecretEncryptionNotConfiguredError,
      );
    }

    try {
      assertSecretEncryptionConfigured({});
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as Error).message).toContain(SECRET_ENCRYPTION_KEY_ENV);
      expect((err as Error).message).toContain("openssl rand -base64 32");
    }
  });

  it("rejects a key that does not decode to 32 bytes rather than silently using a short one", () => {
    // Buffer's base64 decoder is tolerant of garbage -- it decodes what it
    // can -- so without the explicit length check a 16-byte or truncated
    // key would either throw deep inside createCipheriv or, worse, be
    // accepted. The message has to say what was wrong.
    for (const bad of [randomBytes(16).toString("base64"), "short", "!!!!not base64 at all!!!!"]) {
      try {
        assertSecretEncryptionConfigured({
          [SECRET_ENCRYPTION_KEY_ENV]: bad,
        } as NodeJS.ProcessEnv);
        expect.unreachable(`should have thrown for ${bad}`);
      } catch (err) {
        expect(err, bad).toBeInstanceOf(SecretEncryptionNotConfiguredError);
        expect((err as Error).message).toContain("32 bytes");
      }
    }
  });

  it("accepts the base64url spelling of a key as well as base64", () => {
    const raw = randomBytes(32);
    const base64Env = { [SECRET_ENCRYPTION_KEY_ENV]: raw.toString("base64") } as NodeJS.ProcessEnv;
    const base64UrlEnv = {
      [SECRET_ENCRYPTION_KEY_ENV]: raw.toString("base64url"),
    } as NodeJS.ProcessEnv;

    const sealed = sealSecret(REFRESH_TOKEN, CONTEXT, base64Env);
    // Same key, spelled either way: the envelope opens.
    expect(openSecret(sealed, CONTEXT, base64UrlEnv)).toBe(REFRESH_TOKEN);
  });
});

describe("secretEquals", () => {
  it("compares equal and unequal values of the same length", () => {
    expect(secretEquals("abc", "abc")).toBe(true);
    expect(secretEquals("abc", "abd")).toBe(false);
  });

  it("returns false rather than throwing on a length mismatch", () => {
    // timingSafeEqual throws on differing lengths; a state check that
    // threw would turn a mismatched nonce into a 500 instead of a redirect.
    expect(secretEquals("abc", "abcd")).toBe(false);
    expect(secretEquals("", "abc")).toBe(false);
    expect(secretEquals("", "")).toBe(true);
  });
});
