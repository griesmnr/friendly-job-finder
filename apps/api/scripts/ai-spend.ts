// --------------------------------------------------------------------------
// Operator tool: what has this app spent on Anthropic, by feature (ticket
// 838fca8, epic cc203ca). READ ONLY -- it runs every query inside a READ
// ONLY transaction, so Postgres itself refuses any write this script could
// ever be made to attempt.
//
// WHY IT EXISTS. Nicole asked, live: "how much money I spent on my most
// recent search that I did? It looks like I got 68 jobs." Her ask was
// explicitly conversational -- "so that I can ask you that on the fly and I
// can get a sense of things" -- so this is a CLI an agent or a human runs,
// not a dashboard. Nothing in apps/web knows this table exists.
//
//   tsx scripts/ai-spend.ts                  # last 30 days, by feature+model
//   tsx scripts/ai-spend.ts --days 7
//   tsx scripts/ai-spend.ts --since 2026-12-01 --until 2026-12-11
//   tsx scripts/ai-spend.ts --feature match_scoring --days 1
//   tsx scripts/ai-spend.ts --last-run       # the most recent search run
//   tsx scripts/ai-spend.ts --run <search_run_id>
//
// DOLLARS ARE DERIVED HERE, NEVER STORED. ai_usage_events holds token
// counts only; the per-model prices come from
// src/integrations/anthropic/pricing.ts, which a human maintains. Change a
// price there and every historical figure below changes with it. A model
// with no price entry is reported in its own UNPRICED section with its
// token counts intact -- never silently as $0.
//
// WHAT --run / --last-run ACTUALLY MEASURES, stated up front because it is
// an approximation: ai_usage_events has no search_run_id column (the
// recording seam is the single client-construction site in src/server.ts,
// which has no run or user in scope -- see the migration's header). So a
// run's spend is every usage row in that run's TIME WINDOW. For a
// single-user app that is exact. Once friends are using it, two overlapping
// runs' scoring calls land in each other's windows, and the number is a
// sum, not a slice -- the report says so every time rather than hoping you
// remember. Narrowing it properly means a run id on the row, which is a
// follow-up ticket, not a reinterpretation of these numbers.
//
// THE WINDOW ENDS AT THE RUN'S LAST SCORE WRITE, NOT AT completed_at, and
// that distinction is most of this report's accuracy (found by 838fca8's
// fable review). `finishSearchRun` sets completed_at when the FETCH
// pipelines finish, while scoring is dispatched and deliberately never
// awaited -- src/search/run.ts says "NEVER AWAITED by runOneSource" and
// src/search/scheduler.ts says "scoring outlives the search run that
// dispatched it". Scoring is the only part of a run that spends money, so
// it straddles the window end. Measured against Nicole's real 68-job run
// 0b8d8aeb: 48.7s of fetching, 34 scores written before completed_at and
// 34 written up to 17.7s AFTER it. A completed_at-bounded window would have
// printed ~34 calls and ~$0.17 under a header naming her run -- a
// confident, specific, halved answer to the exact question this ticket
// exists to answer.
//
// So the end is GREATEST(completed_at, last score write) for applications
// this run created, CAPPED (see SCORING_TAIL_GRACE_MS) at 10 minutes past
// completed_at or at the same user's next run, whichever comes first. The
// cap is not a detail: without it, one score written days later -- which
// ticket 50c8135's re-score feature will make routine -- stretches an old
// run's window across every run in between and OVERCOUNTS it, which is the
// same bug in the other direction and harder to notice. A truncated window
// says so in its own line.
//
// The scores table is used ONLY to find that INSTANT; the spend itself
// still comes entirely from ai_usage_events, so this is not a quiet return
// to counting score rows (which is what the old reconstruction did, and
// what the seam exists to replace). A run that scored nothing falls back to
// completed_at.
//
// WHAT THIS IS NOT: an exact per-run figure. Two runs whose windows touch
// split their calls at the boundary, and two users running at once land in
// each other's windows. That is inherent without a run id on the usage row,
// which this ticket deliberately did not add -- the report says so on every
// run rather than implying a precision it does not have.
// --------------------------------------------------------------------------

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { closePool, getPool } from "../src/db/client.js";
import {
  PRICE_TABLE_DATING_CAVEAT,
  PROMPT_VERSION_CAVEAT,
  type Queryable,
  type UsageGroup,
  readUsageGroups as readUsageGroupsShared,
  summarizeSpend,
} from "../src/integrations/anthropic/usage-report.js";

