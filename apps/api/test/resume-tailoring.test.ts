import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { createAnthropicClientProvider } from "../src/integrations/anthropic/client.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import type { AiUsageEvent, UsageRecorder } from "../src/integrations/anthropic/usage.js";
import { buildTailoringAiDependencies } from "../src/integrations/anthropic/wiring.js";
import {
  MAX_JOB_DESCRIPTION_CHARS,
  MAX_TAILORING_OUTPUT_TOKENS,
  MAX_TAILORING_SUGGESTIONS,
  type RawTailoringChange,
  type ResumeParagraph,
  TAILORING_MODEL,
  TAILORING_PREAMBLE,
  TAILORING_SCHEMA,
  TailoringError,
  type TailoringInput,
  type TailoringLengthConstraint,
  buildTailoringPayload,
  createClaudeTailoringSuggester,
  disabledTailoringSuggester,
  maxReplacementChars,
  parseTailoringResponse,
  resolveTailoringSuggestions,
} from "../src/resumes/tailoring.js";

// --------------------------------------------------------------------------
// Tailoring suggestions (ticket ee665fb): the AI call that turns a job
// description plus a resume into discrete, individually approvable wording
// changes.
//
// NO NETWORK AND NO SPEND. Every Anthropic interaction goes through a
// hand-written fake of AnthropicMessagesClient -- same pattern as
// test/applybot-field-mapper.test.ts and test/resume-analysis.test.ts --
// and test/setup/no-live-anthropic.ts makes a live request impossible
// anyway. The live measurement lives in
// scripts/eval-tailoring-suggestions.ts behind --live, like
// scripts/eval-resume-titles.ts.
//
// What this file is about, in order: the REQUEST (including what is
// deliberately not in it), ANCHOR RESOLUTION (the safety-critical part --
// requested vs. actual anchors, and refusing rather than guessing), the
// LENGTH CONSTRAINT actually biting, reply failures, and the feature label
// the call records under.
// --------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

function message(
  content: BetaMessage["content"],
  overrides: Partial<BetaMessage> = {},
): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: TAILORING_MODEL,
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 4100,
      output_tokens: 900,
      cache_creation_input_tokens: 2200,
      cache_read_input_tokens: 0,
    },
    ...overrides,
  } as unknown as BetaMessage;
}

function textReply(payload: unknown, overrides: Partial<BetaMessage> = {}): BetaMessage {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return message([{ type: "text", text, citations: null }] as BetaMessage["content"], overrides);
}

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
 * A small hand-written resume with the shapes that matter here: a heading,
 * two bullets of prose, a blank spacer paragraph, and -- deliberately --
 * TWO paragraphs with identical text, which is the ambiguity case.
 * Paragraph indices are non-contiguous on purpose: they are the caller's
 * own `<w:p>` positions, not this list's array positions.
 */
const PARAGRAPHS: ResumeParagraph[] = [
  { part: "word/document.xml", paragraphIndex: 3, text: "Senior Software Engineer" },
  {
    part: "word/document.xml",
    paragraphIndex: 4,
    text: "Built and operated the billing service that handles every customer invoice.",
  },
  { part: "word/document.xml", paragraphIndex: 5, text: "   " },
  {
    part: "word/document.xml",
    paragraphIndex: 6,
    text: "Mentored engineers and ran the on-call rotation.",
  },
  {
    part: "word/document.xml",
    paragraphIndex: 9,
    text: "Mentored engineers and ran the on-call rotation.",
  },
];

const JOB_DESCRIPTION = "We need a backend engineer who has owned payments infrastructure.";

function input(overrides: Partial<TailoringInput> = {}): TailoringInput {
  return {
    jobDescription: JOB_DESCRIPTION,
    paragraphs: PARAGRAPHS,
    lengthConstraint: { mode: "unbounded" },
    ...overrides,
  };
}

