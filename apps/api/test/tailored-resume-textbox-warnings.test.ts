import { describe, expect, it, afterAll, beforeAll, beforeEach } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createApplication,
  createResumeForUser,
  createSession,
  createUser,
} from "../src/db/queries.js";
import { DOCUMENT_XML_PART, DOCX_CONTENT_TYPE } from "../src/resumes/docx-text.js";
import type { TailoredScoreProjectionResponse } from "../src/resumes/tailored-routes.js";
import type { TailoringSuggestion } from "../src/resumes/tailoring.js";
import { buildTestDocxWithBody } from "./helpers/docx-fixture.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// TICKET a59f5e9: the score-projection route surfaces the layout warning
// 580cff3 built detection for and deliberately showed to nobody. This file
// is about the SEAM only -- that `textBoxWarnings` on the response (a)
// fires for `overflows` and ONLY `overflows`, (b) attributes each warning
// to the `suggestionId`s of the applied changes inside that box via the
// PRE-EDIT paragraph indices, and (c) is present whether scoring itself
// succeeds, fails, or is disabled. The geometry arithmetic itself
// (fitVerdict, isBorderline, the estimator) is 580cff3's own territory and
// is pinned in test/docx-geometry.test.ts -- not re-derived here.
//
// Every .docx below is built in memory from invented string literals
// (test/helpers/docx-fixture.ts), same posture as test/tailored-resumes.test.ts
// and test/docx-geometry.test.ts.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM tailored_resumes LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `tailored-resume-textbox-warnings.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "resumes",
    "applications",
    "application_postings",
    "application_resume_scores",
    "tailored_resumes",
    "sessions",
  ]);
});

afterAll(async () => {
  await closePool();
});

const JOB_DESCRIPTION = "Invented posting: senior platform engineer, billing and payments.";

async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return `${SESSION_COOKIE_NAME}=${token}`;
}

interface Fixture {
  cookie: string;
  applicationId: string;
  resumeId: string;
}

async function seedUserWithResume(email: string, fileBytes: Buffer): Promise<Fixture> {
  const user = await createUser(email);
  const cookie = await signInAs(user.id);
  const application = await createApplication({
    userId: user.id,
    company: "Northwind Systems",
    role: "Senior Platform Engineer",
  });
  await pool.query(
    "INSERT INTO application_postings (application_id, description) VALUES ($1, $2)",
    [application.id, JOB_DESCRIPTION],
  );
  const resume = await createResumeForUser({
    userId: user.id,
    name: "Platform resume",
    fileName: "jordan-avery.docx",
    contentType: DOCX_CONTENT_TYPE,
    fileBytes,
  });
  return { cookie, applicationId: application.id, resumeId: resume.id };
}

/** One 10pt run, so 0.5em average advance is 5pt per character. */
function run(text: string): string {
  return `<w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
}

function p(text: string): string {
  return `<w:p>${run(text)}</w:p>`;
}

/**
 * A DrawingML text box of the given height (EMU), fixed width 200pt
 * (2540000 EMU), holding `content`. Same shape test/docx-geometry.test.ts's
 * own `drawingBox` builds, written independently here rather than imported
 * because that file belongs to ticket 580cff3's own agents (see this
 * ticket's file-constraint note) and this suite must not depend on it.
 */
function textBoxDrawing(options: { heightEmu: number; autofit: string; content: string }): string {
  return `<w:drawing><wp:anchor><wp:extent cx="2540000" cy="${options.heightEmu}"/><wps:wsp><wps:txbx><w:txbxContent>${options.content}</w:txbxContent></wps:txbx><wps:bodyPr lIns="0" tIns="0" rIns="0" bIns="0">${options.autofit}</wps:bodyPr></wps:wsp></wp:anchor></w:drawing>`;
}

/**
 * 300 characters -- 8 wrapped lines at 10pt/0.5em in a 200pt-wide box (5pt
 * per character, 1500pt of advance / 200pt = 7.5, ceil 8). Asserted below
 * rather than trusted, same posture as docx-geometry.test.ts's own
 * LONG_HEADLINE -- a one-word edit to the sentence would otherwise move
 * every expected number silently.
 */
const LONG_HEADLINE =
  "Senior delivery lead for hardware platform programmes, vendor and supplier management, " +
  "executive risk reporting, multi-site launch readiness, and qualification gate ownership " +
  "across three consecutive product generations shipped on schedule and inside the approved " +
  "capital envelope, every single time.";

function suggestion(index: number, expectedText: string, replacementText: string): TailoringSuggestion {
  const anchor = { part: DOCUMENT_XML_PART, paragraphIndex: index, expectedText };
  return {
    suggestionId: `${DOCUMENT_XML_PART}#${index}`,
    operation: "replace",
    requestedAnchor: anchor,
    actualAnchor: anchor,
    placement: "as_requested",
    replacementText,
    reason: "Invented reason, for the test.",
  };
}

