import type Anthropic from "@anthropic-ai/sdk";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createApplication,
  createResumeForUser,
  createSession,
  createUser,
  findTailoredScoreCeiling,
  saveJobScore,
  saveTailoredScoreCeiling,
} from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import { SCORING_MODEL } from "../src/matching/scoring.js";
import type { ApprovedTailoringChange } from "../src/resumes/docx-edit.js";
import { applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import {
  DOCUMENT_XML_PART,
  DOCX_CONTENT_TYPE,
  extractDocxParagraphs,
} from "../src/resumes/docx-text.js";
import type {
  ApprovedSuggestionInput,
  TailoredResumeResponse,
  TailoredScoreProjectionResponse,
  TailoringSuggestionsResponse,
} from "../src/resumes/tailored-routes.js";
import { STORED_PROJECTION_BASIS, suggestionFingerprint } from "../src/resumes/tailored-routes.js";
import type {
  TailoringInput,
  TailoringOutcome,
  TailoringSuggester,
  TailoringSuggestion,
} from "../src/resumes/tailoring.js";
import { buildTestDocx, buildTestDocxWithBody } from "./helpers/docx-fixture.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// THE TAILORED-RESUME ENDPOINTS (ticket e974eb6, epic 491aaa0): the seam
// between the suggestions engine, the .docx writer and `tailored_resumes`.
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements as test/db.test.ts's header.
//
// NO NETWORK AND NO SPEND. The engine is a hand-written fake
// TailoringSuggester, the same posture test/resume-tailoring.test.ts takes
// with the SDK client: what is under test here is the seam, not the model.
//
// Every .docx below is built in memory from invented string literals
// (test/helpers/docx-fixture.ts). Nothing is read from docx-samples/real,
// which holds real people's resumes and is gitignored.
//
// What this file is about, in order: the END-TO-END round trip (suggest,
// approve a strict subset, download a file where exactly those changed),
// the two design calls the ticket asks for (approving zero, and an anchor
// that went stale between the calls), the refusals-are-not-silence
// property, and OWNERSHIP -- which is this ticket's security property,
// because `tailored_resumes` has no user_id of its own.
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
      `tailored-resumes.test.ts needs a real, migrated Postgres (tailored_resumes table). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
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
    // Ticket 6809999's ceiling cache. TRUNCATE ... CASCADE already reaches
    // it through either parent; named explicitly so a reader can see it is
    // cleared between tests rather than having to work it out from the FKs.
    "tailored_resume_score_ceilings",
    "sessions",
  ]);
});

afterAll(async () => {
  await closePool();
});

/**
 * An invented resume with no nesting at all: one run per paragraph, so
 * "every other paragraph is byte-identical" can be checked on the RAW XML
 * rather than on extracted text. The nested shapes (text boxes,
 * mc:Fallback twins, tables, hyperlinks) are the writer's own territory and
 * are pinned in test/docx-round-trip.test.ts.
 */
const RESUME_PARAGRAPHS = [
  "Jordan Avery",
  "Staff Engineer with eight years on payment systems.",
  "Built the reconciliation service handling 40k transactions a day.",
  "Mentored four engineers through promotion.",
  "TypeScript, Postgres, Terraform",
];

const JOB_DESCRIPTION = "Invented posting: senior platform engineer, billing and payments.";

/**
 * RESUME_PARAGRAPHS's own text, verbatim (so an anchor built against the
 * ORIGINAL resume -- `suggestion(1, ...)`, say -- still matches), plus one
 * extra paragraph a tracked-change construct lives in. Ticket 5a9f908: the
 * whole-document refusal fires regardless of where the hazard sits, so this
 * deliberately puts it somewhere the approved change never touches.
 */
const RESUME_WITH_TRACKED_CHANGES = buildTestDocxWithBody(
  `${RESUME_PARAGRAPHS.map(
    (text) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`,
  ).join(
    "",
  )}<w:p><w:del w:id="1" w:author="A"><w:r><w:delText>Old title</w:delText></w:r></w:del></w:p>`,
);

/** Same idea, with a content control instead. */
const RESUME_WITH_CONTENT_CONTROL = buildTestDocxWithBody(
  `<w:sdt><w:sdtContent><w:p><w:r><w:t xml:space="preserve">Dropdown value</w:t></w:r></w:p></w:sdtContent></w:sdt>${RESUME_PARAGRAPHS.map(
    (text) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`,
  ).join("")}`,
);

function signedInApp(suggester: TailoringSuggester) {
  return buildApp({ logger: false, tailoringSuggester: suggester });
}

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
  userId: string;
  cookie: string;
  applicationId: string;
  resumeId: string;
}

async function seedUser(email: string): Promise<Fixture> {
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
    fileBytes: buildTestDocx(RESUME_PARAGRAPHS),
  });
  return { userId: user.id, cookie, applicationId: application.id, resumeId: resume.id };
}

/** One approvable change against paragraph `index`, as the engine builds them. */
function suggestion(index: number, replacementText: string): TailoringSuggestion {
  const anchor = {
    part: DOCUMENT_XML_PART,
    paragraphIndex: index,
    expectedText: RESUME_PARAGRAPHS[index],
  };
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

function fakeSuggester(outcome: TailoringOutcome): {
  suggester: TailoringSuggester;
  inputs: TailoringInput[];
} {
  const inputs: TailoringInput[] = [];
  return {
    inputs,
    suggester: {
      async suggest(input) {
        inputs.push(input);
        return outcome;
      },
    },
  };
}

/** A suggester that must never be called -- every pre-call refusal uses it. */
const neverCalled: TailoringSuggester = {
  async suggest() {
    throw new Error("the tailoring engine must not be called on this path");
  },
};

/** The paragraphs of word/document.xml, split where only one run per
 * paragraph makes the split exact. Used for the byte-identical check. */
function rawParagraphs(docx: Buffer): string[] {
  const xml = strFromU8(unzipSync(new Uint8Array(docx))[DOCUMENT_XML_PART]);
  return xml
    .split("</w:p>")
    .slice(0, -1)
    .map((piece) => `${piece.slice(piece.indexOf("<w:p"))}</w:p>`);
}

function parts(docx: Buffer): Record<string, string> {
  const files = unzipSync(new Uint8Array(docx));
  return Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, strFromU8(bytes)]));
}

const APPROVED_TEXT = new Map<number, string>([
  [1, "Staff Engineer with eight years on billing and payment systems."],
  [3, "Mentored four platform engineers through promotion."],
]);

describe("the round trip, end to end", () => {
  it("suggests, applies exactly the approved subset, and serves the file", async () => {
    const fixture = await seedUser("jordan@example.test");
    const offered = [
      suggestion(1, APPROVED_TEXT.get(1) as string),
      suggestion(2, "Built the billing reconciliation service handling 40k a day."),
      suggestion(3, APPROVED_TEXT.get(3) as string),
    ];
    const { suggester, inputs } = fakeSuggester({
      status: "suggested",
      positioning: "Payments-platform specialist, not a generalist",
      gaps: [],
      suggestions: offered,
      refusals: [],
    });
    const app = signedInApp(suggester);
    try {
      const suggested = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/suggestions`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId },
      });
      expect(suggested.statusCode).toBe(200);
      const set = suggested.json<TailoringSuggestionsResponse>();
      expect(set.status).toBe("suggested");
      expect(set.suggestions).toHaveLength(3);
      // THE STORY THE SET TELLS comes back with it (ticket 7bc03a9), so the
      // review UI can show the strategy above the cards. Everything below
      // this line is the proof that it is only a LABEL: a strict subset of
      // the same set still applies, on its own, with every other paragraph
      // byte-identical.
      expect(set.positioning).toBe("Payments-platform specialist, not a generalist");
      // The engine saw the stored resume's own handles and the stored
      // posting, which is the whole point of the extract step.
      expect(inputs[0].jobDescription).toBe(JOB_DESCRIPTION);
      expect(inputs[0].paragraphs.map((p) => p.text)).toEqual(RESUME_PARAGRAPHS);

      // A STRICT SUBSET: suggestion 2 is rejected by the user.
      const approved = set.suggestions.filter((s) => s.suggestionId !== `${DOCUMENT_XML_PART}#2`);
      const generated = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved },
      });
      expect(generated.statusCode).toBe(200);
      const record = generated.json<TailoredResumeResponse>();
      expect(record.fileName).toBe("jordan-avery-tailored.docx");
      expect(record.approvedChanges.map((c) => c.suggestionId)).toEqual([
        `${DOCUMENT_XML_PART}#1`,
        `${DOCUMENT_XML_PART}#3`,
      ]);
      // Both anchors and the placement flag are stored, which is what lets
      // a client say "this moved" (Nicole, 2026-12-17).
      expect(record.approvedChanges[0].placement).toBe("as_requested");
      expect(record.approvedChanges[0].requestedAnchor.paragraphIndex).toBe(1);
      expect(record.approvedChanges[0].actualAnchor.expectedText).toBe(RESUME_PARAGRAPHS[1]);

      const download = await app.inject({
        method: "GET",
        url: `/applications/${fixture.applicationId}/tailored-resume/file`,
        headers: { cookie: fixture.cookie },
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers["content-type"]).toBe(DOCX_CONTENT_TYPE);
      // Not the stored name (ticket 3387ba3): the stored name is constant
      // across every attempt against this resume, so the download instead
      // names the company and role the attempt was FOR.
      expect(download.headers["content-disposition"]).toContain(
        "Northwind-Systems-Senior-Platform-Engineer.docx",
      );

      const tailored = download.rawPayload;
      const original = buildTestDocx(RESUME_PARAGRAPHS);
      // EXACTLY the approved changes are present...
      const before = rawParagraphs(original);
      const after = rawParagraphs(tailored);
      expect(after).toHaveLength(before.length);
      for (let index = 0; index < before.length; index += 1) {
        const replacement = APPROVED_TEXT.get(index);
        if (replacement === undefined) {
          // ...and every other paragraph is byte-identical.
          expect(after[index]).toBe(before[index]);
        } else {
          expect(after[index]).not.toBe(before[index]);
          expect(after[index]).toContain(replacement);
        }
      }
      // The rejected suggestion's own paragraph is among the untouched
      // ones, named explicitly so this cannot pass by the subset being empty.
      expect(after[2]).toBe(before[2]);
      // No other part of the package was rewritten.
      const beforeParts = parts(original);
      const afterParts = parts(tailored);
      expect(Object.keys(afterParts).sort()).toEqual(Object.keys(beforeParts).sort());
      for (const name of Object.keys(beforeParts)) {
        if (name === DOCUMENT_XML_PART) continue;
        expect(afterParts[name]).toBe(beforeParts[name]);
      }

      // The source resume is untouched -- the writer is pure, and this
      // route never overwrites what it read (ticket 97f8a46's review).
      const stored = await pool.query<{ file_bytes: Buffer }>(
        "SELECT file_bytes FROM resumes WHERE id = $1",
        [fixture.resumeId],
      );
      expect(stored.rows[0].file_bytes.equals(original)).toBe(true);

      const record2 = await app.inject({
        method: "GET",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
      });
      expect(record2.statusCode).toBe(200);
      expect(record2.json<TailoredResumeResponse>().id).toBe(record.id);
    } finally {
      await app.close();
    }
  });
});

