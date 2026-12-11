import {
  type ResumeAnalyzer,
  createClaudeResumeAnalyzer,
  disabledResumeAnalyzer,
} from "../../resumes/analysis.js";
import type { AnthropicClientProvider, AnthropicMessagesClient } from "./client.js";

/**
 * THE ONE PLACE THAT DECIDES WHICH FEATURE LABEL EACH AI DEPENDENCY CARRIES
 * (ticket 838fca8).
 *
 * This used to be four lines inline in src/server.ts. It is a function
 * here for one reason: src/server.ts is a module with top-level side
 * effects (it listens on a port), so nothing can import it, so nothing
 * could ever assert that production wiring attributes resume analysis to
 * `resume_analysis` and scoring to `match_scoring`. The ticket's
 * acceptance criterion is per call site, not in aggregate -- so the wiring
 * has to be reachable from a test. test/ai-usage.test.ts drives THIS
 * function and then makes a real analyze()/scoreJob() call through a fake
 * SDK client, which is as close to "what server.ts does" as a test can get
 * without opening a socket.
 *
 * Adding an AI feature means adding a line here (plus its label in
 * ./usage.ts), and the test above is what notices if the label is wrong.
 */
export interface AiDependencies {
  /** buildApp's `resumeAnalyzer` (src/app.ts). */
  resumeAnalyzer: ResumeAnalyzer;
  /**
   * buildApp's `anthropicClient` -- ALREADY LABELLED `match_scoring`, so
   * every call src/search/scheduler.ts's buildScoringTargets eventually
   * makes through it is attributed without the scheduler, scoreBatch,
   * run.ts or scoring.ts knowing this ticket happened.
   */
  anthropicClient: AnthropicMessagesClient | null;
}

/**
 * `null` in means "ANTHROPIC_API_KEY is unset": resume analysis falls back
 * to disabledResumeAnalyzer and scoring stays off, exactly as before this
 * ticket. Uploads still work and simply produce no title suggestions; a
 * search run scores nothing.
 */
export function buildAiDependencies(provider: AnthropicClientProvider | null): AiDependencies {
  if (provider === null) {
    return { resumeAnalyzer: disabledResumeAnalyzer, anthropicClient: null };
  }
  return {
    resumeAnalyzer: createClaudeResumeAnalyzer(provider.forFeature("resume_analysis")),
    anthropicClient: provider.forFeature("match_scoring"),
  };
}
