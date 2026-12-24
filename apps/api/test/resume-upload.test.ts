import net from "node:net";
import { UNSUPPORTED_RESUME_FORMAT_MESSAGE } from "@friendly-job-finder/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  saveResumeAnalysis,
  setSelectedResumesForScoring,
} from "../src/db/queries.js";
import type {
  ResumeAnalysisInput,
  ResumeAnalysisOutcome,
  ResumeAnalyzer,
} from "../src/resumes/analysis.js";
import { MAX_RESUME_SIZE_BYTES, MAX_SELECTED_RESUMES_FOR_SCORING } from "../src/resumes/config.js";
import { DOCX_CONTENT_TYPE } from "../src/resumes/docx-text.js";
import { MAX_RESUME_NAME_LENGTH } from "../src/resumes/name.js";
import { buildTestDocx, buildXlsxShapedZip } from "./helpers/docx-fixture.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

/**
 * The default upload fixture for every test in this file that goes through
 * the real route: a genuine, minimal .docx built in memory from invented
 * string literals (test/helpers/docx-fixture.ts -- no committed binary).
 *
 * It used to be the ASCII string "%PDF-1.4 fake resume bytes...". Ticket
 * 87295d9 made .docx the only accepted upload format, enforced server-side
 * on BOTH upload routes, so a PDF (or an ASCII stand-in for one) is now
 * refused with a 400 -- every test below would otherwise be asserting
 * against the refusal path instead of the behavior it is about.
 */
const TEST_DOCX = buildTestDocx([
  "Jordan Avery",
  "Backend Engineer with six years of distributed-systems experience.",
]);

/**
 * A real .docx of at least `targetBytes`, padded by repeating invented
 * resume lines until the ZIP itself is big enough. Used by the real-socket
 * drain tests, which need a body large enough to span two TCP chunks AND
 * (since ticket 87295d9) a file the server will actually accept -- 64KB of
 * filler bytes is no longer a valid upload.
 */
function paddedTestDocx(targetBytes: number): Buffer {
  const paragraphs = ["Jordan Avery", "Backend Engineer"];
  let docx = buildTestDocx(paragraphs);
  while (docx.length < targetBytes) {
    // Distinct lines, so zip compression can't collapse the padding to
    // nothing and leave the body too small to split.
    for (let i = 0; i < 200; i += 1) {
      paragraphs.push(`Delivered project ${paragraphs.length}-${i} for an invented employer.`);
    }
    docx = buildTestDocx(paragraphs);
  }
  return docx;
}

// --------------------------------------------------------------------------
// POST /resumes -- the AUTHENTICATED resume upload (ticket 0c56e1f, epic
// 2876bb5). Runs against a REAL Postgres, migrated with apps/api's
// migrate:up -- same requirements as test/db.test.ts's header.
//
// Deliberately a new file rather than more cases in
// test/resume-management.test.ts (child A's list/rename/select routes) or
// test/onboarding-resume.test.ts (the pre-auth upload): this route is the
// one place those two meet -- multipart upload machinery plus session
// ownership -- and both existing files are already large and contended by
// other tickets.
//
// What the ticket's acceptance criteria demand be tested, and where:
//  1. A signed-in user's upload lands under THEIR user_id, unselected --
//     "the happy path" below.
//  2. Ownership proven with a REAL SECOND USER and session, not by
//     inspection -- "ownership" below. Tickets 3d76870 and 8749d39 are
//     both shipped-and-fixed bugs in this exact area.
//  3. A required name: empty, whitespace-only, omitted, malformed.
//  4. Oversize still 413s at the same 10MB as the pre-auth route.
//  5. The multipart stream is fully drained on every rejection path --
//     asserted over a REAL SOCKET, by timing the response against the
//     body's own chunks, because app.inject() hands the parser one
//     pre-assembled buffer and so cannot tell a draining implementation
//     from an abandoning one (the same limitation
//     test/onboarding-resume.test.ts flags on its own `name`-after-file
//     case).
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
      `resume-upload.test.ts needs a real, migrated Postgres (resumes table). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "resumes", "sessions"]);
});

afterAll(async () => {
  await closePool();
});

/** A session for a user, bypassing Google sign-in entirely -- same helper
 * (and same reasoning) as test/resume-management.test.ts's own. */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

/** A resume already linked to `userId`, through the real pre-auth
 * upload-then-link path -- used to set up "this user already has N
 * resumes" scenarios without going through the route under test. */
async function createLinkedResume(userId: string, name: string): Promise<string> {
  const correlationTokenHash = `resume-upload-test-${generateToken()}`;
  const created = await createAnonymousResumeUpload({
    correlationTokenHash,
    fileName: "existing.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("existing resume bytes"),
    name,
  });
  await linkResumeToUser(correlationTokenHash, userId);
  return created.id;
}

interface MultipartPart {
  /** A file part when `filename` is set, a plain field part otherwise. */
  fieldName: string;
  filename?: string;
  contentType?: string;
  content: string | Buffer;
}

const DEFAULT_BOUNDARY = "resume-upload-test-boundary";

/** Builds a real multipart/form-data body out of parts, in the order
 * given -- part ORDER matters for the drain tests below, which depend on
 * an invalid `name` arriving before the file part. */
function multipartBody(parts: MultipartPart[], boundary = DEFAULT_BOUNDARY): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      part.filename === undefined
        ? `Content-Disposition: form-data; name="${part.fieldName}"`
        : `Content-Disposition: form-data; name="${part.fieldName}"; filename="${part.filename}"`;
    const header = [`--${boundary}`, disposition];
    if (part.contentType !== undefined) header.push(`Content-Type: ${part.contentType}`);
    header.push("", "");
    chunks.push(Buffer.from(header.join("\r\n")));
    chunks.push(typeof part.content === "string" ? Buffer.from(part.content) : part.content);
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

/** The ordinary request this route is built for: one `resume` file part
 * plus a `name` field. */
function resumeUploadBody(
  options: {
    name?: string;
    fileName?: string;
    contentType?: string;
    content?: string | Buffer;
  } = {},
): Buffer {
  const parts: MultipartPart[] = [
    {
      fieldName: "resume",
      filename: options.fileName ?? "resume.docx",
      contentType: options.contentType ?? DOCX_CONTENT_TYPE,
      content: options.content ?? TEST_DOCX,
    },
  ];
  if (options.name !== undefined) {
    parts.push({ fieldName: "name", content: options.name });
  }
  return multipartBody(parts);
}

async function postResume(
  app: ReturnType<typeof buildApp>,
  options: {
    sessionToken?: string;
    body?: Buffer;
    contentType?: string;
  } = {},
) {
  const headers: Record<string, string> = {
    "content-type": options.contentType ?? `multipart/form-data; boundary=${DEFAULT_BOUNDARY}`,
  };
  if (options.sessionToken !== undefined) {
    headers.cookie = `${SESSION_COOKIE_NAME}=${options.sessionToken}`;
  }
  return app.inject({
    method: "POST",
    url: "/resumes",
    headers,
    payload: options.body ?? resumeUploadBody({ name: "Resume 2" }),
  });
}

/** Every resume row in the table, with its owner -- the ownership tests
 * read this directly rather than trusting the route's own response. */
async function allResumeRows(): Promise<
  Array<{ id: string; user_id: string | null; name: string; selected_for_scoring: boolean }>
> {
  const result = await pool.query<{
    id: string;
    user_id: string | null;
    name: string;
    selected_for_scoring: boolean;
  }>("SELECT id, user_id, name, selected_for_scoring FROM resumes ORDER BY created_at, id");
  return result.rows;
}

describe("POST /resumes -- the happy path", () => {
  it("stores the upload under the SIGNED-IN user, unselected, and returns it in the GET /resumes shape", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("owner@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "Resume 2", fileName: "tailored.docx" }),
    });

    expect(response.statusCode).toBe(200);
    const created = response.json() as Record<string, unknown>;
    // Exactly ResumeSummaryResponse's field set -- no file bytes, no
    // user_id, nothing extra (packages/shared's own doc comment on that
    // type is explicit that the field set is the contract).
    expect(Object.keys(created).sort()).toEqual([
      "contentType",
      "createdAt",
      "fileName",
      "fileSize",
      // Ticket b16765a: formatSupported joined the field set.
      "formatSupported",
      "id",
      "name",
      "selectedForScoring",
    ]);
    expect(created.name).toBe("Resume 2");
    expect(created.fileName).toBe("tailored.docx");
    expect(created.contentType).toBe(DOCX_CONTENT_TYPE);
    expect(created.selectedForScoring).toBe(false);
    expect(created.formatSupported).toBe(true);
    expect(created.fileSize).toBe(TEST_DOCX.length);

    // Owned by this user in the TABLE, with the bytes actually stored --
    // not merely echoed back in the response.
    const rows = await pool.query<{ user_id: string | null; file_bytes: Buffer }>(
      "SELECT user_id, file_bytes FROM resumes WHERE id = $1",
      [created.id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].user_id).toBe(user.id);
    // Byte-for-byte: a .docx is binary, so this is the first fixture here
    // whose bytes a multipart or bytea round trip could corrupt invisibly.
    expect(rows.rows[0].file_bytes.equals(TEST_DOCX)).toBe(true);

    // And it is immediately visible through the route child A shipped,
    // which is the whole point of the ticket.
    const list = await app.inject({
      method: "GET",
      url: "/resumes",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${session}` },
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { resumes: Array<{ id: string }> }).resumes.map((r) => r.id)).toEqual([
      created.id,
    ]);
  });

  it("trims the stored name, same as PATCH /resumes/:id does", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("trim@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "  Senior Frontend  " }),
    });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { name: string }).name).toBe("Senior Frontend");
    expect((await allResumeRows())[0].name).toBe("Senior Frontend");
  });

  it("is repeatable: storage is unlimited, and a new resume never auto-selects itself even when the user has room", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("repeat@example.com");
    const session = await signInAs(user.id);

    for (const name of ["Resume 1", "Resume 2", "Resume 3", "Resume 4", "Resume 5"]) {
      const response = await postResume(app, {
        sessionToken: session,
        body: resumeUploadBody({ name }),
      });
      expect(response.statusCode).toBe(200);
      // UNSELECTED on arrival (epic 2876bb5 decision 1 / this ticket's
      // scope): selection is explicit, through PUT
      // /resumes/selected-for-scoring, which is where the cap of 3 lives.
      expect((response.json() as { selectedForScoring: boolean }).selectedForScoring).toBe(false);
    }

    const rows = await allResumeRows();
    expect(rows.map((row) => row.name)).toEqual([
      "Resume 1",
      "Resume 2",
      "Resume 3",
      "Resume 4",
      "Resume 5",
    ]);
    expect(rows.every((row) => row.user_id === user.id)).toBe(true);
    expect(rows.some((row) => row.selected_for_scoring)).toBe(false);
  });

  it("still accepts an upload when the user's scoring selection is already FULL, and leaves that selection untouched", async () => {
    // The reason auto-selecting here would be wrong, made concrete: with
    // MAX_SELECTED_RESUMES_FOR_SCORING already selected there is no room,
    // so a route that auto-selected would have to either exceed the cap
    // or silently deselect one of the user's own choices.
    const app = buildApp({ logger: false });
    const user = await createUser("full@example.com");
    const session = await signInAs(user.id);

    const existing: string[] = [];
    for (let i = 0; i < MAX_SELECTED_RESUMES_FOR_SCORING; i += 1) {
      existing.push(await createLinkedResume(user.id, `Existing ${i + 1}`));
    }
    const selected = await setSelectedResumesForScoring(user.id, existing);
    expect(selected.ok).toBe(true);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "One More" }),
    });

    expect(response.statusCode).toBe(200);
    const rows = await allResumeRows();
    expect(rows).toHaveLength(MAX_SELECTED_RESUMES_FOR_SCORING + 1);
    const stillSelected = rows.filter((row) => row.selected_for_scoring).map((row) => row.id);
    expect(stillSelected.sort()).toEqual([...existing].sort());
    expect(rows.find((row) => row.name === "One More")?.selected_for_scoring).toBe(false);
  });
});

