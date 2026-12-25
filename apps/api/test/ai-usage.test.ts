import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import {
  type AnthropicMessagesClient,
  createAnthropicClientProvider,
} from "../src/integrations/anthropic/client.js";
import {
  MODEL_PRICES_PER_MTOK,
  priceFor,
  usdForTokens,
  usdForTokensOrNull,
} from "../src/integrations/anthropic/pricing.js";
import {
  AI_FEATURES,
  type AiUsageEvent,
  type UsageRecorder,
  createDbUsageRecorder,
  noopUsageRecorder,
} from "../src/integrations/anthropic/usage.js";
import { buildAiDependencies } from "../src/integrations/anthropic/wiring.js";
import { SCORING_MODEL, createScoreJob } from "../src/matching/scoring.js";
import { RESUME_ANALYSIS_MODEL, disabledResumeAnalyzer } from "../src/resumes/analysis.js";
import type { NormalizedJob } from "../src/sources/types.js";

// --------------------------------------------------------------------------
// Ticket 838fca8: per-feature Anthropic usage recording.
//
// Pure unit tests -- no Postgres, no network, and (the hard constraint of
// this ticket, which is about MEASURING spend) not one cent of real
// Anthropic money: every response is a hand-built object of the SDK's own
// BetaMessage shape, and test/setup/no-live-anthropic.ts makes a live
// request impossible anyway. The DB side (the real INSERT, the report
// query) is covered in test/ai-spend.test.ts, which needs a migrated test
// database; the migration itself in test/migrate-ai-usage-events.test.ts.
//
// The attribution tests below go through buildAiDependencies -- the SAME
// function src/server.ts calls -- rather than labelling a client
// themselves, because the acceptance criterion is PER CALL SITE: that
// resume analysis records `resume_analysis` and that scoring records
// `match_scoring`, as production wires them, not that a decorator works
// when handed the right string.
// --------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const PDF_BYTES = Buffer.from("%PDF-1.7\nfake resume body for tests\n%%EOF");

const ANALYSIS_REPLY = {
  readable: true,
  suggested_titles: ["Software Engineer", "Backend Engineer", "Platform Engineer"],
  federal_titles: ["IT Specialist"],
  summary: "A backend-leaning software engineer with six years of distributed-systems work.",
};

const SCORING_REPLY = {
  components: {
    skillsMatch: 82,
    experienceDepth: 82,
    domainFit: 82,
    keywordCoverage: 82,
  },
  rationale: "Strong backend overlap; leveling is a stretch.",
  levelFit: "underqualified",
  levelFitNote: "This posting is written for more years of experience than the resume shows.",
  strengths: ["Node.js", "Postgres"],
  gaps: ["Kubernetes"],
};

/** A reply shaped like the real API's. `usage` is the part this ticket is
 * about, so it is a first-class argument rather than a fixed stub. */
function reply(
  payload: unknown,
  options: {
    model: string;
    usage?: Partial<Anthropic.Beta.Messages.BetaUsage>;
  },
): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: options.model,
    content: [{ type: "text", text: JSON.stringify(payload), citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 0, output_tokens: 0, ...options.usage },
  } as unknown as BetaMessage;
}

/** The underlying (unlabelled) client a provider wraps: the real SDK
 * instance's stand-in. */
function fakeClient(answer: BetaMessage | Error) {
  const calls: CreateParams[] = [];
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
    },
  };
  return { client, calls };
}

/** A recorder that keeps every event, so a test can assert on all of them. */
function capturingRecorder() {
  const events: AiUsageEvent[] = [];
  const recorder: UsageRecorder = {
    record(event) {
      events.push(event);
    },
  };
  return { recorder, events };
}

