import { recordAiUsageEvent } from "../../db/queries.js";

// --------------------------------------------------------------------------
// WHAT AN ANTHROPIC CALL COST, RECORDED (ticket 838fca8, epic cc203ca).
//
// This module owns two things: the CLOSED SET of feature labels, and the
// sink a recorded call goes to. The decorator that actually wraps the SDK
// client lives next door in ./client.ts, because that is where the one
// client-construction site is.
//
// THE DESIGN PROBLEM THIS FILE EXISTS TO SOLVE: an attribution label that
// nobody can forget. If the label were a string a caller passes to a
// shared client, the next caller forgets it and its spend lands in an
// "unknown" bucket -- and an "unknown" bucket is what makes the whole
// table untrustworthy, because from then on you cannot tell "we spent
// nothing on X" from "nobody labelled X". So the label is made
// STRUCTURALLY REQUIRED instead of conventionally expected:
//
//   1. There is no way to get an AnthropicMessagesClient out of this
//      integration except AnthropicClientProvider.forFeature(feature)
//      (./client.ts). The provider itself is NOT an
//      AnthropicMessagesClient -- it has no beta.messages.create -- so it
//      cannot be passed to createClaudeResumeAnalyzer, createScoreJob, or
//      any future feature factory. Those take a client, and the only
//      clients that exist already carry a label.
//   2. `feature` is the AiFeature union below, not `string`. A typo is a
//      compile error, and adding a feature means editing AI_FEATURES here
//      -- which is the same edit that puts the label in front of whoever
//      maintains the price table and the report.
//   3. The provider cannot be built without a UsageRecorder either
//      (createAnthropicClientFromEnv takes one, with no default), so a new
//      wiring site has to SAY where its usage goes. Note the exact claim:
//      it is forced to name a sink, not to name a real one -- see the third
//      bullet below.
//
// WHAT CAN STILL GO WRONG, stated plainly rather than claimed away. Each of
// these is caught by a test, not by the compiler, and each test fails with
// the reason rather than just a diff:
//
//   - MISLABELLING. Nothing stops a new call site from asking for
//     forFeature("match_scoring") and using it for something else. What
//     catches that is test/ai-usage.test.ts, which asserts PER CALL SITE
//     -- through the real production wiring in ./wiring.ts -- that resume
//     analysis records `resume_analysis` and scoring records
//     `match_scoring`.
//   - BYPASSING THIS MODULE ENTIRELY by constructing `new Anthropic()`
//     somewhere else. ./client.ts is the only file in apps/api/src or
//     apps/api/scripts allowed a value import of "@anthropic-ai/sdk", and
//     test/ai-usage.test.ts enforces that by reading the source tree.
//   - PASSING A SINK THAT DISCARDS. Nothing prevents this, and two rounds
//     of this header claimed otherwise. `{ recorder: noopUsageRecorder }`
//     compiles -- the three hand-run spend scripts below model that exact
//     line -- and so does a hand-written `{ record() {} }`. The third
//     source guard in test/ai-usage.test.ts allowlists the NAME
//     `noopUsageRecorder` to those three scripts, so it catches the
//     copy-paste path and nothing more. A deliberate no-op written inline
//     passes every check here.
//
// So: a call either carries a real label or does not compile. That it
// reaches a sink that actually writes is not enforced at all -- only the
// likeliest way of getting it wrong is.
//
// ADOPTING THIS FROM A NEW CALL SITE, in full, for whoever writes the next
// AI feature without having read ticket 838fca8 (ApplyBot's field mapping
// is the one this was written for -- it is expected to record under
// `applybot_field_mapping`, and that label is NOT in AI_FEATURES yet
// because its call site does not exist):
//
//   1. Add your label to AI_FEATURES below. The report groups by it, so
//      make it the feature's name, not the module's.
//   2. Where your process builds its client -- src/server.ts for anything
//      in the API process, or your own entry point if you are a separate
//      one such as scripts/applybot-worker.ts:
//
//        const provider = createAnthropicClientFromEnv({
//          recorder: createDbUsageRecorder({ log: () => myLogger }),
//        });
//        // null means ANTHROPIC_API_KEY is unset: your feature is off.
//        const client = provider?.forFeature("applybot_field_mapping");
//
//      `log` is optional and defaults to console; a worker that logs JSON
//      lines (applybot-worker.ts's `log("warn")`) can pass its own.
//   3. Pass that `client` to your feature factory exactly as
//      createClaudeResumeAnalyzer and createScoreJob take one. Nothing
//      else to do: the call records itself, including its cache tokens and
//      including failures.
//
// Both steps are forced rather than remembered: step 1 because `forFeature`
// takes the union and not `string`, and step 2 because there is no other
// way to obtain a client at all. test/ai-usage.test.ts also fails if a
// label is added with no forFeature() call anywhere in src/ or scripts/
// (a label nobody calls reads, in a report, exactly like a feature that
// spent nothing), and if any file outside ./client.ts constructs the SDK
// directly.
// --------------------------------------------------------------------------

