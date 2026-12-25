import Anthropic from "@anthropic-ai/sdk";
import { MATCH_SCORE_COMPONENT_KEYS } from "@friendly-job-finder/shared";
import { describe, expect, it } from "vitest";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import {
  MAX_SCORING_OUTPUT_TOKENS,
  SCORING_MODEL,
  SCORING_PREAMBLE,
  SCORING_SCHEMA,
  ScoringError,
  UNSCORED,
  buildJobSuffix,
  createClaudeScoreJob,
  createScoreJob,
  disabledScoreJob,
  parseScoringResponse,
} from "../src/matching/scoring.js";
import type { NormalizedJob } from "../src/sources/types.js";
import { buildTestDocx, buildZipWithoutDocumentXml } from "./helpers/docx-fixture.js";

// --------------------------------------------------------------------------
// Pure unit tests: no Postgres, no network. Every Anthropic interaction
// goes through a hand-written fake of AnthropicMessagesClient, same pattern
// as test/resume-analysis.test.ts -- see that file's own header comment.
// test/setup/no-live-anthropic.ts additionally makes a real request
// impossible.
//
// run.ts's own scoring wiring (dispatchScoring, the disabled default, the
// non-blocking/persist-on-resolve behavior) is already covered end to end
// in test/search-run.test.ts (ticket bde55f3) -- this file is about the
// scoring CALL itself: the request it sends, and how it turns a reply (or a
// failure) into ScoredJobFields.
// --------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const PDF_BYTES = Buffer.from("%PDF-1.7\nfake resume body for tests\n%%EOF");

function job(overrides: Partial<NormalizedJob> = {}): NormalizedJob {
  return {
    externalId: "ext-1",
    dataSource: "greenhouse",
    title: "Backend Engineer",
    description: "Build and operate backend services.",
    company: "Acme",
    jobUrl: "https://acme.example/jobs/1",
    postedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

/** A reply shaped like the real API's, carrying `content` and `stop_reason`. */
function message(
  content: BetaMessage["content"],
  overrides: Partial<BetaMessage> = {},
): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: SCORING_MODEL,
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1, output_tokens: 1 },
    ...overrides,
  } as unknown as BetaMessage;
}

function textReply(payload: unknown, overrides: Partial<BetaMessage> = {}): BetaMessage {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return message([{ type: "text", text, citations: null }] as BetaMessage["content"], overrides);
}

/** A fake client that answers every call with `reply` (or rejects with it). */
function fakeClient(reply: BetaMessage | Error) {
  const calls: CreateParams[] = [];
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          if (reply instanceof Error) throw reply;
          return reply;
        },
      },
    },
  };
  return { client, calls };
}

/**
 * The reply shape as of ticket 5d0c45f: FOUR COMPONENTS AND NO
 * matchScore. The model is not asked for a total at all any more --
 * parseScoringResponse derives it (deriveMatchScore, packages/shared).
 *
 * These four weight out to 81 (see GOOD_REPLY_TOTAL), which is
 * deliberately NOT a multiple of five: that is the entire point of the
 * change. A model asked for one bare 0-100 integer answers 80 or 85, and
 * the 3-point gain Nicole could not see in 80% -> 80% had nowhere to
 * land.
 */
const GOOD_REPLY = {
  components: { skillsMatch: 90, experienceDepth: 75, domainFit: 70, keywordCoverage: 80 },
  rationale: "Strong backend overlap; leveling is a stretch.",
  levelFit: "underqualified",
  levelFitNote: "This posting is written for more years of experience than the resume shows.",
  strengths: ["Node.js", "Postgres"],
  gaps: ["Kubernetes"],
};

/**
 * What GOOD_REPLY's components derive to: (40*90 + 25*75 + 15*70 + 20*80)
 * / 100 = 81.25, rounded to 81. Written out as a literal, not computed by
 * calling deriveMatchScore here -- a test that derives its own expectation
 * with the function under test passes no matter what that function does.
 */
const GOOD_REPLY_TOTAL = 81;

