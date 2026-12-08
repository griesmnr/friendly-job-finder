import { buildApp } from "./app.js";
import { createAnthropicClientFromEnv } from "./integrations/anthropic/client.js";
import { createClaudeResumeAnalyzer, disabledResumeAnalyzer } from "./resumes/analysis.js";
import { createConfiguredSources } from "./search/sources.js";

// Resume analysis is on only when ANTHROPIC_API_KEY is set; otherwise
// uploads still work and simply produce no title suggestions (see
// src/integrations/anthropic/client.ts).
const anthropicClient = createAnthropicClientFromEnv();
// Live search (ticket 395fabc): whichever of the 8 job-source adapters
// have their env vars set (.env.example) -- see createConfiguredSources's
// own comment for why an unconfigured source is never a startup error.
const searchSources = createConfiguredSources();
const app = buildApp({
  resumeAnalyzer:
    anthropicClient === null ? disabledResumeAnalyzer : createClaudeResumeAnalyzer(anthropicClient),
  searchSources,
  // Match-scoring (ticket ef3d963): the SAME client instance resumeAnalyzer
  // is built from above, not a second one -- src/search/scheduler.ts's
  // buildScoreJob is what turns this into a real, per-user,
  // concurrency-capped ScoreJobFn at the moment each search run starts.
  anthropicClient,
});
const port = Number(process.env.PORT ?? 3000);

if (anthropicClient === null) {
  app.log.info(
    "ANTHROPIC_API_KEY is not set: resume title suggestions and match-scoring are disabled",
  );
}

const configuredSourceIds = Object.keys(searchSources);
app.log.info(
  { configuredSourceIds },
  `live search sources configured: ${configuredSourceIds.length} of 8`,
);

app
  .listen({ port, host: "0.0.0.0" })
  .then(() => {
    app.log.info(`friendly-job-finder api listening on :${port}`);
  })
  .catch((err) => {
    // Logged both ways on purpose: app.log.error is the normal path, but if
    // listen() fails before the logger transport is ready (or logging is
    // ever disabled upstream), console.error guarantees the failure is still
    // visible on stderr instead of exiting silently.
    app.log.error(err);
    console.error(err);
    process.exit(1);
  });