/**
 * Every feature that may spend Anthropic money, exactly as it appears in
 * ai_usage_events.feature.
 *
 * ADD A LABEL HERE WHEN YOU ADD A CALL SITE, not before -- a label with no
 * call site reads, in a report, exactly like a feature that spent nothing.
 *
 * These strings are STORED, so renaming one splits that feature's history
 * in two. Rename only with a deliberate UPDATE alongside it.
 *
 * Email status classification is NOT listed either, and the epic's claim
 * that it is a third existing caller is wrong as of 2026-12-10: nothing in
 * apps/api calls Anthropic for it yet (there is no email module at all).
 * See this ticket's report.
 */
export const AI_FEATURES = [
  /** Resume analysis: title suggestions + the stored summary, one call per
   * analysed upload (src/resumes/analysis.ts, tickets c025609/384f0d5). */
  "resume_analysis",
  /** Match scoring: one call per (job, checked resume) pair of a search run
   * (src/matching/scoring.ts, tickets dc340aa/de908d2). This is the one
   * that fans out, and the one Nicole's question was about. */
  "match_scoring",
  /**
   * ApplyBot's layer-4 field mapping: one call per application form, over
   * the distilled control inventory (src/applybot/fields/mapper.ts, ticket
   * 1a7b0e8; design docs/applybot-form-filling.md §3.2 names this label).
   *
   * Added WITH its call site, per this file's own rule:
   * buildApplyBotAiDependencies in ./wiring.ts names the label and builds
   * the mapper. Note the honest limit, because it is exactly the thing the
   * "no label without a call site" rule is protecting against: the ApplyBot
   * WORKER does not call that function yet -- wiring the mapper into
   * `plan` is child #5 -- so until it does, this label's rows are not
   * merely zero, they are absent, which in a report is indistinguishable
   * from "ApplyBot ran and cost nothing". The factory and the label landing
   * together is what makes the gap one commit wide instead of permanent.
   */
  "applybot_field_mapping",
  /**
   * Tailored resumes: one call per "tailor my resume for this job"
   * action, over the job description plus the user's resume paragraphs
   * (src/resumes/tailoring.ts, ticket ee665fb, epic 491aaa0). The most
   * expensive per-action call in the app -- Opus, effort "high", a whole
   * resume and a whole posting in, which is why ticket ee665fb's scope
   * names this label explicitly.
   *
   * Added WITH its call site, per this file's own rule:
   * buildTailoringAiDependencies in ./wiring.ts names the label and builds
   * the suggester. Same honest limit as `applybot_field_mapping` above:
   * no ROUTE calls that function yet (the review UI and the endpoint are
   * sibling tickets), so until one does, this label's rows are absent
   * rather than zero -- the factory and the label landing together is
   * what keeps that gap one commit wide instead of permanent.
   */
  "resume_tailoring",
  /**
   * The tailored-resume SCORE PROJECTION: TWO SCORING_MODEL calls per
   * "tailor my resume" action since ticket ff3402d -- one scoring the
   * in-memory document that every suggestion applied would produce, one
   * scoring the user's unmodified resume so the two numbers in the dialog's
   * before/after banner are the same KIND of measurement
   * (src/resumes/tailored-routes.ts's score-projection route, ticket
   * 218d9d9, epic 491aaa0).
   *
   * BOTH CALLS LAND UNDER THIS ONE LABEL, deliberately: the question this
   * label answers is "what does one tailoring projection cost", and that
   * cost is now the pair. A reader comparing this label's per-call average
   * across the ff3402d merge should expect the CALL COUNT to double and the
   * per-call price to stay about the same -- the baseline call CAN read a
   * prompt-cache prefix the tailored one never can, but only when
   * `match_scoring` sent that same prefix within the previous five
   * minutes, which needs a search run to have finished moments earlier.
   * A visible drop in the per-call average is therefore evidence that
   * users are tailoring straight after searching, not the default.
   *
   * ITS OWN LABEL RATHER THAN `match_scoring`, even though it is literally
   * the same scorer and the same model. `match_scoring` answers "what did
   * this search run's scoring cost", a per-(job, resume) fan-out; this one
   * answers "what does one tailoring cost", and folding it in would make
   * the first number drift upward for a reason no reader of the report
   * could see. Per this file's own rule the label lands WITH its call site
   * -- buildTailoringAiDependencies in ./wiring.ts names it, and the route
   * that scores through it is in the same commit.
   */
  "tailoring_score_projection",
  /**
   * Email -> application classification: one call per candidate email of a
   * mailbox import, deciding whether that email represents an application
   * the user made (src/email/classifier.ts, ticket ce48a37, epic c7015f7).
   *
   * THE ONE LABEL WHOSE SPEND IS BURSTY RATHER THAN PER-ACTION. Every other
   * entry above is one call per upload, per job, per form or per tailoring
   * click; this one is a few hundred calls the first time a user connects a
   * mailbox and a handful per day afterwards. That is exactly the shape the
   * report exists to show, and the reason ce48a37 asks for a measured
   * per-email figure rather than an estimated one: a per-email price is the
   * only number that makes "what will importing my mailbox cost" answerable
   * before the import runs.
   *
   * Added WITH its call site, per this file's own rule:
   * buildEmailImportAiDependencies in ./wiring.ts names the label and
   * builds the classifier. Same honest limit as `applybot_field_mapping`
   * and `resume_tailoring`: no ROUTE calls it yet -- there is no Gmail
   * client to supply emails (ticket d50845b) -- so until one does, this
   * label's rows come only from scripts/eval-email-classifier.ts, which a
   * human runs by hand. Absent rows read, in a report, exactly like an
   * import that cost nothing.
   */
  "email_application_classification",
] as const;