/** A model change naming paragraph 4, which is the unambiguous bullet. */
function billingChange(overrides: Partial<RawTailoringChange> = {}): RawTailoringChange {
  return {
    part: "word/document.xml",
    paragraphIndex: 4,
    originalText: "Built and operated the billing service that handles every customer invoice.",
    replacementText: "Owned the payments and billing service behind every customer invoice.",
    reason: "Names payments, which this posting asks for.",
    ...overrides,
  };
}

describe("the request", () => {
  it("sends the stable preamble as its own cached block and the resume as handles", async () => {
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(input());

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.model).toBe(TAILORING_MODEL);
    expect(call.max_tokens).toBe(MAX_TAILORING_OUTPUT_TOKENS);
    expect(call.output_config?.format).toEqual({
      type: "json_schema",
      schema: TAILORING_SCHEMA,
    });
    // Rewriting someone's own sentences without inventing anything is the
    // judgment call in this app; this is the one site that raises effort.
    expect(call.output_config?.effort).toBe("high");

    const blocks = call.messages[0].content as {
      type: string;
      text: string;
      cache_control?: unknown;
    }[];
    expect(blocks[0].text).toBe(TAILORING_PREAMBLE);
    expect(blocks[0].cache_control).toEqual({ type: "ephemeral" });
    // Everything per-call is in the second block, so the first stays
    // byte-identical and the cache breakpoint is worth having.
    expect(blocks[1].cache_control).toBeUndefined();
    expect(blocks[1].text).toContain(JOB_DESCRIPTION);
    // The paragraph handles the .docx step will need, as sent.
    expect(blocks[1].text).toContain('"paragraphIndex":9');
    expect(blocks[1].text).toContain('"part":"word/document.xml"');
  });

  it("asks for no score of any kind -- neither the schema nor the prompt allows one", () => {
    // Scope-out: the epic's "81% to 91%" is measured by re-scoring the
    // tailored file, never asserted by the model about its own work.
    const schema = JSON.stringify(TAILORING_SCHEMA);
    expect(schema).not.toMatch(/score|percent|improve[md]/i);
    expect(TAILORING_SCHEMA.properties.changes.items.additionalProperties).toBe(false);
    expect(TAILORING_PREAMBLE).toContain("DO NOT SCORE ANYTHING");
    // THE TRUTHFULNESS RULE'S SCOPE VERB, pinned because insertion is the
    // thing most likely to erode it and because it already eroded once:
    // 63dc09e's first draft widened "says" to "evidences", which licensed a
    // conclusion the resume supports but never makes ("Senior Engineer" plus
    // "mentored four engineers" -> "led the team's engineering practice") and
    // licensed attaching a skills-list language to a job that never
    // mentioned it. Neither is a title, metric or tool, so the prohibition
    // list below does not catch them -- only the verb does. Its fable
    // reviewer caught it; Nicole could not have, because invented content
    // reads as BETTER tailoring, not worse.
    expect(TAILORING_PREAMBLE).toContain("Only ever RE-WORD what");
    expect(TAILORING_PREAMBLE).toContain("the resume already SAYS");
    expect(TAILORING_PREAMBLE).not.toMatch(/evidences elsewhere|resume already shows/);
    // An insertion's source has to be CHECKABLE on the approval card, not
    // asserted: the only place the model can point is `reason`.
    expect(TAILORING_PREAMBLE).toContain("`reason` names that paragraph");
    expect(TAILORING_SCHEMA.properties.changes.items.properties.reason.description).toContain(
      "name the paragraph of this resume whose content the new line re-words",
    );
    expect(TAILORING_PREAMBLE).toContain(
      "STATE A CONCLUSION THE RESUME SUPPORTS BUT DOES NOT MAKE",
    );
    expect(TAILORING_PREAMBLE).toContain(
      "ATTACH A SKILL, TOOL OR RESPONSIBILITY TO A ROLE OR PERIOD",
    );
    // And no example that recommends DUPLICATION: under "never drop" plus
    // stands-alone, lifting a detail out of a crowded bullet onto its own
    // line leaves it in both places.
    expect(TAILORING_PREAMBLE).not.toMatch(/crowded bullet/);
    // THE SCHEMA NOW MODELS AN INSERTION, and this is the line that used to
    // assert it must not (Nicole, 2026-12-17: substitution only). She
    // reversed that herself on 2026-12-23 -- "if the tailoring is going to
    // pull its weight, we have to allow insertion" -- once the engine had
    // been validated on two real resumes (ticket 63dc09e). The SCORE ban
    // above is untouched and is still checked on the same string: the model
    // may now name an ACTION, and still may not assert an OUTCOME.
    expect(schema).toMatch(/"insert_after"/);
    expect(schema).toMatch(/"insertedText"/);
  });

  it("drops whitespace-only paragraphs but keeps every surviving index as its own", () => {
    const payload = buildTailoringPayload(PARAGRAPHS, { mode: "unbounded" });
    expect(payload.map((entry) => entry.paragraphIndex)).toEqual([3, 4, 6, 9]);
    expect(payload.every((entry) => entry.maxReplacementChars === undefined)).toBe(true);
  });

  it("truncates a scraped job description rather than paying for all of it", async () => {
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(
      input({ jobDescription: "x".repeat(MAX_JOB_DESCRIPTION_CHARS + 500) }),
    );
    const suffix = (calls[0].messages[0].content as { text: string }[])[1].text;
    expect(suffix).toContain("[truncated]");
    expect(suffix).not.toContain("x".repeat(MAX_JOB_DESCRIPTION_CHARS + 1));
  });

  it("spends nothing when there is nothing to tailor, or no key at all", async () => {
    const empty = fakeClient(textReply({ changes: [] }));
    await expect(
      createClaudeTailoringSuggester(empty.client).suggest(
        input({ paragraphs: [{ part: "word/document.xml", paragraphIndex: 0, text: "  " }] }),
      ),
    ).resolves.toEqual({ status: "skipped", reason: "empty_resume" });

    const noJob = fakeClient(textReply({ changes: [] }));
    await expect(
      createClaudeTailoringSuggester(noJob.client).suggest(input({ jobDescription: "\n " })),
    ).resolves.toEqual({ status: "skipped", reason: "empty_job_description" });

    expect(empty.calls).toHaveLength(0);
    expect(noJob.calls).toHaveLength(0);
    await expect(disabledTailoringSuggester.suggest(input())).resolves.toEqual({
      status: "skipped",
      reason: "disabled",
    });
  });
});