describe("POST /resumes -- ownership (a real second user, not inspection)", () => {
  it("rejects an unauthenticated upload with 401 and stores nothing", async () => {
    const app = buildApp({ logger: false });

    const response = await postResume(app);

    expect(response.statusCode).toBe(401);
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("rejects an upload carrying an unknown/expired session cookie and stores nothing", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("expired@example.com");
    const expiredToken = generateToken();
    await createSession({
      userId: user.id,
      tokenHash: hashToken(expiredToken),
      expiresAt: new Date(Date.now() - 1_000),
    });

    const unknown = await postResume(app, { sessionToken: generateToken() });
    expect(unknown.statusCode).toBe(401);

    const expired = await postResume(app, { sessionToken: expiredToken });
    expect(expired.statusCode).toBe(401);

    expect(await allResumeRows()).toHaveLength(0);
  });

  /**
   * A client naming the account its upload should land in gets nothing --
   * ticket 3d76870 and 8749d39 are both shipped-and-fixed bugs in this
   * exact area, so this is driven with a REAL second user and session.
   *
   * CHANGED BY TICKET cac43a7, deliberately: this used to assert 200 and
   * then check the row landed under the attacker's own session, because
   * every unknown field was read off the wire and IGNORED. With the
   * multipart limits that ticket set (`fields: 1`, matching the one
   * `name` field a real upload sends), a body carrying three spellings of
   * `userId` alongside `name` has four fields and is refused outright at
   * 413 before any of them is read. That is strictly stronger -- the
   * attack is now unreachable rather than handled -- and the property this
   * test exists for is unchanged and still asserted below: the attacker
   * plants nothing, and the victim's own view stays empty. That a
   * legitimate upload lands under the session's user is covered by the
   * happy path above and by "keeps two real users' uploads separate"
   * below; that an unknown field is still merely IGNORED where the
   * one-field budget has room for it is covered in
   * test/upload-limits.test.ts.
   */
  it("refuses a client-supplied userId field outright: nothing is planted, on either account", async () => {
    const app = buildApp({ logger: false });
    const attacker = await createUser("attacker@example.com");
    const victim = await createUser("victim@example.com");
    const attackerSession = await signInAs(attacker.id);
    const victimSession = await signInAs(victim.id);

    // Every spelling a client might reach for, alongside the real parts.
    const body = multipartBody([
      { fieldName: "userId", content: victim.id },
      { fieldName: "user_id", content: victim.id },
      { fieldName: "userid", content: victim.id },
      { fieldName: "name", content: "Planted" },
      {
        fieldName: "resume",
        filename: "planted.docx",
        contentType: DOCX_CONTENT_TYPE,
        content: TEST_DOCX,
      },
    ]);

    const response = await postResume(app, { sessionToken: attackerSession, body });
    expect(response.statusCode).toBe(413);

    expect(await allResumeRows()).toHaveLength(0);

    // And the victim's own view of their resumes is empty -- read through
    // the real route with the victim's real session.
    const victimList = await app.inject({
      method: "GET",
      url: "/resumes",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${victimSession}` },
    });
    expect(victimList.statusCode).toBe(200);
    expect((victimList.json() as { resumes: unknown[] }).resumes).toEqual([]);
  });

  it("keeps two real users' uploads separate, each visible only to its owner", async () => {
    const app = buildApp({ logger: false });
    const alice = await createUser("alice@example.com");
    const bob = await createUser("bob@example.com");
    const aliceSession = await signInAs(alice.id);
    const bobSession = await signInAs(bob.id);

    const aliceUpload = await postResume(app, {
      sessionToken: aliceSession,
      body: resumeUploadBody({ name: "Alice Resume", fileName: "alice.docx" }),
    });
    const bobUpload = await postResume(app, {
      sessionToken: bobSession,
      body: resumeUploadBody({ name: "Bob Resume", fileName: "bob.docx" }),
    });
    expect(aliceUpload.statusCode).toBe(200);
    expect(bobUpload.statusCode).toBe(200);

    const aliceId = (aliceUpload.json() as { id: string }).id;
    const bobId = (bobUpload.json() as { id: string }).id;
    expect(aliceId).not.toBe(bobId);

    for (const [session, ownId, otherId] of [
      [aliceSession, aliceId, bobId],
      [bobSession, bobId, aliceId],
    ] as const) {
      const list = await app.inject({
        method: "GET",
        url: "/resumes",
        headers: { cookie: `${SESSION_COOKIE_NAME}=${session}` },
      });
      const ids = (list.json() as { resumes: Array<{ id: string }> }).resumes.map((r) => r.id);
      expect(ids).toEqual([ownId]);
      expect(ids).not.toContain(otherId);
    }

    // Neither user can reach the other's new resume through the sibling
    // routes either -- the 404 posture child A shipped, re-verified
    // against rows this route created.
    const rename = await app.inject({
      method: "PATCH",
      url: `/resumes/${bobId}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${aliceSession}`,
        "content-type": "application/json",
      },
      payload: { name: "Stolen" },
    });
    expect(rename.statusCode).toBe(404);

    const select = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${aliceSession}`,
        "content-type": "application/json",
      },
      payload: { resumeIds: [bobId] },
    });
    expect(select.statusCode).toBe(404);
    const rows = await allResumeRows();
    expect(rows.find((row) => row.id === bobId)?.name).toBe("Bob Resume");
    expect(rows.some((row) => row.selected_for_scoring)).toBe(false);
  });

  it("does not create a row reachable through the PRE-AUTH linking path (no correlation token exists for it)", async () => {
    // The authenticated insert still has to put SOMETHING in the NOT NULL,
    // UNIQUE correlation_token_hash column (see
    // createResumeForUser/authenticatedUploadCorrelationValue). This
    // asserts the two properties that choice has to have: the stored value
    // is not a SHA-256 hex digest, so no fjf_resume_token cookie value can
    // ever hash to it; and it is distinct per row, so a second
    // authenticated upload does not collide on the unique index.
    const app = buildApp({ logger: false });
    const user = await createUser("correlation@example.com");
    const session = await signInAs(user.id);

    for (const name of ["First", "Second"]) {
      const response = await postResume(app, {
        sessionToken: session,
        body: resumeUploadBody({ name }),
      });
      expect(response.statusCode).toBe(200);
    }

    const hashes = (
      await pool.query<{ correlation_token_hash: string }>(
        "SELECT correlation_token_hash FROM resumes",
      )
    ).rows.map((row) => row.correlation_token_hash);
    expect(hashes).toHaveLength(2);
    expect(new Set(hashes).size).toBe(2);
    const other = await createUser("other@example.com");
    for (const hash of hashes) {
      // hashToken() always produces 64 lowercase hex characters (asserted
      // against a real one, not assumed), so a value shaped like this is
      // not reachable from ANY fjf_resume_token cookie value.
      expect(hashToken(generateToken())).toMatch(/^[0-9a-f]{64}$/);
      expect(hash).not.toMatch(/^[0-9a-f]{64}$/);
      expect(hash.startsWith("authenticated-upload:")).toBe(true);
      // And both pre-auth linking queries genuinely refuse it -- run for
      // real against a second user, not reasoned about.
      expect(await findPendingResumeByCorrelationTokenHash(hash)).toBeNull();
      expect(await linkResumeToUser(hash, other.id)).toBe(false);
    }
    expect((await allResumeRows()).every((row) => row.user_id === user.id)).toBe(true);
  });
});

