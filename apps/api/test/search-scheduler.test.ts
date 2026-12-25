import type Anthropic from "@anthropic-ai/sdk";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createUser,
  linkPendingResumeToUser,
  linkResumeToUser,
  setSelectedResumesForScoring,
  upsertSearchPreferences,
} from "../src/db/queries.js";
import * as queries from "../src/db/queries.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import { DEFAULT_SCORING_CONCURRENCY } from "../src/matching/scoreBatch.js";
import { createSearchScheduler } from "../src/search/scheduler.js";
import type {
  JobSource,
  NormalizedJob,
  SearchCriteria,
  SourceSearchResult,
} from "../src/sources/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// createSearchScheduler (ticket 395fabc) against a REAL, disposable test
// Postgres -- same requirements as test/search-run.test.ts's header, since
// trigger() calls the real runJobSearch underneath. Mirrors
// test/onboarding-resume.test.ts's ResumeAnalysisScheduler race tests as
// closely as possible: same "all before any await" technique for the
// synchronous-claim guarantee, and the equivalent per-key (per-user here,
// per-resume there) isolation check.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  await pool.query("SELECT 1 FROM search_runs LIMIT 0");
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "search_preferences",
    "search_runs",
    "resumes",
    "application_resume_scores",
  ]);
});

afterAll(async () => {
  await closePool();
});

type Responder = (criteria: SearchCriteria) => SourceSearchResult | Promise<SourceSearchResult>;

/** A fake JobSource: records every call, answers with `respond`. Same
 * shape as test/search-run.test.ts's FakeSource. */
class FakeSource implements JobSource {
  readonly calls: SearchCriteria[] = [];
  constructor(
    readonly dataSource: NormalizedJob["dataSource"],
    private readonly respond: Responder,
  ) {}
  async search(criteria: SearchCriteria): Promise<SourceSearchResult> {
    this.calls.push(criteria);
    return this.respond(criteria);
  }
}

function result(jobs: NormalizedJob[] = []): SourceSearchResult {
  return { jobs, skipped: [], skipRate: 0 };
}

