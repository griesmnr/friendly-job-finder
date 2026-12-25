import { UNSUPPORTED_RESUME_FORMAT_MESSAGE } from "@friendly-job-finder/shared";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createUser,
  findPendingResumeByCorrelationTokenHash,
  findSelectedResumeFilesForUser,
  linkPendingResumeToUser,
  linkResumeToUser,
  renamePendingResumeByCorrelationTokenHash,
  saveResumeAnalysis,
  setSelectedResumesForScoring,
} from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import { createClaudeScoreJob } from "../src/matching/scoring.js";
import {
  createClaudeResumeAnalyzer,
  createResumeAnalysisScheduler,
} from "../src/resumes/analysis.js";
import type { ResumeAnalyzer } from "../src/resumes/analysis.js";
import {
  MAX_SELECTED_RESUMES_FOR_SCORING,
  RESUME_TOKEN_COOKIE_NAME,
} from "../src/resumes/config.js";
import { DOCX_CONTENT_TYPE } from "../src/resumes/docx-text.js";
import { buildTestDocx, buildXlsxShapedZip } from "./helpers/docx-fixture.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

/**
 * The default upload fixture for every test in this file that goes
 * through the real HTTP route: a genuine, minimal .docx built in memory
 * from invented string literals (test/helpers/docx-fixture.ts -- no
 * committed binary, nothing to unzip to check the data rule).
 *
 * It used to be the ASCII string "%PDF-1.4 fake resume bytes...". Ticket
 * 87295d9 made .docx the ONLY accepted upload format, enforced
 * server-side on this route, so a PDF -- or any ASCII stand-in for one --
 * is now refused with a 400 and these tests would have been asserting
 * against the refusal path instead of the behavior they are each about.
 */
const TEST_DOCX = buildTestDocx([
  "Jordan Avery",
  "jordan.avery@example.com",
  "Backend Engineer with six years of distributed-systems experience.",
]);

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
  // Through the guard like every other suite (ticket dc5fe83) -- this file
  // used to issue its TRUNCATE directly, bypassing that check.
  await truncateTestTables(pool, ["users", "resumes"]);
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
  const fileName = options.fileName ?? "resume.docx";
  const contentType = options.contentType ?? DOCX_CONTENT_TYPE;
  const content = options.content ?? TEST_DOCX;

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

    const response = await uploadResume(app, { fileName: "resume.docx", content: TEST_DOCX });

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
    expect(rows.rows[0].file_name).toBe("resume.docx");
    expect(rows.rows[0].content_type).toBe(DOCX_CONTENT_TYPE);
    // Byte-for-byte, not just the right length: these bytes are a real
    // zip, so a multipart or bytea round trip that mangled ANY of them
    // would leave a stored "resume" that analysis and scoring can no
    // longer read (ticket 87295d9 -- the old fixture was ASCII, which
    // could never have caught that).
    expect(rows.rows[0].file_bytes.equals(TEST_DOCX)).toBe(true);
    expect(rows.rows[0].file_size).toBe(TEST_DOCX.length);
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
      fileName: "huge-resume.docx",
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

    const first = await uploadResume(app, { fileName: "v1.docx" });
    const second = await uploadResume(app, { fileName: "v2.docx" });

    const firstToken = cookieValue(first.headers, RESUME_TOKEN_COOKIE_NAME);
    const secondToken = cookieValue(second.headers, RESUME_TOKEN_COOKIE_NAME);
    expect(firstToken).not.toBe(secondToken);

    const rows = await pool.query<{ file_name: string }>(
      "SELECT file_name FROM resumes ORDER BY created_at",
    );
    expect(rows.rows.map((row) => row.file_name)).toEqual(["v1.docx", "v2.docx"]);
  });
});

/**
 * PATCH /onboarding/resume/name (ticket 5069124, epic 2876bb5 decision 2's
 * second revision) -- a pre-auth, cookie-authenticated, name-only rename
 * for the pending row POST /onboarding/resume above just created. See that
 * route's doc comment in src/resumes/routes.ts for the full design and the
 * explicit security reasoning; these tests pin the behavior that comment
 * promises, including the cases it names: no cookie, a mismatched cookie,
 * and a cookie whose row is already linked to a real signed-in user must
 * all fail identically, without revealing which case it was, and without
 * ever touching anyone else's row.
 */
describe("PATCH /onboarding/resume/name", () => {
  function renameRequest(app: ReturnType<typeof buildApp>, body: unknown, cookie?: string) {
    return app.inject({
      method: "PATCH",
      url: "/onboarding/resume/name",
      headers: {
        "content-type": "application/json",
        ...(cookie !== undefined ? { cookie: `${RESUME_TOKEN_COOKIE_NAME}=${cookie}` } : {}),
      },
      payload: JSON.stringify(body),
    });
  }

  it("saves a name-only edit, returning the updated name and changing only the name column", async () => {
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    const response = await renameRequest(app, { name: "My Frontend Resume" }, token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ name: "My Frontend Resume" });

    const row = await pool.query<{ name: string; file_name: string; user_id: string | null }>(
      "SELECT name, file_name, user_id FROM resumes",
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].name).toBe("My Frontend Resume");
    // Only the name changed -- the file itself is completely untouched by
    // this request (it carries no file bytes at all).
    expect(row.rows[0].file_name).toBe("resume.docx");
    expect(row.rows[0].user_id).toBeNull();
  });

  it("issues no Set-Cookie on a successful edit -- the correlation cookie must not rotate", async () => {
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    const response = await renameRequest(app, { name: "Renamed" }, token);

    expect(response.statusCode).toBe(200);
    expect(setCookieHeader(response.headers)).toBeUndefined();
  });

  it("does not change the resumes row count -- no new row, no orphan, for an edit", async () => {
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    await renameRequest(app, { name: "Renamed" }, token);

    const rows = await pool.query("SELECT id FROM resumes");
    expect(rows.rows).toHaveLength(1);
  });

  it("rejects a request with no correlation cookie at all, with the same response a mismatched cookie gets", async () => {
    const app = buildApp({ logger: false });
    await uploadResume(app, { fileName: "resume.docx" });

    const response = await renameRequest(app, { name: "Renamed" });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "resume_not_found",
      message: "No pending resume upload was found for this browser.",
    });

    const row = await pool.query<{ name: string }>("SELECT name FROM resumes");
    expect(row.rows[0].name).toBe("Resume 1");
  });

  it("rejects a cookie that matches no row at all, identically to a missing cookie, and changes nothing", async () => {
    const app = buildApp({ logger: false });
    await uploadResume(app, { fileName: "resume.docx" });

    const response = await renameRequest(app, { name: "Renamed" }, "totally-made-up-token-value");

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "resume_not_found",
      message: "No pending resume upload was found for this browser.",
    });

    const row = await pool.query<{ name: string }>("SELECT name FROM resumes");
    expect(row.rows[0].name).toBe("Resume 1");
  });

  it("cannot rename a row that is already linked to a signed-in user -- the user_id IS NULL guard, exercised against a REAL linked row", async () => {
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    const user = await createUser("already-linked@example.com");
    const linked = await linkPendingResumeToUser(hashToken(token), user.id);
    expect(linked).not.toBeNull();

    const response = await renameRequest(app, { name: "Should not apply" }, token);

    // Same 404 as "no such row" -- this route must not distinguish
    // "exists but already linked" from "doesn't exist" in its response.
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: "resume_not_found",
      message: "No pending resume upload was found for this browser.",
    });

    const row = await pool.query<{ name: string; user_id: string | null }>(
      "SELECT name, user_id FROM resumes WHERE id = $1",
      [linked],
    );
    expect(row.rows[0].name).toBe("Resume 1");
    expect(row.rows[0].user_id).toBe(user.id);
  });

  it("cannot rename a different pending upload's row -- cross-browser safety with a REAL second pending upload", async () => {
    // Tickets 3d76870 and 8749d39 are prior art for exactly this class of
    // bug on exactly this cookie: a token that is valid for ONE pending
    // row must never reach a DIFFERENT one.
    const app = buildApp({ logger: false });

    const uploadA = await uploadResume(app, { fileName: "a.docx" });
    const uploadB = await uploadResume(app, { fileName: "b.docx" });
    const tokenA = cookieValue(uploadA.headers, RESUME_TOKEN_COOKIE_NAME) as string;
    const tokenB = cookieValue(uploadB.headers, RESUME_TOKEN_COOKIE_NAME) as string;
    expect(tokenA).not.toBe(tokenB);

    const response = await renameRequest(app, { name: "Renamed via A's cookie" }, tokenA);
    expect(response.statusCode).toBe(200);

    const rows = await pool.query<{ file_name: string; name: string }>(
      "SELECT file_name, name FROM resumes ORDER BY created_at",
    );
    // A's row (and only A's) picked up the edit; B's is untouched.
    expect(rows.rows.find((r) => r.file_name === "a.docx")?.name).toBe("Renamed via A's cookie");
    expect(rows.rows.find((r) => r.file_name === "b.docx")?.name).toBe("Resume 1");

    // And B's own cookie cannot be used to read/affect A's row either --
    // sending it renames only B's.
    const responseB = await renameRequest(app, { name: "Renamed via B's cookie" }, tokenB);
    expect(responseB.statusCode).toBe(200);
    const rowsAfterB = await pool.query<{ file_name: string; name: string }>(
      "SELECT file_name, name FROM resumes ORDER BY created_at",
    );
    expect(rowsAfterB.rows.find((r) => r.file_name === "a.docx")?.name).toBe(
      "Renamed via A's cookie",
    );
    expect(rowsAfterB.rows.find((r) => r.file_name === "b.docx")?.name).toBe(
      "Renamed via B's cookie",
    );
  });

  it("validates the name through the same validateResumeName rules as every other naming route, rejecting whitespace-only input before writing anything", async () => {
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    const response = await renameRequest(app, { name: "   " }, token);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_name");

    const row = await pool.query<{ name: string }>("SELECT name FROM resumes");
    expect(row.rows[0].name).toBe("Resume 1");
  });

  it("rejects a name over MAX_RESUME_NAME_LENGTH, same as every other naming route", async () => {
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    const response = await renameRequest(app, { name: "a".repeat(201) }, token);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_name");
  });

  it("rejects a non-object body the same way every other JSON route in this module does", async () => {
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    const response = await renameRequest(app, "just a string", token);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_body");
  });

  it("links with the EDITED name intact when sign-in completes after the edit", async () => {
    // linkPendingResumeToUser directly, same as this file's other linking
    // tests above -- it's the exact mechanism the real OAuth callback
    // uses (src/auth/routes.ts), without standing up a full Google OAuth
    // round trip.
    const app = buildApp({ logger: false });
    const upload = await uploadResume(app, { fileName: "resume.docx" });
    const token = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;

    const renameResponse = await renameRequest(app, { name: "Edited Before Sign-In" }, token);
    expect(renameResponse.statusCode).toBe(200);

    const user = await createUser("edit-then-link@example.com");
    const linkedId = await linkPendingResumeToUser(hashToken(token), user.id);
    expect(linkedId).not.toBeNull();

    const row = await pool.query<{ name: string; user_id: string }>(
      "SELECT name, user_id FROM resumes WHERE id = $1",
      [linkedId],
    );
    expect(row.rows[0].name).toBe("Edited Before Sign-In");
    expect(row.rows[0].user_id).toBe(user.id);
  });
});