describe("POST /resumes -- the name is REQUIRED (unlike the pre-auth route)", () => {
  const cases: Array<{ label: string; name: string | undefined; error: string }> = [
    { label: "omitted entirely", name: undefined, error: "missing_name" },
    { label: "empty", name: "", error: "invalid_name" },
    { label: "whitespace-only", name: "   ", error: "invalid_name" },
    { label: "carrying a control character", name: "resume\u0007name", error: "invalid_name" },
    {
      label: "longer than the cap",
      name: "a".repeat(MAX_RESUME_NAME_LENGTH + 1),
      error: "invalid_name",
    },
  ];

  cases.forEach((testCase, index) => {
    it(`400s a name that is ${testCase.label}, and stores nothing`, async () => {
      const app = buildApp({ logger: false });
      const user = await createUser(`bad-name-${index}@example.com`);
      const session = await signInAs(user.id);

      const response = await postResume(app, {
        sessionToken: session,
        body: resumeUploadBody({ name: testCase.name, fileName: "Frontend_Resume_v3.docx" }),
      });

      expect(response.statusCode).toBe(400);
      const body = response.json() as { error: string; message: string };
      expect(body.error).toBe(testCase.error);
      expect(body.message).not.toBe("");
      // No filename inference anywhere (epic 2876bb5 decision 2 as
      // revised): a bad name rejects the upload outright rather than
      // falling back to something derived from "Frontend_Resume_v3.docx" or
      // to the pre-auth route's "Resume 1" literal.
      expect(await allResumeRows()).toHaveLength(0);
    });
  });

  it("does not fall back to the pre-auth route's 'Resume 1' default when `name` is omitted", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-default@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ fileName: "resume.docx" }),
    });

    expect(response.statusCode).toBe(400);
    expect(await allResumeRows()).toHaveLength(0);
  });
});

