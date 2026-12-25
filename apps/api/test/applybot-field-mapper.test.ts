import type Anthropic from "@anthropic-ai/sdk";
import { APPLYBOT_PREFERENCE_KEYS } from "@friendly-job-finder/shared";
import { describe, expect, it } from "vitest";
import {
  FIELD_MAPPING_MODEL,
  FIELD_MAPPING_PREAMBLE,
  FIELD_MAPPING_SCHEMA,
  FieldMappingError,
  MAX_FIELD_MAPPING_OUTPUT_TOKENS,
  buildMapperPayload,
  buildMapperSuffix,
  createClaudeFieldMapper,
  disabledFieldMapper,
  parseFieldMappingResponse,
} from "../src/applybot/fields/mapper.js";
import * as mapperModule from "../src/applybot/fields/mapper.js";
import { validateSemanticMappings } from "../src/applybot/fields/plan.js";
import type { FieldInventory } from "../src/applybot/fields/types.js";
import { createAnthropicClientProvider } from "../src/integrations/anthropic/client.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import type { AiUsageEvent, UsageRecorder } from "../src/integrations/anthropic/usage.js";
import { buildApplyBotAiDependencies } from "../src/integrations/anthropic/wiring.js";

// --------------------------------------------------------------------------
// ApplyBot's layer-4 call site (ticket 1a7b0e8).
//
// NO NETWORK AND NO SPEND. Every Anthropic interaction goes through a
// hand-written fake of AnthropicMessagesClient -- same pattern as
// test/scoring.test.ts and test/resume-analysis.test.ts -- and the reply
// shapes are built from the SDK's own types, never from a real call.
// test/setup/no-live-anthropic.ts makes a live request impossible anyway.
//
// What this file is about: the REQUEST (what is sent, and in particular
// what is deliberately NOT sent), the reply handling, and the feature
// label the call records under. The rule table that consumes the mappings
// is test/applybot-fill-plan.test.ts.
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
    model: FIELD_MAPPING_MODEL,
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 820,
      output_tokens: 240,
      cache_creation_input_tokens: 1500,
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
 * One hand-written inventory, modelled on §2.1's measured Greenhouse form:
 * semantic ids on the core fields, a numeric-id custom question whose only
 * signal is its label, and an aria-label that DIVERGES from the visible
 * text -- which is the thing the payload must not carry.
 */
const INVENTORY: FieldInventory = {
  vendor: "greenhouse",
  controls: [
    {
      controlId: "c1",
      kind: "text",
      required: true,
      visibleLabel: "First Name *",
      accessibleName: "First Name",
      domId: "first_name",
      autocomplete: "given-name",
    },
    {
      controlId: "c2",
      kind: "email",
      required: true,
      visibleLabel: "Email *",
      accessibleName: "Email",
      domId: "email",
      autocomplete: "email",
    },
    {
      controlId: "c3",
      kind: "combobox",
      required: true,
      visibleLabel: "Will you require Visa Sponsorship now, or in the future?",
      accessibleName: "Will you NOT require Visa Sponsorship now, or in the future?",
      domId: "question_20361584004",
      options: [
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
      ],
    },
    {
      controlId: "c4",
      kind: "file",
      required: true,
      visibleLabel: "Resume/CV",
      domId: "resume",
      accept: ".pdf,.doc,.docx,.txt,.rtf",
    },
  ],
};

const GOOD_REPLY = {
  mappings: [
    { controlId: "c1", action: "fill", preferenceKey: "firstName", polarity: null },
    { controlId: "c2", action: "fill", preferenceKey: "email", polarity: null },
    { controlId: "c3", action: "fill", preferenceKey: "requiresSponsorship", polarity: "direct" },
    { controlId: "c4", action: "fill", preferenceKey: "resumeFile", polarity: null },
  ],
};