/**
 * renamePendingResumeByCorrelationTokenHash (ticket 5069124) at the query
 * layer directly -- the HTTP-level describe block above already covers
 * the route's behavior end to end; these pin the function's own contract,
 * same posture as findPendingResumeByCorrelationTokenHash's own dedicated
 * describe block below.
 */
describe("renamePendingResumeByCorrelationTokenHash", () => {
  it("returns null, and changes nothing, for a hash that matches no row", async () => {
    expect(await renamePendingResumeByCorrelationTokenHash("no-such-hash", "New Name")).toBeNull();
  });

  it("returns null, and changes nothing, once the row has been linked to a user -- reuses the exact predicate findPendingResumeByCorrelationTokenHash does", async () => {
    const hash = "rename-query-linked-hash";
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    const user = await createUser("rename-query-linked@example.com");
    await linkResumeToUser(hash, user.id);

    expect(await renamePendingResumeByCorrelationTokenHash(hash, "New Name")).toBeNull();

    const row = await pool.query<{ name: string }>(
      "SELECT name FROM resumes WHERE correlation_token_hash = $1",
      [hash],
    );
    expect(row.rows[0].name).not.toBe("New Name");
  });

  it("updates only the name column on a still-pending row", async () => {
    const hash = "rename-query-pending-hash";
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });

    const updated = await renamePendingResumeByCorrelationTokenHash(hash, "New Name");

    expect(updated).not.toBeNull();
    expect(updated?.name).toBe("New Name");
    expect(updated?.fileName).toBe("resume.pdf");
  });

  it("throws rather than silently writing a blank name", async () => {
    const hash = "rename-query-blank-guard-hash";
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });

    await expect(renamePendingResumeByCorrelationTokenHash(hash, "   ")).rejects.toThrow(
      "name must not be empty",
    );
  });
});

/**
 * findPendingResumeByCorrelationTokenHash (ticket 95e99a7 adversarial
 * review, round 1): it has to filter on user_id IS NULL, not just match on
 * the hash, since it's the query GET /auth/google trusts to mean "this
 * browser has a resume on file that hasn't been used yet". Covered at the
 * query level directly, in addition to the HTTP-level regression test in
 * test/auth.test.ts (which proves the whole route behaves correctly for
 * this scenario) -- this one pins the specific function's contract.
 */
describe("findPendingResumeByCorrelationTokenHash", () => {
  it("stops matching a hash once that resume has been linked to a user", async () => {
    const hash = "pending-query-test-hash";
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });

    expect(await findPendingResumeByCorrelationTokenHash(hash)).not.toBeNull();

    const user = await createUser("pending-query-test@example.com");
    const linked = await linkResumeToUser(hash, user.id);
    expect(linked).toBe(true);

    // Same hash, now linked -- must no longer read as "pending".
    expect(await findPendingResumeByCorrelationTokenHash(hash)).toBeNull();
  });

  it("returns null for a hash matching no row at all", async () => {
    expect(await findPendingResumeByCorrelationTokenHash("no-such-hash-exists")).toBeNull();
  });
});

/**
 * linkResumeToUser's `AND user_id IS NULL` guard (ticket 95e99a7
 * adversarial review, round 1): the reviewer's mutation test removed this
 * clause entirely and the existing suite didn't notice, so the guarantee
 * needed a test that fails specifically when the clause is gone -- i.e.
 * one that proves a SECOND link attempt against an already-linked row is
 * rejected, not merely that the FIRST (normal) link attempt succeeds.
 */
describe("linkResumeToUser", () => {
  it("links an unlinked resume to a user", async () => {
    const hash = "link-once-test-hash";
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    const user = await createUser("link-once-test@example.com");

    const linked = await linkResumeToUser(hash, user.id);

    expect(linked).toBe(true);
    const row = await pool.query<{ user_id: string }>(
      "SELECT user_id FROM resumes WHERE correlation_token_hash = $1",
      [hash],
    );
    expect(row.rows[0].user_id).toBe(user.id);
  });

  it("refuses to re-link an already-linked resume to a DIFFERENT user, and leaves the original link untouched", async () => {
    const hash = "no-reassignment-test-hash";
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    const userA = await createUser("user-a@example.com");
    const userB = await createUser("user-b@example.com");

    const firstLink = await linkResumeToUser(hash, userA.id);
    expect(firstLink).toBe(true);

    // Simulates a retained/reused correlation cookie being presented again
    // -- whether via a replayed request, a second browser tab, or any
    // other route that still has the hash -- being used to try to claim
    // user A's already-linked resume for user B instead.
    const secondLink = await linkResumeToUser(hash, userB.id);
    expect(secondLink).toBe(false);

    const row = await pool.query<{ user_id: string }>(
      "SELECT user_id FROM resumes WHERE correlation_token_hash = $1",
      [hash],
    );
    // Still user A's -- NOT reassigned to user B, and not nulled out either.
    expect(row.rows[0].user_id).toBe(userA.id);
    expect(row.rows[0].user_id).not.toBe(userB.id);
  });

  it("is a no-op (returns false) when the hash matches no row at all", async () => {
    const user = await createUser("no-row-test@example.com");

    const linked = await linkResumeToUser("no-such-hash-exists", user.id);

    expect(linked).toBe(false);
  });
});

// --------------------------------------------------------------------------
// AUTO-SELECTING A USER'S FIRST RESUME FOR SCORING (ticket 2d37e3f, epic
// 2876bb5 decision 9). Nicole, verbatim: "The first resume will be there
// the first time with it checked."
//
// Tested at the query layer here, because linkPendingResumeToUser's UPDATE
// is where the rule lives; test/auth.test.ts covers the same rule through
// the real HTTP sign-in flow, including the two paths that must NOT
// auto-select (8749d39's re-grant and 3d76870's leftover cookie).
// --------------------------------------------------------------------------