describe("anchoring: requested vs. actual", () => {
  it("anchors a well-formed change to the paragraph it names, with OUR text as the expected text", () => {
    // The model quoted the paragraph with stray whitespace -- close
    // enough to identify it, not close enough to be what the engine
    // compares against.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [billingChange({ originalText: `  ${billingChange().originalText} ` })],
      input(),
    );

    expect(refusals).toEqual([]);
    expect(suggestions).toHaveLength(1);
    const [suggestion] = suggestions;
    expect(suggestion.operation).toBe("replace");
    expect(suggestion.placement).toBe("as_requested");
    expect(suggestion.suggestionId).toBe("word/document.xml#4");
    expect(suggestion.actualAnchor).toEqual({
      part: "word/document.xml",
      paragraphIndex: 4,
      expectedText: PARAGRAPHS[1].text,
    });
    // The requested anchor is kept verbatim, model quotation included.
    expect(suggestion.requestedAnchor.expectedText).toBe(`  ${billingChange().originalText} `);
  });

  it("relocates a change whose index is wrong, flags it, and keeps BOTH anchors", () => {
    // Nicole, 2026-12-17: a change that cannot go exactly where asked goes
    // nearby and is FLAGGED -- never dropped, never moved silently.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [billingChange({ paragraphIndex: 7 })],
      input(),
    );

    expect(refusals).toEqual([]);
    expect(suggestions).toHaveLength(1);
    const [suggestion] = suggestions;
    expect(suggestion.placement).toBe("relocated");
    expect(suggestion.requestedAnchor.paragraphIndex).toBe(7);
    expect(suggestion.actualAnchor.paragraphIndex).toBe(4);
    // The id follows the ACTUAL anchor: an approval identifies the
    // paragraph that will be edited, not the one the model misnamed.
    expect(suggestion.suggestionId).toBe("word/document.xml#4");
  });

  it("REFUSES rather than guessing when the quoted text matches two paragraphs", () => {
    // This is spike 1's worst finding (out/4-text-boxes.unscoped.docx): a
    // text match with several sites, the first one taken, a change the
    // user never approved in a file that opens perfectly.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [
        billingChange({
          paragraphIndex: 8,
          originalText: "Mentored engineers and ran the on-call rotation.",
        }),
      ],
      input(),
    );

    expect(suggestions).toEqual([]);
    expect(refusals).toEqual([
      {
        reason: "ambiguous_anchor",
        requestedAnchor: {
          part: "word/document.xml",
          paragraphIndex: 8,
          expectedText: "Mentored engineers and ran the on-call rotation.",
        },
      },
    ]);
  });

  it("still anchors one of two identical paragraphs when the index itself is right", () => {
    // Ambiguity is only a problem when the ADDRESS does not resolve. With
    // a matching index the positional anchor settles it, which is the
    // whole reason the schema carries both halves.
    const { suggestions } = resolveTailoringSuggestions(
      [
        billingChange({
          paragraphIndex: 9,
          originalText: "Mentored engineers and ran the on-call rotation.",
        }),
      ],
      input(),
    );
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].placement).toBe("as_requested");
    expect(suggestions[0].actualAnchor.paragraphIndex).toBe(9);
  });

  it("refuses an anchor that resolves to nothing we sent, by text or by part", () => {
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [
        billingChange({ originalText: "A sentence that is not in this resume." }),
        billingChange({ part: "word/header1.xml" }),
        // A blank paragraph was never sent, so a change to it is
        // unresolvable rather than silently applied to a spacer.
        billingChange({ paragraphIndex: 5, originalText: "   " }),
      ],
      input(),
    );

    expect(suggestions).toEqual([]);
    expect(refusals.map((refusal) => refusal.reason)).toEqual([
      "unresolvable_anchor",
      "unknown_part",
      "unresolvable_anchor",
    ]);
  });

  it("keeps the first change to a paragraph and refuses a second, so every suggestion stands alone", () => {
    // Two edits to one paragraph cannot both be approved independently --
    // approving both is undefined, and Nicole approves each one on its own.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [billingChange(), billingChange({ replacementText: "Owned payments end to end." })],
      input(),
    );
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].replacementText).toBe(billingChange().replacementText);
    expect(refusals.map((refusal) => refusal.reason)).toEqual(["duplicate_anchor"]);
  });

  it("refuses a replacement that would delete the paragraph or change nothing", () => {
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [
        billingChange({ replacementText: "   " }),
        billingChange({
          paragraphIndex: 6,
          originalText: "Mentored engineers and ran the on-call rotation.",
          replacementText: " Mentored engineers and ran the on-call rotation. ",
        }),
      ],
      input(),
    );
    expect(suggestions).toEqual([]);
    expect(refusals.map((refusal) => refusal.reason)).toEqual(["empty_replacement", "no_change"]);
  });

  it("caps the approval queue, refusing the overflow rather than cutting it silently", () => {
    const many: ResumeParagraph[] = Array.from(
      { length: MAX_TAILORING_SUGGESTIONS + 2 },
      (_, i) => ({
        part: "word/document.xml",
        paragraphIndex: i,
        text: `Original sentence number ${i} about delivery work.`,
      }),
    );
    const changes = many.map((paragraph) => ({
      part: paragraph.part,
      paragraphIndex: paragraph.paragraphIndex,
      originalText: paragraph.text,
      replacementText: `Rewritten sentence ${paragraph.paragraphIndex}.`,
      reason: "r",
    }));
    const { suggestions, refusals } = resolveTailoringSuggestions(
      changes,
      input({ paragraphs: many }),
    );
    expect(suggestions).toHaveLength(MAX_TAILORING_SUGGESTIONS);
    expect(refusals.map((refusal) => refusal.reason)).toEqual(["over_limit", "over_limit"]);
  });
});