// --------------------------------------------------------------------------
// ONE STORY, STILL INDEPENDENTLY APPROVABLE (ticket 7bc03a9).
//
// The prompt now asks the model to pick a position and write every change
// to serve it. The constraint that must not move is that each change still
// stands alone: the user approves them one at a time and may approve ANY
// subset, so "serve one story" must never become "these changes only make
// sense together". The structural half of that is checkable here, without
// a model: a set of same-direction changes is applied in EVERY subset, and
// each one has to land cleanly, touch only its own paragraph and leave the
// rest of the document byte-identical.
//
// WHAT THIS DOES NOT PROVE: that the model's prose is coherent in a subset.
// It cannot -- the suggestions here are fixtures. What it does prove is
// that nothing in the machinery makes a subset invalid, which is why
// approving half of a leaning set yields a resume that leans less rather
// than one that is broken.
// --------------------------------------------------------------------------
describe("one story, any subset", () => {
  it("applies every subset of a same-direction set cleanly, touching only the approved paragraphs", () => {
    // All three lean the same way (payments/backend ownership) and not one
    // of them mentions, needs or sets up another.
    const story = new Map<number, string>([
      [1, "Staff Engineer with eight years owning payment and billing systems."],
      [2, "Owned the payment reconciliation service handling 40k transactions a day."],
      [3, "Mentored four engineers on the payments platform through promotion."],
    ]);
    const indices = [...story.keys()];
    const original = buildTestDocx(RESUME_PARAGRAPHS);
    const before = rawParagraphs(original);

    // Every subset, the empty one and the full one included: 2^3 = 8.
    for (let mask = 0; mask < 1 << indices.length; mask += 1) {
      const subset = indices.filter((_, bit) => (mask & (1 << bit)) !== 0);
      const changes: ApprovedTailoringChange[] = subset.map((index) => ({
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: index,
          expectedText: RESUME_PARAGRAPHS[index],
        },
        replacementText: story.get(index) as string,
      }));
      const written = applyApprovedTailoring(original, changes);

      expect(written.failure).toBeNull();
      // Not one change in the set needed any other change to be approved.
      expect(written.refused).toEqual([]);
      expect(written.applied.map((entry) => entry.paragraphIndex)).toEqual(subset);

      const after = rawParagraphs(written.bytes as Buffer);
      expect(after).toHaveLength(before.length);
      for (let index = 0; index < before.length; index += 1) {
        if (subset.includes(index)) {
          expect(after[index]).toContain(story.get(index) as string);
        } else {
          // Including the paragraphs of the changes NOT in this subset:
          // rejecting one leaves its paragraph exactly as the user wrote it.
          expect(after[index]).toBe(before[index]);
        }
      }
    }
  });
});

describe("approving zero changes", () => {
  it("generates nothing and says why, rather than storing a copy of the resume", async () => {
    const fixture = await seedUser("zero@example.test");
    const app = signedInApp(neverCalled);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: [] },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("no_changes_approved");

      // Nothing was written: an empty approval would otherwise store a row
      // that is byte-identical to the source and claims to be tailored.
      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
      const record = await app.inject({
        method: "GET",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
      });
      expect(record.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe("an anchor that went stale between the two calls", () => {
  it("refuses the whole generate and stores nothing", async () => {
    const fixture = await seedUser("stale@example.test");
    const app = signedInApp(neverCalled);
    try {
      const approved: ApprovedSuggestionInput[] = [
        suggestion(1, APPROVED_TEXT.get(1) as string),
        suggestion(3, APPROVED_TEXT.get(3) as string),
      ];
      // The resume is REPLACED between approving and generating. Paragraph
      // 3 still says what the anchor expects; paragraph 1 does not.
      const replaced = [...RESUME_PARAGRAPHS];
      replaced[1] = "Principal Engineer with nine years on payment systems.";
      await pool.query("UPDATE resumes SET file_bytes = $1 WHERE id = $2", [
        buildTestDocx(replaced),
        fixture.resumeId,
      ]);

      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved },
      });
      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.error).toBe("changes_refused");
      expect(body.refused).toEqual([
        {
          suggestionId: `${DOCUMENT_XML_PART}#1`,
          reason: "text_mismatch",
          part: DOCUMENT_XML_PART,
          paragraphIndex: 1,
        },
      ]);

      // Not applied blind, and not half-applied either: no row at all, so
      // the change that WOULD have worked did not ship on its own.
      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("rejects a suggestionId that does not match its own anchor", async () => {
    const fixture = await seedUser("mismatch@example.test");
    const app = signedInApp(neverCalled);
    try {
      const change = suggestion(1, APPROVED_TEXT.get(1) as string);
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          // The id of one change paired with the anchor of another is how a
          // stateless approval round trip could write the wrong paragraph.
          approved: [{ ...change, suggestionId: `${DOCUMENT_XML_PART}#3` }],
        },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("suggestion_id_mismatch");
      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
    } finally {
      await app.close();
    }
  });
});

// --------------------------------------------------------------------------
// TRACKED CHANGES AND CONTENT CONTROLS MUST BE REFUSED (ticket 5a9f908).
// Spike 7506927 named this a required constraint; nothing on `main` ever
// implemented it. These pin the HTTP-level wiring: both routes that touch
// the stored .docx (suggestions, which reads it via extractDocxParagraphs,
// and apply, which writes through applyApprovedTailoring) answer 409
// `resume_unreadable` with an ACTIONABLE message -- the ticket's own
// acceptance criterion -- and the suggestions route never spends the Opus
// call (`neverCalled` throws if it is).
// --------------------------------------------------------------------------
describe("tracked changes and content controls are refused (ticket 5a9f908)", () => {
  it("/suggestions refuses a resume with tracked changes before spending anything, with an actionable message", async () => {
    const fixture = await seedUser("hazard-suggest-tc@example.test");
    await pool.query("UPDATE resumes SET file_bytes = $1 WHERE id = $2", [
      RESUME_WITH_TRACKED_CHANGES,
      fixture.resumeId,
    ]);
    const app = signedInApp(neverCalled);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/suggestions`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId },
      });
      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.error).toBe("resume_unreadable");
      // Actionable: names the construct AND what to do about it in Word.
      expect(body.message).toContain("tracked changes");
      expect(body.message).toContain("Accept All");
      expect(body.message).toContain("re-upload");
    } finally {
      await app.close();
    }
  });

  it("/suggestions refuses a resume with a content control, with an actionable message", async () => {
    const fixture = await seedUser("hazard-suggest-cc@example.test");
    await pool.query("UPDATE resumes SET file_bytes = $1 WHERE id = $2", [
      RESUME_WITH_CONTENT_CONTROL,
      fixture.resumeId,
    ]);
    const app = signedInApp(neverCalled);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/suggestions`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId },
      });
      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.error).toBe("resume_unreadable");
      expect(body.message).toContain("content control");
      expect(body.message).toContain("re-upload");
    } finally {
      await app.close();
    }
  });

  it("the apply route (POST /tailored-resume) refuses a resume with tracked changes too -- the correctness boundary, not just the money-saving one", async () => {
    const fixture = await seedUser("hazard-apply-tc@example.test");
    const approved = [suggestion(1, APPROVED_TEXT.get(1) as string)];
    // Swapped in AFTER suggestions would have been requested, same shape as
    // "an anchor that went stale between the two calls" above -- this is
    // the scenario an upload-time-only check could never catch, because the
    // resume predates (or simply postdates) any such check.
    await pool.query("UPDATE resumes SET file_bytes = $1 WHERE id = $2", [
      RESUME_WITH_TRACKED_CHANGES,
      fixture.resumeId,
    ]);
    const app = signedInApp(neverCalled);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved },
      });
      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.error).toBe("resume_unreadable");
      expect(body.message).toContain("tracked changes");

      // Nothing was stored.
      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("the apply route refuses a resume with a content control too", async () => {
    const fixture = await seedUser("hazard-apply-cc@example.test");
    const approved = [suggestion(1, APPROVED_TEXT.get(1) as string)];
    await pool.query("UPDATE resumes SET file_bytes = $1 WHERE id = $2", [
      RESUME_WITH_CONTENT_CONTROL,
      fixture.resumeId,
    ]);
    const app = signedInApp(neverCalled);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved },
      });
      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.error).toBe("resume_unreadable");
      expect(body.message).toContain("content control");

      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
    } finally {
      await app.close();
    }
  });
});

