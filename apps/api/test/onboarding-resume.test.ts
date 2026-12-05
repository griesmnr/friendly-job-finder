import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createSession,
  createUser,
  findPendingResumeByCorrelationTokenHash,
  linkResumeToUser,
} from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import {
  type ResumeAnalysisOutcome,
  type ResumeAnalyzer,
  createClaudeResumeAnalyzer,
} from "../src/resumes/analysis.js";
import { RESUME_TOKEN_COOKIE_NAME } from "../src/resumes/config.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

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
// Resume analysis at upload time (ticket c025609). The Anthropic API is
// never called: each test injects either a fake AnthropicMessagesClient
// (wrapped in the real createClaudeResumeAnalyzer, so the real request
// building and reply parsing run) or a fake ResumeAnalyzer. Analysis runs
// in the background after the upload responds; `await app.close()` is the
// deterministic "background work finished" point (see registerResumeRoutes'
// onClose hook).
// --------------------------------------------------------------------------

const REAL_PDF_HEADER = "%PDF-1.7\nresume bytes for analysis tests\n%%EOF";

const ANALYSIS_REPLY = {
  readable: true,
  suggested_titles: ["Software Engineer", "Backend Engineer"],
  summary: "Backend-heavy engineer: APIs, Postgres, queues and deploy tooling.",
};

/** Fake client answering with `reply` (or rejecting with it); records each request. */
function fakeAnthropicClient(reply: unknown | Error) {
  let calls = 0;
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create() {
          calls += 1;
          if (reply instanceof Error) throw reply;
          return {
            id: "msg_test",
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: JSON.stringify(reply), citations: null }],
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

async function analysisColumns() {
  const result = await pool.query<{
    suggested_titles: unknown;
    parsed_summary: string | null;
  }>("SELECT suggested_titles, parsed_summary FROM resumes");
  return result.rows;
}

describe("resume analysis at upload time", () => {
  it("makes exactly one Anthropic call per upload and stores the suggested titles and summary on the row", async () => {
    const fake = fakeAnthropicClient(ANALYSIS_REPLY);
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const response = await uploadResume(app, { content: REAL_PDF_HEADER });
    expect(response.statusCode).toBe(200);
    await app.close();

    expect(fake.callCount()).toBe(1);
    expect(await analysisColumns()).toEqual([
      {
        suggested_titles: ANALYSIS_REPLY.suggested_titles,
        parsed_summary: ANALYSIS_REPLY.summary,
      },
    ]);
  });

  it("on an API failure: the upload still succeeds, the cookie is still set, and both columns stay null", async () => {
    const fake = fakeAnthropicClient(new Error("simulated API outage"));
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const response = await uploadResume(app, { content: REAL_PDF_HEADER });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "received" });
    expect(cookieValue(response.headers, RESUME_TOKEN_COOKIE_NAME)).toBeTruthy();
    await app.close();

    expect(fake.callCount()).toBe(1);
    expect(await analysisColumns()).toEqual([{ suggested_titles: null, parsed_summary: null }]);
  });

  it("a failed analysis does not affect the dashboard gate: once linked, the user still gets past requireResume", async () => {
    const fake = fakeAnthropicClient(new Error("simulated API outage"));
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const upload = await uploadResume(app, { content: REAL_PDF_HEADER });
    const resumeToken = cookieValue(upload.headers, RESUME_TOKEN_COOKIE_NAME) as string;
    const user = await createUser("gate@example.com");
    expect(await linkResumeToUser(hashToken(resumeToken), user.id)).toBe(true);

    const sessionToken = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const dashboard = await app.inject({
      method: "GET",
      url: "/applications",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    await app.close();

    expect(dashboard.statusCode).toBe(200);
    expect(await analysisColumns()).toEqual([{ suggested_titles: null, parsed_summary: null }]);
  });

  it("responds to the upload without waiting for analysis to finish", async () => {
    let release: (outcome: ResumeAnalysisOutcome) => void = () => {};
    let started = false;
    const slowAnalyzer: ResumeAnalyzer = {
      analyze() {
        started = true;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    };
    const app = buildApp({ logger: false, resumeAnalyzer: slowAnalyzer });

    const response = await uploadResume(app, { content: REAL_PDF_HEADER });

    // Answered while analysis is still pending.
    expect(response.statusCode).toBe(200);
    expect(started).toBe(true);
    expect(await analysisColumns()).toEqual([{ suggested_titles: null, parsed_summary: null }]);

    release({
      status: "analyzed",
      analysis: { suggestedTitles: ["Data Engineer"], summary: "Pipelines." },
    });
    await app.close();

    expect(await analysisColumns()).toEqual([
      { suggested_titles: ["Data Engineer"], parsed_summary: "Pipelines." },
    ]);
  });

  it("makes no API call for a non-PDF upload, and leaves both columns null", async () => {
    const fake = fakeAnthropicClient(ANALYSIS_REPLY);
    const app = buildApp({
      logger: false,
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    const response = await uploadResume(app, {
      fileName: "resume.docx",
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      content: "PK\u0003\u0004 zip bytes",
    });
    expect(response.statusCode).toBe(200);
    await app.close();

    expect(fake.callCount()).toBe(0);
    expect(await analysisColumns()).toEqual([{ suggested_titles: null, parsed_summary: null }]);
  });

  it("makes no API call by default: buildApp() without a resumeAnalyzer never analyzes", async () => {
    const app = buildApp({ logger: false });
    const response = await uploadResume(app, { content: REAL_PDF_HEADER });
    expect(response.statusCode).toBe(200);
    await app.close();

    expect(await analysisColumns()).toEqual([{ suggested_titles: null, parsed_summary: null }]);
  });

  it("never logs the resume's content, the suggested titles or the summary", async () => {
    const lines: string[] = [];
    const fake = fakeAnthropicClient(ANALYSIS_REPLY);
    const app = buildApp({
      logDestination: { write: (line) => lines.push(line) },
      resumeAnalyzer: createClaudeResumeAnalyzer(fake.client),
    });

    await uploadResume(app, { content: REAL_PDF_HEADER });
    await app.close();

    const logged = lines.join("\n");
    expect(logged).toContain("resume analysis stored");
    expect(logged).not.toContain("Backend Engineer");
    expect(logged).not.toContain(ANALYSIS_REPLY.summary);
    expect(logged).not.toContain("resume bytes for analysis tests");
    expect(logged).not.toContain(Buffer.from(REAL_PDF_HEADER).toString("base64"));
  });
});