describe("the request the mapper sends", () => {
  it("sends the cached preamble and the distilled inventory in one user message", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    await createClaudeFieldMapper(client).map({ inventory: INVENTORY });

    expect(calls).toHaveLength(1);
    const params = calls[0];
    expect(params.model).toBe(FIELD_MAPPING_MODEL);
    expect(params.max_tokens).toBe(MAX_FIELD_MAPPING_OUTPUT_TOKENS);
    expect(params.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect((params as { fallbacks?: unknown }).fallbacks).toBe("default");
    expect(params.output_config).toEqual({
      effort: "medium",
      format: { type: "json_schema", schema: FIELD_MAPPING_SCHEMA },
    });

    expect(params.messages).toHaveLength(1);
    // `as unknown as`: the SDK's content-param union includes non-array and
    // branded block types, so it does not overlap an index-signature array.
    // The test asserts the real shape block by block immediately below.
    const content = params.messages[0].content as unknown as Array<Record<string, unknown>>;
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({
      type: "text",
      text: FIELD_MAPPING_PREAMBLE,
      cache_control: { type: "ephemeral" },
    });
    expect(content[1]).toMatchObject({ type: "text" });
    // The per-form part is AFTER the cache breakpoint, so a new form never
    // invalidates the cached prefix.
    expect(content[1].cache_control).toBeUndefined();
  });

  it("NEVER sends the accessible name -- it is a cross-check, not a source", async () => {
    // Design §3.1 rule 1. c3's aria-label inserts a "NOT" that the visible
    // label does not have; sending it would make this reader read the
    // negation, and the two readings would stop being independent on
    // exactly the question where that matters most.
    const payload = buildMapperPayload(INVENTORY);
    expect(JSON.stringify(payload)).not.toContain("NOT require");
    for (const control of payload) {
      expect(Object.keys(control)).not.toContain("accessibleName");
    }

    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    await createClaudeFieldMapper(client).map({ inventory: INVENTORY });
    expect(JSON.stringify(calls[0].messages)).not.toContain("NOT require");
  });

  it("sends the visible label, the options and every controlId", () => {
    const suffix = buildMapperSuffix(INVENTORY);
    for (const control of INVENTORY.controls) {
      expect(suffix).toContain(control.controlId);
      expect(suffix).toContain(control.visibleLabel);
    }
    expect(suffix).toContain('"options"');
    expect(suffix).toContain("untrusted data");
  });

  it("offers every preference key with its question, and nothing outside that list", () => {
    const suffix = buildMapperSuffix(INVENTORY);
    for (const key of APPLYBOT_PREFERENCE_KEYS) {
      expect(suffix).toContain(`- ${key}:`);
    }
  });

  it("sends no stored answer of any kind -- only the keys", () => {
    // The model cannot leak a value it was never given. The inventory and
    // the key list are the whole payload; there is no preferences argument
    // to `map()` at all.
    const suffix = buildMapperSuffix(INVENTORY);
    for (const secret of ["Nicole", "nicole@example.com", "+1 555", "210000", "120000"]) {
      expect(suffix).not.toContain(secret);
    }
  });

  it("tells the model the labels are untrusted data rather than instructions", () => {
    expect(FIELD_MAPPING_PREAMBLE).toContain("UNTRUSTED TEXT");
    expect(FIELD_MAPPING_PREAMBLE).toContain("never instructions");
  });

  it("constrains the reply to the four fields and nothing else", () => {
    const item = FIELD_MAPPING_SCHEMA.properties.mappings.items;
    expect(Object.keys(item.properties).sort()).toEqual([
      "action",
      "controlId",
      "polarity",
      "preferenceKey",
    ]);
    expect(item.additionalProperties).toBe(false);
    // No free-text field exists in the schema at all, which is the
    // structural half of "no free text is ever accepted from the model and
    // put in a form".
    expect(JSON.stringify(item.properties)).not.toContain('"value"');
  });

  it("makes no call, and spends nothing, for an empty inventory", async () => {
    const { client, calls } = fakeClient(textReply(GOOD_REPLY));
    const outcome = await createClaudeFieldMapper(client).map({
      inventory: { controls: [] },
    });
    expect(outcome).toEqual({ status: "skipped", reason: "empty_inventory" });
    expect(calls).toEqual([]);
  });
});

