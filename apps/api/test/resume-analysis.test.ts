import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import {
  type AnthropicMessagesClient,
  createAnthropicClientFromEnv,
} from "../src/integrations/anthropic/client.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import {
  MAX_FEDERAL_TITLES,
  MAX_SUGGESTED_TITLES,
  RESUME_ANALYSIS_MODEL,
  ResumeAnalysisError,
  type ResumeAnalyzer,
  createClaudeResumeAnalyzer,
  disabledResumeAnalyzer,
  isSupportedResumeContentType,
  mergeTitleSuggestions,
  parseAnalysisResponse,
  runResumeAnalysis,
  sanitizeTitles,
  splitConjoinedTitles,
} from "../src/resumes/analysis.js";
import { DOCX_CONTENT_TYPE, MAX_DOCUMENT_XML_INFLATED_BYTES } from "../src/resumes/docx-text.js";
import {
  buildTestDocx,
  buildTestDocxWithBody,
  buildZipWithoutDocumentXml,
} from "./helpers/docx-fixture.js";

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
  federal_titles: ["IT Specialist"],
  summary: "A backend-leaning software engineer with six years of distributed-systems work.",
};

/** What GOOD_REPLY is stored as: current-field titles first, then federal. */
const GOOD_TITLES = [...GOOD_REPLY.suggested_titles, ...GOOD_REPLY.federal_titles];

/** A reply whose titles are `current` + `federal`, everything else as GOOD_REPLY. */
function titlesReply(current: unknown[], federal: unknown[] = []) {
  return textReply({ ...GOOD_REPLY, suggested_titles: current, federal_titles: federal });
}

