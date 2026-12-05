import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import {
  type AnthropicMessagesClient,
  createAnthropicClientFromEnv,
} from "../src/integrations/anthropic/client.js";
import {
  MAX_SUGGESTED_TITLES,
  RESUME_ANALYSIS_MODEL,
  ResumeAnalysisError,
  type ResumeAnalyzer,
  createClaudeResumeAnalyzer,
  disabledResumeAnalyzer,
  parseAnalysisResponse,
  runResumeAnalysis,
  sanitizeTitles,
} from "../src/resumes/analysis.js";

// --------------------------------------------------------------------------
// Pure unit tests: no Postgres, no network. Every Anthropic interaction
// goes through a hand-written fake of AnthropicMessagesClient (the
// structural slice of the SDK client src/resumes/analysis.ts depends on),
// which records each request so the tests can assert on exactly what
// would have been sent. test/setup/no-live-anthropic.ts additionally makes
// a real request impossible.
// --------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const PDF_BYTES = Buffer.from("%PDF-1.7\nfake resume body for tests\n%%EOF");

/** A reply shaped like the real API's, carrying `content` and `stop_reason`. */
function message(
  content: BetaMessage["content"],
  overrides: Partial<BetaMessage> = {},
): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: RESUME_ANALYSIS_MODEL,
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

const GOOD_REPLY = {
  readable: true,
  suggested_titles: ["Software Engineer", "Backend Engineer", "Platform Engineer"],
  summary: "A backend-leaning software engineer with six years of distributed-systems work.",
};

describe("createClaudeResumeAnalyzer", () => {
  it("makes exactly one API call for a PDF, sending the PDF itself as a base64 document block", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: PDF_BYTES,
      contentType: "application/pdf",
    });

    expect(calls).toHaveLength(1);
    const params = calls[0];
    expect(params.model).toBe(RESUME_ANALYSIS_MODEL);
    expect(params.stream).toBeUndefined();
    expect(params.output_config?.format?.type).toBe("json_schema");
    expect(params.messages).toHaveLength(1);

    const content = params.messages[0].content;
    expect(Array.isArray(content)).toBe(true);
    const [document] = content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    expect(document).toEqual({
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: PDF_BYTES.toString("base64"),
      },
    });

    expect(outcome).toEqual({
      status: "analyzed",
      analysis: { suggestedTitles: GOOD_REPLY.suggested_titles, summary: GOOD_REPLY.summary },
    });
  });

  it("asks for inferred titles, not just the literal most recent one (prompt guards the ticket's core requirement)", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: PDF_BYTES,
      contentType: "application/pdf",
    });

    const system = String(calls[0].system);
    expect(system).toContain("demonstrably done");
    expect(system).toContain("Backend Engineer");
    expect(system).toMatch(/not.*verbatim/i);
  });

  it("accepts a content type with parameters and different casing", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: PDF_BYTES,
      contentType: "Application/PDF; charset=binary",
    });
    expect(calls).toHaveLength(1);
  });

  it("skips non-PDF uploads (e.g. .docx) without making any API call", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: Buffer.from("PK\u0003\u0004 a docx is a zip"),
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });

    expect(outcome).toEqual({ status: "skipped", reason: "unsupported_content_type" });
    expect(calls).toHaveLength(0);
  });

  it("skips a file labelled application/pdf whose bytes are not a PDF, without making any API call", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: Buffer.from("definitely not a pdf"),
      contentType: "application/pdf",
    });

    expect(outcome).toEqual({ status: "skipped", reason: "not_a_pdf" });
    expect(calls).toHaveLength(0);
  });

  it("reports an unreadable document (e.g. a blank scan) as unreadable, not as empty suggestions", async () => {
    const { client } = fakeClient(
      textReply({ readable: false, suggested_titles: [], summary: "" }),
    );

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: PDF_BYTES,
      contentType: "application/pdf",
    });

    expect(outcome).toEqual({ status: "unreadable" });
  });

  it("propagates API failures (the caller, runResumeAnalysis, is what absorbs them)", async () => {
    const failure = new Anthropic.APIConnectionTimeoutError();
    const { client, calls } = fakeClient(failure);

    await expect(
      createClaudeResumeAnalyzer(client).analyze({
        fileBytes: PDF_BYTES,
        contentType: "application/pdf",
      }),
    ).rejects.toBe(failure);
    expect(calls).toHaveLength(1);
  });
});

