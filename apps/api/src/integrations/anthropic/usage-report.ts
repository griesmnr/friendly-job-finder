import type { Pool } from "pg";
import { type ModelPricePerMTok, priceFor, usdForTokens } from "./pricing.js";
import type { AiUsageEvent } from "./usage.js";

// --------------------------------------------------------------------------
// THE ONE AGGREGATION, SHARED (ticket 18aefc8, epic cc203ca).
//
// scripts/ai-spend.ts (ticket 838fca8) already reads ai_usage_events and
// turns it into dollars; this ticket adds a second reader -- an
// operator-only HTTP endpoint (src/admin/ai-spend-routes.ts) -- and the one
// failure mode worth avoiding is TWO COPIES OF THE SAME QUERY AND THE SAME
// ARITHMETIC that can quietly drift apart. That is a named, recurring
// problem in this project (see CLAUDE.md's "Two cost calculators that can
// disagree"), so the read (readUsageGroups) and the pricing arithmetic
// (summarizeSpend) live here, ONCE, and both the CLI script and the HTTP
// route import them. scripts/ai-spend.ts still owns everything that is
// genuinely its own -- argv parsing, --run/--last-run window resolution,
// the human-readable report format -- none of which the endpoint needs or
// shares.
//
// NO user_id FILTER HERE, DELIBERATELY: ai_usage_events has no user_id
// column at all (see migration 1797600000000's header -- the recording
// seam in src/server.ts has no user in scope). Spend is attributable per
// FEATURE and TIME WINDOW, not per user, so there is nothing to scope by
// user here -- unlike ticket 1c6551f's script, which read genuinely
// per-user rows (applications, scores) without scoping them. An operator
// cost report SHOULD be whole-app anyway: "what does running this app cost
// me" does not stop being the right question once a second person signs
// up.
// --------------------------------------------------------------------------

/** Everything this module needs from a Pool or a PoolClient -- so a read
 * can run either on the pool directly or inside a caller's own
 * transaction. */
export type Queryable = Pick<Pool, "query">;

/** One (feature, model) group, summed over a window. */
export interface UsageGroup extends TokenCounts {
  feature: string;
  model: string;
  calls: number;
  errorCalls: number;
}

/** Token counts in the four kinds this app records -- re-exported from
 * pricing.ts so a caller of readUsageGroups does not need a second
 * import for the type its own return value is built from. */
export type TokenCounts = Pick<
  AiUsageEvent,
  "inputTokens" | "outputTokens" | "cacheCreationInputTokens" | "cacheReadInputTokens"
>;

/** Postgres returns count()/sum() of integers as strings (bigint/numeric);
 * `null` when a group has no rows. */
function num(value: string | number | null): number {
  return value === null ? 0 : Number(value);
}

/**
 * Groups every ai_usage_events row in [from, to] by feature+model. One
 * query, read-only. `feature === null` means "every feature" -- the
 * deliberate absence of a CHECK constraint on that column (see the
 * migration header) means this can never be a closed list, so there is no
 * enum here to iterate either: whatever the table contains comes back.
 */
export async function readUsageGroups(
  db: Queryable,
  from: Date,
  to: Date,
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
    [from, to, feature],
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

/**
 * Same as readUsageGroups, but opens its own READ ONLY transaction on a
 * Pool -- the contract scripts/ai-spend.ts's runAiSpendReport already used
 * for the CLI, offered here so the HTTP route does not have to repeat the
 * connect/BEGIN READ ONLY/COMMIT/release boilerplate to get the same
 * guarantee (Postgres itself refuses any write this path could ever be
 * made to attempt).
 */
export async function readUsageGroupsReadOnly(
  pool: Pool,
  from: Date,
  to: Date,
  feature: string | null,
): Promise<UsageGroup[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const groups = await readUsageGroups(client, from, to, feature);
    await client.query("COMMIT");
    return groups;
  } finally {
    client.release();
  }
}

/** One group, priced. `price`/`usd` are both null when pricing.ts has no
 * entry for `group.model` -- never 0, which would read as "this was
 * free" (see pricing.ts's own header). */
export interface PricedGroup {
  group: UsageGroup;
  price: ModelPricePerMTok | null;
  usd: number | null;
}

export interface SpendSummary {
  /** One entry per input group, same order. */
  priced: PricedGroup[];
  /** Sum of every priced group's usd. Excludes unpriced groups entirely --
   * silently including them at $0 would understate spend and look like an
   * answer. */
  pricedTotalUsd: number;
  /** Groups whose model has no entry in pricing.ts. A non-empty list means
   * pricedTotalUsd is a FLOOR, not a total -- callers must say so. */
  unpriced: UsageGroup[];
  totalCalls: number;
  /** model -> price.source, for every PRICED model that appears, so a
   * reader can see which published price page and date each number in
   * the total traces back to. */
  sourcesByModel: ReadonlyMap<string, string>;
}