describe("the length constraint", () => {
  const tight: TailoringLengthConstraint = { mode: "within_percent", percent: 5 };

  it("gives every paragraph its own character budget in the prompt", () => {
    const payload = buildTailoringPayload(PARAGRAPHS, tight);
    const original = PARAGRAPHS[1].text.length;
    expect(payload[1].maxReplacementChars).toBe(Math.floor(original * 1.05));
    expect(maxReplacementChars(100, { mode: "within_percent", percent: 0 })).toBe(100);
    expect(maxReplacementChars(100, { mode: "unbounded" })).toBeNull();
    // A negative percent is clamped, not honoured: a tight rerun must not
    // become a refuse-everything run.
    expect(maxReplacementChars(100, { mode: "within_percent", percent: -50 })).toBe(100);
  });

  it("measurably produces shorter replacements: the same reply, bounded, keeps only the short ones", () => {
    // The acceptance criterion, measured rather than asserted. One reply,
    // two modes: the long rewrite survives unbounded and is refused when
    // bounded, so the mean kept replacement length drops.
    const longer = billingChange({
      replacementText:
        "Owned, built and operated the payments and billing infrastructure that handles every single customer invoice end to end.",
    });
    const shorter = billingChange({
      paragraphIndex: 6,
      originalText: "Mentored engineers and ran the on-call rotation.",
      replacementText: "Mentored engineers; ran on-call.",
    });
    const mean = (constraint: TailoringLengthConstraint): number => {
      const { suggestions } = resolveTailoringSuggestions(
        [longer, shorter],
        input({ lengthConstraint: constraint }),
      );
      return (
        suggestions.reduce((total, suggestion) => total + suggestion.replacementText.length, 0) /
        suggestions.length
      );
    };

    const unboundedMean = mean({ mode: "unbounded" });
    const boundedMean = mean(tight);
    expect(boundedMean).toBeLessThan(unboundedMean);

    const bounded = resolveTailoringSuggestions(
      [longer, shorter],
      input({ lengthConstraint: tight }),
    );
    expect(bounded.suggestions.map((suggestion) => suggestion.suggestionId)).toEqual([
      "word/document.xml#6",
    ]);
    expect(bounded.refusals).toEqual([
      {
        reason: "too_long",
        requestedAnchor: {
          part: "word/document.xml",
          paragraphIndex: 4,
          expectedText: longer.originalText,
        },
      },
    ]);
    // Every kept replacement is within its own paragraph's budget -- the
    // code check, not just the prompt's request.
    for (const suggestion of bounded.suggestions) {
      expect(suggestion.replacementText.length).toBeLessThanOrEqual(
        maxReplacementChars(suggestion.actualAnchor.expectedText.length, tight) ?? 0,
      );
    }
  });

  it("tells the model the mode it is in, because the budget alone is not an instruction", async () => {
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(input({ lengthConstraint: tight }));
    const suffix = (calls[0].messages[0].content as { text: string }[])[1].text;
    expect(suffix).toContain("LENGTH IS CONSTRAINED");
    expect(suffix).toContain("maxReplacementChars");

    const loose = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(loose.client).suggest(input());
    const looseSuffix = (loose.calls[0].messages[0].content as { text: string }[])[1].text;
    expect(looseSuffix).not.toContain("LENGTH IS CONSTRAINED");
  });
});

