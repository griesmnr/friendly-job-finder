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
// run's spend is every usage row in that run's TIME WINDOW
// (started_at .. completed_at, or now() if it never completed). For a
// single-user app that is exact. Once friends are using it, two overlapping
// runs' scoring calls land in each other's windows, and the number is a
// sum, not a slice -- the report says so every time rather than hoping you
// remember. Narrowing it properly means a run id on the row, which is a
// follow-up ticket, not a reinterpretation of these numbers.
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
export async function resolveWindow(db: Queryable, args: AiSpendArgs): Promise<SpendWindow> {
  const runNote =
    "NOTE: usage rows carry no run id, so this is every AI call in the run's time " +
    "window. With one user that is exact; with concurrent users it includes theirs too.";

  if (args.runId !== null || args.lastRun) {
    const result = await db.query<{
      id: string;
      user_id: string;
      started_at: Date;
      completed_at: Date | null;
      new_application_count: number;
    }>(
      args.runId !== null
        ? "SELECT id, user_id, started_at, completed_at, new_application_count FROM search_runs WHERE id = $1"
        : "SELECT id, user_id, started_at, completed_at, new_application_count FROM search_runs ORDER BY started_at DESC LIMIT 1",
      args.runId !== null ? [args.runId] : [],
    );
    const run = result.rows[0];
    if (run === undefined) {
      throw new AiSpendError(
        args.runId !== null
          ? `No search_runs row with id ${JSON.stringify(args.runId)}.`
          : "No search runs recorded yet.",
      );
    }
    // An unfinished run's window runs to now; a finished one's ends at
    // completed_at. The end is INCLUSIVE here on purpose: a call that
    // returned in the same millisecond the run was marked complete belongs
    // to that run.
    return {
      from: run.started_at,
      to: run.completed_at ?? new Date(),
      label: `search run ${run.id} (user ${run.user_id}, ${run.new_application_count} new application(s), ${run.completed_at === null ? "still running" : "completed"})`,
      runNote,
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