describe("refusals are not silence", () => {
  it("distinguishes 'suggested nothing' from 'suggested changes we could not anchor'", async () => {
    const fixture = await seedUser("refusals@example.test");
    const anchor = {
      part: DOCUMENT_XML_PART,
      paragraphIndex: 99,
      expectedText: "A paragraph this resume does not have.",
    };
    const nothing = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: [],
        refusals: [],
      }).suggester,
    );
    const unanchorable = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: [],
        refusals: [
          { reason: "unresolvable_anchor", requestedAnchor: anchor },
          { reason: "ambiguous_anchor", requestedAnchor: anchor },
        ],
      }).suggester,
    );
    try {
      const url = `/applications/${fixture.applicationId}/tailored-resume/suggestions`;
      const payload = { resumeId: fixture.resumeId };
      const headers = { cookie: fixture.cookie };

      const quiet = await nothing.inject({ method: "POST", url, headers, payload });
      expect(quiet.statusCode).toBe(200);
      expect(quiet.json<TailoringSuggestionsResponse>().suggestions).toEqual([]);
      expect(quiet.json<TailoringSuggestionsResponse>().refusals).toEqual([]);

      const broken = await unanchorable.inject({ method: "POST", url, headers, payload });
      expect(broken.statusCode).toBe(200);
      const body = broken.json<TailoringSuggestionsResponse>();
      // Same empty suggestion list, a completely different event.
      expect(body.suggestions).toEqual([]);
      expect(body.refusals.map((r) => r.reason)).toEqual([
        "unresolvable_anchor",
        "ambiguous_anchor",
      ]);
    } finally {
      await nothing.close();
      await unanchorable.close();
    }
  });

  it("reports a skipped call as skipped, not as an empty suggestion set", async () => {
    const fixture = await seedUser("disabled@example.test");
    const app = signedInApp(fakeSuggester({ status: "skipped", reason: "disabled" }).suggester);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/suggestions`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<TailoringSuggestionsResponse>();
      expect(body.status).toBe("skipped");
      expect(body.skippedReason).toBe("disabled");
      // No call was made, so there is no story to show either.
      expect(body.positioning).toBeNull();
    } finally {
      await app.close();
    }
  });
});

describe("ownership", () => {
  it("never lets one user tailor against, or retrieve, another user's work", async () => {
    const owner = await seedUser("owner@example.test");
    const intruder = await seedUser("intruder@example.test");
    const offered = [suggestion(1, APPROVED_TEXT.get(1) as string)];
    const app = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: offered,
        refusals: [],
      }).suggester,
    );
    try {
      // The owner generates a real tailored resume first, so the GET
      // probes below are hitting a row that genuinely exists.
      const generated = await app.inject({
        method: "POST",
        url: `/applications/${owner.applicationId}/tailored-resume`,
        headers: { cookie: owner.cookie },
        payload: { resumeId: owner.resumeId, approved: offered },
      });
      expect(generated.statusCode).toBe(200);

      // Someone else's APPLICATION: 404 on all four routes, never a hint
      // that it exists under another account.
      for (const [method, url] of [
        ["POST", `/applications/${owner.applicationId}/tailored-resume/suggestions`],
        ["POST", `/applications/${owner.applicationId}/tailored-resume`],
        ["GET", `/applications/${owner.applicationId}/tailored-resume`],
        ["GET", `/applications/${owner.applicationId}/tailored-resume/file`],
      ] as const) {
        const response = await app.inject({
          method,
          url,
          headers: { cookie: intruder.cookie },
          ...(method === "POST"
            ? { payload: { resumeId: intruder.resumeId, approved: offered } }
            : {}),
        });
        expect(`${method} ${url} -> ${response.statusCode}`).toBe(`${method} ${url} -> 404`);
      }

      // Someone else's RESUME, against an application the caller does own:
      // also 404, and nothing is generated from bytes that are not theirs.
      for (const url of [
        `/applications/${intruder.applicationId}/tailored-resume/suggestions`,
        `/applications/${intruder.applicationId}/tailored-resume`,
      ]) {
        const response = await app.inject({
          method: "POST",
          url,
          headers: { cookie: intruder.cookie },
          payload: { resumeId: owner.resumeId, approved: offered },
        });
        expect(response.statusCode).toBe(404);
        expect(response.json().error).toBe("resume_not_found");
      }

      // The owner's row is still the only one, and still theirs.
      const rows = await pool.query<{ application_id: string }>(
        "SELECT application_id FROM tailored_resumes",
      );
      expect(rows.rows.map((row) => row.application_id)).toEqual([owner.applicationId]);
    } finally {
      await app.close();
    }
  });

  it("refuses to spend a call on an application with no stored posting", async () => {
    const user = await createUser("noposting@example.test");
    const cookie = await signInAs(user.id);
    const application = await createApplication({
      userId: user.id,
      company: "Northwind Systems",
      role: "Senior Platform Engineer",
    });
    const resume = await createResumeForUser({
      userId: user.id,
      name: "Platform resume",
      fileName: "jordan-avery.docx",
      contentType: DOCX_CONTENT_TYPE,
      fileBytes: buildTestDocx(RESUME_PARAGRAPHS),
    });
    const app = signedInApp(neverCalled);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${application.id}/tailored-resume/suggestions`,
        headers: { cookie },
        payload: { resumeId: resume.id },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("no_posting");
    } finally {
      await app.close();
    }
  });
});

// --------------------------------------------------------------------------
// THE SCORE PROJECTION (ticket 218d9d9): "if you accept all changes, this
// resume scores Y% instead of X%".
//
// NO NETWORK AND NO SPEND here either -- the scorer's SDK client is a
// hand-written fake (same posture as test/scoring.test.ts), which is also
// what makes the central property checkable: the fake can read the prompt
// and assert the model was handed the TAILORED wording. A projection that
// silently scored the unmodified resume would return a perfectly plausible
// number and be completely worthless, and nothing but the prompt's own
// content can tell the two apart from outside.
// --------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** A reply shaped like the real scoring API's. */
function scoringReply(matchScore: number): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: SCORING_MODEL,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          // The reply carries components, not a total (ticket 5d0c45f).
          // Four equal ones derive to exactly that value, so every
          // assertion in this file on the projected NUMBER still reads the
          // number the caller asked for.
          components: {
            skillsMatch: matchScore,
            experienceDepth: matchScore,
            domainFit: matchScore,
            keywordCoverage: matchScore,
          },
          rationale: "Invented rationale, for the test.",
          levelFit: "well_matched",
          levelFitNote: "",
          strengths: ["Payments"],
          gaps: [],
        }),
        citations: null,
      },
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as unknown as BetaMessage;
}

function fakeScoringClient(reply: BetaMessage | Error): {
  client: AnthropicMessagesClient;
  calls: CreateParams[];
} {
  const calls: CreateParams[] = [];
  return {
    calls,
    client: {
      beta: {
        messages: {
          async create(params) {
            calls.push(params);
            if (reply instanceof Error) throw reply;
            return reply;
          },
        },
      },
    },
  };
}

/**
 * A scoring client that answers DIFFERENTLY depending on which document it
 * was handed (ticket ff3402d), because the projection now makes two calls
 * and a fake with one canned answer cannot tell them apart.
 *
 * The discriminator is the prompt's own content: `APPROVED_TEXT.get(1)`
 * appears in the TAILORED document and nowhere in the original, and
 * RESUME_PARAGRAPHS[1] (the paragraph it replaced) appears in the original
 * and nowhere in the tailored one. So this is not a fake guessing at call
 * ORDER -- the two requests are issued concurrently and `allSettled` does
 * not promise the scorer sees them in any particular sequence.
 *
 * `baseline` and `tailored` may each be an Error, which is how the
 * one-half-failed cases are driven.
 */
function fakeTwoDocumentScoringClient(
  baseline: BetaMessage | Error,
  tailored: BetaMessage | Error,
): { client: AnthropicMessagesClient; calls: CreateParams[] } {
  const calls: CreateParams[] = [];
  return {
    calls,
    client: {
      beta: {
        messages: {
          async create(params) {
            calls.push(params);
            const prompt = promptText(params as CreateParams);
            const sawTailoredWording = prompt.includes(APPROVED_TEXT.get(1) as string);
            const sawOriginalWording = prompt.includes(RESUME_PARAGRAPHS[1]);
            // Neither or both would mean the route sent something this
            // test cannot reason about -- louder than a wrong number.
            if (sawTailoredWording === sawOriginalWording) {
              throw new Error(
                `scoring prompt matched neither document exactly (tailored=${sawTailoredWording}, original=${sawOriginalWording})`,
              );
            }
            const answer = sawTailoredWording ? tailored : baseline;
            if (answer instanceof Error) throw answer;
            return answer;
          },
        },
      },
    },
  };
}

/** A scoring client that must never be called -- every pre-call refusal
 * uses it, because each of those paths exists to avoid spending money. */