let postingCounter = 0;
function posting(dataSource: NormalizedJob["dataSource"]): NormalizedJob {
  postingCounter += 1;
  return {
    externalId: `ext-${postingCounter}`,
    dataSource,
    title: "Software Engineer",
    description: "",
    company: "Acme",
    jobUrl: `https://jobs.example.com/${dataSource}/${postingCounter}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

async function userWithPreferences(email: string) {
  const user = await createUser(email);
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Software Engineer"],
    nearLocations: [],
    remoteOk: false,
    expandNearbyCities: false,
    dataSources: ["greenhouse"],
    minAnnualSalaryUsd: null,
  });
  return user;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A single pino NDJSON line, parsed -- just the fields these tests check. */
interface LogLine {
  level: number;
  msg: string;
  userId?: string;
  runId?: string;
}

function parseLogLines(raw: string[]): LogLine[] {
  return raw.filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as LogLine);
}

describe("createSearchScheduler", () => {
  it("trigger() starts a run in the background, returns true immediately, and isRunning() flips back to false once it settles", async () => {
    const user = await userWithPreferences("single@example.com");
    // Gated, not a plain staticSource: against a real (fast, local)
    // Postgres, an unfettered fake can finish the whole run before this
    // test's own next `await` even gets scheduled, which would make "it
    // returned before the run finished" an unverifiable race rather than
    // a guaranteed property. The gate makes "not finished yet" exact.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const greenhouse = new FakeSource("greenhouse", async () => {
      await gate;
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    const started = scheduler.trigger(user.id);

    expect(started).toBe(true);
    expect(scheduler.isRunning(user.id)).toBe(true);
    // Nothing committed yet: the run is blocked inside the fake adapter,
    // which has not returned any postings.
    expect((await pool.query("SELECT 1 FROM applications")).rows).toEqual([]);

    release();
    await instance.close(); // drains inFlight, same as ResumeAnalysisScheduler's onClose hook.

    expect(scheduler.isRunning(user.id)).toBe(false);
    expect(greenhouse.calls).toHaveLength(1);
    const apps = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id]);
    expect(apps.rows).toHaveLength(1);
  });

  it("never calls runJobSearch twice for CONCURRENT trigger() calls for the SAME user, and reports it running until it settles", async () => {
    const user = await userWithPreferences("concurrent@example.com");
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    // All before any await: the interleaving that defeated the old
    // read-then-act DB check in ResumeAnalysisScheduler's own history
    // (test/onboarding-resume.test.ts's identical race test).
    const results: boolean[] = [];
    for (let i = 0; i < 12; i += 1) results.push(scheduler.trigger(user.id));
    expect(scheduler.isRunning(user.id)).toBe(true);

    await instance.close();

    expect(results[0]).toBe(true);
    expect(results.slice(1).every((started) => started === false)).toBe(true);
    expect(greenhouse.calls).toHaveLength(1);
    expect(scheduler.isRunning(user.id)).toBe(false);
    const apps = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id]);
    expect(apps.rows).toHaveLength(1);
  });

  it("a SECOND trigger() for the same user, issued as a genuinely concurrent async call, is rejected while the first is still running", async () => {
    const user = await userWithPreferences("async-concurrent@example.com");
    let releaseFirst: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const greenhouse = new FakeSource("greenhouse", async () => {
      await blocked;
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    const first = scheduler.trigger(user.id);
    // Issued while the first run is still awaiting `blocked` inside the
    // fake adapter -- a real concurrent call, not just two synchronous
    // ones in the same tick.
    const second = scheduler.trigger(user.id);

    expect(first).toBe(true);
    expect(second).toBe(false);

    releaseFirst?.();
    await instance.close();
    expect(greenhouse.calls).toHaveLength(1);
  });

  it("does NOT block a DIFFERENT user's trigger() while one user's search is running on the SAME scheduler instance -- per-user, not global, tracking", async () => {
    const userA = await userWithPreferences("alice@example.com");
    const userB = await userWithPreferences("bob@example.com");
    let releaseA: (() => void) | undefined;
    const blockedA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let sourceCalls = 0;
    // ONE shared FakeSource, used by BOTH users through ONE shared
    // scheduler instance -- this is the part that actually exercises
    // "per-user, not global". Two separate scheduler instances (the old
    // version of this test) each get their own tracking state no matter
    // how it's implemented, so a global "anything running" flag INSIDE
    // one instance would never collide with the other instance's own
    // global flag, and the old test would pass even against that bug (as
    // the opus review for ticket 395fabc found). Here, if trigger() used
    // a single global flag instead of a Map keyed by userId, A's trigger
    // below would already have set it, and B's trigger() on this SAME
    // instance would wrongly come back false.
    const greenhouse = new FakeSource("greenhouse", async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        // The first call into the adapter is A's: block it so A's run is
        // still genuinely in flight when B triggers.
        await blockedA;
      }
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    expect(scheduler.trigger(userA.id)).toBe(true);
    expect(scheduler.isRunning(userA.id)).toBe(true);

    // Confirm A's run has actually reached (and is blocked inside) the
    // shared adapter before triggering B. Each run issues DB queries
    // through a shared connection pool before it ever reaches the job
    // source, so without this wait, B's trigger below could race ahead
    // and reach the adapter FIRST under load -- making B, not A, the
    // "first call" that blocks on `blockedA`, which breaks every
    // assumption below about which user is still running after B settles.
    await waitUntil(() => sourceCalls === 1);

    // B's trigger, on the SAME scheduler instance, while A's run is still
    // blocked inside the shared adapter.
    expect(scheduler.trigger(userB.id)).toBe(true);
    expect(scheduler.isRunning(userB.id)).toBe(true);

    // B's call into the adapter is the SECOND call, so it resolves
    // immediately and B's run completes on its own, concurrently with A
    // still blocked -- genuinely concurrent on one instance, not just two
    // isolated instances that never interacted.
    await waitUntil(() => !scheduler.isRunning(userB.id));
    expect(greenhouse.calls).toHaveLength(2);

    // A's run is STILL in flight, unaffected by B's trigger and completion.
    expect(scheduler.isRunning(userA.id)).toBe(true);

    releaseA?.();
    await instance.close();
    expect(scheduler.isRunning(userA.id)).toBe(false);

    const appsA = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [userA.id]);
    expect(appsA.rows).toHaveLength(1);
    const appsB = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [userB.id]);
    expect(appsB.rows).toHaveLength(1);
  });

  it("does not report a user who was never triggered as running", async () => {
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, { sources: {}, anthropicClient: null });
    expect(scheduler.isRunning("00000000-0000-0000-0000-000000000000")).toBe(false);
    await instance.close();
  });

  it("a user deleted mid-run (SearchRunUserGoneError) is logged at info (never warn), never crashes the process, and frees the slot so a LATER trigger() for the SAME user id succeeds again", async () => {
    const user = await userWithPreferences("deleted-mid-run@example.com");
    const lines: string[] = [];
    // A REAL logger that records every line, not `logger: false`: with
    // logging silenced, "logged at info" and "logged at warn" (the
    // generic catch-all branch) are indistinguishable, which is exactly
    // what let the opus review for ticket 395fabc delete the
    // SearchRunUserGoneError-specific branch in scheduler.ts entirely
    // without failing any of these tests.
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    let sourceCalls = 0;
    const greenhouse = new FakeSource("greenhouse", async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        // Deleted while the FIRST run is fetching, as scripts/reset-user.ts
        // would (same technique as test/search-run.test.ts's equivalent
        // case).
        await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      }
      return result([posting("greenhouse")]);
    });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    // If the scheduler ever let SearchRunUserGoneError propagate out of
    // run() unhandled, the FIRST run's promise would reject, and
    // isRunning would never settle back to false (or app.close() later
    // would reject) -- so this wait is itself part of "never crashes the
    // process", not just a setup step.
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    const goneLines = entries.filter((e) => e.msg === "search run stopped: user no longer exists");
    expect(goneLines).toHaveLength(1);
    // pino level 30 is "info"; 40 is "warn". The generic catch-all branch
    // ("search run failed") logs at warn -- distinguishing the two is the
    // entire point of this assertion.
    expect(goneLines[0]?.level).toBe(30);
    expect(entries.some((e) => e.msg === "search run failed")).toBe(false);

    // The slot is free again: a LATER trigger() for the SAME user id is
    // not stuck "running" forever. (This second run will itself also
    // fail, since the user still doesn't exist -- that's not what this
    // asserts; only that trigger() accepts a new claim for this key.)
    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("ticket 01b6a85: a user deleted BEFORE any source attempts an insert is ALSO logged at info (never warn), never crashes the process, and frees the slot the same way the after-first-insert case does", async () => {
    const user = await userWithPreferences("deleted-before-any-insert@example.com");
    const lines: string[] = [];
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    let sourceCalls = 0;
    const greenhouse = new FakeSource("greenhouse", async () => {
      sourceCalls += 1;
      if (sourceCalls === 1) {
        // Deleted before this source's fetch even returns, so there is no
        // posting for runOneSource to match or insert at all -- unlike the
        // existing "mid-run" test above, where a real posting is returned
        // and the FIRST INSERT ATTEMPT is what discovers the user is gone
        // (23503). Here nothing is ever inserted: the user being gone is
        // only discovered at runJobSearch's final close (see run.ts),
        // which is the path this ticket fixes.
        await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
      }
      // Returning no postings here keeps this FIRST run on the one new
      // code path this ticket added (discovered at the final close, with
      // userExists confirming the user is really gone), rather than
      // quietly re-exercising the already-existing after-first-insert
      // (23503) path instead -- which is what returning a real posting
      // here used to do, for no reason this test needed. That path
      // already has its own dedicated coverage above.
      //
      // What this source returns on a later call (see the second
      // trigger() below) makes no difference: by then the user is
      // already deleted, so that run fails immediately at
      // createSearchRun's own INSERT (FK violation) and this source is
      // never called a second time.
      return result([]);
    });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    // Same "never crashes the process" guarantee as the mid-run test: if
    // the scheduler let this error propagate out of run() unhandled,
    // isRunning would never settle back to false.
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    const goneLines = entries.filter((e) => e.msg === "search run stopped: user no longer exists");
    expect(goneLines).toHaveLength(1);
    // pino level 30 is "info"; 40 is "warn". Before ticket 01b6a85, this
    // scenario fell through to the generic catch-all branch ("search run
    // failed"), logged at warn (40) -- fixing that inconsistency is the
    // entire point of this assertion.
    expect(goneLines[0]?.level).toBe(30);
    expect(entries.some((e) => e.msg === "search run failed")).toBe(false);

    // The slot is free again: a LATER trigger() for the same user id is
    // accepted, which is all this second call is here to prove -- that
    // the per-user slot was correctly freed after the first run's
    // failure, so it doesn't stay stuck rejecting later triggers for this
    // user. It does NOT re-exercise the new "deleted before any insert"
    // path ticket 01b6a85 fixed: by now the user row is already gone, so
    // this run fails immediately at createSearchRun's own INSERT (FK
    // violation) instead, before the source above is ever reached again.
    // That path (triggering for an ALREADY-deleted user, as opposed to one
    // deleted mid-run) used to fall through to the old generic warn level
    // -- ticket 2a1b1d2's gap, fixed by that ticket and covered by its own
    // dedicated test below, not re-asserted here beyond "the slot is
    // free".
    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("ticket 2a1b1d2: triggering a search for a user ALREADY deleted before the call (not mid-run) is also logged at info (never warn), never crashes the process, and frees the slot", async () => {
    const user = await userWithPreferences("already-deleted@example.com");
    const lines: string[] = [];
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    // Deleted BEFORE trigger() is ever called -- unlike the two tests
    // above, which delete the user WHILE the fake source's own search() is
    // running (i.e. after createSearchRun already succeeded and opened a
    // row). Here there is no search_runs row at all: the very first
    // database call runJobSearch makes, createSearchRun's own INSERT,
    // already violates the FK constraint on search_runs.user_id, before
    // this source is ever reached.
    await pool.query("DELETE FROM users WHERE id = $1", [user.id]);
    const greenhouse = new FakeSource("greenhouse", () => {
      throw new Error("must never be called: the run should fail before any source is reached");
    });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    // Same "never crashes the process" guarantee as the other two variants:
    // if the scheduler let this error propagate out of run() unhandled,
    // isRunning would never settle back to false.
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    const goneLines = entries.filter((e) => e.msg === "search run stopped: user no longer exists");
    expect(goneLines).toHaveLength(1);
    // pino level 30 is "info"; 40 is "warn". Before ticket 2a1b1d2, this
    // scenario -- triggering for a user already gone, as opposed to one
    // deleted mid-run -- failed at createSearchRun's own INSERT and fell
    // through to the generic catch-all branch ("search run failed"),
    // logged at warn (40). Fixing that inconsistency is the entire point
    // of this assertion.
    expect(goneLines[0]?.level).toBe(30);
    expect(entries.some((e) => e.msg === "search run failed")).toBe(false);

    // The slot is free again: a LATER trigger() for the same user id is
    // accepted, not stuck "running" forever.
    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    await expect(instance.close()).resolves.toBeUndefined();
  });

  it("opus review follow-up (ticket 01b6a85): a run closed by something other than the user being deleted, while the user still exists, is logged at the old warn level ('search run failed'), not info -- not misclassified as the user being gone", async () => {
    const user = await userWithPreferences("closed-out-of-band@example.com");
    const lines: string[] = [];
    const instance = Fastify({
      logger: { level: "info", stream: { write: (msg: string) => lines.push(msg) } },
    });
    const greenhouse = new FakeSource("greenhouse", async () => {
      // Simulates an out-of-band close (an operator's manual UPDATE, or a
      // future stale-run sweeper -- see run.ts's own comment at this
      // close site) racing this run's own completion, while the user row
      // is left completely untouched. This is the exact symptom a user
      // deletion also leaves (finishSearchRun's own final close finding no
      // open row), which is why run.ts now verifies with userExists
      // instead of inferring -- this test is the regression coverage for
      // that verification actually mattering end to end, through the
      // scheduler's logging.
      await pool.query("UPDATE search_runs SET completed_at = now() WHERE user_id = $1", [user.id]);
      return result([]);
    });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));

    const entries = parseLogLines(lines);
    // NOT the "user is gone" info-level branch: the user was never deleted.
    expect(entries.some((e) => e.msg === "search run stopped: user no longer exists")).toBe(false);
    const failedLines = entries.filter((e) => e.msg === "search run failed");
    expect(failedLines).toHaveLength(1);
    // pino level 40 is "warn" -- the old, generic, unclassified-failure
    // level, which is exactly what this condition should still get: it is
    // not the expected/informational "user is gone" case.
    expect(failedLines[0]?.level).toBe(40);

    await expect(instance.close()).resolves.toBeUndefined();
  });
});

// --------------------------------------------------------------------------
// Production scoring wiring (ticket ef3d963, epic 9e55f38's scope-gap
// comment): createSearchScheduler's buildScoreJob is what fetches a
// signed-in user's resume bytes at search-run time and wires the real
// scorer (dc340aa's createScoreJob) through ef3d963's bounded-concurrency
// batch runner (createBoundedScoreJob) -- the two landing TOGETHER is the
// whole point of this ticket, see scheduler.ts's own doc comment on
// buildScoreJob. No live Anthropic call is made anywhere in this file:
// test/setup/no-live-anthropic.ts makes that impossible even by accident,
// and every client here is a hand-written AnthropicMessagesClient fake,
// same pattern as test/scoring.test.ts.
// --------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

const GOOD_SCORE_REPLY = {
  components: {
    skillsMatch: 70,
    experienceDepth: 70,
    domainFit: 70,
    keywordCoverage: 70,
  },
  rationale: "Solid overlap.",
  levelFit: "well_matched",
  levelFitNote: "",
  strengths: ["Node.js"],
  gaps: [],
};

function scoringReply(payload: unknown = GOOD_SCORE_REPLY): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text: JSON.stringify(payload), citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  } as unknown as BetaMessage;
}

/** A fake AnthropicMessagesClient that tracks concurrent in-flight calls
 * and resolves after `delayMs` (controllable timing, same requirement
 * test/scoreBatch.test.ts's acceptance-criterion test has). */
function fakeAnthropicClient(delayMs = 5) {
  let active = 0;
  let maxActive = 0;
  const calls: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          active -= 1;
          return scoringReply();
        },
      },
    },
  };
  return {
    client,
    calls,
    maxActive: () => maxActive,
  };
}

/** A fake AnthropicMessagesClient whose calls all stay in flight until
 * `open()` is called -- the controllable hold the cross-run concurrency
 * test needs, so that "how many calls are in flight RIGHT NOW" can be
 * observed while both overlapping runs are still scoring. Every call
 * counts as active from the moment it reaches the client until its promise
 * resolves, same accounting as fakeAnthropicClient above. */
function gatedAnthropicClient() {
  let active = 0;
  let maxActive = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await gate;
          active -= 1;
          return scoringReply();
        },
      },
    },
  };
  return {
    client,
    calls,
    active: () => active,
    maxActive: () => maxActive,
    open: () => release(),
  };
}

async function userWithLinkedResume(
  email: string,
  fileBytes: Buffer = Buffer.from("%PDF-1.7\nfake resume for ef3d963\n%%EOF"),
) {
  const user = await createUser(email);
  const hash = `ef3d963-resume-${email}`;
  await createAnonymousResumeUpload({
    correlationTokenHash: hash,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes,
  });
  await linkResumeToUser(hash, user.id);
  return user;
}

function manyPostings(dataSource: NormalizedJob["dataSource"], count: number): NormalizedJob[] {
  return Array.from({ length: count }, () => posting(dataSource));
}

/** How many of this user's applications have AT LEAST ONE stored score
 * (ticket 2b94cb8: scores live in application_resume_scores, one row per
 * (application, resume) pair). DISTINCT, so this stays "how many
 * applications got scored" under the fan-out (epic 2876bb5 child D), where
 * one application can carry up to 3 rows; the fan-out's own tests count
 * ROWS instead, through scoreRowCountFor below. */
async function scoredCountFor(userId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    `SELECT count(DISTINCT ars.application_id)
     FROM application_resume_scores ars
     JOIN applications a ON a.id = ars.application_id
     WHERE a.user_id = $1`,
    [userId],
  );
  return Number(rows.rows[0].count);
}

/** Polls scoredCountFor (a DB read, so plain waitUntil's sync predicate
 * can't express it) until `expected` applications are scored or the
 * timeout elapses. */
async function waitForScoredCount(
  userId: string,
  expected: number,
  timeoutMs = 10_000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if ((await scoredCountFor(userId)) === expected) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `waitForScoredCount: ${expected} scored rows not reached within ${timeoutMs}ms`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("createSearchScheduler: production scoring wiring (ticket ef3d963)", () => {
  it("wires the real scorer through the bounded-concurrency cap: with more new applications than the cap, concurrent calls to the Anthropic client never exceed DEFAULT_SCORING_CONCURRENCY, and every one is eventually scored", async () => {
    const user = await userWithLinkedResume("wired-scoring@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      minAnnualSalaryUsd: null,
    });
    const postingCount = DEFAULT_SCORING_CONCURRENCY + 3;
    const greenhouse = new FakeSource("greenhouse", () =>
      result(manyPostings("greenhouse", postingCount)),
    );
    const fake = fakeAnthropicClient(15);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id), 10_000);
    // The search run itself completing does NOT mean every application's
    // scoring call has resolved and been persisted yet -- dispatchScoring
    // (src/search/run.ts) is fire-and-forget, deliberately never awaited by
    // runJobSearch, so scoring keeps draining through the bounded-
    // concurrency queue after isRunning() has already flipped back to
    // false. Wait for the Anthropic fake itself to have seen every call
    // before asserting on it.
    await waitUntil(() => fake.calls.length === postingCount, 10_000);
    await waitForScoredCount(user.id, postingCount);
    await instance.close();

    expect(fake.calls).toHaveLength(postingCount);
    expect(fake.maxActive()).toBeLessThanOrEqual(DEFAULT_SCORING_CONCURRENCY);
    expect(fake.maxActive()).toBeGreaterThan(0);
    expect(await scoredCountFor(user.id)).toBe(postingCount);
  }, 15_000);

  it("fetches and sends THIS user's own resume bytes to the scorer", async () => {
    const resumeBytes = Buffer.from("%PDF-1.7\nthis users very own resume\n%%EOF");
    const user = await userWithLinkedResume("resume-bytes-wired@example.com", resumeBytes);
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      minAnnualSalaryUsd: null,
    });
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const fake = fakeAnthropicClient(1);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));
    // Same fire-and-forget race as the previous test -- wait for the
    // Anthropic fake to have actually seen the call before reading it.
    await waitUntil(() => fake.calls.length === 1);
    await instance.close();

    expect(fake.calls).toHaveLength(1);
    const content = fake.calls[0]?.messages[0]?.content;
    const documentBlock = Array.isArray(content)
      ? content.find((block) => (block as { type?: string }).type === "document")
      : undefined;
    const source = (documentBlock as { source?: { data?: string } } | undefined)?.source;
    expect(source?.data).toBe(resumeBytes.toString("base64"));
  });

  it("makes no Anthropic call at all (and writes no score row) when the user has no linked resume, even with a real client configured", async () => {
    const user = await createUser("no-resume-wired@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      minAnnualSalaryUsd: null,
    });
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const fake = fakeAnthropicClient();
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));
    await instance.close();

    expect(fake.calls).toHaveLength(0);
    expect(await scoredCountFor(user.id)).toBe(0);
  });

  it("makes no Anthropic call when anthropicClient is null, even for a user with a checked resume -- the existing default every other test in this file relies on", async () => {
    const user = await userWithLinkedResume("null-client-wired@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      minAnnualSalaryUsd: null,
    });
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));
    await instance.close();

    expect(await scoredCountFor(user.id)).toBe(0);
  });

  it("a resume-bytes fetch that THROWS (a DB error, not merely 'no resume found') still lets the search run complete normally, with scoring disabled for that run only", async () => {
    const user = await userWithLinkedResume("resume-fetch-throws@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      minAnnualSalaryUsd: null,
    });
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const fake = fakeAnthropicClient();
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    // Forces buildScoringTargets' own try/catch (scheduler.ts) down its
    // error path specifically -- distinct from
    // "findSelectedResumeFilesForUser resolved with an empty list" (already
    // covered above): this user DOES have a checked resume, the fetch
    // itself fails (a dropped connection, in production), which must
    // degrade to no scoring at all for this run, not fail or delay this
    // search run's own postings.
    const spy = vi
      .spyOn(queries, "findSelectedResumeFilesForUser")
      .mockRejectedValueOnce(new Error("simulated DB failure fetching resume bytes"));

    try {
      expect(scheduler.trigger(user.id)).toBe(true);
      await waitUntil(() => !scheduler.isRunning(user.id));
    } finally {
      spy.mockRestore();
    }
    await instance.close();

    // The search itself completed normally: a real run row, closed with no
    // error, and the posting it found is a real application -- the resume-
    // fetch failure never reached runJobSearch at all.
    const runRow = await pool.query<{ completed_at: Date | null; error: string | null }>(
      "SELECT completed_at, error FROM search_runs WHERE user_id = $1",
      [user.id],
    );
    expect(runRow.rows).toHaveLength(1);
    expect(runRow.rows[0].completed_at).not.toBeNull();
    expect(runRow.rows[0].error).toBeNull();
    const apps = await pool.query("SELECT id FROM applications WHERE user_id = $1", [user.id]);
    expect(apps.rows).toHaveLength(1);

    // Scoring itself never ran: disabledScoreJob took over for this run.
    expect(fake.calls).toHaveLength(0);
    expect(await scoredCountFor(user.id)).toBe(0);
  });

  it("ticket 0fd3d42: two OVERLAPPING search runs (different users) through the real scheduler share ONE scoring pool -- combined in-flight Anthropic calls never exceed DEFAULT_SCORING_CONCURRENCY", async () => {
    // Regression guard for ef3d963's shared-limiter fix at the SCHEDULER
    // level. scoreBatch.test.ts already proves the limiter caps a single
    // pool; this proves createSearchScheduler actually hands the SAME pool
    // to every run. If createSearchScheduler built a fresh limiter inside
    // run() instead, each user's run would get its own cap and the combined
    // in-flight count here would reach 2 * DEFAULT_SCORING_CONCURRENCY.
    const userA = await userWithLinkedResume(
      "overlap-a@example.com",
      Buffer.from("%PDF-1.7\nresume A\n%%EOF"),
    );
    const userB = await userWithLinkedResume(
      "overlap-b@example.com",
      Buffer.from("%PDF-1.7\nresume B\n%%EOF"),
    );
    for (const user of [userA, userB]) {
      await upsertSearchPreferences({
        userId: user.id,
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: ["greenhouse"],
        minAnnualSalaryUsd: null,
      });
    }
    // Each run finds exactly the cap's worth of NEW postings, so each run
    // alone would saturate a per-run pool, and the two together demand 2x
    // the cap at the same time.
    const greenhouse = new FakeSource("greenhouse", () =>
      result(manyPostings("greenhouse", DEFAULT_SCORING_CONCURRENCY)),
    );
    const fake = gatedAnthropicClient();
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    // Both triggers are issued back to back, before either run's scoring
    // has started, so the two runs overlap on the scheduler's shared pool.
    expect(scheduler.trigger(userA.id)).toBe(true);
    expect(scheduler.trigger(userB.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(userA.id) && !scheduler.isRunning(userB.id), 10_000);
    // Scoring is fire-and-forget, so wait until the pool has actually
    // saturated (the gate holds every call open), then give any call that
    // WOULD exceed the cap a moment to reach the fake before we look.
    await waitUntil(() => fake.calls.length >= DEFAULT_SCORING_CONCURRENCY, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const inFlightWhileSaturated = fake.active();
    const maxInFlight = fake.maxActive();

    // Release every held call and let both runs drain to completion.
    fake.open();
    const totalPostings = DEFAULT_SCORING_CONCURRENCY * 2;
    await waitForScoredCount(userA.id, DEFAULT_SCORING_CONCURRENCY);
    await waitForScoredCount(userB.id, DEFAULT_SCORING_CONCURRENCY);
    await instance.close();

    expect(inFlightWhileSaturated).toBeLessThanOrEqual(DEFAULT_SCORING_CONCURRENCY);
    expect(maxInFlight).toBeLessThanOrEqual(DEFAULT_SCORING_CONCURRENCY);
    // The cap was actually reached, not trivially satisfied by nothing running.
    expect(maxInFlight).toBe(DEFAULT_SCORING_CONCURRENCY);
    expect(fake.calls).toHaveLength(totalPostings);
  }, 20_000);
});

// --------------------------------------------------------------------------
// THE FAN-OUT, THROUGH THE REAL SCHEDULER (epic 2876bb5 child D, ticket
// de908d2). test/search-run.test.ts covers "given a list of pairs,
// runJobSearch scores every one"; these tests cover the half that was
// actually wrong on main -- WHICH resumes end up in that list.
// buildScoringTargets reads the user's CHECKED resumes
// (findSelectedResumeFilesForUser), where it used to bind whichever resume
// was uploaded most recently regardless of selection, while the dashboard
// only ever displays scores for checked resumes (epic decision 3): a score
// that was computed, paid for, and never shown.
// --------------------------------------------------------------------------

/** Uploads `count` resumes for a new user and returns their ids, oldest
 * first. ONLY THE FIRST IS CHECKED (ticket 2d37e3f auto-checks a user's
 * first resume at link time and no more), so every test below states its own
 * checked set explicitly through setSelectedResumesForScoring. */
async function userWithResumes(
  email: string,
  bytesPerResume: readonly Buffer[],
): Promise<{ userId: string; resumeIds: string[] }> {
  const user = await createUser(email);
  const resumeIds: string[] = [];
  for (const [index, fileBytes] of bytesPerResume.entries()) {
    const hash = `de908d2-${email}-${index}`;
    await createAnonymousResumeUpload({
      correlationTokenHash: hash,
      fileName: `resume-${index}.pdf`,
      contentType: "application/pdf",
      fileBytes,
    });
    const id = await linkPendingResumeToUser(hash, user.id);
    if (id === null) throw new Error(`failed to link resume ${index} for ${email}`);
    resumeIds.push(id);
  }
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Software Engineer"],
    nearLocations: [],
    remoteOk: false,
    expandNearbyCities: false,
    dataSources: ["greenhouse"],
    // Spelled out, unlike this file's older call sites, only because those
    // predate the column (migration 1796900000003) and `pnpm build` does
    // not typecheck test/ (ticket 9ca9c30), so they are quietly missing it.
    minAnnualSalaryUsd: null,
  });
  return { userId: user.id, resumeIds };
}

function resumeBytes(label: string): Buffer {
  return Buffer.from(`%PDF-1.7\nresume ${label}\n%%EOF`);
}

/** Every score ROW this user has, keyed "applicationId:resumeId" -- the
 * fan-out's unit of output, where scoredCountFor above counts applications. */
async function scoreRowsFor(
  userId: string,
): Promise<Map<string, { match_score: number; scored_at: Date }>> {
  const rows = await pool.query<{
    application_id: string;
    resume_id: string;
    match_score: number;
    scored_at: Date;
  }>(
    `SELECT ars.application_id, ars.resume_id, ars.match_score, ars.scored_at
     FROM application_resume_scores ars
     JOIN applications a ON a.id = ars.application_id
     WHERE a.user_id = $1`,
    [userId],
  );
  return new Map(
    rows.rows.map((row) => [
      `${row.application_id}:${row.resume_id}`,
      { match_score: row.match_score, scored_at: row.scored_at },
    ]),
  );
}

/** The base64 resume PDF each recorded Anthropic call carried, as a Set --
 * which resumes were actually sent, independent of call order. */
function sentResumeData(calls: readonly Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[]) {
  return new Set(
    calls.map((call) => {
      const content = call.messages[0]?.content;
      const documentBlock = Array.isArray(content)
        ? content.find((block) => (block as { type?: string }).type === "document")
        : undefined;
      return (documentBlock as { source?: { data?: string } } | undefined)?.source?.data;
    }),
  );
}

describe("createSearchScheduler: match-scoring fan-out over the checked resumes (epic 2876bb5 child D)", () => {
  it("3 checked resumes produce 3 score rows per new application, one Anthropic call per pair, each carrying ITS OWN resume's bytes", async () => {
    const all = [resumeBytes("one"), resumeBytes("two"), resumeBytes("three")];
    const { userId, resumeIds } = await userWithResumes("fanout-three@example.com", all);
    expect(await setSelectedResumesForScoring(userId, resumeIds)).toMatchObject({ ok: true });

    const greenhouse = new FakeSource("greenhouse", () =>
      result([posting("greenhouse"), posting("greenhouse")]),
    );
    const fake = fakeAnthropicClient(1);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(userId)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(userId));
    // app.close() drains every dispatched pair (ticket ecb327a), so after
    // it there is nothing still in flight to wait for.
    await instance.close();

    // 2 applications x 3 checked resumes.
    expect(fake.calls).toHaveLength(6);
    expect(sentResumeData(fake.calls)).toEqual(
      new Set(all.map((bytes) => bytes.toString("base64"))),
    );
    const rows = await scoreRowsFor(userId);
    expect(rows.size).toBe(6);
    expect(await scoredCountFor(userId)).toBe(2);
    // Every pair present, none duplicated, none crossed.
    const applicationIds = (
      await pool.query<{ id: string }>("SELECT id FROM applications WHERE user_id = $1", [userId])
    ).rows.map((row) => row.id);
    expect(applicationIds).toHaveLength(2);
    for (const applicationId of applicationIds) {
      for (const resumeId of resumeIds) {
        expect(rows.has(`${applicationId}:${resumeId}`)).toBe(true);
      }
    }
  }, 15_000);

  it("scores the CHECKED resume, NOT the most recently uploaded one -- the correction this ticket exists for", async () => {
    // On main, buildScoreJob bound findLatestResumeFileForUser: this user
    // would have been scored against "newer" (their latest upload), while
    // the dashboard, which only shows CHECKED resumes, would have displayed
    // nothing at all. Both halves are asserted: the right bytes went out,
    // AND the row landed under the right resume id.
    const older = resumeBytes("older-but-checked");
    const newer = resumeBytes("newer-but-unchecked");
    const { userId, resumeIds } = await userWithResumes("fanout-checked-not-latest@example.com", [
      older,
      newer,
    ]);
    const [olderId, newerId] = resumeIds;
    expect(await setSelectedResumesForScoring(userId, [olderId])).toMatchObject({ ok: true });

    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const fake = fakeAnthropicClient(1);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(userId)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(userId));
    await instance.close();

    expect(fake.calls).toHaveLength(1);
    expect(sentResumeData(fake.calls)).toEqual(new Set([older.toString("base64")]));
    const rows = await scoreRowsFor(userId);
    expect(rows.size).toBe(1);
    expect([...rows.keys()][0].endsWith(`:${olderId}`)).toBe(true);
    expect([...rows.keys()][0].endsWith(`:${newerId}`)).toBe(false);
  });

  it("ZERO checked resumes produce ZERO Anthropic calls and no error, even with a real client and resumes on file", async () => {
    // Worth real coverage because it is not an edge case: it is the state
    // of every brand-new user until the OAuth callback links and auto-checks
    // their first resume (ticket 2d37e3f), and of anyone who unchecks
    // everything in preferences.
    const { userId } = await userWithResumes("fanout-none-checked@example.com", [
      resumeBytes("a"),
      resumeBytes("b"),
    ]);
    expect(await setSelectedResumesForScoring(userId, [])).toMatchObject({ ok: true });

    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    const fake = fakeAnthropicClient(1);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(userId)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(userId));
    await instance.close();

    expect(fake.calls).toHaveLength(0);
    expect(await scoreRowsFor(userId)).toEqual(new Map());
    // The run itself completed normally -- "nothing to score" is not a
    // failure, and the postings it found are still real applications.
    const runRow = await pool.query<{ completed_at: Date | null; error: string | null }>(
      "SELECT completed_at, error FROM search_runs WHERE user_id = $1",
      [userId],
    );
    expect(runRow.rows).toHaveLength(1);
    expect(runRow.rows[0].completed_at).not.toBeNull();
    expect(runRow.rows[0].error).toBeNull();
    expect(
      (await pool.query("SELECT id FROM applications WHERE user_id = $1", [userId])).rows,
    ).toHaveLength(1);
  });

  it("the ONE shared limiter still bounds concurrency under fan-out: 3x as many calls, same cap", async () => {
    // The fan-out multiplies call volume by up to 3, so the single
    // process-wide limiter (ef3d963, regression test 0fd3d42) matters MORE
    // here, not less. Enough postings that 3 resumes each is comfortably
    // over the cap, proving the cap applies across the whole (job x resume)
    // product rather than per resume -- which is exactly what building a
    // limiter per resume, or per run, would have broken.
    const all = [resumeBytes("cap-a"), resumeBytes("cap-b"), resumeBytes("cap-c")];
    const { userId, resumeIds } = await userWithResumes("fanout-concurrency@example.com", all);
    expect(await setSelectedResumesForScoring(userId, resumeIds)).toMatchObject({ ok: true });

    const postingCount = DEFAULT_SCORING_CONCURRENCY;
    const expectedCalls = postingCount * resumeIds.length;
    expect(expectedCalls).toBeGreaterThan(DEFAULT_SCORING_CONCURRENCY);
    const greenhouse = new FakeSource("greenhouse", () =>
      result(manyPostings("greenhouse", postingCount)),
    );
    const fake = fakeAnthropicClient(15);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(userId)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(userId), 10_000);
    await waitUntil(() => fake.calls.length === expectedCalls, 20_000);
    await instance.close();

    expect(fake.calls).toHaveLength(expectedCalls);
    expect(fake.maxActive()).toBeLessThanOrEqual(DEFAULT_SCORING_CONCURRENCY);
    expect(fake.maxActive()).toBeGreaterThan(1);
    expect((await scoreRowsFor(userId)).size).toBe(expectedCalls);
  }, 30_000);

  it("UNCHECKING a resume never deletes its scores, and RE-CHECKING it never pays to recompute them", async () => {
    // The ticket's explicit requirement, confirmed rather than argued
    // against: an existing score is still true, so unchecking only hides it
    // (listResumeScoresForApplications filters on the flag) and re-checking
    // brings it straight back at zero cost. Nothing in this path deletes a
    // score row, and nothing re-scores an application that already exists.
    const all = [resumeBytes("keep-a"), resumeBytes("keep-b")];
    const { userId, resumeIds } = await userWithResumes("fanout-uncheck@example.com", all);
    const uncheckPosting = posting("greenhouse");
    expect(await setSelectedResumesForScoring(userId, resumeIds)).toMatchObject({ ok: true });

    const greenhouse = new FakeSource("greenhouse", () =>
      // The SAME posting every call (one FakeSource instance, one
      // postingCounter-stamped job url), so the second run below rediscovers
      // the application it already created instead of creating a new one.
      result([uncheckPosting]),
    );
    const fake = fakeAnthropicClient(1);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(userId)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(userId));
    await instance.close();
    expect(fake.calls).toHaveLength(2);
    const before = await scoreRowsFor(userId);
    expect(before.size).toBe(2);

    // Uncheck the second resume: its row must survive untouched.
    expect(await setSelectedResumesForScoring(userId, [resumeIds[0]])).toMatchObject({ ok: true });
    expect(await scoreRowsFor(userId)).toEqual(before);

    // Re-check it and run the same search again. The application already
    // exists, so nothing is created and nothing is dispatched -- no second
    // Anthropic call for either resume, and both rows keep their original
    // scored_at (a recompute would have refreshed it).
    expect(await setSelectedResumesForScoring(userId, resumeIds)).toMatchObject({ ok: true });
    const secondInstance = Fastify({ logger: false });
    const secondScheduler = createSearchScheduler(secondInstance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });
    expect(secondScheduler.trigger(userId)).toBe(true);
    await waitUntil(() => !secondScheduler.isRunning(userId));
    await secondInstance.close();

    expect(fake.calls).toHaveLength(2);
    expect(await scoreRowsFor(userId)).toEqual(before);
  }, 15_000);
});

// --------------------------------------------------------------------------
// Shutdown drain for in-flight SCORING calls (ticket ecb327a). Found during
// opus review of ef3d963: the onClose hook above already drains in-flight
// SEARCH runs, but scoring (dispatchScoring, src/search/run.ts) is
// fire-and-forget and deliberately outlives the search run that dispatched
// it (ticket bde55f3) -- so a restart landing in the window after a run
// finishes but before its own dispatched scoring calls have finished
// writing their results used to tear the DB connection down mid-write,
// silently. These tests are this ticket's two acceptance criteria, almost
// verbatim.
// --------------------------------------------------------------------------
describe("createSearchScheduler: shutdown drain for in-flight scoring (ticket ecb327a)", () => {
  it("app.close() waits for an in-flight scoring call -- the Anthropic round trip AND the saveJobScore write that follows it -- to complete before resolving", async () => {
    const user = await userWithLinkedResume("shutdown-drain-normal@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      minAnnualSalaryUsd: null,
    });
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    // A controllable delay, not instant -- long enough that the search run
    // itself (isRunning() flips to false) reliably finishes well before
    // this scoring call does, so app.close() below is unambiguously called
    // while scoring is still genuinely in flight, not racing to catch it.
    const fake = fakeAnthropicClient(150);
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: fake.client,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));
    // The search run has already finished -- confirms this test is
    // exercising exactly the window ticket ecb327a is about (run done,
    // scoring still draining), not merely "close() called before the run
    // itself finished" (already covered by the existing search-run drain
    // tests above).
    await waitUntil(() => fake.calls.length === 1);
    expect(await scoredCountFor(user.id)).toBe(0);

    // Must not resolve until the scoring call above -- network call AND
    // its DB write -- has fully settled.
    await instance.close();

    // The INSTANT close() resolves, the write must already be visible --
    // not "eventually, if you poll a little longer after this". If
    // app.close() only drained the Anthropic call itself and not the
    // `saveJobScore` write that follows it, this assertion would be racy
    // (sometimes failing); tracking dispatchScoring's own full promise
    // (src/search/run.ts's onScoringDispatched, wired in
    // src/search/scheduler.ts) is what makes it exact.
    expect(await scoredCountFor(user.id)).toBe(1);
  }, 10_000);

  it("drains EVERY resume of an application mid-fan-out: a shutdown with 3 checked resumes still lands all 3 rows, not just the first (epic 2876bb5 child D)", async () => {
    // The fan-out's shutdown requirement. One application, three pairs in
    // flight at once -- a drain that tracked one promise per APPLICATION
    // instead of one per PAIR would consider this application drained after
    // whichever pair it happened to hold, and the other two writes would be
    // torn down by closePool(). All three are registered through
    // onScoringDispatched separately (src/search/run.ts), so all three are
    // waited for here.
    const all = [resumeBytes("drain-a"), resumeBytes("drain-b"), resumeBytes("drain-c")];
    const { userId, resumeIds } = await userWithResumes("shutdown-drain-fanout@example.com", all);
    expect(await setSelectedResumesForScoring(userId, resumeIds)).toMatchObject({ ok: true });

    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    // Held open until every pair has reached the client, so close() below
    // is unambiguously called with all three genuinely in flight.
    const gated = gatedAnthropicClient();
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: gated.client,
    });

    expect(scheduler.trigger(userId)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(userId));
    await waitUntil(() => gated.calls.length === 3);
    expect(gated.active()).toBe(3);
    // Nothing written yet: all three answers are still outstanding, so this
    // is the half-state the drain exists to prevent becoming permanent.
    expect((await scoreRowsFor(userId)).size).toBe(0);

    const closed = instance.close();
    gated.open();
    await closed;

    // The INSTANT close() resolves, all three rows are visible -- not
    // "eventually, if you poll a little longer".
    const rows = await scoreRowsFor(userId);
    expect(rows.size).toBe(3);
    for (const resumeId of resumeIds) {
      expect([...rows.keys()].some((key) => key.endsWith(`:${resumeId}`))).toBe(true);
    }
  }, 15_000);

  it("a stuck/hung scoring call still lets app.close() resolve, bounded by the drain timeout, instead of blocking shutdown indefinitely", async () => {
    const user = await userWithLinkedResume("shutdown-drain-timeout@example.com");
    await upsertSearchPreferences({
      userId: user.id,
      titleInclude: ["Software Engineer"],
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
      minAnnualSalaryUsd: null,
    });
    const greenhouse = new FakeSource("greenhouse", () => result([posting("greenhouse")]));
    let hangingCalls = 0;
    // A scorer that NEVER resolves -- the genuinely-stuck case this
    // ticket's second acceptance criterion covers, as distinct from the
    // merely-slow-but-finite case the test above covers.
    const hangingClient: AnthropicMessagesClient = {
      beta: {
        messages: {
          create() {
            hangingCalls += 1;
            return new Promise(() => {
              // Deliberately never settles.
            });
          },
        },
      },
    };
    const instance = Fastify({ logger: false });
    // A short override (see SearchSchedulerDeps.scoringDrainTimeoutMs), so
    // this test proves the timeout path in well under a second rather than
    // the real, production-sized SCORING_DRAIN_TIMEOUT_MS (15s).
    const drainTimeoutMs = 150;
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: hangingClient,
      scoringDrainTimeoutMs: drainTimeoutMs,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => !scheduler.isRunning(user.id));
    await waitUntil(() => hangingCalls === 1);

    const startedAt = Date.now();
    // If the timeout did not bound this wait, this close() call -- and
    // this test -- would hang until its own test-runner timeout, rather
    // than ever resolving on its own.
    await expect(instance.close()).resolves.toBeUndefined();
    const elapsedMs = Date.now() - startedAt;

    // Resolved roughly AT the drain timeout, not instantly (proving this
    // genuinely waited rather than skipping the drain outright) and not
    // anywhere close to "never" (proving the timeout, not the hang, is
    // what ended the wait). Generous slack on both sides for CI/scheduler
    // jitter -- the exact number is not the point, only that it is bounded.
    expect(elapsedMs).toBeGreaterThanOrEqual(drainTimeoutMs - 30);
    expect(elapsedMs).toBeLessThan(drainTimeoutMs + 5_000);

    // The hung call's score is never written -- the accepted cost of the
    // timeout (see SCORING_DRAIN_TIMEOUT_MS's own comment in
    // src/search/scheduler.ts), not a bug this test is papering over.
    expect(await scoredCountFor(user.id)).toBe(0);
  }, 10_000);
});

// --------------------------------------------------------------------------
// Shutdown drain for in-flight SEARCH RUNS (ticket ff08ead). Before this
// ticket, STEP 1 of the onClose hook above (`await Promise.all(inFlight.
// values())`) had no timeout of its own -- an opus review of ticket
// 30b99c9 found a genuinely stuck search run (e.g. a hung source adapter)
// could block app.close() -- and therefore closePool() -- indefinitely.
// Mirrors the "shutdown drain for in-flight scoring" tests directly above,
// just one level up the drain chain and with a hung JobSource instead of a
// hung Anthropic client.
// --------------------------------------------------------------------------
describe("createSearchScheduler: shutdown drain for in-flight SEARCH RUNS (ticket ff08ead)", () => {
  it("a stuck/hung search run still lets app.close() resolve, bounded by SEARCH_RUN_DRAIN_TIMEOUT_MS (via searchRunDrainTimeoutMs), instead of blocking shutdown indefinitely", async () => {
    const user = await userWithPreferences("search-run-shutdown-timeout@example.com");
    let hangingCalls = 0;
    // A source whose search() NEVER resolves -- the genuinely-stuck case
    // this ticket's first acceptance criterion covers, as distinct from a
    // merely-slow-but-finite adapter.
    const hangingSource = new FakeSource("greenhouse", () => {
      hangingCalls += 1;
      return new Promise<SourceSearchResult>(() => {
        // Deliberately never settles.
      });
    });
    const instance = Fastify({ logger: false });
    // A short override (see SearchSchedulerDeps.searchRunDrainTimeoutMs),
    // so this test proves the timeout path in well under a second rather
    // than the real, production-sized SEARCH_RUN_DRAIN_TIMEOUT_MS (8s).
    const drainTimeoutMs = 150;
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse: hangingSource },
      anthropicClient: null,
      searchRunDrainTimeoutMs: drainTimeoutMs,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    await waitUntil(() => hangingCalls === 1);
    // Still genuinely running: the hung adapter call never let runJobSearch
    // reach its own close, so the scheduler still reports this user's run
    // as in flight right up until app.close() gives up on it below.
    expect(scheduler.isRunning(user.id)).toBe(true);

    const startedAt = Date.now();
    // If the timeout did not bound this wait, this close() call -- and
    // this test -- would hang until its own test-runner timeout, rather
    // than ever resolving on its own.
    await expect(instance.close()).resolves.toBeUndefined();
    const elapsedMs = Date.now() - startedAt;

    // Resolved roughly AT the drain timeout, not instantly (proving this
    // genuinely waited rather than skipping the drain outright) and not
    // anywhere close to "never" (proving the timeout, not the hang, is
    // what ended the wait). Same generous slack as the scoring-drain
    // timeout test above.
    expect(elapsedMs).toBeGreaterThanOrEqual(drainTimeoutMs - 30);
    expect(elapsedMs).toBeLessThan(drainTimeoutMs + 5_000);

    // The hung run never got to write anything -- the accepted cost of the
    // timeout (see SEARCH_RUN_DRAIN_TIMEOUT_MS's own comment in
    // src/search/scheduler.ts), not a bug this test is papering over.
    const apps = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id]);
    expect(apps.rows).toHaveLength(0);
  }, 10_000);

  it("a normal, quick search run's own happy path is unaffected: app.close() still waits for it to finish and write before resolving", async () => {
    const user = await userWithPreferences("search-run-shutdown-happy-path@example.com");
    const greenhouse = new FakeSource("greenhouse", async () => {
      // A brief, genuine delay -- long enough that app.close() below is
      // unambiguously called while the run is still in flight, but far
      // short of even the SHORT drainTimeoutMs this test sets, proving the
      // bounded drain does not change quick-shutdown behavior at all.
      await new Promise((resolve) => setTimeout(resolve, 30));
      return result([posting("greenhouse")]);
    });
    const instance = Fastify({ logger: false });
    const scheduler = createSearchScheduler(instance, {
      sources: { greenhouse },
      anthropicClient: null,
      searchRunDrainTimeoutMs: 150,
    });

    expect(scheduler.trigger(user.id)).toBe(true);
    expect(scheduler.isRunning(user.id)).toBe(true);

    await instance.close();

    expect(scheduler.isRunning(user.id)).toBe(false);
    const apps = await pool.query("SELECT 1 FROM applications WHERE user_id = $1", [user.id]);
    expect(apps.rows).toHaveLength(1);
  });
});