/**
 * THE one place token counts become dollars for a set of groups. Both
 * scripts/ai-spend.ts's text report and the admin JSON endpoint call this
 * -- neither re-derives pricedTotal/unpriced/sources on its own, which is
 * the whole point: the arithmetic cannot drift between the two surfaces
 * because there is only one copy of it.
 */
export function summarizeSpend(groups: readonly UsageGroup[]): SpendSummary {
  const priced: PricedGroup[] = [];
  const unpriced: UsageGroup[] = [];
  const sourcesByModel = new Map<string, string>();
  let pricedTotalUsd = 0;

  for (const group of groups) {
    const price = priceFor(group.model);
    if (price === null) {
      unpriced.push(group);
      priced.push({ group, price: null, usd: null });
      continue;
    }
    const usd = usdForTokens(group, price);
    pricedTotalUsd += usd;
    sourcesByModel.set(group.model, price.source);
    priced.push({ group, price, usd });
  }

  return {
    priced,
    pricedTotalUsd,
    unpriced,
    totalCalls: groups.reduce((sum, group) => sum + group.calls, 0),
    sourcesByModel,
  };
}

// --------------------------------------------------------------------------
// THE TWO HONESTY CAVEATS THIS EPIC'S THIRD ACCEPTANCE CRITERION ARGUED
// FOR (git-bug 18aefc8). Both surfaces print these VERBATIM rather than
// each writing their own version, for the same reason summarizeSpend is
// shared: one wording, so the two surfaces cannot drift into saying
// different things about the same limitation.
// --------------------------------------------------------------------------

/**
 * DECISION, ARGUED HERE (not only in this comment -- both the CLI and the
 * admin endpoint print this string): pricing.ts is NOT given effective
 * dates by this ticket.
 *
 * pricing.ts is a flat model -> rate map with no date range, so every row
 * in a report -- however old -- is priced at TODAY's rate for its model.
 * A future price correction or a real price change re-prices ALL history
 * retroactively and silently, which is the exact failure the epic's third
 * acceptance criterion ("a model or price change does not silently
 * invalidate history") names.
 *
 * Date-stamping it properly needs each model price to carry an effective
 * range, every historical read to pick the rate in force at that row's
 * occurred_at, and the one in-app caller that already reads pricing.ts for
 * something other than a report (src/search/missingScores.ts's pre-sweep
 * cost estimate) to keep working with "whatever is current" semantics --
 * three call sites to touch for a correctness property that, right now,
 * costs nothing: no price in the table has moved since usage recording
 * began (both entries were read from Anthropic's pricing page on the same
 * day, 2026-12-10, per their own `source` fields). That is a fact about
 * TODAY, not a guarantee -- the day a price changes, this caveat's second
 * sentence stops being true and the first sentence's hazard becomes real.
 *
 * So: ship the surface now, with the limitation SAID rather than buried in
 * this comment (both ai-spend.ts's CLI report and the admin endpoint print
 * this string), and date-stamp pricing.ts as its own follow-up ticket --
 * filed, not implemented here, because touching missingScores.ts alongside
 * a reporting endpoint is exactly the kind of scope creep a reporting
 * ticket should not carry.
 */
export const PRICE_TABLE_DATING_CAVEAT =
  "PRICES ARE NOT DATE-STAMPED: every dollar figure above is computed at pricing.ts's " +
  "CURRENT rate for that model, regardless of how old the call is. If a price in " +
  "pricing.ts is ever corrected or a model's real price changes, every historical total " +
  "above will change with it, silently. No price has moved since usage recording began " +
  "(see each priced model's 'source' below for the date it was read), so today's figures " +
  "are exact -- but that is a fact about today, not a property of this report.";

/**
 * SECOND DECISION, ARGUED HERE: this ticket does NOT split a feature's
 * total by prompt or model version, and does not hardcode any feature's
 * known change date to attempt it.
 *
 * ai_usage_events has no prompt-version column -- there is nothing recorded
 * to split ON -- and the alternative, hand-maintaining "feature X's prompt
 * changed on date Y" here, is exactly the closed-list problem the epic
 * refused for the feature column itself (see the migration header): it
 * would need updating every time ANY feature's prompt changes, silently
 * goes stale the first time someone forgets, and goes wrong in the
 * direction that matters most -- looking authoritative while being wrong.
 * A per-feature total is a true historical fact (it really did spend that
 * much) and can still be a misleading forecast of what the CURRENT prompt
 * or model costs, if that feature's code changed partway through the
 * window. This caveat says so, generically, for every feature, rather than
 * naming one.
 */
export const PROMPT_VERSION_CAVEAT =
  "A feature's total is a true historical fact, not a forecast of what its CURRENT " +
  "prompt or model costs: it sums every call that feature has EVER made in this window, " +
  "across however many prompt or model versions its code has gone through. If a feature " +
  "changed partway through the window, this total blends old-code and current-code spend, " +
  "and the current-code figure alone may be materially lower or higher. This table has no " +
  "prompt-version column, so that split cannot be computed from recorded data -- narrow " +
  "the window (since/until) past a known change if you need a current-code-only figure.";