const neverScored: AnthropicMessagesClient = {
  beta: {
    messages: {
      async create() {
        throw new Error("the scorer must not be called on this path");
      },
    },
  },
};

/** Every `text` block of the one user message the scorer sent. */
function promptText(params: CreateParams): string {
  const content = params.messages[0].content;
  // `content` is optional on the SDK's message param. A message without one
  // carries no text blocks, so the empty string is the honest answer; every
  // caller here sends blocks, so this never fires.
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

/** An app with both halves wired: the suggestions engine and the scorer. */
function projectingApp(client: AnthropicMessagesClient | null) {
  return buildApp({
    logger: false,
    tailoringSuggester: neverCalled,
    tailoringScoreClient: client,
  });
}

async function storeScore(applicationId: string, resumeId: string, matchScore: number) {
  await saveJobScore(applicationId, resumeId, {
    matchScore,
    components: {
      skillsMatch: matchScore,
      experienceDepth: matchScore,
      domainFit: matchScore,
      keywordCoverage: matchScore,
    },
    rationale: "Invented stored rationale.",
    levelFit: "well_matched",
    levelFitNote: "",
    strengths: ["Payments"],
    gaps: [],
  });
}

/** Every suggestion the engine offered, as the client sends them back. */
const PROJECTED_SET = [
  suggestion(1, APPROVED_TEXT.get(1) as string),
  suggestion(3, APPROVED_TEXT.get(3) as string),
];

describe("the score projection", () => {
  it("scores the REAL tailored document, and pairs it with a freshly measured before number", async () => {
    const fixture = await seedUser("projection@example.test");
    // A stored row EXISTS and says something quite different from what the
    // scorer will say now. Under the pre-ff3402d design this 99 was the
    // "before" half of the banner.
    await storeScore(fixture.applicationId, fixture.resumeId, 99);
    const { client, calls } = fakeTwoDocumentScoringClient(scoringReply(61), scoringReply(78));
    const app = projectingApp(client);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: PROJECTED_SET },
      });
      expect(response.statusCode).toBe(200);
      const projection = response.json<TailoredScoreProjectionResponse>();
      // ======================================================
      // THE PIN (ticket ff3402d): THE BEFORE NUMBER IS NOT THE STORED ROW.
      // ======================================================
      // 61 is what the scorer said about the unmodified document in THIS
      // request. 99 is the stored `application_resume_scores` row, which
      // the route no longer reads. A route that went back to reading it
      // fails here with "expected 99 to be 61", not with a vague shape
      // complaint.
      //
      // IT IS THE DIVERGENT FIXTURE THAT DOES THAT, not the field rename.
      // Verified by mutation: reinstating the stored read behind the SAME
      // `baselineScore` name fails exactly here, with that text. The rename
      // is a compile-time tripwire (a lazy revert will not build) and
      // contributes nothing at runtime -- so 99 must stay far from any
      // number the fake scorer returns.
      expect(projection.baselineScore).toBe(61);
      expect(projection.baselineScore).not.toBe(99);
      expect(projection.projectedScore).toBe(78);
      expect(projection.unavailableReason).toBeNull();
      // TWO calls, deliberately -- this is the cost the ticket accepted.
      expect(calls).toHaveLength(2);

      // TICKET 5d0c45f: the projection INHERITS the component breakdown
      // from the one real scorer, on both sides. Both halves are needed for
      // the dialog's per-dimension before/after -- the thing a flat
      // 80% -> 80% headline cannot say -- so this asserts the pair, not
      // just that the field exists. The "before" components are now a
      // measurement too, so they must NOT be the stored row's four 99s.
      expect(projection.baselineComponents).toEqual({
        skillsMatch: 61,
        experienceDepth: 61,
        domainFit: 61,
        keywordCoverage: 61,
      });
      expect(projection.projectedComponents).toEqual({
        skillsMatch: 78,
        experienceDepth: 78,
        domainFit: 78,
        keywordCoverage: 78,
      });

      // THE PROPERTY THIS WHOLE TICKET RESTS ON: one call was handed the
      // TAILORED wording of every applied paragraph and none of the
      // original wording it replaced, and the OTHER was handed exactly the
      // reverse. Scoring the same document twice, or the unmodified one
      // twice, would produce perfectly plausible numbers that mean nothing.
      const prompts = calls.map(promptText);
      const tailoredPrompt = prompts.find((text) =>
        text.includes(APPROVED_TEXT.get(1) as string),
      ) as string;
      const originalPrompt = prompts.find(
        (text) => !text.includes(APPROVED_TEXT.get(1) as string),
      ) as string;
      expect(tailoredPrompt).toBeDefined();
      expect(originalPrompt).toBeDefined();
      for (const index of [1, 3]) {
        expect(tailoredPrompt).toContain(APPROVED_TEXT.get(index) as string);
        expect(tailoredPrompt).not.toContain(RESUME_PARAGRAPHS[index]);
        // ...and the baseline call saw the user's own words, untouched.
        expect(originalPrompt).toContain(RESUME_PARAGRAPHS[index]);
        expect(originalPrompt).not.toContain(APPROVED_TEXT.get(index) as string);
      }
      // Paragraphs nobody changed are still there in BOTH -- it is the
      // user's own resume that was scored, not a fragment of one.
      for (const prompt of [tailoredPrompt, originalPrompt]) {
        expect(prompt).toContain(RESUME_PARAGRAPHS[0]);
        expect(prompt).toContain(RESUME_PARAGRAPHS[2]);
        // ...and BOTH against the same stored posting, which is the other
        // half of "comparable".
        expect(prompt).toContain(JOB_DESCRIPTION);
        expect(prompt).toContain("Senior Platform Engineer");
      }

      // NO DOCUMENT IS STORED: the documents scored here only ever existed
      // in memory, and the stale stored score is left exactly as it was --
      // read-free, but also untouched. The projection is not a backfill.
      const tailored = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(tailored.rows).toHaveLength(0);
      // ONE NUMBER IS (ticket 6809999), and nothing else: the measured
      // ceiling, so the generate that may follow can freeze it onto the row
      // it creates. 78 is what the scorer just said about the all-edits
      // document -- the same number this response is returning as
      // `projectedScore`, not a second opinion about it.
      const ceilings = await pool.query<{
        ceiling_score: number;
        offered_suggestions: unknown;
      }>("SELECT ceiling_score, offered_suggestions FROM tailored_resume_score_ceilings");
      expect(ceilings.rows).toHaveLength(1);
      expect(ceilings.rows[0].ceiling_score).toBe(78);
      expect(ceilings.rows[0].ceiling_score).toBe(projection.projectedScore);
      // One opaque fingerprint per offered edit, and NOT the edits
      // themselves: this cache must never become a second copy of anyone's
      // resume. Every entry is a sha256 hex digest, and none of them
      // contains the wording it describes.
      const fingerprints = ceilings.rows[0].offered_suggestions as string[];
      expect(fingerprints).toHaveLength(PROJECTED_SET.length);
      for (const fingerprint of fingerprints) {
        expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
      }
      const asJson = JSON.stringify(ceilings.rows[0].offered_suggestions);
      for (const index of [1, 3]) {
        expect(asJson).not.toContain(APPROVED_TEXT.get(index) as string);
        expect(asJson).not.toContain(RESUME_PARAGRAPHS[index]);
      }
      const stored = await pool.query<{ match_score: number }>(
        "SELECT match_score FROM application_resume_scores",
      );
      expect(stored.rows.map((row) => row.match_score)).toEqual([99]);
    } finally {
      await app.close();
    }
  });

  it("measures a before number even when this pair has NEVER been scored, rather than reporting it absent", async () => {
    const fixture = await seedUser("noscore@example.test");
    const { client, calls } = fakeTwoDocumentScoringClient(scoringReply(66), scoringReply(74));
    const app = projectingApp(client);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: PROJECTED_SET },
      });
      expect(response.statusCode).toBe(200);
      const projection = response.json<TailoredScoreProjectionResponse>();
      // THE CASE THAT USED TO RETURN null AND NOW DOES NOT. "Never scored"
      // was the absence of an `application_resume_scores` row; the before
      // number no longer comes from one, so this user gets a real
      // comparison on their first tailoring instead of a lone number.
      expect(projection.baselineScore).toBe(66);
      expect(projection.baselineComponents).toEqual({
        skillsMatch: 66,
        experienceDepth: 66,
        domainFit: 66,
        keywordCoverage: 66,
      });
      expect(projection.projectedScore).toBe(74);
      expect(projection.projectedComponents).toEqual({
        skillsMatch: 74,
        experienceDepth: 74,
        domainFit: 74,
        keywordCoverage: 74,
      });
      expect(calls).toHaveLength(2);
      // Still no row afterwards -- the projection writes nothing, and a
      // measured baseline is not a cheap way to backfill the dashboard.
      const stored = await pool.query("SELECT 1 FROM application_resume_scores");
      expect(stored.rows).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("degrades to no number when the scoring call fails, leaving the suggestions approvable", async () => {
    const fixture = await seedUser("degrade@example.test");
    await storeScore(fixture.applicationId, fixture.resumeId, 55);
    const { client, calls } = fakeScoringClient(new Error("scoring API is down"));
    const app = projectingApp(client);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: PROJECTED_SET },
      });
      // NOT an error status: a missing projection is an absent number, not
      // a failed request the user has to act on.
      expect(response.statusCode).toBe(200);
      const projection = response.json<TailoredScoreProjectionResponse>();
      expect(projection.projectedScore).toBeNull();
      // Null together with the number -- a "ready" client state that
      // promised components it did not have would be a crash in the
      // before/after block, not a missing caption.
      expect(projection.projectedComponents).toBeNull();
      expect(projection.unavailableReason).toBe("scoring_failed");
      // BOTH halves failed here (the fake throws for every call), so there
      // is no before number either -- and crucially it is NOT the stored 55
      // reappearing as a consolation prize. A number that survives a total
      // scoring outage is a number that was not measured.
      expect(projection.baselineScore).toBeNull();
      expect(projection.baselineComponents).toBeNull();
      expect(calls).toHaveLength(2);

      // THE POINT: the suggestions this projection described are still
      // fully approvable. Not a gate.
      const generated = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: PROJECTED_SET },
      });
      expect(generated.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("keeps the projection when only the BASELINE call fails, and does not call that a failed projection", async () => {
    const fixture = await seedUser("half-degrade@example.test");
    const { client, calls } = fakeTwoDocumentScoringClient(
      new Error("the baseline call is the one that died"),
      scoringReply(77),
    );
    const app = projectingApp(client);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: PROJECTED_SET },
      });
      expect(response.statusCode).toBe(200);
      const projection = response.json<TailoredScoreProjectionResponse>();
      // The surviving half survives. `allSettled`, not `all`: `all` would
      // have rejected the pair on the baseline's rejection and thrown away
      // a projection the user had already paid for.
      expect(projection.projectedScore).toBe(77);
      expect(projection.projectedComponents).not.toBeNull();
      expect(projection.baselineScore).toBeNull();
      expect(projection.baselineComponents).toBeNull();
      // AND IT IS NOT REPORTED AS A FAILED PROJECTION. `unavailableReason`
      // is about `projectedScore` alone -- a client told "scoring_failed"
      // here would hide the number it is holding.
      expect(projection.unavailableReason).toBeNull();
      expect(calls).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it("reports scoring as disabled, with no call, when there is no API key", async () => {
    const fixture = await seedUser("disabled@example.test");
    await storeScore(fixture.applicationId, fixture.resumeId, 48);
    const app = projectingApp(null);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: PROJECTED_SET },
      });
      expect(response.statusCode).toBe(200);
      const projection = response.json<TailoredScoreProjectionResponse>();
      expect(projection.projectedScore).toBeNull();
      expect(projection.projectedComponents).toBeNull();
      expect(projection.unavailableReason).toBe("scoring_disabled");
      // NO BEFORE NUMBER EITHER, with scoring switched off -- and
      // specifically not the stored 48, which is sitting right there in
      // the database. Returning it would put a number on screen that no
      // measurement in this request produced.
      expect(projection.baselineScore).toBeNull();
      expect(projection.baselineComponents).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("refuses a stale set before spending anything, rather than scoring a document nobody can be given", async () => {
    const fixture = await seedUser("stale@example.test");
    const app = projectingApp(neverScored);
    try {
      const stale = {
        ...suggestion(1, "Rewritten for billing systems."),
        actualAnchor: {
          part: DOCUMENT_XML_PART,
          paragraphIndex: 1,
          expectedText: "Text this resume has never contained.",
        },
      };
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: [stale] },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("changes_refused");
      expect(response.json().refused[0].reason).toBe("text_mismatch");
    } finally {
      await app.close();
    }
  });

  it("never lets one user project against another user's application or resume", async () => {
    const owner = await seedUser("owner-projection@example.test");
    const intruder = await seedUser("intruder-projection@example.test");
    await storeScore(owner.applicationId, owner.resumeId, 91);
    const app = projectingApp(neverScored);
    try {
      // Someone else's APPLICATION: the same 404 as every other route
      // here, and no scoring call -- not even one that would have leaked
      // the owner's score back.
      const otherApplication = await app.inject({
        method: "POST",
        url: `/applications/${owner.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: intruder.cookie },
        payload: { resumeId: intruder.resumeId, approved: PROJECTED_SET },
      });
      expect(otherApplication.statusCode).toBe(404);
      expect(otherApplication.json().error).toBe("application_not_found");

      // Someone else's RESUME, against an application the caller does own:
      // 404, and no number built from bytes that are not theirs.
      const otherResume = await app.inject({
        method: "POST",
        url: `/applications/${intruder.applicationId}/tailored-resume/score-projection`,
        headers: { cookie: intruder.cookie },
        payload: { resumeId: owner.resumeId, approved: PROJECTED_SET },
      });
      expect(otherResume.statusCode).toBe(404);
      expect(otherResume.json().error).toBe("resume_not_found");
    } finally {
      await app.close();
    }
  });
});

// --------------------------------------------------------------------------
// INSERTION THROUGH THE REAL FLOW (ticket 63dc09e). The engine may now
// propose a NEW paragraph as well as a rewording, and this is the proof that
// an approved one reaches the user's actual .docx through these routes
// rather than through a spike's script.
// --------------------------------------------------------------------------

/** One approvable INSERTION after paragraph `index`, as the engine builds them. */
function insertion(index: number, insertedText: string): TailoringSuggestion {
  const anchor = {
    part: DOCUMENT_XML_PART,
    paragraphIndex: index,
    expectedText: RESUME_PARAGRAPHS[index],
  };
  return {
    // The id does not name the operation: one change per paragraph, whichever
    // kind it is (src/resumes/tailoring.ts header, point 1).
    suggestionId: `${DOCUMENT_XML_PART}#${index}`,
    operation: "insert_after",
    requestedAnchor: anchor,
    actualAnchor: anchor,
    placement: "as_requested",
    insertedText,
    reason: "Invented reason, for the test.",
  };
}

const INSERTED_TEXT = "Ran the billing platform's on-call rotation for three years.";

// --------------------------------------------------------------------------
// THE OFFERED-EDITS CEILING (ticket 6809999): the one number this flow used
// to measure and throw away.
//
// Nicole: "I think we should put the score that they would have gotten if
// they accepted all of the edits that we offered. And we should save that.
// And then when we're in ApplyBot, it'll know a close enough score."
//
// THE PROPERTY EVERY TEST BELOW IS ABOUT: the stored number must never be
// readable as a measurement of the file it sits beside.
// `tailored_resumes.match_score` is the field that would mean that, it has
// never been written, and this ticket pins that it stays unwritten -- so the
// ceiling lands in `offered_edits_ceiling_score`, a differently-named column
// whose name and comment say it is a ceiling over the OFFERED edits.
//
// AND IT COSTS NOTHING. The generate route still makes no scoring call: the
// number is the one the score-projection request already paid for. Several
// tests below assert the call COUNT for exactly that reason -- a third call
// is the cost Nicole declined, and it would not otherwise show up in any
// assertion about the number itself.
// --------------------------------------------------------------------------

/** Every tailored_resumes row's two score columns, in insertion order. */
async function storedScoreColumns(): Promise<
  { match_score: number | null; offered_edits_ceiling_score: number | null }[]
> {
  const result = await pool.query<{
    match_score: number | null;
    offered_edits_ceiling_score: number | null;
  }>("SELECT match_score, offered_edits_ceiling_score FROM tailored_resumes ORDER BY created_at");
  return result.rows;
}

async function ceilingRowCount(): Promise<number> {
  const result = await pool.query("SELECT 1 FROM tailored_resume_score_ceilings");
  return result.rows.length;
}

async function project(
  app: Awaited<ReturnType<typeof projectingApp>>,
  fixture: Fixture,
  approved: TailoringSuggestion[],
): Promise<TailoredScoreProjectionResponse> {
  const response = await app.inject({
    method: "POST",
    url: `/applications/${fixture.applicationId}/tailored-resume/score-projection`,
    headers: { cookie: fixture.cookie },
    payload: { resumeId: fixture.resumeId, approved },
  });
  expect(response.statusCode).toBe(200);
  return response.json<TailoredScoreProjectionResponse>();
}

async function generate(
  app: Awaited<ReturnType<typeof projectingApp>>,
  fixture: Fixture,
  approved: TailoringSuggestion[],
): Promise<TailoredResumeResponse> {
  const response = await app.inject({
    method: "POST",
    url: `/applications/${fixture.applicationId}/tailored-resume`,
    headers: { cookie: fixture.cookie },
    payload: { resumeId: fixture.resumeId, approved },
  });
  expect(response.statusCode).toBe(200);
  return response.json<TailoredResumeResponse>();
}

describe("the offered-edits ceiling (ticket 6809999)", () => {
  it("freezes the measured ceiling onto the generated row, and still never writes match_score", async () => {
    const fixture = await seedUser("ceiling@example.test");
    const { client, calls } = fakeTwoDocumentScoringClient(scoringReply(61), scoringReply(78));
    const app = projectingApp(client);
    try {
      const projection = await project(app, fixture, PROJECTED_SET);
      expect(projection.projectedScore).toBe(78);
      expect(calls).toHaveLength(2);

      const generated = await generate(app, fixture, PROJECTED_SET);

      // THE NUMBER IS THE ONE THAT WAS MEASURED, not a re-derivation of it.
      // 78 is what the scorer said about the all-edits document in the
      // projection request above; 61 is what it said about the untouched
      // resume. Asserting it is NOT 61 is what catches a wiring that stored
      // the baseline half instead -- both are real numbers from this flow,
      // so a shape-only assertion would pass on the wrong one.
      expect(generated.offeredEditsCeilingScore).toBe(78);
      expect(generated.offeredEditsCeilingScore).not.toBe(61);
      expect(generated.offeredEditsCeilingScore).toBe(projection.projectedScore);

      // ==================================================================
      // THE HONESTY PROPERTY, PINNED: match_score IS STILL NEVER WRITTEN.
      // ==================================================================
      // It is the column that would mean "this file, scored", and nothing
      // in this app has ever written it (ticket e974eb6's gap). A change
      // that wrote the ceiling there -- the obvious, wrong way to satisfy
      // Nicole's ask -- fails HERE, on the database row, not on a response
      // field a route could still be shaping by hand.
      expect(generated.matchScore).toBeNull();
      expect(await storedScoreColumns()).toEqual([
        { match_score: null, offered_edits_ceiling_score: 78 },
      ]);

      // NO THIRD SCORING CALL. Generating spent nothing: still the two
      // calls the projection made, which is the entire reason this is a
      // ceiling rather than a measurement of the produced file.
      expect(calls).toHaveLength(2);

      // And the GET route reports the same pair, so a consumer reading the
      // stored attempt (0c08b43's path) sees what the generate returned.
      const fetched = await app.inject({
        method: "GET",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
      });
      expect(fetched.statusCode).toBe(200);
      const record = fetched.json<TailoredResumeResponse>();
      expect(record.offeredEditsCeilingScore).toBe(78);
      expect(record.matchScore).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("keeps the ceiling when the user accepts only a SUBSET -- the case where it overstates the file", async () => {
    const fixture = await seedUser("subset-ceiling@example.test");
    const { client, calls } = fakeTwoDocumentScoringClient(scoringReply(61), scoringReply(78));
    const app = projectingApp(client);
    try {
      // Projected over BOTH offered edits...
      await project(app, fixture, PROJECTED_SET);
      // ...generated from ONE of them. This is the ordinary case, not an
      // edge: the review UI exists so a user can un-approve cards.
      const generated = await generate(app, fixture, [PROJECTED_SET[0]]);

      // THE DELIBERATE OVERSTATEMENT, which is the whole trade Nicole made
      // on cost: this file contains one of the two edits the 78 was
      // measured over, so 78 is a best case for it and not its score. The
      // alternative -- measuring this document -- is one more SCORING_MODEL
      // call per generate, which she declined. Still two calls:
      expect(generated.offeredEditsCeilingScore).toBe(78);
      expect(calls).toHaveLength(2);
      expect(generated.matchScore).toBeNull();
      expect(generated.approvedChanges).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("stores NO ceiling when an approved change is not one the ceiling was measured over", async () => {
    const fixture = await seedUser("stale-ceiling@example.test");
    const { client } = fakeTwoDocumentScoringClient(scoringReply(61), scoringReply(78));
    const app = projectingApp(client);
    try {
      // Projected over paragraph 1 rewritten ONE way...
      await project(app, fixture, [suggestion(1, APPROVED_TEXT.get(1) as string)]);
      expect(await ceilingRowCount()).toBe(1);

      // ...generated with paragraph 1 rewritten a DIFFERENT way. Note the
      // suggestionId is IDENTICAL in both requests (`word/document.xml#1`,
      // derived from the anchor), so an implementation that keyed the
      // check on the id alone would happily copy the 78 onto a file built
      // from text it never scored. The fingerprint covers the replacement
      // text, which is what makes this a real check.
      const generated = await generate(app, fixture, [
        suggestion(1, "A completely different rewrite of the same paragraph, invented here."),
      ]);

      // The file is produced -- an absent ceiling costs a label, never the
      // thing the user asked for.
      expect(generated.id).toBeTruthy();
      expect(generated.offeredEditsCeilingScore).toBeNull();
      expect(await storedScoreColumns()).toEqual([
        { match_score: null, offered_edits_ceiling_score: null },
      ]);
      // The measured ceiling is still on record for the pair; it was
      // refused for THIS file, not deleted.
      expect(await ceilingRowCount()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("generating without ever asking for a projection stores no ceiling, and is not an error", async () => {
    const fixture = await seedUser("no-projection@example.test");
    // `neverCalled` throws if the suggester runs; there is no scoring
    // client at all on this app, which is the point: generating has never
    // needed one and still does not.
    const app = signedInApp(neverCalled);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: PROJECTED_SET },
      });
      expect(response.statusCode).toBe(200);
      const generated = response.json<TailoredResumeResponse>();
      expect(generated.offeredEditsCeilingScore).toBeNull();
      expect(generated.matchScore).toBeNull();
      expect(await ceilingRowCount()).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("records no ceiling when the projection's scoring call failed, so no number is invented later", async () => {
    const fixture = await seedUser("failed-ceiling@example.test");
    const { client } = fakeScoringClient(new Error("scoring API is down"));
    const app = projectingApp(client);
    try {
      const projection = await project(app, fixture, PROJECTED_SET);
      expect(projection.projectedScore).toBeNull();
      expect(projection.unavailableReason).toBe("scoring_failed");
      // NO ROW, rather than a row with a null score: the absence of a row
      // is how "no ceiling" is said, so there is no null case for the
      // generate path to misread.
      expect(await ceilingRowCount()).toBe(0);

      const generated = await generate(app, fixture, PROJECTED_SET);
      expect(generated.offeredEditsCeilingScore).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("records no ceiling when scoring is switched off entirely", async () => {
    const fixture = await seedUser("disabled-ceiling@example.test");
    const app = projectingApp(null);
    try {
      const projection = await project(app, fixture, PROJECTED_SET);
      expect(projection.unavailableReason).toBe("scoring_disabled");
      expect(await ceilingRowCount()).toBe(0);
      const generated = await generate(app, fixture, PROJECTED_SET);
      expect(generated.offeredEditsCeilingScore).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("is scoped to its owner in SQL, not merely by the route's 404", async () => {
    // `tailored_resume_score_ceilings` has no user_id of its own -- a row
    // belongs to a user through BOTH parents, exactly like
    // `tailored_resumes` -- so the ownership filter lives in the query, and
    // this exercises it directly rather than through a route that would
    // 404 first for its own reasons.
    const mine = await seedUser("ceiling-owner@example.test");
    const theirs = await seedUser("ceiling-stranger@example.test");

    const fingerprints = ["a".repeat(64)];
    expect(
      await saveTailoredScoreCeiling({
        userId: mine.userId,
        applicationId: mine.applicationId,
        resumeId: mine.resumeId,
        ceilingScore: 71,
        offeredSuggestions: fingerprints,
      }),
    ).toBe(true);

    // The stranger cannot WRITE onto my pair...
    expect(
      await saveTailoredScoreCeiling({
        userId: theirs.userId,
        applicationId: mine.applicationId,
        resumeId: mine.resumeId,
        ceilingScore: 99,
        offeredSuggestions: fingerprints,
      }),
    ).toBe(false);
    // ...and cannot READ it either.
    expect(
      await findTailoredScoreCeiling(theirs.userId, mine.applicationId, mine.resumeId),
    ).toBeNull();
    // Nor can a pair be mixed across owners: my application with their
    // resume is not a pair either of us owns.
    expect(
      await saveTailoredScoreCeiling({
        userId: mine.userId,
        applicationId: mine.applicationId,
        resumeId: theirs.resumeId,
        ceilingScore: 99,
        offeredSuggestions: fingerprints,
      }),
    ).toBe(false);

    // Mine is intact and unchanged by any of the refused writes -- 71, not
    // the 99 the stranger tried to put there.
    expect(await findTailoredScoreCeiling(mine.userId, mine.applicationId, mine.resumeId)).toEqual({
      ceilingScore: 71,
      offeredSuggestions: fingerprints,
    });
    expect(await ceilingRowCount()).toBe(1);
  });

  it("re-projecting replaces the pair's ceiling in place rather than accumulating rows", async () => {
    const fixture = await seedUser("reproject-ceiling@example.test");
    const first = fakeTwoDocumentScoringClient(scoringReply(61), scoringReply(70));
    const second = fakeTwoDocumentScoringClient(scoringReply(61), scoringReply(84));
    const appOne = projectingApp(first.client);
    try {
      await project(appOne, fixture, PROJECTED_SET);
    } finally {
      await appOne.close();
    }
    const appTwo = projectingApp(second.client);
    try {
      await project(appTwo, fixture, PROJECTED_SET);
      expect(await ceilingRowCount()).toBe(1);
      // The NEWER measurement is the one a generate picks up. Both are real
      // numbers from this flow, so this fails loudly if the upsert were
      // written as an insert-or-ignore.
      const generated = await generate(appTwo, fixture, PROJECTED_SET);
      expect(generated.offeredEditsCeilingScore).toBe(84);
    } finally {
      await appTwo.close();
    }
  });

  it("describes which suggestion set gets scored in ONE place", () => {
    // Ticket 6809999 asks for the choice to be a single, commented decision
    // point rather than something smeared across the code, because Nicole
    // may want the other answer once she has used this. This asserts what
    // today's answer IS -- so flipping it is a deliberate act that fails a
    // test naming the cost, not a quiet edit.
    //
    // THE COST AT THE SWITCH: "approved_edits_only" means scoring the
    // document the user actually approved, which is a DIFFERENT document
    // from the one already scored and therefore one additional
    // SCORING_MODEL call on every generate. See STORED_PROJECTION_BASIS's
    // own comment in src/resumes/tailored-routes.ts.
    expect(STORED_PROJECTION_BASIS).toBe("all_offered_edits");
  });

  it("fingerprints the edit, not its label: the same text under a different reason is the same edit", () => {
    // What a fingerprint covers is exactly what determines the document --
    // operation, actual anchor, new text -- and nothing cosmetic. A client
    // that worded `reason` differently between the two requests must not
    // lose a perfectly good ceiling over it.
    const base = suggestion(1, APPROVED_TEXT.get(1) as string) as ApprovedSuggestionInput;
    const reworded: ApprovedSuggestionInput = {
      ...base,
      reason: "An entirely different explanation, invented for this test.",
    };
    expect(suggestionFingerprint(reworded)).toBe(suggestionFingerprint(base));

    // ...but the TEXT is covered, which is the property the staleness
    // check above depends on.
    const retexted = suggestion(
      1,
      "Different replacement text entirely.",
    ) as ApprovedSuggestionInput;
    expect(suggestionFingerprint(retexted)).not.toBe(suggestionFingerprint(base));
    expect(retexted.suggestionId).toBe(base.suggestionId);

    // ...as is which paragraph it lands on, and an insertion is never the
    // same edit as a replacement carrying identical text.
    const elsewhere = suggestion(3, APPROVED_TEXT.get(1) as string) as ApprovedSuggestionInput;
    expect(suggestionFingerprint(elsewhere)).not.toBe(suggestionFingerprint(base));
    const inserted: ApprovedSuggestionInput = {
      suggestionId: base.suggestionId,
      requestedAnchor: base.requestedAnchor,
      actualAnchor: base.actualAnchor,
      placement: base.placement,
      reason: base.reason,
      operation: "insert_after",
      insertedText: APPROVED_TEXT.get(1) as string,
    };
    expect(suggestionFingerprint(inserted)).not.toBe(suggestionFingerprint(base));

    // It carries no readable trace of the wording it describes.
    const digest = suggestionFingerprint(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain(APPROVED_TEXT.get(1) as string);
  });
});

describe("an approved insertion", () => {
  it("adds a paragraph to the generated file, stores what it was, and leaves the source resume alone", async () => {
    const fixture = await seedUser("insert@example.test");
    const offered = [suggestion(1, APPROVED_TEXT.get(1) as string), insertion(3, INSERTED_TEXT)];
    const app = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: offered,
        refusals: [],
      }).suggester,
    );
    try {
      const suggested = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume/suggestions`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId },
      });
      expect(suggested.statusCode).toBe(200);
      const set = suggested.json() as TailoringSuggestionsResponse;
      // The operation survives the wire, so a review UI can tell a new
      // bullet from a rewritten one.
      expect(set.suggestions.map((change) => change.operation)).toEqual([
        "replace",
        "insert_after",
      ]);

      const generated = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: set.suggestions },
      });
      expect(generated.statusCode).toBe(200);
      const body = generated.json() as TailoredResumeResponse;

      // Stored with its operation and its own text field -- a brand-new
      // bullet is never recorded as a "replacement" of anything.
      expect(body.approvedChanges).toHaveLength(2);
      const stored = body.approvedChanges[1];
      expect(stored.operation).toBe("insert_after");
      if (stored.operation !== "insert_after") throw new Error("expected an insertion");
      expect(stored.insertedText).toBe(INSERTED_TEXT);

      const file = await app.inject({
        method: "GET",
        url: `/applications/${fixture.applicationId}/tailored-resume/file`,
        headers: { cookie: fixture.cookie },
      });
      expect(file.statusCode).toBe(200);
      const paragraphs = extractDocxParagraphs(file.rawPayload).paragraphs;
      expect(paragraphs?.map((p) => p.text)).toEqual([
        RESUME_PARAGRAPHS[0],
        APPROVED_TEXT.get(1) as string,
        RESUME_PARAGRAPHS[2],
        RESUME_PARAGRAPHS[3],
        INSERTED_TEXT,
        RESUME_PARAGRAPHS[4],
      ]);

      // The stored resume is still exactly what was uploaded: a tailored
      // file is a new row in a different table, insertion included.
      const row = await pool.query("SELECT file_bytes FROM resumes WHERE id = $1", [
        fixture.resumeId,
      ]);
      expect(Buffer.from(row.rows[0].file_bytes)).toEqual(buildTestDocx(RESUME_PARAGRAPHS));
    } finally {
      await app.close();
    }
  });

  it("is refused as a client bug when it carries both kinds of text, or no text at all", async () => {
    const fixture = await seedUser("bothfields@example.test");
    const app = signedInApp(neverCalled);
    try {
      const both = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          // Which field arrived IS the operation, so a change carrying both
          // does not say which one it is -- and guessing would be the one
          // mistake that overwrites something the user wrote.
          approved: [{ ...insertion(3, INSERTED_TEXT), replacementText: "Reworded instead." }],
        },
      });
      expect(both.statusCode).toBe(400);
      expect(both.json().error).toBe("invalid_approved");

      const empty = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: [insertion(3, "   ")] },
      });
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error).toBe("invalid_approved");

      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it("is refused when its operation contradicts the text it carries, rather than overwriting the anchor", async () => {
    // REPRODUCED BY 63dc09e's fable REVIEWER, and it returned 200 with
    // paragraph 3 overwritten. The field decides, so omitting `operation`
    // is fine (the shipped client omits it) -- but a request that SAYS
    // "insert_after" while supplying `replacementText` asks to add a bullet
    // and hands over the bytes that destroy the paragraph it would have
    // followed. No client of ours can send it; a hand-rolled request is this
    // module's own stated threat model.
    const fixture = await seedUser("contradiction@example.test");
    const app = signedInApp(neverCalled);
    try {
      const anchor = {
        part: DOCUMENT_XML_PART,
        paragraphIndex: 3,
        expectedText: RESUME_PARAGRAPHS[3],
      };
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: {
          resumeId: fixture.resumeId,
          approved: [
            {
              suggestionId: `${DOCUMENT_XML_PART}#3`,
              operation: "insert_after",
              requestedAnchor: anchor,
              actualAnchor: anchor,
              placement: "as_requested",
              replacementText: "Overwritten by a contradicting request.",
              reason: "Invented reason, for the test.",
            },
          ],
        },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("invalid_approved");
      expect(response.json().message).toContain("carries the text of a replace");

      // Nothing stored, and the user's own resume still says what it said.
      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
      const row = await pool.query("SELECT file_bytes FROM resumes WHERE id = $1", [
        fixture.resumeId,
      ]);
      expect(
        extractDocxParagraphs(Buffer.from(row.rows[0].file_bytes)).paragraphs?.map((p) => p.text),
      ).toEqual(RESUME_PARAGRAPHS);
    } finally {
      await app.close();
    }
  });

  it("accepts an approval that omits `operation` entirely, because the text field decides", async () => {
    // The shipped client sends no `operation`: a second copy of a fact the
    // server derives could only disagree with it. Strict about
    // contradiction, lenient about absence -- the same asymmetry the
    // model-side parser uses, for the same reason.
    const fixture = await seedUser("nooperation@example.test");
    const app = signedInApp(neverCalled);
    try {
      const { operation: _dropped, ...withoutOperation } = insertion(3, INSERTED_TEXT);
      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: [withoutOperation] },
      });
      expect(response.statusCode).toBe(200);
      const stored = (response.json() as TailoredResumeResponse).approvedChanges[0];
      // Recorded as what it IS, derived rather than echoed.
      expect(stored.operation).toBe("insert_after");
    } finally {
      await app.close();
    }
  });

  it("refuses the whole generate when its anchor went stale, storing nothing", async () => {
    const fixture = await seedUser("insertstale@example.test");
    const app = signedInApp(neverCalled);
    try {
      const replaced = [...RESUME_PARAGRAPHS];
      replaced[3] = "Mentored a team of six through promotion.";
      await pool.query("UPDATE resumes SET file_bytes = $1 WHERE id = $2", [
        buildTestDocx(replaced),
        fixture.resumeId,
      ]);

      const response = await app.inject({
        method: "POST",
        url: `/applications/${fixture.applicationId}/tailored-resume`,
        headers: { cookie: fixture.cookie },
        payload: { resumeId: fixture.resumeId, approved: [insertion(3, INSERTED_TEXT)] },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe("changes_refused");
      // An insertion's anchor is verified by text for exactly the reason a
      // replacement's is: a new bullet anchored to the wrong paragraph lands
      // under the wrong job.
      expect(response.json().refused).toEqual([
        {
          suggestionId: `${DOCUMENT_XML_PART}#3`,
          reason: "text_mismatch",
          part: DOCUMENT_XML_PART,
          paragraphIndex: 3,
        },
      ]);
      const rows = await pool.query("SELECT 1 FROM tailored_resumes");
      expect(rows.rowCount).toBe(0);
    } finally {
      await app.close();
    }
  });
});

// --------------------------------------------------------------------------
// DISTINCTIVE DOWNLOAD FILENAMES (ticket 3387ba3).
//
// Nicole, three days into using this feature: "I have Nicole resume
// tailored, I have resume tailored one, two, three, four, five. And I don't
// know what those were for." The stored file name (tailoredFileName) is the
// same string for every attempt against one resume, so it cannot be what
// tells two downloads apart -- only the company and role the attempt was
// FOR can. This describe block is the end-to-end proof: two applications,
// one shared resume, two downloads, two names that do not collide. The
// sanitising and truncation arguments themselves are unit-tested directly
// against tailoredResumeDownloadFilename below, where hostile and long
// inputs are cheap to try without a full suggest/approve/download round
// trip for each one.
// --------------------------------------------------------------------------
describe("distinctive download filenames", () => {
  it("names two tailored resumes for different jobs so a downloads folder tells them apart", async () => {
    const user = await createUser("two-jobs@example.test");
    const cookie = await signInAs(user.id);
    const resume = await createResumeForUser({
      userId: user.id,
      name: "Platform resume",
      fileName: "jordan-avery.docx",
      contentType: DOCX_CONTENT_TYPE,
      fileBytes: buildTestDocx(RESUME_PARAGRAPHS),
    });
    const applicationA = await createApplication({
      userId: user.id,
      company: "Stripe",
      role: "Backend Engineer",
    });
    const applicationB = await createApplication({
      userId: user.id,
      company: "Anthropic",
      role: "Platform Engineer",
    });

    const offered = [suggestion(1, APPROVED_TEXT.get(1) as string)];
    const app = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: offered,
        refusals: [],
      }).suggester,
    );
    try {
      for (const applicationId of [applicationA.id, applicationB.id]) {
        const generated = await app.inject({
          method: "POST",
          url: `/applications/${applicationId}/tailored-resume`,
          headers: { cookie },
          payload: { resumeId: resume.id, approved: offered },
        });
        expect(generated.statusCode).toBe(200);
      }

      const downloadA = await app.inject({
        method: "GET",
        url: `/applications/${applicationA.id}/tailored-resume/file`,
        headers: { cookie },
      });
      const downloadB = await app.inject({
        method: "GET",
        url: `/applications/${applicationB.id}/tailored-resume/file`,
        headers: { cookie },
      });
      expect(downloadA.headers["content-disposition"]).toContain("Stripe-Backend-Engineer.docx");
      expect(downloadB.headers["content-disposition"]).toContain(
        "Anthropic-Platform-Engineer.docx",
      );
      // The point of the ticket, stated as its own assertion rather than
      // left to be inferred from the two lines above: the two names must
      // not collide.
      expect(downloadA.headers["content-disposition"]).not.toBe(
        downloadB.headers["content-disposition"],
      );
    } finally {
      await app.close();
    }
  });

  it("names two tailored resumes at different NON-LATIN companies so they don't collide either (ticket ca7ccca)", async () => {
    // The ASCII whitelist (ticket 3387ba3) replaces every character of a
    // non-Latin company/role with "_", and a segment that sanitises to
    // nothing is treated as missing -- so BOTH of these, before this
    // ticket's fix, downloaded as the identical "Tailored-Resume.docx".
    // This is the real-route repro the ticket's measurement table used.
    const user = await createUser("non-latin-jobs@example.test");
    const cookie = await signInAs(user.id);
    const resume = await createResumeForUser({
      userId: user.id,
      name: "Platform resume",
      fileName: "jordan-avery.docx",
      contentType: DOCX_CONTENT_TYPE,
      fileBytes: buildTestDocx(RESUME_PARAGRAPHS),
    });
    const applicationJapan = await createApplication({
      userId: user.id,
      company: "日本橋物流株式会社",
      role: "エンジニア",
    });
    const applicationChina = await createApplication({
      userId: user.id,
      company: "北京科技有限公司",
      role: "工程师",
    });

    const offered = [suggestion(1, APPROVED_TEXT.get(1) as string)];
    const app = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: offered,
        refusals: [],
      }).suggester,
    );
    try {
      for (const applicationId of [applicationJapan.id, applicationChina.id]) {
        const generated = await app.inject({
          method: "POST",
          url: `/applications/${applicationId}/tailored-resume`,
          headers: { cookie },
          payload: { resumeId: resume.id, approved: offered },
        });
        expect(generated.statusCode).toBe(200);
      }

      const downloadJapan = await app.inject({
        method: "GET",
        url: `/applications/${applicationJapan.id}/tailored-resume/file`,
        headers: { cookie },
      });
      const downloadChina = await app.inject({
        method: "GET",
        url: `/applications/${applicationChina.id}/tailored-resume/file`,
        headers: { cookie },
      });
      const dispositionJapan = downloadJapan.headers["content-disposition"] as string;
      const dispositionChina = downloadChina.headers["content-disposition"] as string;

      // The ticket's own point, stated directly: two non-Latin companies
      // must not produce the same header.
      expect(dispositionJapan).not.toBe(dispositionChina);

      // Neither collapsed to the old shared fallback.
      expect(dispositionJapan).not.toContain('filename="Tailored-Resume.docx"');
      expect(dispositionChina).not.toContain('filename="Tailored-Resume.docx"');

      // The ASCII `filename=` fallback is still present, still a quoted
      // ASCII token, and the two differ from each other.
      const asciiJapan = /filename="([^"]+)"/.exec(dispositionJapan)?.[1];
      const asciiChina = /filename="([^"]+)"/.exec(dispositionChina)?.[1];
      expect(asciiJapan).toMatch(/^Tailored-Resume-[0-9a-f]{8}\.docx$/);
      expect(asciiChina).toMatch(/^Tailored-Resume-[0-9a-f]{8}\.docx$/);
      expect(asciiJapan).not.toBe(asciiChina);

      // The new `filename*` parameter carries the real text losslessly,
      // and round-trips through decodeURIComponent back to it.
      const utf8Japan = /filename\*=UTF-8''([^;]+)/.exec(dispositionJapan)?.[1];
      const utf8China = /filename\*=UTF-8''([^;]+)/.exec(dispositionChina)?.[1];
      expect(utf8Japan).toBeDefined();
      expect(utf8China).toBeDefined();
      expect(decodeURIComponent(utf8Japan as string)).toBe("日本橋物流株式会社-エンジニア.docx");
      expect(decodeURIComponent(utf8China as string)).toBe("北京科技有限公司-工程师.docx");
    } finally {
      await app.close();
    }
  });

  it("falls back to company-only when the application has no role (email import, ticket a4a782c)", async () => {
    const user = await createUser("no-role@example.test");
    const cookie = await signInAs(user.id);
    const resume = await createResumeForUser({
      userId: user.id,
      name: "Platform resume",
      fileName: "jordan-avery.docx",
      contentType: DOCX_CONTENT_TYPE,
      fileBytes: buildTestDocx(RESUME_PARAGRAPHS),
    });
    const application = await createApplication({
      userId: user.id,
      company: "Noname Robotics",
      role: "placeholder, overwritten below",
    });
    // createApplication's input type requires a role (every "app"-origin
    // caller has one); role only goes missing via the email importer's own
    // insert path (ticket a4a782c). Setting it NULL directly is the
    // cheapest way to exercise that state without standing up a whole
    // email-import scan.
    await pool.query("UPDATE applications SET role = NULL WHERE id = $1", [application.id]);

    const offered = [suggestion(1, APPROVED_TEXT.get(1) as string)];
    const app = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: offered,
        refusals: [],
      }).suggester,
    );
    try {
      const generated = await app.inject({
        method: "POST",
        url: `/applications/${application.id}/tailored-resume`,
        headers: { cookie },
        payload: { resumeId: resume.id, approved: offered },
      });
      expect(generated.statusCode).toBe(200);

      const download = await app.inject({
        method: "GET",
        url: `/applications/${application.id}/tailored-resume/file`,
        headers: { cookie },
      });
      expect(download.headers["content-disposition"]).toContain("Noname-Robotics.docx");
      // No stray separator left over from the missing role.
      expect(download.headers["content-disposition"]).not.toContain("Noname-Robotics-.docx");
    } finally {
      await app.close();
    }
  });

  it("cannot break out of the header's quoted-string via a quote in the UPLOADED resume's own file name (review fix, ticket 3387ba3 F1)", async () => {
    // The review's exact end-to-end repro: a resume uploaded with a part
    // filename containing a literal quote stores that quote verbatim (this
    // is the same storage path POST /resumes uses -- createResumeForUser is
    // what that route calls once busboy has parsed the part), then
    // tailoredFileName carries it into the STORED tailored-resume name
    // unchanged. The old code took that stored name's extension straight
    // into the Content-Disposition header with no sanitising at all --
    // `main`'s original line sanitised the WHOLE name; this ticket's first
    // pass replaced that call and silently dropped coverage of this field.
    const user = await createUser("hostile-filename@example.test");
    const cookie = await signInAs(user.id);
    const resume = await createResumeForUser({
      userId: user.id,
      name: "Platform resume",
      fileName: 'resume.do"cx',
      contentType: DOCX_CONTENT_TYPE,
      fileBytes: buildTestDocx(RESUME_PARAGRAPHS),
    });
    const application = await createApplication({
      userId: user.id,
      company: "Stripe",
      role: "Engineer",
    });

    const offered = [suggestion(1, APPROVED_TEXT.get(1) as string)];
    const app = signedInApp(
      fakeSuggester({
        status: "suggested",
        positioning: null,
        gaps: [],
        suggestions: offered,
        refusals: [],
      }).suggester,
    );
    try {
      const generated = await app.inject({
        method: "POST",
        url: `/applications/${application.id}/tailored-resume`,
        headers: { cookie },
        payload: { resumeId: resume.id, approved: offered },
      });
      expect(generated.statusCode).toBe(200);
      // Confirms the hostile name really did reach the stored row, so the
      // download below is testing the real path, not a name that got
      // cleaned before it arrived.
      expect(generated.json<TailoredResumeResponse>().fileName).toBe('resume-tailored.do"cx');

      const download = await app.inject({
        method: "GET",
        url: `/applications/${application.id}/tailored-resume/file`,
        headers: { cookie },
      });
      expect(download.statusCode).toBe(200);
      const disposition = download.headers["content-disposition"] as string;
      expect(disposition).not.toContain('"cx');
      // Exactly two quote characters in the whole header -- the ones
      // surrounding the filename -- never a third from the injected name.
      expect(disposition.split('"')).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});