describe("a reply that cannot be used", () => {
  it("throws a fixed reason code for every unusable reply, and never echoes model text", () => {
    const cases: [BetaMessage, TailoringError["reason"]][] = [
      [
        textReply({ changes: [] }, { stop_reason: "refusal", stop_details: { category: "other" } }),
        "refusal",
      ],
      [textReply({ changes: [] }, { stop_reason: "max_tokens" }), "max_tokens"],
      [textReply("   "), "no_text"],
      [textReply("not json at all"), "invalid_json"],
      [textReply([1, 2]), "invalid_shape"],
      [textReply({ changes: {} }), "invalid_shape"],
      [textReply({ changes: [{ part: 1 }] }), "invalid_shape"],
      [textReply({ changes: [{ ...billingChange(), paragraphIndex: 4.5 }] }), "invalid_shape"],
      [textReply({ changes: [{ ...billingChange(), replacementText: 42 }] }), "invalid_shape"],
    ];
    for (const [reply, reason] of cases) {
      try {
        parseTailoringResponse(reply);
        expect.unreachable(`expected ${reason}`);
      } catch (error) {
        expect(error).toBeInstanceOf(TailoringError);
        expect((error as TailoringError).reason).toBe(reason);
      }
    }
  });

  it("reads the text AFTER a server-side fallback block, not the declined attempt", () => {
    const reply = message([
      { type: "fallback" },
      { type: "text", text: JSON.stringify({ changes: [billingChange()] }), citations: null },
    ] as unknown as BetaMessage["content"]);
    expect(parseTailoringResponse(reply).changes).toHaveLength(1);
  });

  it("ignores any extra field a reply carries, including a score it was told not to send", () => {
    const [change] = parseTailoringResponse(
      textReply({
        // `operation` is no longer an extra field -- it is read (ticket
        // 63dc09e) -- so the extras here are a score it was told not to
        // send and a positional hint the shape has never had.
        changes: [{ ...billingChange(), projectedScore: 91, insertAfterIndex: 4 }],
      }),
    ).changes;
    expect(Object.keys(change).sort()).toEqual([
      "operation",
      "originalText",
      "paragraphIndex",
      "part",
      "reason",
      "replacementText",
    ]);
  });
});

