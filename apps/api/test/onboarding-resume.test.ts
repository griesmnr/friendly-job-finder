import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { RESUME_TOKEN_COOKIE_NAME } from "../src/resumes/config.js";

// --------------------------------------------------------------------------
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/db.test.ts's header. See that file for
// setup steps if these fail to connect.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM resumes LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `onboarding-resume.test.ts needs a real, migrated Postgres (resumes table). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await pool.query("TRUNCATE users, resumes RESTART IDENTITY CASCADE");
});

afterAll(async () => {
  await closePool();
});

function setCookieHeader(headers: Record<string, unknown>): string | undefined {
  const raw = headers["set-cookie"];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join("\n") : String(raw);
}

function cookieValue(headers: Record<string, unknown>, name: string): string | undefined {
  const header = setCookieHeader(headers);
  if (header === undefined) return undefined;
  const match = header.match(new RegExp(`${name}=([^;\\s]*)`));
  return match === null ? undefined : decodeURIComponent(match[1]);
}

/** Builds a real multipart/form-data body carrying one "resume" file part. */
function multipartResumeBody(options: {
  boundary?: string;
  fileName?: string;
  contentType?: string;
  content?: string | Buffer;
}): { boundary: string; payload: Buffer } {
  const boundary = options.boundary ?? "test-boundary";
  const fileName = options.fileName ?? "resume.pdf";
  const contentType = options.contentType ?? "application/pdf";
  const content = options.content ?? "%PDF-1.4 fake resume bytes for test purposes only";

  const head = Buffer.from(
    [
      `--${boundary}`,
      `Content-Disposition: form-data; name="resume"; filename="${fileName}"`,
      `Content-Type: ${contentType}`,
      "",
      "",
    ].join("\r\n"),
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = typeof content === "string" ? Buffer.from(content) : content;

  return { boundary, payload: Buffer.concat([head, body, tail]) };
}

async function uploadResume(
  app: ReturnType<typeof buildApp>,
  overrides: Parameters<typeof multipartResumeBody>[0] = {},
) {
  const { boundary, payload } = multipartResumeBody(overrides);
  return app.inject({
    method: "POST",
    url: "/onboarding/resume",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload,
  });
}

describe("POST /onboarding/resume", () => {
  it("accepts a multipart resume upload, stores it, and sets a resume correlation cookie", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResume(app, { fileName: "resume.pdf", content: "%PDF-1.4 ..." });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "received" });

    const header = setCookieHeader(response.headers) ?? "";
    expect(header).toContain(`${RESUME_TOKEN_COOKIE_NAME}=`);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/");

    // Actually stored, with user_id null -- nobody is signed in yet.
    const rows = await pool.query<{
      user_id: string | null;
      file_name: string;
      content_type: string;
      file_size: number;
      file_bytes: Buffer;
    }>("SELECT user_id, file_name, content_type, file_size, file_bytes FROM resumes");
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].user_id).toBeNull();
    expect(rows.rows[0].file_name).toBe("resume.pdf");
    expect(rows.rows[0].content_type).toBe("application/pdf");
    expect(rows.rows[0].file_bytes.toString()).toBe("%PDF-1.4 ...");
    expect(rows.rows[0].file_size).toBe(Buffer.from("%PDF-1.4 ...").length);
  });

  it("never stores the raw correlation token -- only its hash, matching the cookie's value", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResume(app);
    const rawToken = cookieValue(response.headers, RESUME_TOKEN_COOKIE_NAME);
    expect(rawToken).toBeTruthy();

    const row = await pool.query<{ correlation_token_hash: string }>(
      "SELECT correlation_token_hash FROM resumes",
    );
    expect(row.rows[0].correlation_token_hash).toBe(hashToken(rawToken as string));
    // And the raw token itself never appears verbatim in the stored column.
    expect(row.rows[0].correlation_token_hash).not.toBe(rawToken);
  });

  it("issues a cryptographically random, non-sequential correlation token on every upload", async () => {
    const app = buildApp({ logger: false });

    const tokens: string[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await uploadResume(app);
      const token = cookieValue(response.headers, RESUME_TOKEN_COOKIE_NAME);
      if (token === undefined) throw new Error("upload did not set a resume cookie");
      tokens.push(token);
    }

    // All distinct.
    expect(new Set(tokens).size).toBe(tokens.length);

    // 32 random bytes as base64url (src/auth/tokens.ts's generateToken,
    // reused here) is 43 characters minimum -- nowhere near a short,
    // enumerable id.
    for (const token of tokens) {
      expect(token.length).toBeGreaterThanOrEqual(43);
    }

    // Specifically NOT sequential/guessable: adjacent tokens must not share
    // a long common prefix the way incrementing ids or timestamp-prefixed
    // ids would. (A random 256-bit value colliding on even an 8-character
    // prefix with another random 256-bit value is astronomically
    // unlikely -- this is a meaningful check, not a flaky one.)
    for (let i = 1; i < tokens.length; i++) {
      let sharedPrefixLength = 0;
      while (
        sharedPrefixLength < tokens[i].length &&
        tokens[i][sharedPrefixLength] === tokens[i - 1][sharedPrefixLength]
      ) {
        sharedPrefixLength++;
      }
      expect(sharedPrefixLength).toBeLessThan(8);
    }

    // And the hashes stored in the DB are themselves all distinct.
    const rows = await pool.query<{ correlation_token_hash: string }>(
      "SELECT correlation_token_hash FROM resumes ORDER BY created_at",
    );
    const hashes = rows.rows.map((row) => row.correlation_token_hash);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it("rejects a payload larger than the configured limit with 413, not a silent success", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResume(app, {
      fileName: "huge-resume.pdf",
      content: Buffer.alloc(11 * 1024 * 1024, "x"),
    });

    expect(response.statusCode).toBe(413);
    expect((await pool.query("SELECT id FROM resumes")).rows).toHaveLength(0);
  });

  it("415s a non-multipart content type instead of silently accepting it", async () => {
    // Regression guard for the multipart content-type parser being scoped
    // to "multipart/form-data" and not "*".
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("irrelevant bytes"),
    });

    expect(response.statusCode).toBe(415);
  });

  it("still parses application/json normally elsewhere (the multipart parser is scoped, not global-wildcard)", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: { "content-type": "application/json" },
      payload: "{ not valid json",
    });

    // Reaches Fastify's real JSON parser (proven by the 400 malformed-body
    // error, not a 415 or a silent 200) -- application/json was never
    // affected by scoping the wildcard parser to multipart/form-data.
    expect(response.statusCode).toBe(400);
  });

  it("400s a well-formed multipart request that carries no file part", async () => {
    const app = buildApp({ logger: false });
    const boundary = "test-boundary";
    const payload = [`--${boundary}`, `--${boundary}--`, ""].join("\r\n");

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("missing_file");
    expect((await pool.query("SELECT id FROM resumes")).rows).toHaveLength(0);
  });

  it("creates a separate pending row (and cookie) on a second upload, rather than overwriting the first in place", async () => {
    // Documented, accepted gap: re-uploading before signing in orphans the
    // earlier row under its now-unreachable cookie value -- same category
    // as "uploaded, never signed in" (see the resumes migration's header
    // comment and src/resumes/routes.ts).
    const app = buildApp({ logger: false });

    const first = await uploadResume(app, { fileName: "v1.pdf" });
    const second = await uploadResume(app, { fileName: "v2.pdf" });

    const firstToken = cookieValue(first.headers, RESUME_TOKEN_COOKIE_NAME);
    const secondToken = cookieValue(second.headers, RESUME_TOKEN_COOKIE_NAME);
    expect(firstToken).not.toBe(secondToken);

    const rows = await pool.query<{ file_name: string }>(
      "SELECT file_name FROM resumes ORDER BY created_at",
    );
    expect(rows.rows.map((row) => row.file_name)).toEqual(["v1.pdf", "v2.pdf"]);
  });
});