// UsageGroup and readUsageGroups used to be DEFINED here. Ticket 18aefc8
// (epic cc203ca) moved the query and the pricing arithmetic to
// src/integrations/anthropic/usage-report.ts so a second reader -- the
// operator-only admin endpoint that ticket adds -- can share them instead
// of growing a second copy that can quietly disagree with this one (see
// that module's own header). Re-exported below under their original names
// (readUsageGroups takes a SpendWindow here, same as it always did; the
// shared module's version takes plain from/to, since it has no SpendWindow
// of its own to depend on) so nothing importing from this script
// (test/ai-spend.test.ts included) has to change.
export type { UsageGroup };

const USAGE = [
  "Usage: tsx scripts/ai-spend.ts [--days N | --since ISO [--until ISO] | --run ID | --last-run] [--feature LABEL]",
  "  --days N        window of the last N days (default 30)",
  "  --since ISO     window start (any Date-parseable string, e.g. 2026-12-01)",
  "  --until ISO     window end (default: now)",
  "  --run ID        the window of one search_runs row",
  "  --last-run      the window of the most recent search run",
  "  --feature LABEL only this ai_usage_events.feature",
].join("\n");

/** A problem with how the script was invoked. Nothing was read or changed. */
export class AiSpendError extends Error {}

export interface AiSpendArgs {
  days: number | null;
  since: Date | null;
  until: Date | null;
  runId: string | null;
  lastRun: boolean;
  feature: string | null;
}

const DEFAULT_DAYS = 30;

/**
 * Parses argv (process.argv.slice(2)). A bare "--" (which `pnpm run`
 * forwards) is ignored. Unknown flags and unparseable values are errors
 * rather than silently ignored defaults -- a typo must not look like a
 * report of a different window.
 */
export function parseAiSpendArgs(argv: readonly string[]): AiSpendArgs {
  const args: AiSpendArgs = {
    days: null,
    since: null,
    until: null,
    runId: null,
    lastRun: false,
    feature: null,
  };
  const value = (flag: string, next: string | undefined): string => {
    if (next === undefined || next.startsWith("-")) {
      throw new AiSpendError(`${flag} needs a value.\n${USAGE}`);
    }
    return next;
  };
  const date = (flag: string, raw: string): Date => {
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new AiSpendError(`${flag} is not a date I can parse: ${JSON.stringify(raw)}\n${USAGE}`);
    }
    return parsed;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    switch (arg) {
      case "--days": {
        const raw = value(arg, argv[++i]);
        const days = Number(raw);
        if (!Number.isFinite(days) || days <= 0) {
          throw new AiSpendError(
            `--days must be a positive number of days, got ${JSON.stringify(raw)}.\n${USAGE}`,
          );
        }
        args.days = days;
        break;
      }
      case "--since":
        args.since = date(arg, value(arg, argv[++i]));
        break;
      case "--until":
        args.until = date(arg, value(arg, argv[++i]));
        break;
      case "--run":
        args.runId = value(arg, argv[++i]);
        break;
      case "--last-run":
        args.lastRun = true;
        break;
      case "--feature":
        args.feature = value(arg, argv[++i]);
        break;
      default:
        throw new AiSpendError(`Unknown option ${JSON.stringify(arg)}.\n${USAGE}`);
    }
  }

  // The window selectors are mutually exclusive: combining them would make
  // the printed window depend on a precedence rule nobody remembers.
  const selectors = [
    args.days === null ? null : "--days",
    args.since === null ? null : "--since",
    args.runId === null ? null : "--run",
    args.lastRun ? "--last-run" : null,
  ].filter((name): name is string => name !== null);
  if (selectors.length > 1) {
    throw new AiSpendError(
      `Pick ONE window: ${selectors.join(", ")} cannot be combined.\n${USAGE}`,
    );
  }
  if (args.until !== null && args.since === null) {
    throw new AiSpendError(`--until only makes sense with --since.\n${USAGE}`);
  }
  if (args.since !== null && args.until !== null && args.until <= args.since) {
    throw new AiSpendError(`--until must be after --since.\n${USAGE}`);
  }
  return args;
}