// --------------------------------------------------------------------------
// THE POSITIONING (ticket 7bc03a9).
//
// WHAT THESE TESTS PROVE AND WHAT THEY DO NOT. They prove the SHAPE: that
// the schema asks for a positioning before it asks for any change, that the
// preamble contains the instruction and still contains the independence
// rule, and that the parser and the outcome carry the field through without
// ever discarding a usable suggestion set over it. They prove NOTHING about
// whether the live model actually picks one position and holds it, or
// whether domain fit moves -- a prompt is not testable by assertion. That
// measurement is scripts/eval-tailoring-suggestions.ts, run --live.
// --------------------------------------------------------------------------
describe("the positioning", () => {
  it("asks for the position BEFORE any change, and requires it", () => {
    // Property ORDER is the only ordering lever we have -- but do NOT
    // overstate it, as an earlier version of this comment did. The
    // structured-output docs say nothing about key emission order and JSON
    // objects are unordered, so schema-order emission is a strong tendency,
    // not a contract (fable review of 7bc03a9 checked the live docs).
    // Separately, this model runs adaptive thinking at effort "high", so
    // the positioning is decided before any output token regardless of
    // where the key sits. What ordering buys is that the LABEL CONDITIONS
    // THE CHANGE TEXT THAT FOLLOWS, rather than being a summary written
    // after twelve decisions were already made. That is real and modest.
    // Worth keeping and worth pinning; not worth calling the mechanism.
    expect(Object.keys(TAILORING_SCHEMA.properties)).toEqual(["positioning", "changes"]);
    expect(TAILORING_SCHEMA.required).toEqual(["positioning", "changes"]);
    // Still no score, with a second top-level field in the schema (the
    // guard above re-runs against the new shape). The insertion half of
    // this assertion moved to the test above when ticket 63dc09e lifted
    // that ban.
    const schema = JSON.stringify(TAILORING_SCHEMA);
    expect(schema).not.toMatch(/score|percent|improve[md]/i);
  });

  it("tells the model to choose one position and write every change to serve it", () => {
    expect(TAILORING_PREAMBLE).toContain("DECIDE THE POSITIONING FIRST");
    expect(TAILORING_PREAMBLE).toContain("decide what this posting wants this person to be");
    // The named failure mode this instruction exists to replace.
    expect(TAILORING_PREAMBLE).toContain("Do not pick a different emphasis for");
  });

  it("does NOT relax the independence rule in order to add a shared direction", () => {
    // THE CONSTRAINT THAT MUST NOT MOVE. "Serve one story" must never
    // become "these changes only make sense together": the user approves
    // each change individually and may approve any subset, so a change that
    // needs another one is unapprovable. The original rule, verbatim:
    expect(TAILORING_PREAMBLE).toContain("Never write two changes that only");
    expect(TAILORING_PREAMBLE).toContain(
      "never refer to another change, and never rely on a change being approved.",
    );
    // And the new section restates it in its own terms rather than leaving
    // the reader to reconcile two sections, naming the exact distinction:
    // a direction every change points in, not a plan they carry out.
    expect(TAILORING_PREAMBLE).toContain("EVERY CHANGE STILL STANDS COMPLETELY ALONE");
    expect(TAILORING_PREAMBLE).toContain("never a plan the changes carry out");
    expect(TAILORING_PREAMBLE).toContain("may not refer to");
    // Approving a subset must weaken the lean, never break the document.
    expect(TAILORING_PREAMBLE).toContain("Approving half of them");
  });

  it("carries the chosen position through the parser and into the outcome", async () => {
    const { client } = fakeClient(
      textReply({
        positioning: "  Backend specialist with payments ownership  ",
        changes: [billingChange()],
      }),
    );
    const outcome = await createClaudeTailoringSuggester(client).suggest(input());
    expect(outcome.status).toBe("suggested");
    if (outcome.status !== "suggested") return;
    expect(outcome.positioning).toBe("Backend specialist with payments ownership");
    // It changed nothing about anchoring: the suggestion is resolved
    // exactly as it is without a positioning.
    expect(outcome.suggestions).toHaveLength(1);
    expect(outcome.suggestions[0].suggestionId).toBe("word/document.xml#4");
  });

  it("never throws away a usable suggestion set over a missing or unusable label", () => {
    // A caption is worth less than the most expensive call in the app.
    // Missing, blank and wrong-typed all degrade to null -- not to
    // invalid_shape, which would discard twelve approvable changes.
    for (const positioning of [undefined, "", "   ", 7, { label: "backend" }, null]) {
      const reply = parseTailoringResponse(textReply({ positioning, changes: [billingChange()] }));
      expect(reply.positioning).toBeNull();
      expect(reply.changes).toHaveLength(1);
    }
  });
});