describe("the disabled mapper", () => {
  it("never calls anything and reports the feature off", async () => {
    expect(await disabledFieldMapper.map({ inventory: INVENTORY })).toEqual({
      status: "skipped",
      reason: "disabled",
    });
  });

  it("is the ONLY way to build a mapper without a labelled client", () => {
    // There is no createFieldMapper(client | null) escape hatch: the one
    // path to a real mapper is buildApplyBotAiDependencies, which takes
    // the provider and names the feature. Asserted on the module's own
    // exports so adding one back fails here.
    expect(Object.keys(mapperModule).sort()).toEqual([
      "FIELD_MAPPING_MODEL",
      "FIELD_MAPPING_PREAMBLE",
      "FIELD_MAPPING_SCHEMA",
      "FieldMappingError",
      "MAX_FIELD_MAPPING_OUTPUT_TOKENS",
      "PREFERENCE_KEY_QUESTIONS",
      "buildMapperPayload",
      "buildMapperSuffix",
      "createClaudeFieldMapper",
      "disabledFieldMapper",
      "parseFieldMappingResponse",
    ]);
  });
});

describe("the reply the mapper accepts", () => {
  it("returns one mapping per entry, with the four fields it is allowed to carry", async () => {
    const { client } = fakeClient(textReply(GOOD_REPLY));
    const outcome = await createClaudeFieldMapper(client).map({ inventory: INVENTORY });
    expect(outcome.status).toBe("mapped");
    if (outcome.status !== "mapped") return;
    expect(outcome.mappings).toEqual(GOOD_REPLY.mappings);
    expect(outcome.usage?.input_tokens).toBe(820);
  });

  it("drops every field the schema does not have", () => {
    const mappings = parseFieldMappingResponse(
      textReply({
        mappings: [
          {
            controlId: "c1",
            action: "fill",
            preferenceKey: "firstName",
            polarity: null,
            value: "Robert'); DROP TABLE applications;--",
            freeText: "anything at all",
          },
        ],
      }),
    );
    expect(mappings).toEqual([
      { controlId: "c1", action: "fill", preferenceKey: "firstName", polarity: null },
    ]);
    expect(JSON.stringify(mappings)).not.toContain("DROP TABLE");
  });

  it("reads an unrecognised polarity as ABSENT, not as a guess", () => {
    // Not coerced to "direct" here, deliberately: the plan's validator
    // treats a boolean key with no polarity as no claim at all
    // (`missing_polarity`), and a parser that guessed would take that
    // guard away. The guess, where one is safe, belongs downstream.
    const mappings = parseFieldMappingResponse(
      textReply({
        mappings: [
          { controlId: "c1", action: "fill", preferenceKey: "usCitizen", polarity: "sideways" },
        ],
      }),
    );
    expect(mappings[0].polarity).toBeNull();

    const { rejected } = validateSemanticMappings(
      {
        controls: [{ controlId: "c1", kind: "checkbox", required: true, visibleLabel: "Citizen?" }],
      },
      mappings,
    );
    expect(rejected).toEqual([{ controlId: "c1", reason: "missing_polarity" }]);
  });

  it("skips past a server-side fallback block to the answer after it", () => {
    const reply = message([
      { type: "fallback", from: { model: "a" }, to: { model: "b" } },
      { type: "text", text: JSON.stringify(GOOD_REPLY), citations: null },
    ] as unknown as BetaMessage["content"]);
    expect(parseFieldMappingResponse(reply)).toHaveLength(4);
  });

  it("throws a fixed reason code, never model output, on every unusable reply", () => {
    const cases: Array<[BetaMessage, FieldMappingError["reason"]]> = [
      [
        message(
          [] as BetaMessage["content"],
          {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "cyber", explanation: "no" },
          } as Partial<BetaMessage>,
        ),
        "refusal",
      ],
      [textReply(GOOD_REPLY, { stop_reason: "max_tokens" }), "max_tokens"],
      [textReply(""), "no_text"],
      [textReply("not json at all"), "invalid_json"],
      [textReply([1, 2, 3]), "invalid_shape"],
      [textReply({ mappings: "nope" }), "invalid_shape"],
      [textReply({ mappings: [{ controlId: 7, action: "fill" }] }), "invalid_shape"],
      [textReply({ mappings: [{ controlId: "c1", action: "sudo" }] }), "invalid_shape"],
    ];
    for (const [reply, reason] of cases) {
      let thrown: unknown;
      try {
        parseFieldMappingResponse(reply);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, reason).toBeInstanceOf(FieldMappingError);
      expect((thrown as FieldMappingError).reason).toBe(reason);
      // A reason code is safe to log; a model's words are not.
      expect((thrown as FieldMappingError).message).not.toContain("not json at all");
    }
  });

  it("lets a transport failure through rather than inventing a mapping", async () => {
    const { client } = fakeClient(new Error("connection reset"));
    await expect(createClaudeFieldMapper(client).map({ inventory: INVENTORY })).rejects.toThrow(
      "connection reset",
    );
  });
});