export interface SpendWindow {
  from: Date;
  to: Date;
  /** How the window was chosen, printed verbatim in the report header. */
  label: string;
  /** Present for --run/--last-run: the caveat about window attribution. */
  runNote?: string;
  /**
   * Present only when the window really was STOPPED BY THE CAP -- it ends
   * at the cap rather than at a score write, so calls this run may have
   * made afterwards are excluded. Printed loudly, because the figure can
   * be low. A cut window must be visible, not inferred from how many
   * seconds the label happens to show.
   */
  truncationNote?: string;
  /**
   * Present when later score writes exist past the cap but the window
   * still ends at a MEASURED in-cap write -- the figure is complete as far
   * as the scores table can say. Informational, deliberately NOT the loud
   * line: once ticket 50c8135's re-score feature lands, every old run will
   * have later writes, and a report that cries wolf on all of them trains
   * the reader to ignore the one case that matters.
   */
  laterWritesNote?: string;
}

/**
 * Groups the window's rows by feature+model. One query, read-only --
 * delegates to the shared src/integrations/anthropic/usage-report.ts
 * implementation (ticket 18aefc8) so this script and the admin endpoint
 * run the identical query. Kept under this name and this (db, window,
 * feature) signature so nothing calling it has to change; SpendWindow is
 * this script's own type (it carries --run/--last-run bookkeeping the
 * shared module has no reason to know about), so the adaptation happens
 * here, not there.
 */
export function readUsageGroups(
  db: Queryable,
  window: SpendWindow,
  feature: string | null,
): Promise<UsageGroup[]> {
  return readUsageGroupsShared(db, window.from, window.to, feature);
}

/** Resolves --run / --last-run / --days / --since into one window. */
/**
 * How far past `completed_at` a score write is still believed to belong to
 * that run's scoring tail (ticket 838fca8, re-review rounds).
 *
 * The tail exists because scoring is dispatched and never awaited, so it
 * outlives the run row -- measured at 17.7s on Nicole's real 68-job run.
 * But `max(scored_at)` on its own is UNBOUNDED on the late side, and
 * `saveJobScore` upserts `scored_at = now()` on conflict, so ONE score
 * written days later drags a run's window across every run in between. The
 * review reproduced exactly that: a resume checked three days after run A
 * made run A report 16 calls instead of 2 -- an 8x OVERCOUNT, worse than
 * the halved undercount this bound was introduced to fix, because it is
 * invisible unless you read the label's tail seconds. Ticket 50c8135
 * (re-score on newly checked resume, open, hard/opus) makes that normal
 * use rather than theoretical: Nicole called the feature "inevitable" and
 * the re-score case "normal use".
 *
 * WHY 10 MINUTES, AND WHY GENEROSITY IS NEARLY FREE. This is a CEILING on
 * the last-write rule, not padding: inside it the window still ends at the
 * exact last score write, so a loose ceiling admits foreign spend only
 * when this run's scoring genuinely trails AND another user happens to be
 * running at that moment -- which is inherent without a run id on the
 * usage row, and which the next-run arm closes independently for the same
 * user. So the only real cost of a TIGHT grace is truncating a genuine
 * tail and printing a loud line about it.
 *
 * Sized from the code's own constants rather than taste: concurrency 10
 * (DEFAULT_SCORING_CONCURRENCY), a 90s per-attempt timeout and one SDK
 * retry (src/integrations/anthropic/client.ts). 68 jobs is 7 waves; a bad
 * day where one wave times out and retries is ~4-5 minutes, comfortably
 * inside 10. The pathological every-call-times-out case is ~21 minutes --
 * but there nearly every row is an `outcome = 'error'` row anyway, and the
 * cut line fires. The principled alternative,
 * ceil(N/concurrency) x timeout x (1 + retries) ~ 20 min, buys nothing
 * real over this.
 */
