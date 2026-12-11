import Anthropic from "@anthropic-ai/sdk";
import type { AiFeature, AiUsageEvent, UsageRecorder } from "./usage.js";

/**
 * The one place apps/api constructs an Anthropic API client (ticket
 * c025609 -- the first external-AI integration in this app), and the one
 * file in apps/api/src or apps/api/scripts allowed a value import of
 * "@anthropic-ai/sdk" (test/ai-usage.test.ts enforces that by reading the
 * source tree -- see ./usage.ts).
 *
 * THE PATTERN, for whoever adds the next AI feature:
 *
 *  1. Feature code never imports this module's client directly. It defines
 *     a small domain interface (see ResumeAnalyzer in
 *     src/resumes/analysis.ts) plus a factory that takes an
 *     `AnthropicMessagesClient` -- the narrow structural slice of the SDK
 *     client below. Tests pass a hand-written fake satisfying that slice
 *     and assert on the exact request it received; no module mocking, no
 *     network.
 *  2. Wiring happens once, at the process edge: src/server.ts calls
 *     createAnthropicClientFromEnv(), and ./wiring.ts's
 *     buildAiDependencies turns the resulting PROVIDER into the per-feature
 *     dependencies buildApp() takes. buildApp() itself defaults every AI
 *     dependency to a disabled no-op, so a test that forgets to inject one
 *     gets "feature off", never a live call.
 *  3. Ticket 838fca8: a client now only exists WITH a feature label on it
 *     (AnthropicClientProvider.forFeature below), and every call through
 *     one records a row in ai_usage_events. Adding a feature means adding
 *     its label to AI_FEATURES in ./usage.ts -- there is no unlabelled
 *     client to get hold of, and no "unknown" bucket to fall into. See
 *     ./usage.ts's header for why that is structural rather than a
 *     convention, and what it still does not prevent.
 *
 * Same lazy-configuration contract as src/integrations/google/config.ts:
 * nothing here runs at import time, and an unset key is a normal state
 * (the feature quietly turns off), not a boot failure.
 */

/**
 * The slice of the SDK client that feature code depends on. Structural, so
 * a test fake is a plain object with one async function; the real
 * `Anthropic` instance satisfies it as-is.
 *
 * The beta namespace is used because the request opts into server-side
 * refusal fallbacks (see src/resumes/analysis.ts), which only the beta
 * Messages endpoint accepts.
 */
export interface AnthropicMessagesClient {
  beta: {
    messages: {
      create(
        params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming,
        options?: Anthropic.RequestOptions,
      ): PromiseLike<Anthropic.Beta.Messages.BetaMessage>;
    };
  };
}

/**
 * Per-attempt HTTP timeout. A resume PDF is a few pages and the reply is a
 * few hundred tokens, so a healthy call takes well under this; the cap
 * exists so a hung connection cannot hold a background analysis open for
 * the SDK's 10-minute default.
 */
export const ANTHROPIC_REQUEST_TIMEOUT_MS = 90_000;

/**
 * One SDK-level retry, down from the default two. Retries are only ever
 * for transient failures (429, 5xx, connection reset, timeout) -- the
 * caller still makes exactly one logical messages.create() call per
 * resume. One retry absorbs a single "overloaded" blip; more than that
 * mostly just delays the inevitable null result.
 */
export const ANTHROPIC_MAX_RETRIES = 1;

/**
 * A labelled client: the ONLY way feature code gets an
 * AnthropicMessagesClient out of this module (ticket 838fca8).
 *
 * Note what this interface does NOT have: `beta.messages.create`. A
 * provider is therefore not substitutable for a client anywhere -- it
 * cannot be handed to createClaudeResumeAnalyzer, createScoreJob, or any
 * future feature factory, so there is no path from "I have the Anthropic
 * integration" to "I made a call" that skips naming a feature. See
 * ./usage.ts's header for the full argument, including what this still
 * does not prevent (mislabelling; constructing the SDK directly) and which
 * test catches each.
 */
export interface AnthropicClientProvider {
  /**
   * The client every call for `feature` goes through. Cheap -- a thin
   * wrapper around one shared underlying client, so calling it per feature
   * (or per search run) costs nothing and opens no extra connections.
   */
  forFeature(feature: AiFeature): AnthropicMessagesClient;
}

/** The `usage` fields this app records, read defensively: every one of them
 * is optional or absent in some real response shape, and a missing count
 * must read as 0 rather than crash a call that already succeeded. */
function tokenCounts(usage: Anthropic.Beta.Messages.BetaMessage["usage"] | undefined): {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
} {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheCreationInputTokens: usage?.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: usage?.cache_read_input_tokens ?? 0,
  };
}

