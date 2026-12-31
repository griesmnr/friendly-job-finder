// Puts one ApplyBot job on the queue from a command line, for debugging the
// worker without a browser:
//
//   pnpm --filter @friendly-job-finder/api applybot:enqueue <userId> <applicationId>
//
// IT IS NO LONGER A STOPGAP, AND SAYING SO WAS THE PROBLEM (ticket
// `a492791`). This header used to name the "Apply with ApplyBot" button as
// the entry point that WOULD one day exist, and this script as the way in
// meanwhile. That button has existed for a long time, so the sentence
// described a build state that had already ended -- the exact class of claim
// `fbf4c11` took the word "yet" out of a user-facing refusal for.
//
// THE RETIRED SENTENCE IS DELIBERATELY NOT REPRODUCED HERE, and here is
// where to read it: `git show a6a72b2b:apps/api/scripts/applybot-enqueue.ts`
// (this file as `a492791` found it -- the full text, in place), or the
// comment on the third test in test/applybot-enqueue-script.test.ts, which
// quotes it beside the two assertions that ban it. That test bans both
// halves outright and cannot tell a quotation from a claim, which is the
// right trade for a file whose
// self-description is the thing being pinned -- but it does mean the quote
// has to live somewhere, and "somewhere" has to be a place a reader can
// actually reach. An earlier draft of this paragraph said the sentence was
// "quoted in full in `a492791`'s record", which was a POINTER TO A
// QUOTATION THAT WAS NEVER WRITTEN: the review grepped the commit messages
// and the ticket for "real entry point" and "until then" and found neither.
// The two references above were checked by running them.
//
// What this script IS, permanently, is an operator debugging affordance: it
// reproduces plan behaviour against a real posting without starting a
// browser session, which is genuinely useful and is not what the button is
// for.
//
// WHAT IT CANNOT DO, AND WHY THAT IS NOT A LIMITATION TO ROUTE AROUND.
// The row this inserts is marked `origin = 'operator'`
// (src/applybot/jobs.ts's `ApplyJobOrigin`), so when the worker claims it,
// `buildSubmissionDependencies`'s `userPresence` answers `"absent"` and
// `permissionFor` refuses the fill phase. The job navigates, reads the form,
// records a plan of what it WOULD answer, and ends `succeeded` having typed
// nothing into anybody's application. `submit_attempted_at` stays NULL.
//
// That is the whole point of the ticket that wrote this paragraph. Between
// `ca53c77` (which opened the fill gate) and `a492791` (which added the
// column), a row from this script was indistinguishable from one a user
// pressed for: the worker claimed it, all four of `permissionFor`'s gates
// answered yes, and it filled and SUBMITTED a real application to a real
// employer on the named user's behalf with nobody having pressed anything.
// Before `ca53c77` the script was harmless only because the system was
// inert.
//
// **SO DO NOT "FIX" THE REFUSAL.** If you are here because a job you
// enqueued recorded `fillPermission.source: "user_not_present"` and you want
// it to fill: that is this script working. There is no flag, and a flag was
// considered and rejected -- an agent reading an error message adds the flag
// without ever weighing what it unlocks. The way to make ApplyBot fill and
// submit for a user is for that user to press "Apply with ApplyBot", which
// is the only thing in this codebase that asserts a press happened. If you
// need the fill phase in a test, build the row in a test: see
// test/applybot-submit-worker.test.ts, which enqueues with `"user"` because
// a test is entitled to say which kind of row it is exercising.
import { enqueueApplyJob } from "../src/applybot/jobs.js";
import { closePool } from "../src/db/client.js";
import { loadDotenvIntoProcessEnv, warnOnOverriddenKeys } from "./applybot-env.js";

warnOnOverriddenKeys(loadDotenvIntoProcessEnv());

const [userId, applicationId] = process.argv.slice(2).filter((arg) => arg !== "--");
if (!userId || !applicationId) {
  console.error("Usage: tsx scripts/applybot-enqueue.ts <userId> <applicationId>");
  console.error(
    "Enqueues an operator-originated job: ApplyBot will read the form and record a plan, and will not fill or submit it.",
  );
  process.exit(2);
}

try {
  // `"operator"` is not a parameter of this script and must not become one.
  // See the header.
  const outcome = await enqueueApplyJob(userId, applicationId, "operator");
  console.log(JSON.stringify(outcome));
  process.exitCode = outcome.kind === "not-found" ? 1 : 0;
} finally {
  await closePool();
}
