import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createSession,
  createUser,
  linkResumeToUser,
  listResumesForUser,
  setSelectedResumesForScoring,
} from "../src/db/queries.js";
import type { Resume } from "../src/db/types.js";
import { MAX_SELECTED_RESUMES_FOR_SCORING } from "../src/resumes/config.js";
import { MAX_RESUME_NAME_LENGTH } from "../src/resumes/name.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// GET /resumes, PATCH /resumes/:id, PUT /resumes/selected-for-scoring
// (ticket 63b9edb, epic 2876bb5 child A). Runs against a REAL Postgres,
// migrated with apps/api's migrate:up -- same requirements as
// test/db.test.ts's header.
//
// Three things every describe block below is checking for, per the
// ticket's acceptance criteria:
//  1. The per-user ownership pattern this app already uses everywhere
//     else (see src/db/queries.ts's "Resume management" section header)
//     actually holds -- tested with a SECOND real user and a SECOND real
//     session, not just inspected in the code.
//  2. The 3-resume scoring cap is enforced by the SERVER, not only
//     something a client could choose to respect.
//  3. Validation goes through src/resumes/name.ts's existing
//     checkText-shaped approach (ticket d76418e), not a new ad-hoc check.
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
      `resume-management.test.ts needs a real, migrated Postgres (resumes table). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "resumes", "sessions"]);
});

afterAll(async () => {
  await closePool();
});

/** A session for a user, bypassing the Google sign-in flow entirely --
 * these tests are about resume management, not sign-in. Deliberately
 * does NOT also create a resume (unlike applications.test.ts's own
 * signInAs): most tests here want precise control over which resumes
 * exist and for whom. */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

/** Creates a resume already linked to `userId`, with an optional explicit
 * name/fileName -- a thin wrapper around the two-step
 * createAnonymousResumeUpload + linkResumeToUser dance every real upload
 * goes through, returning the resulting Resume (post-link, so userId is
 * populated) rather than the pre-link one createAnonymousResumeUpload
 * itself returns. */
async function createLinkedResume(
  userId: string,
  overrides: { name?: string; fileName?: string; contentType?: string } = {},
): Promise<Resume> {
  const correlationTokenHash = `resume-mgmt-test-${randomUUID()}`;
  const created = await createAnonymousResumeUpload({
    correlationTokenHash,
    fileName: overrides.fileName ?? "resume.pdf",
    contentType: overrides.contentType ?? "application/pdf",
    fileBytes: Buffer.from("test resume bytes"),
    name: overrides.name,
  });
  await linkResumeToUser(correlationTokenHash, userId);
  const resumes = await listResumesForUser(userId);
  const resume = resumes.find((r) => r.id === created.id);
  if (resume === undefined) {
    throw new Error("createLinkedResume: resume not found after linking");
  }
  return resume;
}

/** Every one of this user's resumes, id -> selected_for_scoring, read
 * straight from the table. Used by the cases that assert a rejected
 * request changed NOTHING: comparing against a snapshot taken before the
 * request says that for real, where a hard-coded `false` only said "still
 * the column default". */
async function selectionById(userId: string): Promise<Map<string, boolean>> {
  const rows = await pool.query<{ id: string; selected_for_scoring: boolean }>(
    "SELECT id, selected_for_scoring FROM resumes WHERE user_id = $1",
    [userId],
  );
  return new Map(rows.rows.map((row) => [row.id, row.selected_for_scoring]));
}

describe("GET /resumes", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/resumes" });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("returns an empty list -- not an error, not a 404 -- for a user with no resumes", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("empty-resumes@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "GET",
      url: "/resumes",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ resumes: [] });
  });

  it("returns the full shape of each of the user's own resumes, most recently uploaded first", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("has-resumes@example.com");
    const token = await signInAs(user.id);

    // Link order matters to the expected shape below: `older` is this
    // user's FIRST linked resume, which ticket 2d37e3f checks for scoring
    // as it links it, and `newer` then links with one already checked and
    // stays unchecked. Both halves are asserted.
    const older = await createLinkedResume(user.id, { name: "Older Resume" });
    const newer = await createLinkedResume(user.id, { name: "Newer Resume" });

    const response = await app.inject({
      method: "GET",
      url: "/resumes",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { resumes: unknown[] };
    expect(body.resumes).toHaveLength(2);
    expect(body.resumes).toEqual([
      {
        id: newer.id,
        name: "Newer Resume",
        fileName: "resume.pdf",
        contentType: "application/pdf",
        fileSize: Buffer.from("test resume bytes").length,
        // Not the user's first resume -- nothing auto-checks a second one.
        selectedForScoring: false,
        createdAt: newer.createdAt.toISOString(),
        // Ticket b16765a: a PDF is always formatSupported.
        formatSupported: true,
      },
      {
        id: older.id,
        name: "Older Resume",
        fileName: "resume.pdf",
        contentType: "application/pdf",
        fileSize: Buffer.from("test resume bytes").length,
        // The user's first resume, checked at link time (ticket 2d37e3f).
        selectedForScoring: true,
        createdAt: older.createdAt.toISOString(),
        formatSupported: true,
      },
    ]);
    // Never leaks the raw bytes.
    expect(JSON.stringify(body)).not.toContain("test resume bytes");
  });

  it("reports formatSupported: false for a resume of an unsupported content type (b16765a review fix 2)", async () => {
    // The adversarial review on b16765a found this field had ZERO route
    // coverage: hardcoding `formatSupported: true` in
    // toResumeSummaryResponse (src/resumes/routes.ts) left the full api
    // suite unchanged -- 1864 passed / 14 skipped either way. This test
    // is what makes that mutation fail: an image upload (a real,
    // supported-by-the-file-picker case -- upload does no content-type
    // validation, ticket b16765a's own notes) must come back false, not
    // true, so a hardcoded/dropped formatSupported is caught here.
    const app = buildApp({ logger: false });
    const user = await createUser("unsupported-format@example.com");
    const token = await signInAs(user.id);

    const resume = await createLinkedResume(user.id, {
      name: "Photo Of My Resume",
      fileName: "resume.png",
      contentType: "image/png",
    });

    const response = await app.inject({
      method: "GET",
      url: "/resumes",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { resumes: Array<{ id: string; formatSupported: boolean }> };
    const found = body.resumes.find((r) => r.id === resume.id);
    expect(found).toBeDefined();
    expect(found?.formatSupported).toBe(false);
  });

  it("never returns another user's resumes (ownership, tested with a real second user)", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("owner-a@example.com");
    const userB = await createUser("owner-b@example.com");
    const tokenB = await signInAs(userB.id);

    await createLinkedResume(userA.id, { name: "User A's Resume" });
    const ownResume = await createLinkedResume(userB.id, { name: "User B's Resume" });

    const response = await app.inject({
      method: "GET",
      url: "/resumes",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { resumes: { id: string; name: string }[] };
    expect(body.resumes).toHaveLength(1);
    expect(body.resumes[0].id).toBe(ownResume.id);
    expect(body.resumes[0].name).toBe("User B's Resume");
  });
});

describe("PATCH /resumes/:id", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${randomUUID()}`,
      payload: { name: "New Name" },
    });

    expect(response.statusCode).toBe(401);
  });

  it("rejects a malformed id with 400, not 404", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-id@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PATCH",
      url: "/resumes/not-a-valid-id",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: "New Name" },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_id");
  });

  it("404s an id that does not exist at all", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-such-resume@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${randomUUID()}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: "New Name" },
    });

    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("resume_not_found");
  });

  it("renames one of the user's own resumes, trimming the given name", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("renamer@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id, { name: "Old Name" });

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: "  Shiny New Name  " },
    });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { name: string }).name).toBe("Shiny New Name");

    const row = await pool.query<{ name: string }>("SELECT name FROM resumes WHERE id = $1", [
      resume.id,
    ]);
    expect(row.rows[0].name).toBe("Shiny New Name");
  });

  it("a SECOND user cannot rename the first user's resume -- 404s, and the resume's name is untouched", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("rename-owner@example.com");
    const userB = await createUser("rename-attacker@example.com");
    const tokenB = await signInAs(userB.id);
    const resume = await createLinkedResume(userA.id, { name: "Untouchable" });

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
      payload: { name: "Hijacked" },
    });

    // Same response as a wholly nonexistent id -- never a signal this
    // resume exists under someone else's account.
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("resume_not_found");

    const row = await pool.query<{ name: string }>("SELECT name FROM resumes WHERE id = $1", [
      resume.id,
    ]);
    expect(row.rows[0].name).toBe("Untouchable");
  });

  it("rejects a non-object body with 400", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-body@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id);

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      headers: { "content-type": "application/json" },
      payload: '"just a string"',
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_body");
  });

  it("rejects an empty name, naming the field, and leaves the stored name untouched", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("empty-name@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id, { name: "Keep Me" });

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: "" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid_name", message: "name must not be empty." });
    const row = await pool.query<{ name: string }>("SELECT name FROM resumes WHERE id = $1", [
      resume.id,
    ]);
    expect(row.rows[0].name).toBe("Keep Me");
  });

  it("rejects a whitespace-only name the same way as empty", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("whitespace-name@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id);

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: "   " },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { message: string }).message).toBe("name must not be empty.");
  });

  it("rejects a non-string name", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("number-name@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id);

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: 12345 },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { message: string }).message).toBe("name must be a string.");
  });

  it("rejects a name longer than MAX_RESUME_NAME_LENGTH", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("long-name@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id);

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: "a".repeat(MAX_RESUME_NAME_LENGTH + 1) },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { message: string }).message).toBe(
      `name must be at most ${MAX_RESUME_NAME_LENGTH} characters.`,
    );
  });

  // Ticket d76418e: the same lone-UTF-16-surrogate check every other
  // free-text field in this API has. A JSON "\ud800" escape is how a
  // client actually delivers one of these -- JSON.parse accepts it even
  // though it is not well-formed Unicode (unlike the multipart upload
  // route, a JSON body preserves it exactly; see
  // test/onboarding-resume.test.ts for why that check isn't exercised the
  // same way over multipart).
  it("rejects a lone UTF-16 surrogate with a clean 400, not a 500 or silent corruption", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("surrogate-name@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id, { name: "Original Name" });

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      headers: { "content-type": "application/json" },
      payload: '{"name": "resume \\ud800 name"}',
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { message: string }).message).toBe(
      "name must be valid Unicode text.",
    );
    const row = await pool.query<{ name: string }>("SELECT name FROM resumes WHERE id = $1", [
      resume.id,
    ]);
    expect(row.rows[0].name).toBe("Original Name");
  });

  it("accepts non-ASCII names", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("non-ascii-name@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id);

    const response = await app.inject({
      method: "PATCH",
      url: `/resumes/${resume.id}`,
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { name: "日本語のレジュメ" },
    });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { name: string }).name).toBe("日本語のレジュメ");
  });
});

