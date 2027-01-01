// --------------------------------------------------------------------------
// A REAL ApplyBot worker in a REAL separate process, for the crash-safety
// tests of ticket c71be74 (test/applybot-crash-retry.test.ts).
//
// Why a child process at all: the acceptance criteria are about SIGKILL,
// and SIGKILL is the one failure an in-process test cannot simulate. There
// is no exception to catch, no `finally`, no rejected promise -- the
// process simply stops between two statements. A mocked "throw" proves
// nothing about that, and this project has already rejected two tests that
// could not fail (86d8cc7, 7d905d5), so the kills here are real kills of a
// real process running the real src/applybot/worker.ts against a real
// Postgres and a real Chromium.
//
// Everything this script adds on top of createApplyBotWorker() is
// behaviour the test needs to OBSERVE and to AIM A KILL AT -- it does not
// reimplement any of the mechanism under test:
//
//   - `hangIn` makes the worker stop responding at a chosen step, so the
//     test can kill it at a known, named phase ("filling" = before the
//     boundary, "submit" = at it) instead of hoping the kill lands in the
//     right microsecond.
//   - `hangOnAttempt` makes only the FIRST attempt hang, so the retry that
//     follows a pre-submit kill can run to completion and be checked.
//   - each step pings the test's HTTP server as its first action, which is
//     how the test knows the process really got there. Pinging FIRST
//     matters: the worker commits the phase before calling the step, so if
//     anyone ever reorders that to act-then-record, the ping arrives while
//     the row still reads the old phase and the test fails.
//
// Usage: node --import tsx test/helpers/applybot-worker-child.ts '<json>'
// Postgres config comes from the inherited environment (the test process
// is already pointed at postgres-test); this script deliberately does NOT
// load .env, so it can never wander onto the real database.
// --------------------------------------------------------------------------
import type { Page } from "playwright";
import { DomainRateLimiter } from "../../src/applybot/ats/rate-limit.js";
import { claimStructuralAll } from "../../src/applybot/fields/structural.js";
import type { ClaimedApplyJob } from "../../src/applybot/jobs.js";
import {
  buildSubmissionDependencies,
  createApplyBotSubmissionFor,
} from "../../src/applybot/submission/index.js";
import { createSubmitStep } from "../../src/applybot/submission/submit.js";
import {
  type ApplyBotFillOutcome,
  type ApplyBotPlanOutcome,
  type ApplyBotSubmission,
  createApplyBotWorker,
} from "../../src/applybot/worker.js";
import { closePool } from "../../src/db/client.js";
import { TEST_CHROMIUM_SANDBOX } from "./chromium-sandbox-mode.js";

export interface WorkerChildConfig {
  /** Host:port pairs the SSRF filter may reach (the test's own HTTP server). */
  allowedAddresses: string[];
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  abandonedAfterMs: number;
  recoverySweepIntervalMs: number;
  concurrency?: number;
  /**
   * Omit for a worker with no submission step at all -- i.e. exactly what
   * production runs today, which cannot submit anything.
   */
  submission?: {
    /** `${origin}` of the test's HTTP server, for the step pings. */
    pingOrigin: string;
    /** Which step stops responding forever, so the test can SIGKILL it there. */
    hangIn: "filling" | "submit" | "none";
    /** Only this attempt hangs; later attempts run straight through. */
    hangOnAttempt: number;
  };
  /**
   * THE REAL SUBMISSION PIPELINE (ticket 98c9697, child #8), instead of the
   * named-step stub above.
   *
   * The stub exists so a kill can be aimed at a named step without a real
   * form; this exists because ticket 98c9697 has to show the boundary still
   * holds **with a real `submit` present** -- "since until now there has
   * been nothing past the boundary to retry". With this, the SIGKILL lands
   * on a process that has really clicked a real button and really sent a
   * real POST to a real server, and the assertion that no SECOND POST ever
   * arrives is made against the server's own record.
   *
   * It is the production wiring with exactly two test-only substitutions,
   * both of them the ones that ticket's acceptance criteria name: the
   * destination policy and `userPresence`. NEITHER IS LOAD-BEARING ANY
   * MORE, and both are kept so this helper does not depend on a shipped
   * value it is not testing. The policy substitution mattered when
   * `AUTOMATE_ALLOWLIST` was empty (`fbf4c11` retired that table), and the
   * presence substitution mattered when `buildSubmissionDependencies`
   * shipped the constant `"absent"` -- since `ca53c77` (2026-12-31) it
   * ships `"present"`, so this override now supplies exactly what
   * production would.
   */
  realSubmission?: {
    /**
     * How long `submit` waits for the employer's answer. The crash tests
     * want this LONGER than the kill they are about to send, so the
     * process is genuinely sitting past the boundary rather than having
     * already timed out into a verdict.
     */
    observationTimeoutMs: number;
  };
}

