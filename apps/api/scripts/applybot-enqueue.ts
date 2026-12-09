// Enqueues one ApplyBot job by hand (ticket fb67794, walking skeleton):
//
//   pnpm --filter @friendly-job-finder/api applybot:enqueue <userId> <applicationId>
//
// The real entry point will be the "Apply with ApplyBot" button; until
// then this is the way to put a job on the queue for the worker
// (scripts/applybot-worker.ts) to pick up.
import { enqueueApplyJob } from "../src/applybot/jobs.js";
import { closePool } from "../src/db/client.js";
import { loadDotenvIntoProcessEnv, warnOnOverriddenKeys } from "./applybot-env.js";

warnOnOverriddenKeys(loadDotenvIntoProcessEnv());

const [userId, applicationId] = process.argv.slice(2).filter((arg) => arg !== "--");
if (!userId || !applicationId) {
  console.error("Usage: tsx scripts/applybot-enqueue.ts <userId> <applicationId>");
  process.exit(2);
}

try {
  const outcome = await enqueueApplyJob(userId, applicationId);
  console.log(JSON.stringify(outcome));
  process.exitCode = outcome.kind === "not-found" ? 1 : 0;
} finally {
  await closePool();
}