describe("POST /resumes -- malformed and oversize requests", () => {
  it("415s a non-multipart content type", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("ct@example.com");
    const session = await signInAs(user.id);

    const response = await app.inject({
      method: "POST",
      url: "/resumes",
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${session}`,
        "content-type": "application/octet-stream",
      },
      payload: Buffer.from("irrelevant bytes"),
    });

    expect(response.statusCode).toBe(415);
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("400s a well-formed multipart request that carries no file part", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("nofile@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: multipartBody([{ fieldName: "name", content: "Resume 2" }]),
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("missing_file");
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("413s a payload past the 10MB limit, the same limit as the pre-auth route, and stores nothing", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("huge@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({
        name: "Resume 2",
        fileName: "huge.docx",
        content: Buffer.alloc(MAX_RESUME_SIZE_BYTES + 1024 * 1024, "x"),
      }),
    });

    expect(response.statusCode).toBe(413);
    expect(await allResumeRows()).toHaveLength(0);
  });

  /**
   * CODE CHANGED BY TICKET cac43a7, status and outcome unchanged. busboy
   * checks its `parts` counter BEFORE it classifies a part as a file or a
   * field (lib/types/multipart.js: `if (++self._nparts > partsLimit)`
   * precedes both the files and fields checks), so with `parts: 2` a
   * name + two files request trips the parts limit on the same part that
   * would have tripped the files limit, and reports FST_PARTS_LIMIT where
   * it used to report FST_FILES_LIMIT. Still 413, still nothing stored,
   * and no client of this app sends two files. `files: 1` is unchanged
   * and still fires on its own for a two-file body with no `name` field
   * -- but that shape is not what this test is about, and a request that
   * sends two resumes is a bug on the client either way.
   */
  it("413s a request carrying two file parts, same as the pre-auth route, and stores nothing", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("twofiles@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: multipartBody([
        { fieldName: "name", content: "Resume 2" },
        {
          fieldName: "resume",
          filename: "first.docx",
          contentType: DOCX_CONTENT_TYPE,
          content: "first",
        },
        {
          fieldName: "resume",
          filename: "second.docx",
          contentType: DOCX_CONTENT_TYPE,
          content: "second",
        },
      ]),
    });

    expect(response.statusCode).toBe(413);
    expect((response.json() as { code?: string }).code).toBe("FST_PARTS_LIMIT");
    expect(await allResumeRows()).toHaveLength(0);
  });
});

// --------------------------------------------------------------------------
// THE .docx-ONLY POLICY ON THE SIGNED-IN UPLOAD (ticket 87295d9; decided by
// Nicole on ccec216, 2026-12-16). The pre-auth surface's own version of
// these cases lives in test/onboarding-resume.test.ts; BOTH exist because
// the decision names both surfaces, and because a gate enforced on one
// route only moves the hole rather than closing it.
//
// Driven through the real route with real multipart bodies -- never the
// picker's `accept` attribute, which is a hint any user bypasses by
// dragging a file in or renaming one.
// --------------------------------------------------------------------------

/** A real PDF header + trailer, which looksLikePdf recognizes. Invented. */
const REAL_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");

describe("POST /resumes -- .docx only, enforced server-side (ticket 87295d9)", () => {
  async function postAs(
    app: ReturnType<typeof buildApp>,
    sessionToken: string,
    file: { fileName: string; contentType: string; content: Buffer },
  ) {
    return postResume(app, {
      sessionToken,
      body: multipartBody([
        { fieldName: "name", content: "Resume 2" },
        {
          fieldName: "resume",
          filename: file.fileName,
          contentType: file.contentType,
          content: file.content,
        },
      ]),
    });
  }

  async function signedIn(email: string) {
    const app = buildApp({ logger: false });
    const user = await createUser(email);
    return { app, user, session: await signInAs(user.id) };
  }

  it("refuses a real PDF with the reason, and stores nothing", async () => {
    const { app, session } = await signedIn("docx-pdf@example.com");

    const response = await postAs(app, session, {
      fileName: "resume.pdf",
      contentType: "application/pdf",
      content: REAL_PDF,
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("unsupported_format");
    expect(body.message).toBe(UNSUPPORTED_RESUME_FORMAT_MESSAGE);
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("refuses a PDF renamed .docx and labelled as one -- the bytes decide", async () => {
    const { app, session } = await signedIn("docx-renamed@example.com");

    const response = await postAs(app, session, {
      fileName: "resume.docx",
      contentType: DOCX_CONTENT_TYPE,
      content: REAL_PDF,
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("not_a_docx");
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("refuses a zero-byte .docx as EMPTY, not as a bad format", async () => {
    const { app, session } = await signedIn("docx-empty@example.com");

    const response = await postAs(app, session, {
      fileName: "empty.docx",
      contentType: DOCX_CONTENT_TYPE,
      content: Buffer.alloc(0),
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("empty_file");
    expect(body.message).toMatch(/empty\.docx is empty/);
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("refuses a valid zip that is not a .docx (an xlsx-shaped package)", async () => {
    const { app, session } = await signedIn("docx-xlsx@example.com");

    const response = await postAs(app, session, {
      fileName: "budget.docx",
      contentType: DOCX_CONTENT_TYPE,
      content: buildXlsxShapedZip(),
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("not_a_docx");
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("refuses legacy .doc, which this page's picker used to offer", async () => {
    const { app, session } = await signedIn("docx-legacy@example.com");

    const response = await postAs(app, session, {
      fileName: "resume.doc",
      contentType: "application/msword",
      content: Buffer.from("\xd0\xcf\x11\xe0 legacy compound file", "latin1"),
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("unsupported_format");
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("refuses a .docx sent under a field name other than `resume`", async () => {
    const { app, session } = await signedIn("docx-field@example.com");

    const response = await postResume(app, {
      sessionToken: session,
      body: multipartBody([
        { fieldName: "name", content: "Resume 2" },
        {
          fieldName: "attachment",
          filename: "sneaky.docx",
          contentType: DOCX_CONTENT_TYPE,
          content: TEST_DOCX,
        },
      ]),
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("missing_file");
    expect(body.message).toMatch(/`resume`/);
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("400s a non-string `name` field instead of ignoring it", async () => {
    const { app, session } = await signedIn("docx-name@example.com");

    const response = await postResume(app, {
      sessionToken: session,
      body: multipartBody([
        { fieldName: "name", contentType: "application/json", content: "42" },
        {
          fieldName: "resume",
          filename: "resume.docx",
          contentType: DOCX_CONTENT_TYPE,
          content: TEST_DOCX,
        },
      ]),
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("invalid_name");
    expect(body.message).toBe("name must be a string.");
    expect(await allResumeRows()).toHaveLength(0);
  });

  it("accepts a genuine .docx declared application/octet-stream and STORES the canonical .docx type (fable review, finding 2)", async () => {
    // The same canonicalization as the pre-auth door, through the same
    // gate: the bytes have already proven the format, so the declared type
    // is not allowed to decide -- and must not be what gets stored, since
    // analysis dispatches on the STORED type and would otherwise skip this
    // resume forever. `curl -F` and some Windows/Firefox paths send
    // octet-stream for a real .docx.
    const { app, session } = await signedIn("docx-octet@example.com");

    const response = await postAs(app, session, {
      fileName: "resume.docx",
      contentType: "application/octet-stream",
      content: TEST_DOCX,
    });

    expect(response.statusCode).toBe(200);
    const created = response.json() as { contentType: string; formatSupported: boolean };
    expect(created.contentType).toBe(DOCX_CONTENT_TYPE);
    // formatSupported is computed from the stored contentType, so this is
    // the same promise the pre-auth path's analysis assertion makes: titles
    // are actually coming for this resume.
    expect(created.formatSupported).toBe(true);

    const rows = await pool.query<{ content_type: string }>("SELECT content_type FROM resumes");
    expect(rows.rows.map((row) => row.content_type)).toEqual([DOCX_CONTENT_TYPE]);
  });

  it("accepts a real .docx, including an upper-cased content type with parameters", async () => {
    const { app, user, session } = await signedIn("docx-ok@example.com");

    const response = await postAs(app, session, {
      fileName: "resume.docx",
      contentType: `${DOCX_CONTENT_TYPE.toUpperCase()}; charset=binary`,
      content: TEST_DOCX,
    });

    expect(response.statusCode).toBe(200);
    const created = response.json() as { formatSupported: boolean };
    // b16765a's promise, which this policy depends on: an accepted .docx
    // is a format analysis understands, so titles are actually coming.
    expect(created.formatSupported).toBe(true);
    const rows = await allResumeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(user.id);
  });
});

// --------------------------------------------------------------------------
// THE STREAM-DRAIN PROPERTY, over a real socket.
//
// "The multipart stream is fully drained on every rejection path" cannot be
// tested with app.inject(): inject hands the multipart parser the whole
// payload as one pre-assembled buffer, so an implementation that abandons
// the stream and one that drains it are indistinguishable (exactly the
// limitation test/onboarding-resume.test.ts flags on its own
// name-after-the-file case).
//
// So these tests listen on a real port and write the request body in TWO
// chunks with a real delay between them, then record WHEN the response
// arrived relative to the second chunk:
//
//  * respondedBeforeBodyFinished === false means the server was still
//    reading when we finished writing -- it drained.
//  * respondedBeforeBodyFinished === true means it answered and walked
//    away mid-body.
//
// Each case also sends a SECOND request down the SAME keep-alive
// connection afterwards and requires a real answer to it, which is the
// availability property that matters in production: an abandoned stream
// that poisons the connection shows up here as a failed second request.
//
// TIMING, ticket db21f9b (corrected after an earlier version of this
// comment -- and this file's fix -- was rejected at review for
// misdiagnosing the cause; see that ticket for the full measurement).
// An initial attempt blamed "real socket I/O needs real wall-clock time"
// and raised both the socket-wait guard and vitest's per-test timeout to
// 20s/45s. That was wrong. Instrumented phase-by-phase, quiet, a single
// case of this block breaks down as:
//
//   buildBody (PADDED_TEST_DOCX_64KB, see below)   ~1,420ms
//   connect + write chunk 1                            ~1ms
//   INTER_CHUNK_DELAY_MS sleep                        ~152ms
//   write chunk 2 + first response + second response  ~10ms
//
// The ENTIRE socket interaction is ~162ms. 1,420ms -- 80-87% of the
// test -- was one synchronous, deterministic .docx zip build, rebuilt
// from scratch inside the test every time despite producing a
// byte-identical buffer on every call. That is CPU burn competing for
// the event loop under contention, not socket I/O that "needs" real
// time, and it is why the four tests that call splitBodyWithNameFirst
// (which calls paddedTestDocx) were exactly the ones that flaked under
// load while the other two real-socket tests in this block -- same
// socket code, cheap bodies (no file part; a 64KB Buffer.alloc) --
// never failed once across the same load.
//
// THE FIX: paddedTestDocx(64 * 1024) is now built ONCE, at module load
// (PADDED_TEST_DOCX_64KB below), during vitest's `collect` phase, which
// `testTimeout` does not bound -- rather than inside every test that
// needs it. That removes the burn from the timed portion of each test
// entirely, rather than widening the budget to tolerate it. The
// reviewer who caught the original misdiagnosis demonstrated this at
// 4/4 green under synthetic CPU load (load average ~12-18 on 8 cores)
// WITH THE ORIGINAL 5,000ms socket-wait guard and no per-test timeout
// override, against 0/3 on unmodified `main` under the same load.
// (Memoizing instead of hoisting -- still paying the build once,
// lazily, inside whichever test ran first -- only reached 1/3, because
// the one test that paid for the build on that run still flaked.)
// Reproduced independently with this file's own load (concurrent
// `vitest run` instances plus CPU-saturating `yes` processes, load
// average climbing from ~11 to ~25 across 5 runs as more load was added
// mid-campaign): 5/5 GREEN, worst individual real-socket case 883ms
// (5.9% of the 15s budget below), no socket-wait or per-test timeout
// fired once. Side effect, also verified directly: this file's total
// test time drops from ~9.44s to ~4-7s depending on load -- four fewer
// redundant 1.4s zip builds per run, not just per flake.
//
// readOneResponse's own socket-wait guard (below) stays at its original
// 5,000ms: nothing about the actual socket exchange (~162ms uncontended)
// justified raising it, and the measurement above is direct evidence it
// was never the bottleneck.
//
// REAL_SOCKET_TEST_TIMEOUT_MS is NEW, at a modest 15,000ms -- defence
// in depth only, since every run so far (both the reviewer's and this
// verification) used well under it even at load heavier than db21f9b's
// original reproduction. 15s is "cheap test plus modest headroom," not
// "leave the burn and raise the ceiling": the burn it would have been
// hiding is gone, so there is nothing left for a larger number to
// paper over.
//
// WHY 15,000 SPECIFICALLY, and this is the real derivation rather than
// "3x the vitest default" (db21f9b's re-review, 2026-12-24): it must
// sit ABOVE readOneResponse's own 5,000ms socket guard. A hung socket
// wait should fire the INNER guard first, so the failure reports its
// specific "timed out waiting for an HTTP response" rather than being
// pre-empted by vitest's generic "Test timed out in Nms", which says
// nothing about where it hung. An outer budget at or below the inner
// one makes the inner guard unreachable -- which is exactly the defect
// ticket 340ed9b records in upload-limits.test.ts, where inner guards
// of 6,000ms and 12,000ms sit inside a 5,000ms test budget and
// therefore can never fire. Any change to either number has to keep
// outer > inner.
//
// (Precedent for a budget this size already exists in this repo --
// applybot-egress.test.ts and applybot-crash-retry.test.ts use
// 30s-180s per-test budgets -- so 15s is not reaching for an unusual
// tool, just a modest one. But precedent is the weaker argument; the
// ordering above is the reason.)
// --------------------------------------------------------------------------

/**
 * Built ONCE, at module load, not inside any test -- see the TIMING
 * comment above. `paddedTestDocx` is a pure function of its argument (it
 * always produces the same 65,593-byte buffer for 64 * 1024), so calling
 * it repeatedly bought this file nothing except ~1.4s of synchronous,
 * uninterruptible zip-building per call, repeated at every one of
 * `splitBodyWithNameFirst`'s four call sites.
 */
const PADDED_TEST_DOCX_64KB = paddedTestDocx(64 * 1024);

const REAL_SOCKET_TEST_TIMEOUT_MS = 15_000;

interface RawHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** Reads exactly one HTTP/1.1 response (headers + Content-Length body)
 * off a socket. Every response this route can produce is a JSON body with
 * a Content-Length, so no chunked-encoding handling is needed. */
function readOneResponse(socket: net.Socket, buffered: { data: Buffer }): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    function tryParse(): boolean {
      const headerEnd = buffered.data.indexOf("\r\n\r\n");
      if (headerEnd === -1) return false;
      const headerText = buffered.data.subarray(0, headerEnd).toString("latin1");
      const [statusLine, ...headerLines] = headerText.split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of headerLines) {
        const idx = line.indexOf(":");
        if (idx > 0) headers[line.slice(0, idx).toLowerCase().trim()] = line.slice(idx + 1).trim();
      }
      const contentLength = Number(headers["content-length"] ?? "0");
      const bodyStart = headerEnd + 4;
      if (buffered.data.length - bodyStart < contentLength) return false;
      const body = buffered.data.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
      buffered.data = buffered.data.subarray(bodyStart + contentLength);
      cleanup();
      resolve({
        statusCode: Number(statusLine.split(" ")[1]),
        headers,
        body,
      });
      return true;
    }

    function onData(chunk: Buffer) {
      buffered.data = Buffer.concat([buffered.data, chunk]);
      tryParse();
    }
    function onClose() {
      cleanup();
      reject(
        new Error(
          `connection closed before a complete response arrived (got ${JSON.stringify(
            buffered.data.toString("utf8").slice(0, 200),
          )})`,
        ),
      );
    }
    function onError(err: Error) {
      cleanup();
      reject(err);
    }
    function cleanup() {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
      clearTimeout(timer);
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for an HTTP response"));
    }, 5_000);

    socket.on("data", onData);
    socket.on("close", onClose);
    socket.on("error", onError);
    // Data may already be buffered from an earlier read.
    tryParse();
  });
}

function writeChunk(socket: net.Socket, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
}

const INTER_CHUNK_DELAY_MS = 150;

interface TwoRequestOutcome {
  first: RawHttpResponse;
  respondedBeforeBodyFinished: boolean;
  second: RawHttpResponse;
}

/**
 * Sends one POST /resumes whose body is split across two TCP writes with
 * a real delay between them, then a plain GET /resumes down the SAME
 * connection, and reports both answers plus whether the first answer
 * arrived before the body finished being written.
 */
async function postInTwoChunksThenReuseConnection(options: {
  app: ReturnType<typeof buildApp>;
  sessionToken: string;
  firstChunkBody: Buffer;
  secondChunkBody: Buffer;
  contentType?: string;
  authenticateFirstRequest?: boolean;
}): Promise<TwoRequestOutcome> {
  const { app } = options;
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a listening TCP server");
  }

  const socket = net.connect({ host: "127.0.0.1", port: address.port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const buffered = { data: Buffer.alloc(0) };

  try {
    const totalLength = options.firstChunkBody.length + options.secondChunkBody.length;
    const requestLines = [
      "POST /resumes HTTP/1.1",
      "Host: 127.0.0.1",
      `Content-Type: ${options.contentType ?? `multipart/form-data; boundary=${DEFAULT_BOUNDARY}`}`,
      `Content-Length: ${totalLength}`,
      "Connection: keep-alive",
    ];
    if (options.authenticateFirstRequest !== false) {
      requestLines.push(`Cookie: ${SESSION_COOKIE_NAME}=${options.sessionToken}`);
    }
    const requestHead = Buffer.from(`${requestLines.join("\r\n")}\r\n\r\n`);

    const firstResponsePromise = readOneResponse(socket, buffered);
    let responded = false;
    firstResponsePromise.then(
      () => {
        responded = true;
      },
      () => {
        responded = true;
      },
    );

    await writeChunk(socket, Buffer.concat([requestHead, options.firstChunkBody]));
    await new Promise((resolve) => setTimeout(resolve, INTER_CHUNK_DELAY_MS));
    const respondedBeforeBodyFinished = responded;
    await writeChunk(socket, options.secondChunkBody);

    const first = await firstResponsePromise;

    await writeChunk(
      socket,
      Buffer.from(
        [
          "GET /resumes HTTP/1.1",
          "Host: 127.0.0.1",
          `Cookie: ${SESSION_COOKIE_NAME}=${options.sessionToken}`,
          "Connection: keep-alive",
          "",
          "",
        ].join("\r\n"),
      ),
    );
    const second = await readOneResponse(socket, buffered);

    return { first, respondedBeforeBodyFinished, second };
  } finally {
    socket.destroy();
  }
}

describe("POST /resumes -- the multipart stream is drained on every rejection path (real socket)", () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(async () => {
    app = buildApp({ logger: false });
    await app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    await app.close();
  });

  /** A body split so that the `name` field is complete in the FIRST chunk
   * and the file part only finishes in the SECOND -- the ordering that
   * makes "did it reject before draining?" a real question. An
   * implementation that validated the name the moment it read that part
   * would answer during the delay, before the file ever arrived. */
  function splitBodyWithNameFirst(name: string): { first: Buffer; second: Buffer } {
    const whole = multipartBody([
      { fieldName: "name", content: name },
      {
        fieldName: "resume",
        filename: "resume.docx",
        contentType: DOCX_CONTENT_TYPE,
        // A REAL .docx padded out to ~64KB, so this body is still big
        // enough to span two chunks AND still passes the .docx gate
        // (ticket 87295d9) -- the control case in this block has to reach
        // a 200, and 64KB of "z" no longer can. Built once at module load
        // (see the TIMING comment above this block) -- NOT re-built here.
        content: PADDED_TEST_DOCX_64KB,
      },
    ]);
    // Split inside the file part's bytes: the name part, the file part's
    // headers and some of its bytes land in chunk one.
    const splitAt = whole.indexOf(DOCX_CONTENT_TYPE) + 2048;
    return { first: whole.subarray(0, splitAt), second: whole.subarray(splitAt) };
  }

  it(
    "drains the whole body before rejecting an invalid name sent BEFORE the file part",
    async () => {
      const user = await createUser("drain-name@example.com");
      const session = await signInAs(user.id);
      const { first: firstChunkBody, second: secondChunkBody } = splitBodyWithNameFirst("   ");

      const outcome = await postInTwoChunksThenReuseConnection({
        app,
        sessionToken: session,
        firstChunkBody,
        secondChunkBody,
      });

      expect(outcome.first.statusCode).toBe(400);
      expect((JSON.parse(outcome.first.body) as { error: string }).error).toBe("invalid_name");
      // THE DRAIN ASSERTION: the rejection did not arrive until after the
      // body had finished being written.
      expect(outcome.respondedBeforeBodyFinished).toBe(false);
      // And the connection is still usable afterwards.
      expect(outcome.second.statusCode).toBe(200);
      expect(await allResumeRows()).toHaveLength(0);
    },
    REAL_SOCKET_TEST_TIMEOUT_MS,
  );

  it(
    "drains the whole body before rejecting a request with no file part",
    async () => {
      const user = await createUser("drain-nofile@example.com");
      const session = await signInAs(user.id);
      const whole = multipartBody([{ fieldName: "name", content: "Resume 2" }]);
      const splitAt = whole.indexOf("Resume 2") + 4;

      const outcome = await postInTwoChunksThenReuseConnection({
        app,
        sessionToken: session,
        firstChunkBody: whole.subarray(0, splitAt),
        secondChunkBody: whole.subarray(splitAt),
      });

      expect(outcome.first.statusCode).toBe(400);
      expect((JSON.parse(outcome.first.body) as { error: string }).error).toBe("missing_file");
      expect(outcome.respondedBeforeBodyFinished).toBe(false);
      expect(outcome.second.statusCode).toBe(200);
    },
    REAL_SOCKET_TEST_TIMEOUT_MS,
  );

  it(
    "accepts a valid upload whose body spans two chunks (the control case: `name` is still read correctly)",
    async () => {
      const user = await createUser("drain-ok@example.com");
      const session = await signInAs(user.id);
      const { first: firstChunkBody, second: secondChunkBody } =
        splitBodyWithNameFirst("Split Across Chunks");

      const outcome = await postInTwoChunksThenReuseConnection({
        app,
        sessionToken: session,
        firstChunkBody,
        secondChunkBody,
      });

      expect(outcome.first.statusCode).toBe(200);
      expect((JSON.parse(outcome.first.body) as { name: string }).name).toBe("Split Across Chunks");
      expect(outcome.respondedBeforeBodyFinished).toBe(false);
      expect(outcome.second.statusCode).toBe(200);
    },
    REAL_SOCKET_TEST_TIMEOUT_MS,
  );

  it(
    "drains the whole body before REFUSING a non-.docx file, and leaves the connection usable (ticket 87295d9)",
    async () => {
      // The newest rejection path, held to the same standard as the ones
      // above: the .docx gate runs AFTER the parts loop has finished, so a
      // refused PDF must not abandon a half-read stream. This is the
      // property most at risk from "reject as soon as you see the content
      // type", which is the obvious -- and wrong -- way to implement this
      // ticket.
      const user = await createUser("drain-format@example.com");
      const session = await signInAs(user.id);
      const whole = multipartBody([
        { fieldName: "name", content: "Resume 2" },
        {
          fieldName: "resume",
          filename: "resume.pdf",
          contentType: "application/pdf",
          content: Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(64 * 1024, "z")]),
        },
      ]);
      const splitAt = whole.indexOf("application/pdf") + 2048;

      const outcome = await postInTwoChunksThenReuseConnection({
        app,
        sessionToken: session,
        firstChunkBody: whole.subarray(0, splitAt),
        secondChunkBody: whole.subarray(splitAt),
      });

      expect(outcome.first.statusCode).toBe(400);
      expect((JSON.parse(outcome.first.body) as { error: string }).error).toBe(
        "unsupported_format",
      );
      expect(outcome.respondedBeforeBodyFinished).toBe(false);
      expect(outcome.second.statusCode).toBe(200);
      expect(await allResumeRows()).toHaveLength(0);
    },
    REAL_SOCKET_TEST_TIMEOUT_MS,
  );

  it(
    "leaves the connection usable after a 401, which answers BEFORE reading the body (deliberately)",
    async () => {
      // requireSession runs as a preHandler, so an unauthenticated upload is
      // refused before a single part is parsed. That is the right call --
      // reading a 10MB body from a request that is already known to be
      // unauthorized is the availability problem, not the fix for one --
      // and it is safe because no part was ever started: busboy is never
      // left holding a paused file stream, and Node's http server dumps the
      // unread remainder when the response finishes. This test pins that
      // second half: the connection still serves the next request.
      const user = await createUser("drain-401@example.com");
      const session = await signInAs(user.id);
      const { first: firstChunkBody, second: secondChunkBody } = splitBodyWithNameFirst("Resume 2");

      const outcome = await postInTwoChunksThenReuseConnection({
        app,
        sessionToken: session,
        firstChunkBody,
        secondChunkBody,
        authenticateFirstRequest: false,
      });

      expect(outcome.first.statusCode).toBe(401);
      expect(outcome.respondedBeforeBodyFinished).toBe(true);
      expect(outcome.second.statusCode).toBe(200);
      expect(await allResumeRows()).toHaveLength(0);
    },
    REAL_SOCKET_TEST_TIMEOUT_MS,
  );

  it(
    "leaves the connection usable after a 415, which also answers before reading the body",
    async () => {
      const user = await createUser("drain-415@example.com");
      const session = await signInAs(user.id);
      const { first: firstChunkBody, second: secondChunkBody } = splitBodyWithNameFirst("Resume 2");

      const outcome = await postInTwoChunksThenReuseConnection({
        app,
        sessionToken: session,
        firstChunkBody,
        secondChunkBody,
        contentType: "application/octet-stream",
      });

      expect(outcome.first.statusCode).toBe(415);
      expect(outcome.second.statusCode).toBe(200);
      expect(await allResumeRows()).toHaveLength(0);
    },
    REAL_SOCKET_TEST_TIMEOUT_MS,
  );
});

// --------------------------------------------------------------------------
// RESUME ANALYSIS IS SCHEDULED FROM THIS ROUTE -- ticket fcd575c, epic
// 2876bb5 decision 5.
//
// Before that ticket this route deliberately did not analyze, and said so
// in a comment: ResumeAnalysisScheduler.schedule() had exactly ONE caller,
// the Google OAuth callback (src/auth/routes.ts), fired on the id
// linkPendingResumeToUser returns. Nothing keyed off a resumes INSERT, and
// the scheduler was not even in scope in src/resumes/routes.ts. So the
// first resume (uploaded pre-auth, linked at sign-in) was analyzed and
// every resume added afterwards through this route was stored, listed and
// selectable but never parsed -- suggested_titles and parsed_summary stayed
// null forever, and the "new title chips from a second resume" Nicole asked
// for never appeared.
//
// NO TEST HERE MAY MAKE A LIVE ANTHROPIC CALL. Every one injects its own
// ResumeAnalyzer; test/setup/no-live-anthropic.ts is the backstop that
// makes a real request throw rather than quietly spend money.
// --------------------------------------------------------------------------

/** Records every analysis it is handed and answers with `titles`. */
function recordingAnalyzer(titles: string[]): {
  analyzer: ResumeAnalyzer;
  inputs: ResumeAnalysisInput[];
} {
  const inputs: ResumeAnalysisInput[] = [];
  return {
    inputs,
    analyzer: {
      async analyze(input) {
        inputs.push(input);
        return { status: "analyzed", analysis: { suggestedTitles: titles, summary: "summary" } };
      },
    },
  };
}

/** The analysis columns of one resume row, read directly. */
async function analysisColumnsOf(
  resumeId: string,
): Promise<{ suggested_titles: unknown; parsed_summary: string | null }> {
  const result = await pool.query<{ suggested_titles: unknown; parsed_summary: string | null }>(
    "SELECT suggested_titles, parsed_summary FROM resumes WHERE id = $1",
    [resumeId],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

describe("POST /resumes -- resume analysis (ticket fcd575c)", () => {
  it("schedules analysis for the resume it just created -- that resume's OWN id, with its own bytes", async () => {
    const lines: string[] = [];
    const { analyzer, inputs } = recordingAnalyzer(["Platform Engineer"]);
    const app = buildApp({
      logDestination: { write: (line) => lines.push(line) },
      resumeAnalyzer: analyzer,
    });
    const user = await createUser("analyze-me@example.com");
    const session = await signInAs(user.id);
    // An OLDER resume this user already has, which must not be re-analyzed
    // by this upload (it has no stored result, so it is a real candidate
    // for a wrongly-scheduled pass).
    const existingId = await createLinkedResume(user.id, "Resume 1");

    // This resume's OWN bytes, distinguishable from TEST_DOCX so the
    // assertion below proves which file was analysed, not merely that one
    // was.
    const uploaded = buildTestDocx(["Dana Reyes", "Platform Engineer, second resume"]);
    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "Resume 2", content: uploaded }),
    });
    expect(response.statusCode).toBe(200);
    const createdId = (response.json() as { id: string }).id;

    // app.close() drains whatever the scheduler has in flight, which is
    // this suite's deterministic "analysis has settled" point (see
    // createResumeAnalysisScheduler's onClose hook).
    await app.close();

    // Exactly one analysis, of exactly the bytes this request uploaded.
    expect(inputs).toHaveLength(1);
    expect(inputs[0].contentType).toBe(DOCX_CONTENT_TYPE);
    expect(inputs[0].fileBytes.equals(uploaded)).toBe(true);

    // Scheduled with the NEW resume's id, proven at the row the result
    // landed on rather than by inspection: the scheduler loads and stores
    // strictly by the id it was handed.
    const created = await analysisColumnsOf(createdId);
    expect(created.suggested_titles).toEqual(["Platform Engineer"]);
    expect(created.parsed_summary).toBe("summary");

    // ...and NOT with the pre-existing resume's id.
    const existing = await analysisColumnsOf(existingId);
    expect(existing.suggested_titles).toBeNull();
    expect(existing.parsed_summary).toBeNull();

    // The scheduler's own log line names the id it was given -- the most
    // direct available assertion that schedule() received this id.
    const stored = lines.filter((line) => line.includes("resume analysis stored"));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toContain(createdId);
    expect(stored[0]).not.toContain(existingId);
  });

  it("ANALYSIS FAILURE DOES NOT FAIL THE UPLOAD: still 200, the resume still exists, and GET /resumes still lists it", async () => {
    const failingAnalyzer: ResumeAnalyzer = {
      analyze() {
        return Promise.reject(new Error("simulated Anthropic outage"));
      },
    };
    const app = buildApp({ logger: false, resumeAnalyzer: failingAnalyzer });
    const user = await createUser("analysis-fails@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "Resume 2" }),
    });

    // The whole point: a downstream paid API call falling over must not
    // turn a stored upload into a 500. That would be a worse bug than the
    // one this ticket fixes.
    expect(response.statusCode).toBe(200);
    const createdId = (response.json() as { id: string }).id;

    const listed = await app.inject({
      method: "GET",
      url: "/resumes",
      cookies: { [SESSION_COOKIE_NAME]: session },
    });
    await app.close();

    expect(listed.statusCode).toBe(200);
    const resumes = (listed.json() as { resumes: Array<{ id: string; name: string }> }).resumes;
    expect(resumes.map((resume) => resume.id)).toEqual([createdId]);
    expect(resumes[0].name).toBe("Resume 2");

    // Stored, listed, selectable -- just un-analyzed, which is exactly the
    // "log and leave null" outcome src/resumes/analysis.ts promises for
    // every failure mode.
    const columns = await analysisColumnsOf(createdId);
    expect(columns.suggested_titles).toBeNull();
    expect(columns.parsed_summary).toBeNull();
  });

  it("does not make the upload WAIT for analysis: the 200 lands while the analyzer is still running", async () => {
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
    const user = await createUser("slow-analysis@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "Resume 2" }),
    });
    expect(response.statusCode).toBe(200);
    const createdId = (response.json() as { id: string }).id;

    // Answered already, with the analysis demonstrably still in flight.
    await vi.waitFor(() => expect(started).toBe(true));
    expect((await analysisColumnsOf(createdId)).suggested_titles).toBeNull();

    release({ status: "analyzed", analysis: { suggestedTitles: ["Data Engineer"], summary: "s" } });
    await app.close();

    expect((await analysisColumnsOf(createdId)).suggested_titles).toEqual(["Data Engineer"]);
  });

  it("stores nothing and analyzes nothing when the analyzer is disabled (no API key) -- the upload is unaffected", async () => {
    // buildApp's default analyzer, i.e. production with no key configured.
    const app = buildApp({ logger: false });
    const user = await createUser("no-key@example.com");
    const session = await signInAs(user.id);

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "Resume 2" }),
    });
    expect(response.statusCode).toBe(200);
    const createdId = (response.json() as { id: string }).id;
    await app.close();

    const columns = await analysisColumnsOf(createdId);
    expect(columns.suggested_titles).toBeNull();
    expect(columns.parsed_summary).toBeNull();
  });

  const rejectedRequests: Array<[string, { authenticated: boolean; body: Buffer }]> = [
    [
      "an unauthenticated request",
      { authenticated: false, body: resumeUploadBody({ name: "Resume 2" }) },
    ],
    [
      "a request with no file part",
      { authenticated: true, body: multipartBody([{ fieldName: "name", content: "X" }]) },
    ],
    ["a request with no name field", { authenticated: true, body: resumeUploadBody({}) }],
    ["a blank name", { authenticated: true, body: resumeUploadBody({ name: "   " }) }],
  ];

  it.each(rejectedRequests)(
    "schedules NOTHING for %s -- no resume row, no paid call",
    async (_label, options) => {
      const { analyzer, inputs } = recordingAnalyzer(["Should Never Run"]);
      const app = buildApp({ logger: false, resumeAnalyzer: analyzer });
      const user = await createUser("rejected-upload@example.com");
      const session = await signInAs(user.id);

      const response = await postResume(app, {
        ...(options.authenticated ? { sessionToken: session } : {}),
        body: options.body,
      });
      await app.close();

      expect(response.statusCode).not.toBe(200);
      expect(await allResumeRows()).toHaveLength(0);
      expect(inputs).toEqual([]);
    },
  );
});

describe("GET /preferences/suggested-titles after POST /resumes (ticket fcd575c, end to end)", () => {
  async function suggestions(app: ReturnType<typeof buildApp>, sessionToken: string) {
    const response = await app.inject({
      method: "GET",
      url: "/preferences/suggested-titles",
      cookies: { [SESSION_COOKIE_NAME]: sessionToken },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as { suggestedTitles: string[]; pending: boolean };
  }

  it("keeps the FIRST resume's chips while a newly uploaded second resume is still being analyzed, then ADDS its new title", async () => {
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
    const user = await createUser("two-states@example.com");
    const session = await signInAs(user.id);

    // Resume 1: already analyzed, exactly as the OAuth callback leaves it
    // for a first-time user.
    const firstId = await createLinkedResume(user.id, "Resume 1");
    await saveResumeAnalysis(firstId, {
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
      summary: "first",
    });
    expect(await suggestions(app, session)).toEqual({
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
      pending: false,
    });

    // Resume 2 arrives through the authenticated route. Two resumes, two
    // different analysis states -- the fixture this regression needs, and
    // the one nothing tested before this ticket.
    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "Resume 2" }),
    });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(started).toBe(true));

    // THE REGRESSION, in the direction that broke: the chips the user can
    // already see must NOT disappear just because the newest resume has no
    // analysis yet. On main this answered { suggestedTitles: [] }.
    expect(await suggestions(app, session)).toEqual({
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
      pending: true,
    });

    // And in the other direction: a genuinely NEW title IS offered once
    // the second analysis lands, appended rather than replacing, while the
    // repeat ("Backend Engineer") changes nothing.
    release({
      status: "analyzed",
      analysis: {
        suggestedTitles: ["Backend Engineer", "Platform Engineer"],
        summary: "second",
      },
    });
    await vi.waitFor(async () => {
      expect(await suggestions(app, session)).toEqual({
        suggestedTitles: ["Software Engineer", "Backend Engineer", "Platform Engineer"],
        pending: false,
      });
    });
    await app.close();
  });

  it("keeps the first resume's chips even when the second resume's analysis FAILS outright", async () => {
    const failingAnalyzer: ResumeAnalyzer = {
      analyze() {
        return Promise.reject(new Error("simulated Anthropic outage"));
      },
    };
    const app = buildApp({ logger: false, resumeAnalyzer: failingAnalyzer });
    const user = await createUser("second-fails@example.com");
    const session = await signInAs(user.id);

    const firstId = await createLinkedResume(user.id, "Resume 1");
    await saveResumeAnalysis(firstId, {
      suggestedTitles: ["Software Engineer"],
      summary: "first",
    });

    const response = await postResume(app, {
      sessionToken: session,
      body: resumeUploadBody({ name: "Resume 2" }),
    });
    expect(response.statusCode).toBe(200);

    // A permanently un-analyzed resume is the steady state after any
    // failure, and it still must not blank what the user already has.
    // Asserted once the failure has SETTLED (pending back to false), not
    // after app.close(), which would make the route unreachable.
    await vi.waitFor(async () => {
      expect(await suggestions(app, session)).toEqual({
        suggestedTitles: ["Software Engineer"],
        pending: false,
      });
    });
    await app.close();
  });
});
