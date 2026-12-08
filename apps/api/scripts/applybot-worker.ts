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
// --------------------------------------------------------------------------
import path from "node:path";
import { createApplyBotWorker } from "../src/applybot/worker.js";
import { closePool } from "../src/db/client.js";
import { API_ROOT, loadDotenvIntoProcessEnv, parseConcurrency } from "./applybot-env.js";

loadDotenvIntoProcessEnv();

const screenshotDir =
  process.env.APPLYBOT_SCREENSHOT_DIR ?? path.join(API_ROOT, "var", "applybot-screenshots");
const concurrency = parseConcurrency(process.env.APPLYBOT_CONCURRENCY);

const log = (level: string) => (obj: object, msg: string) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...obj }));

const worker = createApplyBotWorker({
  screenshotDir,
  concurrency,
  logger: { info: log("info"), error: log("error") },
});
worker.start();
log("info")({ screenshotDir, concurrency }, "applybot worker started");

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
