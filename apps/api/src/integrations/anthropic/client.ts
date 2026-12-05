import Anthropic from "@anthropic-ai/sdk";

/**
 * The one place apps/api constructs an Anthropic API client (ticket
 * c025609 -- the first external-AI integration in this app; email-status
 * classification is expected to reuse this).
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
 *     createAnthropicClientFromEnv() and hands the result to buildApp().
 *     buildApp() itself defaults every AI dependency to a disabled no-op,
 *     so a test that forgets to inject one gets "feature off", never a
 *     live call.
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
 * Returns a configured client, or null when ANTHROPIC_API_KEY is unset or
 * blank.
 *
 * The key is passed EXPLICITLY rather than letting `new Anthropic()`
 * resolve credentials on its own: the SDK's own resolution also falls
 * back to ANTHROPIC_AUTH_TOKEN and to `ant auth login` profiles on disk,
 * which would let a developer machine silently bill a personal Console
 * account from a dev server or a test run. Requiring this one variable
 * keeps "is resume analysis on?" answerable by reading .env.
 */
export function createAnthropicClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AnthropicMessagesClient | null {
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (apiKey === undefined || apiKey === "") {
    return null;
  }
  return new Anthropic({
    apiKey,
    // Pinned off so an inherited ANTHROPIC_AUTH_TOKEN cannot ride along as
    // a second credential header.
    authToken: null,
    timeout: ANTHROPIC_REQUEST_TIMEOUT_MS,
    maxRetries: ANTHROPIC_MAX_RETRIES,
  });
}