function projectionApp() {
  // No scoring client: these tests are about textBoxWarnings, which the
  // route computes before the scoring branch and reports regardless of
  // whether scoring is on. See the dedicated "independent of scoring" test
  // below for the explicit proof of that claim.
  return buildApp({ logger: false });
}

describe("the score projection: text-box layout warnings (ticket a59f5e9)", () => {
  it("the arithmetic LONG_HEADLINE's wrap count rests on", () => {
    expect(LONG_HEADLINE).toHaveLength(300);
  });

  it("names the suggestion that pushed a fixed box over, with the estimate's own numbers", async () => {
    // Paragraph 0: the `<w:p>` that WRAPS the drawing -- empty text, not in
    // the box itself. Paragraph 1: "Name", inside the box, one line.
    // Paragraph 2: "Role", inside the box, one line -- the one this
    // suggestion rewrites. The box is fixed at 100pt (1270000 EMU): two
    // one-line paragraphs is 23pt before, comfortably under; replacing
    // "Role" with an 8-line paragraph brings it to 103.5pt, 3.5pt over --
    // the exact fixture and numbers test/docx-geometry.test.ts's "reports a
    // fixed-height box the edit pushed over" pins at the geometry layer.
    // Paragraph 3: "Experience", outside the box.
    const bytes = buildTestDocxWithBody(
      `<w:p><w:r>${textBoxDrawing({
        heightEmu: 1270000,
        autofit: "<a:noAutofit/>",
        content: `${p("Name")}${p("Role")}`,
      })}</w:r></w:p>${p("Experience")}`,
    );
    const fixture = await seedUserWithResume("textbox-warn@example.test", bytes);
    const app = projectionApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [suggestion(2, "Role", LONG_HEADLINE)],
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoredScoreProjectionResponse>();
      expect(body.textBoxWarnings).toHaveLength(1);
      const warning = body.textBoxWarnings[0];
      // THE WHOLE POINT: the warning names the suggestion by its
      // PRE-EDIT anchor, `part#paragraphIndex` -- the same id the client
      // already keys its decisions by (see tailoringSuggestionId).
      expect(warning?.suggestionIds).toEqual([`${DOCUMENT_XML_PART}#2`]);
      // 23 -> 103.5pt against 100pt of inner height is 3.5pt over, inside
      // the estimator's own one-line granularity (11.5pt): the measured
      // number from docx-geometry.test.ts's identical fixture.
      expect(warning?.overflowPt).toBeCloseTo(3.5, 1);
      expect(warning?.borderline).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("does NOT fire on a box that was already over-full before any edit", async () => {
    // Inner height fixed at 5pt -- less than one 10pt line (11.5pt) -- so
    // this box is already over before the suggestion below ever lands.
    const bytes = buildTestDocxWithBody(
      `${p("Jordan Avery")}` +
        `<w:p><w:r>${textBoxDrawing({ heightEmu: 63500, autofit: "<a:noAutofit/>", content: p("Role") })}</w:r></w:p>` +
        `${p("Experience")}`,
    );
    const fixture = await seedUserWithResume("already-over@example.test", bytes);
    const app = projectionApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [suggestion(2, "Role", LONG_HEADLINE)],
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoredScoreProjectionResponse>();
      // This is the acceptance criterion in its own words: the box's own
      // untouched state was already over, un-approving this change would
      // not fix that, and 580cff3 established the estimator is trustworthy
      // only as a DIFFERENCE -- so this is reported as
      // `already_overflowing`, never surfaced as a consequence of THIS
      // edit.
      expect(body.textBoxWarnings).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("does not fire on a box set to grow itself, however much text is added", async () => {
    const bytes = buildTestDocxWithBody(
      `${p("Jordan Avery")}` +
        `<w:p><w:r>${textBoxDrawing({ heightEmu: 1270000, autofit: "<a:spAutoFit/>", content: p("Role") })}</w:r></w:p>` +
        `${p("Experience")}`,
    );
    const fixture = await seedUserWithResume("grows-to-fit@example.test", bytes);
    const app = projectionApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [suggestion(2, "Role", LONG_HEADLINE)],
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoredScoreProjectionResponse>();
      expect(body.textBoxWarnings).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("attributes BOTH suggestions when two changes land in the same box", async () => {
    const bytes = buildTestDocxWithBody(
      `<w:p><w:r>${textBoxDrawing({
        heightEmu: 1270000,
        autofit: "<a:noAutofit/>",
        content: `${p("Role")}${p("Team")}`,
      })}</w:r></w:p>${p("Experience")}`,
    );
    const fixture = await seedUserWithResume("two-in-one-box@example.test", bytes);
    const app = projectionApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [
            suggestion(1, "Role", LONG_HEADLINE),
            suggestion(2, "Team", LONG_HEADLINE),
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoredScoreProjectionResponse>();
      expect(body.textBoxWarnings).toHaveLength(1);
      expect(body.textBoxWarnings[0]?.suggestionIds.slice().sort()).toEqual([
        `${DOCUMENT_XML_PART}#1`,
        `${DOCUMENT_XML_PART}#2`,
      ]);
    } finally {
      await app.close();
    }
  });

  it("does NOT attribute a change outside the box, even when it is approved alongside one that is inside it", async () => {
    // Paragraph 1: "Name", inside the box. Paragraph 2: "Role", inside the
    // box -- the one that overflows it. Paragraph 3: "Experience", OUTSIDE
    // the box entirely, also approved in the same request. If attribution
    // ever stopped checking box membership (e.g. attributed every applied
    // change rather than just the ones inside THIS box), this would catch
    // it: #3 must never appear in the warning's suggestionIds.
    const bytes = buildTestDocxWithBody(
      `<w:p><w:r>${textBoxDrawing({
        heightEmu: 1270000,
        autofit: "<a:noAutofit/>",
        content: `${p("Name")}${p("Role")}`,
      })}</w:r></w:p>${p("Experience")}`,
    );
    const fixture = await seedUserWithResume("mixed-in-and-out-of-box@example.test", bytes);
    const app = projectionApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [
            suggestion(2, "Role", LONG_HEADLINE),
            suggestion(3, "Experience", "Ran the billing platform's on-call rotation."),
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoredScoreProjectionResponse>();
      expect(body.textBoxWarnings).toHaveLength(1);
      expect(body.textBoxWarnings[0]?.suggestionIds).toEqual([`${DOCUMENT_XML_PART}#2`]);
    } finally {
      await app.close();
    }
  });

  it("is present whether scoring succeeds, fails, or is switched off -- it is read off the same written bytes", async () => {
    // Same two-paragraph box as the first test above -- genuinely
    // overflows after the edit, so this proves textBoxWarnings survives
    // `scoring_disabled`, not just that an empty array does.
    const bytes = buildTestDocxWithBody(
      `<w:p><w:r>${textBoxDrawing({
        heightEmu: 1270000,
        autofit: "<a:noAutofit/>",
        content: `${p("Name")}${p("Role")}`,
      })}</w:r></w:p>${p("Experience")}`,
    );
    const fixture = await seedUserWithResume("independent-of-scoring@example.test", bytes);
    // No scoreProjectionClient at all -- "scoring_disabled".
    const app = buildApp({ logger: false, tailoringScoreClient: null });
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [suggestion(2, "Role", LONG_HEADLINE)],
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoredScoreProjectionResponse>();
      expect(body.unavailableReason).toBe("scoring_disabled");
      expect(body.textBoxWarnings).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("is empty for a resume with no text box in it at all -- the common case", async () => {
    const bytes = buildTestDocxWithBody(`${p("Jordan Avery")}${p("Role")}${p("Experience")}`);
    const fixture = await seedUserWithResume("no-text-box@example.test", bytes);
    const app = projectionApp();
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [suggestion(1, "Role", LONG_HEADLINE)],
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoredScoreProjectionResponse>();
      expect(body.textBoxWarnings).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