describe("parseAnalysisResponse", () => {
  it("throws a refusal error when the whole fallback chain declined", () => {
    const reply = textReply("", {
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: null, explanation: null },
    } as Partial<BetaMessage>);
    expect(() => parseAnalysisResponse(reply)).toThrowError(ResumeAnalysisError);
    expect(() => parseAnalysisResponse(reply)).toThrowError(/refusal/);
  });

  it("throws on a reply truncated by max_tokens rather than parsing half a JSON object", () => {
    const reply = textReply('{"readable": true, "suggested_ti', { stop_reason: "max_tokens" });
    expect(() => parseAnalysisResponse(reply)).toThrowError(/max_tokens/);
  });

  it("throws on a reply with no text", () => {
    expect(() => parseAnalysisResponse(message([]))).toThrowError(/no_text/);
  });

  it("throws on non-JSON text", () => {
    expect(() => parseAnalysisResponse(textReply("Sure! Here are some titles:"))).toThrowError(
      /invalid_json/,
    );
  });

  it.each([
    ["an array", []],
    ["missing summary", { readable: true, suggested_titles: [] }],
    ["titles not an array", { readable: true, suggested_titles: "Engineer", summary: "x" }],
    ["readable not a boolean", { readable: "yes", suggested_titles: [], summary: "x" }],
  ])("throws on a wrongly shaped reply (%s)", (_label, payload) => {
    expect(() => parseAnalysisResponse(textReply(payload))).toThrowError(/invalid_shape/);
  });

  it("uses only the text after a fallback block when a fallback model answered", () => {
    const reply = message([
      { type: "text", text: '{"readable": tr', citations: null },
      { type: "fallback", from: { model: "a" }, to: { model: "b" } },
      { type: "text", text: JSON.stringify(GOOD_REPLY), citations: null },
    ] as unknown as BetaMessage["content"]);

    expect(parseAnalysisResponse(reply)).toEqual({
      status: "analyzed",
      analysis: { suggestedTitles: GOOD_REPLY.suggested_titles, summary: GOOD_REPLY.summary },
    });
  });

  it("ignores thinking blocks before the answer", () => {
    const reply = message([
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: JSON.stringify(GOOD_REPLY), citations: null },
    ] as unknown as BetaMessage["content"]);
    expect(parseAnalysisResponse(reply).status).toBe("analyzed");
  });

  it("stores readable-but-nothing-to-suggest as an empty list, not null", () => {
    expect(
      parseAnalysisResponse(textReply({ readable: true, suggested_titles: [], summary: " s " })),
    ).toEqual({ status: "analyzed", analysis: { suggestedTitles: [], summary: "s" } });
  });
});

describe("sanitizeTitles", () => {
  it("applies the same rules PUT /preferences enforces, so a pre-filled chip can never make Save fail", () => {
    expect(
      sanitizeTitles([
        "  Backend   Engineer ",
        "Backend Engineer",
        "",
        "   ",
        "x".repeat(201),
        "Bad\u0000Title",
        42,
        null,
        "Platform Engineer",
      ]),
    ).toEqual(["Backend Engineer", "Platform Engineer"]);
  });

  it("keeps a title of exactly the 200-character limit", () => {
    expect(sanitizeTitles(["y".repeat(200)])).toEqual(["y".repeat(200)]);
  });

  it(`caps the list at ${MAX_SUGGESTED_TITLES}`, () => {
    const many = Array.from({ length: 20 }, (_, i) => `Title ${i}`);
    expect(sanitizeTitles(many)).toEqual(many.slice(0, MAX_SUGGESTED_TITLES));
  });
});

describe("createAnthropicClientFromEnv", () => {
  it("returns null (feature off) when ANTHROPIC_API_KEY is unset or blank", () => {
    expect(createAnthropicClientFromEnv({})).toBeNull();
    expect(createAnthropicClientFromEnv({ ANTHROPIC_API_KEY: "   " })).toBeNull();
  });

  it("does not fall back to ANTHROPIC_AUTH_TOKEN -- only an explicit API key turns the feature on", () => {
    expect(createAnthropicClientFromEnv({ ANTHROPIC_AUTH_TOKEN: "tok" })).toBeNull();
  });

  it("builds a client when a key is set (construction makes no request)", () => {
    expect(createAnthropicClientFromEnv({ ANTHROPIC_API_KEY: "sk-ant-test" })).not.toBeNull();
  });
});

describe("runResumeAnalysis (failure paths -- no database needed)", () => {
  function fakeLog() {
    return { info: vi.fn(), warn: vi.fn() };
  }

  it("never rejects when the analyzer throws, and logs the failure without the error's message", async () => {
    const log = fakeLog();
    const analyzer: ResumeAnalyzer = {
      async analyze() {
        // An API error whose message echoes something sensitive.
        throw new Anthropic.InternalServerError(
          500,
          undefined,
          "upstream echoed: Jane Doe, jane@example.com",
          new Headers(),
        );
      },
    };

    await expect(
      runResumeAnalysis(
        "resume-id",
        { fileBytes: PDF_BYTES, contentType: "application/pdf" },
        analyzer,
        log,
      ),
    ).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.warn.mock.calls[0];
    expect(msg).toMatch(/failed/);
    expect(fields).toMatchObject({ resumeId: "resume-id", status: 500 });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("jane@example.com");
  });

  it("never rejects on a timeout", async () => {
    const log = fakeLog();
    const { client } = fakeClient(new Anthropic.APIConnectionTimeoutError());

    await expect(
      runResumeAnalysis(
        "resume-id",
        { fileBytes: PDF_BYTES, contentType: "application/pdf" },
        createClaudeResumeAnalyzer(client),
        log,
      ),
    ).resolves.toBeUndefined();
    expect(log.warn.mock.calls[0][0]).toMatchObject({ errorName: "APIConnectionTimeoutError" });
  });

  it("logs a skip (and stores nothing) for the disabled analyzer", async () => {
    const log = fakeLog();
    await runResumeAnalysis(
      "resume-id",
      { fileBytes: PDF_BYTES, contentType: "application/pdf" },
      disabledResumeAnalyzer,
      log,
    );
    expect(log.info).toHaveBeenCalledWith(
      { resumeId: "resume-id", reason: "disabled" },
      "resume analysis skipped",
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs an unreadable document as a warning and stores nothing", async () => {
    const log = fakeLog();
    const { client } = fakeClient(
      textReply({ readable: false, suggested_titles: [], summary: "" }),
    );
    await runResumeAnalysis(
      "resume-id",
      { fileBytes: PDF_BYTES, contentType: "application/pdf" },
      createClaudeResumeAnalyzer(client),
      log,
    );
    expect(log.warn.mock.calls[0][1]).toMatch(/unreadable/);
  });
});