describe("PUT /resumes/selected-for-scoring", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      payload: { resumeIds: [] },
    });

    expect(response.statusCode).toBe(401);
  });

  it("rejects a non-object body with 400", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-selection-body@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: ["not", "an", "object"],
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_body");
  });

  it("rejects resumeIds that isn't an array", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("non-array-ids@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: "not-an-array" },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_resume_ids");
  });

  it("rejects an array entry that isn't a valid resume id shape", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-id-shape@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: ["not-a-real-id"] },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_resume_ids");
  });

  it("selects up to MAX_SELECTED_RESUMES_FOR_SCORING resumes and reports them back as selected", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("select-three@example.com");
    const token = await signInAs(user.id);
    expect(MAX_SELECTED_RESUMES_FOR_SCORING).toBe(3);
    const r1 = await createLinkedResume(user.id, { name: "R1" });
    const r2 = await createLinkedResume(user.id, { name: "R2" });
    const r3 = await createLinkedResume(user.id, { name: "R3" });

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: [r1.id, r2.id, r3.id] },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { resumes: { id: string; selectedForScoring: boolean }[] };
    const byId = new Map(body.resumes.map((r) => [r.id, r.selectedForScoring]));
    expect(byId.get(r1.id)).toBe(true);
    expect(byId.get(r2.id)).toBe(true);
    expect(byId.get(r3.id)).toBe(true);
  });

  it("selecting a 4th resume fails at the API with an error that says the limit is 3", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("select-four@example.com");
    const token = await signInAs(user.id);
    const resumes = await Promise.all(
      [1, 2, 3, 4].map((n) => createLinkedResume(user.id, { name: `R${n}` })),
    );
    // Exactly ONE of the four is checked, whichever of these four
    // concurrent links won the race to be "the first" (ticket 2d37e3f
    // serialises them on the users row, so it cannot be two). Snapshotted
    // rather than hard-coded: the assertion below is "the rejected request
    // changed nothing", not "nothing was ever checked".
    const before = await selectionById(user.id);
    expect([...before.values()].filter(Boolean)).toHaveLength(1);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: resumes.map((r) => r.id) },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: string; message: string };
    expect(body.error).toBe("too_many_selected");
    expect(body.message).toContain("3");

    // A rejected request changes nothing.
    expect(await selectionById(user.id)).toEqual(before);
  });

  it("de-duplicates: the SAME id repeated 4 times is one distinct resume, not four, and is not rejected by the cap", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("dedup-ids@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: [resume.id, resume.id, resume.id, resume.id] },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { resumes: { id: string; selectedForScoring: boolean }[] };
    expect(body.resumes).toHaveLength(1);
    expect(body.resumes[0].selectedForScoring).toBe(true);
  });

  it("is a full REPLACE, not a merge: selecting a new set deselects whatever was selected before, including down to zero", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("full-replace@example.com");
    const token = await signInAs(user.id);
    const r1 = await createLinkedResume(user.id, { name: "R1" });
    const r2 = await createLinkedResume(user.id, { name: "R2" });
    const r3 = await createLinkedResume(user.id, { name: "R3" });

    await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: [r1.id, r2.id] },
    });

    const second = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: [r3.id] },
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as { resumes: { id: string; selectedForScoring: boolean }[] };
    const byId = new Map(secondBody.resumes.map((r) => [r.id, r.selectedForScoring]));
    expect(byId.get(r1.id)).toBe(false);
    expect(byId.get(r2.id)).toBe(false);
    expect(byId.get(r3.id)).toBe(true);

    const third = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: [] },
    });
    expect(third.statusCode).toBe(200);
    const thirdBody = third.json() as { resumes: { id: string; selectedForScoring: boolean }[] };
    expect(thirdBody.resumes.every((r) => r.selectedForScoring === false)).toBe(true);
  });

  it("a SECOND user cannot select the first user's resume -- 404s, and the first user's resume stays unselected", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("select-owner@example.com");
    const userB = await createUser("select-attacker@example.com");
    const tokenB = await signInAs(userB.id);
    const resumeA = await createLinkedResume(userA.id, { name: "A's Resume" });
    // UNSELECTED on purpose. Ticket 2d37e3f checks a user's first resume as
    // it links it, but `false` is the attack-sensitive state here: what B is
    // attempting is to make A's resume selected, so starting from `true`
    // would make a cross-user write indistinguishable from a blocked one at
    // the database level, and the assertion below could no longer fail.
    expect((await setSelectedResumesForScoring(userA.id, [])).ok).toBe(true);
    const before = await selectionById(userA.id);
    expect(before.get(resumeA.id)).toBe(false);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
      payload: { resumeIds: [resumeA.id] },
    });

    // Same posture as PATCH's ownership test: this id simply does not
    // exist for user B's own account.
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("resume_not_found");

    expect(await selectionById(userA.id)).toEqual(before);
  });

  it("mixing one OWNED id with one id belonging to another user rejects the whole request -- neither resume's selection changes", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("mixed-owner@example.com");
    const userB = await createUser("mixed-attacker@example.com");
    const tokenB = await signInAs(userB.id);
    const resumeA = await createLinkedResume(userA.id, { name: "A's Resume" });
    const resumeB = await createLinkedResume(userB.id, { name: "B's Resume" });
    // Both UNSELECTED on purpose, for the reason given in the test above:
    // `false` is the state a leaked cross-user write would visibly change,
    // and ticket 2d37e3f would otherwise leave each owner's first resume
    // already selected. B's own resume starts unselected too, so "the
    // whole request was rejected" means something for B's half as well.
    expect((await setSelectedResumesForScoring(userA.id, [])).ok).toBe(true);
    expect((await setSelectedResumesForScoring(userB.id, [])).ok).toBe(true);
    const beforeA = await selectionById(userA.id);
    const beforeB = await selectionById(userB.id);
    expect(beforeA.get(resumeA.id)).toBe(false);
    expect(beforeB.get(resumeB.id)).toBe(false);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
      payload: { resumeIds: [resumeA.id, resumeB.id] },
    });

    expect(response.statusCode).toBe(404);

    expect(await selectionById(userA.id)).toEqual(beforeA);
    expect(await selectionById(userB.id)).toEqual(beforeB);
  });

  it("404s a well-formed but entirely nonexistent resume id", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("nonexistent-select@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: [randomUUID()] },
    });

    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: string }).error).toBe("resume_not_found");
  });

  it("de-duplicates case-variant spellings of the SAME id before counting against the cap (opus review, ticket 63b9edb)", async () => {
    // UUID_PATTERN (src/resumes/routes.ts) is case-insensitive (`/i`), so
    // without lowercasing before `new Set()`, the identical resume sent
    // in two different case spellings survived as two "distinct" ids in
    // JS even though Postgres's `uuid` cast treats them as one row --
    // which could spuriously trip the 3-resume cap on what is actually
    // ONE resume selected twice. This reproduces the smallest case: a
    // SINGLE owned resume, sent once lowercase and once uppercase, must
    // be treated as one selection, not two, and must not 404 either (the
    // other half of the same bug: setSelectedResumesForScoring's own
    // ownership check compared array length against distinct-by-Postgres
    // ids, which also undercounted the JS side's "distinct" set).
    const app = buildApp({ logger: false });
    const user = await createUser("case-variant-ids@example.com");
    const token = await signInAs(user.id);
    const resume = await createLinkedResume(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: { resumeIds: [resume.id.toLowerCase(), resume.id.toUpperCase()] },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { resumes: { id: string; selectedForScoring: boolean }[] };
    expect(body.resumes).toHaveLength(1);
    expect(body.resumes[0].selectedForScoring).toBe(true);
  });

  it("de-duplicates case-variant spellings across MULTIPLE owned resumes without spuriously tripping the cap or 404ing", async () => {
    // The scenario opus review reproduced directly: four case-variant
    // spellings of two OWNED resumes (the same id repeated in a different
    // case) must resolve to exactly two distinct, successfully selected
    // resumes -- neither a false 400 "too many selected" (if the four
    // spellings were wrongly treated as four distinct resumes) nor a
    // false 404 (if the ownership check's distinct-id count disagreed
    // with Postgres's own case-insensitive one).
    const app = buildApp({ logger: false });
    const user = await createUser("multi-case-variant-ids@example.com");
    const token = await signInAs(user.id);
    const r1 = await createLinkedResume(user.id, { name: "R1" });
    const r2 = await createLinkedResume(user.id, { name: "R2" });

    const response = await app.inject({
      method: "PUT",
      url: "/resumes/selected-for-scoring",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        resumeIds: [
          r1.id.toLowerCase(),
          r1.id.toUpperCase(),
          r2.id.toLowerCase(),
          r2.id.toUpperCase(),
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { resumes: { id: string; selectedForScoring: boolean }[] };
    const byId = new Map(body.resumes.map((r) => [r.id, r.selectedForScoring]));
    expect(byId.get(r1.id)).toBe(true);
    expect(byId.get(r2.id)).toBe(true);
  });

  // ------------------------------------------------------------------------
  // Concurrency regression test (opus review, ticket 63b9edb): reproduces
  // the exact deadlock the reviewer found. setSelectedResumesForScoring
  // used to lock only the client-ordered subset named in `resumeIds`
  // (`SELECT ... WHERE id = ANY($1) ... FOR UPDATE`) before UPDATEing ALL
  // of the user's rows -- so two concurrent requests naming disjoint
  // subsets in opposite orders is a textbook lock-order inversion, and
  // the reviewer measured it directly: four concurrent PUTs for one user
  // with 6 resumes gave `[200, 200, 200, 500]`, the 500 being a genuine
  // Postgres `40P01 deadlock detected`. The fix locks the user's WHOLE row
  // set in one fixed order (`ORDER BY id`) every time -- see that
  // function's own comment in src/db/queries.ts.
  //
  // Repeated several times: a lock-ordering bug is a race, not a
  // deterministic failure. One lucky pass proves nothing either way --
  // this needs to survive several independent attempts to mean anything.
  // ------------------------------------------------------------------------
  it("concurrent PUTs for the same user, naming overlapping/disjoint subsets in opposite orders, never deadlock (opus review regression test)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("concurrent-select@example.com");
    const token = await signInAs(user.id);
    const resumes = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) => createLinkedResume(user.id, { name: `R${n}` })),
    );
    const ids = resumes.map((r) => r.id);

    const put = (resumeIds: string[]) =>
      app.inject({
        method: "PUT",
        url: "/resumes/selected-for-scoring",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { resumeIds },
      });

    for (let attempt = 0; attempt < 10; attempt++) {
      const responses = await Promise.all([
        put([ids[0], ids[1], ids[2]]),
        put([ids[3], ids[4], ids[5]]),
        put([ids[5], ids[4], ids[3]]),
        put([ids[2], ids[1], ids[0]]),
      ]);

      for (const response of responses) {
        expect(response.statusCode).toBe(200);
      }
    }
  }, 30_000);

  // ------------------------------------------------------------------------
  // The users-row lock (ticket f4cfe8d), and what this test does and does
  // not prove -- stated here because the honest answer is narrower than the
  // ticket's scope.
  //
  // The ORDER BY the test above pins fixed the order resumes rows are
  // LOCKED in. It did not close the gap between that lock and the UPDATE,
  // whose `WHERE user_id = $2` row set is not limited to what was locked.
  // The fable review of ticket 2d37e3f measured two consequences of that
  // gap: two concurrent calls for ONE user deadlock in 11 of 120 rounds
  // when a user-owned resumes row lands mid-transaction, and a PUT
  // selecting 3 resumes concurrent with a sign-in linking a 4th ends with
  // FOUR checked in 146 of 150 rounds. Both close because
  // setSelectedResumesForScoring now takes the users row first, which is
  // the one row every such pair has in common.
  //
  // WHAT IS ASSERTED HERE: that the call genuinely WAITS on that row --
  // the `expect(settled).toBeUndefined()` below is the discriminator, and
  // it fails immediately if the lock is removed from
  // src/db/queries.ts (verified by doing exactly that). Same shape, same
  // reason, as test/onboarding-resume.test.ts's own lock test for
  // linkPendingResumeToUser, whose lock this one has to match.
  //
  // WHAT IS NOT ASSERTED, and deliberately not faked: neither measured
  // race is reproduced. The deadlock needs a row inserted BETWEEN this
  // function's SELECT and its UPDATE, which cannot be orchestrated from
  // outside the function; and in this test's sequence the blocker's
  // auto-select statement takes its snapshot after the PUT has committed,
  // so under READ COMMITTED it correctly declines to check a fourth
  // whether the lock is there or not -- the final count below documents
  // the right outcome but does NOT discriminate. The probabilistic
  // versions (11/120, 146/150) would need hundreds of rounds to be
  // dependable and would flake under gate-run load, which
  // test/resume-upload.test.ts (ticket db21f9b) already demonstrates the
  // cost of. The wait is the mechanism; both races follow from it.
  // ------------------------------------------------------------------------
  it("WAITS on the user's row before locking any resume, so it serialises against sign-in's auto-select (ticket f4cfe8d)", async () => {
    const user = await createUser("users-row-lock@example.com");
    const existing = await Promise.all(
      [1, 2, 3].map((n) => createLinkedResume(user.id, { name: `R${n}` })),
    );
    // A fourth upload, still anonymous -- exactly what a concurrent sign-in
    // callback is about to link and auto-check.
    const pendingHash = `f4cfe8d-pending-${randomUUID()}`;
    await createAnonymousResumeUpload({
      correlationTokenHash: pendingHash,
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("test resume bytes"),
      name: "R4",
    });

    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      // Stands in for linkPendingResumeToUser's transaction, holding
      // exactly the lock it takes -- and exactly the one this function now
      // takes too.
      await blocker.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [user.id]);

      let settled: unknown;
      let failure: unknown;
      const pending = setSelectedResumesForScoring(
        user.id,
        existing.map((r) => r.id),
      );
      pending.then(
        (value) => {
          settled = value;
        },
        (err) => {
          failure = err;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(failure).toBeUndefined();
      // THE DISCRIMINATOR -- see the note above.
      expect(settled).toBeUndefined();

      // The sign-in callback links the 4th upload and auto-checks it if
      // nothing is checked yet (linkPendingResumeToUser's own statement),
      // then commits and releases the row.
      await blocker.query(
        `UPDATE resumes
            SET user_id = $1,
                selected_for_scoring = NOT EXISTS (
                  SELECT 1 FROM resumes already
                  WHERE already.user_id = $1 AND already.selected_for_scoring
                )
          WHERE correlation_token_hash = $2 AND user_id IS NULL`,
        [user.id, pendingHash],
      );
      await blocker.query("COMMIT");

      const result = await pending;
      expect(result.ok).toBe(true);
    } finally {
      await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }

    // The cap holds: the PUT's own UPDATE covers every row the user owns,
    // so the linked fourth ends up unchecked rather than making four.
    const checked = await pool.query<{ name: string }>(
      "SELECT name FROM resumes WHERE user_id = $1 AND selected_for_scoring ORDER BY name",
      [user.id],
    );
    expect(checked.rows.map((row) => row.name)).toEqual(["R1", "R2", "R3"]);
    expect(checked.rows.length).toBeLessThanOrEqual(MAX_SELECTED_RESUMES_FOR_SCORING);
  });
});

