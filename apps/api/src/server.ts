import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { closePool, getPool } from "./db/client.js";
import { logMigrationDriftWarning } from "./db/migrationDrift.js";
import { createAnthropicClientFromEnv } from "./integrations/anthropic/client.js";
import { createDbUsageRecorder } from "./integrations/anthropic/usage.js";
import {
  buildAiDependencies,
  buildEmailImportAiDependencies,
  buildTailoringAiDependencies,
} from "./integrations/anthropic/wiring.js";
import { createConfiguredSources } from "./search/sources.js";
import { createShutdownHandler } from "./shutdown.js";

// Resume analysis and match scoring are on only when ANTHROPIC_API_KEY is
// set; otherwise uploads still work and simply produce no title
// suggestions, and a search run scores nothing (see
// src/integrations/anthropic/client.ts).
//
// Ticket 838fca8: this is the one construction site, so it is also where
// per-feature spend recording is turned on. The recorder is REQUIRED by
// createAnthropicClientFromEnv, so a client's sink is always stated rather
// than defaulted (naming the NO-OP sink still compiles -- a source guard in
// test/ai-usage.test.ts is what keeps that to the three hand-run spend
// scripts; see usage.ts's header). It writes one ai_usage_events row per call,
// fire and forget: a failed write is logged and swallowed, never raised
// into resume analysis or scoring. `() => app.log` is a getter because
// `app` is built BELOW, from this very provider; it is only evaluated if a
// write actually fails, long after boot.
const anthropicProvider = createAnthropicClientFromEnv({
  recorder: createDbUsageRecorder({ log: () => app.log }),
});
// Which feature label each dependency carries is decided in
// ./integrations/anthropic/wiring.ts, where a test can reach it.
const { resumeAnalyzer, anthropicClient } = buildAiDependencies(anthropicProvider);
// Tailored resumes (ticket e974eb6): the same provider again, labelled
// `resume_tailoring`. Its own build function rather than a field on
// AiDependencies -- see buildTailoringAiDependencies' own comment, which
// said this becomes a two-line change the moment a route reads one. This
// is that moment.
// `tailoringScoreClient` (ticket 218d9d9) is that same provider once
// more, labelled `tailoring_score_projection`: the score projection runs
// the ordinary match scorer over the tailored document, so without its own
// label its spend would be indistinguishable from a search run's per-job
// scoring.
const { tailoringSuggester, tailoringScoreClient } =
  buildTailoringAiDependencies(anthropicProvider);
// Email import (ticket d558d48, epic c7015f7): the same provider once more,
// labelled `email_application_classification` by
// buildEmailImportAiDependencies -- which was written by ce48a37 with no
// caller precisely so this line would be the only thing needed to turn the
// classifier on. Without its own label, a scan's per-email spend would be
// indistinguishable from a search run's per-job scoring in ai_usage_events,
// and "what did that scan cost" is a question this ticket has to answer.
const { emailClassifier } = buildEmailImportAiDependencies(anthropicProvider);
// Live search (ticket 395fabc): whichever of the 8 job-source adapters
// have their env vars set (.env.example) -- see createConfiguredSources's
// own comment for why an unconfigured source is never a startup error.
const searchSources = createConfiguredSources();
const app = buildApp({
  resumeAnalyzer,
  searchSources,
  // Match-scoring (ticket ef3d963): the SAME underlying client
  // resumeAnalyzer is built from above, not a second one -- just wrapped
  // with a different feature label (ticket 838fca8), so the two features'
  // spend is told apart while still sharing one SDK instance and its
  // connection pool. src/search/scheduler.ts's buildScoreJob is what turns
  // this into a real, per-user, concurrency-capped ScoreJobFn at the moment
  // each search run starts.
  anthropicClient,
  tailoringSuggester,
  tailoringScoreClient,
  // The Gmail client itself is not passed: buildApp's default already
  // builds the real, per-user one from the stored grant (see
  // defaultGmailClientForUser there), and there is no env-dependent choice
  // to make here the way there is for the AI features.
  emailClassifier,
});
const port = Number(process.env.PORT ?? 3000);

if (anthropicProvider === null) {
  app.log.info(
    "ANTHROPIC_API_KEY is not set: resume title suggestions and match-scoring are disabled",
  );
}