describe("auto-selecting a user's first resume for scoring (ticket 2d37e3f)", () => {
  /** An anonymous (user_id NULL) upload under `hash`, as the splash page makes. */
  async function pendingUpload(hash: string, name: string): Promise<string> {
    const created = await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: `${name}.pdf`,
      contentType: "application/pdf",
      fileBytes: Buffer.from("%PDF-1.4 auto-select test"),
      name,
    });
    return created.id;
  }

  /** The correlation hashes of this user's CHECKED resumes, sorted. */
  async function checkedHashes(userId: string): Promise<string[]> {
    const rows = await pool.query<{ correlation_token_hash: string }>(
      `SELECT correlation_token_hash
         FROM resumes
        WHERE user_id = $1 AND selected_for_scoring
        ORDER BY correlation_token_hash`,
      [userId],
    );
    return rows.rows.map((row) => row.correlation_token_hash);
  }

  /** Every resume this user owns: correlation hash -> selected_for_scoring. */
  async function selectionByHash(userId: string): Promise<Map<string, boolean>> {
    const rows = await pool.query<{
      correlation_token_hash: string;
      selected_for_scoring: boolean;
    }>("SELECT correlation_token_hash, selected_for_scoring FROM resumes WHERE user_id = $1", [
      userId,
    ]);
    return new Map(rows.rows.map((row) => [row.correlation_token_hash, row.selected_for_scoring]));
  }

  it("checks a brand-new user's FIRST resume as it links it", async () => {
    const user = await createUser("first-resume-checked@example.com");
    const resumeId = await pendingUpload("auto-select-first", "Resume 1");

    expect(await linkPendingResumeToUser("auto-select-first", user.id)).toBe(resumeId);

    expect(await checkedHashes(user.id)).toEqual(["auto-select-first"]);
  });

  it("does NOT check a second resume once the user already has one checked", async () => {
    const user = await createUser("second-resume-unchecked@example.com");
    await pendingUpload("auto-select-one", "Resume 1");
    await pendingUpload("auto-select-two", "Resume 2");

    expect(await linkPendingResumeToUser("auto-select-one", user.id)).not.toBeNull();
    expect(await linkPendingResumeToUser("auto-select-two", user.id)).not.toBeNull();

    // Both linked; only the first is checked.
    expect(await selectionByHash(user.id)).toEqual(
      new Map([
        ["auto-select-one", true],
        ["auto-select-two", false],
      ]),
    );
  });

  it("never pushes the checked count above the 3-resume cap (epic 2876bb5 decision 1)", async () => {
    const user = await createUser("cap-respected@example.com");
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      ids.push(await pendingUpload(`auto-select-cap-${n}`, `Resume ${n}`));
      expect(await linkPendingResumeToUser(`auto-select-cap-${n}`, user.id)).not.toBeNull();
    }
    expect((await setSelectedResumesForScoring(user.id, ids)).ok).toBe(true);

    await pendingUpload("auto-select-cap-4", "Resume 4");
    expect(await linkPendingResumeToUser("auto-select-cap-4", user.id)).not.toBeNull();

    expect(await checkedHashes(user.id)).toHaveLength(3);
    expect((await selectionByHash(user.id)).get("auto-select-cap-4")).toBe(false);
  });

  it("repairs a user who HAS resumes but none checked -- the next linked one gets checked", async () => {
    // The self-healing half of the NOT EXISTS condition: anyone who
    // onboarded before this ticket, or who unchecked everything in
    // preferences, would otherwise have a permanently unscored dashboard.
    const user = await createUser("self-healing@example.com");
    await pendingUpload("auto-select-stale", "Resume 1");
    expect(await linkPendingResumeToUser("auto-select-stale", user.id)).not.toBeNull();
    expect((await setSelectedResumesForScoring(user.id, [])).ok).toBe(true);
    expect(await checkedHashes(user.id)).toEqual([]);

    await pendingUpload("auto-select-repair", "Resume 2");
    expect(await linkPendingResumeToUser("auto-select-repair", user.id)).not.toBeNull();

    expect(await checkedHashes(user.id)).toEqual(["auto-select-repair"]);
  });

  it("checks NOTHING when the hash matches no pending upload (the 8749d39 re-grant shape, at the query layer)", async () => {
    const user = await createUser("nothing-linked@example.com");
    await pendingUpload("auto-select-owned", "Resume 1");
    expect(await linkPendingResumeToUser("auto-select-owned", user.id)).not.toBeNull();
    expect((await setSelectedResumesForScoring(user.id, [])).ok).toBe(true);
    const before = await selectionByHash(user.id);

    expect(await linkPendingResumeToUser("auto-select-no-such-hash", user.id)).toBeNull();

    // A call that links nothing must not quietly check something else.
    expect(await selectionByHash(user.id)).toEqual(before);
    expect(await checkedHashes(user.id)).toEqual([]);
  });

  it("cannot check a resume onto the WRONG user when an already-linked hash is replayed (ticket 3d76870, tested with a real second user)", async () => {
    const userA = await createUser("replay-owner@example.com");
    const userB = await createUser("replay-other@example.com");
    const resumeId = await pendingUpload("auto-select-replayed", "Resume 1");
    expect(await linkPendingResumeToUser("auto-select-replayed", userA.id)).toBe(resumeId);
    expect(await checkedHashes(userA.id)).toEqual(["auto-select-replayed"]);

    // User B presents the same (retained, stolen or guessed) hash.
    expect(await linkPendingResumeToUser("auto-select-replayed", userB.id)).toBeNull();

    // A's resume is untouched -- still A's, still checked for A.
    const row = await pool.query<{ user_id: string; selected_for_scoring: boolean }>(
      "SELECT user_id, selected_for_scoring FROM resumes WHERE correlation_token_hash = $1",
      ["auto-select-replayed"],
    );
    expect(row.rows[0].user_id).toBe(userA.id);
    expect(row.rows[0].selected_for_scoring).toBe(true);
    // And B gained nothing at all.
    expect(await selectionByHash(userB.id)).toEqual(new Map());
  });

  it("WAITS on the user's row: a concurrent callback that commits a checked resume first wins, and the second links WITHOUT checking", async () => {
    // The deterministic half of the concurrency requirement, and a
    // mutation test for the lock itself. A plain single-statement
    // `selected_for_scoring = NOT EXISTS (...)` is NOT enough under READ
    // COMMITTED: each statement evaluates its subquery against its own
    // snapshot, so two callbacks for the same user with different
    // correlation tokens both see "nothing checked" and both check one
    // (measured against a real Postgres: two of two). The lock below is
    // what prevents it -- remove it from linkPendingResumeToUser and the
    // "still waiting" assertion fails immediately.
    const user = await createUser("concurrent-callbacks@example.com");
    await pendingUpload("auto-select-race-a", "Resume A");
    await pendingUpload("auto-select-race-b", "Resume B");

    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      // Stands in for the OTHER callback's transaction, holding exactly the
      // lock linkPendingResumeToUser takes.
      await blocker.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [user.id]);

      let resolvedId: string | null | undefined;
      let failure: unknown;
      const pending = linkPendingResumeToUser("auto-select-race-a", user.id);
      pending.then(
        (id) => {
          resolvedId = id;
        },
        (err) => {
          failure = err;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(failure).toBeUndefined();
      expect(resolvedId).toBeUndefined();

      // The other callback links ITS upload, checks it, and commits.
      await blocker.query(
        `UPDATE resumes SET user_id = $1, selected_for_scoring = true
          WHERE correlation_token_hash = $2 AND user_id IS NULL`,
        [user.id, "auto-select-race-b"],
      );
      await blocker.query("COMMIT");

      expect(await pending).not.toBeNull();
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }

    // Exactly one checked resume, and it is the one that committed first.
    expect(await selectionByHash(user.id)).toEqual(
      new Map([
        ["auto-select-race-a", false],
        ["auto-select-race-b", true],
      ]),
    );
  });

  it("two genuinely concurrent callbacks for one user check exactly ONE resume between them", async () => {
    // The same requirement without any orchestration: two real
    // linkPendingResumeToUser calls in flight at once, on their own pooled
    // connections. Repeated, because an unserialised version only loses
    // the race some of the time -- and loses it often enough that five
    // rounds catch it (verified: it fails on the first round).
    for (const round of [1, 2, 3, 4, 5]) {
      const user = await createUser(`concurrent-round-${round}@example.com`);
      const hashes = [`auto-select-parallel-${round}-a`, `auto-select-parallel-${round}-b`];
      await Promise.all(hashes.map((hash, i) => pendingUpload(hash, `Resume ${i + 1}`)));

      const linked = await Promise.all(
        hashes.map((hash) => linkPendingResumeToUser(hash, user.id)),
      );

      // Both uploads are linked...
      expect(linked.every((id) => id !== null)).toBe(true);
      // ...and exactly one of them is checked.
      expect(await checkedHashes(user.id)).toHaveLength(1);
    }
  });

  it("does not serialise DIFFERENT users against each other: each gets their own first resume checked", async () => {
    const userA = await createUser("parallel-user-a@example.com");
    const userB = await createUser("parallel-user-b@example.com");
    await pendingUpload("auto-select-user-a", "Resume 1");
    await pendingUpload("auto-select-user-b", "Resume 1");

    await Promise.all([
      linkPendingResumeToUser("auto-select-user-a", userA.id),
      linkPendingResumeToUser("auto-select-user-b", userB.id),
    ]);

    expect(await checkedHashes(userA.id)).toEqual(["auto-select-user-a"]);
    expect(await checkedHashes(userB.id)).toEqual(["auto-select-user-b"]);
  });
});

// --------------------------------------------------------------------------
// The anonymous upload route must NEVER start resume analysis (ticket
// c025609, review finding): it is unauthenticated and unrate-limited, so a
// paid Claude call here would be open to anyone looping uploads. Analysis
// starts only when a resume is linked in the Google OAuth callback -- see
// the "resume analysis at sign-in" tests in test/auth.test.ts.
// --------------------------------------------------------------------------

const REAL_PDF_HEADER = "%PDF-1.7\nresume bytes for analysis tests\n%%EOF";

