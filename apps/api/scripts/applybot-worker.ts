// --------------------------------------------------------------------------
// The ApplyBot worker process (ticket fb67794, walking skeleton):
//
//   pnpm --filter @friendly-job-finder/api applybot:worker
//
// Polls applybot_jobs (Postgres -- see src/applybot/jobs.ts), opens each
// claimed job's URL in its own isolated browser context, screenshots it to
// $APPLYBOT_SCREENSHOT_DIR/<userId>/<applicationId>/<jobId>.png (default
// apps/api/var/applybot-screenshots, gitignored), and records the outcome
// on the row. Ctrl-C / SIGTERM lets in-flight jobs finish first.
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
import path from "node:path";
import { launchFilteredChromium } from "../src/applybot/browser-job.js";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool } from "../src/db/client.js";
import {
  API_ROOT,
  loadDotenvIntoProcessEnv,
  parseChromiumSandboxMode,
  parseConcurrency,
  warnOnOverriddenKeys,
} from "./applybot-env.js";
import {
  APPLYBOT_WORKER_USER,
  assertWritableDir,
  dropRootPrivileges,
} from "./applybot-privileges.js";

const log = (level: string) => (obj: object, msg: string) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...obj }));

async function main(): Promise<void> {
  warnOnOverriddenKeys(loadDotenvIntoProcessEnv());

  const screenshotDir = path.resolve(
    process.env.APPLYBOT_SCREENSHOT_DIR ?? path.join(API_ROOT, "var", "applybot-screenshots"),
  );
  const concurrency = parseConcurrency(process.env.APPLYBOT_CONCURRENCY);
  const chromiumSandbox = parseChromiumSandboxMode(process.env.APPLYBOT_CHROMIUM_SANDBOX);

  const droppedTo = dropRootPrivileges(APPLYBOT_WORKER_USER, screenshotDir);
  assertWritableDir(screenshotDir);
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

  const worker = createApplyBotWorker({
    screenshotDir,
    concurrency,
    chromiumSandbox,
    logger: { info: log("info"), error: log("error") },
  });
  worker.start();
  log("info")({ screenshotDir, concurrency, chromiumSandbox }, "applybot worker started");

  let stopping = false;
  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (stopping) {
      process.exit(1);
    }
    stopping = true;
    log("info")({ signal }, "applybot worker stopping; waiting for in-flight jobs");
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