describe("createClaudeScoreJob", () => {
  it("sends the preamble and the cached resume document ahead of the job suffix, in one user message", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, PDF_BYTES);

    const scored = await scoreJob(job());

    expect(calls).toHaveLength(1);
    const params = calls[0];
    expect(params.model).toBe(SCORING_MODEL);
    expect(params.max_tokens).toBe(MAX_SCORING_OUTPUT_TOKENS);
    expect(params.output_config?.format?.type).toBe("json_schema");
    expect(params.messages).toHaveLength(1);

    // Review fix (dc340aa): same server-side refusal fallback
    // src/resumes/analysis.ts's call already uses -- without it, a
    // declined request just leaves this application's score null forever
    // instead of retrying on a fallback model.
    expect(params.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(params.fallbacks).toBe("default");

    const content = params.messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    expect(content).toHaveLength(3);

    // Block 1: the preamble, no cache_control of its own -- the breakpoint
    // sits on block 2 and covers everything up to and including it.
    expect(content[0]).toEqual({ type: "text", text: SCORING_PREAMBLE });

    // Block 2: the resume, sent as a `document` block (this app has no
    // resumeText -- see src/matching/scoring.ts's header comment), marked
    // as the cache breakpoint.
    expect(content[1]).toEqual({
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: PDF_BYTES.toString("base64"),
      },
      cache_control: { type: "ephemeral" },
    });

    // Block 3: the per-job suffix, unmarked -- the only block that varies
    // call to call.
    expect(content[2]).toEqual({ type: "text", text: buildJobSuffix(job()) });

    expect(scored).toEqual({
      matchScore: GOOD_REPLY_TOTAL,
      components: GOOD_REPLY.components,
      rationale: GOOD_REPLY.rationale,
      levelFit: "underqualified",
      levelFitNote: GOOD_REPLY.levelFitNote,
      strengths: ["Node.js", "Postgres"],
      gaps: ["Kubernetes"],
    });
  });

  it("sends the SAME resume document bytes on every call for one scorer, so the prefix stays byte-identical (cacheable)", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, PDF_BYTES);

    await scoreJob(job({ title: "Backend Engineer" }));
    await scoreJob(job({ title: "Platform Engineer" }));

    expect(calls).toHaveLength(2);
    const firstDoc = (
      calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[]
    )[1];
    const secondDoc = (
      calls[1].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[]
    )[1];
    expect(firstDoc).toEqual(secondDoc);
  });

  it("builds the per-job suffix from title/company/location/description, with optional fields falling back to 'not stated'", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, PDF_BYTES);

    await scoreJob(
      job({
        title: "Staff Engineer",
        company: "Globex",
        description: "Own the platform.",
        location: undefined,
        locationType: undefined,
        payType: undefined,
        commitment: undefined,
      }),
    );

    const content = calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    const suffix = (content[2] as { text: string }).text;
    expect(suffix).toContain("Title: Staff Engineer");
    expect(suffix).toContain("Employer: Globex");
    expect(suffix).toContain("Location: not stated");
    expect(suffix).toContain("Type: not stated, not stated");
    expect(suffix).toContain("Own the platform.");
  });

  it("includes location and location type together when both are known", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, PDF_BYTES);

    await scoreJob(job({ location: "Remote (US)", locationType: "remote" }));

    const content = calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    const suffix = (content[2] as { text: string }).text;
    expect(suffix).toContain("Location: Remote (US) (remote)");
  });

  it("truncates an oversized job description instead of sending it in full", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, PDF_BYTES);

    const longDescription = "x".repeat(10_000);
    await scoreJob(job({ description: longDescription }));

    const content = calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    const suffix = (content[2] as { text: string }).text;
    expect(suffix.length).toBeLessThan(longDescription.length);
  });

  // Ticket dc340aa acceptance criterion: a resume too short to clear the
  // real API's caching minimum must still score correctly -- cache_control
  // is sent unconditionally regardless of resume length (this file does not
  // special-case it; the live API decides), and a 0/0 (no cache created)
  // usage response must not error. Mirrors the reference app's identical
  // coverage for its text-based prefix (demo-match.test.ts); this is the
  // PDF-document-block version the ticket calls out as needing its own
  // check, since this is a real adaptation, not a drop-in port.
  it("a resume too short to cache still scores correctly -- cache_control is sent regardless, and a 0/0 cache-usage response does not error", async () => {
    const SHORT_PDF = Buffer.from("%PDF-1.7\ntiny\n%%EOF");
    const { client, calls } = fakeClient(
      textReply(GOOD_REPLY, {
        usage: {
          input_tokens: 210,
          output_tokens: 120,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      } as Partial<BetaMessage>),
    );
    const scoreJob = createClaudeScoreJob(client, SHORT_PDF);

    const scored = await scoreJob(job());

    const content = calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    expect((content[1] as { cache_control?: unknown }).cache_control).toEqual({
      type: "ephemeral",
    });
    expect(scored.matchScore).toBe(GOOD_REPLY_TOTAL);
  });

  it("resolves with UNSCORED, making no API call, when the resume bytes are not actually a PDF", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, Buffer.from("not a pdf at all"));

    const scored = await scoreJob(job());

    expect(scored).toEqual(UNSCORED);
    expect(calls).toHaveLength(0);
  });

  it("resolves with UNSCORED, making no API call, for a byte sequence that is a zip but not a readable .docx", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, buildZipWithoutDocumentXml());

    const scored = await scoreJob(job());

    expect(scored).toEqual(UNSCORED);
    expect(calls).toHaveLength(0);
  });

  it("propagates a malformed reply as a rejection rather than crashing synchronously (run.ts's dispatchScoring absorbs it)", async () => {
    const { client } = fakeClient(textReply("Sure! Here is a score:"));
    const scoreJob = createClaudeScoreJob(client, PDF_BYTES);

    await expect(scoreJob(job())).rejects.toThrowError(ScoringError);
    await expect(scoreJob(job())).rejects.toThrowError(/invalid_json/);
  });

  it("propagates API failures (the caller, run.ts's dispatchScoring, is what absorbs them)", async () => {
    const failure = new Anthropic.APIConnectionTimeoutError();
    const { client, calls } = fakeClient(failure);

    await expect(createClaudeScoreJob(client, PDF_BYTES)(job())).rejects.toBe(failure);
    expect(calls).toHaveLength(1);
  });
});

