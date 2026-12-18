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
} from "../src/db/queries.js";
import { DOCUMENT_XML_PART, DOCX_CONTENT_TYPE } from "../src/resumes/docx-text.js";
import type {
  ApprovedSuggestionInput,
  TailoredResumeResponse,
  TailoringSuggestionsResponse,
} from "../src/resumes/tailored-routes.js";
import type {
  TailoringInput,
  TailoringOutcome,
  TailoringSuggester,
  TailoringSuggestion,
} from "../src/resumes/tailoring.js";
import { buildTestDocx } from "./helpers/docx-fixture.js";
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
    "tailored_resumes",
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
      expect(download.headers["content-disposition"]).toContain("jordan-avery-tailored.docx");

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

describe("refusals are not silence", () => {
  it("distinguishes 'suggested nothing' from 'suggested changes we could not anchor'", async () => {
    const fixture = await seedUser("refusals@example.test");
    const anchor = {
      part: DOCUMENT_XML_PART,
      paragraphIndex: 99,
      expectedText: "A paragraph this resume does not have.",
    };
    const nothing = signedInApp(
      fakeSuggester({ status: "suggested", suggestions: [], refusals: [] }).suggester,
    );
    const unanchorable = signedInApp(
      fakeSuggester({
        status: "suggested",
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
      fakeSuggester({ status: "suggested", suggestions: offered, refusals: [] }).suggester,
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