/** A fake Anthropic client that counts calls and would answer successfully. */
function countingAnthropicClient() {
  let calls = 0;
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create() {
          calls += 1;
          throw new Error("the upload route must not call the Anthropic API");
        },
      },
    },
  };
  return { client, callCount: () => calls };
}

describe("POST /onboarding/resume does not analyze (ticket c025609)", () => {
  it("makes no Anthropic call for any number of anonymous uploads, even with a working analyzer configured", async () => {
    const fake = countingAnthropicClient();
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    for (let i = 0; i < 5; i += 1) {
      const response = await uploadResume(app, { content: TEST_DOCX });
      expect(response.statusCode).toBe(200);
    }
    // Drains anything that might have been scheduled in the background.
    await app.close();

    expect(fake.callCount()).toBe(0);
    const rows = await pool.query<{ suggested_titles: unknown; parsed_summary: string | null }>(
      "SELECT suggested_titles, parsed_summary FROM resumes",
    );
    expect(rows.rows).toHaveLength(5);
    for (const row of rows.rows) {
      expect(row).toEqual({ suggested_titles: null, parsed_summary: null });
    }
  });
});

describe("createResumeAnalysisScheduler's own duplicate/anonymous guard (ticket c025609)", () => {
  /** A fake client that answers successfully and counts calls. */
  function succeedingClient() {
    let calls = 0;
    const client: AnthropicMessagesClient = {
      beta: {
        messages: {
          async create() {
            calls += 1;
            return {
              id: "msg_test",
              type: "message",
              role: "assistant",
              model: "claude-opus-5-5",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    readable: true,
                    suggested_titles: ["Backend Engineer"],
                    federal_titles: [],
                    summary: "s",
                  }),
                  citations: null,
                },
              ],
              stop_reason: "end_turn",
              stop_sequence: null,
              stop_details: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            } as never;
          },
        },
      },
    };
    return { client, callCount: () => calls };
  }

  async function uploadedResume(options: { linked: boolean }): Promise<string> {
    const correlationTokenHash = hashToken(`token-${Math.random()}`);
    const resume = await createAnonymousResumeUpload({
      correlationTokenHash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from(REAL_PDF_HEADER),
    });
    if (options.linked) {
      const user = await createUser(`u-${resume.id}@example.com`);
      await linkResumeToUser(correlationTokenHash, user.id);
    }
    return resume.id;
  }

  /**
   * Schedules each id in turn -- each on its own instance, fully drained by
   * close() before the next, like two separate link events -- and returns
   * how many Anthropic calls were made in total.
   */
  async function runScheduled(resumeIds: string[]) {
    const fake = succeedingClient();
    for (const id of resumeIds) {
      const instance = Fastify({ logger: false });
      const scheduler = createResumeAnalysisScheduler(
        instance,
        createClaudeResumeAnalyzer(fake.client),
      );
      scheduler.schedule(id);
      await instance.close();
    }
    return fake.callCount();
  }

  it("analyzes a linked, not-yet-analyzed resume once", async () => {
    expect(await runScheduled([await uploadedResume({ linked: true })])).toBe(1);
  });

  it("makes no call for a resume that already has analysis results", async () => {
    const id = await uploadedResume({ linked: true });
    await saveResumeAnalysis(id, { suggestedTitles: ["Existing"], summary: "already done" });

    expect(await runScheduled([id])).toBe(0);
    const row = await pool.query("SELECT suggested_titles FROM resumes WHERE id = $1", [id]);
    expect(row.rows[0].suggested_titles).toEqual(["Existing"]);
  });

  it("makes no call for a still-anonymous (unlinked) resume", async () => {
    expect(await runScheduled([await uploadedResume({ linked: false })])).toBe(0);
  });

  it("makes no call for an id matching no resume", async () => {
    expect(await runScheduled(["00000000-0000-0000-0000-000000000000"])).toBe(0);
  });

  it("does not pay twice if the same resume is scheduled again AFTER the first analysis stored its result", async () => {
    const id = await uploadedResume({ linked: true });
    expect(await runScheduled([id, id])).toBe(1);
  });

  it("never calls the analyzer twice for CONCURRENT schedule() calls on the same resume, and reports it in flight until it settles", async () => {
    const id = await uploadedResume({ linked: true });
    const fake = succeedingClient();
    const instance = Fastify({ logger: false });
    const scheduler = createResumeAnalysisScheduler(
      instance,
      createClaudeResumeAnalyzer(fake.client),
    );

    // All before any await: the interleaving that defeated the old
    // read-then-act DB check (review finding).
    for (let i = 0; i < 12; i += 1) scheduler.schedule(id);
    expect(scheduler.isAnalyzing(id)).toBe(true);

    await instance.close();
    expect(fake.callCount()).toBe(1);
    expect(scheduler.isAnalyzing(id)).toBe(false);
  });

  it("does not report a resume that was never scheduled as in flight", async () => {
    const instance = Fastify({ logger: false });
    const scheduler = createResumeAnalysisScheduler(
      instance,
      createClaudeResumeAnalyzer(succeedingClient().client),
    );
    expect(scheduler.isAnalyzing(await uploadedResume({ linked: true }))).toBe(false);
    await instance.close();
  });
});

// --------------------------------------------------------------------------
// Shutdown drain for in-flight RESUME ANALYSIS (ticket ff08ead). Before
// this ticket, createResumeAnalysisScheduler's onClose hook had no timeout
// of its own: a plain `await Promise.all(inFlight.values())`, bounded only
// by the Anthropic client's own ~90s-per-attempt timeout times up to 2
// attempts (~180s+). An opus review of ticket 30b99c9 found a genuinely
// stuck analysis call could block app.close() -- and therefore
// closePool() -- indefinitely. Mirrors
// test/search-scheduler.test.ts's "shutdown drain for in-flight SEARCH
// RUNS" tests directly (same drainTimeoutMs-override technique), one
// level over in the scheduler this file's header comment says mirrors it
// on purpose.
// --------------------------------------------------------------------------
describe("createResumeAnalysisScheduler: shutdown drain for in-flight resume analysis (ticket ff08ead)", () => {
  /** Same shape as the "duplicate/anonymous guard" describe block's own
   * uploadedResume helper above -- duplicated rather than shared because
   * that one is scoped to its own describe() callback, not module-level. */
  async function uploadedResume(options: { linked: boolean }): Promise<string> {
    const correlationTokenHash = hashToken(`token-ff08ead-${Math.random()}`);
    const resume = await createAnonymousResumeUpload({
      correlationTokenHash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from(REAL_PDF_HEADER),
    });
    if (options.linked) {
      const user = await createUser(`u-ff08ead-${resume.id}@example.com`);
      await linkResumeToUser(correlationTokenHash, user.id);
    }
    return resume.id;
  }

  /** A fake client that answers successfully (near-instantly) and counts
   * calls -- same shape as the "duplicate/anonymous guard" describe
   * block's own succeedingClient helper above, duplicated for the same
   * scoping reason as uploadedResume. */
  function succeedingClient() {
    let calls = 0;
    const client: AnthropicMessagesClient = {
      beta: {
        messages: {
          async create() {
            calls += 1;
            return {
              id: "msg_test",
              type: "message",
              role: "assistant",
              model: "claude-opus-5-5",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    readable: true,
                    suggested_titles: ["Backend Engineer"],
                    federal_titles: [],
                    summary: "s",
                  }),
                  citations: null,
                },
              ],
              stop_reason: "end_turn",
              stop_sequence: null,
              stop_details: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            } as never;
          },
        },
      },
    };
    return { client, callCount: () => calls };
  }

  async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    for (;;) {
      if (predicate()) return;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** A ResumeAnalyzer whose analyze() NEVER resolves -- the genuinely-stuck
   * case this ticket's second acceptance criterion covers, as distinct
   * from the merely-slow-but-finite case a real, delayed Anthropic call
   * would be. */
  function hangingAnalyzer(): { analyzer: ResumeAnalyzer; callCount: () => number } {
    let calls = 0;
    const analyzer: ResumeAnalyzer = {
      analyze() {
        calls += 1;
        return new Promise(() => {
          // Deliberately never settles.
        });
      },
    };
    return { analyzer, callCount: () => calls };
  }

  it("a stuck/hung analysis call still lets app.close() resolve, bounded by RESUME_ANALYSIS_DRAIN_TIMEOUT_MS (via deps.drainTimeoutMs), instead of blocking shutdown indefinitely", async () => {
    const id = await uploadedResume({ linked: true });
    const { analyzer, callCount } = hangingAnalyzer();
    const instance = Fastify({ logger: false });
    // A short override (see createResumeAnalysisScheduler's own deps
    // parameter), so this test proves the timeout path in well under a
    // second rather than the real, production-sized
    // RESUME_ANALYSIS_DRAIN_TIMEOUT_MS (8s).
    const drainTimeoutMs = 150;
    const scheduler = createResumeAnalysisScheduler(instance, analyzer, { drainTimeoutMs });

    scheduler.schedule(id);
    await waitUntil(() => callCount() === 1);
    // Still genuinely in flight: the hung analyzer call never let
    // loadAndAnalyze reach its own return, so the scheduler still reports
    // this resume as analyzing right up until app.close() gives up on it
    // below.
    expect(scheduler.isAnalyzing(id)).toBe(true);

    const startedAt = Date.now();
    // If the timeout did not bound this wait, this close() call -- and
    // this test -- would hang until its own test-runner timeout, rather
    // than ever resolving on its own.
    await expect(instance.close()).resolves.toBeUndefined();
    const elapsedMs = Date.now() - startedAt;

    // Resolved roughly AT the drain timeout, not instantly (proving this
    // genuinely waited rather than skipping the drain outright) and not
    // anywhere close to "never" (proving the timeout, not the hang, is
    // what ended the wait). Same generous slack as the equivalent
    // scoring-drain and search-run-drain timeout tests.
    expect(elapsedMs).toBeGreaterThanOrEqual(drainTimeoutMs - 30);
    expect(elapsedMs).toBeLessThan(drainTimeoutMs + 5_000);

    // The hung call's result is never stored -- the accepted cost of the
    // timeout (see RESUME_ANALYSIS_DRAIN_TIMEOUT_MS's own comment in
    // src/resumes/analysis.ts), not a bug this test is papering over.
    const row = await pool.query<{ suggested_titles: unknown; parsed_summary: string | null }>(
      "SELECT suggested_titles, parsed_summary FROM resumes WHERE id = $1",
      [id],
    );
    expect(row.rows[0]).toEqual({ suggested_titles: null, parsed_summary: null });
  }, 10_000);

  it("a normal, quick analysis's own happy path is unaffected: app.close() still waits for it to finish and store its result before resolving", async () => {
    const id = await uploadedResume({ linked: true });
    const fake = succeedingClient();
    const instance = Fastify({ logger: false });
    const scheduler = createResumeAnalysisScheduler(
      instance,
      createClaudeResumeAnalyzer(fake.client),
      {
        // Short, but far longer than this fake client's near-instant reply
        // -- proving the bounded drain does not change quick-shutdown
        // behavior at all.
        drainTimeoutMs: 150,
      },
    );

    scheduler.schedule(id);
    expect(scheduler.isAnalyzing(id)).toBe(true);

    await instance.close();

    expect(scheduler.isAnalyzing(id)).toBe(false);
    expect(fake.callCount()).toBe(1);
    const row = await pool.query<{ suggested_titles: unknown }>(
      "SELECT suggested_titles FROM resumes WHERE id = $1",
      [id],
    );
    expect(row.rows[0].suggested_titles).toEqual(["Backend Engineer"]);
  });
});