function storedTitles(reply: BetaMessage): string[] {
  const outcome = parseAnalysisResponse(reply);
  if (outcome.status !== "analyzed") throw new Error(`expected analyzed, got ${outcome.status}`);
  return outcome.analysis.suggestedTitles;
}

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
      analysis: { suggestedTitles: GOOD_TITLES, summary: GOOD_REPLY.summary },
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

  // ------------------------------------------------------------------------
  // Ticket 384f0d5's prompt guidance, ported from the reference app. These
  // pin that each measured fix is still IN the request; whether the model
  // follows it can only be checked live (scripts/eval-resume-titles.ts).
  // ------------------------------------------------------------------------

  async function sentRequest() {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: PDF_BYTES,
      contentType: "application/pdf",
    });
    return calls[0];
  }

  it("asks for a separate federal_titles list in the response schema", async () => {
    const params = await sentRequest();
    const format = params.output_config?.format as { schema: Record<string, unknown> };
    expect(format.schema).toMatchObject({
      properties: { federal_titles: { type: "array", items: { type: "string" } } },
      required: expect.arrayContaining([
        "readable",
        "suggested_titles",
        "federal_titles",
        "summary",
      ]),
    });
  });

  it("weights the most recent roles over the earliest ones (reference ticket 6487ed8)", async () => {
    const system = String((await sentRequest()).system);
    expect(system).toMatch(/MOST RECENT roles/);
    expect(system).toMatch(/Read the dates/);
    expect(system).toMatch(/EARLIEST entries are wrong/);
    // ...without turning that into a ban on other sectors' names for the
    // same current work, which the first draft of 6487ed8's fix did.
    expect(system).toMatch(/era, not about sector|about era, not sector/);
  });

  it("asks for federal titles ALONGSIDE current-field ones, for the SAME current field", async () => {
    const system = String((await sentRequest()).system);
    expect(system).toMatch(/SAME current field/);
    expect(system).toMatch(/in addition to suggested_titles, never a replacement/);
    expect(system).toMatch(/1 or 2 titles/);
  });

  it("illustrates federal titles across four unrelated fields and forbids copying them (reference ticket 17a5c8f)", async () => {
    const system = String((await sentRequest()).system);
    // One field's examples alone were copied verbatim onto every resume.
    for (const example of [
      "IT Specialist",
      "Writer-Editor",
      "Technical Information Specialist",
      "Public Health Nurse",
      "Internal Revenue Agent",
    ]) {
      expect(system).toContain(example);
    }
    expect(system).toMatch(/DERIVE them from THIS resume's own current field/);
    expect(system).toMatch(/not a menu to pick from/);
    expect(system).toMatch(/Do NOT output "IT Specialist".*current field is not software/);
    expect(system).toMatch(/any field not listed/);
  });

  it("asks for a generic + specific mix and the shortest real phrasing (reference ticket 976a782)", async () => {
    const system = String((await sentRequest()).system);
    expect(system).toMatch(/MIX of specificity/);
    expect(system).toMatch(/GENERIC, board-common role phrase on its own/);
    expect(system).toContain('prefer "Backend Engineer" over "Backend Software Engineer"');
    expect(system).toMatch(
      /never join two role or domain concepts|Never join two role or domain concepts/,
    );
    expect(system).toContain("Health and Safety Engineer");
  });

  it("asks for at least six current-field titles, not a thin list (reference ticket 6487ed8: three was a legal answer)", async () => {
    const system = String((await sentRequest()).system);
    expect(system).toMatch(/suggested_titles: 6 or 7 titles/);
    expect(system).not.toMatch(/3 to \d/);
  });

  it("accepts a content type with parameters and different casing", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: PDF_BYTES,
      contentType: "Application/PDF; charset=binary",
    });
    expect(calls).toHaveLength(1);
  });

  // Ticket b16765a: .docx moved from "always skipped" to "analyzed via
  // extracted text" -- see the "createClaudeResumeAnalyzer (.docx)" describe
  // block below for that behavior. This test now pins the STILL-skipped
  // case: a format that is neither PDF nor .docx (e.g. legacy .doc, which
  // the splash page's file picker also accepts -- see analyze()'s own
  // comment on why upload does no content-type validation at all).
  it("skips a still-unsupported format (e.g. legacy .doc) without making any API call", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: Buffer.from("legacy .doc bytes (not actually valid OLE2, for this test)"),
      contentType: "application/msword",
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
      textReply({ readable: false, suggested_titles: [], federal_titles: [], summary: "" }),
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

// ----------------------------------------------------------------------
// .docx (ticket b16765a). Text is extracted locally (src/resumes/
// docx-text.ts) and sent as a `text` content block instead of a
// `document` block -- see that module's header comment for why text
// extraction, not server-side PDF conversion, was chosen. Every fixture
// here is an in-memory .docx built by test/helpers/docx-fixture.ts from
// plain string literals (all invented), never a committed binary file.
// ----------------------------------------------------------------------
describe("createClaudeResumeAnalyzer (.docx)", () => {
  const DOCX_BYTES = buildTestDocx([
    "Jordan Avery",
    "jordan.avery@example.com -- 555-0101",
    "Backend Engineer with six years of distributed-systems experience.",
  ]);

  it("extracts the .docx's text and sends it as a `text` content block, not a `document` block", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: DOCX_BYTES,
      contentType: DOCX_CONTENT_TYPE,
    });

    expect(calls).toHaveLength(1);
    const content = calls[0].messages[0].content as Anthropic.Beta.Messages.BetaContentBlockParam[];
    expect(content[0]).toEqual({
      type: "text",
      text: "Jordan Avery\njordan.avery@example.com -- 555-0101\nBackend Engineer with six years of distributed-systems experience.",
    });
    // Same second block (the fixed instruction) as the PDF path -- only
    // the resume-delivery mechanism differs by format.
    expect(content[1]).toEqual({ type: "text", text: expect.any(String) });

    expect(outcome).toEqual({
      status: "analyzed",
      analysis: { suggestedTitles: GOOD_TITLES, summary: GOOD_REPLY.summary },
    });
  });

  it("accepts a .docx content type with parameters and different casing, same as the PDF path", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: DOCX_BYTES,
      contentType: `${DOCX_CONTENT_TYPE.toUpperCase()} ; charset=binary`,
    });
    expect(calls).toHaveLength(1);
  });

  it("skips a file labelled .docx whose bytes cannot be read as one (not a zip), without making any API call", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: Buffer.from("definitely not a docx"),
      contentType: DOCX_CONTENT_TYPE,
    });

    expect(outcome).toEqual({ status: "skipped", reason: "not_a_docx" });
    expect(calls).toHaveLength(0);
  });

  it("skips a file labelled .docx that is a valid zip but has no word/document.xml part, without making any API call", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: buildZipWithoutDocumentXml(),
      contentType: DOCX_CONTENT_TYPE,
    });

    expect(outcome).toEqual({ status: "skipped", reason: "not_a_docx" });
    expect(calls).toHaveLength(0);
  });

  it("skips a .docx with no visible text, without making any API call", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: buildTestDocx([]),
      contentType: DOCX_CONTENT_TYPE,
    });

    expect(outcome).toEqual({ status: "skipped", reason: "not_a_docx" });
    expect(calls).toHaveLength(0);
  });

  it("skips a .docx whose document.xml trips the size cap with its OWN reason, not the misleading not_a_docx (b16765a re-review follow-up)", async () => {
    // A perfectly valid .docx -- just one docx-text.ts judges too large to
    // read (see MAX_DOCUMENT_XML_INFLATED_BYTES's own comment). Before this
    // follow-up, this collapsed to the SAME "not_a_docx" reason as a file
    // that isn't a resume at all, which actively misleads anyone debugging
    // "why did this CV get no titles" -- this is not that case.
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const filler = "x".repeat(MAX_DOCUMENT_XML_INFLATED_BYTES + 1024);
    const body = `<w:p><w:r><w:t xml:space="preserve">${filler}</w:t></w:r></w:p>`;

    const outcome = await createClaudeResumeAnalyzer(client).analyze({
      fileBytes: buildTestDocxWithBody(body),
      contentType: DOCX_CONTENT_TYPE,
    });

    expect(outcome).toEqual({ status: "skipped", reason: "docx_too_large" });
    expect(calls).toHaveLength(0);
  });

  it("propagates API failures for a .docx the same way as for a PDF", async () => {
    const failure = new Anthropic.APIConnectionTimeoutError();
    const { client, calls } = fakeClient(failure);

    await expect(
      createClaudeResumeAnalyzer(client).analyze({
        fileBytes: DOCX_BYTES,
        contentType: DOCX_CONTENT_TYPE,
      }),
    ).rejects.toBe(failure);
    expect(calls).toHaveLength(1);
  });
});