export type AiFeature = (typeof AI_FEATURES)[number];

/** One recorded call. Tokens are the API's own `usage` fields, unchanged. */
export interface AiUsageEvent {
  /** When the call returned or threw -- the caller's clock, not the
   * INSERT's. The write is fire-and-forget, so they can differ. */
  occurredAt: Date;
  feature: AiFeature;
  /** The model that actually served the call where the response says so
   * (see ./client.ts on `fallbacks`), otherwise the one requested. */
  model: string;
  outcome: "ok" | "error";
  /** The error's CLASS name only, never its message (a message can echo
   * request/response content). Null on success. */
  errorName: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

/**
 * Where recorded calls go.
 *
 * `record` RETURNS void AND MUST NEVER THROW. This is observability bolted
 * onto two working features; a recorder that can fail a resume analysis or
 * a search run is strictly worse than no recorder. ./client.ts additionally
 * wraps every call to it in its own try/catch, so even a badly behaved
 * implementation cannot reach the feature.
 */
export interface UsageRecorder {
  record(event: AiUsageEvent): void;
}

/** Records nothing. For the human-run spend scripts, which make real calls
 * but have no database (and must not require one), and for tests that only
 * care that recording is wired, not what it wrote. */
export const noopUsageRecorder: UsageRecorder = {
  record() {
    // intentionally empty
  },
};

/** The slice of a logger this module needs. Shaped like pino/app.log. */
export interface UsageRecorderLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface DbUsageRecorder extends UsageRecorder {
  /**
   * Resolves once every write started so far has settled. Exists for tests
   * (a fire-and-forget write is otherwise a race) and as the hook a future
   * shutdown-drain ticket would call; src/server.ts does not use it today,
   * so a process killed mid-call can lose that call's row -- a known,
   * accepted gap, and the reason this is not the recorder for anything
   * that must balance to the cent.
   */
  drain(): Promise<void>;
}

/**
 * Writes each call to ai_usage_events, one INSERT per call, fire and
 * forget.
 *
 * NOT AWAITED BY THE CALLER, deliberately: awaiting would put a database
 * round trip (and, if the pool were ever wedged, an unbounded wait) in
 * front of a feature whose own call already succeeded. A failed write is
 * logged at warn with the event's own fields, so the row's content is at
 * least recoverable from the log, and swallowed.
 *
 * `log` is a GETTER, not a logger: src/server.ts has to build this
 * recorder before buildApp() exists (the provider is one of buildApp's
 * dependencies), and `() => app.log` is only ever evaluated later, when a
 * write actually fails.
 */
export function createDbUsageRecorder(
  options: {
    log?: () => UsageRecorderLog;
    /**
     * The write itself. Defaults to the real INSERT
     * (recordAiUsageEvent). Injectable ONLY so a test can prove the
     * property that matters most about this whole ticket -- that a FAILED
     * write is swallowed and logged, and never reaches the feature being
     * observed -- without needing a database that is broken in one
     * specific way. src/server.ts never passes it.
     */
    write?: (event: AiUsageEvent) => Promise<void>;
  } = {},
): DbUsageRecorder {
  const getLog = options.log ?? (() => console);
  const write = options.write ?? recordAiUsageEvent;
  const inFlight = new Set<Promise<void>>();

  /** Logs a failed write at warn, with the row's own fields so the lost
   * row is at least recoverable from the log. Never throws, even if the
   * logger does. */
  const logFailure = (event: AiUsageEvent, err: unknown): void => {
    try {
      getLog().warn(
        {
          feature: event.feature,
          model: event.model,
          outcome: event.outcome,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cacheCreationInputTokens: event.cacheCreationInputTokens,
          cacheReadInputTokens: event.cacheReadInputTokens,
          errorName: err instanceof Error ? err.name : typeof err,
        },
        "failed to record Anthropic usage; the call itself was unaffected",
      );
    } catch {
      // A logger that throws must not turn into an unhandled rejection
      // either. There is nowhere left to report this.
    }
  };

  return {
    record(event: AiUsageEvent): void {
      // `write` is wrapped twice over: a SYNCHRONOUS throw (a wedged pool
      // throwing out of getPool(), say) and a rejected promise both have to
      // end up logged, never propagated to the caller.
      let started: Promise<void>;
      try {
        started = Promise.resolve(write(event));
      } catch (err) {
        logFailure(event, err);
        return;
      }
      const tracked = started
        .catch((err: unknown) => {
          logFailure(event, err);
        })
        .finally(() => {
          inFlight.delete(tracked);
        });
      inFlight.add(tracked);
    },

    async drain(): Promise<void> {
      await Promise.all([...inFlight]);
    },
  };
}