const configuredSourceIds = Object.keys(searchSources);
app.log.info(
  { configuredSourceIds },
  `live search sources configured: ${configuredSourceIds.length} of 8`,
);

// Ticket fc8f5b6: a loud, non-blocking startup check for migration drift --
// the real database silently sitting behind apps/api/migrations/ (every
// disposable test cluster gets migrated as part of its own setup, but
// nothing previously told anyone to run migrate:up against the one
// database Nicole actually uses after a migration-adding ticket merged).
// Decided with Nicole (2026-12-08): log loudly and keep going, never
// refuse to start over this -- see src/db/migrationDrift.ts's header
// comment for the full reasoning. Deliberately NOT awaited here: it must
// never delay or block app.listen() below, and logMigrationDriftWarning
// itself never throws (it catches and logs its own failures), so there is
// nothing here to await or catch.
//
// Review fix (fc8f5b6, round 2): pass `getPool` itself, NOT `getPool()`.
// `getPool()` throws synchronously when POSTGRES_USER/PASSWORD/DB are
// unset (see src/db/client.ts's own doc comment, which says production
// code must not call getPool() at a module's top level for exactly this
// reason). Evaluating it here, as a plain function-call argument, runs
// BEFORE logMigrationDriftWarning's try/catch ever starts, so it crashed
// the process before app.listen() -- a hard-refuse-to-start that reverses
// this entire ticket's decision. Handing in the getter instead means the
// throw happens inside logMigrationDriftWarning's own try, where it's
// caught and logged at warn like any other failure of this diagnostic.
const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));
void logMigrationDriftWarning(getPool, MIGRATIONS_DIR, app.log);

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

// Ticket 30b99c9: without this, Node's default SIGTERM/SIGINT behavior is
// to exit immediately, so app.close() -- and therefore every onClose drain
// hook it runs (resume analysis, search-run, and scoring; see
// src/shutdown.ts's own doc comment) -- never actually ran outside of
// tests, where app.close() is called explicitly. Deploy/restart signals
// are real SIGTERMs, not test calls, so this is the one place that gap
// needed closing.
//
// The handler itself (ordering, idempotency) lives in src/shutdown.ts, not
// here, so it can be unit-tested directly (see test/shutdown.test.ts)
// without sending a real OS signal to the test process. This file's only
// job is wiring it to the two signals -- nothing here runs on a normal
// exit (no signal received), which is what keeps this change from
// affecting that path at all.
//
// Ticket 6b2d058: createShutdownHandler also starts the OVERALL HARD
// DEADLINE on the first call below (default SHUTDOWN_HARD_DEADLINE_MS,
// see src/shutdown.ts's header comment) -- a backstop covering the WHOLE
// sequence (app.close() + all three onClose drains + closePool()), not
// just the three drains ff08ead already bounded. Nothing to configure
// here: using the defaults (no hardDeadlineMs/forceExit override) is
// exactly what makes this real process.exit(1) rather than the injectable
// version the tests use.
const shutdown = createShutdownHandler(app, { closePool });

// Review fix (30b99c9, round 2): createShutdownHandler's own idempotency
// (see its doc comment) means a second SIGTERM/SIGINT while the first is
// still draining shares that SAME in-flight promise and does nothing
// extra -- fine for the drain itself, but it means an operator's second
// Ctrl-C during a shutdown that's stuck (e.g. a hung drain not yet past
// its own timeout) has no effect at all. Track that here, one level up,
// so a second signal exits immediately instead of silently no-op'ing: the
// first signal already asked for a graceful drain; a second one means the
// operator wants out now, not a repeat of the same wait.
let shutdownInProgress = false;

function handleShutdownSignal(signal: NodeJS.Signals): void {
  if (shutdownInProgress) {
    app.log.warn(
      { signal },
      "second shutdown signal received while shutdown already in progress: exiting immediately",
    );
    process.exit(1);
  }
  shutdownInProgress = true;

  shutdown(signal)
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      app.log.error(err, "error during shutdown");
      process.exit(1);
    });
}

process.on("SIGTERM", handleShutdownSignal);
process.on("SIGINT", handleShutdownSignal);