describe("isSupportedResumeContentType", () => {
  it("accepts PDF and .docx, with parameters and any casing", () => {
    expect(isSupportedResumeContentType("application/pdf")).toBe(true);
    expect(isSupportedResumeContentType("Application/PDF; charset=binary")).toBe(true);
    expect(isSupportedResumeContentType(DOCX_CONTENT_TYPE)).toBe(true);
    expect(isSupportedResumeContentType(`${DOCX_CONTENT_TYPE.toUpperCase()}; x=1`)).toBe(true);
  });

  it("rejects anything else, including legacy .doc", () => {
    expect(isSupportedResumeContentType("application/msword")).toBe(false);
    expect(isSupportedResumeContentType("text/plain")).toBe(false);
    expect(isSupportedResumeContentType("image/png")).toBe(false);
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
    ["missing summary", { readable: true, suggested_titles: [], federal_titles: [] }],
    [
      "titles not an array",
      { readable: true, suggested_titles: "Engineer", federal_titles: [], summary: "x" },
    ],
    ["missing federal_titles", { readable: true, suggested_titles: [], summary: "x" }],
    [
      "federal_titles not an array",
      { readable: true, suggested_titles: [], federal_titles: "IT Specialist", summary: "x" },
    ],
    [
      "readable not a boolean",
      { readable: "yes", suggested_titles: [], federal_titles: [], summary: "x" },
    ],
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
      analysis: { suggestedTitles: GOOD_TITLES, summary: GOOD_REPLY.summary },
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
      parseAnalysisResponse(
        textReply({ readable: true, suggested_titles: [], federal_titles: [], summary: " s " }),
      ),
    ).toEqual({ status: "analyzed", analysis: { suggestedTitles: [], summary: "s" } });
  });

  // Ticket 384f0d5: the conjoined-chip fix is enforced in code, on the
  // model's reply, not only asked for in the prompt.
  it("splits a comma-joined title from the model into separate chips, dropping the one-word fragment", () => {
    expect(
      storedTitles(titlesReply(["Software Engineer, Microservices", "Cloud Engineer"])),
    ).toEqual(["Software Engineer", "Cloud Engineer"]);
  });

  it("splits a semicolon-joined title from the model into separate chips", () => {
    expect(storedTitles(titlesReply(["Backend Engineer; DevOps Engineer"]))).toEqual([
      "Backend Engineer",
      "DevOps Engineer",
    ]);
  });

  it("splits conjoined federal titles too, and still stores them after the current-field ones", () => {
    expect(
      storedTitles(titlesReply(["Registered Nurse"], ["Nurse; Public Health Nurse, Clinical"])),
    ).toEqual(["Registered Nurse", "Public Health Nurse"]);
  });
});