/** Class name only, never the message -- an SDK error's message can echo
 * request or response content. Same discipline as
 * src/resumes/analysis.ts's describeError. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * Wraps one client so every call through it records a row attributed to
 * `feature`. This is the whole recording mechanism: it sits at the single
 * client-construction site, so no calling feature changes at all (the seam
 * de908d2's fable review identified, and the one
 * scripts/measure-scoring-fanout.ts's withUsageRecording prototyped).
 *
 * THE MODEL RECORDED IS THE RESPONSE'S, not the request's, when the
 * response carries one. Both existing call sites send
 * `fallbacks: "default"`, so a refused request can be re-run server-side on
 * a DIFFERENT model inside the same call -- and that model's prices are the
 * ones that apply. Falling back to `params.model` only when the response
 * does not say.
 *
 * A FAILED CALL STILL RECORDS, with zero tokens and the error's class name.
 * A non-streaming request that fails returns an error body and no `usage`
 * object at all -- so zero is the honest count, not an approximation -- but
 * recording nothing would make a retry loop invisible, which is how a spend
 * table quietly stops matching the invoice. Note that the SDK's own
 * ANTHROPIC_MAX_RETRIES retry is INSIDE one create() call and therefore
 * invisible here: one row per logical call, as the caller sees it.
 *
 * RECORDING CANNOT BREAK THE CALL. Every recorder invocation is wrapped in
 * its own try/catch here, in addition to createDbUsageRecorder's internal
 * catch-and-log, because this decorator wraps features that work today and
 * must keep working if the usage table is missing, full, or locked.
 */
function recordingClient(
  client: AnthropicMessagesClient,
  feature: AiFeature,
  recorder: UsageRecorder,
): AnthropicMessagesClient {
  const safeRecord = (event: AiUsageEvent): void => {
    try {
      recorder.record(event);
    } catch {
      // A recorder that throws is a bug in the recorder, never a failure
      // of the feature that happened to be observed.
    }
  };

  return {
    beta: {
      messages: {
        async create(params, options) {
          try {
            const response = await client.beta.messages.create(params, options);
            safeRecord({
              occurredAt: new Date(),
              feature,
              model: response.model ?? String(params.model),
              outcome: "ok",
              errorName: null,
              ...tokenCounts(response.usage),
            });
            return response;
          } catch (err) {
            safeRecord({
              occurredAt: new Date(),
              feature,
              model: String(params.model),
              outcome: "error",
              errorName: errorName(err),
              inputTokens: 0,
              outputTokens: 0,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 0,
            });
            throw err;
          }
        },
      },
    },
  };
}

/**
 * Wraps an already-constructed client (the real SDK instance, or a test
 * fake) in per-feature recording. Separate from
 * createAnthropicClientFromEnv below so tests can exercise the recording
 * mechanism without an API key or an SDK instance.
 */
export function createAnthropicClientProvider(
  client: AnthropicMessagesClient,
  recorder: UsageRecorder,
): AnthropicClientProvider {
  return {
    forFeature(feature: AiFeature): AnthropicMessagesClient {
      return recordingClient(client, feature, recorder);
    },
  };
}

/**
 * Returns a provider of labelled clients, or null when ANTHROPIC_API_KEY is
 * unset or blank.
 *
 * `recorder` IS REQUIRED AND HAS NO DEFAULT (ticket 838fca8). A default
 * would decide, invisibly, one of the two ways that matter: a
 * database-writing default would make the human-run spend scripts need
 * Postgres (scripts/measure-scoring-fanout.ts deliberately touches no
 * database), and a no-op default would let a future wiring site record
 * nothing while looking completely normal. Making it explicit means every
 * construction site states where its usage goes:
 * src/server.ts passes createDbUsageRecorder(), the scripts pass
 * noopUsageRecorder.
 *
 * It does NOT make recording unskippable: passing noopUsageRecorder here
 * compiles, and that is what a new caller copying one of those scripts
 * would do. The guard against it is a source-level allowlist in
 * test/ai-usage.test.ts, not this signature -- see ./usage.ts's header.
 *
 * The key is passed EXPLICITLY rather than letting `new Anthropic()`
 * resolve credentials on its own: the SDK's own resolution also falls
 * back to ANTHROPIC_AUTH_TOKEN and to `ant auth login` profiles on disk,
 * which would let a developer machine silently bill a personal Console
 * account from a dev server or a test run. Requiring this one variable
 * keeps "is resume analysis on?" answerable by reading .env.
 */
export function createAnthropicClientFromEnv(options: {
  recorder: UsageRecorder;
  env?: NodeJS.ProcessEnv;
}): AnthropicClientProvider | null {
  const env = options.env ?? process.env;
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (apiKey === undefined || apiKey === "") {
    return null;
  }
  return createAnthropicClientProvider(
    new Anthropic({
      apiKey,
      // Pinned off so an inherited ANTHROPIC_AUTH_TOKEN cannot ride along as
      // a second credential header.
      authToken: null,
      timeout: ANTHROPIC_REQUEST_TIMEOUT_MS,
      maxRetries: ANTHROPIC_MAX_RETRIES,
    }),
    options.recorder,
  );
}
