// --------------------------------------------------------------------------
// The ApplyBot worker process (ticket fb67794, walking skeleton):
//
//   pnpm --filter @friendly-job-finder/api applybot:worker
//
// Polls applybot_jobs (Postgres -- see src/applybot/jobs.ts), opens each
// claimed job's URL in its own isolated browser context, and records the
// outcome on the row. Ctrl-C / SIGTERM lets in-flight jobs finish first.
// (Screenshot capture, and the $APPLYBOT_SCREENSHOT_DIR it used to write
// to, were removed by ticket f8c096b -- see src/applybot/browser-job.ts.)
//
// A separate process from `pnpm dev` on purpose: see src/applybot/worker.ts.
//
// Never root, and Chromium sandboxed (ticket 88c8cc0): started as root, it
// first drops to the `applybot` user (./applybot-privileges.ts); then it
// launches Chromium once with its sandbox required and verified, and exits
// non-zero if that fails, rather than consuming jobs it would only fail.
// APPLYBOT_CHROMIUM_SANDBOX=disabled-unsafe turns the sandbox off; it is
// logged as an error on every start. Run via `node --import tsx` (see
// package.json), not the tsx CLI: the CLI runs the script in a child
// process, so the drop would happen there while a root tsx parent, wired
// to it for signal relaying, stayed up. (pnpm's own parent process does
// stay root when pnpm is run as root; it shares only inherited stdio with
// the worker. Starting the worker as `applybot` directly avoids even that.)
// --------------------------------------------------------------------------
import { launchFilteredChromium } from "../src/applybot/browser-job.js";
import {
  buildSubmissionDependencies,
  createApplyBotSubmissionFor,
  createSubmitStep,
} from "../src/applybot/submission/index.js";
import { heldSessionControlListenConfig } from "../src/applybot/worker-client.js";
import {
  type HeldSessionControlServer,
  createHeldSessionControlServer,
} from "../src/applybot/worker-control.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool } from "../src/db/client.js";
import { findApplicationPreferences } from "../src/db/queries.js";
import { createAnthropicClientFromEnv } from "../src/integrations/anthropic/client.js";
import { createDbUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { buildApplyBotAiDependencies } from "../src/integrations/anthropic/wiring.js";
import {
  loadDotenvIntoProcessEnv,
  parseChromiumSandboxMode,
  parseConcurrency,
  warnOnOverriddenKeys,
} from "./applybot-env.js";
import { APPLYBOT_WORKER_USER, dropRootPrivileges } from "./applybot-privileges.js";

const log = (level: string) => (obj: object, msg: string) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...obj }));