describe("splitConjoinedTitles", () => {
  it("splits on commas and semicolons", () => {
    expect(
      splitConjoinedTitles(["Software Engineer, Backend Engineer", "Data Engineer;Data Analyst"]),
    ).toEqual(["Software Engineer", "Backend Engineer", "Data Engineer", "Data Analyst"]);
  });

  it("drops split-off fragments under two words (a bare 'Billing' chip matches unrelated postings)", () => {
    expect(
      splitConjoinedTitles(["Product Manager, Billing", "Software Engineer; Microservices"]),
    ).toEqual(["Product Manager", "Software Engineer"]);
  });

  it("drops both halves when a joined entry splits into two single words", () => {
    expect(splitConjoinedTitles(["Nurse, Veterinarian"])).toEqual([]);
  });

  it("does NOT split on 'and' or '&' -- real titles contain them", () => {
    const titles = [
      "Health and Safety Engineer",
      "Learning and Development Manager",
      "Research & Development Engineer",
    ];
    expect(splitConjoinedTitles(titles)).toEqual(titles);
  });

  it("keeps a one-word title the model returned whole (reference ticket 16738f4)", () => {
    expect(splitConjoinedTitles(["Nurse", "Veterinarian"])).toEqual(["Nurse", "Veterinarian"]);
  });

  it("cleans a stray delimiter instead of deleting the only real piece", () => {
    expect(splitConjoinedTitles(["Nurse,", ", Paralegal", "Software Engineer;"])).toEqual([
      "Nurse",
      "Paralegal",
      "Software Engineer",
    ]);
  });

  it("normalizes whitespace and dedupes case-insensitively across entries", () => {
    expect(
      splitConjoinedTitles([
        "  Cloud   Engineer ",
        "Backend Engineer, cloud engineer",
        "BACKEND ENGINEER",
      ]),
    ).toEqual(["Cloud Engineer", "Backend Engineer"]);
  });

  it("ignores non-string and empty entries", () => {
    expect(splitConjoinedTitles([42, null, "", " , ; ", "Data Engineer"])).toEqual([
      "Data Engineer",
    ]);
  });
});