// ----------------------------------------------------------------------
// .docx (ticket b16765a). createClaudeScoreJob's signature is UNCHANGED --
// it still takes only (client, resumeFileBytes), no contentType -- so a
// .docx resume is recognized purely by its bytes (looksLikeDocxZip), the
// same way the PDF path already recognizes a PDF purely by looksLikePdf.
// Every fixture is an in-memory .docx from test/helpers/docx-fixture.ts,
// built from plain string literals (all invented), never a committed
// binary file.
// ----------------------------------------------------------------------
describe("createClaudeScoreJob (.docx)", () => {
  const DOCX_BYTES = buildTestDocx([
    "Jordan Avery",
    "Backend Engineer with six years of distributed-systems experience.",
  ]);

  it("sends the preamble and the cached resume TEXT block ahead of the job suffix, in one user message", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, DOCX_BYTES);

    const scored = await scoreJob(job());

    expect(calls).toHaveLength(1);
    const content = calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    expect(content).toHaveLength(3);
    expect(content[0]).toEqual({ type: "text", text: SCORING_PREAMBLE });
    expect(content[1]).toEqual({
      type: "text",
      text: "Jordan Avery\nBackend Engineer with six years of distributed-systems experience.",
      cache_control: { type: "ephemeral" },
    });
    expect(content[2]).toEqual({ type: "text", text: buildJobSuffix(job()) });

    expect(scored.matchScore).toBe(GOOD_REPLY_TOTAL);
  });

  it("sends the SAME extracted text on every call for one scorer, so the prefix stays byte-identical (cacheable)", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, DOCX_BYTES);

    await scoreJob(job({ title: "Backend Engineer" }));
    await scoreJob(job({ title: "Platform Engineer" }));

    expect(calls).toHaveLength(2);
    const firstDoc = (
      calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[]
    )[1];
    const secondDoc = (
      calls[1].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[]
    )[1];
    expect(firstDoc).toEqual(secondDoc);
  });

  it("resolves with UNSCORED, making no API call, for a .docx with no visible text", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createClaudeScoreJob(client, buildTestDocx([]));

    const scored = await scoreJob(job());

    expect(scored).toEqual(UNSCORED);
    expect(calls).toHaveLength(0);
  });

  it("propagates API failures the same way as the PDF path", async () => {
    const failure = new Anthropic.APIConnectionTimeoutError();
    const { client, calls } = fakeClient(failure);

    await expect(createClaudeScoreJob(client, DOCX_BYTES)(job())).rejects.toBe(failure);
    expect(calls).toHaveLength(1);
  });
});