export const SCORING_TAIL_GRACE_MS = 10 * 60 * 1000;

export async function resolveWindow(db: Queryable, args: AiSpendArgs): Promise<SpendWindow> {
  const runNote =
    "NOTE: usage rows carry no run id, so this is every AI call in a bounded window -- " +
    "the run's start through its last score write, capped (scoring is dispatched and never " +
    "awaited, so it outlives completed_at; see this script's header). It is therefore an " +
    "ATTRIBUTION, not a slice: back-to-back runs by one user, or two users running at once, " +
    "put calls in each other's windows. An exact per-run figure needs a run id on the usage " +
    "row, which this ticket deliberately did not add.";

  if (args.runId !== null || args.lastRun) {
    // ONE QUERY, FIVE FACTS ABOUT THE RUN'S END. Order matters: the next
    // run is computed FIRST, because fetch_end depends on it.
    //
    //  next_run_started_at the same user's next run. A successor is PROOF
    //                     this run is dead, not a guess: the scheduler
    //                     blocks same-user concurrency in-process, so the
    //                     only way B starts while A is unfinished is a
    //                     restart that killed A. That is also why capping
    //                     there is sound, and it closes the back-to-back
    //                     overlap that is live today (createSearchScheduler
    //                     blocks only while a run is itself in flight, so
    //                     B can start while A's tail drains; uncapped, A
    //                     swallowed B's calls).
    //  fetch_end          completed_at. For a run with NO completed_at --
    //                     a process killed mid-run, which a Railway
    //                     redeploy during a search is enough to produce --
    //                     the earlier of now() and the next run's start.
    //                     LEAST ignores NULL in Postgres, so a genuinely
    //                     in-flight run with no successor still gets
    //                     now(). Before round 3 this was
    //                     coalesce(completed_at, now()) and a dead run's
    //                     window ran to now() FOREVER, reporting every
    //                     later call as its own (reproduced: 3 calls where
    //                     1 was right) with no truncation line, because
    //                     the next-run cap was computed from fetch_end and
    //                     so could never bite.
    //  cap_at             fetch_end + SCORING_TAIL_GRACE_MS, or the next
    //                     run's start if that comes first. NOT clamped to
    //                     fetch_end here: the floor is applied once, in
    //                     TypeScript below, and clamping in both places
    //                     broke the cap-reason string when a successor
    //                     started before completed_at.
    //  last_score_in_cap / last_score_overall
    //                     this run's last score write inside the cap, and
    //                     in total. They differ exactly when something
    //                     wrote a score for this run's applications long
    //                     afterwards -- a later re-score (ticket 50c8135)
    //                     being the expected cause -- which is what must
    //                     NOT stretch the window.
    //
    // Scoped to the applications this run created (this user's, created
    // inside its own fetch window) because run.ts dispatches scoring
    // exactly once per newly created application. Both the score scoping
    // and the next-run lookup are per-USER; test/ai-spend.test.ts pins
    // each, because another user's rows must never move this window.
    const runSelector = args.runId !== null ? "WHERE id = $2" : "ORDER BY started_at DESC LIMIT 1";
    const scoresForThisRun = `FROM application_resume_scores s
                JOIN applications a ON a.id = s.application_id
               WHERE a.user_id = capped.user_id
                 AND a.created_at >= capped.started_at
                 AND a.created_at <= capped.fetch_end`;
    const result = await db.query<{
      id: string;
      user_id: string;
      started_at: Date;
      completed_at: Date | null;
      new_application_count: number;
      fetch_end: Date;
      next_run_started_at: Date | null;
      cap_at: Date;
      last_score_in_cap: Date | null;
      last_score_overall: Date | null;
    }>(
      `WITH run AS (
         SELECT id, user_id, started_at, completed_at, new_application_count
           FROM search_runs
          ${runSelector}
       ), bounds AS (
         SELECT run.*,
                (SELECT min(later.started_at)
                   FROM search_runs later
                  WHERE later.user_id = run.user_id
                    AND later.started_at > run.started_at) AS next_run_started_at
           FROM run
       ), ended AS (
         SELECT bounds.*,
                coalesce(
                  bounds.completed_at,
                  LEAST(now(), bounds.next_run_started_at)
                ) AS fetch_end
           FROM bounds
       ), capped AS (
         SELECT ended.*,
                LEAST(
                  ended.fetch_end + ($1::bigint * interval '1 millisecond'),
                  coalesce(ended.next_run_started_at, 'infinity'::timestamptz)
                ) AS cap_at
           FROM ended
       )
       SELECT capped.*,
              (SELECT max(s.scored_at) ${scoresForThisRun}
                 AND s.scored_at <= capped.cap_at) AS last_score_in_cap,
              (SELECT max(s.scored_at) ${scoresForThisRun}) AS last_score_overall
         FROM capped`,
      args.runId !== null ? [SCORING_TAIL_GRACE_MS, args.runId] : [SCORING_TAIL_GRACE_MS],
    );
    const run = result.rows[0];
    if (run === undefined) {
      throw new AiSpendError(
        args.runId !== null
          ? `No search_runs row with id ${JSON.stringify(args.runId)}.`
          : "No search runs recorded yet.",
      );
    }

    // THE END OF THE WINDOW, in three cases:
    //
    //  - no score writes at all: the run scored nothing, so it ends where
    //    fetching ended, exactly as before this bound existed.
    //  - every score inside the cap: end at the last one. Tightest honest
    //    window, and the measured case (a 17.7s tail on Nicole's run).
    //  - a score past the cap: end at the CAP -- unless there is also an
    //    in-cap score, which is a measured write and tighter still.
    //
    // THE FLOOR IS APPLIED HERE AND NOWHERE ELSE: never earlier than
    // fetch_end, so a successor that started mid-fetch cannot invert the
    // window. The end is INCLUSIVE -- the call that produced the last score
    // returned in the same instant it was written, give or take, and it is
    // this run's spend. (test/ai-spend.test.ts pins both bounds.)
    const laterWritesExcluded =
      run.last_score_overall !== null && run.last_score_overall > run.cap_at;
    const candidate = run.last_score_in_cap ?? (laterWritesExcluded ? run.cap_at : run.fetch_end);
    const to = candidate > run.fetch_end ? candidate : run.fetch_end;

    // TWO DIFFERENT THINGS, kept apart (round-3 review). Before this, both
    // printed the same loud WINDOW TRUNCATED line -- and once 50c8135's
    // re-score feature lands, EVERY old run would have later writes, so
    // every report would cry wolf and the one case that matters would stop
    // being noticed.
    //
    //  cutAtCap: the window really was stopped BY the cap -- it ends
    //            exactly there rather than at a score write. Loud.
    //  laterWritesExcluded without cutAtCap: the window ends at a MEASURED
    //            in-cap write and is complete as far as the scores table
    //            can say; later writes exist and are excluded.
    //            Informational.
    const cutAtCap = laterWritesExcluded && to.getTime() === run.cap_at.getTime();
    // `<=` rather than `===`, as redundant defence and nothing more: with
    // the SQL clamp removed, cap_at IS next_run_started_at whenever the
    // next run caps first, so equality would be correct too -- no test
    // distinguishes them (verified by mutation). What the test DOES pin is
    // the pre-fix combination: clamping cap_at up to fetch_end in SQL
    // *and* testing equality made a successor that started mid-fetch get
    // blamed on the grace period. If a future clamp ever returns, this
    // comparison still names the real cause.
    const nextRunCapsFirst =
      run.next_run_started_at !== null && run.next_run_started_at <= run.cap_at;
    const capReason = nextRunCapsFirst
      ? "this user's next run started then"
      : `${SCORING_TAIL_GRACE_MS / 60_000}-minute scoring-tail cap`;

    // BOTH DIRECTIONS, always, because the reader cannot tell which they
    // have: excluded writes that were this run's own trailing scoring make
    // the figure LOW; excluded writes from a later re-score leave it
    // complete.
    const bothDirections =
      "If those writes were this run's own scoring still trailing, this figure is LOW; if " +
      "they were a later re-score (ticket 50c8135), the figure is complete and the cap " +
      "merely kept this window off later runs.";
    const cutNote = (lastScoreOverall: Date): string =>
      [
        `WINDOW CUT AT THE CAP: this run's window ends at ${to.toISOString()}`,
        `(${capReason}), not at its last score write (${lastScoreOverall.toISOString()}).`,
        `Calls after the cap are NOT counted. ${bothDirections}`,
        "See SCORING_TAIL_GRACE_MS in this script.",
      ].join(" ");
    const laterWritesNote = (lastScoreOverall: Date): string =>
      [
        `FYI: this run's applications have score writes as late as ${lastScoreOverall.toISOString()},`,
        `past the cap at ${run.cap_at.toISOString()} (${capReason}), which are excluded.`,
        "The window itself ends at a measured score write, so the figure below is complete",
        `as far as the scores table can say. ${bothDirections}`,
      ].join(" ");

    const scoringTailMs = to.getTime() - run.fetch_end.getTime();
    // When the window was CUT, the extra seconds are the cap, not a
    // measured tail -- saying "plus 600.0s of scoring" would read, on its
    // own, as a fact about this run rather than as a bound this report
    // chose. A complete window keeps the measured wording even when later
    // writes were excluded.
    const tailLabel =
      scoringTailMs <= 0
        ? ""
        : cutAtCap
          ? `, window capped ${(scoringTailMs / 1000).toFixed(1)}s after it finished fetching`
          : `, plus ${(scoringTailMs / 1000).toFixed(1)}s of scoring after it finished fetching`;
    // "still running" is only true with no successor. A run with no
    // completed_at AND a later run by the same user did not finish -- it
    // was killed, and its window ends where the next one started.
    const stateLabel =
      run.completed_at !== null
        ? "completed"
        : run.next_run_started_at !== null
          ? "never finished -- window ends where this user's next run started"
          : "still running";

    return {
      from: run.started_at,
      to,
      label:
        `search run ${run.id} (user ${run.user_id}, ${run.new_application_count} new application(s), ` +
        `${stateLabel}${tailLabel})`,
      runNote,
      ...(run.last_score_overall !== null && laterWritesExcluded
        ? cutAtCap
          ? { truncationNote: cutNote(run.last_score_overall) }
          : { laterWritesNote: laterWritesNote(run.last_score_overall) }
        : {}),
    };
  }

  if (args.since !== null) {
    const to = args.until ?? new Date();
    return { from: args.since, to, label: `${args.since.toISOString()} .. ${to.toISOString()}` };
  }

  const days = args.days ?? DEFAULT_DAYS;
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
  return { from, to, label: `last ${days} day(s): ${from.toISOString()} .. ${to.toISOString()}` };
}

