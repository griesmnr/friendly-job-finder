import {
  type FieldMapper,
  createClaudeFieldMapper,
  disabledFieldMapper,
} from "../../applybot/fields/mapper.js";
import {
  type EmailApplicationClassifier,
  createClaudeEmailClassifier,
  disabledEmailApplicationClassifier,
} from "../../email/classifier.js";
import {
  type ResumeAnalyzer,
  createClaudeResumeAnalyzer,
  disabledResumeAnalyzer,
} from "../../resumes/analysis.js";
import {
  type TailoringSuggester,
  createClaudeTailoringSuggester,
  disabledTailoringSuggester,
} from "../../resumes/tailoring.js";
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

/**
 * The same decision, for the ApplyBot WORKER -- which is its own process
 * (scripts/applybot-worker.ts), builds its own provider, and shares none
 * of buildApp()'s dependencies.
 *
 * Separate from buildAiDependencies above rather than a field on it,
 * because that one is what src/server.ts hands to buildApp(): the API
 * process has no reason to hold a field mapper, and a dependency wired
 * into the wrong process is how a feature ends up "on" somewhere nobody
 * meant it to be.
 *
 * NOT CALLED BY THE WORKER YET (ticket 1a7b0e8 is the fill plan; wiring
 * `plan` and `fill` into the worker is child #5 of
 * docs/applybot-form-filling.md). It lives here, now, because the label
 * and its forFeature() call have to land in the same change -- see
 * ./usage.ts's AI_FEATURES entry for `applybot_field_mapping`, which says
 * what that does and does not buy.
 *
 * `null` in means ANTHROPIC_API_KEY is unset: the mapper is off, and a
 * plan built without a layer-4 reading fills nothing at all (there is no
 * second reading for the agreement rule to check against). That is the
 * intended feature-off behaviour, not a degraded one.
 */
export interface ApplyBotAiDependencies {
  fieldMapper: FieldMapper;
}

export function buildApplyBotAiDependencies(
  provider: AnthropicClientProvider | null,
): ApplyBotAiDependencies {
  if (provider === null) {
    return { fieldMapper: disabledFieldMapper };
  }
  return {
    fieldMapper: createClaudeFieldMapper(provider.forFeature("applybot_field_mapping")),
  };
}

/**
 * The same decision again, for the TAILORED-RESUME flow (ticket ee665fb,
 * epic 491aaa0).
 *
 * Its own function rather than a field on AiDependencies above, and the
 * reason is the same one that separates buildApplyBotAiDependencies:
 * AiDependencies is exactly what src/server.ts hands to buildApp(), and
 * buildApp has nothing to do with a tailoring suggester yet -- no route
 * reads one (the endpoint and the review UI are sibling tickets). Adding
 * a buildApp option nobody passes to a route would put a live, labelled,
 * money-spending dependency into the API process's wiring with no caller,
 * which is a larger claim than this ticket gets to make. The moment that
 * route exists, moving this into AiDependencies is a two-line change.
 *
 * It lives here, now, because the label and its forFeature() call have to
 * land in the same change -- see ./usage.ts's AI_FEATURES entry for
 * `resume_tailoring`, and test/ai-usage.test.ts's "every label is actually
 * wired to a call site" check, which fails on a label with no forFeature.
 *
 * `null` in means ANTHROPIC_API_KEY is unset: tailoring is off and
 * suggest() reports `skipped: "disabled"` without a call.
 */
export interface TailoringAiDependencies {
  tailoringSuggester: TailoringSuggester;
  /**
   * buildApp's `tailoringScoreClient` -- the SAME underlying SDK client as
   * `tailoringSuggester`'s, wrapped with a DIFFERENT feature label
   * (ticket 218d9d9), so the score projection's spend is told apart both
   * from the suggestions call it follows and from a search run's
   * per-(job, resume) `match_scoring` fan-out, which uses the identical
   * scorer. The route calls the scorer; it never sees the label.
   */
  tailoringScoreClient: AnthropicMessagesClient | null;
}

export function buildTailoringAiDependencies(
  provider: AnthropicClientProvider | null,
): TailoringAiDependencies {
  if (provider === null) {
    return { tailoringSuggester: disabledTailoringSuggester, tailoringScoreClient: null };
  }
  return {
    tailoringSuggester: createClaudeTailoringSuggester(provider.forFeature("resume_tailoring")),
    tailoringScoreClient: provider.forFeature("tailoring_score_projection"),
  };
}

/**
 * The same decision again, for MAILBOX IMPORT -- deciding which of a user's
 * emails represent applications they made (ticket ce48a37, epic c7015f7).
 *
 * Its own function rather than a field on AiDependencies above, for the
 * reason that already separates the two functions before it: AiDependencies
 * is exactly what src/server.ts hands to buildApp(), and buildApp has
 * nothing to do with an email classifier yet. Nothing can call it -- the
 * Gmail client that would supply the emails (ticket d50845b) does not
 * exist, and this ticket is explicitly only the classifier. Putting a live,
 * money-spending dependency into the API process's wiring with no caller is
 * a larger claim than this ticket gets to make. The moment an import route
 * exists, moving this into AiDependencies is a two-line change.
 *
 * It lives here, now, because the label and its forFeature() call have to
 * land in the same change -- see ./usage.ts's AI_FEATURES entry for
 * `email_application_classification`, and test/ai-usage.test.ts's "every
 * label is actually wired to a call site" check, which fails on a label
 * with no forFeature. Today the one caller is
 * scripts/eval-email-classifier.ts, a hand-run live eval; it goes through
 * this function rather than labelling a client itself, so the eval's spend
 * is attributed exactly the way the eventual import's will be.
 *
 * `null` in means ANTHROPIC_API_KEY is unset: the classifier is off and
 * every email reports `skipped: "disabled"` without a call -- deliberately
 * NOT `uncertain`, so a mailbox nobody looked at never inflates the "N
 * emails couldn't be matched confidently" count (see
 * EmailClassifierOutcome's own doc comment).
 */
export interface EmailImportAiDependencies {
  emailClassifier: EmailApplicationClassifier;
}

export function buildEmailImportAiDependencies(
  provider: AnthropicClientProvider | null,
): EmailImportAiDependencies {
  if (provider === null) {
    return { emailClassifier: disabledEmailApplicationClassifier };
  }
  return {
    emailClassifier: createClaudeEmailClassifier(
      provider.forFeature("email_application_classification"),
    ),
  };
}