describe("parseScoringResponse", () => {
  it("throws a refusal error when the model declined", () => {
    const reply = textReply("", {
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber", explanation: null },
    } as Partial<BetaMessage>);
    expect(() => parseScoringResponse(reply)).toThrowError(ScoringError);
    expect(() => parseScoringResponse(reply)).toThrowError(/refusal/);
  });

  it("throws on a reply truncated by max_tokens rather than parsing half a JSON object", () => {
    const reply = textReply('{"components": {"skillsMatch": 80}, "rationale": "Str', {
      stop_reason: "max_tokens",
    });
    expect(() => parseScoringResponse(reply)).toThrowError(/max_tokens/);
  });

  it("throws on a reply with no text", () => {
    expect(() => parseScoringResponse(message([]))).toThrowError(/no_text/);
  });

  it("throws on non-JSON text", () => {
    expect(() => parseScoringResponse(textReply("Looks like a strong match!"))).toThrowError(
      /invalid_json/,
    );
  });

  it.each([
    ["an array", []],
    [
      "missing components",
      { rationale: "x", levelFit: "well_matched", levelFitNote: "", strengths: [], gaps: [] },
    ],
    [
      "components missing a dimension",
      {
        components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50 },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      },
    ],
    [
      "a component that is not an integer",
      {
        components: {
          skillsMatch: 50.5,
          experienceDepth: 50,
          domainFit: 50,
          keywordCoverage: 50,
        },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      },
    ],
    [
      "a component out of range",
      {
        components: {
          skillsMatch: 142,
          experienceDepth: 50,
          domainFit: 50,
          keywordCoverage: 50,
        },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      },
    ],
    [
      "a negative component",
      {
        components: {
          skillsMatch: 50,
          experienceDepth: 50,
          domainFit: 50,
          keywordCoverage: -1,
        },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      },
    ],
    [
      "components sent as a flat number (the pre-5d0c45f holistic shape)",
      {
        components: 50,
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      },
    ],
    [
      "rationale not a string",
      {
        components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
        rationale: 9,
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      },
    ],
    [
      "levelFit not a recognized value",
      {
        components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
        rationale: "x",
        levelFit: "perfectly_matched",
        levelFitNote: "",
        strengths: [],
        gaps: [],
      },
    ],
    [
      "levelFitNote not a string",
      {
        components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: null,
        strengths: [],
        gaps: [],
      },
    ],
    [
      "strengths not an array",
      {
        components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: "none",
        gaps: [],
      },
    ],
    [
      "strengths contains a non-string",
      {
        components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [1],
        gaps: [],
      },
    ],
    [
      "gaps not an array",
      {
        components: { skillsMatch: 50, experienceDepth: 50, domainFit: 50, keywordCoverage: 50 },
        rationale: "x",
        levelFit: "well_matched",
        levelFitNote: "",
        strengths: [],
        gaps: "none",
      },
    ],
  ])("throws on a wrongly shaped reply (%s)", (_label, payload) => {
    expect(() => parseScoringResponse(textReply(payload))).toThrowError(/invalid_shape/);
  });

  it("accepts components at the boundary values 0 and 100, deriving 0 and 100", () => {
    const low = parseScoringResponse(
      textReply({
        ...GOOD_REPLY,
        components: { skillsMatch: 0, experienceDepth: 0, domainFit: 0, keywordCoverage: 0 },
      }),
    );
    const high = parseScoringResponse(
      textReply({
        ...GOOD_REPLY,
        components: {
          skillsMatch: 100,
          experienceDepth: 100,
          domainFit: 100,
          keywordCoverage: 100,
        },
      }),
    );
    expect(low.matchScore).toBe(0);
    expect(high.matchScore).toBe(100);
  });

  /**
   * THE ACCEPTANCE CRITERION OF TICKET 5d0c45f, PINNED: "a test pins that
   * the total follows the components rather than being independently
   * asserted."
   *
   * The first case is the derivation itself on a breakdown whose weighted
   * total is NOT a multiple of five -- the defect Nicole hit (80% -> 80%
   * twice) was that a holistic integer cannot express a small real gain.
   *
   * The second is the one that actually proves the total is not asserted:
   * a reply that ALSO carries a `matchScore` of its own gets that number
   * ignored. Without this, an implementation that preferred a volunteered
   * `matchScore` and only fell back to the components would pass every
   * other test in this file.
   */
  it("derives the total from the components", () => {
    const parsed = parseScoringResponse(
      textReply({
        ...GOOD_REPLY,
        components: {
          skillsMatch: 90,
          experienceDepth: 75,
          domainFit: 70,
          keywordCoverage: 80,
        },
      }),
    );
    expect(parsed.components).toEqual({
      skillsMatch: 90,
      experienceDepth: 75,
      domainFit: 70,
      keywordCoverage: 80,
    });
    expect(parsed.matchScore).toBe(81);
  });

  it("ignores a matchScore the model volunteered, deriving the total from the components instead", () => {
    const parsed = parseScoringResponse(
      textReply({
        ...GOOD_REPLY,
        matchScore: 12,
        components: {
          skillsMatch: 90,
          experienceDepth: 75,
          domainFit: 70,
          keywordCoverage: 80,
        },
      }),
    );
    expect(parsed.matchScore).toBe(81);
  });

  it("moves the total when ONE component moves -- the sensitivity the instrument exists for", () => {
    // keywordCoverage 55 -> 80 is the wording-shaped gain tailoring is
    // supposed to produce. Under the old holistic integer this was
    // invisible; here it is worth five points of total.
    const before = parseScoringResponse(
      textReply({
        ...GOOD_REPLY,
        components: { ...GOOD_REPLY.components, keywordCoverage: 55 },
      }),
    );
    const after = parseScoringResponse(
      textReply({
        ...GOOD_REPLY,
        components: { ...GOOD_REPLY.components, keywordCoverage: 80 },
      }),
    );
    // `matchScore` is nullable on the parsed result (an unusable reply scores
    // nothing); both replies here are complete, so a null is a premise
    // failure and worth naming as one rather than reading as a bad delta.
    expect(before.matchScore).not.toBeNull();
    expect(after.matchScore).not.toBeNull();
    expect((after.matchScore ?? 0) - (before.matchScore ?? 0)).toBe(5);
  });

  it("trims rationale and levelFitNote", () => {
    const parsed = parseScoringResponse(
      textReply({ ...GOOD_REPLY, rationale: "  padded  ", levelFitNote: "  also padded  " }),
    );
    expect(parsed.rationale).toBe("padded");
    expect(parsed.levelFitNote).toBe("also padded");
  });

  it("uses only the text after a fallback block when a fallback model answered", () => {
    const reply = message([
      { type: "text", text: '{"components": {"skillsMa', citations: null },
      { type: "fallback", from: { model: "a" }, to: { model: "b" } },
      { type: "text", text: JSON.stringify(GOOD_REPLY), citations: null },
    ] as unknown as BetaMessage["content"]);

    expect(parseScoringResponse(reply)).toEqual({
      matchScore: GOOD_REPLY_TOTAL,
      components: GOOD_REPLY.components,
      rationale: GOOD_REPLY.rationale,
      levelFit: GOOD_REPLY.levelFit,
      levelFitNote: GOOD_REPLY.levelFitNote,
      strengths: GOOD_REPLY.strengths,
      gaps: GOOD_REPLY.gaps,
    });
  });

  it("ignores thinking blocks before the answer", () => {
    const reply = message([
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: JSON.stringify(GOOD_REPLY), citations: null },
    ] as unknown as BetaMessage["content"]);
    expect(parseScoringResponse(reply).matchScore).toBe(GOOD_REPLY_TOTAL);
  });
});