async function ping(origin: string, path: string): Promise<void> {
  try {
    await fetch(`${origin}${path}`);
  } catch {
    // The test may have torn the server down already; never the reason a
    // step fails.
  }
}

function never(): Promise<never> {
  return new Promise<never>(() => {});
}

/**
 * `P` IS `null` HERE. The worker is generic in whatever `plan` produced and
 * never reads it (src/applybot/worker.ts), so a test that only needs to be
 * killed at a named step has nothing to prepare -- which is itself worth
 * stating, because it is the property that lets this helper drive the real
 * worker without carrying a real inventory, a real plan or a real page.
 *
 * `plan` DELIBERATELY DOES NOT PING. The crash tests assert the exact step
 * sequence (`["filling/1", "filling/2", "submit/2"]`), and the phases they
 * read are the two the boundary is built around. `plan` runs in phase
 * `navigating` and crossing into it is not a transition this suite aims a
 * kill at.
 */
function buildSubmission(config: WorkerChildConfig): ApplyBotSubmission<null> | undefined {
  const spec = config.submission;
  if (spec === undefined) {
    return undefined;
  }
  const step = async (name: "filling" | "submit", job: ClaimedApplyJob): Promise<void> => {
    await ping(spec.pingOrigin, `/step/${name}/${job.id}/${job.attempt}`);
    if (spec.hangIn === name && job.attempt === spec.hangOnAttempt) {
      await never();
    }
  };
  return {
    async plan(): Promise<ApplyBotPlanOutcome<null>> {
      return { kind: "fill", prepared: null };
    },
    async fill(_page: Page, job: ClaimedApplyJob): Promise<ApplyBotFillOutcome> {
      await step("filling", job);
      return { kind: "filled" };
    },
    submit: (_page: Page, job: ClaimedApplyJob) => step("submit", job),
  };
}

/**
 * The production capability, with the two substitutions documented on
 * `realSubmission` above. `P` is the real `PreparedApplication` here, not
 * `null` -- this child drives the actual plan/fill/submit against the
 * actual page.
 */
function buildRealSubmission(config: WorkerChildConfig) {
  const spec = config.realSubmission;
  if (spec === undefined) return undefined;
  const base = buildSubmissionDependencies({
    fieldMapper: {
      // Layer 3 and layer 4 must independently name the same key before
      // anything fills (design §3.1), so a child that is meant to actually
      // TYPE needs a second reading that agrees. The real one is an
      // Anthropic call; this is test/applybot-plan-and-fill.test.ts's own
      // `agreeingMapper`.
      async map({ inventory }) {
        return {
          status: "mapped",
          mappings: claimStructuralAll(inventory.controls).map((claim) => ({
            controlId: claim.controlId,
            action: "fill" as const,
            preferenceKey: claim.preferenceKey,
            polarity: claim.polarity,
          })),
        };
      },
    },
  });
  const deps = {
    ...base,
    async chooseResume() {
      return { kind: "none" as const };
    },
    async loadResumeFile() {
      return null;
    },
    async userPresence() {
      return "present" as const;
    },
  };
  return createApplyBotSubmissionFor({
    deps,
    submit: createSubmitStep({ deps, observationTimeoutMs: spec.observationTimeoutMs }),
    destinationPolicy: () => ({ policy: "automate", reason: "test-only override" }),
    async loadSubmissionMode() {
      return "submit_on_behalf";
    },
  });
}

const config = JSON.parse(process.argv[2]) as WorkerChildConfig;
const childSubmission = buildSubmission(config);
const realSubmissionFor = buildRealSubmission(config);