describe("usage recording", () => {
  function recordingProvider() {
    const events: AiUsageEvent[] = [];
    const recorder: UsageRecorder = {
      record(event) {
        events.push(event);
      },
    };
    const { client, calls } = fakeClient(textReply({ changes: [billingChange()] }));
    return { events, calls, provider: createAnthropicClientProvider(client, recorder) };
  }

  it("records the call as `resume_tailoring`, through the production wiring", async () => {
    const { events, provider } = recordingProvider();
    const { tailoringSuggester } = buildTailoringAiDependencies(provider);

    const outcome = await tailoringSuggester.suggest(input());
    expect(outcome.status).toBe("suggested");
    expect(events).toHaveLength(1);
    expect(events[0].feature).toBe("resume_tailoring");
    expect(events[0].outcome).toBe("ok");
    // The most expensive per-action call in the app: the token fields are
    // the point of recording it at all (epic cc203ca).
    expect(events[0].inputTokens).toBe(4100);
    expect(events[0].outputTokens).toBe(900);
    expect(events[0].cacheCreationInputTokens).toBe(2200);
  });

  it("records nothing and calls nothing when ANTHROPIC_API_KEY is unset", async () => {
    const { tailoringSuggester } = buildTailoringAiDependencies(null);
    await expect(tailoringSuggester.suggest(input())).resolves.toEqual({
      status: "skipped",
      reason: "disabled",
    });
  });
});