describe("SCORING_SCHEMA", () => {
  it("requires every ScoredJobFields field and forbids extra properties", () => {
    expect(SCORING_SCHEMA.required).toEqual([
      "components",
      "rationale",
      "levelFit",
      "levelFitNote",
      "strengths",
      "gaps",
    ]);
    expect(SCORING_SCHEMA.additionalProperties).toBe(false);
    // NO holistic matchScore is asked for at all (ticket 5d0c45f) -- the
    // total is derived. A schema that asked for both would let the model's
    // own number and its own breakdown disagree.
    expect(SCORING_SCHEMA.properties).not.toHaveProperty("matchScore");
    expect(SCORING_SCHEMA.properties.components.required).toEqual([...MATCH_SCORE_COMPONENT_KEYS]);
    expect(SCORING_SCHEMA.properties.components.additionalProperties).toBe(false);
    expect(SCORING_SCHEMA.properties.levelFit.enum).toEqual([
      "underqualified",
      "well_matched",
      "overqualified",
    ]);
  });
});

describe("buildJobSuffix", () => {
  it("keeps the job-specific fields out of the cached prefix (that's SCORING_PREAMBLE's job to stay free of)", () => {
    const suffix = buildJobSuffix(job({ title: "Unique Title Marker" }));
    expect(suffix).toContain("Unique Title Marker");
    expect(SCORING_PREAMBLE).not.toContain("Unique Title Marker");
  });
});

describe("createScoreJob", () => {
  it("returns disabledScoreJob (never calls anything) when there is no Anthropic client -- the ANTHROPIC_API_KEY-unset case", async () => {
    const scoreJob = createScoreJob(null, PDF_BYTES);
    expect(scoreJob).toBe(disabledScoreJob);
    await expect(scoreJob(job())).resolves.toEqual(UNSCORED);
  });

  it("returns a real, Claude-backed scorer when a client is provided", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const scoreJob = createScoreJob(client, PDF_BYTES);

    const scored = await scoreJob(job());

    expect(calls).toHaveLength(1);
    expect(scored.matchScore).toBe(GOOD_REPLY_TOTAL);
  });
});
