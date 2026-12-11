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
import { type TokenCounts, priceFor, usdForTokens } from "../src/integrations/anthropic/pricing.js";

const USAGE = [
  "Usage: tsx scripts/ai-spend.ts [--days N | --since ISO [--until ISO] | --run ID | --last-run] [--feature LABEL]",
  "  --days N        window of the last N days (default 30)",
  "  --since ISO     window start (any Date-parseable string, e.g. 2026-12-01)",
  "  --until ISO     window end (default: now)",
  "  --run ID        the window of one search_runs row",
  "  --last-run      the window of the most recent search run",
  "  --feature LABEL only this ai_usage_events.feature",
].join("\n");

/** Everything this script needs from a Pool or a PoolClient -- so the
 * read functions can run either on the pool directly or inside the READ
 * ONLY transaction below. */
type Queryable = Pick<Pool, "query">;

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

/** One (feature, model) group, summed over the window. */
export interface UsageGroup extends TokenCounts {
  feature: string;
  model: string;
  calls: number;
  errorCalls: number;
}

export interface SpendWindow {
  from: Date;
  to: Date;
  /** How the window was chosen, printed verbatim in the report header. */
  label: string;
  /** Present for --run/--last-run: the caveat about window attribution. */
  runNote?: string;
  /**
   * Present only when the scoring tail was CUT SHORT (a score write exists
   * past the cap). Printed loudly: a truncated window must be visible, not
   * inferred from how many seconds the label happens to show.
   */
  truncationNote?: string;
}

/** Postgres returns count()/sum() of integers as strings (bigint/numeric);
 * `null` when a group has no rows. */
function num(value: string | number | null): number {
  return value === null ? 0 : Number(value);
}

/** Groups the window's rows by feature+model. One query, read-only. */
export async function readUsageGroups(
  db: Queryable,
  window: SpendWindow,
  feature: string | null,
): Promise<UsageGroup[]> {
  const result = await db.query<{
    feature: string;
    model: string;
    calls: string;
    error_calls: string;
    input_tokens: string | null;
    output_tokens: string | null;
    cache_creation_input_tokens: string | null;
    cache_read_input_tokens: string | null;
  }>(
    `SELECT feature,
            model,
            count(*) AS calls,
            count(*) FILTER (WHERE outcome = 'error') AS error_calls,
            sum(input_tokens) AS input_tokens,
            sum(output_tokens) AS output_tokens,
            sum(cache_creation_input_tokens) AS cache_creation_input_tokens,
            sum(cache_read_input_tokens) AS cache_read_input_tokens
       FROM ai_usage_events
      WHERE occurred_at >= $1
        AND occurred_at <= $2
        AND ($3::text IS NULL OR feature = $3)
      GROUP BY feature, model
      ORDER BY feature, model`,
    [window.from, window.to, feature],
  );
  return result.rows.map((row) => ({
    feature: row.feature,
    model: row.model,
    calls: num(row.calls),
    errorCalls: num(row.error_calls),
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    cacheCreationInputTokens: num(row.cache_creation_input_tokens),
    cacheReadInputTokens: num(row.cache_read_input_tokens),
  }));
}