/**
 * findSelectedResumeFilesForUser (epic 2876bb5 child D, ticket de908d2):
 * the query src/search/scheduler.ts's buildScoringTargets uses to fetch the
 * bytes of every resume a signed-in user has CHECKED for scoring, at the
 * moment a search run starts. REPLACES findLatestResumeFileForUser (ticket
 * ef3d963), which returned the most recently uploaded resume regardless of
 * selection -- the mismatch this ticket exists to fix, since the dashboard
 * only ever displays scores for checked resumes (epic decision 3).
 * Deliberately NOT gated on analysis state -- see this function's own doc
 * comment in src/db/queries.ts for why, in contrast with
 * findUnanalyzedLinkedResumeFile just above it.
 */
describe("findSelectedResumeFilesForUser", () => {
  /** Uploads a resume and links it to `userId`, returning its id. Only the
   * FIRST resume a user links is auto-checked (ticket 2d37e3f), so every
   * test below that wants more than one checked resume says so explicitly
   * through setSelectedResumesForScoring. */
  async function linkResume(userId: string, label: string, bytes: Buffer): Promise<string> {
    const hash = `selected-resumes-${label}`;
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: `${label}.pdf`,
      contentType: "application/pdf",
      fileBytes: bytes,
    });
    const id = await linkPendingResumeToUser(hash, userId);
    if (id === null) throw new Error(`failed to link resume ${label}`);
    return id;
  }

  it("returns an empty array for a user with no linked resume at all", async () => {
    const user = await createUser("no-resume@example.com");
    expect(await findSelectedResumeFilesForUser(user.id)).toEqual([]);
  });

  it("returns an empty array -- not an error, and not a fallback to some other resume -- for a user whose resumes are all UNCHECKED", async () => {
    // The state any user who unchecks everything in preferences is in. It
    // must produce zero scoring calls, not a silent fallback to "the latest
    // one", which is exactly what the query this replaces did.
    const user = await createUser("all-unchecked@example.com");
    await linkResume(user.id, "unchecked-one", Buffer.from("%PDF-1.7\none\n%%EOF"));
    expect(await setSelectedResumesForScoring(user.id, [])).toMatchObject({ ok: true });

    expect(await findSelectedResumeFilesForUser(user.id)).toEqual([]);
  });

  it("returns the checked resume's bytes, regardless of analysis state", async () => {
    const bytes = Buffer.from("%PDF-1.7\nresume bytes for de908d2\n%%EOF");
    const user = await createUser("resume-file-query-test@example.com");
    // Auto-checked at link time, being this user's first (ticket 2d37e3f).
    const resumeId = await linkResume(user.id, "checked-only", bytes);

    // Never analyzed (suggested_titles/parsed_summary both still null) --
    // unlike findUnanalyzedLinkedResumeFile's own gate, this query's answer
    // must not depend on that at all.
    const result = await findSelectedResumeFilesForUser(user.id);
    expect(result).toHaveLength(1);
    expect(result[0].resumeId).toBe(resumeId);
    expect(result[0].fileBytes.equals(bytes)).toBe(true);
  });

  it("never returns an anonymous (unlinked) upload, even though an unlinked row's selection flag is readable", async () => {
    const hash = "resume-file-query-unlinked-hash";
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test"),
    });
    const user = await createUser("resume-file-query-unlinked@example.com");
    // Deliberately never linked -- `user.id` has no resume at all.
    expect(await findSelectedResumeFilesForUser(user.id)).toEqual([]);
  });

  it("returns ONLY the checked resumes when a user has more than one -- NOT the most recent upload (the bug this ticket fixes)", async () => {
    const user = await createUser("resume-file-query-multi@example.com");
    const olderBytes = Buffer.from("%PDF-1.7\nolder resume bytes\n%%EOF");
    const newerBytes = Buffer.from("%PDF-1.7\nnewer resume bytes\n%%EOF");
    const olderId = await linkResume(user.id, "multi-older", olderBytes);
    await linkResume(user.id, "multi-newer", newerBytes);

    // The OLDER resume is the checked one, and the newer upload is not --
    // so "most recent" and "checked" are now provably different answers.
    expect(await setSelectedResumesForScoring(user.id, [olderId])).toMatchObject({ ok: true });

    const result = await findSelectedResumeFilesForUser(user.id);
    expect(result).toHaveLength(1);
    expect(result[0].resumeId).toBe(olderId);
    expect(result[0].fileBytes.equals(olderBytes)).toBe(true);
  });

  it("returns all three checked resumes, newest upload first -- the same order listResumesForUser and the dashboard use", async () => {
    const user = await createUser("resume-file-query-three@example.com");
    const first = await linkResume(user.id, "three-first", Buffer.from("%PDF-1.7\nfirst\n%%EOF"));
    const second = await linkResume(
      user.id,
      "three-second",
      Buffer.from("%PDF-1.7\nsecond\n%%EOF"),
    );
    const third = await linkResume(user.id, "three-third", Buffer.from("%PDF-1.7\nthird\n%%EOF"));
    expect(await setSelectedResumesForScoring(user.id, [first, second, third])).toMatchObject({
      ok: true,
    });

    const result = await findSelectedResumeFilesForUser(user.id);
    expect(result.map((entry) => entry.resumeId)).toEqual([third, second, first]);
  });

  it("CAPS the result at MAX_SELECTED_RESUMES_FOR_SCORING even if more rows are somehow checked -- the cost backstop for ticket f4cfe8d's known race", async () => {
    // setSelectedResumesForScoring and PUT /resumes/selected-for-scoring
    // both refuse a 4th, so this state is only reachable through the
    // measured auto-select race documented on linkPendingResumeToUser
    // (ticket f4cfe8d). It is forced directly here because the point of the
    // LIMIT is that scoring's SPEND stays bounded by the cap even when the
    // stored data is not -- a 4-checked user must not quietly buy a 4x
    // Anthropic bill on every search run.
    const user = await createUser("resume-file-query-overcap@example.com");
    const ids: string[] = [];
    for (const label of ["cap-1", "cap-2", "cap-3", "cap-4"]) {
      ids.push(await linkResume(user.id, label, Buffer.from(`%PDF-1.7\n${label}\n%%EOF`)));
    }
    await pool.query("UPDATE resumes SET selected_for_scoring = true WHERE user_id = $1", [
      user.id,
    ]);
    const checked = await pool.query<{ count: string }>(
      "SELECT count(*) FROM resumes WHERE user_id = $1 AND selected_for_scoring",
      [user.id],
    );
    expect(Number(checked.rows[0].count)).toBe(4);

    const result = await findSelectedResumeFilesForUser(user.id);
    expect(result).toHaveLength(MAX_SELECTED_RESUMES_FOR_SCORING);
    // Deterministically the newest three, so two consecutive runs score the
    // same three resumes rather than a set that reshuffles per query plan.
    expect(result.map((entry) => entry.resumeId)).toEqual([ids[3], ids[2], ids[1]]);
  });

  it("never returns another user's checked resume", async () => {
    const mine = await createUser("resume-file-query-mine@example.com");
    const theirs = await createUser("resume-file-query-theirs@example.com");
    await linkResume(theirs.id, "theirs", Buffer.from("%PDF-1.7\ntheirs\n%%EOF"));

    expect(await findSelectedResumeFilesForUser(mine.id)).toEqual([]);
  });
});