const worker = createApplyBotWorker({
  concurrency: config.concurrency ?? 1,
  pollIntervalMs: config.pollIntervalMs,
  heartbeatIntervalMs: config.heartbeatIntervalMs,
  abandonedAfterMs: config.abandonedAfterMs,
  recoverySweepIntervalMs: config.recoverySweepIntervalMs,
  navigationTimeoutMs: 20_000,
  // Same reason as every other applybot test: the suite runs as root and
  // Chromium cannot sandbox as root (ticket 88c8cc0). The DEFAULT is still
  // "required" and is covered by test/applybot-sandbox.test.ts; nothing
  // here changes it.
  chromiumSandbox: TEST_CHROMIUM_SANDBOX,
  egress: { unsafeAllowedAddresses: config.allowedAddresses },
  // These crash-retry tests re-enqueue more than one job against the same
  // test HTTP server's host on purpose (a retry, "the user's OTHER job"),
  // which is exactly the shape design §7.3's rate limiter exists to space
  // out in production. It is not what this file is testing, so it is off
  // here rather than making a crash test wait out the real default too.
  rateLimiter: new DomainRateLimiter({ minIntervalMs: 0 }),
  // A `realSubmission` child HOLDS its filled page (ticket 35b79cd) and the
  // worker refuses to hold one nothing can show. The presser below is this
  // child's viewer, so the answer is true exactly when there is one -- and
  // false for a stub child, which never holds anyway.
  heldSessionsViewable: () => realSubmissionFor !== undefined,
  // `undefined` when the config names no submission -- a worker that only
  // navigates and records, which is exactly what production ran before
  // ticket af70329 and what several of these tests still want.
  submissionFor:
    realSubmissionFor ?? (childSubmission === undefined ? undefined : async () => childSubmission),
  logger: {
    info: (obj, msg) => console.log(JSON.stringify({ level: "info", msg, ...obj })),
    error: (obj, msg) => console.error(JSON.stringify({ level: "error", msg, ...obj })),
  },
});

worker.start();
console.log(JSON.stringify({ level: "info", msg: "child worker started", pid: process.pid }));

// --------------------------------------------------------------------------
// THE TEST STANDING IN FOR NICOLE'S PRESS (ticket 35b79cd).
//
// Since step 3, production's `fill` ends by HOLDING the filled page open for
// a human to press Submit (src/applybot/submission/fill.ts) -- so a child
// running the REAL capability now reaches a hold and stops there. The crash
// tests in test/applybot-crash-retry.test.ts need it to reach the submit
// boundary with a real POST on the wire, and the only thing that takes it
// there is a press.
//
// **THIS IS THE TEST PRESSING, NOT APPLYBOT.** It is the one place in the
// repo where anything other than a user's own HTTP request calls
// `submitOnUserRequest`, and it lives in a `test/helpers/` file that
// production never loads -- deliberately, rather than putting a
// press-it-yourself option anywhere a real worker could read. Nothing
// production ships presses anything.
//
// ONLY FOR A `realSubmission` CHILD. The stub children return
// `{ kind: "filled" }` and exercise the worker's own submit branch directly,
// so they neither hold nor need this.
if (realSubmissionFor !== undefined) {
  const pressing = new Set<string>();
  const presser = setInterval(() => {
    for (const session of worker.heldSessions.list()) {
      if (pressing.has(session.jobId)) continue;
      pressing.add(session.jobId);
      void session.read.submitOnUserRequest().then(
        (outcome) =>
          console.log(
            JSON.stringify({
              level: "info",
              msg: "test pressed submit",
              jobId: session.jobId,
              outcome: outcome.kind,
            }),
          ),
        (err) =>
          console.error(
            JSON.stringify({
              level: "error",
              msg: "test could not press submit",
              jobId: session.jobId,
              error: err instanceof Error ? err.message : String(err),
            }),
          ),
      );
    }
  }, 25);
  // Never the reason this process stays alive -- the same posture as the
  // worker's own upkeep timer and the held-session TTL.
  presser.unref?.();
}

// SIGTERM is the graceful path (used to clean up workers a test did not
// kill). SIGKILL, which is what the crash tests send, arrives here not at
// all -- that is the point.
process.on("SIGTERM", () => {
  void (async () => {
    await worker.stop();
    await closePool();
    process.exit(0);
  })();
});