function job(): NormalizedJob {
  return {
    externalId: "ext-1",
    dataSource: "greenhouse",
    title: "Backend Engineer",
    description: "Build and operate backend services.",
    company: "Acme",
    jobUrl: "https://acme.example/jobs/1",
    postedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

describe("per-call-site attribution, through the production wiring", () => {
  it("records resume analysis as `resume_analysis`, with every token field from the response", async () => {
    const { client, calls } = fakeClient(
      reply(ANALYSIS_REPLY, {
        model: RESUME_ANALYSIS_MODEL,
        usage: {
          input_tokens: 1234,
          output_tokens: 567,
          cache_creation_input_tokens: 89,
          cache_read_input_tokens: 2048,
        },
      }),
    );
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    const outcome = await deps.resumeAnalyzer.analyze({
      fileBytes: PDF_BYTES,
      contentType: "application/pdf",
    });

    // The feature still works, unchanged: the decorator returns the
    // response untouched.
    expect(outcome.status).toBe("analyzed");
    expect(calls).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      feature: "resume_analysis",
      model: RESUME_ANALYSIS_MODEL,
      outcome: "ok",
      errorName: null,
      inputTokens: 1234,
      outputTokens: 567,
      cacheCreationInputTokens: 89,
      cacheReadInputTokens: 2048,
    });
    expect(events[0].occurredAt).toBeInstanceOf(Date);
  });

  it("records match scoring as `match_scoring`, separately from resume analysis", async () => {
    const { client } = fakeClient(
      reply(SCORING_REPLY, {
        model: SCORING_MODEL,
        usage: {
          input_tokens: 221,
          output_tokens: 410,
          cache_creation_input_tokens: 2773,
          cache_read_input_tokens: 0,
        },
      }),
    );
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    const scoreJob = createScoreJob(deps.anthropicClient, PDF_BYTES);
    const scored = await scoreJob(job());

    expect(scored.matchScore).toBe(82);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      feature: "match_scoring",
      model: SCORING_MODEL,
      outcome: "ok",
      inputTokens: 221,
      outputTokens: 410,
      cacheCreationInputTokens: 2773,
      cacheReadInputTokens: 0,
    });
  });

  it("gives the two features DIFFERENT labels off one underlying client, so their spend never merges", async () => {
    // One client, both features -- the production arrangement (src/server.ts
    // builds one SDK instance and labels it twice).
    const { recorder, events } = capturingRecorder();
    const analysis = fakeClient(reply(ANALYSIS_REPLY, { model: RESUME_ANALYSIS_MODEL }));
    const depsA = buildAiDependencies(createAnthropicClientProvider(analysis.client, recorder));
    await depsA.resumeAnalyzer.analyze({ fileBytes: PDF_BYTES, contentType: "application/pdf" });

    const scoring = fakeClient(reply(SCORING_REPLY, { model: SCORING_MODEL }));
    const depsB = buildAiDependencies(createAnthropicClientProvider(scoring.client, recorder));
    await createScoreJob(depsB.anthropicClient, PDF_BYTES)(job());

    expect(events.map((event) => event.feature)).toEqual(["resume_analysis", "match_scoring"]);
  });

  it("records nothing, and makes no call, when ANTHROPIC_API_KEY is unset (provider null)", async () => {
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(null);

    expect(deps.resumeAnalyzer).toBe(disabledResumeAnalyzer);
    expect(deps.anthropicClient).toBeNull();
    const outcome = await deps.resumeAnalyzer.analyze({
      fileBytes: PDF_BYTES,
      contentType: "application/pdf",
    });
    expect(outcome.status).toBe("skipped");
    const scored = await createScoreJob(deps.anthropicClient, PDF_BYTES)(job());
    expect(scored.matchScore).toBeNull();
    expect(events).toEqual([]);
    expect(recorder).toBeDefined();
  });

  it("reads a response with no cache fields at all as zero, not as undefined", async () => {
    const { client } = fakeClient(
      reply(SCORING_REPLY, {
        model: SCORING_MODEL,
        usage: { input_tokens: 10, output_tokens: 20 },
      }),
    );
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    await createScoreJob(deps.anthropicClient, PDF_BYTES)(job());

    expect(events[0]).toMatchObject({
      inputTokens: 10,
      outputTokens: 20,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
  });

  it("records the model that ACTUALLY served the call, not the one requested", async () => {
    // Both call sites send `fallbacks: "default"`, so a refused request can
    // be re-run server-side on another model inside the same call -- and
    // that model's prices are the ones that apply.
    const servedBy = "claude-opus-4-8";
    const { client, calls } = fakeClient(reply(SCORING_REPLY, { model: servedBy }));
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    await createScoreJob(deps.anthropicClient, PDF_BYTES)(job());

    expect(calls[0].model).toBe(SCORING_MODEL);
    expect(events[0].model).toBe(servedBy);
  });
});