// --------------------------------------------------------------------------
// The optional `name` field (epic 2876bb5 decision 2, REVISED 2026-12-09):
// an EXPLICITLY-sent name is validated and can fail the request; an
// OMITTED one defaults to the literal "Resume 1" (src/resumes/routes.ts's
// DEFAULT_FIRST_RESUME_NAME) -- NOT anything derived from the filename.
// The original decision derived a default from the filename
// (deriveResumeName); that was rejected on review (ticket 7d905d5) and
// superseded -- see src/resumes/name.ts's doc comment for the full
// history. Builds its own multipart body (supporting an optional `name`
// FIELD part, in either order relative to the file part) rather than
// reusing multipartResumeBody above, which only ever sends one file part.
// --------------------------------------------------------------------------

function multipartResumeBodyWithName(options: {
  boundary?: string;
  fileName?: string;
  contentType?: string;
  content?: string | Buffer;
  name?: string;
  nameFirst?: boolean;
}): { boundary: string; payload: Buffer } {
  const boundary = options.boundary ?? "test-boundary-name";
  const fileName = options.fileName ?? "resume.docx";
  const contentType = options.contentType ?? DOCX_CONTENT_TYPE;
  const content = options.content ?? TEST_DOCX;
  const contentBuffer = typeof content === "string" ? Buffer.from(content) : content;
  const nameFirst = options.nameFirst ?? true;

  const fileSegment = Buffer.concat([
    Buffer.from(
      [
        `--${boundary}`,
        `Content-Disposition: form-data; name="resume"; filename="${fileName}"`,
        `Content-Type: ${contentType}`,
        "",
        "",
      ].join("\r\n"),
    ),
    contentBuffer,
    Buffer.from("\r\n"),
  ]);

  const nameSegment =
    options.name === undefined
      ? Buffer.alloc(0)
      : Buffer.from(
          [
            `--${boundary}`,
            `Content-Disposition: form-data; name="name"`,
            "",
            `${options.name}\r\n`,
          ].join("\r\n"),
        );

  const tail = Buffer.from(`--${boundary}--\r\n`);

  const payload =
    options.name === undefined
      ? Buffer.concat([fileSegment, tail])
      : nameFirst
        ? Buffer.concat([nameSegment, fileSegment, tail])
        : Buffer.concat([fileSegment, nameSegment, tail]);

  return { boundary, payload };
}

async function uploadResumeWithName(
  app: ReturnType<typeof buildApp>,
  overrides: Parameters<typeof multipartResumeBodyWithName>[0] = {},
) {
  const { boundary, payload } = multipartResumeBodyWithName(overrides);
  return app.inject({
    method: "POST",
    url: "/onboarding/resume",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload,
  });
}

describe("POST /onboarding/resume -- the optional `name` field (epic 2876bb5 decision 2, revised)", () => {
  it("falls back to the literal 'Resume 1' when `name` is omitted entirely, regardless of the filename", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResumeWithName(app, { fileName: "Frontend_Resume_v3.docx" });

    expect(response.statusCode).toBe(200);
    const row = await pool.query<{ name: string }>("SELECT name FROM resumes");
    expect(row.rows).toHaveLength(1);
    // Deliberately NOT anything derived from "Frontend_Resume_v3.docx" --
    // proves there is no filename inference left anywhere on this path.
    expect(row.rows[0].name).toBe("Resume 1");
  });

  it("uses an explicitly-sent name, trimmed, when it arrives BEFORE the file part", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResumeWithName(app, {
      fileName: "resume.docx",
      name: "  My Custom Resume  ",
      nameFirst: true,
    });

    expect(response.statusCode).toBe(200);
    const row = await pool.query<{ name: string }>("SELECT name FROM resumes");
    expect(row.rows[0].name).toBe("My Custom Resume");
  });

  // KNOWN LIMITATION, flagged on opus review rather than fixed, because
  // the gap is in the TEST, not the production code: app.inject() hands
  // Fastify's multipart parser the entire payload Buffer in one piece,
  // so there is no inter-chunk delay for this test to ever exercise. The
  // real bug request.parts() fixes (see registerResumeRoutes' own doc
  // comment above for the corrected mechanism) is a RACE -- `name`
  // arriving in a later TCP chunk than the one closing the file part,
  // which makes request.file() + `.fields.name` read back `null` on a
  // real network: measured null at 50ms and 250ms inter-chunk delays, but
  // NOT at 0ms, where the payload coalesces into one chunk. Since this test's
  // "bytes" arrive pre-assembled, it would ALSO pass against the OLD
  // request.file()-based implementation -- it demonstrates the feature
  // works for a single-chunk request, which is still worth having, but
  // it is not a regression guard for the actual race this ticket fixed.
  it("also honors an explicitly-sent name when it arrives AFTER the file part, for a single-chunk request", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResumeWithName(app, {
      fileName: "resume.docx",
      name: "Sent After The File",
      nameFirst: false,
    });

    expect(response.statusCode).toBe(200);
    const row = await pool.query<{ name: string }>("SELECT name FROM resumes");
    expect(row.rows[0].name).toBe("Sent After The File");
  });

  it("400s an explicitly-sent, whitespace-only name instead of silently falling back to the derived default", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResumeWithName(app, {
      fileName: "resume.docx",
      name: "   ",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "invalid_name",
      message: "name must not be empty.",
    });
    // Nothing was stored -- a bad explicit name rejects the whole upload,
    // it does not fall back and store something else instead.
    expect((await pool.query("SELECT id FROM resumes")).rows).toHaveLength(0);
  });

  it("400s an explicit name containing a control character", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResumeWithName(app, {
      fileName: "resume.docx",
      name: "resume\u0007name",
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_name");
    expect((await pool.query("SELECT id FROM resumes")).rows).toHaveLength(0);
  });

  it("400s an explicit name longer than MAX_RESUME_NAME_LENGTH", async () => {
    const app = buildApp({ logger: false });

    const response = await uploadResumeWithName(app, {
      fileName: "resume.docx",
      name: "a".repeat(201),
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_name");
    expect((await pool.query("SELECT id FROM resumes")).rows).toHaveLength(0);
  });
});

// --------------------------------------------------------------------------
// A deliberate behavior change flagged on opus review (ticket 63b9edb):
// switching from request.file() to request.parts() (see
// registerResumeRoutes' own doc comment for the corrected mechanism/why)
// means a request carrying TWO file parts is now actually noticed.
// request.file() only ever looks at the first file part it finds and
// never reads any further, so on `main` a second file part is silently
// ignored -- the request succeeds and stores the first file. Iterating
// request.parts() walks every part, so it genuinely observes
// @fastify/multipart's own plugin-level `files: 1` limit (app.ts) and
// the request 413s instead. Stricter and arguably more correct (a client
// sending two files under one "resume" upload is almost certainly a bug
// on its end), but worth its own explicit regression test rather than
// being an unflagged side effect of the request.parts() switch.
// --------------------------------------------------------------------------
describe("POST /onboarding/resume -- two file parts (behavior change, ticket 63b9edb)", () => {
  it("413s a request carrying two file parts and stores nothing, instead of silently keeping only the first (main's request.file() behavior)", async () => {
    const app = buildApp({ logger: false });
    const boundary = "test-boundary-two-files";

    const filePart = (fileName: string, content: string) =>
      [
        `--${boundary}`,
        `Content-Disposition: form-data; name="resume"; filename="${fileName}"`,
        `Content-Type: ${DOCX_CONTENT_TYPE}`,
        "",
        content,
      ].join("\r\n");

    const payload = Buffer.from(
      [
        filePart("first.docx", "first file bytes"),
        filePart("second.docx", "second file bytes"),
        `--${boundary}--`,
        "",
      ].join("\r\n"),
    );

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });

    expect(response.statusCode).toBe(413);
    expect((response.json() as { code?: string }).code).toBe("FST_FILES_LIMIT");
    expect((await pool.query("SELECT id FROM resumes")).rows).toHaveLength(0);
  });
});

// --------------------------------------------------------------------------
// THE .docx-ONLY UPLOAD POLICY, ENFORCED ON THE SERVER (ticket 87295d9;
// decided by Nicole on ticket ccec216, 2026-12-16).
//
// Everything below drives the REAL ROUTE with a real multipart body, never
// src/resumes/upload-format.ts in isolation and certainly never the file
// picker's `accept` attribute: that attribute is a hint a user bypasses by
// dragging a file in or renaming one, and this ticket exists precisely
// because the SERVER accepted anything -- a text/plain part was stored as a
// resume with a 200, any field name became the resume file, and a zero-byte
// file was stored with file_size 0.
//
// Each case asserts THREE things, because the ticket's failure modes are
// different for each: the status code, a message that actually says what
// happened (a silent 400 is the failure mode this project keeps filing
// tickets about, and this is the PRE-AUTH surface -- a brand-new visitor's
// first interaction), and that NOTHING was stored.
// --------------------------------------------------------------------------