describe("mergeTitleSuggestions", () => {
  const eightCurrent = Array.from({ length: 8 }, (_, i) => `Current Title ${i}`);

  it("puts current-field titles first and federal titles after them", () => {
    expect(mergeTitleSuggestions(["Software Engineer"], ["IT Specialist"])).toEqual([
      "Software Engineer",
      "IT Specialist",
    ]);
  });

  it(`keeps the federal titles when the current-field list alone would fill all ${MAX_SUGGESTED_TITLES} slots`, () => {
    const merged = mergeTitleSuggestions(eightCurrent, ["IT Specialist", "Computer Scientist"]);
    expect(merged).toHaveLength(MAX_SUGGESTED_TITLES);
    expect(merged.slice(-2)).toEqual(["IT Specialist", "Computer Scientist"]);
    expect(merged.slice(0, -2)).toEqual(eightCurrent.slice(0, MAX_SUGGESTED_TITLES - 2));
  });

  it(`caps federal titles at ${MAX_FEDERAL_TITLES}, so they can never crowd out the current field (reference ticket 6487ed8)`, () => {
    const merged = mergeTitleSuggestions(eightCurrent, [
      "Program Analyst",
      "IT Specialist",
      "Computer Scientist",
      "Computer Engineer",
    ]);
    expect(merged.filter((t) => !t.startsWith("Current"))).toEqual([
      "Program Analyst",
      "IT Specialist",
    ]);
    expect(merged).toHaveLength(MAX_SUGGESTED_TITLES);
  });

  it("counts the federal cap after splitting, so a conjoined federal entry can't smuggle in extra chips", () => {
    expect(
      mergeTitleSuggestions(eightCurrent, ["IT Specialist, Computer Scientist", "Program Analyst"]),
    ).toEqual([...eightCurrent.slice(0, 6), "IT Specialist", "Computer Scientist"]);
  });

  it("drops a federal title that duplicates a current-field one instead of spending a slot on it", () => {
    expect(
      mergeTitleSuggestions(["Accountant", "Staff Accountant"], ["accountant", "Auditor"]),
    ).toEqual(["Accountant", "Staff Accountant", "Auditor"]);
  });

  it("keeps a federal title whose current-field duplicate sits in the trimmed-off tail (fable review of 384f0d5)", () => {
    const current = [...eightCurrent.slice(0, 7), "Nurse"];
    const merged = mergeTitleSuggestions(current, ["Nurse", "Public Health Nurse"]);
    expect(merged).toEqual([...eightCurrent.slice(0, 6), "Nurse", "Public Health Nurse"]);
    expect(merged.filter((t) => t.toLowerCase() === "nurse")).toHaveLength(1);
  });

  it("gives a slot freed by a deduped federal title back to the current field", () => {
    const merged = mergeTitleSuggestions(eightCurrent, ["current title 0", "Auditor"]);
    expect(merged).toEqual([...eightCurrent.slice(0, 7), "Auditor"]);
  });

  it("gives the current field every slot when there are no federal titles", () => {
    expect(mergeTitleSuggestions(eightCurrent, [])).toEqual(eightCurrent);
  });

  it("applies the PUT /preferences rules to federal titles too", () => {
    expect(mergeTitleSuggestions([], ["x".repeat(201), "Bad\u0000Title", "IT Specialist"])).toEqual(
      ["IT Specialist"],
    );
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
  // Ticket 838fca8 changed the shape: this now returns a PROVIDER of
  // labelled clients and takes a required recorder (noopUsageRecorder here
  // -- these tests never make a call, so there is nothing to record).
  // Attribution itself is covered in test/ai-usage.test.ts.
  const fromEnv = (env: NodeJS.ProcessEnv) =>
    createAnthropicClientFromEnv({ recorder: noopUsageRecorder, env });

  it("returns null (feature off) when ANTHROPIC_API_KEY is unset or blank", () => {
    expect(fromEnv({})).toBeNull();
    expect(fromEnv({ ANTHROPIC_API_KEY: "   " })).toBeNull();
  });

  it("does not fall back to ANTHROPIC_AUTH_TOKEN -- only an explicit API key turns the feature on", () => {
    expect(fromEnv({ ANTHROPIC_AUTH_TOKEN: "tok" })).toBeNull();
  });

  it("builds a provider when a key is set (construction makes no request)", () => {
    const provider = fromEnv({ ANTHROPIC_API_KEY: "sk-ant-test" });
    expect(provider).not.toBeNull();
    // And what it hands out is a client -- labelled, by construction.
    expect(typeof provider?.forFeature("resume_analysis").beta.messages.create).toBe("function");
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
      textReply({ readable: false, suggested_titles: [], federal_titles: [], summary: "" }),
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
