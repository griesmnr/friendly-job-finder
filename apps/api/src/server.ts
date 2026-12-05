import { buildApp } from "./app.js";
import { createAnthropicClientFromEnv } from "./integrations/anthropic/client.js";
import { createClaudeResumeAnalyzer, disabledResumeAnalyzer } from "./resumes/analysis.js";

// Resume analysis is on only when ANTHROPIC_API_KEY is set; otherwise
// uploads still work and simply produce no title suggestions (see
// src/integrations/anthropic/client.ts).
const anthropicClient = createAnthropicClientFromEnv();
const app = buildApp({
  resumeAnalyzer:
    anthropicClient === null ? disabledResumeAnalyzer : createClaudeResumeAnalyzer(anthropicClient),
});
const port = Number(process.env.PORT ?? 3000);

if (anthropicClient === null) {
  app.log.info("ANTHROPIC_API_KEY is not set: resume title suggestions are disabled");
}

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