function thousands(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * The whole report as text. Pure -- takes the groups and the window, so it
 * is testable without a database (see test/ai-usage.test.ts).
 *
 * UNPRICED MODELS GET THEIR OWN SECTION and are excluded from the total,
 * which is then labelled INCOMPLETE. The alternative -- pricing them at
 * zero -- would make a missing price look like a feature that cost
 * nothing, which is the exact failure mode this epic exists to remove.
 */
export function formatSpendReport(window: SpendWindow, groups: readonly UsageGroup[]): string {
  const lines: string[] = [];
  lines.push(`AI spend -- ${window.label}`);
  if (window.runNote !== undefined) lines.push(window.runNote);
  if (window.truncationNote !== undefined) lines.push(window.truncationNote);
  if (window.laterWritesNote !== undefined) lines.push(window.laterWritesNote);
  lines.push("");

  if (groups.length === 0) {
    lines.push("No Anthropic calls recorded in this window.");
    lines.push("");
    lines.push(
      "If you expected some: ai_usage_events only has rows from calls made AFTER " +
        "ticket 838fca8 was deployed, and a call made with ANTHROPIC_API_KEY unset " +
        "never happened at all.",
    );
    return lines.join("\n");
  }

  // THE pricing arithmetic -- shared with the admin endpoint (ticket
  // 18aefc8) via summarizeSpend, so this report's dollar figures and that
  // endpoint's cannot drift apart. This function only turns the shared
  // summary into these specific lines of text.
  const summary = summarizeSpend(groups);
  for (const { group, price, usd } of summary.priced) {
    const header = `${group.feature} / ${group.model}: ${thousands(group.calls)} call(s)${group.errorCalls > 0 ? `, ${thousands(group.errorCalls)} failed` : ""}`;
    lines.push(header);
    lines.push(
      `  tokens: input ${thousands(group.inputTokens)}, output ${thousands(group.outputTokens)}, ` +
        `cache write ${thousands(group.cacheCreationInputTokens)}, cache read ${thousands(group.cacheReadInputTokens)}`,
    );
    if (price === null) {
      lines.push("  cost:   UNPRICED -- no entry for this model in pricing.ts");
    } else {
      lines.push(`  cost:   $${(usd as number).toFixed(5)}`);
    }
    lines.push("");
  }

  lines.push(
    summary.unpriced.length === 0
      ? `TOTAL: $${summary.pricedTotalUsd.toFixed(5)} over ${thousands(summary.totalCalls)} call(s)`
      : `TOTAL (INCOMPLETE): $${summary.pricedTotalUsd.toFixed(5)} over ${thousands(summary.totalCalls)} call(s), EXCLUDING ${summary.unpriced.map((group) => group.model).join(", ")} -- add their prices to src/integrations/anthropic/pricing.ts and re-run to price them retroactively.`,
  );
  if (summary.sourcesByModel.size > 0) {
    lines.push("");
    lines.push("Prices used (hand-maintained, src/integrations/anthropic/pricing.ts):");
    for (const [model, source] of [...summary.sourcesByModel].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      lines.push(`  ${model}: ${source}`);
    }
  }
  // THE CAVEATS, PRINTED HERE AND NOT ONLY BY THE ADMIN ENDPOINT -- fixed in
  // review (opus, ticket 18aefc8), which found that this file's own header
  // and usage-report.ts's three comments all claimed BOTH surfaces printed
  // them while only the endpoint did. The drift-protection argument for
  // sharing one constant ("the two surfaces cannot drift into saying
  // different things about the same limitation") is vacuous when one surface
  // says nothing, and the undisclosed surface was the one Nicole named as
  // preferred. Imported, never re-worded here: a second copy is exactly what
  // the shared constant exists to prevent.
  lines.push("");
  lines.push(PRICE_TABLE_DATING_CAVEAT);
  lines.push(PROMPT_VERSION_CAVEAT);
  return lines.join("\n");
}

/** Reads and formats, inside a READ ONLY transaction. */
export async function runAiSpendReport(pool: Pool, args: AiSpendArgs): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const window = await resolveWindow(client, args);
    const groups = await readUsageGroups(client, window, args.feature);
    await client.query("COMMIT");
    return formatSpendReport(window, groups);
  } finally {
    client.release();
  }
}

// Runs the CLI only when executed directly, not when tests import this
// file for the pure functions above. import.meta.main is the primary
// answer (Node >= 22.18, set on exactly the entry module whatever spelling
// tsx resolved); the realpath comparison is the fallback for an older
// Node. Unlike scripts/reset-user.ts, guessing wrong here is harmless in
// one direction -- this script only reads.
function isEntryPoint(): boolean {
  if ((import.meta as { main?: boolean }).main === true) return true;
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    const args = parseAiSpendArgs(process.argv.slice(2));
    console.log(await runAiSpendReport(getPool(), args));
  } catch (err) {
    console.error(err instanceof AiSpendError ? err.message : err);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