/** One part of a hand-built multipart body: a file part, or a plain field. */
type PolicyPart =
  | {
      kind: "file";
      fieldName: string;
      fileName: string;
      /** Omitted entirely emits NO Content-Type header for the part --
       * busboy then defaults the part's mimetype to `text/plain`, which is
       * what a client that sends no per-part type actually produces. */
      contentType?: string;
      content: Buffer;
    }
  | { kind: "field"; fieldName: string; value: string; contentType?: string };

const POLICY_BOUNDARY = "test-boundary-docx-policy";

function policyBody(parts: PolicyPart[]): Buffer {
  const segments = parts.map((part) => {
    if (part.kind === "file") {
      const headers = [
        `--${POLICY_BOUNDARY}`,
        `Content-Disposition: form-data; name="${part.fieldName}"; filename="${part.fileName}"`,
      ];
      if (part.contentType !== undefined) headers.push(`Content-Type: ${part.contentType}`);
      return Buffer.concat([
        Buffer.from([...headers, "", ""].join("\r\n")),
        part.content,
        Buffer.from("\r\n"),
      ]);
    }
    const headers = [
      `--${POLICY_BOUNDARY}`,
      `Content-Disposition: form-data; name="${part.fieldName}"`,
    ];
    // A field part with an explicit JSON content type is how a client
    // reaches @fastify/multipart's own JSON parsing -- and so how a
    // NON-STRING `name` value gets here at all (see that case below).
    if (part.contentType !== undefined) headers.push(`Content-Type: ${part.contentType}`);
    return Buffer.from([...headers, "", `${part.value}\r\n`].join("\r\n"));
  });

  return Buffer.concat([...segments, Buffer.from(`--${POLICY_BOUNDARY}--\r\n`)]);
}

function postPolicyUpload(app: ReturnType<typeof buildApp>, parts: PolicyPart[]) {
  return app.inject({
    method: "POST",
    url: "/onboarding/resume",
    headers: { "content-type": `multipart/form-data; boundary=${POLICY_BOUNDARY}` },
    payload: policyBody(parts),
  });
}

/** A `resume` file part, .docx by default, overridable per hostile case.
 * Pass `contentType: undefined` explicitly to omit the header entirely. */
function resumePart(
  overrides: Partial<Omit<Extract<PolicyPart, { kind: "file" }>, "kind">> = {},
): PolicyPart {
  return {
    kind: "file" as const,
    fieldName: "resume",
    fileName: "resume.docx",
    contentType: DOCX_CONTENT_TYPE,
    content: TEST_DOCX,
    ...overrides,
  };
}

/**
 * A REAL PDF, not an ASCII stand-in: the magic header plus a trailer, which
 * is what src/resumes/analysis.ts's looksLikePdf recognizes. Invented
 * content, like every fixture in this file.
 */
const REAL_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");

async function storedResumeCount(): Promise<number> {
  const rows = await pool.query("SELECT id FROM resumes");
  return rows.rows.length;
}

describe("POST /onboarding/resume -- .docx only, enforced server-side (ticket 87295d9)", () => {
  it("refuses a real PDF, naming the format it wants and why, and stores nothing", async () => {
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ fileName: "resume.pdf", contentType: "application/pdf", content: REAL_PDF }),
    ]);

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("unsupported_format");
    // The refusal has to carry the benefit, not just the restriction --
    // Nicole's condition on this change (ccec216).
    expect(body.message).toBe(UNSUPPORTED_RESUME_FORMAT_MESSAGE);
    expect(body.message).toMatch(/\.docx/);
    expect(body.message).toMatch(/without you reformatting it/);
    expect(await storedResumeCount()).toBe(0);
  });

  it("refuses a PDF RENAMED to .docx and sent with a .docx content type -- the bytes decide, not the label", async () => {
    // The case the whole ticket turns on: `accept=".docx"` on the input and
    // an allowlist on the DECLARED content type are both client-controlled.
    // Only the magic bytes are not.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ fileName: "resume.docx", contentType: DOCX_CONTENT_TYPE, content: REAL_PDF }),
    ]);

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("not_a_docx");
    expect(body.message).toMatch(/resume\.docx/);
    expect(body.message).toMatch(/isn't a Word \(\.docx\) document/);
    expect(await storedResumeCount()).toBe(0);
  });

  it("refuses a zero-byte .docx, and says it is EMPTY rather than blaming the format", async () => {
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ fileName: "empty.docx", content: Buffer.alloc(0) }),
    ]);

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("empty_file");
    expect(body.message).toMatch(/empty\.docx is empty/);
    // Not "that isn't a Word document", which would be true-but-misleading
    // about a file Word itself may well have written -- see
    // checkResumeUploadFormat's ordering comment.
    expect(body.error).not.toBe("not_a_docx");
    expect(await storedResumeCount()).toBe(0);
  });

  it("refuses a valid zip that is NOT a .docx -- an xlsx-shaped package with xl/workbook.xml", async () => {
    // b16765a's reviewer probed the extractor with exactly this class; the
    // door has to refuse it too. It passes "is it a zip" and unzips
    // cleanly, so only the word/document.xml check catches it.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ fileName: "budget.docx", content: buildXlsxShapedZip() }),
    ]);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("not_a_docx");
    expect(await storedResumeCount()).toBe(0);
  });

  it("refuses text/plain -- the exact repro the 63b9edb reviewer filed this ticket with (it used to 200)", async () => {
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({
        fileName: "Not_A_Resume.txt",
        contentType: "text/plain",
        content: Buffer.from("I am not a resume."),
      }),
    ]);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("unsupported_format");
    expect(await storedResumeCount()).toBe(0);
  });

  it("refuses legacy .doc (application/msword), which the picker used to offer and the app never scored", async () => {
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({
        fileName: "resume.doc",
        contentType: "application/msword",
        content: Buffer.from("\xd0\xcf\x11\xe0 legacy compound file", "latin1"),
      }),
    ]);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("unsupported_format");
    expect(await storedResumeCount()).toBe(0);
  });

  it("refuses a .docx arriving under a field name other than `resume`, instead of storing it as the resume", async () => {
    // Pre-existing finding 2: ANY part carrying a filename became the
    // resume -- including a part called `name`. The file is still read off
    // the wire (the stream must drain) and then discarded.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ fieldName: "name", fileName: "sneaky.docx" }),
    ]);

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("missing_file");
    expect(body.message).toMatch(/`resume`/);
    expect(await storedResumeCount()).toBe(0);
  });

  it("413s a foreign file part sent ALONGSIDE a real resume part, rather than storing either", async () => {
    // The obvious follow-up to the case above: smuggling a second file in
    // under another field name. @fastify/multipart's plugin-level
    // `files: 1` (app.ts) trips first -- before this route's own field-name
    // check ever runs -- so such a request answers 413 FST_FILES_LIMIT and
    // stores nothing. Pinned because it is the plugin, not this ticket's
    // code, that produces it: a future change to that limit would silently
    // hand the decision back to the loop.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ fieldName: "attachment", fileName: "decoy.docx" }),
      resumePart(),
    ]);

    expect(response.statusCode).toBe(413);
    expect((response.json() as { code?: string }).code).toBe("FST_FILES_LIMIT");
    expect(await storedResumeCount()).toBe(0);
  });

  it("400s a non-string `name` field instead of silently ignoring it and storing the default name", async () => {
    // Pre-existing finding noted on this ticket: a `name` part sent as
    // application/json with a non-string value was dropped and the resume
    // stored as "Resume 1", contradicting the route's own contract.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart(),
      { kind: "field", fieldName: "name", value: "42", contentType: "application/json" },
    ]);

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("invalid_name");
    expect(body.message).toBe("name must be a string.");
    expect(await storedResumeCount()).toBe(0);
  });

  it("still accepts a JSON-typed `name` field whose value IS a string (the working case stays working)", async () => {
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart(),
      {
        kind: "field",
        fieldName: "name",
        value: '"Tailored for Acme"',
        contentType: "application/json",
      },
    ]);

    expect(response.statusCode).toBe(200);
    const rows = await pool.query<{ name: string }>("SELECT name FROM resumes");
    expect(rows.rows.map((row) => row.name)).toEqual(["Tailored for Acme"]);
  });

  it("accepts a legitimate .docx, with the content type's casing and parameters as a browser may send them", async () => {
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ contentType: `${DOCX_CONTENT_TYPE.toUpperCase()}; charset=binary` }),
    ]);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "received" });
    expect(await storedResumeCount()).toBe(1);
  });

  it("says 'That file is empty' -- not 'undefined is empty' -- for a nameless octet-stream part", async () => {
    // Fable review of 87295d9, finding 3 (cosmetic, non-browser only).
    // busboy classifies a part as a FILE when it has a filename OR when it
    // declares application/octet-stream, so this nameless field arrives as
    // a file part with `filename === undefined` -- which the message used
    // to interpolate verbatim.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      { kind: "field", fieldName: "resume", value: "", contentType: "application/octet-stream" },
    ]);

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("empty_file");
    expect(body.message).toMatch(/^That file is empty \(0 bytes\)/);
    expect(body.message).not.toMatch(/undefined/);
    expect(await storedResumeCount()).toBe(0);
  });

  it("refuses a NON-empty nameless octet-stream part rather than storing a row with no file name", async () => {
    // The other half of the same busboy quirk: there is no filename to put
    // in a NOT NULL column, and no client of this app sends a resume this
    // way, so it answers the same "no resume file was provided" that `main`
    // answered for it before this ticket -- never a 500 from the insert.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      {
        kind: "field",
        fieldName: "resume",
        value: "not a resume, and nameless",
        contentType: "application/octet-stream",
      },
    ]);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("missing_file");
    expect(await storedResumeCount()).toBe(0);
  });

  it("drains the whole multipart body on a refusal -- the `name` field after the rejected file is still read", async () => {
    // The drain property the 7d905d5 review verified and this ticket must
    // not break: an abandoned stream on an UNAUTHENTICATED endpoint is an
    // availability problem. Proven here by sending a field AFTER the file
    // part and observing the route answer the FILE's rejection (not a
    // parse error or a hang), which it can only do after walking past that
    // trailing field. test/resume-upload.test.ts additionally asserts the
    // socket-level version of this on the sibling route.
    const app = buildApp({ logger: false });

    const response = await postPolicyUpload(app, [
      resumePart({ fileName: "resume.pdf", contentType: "application/pdf", content: REAL_PDF }),
      { kind: "field", fieldName: "name", value: "Trailing field" },
    ]);

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("unsupported_format");
    expect(await storedResumeCount()).toBe(0);
  });
});