/** Resolves --run / --last-run / --days / --since into one window. */
/**
 * How far past `completed_at` a score write is still believed to belong to
 * that run's scoring tail (ticket 838fca8, re-review round).
 *
 * The tail exists because scoring is dispatched and never awaited, so it
 * outlives the run row -- measured at 17.7s on Nicole's real 68-job run.
 * But `max(scored_at)` on its own is UNBOUNDED on the late side, and
 * `saveJobScore` upserts `scored_at = now()` on conflict, so ONE score
 * written days later drags a run's window across every run in between. The
 * re-review reproduced exactly that: a resume checked three days after run
 * A made run A report 16 calls instead of 2 -- an 8x OVERCOUNT, which is a
 * worse failure than the halved undercount this bound was introduced to
 * fix, because it is invisible unless you read the label's tail seconds.
 *
 * 10 minutes: ~34x the measured tail, so a genuinely slow run (a retrying
 * call against a degraded API, a cold start) stays inside it, while
 * anything that could plausibly be a LATER run's work does not. A scoring
 * tail that really does run longer than this is truncated and SAID SO (see
 * `truncatedAt` below) rather than silently believed.
 *
 * Ticket 50c8135 (re-score on newly checked resume, open, hard/opus) is
 * what makes the unbounded version actively dangerous rather than
 * theoretical -- Nicole called that feature "inevitable" and the re-score
 * case "normal use". When it lands, re-score writes will appear at
 * arbitrary times and this cap is what keeps old runs' figures stable.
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
    // ONE QUERY, four facts about the run's end:
    //
    //  fetch_end          completed_at, or now() for a run still going.
    //  next_run_started_at the same user's next run. Capping there closes
    //                     the overlap the re-review found live TODAY --
    //                     createSearchScheduler only blocks while a run is
    //                     itself in flight, so B can start while A's tail
    //                     is draining, and an uncapped A swallowed B's
    //                     calls (A reported 4 instead of 2, B 4 instead of
    //                     3). Calls after B's start are attributed to B:
    //                     the better of the two available wrong answers,
    //                     and the one runNote describes.
    //  cap_at             fetch_end + SCORING_TAIL_GRACE_MS, or the next
    //                     run's start if that comes first, never earlier
    //                     than fetch_end itself.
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
    // exactly once per newly created application.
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
         SELECT id, user_id, started_at, completed_at, new_application_count,
                coalesce(completed_at, now()) AS fetch_end
           FROM search_runs
          ${runSelector}
       ), bounds AS (
         SELECT run.*,
                (SELECT min(later.started_at)
                   FROM search_runs later
                  WHERE later.user_id = run.user_id
                    AND later.started_at > run.started_at) AS next_run_started_at
           FROM run
       ), capped AS (
         SELECT bounds.*,
                GREATEST(
                  bounds.fetch_end,
                  LEAST(
                    bounds.fetch_end + ($1::bigint * interval '1 millisecond'),
                    coalesce(bounds.next_run_started_at, 'infinity'::timestamptz)
                  )
                ) AS cap_at
           FROM bounds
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
    //  - a score past the cap: end at the CAP, not at that score. If there
    //    is also an in-cap score, end at that instead -- tighter still.
    //    Either way the truncation is REPORTED rather than left to be
    //    inferred from the label's tail seconds.
    //
    // The end is INCLUSIVE: the call that produced the last score returned
    // in the same instant it was written, give or take, and it is this
    // run's spend. (test/ai-spend.test.ts pins both bounds' inclusivity.)
    const truncated = run.last_score_overall !== null && run.last_score_overall > run.cap_at;
    const candidate = run.last_score_in_cap ?? (truncated ? run.cap_at : run.fetch_end);
    const to = candidate > run.fetch_end ? candidate : run.fetch_end;

    const nextRunCapsFirst =
      run.next_run_started_at !== null &&
      run.cap_at.getTime() === run.next_run_started_at.getTime();
    const capReason = nextRunCapsFirst
      ? "this user's next run started then"
      : `${SCORING_TAIL_GRACE_MS / 60_000}-minute scoring-tail cap`;
    // Built only when it applies -- `truncated` is exactly the case where
    // last_score_overall is non-null, but a lazily-built note cannot read
    // null by accident if that ever stops being true.
    const truncationNote = (lastScoreOverall: Date): string =>
      [
        `WINDOW TRUNCATED at ${to.toISOString()} (${capReason}).`,
        `This run has score writes as late as ${lastScoreOverall.toISOString()},`,
        "which are NOT counted here -- they are far likelier to be a later run or a re-score",
        "than this run's own scoring. See SCORING_TAIL_GRACE_MS in this script.",
      ].join(" ");
    const scoringTailMs = to.getTime() - run.fetch_end.getTime();
    // When the window was CUT, the extra seconds are the cap, not a
    // measured tail -- saying "plus 600.0s of scoring" would read, on its
    // own, as a fact about this run rather than as a bound this report
    // chose.
    const tailLabel =
      scoringTailMs <= 0
        ? ""
        : truncated
          ? `, window capped ${(scoringTailMs / 1000).toFixed(1)}s after it finished fetching`
          : `, plus ${(scoringTailMs / 1000).toFixed(1)}s of scoring after it finished fetching`;

    return {
      from: run.started_at,
      to,
      label:
        `search run ${run.id} (user ${run.user_id}, ${run.new_application_count} new application(s), ` +
        `${run.completed_at === null ? "still running" : "completed"}` +
        `${tailLabel})`,
      runNote,
      ...(truncated && run.last_score_overall !== null
        ? { truncationNote: truncationNote(run.last_score_overall) }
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

  let pricedTotal = 0;
  const unpriced: UsageGroup[] = [];
  const sources = new Set<string>();

  for (const group of groups) {
    const price = priceFor(group.model);
    const header = `${group.feature} / ${group.model}: ${thousands(group.calls)} call(s)${group.errorCalls > 0 ? `, ${thousands(group.errorCalls)} failed` : ""}`;
    lines.push(header);
    lines.push(
      `  tokens: input ${thousands(group.inputTokens)}, output ${thousands(group.outputTokens)}, ` +
        `cache write ${thousands(group.cacheCreationInputTokens)}, cache read ${thousands(group.cacheReadInputTokens)}`,
    );
    if (price === null) {
      lines.push("  cost:   UNPRICED -- no entry for this model in pricing.ts");
      unpriced.push(group);
    } else {
      const usd = usdForTokens(group, price);
      pricedTotal += usd;
      lines.push(`  cost:   $${usd.toFixed(5)}`);
      sources.add(`${group.model}: ${price.source}`);
    }
    lines.push("");
  }

  const totalCalls = groups.reduce((sum, group) => sum + group.calls, 0);
  lines.push(
    unpriced.length === 0
      ? `TOTAL: $${pricedTotal.toFixed(5)} over ${thousands(totalCalls)} call(s)`
      : `TOTAL (INCOMPLETE): $${pricedTotal.toFixed(5)} over ${thousands(totalCalls)} call(s), EXCLUDING ${unpriced.map((group) => group.model).join(", ")} -- add their prices to src/integrations/anthropic/pricing.ts and re-run to price them retroactively.`,
  );
  if (sources.size > 0) {
    lines.push("");
    lines.push("Prices used (hand-maintained, src/integrations/anthropic/pricing.ts):");
    for (const source of [...sources].sort()) lines.push(`  ${source}`);
  }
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