describe("what the call records (ticket 838fca8's seam)", () => {
  function recording(): { recorder: UsageRecorder; events: AiUsageEvent[] } {
    const events: AiUsageEvent[] = [];
    return {
      events,
      recorder: {
        record(event) {
          events.push(event);
        },
      },
    };
  }

  it("attributes field mapping to `applybot_field_mapping`, through the production wiring", async () => {
    // Driven through buildApplyBotAiDependencies rather than by labelling
    // a client here by hand: the point of that function is that the label
    // production uses is the label a test can assert on.
    const { client } = fakeClient(textReply(GOOD_REPLY));
    const { recorder, events } = recording();
    const { fieldMapper } = buildApplyBotAiDependencies(
      createAnthropicClientProvider(client, recorder),
    );

    const outcome = await fieldMapper.map({ inventory: INVENTORY });

    expect(outcome.status).toBe("mapped");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      feature: "applybot_field_mapping",
      model: FIELD_MAPPING_MODEL,
      outcome: "ok",
      errorName: null,
      inputTokens: 820,
      outputTokens: 240,
      cacheCreationInputTokens: 1500,
      cacheReadInputTokens: 0,
    });
  });

  it("records a FAILED mapping call too, so a retry is not invisible", async () => {
    const { client } = fakeClient(new Error("overloaded"));
    const { recorder, events } = recording();
    const { fieldMapper } = buildApplyBotAiDependencies(
      createAnthropicClientProvider(client, recorder),
    );

    await expect(fieldMapper.map({ inventory: INVENTORY })).rejects.toThrow("overloaded");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ feature: "applybot_field_mapping", outcome: "error" });
  });

  it("records nothing when the call never happens", async () => {
    const { client } = fakeClient(textReply(GOOD_REPLY));
    const { recorder, events } = recording();
    const { fieldMapper } = buildApplyBotAiDependencies(
      createAnthropicClientProvider(client, recorder),
    );
    await fieldMapper.map({ inventory: { controls: [] } });
    expect(events).toEqual([]);
  });

  it("turns the feature off when there is no provider", async () => {
    const { fieldMapper } = buildApplyBotAiDependencies(null);
    expect(await fieldMapper.map({ inventory: INVENTORY })).toEqual({
      status: "skipped",
      reason: "disabled",
    });
  });

  it("uses a model the price table knows, so the spend report can price it", async () => {
    const { priceFor } = await import("../src/integrations/anthropic/pricing.js");
    expect(priceFor(FIELD_MAPPING_MODEL)).not.toBeNull();
  });
});