// --------------------------------------------------------------------------
// ...AND THE ACCEPTED .docx IS STILL FULLY USABLE (ticket 87295d9 acceptance
// criterion: do not regress b16765a, which is what makes this policy
// coherent at all -- before it merged, requiring .docx would have required a
// format the app could neither title nor score).
//
// This drives the whole path the policy now funnels every user through:
// upload over real multipart -> stored bytes read back out of Postgres ->
// resume ANALYSIS (suggested titles) and match SCORING (a score) over those
// exact bytes. Both Anthropic calls go through a hand-written fake, same as
// every other test in this repo (test/setup/no-live-anthropic.ts makes a
// real one impossible).
//
// The part this proves that no unit test can: a .docx is BINARY, so it is
// the first fixture in this file whose bytes can be corrupted by the
// multipart parser or the bytea round trip without the stored row looking
// wrong. The extractor reads it back only if every byte survived.
// --------------------------------------------------------------------------
describe("an accepted .docx still gets suggested titles and a match score (ticket 87295d9 / b16765a)", () => {
  const ANALYSIS_REPLY = {
    readable: true,
    suggested_titles: ["Backend Engineer", "Platform Engineer"],
    federal_titles: [],
    summary: "A backend engineer with distributed-systems experience.",
  };

  const SCORING_REPLY = {
    components: {
      skillsMatch: 82,
      experienceDepth: 82,
      domainFit: 82,
      keywordCoverage: 82,
    },
    rationale: "Strong backend overlap.",
    levelFit: "well_matched",
    levelFitNote: "The posting's leveling matches the resume.",
    strengths: ["Node.js"],
    gaps: ["Kubernetes"],
  };

  /** Answers every call with `payload` as a single JSON text block. */
  function replyingClient(payload: unknown): AnthropicMessagesClient {
    return {
      beta: {
        messages: {
          async create() {
            return {
              id: "msg_test",
              type: "message",
              role: "assistant",
              model: "claude-test",
              content: [{ type: "text", text: JSON.stringify(payload), citations: null }],
              stop_reason: "end_turn",
              stop_sequence: null,
              stop_details: null,
              usage: { input_tokens: 1, output_tokens: 1 },
              // biome-ignore lint/suspicious/noExplicitAny: a hand-built stand-in for one SDK reply shape, same cast the sibling suites use.
            } as any;
          },
        },
      },
    };
  }

  /**
   * Uploads `file`, then asserts the row stored the CANONICAL .docx content
   * type and that analysis -- which dispatches on exactly that stored type
   * -- reports "analyzed" rather than "skipped".
   */
  async function expectStoredCanonicallyAndAnalysed(
    app: ReturnType<typeof buildApp>,
    file: PolicyPart,
  ) {
    const upload = await postPolicyUpload(app, [file]);
    expect(upload.statusCode).toBe(200);

    const rows = await pool.query<{ file_bytes: Buffer; content_type: string }>(
      "SELECT file_bytes, content_type FROM resumes",
    );
    expect(rows.rows).toHaveLength(1);
    // THE FIX: whatever was declared, the row carries the type the bytes
    // actually are.
    expect(rows.rows[0].content_type).toBe(DOCX_CONTENT_TYPE);

    const analysis = await createClaudeResumeAnalyzer(replyingClient(ANALYSIS_REPLY)).analyze({
      fileBytes: rows.rows[0].file_bytes,
      contentType: rows.rows[0].content_type,
    });
    // Not merely "not an error": "skipped" is what a wrongly-stored
    // content type produces, and it is a 200 for the user and no titles
    // ever -- the accepted-but-never-analysed outcome this whole policy
    // exists to remove.
    expect(analysis.status).toBe("analyzed");
    return analysis;
  }

  it("accepts a genuine .docx declared application/octet-stream, stores the CANONICAL type, and still analyses it", async () => {
    // Fable review of 87295d9, finding 2. This exact request used to be
    // refused 400 "Only Word (.docx) resumes are accepted" -- about a real
    // .docx -- because the door required the DECLARED type to be the .docx
    // one. `curl -F` sends octet-stream, as do some
    // Windows-without-Office/Firefox paths and any extension-less file.
    // The bytes had already proven what the file was; the label had not.
    const app = buildApp({ logger: false });

    const analysis = await expectStoredCanonicallyAndAnalysed(
      app,
      resumePart({ fileName: "jordan-avery.docx", contentType: "application/octet-stream" }),
    );
    expect(analysis).toEqual({
      status: "analyzed",
      analysis: {
        suggestedTitles: ANALYSIS_REPLY.suggested_titles,
        summary: ANALYSIS_REPLY.summary,
      },
    });
  });

  it("accepts a genuine .docx sent with NO part Content-Type at all (busboy defaults it to text/plain)", async () => {
    // The second half of finding 2: a part carrying no Content-Type header
    // is handed to this route as `text/plain`, which the old rule refused
    // with the same unactionable message. Note the fixture omits the header
    // entirely rather than sending "text/plain" -- the point is what a
    // client that sends nothing produces, not what the default string is.
    const app = buildApp({ logger: false });

    await expectStoredCanonicallyAndAnalysed(
      app,
      resumePart({ fileName: "jordan-avery.docx", contentType: undefined }),
    );
  });

  it("round-trips the uploaded bytes and produces BOTH titles and a score from them", async () => {
    const app = buildApp({ logger: false });

    const upload = await postPolicyUpload(app, [resumePart({ fileName: "jordan-avery.docx" })]);
    expect(upload.statusCode).toBe(200);

    const rows = await pool.query<{ file_bytes: Buffer; content_type: string }>(
      "SELECT file_bytes, content_type FROM resumes",
    );
    expect(rows.rows).toHaveLength(1);
    const storedBytes = rows.rows[0].file_bytes;
    expect(storedBytes.equals(TEST_DOCX)).toBe(true);

    // 1. Suggested titles, the way the OAuth callback's scheduler gets
    //    them: analyze() over the STORED bytes and the STORED content type.
    const analysis = await createClaudeResumeAnalyzer(replyingClient(ANALYSIS_REPLY)).analyze({
      fileBytes: storedBytes,
      contentType: rows.rows[0].content_type,
    });
    expect(analysis).toEqual({
      status: "analyzed",
      analysis: {
        suggestedTitles: ANALYSIS_REPLY.suggested_titles,
        summary: ANALYSIS_REPLY.summary,
      },
    });

    // 2. A match score, which dispatches on the BYTES alone (scoring.ts
    //    deliberately does not consult isSupportedResumeContentType).
    const scored = await createClaudeScoreJob(
      replyingClient(SCORING_REPLY),
      storedBytes,
    )({
      // ScorableJob is a narrow Pick of NormalizedJob -- no externalId,
      // dataSource, jobUrl or postedAt. This literal carried all four,
      // copied from a NormalizedJob fixture; the scorer never read one of
      // them.
      title: "Backend Engineer",
      description: "Build and operate backend services.",
      company: "Acme",
    });
    // Four equal components derive to that component (deriveMatchScore's
    // weights sum to 100), so the total this fixture produces is 82.
    expect(scored.matchScore).toBe(SCORING_REPLY.components.skillsMatch);
    expect(scored.components).toEqual(SCORING_REPLY.components);
  });
});