async function main(): Promise<void> {
  warnOnOverriddenKeys(loadDotenvIntoProcessEnv());

  const concurrency = parseConcurrency(process.env.APPLYBOT_CONCURRENCY);
  const chromiumSandbox = parseChromiumSandboxMode(process.env.APPLYBOT_CHROMIUM_SANDBOX);

  const droppedTo = dropRootPrivileges(APPLYBOT_WORKER_USER);
  log("info")(
    { uid: process.getuid?.(), gid: process.getgid?.(), droppedFromRoot: droppedTo !== null },
    "applybot worker running unprivileged",
  );

  if (chromiumSandbox === "disabled-unsafe") {
    log("error")(
      { chromiumSandbox },
      "APPLYBOT_CHROMIUM_SANDBOX=disabled-unsafe: Chromium runs WITHOUT its sandbox; a browser exploit lands in this process. Not for real users.",
    );
  }
  // Preflight: launches and (in "required" mode) verifies the sandbox.
  const preflight = await launchFilteredChromium({ sandbox: chromiumSandbox });
  await preflight.close();
  log("info")({ chromiumSandbox }, "applybot chromium preflight passed");

  // ----------------------------------------------------------------
  // THE FORM-FILLING CAPABILITY (ticket af70329, child #5) AND THE
  // IRREVERSIBLE STEP (ticket 98c9697, child #8).
  //
  // `submit` IS PASSED AS OF 98c9697, so a `submit_on_behalf` user's job is
  // handed the full `{ plan, fill, submit }` half of design §5.5's union.
  //
  // THERE WERE TWO GATES IN FRONT OF IT AND `fbf4c11` (2026-12-30) REMOVED
  // THE FIRST. What stood here said:
  //
  //   - `AUTOMATE_ALLOWLIST` was empty and a test pinned it empty, so every
  //     destination resolves to `prepare_only` (src/applybot/ats/policy.ts)
  //     and `plan` returns `prepared-only` before `fill` is reached.
  //
  // That list is gone. Nicole reversed the prepare-only posture -- "if
  // they've selected that I want it to submit, I'm hoping that it could
  // still submit" -- so every destination that is not `never` now answers
  // `automate`, and the preferences-page disclosure was rewritten in the
  // same commit to stop claiming otherwise.
  //
  // AND THE LAST GATE OPENED ON 2026-12-31 (`ca53c77`). What stood here
  // said `deps.userPresence` was the constant "absent" here "because no
  // presence signal exists yet", and that THIS WORKER, RUN AGAINST A REAL
  // POSTING, "still types nothing". Both are retired, not merely stale:
  // Nicole decided presence is the gesture the user already made, so
  // `buildSubmissionDependencies` answers "present" for a row she pressed
  // for and a `submit_on_behalf` job no longer records
  // `fillPermission.source = "user_not_present"` or ends `succeeded` at
  // phase `navigating` having typed nothing.
  //
  // **ONE CLAUSE CORRECTED by ticket `a492791`:** the parenthesis here read
  // "(every row on this queue came from a press of 'Apply with ApplyBot' or
  // of Resume)", which left out `pnpm applybot:enqueue` -- the operator CLI
  // next to this script, with no press behind it. Presence is now read per
  // job from `applybot_jobs.origin`, so a row THAT script created still
  // records `user_not_present` and still ends `succeeded` having typed
  // nothing. That is the one row-class this paragraph used to promise would
  // submit and must not.
  //
  // **SO THIS WORKER, RUN AGAINST A REAL POSTING, CAN NOW FILL THE FORM AND
  // PRESS SUBMIT.** What remains in front of that is §6.3's CAPTCHA pause,
  // §7.4's attestation pause, `locateSubmitControl`'s refusal, the phase
  // CHECK and the write-once `submit_attempted_at` trigger's
  // at-most-one-attempt-per-application guarantee -- and, first of all, the
  // user's own `submission_mode`, which for a `prep_only` user still hands
  // this worker a capability with no `fill` and no `submit` on it.
  //
  // The layer-4 mapper's feature label is decided in
  // src/integrations/anthropic/wiring.ts (`applybot_field_mapping`), which
  // was written by ticket 1a7b0e8 with no caller precisely so this line
  // would be the only thing needed to turn it on. With no
  // ANTHROPIC_API_KEY it is the disabled mapper, and a plan built with no
  // layer-4 reading fills nothing -- the intended feature-off behaviour.
  // ----------------------------------------------------------------
  const anthropicProvider = createAnthropicClientFromEnv({
    recorder: createDbUsageRecorder({ log: () => ({ warn: log("warn") }) }),
  });
  const { fieldMapper } = buildApplyBotAiDependencies(anthropicProvider);
  const submissionDeps = buildSubmissionDependencies({ fieldMapper });
  const submissionFor = createApplyBotSubmissionFor({
    deps: submissionDeps,
    submit: createSubmitStep({ deps: submissionDeps }),
    async loadSubmissionMode(userId) {
      const preferences = await findApplicationPreferences(userId);
      // The cautious mode for a user who has never saved preferences --
      // the same default the preferences route serves
      // (DEFAULT_APPLICATION_PREFERENCES.submissionMode).
      return preferences?.submissionMode ?? "prep_only";
    },
  });

  // THE CONTROL SURFACE IS CREATED BEFORE THE WORKER STARTS POLLING, and
  // that ORDER is a fix rather than tidiness (ticket 35b79cd's merge gate).
  // `worker.start()` used to run first and the surface was brought up
  // afterwards, so a job claimed in between would reach the fill step with
  // nothing listening and -- now that a filled page is HELD -- would have
  // held a page nobody could look at. Declared here, assigned below, and
  // read through a closure so the worker asks about the surface that
  // actually exists rather than about the one that was configured.
  let control: HeldSessionControlServer | null = null;

  const worker = createApplyBotWorker({
    concurrency,
    chromiumSandbox,
    submissionFor,
    // CAN THE DASHBOARD SHOW A HELD PAGE? Read off the listening socket, at
    // every hold, never cached -- see the option's own comment in
    // src/applybot/worker.ts for why the answer must be about reality and
    // not about `APPLYBOT_WORKER_CONTROL_TOKEN` being present. With no
    // surface this answers false and a filled job declines the hold with an
    // honest sentence instead of parking the user's queue for the TTL.
    heldSessionsViewable: () => control?.listening === true,
    logger: { info: log("info"), error: log("error") },
  });

  // ----------------------------------------------------------------
  // THE WAY OUT OF THIS PROCESS (ticket f2c6c46, step 2 of the four Nicole
  // approved on 2027-01-01). A held session (step 1) lives in this worker's
  // memory, and the API server -- which is where her session cookie is
  // checked -- is a different process. Without this, there is no path from
  // "Nicole opens her dashboard" to "frames from the page ApplyBot is
  // holding open for her". See src/applybot/worker-control.ts for the whole
  // argument, including the two alternatives that were rejected.
  //
  // ABSENT BY DEFAULT. No APPLYBOT_WORKER_CONTROL_TOKEN means no listener at
  // all: the frames carry her name, her address and her answers on a real
  // employer's page, so a port that opens itself with no credential
  // configured is not something this script will do on anyone's behalf. With
  // no token the dashboard reports, truthfully, that it cannot see the page.
  // ----------------------------------------------------------------
  const controlConfig = heldSessionControlListenConfig();
  control =
    controlConfig === null
      ? null
      : await createHeldSessionControlServer({
          registry: worker.heldSessions,
          token: controlConfig.token,
          host: controlConfig.host,
          port: controlConfig.port,
          logger: { info: log("info"), error: log("error") },
        });
  if (control === null) {
    log("info")(
      {},
      "APPLYBOT_WORKER_CONTROL_TOKEN is not set, so no held-session control surface is listening; the dashboard cannot show a held page, so a filled application will not be held open",
    );
  }

  // ONLY NOW. Everything the worker needs to answer "can anybody see a held
  // page?" is in place, so from its first poll the answer is the true one.
  worker.start();
  log("info")(
    {
      concurrency,
      chromiumSandbox,
      fieldMapping: anthropicProvider !== null,
      heldSessionsViewable: control?.listening === true,
    },
    "applybot worker started",
  );

  let stopping = false;
  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (stopping) {
      process.exit(1);
    }
    stopping = true;
    log("info")({ signal }, "applybot worker stopping; waiting for in-flight jobs");
    // The control surface goes FIRST, and for the same reason `worker.stop()`
    // releases held sessions before waiting for in-flight jobs: an open event
    // stream has no natural end, so a server still holding one would keep
    // this process alive past the shutdown it was asked to perform.
    await control?.close();
    await worker.stop();
    await closePool();
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  log("error")(
    { error: err instanceof Error ? err.message : String(err) },
    "applybot worker failed to start",
  );
  process.exit(1);
});