describe("a failed call still records", () => {
  it("records an error row with zero tokens, and still rejects the way it always did", async () => {
    class Timeoutish extends Error {
      override name = "APIConnectionTimeoutError";
    }
    const { client } = fakeClient(new Timeoutish("timed out"));
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    // Scoring's own contract: a per-call failure rejects (run.ts's
    // dispatchScoring swallows it). Unchanged by this ticket.
    await expect(createScoreJob(deps.anthropicClient, PDF_BYTES)(job())).rejects.toThrow(
      "timed out",
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      feature: "match_scoring",
      // The REQUESTED model: there is no response to read one from.
      model: SCORING_MODEL,
      outcome: "error",
      errorName: "APIConnectionTimeoutError",
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
  });

  it("records the error's CLASS name, never its message (a message can echo request content)", async () => {
    const err = new Error("upstream echoed: Jane Doe, jane@example.com");
    const { client } = fakeClient(err);
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    await expect(createScoreJob(deps.anthropicClient, PDF_BYTES)(job())).rejects.toThrow();

    expect(events[0].errorName).toBe("Error");
    expect(JSON.stringify(events[0])).not.toContain("jane@example.com");
  });

  it("records a failed resume analysis too, so a retried upload is visible", async () => {
    const { client } = fakeClient(new Error("boom"));
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    await expect(
      deps.resumeAnalyzer.analyze({ fileBytes: PDF_BYTES, contentType: "application/pdf" }),
    ).rejects.toThrow();

    expect(events).toMatchObject([{ feature: "resume_analysis", outcome: "error" }]);
  });

  it("records NOTHING for a call that never happened (skipped before the API)", async () => {
    // A non-PDF upload is skipped without spending a call, and therefore
    // without a row -- an "error" row here would invent spend that never
    // existed.
    const { client, calls } = fakeClient(reply(ANALYSIS_REPLY, { model: RESUME_ANALYSIS_MODEL }));
    const { recorder, events } = capturingRecorder();
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    const outcome = await deps.resumeAnalyzer.analyze({
      fileBytes: Buffer.from("not a pdf"),
      contentType: "text/plain",
    });

    expect(outcome.status).toBe("skipped");
    expect(calls).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe("recording never breaks the feature", () => {
  it("a recorder that THROWS does not fail resume analysis or scoring", async () => {
    const exploding: UsageRecorder = {
      record() {
        throw new Error("recorder is broken");
      },
    };
    const analysis = fakeClient(reply(ANALYSIS_REPLY, { model: RESUME_ANALYSIS_MODEL }));
    const depsA = buildAiDependencies(createAnthropicClientProvider(analysis.client, exploding));
    await expect(
      depsA.resumeAnalyzer.analyze({ fileBytes: PDF_BYTES, contentType: "application/pdf" }),
    ).resolves.toMatchObject({ status: "analyzed" });

    const scoring = fakeClient(reply(SCORING_REPLY, { model: SCORING_MODEL }));
    const depsB = buildAiDependencies(createAnthropicClientProvider(scoring.client, exploding));
    await expect(createScoreJob(depsB.anthropicClient, PDF_BYTES)(job())).resolves.toMatchObject({
      matchScore: 82,
    });
  });

  it("a recorder that throws on a FAILED call still lets the original error through unchanged", async () => {
    const original = new Error("the API failed");
    const exploding: UsageRecorder = {
      record() {
        throw new Error("recorder is broken too");
      },
    };
    const { client } = fakeClient(original);
    const deps = buildAiDependencies(createAnthropicClientProvider(client, exploding));

    await expect(createScoreJob(deps.anthropicClient, PDF_BYTES)(job())).rejects.toBe(original);
  });

  it("a FAILED WRITE to ai_usage_events is logged and swallowed -- the regression that would matter most", async () => {
    const warn = vi.fn();
    const recorder = createDbUsageRecorder({
      log: () => ({ warn }),
      write: async () => {
        throw new Error('relation "ai_usage_events" does not exist');
      },
    });
    const { client } = fakeClient(
      reply(SCORING_REPLY, {
        model: SCORING_MODEL,
        usage: { input_tokens: 7, output_tokens: 9, cache_read_input_tokens: 11 },
      }),
    );
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    const scored = await createScoreJob(deps.anthropicClient, PDF_BYTES)(job());
    await recorder.drain();

    expect(scored.matchScore).toBe(82);
    expect(warn).toHaveBeenCalledTimes(1);
    // The lost row's own numbers are in the log line, so it is at least
    // recoverable by hand.
    expect(warn.mock.calls[0][0]).toMatchObject({
      feature: "match_scoring",
      model: SCORING_MODEL,
      inputTokens: 7,
      outputTokens: 9,
      cacheReadInputTokens: 11,
      errorName: "Error",
    });
  });

  it("survives a write that throws SYNCHRONOUSLY (e.g. an unconfigured pool)", async () => {
    const warn = vi.fn();
    const recorder = createDbUsageRecorder({
      log: () => ({ warn }),
      write: (() => {
        throw new Error("POSTGRES_DB is not set");
      }) as () => Promise<void>,
    });
    const { client } = fakeClient(reply(SCORING_REPLY, { model: SCORING_MODEL }));
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    await expect(createScoreJob(deps.anthropicClient, PDF_BYTES)(job())).resolves.toMatchObject({
      matchScore: 82,
    });
    await recorder.drain();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("survives a LOGGER that throws while reporting a failed write", async () => {
    const recorder = createDbUsageRecorder({
      log: () => ({
        warn() {
          throw new Error("logger is broken");
        },
      }),
      write: async () => {
        throw new Error("write failed");
      },
    });
    const { client } = fakeClient(reply(SCORING_REPLY, { model: SCORING_MODEL }));
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    await expect(createScoreJob(deps.anthropicClient, PDF_BYTES)(job())).resolves.toMatchObject({
      matchScore: 82,
    });
    await expect(recorder.drain()).resolves.toBeUndefined();
  });

  it("does not delay the call: record() is fire-and-forget", async () => {
    let resolveWrite: (() => void) | undefined;
    const recorder = createDbUsageRecorder({
      write: () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    });
    const { client } = fakeClient(reply(SCORING_REPLY, { model: SCORING_MODEL }));
    const deps = buildAiDependencies(createAnthropicClientProvider(client, recorder));

    // Resolves while the write is still pending -- if record() were
    // awaited, this would hang.
    await expect(createScoreJob(deps.anthropicClient, PDF_BYTES)(job())).resolves.toMatchObject({
      matchScore: 82,
    });
    resolveWrite?.();
    await recorder.drain();
  });
});

/**
 * Every shipped .ts file under apps/api/src and apps/api/scripts, with
 * comments stripped -- the two source-level guards below both need to tell
 * CODE from PROSE (this ticket's own doc comments discuss
 * `new Anthropic()` and feature labels at length, and a guard that cannot
 * tell the difference is a guard nobody trusts). Tests are excluded
 * deliberately: a test may construct whatever client it likes.
 */
function shippedSources(): Array<{ path: string; code: string }> {
  const files: Array<{ path: string; code: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.endsWith(".ts")) continue;
      files.push({
        path,
        code: readFileSync(path, "utf8")
          .replaceAll(/\/\*[\s\S]*?\*\//g, "")
          .replaceAll(/(^|\n)\s*\/\/[^\n]*/g, "$1"),
      });
    }
  };
  for (const dir of ["src", "scripts"]) walk(join(import.meta.dirname, "..", dir));
  return files;
}

describe("a feature label that cannot be forgotten", () => {
  it("a provider is NOT a client: there is no way to make a call without naming a feature", () => {
    // The compile-time version of this is the real guarantee -- a provider
    // has no beta.messages.create, so it cannot be passed to
    // createClaudeResumeAnalyzer or createScoreJob, and `forFeature` takes
    // the AiFeature union rather than `string`, so a typo is a type error.
    // This asserts the runtime shape that makes that true.
    const { client } = fakeClient(reply(SCORING_REPLY, { model: SCORING_MODEL }));
    const provider = createAnthropicClientProvider(client, noopUsageRecorder);
    expect("beta" in provider).toBe(false);
    expect(Object.keys(provider)).toEqual(["forFeature"]);
  });

  it("has no `unknown` bucket, because nothing can land in one", () => {
    // Not an exact-equality assertion on the list: a future feature adding
    // its own label is the EXPECTED path (see usage.ts's adoption recipe),
    // and a test that fails on it would just be friction. What must stay
    // true is that no label means "we did not know".
    for (const label of AI_FEATURES) {
      expect(label).not.toMatch(/unknown|other|misc|unlabel/i);
    }
    expect(AI_FEATURES).toContain("resume_analysis");
    expect(AI_FEATURES).toContain("match_scoring");
  });

  it("is the ONLY place apps/api constructs the SDK -- nothing can go around the provider", () => {
    // The one failure mode the type system cannot catch: a new call site
    // that ignores this integration and does `new Anthropic()` itself. A
    // type-only import is fine (several modules use the SDK's types); a
    // VALUE import is what constructs a client.
    const allowed = join("src", "integrations", "anthropic", "client.ts");
    const offenders = shippedSources()
      .filter(({ path, code }) => {
        const valueImport = /(^|\n)\s*import\s+(?!type\b)[^;]*from\s*"@anthropic-ai\/sdk"/.test(
          code,
        );
        const constructs = /new\s+Anthropic\s*\(/.test(code);
        return (valueImport || constructs) && !path.endsWith(allowed);
      })
      .map(({ path }) => path);

    expect(
      offenders,
      "These files construct an Anthropic client outside src/integrations/anthropic/client.ts, so their calls would record no usage at all (ticket 838fca8). Go through createAnthropicClientFromEnv().forFeature(<label>) instead, adding the label to AI_FEATURES.",
    ).toEqual([]);
  });

  it("only the hand-run one-off spend scripts may record NOWHERE (noopUsageRecorder)", () => {
    // `recorder` being required forces a new call site to NAME a sink, but
    // `createAnthropicClientFromEnv({ recorder: noopUsageRecorder })`
    // compiles -- and several shipped scripts model exactly that line, so an
    // ApplyBot worker copying verify-scoring.ts would spend real money and
    // record nothing. This guard allowlists that NAME to the scripts
    // a human runs by hand (they print their own per-call numbers and must
    // not require a database).
    //
    // WHAT IT DOES NOT CATCH, so nobody mistakes it for a closed door: a
    // hand-written `{ record() {} }` passes, because this matches a name,
    // not a behaviour. It catches the copy-paste path, which is the one
    // that actually happens.
    const allowed = [
      join("scripts", "verify-scoring.ts"),
      join("scripts", "measure-scoring-fanout.ts"),
      join("scripts", "eval-resume-titles.ts"),
      // Same reason as the three above, added by ticket ee665fb: a
      // hand-run live eval that prints its own per-call numbers and must
      // not need a database. It is not a code path any request reaches.
      join("scripts", "eval-tailoring-suggestions.ts"),
      // Same reason again, added by ticket 35868e6: the attribution eval
      // that measures where the tailoring score drop comes from. One
      // hand-run invocation, printing its own per-call numbers and writing
      // its samples to a committed artifact; no request reaches it, and it
      // must not need a database to run from a worktree.
      join("scripts", "eval-tailoring-score-attribution.ts"),
      // And again, added by ticket 338136c: the prompt-ablation eval that
      // sends one resume and one posting under twelve prompts differing in
      // one instruction each, to find out which constraint suppresses
      // insertions. Hand-run, prints its own per-call numbers, writes its
      // runs to a committed artifact, and must not need a database -- same
      // reasons as the four above, and no request reaches it.
      join("scripts", "eval-tailoring-insertion.ts"),
      // Defines it.
      join("src", "integrations", "anthropic", "usage.ts"),
    ];
    const offenders = shippedSources()
      .filter(
        ({ path, code }) =>
          /\bnoopUsageRecorder\b/.test(code) && !allowed.some((suffix) => path.endsWith(suffix)),
      )
      .map(({ path }) => path);

    expect(
      offenders,
      "These files use noopUsageRecorder, which records NOTHING -- they would spend real money invisibly (ticket 838fca8). That sink is only for the hand-run spend scripts listed above. Pass createDbUsageRecorder({ log: ... }) instead, or add this file to the allowlist in this test with a reason.",
    ).toEqual([]);
  });

  it("every label is actually wired to a call site, so no label reads as 'spent nothing'", () => {
    // A label with no call site is indistinguishable, in a report, from a
    // feature that cost nothing: you cannot tell "ApplyBot spent nothing"
    // from "ApplyBot was never wired". So adding `applybot_field_mapping`
    // to AI_FEATURES AHEAD of ApplyBot's call site fails here, on purpose
    // -- the label and its forFeature() call land together.
    //
    // ANYWHERE in src/ or scripts/ counts, not just wiring.ts: ApplyBot's
    // worker is its own process (scripts/applybot-worker.ts) and will build
    // its own provider, which is a perfectly good place to name a label.
    const wired = shippedSources()
      .map(({ code }) => code)
      .join("\n");
    for (const feature of AI_FEATURES) {
      // A REGEX, not toContain (838fca8 review round): Biome wraps a long
      // call across lines, so the literal `forFeature("x")` substring can
      // be absent from a perfectly good call site. Matching across the
      // whitespace is the difference between a guard and a formatting trap.
      expect(wired, `AI_FEATURES has "${feature}" but no forFeature("${feature}") call`).toMatch(
        // The optional trailing comma matters: Biome's own wrapping is
        // `forFeature(\n  "label",\n)`.
        new RegExp(`forFeature\\(\\s*"${feature}"\\s*,?\\s*\\)`),
      );
    }
  });
});

describe("cost is derived from tokens and a human-maintained price table", () => {
  it("reproduces the hand reconstruction of Nicole's 68-job search run", () => {
    // What the PM had to do BY HAND on 2026-12-10, and what this table now
    // makes a query: 68 scoring calls, 1 resume -> one cache WRITE of the
    // shared prefix and 67 cache READS of it, from the epic's own measured
    // per-call shape (221 input / 410 output / 2,773 cached prefix tokens).
    // The reconstruction landed on ~$0.33, range $0.29-0.36.
    const calls = 68;
    const cachedPrefix = 2773;
    const tokens = {
      inputTokens: calls * 221,
      outputTokens: calls * 410,
      cacheCreationInputTokens: cachedPrefix,
      cacheReadInputTokens: (calls - 1) * cachedPrefix,
    };

    const usd = usdForTokensOrNull(SCORING_MODEL, tokens);
    expect(usd).not.toBeNull();
    expect(usd as number).toBeGreaterThan(0.29);
    expect(usd as number).toBeLessThan(0.36);
  });

  it("prices the four token kinds at four DIFFERENT rates -- the whole point of the columns", () => {
    const price = priceFor(SCORING_MODEL);
    expect(price).not.toBeNull();
    const million = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    };
    const only = (field: keyof typeof million) =>
      usdForTokens({ ...million, [field]: 1_000_000 }, price as NonNullable<typeof price>);

    // A cache READ of the same tokens as a cache WRITE is 25x cheaper for
    // this model. Collapse those two columns into one and no token count
    // can be turned into money.
    expect(only("cacheCreationInputTokens") / only("cacheReadInputTokens")).toBeCloseTo(25, 5);
    expect(only("outputTokens")).toBeGreaterThan(only("inputTokens"));
  });

  it("changing a price changes historical cost (the epic's requirement), because nothing is stored in dollars", () => {
    const tokens = {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    };
    const price = priceFor(SCORING_MODEL) as NonNullable<ReturnType<typeof priceFor>>;
    expect(usdForTokens(tokens, price)).toBeCloseTo(price.input, 10);
    expect(usdForTokens(tokens, { ...price, input: price.input * 2 })).toBeCloseTo(
      price.input * 2,
      10,
    );
  });

  it("reports an unknown model as UNPRICED, never as $0", () => {
    expect(priceFor("claude-some-model-nobody-priced-yet")).toBeNull();
    expect(
      usdForTokensOrNull("claude-some-model-nobody-priced-yet", {
        inputTokens: 10_000_000,
        outputTokens: 10_000_000,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      }),
    ).toBeNull();
  });

  it("states where every price came from, so no figure looks more authoritative than its source", () => {
    for (const [model, price] of Object.entries(MODEL_PRICES_PER_MTOK)) {
      expect(price.source, `${model} has no provenance`).toMatch(/\S/);
      for (const rate of [price.input, price.output, price.cacheWrite, price.cacheRead]) {
        expect(rate).toBeGreaterThan(0);
      }
    }
  });
});