describe("schema drift guards (ticket 63b9edb, following 9758507's pattern)", () => {
  // Same reasoning as test/applications.test.ts's own "schema drift
  // guards" block: RESUME_SELECT/RESUME_COLUMNS (src/db/queries.ts) ties
  // the hand-written SELECT list to ResumeRow at COMPILE time (a
  // `satisfies Record<keyof ResumeRow, string>` check), which closes the
  // "added to ResumeRow, forgot the SELECT" direction -- but it says
  // nothing about whether the REAL, live `resumes` table actually has
  // every one of those columns, which is exactly the half of 9758507's
  // original bug a compile-time check cannot see (a migration could drop
  // or rename a column without anyone touching queries.ts).
  //
  // Opus review on ticket 63b9edb flagged that
  // test/migrate-resume-naming.test.ts's own coverage is NOT a substitute
  // for this: it is gated behind
  // `it.skipIf(!isThisMigrationCurrentlyNewest())`, so it stops running
  // the moment any LATER migration lands -- at which point RESUME_SELECT
  // (which, as of this ticket, feeds five query functions plus
  // mapResumeRow) would have NO ongoing runtime guard left at all. These
  // two tests run unconditionally, same as applications.test.ts's own.
  //
  // IMPORTANT: if a field is ever added to (or removed from)
  // ResumeRow/Resume, update BOTH of these tests' expected column lists.

  it("keeps the resumes table's real columns in sync with what RESUME_COLUMNS/ResumeRow assume, for the fields RESUME_SELECT covers", async () => {
    const result = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'resumes'`,
    );
    const actualColumns = result.rows.map((row) => row.column_name).sort();

    // Mirrors RESUME_COLUMNS in src/db/queries.ts -- not imported from
    // there on purpose (same reasoning as applications.test.ts's
    // identical note): an independent, hand-written list is the actual
    // check; importing the constant would make this tautological.
    const columnsCoveredByResumeSelect = [
      "id",
      "user_id",
      "name",
      "file_name",
      "content_type",
      "file_size",
      "selected_for_scoring",
      "created_at",
    ];

    // Deliberately EXCLUDED from RESUME_SELECT/ResumeRow -- read through
    // their own narrow, purpose-specific SELECTs instead (see
    // src/db/queries.ts's comment on RESUME_COLUMNS for why):
    //  - correlation_token_hash: never leaves the anonymous-upload/link
    //    flow (createAnonymousResumeUpload,
    //    findPendingResumeByCorrelationTokenHash, linkPendingResumeToUser).
    //  - file_bytes: the raw file content -- never returned through
    //    Resume/mapResumeRow at all (see Resume's own doc comment in
    //    src/db/types.ts).
    //  - suggested_titles / parsed_summary: resume ANALYSIS results
    //    (ticket c025609), read through findLatestResumeAnalysisForUser /
    //    saveResumeAnalysis / findUnanalyzedLinkedResumeFile, not through
    //    ResumeRow.
    const deliberatelyExcludedColumns = [
      "correlation_token_hash",
      "file_bytes",
      "suggested_titles",
      "parsed_summary",
    ];

    expect(actualColumns).toEqual(
      [...columnsCoveredByResumeSelect, ...deliberatelyExcludedColumns].sort(),
    );
  });

  it("returns every RESUME_SELECT field with its real value through listResumesForUser -- not a silently-undefined one (mutation-tested: fails if any column is dropped from RESUME_SELECT)", async () => {
    const user = await createUser("resume-drift-guard@example.com");
    const resume = await createLinkedResume(user.id, {
      name: "Drift Guard Resume",
      fileName: "drift-guard.pdf",
    });
    // A real, non-DEFAULT value for selected_for_scoring too -- its
    // column default is false, so leaving it there would not catch a
    // dropped column: `undefined` reads just as falsy as `false` does.
    const selected = await setSelectedResumesForScoring(user.id, [resume.id]);
    expect(selected.ok).toBe(true);

    const [row] = await listResumesForUser(user.id);
    expect(row).toEqual({
      id: resume.id,
      userId: user.id,
      name: "Drift Guard Resume",
      fileName: "drift-guard.pdf",
      contentType: "application/pdf",
      fileSize: Buffer.from("test resume bytes").length,
      selectedForScoring: true,
      createdAt: expect.any(Date),
    });
  });
});
